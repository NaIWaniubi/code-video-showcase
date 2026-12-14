#!/usr/bin/env node
/** V3 beat-analysis regressions: octave, subdivision, confidence, bounded FFT tempo. */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

const mod = await import('./beat.mjs');
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (error) { failed++; console.error(`✗ ${name}\n  ${error.stack || error.message}`); process.exitCode = 1; }
}

function clickTrack({ seconds = 12, sr = 22050, bpm = 120, accentEvery = 4, offbeat = 0 } = {}) {
  const n = Math.round(seconds * sr);
  const x = new Float32Array(n);
  const beat = 60 / bpm;
  for (let t = 0, index = 0; t < seconds; t += beat / 2, index++) {
    const start = Math.round(t * sr);
    const length = Math.min(Math.round(0.02 * sr), n - start);
    const onBeat = index % 2 === 0;
    const beatIndex = index / 2;
    const amp = onBeat ? (beatIndex % accentEvery === 0 ? 0.95 : 0.42) : offbeat;
    for (let i = 0; i < length; i++) x[start + i] = amp * (1 - i / length);
  }
  return x;
}

function halfTimeTrack({ seconds = 12, sr = 22050 } = {}) {
  const n = Math.round(seconds * sr);
  const x = new Float32Array(n);
  for (let t = 0, index = 0; t < seconds; t += 1, index++) {
    const start = Math.round(t * sr);
    const length = Math.min(Math.round(0.02 * sr), n - start);
    const amp = index % 4 === 0 ? 0.95 : 0.42;
    for (let i = 0; i < length; i++) x[start + i] = amp * (1 - i / length);
  }
  return x;
}

test('120 BPM click track is not reported as half-time', () => {
  const result = mod.analyze(clickTrack(), 22050, 128);
  assert.ok(Math.abs(result.bpm - 120) <= 2, `bpm=${result.bpm}`);
  assert.ok(Math.abs(result.rawBpm - 120) <= 2, `raw=${result.rawBpm}`);
  assert.equal(result.status, 'ok');
  assert.ok(result.confidence >= 0.12, `confidence=${result.confidence}`);
});

test('expected BPM plus accent/front-back evidence folds 60 BPM raw to 120', () => {
  const result = mod.analyze(halfTimeTrack(), 22050, 128, { expectedBpm: 120 });
  assert.ok(result.rawBpm < 90, `raw should expose half-time candidate, got ${result.rawBpm}`);
  assert.ok(Math.abs(result.bpm - 120) <= 2, `folded=${result.bpm}`);
  assert.equal(result.foldedBpm, result.bpm);
  assert.ok(Array.isArray(result.octaveCandidates) && result.octaveCandidates.length >= 2);
});

test('subdivision uses onset coverage with a coarse-grid penalty', () => {
  const result = mod.analyze(clickTrack({ offbeat: 0.65 }), 22050, 128, { expectedBpm: 120 });
  assert.equal(result.bpm, result.foldedBpm);
  assert.equal(result.subdiv, 2, `subdiv=${result.subdiv}`);
  assert.ok(result.subdivisionCandidates.some((row) => row.subdiv === 2 && row.penalty > 0));
});

test('silence is explicit no-analysis with zero confidence', () => {
  const result = mod.analyze(new Float32Array(22050 * 3), 22050, 128);
  assert.equal(result.bpm, null);
  assert.equal(result.status, 'no-analysis');
  assert.equal(result.confidence, 0);
  assert.deepEqual(result.beats, []);
});

test('analysis rejects audio beyond the configured maximum duration', () => {
  assert.throws(() => mod.analyze(new Float32Array(22050 * 11), 22050, 128, { maxDuration: 10 }), /maximum duration|max-duration/i);
});

test('five-minute envelope tempo analysis stays bounded', () => {
  const samples = clickTrack({ seconds: 300, offbeat: 0.15 });
  const started = performance.now();
  const result = mod.analyze(samples, 22050, 128, { expectedBpm: 120, timeoutMs: 15000 });
  const elapsed = performance.now() - started;
  assert.ok(Math.abs(result.bpm - 120) <= 2, `bpm=${result.bpm}`);
  assert.ok(elapsed < 15000, `elapsed=${elapsed.toFixed(0)}ms`);
  console.log(`  five-minute analysis ${elapsed.toFixed(0)}ms`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
