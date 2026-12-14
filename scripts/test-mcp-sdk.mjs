#!/usr/bin/env node
/**
 * Official MCP SDK interoperability smoke test.
 *
 *   node scripts/test-mcp-sdk.mjs
 *
 * Starts the real CVS stdio server with browser tools enabled. The browser
 * calls are deliberately read-only or dry-run: no network access, account,
 * browser process, or persistent profile is required.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SERVER = path.join(ROOT, 'mcp', 'server.mjs');
const SDK_VERSION = JSON.parse(fs.readFileSync(
  new URL('../node_modules/@modelcontextprotocol/sdk/package.json', import.meta.url),
  'utf8',
)).version;
const SERVER_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const BROWSER_ANNOTATIONS = {
  cvs_browser_profiles: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  cvs_browser_session_open: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  cvs_browser_session_close: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  cvs_browser_act: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  cvs_browser_save_state: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  cvs_browser_history: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  cvs_bot_plan: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  cvs_bot_run: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

const probeProfile = 'mcp-sdk-interop-probe';
const probeProfileDir = path.join(ROOT, '.cvs', 'browser', 'profiles', probeProfile);
const profileExistedBefore = fs.existsSync(probeProfileDir);
const task = {
  version: 1,
  apply: false,
  name: 'mcp-sdk-interop-probe',
  profileName: probeProfile,
  headless: true,
  saveState: false,
  storageStatePath: null,
  allowPrivateNetwork: false,
  timeoutMs: 5000,
  retries: 0,
  steps: [{ id: 'open-example', action: 'navigate', params: { url: 'https://example.test/' } }],
};

let client;
let transport;
const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

function payloadOf(result) {
  assert.equal(result.isError, false, result.content?.[0]?.text || 'tool call failed');
  assert.ok(result.structuredContent, 'tool call must include structuredContent');
  return result.structuredContent;
}

test(`initialize negotiates with the real server using SDK ${SDK_VERSION}`, async () => {
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    cwd: ROOT,
    env: {
      ...process.env,
      CVS_ENABLE_BROWSER_TOOLS: '1',
    },
    stderr: 'pipe',
  });
  client = new Client(
    { name: 'cvs-official-sdk-interop-test', version: '1.0.0' },
    { capabilities: {} },
  );
  await client.connect(transport);
  assert.deepEqual(client.getServerVersion(), { name: 'code-video-showcase', version: SERVER_VERSION });
  const capabilities = client.getServerCapabilities();
  assert.ok(capabilities?.tools, 'server must advertise tools');
  assert.ok(capabilities?.resources, 'server must advertise resources');
  assert.ok(capabilities?.prompts, 'server must advertise prompts');
});

test('listTools returns exactly 31 unique tools including all browser tools', async () => {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 31);
  assert.equal(new Set(tools.map((tool) => tool.name)).size, 31, 'tool names must be unique');
  for (const name of Object.keys(BROWSER_ANNOTATIONS)) {
    assert.ok(tools.some((tool) => tool.name === name), `missing browser tool ${name}`);
  }
});

test('all eight browser tools expose the expected MCP annotations', async () => {
  const { tools } = await client.listTools();
  for (const [name, annotations] of Object.entries(BROWSER_ANNOTATIONS)) {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.deepEqual(tool?.annotations, annotations, `${name} annotations`);
  }
});

test('cvs_browser_profiles succeeds through the official SDK without opening Chrome', async () => {
  const result = await client.callTool({ name: 'cvs_browser_profiles', arguments: {} });
  const payload = payloadOf(result);
  assert.equal(payload.ok, true);
  assert.ok(Array.isArray(payload.profiles), 'profiles must be an array');
});

test('cvs_bot_plan accepts and normalizes a valid task without side effects', async () => {
  const result = await client.callTool({ name: 'cvs_bot_plan', arguments: { task } });
  const payload = payloadOf(result);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.errors, []);
  assert.equal(payload.result.name, task.name);
  assert.equal(payload.result.profileName, task.profileName);
  assert.equal(payload.result.apply, false);
  assert.equal(payload.result.steps.length, 1);
  assert.equal(payload.result.steps[0].id, task.steps[0].id);
  assert.equal(payload.result.steps[0].action, 'navigate');
  assert.equal(fs.existsSync(probeProfileDir), profileExistedBefore, 'plan must not create a profile');
});

test('cvs_bot_run dryRun=true returns planned steps and never starts Chrome', async () => {
  const result = await client.callTool({
    name: 'cvs_bot_run',
    arguments: { task: { ...task, apply: true }, dryRun: true },
  });
  const payload = payloadOf(result);
  assert.equal(payload.ok, true);
  assert.equal(payload.result.status, 'done');
  assert.equal(payload.result.taskName, task.name);
  assert.equal(payload.result.profileName, task.profileName);
  assert.equal(payload.result.steps.length, 1);
  assert.equal(payload.result.steps[0].status, 'skipped');
  assert.equal(payload.result.steps[0].attempts, 0);
  assert.deepEqual(payload.result.steps[0].output, { planned: true });
  assert.equal(payload.result.historyPath, null);
  assert.equal(payload.result.statePath, null);
  assert.deepEqual(payload.result.artifacts, []);
  assert.equal(fs.existsSync(probeProfileDir), profileExistedBefore, 'dry-run must not create a profile');
});

let passed = 0;
let failed = 0;
console.log('[test-mcp-sdk] starting');
try {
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
} finally {
  await client?.close();
}
console.log(`Ran ${tests.length} tests`);
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
else console.log('[test-mcp-sdk] all green');
