#!/usr/bin/env node
/** Real render-farm manifest/cache regression with Node-only renderer + bash ffprobe stub. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPlanFromSpec } from '../templates/plan.mjs';
import { normalizeSpec } from '../templates/spec.mjs';
import { buildConcatCacheKey, writeConcatCache } from './lib/concat-cache.mjs';
import { readCacheEntry } from '../templates/cache-entry.mjs';
import { resolveBash } from './lib/shell.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-e1-manifest-'));
const OUT = 'out';
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (error) { failed++; console.error(`  FAIL ${name} — ${error.stack || error.message}`); process.exitCode = 1; }
}
const write = (rel, text) => {
  const file = path.join(TMP, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const copy = (rel) => {
  const file = path.join(TMP, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(path.join(ROOT, rel), file);
};

process.env.PYTHON = process.execPath;
const BASH_PATH = resolveBash();
process.env.FFMPEG = BASH_PATH;
process.env.FFPROBE = BASH_PATH;
copy('templates/render-farm.mjs');
copy('templates/cache-entry.mjs');
copy('templates/concat-and-encode.sh');
copy('scripts/lib/strict-flags.mjs');
copy('scripts/lib/atomic.mjs');
copy('scripts/lib/render-manifest.mjs');
copy('scripts/lib/shell.mjs');
copy('scripts/compile.mjs');
write('templates/plan.mjs', `import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export function pageContentHash(root, page) {
  const bare = String(page).split('?')[0].split('#')[0];
  const own = crypto.createHash('sha256').update(fs.readFileSync(path.resolve(root, bare))).digest('hex');
  return crypto.createHash('sha256').update(own + '|').digest('hex').slice(0, 16);
}
`);
write('templates/render-segment.mjs', `import fs from 'node:fs';
import path from 'node:path';
export function knobsCacheSuffix() { return ''; }
if (process.argv[1] && process.argv[1].endsWith('render-segment.mjs')) {
  const args = process.argv.slice(2);
  const value = (flag) => args[args.indexOf(flag) + 1];
  const out = value('--out');
  const frames = Math.round(Number(value('--duration')) * Number(value('--fps')));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, 'CVS_STUB width=640 height=360 fps=30 frames=' + frames + '\\n');
  fs.appendFileSync('render-calls.log', path.basename(out) + '|' + frames + '\\n');
  console.log('[page] stub');
  console.log('[done] capture=stub');
}
`);
// cache-entry invokes: bash -v error -count_frames ... <file>. Bash treats
// "error" as the script path, so this file is a deterministic ffprobe stand-in.
write('error', `#!/usr/bin/env bash
file=""
for arg in "$@"; do file="$arg"; done
text=$(<"$file")
frames=$(printf '%s\\n' "$text" | sed -n 's/.*frames=\\([0-9][0-9]*\\).*/\\1/p')
printf '{"streams":[{"width":640,"height":360,"avg_frame_rate":"30/1","r_frame_rate":"30/1","nb_read_frames":"%s"}]}\\n' "$frames"
`);
write('a.html', '<!doctype html><title>A</title>\n');
write('b.html', '<!doctype html><title>B</title>\n');
const ORIGINAL_CWD = process.cwd();
// toolchainFingerprint() hashes renderer files relative to process.cwd(); keep
// the parent planner and compile child on the same temporary project root.
process.chdir(TMP);

function spec() {
  return {
    specVersion: 1,
    meta: { name: 'e1-manifest', title: 'Manifest', brand: 'TEST', cta: '', locale: 'zh-CN' },
    format: { width: 640, height: 360, fps: 30, aspect: '16:9', duration: 3.0 },
    look: { mode: 'showcase', style: null, theme: 'coral-noir', accentOverride: null, motion: null, filters: [] },
    audio: { mood: 'electronic', bpm: 120, vo: null },
    structure: { opening: 0.6, round: 1.2, card: 0.4, ending: 0.6, moreCard: 0.4, flash: { count: 1, each: 0.2 } },
    opening: { page: 'a.html', transitionOut: { name: 'fade', duration: 0.2 } },
    rounds: [{ id: 'r01', name: 'one', card: { page: 'b.html', first: '一', keyword: '一？' }, style: { page: 'a.html', t0: 0.3, speed: 1.3 } }],
    moreCard: { page: 'b.html', first: '还', keyword: '有？' },
    flash: { page: 'a.html', words: ['闪'] },
    ending: { page: 'a.html' },
    assets: [], patches: [],
    render: { quality: 'master', preset: 'master', concurrency: 1, outDir: OUT, transition: 'none' },
  };
}

function planFor(mutate = () => {}) {
  const raw = spec();
  mutate(raw);
  return buildPlanFromSpec(raw, { root: TMP, outDir: OUT, checkPages: false }).plan;
}
function runFarm(plan) {
  const projected = {
    ...plan,
    segments: plan.segments.map((segment) => ({ ...segment, hash: segment.renderHash || segment.hash })),
  };
  write('plan.json', JSON.stringify(projected, null, 2));
  const result = spawnSync(process.execPath, [
    path.join(TMP, 'templates', 'render-farm.mjs'), '--plan', path.join(TMP, 'plan.json'),
    '--legacy', '--concurrency', '1', '--retries', '0', '--resume',
  ], {
    cwd: TMP, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, FFPROBE: BASH_PATH },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(fs.readFileSync(path.join(TMP, OUT, 'render-manifest.json'), 'utf8'));
}
function renderCalls() {
  const file = path.join(TMP, 'render-calls.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean) : [];
}

console.log('[test-per-segment-manifest] real render-farm cache/manifest suite');
let firstPlan;
let firstManifest;
let firstCalls;
let thirdPlan;

test('first build renders every segment and writes a real validated manifest', () => {
  firstPlan = planFor();
  firstManifest = runFarm(firstPlan);
  firstCalls = renderCalls();
  assert.equal(firstCalls.length, firstPlan.segments.length);
  for (const segment of firstPlan.segments) {
    const record = firstManifest.segments[segment.id];
    assert.equal(record.status, 'done');
    assert.equal(record.frames, segment.frames);
    assert.equal(record.hash, segment.renderHash);
  }
});

test('boundary-only edit keeps every renderHash and produces all cache hits without rendering', () => {
  const secondPlan = planFor((raw) => { raw.opening.transitionOut.name = 'dissolve'; });
  assert.notEqual(secondPlan.segments[0].hash, firstPlan.segments[0].hash);
  assert.notEqual(secondPlan.segments[1].hash, firstPlan.segments[1].hash);
  assert.deepEqual(secondPlan.segments.map((segment) => segment.renderHash), firstPlan.segments.map((segment) => segment.renderHash));
  const secondManifest = runFarm(secondPlan);
  assert.deepEqual(renderCalls(), firstCalls, 'boundary-only edit must not invoke the renderer');
  for (const segment of secondPlan.segments) {
    assert.equal(secondManifest.segments[segment.id].status, 'cached', segment.id);
    assert.equal(secondManifest.segments[segment.id].framesVerified, true, segment.id);
  }
});

test('duration edit re-renders only the changed pixel segment and cache-hits the shifted later segments', () => {
  thirdPlan = planFor((raw) => { raw.opening.duration = 0.8; });
  const changed = thirdPlan.segments.filter((segment, index) => segment.renderHash !== firstPlan.segments[index].renderHash);
  assert.deepEqual(changed.map((segment) => segment.id), ['00-opening']);
  const thirdManifest = runFarm(thirdPlan);
  assert.equal(renderCalls().length, firstCalls.length + 1);
  assert.equal(thirdManifest.segments['00-opening'].status, 'done');
  for (const segment of thirdPlan.segments.slice(1)) {
    assert.equal(thirdManifest.segments[segment.id].status, 'cached', segment.id);
  }
});

test('warm compile uses renderHash cache, restores full manifest hashes, and hits concat cache', () => {
  const raw = spec();
  raw.opening.duration = 0.8;
  write('spec.json', JSON.stringify(raw, null, 2));
  const master = path.join(TMP, OUT, 'master.mp4');
  fs.mkdirSync(path.dirname(master), { recursive: true });
  fs.writeFileSync(master, 'stub-master');
  const cliVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const checkedPlan = buildPlanFromSpec(raw, { root: TMP, outDir: OUT, checkPages: true }).plan;
  assert.deepEqual(checkedPlan.segments.map((segment) => segment.renderHash), thirdPlan.segments.map((segment) => segment.renderHash));
  const previousCwd = process.cwd();
  try {
    process.chdir(TMP);
    for (const segment of thirdPlan.segments) {
      const hit = readCacheEntry(path.join(TMP, OUT, '.cache'), segment.renderHash, {
        hash: segment.renderHash, knobs: 'default', frames: segment.frames, width: 640, height: 360, fps: 30,
      }, BASH_PATH);
      assert.ok(hit, `${segment.id} cache entry must be readable before compile`);
    }
  } finally {
    process.chdir(previousCwd);
  }
  const version = spawnSync(BASH_PATH, ['-version'], { encoding: 'utf8' });
  assert.equal(version.status, 0);
  const ffmpegVersion = String(version.stdout || '').split(/\r?\n/)[0];
  const cachePath = path.join(TMP, OUT, '.cvs', 'concat-cache.json');
  const { key } = buildConcatCacheKey({
    root: TMP,
    cliVersion,
    spec: normalizeSpec(raw),
    plan: thirdPlan,
    audioPath: null,
    platform: 'master',
    master,
    scriptPath: path.join(TMP, 'templates', 'concat-and-encode.sh'),
    implementationPath: path.join(TMP, 'scripts', 'compile.mjs'),
    ffmpegVersion,
  });
  writeConcatCache(cachePath, key, [master]);
  const callsBefore = renderCalls().length;
  const result = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'compile.mjs'), '--spec', path.join(TMP, 'spec.json'),
    '--root', TMP, '--outdir', OUT, '--platform', 'master', '--no-audio', '--no-qa', '--no-deliver',
    '--concurrency', '1', '--json',
  ], {
    cwd: TMP, encoding: 'utf8', timeout: 30000,
    env: {
      ...process.env, FFMPEG: BASH_PATH, FFPROBE: BASH_PATH, PYTHON: process.execPath,
      CVS_PREFLIGHT_DISK_MIN_BYTES: '1B', CVS_PREFLIGHT_DISK_MIN_PERCENT: '0', CVS_PREFLIGHT_MEM_MIN_BYTES: '1B',
    },
  });
  const projected = JSON.parse(fs.readFileSync(path.join(TMP, OUT, '.cvs', 'render-plan.json'), 'utf8'));
  assert.equal(projected.meta.toolchain, thirdPlan.meta.toolchain, `toolchain mismatch\ncompile=${projected.meta.toolchain}\nexpected=${thirdPlan.meta.toolchain}`);
  assert.deepEqual(projected.segments.map((segment) => segment.hash), thirdPlan.segments.map((segment) => segment.renderHash));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const doc = JSON.parse(String(result.stdout || '').trim().split(/\r?\n/).at(-1));
  assert.equal(doc.concatCache, 'hit');
  assert.equal(renderCalls().length, callsBefore, 'warm compile must not render any segment');
  const manifest = JSON.parse(fs.readFileSync(path.join(TMP, OUT, 'render-manifest.json'), 'utf8'));
  for (const segment of thirdPlan.segments) {
    assert.equal(manifest.segments[segment.id].status, 'cached', segment.id);
    assert.equal(manifest.segments[segment.id].hash, segment.hash, `${segment.id} full hash must be restored`);
  }
});

process.chdir(ORIGINAL_CWD);
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`[test-per-segment-manifest] ${passed + failed} tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
