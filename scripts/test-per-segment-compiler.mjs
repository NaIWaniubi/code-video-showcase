#!/usr/bin/env node
/** E1 per-segment compiler contract. Node-only; no browser, ffmpeg, or Python. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeSpec, validateSpec, specDuration } from '../templates/spec.mjs';
import { buildPlanFromSpec, segmentHash } from '../templates/plan.mjs';
import { xfadeFilterGraph, xfadeOffsets } from '../templates/transitions.mjs';
import * as transitionTools from '../templates/transitions.mjs';
import { spawnSync } from 'node:child_process';
import { resolveBash } from './lib/shell.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-e1-per-segment-'));
const OUT_DIR = 'out/e1-contract';
let passed = 0;
let failed = 0;

function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (error) { failed++; console.error(`  FAIL ${name} — ${error.stack || error.message}`); process.exitCode = 1; }
}

// plan.mjs records a toolchain fingerprint. Point its Python probe at Node so
// this suite stays Node-only while still exercising the real plan builder.
process.env.PYTHON = process.execPath;
fs.writeFileSync(path.join(TMP, 'a.html'), '<!doctype html><title>A</title>\n');
fs.writeFileSync(path.join(TMP, 'b.html'), '<!doctype html><title>B</title>\n');

function baseSpec() {
  return {
    specVersion: 1,
    meta: { name: 'e1-contract', title: 'E1 契约', brand: 'TEST', cta: '', locale: 'zh-CN' },
    format: { width: 640, height: 360, fps: 30, aspect: '16:9', duration: 4.4 },
    look: { mode: 'showcase', style: null, theme: 'coral-noir', accentOverride: null, motion: null, filters: [] },
    audio: { mood: 'electronic', bpm: 120, vo: null },
    structure: { opening: 0.6, round: 1.2, card: 0.4, ending: 0.6, moreCard: 0.4, flash: { count: 2, each: 0.2 } },
    opening: { page: 'a.html', name: 'opening' },
    rounds: [
      { id: 'r01', name: 'one', card: { page: 'b.html', layout: 0, first: '一', keyword: '一？' }, style: { page: 'a.html', t0: 0.3, speed: 1.3, copy: { title: '甲' } } },
      { id: 'r02', name: 'two', card: { page: 'b.html', layout: 1, first: '二', keyword: '二？' }, style: { page: 'a.html', t0: 0.2, speed: 1.1, copy: { title: '乙' } } },
    ],
    moreCard: { page: 'b.html', first: '还', keyword: '有？' },
    flash: { page: 'a.html', words: ['闪', '电'] },
    ending: { page: 'a.html', name: 'ending' },
    assets: [], patches: [],
    render: { quality: 'master', preset: 'master', concurrency: 1, outDir: OUT_DIR, transition: 'none' },
  };
}

function build(mutate = () => {}, opts = {}) {
  const raw = baseSpec();
  mutate(raw);
  return buildPlanFromSpec(raw, { root: TMP, outDir: OUT_DIR, checkPages: false, ...opts });
}
function byId(plan) { return new Map(plan.segments.map((segment) => [segment.id, segment])); }
function dirtyIds(before, after) {
  const old = byId(before);
  return after.segments.filter((segment) => old.get(segment.id)?.hash !== segment.hash).map((segment) => segment.id);
}

console.log('[test-per-segment-compiler] E1 contract suite');

test('legacy specs keep the old plan shape and global-transition math', () => {
  const plain = build().plan;
  assert.equal(plain.segments.some((segment) => Object.hasOwn(segment, 'effectiveDuration')), false);
  assert.equal(plain.segments.some((segment) => Object.hasOwn(segment, 'transitionOut')), false);
  assert.equal(plain.stats.frames, 132);
  assert.equal(plain.stats.duration, 4.4);

  const faded = build((spec) => {
    spec.render.transition = 'fade';
    spec.render.transitionDuration = 0.1;
  }).plan;
  assert.equal(faded.stats.frames, plain.stats.frames - (plain.segments.length - 1) * 3);
  for (let i = 0; i < plain.segments.length; i++) {
    assert.equal(faded.segments[i].startFrame, plain.segments[i].startFrame - i * 3);
  }
  assert.match(xfadeFilterGraph(faded.segments, faded.stats.fps, faded.meta.transition), /transition=fade:duration=0\.1/);
});

test('normalizeSpec retains overrides and recomputes stale format.duration', () => {
  const raw = baseSpec();
  raw.opening.duration = 0.8;
  raw.flash.durations = [0.2, 0.3];
  const normalized = normalizeSpec(raw);
  assert.equal(normalized.opening.duration, 0.8);
  assert.deepEqual(normalized.flash.durations, [0.2, 0.3]);
  assert.equal(normalized.format.duration, 4.7);
  assert.equal(specDuration(normalized), 4.7);
  assert.equal(validateSpec(normalized).some((issue) => issue.level === 'error'), false);
});

test('one style duration dirties the edited segment and every shifted later segment only', () => {
  const before = build().plan;
  const after = build((spec) => { spec.rounds[0].style.duration = 1.0; }).plan;
  assert.deepEqual(dirtyIds(before, after), [
    'r01-style', 'r02-card', 'r02-style', '99-more', 'f01', 'f02', '99-ending',
  ]);
  assert.equal(after.segments[0].hash, before.segments[0].hash, 'opening hash must stay identical');
  assert.equal(after.segments[1].hash, before.segments[1].hash, 'preceding card hash must stay identical');
  assert.equal(after.stats.frames, before.stats.frames + 6);
  assert.equal(after.stats.duration, 4.6);
});

test('opening duration and flash.durations share exact frame, cue, and URL timing', () => {
  const before = build().plan;
  const after = build((spec) => {
    spec.opening.duration = 0.8;
    spec.flash.durations = [0.2, 0.3];
  }).plan;
  assert.equal(after.stats.frames, before.stats.frames + 9);
  assert.equal(after.stats.duration, 4.7);
  const flashes = after.segments.filter((segment) => segment.kind === 'flash');
  assert.deepEqual(flashes.map((segment) => segment.frames), [6, 9]);
  assert.deepEqual(flashes.map((segment) => new URLSearchParams(segment.page.split('?')[1]).get('seconds')), ['0.2', '0.3']);
  for (const segment of after.segments) {
    const cue = after.audio.cues.find((item) => item.id === segment.id && item.kind === segment.kind);
    assert.equal(cue.frame, segment.startFrame);
    assert.equal(cue.t, segment.start);
  }
});

test('a single flash duration preserves all earlier unrelated hashes', () => {
  const before = build().plan;
  const after = build((spec) => { spec.flash.durations = [0.2, 0.3]; }).plan;
  assert.deepEqual(dirtyIds(before, after), ['f02', '99-ending']);
  for (const id of ['00-opening', 'r01-card', 'r01-style', 'r02-card', 'r02-style', '99-more', 'f01']) {
    assert.equal(byId(after).get(id).hash, byId(before).get(id).hash, `${id} must retain its hash`);
  }
});

test('plan.segments exposes effective duration/range and incoming/outgoing transitions', () => {
  const plan = build((spec) => {
    spec.opening.duration = 0.8;
    spec.opening.transitionOut = { name: 'fade', duration: 0.2 };
    spec.rounds[0].card.transitionOut = { name: 'dissolve', duration: 0.1 };
  }).plan;
  const opening = plan.segments[0];
  assert.equal(opening.effectiveDuration, 0.8);
  assert.equal(opening.effectiveStartFrame, 0);
  assert.equal(opening.effectiveEndFrame, 24);
  assert.deepEqual(opening.transitionOut, { name: 'fade', token: 'fade', duration: 0.2, dark: false });
  assert.equal(opening.transitionIn, null);
  assert.equal(plan.segments[1].transitionIn.name, 'fade');
  assert.equal(plan.segments[1].transitionOut.name, 'dissolve');
  assert.equal(plan.segments.at(-1).transitionOut, null);
});

test('transitionOut name edit dirties both adjacent segments and no non-adjacent segment', () => {
  const before = build((spec) => {
    spec.opening.transitionOut = { name: 'fade', duration: 0.2 };
  }).plan;
  const after = build((spec) => {
    spec.opening.transitionOut = { name: 'dissolve', duration: 0.2 };
  }).plan;
  assert.deepEqual(dirtyIds(before, after), ['00-opening', 'r01-card']);
  for (let i = 2; i < before.segments.length; i++) {
    assert.equal(after.segments[i].hash, before.segments[i].hash, `${after.segments[i].id} must retain its hash`);
  }
});

test('variable boundary xfade offsets are monotonic and the filter graph uses each boundary', () => {
  const plan = build((spec) => {
    spec.opening.transitionOut = { name: 'fade', duration: 0.3 };
    spec.rounds[0].card.transitionOut = { name: 'dissolve', duration: 0.2 };
    spec.rounds[0].style.transitionOut = { name: 'wipeleft', duration: 0.1 };
    spec.rounds[1].card.transitionOut = { name: 'fade', duration: 0.3 };
    spec.rounds[1].style.transitionOut = { name: 'dissolve', duration: 0.2 };
    spec.moreCard.transitionOut = { name: 'wipeleft', duration: 0.1 };
    spec.flash.transitionOut = { name: 'fade', duration: 0.1 };
  }).plan;
  const offsets = xfadeOffsets(plan.segments, plan.stats.fps, null);
  assert.equal(offsets.length, plan.segments.length - 1);
  for (let i = 0; i < offsets.length; i++) {
    assert.equal(offsets[i], Number(plan.segments[i + 1].start.toFixed(6)));
    if (i) assert.ok(offsets[i] > offsets[i - 1], `offsets must increase: ${offsets}`);
  }
  const expectedOverlap = [9, 6, 3, 9, 6, 3, 3, 3].reduce((sum, value) => sum + value, 0);
  assert.equal(plan.stats.frames, 132 - expectedOverlap);
  const graph = xfadeFilterGraph(plan.segments, plan.stats.fps, null);
  assert.match(graph, /transition=fade:duration=0\.3/);
  assert.match(graph, /transition=dissolve:duration=0\.2/);
  assert.match(graph, /transition=wipeleft:duration=0\.1/);
  assert.equal((graph.match(/xfade=/g) || []).length, plan.segments.length - 1);
});

test('segmentHash binds explicit effective timing fields when they differ from quantised defaults', () => {
  const meta = { fps: 30, width: 640, height: 360, bpm: 120, theme: 'coral-noir' };
  const segment = { id: 'x', kind: 'style', page: 'a.html', startFrame: 0, endFrame: 30, frames: 30, effectiveDuration: 1, effectiveStartFrame: 0, effectiveEndFrame: 30, renderArgs: [] };
  const base = segmentHash(segment, meta, {}, {});
  assert.notEqual(segmentHash({ ...segment, effectiveDuration: 2 }, meta, {}, {}), base);
  assert.notEqual(segmentHash({ ...segment, effectiveStartFrame: 3 }, meta, {}, {}), base);
  assert.notEqual(segmentHash({ ...segment, effectiveEndFrame: 29 }, meta, {}, {}), base);
});

test('renderHash is stable for boundary-only edits while the full segment hash dirties adjacent joins', () => {
  const before = build((spec) => {
    spec.opening.transitionOut = { name: 'fade', duration: 0.2 };
  }).plan;
  const after = build((spec) => {
    spec.opening.transitionOut = { name: 'dissolve', duration: 0.2 };
  }).plan;
  assert.deepEqual(dirtyIds(before, after), ['00-opening', 'r01-card']);
  assert.deepEqual(after.segments.map((segment) => segment.renderHash), before.segments.map((segment) => segment.renderHash));
  assert.ok(after.segments.every((segment) => /^[0-9a-f]{16}$/.test(segment.renderHash)));

  const longer = build((spec) => {
    spec.opening.transitionOut = { name: 'fade', duration: 0.3 };
  }).plan;
  assert.deepEqual(longer.segments.map((segment) => segment.renderHash), before.segments.map((segment) => segment.renderHash));
  assert.notDeepEqual(longer.segments.map((segment) => segment.hash), before.segments.map((segment) => segment.hash));
});

test('compile transition args keep the legacy global form and emit per-boundary forms for E1', () => {
  assert.equal(typeof transitionTools.transitionArgsForPlan, 'function');
  const legacy = build((spec) => {
    spec.render.transition = 'fade';
    spec.render.transitionDuration = 0.1;
  }).plan;
  assert.deepEqual(transitionTools.transitionArgsForPlan(legacy), [
    '--transition', 'fade', '--td', '0.1', '--offsets',
    legacy.segments.slice(1).map((segment) => Number(segment.start.toFixed(6))).join(','),
  ]);

  const plan = build((spec) => {
    spec.opening.transitionOut = { name: 'fade', duration: 0.3 };
    spec.rounds[0].card.transitionOut = { name: 'dissolve', duration: 0.2 };
  }).plan;
  const args = transitionTools.transitionArgsForPlan(plan);
  assert.deepEqual(args.slice(0, 8), [
    '--boundary', 'fade', '0.3', String(Number(plan.segments[1].start.toFixed(6))),
    '--boundary', 'dissolve', '0.2', String(Number(plan.segments[2].start.toFixed(6))),
  ]);
  assert.equal((args.join(' ').match(/--boundary/g) || []).length, plan.segments.length - 1);
});

test('concat shell builds mixed per-boundary xfade/concat graph with Node-only stubs', () => {
  const stubDir = path.join(TMP, 'shell-stub');
  fs.mkdirSync(stubDir, { recursive: true });
  const ffmpeg = path.join(stubDir, 'ffmpeg').replace(/\\/g, '/');
  const ffprobe = path.join(stubDir, 'ffprobe').replace(/\\/g, '/');
  fs.writeFileSync(ffmpeg, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> stub.log
last=""
for arg in "$@"; do last="$arg"; done
case "$*" in
  *"-f null -"*) printf '%s\\n' '{"input_i":"-14","input_lra":"7","input_tp":"-2","input_thresh":"-24","target_offset":"0"}' >&2; exit 0 ;;
esac
if [ -n "$last" ]; then printf 'stub' > "$last"; fi
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(ffprobe, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> stub.log
case "$*" in
  *"stream=nb_read_frames"*"csv=p=0"*) printf '100\\r\\n' ;;
  *"format=size"*"csv=p=0"*) printf '4\\r\\n' ;;
  *) printf '%s\\n' '{"streams":[]}' ;;
esac
`, { mode: 0o755 });
  for (const name of ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'audio.wav']) fs.writeFileSync(path.join(stubDir, name), 'stub');
  fs.writeFileSync(path.join(stubDir, 'segments.txt'), "file 'a.mp4'\nfile 'b.mp4'\nfile 'c.mp4'\nfile 'd.mp4'\n");
  const result = spawnSync(resolveBash(), [
    path.join(ROOT, 'templates', 'concat-and-encode.sh').replace(/\\/g, '/'),
    '--no-loudnorm',
    '--boundary', 'fade', '0.3', '0.3',
    '--boundary', 'cut', '0', '0.7',
    '--boundary', 'wipeleft', '0.1', '1.1',
    'segments.txt', 'audio.wav', 'out.mp4', '2', '30',
  ], {
    cwd: stubDir, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, FFMPEG: ffmpeg, FFPROBE: ffprobe, PYTHON: process.execPath, STUB_LOG: 'stub.log' },
  });
  assert.equal(result.status, 0, `${result.error?.code || ''} ${result.error?.message || ''} signal=${result.signal || ''}\n${result.stderr || result.stdout || ''}`);
  const log = fs.readFileSync(path.join(stubDir, 'stub.log'), 'utf8');
  assert.match(log, /xfade=transition=fade:duration=0\.3:offset=0\.3/);
  assert.match(log, /concat=n=2:v=1:a=0/);
  assert.match(log, /xfade=transition=wipeleft:duration=0\.1:offset=1\.1/);
});

test('short, zero-frame, bad-name, misaligned, and ending transitions fail readably', () => {
  assert.throws(() => build((spec) => { spec.opening.transitionOut = { name: 'fade', duration: 0.6 }; }), /E_TRANSITION_DURATION/);
  assert.throws(() => build((spec) => { spec.opening.duration = 0.001; }), /E_SEGMENT_DURATION/);
  assert.throws(() => build((spec) => { spec.opening.transitionOut = { name: 'bogus', duration: 0.2 }; }), /E_TRANSITION/);
  assert.throws(() => build((spec) => { spec.flash.durations = [0.2]; }), /E_FLASH_DURATIONS/);
  assert.throws(() => build((spec) => { spec.ending.transitionOut = { name: 'fade', duration: 0.2 }; }), /E_TRANSITION_OUT/);
});

test('Canvas caption renderArgs use effective segment ranges, not style scene t0', () => {
  const raw = baseSpec();
  raw.audio.vo = [{ text: '真实旁白', start: 0.9, duration: 0.6, words: [{ w: '真实', t0: 0.9, t1: 1.2 }, { w: '旁白', t0: 1.2, t1: 1.5 }] }];
  raw.render.captions = { enabled: true, style: { fontSize: 48 } };
  raw.opening.duration = 0.8;
  raw.opening.transitionOut = { name: 'fade', duration: 0.2 };
  const plan = buildPlanFromSpec(raw, { root: TMP, outDir: OUT_DIR, checkPages: false }).plan;
  const style = plan.segments.find((segment) => segment.id === 'r01-style');
  const index = style.renderArgs.indexOf('--caption-config');
  assert.ok(index >= 0, 'style segment must receive the overlapping VO cue');
  const config = JSON.parse(style.renderArgs[index + 1]);
  assert.equal(config.offset, style.start);
  assert.equal(config.cues[0].start, 0.9);
  assert.equal(config.cues[0].end, 1.5);
});

test('compile renders with pixel-only renderHash then restores full manifest hashes', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'compile.mjs'), 'utf8');
  assert.match(source, /render-plan\.json/);
  assert.match(source, /renderHash/);
  assert.match(source, /rec\.hash\s*=\s*segment\.hash/);
  assert.match(source, /transitionArgsForPlan/);
});

test('schema declares duration overrides, aligned flash durations, and transitionOut bounds', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema/project.spec.schema.json'), 'utf8'));
  const defs = schema.definitions;
  assert.ok(defs.durationOverride && defs.durationOverride.exclusiveMinimum === 0);
  assert.ok(defs.transitionOut && defs.transitionOut.properties.duration.maximum === 2);
  assert.ok(defs.pageBlock.properties.duration);
  assert.ok(defs.flashBlock.properties.durations);
  assert.ok(schema.properties.rounds.items.properties.style.properties.duration);
  assert.ok(schema.properties.rounds.items.properties.card.properties.transitionOut);
  assert.equal(schema.properties.ending.allOf[1].not.required[0], 'transitionOut');
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`[test-per-segment-compiler] ${passed + failed} tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
