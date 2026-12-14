#!/usr/bin/env node
/** U3 project-state regression suite. Pure Node; no browser or renderer. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createUiServer } from '../app/ui/serve.mjs';
import * as projectStore from '../app/shared/project-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const fixtureSpec = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL  ${name}\n      ${error?.stack || error}`);
  }
}

async function jsonFetch(url, init = {}) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  return { res, body, text };
}

function specNamed(title) {
  const spec = structuredClone(fixtureSpec);
  spec.meta = { ...(spec.meta || {}), title, name: title };
  return spec;
}

function loadSharedUi() {
  const source = fs.readFileSync(path.join(ROOT, 'app/shared/ui.js'), 'utf8');
  const context = {
    console, setTimeout, clearTimeout, URL, AbortController, DOMException,
    document: { readyState: 'loading', addEventListener() {}, removeEventListener() {}, querySelector() { return null; } },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    CustomEvent: class { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } },
    dispatchEvent() {},
    requestAnimationFrame(fn) { return setTimeout(fn, 0); },
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'app/shared/ui.js' });
  return context.CVSUI;
}

console.log(`[test-project-state] root: ${ROOT}`);

await test('Studio 接线多项目、自动保存、草稿恢复、全局编辑栈与命令注册', () => {
  const html = fs.readFileSync(path.join(ROOT, 'app/studio/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'app/studio/app.js'), 'utf8');
  for (const token of ['/api/projects', 'createAutosaver', 'createDraftStore', 'editStack', 'registerCommand', 'beforeunload', 'draftRecovery']) {
    assert.ok((html + app).includes(token), `missing ${token}`);
  }
  assert.match(app, /Ctrl\+Z|undoEdit/, 'global undo shortcut must be wired');
  assert.match(app, /Ctrl\+Shift\+Z|redoEdit/, 'global redo shortcut must be wired');
});

await test('项目存储保持每项目独立 spec 与 outDir，并拒绝路径穿越', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u3-store-'));
  try {
    projectStore.saveProject(root, specNamed('Default'), { validationRoot: ROOT });
    const alpha = projectStore.createProject(root, { name: 'Alpha', spec: specNamed('Alpha') });
    const beta = projectStore.createProject(root, { name: 'Beta', spec: specNamed('Beta') });
    assert.match(alpha.id, /^[a-z0-9][a-z0-9-]+$/);
    assert.notEqual(alpha.id, beta.id);
    assert.equal(projectStore.resolveProjectRoot(root, alpha.id), path.join(root, 'projects', alpha.id));
    projectStore.setActiveProjectId(root, beta.id);
    assert.equal(projectStore.getActiveProjectId(root), beta.id);
    const listed = projectStore.listProjects(root);
    assert.equal(listed.active, beta.id);
    assert.ok(listed.projects.some((item) => item.id === alpha.id && item.name === 'Alpha'));
    assert.throws(() => projectStore.resolveProjectRoot(root, '../escape'), /project|path|invalid/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('HTTP 项目会话支持新建、最近打开、切换且不串数据', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u3-http-'));
  const server = createUiServer(root, { apiTarget: 'http://127.0.0.1:1' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const initial = await jsonFetch(`${base}/api/projects`);
    assert.equal(initial.res.status, 200, JSON.stringify(initial.body));
    assert.equal(initial.body.active, 'default');

    const alphaRes = await jsonFetch(`${base}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alpha' }),
    });
    assert.equal(alphaRes.res.status, 201, JSON.stringify(alphaRes.body));
    const alpha = alphaRes.body.project;
    await jsonFetch(`${base}/api/projects/${alpha.id}/select`, { method: 'POST' });
    const alphaSave = await jsonFetch(`${base}/api/project?project=${encodeURIComponent(alpha.id)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(specNamed('Alpha')),
    });
    assert.equal(alphaSave.res.status, 200, JSON.stringify(alphaSave.body));
    await sleep(20);

    const betaRes = await jsonFetch(`${base}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Beta' }),
    });
    assert.equal(betaRes.res.status, 201, JSON.stringify(betaRes.body));
    const beta = betaRes.body.project;
    await jsonFetch(`${base}/api/projects/${beta.id}/select`, { method: 'POST' });
    const betaSave = await jsonFetch(`${base}/api/project?project=${encodeURIComponent(beta.id)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(specNamed('Beta')),
    });
    assert.equal(betaSave.res.status, 200, JSON.stringify(betaSave.body));

    const recent = await jsonFetch(`${base}/api/projects`);
    assert.equal(recent.body.active, beta.id);
    assert.equal(recent.body.projects[0].id, beta.id, 'most recently opened project must be first');

    await jsonFetch(`${base}/api/projects/${alpha.id}/select`, { method: 'POST' });
    const active = await jsonFetch(`${base}/api/project?project=${encodeURIComponent(alpha.id)}`);
    assert.equal(active.res.status, 200);
    assert.equal(active.body.spec.meta.title, 'Alpha');
    assert.equal(active.body.project.id, alpha.id);
    const status = await jsonFetch(`${base}/api/project/status?project=${encodeURIComponent(alpha.id)}`);
    assert.equal(status.body.projectId, alpha.id);
    assert.equal(status.body.exists, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('项目写接口拒绝无作用域请求，旧标签页只能写回自己加载的项目', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u3-scope-'));
  const server = createUiServer(root, { apiTarget: 'http://127.0.0.1:1' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const alphaRes = await jsonFetch(`${base}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alpha', spec: specNamed('Alpha') }),
    });
    const betaRes = await jsonFetch(`${base}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Beta', spec: specNamed('Beta') }),
    });
    const alpha = alphaRes.body.project.id;
    const beta = betaRes.body.project.id;
    const unscoped = await jsonFetch(`${base}/api/project`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(specNamed('Must not overwrite Beta')),
    });
    assert.equal(unscoped.res.status, 400, JSON.stringify(unscoped.body));
    assert.equal(unscoped.body.code, 'E_PROJECT_SCOPE');

    const alphaSave = await jsonFetch(`${base}/api/project?project=${encodeURIComponent(alpha)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(specNamed('Alpha from old tab')),
    });
    assert.equal(alphaSave.res.status, 200, JSON.stringify(alphaSave.body));
    const betaRead = await jsonFetch(`${base}/api/project?project=${encodeURIComponent(beta)}`);
    assert.equal(betaRead.body.spec.meta.title, 'Beta');
    const alphaRead = await jsonFetch(`${base}/api/project?project=${encodeURIComponent(alpha)}`);
    assert.equal(alphaRead.body.spec.meta.title, 'Alpha from old tab');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('项目保存带版本冲突检测，陈旧版本返回 409 且不覆盖新稿', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u3-version-'));
  const server = createUiServer(root, { apiTarget: 'http://127.0.0.1:1' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await jsonFetch(`${base}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Versioned', spec: specNamed('Version 1') }),
    });
    const id = created.body.project.id;
    const first = await jsonFetch(`${base}/api/project?project=${encodeURIComponent(id)}`);
    assert.equal(typeof first.body.version, 'string');
    assert.ok(first.body.version.length > 0);
    const save2 = await jsonFetch(`${base}/api/project?project=${encodeURIComponent(id)}&version=${encodeURIComponent(first.body.version)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(specNamed('Version 2')),
    });
    assert.equal(save2.res.status, 200, JSON.stringify(save2.body));
    assert.notEqual(save2.body.version, first.body.version);
    const conflict = await jsonFetch(`${base}/api/project?project=${encodeURIComponent(id)}&version=${encodeURIComponent(first.body.version)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(specNamed('Stale overwrite')),
    });
    assert.equal(conflict.res.status, 409, JSON.stringify(conflict.body));
    assert.equal(conflict.body.code, 'E_VERSION_CONFLICT');
    const current = await jsonFetch(`${base}/api/project?project=${encodeURIComponent(id)}`);
    assert.equal(current.body.spec.meta.title, 'Version 2');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('项目请求体全链路 2MiB 上限，超限在保存前返回 413', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u3-body-'));
  const server = createUiServer(root, { apiTarget: 'http://127.0.0.1:1' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const huge = JSON.stringify({ name: 'x'.repeat(2 * 1024 * 1024) });
    const response = await jsonFetch(`${base}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: huge,
    });
    assert.equal(response.res.status, 413, JSON.stringify(response.body));
    assert.equal(response.body.code, 'E_BODY_TOO_LARGE');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('项目根 realpath 校验拒绝目录 junction/symlink 逃逸', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u3-realpath-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u3-outside-'));
  try {
    fs.mkdirSync(path.join(root, 'projects'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'projects', 'escape'), 'junction');
    assert.throws(() => projectStore.resolveProjectRoot(root, 'escape'), (error) => {
      assert.match(error.code || '', /E_PROJECT_PATH|E_PROJECT_ID/);
      return true;
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

await test('共享项目客户端显式携带 projectId 与 version，不依赖保存时全局 active', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const calls = [];
  globalThis.window = { dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url) === '/api/projects') {
      return new Response(JSON.stringify({ ok: true, active: 'alpha' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url).startsWith('/api/project?project=alpha')) {
      if (init.method === 'PUT') {
        return new Response(JSON.stringify({ ok: true, spec: JSON.parse(init.body), version: 'v2', updatedAt: 'now' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, spec: specNamed('Alpha'), version: 'v1', updatedAt: 'then' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: false, error: 'unexpected url' }), { status: 500 });
  };
  try {
    const client = await import(`../app/shared/project.mjs?scope-test=${Date.now()}`);
    const loaded = await client.loadProject();
    assert.equal(loaded.projectId, 'alpha');
    assert.equal(loaded.version, 'v1');
    await client.saveProject(loaded.spec);
    const readCall = calls.find((call) => !call.init.method && call.url.startsWith('/api/project?'));
    const writeCall = calls.find((call) => call.init.method === 'PUT');
    assert.match(readCall.url, /project=alpha/);
    assert.match(writeCall.url, /project=alpha/);
    assert.match(writeCall.url, /version=v1/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
  }
});


await test('共享 EditStack 跨面板单例、限制容量、撤销/重做且新编辑截断 redo', () => {
  const ui = loadSharedUi();
  const stack = new ui.EditStack({ limit: 2, maxBytes: 4096 });
  stack.setInitial({ value: 0 });
  stack.update('one', { value: 1 });
  stack.update('two', { value: 2 });
  stack.update('three', { value: 3 });
  assert.equal(stack.undo().value, 2);
  assert.equal(stack.redo().value, 3);
  assert.equal(stack.undo().value, 2);
  stack.update('branch', { value: 4 });
  assert.equal(stack.canRedo(), false);
  assert.equal(stack.current().value, 4);
  assert.ok(stack.bytes <= 4096);

  const tiny = new ui.EditStack({ limit: 20, maxBytes: 48 });
  tiny.setInitial('seed');
  tiny.update('large', 'x'.repeat(256));
  assert.ok(tiny.bytes <= 48, `history exceeded memory cap: ${tiny.bytes}`);
});

await test('自动保存防抖、保存失败状态与草稿存储可恢复', async () => {
  const ui = loadSharedUi();
  assert.equal(typeof ui.createAutosaver, 'function');
  assert.equal(typeof ui.createDraftStore, 'function');
  const calls = [];
  const events = [];
  const autosaver = ui.createAutosaver({
    delay: 8,
    save: async (spec) => { calls.push(spec); return { ok: true, spec }; },
    onStatus: (status) => events.push(status),
  });
  autosaver.schedule({ value: 1 });
  autosaver.schedule({ value: 2 });
  autosaver.schedule({ value: 3 });
  const result = await autosaver.flush();
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].value, 3);
  assert.ok(events.includes('saving'));
  assert.ok(events.includes('saved'));

  const failing = ui.createAutosaver({
    delay: 8,
    save: async () => { throw new TypeError('Failed to fetch'); },
    onStatus: (status) => events.push(status),
  });
  failing.schedule({ value: 4 });
  const failed = await failing.flush();
  assert.equal(failed.ok, false);
  assert.ok(events.includes('error'));

  const map = new Map();
  const storage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
  const drafts = ui.createDraftStore({ storage, prefix: 'cvs-test-draft' });
  assert.equal(drafts.write('alpha', { value: 7 }).ok, true);
  assert.equal(JSON.stringify(drafts.read('alpha')), JSON.stringify({ value: 7 }));
  drafts.remove('alpha');
  assert.equal(drafts.read('alpha'), null);
});

await test('自动保存串行合并在途编辑，旧响应不覆盖新稿且冲突后重新调度', async () => {
  const ui = loadSharedUi();
  const calls = [];
  const releases = [];
  const events = [];
  let active = 0;
  let maxActive = 0;
  const autosaver = ui.createAutosaver({
    delay: 1,
    save: (spec) => {
      calls.push(spec.value);
      active++;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve, reject) => releases.push(() => {
        active--;
        if (spec.value === 1) {
          const error = new Error('version conflict');
          error.status = 409;
          error.code = 'E_VERSION_CONFLICT';
          reject(error);
        } else resolve({ ok: true, spec });
      }));
    },
    onStatus: (status) => events.push(status),
  });
  autosaver.schedule({ value: 1 });
  const draining = autosaver.flush();
  await sleep(5);
  assert.deepEqual(calls, [1]);
  autosaver.schedule({ value: 2 });
  autosaver.schedule({ value: 3 });
  assert.deepEqual(calls, [1], 'in-flight save must not start a concurrent request');
  releases[0]();
  await sleep(5);
  assert.deepEqual(calls, [1, 3], 'newer pending edits must merge into one queued save');
  releases[1]();
  const result = await draining;
  assert.equal(result.ok, true);
  assert.equal(maxActive, 1);
  assert.ok(events.includes('error'), 'conflict must remain visible');
  assert.equal(events.filter((event) => event === 'saved').length, 1, 'only the newest save may emit saved');
});

await test('CVSUI 提供 project scope 与 autosave 基础设施 API', () => {
  const ui = loadSharedUi();
  assert.equal(typeof ui.autosave, 'function');
  assert.equal(typeof ui.projectScope?.set, 'function');
  assert.equal(typeof ui.projectScope?.get, 'function');
  assert.equal(typeof ui.projectScope?.isCurrent, 'function');
  const alpha = ui.projectScope.set('alpha');
  assert.equal(ui.projectScope.get().projectId, 'alpha');
  assert.equal(ui.projectScope.isCurrent(alpha), true);
  const beta = ui.projectScope.set('beta');
  assert.equal(ui.projectScope.isCurrent(alpha), false);
  assert.equal(ui.projectScope.isCurrent(beta), true);
});

await test('Ctrl/⌘+Z 在输入框保留原生撤销，只有 editStack 实际执行才阻止默认行为', () => {
  const ui = loadSharedUi();
  ui.installShortcuts();
  ui.editStack.setInitial({ value: 0 });
  ui.editStack.update('one', { value: 1 });
  const inputEvent = {
    key: 'z', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false,
    isComposing: false, defaultPrevented: false,
    target: { closest: () => ({ tagName: 'INPUT' }) },
    preventDefault() { this.defaultPrevented = true; },
  };
  assert.equal(ui.handleShortcut(inputEvent), false);
  assert.equal(inputEvent.defaultPrevented, false);
  assert.equal(ui.editStack.current().value, 1);

  const bodyEvent = { ...inputEvent, target: { closest: () => null }, defaultPrevented: false };
  assert.equal(ui.handleShortcut(bodyEvent), true);
  assert.equal(bodyEvent.defaultPrevented, true);
  assert.equal(ui.editStack.current().value, 0);

  const emptyEvent = { ...bodyEvent, defaultPrevented: false };
  assert.equal(ui.handleShortcut(emptyEvent), false);
  assert.equal(emptyEvent.defaultPrevented, false, 'no history must not swallow native undo');
});

await test('Studio 保存统一经过串行 autosaver，并携带 project version/epoch 作用域', () => {
  const app = fs.readFileSync(path.join(ROOT, 'app/studio/app.js'), 'utf8');
  assert.match(app, /projectVersion/, 'Studio must retain the loaded project version');
  assert.match(app, /projectScope\.set/, 'Studio must publish project scope changes');
  assert.match(app, /autosaver\.schedule\(specToSave\)/, 'manual and automatic saves must share the serial queue');
  assert.match(app, /autosaver\.flush\(\)/, 'save callers must await the serial drain');
  assert.match(app, /expectedVersion|version=/, 'save requests must send optimistic concurrency version');
  assert.match(app, /E_VERSION_CONFLICT|status === 409/, 'conflicts must be handled explicitly');
});

await test('Studio 生成、LUT、构建轮询与日志请求全部绑定 project epoch，切换时取消在途请求', () => {
  const app = fs.readFileSync(path.join(ROOT, 'app/studio/app.js'), 'utf8');
  for (const token of ['captureScope', 'isCurrentScope', 'generationController', 'buildController', 'projectEpoch']) {
    assert.ok(app.includes(token), `missing async isolation token ${token}`);
  }
  assert.match(app, /generationController\?\.abort\(\)/, 'project switch must abort generation/LUT requests');
  assert.match(app, /buildController\?\.abort\(\)/, 'project switch must abort build fetches');
  assert.match(app, /\/jobs\?project=\$\{encodeURIComponent\(state\.projectId\)\}/, 'build create/list must be project scoped');
  assert.match(app, /\/jobs\/\$\{encodeURIComponent\(id\)\}\?project=/, 'build poll must be project scoped');
  for (const name of ['runImageGeneration', 'runVideoGeneration', 'runLutImport', 'refreshBuildJob', 'loadBuildLog']) {
    const start = app.indexOf(`async function ${name}`);
    assert.ok(start >= 0, `missing ${name}`);
    const body = app.slice(start, app.indexOf('\nasync function ', start + 1) < 0 ? app.length : app.indexOf('\nasync function ', start + 1));
    assert.match(body, /captureScope\(\)/, `${name} must capture project scope`);
    assert.match(body, /isCurrentScope\(scope\)/, `${name} must reject stale results`);
  }
});

await test('刷新恢复不吞 API/网络错误，构建中心显示技术详情并可重试恢复', () => {
  const app = fs.readFileSync(path.join(ROOT, 'app/studio/app.js'), 'utf8');
  assert.match(app, /buildRestoreError/, 'restore failures need explicit state');
  assert.match(app, /renderBuildJob\([^\n]*fetchError|renderBuildJob\([^\n]*info/, 'restore failures must reach the build error UI');
  assert.match(app, /retryBuild[\s\S]*restoreBuildJob/, 'retry must be able to retry restoration');
  assert.doesNotMatch(app, /build API may be unavailable; project editing still works/, 'build list errors must not be swallowed');
  assert.doesNotMatch(app, /stale local job id: show the empty state instead of blocking Studio/, 'stale job errors must not be swallowed');
});

await test('Studio 资产导入 realpath 校验拒绝目录 junction 逃逸', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u3-asset-link-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u3-asset-out-'));
  const server = createUiServer(root, { apiTarget: 'http://127.0.0.1:1' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'assets', 'escape'), 'junction');
    const response = await jsonFetch(`${base}/api/studio/assets/import?project=default`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: '/assets/escape/secret.txt' }),
    });
    assert.equal(response.res.status, 400, JSON.stringify(response.body));
    assert.equal(response.body.code, 'E_ASSET_PATH');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

await test('产物 tabs 与项目 popover 具备 ARIA、roving tabindex、方向键与焦点管理', () => {
  const html = fs.readFileSync(path.join(ROOT, 'app/studio/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'app/studio/app.js'), 'utf8');
  const ui = fs.readFileSync(path.join(ROOT, 'app/shared/ui.js'), 'utf8');
  assert.match(html, /id="projectMenu"[^>]*role="dialog"[^>]*aria-label=/, 'project popover needs dialog semantics');
  assert.match(html, /id="projectList"[^>]*role="menu"/, 'project list needs menu semantics');
  assert.match(app, /role', 'menuitemradio'/, 'project items need menuitemradio semantics');
  assert.match(app, /aria-checked/, 'project items need selected state');
  assert.match(app, /projectList[\s\S]*ArrowDown[\s\S]*ArrowUp[\s\S]*Home[\s\S]*End/, 'project menu needs roving keyboard navigation');
  assert.match(app, /artifact-tab-/, 'artifact tabs need stable ids');
  assert.match(app, /ArrowLeft[\s\S]*ArrowRight[\s\S]*Home[\s\S]*End/, 'artifact tabs need keyboard navigation');
  assert.match(app, /tabIndex/, 'tabs need roving tabindex');
  assert.match(ui, /aria-expanded/, 'popover trigger must expose expanded state');
  assert.match(ui, /function openPopover[\s\S]*focus\(/, 'opening a popover must move focus inside');
  assert.match(ui, /function closePopover[\s\S]*focus\(/, 'closing a popover must restore focus');
  assert.match(ui, /event\.key === 'Escape'[\s\S]*closePopover/, 'Escape must close the popover');
});

await test('网络错误转用户文案、技术详情保留且未保存离开保护生效', () => {
  const ui = loadSharedUi();
  assert.equal(typeof ui.friendlyError, 'function');
  const offline = ui.friendlyError(new TypeError('Failed to fetch'), { action: '保存项目' });
  assert.match(offline.message, /网络|连接/);
  assert.match(offline.nextStep, /重试|检查/);
  assert.match(offline.detail, /Failed to fetch/);
  assert.equal(ui.shouldBlockUnload({ dirty: true, saveStatus: 'saved' }), true);
  assert.equal(ui.shouldBlockUnload({ dirty: false, saveStatus: 'saved' }), false);
  assert.equal(ui.shouldBlockUnload({ dirty: false, saveStatus: 'error' }), true);
});

await test('命令面板注册表接受页面动作与 Studio 自定义命令', () => {
  const ui = loadSharedUi();
  assert.equal(typeof ui.registerCommand, 'function');
  assert.equal(typeof ui.listCommands, 'function');
  const unregister = ui.registerCommand({
    id: 'studio-test-build', label: '构建当前项目', group: '动作', icon: 'build',
    keywords: 'build render', run() {},
  });
  assert.ok(ui.listCommands().some((item) => item.id === 'studio-test-build'));
  unregister();
  assert.ok(!ui.listCommands().some((item) => item.id === 'studio-test-build'));

  const source = fs.readFileSync(path.join(ROOT, 'app/shared/ui.js'), 'utf8');
  const studio = fs.readFileSync(path.join(ROOT, 'app/studio/app.js'), 'utf8');
  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) assert.ok(source.includes(`event.key === '${key}'`), `command palette missing ${key}`);
  for (const id of ['studio-save', 'studio-build', 'studio-undo', 'studio-redo', 'studio-projects']) assert.ok(studio.includes(`id: '${id}'`), `Studio missing command ${id}`);
  assert.ok(source.includes("label: '切换亮/暗主题'"), 'theme command missing');
});

console.log(`\nRan ${passed + failed} tests`);
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
