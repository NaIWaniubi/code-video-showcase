#!/usr/bin/env node
/** Regression tests for suite discovery, layering, budgets, and aggregate truthfulness. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  UNIT_SUITES,
  INTEGRATION_SUITES,
  BROWSER_SUITES,
  SUITE_LAYERS,
  LAYER_TIMEOUTS,
  discoverSuites,
  validateSuiteManifest,
  selectSuites,
  effectiveTimeout,
  buildReport,
} from './test-all.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (error) { failed++; console.error(`✗ ${name}\n  ${error.stack || error}`); process.exitCode = 1; }
}

const all = [...UNIT_SUITES, ...INTEGRATION_SUITES, ...BROWSER_SUITES];

test('package exposes unit/integration entry points and test-all aggregates both', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['test:unit'], 'node scripts/test-all.mjs --layer unit');
  assert.equal(pkg.scripts['test:integration'], 'node scripts/test-all.mjs --layer integration');
  assert.equal(pkg.scripts['test:all'], 'node scripts/test-all.mjs');
});

test('filesystem discovery and explicit classification are complete and disjoint', () => {
  const discovered = discoverSuites();
  assert.ok(discovered.includes('scripts/test-motion-premium.mjs'));
  assert.ok(discovered.includes('scripts/test-ui-design-system.mjs'));
  assert.ok(discovered.includes('scripts/test-weak-recipes.mjs'));
  assert.equal(new Set(all).size, all.length, 'a suite must not be registered twice');
  assert.equal(new Set([...UNIT_SUITES, ...INTEGRATION_SUITES]).size, UNIT_SUITES.length + INTEGRATION_SUITES.length);
  for (const suite of all) assert.ok(SUITE_LAYERS.has(suite), `missing layer metadata: ${suite}`);
  assert.deepEqual(validateSuiteManifest(), []);
});

test('manifest validation fails closed when a discovered suite is omitted', () => {
  const discovered = discoverSuites();
  const registered = all.filter((suite) => suite !== 'scripts/test-motion-premium.mjs');
  const issues = validateSuiteManifest({ registered, discovered });
  assert.ok(issues.some((issue) => /test-motion-premium\.mjs/.test(issue)), issues.join('\n'));
});

test('heavy suites are integration-only and browser suites never enter unit', () => {
  for (const heavy of [
    'scripts/test-ref-video.mjs',
    'scripts/test-attest.mjs',
    'scripts/test-catalog.mjs',
    'scripts/test-video-assets.mjs',
    'scripts/test-cache-identity.mjs',
    'scripts/test-compiler-contract.mjs',
    'scripts/test-trust-fixes.mjs',
  ]) {
    assert.ok(INTEGRATION_SUITES.includes(heavy), `${heavy} must be integration`);
    assert.ok(!UNIT_SUITES.includes(heavy), `${heavy} must not be unit`);
  }
  for (const browser of BROWSER_SUITES) assert.ok(!UNIT_SUITES.includes(browser), `${browser} must not be unit`);
  assert.ok(BROWSER_SUITES.includes('scripts/test-ui-design-system.mjs'));
  assert.ok(BROWSER_SUITES.includes('scripts/test-weak-recipes.mjs'));
});

test('layer selection and 600–900s integration budgets are explicit', () => {
  assert.deepEqual(selectSuites({ layer: 'unit' }), UNIT_SUITES);
  assert.deepEqual(selectSuites({ layer: 'integration' }), [...INTEGRATION_SUITES, ...BROWSER_SUITES]);
  assert.deepEqual(selectSuites({}), [...UNIT_SUITES, ...INTEGRATION_SUITES, ...BROWSER_SUITES]);
  assert.equal(LAYER_TIMEOUTS.unit, 300000);
  assert.equal(LAYER_TIMEOUTS.integration, 900000);
  for (const suite of [...INTEGRATION_SUITES, ...BROWSER_SUITES]) {
    const timeout = effectiveTimeout(suite, {});
    assert.ok(timeout >= 600000 && timeout <= 900000, `${suite} timeout ${timeout} outside 600–900s`);
  }
});

test('--browser keeps legacy semantics: unit plus BROWSER_SUITES only', () => {
  assert.deepEqual(selectSuites({ browser: true }), [...UNIT_SUITES, ...BROWSER_SUITES]);
  assert.deepEqual(selectSuites({ layer: 'unit', browser: true }), [...UNIT_SUITES, ...BROWSER_SUITES]);
  const integration = selectSuites({ layer: 'integration', browser: true });
  assert.equal(new Set(integration).size, integration.length, 'browser append must be de-duplicated');
  assert.ok(integration.includes('scripts/test-ref-video.mjs'));
  assert.ok(integration.includes('scripts/test-style-pages-render.mjs'));
});

test('invalid --layer fails fast instead of silently running everything', () => {
  const r = spawnSync(process.execPath, ['scripts/test-all.mjs', '--layer', 'bogus', '--list'], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r.error, undefined, String(r.error || ''));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /invalid --layer/i);
});

test('--browser CLI lists unit and browser suites without heavy integration suites', () => {
  const r = spawnSync(process.execPath, ['scripts/test-all.mjs', '--browser', '--list'], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r.error, undefined, String(r.error || ''));
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /scripts\/test-core\.mjs/);
  assert.match(r.stdout, /scripts\/test-style-pages-render\.mjs/);
  assert.doesNotMatch(r.stdout, /scripts\/test-ref-video\.mjs/);
});

test('aggregate report keeps unknown passed counts separate instead of treating null as zero', () => {
  const report = buildReport([
    { suite: 'fake/pass.mjs', layer: 'unit', ok: true, exit: 0, passed: 2, failed: 0, skipped: 0, knownRed: 0, total: 2, durationMs: 1 },
    { suite: 'fake/spawn-error.mjs', layer: 'integration', ok: false, exit: null, passed: null, failed: 1, skipped: 0, failedUnparsed: true, knownRed: 0, total: null, durationMs: 2 },
  ], { startedAt: 0, generatedAt: '2026-12-07T00:00:00.000Z', gitHead: null, browser: false });
  assert.equal(report.ok, false);
  assert.equal(report.passed, null, 'top-level passed must not claim a complete count when one suite is unknown');
  assert.equal(report.knownPassed, 2);
  assert.equal(report.unknownPassed, 1);
  assert.equal(report.countsComplete, false);
  assert.equal(report.failed, 1);
  assert.equal(report.results[1].failedUnparsed, true);
});

test('npm entry point lists unit suites instead of exiting silently', () => {
  const npmCli = process.env.npm_execpath || [
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
  ].find((candidate) => fs.existsSync(candidate));
  assert.ok(npmCli, 'npm CLI not found');
  const r = spawnSync(process.execPath, [npmCli, '--prefix', ROOT, 'run', 'test:unit', '--', '--list'], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r.error, undefined, String(r.error || ''));
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /scripts\/test-core\.mjs/);
  assert.match(r.stdout, /unit\s+\d+ms/);
});

test('real targeted aggregation exits 0 with parsed counts and no failedUnparsed', () => {
  const r = spawnSync(process.execPath, ['scripts/test-all.mjs', '--layer', 'unit', '--only', 'test-summary-parse.mjs', '--json'], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r.error, undefined, String(r.error || ''));
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.suites, 1);
  assert.ok(report.passed >= 20);
  assert.equal(report.failed, 0);
  assert.equal(report.countsComplete, true);
  assert.equal(report.results[0].layer, 'unit');
  assert.equal(report.results[0].failedUnparsed, undefined);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
