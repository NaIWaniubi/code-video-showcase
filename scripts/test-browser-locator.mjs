#!/usr/bin/env node
/** R3-1 smart locator validation and fallback regression. No Chrome. */
import assert from 'node:assert/strict';
import {
  validateLocatorSpec,
  validateFallbackLocators,
  describeLocator,
  resolveLocator,
  resolveActionLocator,
} from '../lib/browser/locator.mjs';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function validate(input, pathName = 'selector') {
  const errors = [];
  const value = validateLocatorSpec(input, errors, pathName);
  return { errors, value };
}

function fakePage() {
  const calls = [];
  const makeLocator = (kind, value, options) => {
    const locator = {
      kind,
      value,
      options,
      waits: [],
      first() { calls.push(['first', kind, value]); return this; },
      async waitFor(args) {
        this.waits.push(args);
        if (kind === 'missing' || value === 'missing' || options?.name === 'missing' || String(value).includes('missing')) throw new Error('not found');
        return this;
      },
    };
    return locator;
  };
  return {
    calls,
    locator(value) { calls.push(['locator', value]); return makeLocator('css', value); },
    getByRole(value, options) { calls.push(['role', value, options]); return makeLocator('role', value, options); },
    getByLabel(value, options) { calls.push(['label', value, options]); return makeLocator('label', value, options); },
    getByPlaceholder(value, options) { calls.push(['placeholder', value, options]); return makeLocator('placeholder', value, options); },
    getByTestId(value) { calls.push(['testId', value]); return makeLocator('testId', value); },
    getByTitle(value, options) { calls.push(['title', value, options]); return makeLocator('title', value, options); },
    getByAltText(value, options) { calls.push(['alt', value, options]); return makeLocator('alt', value, options); },
    getByText(value, options) { calls.push(['text', value, options]); return makeLocator('text', value, options); },
  };
}

test('CSS strings remain valid and are not rewritten', () => {
  const result = validate('main > button.primary[data-id="x"]');
  assert.deepEqual(result.errors, []);
  assert.equal(result.value, 'main > button.primary[data-id="x"]');
  assert.equal(describeLocator(result.value), result.value);
});

test('all structured locator strategies normalize with exact defaults', () => {
  const cases = [
    [{ css: '#submit' }, { css: '#submit' }],
    [{ role: 'button', name: 'Save' }, { role: 'button', name: 'Save', exact: false }],
    [{ label: 'Email', exact: true }, { label: 'Email', exact: true }],
    [{ placeholder: 'Search' }, { placeholder: 'Search', exact: false }],
    [{ testId: 'checkout' }, { testId: 'checkout' }],
    [{ title: 'Close' }, { title: 'Close', exact: false }],
    [{ alt: 'Logo' }, { alt: 'Logo', exact: false }],
    [{ text: 'Continue', exact: true }, { text: 'Continue', exact: true }],
  ];
  for (const [input, expected] of cases) {
    const result = validate(input);
    assert.deepEqual(result.errors, [], JSON.stringify(input));
    assert.deepEqual(result.value, expected);
  }
});

test('structured locator rejects ambiguous, unknown and oversized input', () => {
  for (const input of [
    {},
    { role: 'button', label: 'Save' },
    { role: 'button', name: 'Save', unknown: true },
    { role: '' },
    { text: 'x'.repeat(4097) },
    { css: '#x', exact: true },
    null,
    42,
  ]) {
    const result = validate(input);
    assert.equal(result.errors.length > 0, true, JSON.stringify(input));
  }
});

test('fallback locators are bounded, unique and preserve priority order', () => {
  const errors = [];
  const value = validateFallbackLocators([
    { role: 'button', name: 'Save' },
    '#save',
  ], errors, 'fallbackSelectors');
  assert.deepEqual(errors, []);
  assert.equal(value.length, 2);
  assert.deepEqual(value[0], { role: 'button', name: 'Save', exact: false });
  assert.equal(value[1], '#save');
  for (const input of [null, 'css', Array(9).fill('#x'), [{ role: 'button' }, { role: 'button' }]]) {
    const rejected = [];
    validateFallbackLocators(input, rejected, 'fallbackSelectors');
    assert.equal(rejected.length > 0, true, JSON.stringify(input));
  }
});

test('describeLocator produces stable metadata without functions or objects', () => {
  assert.equal(describeLocator({ role: 'button', name: 'Save', exact: true }), 'role="button"[name="Save"][exact]');
  assert.equal(describeLocator({ label: 'Email' }), 'label="Email"');
  assert.equal(describeLocator({ css: '#save' }), '#save');
});

test('resolveLocator maps each strategy to the native Playwright API', () => {
  const page = fakePage();
  resolveLocator(page, { role: 'button', name: 'Save', exact: true });
  resolveLocator(page, { label: 'Email', exact: false });
  resolveLocator(page, { placeholder: 'Search' });
  resolveLocator(page, { testId: 'checkout' });
  resolveLocator(page, { title: 'Close' });
  resolveLocator(page, { alt: 'Logo' });
  resolveLocator(page, { text: 'Continue', exact: true });
  resolveLocator(page, '#save');
  assert.deepEqual(page.calls.map((call) => call[0]), ['role', 'label', 'placeholder', 'testId', 'title', 'alt', 'text', 'locator']);
  assert.deepEqual(page.calls[0].slice(1), ['button', { name: 'Save', exact: true }]);
});

test('resolveActionLocator tries fallbacks in order within one timeout budget', async () => {
  const page = fakePage();
  const result = await resolveActionLocator(page, { role: 'button', name: 'missing' }, ['#also-missing', { label: 'Save' }], {
    timeoutMs: 300,
    state: 'visible',
  });
  assert.equal(result.locator.kind, 'label');
  assert.equal(result.selector, 'label="Save"');
  assert.deepEqual(page.calls.filter((call) => call[0] === 'first').map((call) => call[1]), ['role', 'css', 'label']);
  const waits = page.calls.filter((call) => call[0] === 'first');
  assert.ok(waits.every((call) => call.length >= 2));
});

test('resolveActionLocator fails closed when every candidate is missing', async () => {
  const page = fakePage();
  await assert.rejects(
    resolveActionLocator(page, { role: 'button', name: 'missing' }, ['#missing'], { timeoutMs: 20 }),
    (error) => error?.code === 'E_BROWSER_ACTION',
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
