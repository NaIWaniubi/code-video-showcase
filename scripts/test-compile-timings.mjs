#!/usr/bin/env node
/** test-compile-timings.mjs — compile phase timings must be machine-readable. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(ROOT, 'scripts', 'compile.mjs'), 'utf8');
for (const phase of ['spec', 'plan', 'preflight', 'audio', 'render', 'concat', 'delivery', 'qa', 'taste']) {
  assert.ok(src.includes(`markPhase('${phase}')`), `missing markPhase('${phase}')`);
}
assert.ok(src.includes('timings: timingSnapshot()'), 'final JSON must include timings');
assert.match(src, /timings:\s*timingSnapshot\(\),\s*\.\.\.publicExtra/, 'failure JSON must include timings');

const r = spawnSync(process.execPath, [
  'bin/cvs.mjs', 'build', 'fixtures/mini-41s/spec.json', '--root', '.', '--dry-run', '--json',
], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
assert.equal(r.error, undefined, `dry-run spawn error: ${r.error}`);
assert.equal(r.status, 0, r.stderr || r.stdout);
const doc = JSON.parse(r.stdout);
assert.equal(doc.ok, true);
assert.equal(doc.phase, 'dry-run');
assert.ok(doc.timings && typeof doc.timings === 'object', 'timings object missing');
for (const key of ['spec', 'plan', 'total']) {
  assert.ok(Number.isFinite(doc.timings[key]) && doc.timings[key] >= 0, `invalid timings.${key}: ${doc.timings[key]}`);
}
assert.ok(doc.timings.total >= doc.timings.spec + doc.timings.plan, 'total must be >= spec + plan');
console.log('✓ compile timings: dry-run JSON + all phase boundaries');
