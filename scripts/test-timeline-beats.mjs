#!/usr/bin/env node
/** V3 timeline beat-grid regressions (shared resolver; plan.mjs wiring is integrator-owned). */
import assert from 'node:assert/strict';
import { buildPlan, resolveBeatGrid } from '../templates/timeline-core.mjs';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (error) { failed++; console.error(`✗ ${name}\n  ${error.stack || error.message}`); process.exitCode = 1; }
}

const beats = {
  bpm: 120, offset: 0.1, subdiv: 4, confidence: 0.8,
  analyzerVersion: 'test-1', sourceSha256: 'a'.repeat(64),
  beats: [0.1, 0.6, 1.1, 1.6, 2.1, 2.6],
};

function timeline(extra = {}) {
  return {
    version: 1,
    meta: { bpm: 90, fps: 30, specMode: true, outDir: 'out' },
    audio: { bpm: 90, beats, ...extra },
    structure: { opening: 1, round: 2, card: 0.5, ending: 1, moreCard: 0.5, flash: { count: 0, each: 0.5 } },
    opening: { page: 'segments/00-opening.html' },
    rounds: [{ id: 'r01', name: 'Flat', card: { page: 'segments/big-card.html' }, style: { page: 'recipe-flat.html' } }],
    moreCard: { page: 'segments/big-card.html' },
    ending: { page: 'segments/99-ending.html' },
  };
}

test('resolver parses bpm/offset/subdiv/beats and binding hash', () => {
  const grid = resolveBeatGrid(timeline());
  assert.equal(grid.bpm, 120);
  assert.equal(grid.offset, 0.1);
  assert.equal(grid.subdiv, 4);
  assert.equal(grid.sourceSha256, 'a'.repeat(64));
  assert.deepEqual(grid.beats, beats.beats);
  assert.equal(grid.source, 'audio.beats');
});

test('resolver rejects bad hash, low confidence, negative offset and unsorted beats', () => {
  assert.throws(() => resolveBeatGrid(timeline({ beats: { ...beats, sourceSha256: 'bad' } })), /sourceSha256/i);
  assert.throws(() => resolveBeatGrid(timeline({ beats: { ...beats, confidence: 0.01 } })), /confidence/i);
  assert.throws(() => resolveBeatGrid(timeline({ beats: { ...beats, offset: -0.1 } })), /offset/i);
  assert.throws(() => resolveBeatGrid(timeline({ beats: { ...beats, beats: [0.1, 0.6, 0.55] } })), /beats/i);
});

test('resolver can compare an externally computed source hash', () => {
  assert.throws(() => resolveBeatGrid(timeline(), { expectedSourceSha256: 'b'.repeat(64) }), /sourceSha256|mismatch/i);
  assert.equal(resolveBeatGrid(timeline(), { expectedSourceSha256: 'a'.repeat(64) }).bpm, 120);
});

test('buildPlan uses analyzed beats for card/style cue times and exposes grid metadata', () => {
  const plan = buildPlan(timeline(), { root: '.' });
  assert.equal(plan.audio.bpm, 120);
  assert.equal(plan.audio.offset, 0.1);
  assert.equal(plan.audio.subdiv, 4);
  assert.equal(plan.audio.sourceSha256, 'a'.repeat(64));
  const card = plan.audio.cues.find((cue) => cue.kind === 'card-keyword');
  const style = plan.audio.cues.find((cue) => cue.kind === 'style-beat2');
  assert.equal(card.t, 1.1);
  assert.equal(style.t, 1.6);
});

test('buildPlan honors an integrator-supplied expected source hash', () => {
  const spec = timeline();
  spec.meta.expectedBeatSourceSha256 = 'b'.repeat(64);
  assert.throws(() => buildPlan(spec, { root: '.' }), /sourceSha256|mismatch/i);
});

test('legacy timeline without audio.beats keeps the old audio shape', () => {
  const spec = timeline();
  delete spec.audio;
  const plan = buildPlan(spec, { root: '.' });
  assert.deepEqual(Object.keys(plan.audio).sort(), ['bar', 'beat', 'bpm', 'cues', 'subdiv']);
  assert.equal(plan.audio.bpm, 90);
  assert.equal(plan.audio.subdiv, 2);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
