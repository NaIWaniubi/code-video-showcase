#!/usr/bin/env node
/** ZCode plugin manifest, commands and executable QA/attest hooks. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function runHook(eventName, event, cwd) {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'hooks/cvs-guard.mjs'), eventName], {
    cwd,
    input: JSON.stringify(event),
    encoding: 'utf8',
    env: { ...process.env, CVS_ALLOW_UNVERIFIED: '0' },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout.trim()) : null;
}

function makeEvidence(root) {
  const outDir = path.join(root, 'out');
  fs.mkdirSync(path.join(outDir, 'qa'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'master.mp4'), 'video');
  fs.writeFileSync(path.join(outDir, 'qa', 'qa-video.json'), JSON.stringify({ checks: [{ name: 'codec', status: 'PASS' }] }));
  fs.writeFileSync(path.join(outDir, 'qa', 'qa-audio.json'), JSON.stringify({ checks: [{ name: 'loudness', status: 'PASS' }] }));
  fs.writeFileSync(path.join(outDir, 'master.attestation.json'), JSON.stringify({ verdict: 'pass', layers: [] }));
  return outDir;
}

test('plugin manifest points to real commands, skill, hooks and MCP config', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, '.zcode-plugin/plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'cvs-verifiable-video');
  assert.equal(manifest.version, JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  for (const key of ['commands', 'skills', 'hooks', 'mcpServers']) assert.ok(manifest[key], `${key} missing`);
  assert.ok(fs.existsSync(path.join(ROOT, manifest.commands)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.skills)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.hooks)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.mcpServers)));
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, manifest.hooks), 'utf8'));
  for (const event of ['PreToolUse', 'PostToolUse', 'Stop']) assert.ok(Array.isArray(hooks[event]), `${event} hook missing`);
  for (const command of ['cvs-build.md', 'cvs-review.md', 'cvs-attest.md', 'cvs-studio.md']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'commands', command)), command);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'plugin-skills/code-video-showcase/SKILL.md')));
  const marketplace = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.equal(marketplace.plugins[0].name, manifest.name);
  assert.equal(marketplace.plugins[0].source, './');
});

test('MCP config uses plugin root and opts into the full 31-tool surface', () => {
  const mcp = JSON.parse(fs.readFileSync(path.join(ROOT, '.mcp.json'), 'utf8'));
  const server = mcp.mcpServers.cvs;
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['${CLAUDE_PLUGIN_ROOT}/mcp/server.mjs']);
  assert.equal(server.env.CVS_ENABLE_BROWSER_TOOLS, '1');
});

test('PreToolUse denies ship without QA and attestation evidence', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-plugin-pre-'));
  try {
    const output = runHook('PreToolUse', {
      session_id: 'pre-1',
      cwd: root,
      tool_name: 'Bash',
      tool_input: { command: 'node bin/cvs.mjs ship spec.json --root .' },
    }, root);
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /QA|attestation/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PreToolUse allows check-only and valid fresh evidence', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-plugin-allow-'));
  try {
    assert.equal(runHook('PreToolUse', { session_id: 'pre-2', cwd: root, tool_name: 'Bash', tool_input: { command: 'cvs ship --check' } }, root), null);
    makeEvidence(root);
    assert.equal(runHook('PreToolUse', { session_id: 'pre-3', cwd: root, tool_name: 'Bash', tool_input: { command: 'cvs deliver' } }, root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PostToolUse records build and Stop blocks until QA and attest are fresh', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-plugin-stop-'));
  try {
    const build = runHook('PostToolUse', {
      session_id: 'stop-1', cwd: root, tool_name: 'Bash',
      tool_input: { command: 'node bin/cvs.mjs build spec.json --strict' },
      tool_response: { ok: true },
    }, root);
    assert.match(build.hookSpecificOutput.additionalContext, /cvs qa/);
    const blocked = runHook('Stop', { session_id: 'stop-1', cwd: root }, root);
    assert.equal(blocked.decision, 'block');
    runHook('PostToolUse', { session_id: 'stop-1', cwd: root, tool_name: 'Bash', tool_input: { command: 'cvs qa out/master.mp4 --plan out/plan.json' }, tool_response: { ok: true } }, root);
    runHook('PostToolUse', { session_id: 'stop-1', cwd: root, tool_name: 'Bash', tool_input: { command: 'cvs attest out/master.mp4 --verify out/master.attestation.json' }, tool_response: { ok: true } }, root);
    assert.equal(runHook('Stop', { session_id: 'stop-1', cwd: root }, root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('npm package includes the plugin layer and excludes hook runtime state', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const entry of ['.zcode-plugin', '.claude-plugin', '.mcp.json', 'commands', 'hooks', 'plugin-skills']) {
    assert.ok(pkg.files.includes(entry), `${entry} missing from package files`);
  }
  assert.equal(pkg.files.includes('.cvs'), false);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(error?.stack || error);
  }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
