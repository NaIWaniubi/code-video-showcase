#!/usr/bin/env node
/**
 * test-render-ssrf.mjs — renderer SSRF guard regressions.
 *
 * The browser-facing adapters are exercised with deterministic fakes: no Chrome,
 * no Playwright process, and no network requests are made. The production guard
 * code under test is the same code used by the real Playwright and raw CDP paths.
 */
import assert from 'node:assert/strict';
import * as renderer from '../templates/render-segment.mjs';
import * as cdp from '../templates/cdp.mjs';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function rejectsSsrf(promise) {
  let error;
  try { await promise; }
  catch (caught) { error = caught; }
  assert.ok(error, 'expected E_RENDER_SSRF rejection');
  assert.equal(error.code, 'E_RENDER_SSRF', error.stack || String(error));
  assert.match(error.message, /E_RENDER_SSRF/);
  return error;
}

const timing = { t0: 0, speed: 1, duration: 3 };

test('remote navigation requires explicit allowRemotePages opt-in', async () => {
  await rejectsSsrf(renderer.buildPageUrl('https://example.com/page.html', 43123, timing, {
    allowRemotePages: false,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  }));
});

test('private and metadata URLs are rejected before adapter navigation', async () => {
  for (const url of [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1/private',
    'http://10.1.2.3/private',
    'http://[fe80::1]/private',
    'http://2130706433/private',
  ]) {
    await rejectsSsrf(renderer.buildPageUrl(url, 43123, timing, {
      allowRemotePages: true,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    }));
  }
});

test('a hostname resolving to any private address is rejected', async () => {
  await rejectsSsrf(renderer.buildPageUrl('https://rebind.example/page.html', 43123, timing, {
    allowRemotePages: true,
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
  }));
});

test('DNS rebinding mitigation pins the validated address and denies unmapped DNS', async () => {
  const lookup = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ];
  const preflight = await renderer.preflightRemotePage('https://example.com/page.html', {
    allowRemotePages: true,
    canPinHostname: true,
    lookup,
  });
  assert.deepEqual(preflight.addresses, ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']);
  assert.match(preflight.hostResolverRules, /MAP example\.com 93\.184\.216\.34/);
  assert.match(preflight.hostResolverRules, /MAP \* ~NOTFOUND/);
  assert.deepEqual(cdp.hostResolverLaunchArgs(preflight.hostResolverRules), [
    '--host-resolver-rules=MAP example.com 93.184.216.34, MAP * ~NOTFOUND',
    '--disable-async-dns',
    '--no-proxy-server',
  ]);
});

test('shared browser endpoints fail closed when hostname pinning is unavailable', async () => {
  await rejectsSsrf(renderer.buildPageUrl('https://example.com/page.html', 43123, timing, {
    allowRemotePages: true,
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  }));
});

test('public IP literal remote navigation does not require DNS pinning', async () => {
  const url = await renderer.buildPageUrl('https://93.184.216.34/page.html', 43123, timing, {
    allowRemotePages: true,
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    lookup: async () => assert.fail('IP literals must not trigger DNS'),
  });
  assert.equal(url, 'https://93.184.216.34/page.html');
});

test('local relative pages keep the embedded 127.0.0.1 server behavior', async () => {
  const url = await renderer.buildPageUrl('templates/segment.html?theme=coral-noir', 43123, timing, {});
  assert.equal(
    url,
    'http://127.0.0.1:43123/templates/segment.html?theme=coral-noir&seg=1&t0=0&speed=1&dur=3',
  );
});

test('an absolute URL on the current 127.0.0.1 render server stays local', async () => {
  const local = 'http://127.0.0.1:43123/templates/segment.html?theme=coral-noir';
  assert.equal(await renderer.buildPageUrl(local, 43123, timing, {}), local);
});

test('file, javascript, and data page schemes fail closed by default', async () => {
  for (const url of ['file:///C:/secret.html', 'javascript:alert(1)', 'data:text/html,<h1>x</h1>']) {
    await rejectsSsrf(renderer.buildPageUrl(url, 43123, timing, { allowRemotePages: true }));
  }
});

test('request policy blocks dangerous schemes, private addresses, redirects, and remote subresources', () => {
  const policy = cdp.createRequestGuard({
    initialUrl: 'https://example.com/start.html',
    localOrigin: 'http://127.0.0.1:43123',
    remotePage: true,
  });
  assert.equal(policy.inspect({ url: 'https://example.com/start.html', resourceType: 'Document' }).allow, true);
  for (const request of [
    { url: 'file:///C:/secret.html', resourceType: 'Document' },
    { url: 'javascript:alert(1)', resourceType: 'Script' },
    { url: 'data:text/html,x', resourceType: 'Document' },
    { url: 'http://169.254.169.254/latest/meta-data/', resourceType: 'Document' },
    { url: 'http://127.0.0.1:43123/__frame', resourceType: 'Fetch' },
    { url: 'https://example.com/redirected.html', resourceType: 'Document' },
    { url: 'https://example.com/redirected-lowercase.html', resourceType: 'document' },
    { url: 'https://cdn.example.net/app.js', resourceType: 'Script' },
  ]) {
    const result = policy.inspect(request);
    assert.equal(result.allow, false, request.url);
    assert.equal(result.error.code, 'E_RENDER_SSRF', request.url);
  }
  assert.equal(policy.error.code, 'E_RENDER_SSRF');
});

test('local request policy allows same-origin documents and subresources only', () => {
  const initialUrl = 'http://127.0.0.1:43123/templates/segment.html?seg=1';
  const policy = cdp.createRequestGuard({
    initialUrl,
    localOrigin: 'http://127.0.0.1:43123',
    remotePage: false,
  });
  assert.equal(policy.inspect({ url: initialUrl, resourceType: 'Document' }).allow, true);
  assert.equal(policy.inspect({ url: 'http://127.0.0.1:43123/templates/common.js', resourceType: 'Script' }).allow, true);
  assert.equal(policy.inspect({ url: 'http://127.0.0.1:43123/__frame', resourceType: 'Fetch' }).allow, true);
  const remote = policy.inspect({ url: 'https://example.com/app.js', resourceType: 'Script' });
  assert.equal(remote.allow, false);
  assert.equal(remote.error.code, 'E_RENDER_SSRF');
});

function fakePlaywrightChromium(scenario) {
  const calls = { routes: [], continued: [], aborted: [], launchArgs: null };
  const page = {
    on() {},
    async dispatch(request) {
      const route = {
        request() {
          return {
            url: () => request.url,
            resourceType: () => request.resourceType,
            isNavigationRequest: () => request.isNavigationRequest === true,
          };
        },
        continued: false,
        aborted: false,
        async continue() { this.continued = true; calls.continued.push(request.url); },
        async abort() { this.aborted = true; calls.aborted.push(request.url); },
      };
      await calls.routes[0](route);
      return route;
    },
    async setViewportSize() {},
    async addInitScript() {},
    async route(_pattern, handler) { calls.routes.push(handler); },
    async unroute(_pattern, handler) {
      const index = calls.routes.indexOf(handler);
      if (index >= 0) calls.routes.splice(index, 1);
    },
    async goto(url) {
      for (const request of scenario.requests || []) {
        const route = await page.dispatch(request);
        if (route.aborted) throw new Error('net::ERR_BLOCKED_BY_CLIENT');
      }
      assert.equal(url, scenario.requests[0].url);
    },
    async waitForFunction() { return true; },
    async evaluate(fn) {
      const source = String(fn);
      if (source.includes('window.DURATION')) {
        if (scenario.deferredRequest) await page.dispatch(scenario.deferredRequest);
        return 3;
      }
      if (source.includes('window.__bootError')) return null;
      if (source.includes('Boolean(window.__cvsCaptionConfig)')) return false;
      return undefined;
    },
    async close() {},
  };
  const context = {
    async newPage() { return page; },
    async newCDPSession() { return { async send() { return { data: '' }; } }; },
  };
  const browser = {
    async newContext() { return context; },
    async close() {},
  };
  return {
    calls,
    chromium: {
      async launch(options) { calls.launchArgs = options.args; return browser; },
    },
  };
}

async function withFakePlaywright(scenario, run) {
  const fake = fakePlaywrightChromium(scenario);
  const browser = await renderer.openPlaywright({
    width: 640,
    height: 360,
    timeout: 1000,
    headed: false,
    format: 'png',
    quality: 90,
    optimize: false,
    browser: null,
    hostResolverRules: scenario.hostResolverRules || null,
    localOrigin: scenario.localOrigin || null,
    allowRemotePages: scenario.allowRemotePages === true,
    lookup: scenario.lookup,
  }, { loadChromium: async () => fake.chromium });
  try { await run(browser, fake.calls); }
  finally { await browser.close(); }
}

test('Playwright path blocks redirect-to-metadata with E_RENDER_SSRF', async () => {
  const url = 'https://example.com/start.html';
  const hostResolverRules = 'MAP example.com 93.184.216.34, MAP * ~NOTFOUND';
  const preflight = { url, hostname: 'example.com', addresses: ['93.184.216.34'], hostResolverRules, remotePage: true };
  await withFakePlaywright({
    allowRemotePages: true,
    hostResolverRules,
    requests: [
      { url, resourceType: 'document', isNavigationRequest: true },
      { url: 'http://169.254.169.254/latest/meta-data/', resourceType: 'document', isNavigationRequest: true },
    ],
  }, async (browser, calls) => {
    await rejectsSsrf(browser.newPage({ url, preflight }));
    assert.equal(calls.aborted.length, 1);
  });
});

test('Playwright adapter boundary also requires explicit remote opt-in', async () => {
  await withFakePlaywright({
    requests: [{ url: 'https://example.com/start.html', resourceType: 'document', isNavigationRequest: true }],
  }, async (browser, calls) => {
    await rejectsSsrf(browser.newPage({ url: 'https://example.com/start.html' }));
    assert.equal(calls.continued.length, 0);
  });
});

test('a preflight object cannot bypass explicit remote opt-in', async () => {
  const url = 'https://93.184.216.34/start.html';
  await withFakePlaywright({
    requests: [{ url, resourceType: 'document', isNavigationRequest: true }],
  }, async (browser, calls) => {
    await rejectsSsrf(browser.newPage({
      url,
      preflight: { url, hostname: '93.184.216.34', addresses: ['93.184.216.34'], hostResolverRules: null, remotePage: true },
    }));
    assert.equal(calls.continued.length, 0);
  });
});

test('Playwright path renders a normal local page and same-origin resources', async () => {
  const initialUrl = 'http://127.0.0.1:43123/templates/segment.html?seg=1';
  await withFakePlaywright({
    localOrigin: 'http://127.0.0.1:43123',
    requests: [
      { url: initialUrl, resourceType: 'document', isNavigationRequest: true },
      { url: 'http://127.0.0.1:43123/templates/common.js', resourceType: 'script', isNavigationRequest: false },
    ],
  }, async (browser, calls) => {
    const page = await browser.newPage({ url: initialUrl });
    assert.equal(page.kind, 'playwright');
    assert.deepEqual(calls.aborted, []);
    assert.equal(calls.continued.length, 2);
    await page.close();
  });
});

test('Playwright path honors per-page localOrigin when global opts omit it', async () => {
  const localOrigin = 'http://127.0.0.1:43123';
  const initialUrl = `${localOrigin}/templates/segment.html?seg=1`;
  await withFakePlaywright({
    requests: [{ url: initialUrl, resourceType: 'document', isNavigationRequest: true }],
  }, async (browser, calls) => {
    const page = await browser.newPage({ url: initialUrl, localOrigin });
    assert.equal(page.kind, 'playwright');
    assert.equal(calls.continued.length, 1);
    await page.close();
  });
});

test('Playwright path surfaces a deferred private request as E_RENDER_SSRF', async () => {
  const initialUrl = 'http://127.0.0.1:43123/templates/segment.html?seg=1';
  await withFakePlaywright({
    localOrigin: 'http://127.0.0.1:43123',
    requests: [{ url: initialUrl, resourceType: 'document', isNavigationRequest: true }],
    deferredRequest: { url: 'http://10.0.0.1/secret', resourceType: 'fetch', isNavigationRequest: false },
  }, async (browser, calls) => {
    const page = await browser.newPage({ url: initialUrl });
    assert.equal(page.ssrfError?.code, 'E_RENDER_SSRF');
    assert.throws(() => page.throwIfSsrf(), { code: 'E_RENDER_SSRF' });
    assert.equal(calls.aborted.length, 1);
    await page.close();
  });
});

function fakeCdpBrowser(scenario) {
  const calls = { continued: [], failed: [], sent: [], handlers: new Map() };
  const page = {
    sessionId: 'session-1',
    targetId: 'target-1',
    async close() {},
  };
  const client = {
    on(method, handler) {
      const list = calls.handlers.get(method) || [];
      list.push(handler);
      calls.handlers.set(method, list);
      return () => {
        const current = calls.handlers.get(method) || [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    async emit(method, params, sessionId = page.sessionId) {
      for (const handler of calls.handlers.get(method) || []) await handler(params, sessionId);
    },
    async send(method, params = {}, sessionId) {
      calls.sent.push({ method, params, sessionId });
      if (method === 'Target.createTarget') return { targetId: page.targetId };
      if (method === 'Target.attachToTarget') return { sessionId: page.sessionId };
      if (method === 'Page.navigate') {
        for (const request of scenario.requests || []) {
          await client.emit('Fetch.requestPaused', {
            requestId: `req-${calls.sent.length}-${request.url}`,
            request: { url: request.url },
            resourceType: request.resourceType,
          });
        }
        return {};
      }
      if (method === 'Fetch.continueRequest') calls.continued.push(params.requestId);
      if (method === 'Fetch.failRequest') calls.failed.push(params.requestId);
      return {};
    },
  };
  return {
    calls,
    browser: {
      client,
      async createPage() { return page; },
      __owns: true,
      async close() {},
    },
  };
}

async function withFakeCdp(scenario, run) {
  const fake = fakeCdpBrowser(scenario);
  const browser = await renderer.openCdp({
    width: 640,
    height: 360,
    timeout: 1000,
    launchTimeout: 1000,
    headed: false,
    format: 'png',
    quality: 90,
    optimize: false,
    endpoint: null,
    hostResolverRules: scenario.hostResolverRules || null,
    localOrigin: scenario.localOrigin || null,
    allowRemotePages: scenario.allowRemotePages === true,
    lookup: scenario.lookup,
  }, {
    launch: async () => fake.browser,
    connect: async () => assert.fail('unexpected shared-endpoint connection'),
    evaluate: async (_client, _sessionId, fn) => {
      const source = String(fn);
      if (source.includes('window.DURATION')) {
        if (scenario.deferredRequest) {
          await fake.browser.client.emit('Fetch.requestPaused', {
            requestId: 'deferred-private-request',
            request: { url: scenario.deferredRequest.url },
            resourceType: scenario.deferredRequest.resourceType,
          });
        }
        return 3;
      }
      if (source.includes('window.__bootError')) return null;
      if (source.includes('Boolean(window.__cvsCaptionConfig)')) return false;
      if (source.includes('window.__ready === true')) return true;
      if (source.includes('document.fonts.status')) return 'loaded';
      return undefined;
    },
    waitFor: async (_client, _sessionId, _fn, options = {}) => {
      if (typeof options.shouldAbort === 'function' && options.shouldAbort()) throw options.shouldAbort();
      return true;
    },
  });
  try { await run(browser, fake.calls); }
  finally { await browser.close(); }
}

test('raw CDP path blocks redirect-to-metadata with E_RENDER_SSRF', async () => {
  const url = 'https://example.com/start.html';
  const hostResolverRules = 'MAP example.com 93.184.216.34, MAP * ~NOTFOUND';
  const preflight = { url, hostname: 'example.com', addresses: ['93.184.216.34'], hostResolverRules, remotePage: true };
  await withFakeCdp({
    allowRemotePages: true,
    hostResolverRules,
    requests: [
      { url, resourceType: 'Document' },
      { url: 'http://169.254.169.254/latest/meta-data/', resourceType: 'Document' },
    ],
  }, async (browser, calls) => {
    await rejectsSsrf(browser.newPage({ url, preflight }));
    assert.equal(calls.failed.length, 1);
  });
});

test('raw CDP path renders a normal local page and same-origin resources', async () => {
  const initialUrl = 'http://127.0.0.1:43123/templates/segment.html?seg=1';
  await withFakeCdp({
    localOrigin: 'http://127.0.0.1:43123',
    requests: [
      { url: initialUrl, resourceType: 'Document' },
      { url: 'http://127.0.0.1:43123/templates/common.js', resourceType: 'Script' },
    ],
  }, async (browser, calls) => {
    const page = await browser.newPage({ url: initialUrl });
    assert.equal(page.kind, 'cdp');
    assert.deepEqual(calls.failed, []);
    assert.equal(calls.continued.length, 2);
    await page.close();
  });
});

test('raw CDP path honors per-page localOrigin when global opts omit it', async () => {
  const localOrigin = 'http://127.0.0.1:43123';
  const initialUrl = `${localOrigin}/templates/segment.html?seg=1`;
  await withFakeCdp({
    requests: [{ url: initialUrl, resourceType: 'Document' }],
  }, async (browser, calls) => {
    const page = await browser.newPage({ url: initialUrl, localOrigin });
    assert.equal(page.kind, 'cdp');
    assert.equal(calls.continued.length, 1);
    await page.close();
  });
});

test('raw CDP path surfaces a deferred private request as E_RENDER_SSRF', async () => {
  const initialUrl = 'http://127.0.0.1:43123/templates/segment.html?seg=1';
  await withFakeCdp({
    localOrigin: 'http://127.0.0.1:43123',
    requests: [{ url: initialUrl, resourceType: 'Document' }],
    deferredRequest: { url: 'http://10.0.0.1/secret', resourceType: 'Fetch' },
  }, async (browser, calls) => {
    const page = await browser.newPage({ url: initialUrl });
    assert.equal(page.ssrfError?.code, 'E_RENDER_SSRF');
    assert.throws(() => page.throwIfSsrf(), { code: 'E_RENDER_SSRF' });
    assert.equal(calls.failed.length, 1);
    await page.close();
  });
});

test('IPv4 and IPv6 private-range classification includes link-local and mapped forms', () => {
  for (const url of [
    'http://[fe80::1]/',
    'http://[fe90::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://100.64.0.1/',
  ]) assert.equal(cdp.isPrivateHost(url), true, url);
  for (const url of ['http://example.com/', 'http://93.184.216.34/', 'http://[2606:2800::1]/']) {
    assert.equal(cdp.isPrivateHost(url), false, url);
  }
});

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL  ${name}`);
    console.error(`      ${String(error?.stack || error).split('\n').slice(0, 5).join('\n      ')}`);
  }
  await tick();
}
console.log(`\n[test-render-ssrf] ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
