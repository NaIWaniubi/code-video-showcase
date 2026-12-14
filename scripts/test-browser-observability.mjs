#!/usr/bin/env node
/** R3-3 bounded network/console evidence without bodies or headers. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createBrowserObservability } from '../lib/browser/observability.mjs';
import { validateBrowserTask } from '../lib/browser/actions.mjs';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

class FakePage extends EventEmitter {
  constructor() {
    super();
    this.urlValue = 'https://example.test/dashboard?token=secret#fragment';
  }
  url() { return this.urlValue; }
  async title() { return 'Dashboard'; }
}

function request(page, method, url, resourceType = 'xhr') {
  const req = { method, url: () => url, resourceType };
  page.emit('request', req);
  return req;
}

function respond(page, req, status) {
  page.emit('response', { request: req, status: () => status });
}

function task(params) {
  return {
    version: 1,
    apply: true,
    name: 'inspect',
    profileName: 'default',
    steps: [{ id: 'evidence', action: 'inspect', params }],
  };
}

test('inspect DSL validates filters, limits and clear semantics', () => {
  assert.equal(validateBrowserTask(task({})).ok, true);
  assert.equal(validateBrowserTask(task({ networkLimit: 0, consoleLimit: 100, clear: true })).ok, true);
  for (const params of [
    { networkLimit: 201 },
    { consoleLimit: -1 },
    { method: 'TRACE' },
    { status: 99 },
    { clear: 'yes' },
  ]) assert.equal(validateBrowserTask(task(params)).ok, false, JSON.stringify(params));
});

test('captures request, response, completion and failure metadata in order', async () => {
  const page = new FakePage();
  const observation = createBrowserObservability(page);
  try {
    const ok = request(page, 'GET', 'https://example.test/api/items?token=secret');
    respond(page, ok, 200);
    page.emit('requestfinished', ok);
    const failed = request(page, 'POST', 'https://example.test/api/save', 'fetch');
    page.emit('requestfailed', failed, 'net::ERR_FAILED');
    const result = await observation.inspect({ networkLimit: 10 });
    assert.equal(result.network.length, 2);
    assert.equal(result.network[0].method, 'GET');
    assert.equal(result.network[0].status, 200);
    assert.equal(result.network[0].ok, true);
    assert.equal(result.network[1].ok, false);
    assert.equal(result.network[1].failure, 'net::ERR_FAILED');
    assert.equal(JSON.stringify(result).includes('secret'), false);
    assert.equal('headers' in result.network[0], false);
    assert.equal('body' in result.network[0], false);
  } finally {
    observation.close();
  }
});

test('filters by redacted URL, method, status and resource type', async () => {
  const page = new FakePage();
  const observation = createBrowserObservability(page);
  try {
    const get = request(page, 'GET', 'https://example.test/api/items?code=secret', 'xhr');
    respond(page, get, 200);
    page.emit('requestfinished', get);
    const post = request(page, 'POST', 'https://example.test/api/items', 'fetch');
    respond(page, post, 500);
    page.emit('requestfinished', post);
    assert.equal((await observation.inspect({ method: 'post' })).network.length, 1);
    assert.equal((await observation.inspect({ status: 200 })).network.length, 1);
    assert.equal((await observation.inspect({ resourceType: 'fetch' })).network.length, 1);
    assert.equal((await observation.inspect({ urlPattern: '/api/items' })).network.length, 2);
    assert.equal((await observation.inspect({ urlPattern: 'code=secret' })).network.length, 0);
  } finally {
    observation.close();
  }
});

test('console and page errors are bounded and secret-redacted', async () => {
  const page = new FakePage();
  const observation = createBrowserObservability(page, { maxConsole: 2, maxPageErrors: 1 });
  try {
    page.emit('console', { type: () => 'log', text: () => 'hello' });
    page.emit('console', { type: () => 'error', text: () => 'Authorization: Bearer super-secret-value' });
    page.emit('console', { type: () => 'log', text: () => 'dropped' });
    page.emit('pageerror', new Error('password=hidden-value'));
    page.emit('pageerror', new Error('dropped-error'));
    const result = await observation.inspect({ consoleLimit: 10 });
    assert.equal(result.console.length, 2);
    assert.equal(JSON.stringify(result.console).includes('super-secret-value'), false);
    assert.equal(result.console.some((entry) => entry.message.includes('[redacted]')), true);
    assert.equal(result.pageErrors.length, 1);
    assert.equal(result.pageErrors[0].message.includes('hidden-value'), false);
    assert.equal(result.dropped.console, 1);
    assert.equal(result.dropped.pageErrors, 1);
  } finally {
    observation.close();
  }
});

test('network ring buffer reports drops and clear returns a final snapshot', async () => {
  const page = new FakePage();
  const observation = createBrowserObservability(page, { maxNetwork: 2 });
  try {
    for (let index = 0; index < 3; index += 1) request(page, 'GET', `https://example.test/${index}`);
    const before = await observation.inspect({ networkLimit: 10 });
    assert.equal(before.network.length, 2);
    assert.equal(before.dropped.network, 1);
    const cleared = await observation.inspect({ networkLimit: 10, clear: true });
    assert.equal(cleared.network.length, 2);
    const after = await observation.inspect({ networkLimit: 10 });
    assert.equal(after.network.length, 0);
    assert.equal(after.dropped.network, 0);
  } finally {
    observation.close();
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(error?.stack || error);
  }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
