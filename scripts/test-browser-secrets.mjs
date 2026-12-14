#!/usr/bin/env node
/** R4-1 environment-backed secret references. No Chrome. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isSecretReference,
  validateSecretReference,
  resolveBrowserActionSecrets,
} from '../lib/browser/secrets.mjs';
import { validateBrowserTask } from '../lib/browser/actions.mjs';
import { runBrowserActions } from '../lib/browser/bot.mjs';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function task(text) {
  return {
    version: 1,
    apply: true,
    name: 'secret-task',
    profileName: 'default',
    steps: [{ id: 'login', action: 'type', params: { selector: '#password', text } }],
  };
}

function fakeSession(root, adapter) {
  return {
    sessionId: 'session-secret',
    profileName: 'default',
    headless: true,
    attached: false,
    userDataDir: path.join(root, '.cvs', 'browser', 'profiles', 'default', 'chrome'),
    statePath: path.join(root, '.cvs', 'browser', 'profiles', 'default', 'storage-state.json'),
    historyPath: path.join(root, '.cvs', 'browser', 'profiles', 'default', 'history.jsonl'),
    adapter,
  };
}

test('secret references are strict, plain environment variable objects', () => {
  assert.equal(isSecretReference({ env: 'CVS_PASSWORD' }), true);
  assert.equal(isSecretReference({ env: 'lowercase' }), false);
  assert.equal(isSecretReference({ env: 'CVS_PASSWORD', value: 'x' }), false);
  assert.equal(isSecretReference('literal'), false);
  const errors = [];
  assert.equal(validateSecretReference('literal-secret', errors, 'text'), 'literal-secret');
  assert.deepEqual(validateSecretReference({ env: 'CVS_PASSWORD' }, errors, 'text'), { env: 'CVS_PASSWORD' });
  for (const value of [{}, { env: '1INVALID' }, { env: 'CVS_PASSWORD', extra: true }, null, 42]) {
    const rejected = [];
    validateSecretReference(value, rejected, 'text');
    assert.equal(rejected.length > 0, true, JSON.stringify(value));
  }
});

test('BrowserBotTask accepts secret refs and dry-run does not require the variable', () => {
  const checked = validateBrowserTask(task({ env: 'CVS_PASSWORD' }));
  assert.equal(checked.ok, true, JSON.stringify(checked.errors));
  assert.deepEqual(checked.value.steps[0].params.text, { env: 'CVS_PASSWORD' });
});

test('resolution preserves refs when not required and never mutates the input', () => {
  const actions = [{ id: 'login', action: 'type', params: { selector: '#password', text: { env: 'CVS_PASSWORD' } } }];
  const dry = resolveBrowserActionSecrets(actions, { required: false, env: {} });
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.actions[0].params.text, { env: 'CVS_PASSWORD' });
  assert.deepEqual(actions[0].params.text, { env: 'CVS_PASSWORD' });
});

test('required resolution injects the value only into the runtime copy', () => {
  const actions = [{ id: 'login', action: 'type', params: { selector: '#password', text: { env: 'CVS_PASSWORD' } } }];
  const resolved = resolveBrowserActionSecrets(actions, { required: true, env: { CVS_PASSWORD: 'super-secret-value' } });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.actions[0].params.text, 'super-secret-value');
  assert.deepEqual(actions[0].params.text, { env: 'CVS_PASSWORD' });
  assert.equal(JSON.stringify(resolved.errors).includes('super-secret-value'), false);
});

test('missing required variable fails with path and name but no value', () => {
  const actions = [{ id: 'login', action: 'type', params: { selector: '#password', text: { env: 'CVS_PASSWORD' } } }];
  const resolved = resolveBrowserActionSecrets(actions, { required: true, env: {} });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.errors[0].path, 'steps[0].params.text.env');
  assert.match(resolved.errors[0].message, /CVS_PASSWORD/);
});

test('Bot runtime resolves refs and keeps the value out of result and history', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-secret-run-'));
  const previous = process.env.CVS_TEST_PASSWORD;
  process.env.CVS_TEST_PASSWORD = 'runtime-super-secret';
  let received = null;
  const history = [];
  const adapter = {
    async type(params) {
      received = params.text;
      return { selector: params.selector, length: params.text.length, fromUrl: null, url: 'https://example.test/' };
    },
  };
  try {
    const result = await runBrowserActions({
      session: fakeSession(root, adapter), root,
      appendHistory: (entry) => history.push(entry),
      actions: [{ id: 'login', action: 'type', params: { selector: '#password', text: { env: 'CVS_TEST_PASSWORD' } } }],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(received, 'runtime-super-secret');
    assert.equal(JSON.stringify(result).includes('runtime-super-secret'), false);
    assert.equal(JSON.stringify(history).includes('runtime-super-secret'), false);
  } finally {
    if (previous === undefined) delete process.env.CVS_TEST_PASSWORD;
    else process.env.CVS_TEST_PASSWORD = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adapter errors that echo a resolved secret are redacted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-secret-error-'));
  const previous = process.env.CVS_TEST_ERROR_SECRET;
  process.env.CVS_TEST_ERROR_SECRET = 'echoed-super-secret';
  try {
    const result = await runBrowserActions({
      session: fakeSession(root, { async type() { throw new Error('failed with echoed-super-secret'); } }), root,
      actions: [{ id: 'login', action: 'type', params: { selector: '#password', text: { env: 'CVS_TEST_ERROR_SECRET' } } }],
    });
    assert.equal(result.status, 'failed');
    assert.equal(JSON.stringify(result).includes('echoed-super-secret'), false);
    assert.match(result.steps[0].errorMessage, /\[redacted\]/);
  } finally {
    if (previous === undefined) delete process.env.CVS_TEST_ERROR_SECRET;
    else process.env.CVS_TEST_ERROR_SECRET = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing variable fails before the adapter is invoked', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-secret-missing-'));
  const previous = process.env.CVS_TEST_MISSING;
  delete process.env.CVS_TEST_MISSING;
  let called = false;
  try {
    const result = await runBrowserActions({
      session: fakeSession(root, { async type() { called = true; } }), root,
      actions: [{ id: 'login', action: 'type', params: { selector: '#password', text: { env: 'CVS_TEST_MISSING' } } }],
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.steps[0].errorCode, 'E_BOT_TASK');
    assert.equal(called, false);
    assert.equal(JSON.stringify(result).includes('CVS_TEST_MISSING'), true);
  } finally {
    if (previous === undefined) delete process.env.CVS_TEST_MISSING;
    else process.env.CVS_TEST_MISSING = previous;
    fs.rmSync(root, { recursive: true, force: true });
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
