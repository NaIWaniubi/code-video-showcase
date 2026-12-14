import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  validateBrowserTask,
  runBrowserActions,
  runBrowserBot,
} from '../lib/browser/bot.mjs';
import { validateBrowserEndpoint } from '../lib/browser/actions.mjs';
import { BrowserError } from '../lib/browser/index.mjs';
import { createPlaywrightAdapter } from '../lib/browser/adapters/playwright-adapter.mjs';
import { flushBrowserHistory } from '../lib/browser/history.mjs';
import { formatBotResult } from '../bin/cvs-bot.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function task(overrides = {}) {
  return {
    version: 1,
    apply: false,
    name: 'smoke',
    profileName: 'default',
    headless: true,
    saveState: true,
    storageStatePath: null,
    allowPrivateNetwork: false,
    timeoutMs: 30000,
    retries: 0,
    steps: [
      { id: 'open', action: 'navigate', params: { url: 'https://example.com/' } },
      { id: 'title', action: 'extract', params: { selector: 'h1', mode: 'text' } },
    ],
    ...overrides,
  };
}

function fakeSession(adapter, root) {
  return {
    sessionId: 'session-test',
    profileName: 'default',
    headless: true,
    attached: false,
    userDataDir: path.join(root, '.cvs', 'browser', 'profiles', 'default', 'chrome'),
    statePath: path.join(root, '.cvs', 'browser', 'profiles', 'default', 'storage-state.json'),
    historyPath: path.join(root, '.cvs', 'browser', 'profiles', 'default', 'history.jsonl'),
    adapter,
  };
}

function captureHistory() {
  const entries = [];
  const appendHistory = (entry) => {
    entries.push(entry);
    return { seq: entries.length, at: new Date().toISOString(), ...entry };
  };
  return { entries, appendHistory };
}

function okAdapter(overrides = {}) {
  return {
    async navigate(params) { return { fromUrl: 'about:blank', url: params.url, title: 'Example', status: 200 }; },
    async click(params) { return { fromUrl: 'https://example.com/', url: 'https://example.com/' }; },
    async type(params) { return { selector: params.selector, length: params.text.length, fromUrl: 'https://example.com/', url: 'https://example.com/' }; },
    async extract(params) { return { mode: params.mode || 'text', selector: params.selector, value: 'SECRET_EXTRACT_VALUE' }; },
    async screenshot(params) {
      fs.mkdirSync(path.dirname(params.outPath), { recursive: true });
      const bytes = Buffer.from('fake-png-bytes');
      fs.writeFileSync(params.outPath, bytes);
      return {
        path: params.outPath,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes: bytes.length,
        mime: 'image/png',
      };
    },
    async wait() { return { matched: true, url: 'https://example.com/' }; },
    async back() { return { fromUrl: 'https://example.com/', url: 'about:blank' }; },
    async forward() { return { fromUrl: 'about:blank', url: 'https://example.com/' }; },
    async close() {},
    ...overrides,
  };
}

test('DSL validates and normalizes frozen defaults', () => {
  const result = validateBrowserTask(task({ apply: undefined, retries: undefined }));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.value.apply, false);
  assert.equal(result.value.retries, 0);
  assert.equal(result.value.headless, true);
  assert.equal(result.value.saveState, true);
  assert.equal(result.value.allowPrivateNetwork, false);
  assert.equal(result.value.timeoutMs, 30000);
  assert.equal(validateBrowserTask(task({ steps: [{ id: 'pause', action: 'wait', params: { timeoutMs: 10 } }] })).ok, true);
});

test('DSL rejects bad version, profile, action, retries and escaping outPath', () => {
  const cases = [
    [task({ version: 2 }), 'version'],
    [task({ profileName: '../default' }), 'profileName'],
    [task({ retries: 4 }), 'retries'],
    [task({ steps: [{ id: 'x', action: 'eval', params: {} }] }), 'steps[0].action'],
    [task({ steps: [{ id: 'x', action: 'screenshot', params: { outPath: '../escape.png' } }] }), 'steps[0].params.outPath'],
  ];
  for (const [input, expectedPath] of cases) {
    const result = validateBrowserTask(input);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.path === expectedPath), JSON.stringify(result.errors));
  }
});

test('DSL blocks private URLs unless explicitly allowed', () => {
  const privateTask = task({ steps: [{ id: 'local', action: 'navigate', params: { url: 'http://127.0.0.1:8080/' } }] });
  assert.equal(validateBrowserTask(privateTask).ok, false);
  assert.equal(validateBrowserTask({ ...privateTask, allowPrivateNetwork: true }).ok, true);
  assert.equal(validateBrowserTask(task({ steps: [{ id: 'file', action: 'navigate', params: { url: 'file:///etc/passwd' } }] })).ok, false);
  for (const url of [
    'http://169.254.169.254/latest/meta-data/',
    'http://198.18.0.1/',
    'http://[::ffff:a9fe:a9fe]/',
  ]) {
    const blocked = task({ steps: [{ id: 'private', action: 'navigate', params: { url } }] });
    assert.equal(validateBrowserTask(blocked).ok, false, url);
    assert.equal(validateBrowserTask({ ...blocked, allowPrivateNetwork: true }).ok, true, url);
  }
});

test('endpoint policy accepts only loopback websocket URLs', () => {
  assert.equal(validateBrowserEndpoint('ws://127.0.0.1:9222/devtools/browser/x').ok, true);
  assert.equal(validateBrowserEndpoint('ws://[::1]:9222/devtools/browser/x').ok, true);
  assert.equal(validateBrowserEndpoint('https://127.0.0.1:9222/').ok, false);
  assert.equal(validateBrowserEndpoint('ws://example.com:9222/').ok, false);
});

test('apply=false returns planned result without creating files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-plan-'));
  try {
    const result = await runBrowserBot({
      root,
      task: task({ apply: false }),
      executablePath: path.join(root, 'does-not-exist-chrome'),
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.equal(result.steps.length, 2);
    assert.ok(result.steps.every((step) => step.status === 'skipped'));
    assert.ok(result.steps.every((step) => step.output.planned === true));
    assert.equal(fs.existsSync(path.join(root, '.cvs')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runBrowserActions executes all frozen adapter methods in order', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-ok-'));
  const calls = [];
  const adapter = okAdapter({
    async navigate(params) { calls.push(['navigate', params.url]); return { fromUrl: 'about:blank', url: params.url, title: 'Example', status: 200 }; },
    async click(params) { calls.push(['click', params.selector]); return { fromUrl: 'https://example.com/', url: 'https://example.com/' }; },
    async type(params) { calls.push(['type', params.selector]); return { selector: params.selector, length: params.text.length, fromUrl: 'https://example.com/', url: 'https://example.com/' }; },
    async extract(params) { calls.push(['extract', params.selector]); return { mode: params.mode, selector: params.selector, value: 'SECRET_EXTRACT_VALUE' }; },
    async screenshot(params) { calls.push(['screenshot', params.outPath]); return okAdapter().screenshot(params); },
    async wait(params) { calls.push(['wait', params.selector]); return { matched: true, url: 'https://example.com/' }; },
    async back() { calls.push(['back']); return { fromUrl: 'https://example.com/', url: 'about:blank' }; },
    async forward() { calls.push(['forward']); return { fromUrl: 'about:blank', url: 'https://example.com/' }; },
  });
  const actions = [
    { id: 'open', action: 'navigate', params: { url: 'https://example.com/' } },
    { id: 'go', action: 'click', params: { selector: '#go' } },
    { id: 'fill', action: 'type', params: { selector: '#password', text: 'SECRET_TYPE_VALUE' } },
    { id: 'read', action: 'extract', params: { selector: '#token', mode: 'text' } },
    { id: 'shot', action: 'screenshot', params: { outPath: 'home.png', fullPage: true } },
    { id: 'ready', action: 'wait', params: { selector: '#ready' } },
    { id: 'back', action: 'back', params: {} },
    { id: 'forward', action: 'forward', params: {} },
  ];
  const history = captureHistory();
  try {
    const result = await runBrowserActions({ session: fakeSession(adapter, root), actions, root, appendHistory: history.appendHistory });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 'done');
    assert.deepEqual(calls.map((call) => call[0]), ['navigate', 'click', 'type', 'extract', 'screenshot', 'wait', 'back', 'forward']);
    assert.equal(result.steps.every((step) => step.status === 'done'), true);
    assert.equal(result.steps.every((step) => step.attempts === 1), true);
    assert.equal(result.artifacts.length, 1);
    assert.equal(result.artifacts[0].mime, 'image/png');
    assert.match(result.artifacts[0].sha256, /^[a-f0-9]{64}$/);
    assert.equal(history.entries.length, actions.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('smart assert and inspect actions execute through the Bot runtime', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-agent-actions-'));
  const calls = [];
  const adapter = okAdapter({
    async assert(params) {
      calls.push(['assert', params]);
      return { mode: params.mode, selector: 'role="status"', matched: true, contains: params.contains };
    },
    async inspect(params) {
      calls.push(['inspect', params]);
      return { url: 'https://example.com/', title: 'Example', network: [], console: [], pageErrors: [], dropped: { network: 0, console: 0, pageErrors: 0 } };
    },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root,
      actions: [
        { id: 'check', action: 'assert', params: { selector: { role: 'status' }, mode: 'text', contains: 'Saved' } },
        { id: 'evidence', action: 'inspect', params: { networkLimit: 10 } },
      ],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(calls.map((call) => call[0]), ['assert', 'inspect']);
    assert.equal(result.steps[0].output.matched, true);
    assert.equal(result.steps[1].output.dropped.network, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('assertion failure exposes E_BROWSER_ASSERTION and skips later steps', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-assert-fail-'));
  const adapter = okAdapter({
    async assert() {
      const error = new Error('browser assertion failed (text: mismatch)');
      error.code = 'E_BROWSER_ASSERTION';
      throw error;
    },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root,
      actions: [
        { id: 'check', action: 'assert', params: { selector: '#status', mode: 'text', expected: 'Saved' } },
        { id: 'later', action: 'inspect', params: {} },
      ],
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.steps[0].errorCode, 'E_BROWSER_ASSERTION');
    assert.equal(result.steps[1].status, 'skipped');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('failure marks later steps skipped and stops execution', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-fail-'));
  const calls = [];
  const adapter = okAdapter({
    async click() { calls.push('click'); throw new Error('click exploded'); },
  });
  const history = captureHistory();
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root),
      root,
      appendHistory: history.appendHistory,
      actions: [
        { id: 'open', action: 'navigate', params: { url: 'https://example.com/' } },
        { id: 'click', action: 'click', params: { selector: '#missing' } },
        { id: 'later', action: 'extract', params: { selector: 'h1' } },
      ],
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.steps.map((step) => step.status), ['done', 'failed', 'skipped']);
    assert.equal(result.steps[1].errorCode, 'E_BROWSER_ACTION');
    assert.deepEqual(calls, ['click']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pre-aborted signal cancels without invoking adapter', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-abort-'));
  const controller = new AbortController();
  controller.abort();
  let called = false;
  const adapter = okAdapter({ async navigate() { called = true; throw new Error('must not run'); } });
  const history = captureHistory();
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root, signal: controller.signal, appendHistory: history.appendHistory,
      actions: [{ id: 'open', action: 'navigate', params: { url: 'https://example.com/' } }],
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.steps[0].status, 'skipped');
    assert.equal(called, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mid-step abort cancels current step and skips the rest', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-abort-mid-'));
  const controller = new AbortController();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const adapter = okAdapter({ async navigate() { await gate; return { fromUrl: 'about:blank', url: 'https://example.com/', title: 'x', status: 200 }; } });
  const history = captureHistory();
  try {
    const pending = runBrowserActions({
      session: fakeSession(adapter, root), root, signal: controller.signal, appendHistory: history.appendHistory,
      actions: [
        { id: 'open', action: 'navigate', params: { url: 'https://example.com/' } },
        { id: 'later', action: 'extract', params: { selector: 'h1' } },
      ],
    });
    controller.abort();
    const result = await pending;
    release();
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(result.steps.map((step) => step.status), ['cancelled', 'skipped']);
    assert.equal(result.steps[0].errorCode, 'E_BROWSER_CANCELLED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('retries use extra attempts and exponential backoff', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-retry-'));
  let attempts = 0;
  const adapter = okAdapter({
    async navigate() {
      attempts += 1;
      if (attempts < 3) throw new Error('temporary');
      return { fromUrl: 'about:blank', url: 'https://example.com/', title: 'ok', status: 200 };
    },
  });
  const history = captureHistory();
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root, retries: 2, retryBaseMs: 1, retryMaxMs: 2,
      appendHistory: history.appendHistory,
      actions: [{ id: 'open', action: 'navigate', params: { url: 'https://example.com/' } }],
    });
    assert.equal(result.ok, true);
    assert.equal(result.steps[0].attempts, 3);
    assert.equal(attempts, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('step timeout fails deterministically', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-timeout-'));
  const adapter = okAdapter({ async navigate() { return new Promise(() => {}); } });
  const history = captureHistory();
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root, appendHistory: history.appendHistory,
      actions: [{ id: 'slow', action: 'navigate', params: { url: 'https://example.com/', timeoutMs: 5 } }],
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.steps[0].errorCode, 'E_BROWSER_TIMEOUT');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('every retry emits a stable step.attempt event', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-attempt-events-'));
  let attempts = 0;
  const events = [];
  const adapter = okAdapter({
    async navigate() {
      attempts += 1;
      if (attempts < 3) throw new Error('temporary');
      return { fromUrl: 'about:blank', url: 'https://example.com/', title: 'ok', status: 200 };
    },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root, retries: 2, retryBaseMs: 1, retryMaxMs: 1,
      onEvent: (event) => events.push(event),
      actions: [{ id: 'open', action: 'navigate', params: { url: 'https://example.com/' } }],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(events.filter((event) => event.type === 'step.attempt').map((event) => event.attempt), [1, 2, 3]);
    assert.equal(result.steps[0].attempts, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('expired run deadline fails before invoking the adapter', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-deadline-'));
  let called = false;
  const adapter = okAdapter({ async navigate() { called = true; throw new Error('must not run'); } });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root, deadlineAt: Date.now() - 1,
      actions: [
        { id: 'open', action: 'navigate', params: { url: 'https://example.com/' } },
        { id: 'later', action: 'extract', params: { selector: 'h1' } },
      ],
    });
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.steps.map((step) => step.status), ['failed', 'skipped']);
    assert.equal(result.steps[0].errorCode, 'E_BROWSER_TIMEOUT');
    assert.equal(called, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('run deadline caps the final step timeout budget', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-deadline-cap-'));
  const adapter = okAdapter({
    async navigate() { return new Promise(() => {}); },
  });
  try {
    const started = Date.now();
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root, deadlineAt: Date.now() + 40,
      actions: [{ id: 'slow', action: 'navigate', params: { url: 'https://example.com/', timeoutMs: 30000 } }],
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.steps[0].errorCode, 'E_BROWSER_TIMEOUT');
    assert.ok(Date.now() - started < 1000, 'deadline did not cap the step timeout');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('screenshot outPath cannot escape run artifact directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-escape-'));
  let called = false;
  const adapter = okAdapter({ async screenshot() { called = true; throw new Error('must not run'); } });
  const history = captureHistory();
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root, appendHistory: history.appendHistory,
      actions: [{ id: 'shot', action: 'screenshot', params: { outPath: '../../escape.png' } }],
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.steps[0].errorCode, 'E_BROWSER_PATH');
    assert.equal(called, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('artifact hash and bytes are verified from disk', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-artifact-'));
  const adapter = okAdapter({
    async screenshot(params) {
      fs.mkdirSync(path.dirname(params.outPath), { recursive: true });
      fs.writeFileSync(params.outPath, 'real-bytes');
      return { path: params.outPath, sha256: '0'.repeat(64), bytes: 999, mime: 'image/png' };
    },
  });
  const history = captureHistory();
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root, appendHistory: history.appendHistory,
      actions: [{ id: 'shot', action: 'screenshot', params: { outPath: 'shot.png' } }],
    });
    assert.equal(result.ok, true);
    assert.equal(result.artifacts[0].bytes, 10);
    assert.equal(result.artifacts[0].sha256, createHash('sha256').update('real-bytes').digest('hex'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ordinary extract returns a usable value to the agent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-extract-value-'));
  const adapter = okAdapter({
    async extract(params) {
      return { mode: params.mode, selector: params.selector, value: 'Hello from the page' };
    },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root),
      root,
      actions: [{ id: 'read', action: 'extract', params: { selector: '#headline', mode: 'text' } }],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.steps[0].output.value, 'Hello from the page');
    assert.equal(result.steps[0].output.truncated, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sensitive extract selectors always return a redacted value', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-extract-sensitive-'));
  const selectors = [
    '#password',
    '#passwd',
    'input[type="password"]',
    '#accessToken',
    '#client_secret',
    '#cookie',
    '#authorization',
    '#api_key',
    '#sessionId',
    '#credential',
  ];
  const adapter = okAdapter({
    async extract(params) {
      return { mode: params.mode, selector: params.selector, value: `raw-secret-for-${params.selector}` };
    },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root),
      root,
      actions: selectors.map((selector, index) => ({
        id: `read-${index}`,
        action: 'extract',
        params: { selector, mode: index === 2 ? 'value' : 'text' },
      })),
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    for (const step of result.steps) {
      assert.equal(step.output.value, '[redacted]', step.output.selector);
      assert.equal(JSON.stringify(step.output).includes('raw-secret-for-'), false, step.output.selector);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extract values containing credential patterns are redacted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-extract-pattern-'));
  const values = [
    'Cookie: session=abc123',
    'access_token=abc123',
    'password=hunter2',
    'client_secret=abc123',
    'Bearer abc.def.ghi',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123',
  ];
  const adapter = okAdapter({
    async extract(params) {
      const index = Number(params.selector.slice(-1));
      return { mode: params.mode, selector: params.selector, value: values[index] };
    },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root),
      root,
      actions: values.map((_value, index) => ({
        id: `read-${index}`,
        action: 'extract',
        params: { selector: `#result-${index}`, mode: 'text' },
      })),
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    for (let index = 0; index < values.length; index += 1) {
      assert.equal(result.steps[index].output.value, '[redacted]', values[index]);
      assert.equal(JSON.stringify(result).includes(values[index]), false, values[index]);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ordinary extract values are truncated at 200000 characters and marked', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-extract-truncate-'));
  const exact = 'a'.repeat(200000);
  const oversized = `${exact}b`;
  const adapter = okAdapter({
    async extract(params) {
      return { mode: params.mode, selector: params.selector, value: params.selector === '#exact' ? exact : oversized };
    },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root),
      root,
      actions: [
        { id: 'exact', action: 'extract', params: { selector: '#exact', mode: 'text' } },
        { id: 'oversized', action: 'extract', params: { selector: '#oversized', mode: 'html' } },
      ],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.steps[0].output.value?.length, exact.length);
    assert.equal(result.steps[0].output.value, exact);
    assert.equal(result.steps[0].output.truncated, false);
    assert.equal(result.steps[1].output.value?.length, exact.length);
    assert.equal(result.steps[1].output.value, exact);
    assert.equal(result.steps[1].output.truncated, true);
    assert.equal(result.steps[1].output.originalLength, 200001);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('history stores type selector only and never extract value', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-secrets-'));
  const history = captureHistory();
  const adapter = okAdapter({
    async extract() { return { mode: 'text', selector: '#headline', value: 'PUBLIC_PAGE_VALUE' }; },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root, appendHistory: history.appendHistory,
      actions: [
        { id: 'fill', action: 'type', params: { selector: '#password', text: 'SECRET_TYPE_VALUE' } },
        { id: 'read', action: 'extract', params: { selector: '#headline', mode: 'text' } },
      ],
    });
    assert.equal(result.ok, true);
    assert.equal(JSON.stringify(result).includes('PUBLIC_PAGE_VALUE'), true);
    assert.equal(JSON.stringify(result).includes('SECRET_TYPE_VALUE'), false);
    const serialized = JSON.stringify(history.entries);
    assert.equal(serialized.includes('SECRET_TYPE_VALUE'), false);
    assert.equal(serialized.includes('PUBLIC_PAGE_VALUE'), false);
    assert.equal(history.entries[0].target, '#password');
    assert.equal(history.entries[1].target, '#headline');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('type text stays private even when sensitive output is enabled', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-type-private-'));
  const adapter = okAdapter({
    async type(params) {
      return { selector: params.selector, length: params.text.length, text: params.text, fromUrl: 'about:blank', url: 'about:blank' };
    },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root),
      root,
      sensitiveOutput: true,
      actions: [{ id: 'fill', action: 'type', params: { selector: '#password', text: 'SECRET_TYPE_VALUE' } }],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(JSON.stringify(result).includes('SECRET_TYPE_VALUE'), false);
    assert.equal(result.steps[0].output.text, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('result and step field order match the frozen contract', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-shape-'));
  const history = captureHistory();
  try {
    const result = await runBrowserActions({
      session: fakeSession(okAdapter(), root), root, appendHistory: history.appendHistory,
      actions: [{ id: 'open', action: 'navigate', params: { url: 'https://example.com/' } }],
    });
    assert.deepEqual(Object.keys(result), ['ok', 'runId', 'taskName', 'profileName', 'status', 'startedAt', 'finishedAt', 'steps', 'historyPath', 'statePath', 'artifacts']);
    assert.deepEqual(Object.keys(result.steps[0]), ['id', 'action', 'status', 'attempts', 'startedAt', 'finishedAt', 'durationMs', 'output', 'errorCode', 'errorMessage']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('history write failure is a warning and does not fail or retry the action', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-history-fail-'));
  let calls = 0;
  const events = [];
  const adapter = okAdapter({
    async navigate() {
      calls += 1;
      return { fromUrl: 'about:blank', url: 'https://example.com/', title: 'ok', status: 200 };
    },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root),
      root,
      retries: 3,
      retryBaseMs: 1,
      retryMaxMs: 2,
      appendHistory: () => { throw new Error('disk full'); },
      onEvent: (event) => events.push(event),
      actions: [{ id: 'open', action: 'navigate', params: { url: 'https://example.com/' } }],
    });
    assert.equal(result.ok, true);
    assert.equal(result.steps[0].status, 'done');
    assert.equal(result.steps[0].attempts, 1);
    assert.equal(calls, 1);
    assert.ok(events.some((event) => event.type === 'history.warning' && event.errorCode === 'E_BROWSER_HISTORY'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('timeout aborts the adapter signal and never retries click or type', async () => {
  for (const action of ['click', 'type']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `cvs-bot-${action}-timeout-`));
    let calls = 0;
    let sawAbort = false;
    const adapter = okAdapter({
      async [action]({ signal }) {
        calls += 1;
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            sawAbort = true;
            const error = new Error('adapter cancelled');
            error.code = 'E_BROWSER_CANCELLED';
            reject(error);
          }, { once: true });
        });
      },
    });
    const history = captureHistory();
    try {
      const params = action === 'click' ? { selector: '#buy' } : { selector: '#submit', text: 'secret' };
      const result = await runBrowserActions({
        session: fakeSession(adapter, root),
        root,
        retries: 3,
        retryBaseMs: 1,
        retryMaxMs: 2,
        cancelGraceMs: 1,
        appendHistory: history.appendHistory,
        actions: [{ id: 'non-idempotent', action, params: { ...params, timeoutMs: 5 } }],
      });
      assert.equal(result.status, 'failed');
      assert.equal(result.steps[0].errorCode, 'E_BROWSER_TIMEOUT');
      assert.equal(result.steps[0].attempts, 1);
      assert.equal(calls, 1);
      assert.equal(sawAbort, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('统一适配器：取消信号关页，且不依赖真实 Chrome', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-playwright-adapter-'));
  let closeCalls = 0;
  let clickCalls = 0;
  let guardClosed = false;
  let launchOptions = null;
  const page = {
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    url() { return 'https://example.com/'; },
    locator() {
      return {
        first() { return this; },
        async waitFor() {},
        async click() {
          clickCalls += 1;
          return new Promise(() => {});
        },
      };
    },
    async close() { closeCalls += 1; },
  };
  const context = {
    pages() { return [page]; },
    async newPage() { return page; },
    browser() { return { async close() {} }; },
    async route() {},
    async close() {},
  };
  const playwright = {
    chromium: {
      async launchPersistentContext(_userDataDir, options) {
        launchOptions = options;
        return context;
      },
    },
  };
  try {
    const produced = await createPlaywrightAdapter({
      root,
      chromium: playwright.chromium,
      networkGuardFactory: async ({ allowPrivateNetwork }) => {
        assert.equal(allowPrivateNetwork, false);
        return {
          proxyServer: '127.0.0.1:43210',
          async close() { guardClosed = true; },
        };
      },
    });
    const adapter = produced.adapter;
    const controller = new AbortController();
    const pending = adapter.click({ selector: '#buy', signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (error) => error.code === 'E_BROWSER_CANCELLED');
    assert.equal(clickCalls, 1);
    assert.equal(closeCalls, 1);
    // 代理必须挂在启动参数上（生产语义），且放行规则与私网开关一致。
    assert.ok(launchOptions.args.includes('--proxy-server=127.0.0.1:43210'), JSON.stringify(launchOptions.args));
    assert.ok(launchOptions.args.includes('--proxy-bypass-list=<-loopback>'), JSON.stringify(launchOptions.args));
    await adapter.close();
    assert.equal(guardClosed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runBrowserBot apply=true saves state, closes, and keeps S1 history single-write', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-lifecycle-'));
  let closed = false;
  const rawAdapter = okAdapter({
    async close() { closed = true; },
    async saveState() { return { cookies: [], origins: [], sessionStorage: [] }; },
  });
  try {
    const result = await runBrowserBot({
      root,
      adapter: rawAdapter,
      task: task({
        apply: true,
        steps: [{ id: 'blank', action: 'navigate', params: { url: 'about:blank' } }],
      }),
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 'done');
    assert.deepEqual(Object.keys(result), ['ok', 'runId', 'taskName', 'profileName', 'status', 'startedAt', 'finishedAt', 'steps', 'historyPath', 'statePath', 'artifacts']);
    assert.equal(closed, true);
    const statePath = path.join(root, '.cvs', 'browser', 'profiles', 'default', 'storage-state.json');
    const historyPath = path.join(root, '.cvs', 'browser', 'profiles', 'default', 'history.jsonl');
    assert.equal(fs.existsSync(statePath), true);
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).version, 1);
    // 历史是入队落盘的：读文件前先 flush，否则文件还没落盘。
    await flushBrowserHistory({ root });
    const lines = fs.readFileSync(historyPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const entries = lines.map((line) => JSON.parse(line));
    assert.equal(entries.filter((entry) => entry.action === 'navigate').length, 1);
    assert.equal(entries.some((entry) => entry.action === 'save-state'), true);
    assert.equal(entries.some((entry) => entry.action === 'close'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runBrowserBot failure still saves state and closes the session', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-fail-close-'));
  let closed = false;
  const rawAdapter = okAdapter({
    async click() { throw new Error('click failed'); },
    async close() { closed = true; },
    async saveState() { return { cookies: [], origins: [], sessionStorage: [] }; },
  });
  try {
    const result = await runBrowserBot({
      root,
      adapter: rawAdapter,
      task: task({
        apply: true,
        steps: [
          { id: 'blank', action: 'navigate', params: { url: 'about:blank' } },
          { id: 'click', action: 'click', params: { selector: '#missing' } },
        ],
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(closed, true);
    assert.equal(fs.existsSync(path.join(root, '.cvs', 'browser', 'profiles', 'default', 'storage-state.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runBrowserBot bounds a hanging save-state operation and still closes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-save-timeout-'));
  let closed = false;
  const events = [];
  const rawAdapter = okAdapter({
    async close() { closed = true; },
    async saveState() { return new Promise(() => {}); },
  });
  try {
    const result = await runBrowserBot({
      root,
      adapter: rawAdapter,
      onEvent: (event) => events.push(event),
      task: task({
        apply: true,
        timeoutMs: 20,
        steps: [{ id: 'blank', action: 'navigate', params: { url: 'about:blank' } }],
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(closed, true);
    assert.ok(events.some((event) => event.type === 'run.error' && event.errorCode === 'E_BROWSER_TIMEOUT'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runBrowserBot save-state failure exposes a top-level error and keeps steps done', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-save-error-'));
  let closed = false;
  const rawAdapter = okAdapter({
    async close() { closed = true; },
    async saveState() { throw new BrowserError('E_BROWSER_STATE', 'save state failed for test'); },
  });
  try {
    const result = await runBrowserBot({
      root,
      adapter: rawAdapter,
      task: task({
        apply: true,
        steps: [{ id: 'blank', action: 'navigate', params: { url: 'about:blank' } }],
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'E_BROWSER_STATE');
    assert.match(result.errorMessage, /save state failed for test/);
    assert.equal(result.steps[0].status, 'done');
    assert.equal(closed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runBrowserBot close failure exposes a top-level error and keeps steps done', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-close-error-'));
  const rawAdapter = okAdapter({
    async close() { throw new BrowserError('E_BROWSER_SESSION', 'close failed for test'); },
    async saveState() { return { cookies: [], origins: [], sessionStorage: [] }; },
  });
  try {
    const result = await runBrowserBot({
      root,
      adapter: rawAdapter,
      task: task({
        apply: true,
        steps: [{ id: 'blank', action: 'navigate', params: { url: 'about:blank' } }],
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'E_BROWSER_SESSION');
    assert.match(result.errorMessage, /close failed for test/);
    assert.equal(result.steps[0].status, 'done');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runBrowserBot keeps the first cleanup error when save and close both fail', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-cleanup-errors-'));
  const rawAdapter = okAdapter({
    async close() { throw new BrowserError('E_BROWSER_SESSION', 'close failed after save'); },
    async saveState() { throw new BrowserError('E_BROWSER_STATE', 'save failed first'); },
  });
  try {
    const result = await runBrowserBot({
      root,
      adapter: rawAdapter,
      task: task({
        apply: true,
        steps: [{ id: 'blank', action: 'navigate', params: { url: 'about:blank' } }],
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'E_BROWSER_STATE');
    assert.match(result.errorMessage, /save failed first/);
    assert.equal(result.steps[0].status, 'done');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runBrowserBot cleanup failures do not overwrite an earlier action failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-original-error-'));
  const rawAdapter = okAdapter({
    async navigate() { throw new BrowserError('E_BROWSER_PATH', 'original action failure'); },
    async close() { throw new BrowserError('E_BROWSER_SESSION', 'close cleanup failure'); },
    async saveState() { throw new BrowserError('E_BROWSER_STATE', 'save cleanup failure'); },
  });
  try {
    const result = await runBrowserBot({
      root,
      adapter: rawAdapter,
      task: task({
        apply: true,
        steps: [
          { id: 'blank', action: 'navigate', params: { url: 'about:blank' } },
          { id: 'later', action: 'extract', params: { selector: '#headline', mode: 'text' } },
        ],
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.steps[0].status, 'failed');
    assert.equal(result.steps[0].errorCode, 'E_BROWSER_PATH');
    assert.match(result.steps[0].errorMessage, /original action failure/);
    assert.equal(result.steps[1].status, 'skipped');
    assert.equal(result.errorCode ?? result.steps[0].errorCode, 'E_BROWSER_PATH');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runBrowserBot preserves the real open error code and message', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-open-error-'));
  const events = [];
  try {
    const result = await runBrowserBot({
      root,
      onEvent: (event) => events.push(event),
      adapter: () => {
        const error = new Error('profile locked by test');
        error.code = 'E_BROWSER_LOCK';
        throw error;
      },
      task: task({
        apply: true,
        steps: [{ id: 'blank', action: 'navigate', params: { url: 'about:blank' } }],
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.steps[0].errorCode, 'E_BROWSER_LOCK');
    assert.match(result.steps[0].errorMessage, /profile locked by test/);
    assert.ok(events.some((event) => event.type === 'run.failed' && event.errorCode === 'E_BROWSER_LOCK' && /profile locked by test/.test(event.errorMessage)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('URL outputs, history targets, and CLI JSON redact code, state, hash, and reset tokens', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-url-redaction-'));
  const callback = 'https://example.com/callback?code=CODE_SECRET&state=STATE_SECRET#HASH_SECRET';
  const reset = 'https://example.com/reset/RESET_TOKEN_1234567890abcdefghij';
  const title = 'https://example.com/callback?code=TITLE_CODE&state=TITLE_STATE';
  const adapter = okAdapter({
    async navigate() { return { fromUrl: reset, url: callback, title, status: 200 }; },
    async wait() { return { matched: true, url: callback }; },
    async back() { return { fromUrl: callback, url: reset }; },
    async forward() { return { fromUrl: reset, url: callback }; },
    async type() { return { selector: '#field', length: 4, fromUrl: callback, url: reset }; },
  });
  const history = captureHistory();
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root),
      root,
      appendHistory: history.appendHistory,
      actions: [
        { id: 'open', action: 'navigate', params: { url: 'https://example.com/start' } },
        { id: 'ready', action: 'wait', params: { selector: '#ready' } },
        { id: 'back', action: 'back', params: {} },
        { id: 'forward', action: 'forward', params: {} },
        { id: 'fill', action: 'type', params: { selector: '#field', text: 'safe' } },
      ],
    });
    assert.equal(result.ok, true);
    for (const secret of ['CODE_SECRET', 'STATE_SECRET', 'HASH_SECRET', 'TITLE_CODE', 'TITLE_STATE', 'RESET_TOKEN_1234567890abcdefghij']) {
      assert.equal(JSON.stringify(result).includes(secret), false, secret);
      assert.equal(JSON.stringify(history.entries).includes(secret), false, secret);
      assert.equal(formatBotResult(result, { json: true }).includes(secret), false, secret);
      assert.equal(formatBotResult(result).includes(secret), false, secret);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ordinary page titles are preserved while URL-like titles are redacted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-title-'));
  const adapter = okAdapter({
    async navigate() { return { fromUrl: 'about:blank', url: 'https://example.com/', title: 'Example Domain', status: 200 }; },
  });
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root), root,
      actions: [{ id: 'open', action: 'navigate', params: { url: 'https://example.com/' } }],
    });
    assert.equal(result.steps[0].output.title, 'Example Domain');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adapter error messages also redact URL secrets before result and CLI output', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-bot-error-redaction-'));
  const secretUrl = 'https://example.com/callback?code=ERROR_CODE&state=ERROR_STATE';
  const adapter = okAdapter({
    async navigate() { throw new Error(`navigation failed at ${secretUrl}`); },
  });
  const history = captureHistory();
  try {
    const result = await runBrowserActions({
      session: fakeSession(adapter, root),
      root,
      appendHistory: history.appendHistory,
      actions: [{ id: 'open', action: 'navigate', params: { url: 'https://example.com/start' } }],
    });
    assert.equal(result.status, 'failed');
    assert.equal(JSON.stringify(result).includes('ERROR_CODE'), false);
    assert.equal(JSON.stringify(result).includes('ERROR_STATE'), false);
    assert.equal(formatBotResult(result, { json: true }).includes('ERROR_CODE'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('统一适配器：storageState 走 cookie + initScript，代理仍挂在启动参数上', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-adapter-state-'));
  let launchOptions = null;
  let guardClosed = false;
  let addedCookies = null;
  let initScriptAdded = false;
  const page = {
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    url() { return 'about:blank'; },
    async close() {},
  };
  const context = {
    pages() { return [page]; },
    async newPage() { return page; },
    browser() { return { async close() {} }; },
    async route() {},
    async addCookies(cookies) { addedCookies = cookies; },
    async addInitScript() { initScriptAdded = true; },
    async close() {},
  };
  const chromiumStub = {
    async launchPersistentContext(_userDataDir, options) {
      launchOptions = options;
      return context;
    },
  };
  try {
    const produced = await createPlaywrightAdapter({
      root,
      userDataDir: path.join(root, 'chrome'),
      chromium: chromiumStub,
      storageState: {
        cookies: [{ name: 'session', value: 'v', domain: 'example.test', path: '/' }],
        origins: [],
        sessionStorage: [],
      },
      networkGuardFactory: async () => ({
        proxyServer: '127.0.0.1:43211',
        async close() { guardClosed = true; },
      }),
    });
    assert.ok(Array.isArray(addedCookies) && addedCookies.length === 1, 'storageState 的 cookie 必须注入');
    assert.equal(initScriptAdded, true, 'storageState 的 localStorage/sessionStorage 必须用 initScript 注入');
    assert.ok(launchOptions.args.includes('--proxy-server=127.0.0.1:43211'), JSON.stringify(launchOptions.args));
    await produced.adapter.close();
    assert.equal(guardClosed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok ${passed + failed} - ${name}`);
    console.error(error && error.stack ? error.stack : error);
  }
}
console.log(`Ran ${tests.length} tests`);
console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
