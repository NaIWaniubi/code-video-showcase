import { loadProjectUrl } from '/app/shared/project.mjs';
import { mergeWorkflowSpec, upsertSpecAsset } from '/app/shared/spec-merge.mjs';
import { captureProjectScope, isProjectScopeCurrent } from '/app/shared/scope-guard.mjs';
import { listProviders, listLuts, importLut, loadStudioProject, searchAssets, importAsset, uploadAsset, generateImage, generateVideo, getAgentConfig, planAgent, applyAgentOps } from '/app/shared/studio-api.mjs';
import { FILTER_PRESETS, normalizeFilterStack, applyFilterStack } from '/app/shared/filters.mjs';
import { planWorkflow, validateWorkflow, topoSort } from '/app/shared/workflow.mjs';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const state = {
  spec: null, dirty: false, projectSource: null, projectStatus: 'loading',
  projectId: 'default', projectVersion: null, projects: [], saveStatus: 'loading', saveError: null, editRevision: 0, projectEpoch: 0,
  providers: [], imageResult: null, videoResult: null,
  flowResult: null, filterStack: [], filterImage: null, filterPreset: null,
  agent: { config: null, result: null, busy: false },
  luts: [], lutFile: null, searchSeq: 0, searchController: null, generationController: null,
  buildJob: null, buildPoll: null, buildLoading: false, buildController: null, logController: null, buildRestoreError: null, retryLoading: false,
  renderedArtifactJob: null, buildIdempotencyKey: null,
  uploadFile: null, uploadKind: 'auto', uploadController: null,
  projectLoadController: null,
  projectSwitchBusy: false, projectSwitchQueued: null, projectSwitchSeq: 0,
  pendingDraft: null, applyingHistory: false,
};

const editStack = window.CVSUI?.editStack || null;
const draftStore = window.CVSUI?.createDraftStore?.({ prefix: 'cvs-studio-draft' }) || null;
const autosaver = window.CVSUI?.createAutosaver?.({
  delay: 900,
  save: (spec) => saveProjectSnapshot(spec),
  onStatus: (status, detail) => {
    if (status === 'saving') { state.saveStatus = 'saving'; updateSaveState(); }
    if (status === 'saved' && !state.dirty) { state.saveStatus = 'saved'; updateSaveState(); }
    if (status === 'error' && !autosaver?.pending) { state.saveStatus = 'error'; state.saveError = detail; updateSaveState(); }
  },
}) || null;

const phaseLabels = {
  starting: '等待编译日志', validate: '校验与预检', spec: '规格校验', usage: '构建参数',
  plan: '生成构建计划', audio: '合成音频', render: '渲染分段', encode: '编码与拼接',
  concat: '编码与拼接', qa: '质量检查', env: '运行环境',
  done: '构建完成', cancelled: '已取消', failed: '构建失败',
};
const statusLabels = { queued: '排队中', running: '构建中', done: '已完成', failed: '失败', cancelled: '已取消', unknown: '状态未知' };

function friendly(error, action) {
  if (window.CVSUI?.friendlyError) return window.CVSUI.friendlyError(error, { action });
  return { message: `${action}失败：${error?.message || error}`, nextStep: '请重试。', detail: String(error?.stack || error) };
}

function errorText(error, action) {
  const info = friendly(error, action);
  return `${info.message} ${info.nextStep}`;
}

async function apiJson(url, options = {}) {
  const init = { cache: 'no-store', ...options };
  if (options.body && typeof options.body !== 'string') {
    init.headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) {
    const error = new Error(body.error || `HTTP ${res.status}`);
    error.status = res.status;
    error.code = body.code;
    error.payload = body;
    throw error;
  }
  return body;
}

function projectEndpoint(id = state.projectId) {
  return `/api/projects/${encodeURIComponent(id || 'default')}`;
}

function assertSpecSize(spec) {
  const bytes = new TextEncoder().encode(JSON.stringify(spec)).length;
  if (bytes > 2 * 1024 * 1024) {
    const error = new Error(`项目内容为 ${bytes} bytes，超过 2 MiB 上限；请缩减内容后再保存或构建。`);
    error.status = 413;
    error.code = 'E_BODY_TOO_LARGE';
    throw error;
  }
}

function jobStorageKey(projectId = state.projectId) {
  return `cvs-studio-job:${projectId || 'default'}`;
}

function captureScope() {
  return captureProjectScope(state, window.CVSUI?.projectScope);
}

function isCurrentScope(scope) {
  return isProjectScopeCurrent(scope, state, window.CVSUI?.projectScope);
}

function abortAsyncWork() {
  state.searchController?.abort();
  state.searchController = null;
  state.generationController?.abort();
  state.generationController = null;
  state.uploadController?.abort();
  state.uploadController = null;
  state.projectLoadController?.abort();
  state.projectLoadController = null;
  state.buildController?.abort();
  state.buildController = null;
  state.logController?.abort();
  state.logController = null;
}

function scopedJobUrl(id, suffix = '', projectId = state.projectId) {
  if (!suffix) return `/jobs/${encodeURIComponent(id)}?project=${encodeURIComponent(projectId)}`;
  return `/jobs/${encodeURIComponent(id)}${suffix}?project=${encodeURIComponent(projectId)}`;
}

function showDialog(id) {
  const dialog = document.getElementById(id);
  if (!dialog || dialog.open) return;
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else { dialog.setAttribute('open', ''); dialog.setAttribute('aria-modal', 'true'); }
}

function closeDialog(id) {
  const dialog = document.getElementById(id);
  if (!dialog) return;
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

function toast(message, error = false) {
  if (window.CVSUI?.toast) return window.CVSUI.toast(message, { kind: error ? 'error' : 'info' });
  const el = document.createElement('div');
  el.className = 'cv-toast cv-toast--error';
  el.setAttribute('role', 'alert');
  el.textContent = message;
  ensureToastFallback().appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function ensureToastFallback() {
  let stack = document.querySelector('.cv-toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'cv-toast-stack';
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  return stack;
}

function status(selector, message, kind = '') {
  const el = $(selector);
  el.textContent = message;
  el.className = `status-line ${kind}`.trim();
}

function statusError(selector, error, action) {
  const info = friendly(error, action);
  const el = $(selector);
  status(selector, `${info.message} ${info.nextStep}`, 'error');
  el.title = info.detail;
  const details = document.createElement('details');
  details.className = 'error-details';
  const summary = document.createElement('summary');
  summary.textContent = '技术详情';
  const pre = document.createElement('pre');
  pre.textContent = info.detail;
  details.append(summary, pre);
  el.appendChild(details);
}

function updateSaveState() {
  const el = $('#saveState');
  let text = '载入中…';
  let kind = '';
  if (state.projectStatus === 'loading') { text = '载入中…'; }
  else if (state.projectStatus === 'empty') { text = '未保存 · 无项目'; kind = 'empty'; }
  else if (state.projectStatus === 'error') { text = '载入失败'; kind = 'error'; }
  else if (state.saveStatus === 'saving') { text = '保存中…'; kind = 'saving'; }
  else if (state.saveStatus === 'error') { text = '保存失败'; kind = 'error'; }
  else if (state.spec && state.projectSource === 'example') { text = '示例 · 未保存'; kind = 'dirty'; }
  else if (state.spec) { text = state.dirty ? '未保存' : '已保存'; kind = state.dirty ? 'dirty' : 'saved'; }
  el.textContent = text;
  el.className = `save-state ${kind}`.trim();
  el.title = state.saveError ? friendly(state.saveError, '保存项目').message : text;
}

function markDirty(dirty = true, label = '编辑项目', { record = true, autosave = true } = {}) {
  state.dirty = dirty;
  if (dirty) {
    state.editRevision++;
    if (state.saveStatus === 'error') { state.saveStatus = 'dirty'; state.saveError = null; }
    if (record && !state.applyingHistory && editStack && state.spec) editStack.update(label, state.spec);
    draftStore?.write(state.projectId, state.spec);
    if (autosave && state.projectSource === 'project' && autosaver) {
      try {
        assertSpecSize(state.spec);
        autosaver.schedule(state.spec);
      } catch (error) {
        state.saveStatus = 'error';
        state.saveError = error;
      }
    }
  }
  updateSaveState();
}

function setProjectReady(ready) {
  for (const el of $$('[data-project-required]')) {
    el.disabled = !ready || el.hasAttribute('data-initially-disabled');
  }
  for (const button of $$('#presetGrid .preset')) button.disabled = !ready;
  if (typeof renderAgentConfig === 'function') renderAgentConfig();
}

function setProjectError(message, detail = '') {
  $('#projectErrorText').textContent = message;
  $('#projectErrorDetail').textContent = detail || '';
  $('#projectError').hidden = false;
}

function clearProjectError() {
  $('#projectError').hidden = true;
}

function updateProjectName() {
  $('#projectName').textContent = state.spec?.meta?.title || state.spec?.meta?.name || '未命名项目';
  const format = state.spec?.format || {};
  const duration = Number.isFinite(Number(format.duration)) ? Number(format.duration) : null;
  const size = format.width && format.height ? `${format.width}×${format.height}` : null;
  const fps = Number.isFinite(Number(format.fps)) ? `${format.fps}fps` : null;
  if (state.projectStatus === 'loading') $('#projectMeta').textContent = '正在读取项目…';
  else if (state.projectStatus === 'empty') $('#projectMeta').textContent = '未保存 · 无项目';
  else if (state.projectStatus === 'error') $('#projectMeta').textContent = '请重试或创建设计稿';
  else if (state.projectSource === 'example') $('#projectMeta').textContent = '示例 · 尚未写入项目';
  else $('#projectMeta').textContent = [duration !== null ? `${duration}s` : null, size, fps].filter(Boolean).join(' · ') || '—';
}

function assetKind(asset) {
  if (asset.kind) return asset.kind;
  const value = String(asset.path || asset.url || '');
  if (/\.(mp4|webm|mov)$/i.test(value)) return 'video';
  if (/\.(wav|mp3|m4a|ogg|flac)$/i.test(value)) return 'audio';
  return 'image';
}

function addAsset(asset) {
  if (!state.spec) return toast('请先载入或创建一个项目', true);
  const id = asset.id || `asset-${Date.now().toString(36)}`;
  const fullHash = asset.sha256 || asset.hash || null;
  const next = {
    id,
    kind: assetKind(asset),
    path: asset.path,
    hash: fullHash ? String(fullHash).slice(0, 16) : null,
    source: asset.source || 'studio',
    provider: asset.provider || null,
    meta: { ...(asset.meta || {}), ...(fullHash ? { sha256: fullHash } : {}), ...(asset.mime ? { mime: asset.mime } : {}), ...(asset.bytes ? { bytes: asset.bytes } : {}) },
  };
  state.spec.assets = upsertSpecAsset(state.spec.assets, next);
  markDirty();
  populateImageAssets();
  renderProjectAssets();
  return next;
}

function renderProjectAssets() {
  const list = $('#projectAssetList');
  const count = $('#projectAssetCount');
  if (!list || !count) return;
  const assets = Array.isArray(state.spec?.assets) ? state.spec.assets : [];
  count.textContent = `${assets.length} 项`;
  list.replaceChildren();
  if (!assets.length) {
    const empty = document.createElement('div');
    empty.className = 'cv-empty';
    const title = document.createElement('span');
    title.className = 'cv-empty__title';
    title.textContent = '还没有项目资产';
    const text = document.createElement('span');
    text.className = 'cv-empty__text';
    text.textContent = '上传本地文件，或从搜索结果 / 生成结果加入项目。';
    empty.append(title, text);
    list.appendChild(empty);
    return;
  }
  for (const asset of assets) {
    const kind = assetKind(asset);
    const card = document.createElement('article');
    card.className = 'project-asset';
    card.dataset.assetId = String(asset.id || '');
    const icon = document.createElement('span');
    icon.className = 'project-asset__icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = `<svg class="icon"><use href="/lib/ui/icons.svg#icon-${kind === 'video' ? 'video' : kind === 'image' ? 'image' : 'assets'}"></use></svg>`;
    const body = document.createElement('div');
    body.className = 'project-asset__body';
    const name = document.createElement('strong');
    name.className = 'cv-truncate';
    name.textContent = String(asset.meta?.originalName || asset.path?.split('/').pop() || asset.id || '未命名资产');
    const meta = document.createElement('span');
    meta.className = 'cv-muted cv-mono cv-truncate';
    const hash = String(asset.hash || '').slice(0, 12);
    meta.textContent = [kind, hash ? `${hash}…` : '', asset.meta?.license || ''].filter(Boolean).join(' · ');
    body.append(name, meta);
    const actions = document.createElement('div');
    actions.className = 'project-asset__actions';
    if (kind === 'audio') {
      const button = document.createElement('button');
      const active = state.spec?.audio?.bgm?.assetId === asset.id;
      button.type = 'button';
      button.className = `cv-btn cv-btn--sm ${active ? 'cv-btn--secondary' : 'cv-btn--ghost'}`;
      button.textContent = active ? '已设为 BGM' : '设为 BGM';
      button.addEventListener('click', () => {
        if (!state.spec || !(state.spec.assets || []).some((row) => row.id === asset.id)) return toast('资产已不在当前项目中，请刷新列表', true);
        state.spec.audio = { ...(state.spec.audio || {}), bgm: { assetId: asset.id, gain: 1, loop: true } };
        markDirty('绑定 BGM');
        renderProjectAssets();
        toast('已绑定为全片 BGM');
      });
      actions.appendChild(button);
    }
    if (kind === 'logo') {
      const button = document.createElement('button');
      const active = state.spec?.meta?.brandKit?.logo?.path === asset.path;
      button.type = 'button';
      button.className = `cv-btn cv-btn--sm ${active ? 'cv-btn--secondary' : 'cv-btn--ghost'}`;
      button.textContent = active ? '已设为品牌 Logo' : '设为品牌 Logo';
      button.addEventListener('click', () => {
        if (!state.spec || !(state.spec.assets || []).some((row) => row.id === asset.id)) return toast('资产已不在当前项目中，请刷新列表', true);
        state.spec.meta = { ...(state.spec.meta || {}) };
        state.spec.meta.brandKit = { ...(state.spec.meta.brandKit || {}) };
        state.spec.meta.brandKit.logo = { ...(state.spec.meta.brandKit.logo || {}), path: asset.path };
        markDirty('绑定品牌 Logo');
        renderProjectAssets();
        toast('已绑定为品牌 Logo');
      });
      actions.appendChild(button);
    }
    card.append(icon, body, actions);
    list.appendChild(card);
  }
}

function applyLoadedProject(spec, source, project = null, version = null) {
  state.spec = spec;
  state.projectSource = source;
  state.projectStatus = 'ready';
  state.projectId = project?.id || state.projectId || 'default';
  state.projectVersion = version || null;
  state.saveStatus = source === 'project' ? 'saved' : 'dirty';
  state.saveError = null;
  state.filterStack = normalizeFilterStack(spec.look?.filters || []);
  state.filterPreset = null;
  state.pendingDraft = null;
  editStack?.setInitial(spec);
  markDirty(source !== 'project', '载入项目', { record: false, autosave: false });
  clearProjectError();
  setProjectReady(true);
  updateProjectName();
  populateImageAssets();
  renderProjectAssets();
  renderPresets();
  renderFilterStack();
  state.buildJob = null;
  state.renderedArtifactJob = null;
  renderBuildJob(null);
  if ($('.panel[data-panel="filters"]')?.classList.contains('active')) drawFilterPreview();
}

function resetTransientState() {
  abortAsyncWork();
  setUploadBusy(false);
  state.searchSeq++;
  state.searchController?.abort();
  state.searchController = null;
  state.imageResult = null;
  state.videoResult = null;
  state.flowResult = null;
  state.filterImage = null;
  state.filterPreset = null;
  state.lutFile = null;
  state.uploadFile = null;
  state.pendingDraft = null;
  if ($('#assetUpload')) $('#assetUpload').value = '';
  if ($('#assetUploadName')) $('#assetUploadName').textContent = '尚未选择文件';
  if ($('#assetUploadSubmit')) $('#assetUploadSubmit').disabled = true;
  renderProjectAssets();
  $('#imagePreview').hidden = true;
  $('#imagePreview').removeAttribute('src');
  $('#imageEmpty').hidden = false;
  $('#saveImageAsset').disabled = true;
  $('#videoPreview').hidden = true;
  $('#videoPreview').removeAttribute('src');
  $('#videoEmpty').hidden = false;
  $('#saveVideoAsset').disabled = true;
  $('#exportFlow').disabled = true;
  $('#saveFlowSpec').disabled = true;
}

async function loadProjects() {
  const body = await apiJson('/api/projects');
  state.projects = body.projects || [];
  state.projectId = body.active || state.projectId;
  renderProjectList();
  return body;
}

function renderProjectList() {
  const list = $('#projectList');
  list.innerHTML = '';
  for (const [index, project] of state.projects.entries()) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'project-item';
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', project.active ? 'true' : 'false');
    item.setAttribute('aria-current', project.active ? 'true' : 'false');
    item.tabIndex = project.active || (!state.projects.some((entry) => entry.active) && index === 0) ? 0 : -1;
    const name = document.createElement('b');
    name.textContent = project.name || project.id;
    const meta = document.createElement('small');
    const when = project.lastOpenedAt || project.updatedAt;
    meta.textContent = `${project.exists ? '已有项目内容' : '空项目'}${when ? ` · ${new Date(when).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}`;
    item.append(name, meta);
    if (project.active) {
      const tag = document.createElement('span');
      tag.className = 'cv-tag cv-tag--success';
      tag.textContent = '当前';
      item.appendChild(tag);
    }
    item.addEventListener('click', () => selectProject(project.id));
    list.appendChild(item);
  }
  if (!state.projects.length) {
    const empty = document.createElement('div');
    empty.className = 'cv-empty';
    empty.textContent = '还没有项目';
    list.appendChild(empty);
  }
}

async function selectProject(id) {
  if (id === state.projectId && !state.projectSwitchBusy) { closePopoverLocal('projectMenu'); return; }
  if (state.dirty && !state.projectSwitchBusy && !window.confirm('当前项目有未保存修改。切换项目会丢弃这些修改，确定继续吗？')) return;
  state.projectSwitchQueued = id;
  if (state.projectSwitchBusy) return;
  state.projectSwitchBusy = true;
  try {
    while (state.projectSwitchQueued) {
      const next = state.projectSwitchQueued;
      state.projectSwitchQueued = null;
      await performProjectSelect(next);
    }
  } finally {
    state.projectSwitchBusy = false;
  }
}

async function performProjectSelect(id) {
  const previousId = state.projectId;
  const sequence = ++state.projectSwitchSeq;
  autosaver?.cancel();
  clearBuildPoll();
  abortAsyncWork();
  state.projectEpoch++;
  state.projectId = id;
  window.CVSUI?.projectScope.set(id);
  try {
    await apiJson(`${projectEndpoint(id)}/select`, { method: 'POST' });
    if (sequence !== state.projectSwitchSeq) return;
    await reloadProject({ skipGuard: true });
    if (sequence !== state.projectSwitchSeq) return;
    await loadProjects();
    if (sequence !== state.projectSwitchSeq) return;
    closePopoverLocal('projectMenu');
    toast('项目已切换');
  } catch (error) {
    if (sequence !== state.projectSwitchSeq) return;
    state.projectId = previousId;
    state.projectEpoch++;
    window.CVSUI?.projectScope.set(previousId);
    const info = friendly(error, '切换项目');
    toast(`${info.message} ${info.nextStep}`, true);
  }
}

function closePopoverLocal(id) {
  const target = document.getElementById(id);
  if (!target) return;
  if (window.CVSUI?.closePopover) { window.CVSUI.closePopover(target); return; }
  if (target.dataset.popoverFallback !== undefined) { target.hidden = true; return; }
  if (typeof target.hidePopover === 'function') { try { if (target.matches(':popover-open')) target.hidePopover(); } catch { /* unsupported selector */ } }
}

async function reloadProject({ skipGuard = false } = {}) {
  if (!skipGuard && state.dirty && !window.confirm('当前项目有未保存修改。重载会丢弃这些修改，确定继续吗？')) return;
  autosaver?.cancel();
  clearBuildPoll();
  abortAsyncWork();
  state.projectEpoch++;
  window.CVSUI?.projectScope.set(state.projectId);
  const scope = captureScope();
  state.projectStatus = 'loading';
  state.spec = null;
  state.projectSource = null;
  state.dirty = false;
  state.saveStatus = 'loading';
  resetTransientState();
  const controller = new AbortController();
  state.projectLoadController = controller;
  setProjectReady(false);
  updateSaveState();
  updateProjectName();
  try {
    const loaded = await apiJson(projectEndpoint(state.projectId), { signal: controller.signal });
    if (!isCurrentScope(scope)) return;
    applyLoadedProject(loaded.spec, 'project', loaded.project, loaded.version);
    toast('项目已载入');
    await loadLuts();
    if (!isCurrentScope(scope)) return;
    await restoreBuildJob();
    if (!isCurrentScope(scope)) return;
    maybeRecoverDraft();
  } catch (error) {
    if (controller.signal.aborted || !isCurrentScope(scope)) return;
    state.projectStatus = error.status === 404 ? 'empty' : 'error';
    state.filterStack = [];
    state.saveStatus = state.projectStatus === 'empty' ? 'dirty' : 'error';
    updateSaveState();
    updateProjectName();
    renderFilterStack();
    if (error.status === 404) {
      await loadProjects().catch(() => {});
      if (!isCurrentScope(scope)) return;
      setProjectError('当前项目还没有内容。可以创建设计稿，或显式载入示例；示例不会自动保存。');
    } else {
      const info = friendly(error, '载入项目');
      setProjectError(`${info.message} ${info.nextStep}`, info.detail);
      toast(`${info.message} ${info.nextStep}`, true);
    }
  } finally {
    if (state.projectLoadController === controller) state.projectLoadController = null;
  }
}

async function loadExampleProject() {
  if (state.dirty && !window.confirm('载入示例会替换当前未保存修改，确定继续吗？')) return;
  autosaver?.cancel();
  clearBuildPoll();
  abortAsyncWork();
  state.spec = null;
  state.projectSource = null;
  state.dirty = false;
  resetTransientState();
  state.projectEpoch++;
  const scope = captureScope();
  const controller = new AbortController();
  state.projectLoadController = controller;
  state.buildJob = null;
  state.buildRestoreError = null;
  renderBuildJob(null);
  state.projectStatus = 'loading';
  setProjectReady(false);
  updateSaveState();
  try {
    const loaded = await loadProjectUrl('/fixtures/mini-41s/spec.json', { signal: controller.signal });
    if (!isCurrentScope(scope)) return;
    applyLoadedProject(loaded.spec, 'example');
    toast('已载入示例；尚未保存到项目');
  } catch (error) {
    if (controller.signal.aborted || !isCurrentScope(scope)) return;
    state.projectStatus = 'error';
    updateSaveState();
    const info = friendly(error, '载入示例');
    setProjectError(`${info.message} ${info.nextStep}`, info.detail);
    toast(`${info.message} ${info.nextStep}`, true);
  } finally {
    if (state.projectLoadController === controller) state.projectLoadController = null;
  }
}

async function saveProjectSnapshot(specToSave) {
  const projectId = state.projectId;
  const projectEpoch = state.projectEpoch;
  const revision = state.editRevision;
  state.saveStatus = 'saving';
  state.saveError = null;
  updateSaveState();
  try {
    const query = state.projectVersion ? `?version=${encodeURIComponent(state.projectVersion)}` : '';
    const saved = await apiJson(`${projectEndpoint(projectId)}${query}`, { method: 'PUT', body: specToSave });
    if (projectId !== state.projectId || projectEpoch !== state.projectEpoch) return { ok: true, stale: true };
    state.projectVersion = saved.version || state.projectVersion;
    if (revision === state.editRevision) {
      state.spec = saved.spec || specToSave;
      state.projectSource = 'project';
      state.projectStatus = 'ready';
      state.dirty = false;
      state.saveStatus = 'saved';
      draftStore?.remove(projectId);
      updateProjectName();
    } else {
      state.saveStatus = 'dirty';
    }
    updateSaveState();
    return { ok: true, stale: revision !== state.editRevision, spec: saved.spec };
  } catch (error) {
    if (projectId === state.projectId && projectEpoch === state.projectEpoch) {
      if (error.status === 409 || error.code === 'E_VERSION_CONFLICT') {
        try {
          const latest = await apiJson(projectEndpoint(projectId));
          if (projectId === state.projectId && projectEpoch === state.projectEpoch) state.projectVersion = latest.version || state.projectVersion;
        } catch { /* keep the conflict visible; autosaver will retry once */ }
      }
      state.saveStatus = 'error';
      state.saveError = error;
      updateSaveState();
    }
    throw error;
  }
}

async function persistProject({ silent = false, snapshot = null } = {}) {
  const specToSave = snapshot || state.spec;
  if (!specToSave) {
    if (!silent) toast('当前没有可保存的项目', true);
    return { ok: false, error: new Error('no project spec') };
  }
  try {
    assertSpecSize(specToSave);
    if (!autosaver) throw new Error('自动保存基础设施未加载');
    autosaver.schedule(specToSave);
    const result = await autosaver.flush();
    if (result.ok && !result.stale && !silent) toast('项目已保存');
    if (!result.ok && !silent) {
      const info = friendly(result.error, '保存项目');
      setProjectError(`${info.message} ${info.nextStep}`, info.detail);
      toast(`${info.message} ${info.nextStep}`, true);
    }
    return result;
  } catch (error) {
    if (!silent) {
      const info = friendly(error, '保存项目');
      setProjectError(`${info.message} ${info.nextStep}`, info.detail);
      toast(`${info.message} ${info.nextStep}`, true);
    }
    return { ok: false, error };
  }
}

function maybeRecoverDraft() {
  if (!draftStore || state.projectSource !== 'project' || !state.spec) return;
  const draft = draftStore.read(state.projectId);
  if (!draft || JSON.stringify(draft) === JSON.stringify(state.spec)) return;
  state.pendingDraft = draft;
  $('#draftRecoveryText').textContent = `“${state.spec.meta?.title || state.spec.meta?.name || state.projectId}”有一份比服务器版本更新的浏览器草稿。`;
  showDialog('draftRecovery');
}

function restoreDraft() {
  if (!state.pendingDraft) return;
  state.spec = state.pendingDraft;
  state.pendingDraft = null;
  state.projectSource = 'project';
  markDirty(true, '恢复草稿');
  renderSpecState();
  closeDialog('draftRecovery');
  toast('草稿已恢复，将继续自动保存');
}

function discardDraft() {
  draftStore?.remove(state.projectId);
  state.pendingDraft = null;
  closeDialog('draftRecovery');
}

async function createNewProject(name) {
  if (state.dirty && !window.confirm('当前项目有未保存修改。新建项目会丢弃这些修改，确定继续吗？')) return;
  clearBuildPoll();
  abortAsyncWork();
  try {
    await apiJson('/api/projects', { method: 'POST', body: { name } });
    await loadProjects();
    await reloadProject({ skipGuard: true });
    closeDialog('newProjectDialog');
    toast('项目已创建');
  } catch (error) {
    const info = friendly(error, '创建项目');
    toast(`${info.message} ${info.nextStep}`, true);
  }
}

function clearBuildPoll() {
  if (state.buildPoll) clearTimeout(state.buildPoll);
  state.buildPoll = null;
}

function scheduleBuildPoll(id, scope) {
  clearBuildPoll();
  state.buildPoll = setTimeout(() => { state.buildPoll = null; void refreshBuildJob(id, scope); }, 700);
}

async function refreshBuildJob(id, scope = captureScope()) {
  clearBuildPoll();
  state.buildController?.abort();
  const controller = new AbortController();
  state.buildController = controller;
  try {
    const job = await apiJson(scopedJobUrl(id, '', scope.projectId), { signal: controller.signal });
    if (!isCurrentScope(scope)) return;
    state.buildJob = job;
    state.buildRestoreError = null;
    renderBuildJob(job);
    if (job.status === 'queued' || job.status === 'running') scheduleBuildPoll(id, scope);
  } catch (error) {
    if (!isCurrentScope(scope) || error.name === 'AbortError') return;
    const info = friendly(error, '获取构建进度');
    state.buildJob = state.buildJob || { id, projectId: scope.projectId, status: 'running' };
    state.buildRestoreError = info;
    renderBuildJob(state.buildJob, info);
    scheduleBuildPoll(id, scope);
  } finally {
    if (state.buildController === controller) state.buildController = null;
  }
}

function idempotencyKey(prefix) {
  const random = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}:${random}`;
}

async function startBuild() {
  if (!state.spec) return toast('请先载入或创建一个项目', true);
  if (state.buildLoading) return;
  if (state.buildJob && ['queued', 'running'].includes(state.buildJob.status)) { openBuildCenter(); return; }
  const scope = captureScope();
  toast('构建中心正在准备构建…');
  state.buildLoading = true;
  let requestController = null;
  $('#buildProject').disabled = true;
  try {
    assertSpecSize(state.spec);
    const saved = await persistProject({ silent: true });
    if (!isCurrentScope(scope) || !saved.ok) return;
    if (saved.stale) { toast('构建中心：项目已在保存期间变化，请重新点击构建。', true); return; }
    state.buildIdempotencyKey ||= idempotencyKey('build');
    state.buildController?.abort();
    requestController = new AbortController();
    state.buildController = requestController;
    const body = await apiJson(`/jobs?project=${encodeURIComponent(scope.projectId)}`, {
      method: 'POST',
      headers: { 'Idempotency-Key': state.buildIdempotencyKey },
      body: state.spec,
      signal: requestController.signal,
    });
    if (!isCurrentScope(scope)) return;
    state.buildJob = { id: body.id, projectId: body.projectId || scope.projectId, status: body.status || 'queued' };
    state.buildIdempotencyKey = null;
    state.buildRestoreError = null;
    try { localStorage.setItem(jobStorageKey(scope.projectId), state.buildJob.id); } catch { /* storage optional */ }
    renderBuildJob(state.buildJob);
    openBuildCenter();
    toast('构建中心已启动任务');
    scheduleBuildPoll(state.buildJob.id, scope);
  } catch (error) {
    if (!isCurrentScope(scope) || error.name === 'AbortError') return;
    const info = friendly(error, '启动构建');
    toast(`构建中心：${info.message} ${info.nextStep}`, true);
    renderBuildJob(state.buildJob, info);
  } finally {
    state.buildLoading = false;
    if (state.buildController === requestController) state.buildController = null;
    if (isCurrentScope(scope)) $('#buildProject').disabled = false;
  }
}

async function retryBuild() {
  if (state.retryLoading) return;
  const scope = captureScope();
  const job = state.buildJob;
  if (state.buildRestoreError && (!job || !['failed', 'cancelled'].includes(job.status))) {
    await restoreBuildJob();
    return;
  }
  if (job && ['failed', 'cancelled'].includes(job.status)) {
    state.retryLoading = true;
    let requestController = null;
    $('#retryBuild').disabled = true;
    try {
      state.buildController?.abort();
      requestController = new AbortController();
      state.buildController = requestController;
      const body = await apiJson(`/jobs/${encodeURIComponent(job.id)}/retry?project=${encodeURIComponent(scope.projectId)}`, {
        method: 'POST', headers: { 'Idempotency-Key': `retry:${job.id}` }, signal: requestController.signal,
      });
      if (!isCurrentScope(scope)) return;
      state.buildJob = { id: body.id, projectId: body.projectId || scope.projectId, status: body.status || 'queued' };
      state.buildRestoreError = null;
      try { localStorage.setItem(jobStorageKey(scope.projectId), state.buildJob.id); } catch { /* storage optional */ }
      renderBuildJob(state.buildJob);
      toast('构建中心已重试任务');
      scheduleBuildPoll(state.buildJob.id, scope);
    } catch (error) {
      if (!isCurrentScope(scope)) return;
      const info = friendly(error, '重试构建');
      state.buildRestoreError = info;
      toast(`${info.message} ${info.nextStep}`, true);
      renderBuildJob(state.buildJob || { id: job.id, projectId: scope.projectId, status: 'unknown' }, info);
    } finally {
      state.retryLoading = false;
      if (state.buildController === requestController) state.buildController = null;
      if (isCurrentScope(scope)) renderBuildJob(state.buildJob, state.buildRestoreError);
    }
    return;
  }
  await startBuild();
}

async function cancelBuild() {
  const job = state.buildJob;
  if (!job || !['queued', 'running'].includes(job.status)) return;
  const scope = captureScope();
  $('#cancelBuild').disabled = true;
  try {
    const body = await apiJson(scopedJobUrl(job.id, '', scope.projectId), { method: 'DELETE' });
    if (!isCurrentScope(scope)) return;
    state.buildJob = { ...job, status: body.status || 'cancelled' };
    state.buildRestoreError = null;
    renderBuildJob(state.buildJob);
    toast('构建已取消');
  } catch (error) {
    if (!isCurrentScope(scope)) return;
    const info = friendly(error, '取消构建');
    toast(`${info.message} ${info.nextStep}`, true);
    renderBuildJob(state.buildJob, info);
  } finally {
    if (isCurrentScope(scope)) $('#cancelBuild').disabled = !['queued', 'running'].includes(state.buildJob?.status);
  }
}

async function restoreBuildJob() {
  clearBuildPoll();
  const scope = captureScope();
  state.buildController?.abort();
  const controller = new AbortController();
  state.buildController = controller;
  state.buildJob = null;
  state.buildRestoreError = null;
  state.renderedArtifactJob = null;
  renderBuildJob(null);
  let id = null;
  try { id = localStorage.getItem(jobStorageKey(scope.projectId)); } catch { /* storage optional */ }
  try {
    if (!id) {
      const body = await apiJson(`/jobs?project=${encodeURIComponent(state.projectId)}`, { signal: controller.signal });
      if (!isCurrentScope(scope)) return;
      id = body.jobs?.[0]?.id || null;
    }
    if (!id) return;
    const job = await apiJson(scopedJobUrl(id, '', scope.projectId), { signal: controller.signal });
    if (!isCurrentScope(scope)) return;
    state.buildJob = job;
    renderBuildJob(job);
    if (job.status === 'queued' || job.status === 'running') scheduleBuildPoll(job.id, scope);
  } catch (error) {
    if (!isCurrentScope(scope) || error.name === 'AbortError') return;
    const info = friendly(error, '恢复构建状态');
    state.buildJob = { id: id || 'restore', projectId: scope.projectId, status: 'unknown' };
    state.buildRestoreError = info;
    renderBuildJob(state.buildJob, info);
  } finally {
    if (state.buildController === controller) state.buildController = null;
  }
}

function openBuildCenter() {
  showDialog('buildCenter');
}

function renderBuildJob(job, fetchError = null) {
  const empty = $('#buildEmpty');
  const content = $('#buildContent');
  const buttonLabel = $('#buildProject')?.querySelector('span');
  if (!job) {
    empty.hidden = false;
    content.hidden = true;
    if (buttonLabel) buttonLabel.textContent = '构建';
    return;
  }
  empty.hidden = true;
  content.hidden = false;
  $('#buildProjectName').textContent = state.spec?.meta?.title || state.spec?.meta?.name || state.projectId;
  const status = job.status || 'queued';
  const statusTag = $('#buildStatus');
  statusTag.textContent = statusLabels[status] || status;
  statusTag.className = `cv-tag${status === 'done' ? ' cv-tag--success' : status === 'failed' ? ' cv-tag--danger' : status === 'cancelled' ? ' cv-tag--warning' : ' cv-tag--info'}`;
  $('#buildJobId').textContent = job.id || '—';
  const progress = job.progress || { phase: status, percent: status === 'done' ? 100 : null, note: '等待服务端进度' };
  const hasPercent = Number.isFinite(progress.percent);
  $('#buildPhase').textContent = phaseLabels[progress.phase] || progress.phase || '等待服务端进度';
  $('#buildPercent').textContent = hasPercent ? `${progress.percent}%` : '不确定';
  $('#buildProgressBar').style.width = `${hasPercent ? progress.percent : 0}%`;
  $('#buildProgress').classList.toggle('is-indeterminate', !hasPercent);
  if (hasPercent) {
    $('#buildProgress').setAttribute('aria-valuenow', String(progress.percent));
    $('#buildProgress').setAttribute('aria-valuetext', `${progress.percent}%`);
  } else {
    $('#buildProgress').removeAttribute('aria-valuenow');
    $('#buildProgress').setAttribute('aria-valuetext', `阶段：${$('#buildPhase').textContent}；总体进度暂不可测`);
  }
  $('#buildSegment').textContent = [progress.currentSegment ? `当前段：${progress.currentSegment}` : null, progress.note].filter(Boolean).join(' · ') || '等待编译日志。';
  $('#cancelBuild').disabled = !['queued', 'running'].includes(status);
  $('#retryBuild').disabled = !fetchError && !['failed', 'cancelled'].includes(status);
  if (buttonLabel) buttonLabel.textContent = status === 'running' || status === 'queued' ? '查看构建' : status === 'done' ? '再次构建' : '构建中心';

  const failed = status === 'failed' || Boolean(fetchError);
  $('#buildError').hidden = !failed;
  if (failed) {
    const interrupted = /restarted|interrupted/i.test(job.error || '');
    const where = [job.phase ? `阶段 ${job.phase}` : null, job.failedSegment ? `段 ${job.failedSegment}` : null].filter(Boolean).join(' · ');
    $('#buildErrorText').textContent = fetchError ? fetchError.message : interrupted ? '任务因服务重启而中断' : `构建失败${where ? `：${where}` : ''}`;
    $('#buildNextStep').textContent = fetchError ? fetchError.nextStep : '可重试同一份 spec，或查看日志定位失败段。';
    $('#buildErrorDetail').textContent = fetchError ? fetchError.detail : JSON.stringify({
      errorCode: job.errorCode, phase: job.phase, failedSegment: job.failedSegment,
      failedSegments: job.failedSegments, logPath: job.logPath, detailPath: job.detailPath,
      errorPath: job.errorPath, error: job.error, logTail: job.logTail,
    }, null, 2);
    const locate = $('#locateFailure');
    locate.hidden = !job.specPath;
    if (job.specPath) locate.href = `/app/frames/?spec=${encodeURIComponent(job.specPath)}`;
  }

  const artifacts = Array.isArray(job.artifacts) ? job.artifacts : [];
  $('#buildArtifacts').hidden = !(status === 'done' && artifacts.length);
  if (status === 'done' && artifacts.length && state.renderedArtifactJob !== job.id) renderArtifacts(job, artifacts);
}

function renderArtifacts(job, artifacts) {
  state.renderedArtifactJob = job.id;
  const tabs = $('#artifactTabs');
  const links = $('#artifactLinks');
  tabs.innerHTML = '';
  links.innerHTML = '';
  const playable = artifacts.filter((item) => item.kind === 'video' || item.kind === 'audio');
  const select = (item, { focus = false } = {}) => {
    for (const button of tabs.querySelectorAll('[data-artifact-name]')) {
      const active = button.dataset.artifactName === item.name;
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      button.tabIndex = active ? 0 : -1;
      if (active && focus) button.focus();
    }
    $('#artifactPanel').setAttribute('aria-labelledby', item.name === 'master.mp4' ? 'artifact-tab-master' : `artifact-tab-${item.name.replace(/[^a-z0-9]+/gi, '-')}`);
    const player = $('#artifactPlayer');
    player.src = item.url;
    player.load();
  };
  playable.forEach((item, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'artifact-tab';
    button.id = item.name === 'master.mp4' ? 'artifact-tab-master' : `artifact-tab-${item.name.replace(/[^a-z0-9]+/gi, '-')}`;
    button.dataset.artifactName = item.name;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', 'artifactPanel');
    button.setAttribute('aria-selected', item.name === 'master.mp4' ? 'true' : 'false');
    button.tabIndex = item.name === 'master.mp4' || (!playable.some((entry) => entry.name === 'master.mp4') && index === 0) ? 0 : -1;
    button.textContent = item.name;
    button.addEventListener('click', () => select(item));
    button.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? playable.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + playable.length) % playable.length;
      select(playable[next], { focus: true });
    });
    tabs.appendChild(button);
  });
  for (const item of artifacts) {
    const link = document.createElement('a');
    link.href = item.url;
    link.download = item.name;
    link.textContent = `${item.name} · ${formatBytes(item.bytes)}`;
    links.appendChild(link);
  }
  const review = document.createElement('a');
  review.href = `/app/review/?job=${encodeURIComponent(job.id)}&project=${encodeURIComponent(job.projectId || state.projectId)}`;
  review.textContent = '打开评审 / 帧级评论';
  links.appendChild(review);
  const first = playable.find((item) => item.name === 'master.mp4') || playable[0];
  if (first) select(first);
  else $('#artifactPlayer').removeAttribute('src');
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

async function loadBuildLog() {
  const job = state.buildJob;
  if (!job) return;
  const scope = captureScope();
  state.logController?.abort();
  const controller = new AbortController();
  state.logController = controller;
  $('#buildLogDetails').open = true;
  try {
    const res = await fetch(scopedJobUrl(job.id, '/log', scope.projectId), { cache: 'no-store', signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text() || '日志为空。';
    if (!isCurrentScope(scope)) return;
    $('#buildLog').textContent = text;
  } catch (error) {
    if (!isCurrentScope(scope) || error.name === 'AbortError') return;
    const info = friendly(error, '读取构建日志');
    $('#buildLog').textContent = `${info.message} ${info.nextStep}\n${info.detail}`;
  } finally {
    if (state.logController === controller) state.logController = null;
  }
}

/* ── AI Agent (BYO-LLM): typed spec ops with preview / apply / discard ── */

function agentStatus(text, kind = '') {
  const el = $('#agentStatus');
  if (!el) return;
  el.textContent = text;
  el.className = `status-line${kind ? ` ${kind}` : ''}`;
}

function renderAgentConfig() {
  const badge = $('#agentBadge');
  const hint = $('#agentHint');
  const button = $('#agentPlan');
  if (!badge) return;
  const cfg = state.agent.config;
  if (!cfg) { badge.textContent = '检查中…'; badge.className = 'cv-tag'; return; }
  if (cfg.enabled) {
    badge.textContent = `已启用 · ${cfg.model || cfg.provider || 'LLM'}`;
    badge.className = 'cv-tag cv-tag--success';
    if (hint) hint.hidden = true;
    if (button) button.disabled = !state.spec || state.agent.busy;
  } else {
    badge.textContent = '未配置（默认关闭）';
    badge.className = 'cv-tag';
    if (hint) { hint.hidden = false; if (cfg.hint) hint.textContent = cfg.hint; }
    if (button) button.disabled = true;
  }
  const model = $('#agentModel');
  if (model) model.textContent = cfg.enabled ? `${cfg.provider || ''}${cfg.model ? ` / ${cfg.model}` : ''}` : '—';
}

async function loadAgentConfig() {
  try {
    const res = await getAgentConfig({ projectId: state.projectId });
    state.agent.config = { enabled: res.enabled, provider: res.provider, model: res.model, hasKey: res.hasKey, hint: res.hint };
  } catch (error) {
    state.agent.config = { enabled: false, hint: `读取 Agent 配置失败：${error.message || error}` };
  }
  renderAgentConfig();
}

function fmtAgentValue(v) {
  if (v === undefined) return '（不存在）';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s === undefined ? 'undefined' : String(s).slice(0, 160);
}

function renderAgentResult() {
  const wrap = $('#agentDiff');
  const applyBtn = $('#agentApply');
  const discardBtn = $('#agentDiscard');
  if (!wrap) return;
  const r = state.agent.result;
  if (!r) {
    wrap.innerHTML = '<div class="cv-empty"><span class="cv-empty__icon"><svg class="icon icon--lg" aria-hidden="true"><use href="/lib/ui/icons.svg#icon-command"></use></svg></span><span class="cv-empty__title">还没有改动预览</span><span class="cv-empty__text">输入一句话，助手会生成一份可由你审阅的 spec 修改清单。</span></div>';
    if (applyBtn) applyBtn.disabled = true;
    if (discardBtn) discardBtn.disabled = true;
    return;
  }
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const rows = [];
  if (r.summary) rows.push(`<p class="cv-muted" style="margin:0 0 10px">${esc(r.summary)}</p>`);
  for (const d of (r.diff || [])) {
    rows.push(`<div style="border:1px solid var(--border,#2a2a30);border-radius:10px;padding:9px 10px;margin-bottom:8px;background:rgba(255,255,255,.02)">
      <div style="font-size:12px;color:var(--muted,#9a9aa5);display:flex;justify-content:space-between;gap:8px"><code>${esc(d.op)} ${esc(d.path)}</code><span>${esc(d.before === undefined ? '' : (d.auto ? '自动重排' : '修改'))}</span></div>
      <div style="margin-top:6px;font-size:13px"><span style="color:#ef5f5f;text-decoration:line-through">${esc(fmtAgentValue(d.before))}</span> <span style="color:var(--muted,#9a9aa5)">→</span> <span style="color:#4ec9a0">${esc(fmtAgentValue(d.after))}</span></div>
    </div>`);
  }
  if (!r.diff?.length) rows.push('<p class="cv-muted">助手没有给出任何可应用的修改。</p>');
  for (const issue of (r.issues || [])) {
    rows.push(`<div style="border:1px solid rgba(239,95,95,.45);border-radius:10px;padding:8px 10px;margin-bottom:8px;color:#ef8a8a;font-size:13px"><strong>${esc(issue.code)}</strong> · ${esc(issue.path || '')}<br>${esc(issue.message || '')}</div>`);
  }
  if (r.valid && r.ops?.length) rows.push('<p class="cv-muted" style="margin-top:4px">校验通过：可应用到项目（会走自动保存，可撤销）。</p>');
  else if (!r.valid) rows.push('<p class="cv-muted" style="margin-top:4px">未通过校验，不能应用；请把需求说得更具体后重试。</p>');
  wrap.innerHTML = rows.join('');
  if (applyBtn) applyBtn.disabled = !(r.valid && r.ops?.length) || state.agent.busy;
  if (discardBtn) discardBtn.disabled = state.agent.busy;
}

async function runAgentPlan() {
  if (state.agent.busy) return;
  const message = ($('#agentMessage')?.value || '').trim();
  if (!message) { agentStatus('先写一句你想要的修改。', 'error'); return; }
  if (!state.spec) { agentStatus('当前没有项目可修改。', 'error'); return; }
  if (!state.agent.config?.enabled) { agentStatus('AI 助手未配置（设置 CVS_LLM_BASE_URL / CVS_LLM_MODEL 后重启 cvs ui）。', 'error'); return; }
  state.agent.busy = true;
  state.agent.result = null;
  const agentStarted = Date.now();
  const agentInput = $('#agentMessage');
  if (agentInput) agentInput.disabled = true;
  renderAgentResult();
  renderAgentConfig();
  agentStatus('助手正在生成修改预览…');
  try {
    const res = await planAgent({ message, spec: state.spec, projectId: state.projectId });
    state.agent.result = res.result;
    renderAgentResult();
    const elapsed = ((Date.now() - agentStarted) / 1000).toFixed(1);
    agentStatus(res.result?.valid ? `已生成 ${res.result.ops.length} 项修改（${elapsed}s），请审阅后应用。` : `生成的修改未通过校验（${elapsed}s），请调整描述后重试。`, res.result?.valid ? '' : 'error');
  } catch (error) {
    const info = friendly(error, 'AI 修改');
    agentStatus(`${info.message} ${info.nextStep || ''}`.trim(), 'error');
    toast(info.message, true);
  } finally {
    state.agent.busy = false;
    if (agentInput) agentInput.disabled = false;
    renderAgentConfig();
    renderAgentResult();
  }
}

async function applyAgentPlan() {
  const r = state.agent.result;
  if (!r || !r.valid || !r.ops?.length || state.agent.busy) return;
  state.agent.busy = true;
  renderAgentConfig();
  renderAgentResult();
  agentStatus('应用中…');
  try {
    const out = await applyAgentOps({ spec: state.spec, ops: r.ops, projectId: state.projectId });
    if (!out?.valid) {
      state.agent.result = { ...r, valid: false, issues: out?.issues || [] };
      renderAgentResult();
      agentStatus('应用时校验失败，项目未被改动。', 'error');
      return;
    }
    state.spec = out.candidateSpec;
    state.projectSource = 'project';
    state.agent.result = null;
    renderAgentResult();
    renderSpecState();
    markDirty(true, 'AI 助手修改');
    persistProject({ silent: true }).catch(() => {});
    agentStatus('已应用修改（已进入撤销栈并保存；Ctrl+Z 可撤销）。', 'success');
    toast('已应用 AI 修改');
  } catch (error) {
    const info = friendly(error, '应用 AI 修改');
    agentStatus(`${info.message} ${info.nextStep || ''}`.trim(), 'error');
    toast(info.message, true);
  } finally {
    state.agent.busy = false;
    renderAgentConfig();
    renderAgentResult();
  }
}

function discardAgentPlan() {
  state.agent.result = null;
  renderAgentResult();
  agentStatus('已丢弃预览，项目未变化。');
}

function renderSpecState() {
  state.filterStack = normalizeFilterStack(state.spec?.look?.filters || []);
  state.filterPreset = null;
  updateProjectName();
  populateImageAssets();
  renderProjectAssets();
  renderPresets();
  renderFilterStack();
  if ($('.panel[data-panel="filters"]')?.classList.contains('active')) drawFilterPreview();
}

function applyHistoryState(spec) {
  state.applyingHistory = true;
  state.spec = spec;
  state.projectSource = state.projectSource === 'example' ? 'example' : 'project';
  markDirty(true, '撤销/重做', { record: false });
  renderSpecState();
  state.applyingHistory = false;
}

function undoEdit() {
  const previous = editStack?.undo();
  if (previous === null || previous === undefined) return toast('没有可撤销的编辑');
  applyHistoryState(previous);
  toast('已撤销');
}

function redoEdit() {
  const next = editStack?.redo();
  if (next === null || next === undefined) return toast('没有可重做的编辑');
  applyHistoryState(next);
  toast('已重做');
}

function registerStudioCommands() {
  if (!window.CVSUI?.registerCommand) return;
  window.CVSUI.registerCommand({ id: 'studio-save', label: '保存项目', group: '项目', icon: 'save', keywords: 'save ctrl s', run: () => persistProject() });
  window.CVSUI.registerCommand({ id: 'studio-build', label: '构建当前项目', group: '构建', icon: 'build', keywords: 'build render compile', run: startBuild });
  window.CVSUI.registerCommand({ id: 'studio-build-center', label: '打开构建中心', group: '构建', icon: 'build', keywords: 'progress cancel retry artifact', run: openBuildCenter });
  window.CVSUI.registerCommand({ id: 'studio-undo', label: '撤销编辑', group: '编辑', icon: 'settings', keywords: 'undo ctrl z', run: undoEdit });
  window.CVSUI.registerCommand({ id: 'studio-redo', label: '重做编辑', group: '编辑', icon: 'settings', keywords: 'redo ctrl shift z', run: redoEdit });
  window.CVSUI.registerCommand({ id: 'studio-projects', label: '切换项目', group: '项目', icon: 'folder', keywords: 'project recent switch', run: () => $('#projectMenuButton').click() });
  window.CVSUI.registerCommand({ id: 'studio-new-project', label: '新建项目', group: '项目', icon: 'plus', keywords: 'new project', run: () => showDialog('newProjectDialog') });
  window.CVSUI.registerCommand({ id: 'studio-agent', label: 'AI 助手：修改 spec', group: '编辑', icon: 'command', keywords: 'agent ai llm modify', run: () => { activatePanel('agent'); $('#agentMessage')?.focus(); } });
}

function activatePanel(name) {
  const update = () => {
    $$('.nav-item').forEach((button) => {
      const active = button.dataset.panel === name;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      button.tabIndex = active ? 0 : -1;
    });
    $$('.panel').forEach((panel) => panel.classList.toggle('active', panel.dataset.panel === name));
    if (name === 'filters' && state.spec) drawFilterPreview();
    if (name === 'agent') { renderAgentResult(); loadAgentConfig(); }
  };
  if (window.CVSUI?.withViewTransition) window.CVSUI.withViewTransition(update);
  else update();
}

async function loadProviders() {
  try {
    state.providers = await listProviders();
    for (const [selectId, kind] of [['#imageProvider', 'image'], ['#videoProvider', 'video']]) {
      const select = $(selectId);
      const current = select.value;
      select.innerHTML = '';
      for (const p of state.providers.filter((x) => x.kind === kind)) {
        const option = document.createElement('option');
        option.value = p.id;
        option.textContent = `${p.id}${p.available ? '' : ' · 未配置'}${p.note ? ` · ${p.note}` : ''}`;
        option.disabled = !p.available;
        select.appendChild(option);
      }
      if ([...select.options].some((o) => o.value === current && !o.disabled)) select.value = current;
    }
  } catch (error) {
    toast(errorText(error, '加载 Provider 列表'), true);
  }
}

async function runAssetSearch() {
  if (!state.spec) return toast('请先载入或创建一个项目', true);
  const provider = $('#assetProvider').value;
  const query = $('#assetQuery').value.trim();
  const seq = ++state.searchSeq;
  const scope = captureScope();
  state.searchController?.abort();
  const controller = new AbortController();
  state.searchController = controller;
  const button = $('#assetSearch');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  status('#assetStatus', '搜索中…');
  try {
    const result = await searchAssets({ provider, query, page: 1, pageSize: 18, projectId: scope.projectId, signal: controller.signal });
    if (seq !== state.searchSeq || !isCurrentScope(scope)) return;
    renderAssets(result.items || []);
    status('#assetStatus', `${result.items?.length || 0} 个结果 · ${provider}`, 'ok');
  } catch (error) {
    if (seq !== state.searchSeq || !isCurrentScope(scope)) return;
    const message = /超时/.test(error.message) ? '素材搜索超时（12 秒），请重试或切换来源。' : '素材源暂时不可用，请稍后重试或切换来源。';
    status('#assetStatus', message, 'error');
    $('#assetStatus').title = String(error.stack || error.message || error);
    toast(message, true);
  } finally {
    if (seq === state.searchSeq && isCurrentScope(scope)) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
}

function renderAssets(items) {
  const grid = $('#assetGrid');
  grid.innerHTML = '';
  if (!items.length) {
    grid.innerHTML = '<div class="cv-empty"><span class="cv-empty__icon"><svg class="icon icon--lg" aria-hidden="true"><use href="/lib/ui/icons.svg#icon-search"></use></svg></span><span class="cv-empty__title">没有找到匹配素材</span><span class="cv-empty__text">换个关键词或来源试试，也可以先在图像实验室生成一张画面。</span><span class="cv-empty__actions"><button class="cv-btn cv-btn--secondary" type="button" data-goto-panel="image">前往图像实验室</button></span></div>';
    return;
  }
  for (const item of items) {
    const card = document.createElement('article');
    card.className = 'asset-card';
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = item.thumbnail || item.url;
    img.alt = item.title || 'asset';
    img.referrerPolicy = 'no-referrer';
    const body = document.createElement('div');
    body.className = 'asset-body';
    const title = document.createElement('div');
    title.className = 'asset-title';
    title.textContent = item.title || 'untitled';
    title.title = item.title || '';
    const meta = document.createElement('div');
    meta.className = 'asset-meta';
    const source = document.createElement('span'); source.textContent = item.source || 'unknown';
    const license = document.createElement('span'); license.textContent = item.license || 'unknown';
    meta.append(source, license);
    const actions = document.createElement('div');
    actions.className = 'asset-actions';
    const importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.className = 'primary';
    importBtn.textContent = '导入项目';
    importBtn.addEventListener('click', async () => {
      const scope = captureScope();
      state.generationController?.abort();
      const controller = new AbortController();
      state.generationController = controller;
      importBtn.disabled = true;
      importBtn.textContent = '导入中…';
      try {
        const asset = await importAsset(item.url, { projectId: scope.projectId, signal: controller.signal });
        if (!isCurrentScope(scope)) return;
        addAsset({ ...asset, id: item.id, source: item.source, meta: { title: item.title, license: item.license, creator: item.creator, originalUrl: item.url } });
        toast('素材已导入项目');
      } catch (error) { if (isCurrentScope(scope) && error.name !== 'AbortError') toast(errorText(error, '导入素材'), true); }
      finally {
        if (state.generationController === controller) state.generationController = null;
        if (isCurrentScope(scope)) { importBtn.disabled = false; importBtn.textContent = '导入项目'; }
      }
    });
    const useBtn = document.createElement('button');
    useBtn.type = 'button';
    useBtn.className = 'ghost';
    useBtn.textContent = '预览';
    useBtn.addEventListener('click', () => {
      state.filterImage = item.thumbnail || item.url;
      activatePanel('filters');
    });
    actions.append(importBtn, useBtn);
    body.append(title, meta, actions);
    card.append(img, body);
    grid.appendChild(card);
  }
}

async function runImageGeneration() {
  const prompt = $('#imagePrompt').value.trim();
  if (!prompt) return toast('请先填写 Prompt', true);
  const scope = captureScope();
  state.generationController?.abort();
  const controller = new AbortController();
  state.generationController = controller;
  const btn = $('#generateImage');
  btn.disabled = true;
  status('#imageStatus', '生成中… Provider 可能需要几十秒。');
  try {
    const result = await generateImage({
      provider: $('#imageProvider').value,
      prompt,
      negative: $('#imageNegative').value,
      width: Number($('#imageWidth').value),
      height: Number($('#imageHeight').value),
      seed: $('#imageSeed').value ? Number($('#imageSeed').value) : null,
      projectId: scope.projectId,
      signal: controller.signal,
    });
    if (!isCurrentScope(scope)) return;
    state.imageResult = result;
    const img = $('#imagePreview');
    img.src = result.file.url;
    img.hidden = false;
    $('#imageEmpty').hidden = true;
    $('#imageMeta').textContent = `${result.file.mime} · ${(result.file.bytes / 1024).toFixed(0)} KB · ${result.provider}`;
    $('#saveImageAsset').disabled = false;
    status('#imageStatus', `完成 · ${result.file.path}`, 'ok');
  } catch (error) {
    if (!isCurrentScope(scope) || error.name === 'AbortError') return;
    statusError('#imageStatus', error, '生成图像');
  } finally {
    if (state.generationController === controller) state.generationController = null;
    if (isCurrentScope(scope)) btn.disabled = false;
  }
}

function saveImageAsset() {
  if (!state.spec || !state.imageResult) return;
  addAsset({
    id: `gen-image-${state.imageResult.file.sha256.slice(0, 10)}`,
    path: state.imageResult.file.path,
    sha256: state.imageResult.file.sha256,
    kind: 'image',
    source: state.imageResult.provider,
    provider: state.imageResult.provider,
    meta: state.imageResult.meta,
  });
  toast('图像已加入项目资产');
}

function populateImageAssets() {
  const select = $('#videoImage');
  if (!select) return;
  const current = select.value;
  const images = (state.spec?.assets || []).filter((a) => assetKind(a) === 'image');
  if (state.imageResult) images.push({ id: 'current-generated', path: state.imageResult.file.path, meta: { title: 'Current generated image' } });
  select.innerHTML = '';
  for (const asset of images) {
    const option = document.createElement('option');
    option.value = asset.path;
    option.textContent = asset.meta?.title || asset.path;
    select.appendChild(option);
  }
  if ([...select.options].some((o) => o.value === current)) select.value = current;
}

function commitFilterStack() {
  if (!state.spec) return;
  state.spec.look = state.spec.look || {};
  state.spec.look.filters = normalizeFilterStack(state.filterStack);
  markDirty();
}

function updatePresetSelection() {
  for (const button of $$('#presetGrid .preset')) {
    const active = button.dataset.preset === state.filterPreset;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function renderPresets() {
  const grid = $('#presetGrid');
  grid.innerHTML = '';
  for (const preset of FILTER_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `preset${state.filterPreset === preset.id ? ' active' : ''}`;
    btn.dataset.preset = preset.id;
    btn.disabled = !state.spec;
    btn.setAttribute('aria-pressed', state.filterPreset === preset.id ? 'true' : 'false');
    const b = document.createElement('b'); b.textContent = preset.name;
    const small = document.createElement('small'); small.textContent = `${preset.description} · ${preset.license || 'unknown'}`;
    btn.append(b, small);
    btn.addEventListener('click', () => {
      if (!state.spec) return;
      state.filterPreset = preset.id;
      state.filterStack = normalizeFilterStack(preset.stack);
      commitFilterStack();
      updatePresetSelection(); renderFilterStack(); drawFilterPreview();
    });
    grid.appendChild(btn);
  }
}

async function loadLuts() {
  const scope = captureScope();
  try {
    const luts = await listLuts({ projectId: scope.projectId, signal: state.generationController?.signal });
    if (!isCurrentScope(scope)) return;
    state.luts = luts;
    renderLuts();
  } catch (error) {
    if (!isCurrentScope(scope) || error.name === 'AbortError') return;
    statusError('#lutStatus', error, '加载 LUT 列表');
  }
}

function renderLuts() {
  const wrap = $('#lutList');
  wrap.innerHTML = '';
  if (!state.luts.length) {
    wrap.innerHTML = '<div class="cv-empty"><span class="cv-empty__icon"><svg class="icon icon--lg" aria-hidden="true"><use href="/lib/ui/icons.svg#icon-palette"></use></svg></span><span class="cv-empty__title">尚未导入 LUT</span><span class="cv-empty__text">导入 .cube 文件后，可在这里应用并保留许可信息。</span></div>';
    return;
  }
  for (const lut of state.luts) {
    const row = document.createElement('div');
    row.className = 'lut-item';
    const body = document.createElement('div');
    const title = document.createElement('b'); title.textContent = lut.name || lut.path;
    const meta = document.createElement('small');
    meta.textContent = `${lut.author || '未知作者'} · ${lut.license || '未知许可'} · ${lut.allowRedistribution ? '可再分发' : '仅本机'}`;
    body.append(title, meta);
    const actions = document.createElement('div');
    actions.className = 'lut-actions';
    if (lut.sourceUrl) {
      const source = document.createElement('a'); source.href = lut.sourceUrl; source.target = '_blank'; source.rel = 'noreferrer'; source.textContent = '来源';
      actions.appendChild(source);
    }
    if (lut.licenseUrl) {
      const license = document.createElement('a'); license.href = lut.licenseUrl; license.target = '_blank'; license.rel = 'noreferrer'; license.textContent = '许可';
      actions.appendChild(license);
    }
    const apply = document.createElement('button'); apply.type = 'button'; apply.className = 'ghost'; apply.textContent = '应用';
    apply.addEventListener('click', () => applyLut(lut));
    actions.appendChild(apply);
    row.append(body, actions);
    wrap.appendChild(row);
  }
}

function applyLut(lut) {
  if (!state.spec) return toast('请先载入或创建一个项目', true);
  const item = {
    type: 'lut', amount: 1, path: lut.path, sha256: lut.sha256,
    name: lut.name, author: lut.author, sourceUrl: lut.sourceUrl,
    license: lut.license, licenseUrl: lut.licenseUrl,
    allowRedistribution: lut.allowRedistribution === true,
  };
  const existing = state.filterStack.findIndex((f) => f.type === 'lut' && f.path === lut.path);
  if (existing >= 0) state.filterStack.splice(existing, 1);
  state.filterStack.push(item);
  state.filterPreset = null;
  commitFilterStack(); updatePresetSelection(); renderFilterStack(); drawFilterPreview();
  toast(`已应用 LUT：${lut.name || lut.path}`);
}

async function runLutImport() {
  if (!state.lutFile) return toast('请先选择 .cube 文件', true);
  const scope = captureScope();
  state.generationController?.abort();
  const controller = new AbortController();
  state.generationController = controller;
  const button = $('#lutImport');
  button.disabled = true;
  status('#lutStatus', '导入中…');
  try {
    const content = await state.lutFile.text();
    const lut = await importLut({
      filename: state.lutFile.name,
      content,
      name: $('#lutName').value || state.lutFile.name.replace(/\.cube$/i, ''),
      author: $('#lutAuthor').value,
      sourceUrl: $('#lutSourceUrl').value,
      license: $('#lutLicense').value,
      licenseUrl: $('#lutLicenseUrl').value,
      allowRedistribution: $('#lutAllowRedistribution').checked,
    }, { projectId: scope.projectId, signal: controller.signal });
    if (!isCurrentScope(scope)) return;
    state.luts = [lut, ...state.luts.filter((x) => x.sha256 !== lut.sha256)];
    renderLuts();
    applyLut(lut);
    status('#lutStatus', `已导入 · ${lut.lutSize}³ · ${lut.bytes} bytes`, 'ok');
  } catch (error) {
    if (!isCurrentScope(scope) || error.name === 'AbortError') return;
    statusError('#lutStatus', error, '导入 LUT');
  } finally {
    if (state.generationController === controller) state.generationController = null;
    if (isCurrentScope(scope)) button.disabled = false;
  }
}

function renderFilterStack() {
  const list = $('#filterStack');
  list.innerHTML = '';
  if (!state.filterStack.length) {
    list.innerHTML = '<span class="muted">空栈 = 原样输出</span>';
    return;
  }
  state.filterStack.forEach((f, i) => {
    const row = document.createElement('div');
    row.className = 'stack-item';
    const label = document.createElement('span');
    label.textContent = f.type === 'lut'
      ? `lut  ${f.name || f.path}  ${f.license ? `· ${f.license}` : ''}`
      : `${f.type}  ${Number(f.amount).toFixed(3)}${f.path ? `  ${f.path}` : ''}`;
    const del = document.createElement('button');
    del.type = 'button'; del.textContent = '×'; del.title = '移除';
    del.addEventListener('click', () => { state.filterStack.splice(i, 1); state.filterPreset = null; commitFilterStack(); updatePresetSelection(); renderFilterStack(); drawFilterPreview(); });
    row.append(label, del); list.appendChild(row);
  });
}

async function loadFilterImage() {
  if (state.filterImage) return state.filterImage;
  const asset = (state.spec?.assets || []).find((a) => assetKind(a) === 'image');
  if (asset) state.filterImage = `/${asset.path.replace(/^\/+/, '')}`;
  else state.filterImage = '/assets/card-tiles.jpg';
  return state.filterImage;
}

async function drawFilterPreview() {
  const canvas = $('#filterCanvas');
  if (!canvas) return;
  const scope = captureScope();
  const ctx = canvas.getContext('2d');
  try {
    const src = await loadFilterImage();
    const img = new Image();
    img.src = src;
    await img.decode();
    if (!isCurrentScope(scope)) return;
    const w = canvas.width, h = canvas.height;
    const scale = Math.max(w / img.width, h / img.height);
    const dw = img.width * scale, dh = img.height * scale;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
    applyFilterStack(ctx, state.filterStack, { width: w, height: h, time: 0.5 });
    $('#filterMeta').textContent = state.filterStack.length ? `${state.filterStack.length} 个滤镜` : '原图';
  } catch (error) {
    if (!isCurrentScope(scope)) return;
    const styles = getComputedStyle(document.documentElement);
    ctx.fillStyle = styles.getPropertyValue('--stage').trim() || '#0a0a0c';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = styles.getPropertyValue('--stage-muted').trim() || '#c2c2cf';
    ctx.font = '16px sans-serif';
    ctx.fillText('预览图加载失败', 24, 40);
  }
}

function saveFilters() {
  commitFilterStack();
  toast('滤镜栈已写入 spec.look.filters');
}

async function runVideoGeneration() {
  if (!state.spec) return toast('请先载入或创建一个项目', true);
  const image = $('#videoImage').value;
  if (!image) return toast('请先加入一张图像资产', true);
  const scope = captureScope();
  state.generationController?.abort();
  const controller = new AbortController();
  state.generationController = controller;
  const btn = $('#generateVideo');
  btn.disabled = true;
  status('#videoStatus', '生成中…');
  try {
    const result = await generateVideo({
      provider: $('#videoProvider').value,
      prompt: $('#videoPrompt').value,
      image,
      duration: Number($('#videoDuration').value),
      fps: Number($('#videoFps').value),
      width: 1280,
      height: 720,
      zoom: Number($('#videoZoom').value),
      projectId: scope.projectId,
      signal: controller.signal,
    });
    if (!isCurrentScope(scope)) return;
    state.videoResult = result;
    const video = $('#videoPreview');
    video.src = result.file.url;
    video.hidden = false;
    $('#videoEmpty').hidden = true;
    $('#videoMeta').textContent = `${result.file.mime} · ${(result.file.bytes / 1024).toFixed(0)} KB · ${result.provider} · zoom ${result.meta.zoom}`;
    $('#saveVideoAsset').disabled = false;
    status('#videoStatus', `完成 · ${result.file.path}`, 'ok');
  } catch (error) {
    if (!isCurrentScope(scope) || error.name === 'AbortError') return;
    statusError('#videoStatus', error, '生成视频');
  } finally {
    if (state.generationController === controller) state.generationController = null;
    if (isCurrentScope(scope)) btn.disabled = false;
  }
}

function saveVideoAsset() {
  if (!state.spec || !state.videoResult) return;
  addAsset({
    id: `gen-video-${state.videoResult.file.sha256.slice(0, 10)}`,
    path: state.videoResult.file.path,
    sha256: state.videoResult.file.sha256,
    kind: 'video',
    source: state.videoResult.provider,
    provider: state.videoResult.provider,
    meta: state.videoResult.meta,
  });
  toast('视频已加入项目资产');
}

function runFlowPlan() {
  if (!state.spec) return toast('请先载入或创建一个项目', true);
  const brief = $('#flowBrief').value.trim();
  if (!brief) return toast('请先填写 Creative brief', true);
  try {
    const result = planWorkflow({
      brief,
      duration: Number($('#flowDuration').value),
      platform: $('#flowPlatform').value,
      style: $('#flowStyle').value || null,
      audience: $('#flowAudience').value || null,
      cta: $('#flowCta').value || null,
    });
    state.flowResult = result;
    renderFlow(result);
    status('#flowStatus', `完成 · ${result.shots.length} 个镜头 · 工作流已就绪`, 'ok');
  } catch (error) {
    status('#flowStatus', error.message, 'error');
  }
}

function renderFlow(result) {
  const wrap = $('#flowNodes');
  wrap.innerHTML = '';
  const order = topoSort(result.workflow);
  const nodes = new Map(result.workflow.nodes.map((n) => [n.id, n]));
  order.forEach((id, i) => {
    const n = nodes.get(id);
    const row = document.createElement('div');
    row.className = 'flow-node';
    const idx = document.createElement('span'); idx.className = 'idx'; idx.textContent = String(i + 1).padStart(2, '0');
    const body = document.createElement('div');
    const b = document.createElement('b'); b.textContent = n.title;
    const small = document.createElement('small'); small.textContent = n.type;
    body.append(b, small);
    const st = document.createElement('span'); st.className = `state ${n.status === 'blocked' ? 'blocked' : ''}`;
    st.textContent = ({ done: '已完成', ready: '待执行', blocked: '阻塞' })[n.status] || n.status;
    row.append(idx, body, st); wrap.appendChild(row);
  });
  $('#flowMeta').textContent = `${result.workflow.nodes.length} 个节点 · 依赖有效`;
  $('#exportFlow').disabled = false;
  $('#saveFlowSpec').disabled = false;
}

function exportFlow() {
  if (!state.flowResult) return;
  const blob = new Blob([JSON.stringify(state.flowResult, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'workflow.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function saveFlowSpec() {
  if (!state.flowResult || !state.spec) return;
  state.spec = mergeWorkflowSpec(state.spec, state.flowResult.spec);
  state.projectSource = 'project';
  state.filterStack = normalizeFilterStack(state.spec.look?.filters || []);
  updateProjectName(); markDirty(true, '工作流已写入项目'); populateImageAssets(); renderProjectAssets(); renderFilterStack(); drawFilterPreview();
  toast('工作流已写入当前项目，资产与 BGM/Logo 绑定已保留');
}

function inferUploadKind(file) {
  const mime = String(file?.type || '');
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('image/')) return 'image';
  const ext = String(file?.name || '').toLowerCase().match(/\.[a-z0-9]+$/)?.[0];
  if (['.wav', '.mp3', '.m4a', '.ogg', '.flac'].includes(ext)) return 'audio';
  if (['.mp4', '.webm', '.mov'].includes(ext)) return 'video';
  if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) return 'image';
  return '';
}

function selectUploadFile() {
  const file = $('#assetUpload').files?.[0] || null;
  state.uploadFile = file;
  $('#assetUploadName').textContent = file ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MiB` : '尚未选择文件';
  $('#assetUploadSubmit').disabled = !file || !state.spec;
  if (!file) status('#assetUploadStatus', '文件只写入当前项目，不会自动发送到外部 Provider。');
}

function setUploadBusy(busy) {
  for (const id of ['assetUploadChoose', 'assetUpload', 'assetUploadKind', 'assetUploadLicense', 'assetUploadCreator', 'assetUploadSourceUrl', 'assetUploadSubmit']) {
    const control = document.getElementById(id);
    if (control) control.disabled = busy;
  }
  const cancel = $('#assetUploadCancel');
  if (cancel) cancel.disabled = !busy;
}

async function runAssetUpload() {
  const file = state.uploadFile;
  if (!file) return toast('请先选择一个本地文件', true);
  if (!state.spec) return toast('请先载入或创建一个项目', true);
  if (file.size > 64 * 1024 * 1024) return toast('单个资产不能超过 64 MiB', true);
  const selected = $('#assetUploadKind').value;
  const kind = selected === 'auto' ? inferUploadKind(file) : selected;
  if (!kind) return toast('无法识别文件类型，请手动选择资产类型', true);
  const license = $('#assetUploadLicense').value;
  const creator = $('#assetUploadCreator').value.trim();
  const sourceUrl = $('#assetUploadSourceUrl').value.trim();
  if (license === 'CC BY' && (!creator || !sourceUrl)) return toast('CC BY 素材必须填写作者 / 归属和来源 URL', true);
  const scope = captureScope();
  state.uploadController?.abort();
  const controller = new AbortController();
  state.uploadController = controller;
  setUploadBusy(true);
  status('#assetUploadStatus', `正在上传 ${file.name}…`);
  try {
    const asset = await uploadAsset(file, {
      kind,
      projectId: scope.projectId,
      signal: controller.signal,
      metadata: { license, creator, sourceUrl },
    });
    if (!isCurrentScope(scope)) return;
    const saved = addAsset(asset);
    status('#assetUploadStatus', `已加入项目：${saved.path} · SHA-256 ${String(saved.hash || '').slice(0, 12)}…`, 'success');
    toast('资产已上传并加入当前项目');
    if (state.uploadFile === file) {
      state.uploadFile = null;
      $('#assetUpload').value = '';
      $('#assetUploadName').textContent = '尚未选择文件';
    }
  } catch (error) {
    if (!isCurrentScope(scope)) return;
    if (controller.signal.aborted) status('#assetUploadStatus', '上传已取消。');
    else statusError('#assetUploadStatus', error, '上传资产');
  } finally {
    const ownsController = state.uploadController === controller;
    if (ownsController) {
      state.uploadController = null;
      if (isCurrentScope(scope)) {
        setUploadBusy(false);
        $('#assetUploadSubmit').disabled = !state.uploadFile || !state.spec;
      }
    }
  }
}

function bindEvents() {
  const tabs = $$('.nav-item');
  tabs.forEach((btn, index) => {
    btn.addEventListener('click', () => activatePanel(btn.dataset.panel));
    btn.addEventListener('keydown', (event) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next].focus();
      activatePanel(tabs[next].dataset.panel);
    });
  });
  const projectList = $('#projectList');
  $('#agentPlan')?.addEventListener('click', runAgentPlan);
  $$('[data-agent-suggest]').forEach((chip) => chip.addEventListener('click', () => {
    const input = $('#agentMessage');
    if (!input || state.agent.busy) return;
    input.value = chip.dataset.agentSuggest || '';
    runAgentPlan();
  }));
  $('#agentMessage')?.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); runAgentPlan(); }
  });
  $('#agentApply')?.addEventListener('click', applyAgentPlan);
  $('#agentDiscard')?.addEventListener('click', discardAgentPlan);
  $('#agentClear')?.addEventListener('click', () => { const m = $('#agentMessage'); if (m) m.value = ''; discardAgentPlan(); });
  projectList.addEventListener('keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = [...projectList.querySelectorAll('[role="menuitemradio"]')];
    if (!items.length) return;
    event.preventDefault();
    const current = Math.max(0, items.indexOf(document.activeElement));
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items.forEach((item, index) => { item.tabIndex = index === next ? 0 : -1; });
    items[next].focus();
  });
  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-goto-panel]');
    if (button) activatePanel(button.dataset.gotoPanel);
    const closer = event.target.closest('[data-close-dialog]');
    if (closer) closeDialog(closer.dataset.closeDialog);
    const link = event.target.closest('a[href]');
    if (link && link.origin === window.location.origin && link.getAttribute('href')?.startsWith('/app/') && window.CVSUI?.shouldBlockUnload(state)) {
      if (!window.confirm('当前项目有未保存修改。离开会丢弃这些修改，确定继续吗？')) event.preventDefault();
    }
  });
  $('#reloadProject').addEventListener('click', () => reloadProject());
  $('#retryProject').addEventListener('click', () => reloadProject());
  $('#loadExampleProject').addEventListener('click', loadExampleProject);
  $('#saveProject').addEventListener('click', () => persistProject());
  $('#newProjectButton').addEventListener('click', () => { closePopoverLocal('projectMenu'); showDialog('newProjectDialog'); });
  $('#newProjectForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const name = $('#newProjectName').value.trim();
    if (name) createNewProject(name);
  });
  $('#restoreDraft').addEventListener('click', restoreDraft);
  $('#discardDraft').addEventListener('click', discardDraft);
  window.addEventListener('beforeunload', (event) => {
    if (!window.CVSUI?.shouldBlockUnload(state)) return;
    event.preventDefault();
    event.returnValue = '';
  });
  $('#buildProject').addEventListener('click', startBuild);
  $('#cancelBuild').addEventListener('click', cancelBuild);
  $('#retryBuild').addEventListener('click', retryBuild);
  $('#viewBuildLog').addEventListener('click', loadBuildLog);
  window.CVSUI?.onEdit?.(({ direction, state: nextSpec }) => {
    if (direction === 'undo' || direction === 'redo') applyHistoryState(nextSpec);
  });
  $('#assetSearch').addEventListener('click', runAssetSearch);
  $('#assetQuery').addEventListener('keydown', (e) => { if (e.key === 'Enter') runAssetSearch(); });
  $('#assetUploadChoose').addEventListener('click', () => $('#assetUpload').click());
  $('#assetUpload').addEventListener('change', selectUploadFile);
  $('#assetUploadKind').addEventListener('change', () => { state.uploadKind = $('#assetUploadKind').value; });
  $('#assetUploadSubmit').addEventListener('click', runAssetUpload);
  $('#assetUploadCancel').addEventListener('click', () => {
    state.uploadController?.abort();
    status('#assetUploadStatus', '正在取消上传…');
  });
  $('#generateImage').addEventListener('click', runImageGeneration);
  $('#saveImageAsset').addEventListener('click', saveImageAsset);
  $('#resetFilters').addEventListener('click', () => { state.filterStack = []; state.filterPreset = null; commitFilterStack(); updatePresetSelection(); renderFilterStack(); drawFilterPreview(); });
  $('#saveFilters').addEventListener('click', saveFilters);
  $('#lutChoose').addEventListener('click', () => $('#lutFile').click());
  $('#lutFile').addEventListener('change', () => {
    state.lutFile = $('#lutFile').files?.[0] || null;
    $('#lutFileName').textContent = state.lutFile?.name || '未选择文件';
    if (state.lutFile && !$('#lutName').value) $('#lutName').value = state.lutFile.name.replace(/\.cube$/i, '');
  });
  $('#lutImport').addEventListener('click', runLutImport);
  $('#generateVideo').addEventListener('click', runVideoGeneration);
  $('#saveVideoAsset').addEventListener('click', saveVideoAsset);
  $('#planFlow').addEventListener('click', runFlowPlan);
  $('#exportFlow').addEventListener('click', exportFlow);
  $('#saveFlowSpec').addEventListener('click', saveFlowSpec);
  window.CVSUI?.registerShortcut('Ctrl+S', (event) => { event.preventDefault(); persistProject(); }, { allowInEditable: true });
}

async function init() {
  bindEvents();
  registerStudioCommands();
  setProjectReady(false);
  renderPresets();
  renderBuildJob(null);
  const params = new URLSearchParams(window.location.search);
  const requestedPanel = params.get('panel') || window.location.hash.replace(/^#/, '');
  const brief = params.get('brief');
  if (brief) $('#flowBrief').value = brief;
  const style = params.get('style');
  if (style) $('#flowStyle').value = style;
  if (['assets', 'image', 'filters', 'video', 'flow', 'agent'].includes(requestedPanel)) activatePanel(requestedPanel);
  await loadProjects().catch(() => {});
  await loadProviders();
  await loadAgentConfig();
  await reloadProject({ skipGuard: true });
}

init();
