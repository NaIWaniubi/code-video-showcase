#!/usr/bin/env node
/**
 * test-browser-ui.mjs — S5 Browser Cockpit 的纯 Node 验收。
 *
 * 不启动 Chrome：只检查静态页面契约、任务 JSON 校验、API client，以及统一服务的
 * Host/Origin 安全闸和同源路由。退出码 0/1。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createUiServer } from '../app/ui/serve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BROWSER_DIR = path.join(ROOT, 'app', 'browser');

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}`);
  }
}
async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    check(name, true, detail || '');
  } catch (error) {
    check(name, false, error?.message || String(error));
  }
}
const section = (title) => console.log(`\n--- ${title} ---`);
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

function loadPureFunction(source, name) {
  const match = source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
  if (!match) throw new Error(`missing pure function ${name}`);
  return new Function(`${match[0]}\nreturn ${name};`)();
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}
function httpRequest({ port, pathname, method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function testStaticContract() {
  section('Browser Cockpit 静态页面契约');
  const htmlPath = path.join(BROWSER_DIR, 'index.html');
  check('app/browser/index.html 存在', fs.existsSync(htmlPath));
  const html = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, 'utf8') : '';
  const appSource = fs.existsSync(path.join(BROWSER_DIR, 'app.js')) ? fs.readFileSync(path.join(BROWSER_DIR, 'app.js'), 'utf8') : '';
  check('页面标题为 Agent 浏览器 / Bot 驾驶舱', html.includes('<title>Agent 浏览器 / Bot 驾驶舱'));
  check('保留返回创作工作台入口', html.includes('href="/app/"'));
  check('三栏驾驶舱骨架齐全', ['id="profilesPanel"', 'id="historyPanel"', 'id="taskPanel"'].every((x) => html.includes(x)));
  check('Profile 创建/删除/忘记登录态入口齐全', html.includes('id="createProfileForm"') && html.includes('data-action="forget-state"') && appSource.includes("dataset.action = 'delete-profile'"));
  check('会话打开/恢复/保存/关闭入口齐全', ['data-action="open-session"', 'data-action="restore-session"', 'data-action="save-state"', 'data-action="close-session"'].every((x) => html.includes(x)));
  check('后台/显示窗口模式可切换', html.includes('id="headlessMode"') && html.includes('后台运行') && html.includes('显示浏览器窗口'));
  check('历史时间线与搜索齐全', html.includes('id="historySearch"') && html.includes('id="historyTimeline"'));
  check('任务编辑器与预演/执行入口齐全', ['id="taskEditor"', 'data-action="dry-run"', 'data-action="apply-run"'].every((x) => html.includes(x)));
  check('运行列表/步骤/事件日志齐全', ['id="runList"', 'id="runSteps"', 'id="eventLog"'].every((x) => html.includes(x)));
  check('写操作使用统一二次确认对话框', html.includes('id="confirmDialog"') && html.includes('id="confirmAccept"'));
  check('隐私边界明确说明 .cvs/browser 与元数据历史', html.includes('.cvs/browser') && html.includes('历史默认仅保留操作元数据'));
  check('清除历史未伪造 API 按钮', html.includes('data-action="clear-history"') && html.includes('请在 CLI 执行'));
  check('API 未启动时仍有可读错误态', html.includes('浏览器服务未启动') && html.includes('id="apiStatus"'));
  check('页面包含 1280/1920 响应式驾驶舱样式', (() => {
    const cssPath = path.join(BROWSER_DIR, 'style.css');
    if (!fs.existsSync(cssPath)) return false;
    const css = fs.readFileSync(cssPath, 'utf8');
    return css.includes('grid-template-columns: 280px minmax(0, 1fr) 380px') && css.includes('@media (max-width: 1100px)') && css.includes('1800px');
  })());
  check('动态内容使用 textContent 而非 innerHTML', appSource.includes('textContent') && !appSource.includes('innerHTML'));
  check('API client 不直接导入 lib/browser', (() => {
    const sourcePath = path.join(ROOT, 'app', 'shared', 'browser-api.mjs');
    if (!fs.existsSync(sourcePath)) return false;
    const source = fs.readFileSync(sourcePath, 'utf8');
    return !source.includes('lib/browser') && !source.includes("from 'node:") && !source.includes('from "node:');
  })());
  check('统一服务包含 CVS_ALLOWED_HOSTS 配置', read('app/ui/serve.mjs').includes('CVS_ALLOWED_HOSTS'));
  const packageRaw = read('package.json');
  const packageJson = JSON.parse(packageRaw);
  check('package.json 的 test:browser 键唯一', (packageRaw.match(/"test:browser"\s*:/g) || []).length === 1);
  check('旧 test:browser 仍指向真实 Chrome 套件', packageJson.scripts['test:browser'] === 'node scripts/test-all.mjs --browser');
  check('test:browser-features 未覆盖旧 test:browser', typeof packageJson.scripts['test:browser-features'] === 'string' && packageJson.scripts['test:browser-features'].includes('test-browser-ui.mjs'));
  check('创作工作台保留旧入口并新增 Browser Cockpit 入口', read('app/index.html').includes('data-route="browser"') && read('app/index.html').includes('Agent 浏览器'));
}

async function testAgentExperienceContracts() {
  section('Agent 接入与日常使用体验契约');
  const html = read('app/browser/index.html');
  const appSource = read('app/browser/app.js');
  const css = read('app/browser/style.css');

  check('复制 MCP 配置按钮与反馈区域齐全', html.includes('id="copyMcpConfig"') && html.includes('id="mcpCopyStatus"'));
  check('MCP 复制启用 Browser Tools 并写剪贴板', appSource.includes('CVS_ENABLE_BROWSER_TOOLS') && appSource.includes('navigator.clipboard') && appSource.includes('writeText') && appSource.includes('mcpCopyStatus.textContent'));
  check('MCP 配置使用 node 启动当前仓库 mcp/server.mjs', appSource.includes('mcp/server.mjs') && appSource.includes('mcpServers') && appSource.includes("command: 'node'"));
  await checkAsync('MCP 配置 JSON 包含规范化仓库路径与 opt-in 环境变量', async () => {
    const buildMcpConfig = loadPureFunction(appSource, 'buildMcpConfig');
    const config = buildMcpConfig('E:\\work\\code-video-showcase\\');
    const server = config.mcpServers['code-video-showcase'];
    assert.equal(server.command, 'node');
    assert.deepEqual(server.args, ['E:/work/code-video-showcase/mcp/server.mjs']);
    assert.deepEqual(server.env, { CVS_ENABLE_BROWSER_TOOLS: '1' });
    return 'command/args/env';
  });
  await checkAsync('仓库路径可从 Profile 本机目录还原', async () => {
    const repositoryRootFromPath = loadPureFunction(appSource, 'repositoryRootFromPath');
    assert.equal(repositoryRootFromPath('E:\\work\\code-video-showcase\\.cvs\\browser\\profiles\\work\\chrome'), 'E:/work/code-video-showcase');
    assert.equal(repositoryRootFromPath('/tmp/cvs/.cvs/browser/profiles/default/chrome'), '/tmp/cvs');
    assert.equal(repositoryRootFromPath('not-a-profile-path'), null);
    return 'Windows/POSIX/invalid';
  });

  check('运行记录每 3000ms 自动刷新', appSource.includes('RUN_POLL_INTERVAL_MS = 3000') && appSource.includes('setTimeout') && appSource.includes('clearTimeout'));
  check('自动刷新同时拉取 run 与 events', appSource.includes('pollActiveRuns') && appSource.includes('getBotRun({ runId') && appSource.includes('getBotRunEvents({ runId'));
  check('页面隐藏时暂停轮询并在恢复后继续', appSource.includes('visibilitychange') && appSource.includes('document.visibilityState') && appSource.includes("=== 'hidden'"));
  await checkAsync('仅 queued/running 任务触发自动刷新', async () => {
    const hasActiveRuns = loadPureFunction(appSource, 'hasActiveRuns');
    assert.equal(hasActiveRuns([{ status: 'queued' }, { status: 'running' }]), true);
    assert.equal(hasActiveRuns([{ status: 'done' }, { status: 'failed' }, { status: 'cancelled' }]), false);
    assert.equal(hasActiveRuns([]), false);
    return 'active/terminal/empty';
  });

  check('空状态区分服务未启动与服务已连接但无 Profile', appSource.includes('浏览器服务未启动') && appSource.includes('服务已连接，但还没有 Profile'));
  check('空状态提供启动命令与对应动作按钮', html.includes('id="profileEmptyAction"') && html.includes('id="profileEmptyCommand"') && appSource.includes('node app/ui/serve.mjs') && appSource.includes('创建第一个 Profile'));
  check('交互登录明确要求选择显示窗口', html.includes('交互登录请选择') && html.includes('显示浏览器窗口（用于登录）') && appSource.includes('交互登录请选择'));
  check('新增反馈区支持换行且不撑破横向布局', css.includes('.cockpit-copy-status') && css.includes('.cockpit-empty-command') && css.includes('overflow-wrap: anywhere') && css.includes('flex-wrap: wrap'));
  check('前端不新增后端 API 路径', !appSource.includes('/api/'));
}

async function testTaskValidation() {
  section('Bot 任务 JSON 校验');
  let taskModule = null;
  try {
    taskModule = await import('../app/browser/task.mjs');
    check('task.mjs 可导入', true);
  } catch (error) {
    check('task.mjs 可导入', false, error.message);
    return;
  }
  const { createDefaultTask, parseTaskDraft, validateTaskDraft, planTaskDraft, stepStatusLabel } = taskModule;
  const base = createDefaultTask({ profileName: 'default' });
  check('默认任务保留 retries:0', base.retries === 0 && base.apply === false);
  check('默认任务包含完整步骤字段', Array.isArray(base.steps) && base.steps.every((step) => typeof step.id === 'string' && typeof step.action === 'string' && step.params && typeof step.params === 'object'));
  check('retries=0 与 retries=3 均通过', validateTaskDraft({ ...base, retries: 0 }).ok && validateTaskDraft({ ...base, retries: 3 }).ok);
  for (const retries of [-1, 4, 1.5, '2']) {
    check(`retries=${JSON.stringify(retries)} 被拒绝`, !validateTaskDraft({ ...base, retries }).ok);
  }
  check('缺少 retries 被拒绝', !validateTaskDraft((({ retries, ...rest }) => rest)(base)).ok);
  check('非法 action 被拒绝', !validateTaskDraft({ ...base, steps: [{ id: 's1', action: 'eval', params: {} }] }).ok);
  check('重复步骤 id 被拒绝', !validateTaskDraft({ ...base, steps: [{ id: 's1', action: 'back', params: {} }, { id: 's1', action: 'forward', params: {} }] }).ok);
  check('步骤 params 必须是对象', !validateTaskDraft({ ...base, steps: [{ id: 's1', action: 'back', params: null }] }).ok);
  check('extract 仅允许 text/html/value', ['text', 'html', 'value'].every((mode) => validateTaskDraft({ ...base, steps: [{ id: 's1', action: 'extract', params: { mode } }] }).ok) && !validateTaskDraft({ ...base, steps: [{ id: 's1', action: 'extract', params: { mode: 'json' } }] }).ok);
  check('智能定位与回退链可用', validateTaskDraft({ ...base, steps: [{ id: 's1', action: 'click', params: { selector: { role: 'button', name: 'Save' }, fallbackSelectors: ['#save'] } }] }).ok);
  check('assert/inspect 新动作可用', validateTaskDraft({ ...base, steps: [
    { id: 's1', action: 'assert', params: { selector: { role: 'status' }, mode: 'text', contains: 'Saved' } },
    { id: 's2', action: 'inspect', params: { networkLimit: 20, consoleLimit: 10 } },
  ] }).ok);
  check('非法断言与回退链被拒绝', !validateTaskDraft({ ...base, steps: [{ id: 's1', action: 'assert', params: { selector: '#x', mode: 'text' } }] }).ok && !validateTaskDraft({ ...base, steps: [{ id: 's1', action: 'click', params: { selector: '#x', fallbackSelectors: Array(9).fill('#y') } }] }).ok);
  check('secret env 引用与 select/press 可用', validateTaskDraft({ ...base, steps: [
    { id: 's1', action: 'type', params: { selector: '#password', text: { env: 'CVS_PASSWORD' } } },
    { id: 's2', action: 'select', params: { selector: '#plan', label: 'Pro' } },
    { id: 's3', action: 'press', params: { key: 'Enter' } },
  ] }).ok);
  check('非法 secret 引用与 select 组合被拒绝', !validateTaskDraft({ ...base, steps: [{ id: 's1', action: 'type', params: { selector: '#password', text: { env: 'lowercase' } } }] }).ok && !validateTaskDraft({ ...base, steps: [{ id: 's1', action: 'select', params: { selector: '#plan', value: 'pro', index: 1 } }] }).ok);
  check('非法 JSON 返回可读校验错误', (() => {
    const result = parseTaskDraft('{not json');
    return result.ok === false && result.errors.some((error) => error.path === '$' && error.message.includes('JSON'));
  })());
  check('合法 JSON 保留 retries 字段', (() => {
    const result = parseTaskDraft(JSON.stringify({ ...base, retries: 2 }));
    return result.ok && result.value.retries === 2;
  })());
  check('步骤尝试次数可显示为“尝试 N 次”', stepStatusLabel({ status: 'done', attempts: 1 }) === '已完成' && stepStatusLabel({ status: 'done', attempts: 2 }) === '已完成 · 尝试 2 次');
  check('本机 dry-run 生成 skipped 步骤且不调用 HTTP', (() => {
    const plan = planTaskDraft({ ...base, retries: 2 }, { runId: 'preview-test', createdAt: '2026-12-09T00:00:00.000Z' });
    return plan.preview === true && plan.steps.every((step) => step.status === 'skipped' && step.output.planned === true) && plan.steps.length === base.steps.length;
  })());
}

async function testApiClient() {
  section('Browser API client');
  let api = null;
  try {
    api = await import('../app/shared/browser-api.mjs');
    check('browser-api.mjs 可导入', true);
  } catch (error) {
    check('browser-api.mjs 可导入', false, error.message);
    return;
  }
  const originalFetch = globalThis.fetch;
  const calls = [];
  let responder = () => jsonResponse({ ok: true });
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return responder(url, init);
  };
  try {
    responder = () => jsonResponse({ ok: true, profiles: [{ profileName: 'default', active: false }] });
    const profiles = await api.listBrowserProfiles({ projectId: 'p 1' });
    check('listBrowserProfiles 使用 canonical route 与 projectId', calls.at(-1).url === '/api/browser/profiles?projectId=p%201');
    check('listBrowserProfiles 直接透传 profiles 字段', Array.isArray(profiles.profiles) && profiles.profiles[0].profileName === 'default');

    responder = () => jsonResponse({ ok: true, profile: { profileName: 'work', hasProfile: true } });
    const created = await api.createBrowserProfile({ projectId: 'p1', profileName: 'work', headless: false });
    check('createBrowserProfile POST 且 headless 显式传递', calls.at(-1).url === '/api/browser/profiles?projectId=p1' && calls.at(-1).init.method === 'POST' && JSON.parse(calls.at(-1).init.body).headless === false);
    check('createBrowserProfile 接受 S4 的 profile 嵌套响应', created.profile.profileName === 'work');
    responder = () => jsonResponse({ ok: true, profileName: 'legacy' });
    const legacyCreated = await api.createBrowserProfile({ profileName: 'legacy' });
    check('createBrowserProfile 兼容旧版顶层响应', legacyCreated.profileName === 'legacy');

    responder = () => jsonResponse({ ok: true, profileName: 'work', deleted: false, dryRun: true });
    const dryDelete = await api.deleteBrowserProfile({ profileName: 'work' });
    check('deleteBrowserProfile 默认 dry-run', calls.at(-1).url === '/api/browser/profiles/work?apply=false' && calls.at(-1).init.method === 'DELETE' && dryDelete.dryRun === true);
    await api.deleteBrowserProfile({ profileName: 'work', apply: true });
    check('deleteBrowserProfile apply=true 才执行删除', calls.at(-1).url === '/api/browser/profiles/work?apply=true');

    responder = () => jsonResponse({ ok: true, session: { sessionId: 's1', profileName: 'default', headless: true } });
    const opened = await api.openBrowserSession({ profileName: 'default' });
    check('openBrowserSession 使用 canonical sessions route', calls.at(-1).url === '/api/browser/sessions' && calls.at(-1).init.method === 'POST');
    check('openBrowserSession 默认 headless/allowPrivateNetwork', (() => {
      const body = JSON.parse(calls.at(-1).init.body);
      return body.headless === true && body.allowPrivateNetwork === false && body.storageStatePath === null;
    })());
    check('openBrowserSession 直接透传 session 字段', opened.session.sessionId === 's1');
    await api.openBrowserSession({ profileName: 'default', storageStatePath: '/tmp/state.json' });
    check('openBrowserSession 可显式恢复登录态路径', JSON.parse(calls.at(-1).init.body).storageStatePath === '/tmp/state.json');

    await api.runBrowserActions({ sessionId: 's/1', actions: [{ id: 'a', action: 'back', params: {} }] });
    check('runBrowserActions 编码 sessionId 且默认 apply=false', calls.at(-1).url === '/api/browser/sessions/s%2F1/actions' && JSON.parse(calls.at(-1).init.body).apply === false && !('runId' in JSON.parse(calls.at(-1).init.body)));
    await api.runBrowserActions({ sessionId: 's1', runId: 'run-1', actions: [{ id: 'shot', action: 'screenshot', params: { outPath: 'shot.png' } }], apply: true });
    check('runBrowserActions 透传显式 runId 给截图步骤', JSON.parse(calls.at(-1).init.body).runId === 'run-1' && JSON.parse(calls.at(-1).init.body).apply === true);
    await api.runBrowserActions({ sessionId: 's1', actions: [{ id: 'shot', action: 'screenshot', params: { outPath: 'shot.png' } }] });
    check('runBrowserActions 为截图自动生成 runId', /^[0-9a-f-]{36}$/i.test(JSON.parse(calls.at(-1).init.body).runId || ''));
    responder = () => jsonResponse({ ok: true, profileName: 'default', sessionId: 's1', statePath: '/tmp/state.json', savedAt: '2026-12-09T00:00:00.000Z', cookies: 1, origins: 1, sessionStorageOrigins: 0, bytes: 128, sha256: 'abc' });
    const saved = await api.saveBrowserState({ sessionId: 's1' });
    check('saveBrowserState 默认 apply=false', calls.at(-1).url === '/api/browser/sessions/s1/state' && JSON.parse(calls.at(-1).init.body).apply === false);
    check('saveBrowserState 兼容 S4 顶层 counts 响应', saved.cookies === 1 && saved.bytes === 128);
    responder = () => jsonResponse({ ok: true, state: { profileName: 'default', sessionId: 's1', statePath: '/tmp/state.json', savedAt: '2026-12-09T00:00:00.000Z', cookies: 2, origins: 1, sessionStorageOrigins: 0, bytes: 256, sha256: 'def' } });
    const nestedSaved = await api.saveBrowserState({ sessionId: 's1', apply: true });
    check('saveBrowserState 优先接受嵌套 state 响应', nestedSaved.state.cookies === 2);
    await api.closeBrowserSession({ sessionId: 's1' });
    check('closeBrowserSession 使用 DELETE canonical route', calls.at(-1).url === '/api/browser/sessions/s1' && calls.at(-1).init.method === 'DELETE');

    responder = () => jsonResponse({ ok: true, profileName: 'default', total: 0, entries: [], corruptLines: 0 });
    await api.readBrowserHistory({ profileName: 'default', limit: 20, offset: 40 });
    check('readBrowserHistory 传递 limit/offset', calls.at(-1).url === '/api/browser/history?profileName=default&limit=20&offset=40');

    responder = () => jsonResponse({ ok: true, runs: [] });
    await api.listBotRuns({ projectId: 'p1' });
    check('listBotRuns 使用 canonical bot route', calls.at(-1).url === '/api/browser/bot/runs?projectId=p1');
    responder = () => jsonResponse({ ok: true, run: { runId: 'r1', status: 'running' } });
    await api.getBotRun({ runId: 'r/1' });
    check('getBotRun 编码 runId', calls.at(-1).url === '/api/browser/bot/runs/r%2F1');
    const task = { version: 1, name: 'smoke', profileName: 'default', retries: 0, steps: [] };
    responder = () => jsonResponse({ ok: true, run: { runId: 'r2', status: 'queued' } });
    await api.createBotRun({ task });
    check('createBotRun 默认 apply=false 且 task 原样传递', calls.at(-1).url === '/api/browser/bot/runs' && calls.at(-1).init.method === 'POST' && (() => { const body = JSON.parse(calls.at(-1).init.body); return body.apply === false && body.task.retries === 0; })());
    await api.cancelBotRun({ runId: 'r2' });
    check('cancelBotRun 使用 DELETE', calls.at(-1).url === '/api/browser/bot/runs/r2' && calls.at(-1).init.method === 'DELETE');
    await api.resumeBotRun({ runId: 'r2' });
    check('resumeBotRun 使用 /resume 且默认 apply=false', calls.at(-1).url === '/api/browser/bot/runs/r2/resume' && JSON.parse(calls.at(-1).init.body).apply === false);
    await api.retryBotRun({ runId: 'r2', apply: true });
    check('retryBotRun 使用 /retry 且可显式 apply', calls.at(-1).url === '/api/browser/bot/runs/r2/retry' && JSON.parse(calls.at(-1).init.body).apply === true);
    responder = () => jsonResponse({ ok: true, runId: 'r2', events: [] });
    await api.getBotRunEvents({ runId: 'r2' });
    check('getBotRunEvents 使用 canonical events route', calls.at(-1).url === '/api/browser/bot/runs/r2/events');

    responder = () => jsonResponse({ ok: false, code: 'E_ORIGIN_REJECTED', error: 'blocked' }, 403);
    await checkAsync('403 错误映射为本机权限提示', async () => {
      await assert.rejects(api.listBrowserProfiles(), (error) => error.status === 403 && error.code === 'E_ORIGIN_REJECTED' && /本机工作台/.test(error.message));
      return 'status/code/message';
    });
    responder = () => jsonResponse({ ok: false, code: 'E_BROWSER_APPLY_REQUIRED', error: 'apply required' }, 400);
    await checkAsync('apply-required 错误映射为再次确认提示', async () => {
      await assert.rejects(api.createBotRun({ task }), (error) => error.status === 400 && error.code === 'E_BROWSER_APPLY_REQUIRED' && /再次确认/.test(error.message));
      return 'friendly message';
    });
    responder = () => jsonResponse({ ok: false, code: 'E_BROWSER_API_UNAVAILABLE', error: 'not started' }, 503);
    await checkAsync('503 映射为浏览器服务未启动', async () => {
      await assert.rejects(api.listBrowserProfiles(), (error) => error.status === 503 && error.code === 'E_BROWSER_API_UNAVAILABLE' && /浏览器服务未启动/.test(error.message));
      return 'E_BROWSER_API_UNAVAILABLE';
    });
    responder = () => jsonResponse({ ok: true });
    await checkAsync('响应 JSON 结构校验拒绝缺字段', async () => {
      await assert.rejects(api.listBrowserProfiles(), (error) => error.code === 'E_BROWSER_BAD_RESPONSE');
      return 'E_BROWSER_BAD_RESPONSE';
    });
    responder = () => new Response('not json', { status: 200, headers: { 'Content-Type': 'application/json' } });
    await checkAsync('非 JSON 成功响应被拒绝', async () => {
      await assert.rejects(api.listBrowserProfiles(), (error) => error.code === 'E_BROWSER_BAD_RESPONSE');
      return 'E_BROWSER_BAD_RESPONSE';
    });
    globalThis.fetch = (_url, init = {}) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
    await checkAsync('超时映射为 E_BROWSER_TIMEOUT', async () => {
      await assert.rejects(api.listBrowserProfiles({ timeout: 5 }), (error) => error.code === 'E_BROWSER_TIMEOUT');
      return 'E_BROWSER_TIMEOUT';
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function testServerContract() {
  section('统一服务同源路由与 Host/Origin 安全闸');
  const calls = [];
  const handler = async (req, res) => {
    calls.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, profiles: [], runs: [] }));
  };
  const server = createUiServer(ROOT, { apiTarget: 'http://127.0.0.1:1', browserApiHandler: handler, allowedHosts: ['cockpit.test'] });
  const port = await listen(server);
  const host = `127.0.0.1:${port}`;
  try {
    const page = await httpRequest({ port, pathname: '/app/browser/', headers: { Host: host } });
    check('/app/browser/ 由统一服务返回 200', page.status === 200 && page.text.includes('Agent 浏览器 / Bot 驾驶舱'), String(page.status));
    const module = await httpRequest({ port, pathname: '/app/browser/app.js', headers: { Host: host } });
    check('/app/browser/app.js 可作为同源模块读取', module.status === 200 && /javascript/.test(module.headers['content-type'] || ''), String(module.status));

    const profiles = await httpRequest({ port, pathname: '/api/browser/profiles', headers: { Host: host } });
    check('/api/browser/** 同源挂载到 Browser API', profiles.status === 200 && JSON.parse(profiles.text).ok === true && calls.at(-1)?.url === '/api/browser/profiles');
    const alias = await httpRequest({ port, pathname: '/api/bot/runs', headers: { Host: host } });
    check('/api/bot/** 兼容别名同源挂载', alias.status === 200 && calls.at(-1)?.url === '/api/bot/runs');

    const badHost = await httpRequest({ port, pathname: '/app/', headers: { Host: 'evil.example' } });
    check('恶意 Host 返回 403', badHost.status === 403 && JSON.parse(badHost.text).code === 'E_HOST_REJECTED', String(badHost.status));
    const customHost = await httpRequest({ port, pathname: '/app/', headers: { Host: 'cockpit.test' } });
    check('CVS_ALLOWED_HOSTS/配置化 Host 可放行', customHost.status === 200, String(customHost.status));

    const before = calls.length;
    const crossOrigin = await httpRequest({ port, pathname: '/api/browser/profiles', method: 'POST', headers: { Host: host, Origin: 'http://evil.example', 'Content-Type': 'application/json' } });
    check('跨 Origin 写请求返回 403 且不进入 handler', crossOrigin.status === 403 && JSON.parse(crossOrigin.text).code === 'E_ORIGIN_REJECTED' && calls.length === before, String(crossOrigin.status));
    const crossPort = await httpRequest({ port, pathname: '/api/browser/profiles', method: 'POST', headers: { Host: host, Origin: `http://127.0.0.1:${port + 1}`, 'Content-Type': 'application/json' } });
    check('同 Host 不同端口仍视为跨 Origin', crossPort.status === 403 && JSON.parse(crossPort.text).code === 'E_ORIGIN_REJECTED' && calls.length === before, String(crossPort.status));
    const sameOrigin = await httpRequest({ port, pathname: '/api/browser/profiles', method: 'POST', headers: { Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' } });
    check('同 Origin 写请求正常进入 handler', sameOrigin.status === 200 && calls.length === before + 1, String(sameOrigin.status));
    const noOrigin = await httpRequest({ port, pathname: '/api/browser/profiles', method: 'POST', headers: { Host: host, 'Content-Type': 'application/json' } });
    check('无 Origin 的非浏览器客户端仍可写', noOrigin.status === 200 && calls.length === before + 2, String(noOrigin.status));
  } finally {
    await close(server);
  }
}

async function testAllowedHostsEnv() {
  section('CVS_ALLOWED_HOSTS 环境变量');
  const previous = process.env.CVS_ALLOWED_HOSTS;
  process.env.CVS_ALLOWED_HOSTS = 'env-cockpit.test';
  const server = createUiServer(ROOT, { apiTarget: 'http://127.0.0.1:1', browserApiHandler: async (_req, res) => res.end('{}') });
  const port = await listen(server);
  try {
    const allowed = await httpRequest({ port, pathname: '/app/', headers: { Host: 'env-cockpit.test' } });
    check('CVS_ALLOWED_HOSTS 环境变量可放行配置 Host', allowed.status === 200, String(allowed.status));
    const denied = await httpRequest({ port, pathname: '/app/', headers: { Host: 'not-allowed.test' } });
    check('未配置 Host 仍返回 403', denied.status === 403, String(denied.status));
  } finally {
    await close(server);
    if (previous === undefined) delete process.env.CVS_ALLOWED_HOSTS;
    else process.env.CVS_ALLOWED_HOSTS = previous;
  }
}

async function testRealHandlerIntegration() {
  section('真实 S4 handler → Browser API client 集成');
  let createBotApiHandler;
  try {
    ({ createBotApiHandler } = await import('../server/bot-api.mjs'));
    check('S4 createBotApiHandler 可导入', true);
  } catch (error) {
    check('S4 createBotApiHandler 可导入', false, error.message);
    return;
  }
  const api = await import('../app/shared/browser-api.mjs');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-browser-ui-'));
  const profiles = new Map();
  const browser = {
    async listBrowserProfiles() {
      return { ok: true, profiles: [...profiles.values()] };
    },
    async createBrowserProfile({ profileName }) {
      const profile = {
        profileName,
        userDataDir: path.join(tempRoot, '.cvs', 'browser', 'profiles', profileName, 'chrome'),
        statePath: path.join(tempRoot, '.cvs', 'browser', 'profiles', profileName, 'storage-state.json'),
        historyPath: path.join(tempRoot, '.cvs', 'browser', 'profiles', profileName, 'history.jsonl'),
        hasProfile: true,
        hasState: false,
        lastOpenedAt: null,
        lastSavedAt: null,
        historyEntries: 0,
        active: false,
      };
      profiles.set(profileName, profile);
      return profile;
    },
    async deleteBrowserProfile({ profileName, apply }) {
      if (apply) profiles.delete(profileName);
      return { ok: true, profileName, deleted: apply, dryRun: !apply };
    },
    async openBrowserSession({ profileName, headless }) {
      return {
        sessionId: 'session-1',
        profileName,
        headless,
        attached: false,
        userDataDir: path.join(tempRoot, '.cvs', 'browser', 'profiles', profileName, 'chrome'),
        statePath: path.join(tempRoot, '.cvs', 'browser', 'profiles', profileName, 'storage-state.json'),
        historyPath: path.join(tempRoot, '.cvs', 'browser', 'profiles', profileName, 'history.jsonl'),
      };
    },
    async saveBrowserSession({ sessionId }) {
      const profileName = 'work';
      return {
        ok: true,
        profileName,
        sessionId,
        statePath: path.join(tempRoot, '.cvs', 'browser', 'profiles', profileName, 'storage-state.json'),
        savedAt: '2026-12-09T00:00:00.000Z',
        cookies: 1,
        origins: 1,
        sessionStorageOrigins: 0,
        bytes: 128,
        sha256: 'abc123',
      };
    },
    async closeBrowserSession({ sessionId, profileName }) {
      return { ok: true, sessionId, profileName, closedAt: '2026-12-09T00:00:01.000Z' };
    },
    async readBrowserHistory({ profileName }) {
      return { ok: true, profileName, total: 0, entries: [], corruptLines: 0 };
    },
  };
  const handler = createBotApiHandler({ root: tempRoot, browser });
  const server = createUiServer(tempRoot, { apiTarget: 'http://127.0.0.1:1', browserApiHandler: handler.handle });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => originalFetch(String(input).startsWith('/') ? `${base}${input}` : input, init);
  try {
    await checkAsync('真实 handler 创建 Profile 的嵌套响应可被 client 消费', async () => {
      const body = await api.createBrowserProfile({ profileName: 'work', headless: true });
      assert.equal(body.profile.profileName, 'work');
      return 'body.profile.profileName';
    });
    await checkAsync('真实 handler 列表响应可被 client 消费', async () => {
      const body = await api.listBrowserProfiles();
      assert.equal(body.profiles[0].profileName, 'work');
      return 'profiles[0].profileName';
    });
    await checkAsync('真实 handler 会话响应可被 client 消费', async () => {
      const body = await api.openBrowserSession({ profileName: 'work', headless: true });
      assert.equal(body.session.sessionId, 'session-1');
      return 'session.sessionId';
    });
    await checkAsync('真实 handler 保存登录态嵌套 state 数字 counts 可被 client 消费', async () => {
      const body = await api.saveBrowserState({ sessionId: 'session-1', apply: true });
      const state = body.state || body;
      assert.equal(state.cookies, 1);
      assert.equal(state.bytes, 128);
      assert.equal(typeof state.cookies, 'number');
      return 'state.cookies/state.bytes';
    });
    await checkAsync('真实 handler 删除 dry-run/apply 语义可被 client 消费', async () => {
      const dry = await api.deleteBrowserProfile({ profileName: 'work' });
      assert.equal(dry.dryRun, true);
      const applied = await api.deleteBrowserProfile({ profileName: 'work', apply: true });
      assert.equal(applied.deleted, true);
      return 'dryRun/deleted';
    });
  } finally {
    globalThis.fetch = originalFetch;
    await close(server);
    await handler.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  await testStaticContract();
  await testAgentExperienceContracts();
  await testTaskValidation();
  await testApiClient();
  await testServerContract();
  await testAllowedHostsEnv();
  await testRealHandlerIntegration();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
  console.error('[fatal]', error?.stack || error);
  process.exit(1);
});
