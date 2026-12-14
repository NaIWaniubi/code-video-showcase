#!/usr/bin/env node
/** S1 browser profile/session core regressions. No Chrome is launched. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { Duplex } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const tests = [];
let apiPromise;

function test(name, fn) {
  tests.push({ name, fn });
}

function api() {
  if (!apiPromise) apiPromise = import('../lib/browser/index.mjs');
  return apiPromise;
}

function tempRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cvs-browser-${label}-`));
}

function fakeAdapterFactory({ initialState = null, onOpen = null, onClose = null } = {}) {
  const state = initialState ?? {
    cookies: [{ name: 'session', value: 'cookie-secret-value', domain: 'example.test', path: '/' }],
    origins: [{ origin: 'https://example.test', localStorage: [{ name: 'theme', value: 'dark' }] }],
    sessionStorage: [{ origin: 'https://example.test', items: [{ name: 'draft', value: 'secret-draft' }] }],
  };
  let currentUrl = 'about:blank';
  let closed = false;
  return async (options) => {
    if (onOpen) onOpen(options);
    return {
      adapter: {
        async navigate({ url }) {
          if (closed) throw Object.assign(new Error('closed'), { code: 'E_BROWSER_CLOSED' });
          const fromUrl = currentUrl;
          currentUrl = url;
          return { fromUrl, url, title: 'Fake title', status: 200 };
        },
        async click({ selector }) {
          return { fromUrl: currentUrl, url: currentUrl, selector };
        },
        async type({ selector, text }) {
          return { selector, length: text.length, fromUrl: currentUrl, url: currentUrl };
        },
        async extract({ selector = null, mode = 'text' } = {}) {
          return { mode, selector, value: mode === 'html' ? '<p>fake</p>' : 'fake text' };
        },
        async screenshot({ outPath }) {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          const bytes = Buffer.from('fake-png');
          fs.writeFileSync(outPath, bytes);
          return { path: outPath, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, mime: 'image/png' };
        },
        async wait({ selector = null, urlPattern = null } = {}) {
          return { matched: true, url: currentUrl, selector, urlPattern };
        },
        async back() {
          return { fromUrl: currentUrl, url: currentUrl };
        },
        async forward() {
          return { fromUrl: currentUrl, url: currentUrl };
        },
        async close() {
          closed = true;
          if (onClose) onClose();
        },
      },
      saveState: async () => structuredClone(state),
    };
  };
}

async function withRoot(label, fn) {
  const root = tempRoot(label);
  try {
    return await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected ${code}, received ${error.code}: ${error.message}`);
    return true;
  });
}

function requestViaProxy(guard, target, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: guard.port, method: 'GET', path: target, headers, agent: false }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('constants and strict profile slug prevent path escape', async () => {
  const { BROWSER_STATE_VERSION, PROFILE_NAME_RE, browserPaths } = await api();
  assert.equal(BROWSER_STATE_VERSION, 1);
  for (const valid of ['default', 'a', 'team-01', 'a'.repeat(64)]) assert.equal(PROFILE_NAME_RE.test(valid), true, valid);
  for (const invalid of ['', '../default', 'a/b', 'a\\b', 'UPPER', '.hidden', 'a_b', 'a'.repeat(65)]) assert.equal(PROFILE_NAME_RE.test(invalid), false, invalid);
  const root = path.resolve('example-root');
  assert.deepEqual(browserPaths(root, 'team-01'), {
    root,
    profileName: 'team-01',
    profileDir: path.join(root, '.cvs', 'browser', 'profiles', 'team-01'),
    userDataDir: path.join(root, '.cvs', 'browser', 'profiles', 'team-01', 'chrome'),
    statePath: path.join(root, '.cvs', 'browser', 'profiles', 'team-01', 'storage-state.json'),
    historyPath: path.join(root, '.cvs', 'browser', 'profiles', 'team-01', 'history.jsonl'),
    lockDir: path.join(root, '.cvs', 'browser', 'profiles', 'team-01', 'lock'),
  });
  assert.throws(() => browserPaths(root, '../default'), (error) => error.code === 'E_BROWSER_PROFILE');
});

test('realpath boundary rejects symlinked profile escape', async () => {
  const { createBrowserProfile, openBrowserSession } = await api();
  await withRoot('symlink', async (root) => {
    const profiles = path.join(root, '.cvs', 'browser', 'profiles');
    const outside = tempRoot('outside');
    try {
      fs.mkdirSync(profiles, { recursive: true });
      fs.symlinkSync(outside, path.join(profiles, 'evil'), process.platform === 'win32' ? 'junction' : 'dir');
      await rejectsCode(createBrowserProfile({ root, profileName: 'evil' }), 'E_BROWSER_PATH');
      let launched = false;
      await rejectsCode(openBrowserSession({ root, profileName: 'evil', adapter: fakeAdapterFactory({ onOpen: () => { launched = true; } }) }), 'E_BROWSER_PATH');
      assert.equal(launched, false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('profile create/list/delete dry-run and summary metadata', async () => {
  const { createBrowserProfile, listBrowserProfiles, deleteBrowserProfile, appendBrowserHistory, browserPaths } = await api();
  await withRoot('profiles', async (root) => {
    const created = await createBrowserProfile({ root, profileName: 'demo', headless: true });
    assert.equal(created.profileName, 'demo');
    assert.equal(created.hasProfile, true);
    assert.equal(created.hasState, false);
    appendBrowserHistory({ root, profileName: 'demo', sessionId: 's1', action: 'navigate', target: 'https://93.184.216.34/' });
    const listed = await listBrowserProfiles({ root });
    assert.equal(listed.ok, true);
    assert.equal(listed.profiles.length, 1);
    assert.equal(listed.profiles[0].historyEntries, 1);
    assert.equal(listed.profiles[0].active, false);
    const dryRun = await deleteBrowserProfile({ root, profileName: 'demo' });
    assert.deepEqual(dryRun, { ok: true, profileName: 'demo', deleted: false, dryRun: true });
    assert.equal(fs.existsSync(browserPaths(root, 'demo').profileDir), true);
    const deleted = await deleteBrowserProfile({ root, profileName: 'demo', apply: true });
    assert.deepEqual(deleted, { ok: true, profileName: 'demo', deleted: true, dryRun: false });
    assert.equal(fs.existsSync(browserPaths(root, 'demo').profileDir), false);
  });
});

test('headless defaults true and explicit headful is preserved', async () => {
  const { createBrowserProfile, openBrowserSession, closeBrowserSession } = await api();
  await withRoot('headless', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    const seen = [];
    const session = await openBrowserSession({ root, adapter: fakeAdapterFactory({ onOpen: (options) => seen.push(options) }) });
    assert.equal(session.headless, true);
    assert.equal(seen[0].headless, true);
    await closeBrowserSession({ root, sessionId: session.sessionId });
    const headful = await openBrowserSession({ root, headless: false, adapter: fakeAdapterFactory({ onOpen: (options) => seen.push(options) }) });
    assert.equal(headful.headless, false);
    assert.equal(seen[1].headless, false);
    await closeBrowserSession({ root, sessionId: headful.sessionId });
  });
});

test('storageState roundtrip preserves values but save result exposes counts only', async () => {
  const { createBrowserProfile, openBrowserSession, restoreBrowserSession, saveBrowserSession, closeBrowserSession, browserPaths } = await api();
  await withRoot('state', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    const session = await openBrowserSession({ root, adapter: fakeAdapterFactory() });
    const saved = await saveBrowserSession({ root, sessionId: session.sessionId });
    assert.equal(saved.ok, true);
    assert.equal(saved.cookies, 1);
    assert.equal(saved.origins, 1);
    assert.equal(saved.sessionStorageOrigins, 1);
    assert.equal(saved.bytes, fs.statSync(saved.statePath).size);
    assert.equal(saved.sha256, crypto.createHash('sha256').update(fs.readFileSync(saved.statePath)).digest('hex'));
    assert.equal(JSON.stringify(saved).includes('cookie-secret-value'), false);
    assert.equal(JSON.stringify(saved).includes('secret-draft'), false);
    const disk = JSON.parse(fs.readFileSync(saved.statePath, 'utf8'));
    assert.equal(disk.version, 1);
    assert.equal(disk.profileName, 'default');
    assert.equal(disk.cookies[0].value, 'cookie-secret-value');
    assert.equal(disk.origins[0].localStorage[0].value, 'dark');
    assert.equal(disk.sessionStorage[0].items[0].value, 'secret-draft');
    if (process.platform !== 'win32') assert.equal(fs.statSync(saved.statePath).mode & 0o777, 0o600);
    await closeBrowserSession({ root, sessionId: session.sessionId });

    let restored = null;
    const restoredSession = await restoreBrowserSession({ root, adapter: fakeAdapterFactory({ onOpen: (options) => { restored = options.storageState; } }) });
    assert.equal(restored.cookies[0].value, 'cookie-secret-value');
    assert.equal(restoredSession.attached, false);
    await closeBrowserSession({ root, sessionId: restoredSession.sessionId });

    const paths = browserPaths(root, 'default');
    await rejectsCode(saveBrowserSession({ root, sessionId: restoredSession.sessionId, outPath: path.join(root, 'escape.json') }), 'E_BROWSER_SESSION');
    assert.equal(typeof paths.statePath, 'string');
  });
});

test('history skips corrupt lines, counts them, and rewrites atomically on append', async () => {
  const { createBrowserProfile, appendBrowserHistory, readBrowserHistory, flushBrowserHistory, browserPaths } = await api();
  await withRoot('history-corrupt', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    appendBrowserHistory({ root, profileName: 'default', sessionId: 's1', action: 'navigate', target: 'https://93.184.216.34/one', status: '200' });
    appendBrowserHistory({ root, profileName: 'default', sessionId: 's1', action: 'navigate', target: 'https://93.184.216.34/two', status: '200' });
    // 追加是入队落盘（动作不等磁盘），读之前必须 flush。
    await flushBrowserHistory({ root });
    const historyPath = browserPaths(root, 'default').historyPath;
    const lines = fs.readFileSync(historyPath, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 2);
    fs.writeFileSync(historyPath, `${lines[0]}\nthis-is-not-json\n${lines[1]}\n`);
    const read = await readBrowserHistory({ root, limit: 10 });
    assert.equal(read.total, 2);
    assert.equal(read.corruptLines, 1);
    assert.deepEqual(read.entries.map((entry) => entry.seq), [1, 2]);
    const third = appendBrowserHistory({ root, profileName: 'default', sessionId: 's2', action: 'click', target: '#go' });
    await flushBrowserHistory({ root });
    assert.equal(third.seq, 3);
    const raw = fs.readFileSync(historyPath, 'utf8');
    assert.equal(raw.includes('this-is-not-json'), false, '坏行必须在下一次追加时自愈');
    assert.equal(raw.trimEnd().split('\n').length, 3);
    if (process.platform !== 'win32') assert.equal(fs.statSync(historyPath).mode & 0o777, 0o600);
  });
});

test('history search and retention clear operate on metadata only', async () => {
  const { createBrowserProfile, appendBrowserHistory, searchBrowserHistory, clearBrowserHistory, readBrowserHistory } = await api();
  await withRoot('history-search', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    for (let i = 1; i <= 5; i++) appendBrowserHistory({ root, profileName: 'default', sessionId: 's1', action: 'navigate', target: `https://93.184.216.34/page-${i}` });
    const found = await searchBrowserHistory({ root, query: 'page-4' });
    assert.equal(found.total, 1);
    assert.equal(found.entries[0].target, 'https://93.184.216.34/page-4');
    const cleared = await clearBrowserHistory({ root, retention: 2 });
    assert.equal(cleared.removed, 3);
    assert.equal(cleared.remaining, 2);
    const remaining = await readBrowserHistory({ root });
    assert.deepEqual(remaining.entries.map((entry) => entry.seq), [4, 5]);
  });
});

test('redactBrowserUrl drops query values and path tokens', async () => {
  const { redactBrowserUrl } = await api();
  const redacted = redactBrowserUrl('https://user:pass@example.test/reset/abcdefghijklmnop123456?code=secret-code&state=secret-state&SAMLResponse=secret-saml&sig=secret-sig&reset-path=secret-reset#secret-fragment');
  assert.equal(redacted.includes('secret-'), false);
  assert.equal(redacted.includes('pass'), false);
  assert.equal(redacted.includes('abcdefghijklmnop123456'), false);
  assert.equal(redacted.includes('code='), true);
});

test('sensitive URL values and typed text never enter history', async () => {
  const { createBrowserProfile, openBrowserSession, closeBrowserSession, readBrowserHistory, browserPaths } = await api();
  await withRoot('history-secrets', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    const session = await openBrowserSession({ root, adapter: fakeAdapterFactory() });
    await session.adapter.navigate({ url: 'https://93.184.216.34/login?token=url-secret&code=oauth-code-secret&state=oauth-state-secret&ticket=saml-ticket-secret&SAMLResponse=saml-response-secret&reset-path=reset-path-secret&ok=1#fragment' });
    await session.adapter.type({ selector: '#password', text: 'typed-secret-value' });
    await closeBrowserSession({ root, sessionId: session.sessionId });
    const history = await readBrowserHistory({ root });
    assert.equal(history.total, 3);
    const raw = fs.readFileSync(browserPaths(root, 'default').historyPath, 'utf8');
    assert.equal(raw.includes('url-secret'), false);
    assert.equal(raw.includes('oauth-code-secret'), false);
    assert.equal(raw.includes('oauth-state-secret'), false);
    assert.equal(raw.includes('saml-ticket-secret'), false);
    assert.equal(raw.includes('saml-response-secret'), false);
    assert.equal(raw.includes('reset-path-secret'), false);
    assert.equal(raw.includes('typed-secret-value'), false);
    assert.equal(raw.includes('cookie-secret-value'), false);
    assert.equal(raw.includes('secret-draft'), false);
    assert.equal(history.entries.some((entry) => entry.action === 'navigate'), true);
    assert.equal(history.entries.some((entry) => entry.action === 'type'), true);
  });
});

test('same-profile concurrent open is rejected until close releases lock', async () => {
  const { createBrowserProfile, openBrowserSession, closeBrowserSession, deleteBrowserProfile } = await api();
  await withRoot('lock', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    let factoryCalls = 0;
    const factory = fakeAdapterFactory({ onOpen: () => { factoryCalls++; } });
    const first = await openBrowserSession({ root, adapter: factory });
    await rejectsCode(openBrowserSession({ root, adapter: factory }), 'E_BROWSER_LOCK');
    assert.equal(factoryCalls, 1);
    await rejectsCode(deleteBrowserProfile({ root, profileName: 'default', apply: true }), 'E_BROWSER_PROFILE_ACTIVE');
    await closeBrowserSession({ root, sessionId: first.sessionId });
    const second = await openBrowserSession({ root, adapter: factory });
    assert.equal(factoryCalls, 2);
    await closeBrowserSession({ root, sessionId: second.sessionId });
  });
});

test('URL policy blocks unsafe schemes and private networks unless explicitly allowed', async () => {
  const { createBrowserProfile, openBrowserSession, closeBrowserSession } = await api();
  await withRoot('url-policy', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    const session = await openBrowserSession({ root, adapter: fakeAdapterFactory() });
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hello']) {
      await rejectsCode(session.adapter.navigate({ url }), 'E_BROWSER_URL');
    }
    for (const url of ['http://127.0.0.1/admin', 'http://[::1]/admin', 'http://169.254.169.254/latest/meta-data', 'http://[::ffff:a9fe:a9fe]/', 'http://198.18.0.1/']) {
      await rejectsCode(session.adapter.navigate({ url }), 'E_BROWSER_PRIVATE_NETWORK');
    }
    const allowed = await session.adapter.navigate({ url: 'https://93.184.216.34/public' });
    assert.equal(allowed.status, 200);
    await closeBrowserSession({ root, sessionId: session.sessionId });

    const privateSession = await openBrowserSession({ root, allowPrivateNetwork: true, adapter: fakeAdapterFactory() });
    const privateResult = await privateSession.adapter.navigate({ url: 'http://127.0.0.1/admin' });
    assert.equal(privateResult.url, 'http://127.0.0.1/admin');
    await closeBrowserSession({ root, sessionId: privateSession.sessionId });
  });
});

test('endpoint is restricted to loopback websocket URLs', async () => {
  const { createBrowserProfile, openBrowserSession, closeBrowserSession } = await api();
  await withRoot('endpoint', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    await rejectsCode(openBrowserSession({ root, endpoint: 'ws://example.com:9222', adapter: fakeAdapterFactory() }), 'E_BROWSER_URL');
    await rejectsCode(openBrowserSession({ root, endpoint: 'http://127.0.0.1:9222', adapter: fakeAdapterFactory() }), 'E_BROWSER_URL');
    const session = await openBrowserSession({ root, endpoint: 'ws://127.0.0.1:9222', adapter: fakeAdapterFactory() });
    assert.equal(session.attached, true);
    await closeBrowserSession({ root, sessionId: session.sessionId });
  });
});

test('nested chrome symlink and symlinked ancestor are rejected before launch', async () => {
  const { createBrowserProfile, openBrowserSession, browserPaths } = await api();
  await withRoot('nested-symlink', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    const paths = browserPaths(root, 'default');
    const outside = tempRoot('chrome-outside');
    try {
      fs.rmSync(paths.userDataDir, { recursive: true, force: true });
      fs.symlinkSync(outside, paths.userDataDir, process.platform === 'win32' ? 'junction' : 'dir');
      let launched = false;
      await rejectsCode(openBrowserSession({ root, adapter: fakeAdapterFactory({ onOpen: () => { launched = true; } }) }), 'E_BROWSER_PATH');
      assert.equal(launched, false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
  await withRoot('ancestor-symlink', async (root) => {
    const outside = tempRoot('cvs-outside');
    try {
      fs.symlinkSync(outside, path.join(root, '.cvs'), process.platform === 'win32' ? 'junction' : 'dir');
      await rejectsCode(createBrowserProfile({ root, profileName: 'default' }), 'E_BROWSER_PATH');
      assert.equal(fs.existsSync(path.join(outside, 'browser')), false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('profile and Chrome state files use private permissions', async () => {
  const { createBrowserProfile, openBrowserSession, closeBrowserSession, browserPaths } = await api();
  await withRoot('permissions', async (root) => {
    const profile = await createBrowserProfile({ root, profileName: 'default' });
    const paths = browserPaths(root, 'default');
    const cookies = path.join(paths.userDataDir, 'Default', 'Cookies');
    fs.mkdirSync(path.dirname(cookies), { recursive: true });
    fs.writeFileSync(cookies, 'secret');
    fs.chmodSync(cookies, 0o666);
    const session = await openBrowserSession({ root, adapter: fakeAdapterFactory() });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(profile.userDataDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(paths.profileDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(cookies).mode & 0o777, 0o600);
    }
    await closeBrowserSession({ root, sessionId: session.sessionId });
    if (process.platform !== 'win32') assert.equal(fs.statSync(cookies).mode & 0o777, 0o600);
  });
});

test('stale, reused-PID, and corrupt lock owners are recoverable', async () => {
  const { createBrowserProfile, openBrowserSession, closeBrowserSession, browserPaths } = await api();
  await withRoot('stale-lock', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    const paths = browserPaths(root, 'default');
    fs.mkdirSync(paths.lockDir, { recursive: true });
    fs.writeFileSync(path.join(paths.lockDir, 'owner.json'), JSON.stringify({ sessionId: 'old', pid: process.pid, token: 'old-token', heartbeatAt: new Date(Date.now() - 60 * 60_000).toISOString() }));
    const first = await openBrowserSession({ root, adapter: fakeAdapterFactory() });
    const ownerPath = path.join(paths.lockDir, 'owner.json');
    const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
    fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, heartbeatAt: new Date(Date.now() - 60 * 60_000).toISOString() }));
    await first.adapter.navigate({ url: 'https://93.184.216.34/touch' });
    await rejectsCode(openBrowserSession({ root, adapter: fakeAdapterFactory() }), 'E_BROWSER_LOCK');
    await closeBrowserSession({ root, sessionId: first.sessionId });
    fs.mkdirSync(paths.lockDir, { recursive: true });
    fs.writeFileSync(ownerPath, '{broken-owner');
    const second = await openBrowserSession({ root, adapter: fakeAdapterFactory() });
    await closeBrowserSession({ root, sessionId: second.sessionId });
  });
});

test('历史是追加式日志：既有行不被改写，读取前自动 flush', async () => {
  const { createBrowserProfile, appendBrowserHistory, readBrowserHistory, browserPaths } = await api();
  await withRoot('history-append-only', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    appendBrowserHistory({ root, profileName: 'default', sessionId: 's1', action: 'navigate', target: 'https://93.184.216.34/one' });
    const read1 = await readBrowserHistory({ root, limit: 10 });
    assert.equal(read1.total, 1, '读取前必须自动 flush，否则读到的不是最新');
    const historyPath = browserPaths(root, 'default').historyPath;
    const firstLine = fs.readFileSync(historyPath, 'utf8').split('\n')[0];
    appendBrowserHistory({ root, profileName: 'default', sessionId: 's1', action: 'click', target: '#go' });
    const read2 = await readBrowserHistory({ root, limit: 10 });
    assert.equal(read2.total, 2);
    const lines = fs.readFileSync(historyPath, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 2, '追加是 O(1)，不应重写全量');
    assert.equal(lines[0], firstLine, '追加不得改写既有行');
    assert.deepEqual(read2.entries.map((entry) => entry.seq), [1, 2]);
  });
});

test('history write failure is a warning and does not fail a successful action', async () => {
  const { createBrowserProfile, openBrowserSession, closeBrowserSession, flushBrowserHistory, browserPaths } = await api();
  await withRoot('history-failure', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    const paths = browserPaths(root, 'default');
    const session = await openBrowserSession({ root, adapter: fakeAdapterFactory() });
    fs.rmSync(paths.historyPath, { force: true });
    fs.mkdirSync(paths.historyPath);
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    let result;
    let flushed;
    try {
      result = await session.adapter.navigate({ url: 'https://93.184.216.34/ok' });
      // 落盘在后台进行（动作不等磁盘），失败也在后台冒出来——flush 会如实回报。
      flushed = await flushBrowserHistory({ root });
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(result.status, 200, '历史写失败不得让成功的动作失败');
    assert.equal(warnings.some((warning) => warning.includes('history warning')), true, `写失败必须留告警: ${JSON.stringify({ warnings, flushed })}`);
    assert.ok(flushed?.error, '写失败必须被记录下来，不能静默吞掉');
    fs.rmSync(paths.historyPath, { recursive: true, force: true });
    await closeBrowserSession({ root, sessionId: session.sessionId });
  });
});

test('attached CDP session owns a new context/page and only disconnects on close', async () => {
  const { createBrowserProfile, openBrowserSession, saveBrowserSession, closeBrowserSession } = await api();
  await withRoot('attach', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    let userPageTouched = false;
    let ownedContextClosed = false;
    let disconnected = false;
    const ownedPage = {
      url: () => 'about:blank',
      async goto(url) { this.url = () => url; return { status: () => 200 }; },
      async title() { return 'owned'; },
      async evaluate() { return [{ name: 'owned-secret', value: 'value' }]; },
    };
    const ownedContext = {
      pages: () => [ownedPage],
      async newPage() { return ownedPage; },
      async addCookies() {},
      async addInitScript() {},
      async route() {},
      async storageState() { return { cookies: [{ name: 'owned', value: 'cookie' }], origins: [] }; },
      async close() { ownedContextClosed = true; },
    };
    const userContext = { pages: () => [{ url: () => 'https://user.example/' }], async close() { userPageTouched = true; } };
    const browser = {
      contexts: () => [userContext],
      async newContext() { return ownedContext; },
      async close() { disconnected = true; },
    };
    const adapter = { chromium: { async connectOverCDP() { return browser; } } };
    const session = await openBrowserSession({ root, endpoint: 'ws://127.0.0.1:9222', adapter });
    await session.adapter.navigate({ url: 'https://93.184.216.34/owned' });
    const saved = await saveBrowserSession({ root, sessionId: session.sessionId });
    assert.equal(saved.cookies, 1);
    assert.equal(saved.sessionStorageOrigins, 1);
    await closeBrowserSession({ root, sessionId: session.sessionId });
    assert.equal(userPageTouched, false);
    assert.equal(ownedContextClosed, true);
    assert.equal(disconnected, true);
  });
});

test('abort signal closes the underlying adapter before cancellation is reported', async () => {
  const { createBrowserProfile, openBrowserSession, closeBrowserSession } = await api();
  await withRoot('cancel', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    let closeFinished = false;
    const factory = async () => ({
      adapter: {
        async navigate() { return new Promise(() => {}); },
        async click() { return {}; },
        async type() { return {}; },
        async extract() { return {}; },
        async screenshot() { return {}; },
        async wait() { return {}; },
        async back() { return {}; },
        async forward() { return {}; },
        async close() { await new Promise((resolve) => setTimeout(resolve, 10)); closeFinished = true; },
      },
      saveState: async () => ({ cookies: [], origins: [], sessionStorage: [] }),
    });
    const session = await openBrowserSession({ root, adapter: factory });
    const controller = new AbortController();
    const pending = session.adapter.navigate({ url: 'https://93.184.216.34/slow', signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await rejectsCode(pending, 'E_BROWSER_CANCELLED');
    assert.equal(closeFinished, true);
    await closeBrowserSession({ root, sessionId: session.sessionId });
  });
});

test('relative storage state paths resolve against root rather than cwd', async () => {
  const { createBrowserProfile, openBrowserSession, saveBrowserSession, closeBrowserSession, browserPaths } = await api();
  await withRoot('relative-state', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    const paths = browserPaths(root, 'default');
    const relative = path.join('.cvs', 'browser', 'profiles', 'default', 'relative-state.json');
    const session = await openBrowserSession({ root, adapter: fakeAdapterFactory() });
    const saved = await saveBrowserSession({ root, sessionId: session.sessionId, outPath: relative });
    assert.equal(saved.statePath, path.join(paths.profileDir, 'relative-state.json'));
    assert.equal(fs.existsSync(saved.statePath), true);
    await closeBrowserSession({ root, sessionId: session.sessionId });
  });
});

test('pinned DNS proxy connects to the validated IP without a second hostname lookup', async () => {
  const { createPinnedNetworkGuard } = await api();
  let lookups = 0;
  const connections = [];
  const guard = await createPinnedNetworkGuard({
    lookup: async () => {
      lookups++;
      return [{ address: lookups === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
    },
    createConnection: ({ host, port }) => {
      connections.push({ host, port });
      const socket = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } });
      setImmediate(() => {
        socket.emit('connect');
        socket.push('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        socket.push(null);
      });
      return socket;
    },
  });
  try {
    const response = await requestViaProxy(guard, 'http://rebind.test/path', { Host: 'rebind.test' });
    assert.equal(response.status, 200);
    assert.equal(response.body, 'ok');
    assert.equal(lookups, 1);
    assert.deepEqual(connections, [{ host: '93.184.216.34', port: 80 }]);
  } finally {
    await guard.close();
  }
});

test('pinned DNS proxy revalidates redirects and blocks metadata targets', async () => {
  const { createPinnedNetworkGuard } = await api();
  let connections = 0;
  const guard = await createPinnedNetworkGuard({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    createConnection: () => {
      connections++;
      const socket = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } });
      setImmediate(() => {
        socket.emit('connect');
        socket.push('HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        socket.push(null);
      });
      return socket;
    },
  });
  try {
    const redirect = await requestViaProxy(guard, 'http://public.test/redirect', { Host: 'public.test' });
    assert.equal(redirect.status, 302);
    const blocked = await requestViaProxy(guard, 'http://169.254.169.254/latest/meta-data', { Host: '169.254.169.254' });
    assert.equal(blocked.status, 403);
    assert.equal(connections, 1);
  } finally {
    await guard.close();
  }
});

test('pinned DNS proxy allows a local fake page only when private network is enabled', async () => {
  const { createPinnedNetworkGuard } = await api();
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('local-ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const blockedGuard = await createPinnedNetworkGuard();
  const allowedGuard = await createPinnedNetworkGuard({ allowPrivateNetwork: true });
  try {
    const blocked = await requestViaProxy(blockedGuard, `http://127.0.0.1:${port}/`);
    assert.equal(blocked.status, 403);
    const allowed = await requestViaProxy(allowedGuard, `http://127.0.0.1:${port}/`);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, 'local-ok');
  } finally {
    await blockedGuard.close();
    await allowedGuard.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('default Playwright launch uses the pinned proxy and closes it with the session', async () => {
  const { createBrowserProfile, openBrowserSession, closeBrowserSession } = await api();
  await withRoot('proxy-launch', async (root) => {
    await createBrowserProfile({ root, profileName: 'default' });
    let launchArgs = null;
    let browserClosed = false;
    const page = { url: () => 'about:blank', async title() { return ''; }, async evaluate() { return []; } };
    const context = {
      pages: () => [page],
      browser: () => ({ async close() { browserClosed = true; } }),
      async route() {},
      async addInitScript() {},
      async storageState() { return { cookies: [], origins: [] }; },
      async close() {},
    };
    const adapter = { chromium: { async launchPersistentContext(_dir, options) { launchArgs = options.args; return context; } } };
    const session = await openBrowserSession({ root, adapter });
    assert.equal(launchArgs.some((arg) => /^--proxy-server=127\.0\.0\.1:\d+$/.test(arg)), true);
    assert.equal(launchArgs.includes('--proxy-bypass-list=<-loopback>'), true);
    await closeBrowserSession({ root, sessionId: session.sessionId });
    assert.equal(browserClosed, true);
  });
});

test('CLI profile and history commands are observable without Chrome', async () => {
  await withRoot('cli', async (root) => {
    const bin = path.join(ROOT, 'bin', 'cvs-browser.mjs');
    const run = (args) => {
      const result = spawnSync(process.execPath, [bin, ...args, '--root', root], { encoding: 'utf8' });
      assert.equal(result.status, 0, `${args.join(' ')} failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim());
    };
    const created = run(['profile', 'create', '--name', 'cli-demo']);
    assert.equal(created.ok, true);
    assert.equal(created.profile.profileName, 'cli-demo');
    const listed = run(['profile', 'list']);
    assert.equal(listed.profiles[0].profileName, 'cli-demo');
    const one = run(['history', 'list', '--profile', 'cli-demo']);
    assert.equal(one.total, 0);
    const cleared = run(['history', 'clear', '--profile', 'cli-demo', '--all', '--yes']);
    assert.equal(cleared.ok, true);
    const removed = run(['profile', 'remove', '--name', 'cli-demo', '--yes']);
    assert.equal(removed.deleted, true);
  });
});

test('Chrome user-data-dir 可搬到本地快盘，profile 身份仍留在项目里', async () => {
  const { openBrowserSession, closeBrowserSession, browserPaths, browserUserDataDir } = await api();
  const cache = tempRoot('profile-cache');
  const previous = process.env.CVS_BROWSER_PROFILE_CACHE;
  process.env.CVS_BROWSER_PROFILE_CACHE = cache;
  try {
    await withRoot('cache', async (root) => {
      const seen = [];
      const session = await openBrowserSession({
        root,
        profileName: 'fast',
        adapter: fakeAdapterFactory({ onOpen: (options) => seen.push(options) }),
      });
      try {
        const options = seen[0];
        assert.ok(options.userDataDir.startsWith(cache), options.userDataDir);
        assert.equal(options.userDataDir, browserUserDataDir(browserPaths(root, 'fast')), 'cache path must be stable');
        // Profile 身份三件套（锁/状态/历史）必须还在项目里。
        assert.equal(options.statePath, browserPaths(root, 'fast').statePath);
        assert.equal(options.historyPath, browserPaths(root, 'fast').historyPath);
        assert.ok(fs.existsSync(path.join(root, '.cvs', 'browser', 'profiles', 'fast', 'lock')), 'lock stays in the project');
        assert.ok(fs.existsSync(options.userDataDir), 'chrome user-data-dir must exist');
        // 不同项目必须落到不同桶：缓存不能串号。
        const otherRoot = tempRoot('cache-other');
        try {
          assert.notEqual(
            browserUserDataDir(browserPaths(otherRoot, 'fast')),
            browserUserDataDir(browserPaths(root, 'fast')),
          );
        } finally {
          fs.rmSync(otherRoot, { recursive: true, force: true });
        }
      } finally {
        await closeBrowserSession({ root, sessionId: session.sessionId });
      }
    });
  } finally {
    if (previous === undefined) delete process.env.CVS_BROWSER_PROFILE_CACHE;
    else process.env.CVS_BROWSER_PROFILE_CACHE = previous;
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

let passed = 0;
let failed = 0;
console.log('[test-browser-session] starting');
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
console.log('[test-browser-session] all green');
