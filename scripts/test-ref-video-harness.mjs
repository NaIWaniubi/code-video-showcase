#!/usr/bin/env node
/** Guard the ref-video test harness against early summaries and weak assertions. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(ROOT, 'scripts', 'test-ref-video.mjs'), 'utf8');
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (error) { failed++; console.error(`✗ ${name}\n  ${error.stack || error}`); process.exitCode = 1; }
}

test('summary is emitted only after every ref-video case is registered', () => {
  const registrations = [...src.matchAll(/^test\(/gm)].map((m) => m.index);
  assert.ok(registrations.length >= 8, `expected at least 8 cases, found ${registrations.length}`);
  const summary = src.lastIndexOf('checks passed');
  assert.ok(summary > registrations.at(-1), 'summary must follow the final test registration');
});

test('emit-spec lint assertion is strict and not self-comparing', () => {
  assert.doesNotMatch(src, /10\s*===\s*undefined/);
  assert.match(src, /assert\.equal\((?:l|lint)\.status,\s*0/);
  assert.doesNotMatch(src, /l\.status\s*===\s*0\s*\|\|\s*l\.status\s*===\s*10/);
});

test('missing FFmpeg is an explicit integration failure, not an all-green skip', () => {
  const r = spawnSync(process.execPath, ['scripts/test-ref-video.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, FFMPEG: '__cvs_intentionally_missing_ffmpeg__' },
  });
  assert.equal(r.error, undefined, String(r.error || ''));
  assert.notEqual(r.status, 0, `missing FFmpeg must fail:\n${r.stdout}\n${r.stderr}`);
  assert.match(`${r.stdout}\n${r.stderr}`, /FFmpeg|ffmpeg/);
  assert.match(`${r.stdout}\n${r.stderr}`, /failed/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
