#!/usr/bin/env node
/** R3-2 deterministic page assertions. No Chrome. */
import assert from 'node:assert/strict';
import { runPageAssertion } from '../lib/browser/assertion.mjs';
import { validateBrowserTask } from '../lib/browser/actions.mjs';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function fakePage(overrides = {}) {
  const locator = {
    async waitFor() {},
    async textContent() { return '  Saved successfully  '; },
    async inputValue() { return 'alice@example.test'; },
    async innerHTML() { return '<strong>Saved</strong>'; },
    async getAttribute(name) { return name === 'data-state' ? 'ready' : null; },
    async count() { return 3; },
    first() { return this; },
    ...overrides,
  };
  return {
    locator() { return locator; },
    getByRole() { return locator; },
    getByLabel() { return locator; },
    getByPlaceholder() { return locator; },
    getByTestId() { return locator; },
    getByTitle() { return locator; },
    getByAltText() { return locator; },
    getByText() { return locator; },
    async title() { return 'Checkout'; },
    url() { return 'https://example.test/checkout?token=secret#fragment'; },
  };
}

function task(params) {
  return {
    version: 1,
    apply: true,
    name: 'assertion',
    profileName: 'default',
    steps: [{ id: 'check', action: 'assert', params }],
  };
}

test('DSL accepts structured locators and all assertion modes', () => {
  for (const mode of ['visible', 'hidden', 'text', 'value', 'html', 'attribute', 'title', 'url', 'count']) {
    const params = { selector: { role: 'button', name: 'Save' }, mode };
    if (mode === 'attribute') params.attribute = 'data-state';
    if (mode === 'count') params.expected = 3;
    else if (!['visible', 'hidden'].includes(mode)) params.expected = 'x';
    const result = validateBrowserTask(task(params));
    assert.equal(result.ok, true, `${mode}: ${JSON.stringify(result.errors)}`);
  }
  assert.equal(validateBrowserTask(task({ mode: 'url', expected: 'https://example.test/' })).ok, true);
});

test('DSL rejects missing comparison, invalid count and bad fallback', () => {
  for (const params of [
    { selector: '#x', mode: 'text' },
    { selector: '#x', mode: 'text', expected: 'x', contains: 'x' },
    { selector: '#x', mode: 'count', expected: -1 },
    { selector: '#x', mode: 'attribute', expected: 'ready' },
    { selector: '#x', mode: 'visible', expected: true },
    { mode: 'text', expected: 'x' },
    { selector: '#x', fallbackSelectors: ['#x'] },
  ]) {
    assert.equal(validateBrowserTask(task(params)).ok, false, JSON.stringify(params));
  }
});

test('visible and hidden assertions wait for the requested state', async () => {
  const visible = await runPageAssertion(fakePage(), { selector: '#save', mode: 'visible', timeoutMs: 100 });
  assert.equal(visible.matched, true);
  assert.equal(visible.mode, 'visible');
  const hidden = await runPageAssertion(fakePage(), { selector: '#spinner', mode: 'hidden', timeoutMs: 100 });
  assert.equal(hidden.matched, true);
});

test('text assertion trims and compares case-insensitively by default', async () => {
  const result = await runPageAssertion(fakePage(), {
    selector: { role: 'status' }, mode: 'text', expected: 'saved successfully', timeoutMs: 100,
  });
  assert.equal(result.matched, true);
  assert.equal(result.selector, 'role="status"');
  assert.equal('actual' in result, false);
});

test('contains assertion supports case sensitivity and value mode', async () => {
  const result = await runPageAssertion(fakePage(), {
    selector: '#email', mode: 'value', contains: 'alice@', caseSensitive: true, timeoutMs: 100,
  });
  assert.equal(result.matched, true);
  await assert.rejects(
    runPageAssertion(fakePage(), { selector: '#email', mode: 'value', contains: 'ALICE@', caseSensitive: true, timeoutMs: 100 }),
    (error) => error?.code === 'E_BROWSER_ASSERTION' && !String(error.message).includes('alice@'),
  );
});

test('html, attribute, title, url and count assertions compare real values', async () => {
  const cases = [
    [{ selector: '#x', mode: 'html', contains: '<strong>' }, 'html'],
    [{ selector: '#x', mode: 'attribute', attribute: 'data-state', expected: 'ready' }, 'attribute'],
    [{ mode: 'title', expected: 'checkout' }, 'title'],
    [{ mode: 'url', contains: '/checkout' }, 'url'],
    [{ selector: '#x', mode: 'count', expected: 3 }, 'count'],
  ];
  for (const [params, mode] of cases) {
    const result = await runPageAssertion(fakePage(), { ...params, timeoutMs: 100 });
    assert.equal(result.matched, true, mode);
    assert.equal(result.mode, mode);
  }
});

test('count assertion supports zero matches without waiting for attachment', async () => {
  const page = fakePage({
    async count() { return 0; },
    async waitFor() { throw new Error('count must not wait for attachment'); },
  });
  const result = await runPageAssertion(page, { selector: '#missing', mode: 'count', expected: 0, timeoutMs: 100 });
  assert.equal(result.matched, true);
  assert.equal(result.expected, 0);
});

test('assertion mismatch never includes the actual value', async () => {
  const page = fakePage({ async inputValue() { return 'super-secret-value'; } });
  await assert.rejects(
    runPageAssertion(page, { selector: '#token', mode: 'value', expected: 'different', timeoutMs: 100 }),
    (error) => {
      assert.equal(error.code, 'E_BROWSER_ASSERTION');
      assert.equal(error.reason, 'mismatch');
      assert.equal(JSON.stringify(error).includes('super-secret-value'), false);
      assert.equal(error.message.includes('super-secret-value'), false);
      return true;
    },
  );
});

test('missing locator becomes a structured assertion failure', async () => {
  const page = fakePage({
    async waitFor() { const error = new Error('missing'); error.name = 'TimeoutError'; throw error; },
  });
  await assert.rejects(
    runPageAssertion(page, { selector: '#missing', mode: 'visible', timeoutMs: 100 }),
    (error) => error?.code === 'E_BROWSER_ASSERTION' && error?.reason === 'locator-missing',
  );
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
