/* Codex-style persistent workspace shell for CVS Studio. */
const ROUTES = Object.freeze({
  studio: { label: 'Studio', hint: '从 brief 到可编译 spec', src: '/app/studio/?panel=flow' },
  wizard: { label: '向导', hint: '选择预设，生成第一份设计稿', src: '/app/wizard/' },
  script: { label: '剧本', hint: '逐段编辑文案与时间', src: '/app/script/' },
  canvas: { label: '画布', hint: '直接调整画面元素', src: '/app/canvas/' },
  frames: { label: '帧预览', hint: '逐帧检查构图与文字', src: '/app/frames/' },
  versions: { label: '版本', hint: '保存快照并比较差异', src: '/app/versions/' },
  review: { label: '评审', hint: '按时间码留下帧级反馈', src: '/app/review/' },
  verify: { label: '证书复核', hint: '离线核对容器、帧与工具链证据', src: '/app/verify/' },
  browser: { label: 'Agent 浏览器', hint: 'Profile、Bot、诊断与安全凭据', src: '/app/browser/' },
  overview: { label: '产品概览', hint: '能力、案例与证据入口', src: '/app/overview/' },
});
const SHORTCUT_ROUTES = ['studio', 'wizard', 'script', 'canvas', 'frames', 'versions', 'review', 'verify', 'browser'];

const shell = document.getElementById('workspaceShell');
const sidebar = document.getElementById('workspaceSidebar');
const inspector = document.getElementById('workspaceInspector');
const scrim = document.getElementById('workspaceScrim');
const frame = document.getElementById('workspaceFrame');
const loading = document.getElementById('workspaceLoading');
const errorPanel = document.getElementById('workspaceError');
const currentSection = document.getElementById('currentSection');
const stageTitle = document.getElementById('stageTitle');
const stageHint = document.getElementById('stageHint');
const openExternal = document.getElementById('openExternal');
const inspectorToggle = document.getElementById('inspectorToggle');
const statusMessage = document.getElementById('statusMessage');
let currentRoute = 'studio';
let afterFrameLoad = null;
let loadTimer = null;

function routeKey(value) {
  return Object.hasOwn(ROUTES, value) ? value : 'studio';
}

function setStatus(message) {
  if (statusMessage) statusMessage.textContent = message;
}

function closeSidebar() {
  sidebar?.classList.remove('is-open');
  document.querySelector('[data-sidebar-open]')?.setAttribute('aria-expanded', 'false');
  if (!inspector?.classList.contains('is-open')) scrim.hidden = true;
}

function openSidebar() {
  sidebar?.classList.add('is-open');
  document.querySelector('[data-sidebar-open]')?.setAttribute('aria-expanded', 'true');
  scrim.hidden = false;
}

function closeInspector() {
  inspector?.classList.remove('is-open');
  inspectorToggle?.setAttribute('aria-expanded', 'false');
  if (!sidebar?.classList.contains('is-open')) scrim.hidden = true;
}

function toggleInspector() {
  if (window.matchMedia('(max-width: 1080px)').matches) {
    const open = inspector.classList.toggle('is-open');
    inspectorToggle.setAttribute('aria-expanded', String(open));
    scrim.hidden = !open;
    return;
  }
  const collapsed = shell.classList.toggle('inspector-collapsed');
  inspectorToggle.setAttribute('aria-expanded', String(!collapsed));
}

function navigate(route, { replace = false, afterLoad = null } = {}) {
  const key = routeKey(route);
  const config = ROUTES[key];
  currentRoute = key;
  afterFrameLoad = afterLoad;
  for (const link of document.querySelectorAll('[data-route]')) {
    const active = link.dataset.route === key;
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  currentSection.textContent = config.label;
  stageTitle.textContent = config.label;
  stageHint.textContent = config.hint;
  openExternal.href = config.src;
  frame.title = `CVS ${config.label}`;
  loading.hidden = false;
  errorPanel.hidden = true;
  setStatus(`正在打开${config.label}`);
  clearTimeout(loadTimer);
  loadTimer = setTimeout(() => {
    if (!loading.hidden) {
      loading.hidden = true;
      errorPanel.hidden = false;
      setStatus(`${config.label}载入超时`);
    }
  }, 15000);
  const url = new URL(window.location.href);
  url.searchParams.set('view', key);
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
  frame.src = config.src;
  closeSidebar();
  if (window.matchMedia('(max-width: 1080px)').matches) closeInspector();
}

function frameAction(selector, { navigateToStudio = false } = {}) {
  const run = () => {
    try {
      const target = frame.contentDocument?.querySelector(selector);
      if (target) {
        target.click();
        setStatus('已发送到 Studio');
        return;
      }
    } catch { /* cross-origin is not expected, but fail visibly */ }
    setStatus('Studio 尚未就绪，请稍后重试');
  };
  if (navigateToStudio && currentRoute !== 'studio') navigate('studio', { afterLoad: run });
  else if (loading && !loading.hidden) afterFrameLoad = run;
  else run();
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date);
}

async function refreshProject() {
  const title = document.getElementById('projectTitle');
  const badge = document.getElementById('projectBadge');
  const empty = document.getElementById('projectEmpty');
  const fields = document.getElementById('projectFields');
  const save = document.getElementById('saveState');
  try {
    const listResponse = await fetch('/api/projects', { headers: { Accept: 'application/json' }, cache: 'no-store' });
    if (!listResponse.ok) throw new Error(`HTTP ${listResponse.status}`);
    const list = await listResponse.json();
    const activeId = list.active || 'default';
    const summary = Array.isArray(list.projects) ? list.projects.find((item) => item.id === activeId) : null;
    if (!summary?.exists) {
      title.textContent = '未打开项目';
      badge.textContent = '未创建';
      empty.hidden = false;
      fields.hidden = true;
      save.textContent = '本机会话';
      return;
    }
    const response = await fetch(`/api/project?project=${encodeURIComponent(activeId)}`, { headers: { Accept: 'application/json' }, cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    const spec = body.spec || body.project?.spec || body;
    if (!spec || typeof spec !== 'object') throw new Error('invalid project response');
    const meta = spec.meta || {};
    const format = spec.format || {};
    const look = spec.look || {};
    title.textContent = meta.title || meta.name || '未命名项目';
    badge.textContent = '已连接';
    empty.hidden = true;
    fields.hidden = false;
    document.getElementById('fieldName').textContent = meta.name || meta.title || '未命名项目';
    document.getElementById('fieldFormat').textContent = format.width && format.height ? `${format.width}×${format.height}` : '—';
    document.getElementById('fieldDuration').textContent = Number.isFinite(Number(format.duration)) ? `${Number(format.duration).toFixed(1)}s` : '—';
    document.getElementById('fieldFps').textContent = format.fps ? `${format.fps} fps` : '—';
    document.getElementById('fieldTheme').textContent = look.theme || '—';
    document.getElementById('fieldStyle').textContent = look.style || (spec.rounds?.[0]?.style?.page ? '自定义画风' : '—');
    document.getElementById('fieldRounds').textContent = Array.isArray(spec.rounds) ? String(spec.rounds.length) : '—';
    document.getElementById('fieldUpdated').textContent = formatDate(body.updatedAt || body.project?.updatedAt);
    save.textContent = body.updatedAt ? '已保存' : '本机会话';
  } catch (error) {
    title.textContent = '项目读取失败';
    badge.textContent = '离线';
    save.textContent = '检查本地服务';
    setStatus('项目上下文读取失败');
  }
}

function registerCommands() {
  if (!window.CVSUI?.registerCommand) return;
  for (const [key, config] of Object.entries(ROUTES)) {
    window.CVSUI.registerCommand({
      id: `workspace-${key}`,
      label: `打开${config.label}`,
      group: '导航',
      icon: key === 'browser' ? 'command' : key === 'overview' ? 'home' : key,
      keywords: `workspace ${key} ${config.label}`,
      run: () => navigate(key),
    });
  }
  window.CVSUI.registerCommand({ id: 'workspace-new', label: '新建创作', group: '项目', icon: 'plus', keywords: 'new project 新建', run: () => navigate('wizard') });
  window.CVSUI.registerCommand({ id: 'workspace-build', label: '构建当前项目', group: '构建', icon: 'build', keywords: 'build render 构建', run: () => frameAction('#buildProject', { navigateToStudio: true }) });
  window.CVSUI.registerCommand({ id: 'workspace-save', label: '保存项目', group: '项目', icon: 'save', keywords: 'save 保存', run: () => frameAction('#saveProject', { navigateToStudio: true }) });
  window.CVSUI.registerCommand({ id: 'workspace-reload', label: '重新载入当前工具', group: '视图', icon: 'refresh', keywords: 'reload 刷新', run: () => navigate(currentRoute, { replace: true }) });
  window.CVSUI.registerCommand({ id: 'workspace-inspector', label: '切换项目检查器', group: '视图', icon: 'settings', keywords: 'inspector 检查器', run: toggleInspector });
}

function init() {
  const requested = routeKey(new URLSearchParams(window.location.search).get('view') || 'studio');
  navigate(requested, { replace: true });
  registerCommands();
  refreshProject();
  window.setInterval(refreshProject, 15000);

  for (const link of document.querySelectorAll('[data-route]')) {
    link.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigate(link.dataset.route);
    });
  }
  document.querySelector('[data-sidebar-open]')?.addEventListener('click', openSidebar);
  document.querySelector('[data-sidebar-close]')?.addEventListener('click', closeSidebar);
  document.getElementById('inspectorToggle')?.addEventListener('click', toggleInspector);
  document.getElementById('inspectorClose')?.addEventListener('click', () => {
    if (window.matchMedia('(max-width: 1080px)').matches) closeInspector();
    else {
      shell.classList.add('inspector-collapsed');
      inspectorToggle.setAttribute('aria-expanded', 'false');
    }
  });
  scrim?.addEventListener('click', () => { closeSidebar(); closeInspector(); });
  document.getElementById('reloadFrame')?.addEventListener('click', () => navigate(currentRoute, { replace: true }));
  document.getElementById('retryFrame')?.addEventListener('click', () => navigate(currentRoute, { replace: true }));
  document.getElementById('buildButton')?.addEventListener('click', () => frameAction('#buildProject', { navigateToStudio: true }));
  for (const button of document.querySelectorAll('[data-action="new-project"]')) button.addEventListener('click', () => navigate('wizard'));
  for (const button of document.querySelectorAll('[data-inspector-action]')) {
    button.addEventListener('click', () => {
      const action = button.dataset.inspectorAction;
      if (action === 'save') frameAction('#saveProject', { navigateToStudio: true });
      else if (action === 'build') frameAction('#buildProject', { navigateToStudio: true });
      else if (action === 'review') navigate('review');
      else if (action === 'verify') navigate('verify');
    });
  }

  frame.addEventListener('load', () => {
    clearTimeout(loadTimer);
    loading.hidden = true;
    errorPanel.hidden = true;
    setStatus(`${ROUTES[currentRoute].label}已就绪`);
    const callback = afterFrameLoad;
    afterFrameLoad = null;
    callback?.();
    refreshProject();
  });
  frame.addEventListener('error', () => {
    clearTimeout(loadTimer);
    loading.hidden = true;
    errorPanel.hidden = false;
    setStatus('创作工具载入失败');
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { closeSidebar(); closeInspector(); return; }
    const mod = event.metaKey || event.ctrlKey;
    if (!mod || event.altKey) return;
    if (event.key.toLowerCase() === 'b') {
      event.preventDefault();
      frameAction('#buildProject', { navigateToStudio: true });
    } else if (event.key.toLowerCase() === 'n') {
      event.preventDefault();
      navigate('wizard');
    } else if (/^[1-9]$/.test(event.key)) {
      event.preventDefault();
      navigate(SHORTCUT_ROUTES[Number(event.key) - 1]);
    }
  });
  window.addEventListener('popstate', () => {
    navigate(routeKey(new URLSearchParams(window.location.search).get('view') || 'studio'), { replace: true });
  });
  window.addEventListener('focus', refreshProject);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
