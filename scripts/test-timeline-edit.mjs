import test from 'node:test';
import assert from 'node:assert/strict';
import { specToRows, applyRowEdit, validateRows, specTotals } from '../app/script/model.mjs';
import { specToTimelineRows, applyTimelineEdit, timelineDirtySegments, timelineCues, describeTimelineEdit, unsupportedEdits } from '../app/timeline/model.mjs';
import { buildPlanFromSpec } from '../templates/plan.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const fixture = () => ({
  version: 1,
  meta: { name: 'timeline test', brand: '测试品牌' },
  format: { width: 1920, height: 1080, fps: 30, aspect: '16:9', duration: null },
  look: { theme: 'coral-noir', style: 'flat' },
  audio: { mood: 'upbeat', bpm: 120 },
  structure: { opening: 2, round: 4, card: 1, moreCard: 1, flash: { count: 2, each: 0.5 }, ending: 2 },
  opening: { name: 'opening', page: 'segments/00-opening.html' },
  rounds: [
    { id: 'r01', name: 'one', card: { first: '第一', keyword: '镜头' }, style: { page: 'segments/01.html' } },
    { id: 'r02', name: 'two', card: { first: '第二', keyword: '镜头' }, style: { page: 'segments/02.html' } },
  ],
  moreCard: { first: '还有', keyword: '更多' },
  flash: { page: 'segments/flash.html' },
  ending: { name: 'ending', page: 'segments/99-ending.html' },
  render: { transition: 'fade', transitionDuration: 0.25 },
});

test('timeline rows match compiler row ids and stay contiguous', () => {
  const spec = fixture();
  const rows = specToTimelineRows(spec);
  assert.deepEqual(rows.map((r) => r.id), specToRows(spec).map((r) => r.id));
  assert.equal(rows[0].startFrame, 0);
  for (let i = 1; i < rows.length; i++) assert.equal(rows[i].startFrame, rows[i - 1].endFrame);
  assert.equal(rows.at(-1).endFrame, specTotals(spec).frames);
});

test('legal class duration updates total duration, cues and spec format', () => {
  const before = fixture();
  const after = applyTimelineEdit(before, { type: 'setDuration', target: 'opening', duration: 3 });
  assert.equal(after.structure.opening, 3);
  assert.equal(after.format.duration, specTotals(after).duration);
  assert.equal(specToTimelineRows(after).find((r) => r.id === '00-opening').frames, 90);
  assert.equal(timelineCues(after).length, specToTimelineRows(after).length);
  assert.equal(before.structure.opening, 2, 'input is immutable');
});

test('move round changes order without losing round data', () => {
  const after = applyTimelineEdit(fixture(), { type: 'moveRound', roundId: 'r02', toIndex: 0 });
  assert.deepEqual(after.rounds.map((r) => r.id), ['r02', 'r01']);
  assert.equal(after.rounds[0].card.first, '第二');
  assert.equal(specToTimelineRows(after).find((r) => r.id === 'r02-card').startFrame, 60);
});

test('delete round rejects last round and recalculates totals and cues', () => {
  const before = fixture();
  const after = applyTimelineEdit(before, { type: 'deleteRound', roundId: 'r01' });
  assert.deepEqual(after.rounds.map((r) => r.id), ['r02']);
  assert.equal(after.format.duration, specTotals(after).duration);
  assert.ok(timelineCues(after).every((cue) => cue.text !== '第一'));
  assert.throws(() => applyTimelineEdit(after, { type: 'deleteRound', roundId: 'r02' }), /最后|至少|last/i);
});

test('transition edit uses the existing global render contract', () => {
  const after = applyTimelineEdit(fixture(), { type: 'setTransition', transition: 'none' });
  assert.equal(after.render.transition, 'none');
  assert.throws(() => applyTimelineEdit(fixture(), { type: 'setTransition', transition: 'invented' }), /转场|transition/i);
  assert.throws(() => applyTimelineEdit(fixture(), { type: 'setTransition', transition: 'fade', duration: 2.1 }), /转场时长/);
});

test('unsupported per-segment edits are rejected, never silently globalized', () => {
  assert.equal(unsupportedEdits.length >= 2, true);
  assert.throws(() => applyTimelineEdit(fixture(), { type: 'setSegmentDuration', segmentId: 'r01-card', duration: 9 }), /逐段|compiler|暂不支持/i);
  assert.throws(() => applyTimelineEdit(fixture(), { type: 'setSegmentTransition', segmentId: 'r01-card', transition: 'fade' }), /逐段|compiler|暂不支持/i);
  assert.throws(() => applyTimelineEdit(fixture(), { type: 'setDuration', target: 'opening', duration: -1 }), /时长|duration/i);
  assert.throws(() => applyTimelineEdit(fixture(), { type: 'setDuration', target: 'opening', duration: Number.NaN }), /时长|duration/i);
});

test('dirty prediction marks changed and shifted segments only', () => {
  const before = fixture();
  const after = applyTimelineEdit(before, { type: 'moveRound', roundId: 'r02', toIndex: 0 });
  const dirty = timelineDirtySegments(before, after);
  assert.deepEqual(dirty.dirty, ['r02-card', 'r02-style', 'r01-card', 'r01-style']);
  assert.deepEqual(dirty.cached, ['00-opening', '99-more', 'f01', 'f02', '99-ending']);
  assert.equal(dirty.cacheHit, true);
});

test('copy edit dirties one segment while global transition dirties all', () => {
  const before = fixture();
  const copy = applyRowEdit(before, 'r01-card', 'first', '新文案');
  assert.deepEqual(timelineDirtySegments(before, copy).dirty, ['r01-card']);
  const transition = applyTimelineEdit(before, { type: 'setTransition', transition: 'wipeleft' });
  assert.equal(timelineDirtySegments(before, transition).dirty.length, specToTimelineRows(before).length);
});

test('dirty prediction agrees with real compiler segmentHash inputs', () => {
  const before = JSON.parse(readFileSync(new URL('../fixtures/mini-41s/spec.json', import.meta.url), 'utf8'));
  before.render = { ...(before.render || {}), transition: 'fade', transitionDuration: 0.25 };
  const edits = [
    applyRowEdit(before, 'r01-card', 'first', '新文案'),
    applyTimelineEdit(before, { type: 'moveRound', roundId: 'r02', toIndex: 0 }),
    applyTimelineEdit(before, { type: 'setTransition', transition: 'wipeleft' }),
  ];
  for (const after of edits) {
    // Use an asset-free root so concurrent template edits cannot change pageHash between the two observations.
    const root = fileURLToPath(new URL('./', import.meta.url));
    const oldPlan = buildPlanFromSpec(before, { checkPages: false, root }).plan;
    const newPlan = buildPlanFromSpec(after, { checkPages: false, root }).plan;
    const actual = newPlan.segments.filter((segment) => {
      const old = oldPlan.segments.find((item) => item.id === segment.id);
      return !old || old.hash !== segment.hash;
    }).map((segment) => segment.id);
    assert.deepEqual(timelineDirtySegments(before, after).dirty, actual, JSON.stringify(after.render));
  }
});

test('timeline descriptions are readable and illegal edits do not mutate spec', () => {
  const spec = fixture();
  const snapshot = JSON.stringify(spec);
  assert.match(describeTimelineEdit({ type: 'deleteRound', roundId: 'r01' }), /删除/);
  assert.match(describeTimelineEdit({ type: 'setDuration', target: 'opening', duration: 3 }), /开场/);
  assert.equal(JSON.stringify(spec), snapshot);
  assert.equal(validateRows(spec).filter((i) => i.level === 'error').length, 0);
});
