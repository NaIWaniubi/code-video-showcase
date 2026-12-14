import {
  listBrowserProfiles,
  createBrowserProfile,
  deleteBrowserProfile,
  openBrowserSession,
  closeBrowserSession,
  saveBrowserState,
  readBrowserHistory,
  listBotRuns,
  getBotRun,
  createBotRun,
  cancelBotRun,
  resumeBotRun,
  retryBotRun,
  getBotRunEvents,
} from '/app/shared/browser-api.mjs';
import { createDefaultTask, parseTaskDraft, planTaskDraft, stepStatusLabel } from './task.mjs';

const $ = (id) => document.getElementById(id);
const dom = {
  apiStatus: $('apiStatus'),
  globalError: $('globalError'),
  globalErrorTitle: $('globalErrorTitle'),
  globalErrorText: $('globalErrorText'),
  refreshAll: $('refreshAll'),
  copyMcpConfig: $('copyMcpConfig'),
  mcpCopyStatus: $('mcpCopyStatus'),
  globalErrorRetry: $('globalErrorRetry'),
  profileCount: $('profileCount'),
  profilesLoading: $('profilesLoading'),
  profileList: $('profileList'),
  profileEmpty: $('profileEmpty'),
  profileEmptyAction: $('profileEmptyAction'),
  profileEmptyCommand: $('profileEmptyCommand'),
  createProfileForm: $('createProfileForm'),
  profileNameInput: $('profileNameInput'),
  selectedProfileSummary: $('selectedProfileSummary'),
  headlessMode: $('headlessMode'),
  headlessHint: $('headlessHint'),
  sessionBadge: $('sessionBadge'),
  sessionEmpty: $('sessionEmpty'),
  sessionActive: $('sessionActive'),
  sessionProfile: $('sessionProfile'),
  sessionMode: $('sessionMode'),
  sessionAttached: $('sessionAttached'),
  historySearch: $('historySearch'),
  historySummary: $('historySummary'),
  historyCorrupt: $('historyCorrupt'),
  historyLoading: $('historyLoading'),
  historyTimeline: $('historyTimeline'),
  historyEmpty: $('historyEmpty'),
  eventLog: $('eventLog'),
  clearEvents: $('clearEvents'),
  taskEditor: $('taskEditor'),
  taskValidation: $('taskValidation'),
  formatTask: $('formatTask'),
  resetTask: $('resetTask'),
  runLoading: $('runLoading'),
  runList: $('runList'),
  runEmpty: $('runEmpty'),
  refreshRuns: $('refreshRuns'),
  runDetail: $('runDetail'),
  runDetailTitle: $('runDetailTitle'),
  runDetailMeta: $('runDetailMeta'),
  runDetailStatus: $('runDetailStatus'),
  runSteps: $('runSteps'),
  resumeRun: $('resumeRun'),
  retryRun: $('retryRun'),
  cancelRun: $('cancelRun'),
  refreshEvents: $('refreshEvents'),
  confirmDialog: $('confirmDialog'),
  confirmTitle: $('confirmTitle'),
  confirmMessage: $('confirmMessage'),
  confirmAccept: $('confirmAccept'),
  confirmCancel: $('confirmCancel'),
  noticeDialog: $('noticeDialog'),
  noticeTitle: $('noticeTitle'),
  noticeMessage: $('noticeMessage'),
};

const state = {
  serviceState: 'connecting',
  repositoryRoot: null,
  profiles: [],
  selectedProfileName: null,
  session: null,
  history: [],
  historyTotal: 0,
  runs: [],
  selectedRunId: null,
  events: [],
  seenEventKeys: new Map(),
  eventsUnavailableRuns: new Set(),
  taskDirty: false,
  pollTimer: null,
  pollInFlight: false,
  historySequence: 0,
};

const RUN_POLL_INTERVAL_MS = 3000;
const ACTIVE_RUN_STATUSES = new Set(['queued', 'running']);
const TERMINAL_RUN_STATUSES = new Set(['done', 'failed', 'cancelled']);

const ACTION_LABELS = {
  navigate: '打开页面',
  click: '点击元素',
  type: '填写内容',
  extract: '读取页面',
  screenshot: '保存截图',
  wait: '等待页面',
  back: '返回上一页',
  forward: '前进一页',
  assert: '页面断言',
  inspect: '诊断证据',
  select: '下拉选择',
  press: '键盘按键',
};
const RUN_STATUS_LABELS = {
  queued: '排队中',
  running: '进行中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
};
const RUN_STATUS_KINDS = {
  queued: 'warning',
  running: 'info',
  done: 'success',
  failed: 'danger',
  cancelled: 'warning',
};

function repositoryRootFromPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized = value.trim().replace(/\\/g, '/');
  const marker = '/.cvs/browser/profiles/';
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex < 0) return null;
  const root = normalized.slice(0, markerIndex).replace(/\/+$/, '');
  return root || '/';
}

function buildMcpConfig(repositoryRoot) {
  const normalizedRoot = String(repositoryRoot || '').trim().replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  if (normalizedRoot === '/') throw new Error('尚未获得当前仓库路径，请先连接服务并创建一个 Profile。');
  const serverPath = `${normalizedRoot}/mcp/server.mjs`;
  return {
    mcpServers: {
      'code-video-showcase': {
        command: 'node',
        args: [serverPath],
        env: { CVS_ENABLE_BROWSER_TOOLS: '1' },
      },
    },
  };
}

function hasActiveRuns(runs) {
  return Array.isArray(runs) && runs.some((run) => run?.status === 'queued' || run?.status === 'running');
}

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== '') node.textContent = String(text);
  return node;
}

function icon(name, className = 'icon icon--sm') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `/lib/ui/icons.svg#icon-${name}`);
  svg.appendChild(use);
  return svg;
}

function toast(message, kind = 'info') {
  if (window.CVSUI?.toast) {
    window.CVSUI.toast(message, { kind, duration: kind === 'error' ? 5200 : 3200 });
    return;
  }
  log(message, kind);
}

function log(message, kind = 'info') {
  const item = el('div', `cockpit-event cockpit-event--${kind}`);
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  item.append(el('span', 'cockpit-event__time', time), el('span', 'cockpit-event__dot', kind === 'error' ? '×' : kind === 'success' ? '✓' : '•'), el('span', 'cockpit-event__message', message));
  const placeholder = dom.eventLog.querySelector('.cockpit-event--placeholder');
  placeholder?.remove();
  dom.eventLog.appendChild(item);
  state.events.push({ at: new Date().toISOString(), message, kind });
  if (state.events.length > 200) state.events.shift();
  while (dom.eventLog.children.length > 200) dom.eventLog.firstElementChild?.remove();
  dom.eventLog.scrollTop = dom.eventLog.scrollHeight;
}

function setApiStatus(kind, text) {
  dom.apiStatus.className = `cv-tag cv-tag--${kind}`;
  dom.apiStatus.textContent = text;
}

function showGlobalError(title, text) {
  dom.globalErrorTitle.textContent = title;
  dom.globalErrorText.textContent = text;
  dom.globalError.hidden = false;
}

function clearGlobalError() {
  dom.globalError.hidden = true;
}

function isApiUnavailable(error) {
  return ['E_BROWSER_NETWORK', 'E_BROWSER_API_UNAVAILABLE', 'E_BROWSER_SERVER'].includes(error?.code) || error?.status === 503;
}

function reportError(error, { title = '操作未完成', global = false } = {}) {
  const message = error?.message || '操作暂时未完成，请重试。';
  toast(message, 'error');
  log(message, 'error');
  if (global || isApiUnavailable(error)) {
    showGlobalError(isApiUnavailable(error) ? '浏览器服务未启动' : title, message);
    setApiStatus(isApiUnavailable(error) ? 'warning' : 'danger', isApiUnavailable(error) ? '浏览器服务未启动' : '连接异常');
  }
}

function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function safeTarget(action, target) {
  if (action === 'click' || action === 'type' || action === 'extract') return target ? '页面元素' : '当前页面';
  if (!target || target === 'about:blank') return '空白页';
  try {
    const url = new URL(target);
    return `${url.hostname}${url.pathname && url.pathname !== '/' ? url.pathname : ''}`;
  } catch {
    return '本机页面';
  }
}

function selectedProfile() {
  return state.profiles.find((profile) => profile.profileName === state.selectedProfileName) || null;
}

function selectedRun() {
  return state.runs.find((run) => run.runId === state.selectedRunId) || null;
}

function confirmAction({ title, message, confirmLabel = '确认', danger = false }) {
  if (!dom.confirmDialog.showModal) return Promise.resolve(window.confirm(message));
  dom.confirmTitle.textContent = title;
  dom.confirmMessage.textContent = message;
  dom.confirmAccept.textContent = confirmLabel;
  dom.confirmAccept.className = danger ? 'cv-btn cv-btn--danger' : 'cv-btn cv-btn--primary';
  dom.confirmDialog.returnValue = 'cancel';
  dom.confirmDialog.showModal();
  return new Promise((resolve) => {
    dom.confirmDialog.addEventListener('close', () => resolve(dom.confirmDialog.returnValue === 'accept'), { once: true });
  });
}

function notice(title, message) {
  dom.noticeTitle.textContent = title;
  dom.noticeMessage.textContent = message;
  if (dom.noticeDialog.showModal) dom.noticeDialog.showModal();
  else window.alert(message);
}

function currentRepositoryRoot() {
  if (state.repositoryRoot) return state.repositoryRoot;
  const candidates = [
    ...state.profiles.map((profile) => profile.userDataDir),
    state.session?.userDataDir,
    ...state.runs.flatMap((run) => [run.historyPath, run.taskPath, run.resultPath]),
  ];
  for (const candidate of candidates) {
    const root = repositoryRootFromPath(candidate);
    if (root) return root;
  }
  return null;
}

function setMcpCopyStatus(message, kind = 'info') {
  dom.mcpCopyStatus.textContent = message;
  dom.mcpCopyStatus.className = `cockpit-copy-status${kind === 'info' ? '' : ` cockpit-copy-status--${kind}`}`;
  dom.mcpCopyStatus.hidden = !message;
}

async function writeClipboardText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* try the local fallback below */ }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try { copied = document.execCommand?.('copy') === true; }
  finally { textarea.remove(); }
  if (!copied) throw new Error('复制失败：当前浏览器未允许剪贴板访问，请手动复制 MCP 配置。');
}

async function copyMcpConfig() {
  await withBusy(dom.copyMcpConfig, true, async () => {
    setMcpCopyStatus('');
    try {
      const config = buildMcpConfig(currentRepositoryRoot());
      await writeClipboardText(JSON.stringify(config, null, 2));
      const message = 'MCP 配置已复制，已启用 CVS_ENABLE_BROWSER_TOOLS=1。';
      setMcpCopyStatus(message, 'success');
      toast(message, 'success');
      log(message, 'success');
    } catch (error) {
      const message = error?.message || '复制 MCP 配置失败，请重试。';
      setMcpCopyStatus(message, 'error');
      reportError(error, { title: '复制 MCP 配置失败' });
    }
  });
}

async function withBusy(button, busy, task) {
  if (!button) return task();
  if (button.disabled) return null;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try { return await task(); }
  finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    renderSession();
    renderRunDetail(selectedRun());
  }
}

function renderProfileEmpty() {
  const offline = state.serviceState === 'offline';
  const connecting = state.serviceState === 'connecting';
  const title = dom.profileEmpty.querySelector('.cv-empty__title');
  const text = dom.profileEmpty.querySelector('.cv-empty__text');
  title.textContent = offline ? '浏览器服务未启动' : connecting ? '正在连接浏览器服务' : '服务已连接，但还没有 Profile';
  text.textContent = offline
    ? '请先在当前仓库目录启动本地服务，再重新连接。驾驶舱仍可查看已有内容。'
    : connecting
      ? '正在检查本机浏览器 API，请稍候…'
      : '创建一个独立 Profile 后，即可打开浏览器并分别保存不同网站的登录态。';
  dom.profileEmptyCommand.hidden = !offline;
  dom.profileEmptyCommand.textContent = 'node app/ui/serve.mjs';
  dom.profileEmptyAction.hidden = connecting;
  dom.profileEmptyAction.textContent = offline ? '重新连接服务' : '创建第一个 Profile';
  dom.profileEmptyAction.disabled = connecting;
  const submit = dom.createProfileForm.querySelector('button[type="submit"]');
  submit.disabled = state.serviceState !== 'online';
  dom.profileNameInput.disabled = state.serviceState !== 'online';
}

function renderProfiles() {
  dom.profileCount.textContent = String(state.profiles.length);
  dom.profilesLoading.hidden = true;
  dom.profileList.replaceChildren();
  dom.profileEmpty.hidden = state.profiles.length > 0;
  renderProfileEmpty();

  for (const profile of state.profiles) {
    const item = el('div', 'cockpit-profile');
    item.setAttribute('aria-pressed', String(profile.profileName === state.selectedProfileName));
    const select = el('button', 'cockpit-profile__select');
    select.type = 'button';
    select.setAttribute('aria-pressed', String(profile.profileName === state.selectedProfileName));
    select.setAttribute('aria-label', `选择 Profile ${profile.profileName}`);
    const top = el('div', 'cockpit-profile__top');
    top.appendChild(el('span', 'cockpit-profile__name', profile.profileName));
    if (profile.active) top.appendChild(el('span', 'cv-tag cv-tag--success', '使用中'));
    if (profile.hasState) top.appendChild(el('span', 'cv-tag cv-tag--info', '已保存登录态'));
    const meta = el('div', 'cockpit-profile__meta');
    meta.append(el('span', '', `${profile.historyEntries || 0} 条历史`));
    if (profile.lastOpenedAt) meta.append(el('span', '', `最近打开 ${formatDateTime(profile.lastOpenedAt)}`));
    select.append(top, meta);
    select.addEventListener('click', () => selectProfile(profile.profileName));
    const remove = el('button', 'cockpit-profile__delete');
    remove.type = 'button';
    remove.dataset.action = 'delete-profile';
    remove.disabled = Boolean(profile.active);
    remove.setAttribute('aria-label', profile.active ? `Profile ${profile.profileName} 正在使用，关闭会话后才能删除` : `删除 Profile ${profile.profileName}`);
    remove.appendChild(icon('close'));
    remove.addEventListener('click', () => deleteProfile(profile.profileName));
    item.append(select, remove);
    dom.profileList.appendChild(item);
  }

  const profile = selectedProfile();
  if (profile) {
    const bits = [profile.profileName];
    if (profile.hasState) bits.push('已保存登录态');
    if (profile.active) bits.push('正在使用');
    bits.push(`${profile.historyEntries || 0} 条历史`);
    dom.selectedProfileSummary.textContent = `已选择 ${bits.join(' · ')}`;
  } else {
    dom.selectedProfileSummary.textContent = '请选择一个 Profile。';
  }
  renderSession();
}

function renderSession() {
  const profile = selectedProfile();
  const session = state.session;
  const open = document.querySelector('[data-action="open-session"]');
  const restore = document.querySelector('[data-action="restore-session"]');
  const forget = document.querySelector('[data-action="forget-state"]');
  if (open) open.disabled = !profile || Boolean(session);
  if (restore) restore.disabled = !profile?.hasState || Boolean(session);
  if (forget) forget.disabled = !profile || Boolean(session) || Boolean(profile?.active);

  dom.sessionBadge.className = session ? 'cv-tag cv-tag--success' : 'cv-tag';
  dom.sessionBadge.textContent = session ? '已连接' : '未打开';
  dom.sessionEmpty.hidden = Boolean(session);
  dom.sessionActive.hidden = !session;
  if (!session) return;
  dom.sessionProfile.textContent = session.profileName || profile?.profileName || '—';
  dom.sessionMode.textContent = session.headless ? '后台运行' : '显示窗口';
  dom.sessionAttached.textContent = session.attached ? '已连接' : '新建';
}

function renderHistory() {
  const query = dom.historySearch.value.trim().toLowerCase();
  const entries = state.history.filter((entry) => {
    if (!query) return true;
    return [entry.action, ACTION_LABELS[entry.action], entry.target, entry.status, entry.errorCode].some((value) => String(value || '').toLowerCase().includes(query));
  });
  dom.historyLoading.hidden = true;
  dom.historySummary.textContent = state.selectedProfileName ? `${state.selectedProfileName} · ${state.historyTotal} 条记录` : '尚未选择 Profile';
  dom.historyCorrupt.hidden = !state.historyCorrupt;
  dom.historyCorrupt.textContent = state.historyCorrupt ? `${state.historyCorrupt} 条损坏记录已忽略` : '';
  dom.historyTimeline.replaceChildren();
  dom.historyEmpty.hidden = entries.length > 0;
  if (!entries.length && state.history.length > 0 && query) {
    dom.historyEmpty.querySelector('.cv-empty__title').textContent = '没有匹配的历史';
    dom.historyEmpty.querySelector('.cv-empty__text').textContent = '换一个关键词，或清空搜索条件。';
  } else if (!entries.length) {
    dom.historyEmpty.querySelector('.cv-empty__title').textContent = '还没有历史记录';
    dom.historyEmpty.querySelector('.cv-empty__text').textContent = '打开浏览器并完成操作后，这里会显示不含内容的时间线。';
  }

  for (const entry of entries) {
    const item = el('div', 'cockpit-history-item');
    const dotClass = ['failed', 'error'].includes(entry.status) ? 'cockpit-history-dot--failed' : entry.status === 'cancelled' ? 'cockpit-history-dot--cancelled' : '';
    const main = el('div', 'cockpit-history-main');
    const title = el('div', 'cockpit-history-title');
    title.append(el('span', '', ACTION_LABELS[entry.action] || '浏览器操作'));
    title.appendChild(el('span', `cv-tag ${['failed', 'error'].includes(entry.status) ? 'cv-tag--danger' : entry.status === 'cancelled' ? 'cv-tag--warning' : 'cv-tag--success'}`, ['failed', 'error'].includes(entry.status) ? '失败' : entry.status === 'cancelled' ? '已取消' : '完成'));
    const target = el('div', 'cockpit-history-target', safeTarget(entry.action, entry.target));
    const duration = Number(entry.durationMs) || 0;
    if (duration > 0) target.textContent += ` · ${duration >= 1000 ? `${(duration / 1000).toFixed(1)} 秒` : `${Math.round(duration)} 毫秒`}`;
    main.append(title, target);
    item.append(el('span', `cockpit-history-dot ${dotClass}`), main, el('time', 'cockpit-history-time', formatTime(entry.at)));
    dom.historyTimeline.appendChild(item);
  }
}

function runStatusTag(run) {
  if (run?.preview) return el('span', 'cv-tag cv-tag--info', '预演完成');
  const status = run?.status || 'queued';
  return el('span', `cv-tag cv-tag--${RUN_STATUS_KINDS[status] || 'warning'}`, RUN_STATUS_LABELS[status] || '等待中');
}

function renderRuns() {
  dom.runLoading.hidden = true;
  dom.runList.replaceChildren();
  dom.runEmpty.hidden = state.runs.length > 0;
  const runs = [...state.runs].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  for (const run of runs) {
    const button = el('button', 'cockpit-run');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(run.runId === state.selectedRunId));
    const top = el('div', 'cockpit-run__top');
    top.append(el('span', 'cockpit-run__name', run.taskName || '未命名任务'), runStatusTag(run));
    const meta = el('div', 'cockpit-run__meta', `${run.profileName || 'default'} · ${run.preview ? '本机预演' : formatDateTime(run.createdAt)}${run.attempt ? ` · 第 ${run.attempt} 次运行` : ''}`);
    button.append(top, meta);
    button.addEventListener('click', () => selectRun(run.runId));
    dom.runList.appendChild(button);
  }
  renderRunDetail(selectedRun());
}

function renderRunDetail(run) {
  dom.runDetail.hidden = !run;
  if (!run) {
    dom.runSteps.replaceChildren();
    return;
  }
  dom.runDetailTitle.textContent = run.taskName || '未命名任务';
  dom.runDetailMeta.textContent = `${run.profileName || 'default'} · ${formatDateTime(run.createdAt)}${run.attempt ? ` · 第 ${run.attempt} 次运行` : ''}`;
  dom.runDetailStatus.className = `cv-tag cv-tag--${run.preview ? 'info' : RUN_STATUS_KINDS[run.status] || 'warning'}`;
  dom.runDetailStatus.textContent = run.preview ? '预演完成' : RUN_STATUS_LABELS[run.status] || '等待中';
  dom.runSteps.replaceChildren();
  for (const step of run.steps || []) {
    const item = el('div', `cockpit-step cockpit-step--${step.status || 'queued'}`);
    const symbol = step.status === 'done' ? '✓' : step.status === 'failed' ? '×' : step.status === 'cancelled' ? '−' : step.status === 'running' ? '…' : '·';
    item.append(el('span', 'cockpit-step__icon', symbol), el('span', 'cockpit-step__name', ACTION_LABELS[step.action] || step.action || '步骤'), el('span', 'cockpit-step__status', stepStatusLabel(step)));
    dom.runSteps.appendChild(item);
  }
  if (!(run.steps || []).length) dom.runSteps.appendChild(el('div', 'cockpit-inline-empty', '这个运行还没有步骤状态。'));
  dom.cancelRun.disabled = !['queued', 'running'].includes(run.status);
  dom.retryRun.disabled = !['failed', 'cancelled'].includes(run.status);
  dom.resumeRun.disabled = !['cancelled', 'failed'].includes(run.status);
  dom.refreshEvents.disabled = Boolean(run.preview);
}

function friendlyFieldPath(path) {
  const labels = {
    $: '任务配置', version: '版本', apply: '执行方式', name: '名称', profileName: 'Profile', headless: '运行方式',
    saveState: '保存登录态', allowPrivateNetwork: '私有网络', timeoutMs: '超时时间', retries: '重试次数', steps: '步骤',
  };
  if (labels[path]) return labels[path];
  const step = String(path).match(/^steps\[(\d+)\](?:\.(.*))?$/);
  if (step) return `第 ${Number(step[1]) + 1} 步${step[2] ? ` · ${labels[step[2]] || step[2]}` : ''}`;
  return path;
}

function renderTaskValidation(result) {
  dom.taskValidation.className = 'cockpit-validation';
  dom.taskValidation.replaceChildren();
  if (result.ok) {
    dom.taskValidation.classList.add('cockpit-validation--ok');
    dom.taskValidation.textContent = `配置有效 · ${result.value.steps.length} 个步骤 · 失败后最多重试 ${result.value.retries} 次`;
    return;
  }
  dom.taskValidation.classList.add('cockpit-validation--error');
  dom.taskValidation.appendChild(el('div', '', '任务配置还需要调整：'));
  const list = el('ul');
  for (const error of result.errors.slice(0, 8)) list.appendChild(el('li', '', `${friendlyFieldPath(error.path)}：${error.message}`));
  if (result.errors.length > 8) list.appendChild(el('li', '', `另有 ${result.errors.length - 8} 项需要检查。`));
  dom.taskValidation.appendChild(list);
}

function validateEditor() {
  const result = parseTaskDraft(dom.taskEditor.value);
  renderTaskValidation(result);
  return result;
}

function setTaskValue(task) {
  dom.taskEditor.value = JSON.stringify(task, null, 2);
  state.taskDirty = false;
  renderTaskValidation(parseTaskDraft(dom.taskEditor.value));
}

function syncTaskProfile(force = false) {
  const profile = selectedProfile();
  if (!profile || (state.taskDirty && !force)) return;
  const result = parseTaskDraft(dom.taskEditor.value);
  if (!result.ok) return;
  result.value.profileName = profile.profileName;
  setTaskValue(result.value);
}

async function loadProfiles({ quiet = false } = {}) {
  if (!quiet) {
    state.serviceState = 'connecting';
    dom.profilesLoading.hidden = false;
    renderProfileEmpty();
  }
  try {
    const body = await listBrowserProfiles();
    state.profiles = body.profiles;
    state.serviceState = 'online';
    const profileRoot = state.profiles.map((profile) => repositoryRootFromPath(profile.userDataDir)).find(Boolean);
    const discoveredRoot = body.repositoryRoot || body.root || profileRoot || null;
    if (!state.repositoryRoot && discoveredRoot) state.repositoryRoot = String(discoveredRoot).replace(/\\/g, '/').replace(/\/+$/, '') || null;
    if (!state.profiles.some((profile) => profile.profileName === state.selectedProfileName)) {
      state.selectedProfileName = state.profiles.find((profile) => profile.active)?.profileName || state.profiles[0]?.profileName || null;
    }
    clearGlobalError();
    setApiStatus('success', '本机服务已连接');
    renderProfiles();
    syncTaskProfile();
    if (state.selectedProfileName) await loadHistory({ quiet: true });
    else renderHistory();
    log(`已连接本机服务，发现 ${state.profiles.length} 个 Profile。`, 'success');
    return true;
  } catch (error) {
    dom.profilesLoading.hidden = true;
    state.serviceState = isApiUnavailable(error) ? 'offline' : 'online';
    renderProfiles();
    reportError(error, { global: !quiet || isApiUnavailable(error) });
    return false;
  }
}

async function loadHistory({ quiet = false } = {}) {
  const profile = selectedProfile();
  if (!profile) {
    state.history = [];
    state.historyTotal = 0;
    state.historyCorrupt = 0;
    renderHistory();
    return;
  }
  const sequence = ++state.historySequence;
  if (!quiet) dom.historyLoading.hidden = false;
  try {
    const body = await readBrowserHistory({ profileName: profile.profileName, limit: 200, offset: 0 });
    if (sequence !== state.historySequence) return;
    state.history = body.entries;
    state.historyTotal = body.total;
    state.historyCorrupt = body.corruptLines || 0;
    renderHistory();
  } catch (error) {
    if (sequence === state.historySequence) reportError(error);
  }
}

async function loadRuns({ quiet = false } = {}) {
  if (!quiet) dom.runLoading.hidden = false;
  try {
    const body = await listBotRuns();
    const remoteRuns = body.runs || body.entries || [];
    state.runs = [...state.runs.filter((run) => run.preview), ...remoteRuns];
    if (!state.runs.some((run) => run.runId === state.selectedRunId)) state.selectedRunId = state.runs[0]?.runId || null;
    renderRuns();
    if (state.selectedRunId && !selectedRun()?.steps?.length) await loadRun(state.selectedRunId, { quiet: true });
    schedulePoll();
    return true;
  } catch (error) {
    reportError(error, { global: !quiet });
    return false;
  }
}

async function loadRun(runId, { quiet = false } = {}) {
  try {
    const body = await getBotRun({ runId });
    const run = body.run || body.result || body;
    const index = state.runs.findIndex((item) => item.runId === runId);
    if (index >= 0) state.runs[index] = run;
    else state.runs.unshift(run);
    renderRuns();
    return run;
  } catch (error) {
    if (!quiet) reportError(error);
    return null;
  }
}

function selectProfile(profileName) {
  if (state.selectedProfileName === profileName) return;
  state.selectedProfileName = profileName;
  renderProfiles();
  syncTaskProfile();
  void loadHistory();
  log(`已切换到 Profile ${profileName}。`);
}

async function createProfile(event) {
  event.preventDefault();
  const profileName = dom.profileNameInput.value.trim();
  if (!profileName) return;
  const button = dom.createProfileForm.querySelector('button[type="submit"]');
  const accepted = await confirmAction({ title: '创建 Profile', message: `创建 Profile“${profileName}”？它会拥有独立的登录态与历史。`, confirmLabel: '创建' });
  if (!accepted) return;
  await withBusy(button, true, async () => {
    try {
      await createBrowserProfile({ profileName, headless: true });
      state.selectedProfileName = profileName;
      dom.profileNameInput.value = '';
      toast('Profile 已创建。', 'success');
      log(`已创建 Profile ${profileName}。`, 'success');
      await loadProfiles({ quiet: true });
    } catch (error) { reportError(error); }
  });
}

async function deleteProfile(profileName) {
  const accepted = await confirmAction({
    title: '忘记登录态并移除 Profile',
    message: `忘记 Profile“${profileName}”的登录态并移除它？这会删除该 Profile 的本机浏览器数据与历史，且无法撤销。`,
    confirmLabel: '忘记并移除',
    danger: true,
  });
  if (!accepted) return;
  try {
    await deleteBrowserProfile({ profileName, apply: true });
    if (state.selectedProfileName === profileName) state.selectedProfileName = null;
    toast('Profile 的本机登录态已忘记。', 'success');
    log(`已忘记 Profile ${profileName} 的登录态。`, 'success');
    await loadProfiles({ quiet: true });
  } catch (error) { reportError(error); }
}

async function openSession(restore = false) {
  const profile = selectedProfile();
  if (!profile || state.session) return;
  const button = document.querySelector(`[data-action="${restore ? 'restore-session' : 'open-session'}"]`);
  await withBusy(button, true, async () => {
    try {
      const headless = dom.headlessMode.value === 'true';
      const body = await openBrowserSession({
        profileName: profile.profileName,
        headless,
        storageStatePath: restore ? profile.statePath : null,
        allowPrivateNetwork: false,
      });
      state.session = body.session;
      toast(restore ? '登录态已恢复。' : '浏览器会话已打开。', 'success');
      log(`${restore ? '已恢复' : '已打开'} Profile ${profile.profileName} 的浏览器会话。`, 'success');
      renderSession();
      await loadProfiles({ quiet: true });
    } catch (error) { reportError(error); }
  });
}

async function saveState() {
  if (!state.session) return;
  const accepted = await confirmAction({ title: '保存登录态', message: '保存当前浏览器会话的登录态？登录态只写入本机 .cvs/browser，不会上传。', confirmLabel: '保存到本机' });
  if (!accepted) return;
  const button = document.querySelector('[data-action="save-state"]');
  await withBusy(button, true, async () => {
    try {
      await saveBrowserState({ sessionId: state.session.sessionId, apply: true });
      toast('登录态已保存到本机。', 'success');
      log('当前会话的登录态已保存到本机。', 'success');
      await loadProfiles({ quiet: true });
    } catch (error) { reportError(error); }
  });
}

async function closeSession() {
  if (!state.session) return;
  const accepted = await confirmAction({ title: '关闭浏览器会话', message: '关闭当前浏览器会话？尚未保存的登录态可能丢失。', confirmLabel: '关闭会话' });
  if (!accepted) return;
  const button = document.querySelector('[data-action="close-session"]');
  await withBusy(button, true, async () => {
    try {
      await closeBrowserSession({ sessionId: state.session.sessionId });
      state.session = null;
      toast('浏览器会话已关闭。', 'success');
      log('浏览器会话已关闭。', 'success');
      await loadProfiles({ quiet: true });
    } catch (error) { reportError(error); }
  });
}

async function submitTask(apply) {
  const result = validateEditor();
  if (!result.ok) {
    toast('请先修正任务配置。', 'error');
    return;
  }
  if (!apply) {
    const preview = planTaskDraft(result.value);
    state.runs = state.runs.filter((run) => run.runId !== preview.runId);
    state.runs.unshift(preview);
    state.selectedRunId = preview.runId;
    renderRuns();
    toast('预演完成，未启动浏览器。', 'success');
    log(`任务“${result.value.name}”预演完成，未启动浏览器。`, 'success');
    return;
  }
  const accepted = await confirmAction({
    title: '确认执行 Bot 任务',
    message: `任务“${result.value.name}”将使用 Profile“${result.value.profileName}”执行 ${result.value.steps.length} 个步骤，失败后最多重试 ${result.value.retries} 次。将启动浏览器，并可能保存登录态。`,
    confirmLabel: '确认并执行',
  });
  if (!accepted) return;
  const button = document.querySelector('[data-action="apply-run"]');
  await withBusy(button, true, async () => {
    try {
      const task = { ...result.value, apply: true };
      const body = await createBotRun({ task, apply: true });
      const run = body.run || body.result || body;
      if (run.runId) {
        state.selectedRunId = run.runId;
        const index = state.runs.findIndex((item) => item.runId === run.runId);
        if (index >= 0) state.runs[index] = run;
        else state.runs.unshift(run);
      }
      renderRuns();
      toast('任务已提交。', 'success');
      log(`任务“${task.name}”已提交。`, 'success');
      await loadRuns({ quiet: true });
      schedulePoll();
    } catch (error) { reportError(error); }
  });
}

function selectRun(runId) {
  state.selectedRunId = runId;
  renderRuns();
  const run = selectedRun();
  if (run && !run.preview) void loadRun(runId);
  if (run) log(`正在查看任务“${run.taskName || '未命名任务'}”。`);
}

function stopPoll() {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

function schedulePoll() {
  stopPoll();
  if (document.visibilityState === 'hidden' || !hasActiveRuns(state.runs)) return;
  state.pollTimer = setTimeout(() => {
    state.pollTimer = null;
    void pollActiveRuns();
  }, RUN_POLL_INTERVAL_MS);
}

async function pollActiveRuns() {
  if (document.visibilityState === 'hidden' || state.pollInFlight || !hasActiveRuns(state.runs)) {
    schedulePoll();
    return;
  }
  state.pollInFlight = true;
  try {
    const activeRuns = state.runs.filter((run) => ACTIVE_RUN_STATUSES.has(run?.status));
    await Promise.allSettled(activeRuns.map(async (run) => {
      const updated = await loadRun(run.runId, { quiet: true });
      if (updated && TERMINAL_RUN_STATUSES.has(updated.status)) {
        log(`任务“${updated.taskName || '未命名任务'}”${RUN_STATUS_LABELS[updated.status] || '已结束'}。`, updated.status === 'done' ? 'success' : updated.status === 'failed' ? 'error' : 'warning');
      }
      if (updated && !updated.preview) await syncRunEvents(run.runId, { quiet: true, notify: false });
    }));
  } finally {
    state.pollInFlight = false;
    schedulePoll();
  }
}

async function cancelRun() {
  const run = selectedRun();
  if (!run) return;
  const accepted = await confirmAction({ title: '取消运行', message: `取消任务“${run.taskName || '未命名任务'}”？当前步骤会停止。`, confirmLabel: '取消运行', danger: true });
  if (!accepted) return;
  await withBusy(dom.cancelRun, true, async () => {
    try {
      const body = await cancelBotRun({ runId: run.runId });
      const updated = body.run || body.result || body;
      const index = state.runs.findIndex((item) => item.runId === run.runId);
      if (index >= 0) state.runs[index] = updated;
      renderRuns();
      schedulePoll();
      toast('已请求取消任务。', 'success');
      log(`已请求取消任务“${run.taskName || '未命名任务'}”。`, 'warning');
    } catch (error) { reportError(error); }
  });
}

async function retryRun() {
  const run = selectedRun();
  if (!run) return;
  const accepted = await confirmAction({ title: '重试运行', message: `重试任务“${run.taskName || '未命名任务'}”？会从任务定义重新执行。`, confirmLabel: '确认重试' });
  if (!accepted) return;
  await withBusy(dom.retryRun, true, async () => {
    try {
      const body = await retryBotRun({ runId: run.runId, apply: true });
      const updated = body.run || body.result || body;
      state.selectedRunId = updated.runId || run.runId;
      const index = state.runs.findIndex((item) => item.runId === run.runId);
      if (index >= 0) state.runs[index] = updated;
      else state.runs.unshift(updated);
      renderRuns();
      toast('任务已重新提交。', 'success');
      log(`任务“${run.taskName || '未命名任务'}”已重试。`, 'success');
      schedulePoll();
    } catch (error) { reportError(error); }
  });
}

async function resumeRun() {
  const run = selectedRun();
  if (!run) return;
  const accepted = await confirmAction({ title: '继续运行', message: `继续任务“${run.taskName || '未命名任务'}”？会从可恢复的步骤继续。`, confirmLabel: '确认继续' });
  if (!accepted) return;
  await withBusy(dom.resumeRun, true, async () => {
    try {
      const body = await resumeBotRun({ runId: run.runId, apply: true });
      const updated = body.run || body.result || body;
      const index = state.runs.findIndex((item) => item.runId === run.runId);
      if (index >= 0) state.runs[index] = updated;
      renderRuns();
      toast('任务已继续。', 'success');
      log(`任务“${run.taskName || '未命名任务'}”已继续。`, 'success');
      schedulePoll();
    } catch (error) { reportError(error); }
  });
}

function remoteEventMessage(event) {
  const action = ACTION_LABELS[event.action] || '任务';
  if (event.type === 'step' || event.stepId) {
    if (event.status === 'done') return `${action}步骤已完成。`;
    if (event.status === 'failed') return `${action}步骤失败，可重试任务。`;
    if (event.status === 'cancelled') return `${action}步骤已取消。`;
    if (event.status === 'running') return `${action}步骤进行中。`;
  }
  if (event.status === 'done') return '任务已完成。';
  if (event.status === 'failed') return '任务失败。';
  if (event.status === 'cancelled') return '任务已取消。';
  return '收到新的任务事件。';
}

function remoteEventKey(event) {
  return JSON.stringify([event?.at || null, event?.type || null, event?.seq ?? null, event?.stepId || null, event?.action || null, event?.status || null, event?.runId || null]);
}

async function syncRunEvents(runId, { quiet = false, notify = true } = {}) {
  if (!runId || state.eventsUnavailableRuns.has(runId)) return;
  try {
    const body = await getBotRunEvents({ runId });
    const events = body.events || body.entries || [];
    const seen = state.seenEventKeys.get(runId) || new Set();
    const fresh = [];
    for (const event of events) {
      const key = remoteEventKey(event);
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push(event);
    }
    state.seenEventKeys.set(runId, seen);
    for (const event of fresh) log(remoteEventMessage(event), event.status === 'failed' ? 'error' : event.status === 'done' ? 'success' : 'info');
    if (notify) toast(fresh.length ? `已同步 ${fresh.length} 条远程事件。` : '远程事件已同步，没有新事件。', 'success');
  } catch (error) {
    if (error.status === 404) {
      state.eventsUnavailableRuns.add(runId);
      if (!quiet) {
        notice('远程事件暂不可用', '当前服务版本尚未提供远程事件流。已保留本机操作记录与步骤状态。');
        log('远程事件暂不可用，继续显示本机操作记录。', 'warning');
      }
    } else if (!quiet) reportError(error);
  }
}

async function syncRemoteEvents() {
  const run = selectedRun();
  if (!run || run.preview) return;
  state.eventsUnavailableRuns.delete(run.runId);
  await withBusy(dom.refreshEvents, true, () => syncRunEvents(run.runId, { notify: true }));
}

async function refreshAll() {
  state.serviceState = 'connecting';
  setApiStatus('warning', '正在连接本机服务');
  renderProfileEmpty();
  const results = await Promise.allSettled([loadProfiles({ quiet: true }), loadRuns({ quiet: true })]);
  if (results.every((result) => result.status === 'fulfilled' && result.value)) {
    clearGlobalError();
    setApiStatus('success', '本机服务已连接');
  }
  schedulePoll();
}

function bindEvents() {
  dom.refreshAll.addEventListener('click', () => { void refreshAll(); });
  dom.copyMcpConfig.addEventListener('click', copyMcpConfig);
  dom.globalErrorRetry.addEventListener('click', () => { void refreshAll(); });
  dom.profileEmptyAction.addEventListener('click', () => {
    if (state.serviceState === 'offline') void refreshAll();
    else dom.profileNameInput.focus();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stopPoll();
    else schedulePoll();
  });
  dom.createProfileForm.addEventListener('submit', createProfile);
  dom.headlessMode.addEventListener('change', () => {
    dom.headlessHint.textContent = dom.headlessMode.value === 'true'
      ? '交互登录请选择“显示浏览器窗口（用于登录）”；后台运行无法完成手动登录。'
      : '交互登录请保持窗口显示；完成登录后可在当前会话保存登录态。';
  });
  document.querySelector('[data-action="open-session"]').addEventListener('click', () => openSession(false));
  document.querySelector('[data-action="restore-session"]').addEventListener('click', () => openSession(true));
  document.querySelector('[data-action="save-state"]').addEventListener('click', saveState);
  document.querySelector('[data-action="close-session"]').addEventListener('click', closeSession);
  document.querySelector('[data-action="forget-state"]').addEventListener('click', () => {
    const profile = selectedProfile();
    if (profile) void deleteProfile(profile.profileName);
  });
  document.querySelector('[data-action="clear-history"]').addEventListener('click', () => notice('清除历史', '当前界面暂不支持清除历史，请在 CLI 执行。驾驶舱不会伪造删除操作。'));
  dom.historySearch.addEventListener('input', renderHistory);
  dom.clearEvents.addEventListener('click', () => {
    state.events = [];
    dom.eventLog.replaceChildren(el('div', 'cockpit-event cockpit-event--placeholder', '事件日志已清空。新的操作会继续显示在这里。'));
  });
  dom.taskEditor.addEventListener('input', () => {
    state.taskDirty = true;
    validateEditor();
  });
  dom.formatTask.addEventListener('click', () => {
    const result = validateEditor();
    if (result.ok) {
      dom.taskEditor.value = JSON.stringify(result.value, null, 2);
      toast('任务配置已整理。', 'success');
    }
  });
  dom.resetTask.addEventListener('click', async () => {
    if (state.taskDirty) {
      const accepted = await confirmAction({ title: '恢复示例任务', message: '恢复示例会覆盖当前任务配置，是否继续？', confirmLabel: '恢复示例' });
      if (!accepted) return;
    }
    setTaskValue(createDefaultTask({ profileName: state.selectedProfileName || 'default' }));
    syncTaskProfile(true);
  });
  document.querySelector('[data-action="dry-run"]').addEventListener('click', () => submitTask(false));
  document.querySelector('[data-action="apply-run"]').addEventListener('click', () => submitTask(true));
  dom.refreshRuns.addEventListener('click', () => { void loadRuns(); });
  dom.cancelRun.addEventListener('click', cancelRun);
  dom.retryRun.addEventListener('click', retryRun);
  dom.resumeRun.addEventListener('click', resumeRun);
  dom.refreshEvents.addEventListener('click', syncRemoteEvents);
  dom.confirmCancel.addEventListener('click', () => { dom.confirmDialog.returnValue = 'cancel'; });
}

function init() {
  bindEvents();
  renderProfileEmpty();
  setTaskValue(createDefaultTask());
  dom.eventLog.appendChild(el('div', 'cockpit-event cockpit-event--placeholder', '正在连接本机服务…'));
  log('驾驶舱已打开，正在连接本机服务。');
  void refreshAll();
}

init();
