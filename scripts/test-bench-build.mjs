#!/usr/bin/env node
/** test-bench-build.mjs — benchmark CLI contract, no rendering. */
import assert from 'node:assert/strict';
import { parseBenchArgs, buildBenchCommand } from './bench-build.mjs';

const defaults = parseBenchArgs([]);
assert.deepEqual(defaults.concurrency, [1, 2, 4]);
assert.equal(defaults.spec, 'fixtures/mini-41s/spec.json');
assert.throws(() => parseBenchArgs(['--concurrency', '0,2']), /1\.\.16/);
assert.throws(() => parseBenchArgs(['--concurrency', 'a,b']), /1\.\.16/);
assert.throws(() => parseBenchArgs(['--timeout', '10']), /1000/);
const command = buildBenchCommand({ spec: 'fixtures/mini-41s/spec.json', root: '/repo', outDir: '/repo/out/bench/c2', concurrency: 2 });
assert.ok(!command.includes('--no-cache'), 'cold must use a fresh outDir but still populate cache for warm');
assert.ok(command.includes('/repo/out/bench/c2'));
console.log('✓ bench-build: argument contract + isolated cold/warm command shape');
