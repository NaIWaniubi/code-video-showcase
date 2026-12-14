#!/usr/bin/env node
/**
 * test-mcp-browser.mjs — S3 MCP Browser/Bot tool contract regressions.
 *
 *   node scripts/test-mcp-browser.mjs
 *
 * No Chrome is launched. Tool-level tests inject fake S1/S2 implementations;
 * stdio tests exercise the real opt-in tool table and the read-only cvs_plan fix.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertInsideRoot, ROOT } from '../mcp/server.mjs';
import { createBrowserTools } from '../mcp/browser-tools.mjs';

const BIN = process.execPath;
const tests = [];
let passed = 0;
let failed = 0;

function test(name, fn) {
  tests.push({ name, fn });
}

const LEGACY_TOOL_NAMES = [
  'cvs_new', 'cvs_suggest', 'cvs_lint', 'cvs_plan', 'cvs_build', 'cvs_edit',
  'cvs_qa', 'cvs_diff', 'cvs_ship', 'cvs_demo', 'cvs_image', 'cvs_taste',
  'cvs_caption', 'cvs_attest', 'cvs_health', 'cvs_ref', 'cvs_ref_video',
  'cvs_deliver', 'cvs_flow', 'cvs_ingest', 'cvs_score', 'cvs_variant', 'cvs_gc',
];
const BROWSER_TOOL_NAMES = [
  'cvs_browser_profiles',
  'cvs_browser_session_open',
  'cvs_browser_session_close',
  'cvs_browser_act',
  'cvs_browser_save_state',
  'cvs_browser_history',
  'cvs_bot_plan',
  'cvs_bot_run',
];

function startServer(env = {}) {
  const child = spawn(BIN, ['mcp/server.mjs'], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
    windowsHide: true,
  });
  const pending = new Map();
  const messages = [];
  let buffer = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      messages.push(message);
      if (message.id != null && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(entry.timer);
        entry.resolve(message);
      }
    }
  });
  const send = (request, timeoutMs = 30000) => {
    if (request.id == null) {
      child.stdin.write(`${JSON.stringify(request)}\n`);
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(request.id);
        reject(new Error(`timeout waiting for ${request.method} id=${request.id}: ${stderr}`));
      }, timeoutMs);
      pending.set(request.id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify(request)}\n`);
    });
  };
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise((resolve) => child.once('close', resolve));
    child.stdin.end();
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  };
  return { child, send, messages, stop };
}

async function rpc(send, id, method, params = {}) {
  return send({ jsonrpc: '2.0', id, method, params });
}

function makeSession(overrides = {}) {
  return {
    sessionId: 'session-1',
    profileName: 'default',
    headless: true,
    attached: false,
    userDataDir: path.join(ROOT, '.cvs', 'browser', 'profiles', 'default', 'chrome'),
    statePath: path.join(ROOT, '.cvs', 'browser', 'profiles', 'default', 'storage-state.json'),
    historyPath: path.join(ROOT, '.cvs', 'browser', 'profiles', 'default', 'history.jsonl'),
    ...overrides,
  };
}

function plannedResult(overrides = {}) {
  return {
    ok: true,
    runId: 'run-test',
    taskName: 'test-task',
    profileName: 'default',
    status: 'done',
    startedAt: '2026-12-09T00:00:00.000Z',
    finishedAt: '2026-12-09T00:00:00.001Z',
    steps: [{
      id: 's1',
      action: 'navigate',
      status: 'skipped',
      attempts: 0,
      startedAt: '2026-12-09T00:00:00.000Z',
      finishedAt: '2026-12-09T00:00:00.001Z',
      durationMs: 0,
      output: { planned: true },
      errorCode: null,
      errorMessage: null,
    }],
    historyPath: null,
    statePath: null,
    artifacts: [],
    ...overrides,
  };
}

function extractStep(output, overrides = {}) {
  return {
    ...plannedResult().steps[0],
    action: 'extract',
    status: 'done',
    attempts: 1,
    output,
    ...overrides,
  };
}

function validTask(overrides = {}) {
  return {
    version: 1,
    apply: false,
    name: 'test-task',
    profileName: 'default',
    headless: true,
    saveState: true,
    storageStatePath: null,
    allowPrivateNetwork: false,
    timeoutMs: 30000,
    retries: 0,
    steps: [{ id: 's1', action: 'navigate', params: { url: 'https://example.test/' } }],
    ...overrides,
  };
}

function makeToolSet(overrides = {}) {
  const calls = [];
  const sessions = new Map();
  const browserApi = {
    async listBrowserProfiles(args) {
      calls.push(['listBrowserProfiles', args]);
      return {
        ok: true,
        profiles: [{
          profileName: 'default',
          userDataDir: path.join(ROOT, '.cvs', 'browser', 'profiles', 'default', 'chrome'),
          statePath: path.join(ROOT, '.cvs', 'browser', 'profiles', 'default', 'storage-state.json'),
          historyPath: path.join(ROOT, '.cvs', 'browser', 'profiles', 'default', 'history.jsonl'),
          hasProfile: true,
          hasState: false,
          lastOpenedAt: null,
          lastSavedAt: null,
          historyEntries: 0,
          active: false,
          cookie: 'profile-cookie-secret',
        }],
      };
    },
    async openBrowserSession(args) {
      calls.push(['openBrowserSession', args]);
      const session = makeSession({ adapter: { secret: 'adapter-secret' }, cookie: 'session-cookie-secret' });
      sessions.set(session.sessionId, session);
      return session;
    },
    async restoreBrowserSession(args) {
      calls.push(['restoreBrowserSession', args]);
      const session = makeSession({ sessionId: 'session-restored', attached: false });
      sessions.set(session.sessionId, session);
      return session;
    },
    async saveBrowserSession(args) {
      calls.push(['saveBrowserSession', args]);
      return {
        ok: true,
        profileName: 'default',
        sessionId: args.sessionId,
        statePath: path.join(ROOT, '.cvs', 'browser', 'profiles', 'default', 'storage-state.json'),
        savedAt: '2026-12-09T00:00:00.000Z',
        cookies: 1,
        origins: 1,
        sessionStorageOrigins: 1,
        bytes: 42,
        sha256: 'a'.repeat(64),
        storageState: { cookies: [{ value: 'saved-cookie-secret' }] },
        value: 'saved-value-secret',
      };
    },
    async closeBrowserSession(args) {
      calls.push(['closeBrowserSession', args]);
      sessions.delete(args.sessionId);
      return { ok: true, sessionId: args.sessionId, profileName: 'default', closedAt: '2026-12-09T00:00:01.000Z' };
    },
    async readBrowserHistory(args) {
      calls.push(['readBrowserHistory', args]);
      return {
        ok: true,
        profileName: args.profileName,
        total: 1,
        corruptLines: 2,
        entries: [{
          seq: 1,
          at: '2026-12-09T00:00:00.000Z',
          profileName: args.profileName,
          sessionId: 'session-1',
          action: 'navigate',
          target: 'https://example.test/?token=history-token-secret#fragment',
          status: 'ok',
          durationMs: 1,
          fromUrl: 'about:blank',
          toUrl: 'https://example.test/?cookie=history-cookie-secret',
          errorCode: null,
          artifact: null,
          value: 'history-value-secret',
          formText: 'history-form-secret',
        }],
      };
    },
    async appendBrowserHistory(args) {
      calls.push(['appendBrowserHistory', args]);
      return { seq: 1, ...args };
    },
    ...overrides.browserApi,
  };
  const botApi = {
    validateBrowserTask(task) {
      calls.push(['validateBrowserTask', task]);
      return { ok: true, errors: [], value: structuredClone(task) };
    },
    async runBrowserBot(args) {
      calls.push(['runBrowserBot', args]);
      return plannedResult({
        taskName: args.task.name,
        profileName: args.task.profileName,
        steps: [{
          id: 's1',
          action: 'extract',
          status: args.task.apply ? 'done' : 'skipped',
          attempts: args.task.apply ? 1 : 0,
          startedAt: '2026-12-09T00:00:00.000Z',
          finishedAt: '2026-12-09T00:00:00.001Z',
          durationMs: 0,
          output: args.task.apply
            ? { mode: 'value', selector: '#secret', value: 'extracted-form-secret', text: 'form-text-secret', html: '<p>html-form-secret</p>', innerText: 'inner-text-secret', url: 'https://example.test/?token=bot-token-secret' }
            : { planned: true },
          errorCode: null,
          errorMessage: null,
        }],
      });
    },
    async runBrowserActions(args) {
      calls.push(['runBrowserActions', args]);
      return plannedResult({
        taskName: args.taskName,
        profileName: args.session.profileName,
        steps: [{
          id: args.actions[0]?.id || 's1',
          action: args.actions[0]?.action || 'navigate',
          status: 'done',
          attempts: 1,
          startedAt: '2026-12-09T00:00:00.000Z',
          finishedAt: '2026-12-09T00:00:00.001Z',
          durationMs: 1,
          output: { value: 'session-extract-secret', text: 'session-form-secret' },
          errorCode: null,
          errorMessage: null,
        }],
      });
    },
    ...overrides.botApi,
  };
  const tools = createBrowserTools({ assertInsideRoot, root: ROOT, browserApi, botApi });
  return { tools, calls, sessions, byName: new Map(tools.map((tool) => [tool.name, tool])) };
}

function payloadOf(result) {
  assert.equal(result.isError, false, result.text);
  assert.ok(result.structuredContent, 'browser tools must return structuredContent');
  assert.deepEqual(result.structuredContent, result.payload);
  return result.structuredContent;
}

test('default MCP exposes exactly the legacy 23 tools in their original order', async () => {
  const server = startServer({ CVS_ENABLE_BROWSER_TOOLS: '0' });
  try {
    await rpc(server.send, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'browser-test' } });
    const response = await rpc(server.send, 2, 'tools/list');
    assert.deepEqual(response.result.tools.map((tool) => tool.name), LEGACY_TOOL_NAMES);
    const disabled = await rpc(server.send, 3, 'tools/call', { name: 'cvs_browser_profiles', arguments: {} });
    assert.equal(disabled.error.code, -32602, 'disabled browser tools must not be callable');
  } finally {
    await server.stop();
  }
});

test('opt-in MCP appends exactly eight browser/bot tools with complete annotations', async () => {
  const server = startServer({ CVS_ENABLE_BROWSER_TOOLS: '1' });
  try {
    await rpc(server.send, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'browser-test' } });
    const response = await rpc(server.send, 2, 'tools/list');
    const names = response.result.tools.map((tool) => tool.name);
    assert.deepEqual(names, [...LEGACY_TOOL_NAMES, ...BROWSER_TOOL_NAMES]);
    assert.equal(names.length, 31);
    const byName = new Map(response.result.tools.map((tool) => [tool.name, tool]));
    for (const name of BROWSER_TOOL_NAMES) {
      const tool = byName.get(name);
      assert.ok(tool.inputSchema?.properties, `${name} must expose an object schema`);
      assert.deepEqual(Object.keys(tool.annotations).sort(), ['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint']);
      for (const phrase of ['副作用', 'dry-run', '失败', '下一步', '示例：', '何时不用：']) {
        assert.ok(tool.description.includes(phrase), `${name} description must include ${phrase}`);
      }
    }
    const actDescription = byName.get('cvs_browser_act').description;
    assert.match(actDescription, /extract/);
    assert.match(actDescription, /普通[^。]*(可用|透传)|敏感[^。]*脱敏/);
    assert.match(actDescription, /dryRun 默认 true/);
    assert.match(actDescription, /sessionId[\s\S]*cvs_browser_save_state/);
    assert.match(byName.get('cvs_bot_run').description, /dryRun 默认 true/);
    assert.match(byName.get('cvs_bot_run').description, /extract[^。]*(普通|敏感)|普通[^。]*extract|敏感[^。]*脱敏/);
    assert.equal(byName.get('cvs_browser_profiles').annotations.readOnlyHint, true);
    assert.equal(byName.get('cvs_browser_history').annotations.readOnlyHint, true);
    assert.equal(byName.get('cvs_bot_plan').annotations.readOnlyHint, true);
    assert.equal(byName.get('cvs_browser_session_open').annotations.readOnlyHint, false);
    assert.equal(byName.get('cvs_browser_session_close').annotations.idempotentHint, true);
    assert.equal(byName.get('cvs_browser_save_state').annotations.destructiveHint, false);
    assert.equal(byName.get('cvs_browser_act').inputSchema.properties.dryRun.default, true);
    assert.equal(byName.get('cvs_bot_run').inputSchema.properties.dryRun.default, true);
    assert.equal(byName.get('cvs_browser_session_open').inputSchema.properties.profileName.pattern, '^[a-z0-9][a-z0-9-]{0,63}$');
    const actionEnum = byName.get('cvs_browser_act').inputSchema.properties.actions.items.properties.action.enum;
    assert.ok(actionEnum.includes('assert'));
    assert.ok(actionEnum.includes('inspect'));
    assert.ok(actionEnum.includes('select'));
    assert.ok(actionEnum.includes('press'));
    assert.equal(byName.get('cvs_bot_run').inputSchema.properties.task.properties.timeoutMs.maximum, 300000);
    assert.equal(byName.get('cvs_browser_act').inputSchema.properties.timeoutMs.maximum, 300000);

    const escaped = await rpc(server.send, 3, 'tools/call', {
      name: 'cvs_browser_profiles',
      arguments: { root: '../outside' },
    });
    assert.equal(escaped.result.isError, true);
    assert.equal(escaped.result.code, 'E_OUTPATH_ESCAPE');
    assert.deepEqual(escaped.result.structuredContent, escaped.result.payload);
    assert.equal(escaped.result.structuredContent.ok, false);
  } finally {
    await server.stop();
  }
});

test('cvs_plan uses --check and does not write plan.json or segments.txt', async () => {
  fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
  const root = fs.mkdtempSync(path.join(ROOT, 'out', 'mcp-plan-check-'));
  try {
    const specPath = path.join(root, 'spec.json');
    fs.copyFileSync(path.join(ROOT, 'fixtures', 'mini-41s', 'spec.json'), specPath);
    fs.symlinkSync(path.join(ROOT, 'templates'), path.join(root, 'templates'), process.platform === 'win32' ? 'junction' : 'dir');
    const server = startServer({ CVS_ENABLE_BROWSER_TOOLS: '0' });
    try {
      await rpc(server.send, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'plan-test' } });
      const response = await rpc(server.send, 2, 'tools/call', {
        name: 'cvs_plan',
        arguments: { specPath, root },
      }, 120000);
      assert.equal(response.result.isError, false, response.result.content[0].text);
      assert.equal(fs.existsSync(path.join(root, 'out', 'plan.json')), false);
      assert.equal(fs.existsSync(path.join(root, 'out', 'segments.txt')), false);
      const listed = await rpc(server.send, 3, 'tools/list');
      const plan = listed.result.tools.find((tool) => tool.name === 'cvs_plan');
      assert.match(plan.description, /--check/);
      assert.match(plan.description, /不写|只读/);
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('browser tool errors use structured code/error/nextAction and root escape fails closed', async () => {
  const { byName, calls } = makeToolSet();
  const escaped = await byName.get('cvs_browser_profiles').run({ root: '../outside' });
  assert.equal(escaped.isError, true);
  assert.equal(escaped.code, 'E_OUTPATH_ESCAPE');
  assert.equal(escaped.structuredContent.ok, false);
  assert.equal(escaped.structuredContent.code, 'E_OUTPATH_ESCAPE');
  assert.match(escaped.structuredContent.nextAction, /root|根目录/i);
  assert.equal(calls.length, 0, 'root escape must be rejected before S1 is called');

  const invalidProfile = await byName.get('cvs_browser_session_open').run({ profileName: '../evil' });
  assert.equal(invalidProfile.isError, true);
  assert.equal(invalidProfile.code, 'E_BROWSER_PROFILE_NAME');
  assert.match(invalidProfile.structuredContent.nextAction, /profileName|profile/i);
  assert.equal(calls.length, 0, 'invalid profileName must be rejected before S1 is called');
});

test('profile list payload is the frozen shape and strips unexpected secret fields', async () => {
  const { byName } = makeToolSet();
  const payload = payloadOf(await byName.get('cvs_browser_profiles').run({}));
  assert.deepEqual(Object.keys(payload).sort(), ['ok', 'profiles']);
  assert.equal(payload.ok, true);
  assert.equal(payload.profiles.length, 1);
  assert.deepEqual(Object.keys(payload.profiles[0]).sort(), [
    'active', 'hasProfile', 'hasState', 'historyEntries', 'historyPath', 'lastOpenedAt', 'lastSavedAt',
    'profileName', 'statePath', 'userDataDir',
  ]);
  assert.doesNotMatch(JSON.stringify(payload), /profile-cookie-secret/);
});

test('session open projects the public session, caches it, and close is idempotent', async () => {
  const { byName, calls, sessions } = makeToolSet();
  const opened = payloadOf(await byName.get('cvs_browser_session_open').run({ profileName: 'default' }));
  assert.deepEqual(Object.keys(opened).sort(), ['ok', 'session']);
  assert.deepEqual(Object.keys(opened.session).sort(), [
    'attached', 'headless', 'historyPath', 'profileName', 'sessionId', 'statePath', 'userDataDir',
  ]);
  assert.doesNotMatch(JSON.stringify(opened), /adapter-secret|session-cookie-secret/);
  assert.equal(sessions.size, 1);

  const closed = payloadOf(await byName.get('cvs_browser_session_close').run({ sessionId: opened.session.sessionId }));
  assert.equal(closed.ok, true);
  assert.equal(closed.sessionId, opened.session.sessionId);
  assert.equal(sessions.size, 0);
  assert.equal(calls.filter(([name]) => name === 'closeBrowserSession').length, 1);

  const closedAgain = payloadOf(await byName.get('cvs_browser_session_close').run({ sessionId: opened.session.sessionId }));
  assert.equal(closedAgain.ok, true);
  assert.equal(closedAgain.alreadyClosed, true);
  assert.equal(calls.filter(([name]) => name === 'closeBrowserSession').length, 1);
});

test('session open uses restoreBrowserSession when statePath is supplied', async () => {
  const { byName, calls } = makeToolSet();
  const statePath = '.cvs/browser/profiles/default/storage-state.json';
  const opened = payloadOf(await byName.get('cvs_browser_session_open').run({ statePath }));
  assert.equal(opened.session.sessionId, 'session-restored');
  assert.equal(calls.some(([name]) => name === 'restoreBrowserSession'), true);
  assert.equal(calls.some(([name]) => name === 'openBrowserSession'), false);
  const restoreCall = calls.find(([name]) => name === 'restoreBrowserSession');
  assert.equal(restoreCall[1].statePath, path.join(ROOT, statePath));
});

test('save-state returns counts and metadata only, never storage-state values', async () => {
  const { byName } = makeToolSet();
  await byName.get('cvs_browser_session_open').run({});
  const payload = payloadOf(await byName.get('cvs_browser_save_state').run({ sessionId: 'session-1' }));
  assert.deepEqual(Object.keys(payload).sort(), ['ok', 'state']);
  assert.deepEqual(Object.keys(payload.state).sort(), [
    'bytes', 'cookies', 'origins', 'profileName', 'savedAt', 'sessionId', 'sessionStorageOrigins', 'sha256', 'statePath',
  ]);
  assert.equal(payload.state.cookies, 1);
  assert.doesNotMatch(JSON.stringify(payload), /saved-cookie-secret|saved-value-secret/);
});

test('history keeps corruptLines and redacts URL secrets plus unexpected value/form text', async () => {
  const { byName } = makeToolSet();
  const payload = payloadOf(await byName.get('cvs_browser_history').run({ profileName: 'default', limit: 10, offset: 0 }));
  assert.equal(payload.ok, true);
  assert.equal(payload.profileName, 'default');
  assert.equal(payload.total, 1);
  assert.equal(payload.corruptLines, 2);
  assert.equal(payload.entries.length, 1);
  assert.deepEqual(Object.keys(payload.entries[0]).sort(), [
    'action', 'artifact', 'at', 'durationMs', 'errorCode', 'fromUrl', 'profileName', 'seq', 'sessionId', 'status', 'target', 'toUrl',
  ]);
  const serialized = JSON.stringify(payload);
  assert.doesNotMatch(serialized, /history-token-secret|history-cookie-secret|history-value-secret|history-form-secret/);
  assert.doesNotMatch(payload.entries[0].target, /[?&]token=|#fragment/);
  assert.doesNotMatch(payload.entries[0].toUrl, /[?&]cookie=/);
});

test('bot plan validates only, returns the validated task, and redacts typed form text', async () => {
  const task = validTask({
    steps: [{ id: 'type1', action: 'type', params: { selector: '#password', text: 'typed-form-secret' } }],
  });
  const { byName, calls } = makeToolSet();
  const payload = payloadOf(await byName.get('cvs_bot_plan').run({ task }));
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.errors, []);
  assert.equal(payload.result.steps[0].action, 'type');
  assert.equal(payload.result.steps[0].params.text, '[redacted]');
  assert.doesNotMatch(JSON.stringify(payload), /typed-form-secret/);
  assert.equal(calls.some(([name]) => name === 'runBrowserBot'), false);
  assert.equal(calls.some(([name]) => name === 'runBrowserActions'), false);
});

test('bot plan preserves secret environment references without exposing values', async () => {
  const { byName } = makeToolSet();
  const task = validTask({ steps: [
    { id: 'login', action: 'type', params: { selector: '#password', text: { env: 'CVS_MCP_PASSWORD' } } },
  ] });
  const payload = payloadOf(await byName.get('cvs_bot_plan').run({ task }));
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.result.steps[0].params.text, { env: 'CVS_MCP_PASSWORD' });
  assert.doesNotMatch(JSON.stringify(payload), /\[REDACTED\]|hunter2|super-secret/);
});

test('bot plan invalid task returns E_BOT_TASK with validation errors and never executes', async () => {
  const errors = [{ path: 'steps', message: 'must contain between 1 and 100 actions' }];
  const { byName, calls } = makeToolSet({
    botApi: {
      validateBrowserTask() {
        calls.push(['validateBrowserTask']);
        return { ok: false, errors, value: null };
      },
    },
  });
  const result = await byName.get('cvs_bot_plan').run({ task: validTask({ steps: [] }) });
  assert.equal(result.isError, true);
  assert.equal(result.code, 'E_BOT_TASK');
  assert.deepEqual(result.structuredContent.error.errors, errors);
  assert.match(result.structuredContent.nextAction, /cvs_bot_plan|errors|validation/i);
  assert.equal(calls.some(([name]) => name === 'runBrowserBot'), false);
});

test('bot run defaults to dry-run even when task.apply is true and only false executes', async () => {
  const { byName, calls } = makeToolSet();
  const task = validTask({ apply: true });
  const dry = payloadOf(await byName.get('cvs_bot_run').run({ task }));
  assert.equal(dry.ok, true);
  assert.equal(dry.result.steps[0].status, 'skipped');
  let runCall = calls.find(([name]) => name === 'runBrowserBot');
  assert.equal(runCall[1].task.apply, false, 'omitted dryRun must force task.apply=false');

  const applied = payloadOf(await byName.get('cvs_bot_run').run({ task, dryRun: false }));
  assert.equal(applied.result.steps[0].status, 'done');
  runCall = calls.filter(([name]) => name === 'runBrowserBot').at(-1);
  assert.equal(runCall[1].task.apply, true, 'only dryRun=false may execute');
  assert.doesNotMatch(JSON.stringify(applied), /extracted-form-secret|form-text-secret|html-form-secret|inner-text-secret|bot-token-secret/);
});

test('ordinary extract values and text pass through for one-shot and cached sessions', async () => {
  const output = {
    mode: 'value',
    selector: '#headline',
    value: 'environment=production&mode=demo',
    text: 'Visible page heading',
  };
  const result = plannedResult({ steps: [extractStep(output)] });
  const { byName } = makeToolSet({
    botApi: {
      async runBrowserBot() { return result; },
      async runBrowserActions() { return result; },
    },
  });
  const actions = [{ id: 'extract1', action: 'extract', params: { selector: '#headline', mode: 'value' } }];

  const oneShot = payloadOf(await byName.get('cvs_browser_act').run({ actions, dryRun: false }));
  assert.equal(oneShot.result.steps[0].output.value, output.value);
  assert.equal(oneShot.result.steps[0].output.text, output.text);

  const opened = payloadOf(await byName.get('cvs_browser_session_open').run({}));
  const cached = payloadOf(await byName.get('cvs_browser_act').run({ sessionId: opened.session.sessionId, actions, dryRun: false }));
  assert.equal(cached.result.steps[0].output.value, output.value);
  assert.equal(cached.result.steps[0].output.text, output.text);
});

test('inspect diagnostics keep useful metadata while redacting secrets and URLs', async () => {
  const result = plannedResult({
    steps: [{
      ...extractStep({
        url: 'https://example.test/dashboard?token=secret',
        network: [{ seq: 1, method: 'GET', url: 'https://example.test/api?code=secret', status: 200 }],
        console: [{ seq: 2, type: 'error', message: 'Authorization: Bearer diagnostic-secret' }],
        pageErrors: [{ seq: 3, type: 'pageerror', message: 'password=hidden-secret' }],
      }),
      action: 'inspect',
    }],
  });
  const { byName } = makeToolSet({
    botApi: {
      async runBrowserBot() { return result; },
      async runBrowserActions() { return result; },
    },
  });
  const actions = [{ id: 'diagnose', action: 'inspect', params: { networkLimit: 10 } }];
  const payload = payloadOf(await byName.get('cvs_browser_act').run({ actions, dryRun: false }));
  const output = payload.result.steps[0].output;
  assert.equal(output.network[0].status, 200);
  assert.equal(output.console[0].type, 'error');
  assert.match(output.console[0].message, /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(output), /diagnostic-secret|hidden-secret|code=secret|token=secret/);
});

test('sensitive extract selectors and secret-like values stay redacted', async () => {
  const result = plannedResult({
    steps: [
      extractStep({ mode: 'value', selector: '#password', value: 'hunter2' }),
      extractStep({ mode: 'value', selector: '#profile', value: 'sk-live-abc123secret' }),
      extractStep({ mode: 'text', selector: '#headline', text: 'token=inline-token-secret' }),
      extractStep({
        mode: 'value',
        selector: '#safe',
        value: 'ordinary-safe-value',
        text: 'ordinary-safe-text',
        storageState: { cookies: [{ value: 'storage-cookie-secret' }] },
        cookies: [{ value: 'direct-cookie-secret' }],
        authorization: 'Bearer authorization-secret',
        api_key: 'api-key-secret',
        session: 'session-value-secret',
      }),
      extractStep({ text: 'typed-output-secret', value: 'typed-value-secret' }, { action: 'type' }),
    ],
  });
  const { byName } = makeToolSet({
    botApi: {
      async runBrowserBot() { return result; },
      async runBrowserActions() { return result; },
    },
  });
  const actions = [{ id: 'extract1', action: 'extract', params: { selector: '#password', mode: 'value' } }];
  const opened = payloadOf(await byName.get('cvs_browser_session_open').run({}));
  const outputs = [
    payloadOf(await byName.get('cvs_browser_act').run({ actions, dryRun: false })).result.steps.map((step) => step.output),
    payloadOf(await byName.get('cvs_browser_act').run({ sessionId: opened.session.sessionId, actions, dryRun: false })).result.steps.map((step) => step.output),
  ];

  for (const steps of outputs) {
    assert.equal(steps[0].value, '[redacted]');
    assert.equal(steps[1].value, '[redacted]');
    assert.equal(steps[2].text, '[redacted]');
    assert.equal(steps[3].value, 'ordinary-safe-value');
    assert.equal(steps[3].text, 'ordinary-safe-text');
    assert.equal(steps[3].authorization, '[redacted]');
    assert.equal(steps[3].api_key, '[redacted]');
    assert.equal(steps[3].session, '[redacted]');
    assert.equal(steps[4].text, '[redacted]');
    assert.equal(steps[4].value, '[redacted]');
    const serialized = JSON.stringify(steps);
    assert.doesNotMatch(serialized, /hunter2|sk-live-abc123secret|inline-token-secret|storage-cookie-secret|direct-cookie-secret|authorization-secret|api-key-secret|session-value-secret|typed-output-secret|typed-value-secret/);
    assert.equal(Object.hasOwn(steps[3], 'storageState'), false);
    assert.equal(steps[3].cookies, '[redacted]');
  }
});

test('bot result status controls MCP success and preserves sanitized diagnostics', async () => {
  const failed = plannedResult({
    ok: false,
    status: 'failed',
    errorCode: 'E_RESULT_FAILED',
    steps: [
      extractStep({ value: 'first-diagnostic-value' }, { status: 'failed', errorCode: 'E_FIRST_FAILED', errorMessage: 'first failure' }),
      extractStep({ value: 'second-diagnostic-value' }, { status: 'failed', errorCode: 'E_SECOND_FAILED', errorMessage: 'second failure' }),
    ],
  });
  const cancelled = plannedResult({
    ok: false,
    status: 'cancelled',
    errorCode: null,
    steps: [
      extractStep({ value: 'cancel-diagnostic-value' }, { status: 'failed', errorCode: 'E_CANCEL_STEP', errorMessage: 'cancelled after failure' }),
    ],
  });
  const done = plannedResult({ status: 'done', steps: [extractStep({ value: 'done-value' })] });
  const planned = plannedResult({ status: 'planned', steps: [extractStep({ planned: true }, { status: 'skipped', attempts: 0 })] });
  const { byName } = makeToolSet({
    botApi: {
      async runBrowserBot() { return failed; },
      async runBrowserActions() { return cancelled; },
    },
  });
  const actions = [{ id: 'extract1', action: 'extract', params: { selector: '#headline', mode: 'value' } }];

  const oneShot = await byName.get('cvs_browser_act').run({ actions, dryRun: false });
  assert.equal(oneShot.isError, true);
  assert.equal(oneShot.code, 'E_RESULT_FAILED');
  assert.equal(oneShot.structuredContent.ok, false);
  assert.equal(oneShot.structuredContent.code, 'E_RESULT_FAILED');
  assert.deepEqual(oneShot.structuredContent, oneShot.payload);
  assert.equal(oneShot.structuredContent.result.status, 'failed');
  assert.equal(oneShot.structuredContent.result.steps.length, 2);
  assert.equal(oneShot.structuredContent.result.steps[0].errorMessage, 'first failure');
  assert.equal(oneShot.structuredContent.result.steps[0].output.value, 'first-diagnostic-value');

  const opened = payloadOf(await byName.get('cvs_browser_session_open').run({}));
  const cached = await byName.get('cvs_browser_act').run({ sessionId: opened.session.sessionId, actions, dryRun: false });
  assert.equal(cached.isError, true);
  assert.equal(cached.code, 'E_CANCEL_STEP');
  assert.equal(cached.structuredContent.ok, false);
  assert.equal(cached.structuredContent.result.status, 'cancelled');
  assert.equal(cached.structuredContent.result.steps[0].errorCode, 'E_CANCEL_STEP');

  const botRun = await byName.get('cvs_bot_run').run({ task: validTask(), dryRun: false });
  assert.equal(botRun.isError, true);
  assert.equal(botRun.code, 'E_RESULT_FAILED');
  assert.equal(botRun.structuredContent.ok, false);
  assert.equal(botRun.structuredContent.result.status, 'failed');

  const successTools = makeToolSet({
    botApi: {
      async runBrowserBot() { return planned; },
      async runBrowserActions() { return done; },
    },
  });
  const successOpened = payloadOf(await successTools.byName.get('cvs_browser_session_open').run({}));
  const plannedSuccess = payloadOf(await successTools.byName.get('cvs_browser_act').run({ actions }));
  assert.equal(plannedSuccess.ok, true);
  assert.equal(plannedSuccess.result.status, 'planned');
  const doneSuccess = payloadOf(await successTools.byName.get('cvs_browser_act').run({ sessionId: successOpened.session.sessionId, actions, dryRun: false }));
  assert.equal(doneSuccess.ok, true);
  assert.equal(doneSuccess.result.status, 'done');
});

test('browser act without sessionId builds a one-shot task and defaults to dry-run', async () => {
  const { byName, calls } = makeToolSet();
  const actions = [{ id: 'nav1', action: 'navigate', params: { url: 'https://example.test/' } }];
  const dry = payloadOf(await byName.get('cvs_browser_act').run({ actions }));
  assert.equal(dry.result.steps[0].status, 'skipped');
  let runCall = calls.find(([name]) => name === 'runBrowserBot');
  assert.equal(runCall[1].task.apply, false);
  assert.equal(runCall[1].task.name, 'mcp-browser-act');
  assert.deepEqual(runCall[1].task.steps, actions);

  const applied = payloadOf(await byName.get('cvs_browser_act').run({ actions, dryRun: false, profileName: 'team-01' }));
  assert.equal(applied.result.steps[0].status, 'done');
  runCall = calls.filter(([name]) => name === 'runBrowserBot').at(-1);
  assert.equal(runCall[1].task.apply, true);
  assert.equal(runCall[1].task.profileName, 'team-01');
});

test('browser act with sessionId uses the cached session only when dryRun=false', async () => {
  const { byName, calls } = makeToolSet();
  const opened = payloadOf(await byName.get('cvs_browser_session_open').run({}));
  const actions = [{ id: 'extract1', action: 'extract', params: { selector: '#secret', mode: 'value' } }];

  const dry = payloadOf(await byName.get('cvs_browser_act').run({ sessionId: opened.session.sessionId, actions }));
  assert.equal(dry.result.steps[0].status, 'skipped');
  assert.equal(calls.some(([name]) => name === 'runBrowserActions'), false);

  const applied = payloadOf(await byName.get('cvs_browser_act').run({ sessionId: opened.session.sessionId, actions, dryRun: false }));
  assert.equal(applied.result.steps[0].status, 'done');
  const actionCall = calls.find(([name]) => name === 'runBrowserActions');
  assert.equal(actionCall[1].session.sessionId, opened.session.sessionId);
  assert.deepEqual(actionCall[1].actions, actions);
  assert.doesNotMatch(JSON.stringify(applied), /session-extract-secret|session-form-secret/);
});

test('unknown arguments and missing sessions return stable structured errors', async () => {
  const { byName } = makeToolSet();
  const unknown = await byName.get('cvs_browser_profiles').run({ unexpected: true });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.code, 'E_USAGE');
  assert.match(unknown.structuredContent.error, /unexpected/);

  const missing = await byName.get('cvs_browser_session_close').run({ sessionId: 'missing' });
  assert.equal(missing.isError, false);
  assert.equal(missing.structuredContent.alreadyClosed, true);

  const actMissing = await byName.get('cvs_browser_act').run({ sessionId: 'missing', actions: [{ id: 's1', action: 'back', params: {} }], dryRun: false });
  assert.equal(actMissing.isError, true);
  assert.equal(actMissing.code, 'E_BROWSER_SESSION_NOT_FOUND');
  assert.match(actMissing.structuredContent.nextAction, /open|session/i);
});

test('cached sessions are bound to their authorized root and network policy', async () => {
  const { byName, calls } = makeToolSet();
  const opened = payloadOf(await byName.get('cvs_browser_session_open').run({ allowPrivateNetwork: true }));
  const otherRoot = path.join(ROOT, 'out');

  const wrongRootClose = await byName.get('cvs_browser_session_close').run({ sessionId: opened.session.sessionId, root: otherRoot });
  assert.equal(wrongRootClose.isError, true);
  assert.equal(wrongRootClose.code, 'E_BROWSER_SESSION_NOT_FOUND');
  assert.equal(calls.some(([name]) => name === 'closeBrowserSession'), false);

  const actions = [{ id: 'nav1', action: 'navigate', params: { url: 'http://127.0.0.1/admin' } }];
  const applied = payloadOf(await byName.get('cvs_browser_act').run({ sessionId: opened.session.sessionId, actions, dryRun: false }));
  assert.equal(applied.result.steps[0].status, 'done');
  const actionCall = calls.find(([name]) => name === 'runBrowserActions');
  assert.equal(actionCall[1].allowPrivateNetwork, true, 'cached session network policy must be reused');
});

test('tool errors redact typed text and URL tokens before text/structured output', async () => {
  const secret = 'typed-error-form-secret';
  const { byName } = makeToolSet({
    browserApi: {
      async listBrowserProfiles() {
        throw new Error(`type failed text=${secret} at https://example.test/?token=error-url-secret&ok=1`);
      },
    },
  });
  const result = await byName.get('cvs_browser_profiles').run({});
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.text, /typed-error-form-secret|error-url-secret/);
  assert.doesNotMatch(JSON.stringify(result.structuredContent), /typed-error-form-secret|error-url-secret/);
  assert.doesNotMatch(JSON.stringify(result.payload), /typed-error-form-secret|error-url-secret/);
  assert.match(result.text, /\[redacted\]/);
});

test('real S1/S2 integration runs without Chrome and never exposes storage values', async () => {
  const realBrowser = await import('../lib/browser/index.mjs');
  const realBot = await import('../lib/browser/bot.mjs');
  const root = fs.mkdtempSync(path.join(ROOT, 'out', 'mcp-browser-real-'));
  const dryRoot = fs.mkdtempSync(path.join(ROOT, 'out', 'mcp-bot-dry-'));
  try {
    const secretState = {
      cookies: [{ name: 'session', value: 'real-cookie-secret', domain: 'example.test', path: '/' }],
      origins: [{ origin: 'https://example.test', localStorage: [{ name: 'theme', value: 'real-local-secret' }] }],
      sessionStorage: [{ origin: 'https://example.test', items: [{ name: 'draft', value: 'real-session-secret' }] }],
    };
    const adapterFactory = async () => ({
      adapter: {
        async navigate({ url }) { return { fromUrl: 'about:blank', url, title: 'fake', status: 200 }; },
        async click() { return { fromUrl: 'about:blank', url: 'about:blank' }; },
        async type({ selector, text }) { return { selector, length: text.length, fromUrl: 'about:blank', url: 'about:blank' }; },
        async extract() { return { mode: 'value', selector: '#secret', value: 'real-extract-secret' }; },
        async screenshot() { throw new Error('screenshot not used in this test'); },
        async wait() { return { matched: true, url: 'about:blank' }; },
        async back() { return { fromUrl: 'about:blank', url: 'about:blank' }; },
        async forward() { return { fromUrl: 'about:blank', url: 'about:blank' }; },
        async close() {},
      },
      saveState: async () => structuredClone(secretState),
    });
    const browserApi = {
      ...realBrowser,
      openBrowserSession: (options) => realBrowser.openBrowserSession({ ...options, adapter: adapterFactory }),
      restoreBrowserSession: (options) => realBrowser.restoreBrowserSession({ ...options, adapter: adapterFactory }),
    };
    const { byName } = makeToolSet({ browserApi, botApi: realBot });

    const profiles = payloadOf(await byName.get('cvs_browser_profiles').run({ root }));
    assert.deepEqual(profiles.profiles, []);

    const opened = payloadOf(await byName.get('cvs_browser_session_open').run({ root }));
    assert.equal(opened.session.profileName, 'default');
    assert.equal(opened.session.headless, true);

    const saved = payloadOf(await byName.get('cvs_browser_save_state').run({ root, sessionId: opened.session.sessionId }));
    assert.equal(saved.state.cookies, 1);
    assert.equal(saved.state.origins, 1);
    assert.equal(saved.state.sessionStorageOrigins, 1);
    assert.doesNotMatch(JSON.stringify(saved), /real-cookie-secret|real-local-secret|real-session-secret/);

    const history = payloadOf(await byName.get('cvs_browser_history').run({ root }));
    assert.ok(history.total >= 1);
    assert.equal(history.corruptLines, 0);
    const rawHistory = fs.readFileSync(opened.session.historyPath, 'utf8');
    assert.doesNotMatch(rawHistory, /real-cookie-secret|real-local-secret|real-session-secret/);

    const closed = payloadOf(await byName.get('cvs_browser_session_close').run({ root, sessionId: opened.session.sessionId }));
    assert.equal(closed.ok, true);
    assert.equal(fs.existsSync(path.join(root, '.cvs', 'browser', 'profiles', 'default', 'lock')), false);

    const plan = payloadOf(await byName.get('cvs_bot_plan').run({ root: dryRoot, task: validTask({ apply: true }) }));
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.errors, []);
    const planned = payloadOf(await byName.get('cvs_bot_run').run({ root: dryRoot, task: validTask({ apply: true }) }));
    assert.equal(planned.result.steps[0].status, 'skipped');
    assert.deepEqual(planned.result.steps[0].output, { planned: true });
    assert.equal(fs.existsSync(path.join(dryRoot, '.cvs')), false, 'bot dry-run must not create browser state');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dryRoot, { recursive: true, force: true });
  }
});

console.log('[test-mcp-browser] starting');
for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL ${name}`);
    console.error(error?.stack ?? String(error));
  }
}
console.log(`Ran ${tests.length} tests`);
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
console.log('[test-mcp-browser] all green');
