#!/usr/bin/env node
/** R4-2 native select/press interactions. No Chrome. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateBrowserTask } from '../lib/browser/actions.mjs';
import { runBrowserActions } from '../lib/browser/bot.mjs';
import { openBrowserSession, closeBrowserSession } from '../lib/browser/session.mjs';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function task(action, params) {
  return {
    version: 1,
    apply: true,
    name: 'interaction',
    profileName: 'default',
    steps: [{ id: 's1', action, params }],
  };
}

function fakeSession(root, adapter) {
  return {
    sessionId: 'session-interaction',
    profileName: 'default',
    headless: true,
    attached: false,
    userDataDir: path.join(root, '.cvs', 'browser', 'profiles', 'default', 'chrome'),
    statePath: path.join(root, '.cvs', 'browser', 'profiles', 'default', 'storage-state.json'),
    historyPath: path.join(root, '.cvs', 'browser', 'profiles', 'default', 'history.jsonl'),
    adapter,
  };
}

test('select validates value/label/index as mutually exclusive strategies', () => {
  for (const params of [
    { selector: '#plan', value: 'pro' },
    { selector: '#plan', value: ['pro', 'team'] },
    { selector: '#plan', label: 'Pro' },
    { selector: '#plan', index: 2 },
  ]) assert.equal(validateBrowserTask(task('select', params)).ok, true, JSON.stringify(params));
  for (const params of [
    { selector: '#plan' },
    { selector: '#plan', value: 'pro', label: 'Pro' },
    { selector: '#plan', index: -1 },
    { selector: '#plan', index: 1.5 },
    { selector: '#plan', value: 42 },
  ]) assert.equal(validateBrowserTask(task('select', params)).ok, false, JSON.stringify(params));
});

test('press validates key and optional selector/fallback', () => {
  assert.equal(validateBrowserTask(task('press', { key: 'Enter' })).ok, true);
  assert.equal(validateBrowserTask(task('press', { selector: { role: 'textbox', name: 'Search' }, key: 'ArrowDown' })).ok, true);
  for (const params of [{}, { key: '' }, { key: 42 }, { key: 'Enter', fallbackSelectors: ['#x'] }]) {
    assert.equal(validateBrowserTask(task('press', params)).ok, false, JSON.stringify(params));
  }
});

test('Bot runtime executes select and press in order', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-interactions-run-'));
  const calls = [];
  const adapter = {
    async select(params) { calls.push(['select', params]); return { selector: '#plan', values: params.value ?? params.label ?? params.index }; },
    async press(params) { calls.push(['press', params]); return { selector: params.selector ?? null, key: params.key }; },
  };
  try {
    const result = await runBrowserActions({
      session: fakeSession(root, adapter), root,
      actions: [
        { id: 'plan', action: 'select', params: { selector: '#plan', label: 'Pro' } },
        { id: 'submit', action: 'press', params: { key: 'Enter' } },
      ],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(calls.map((call) => call[0]), ['select', 'press']);
    assert.equal(result.steps[0].output.values, 'Pro');
    assert.equal(result.steps[1].output.key, 'Enter');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session wrapper forwards smart locators and fallback chains to native methods', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-interactions-session-'));
  const calls = [];
  const raw = {
    async navigate() { return {}; },
    async click() { return {}; },
    async type() { return {}; },
    async extract() { return {}; },
    async screenshot() { return {}; },
    async wait() { return {}; },
    async back() { return {}; },
    async forward() { return {}; },
    async close() {},
    async select(params) { calls.push(['select', params]); return { selector: params.selector, values: params.value }; },
    async press(params) { calls.push(['press', params]); return { selector: params.selector, key: params.key }; },
  };
  let session;
  try {
    session = await openBrowserSession({ root, adapter: async () => ({ adapter: raw }) });
    await session.adapter.select({ selector: { role: 'combobox', name: 'Plan' }, fallbackSelectors: ['#plan'], value: 'pro' });
    await session.adapter.press({ key: 'Enter' });
    assert.equal(calls[0][1].selector.role, 'combobox');
    assert.deepEqual(calls[0][1].fallbackSelectors, ['#plan']);
    assert.equal(calls[1][1].key, 'Enter');
  } finally {
    if (session) await closeBrowserSession({ root, sessionId: session.sessionId });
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
