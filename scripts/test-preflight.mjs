#!/usr/bin/env node
/**
 * test-preflight.mjs — S1-1/S1-2 lightweight regressions for the render safety gate.
 * No browser, FFmpeg, render, or repository-wide test runner is used.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_THRESHOLDS,
  parseByteSize,
  resolveThresholds,
  evaluateDisk,
  evaluateMemory,
  collectPreflight,
  collectPreflightMany,
  formatPreflightFailure,
} from './lib/preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const GiB = 1024 ** 3;

const thresholds = (overrides = {}) => ({
  diskMinBytes: 2 * GiB,
  diskMinPercent: 5,
  memoryMinBytes: GiB,
  ...overrides,
});

const diskStats = (freeBytes, totalBytes) => ({
  bsize: 4096,
  bavail: Math.floor(freeBytes / 4096),
  blocks: Math.floor(totalBytes / 4096),
});

test('defaults are conservative and frozen', () => {
  assert.equal(DEFAULT_THRESHOLDS.diskMinBytes, 2 * GiB);
  assert.equal(DEFAULT_THRESHOLDS.diskMinPercent, 5);
  assert.equal(DEFAULT_THRESHOLDS.memoryMinBytes, GiB);
  assert.ok(Object.isFrozen(DEFAULT_THRESHOLDS));
});

test('parseByteSize accepts binary and decimal suffixes', () => {
  assert.equal(parseByteSize('2GB'), 2 * GiB);
  assert.equal(parseByteSize('512MiB'), 512 * 1024 ** 2);
  assert.equal(parseByteSize('1.5 TB'), 1.5 * 1024 ** 4);
  assert.equal(parseByteSize('4096'), 4096);
  assert.throws(() => parseByteSize('-1GB'), /non-negative|invalid/i);
  assert.throws(() => parseByteSize('lots'), /invalid/i);
});

test('environment variables override defaults without mutation', () => {
  const env = {
    CVS_PREFLIGHT_DISK_MIN_BYTES: '3GB',
    CVS_PREFLIGHT_DISK_MIN_PERCENT: '7.5',
    CVS_PREFLIGHT_MEM_MIN_BYTES: '512MiB',
  };
  const resolved = resolveThresholds(env);
  assert.deepEqual(resolved, {
    diskMinBytes: 3 * GiB,
    diskMinPercent: 7.5,
    memoryMinBytes: 512 * 1024 ** 2,
  });
  assert.ok(Object.isFrozen(resolved));
  assert.equal(DEFAULT_THRESHOLDS.diskMinBytes, 2 * GiB);
  assert.throws(() => resolveThresholds({ CVS_PREFLIGHT_DISK_MIN_PERCENT: '101' }), /percent/i);
});

test('disk passes when both absolute and percentage thresholds are met', () => {
  const check = evaluateDisk({
    freeBytes: 10 * GiB,
    totalBytes: 100 * GiB,
    requiredBytes: 2 * GiB,
    requiredPercent: 5,
    path: '/out',
  });
  assert.equal(check.kind, 'disk');
  assert.equal(check.ok, true);
  assert.equal(check.requiredBytes, 5 * GiB);
  assert.equal(check.freePercent, 10);
  assert.match(check.message, /disk ok/i);
});

test('disk fails closed below the absolute threshold', () => {
  const check = evaluateDisk({
    freeBytes: GiB,
    totalBytes: 100 * GiB,
    requiredBytes: 2 * GiB,
    requiredPercent: 5,
    path: '/out',
  });
  assert.equal(check.ok, false);
  assert.equal(check.requiredBytes, 5 * GiB);
  assert.match(check.message, /disk insufficient/i);
});

test('disk percentage threshold can be stricter than the absolute threshold', () => {
  const check = evaluateDisk({
    freeBytes: 3 * GiB,
    totalBytes: 100 * GiB,
    requiredBytes: GiB,
    requiredPercent: 5,
    path: '/out',
  });
  assert.equal(check.requiredBytes, 5 * GiB);
  assert.equal(check.ok, false);
});

test('memory passes at the minimum and fails below it', () => {
  const pass = evaluateMemory({ freeBytes: GiB, totalBytes: 8 * GiB, requiredBytes: GiB });
  const fail = evaluateMemory({ freeBytes: GiB - 1, totalBytes: 8 * GiB, requiredBytes: GiB });
  assert.equal(pass.kind, 'memory');
  assert.equal(pass.ok, true);
  assert.equal(pass.path, null);
  assert.equal(pass.requiredPercent, 0);
  assert.equal(fail.ok, false);
  assert.match(fail.message, /memory insufficient/i);
});

test('collector probes the nearest existing ancestor and returns the documented shape', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-preflight-'));
  try {
    const outputPath = path.join(tmp, 'not-created', 'nested', 'out');
    let probed = null;
    const result = collectPreflight({
      outputPath,
      env: {},
      thresholds: thresholds(),
      statfs: (p) => { probed = p; return diskStats(20 * GiB, 100 * GiB); },
      memory: { freemem: () => 4 * GiB, totalmem: () => 16 * GiB },
    });
    assert.equal(probed, tmp);
    assert.equal(result.ok, true);
    assert.equal(result.checks.length, 2);
    assert.deepEqual(result.checks.map((c) => c.kind), ['disk', 'memory']);
    assert.equal(result.checks[0].path, outputPath);
    assert.equal(result.checks[0].freeBytes, 20 * GiB);
    assert.equal(result.checks[0].totalBytes, 100 * GiB);
    assert.equal(result.checks[1].freeBytes, 4 * GiB);
    assert.match(result.summary, /preflight ok/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('collector honors environment overrides and reports memory failure', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-preflight-'));
  try {
    const result = collectPreflight({
      outputPath: tmp,
      env: { CVS_PREFLIGHT_MEM_MIN_BYTES: '999GB' },
      statfs: () => diskStats(50 * GiB, 100 * GiB),
      memory: { freemem: () => 2 * GiB, totalmem: () => 16 * GiB },
    });
    assert.equal(result.ok, false);
    assert.equal(result.checks[0].ok, true);
    assert.equal(result.checks[1].ok, false);
    assert.match(result.summary, /preflight failed/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('preflight results are deeply immutable', () => {
  const result = collectPreflight({
    outputPath: process.cwd(),
    env: {},
    thresholds: thresholds(),
    statfs: () => diskStats(50 * GiB, 100 * GiB),
    memory: { freemem: () => 4 * GiB, totalmem: () => 16 * GiB },
  });
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.checks));
  assert.ok(Object.isFrozen(result.checks[0]));
  assert.throws(() => { result.checks[0].ok = false; }, TypeError);
  assert.throws(() => { result.checks.push({}); }, TypeError);
});

test('collector rejects control characters in untrusted paths', () => {
  assert.throws(() => collectPreflight({
    outputPath: 'bad\0path',
    env: {},
    thresholds: thresholds(),
    statfs: () => diskStats(50 * GiB, 100 * GiB),
    memory: { freemem: () => 4 * GiB, totalmem: () => 16 * GiB },
  }), /control|invalid/i);
});

test('failure formatter gives cvs gc and process-specific next steps', () => {
  const result = collectPreflight({
    outputPath: process.cwd(),
    env: {},
    thresholds: thresholds(),
    statfs: () => diskStats(GiB, 100 * GiB),
    memory: { freemem: () => 512 * 1024 ** 2, totalmem: () => 16 * GiB },
  });
  const message = formatPreflightFailure(result);
  assert.match(message, /cvs gc/);
  assert.match(message, /close Chrome\/FFmpeg/i);
  assert.match(message, /--concurrency/);
  assert.match(message, /disk insufficient/i);
  assert.match(message, /memory insufficient/i);
});

test('collectPreflightMany merges every output volume and fails if any path fails', () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-preflight-a-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-preflight-b-'));
  try {
    const result = collectPreflightMany([a, b, a], {
      thresholds: thresholds(),
      statfs: (p) => diskStats(p === a ? 20 * GiB : GiB, 100 * GiB),
      memory: { freemem: () => 4 * GiB, totalmem: () => 16 * GiB },
    });
    assert.equal(result.ok, false);
    assert.equal(result.checks.length, 4);
    assert.deepEqual(result.checks.map((c) => c.kind), ['disk', 'memory', 'disk', 'memory']);
    assert.equal(result.checks[2].ok, false);
    assert.match(result.summary, /preflight failed: disk/);
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});

test('compile dry-run failures do not write error.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-dryrun-'));
  try {
    const spec = path.join(tmp, 'bad.spec.json');
    fs.writeFileSync(spec, '{ not json');
    const r = spawnSync(process.execPath, ['scripts/compile.mjs', '--spec', spec, '--root', tmp, '--dry-run', '--json'], {
      cwd: ROOT, encoding: 'utf8', timeout: 30000,
    });
    assert.notEqual(r.status, 0);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'error.json')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('compile is statically wired to fail closed before render spawn', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'compile.mjs'), 'utf8');
  const importAt = src.indexOf("from './lib/preflight.mjs'");
  const callAt = src.indexOf('collectPreflightMany([outDir, master]');
  const gateAt = src.indexOf('if (!preflight.ok)');
  const failAt = src.indexOf("fail('env', 'E_ENV'", gateAt);
  const renderAt = src.indexOf('const r = spawnSync(process.execPath, renderArgs');
  assert.ok(importAt >= 0, 'compile must import preflight');
  assert.ok(callAt > importAt, 'compile must preflight outDir and master');
  assert.ok(gateAt > callAt, 'compile must branch on preflight.ok');
  assert.ok(failAt > gateAt, 'compile must fail with E_ENV when preflight fails');
  assert.ok(renderAt > failAt, 'preflight must run before render spawn');
  assert.match(src.slice(gateAt, renderAt), /formatPreflightFailure/);
});

test('doctor --preflight-only is lightweight, machine-readable, and fails closed', () => {
  const env = {
    ...process.env,
    CVS_PREFLIGHT_DISK_MIN_BYTES: '0',
    CVS_PREFLIGHT_DISK_MIN_PERCENT: '0',
    CVS_PREFLIGHT_MEM_MIN_BYTES: '0',
  };
  const pass = spawnSync(process.execPath, ['scripts/doctor.mjs', '--preflight-only', '--json'], {
    cwd: ROOT, env, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(pass.error, undefined, `preflight-only spawn error: ${pass.error}`);
  assert.equal(pass.status, 0, pass.stderr || pass.stdout);
  const passDoc = JSON.parse(pass.stdout);
  assert.equal(passDoc.preflightOnly, true);
  assert.equal(passDoc.rows.length, 2);
  assert.ok(passDoc.rows.every((r) => r.group === 'preflight'));
  assert.equal(passDoc.failed, 0);

  const fail = spawnSync(process.execPath, ['scripts/doctor.mjs', '--preflight-only', '--json'], {
    cwd: ROOT,
    env: { ...env, CVS_PREFLIGHT_MEM_MIN_BYTES: '999TB' },
    encoding: 'utf8', timeout: 30000,
  });
  assert.equal(fail.error, undefined, `preflight-only spawn error: ${fail.error}`);
  assert.equal(fail.status, 1, fail.stderr || fail.stdout);
  const failDoc = JSON.parse(fail.stdout);
  assert.equal(failDoc.ok, false);
  assert.equal(failDoc.failed, 1);
  assert.match(failDoc.rows[1].detail, /memory insufficient/i);
});

test('doctor preflight-only does not statically load browser or font hashing modules', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'doctor.mjs'), 'utf8');
  assert.doesNotMatch(src, /^import\s+\{[^}]*browserCandidates[^}]*\}\s+from\s+['"]\.\.\/templates\/cdp\.mjs['"]/m);
  assert.doesNotMatch(src, /^import\s+\{[^}]*fontSetIdentity[^}]*\}\s+from\s+['"]\.\/lib\/font-identity\.mjs['"]/m);
  assert.match(src, /await import\(['"]\.\.\/templates\/cdp\.mjs['"]\)/);
  assert.match(src, /await import\(['"]\.\/lib\/font-identity\.mjs['"]\)/);
});

test('doctor keeps legacy probes and exposes preflight in rows and JSON', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'doctor.mjs'), 'utf8');
  assert.match(src, /from '\.\/lib\/preflight\.mjs'/);
  assert.match(src, /collectPreflight\(\{/);
  assert.match(src, /add\('preflight'/);
  assert.match(src, /add\('disk', 'free space'/);
  const jsonAt = src.indexOf('if (json)');
  assert.ok(jsonAt >= 0);
  assert.match(src.slice(jsonAt), /preflight/);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL ${name}`);
    console.error(`       ${error.stack || error}`);
  }
}
const passed = tests.length - failed;
console.log(`\nRan ${tests.length} tests — ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
console.log('[test-preflight] all green');
