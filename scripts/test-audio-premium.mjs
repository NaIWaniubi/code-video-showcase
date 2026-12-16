#!/usr/bin/env node
/** V3 audio premium acceptance: legacy bytes, opt-in contracts, style score, beat/master. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN = path.join(ROOT, 'bin', 'cvs.mjs');
const PY = process.env.PYTHON || 'python';
const FIXTURE = path.join(ROOT, 'fixtures', 'mini-41s', 'spec.json');
const DEMO_PLAN = path.join(ROOT, 'assets', 'demos', 'showcase-360.plan.json');
const LEGACY_WAV_SHA256 = '5e56879fadba639ac3e7d071bf79382783b3cc28b3ce0135e16cd7832a4816a9';
const LEGACY_NORMALIZE_SHA256 = 'f1d6ac37f4b8a0ea7dd8a8c6973eec2c00993e01f941242926d51ff9b2b5eb12';
// SciPy/NumPy builds can differ by a few float32 ULPs in near-silent samples
// (verified: numpy 2.5.4/scipy 1.18.1 vs numpy 2.3.5/scipy 1.16.3 differ in
// 3 of 3,936,000 samples). The exact digest stays the primary contract; this
// quantized PCM digest catches any real signal change on other toolchains.
const LEGACY_WAV_QUANTIZED_SHA256 = 'c9f02abdf59a49233cb2e1e66a2cc1b3401c58552511eeefc86fbbb2223baa54';
const LEGACY_WAV_QUANTUM = 1e-5;
let passed = 0;
let failed = 0;
const pending = [];
const TEST_FILTER = process.env.CVS_AUDIO_TEST_FILTER || '';

function test(name, fn) {
  if (TEST_FILTER && !name.includes(TEST_FILTER)) return;
  const ok = () => { passed++; console.log(`✓ ${name}`); };
  const bad = (error) => { failed++; console.error(`✗ ${name}\n  ${error.stack || error.message}`); process.exitCode = 1; };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') pending.push(Promise.resolve(result).then(ok, bad));
    else ok();
  } catch (error) { bad(error); }
}
const run = (args, opts = {}) => spawnSync(process.execPath, args, {
  cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 60000, ...opts,
});
const runPy = (args, opts = {}) => spawnSync(PY, args, {
  cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 60000,
  env: { ...process.env, OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', MKL_NUM_THREADS: '1', NUMEXPR_NUM_THREADS: '1' },
  ...opts,
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-audio-premium-'));
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = (p, value) => fs.writeFileSync(p, JSON.stringify(value, null, 2) + '\n');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// A real path alias must resolve to the same file on the current platform.
// Windows has case-insensitive paths; on POSIX use a non-normalized path string
// that canonicalPath collapses (path.join would strip the `.` segment).
function aliasPathFor(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  if (process.platform === 'win32') return path.join(dir, base.toUpperCase());
  return `${dir}${path.sep}.${path.sep}${base}`;
}

function quantizedWavSha256(bytes, quantum = LEGACY_WAV_QUANTUM) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF', 'legacy WAV must keep its RIFF header');
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE', 'legacy WAV must keep its WAVE header');
  let offset = 12;
  let format = null;
  let data = null;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      format = {
        tag: bytes.readUInt16LE(offset + 8),
        channels: bytes.readUInt16LE(offset + 10),
        sampleRate: bytes.readUInt32LE(offset + 12),
        bits: bytes.readUInt16LE(offset + 22),
      };
    } else if (id === 'data') {
      data = { offset: offset + 8, size };
      break;
    }
    offset += 8 + size + (size % 2);
  }
  assert.ok(format && data, 'legacy WAV is missing fmt/data chunks');
  assert.deepEqual(format, { tag: 3, channels: 2, sampleRate: 48000, bits: 32 });
  assert.equal(data.size % 4, 0, 'legacy WAV data chunk must contain float32 samples');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frames = data.size / 4;
  const scale = Math.round(1 / quantum);
  const canonical = Buffer.alloc(16 + frames * 4);
  canonical.writeUInt32LE(format.channels, 0);
  canonical.writeUInt32LE(format.sampleRate, 4);
  canonical.writeUInt32LE(format.bits, 8);
  canonical.writeUInt32LE(frames, 12);
  for (let i = 0; i < frames; i++) {
    let q = Math.round(view.getFloat32(data.offset + i * 4, true) * scale);
    if (Object.is(q, -0)) q = 0;
    canonical.writeInt32LE(q, 16 + i * 4);
  }
  return sha256(canonical);
}

function writeWav(file, { seconds = 2, sr = 48000, freq = 440, amp = 0.25, clicks = null } = {}) {
  const n = Math.round(seconds * sr);
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let value = amp * Math.sin(2 * Math.PI * freq * t);
    if (clicks) {
      const phase = t % clicks.period;
      value = phase < 0.02 ? clicks.amp * (1 - phase / 0.02) : 0;
    }
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22); header.writeUInt32LE(sr, 24); header.writeUInt32LE(sr * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, pcm]));
}

function premiumPlan(style, audioExtra = {}, duration = 16) {
  const cues = [
    { t: 0, kind: 'opening', id: '00-opening' },
    { t: 4, kind: 'card', id: 'r01-card' },
    { t: 4.5, kind: 'card-keyword', id: 'r01-card' },
    { t: 5, kind: 'style', id: 'r01-style' },
    { t: 5.5, kind: 'style-beat2', id: 'r01-style' },
    { t: 8, kind: 'card', id: 'r02-card' },
    { t: 8.5, kind: 'card-keyword', id: 'r02-card' },
    { t: 9, kind: 'style', id: 'r02-style' },
    { t: 9.5, kind: 'style-beat2', id: 'r02-style' },
    { t: 12, kind: 'card', id: 'r03-card' },
    { t: 12.5, kind: 'card-keyword', id: 'r03-card' },
    { t: 13, kind: 'style', id: 'r03-style' },
    { t: 13.5, kind: 'style-beat2', id: 'r03-style' },
    { t: Math.max(0, duration - 1), kind: 'ending', id: '99-ending' },
  ].filter((cue) => cue.t < duration);
  return {
    stats: { duration },
    audio: { bpm: 120, beat: 0.5, bar: 2, subdiv: 2, cues },
    spec: {
      look: { style, theme: 'coral-noir' },
      audio: {
        mood: 'electronic', bpm: 120, vo: null,
        master: { targetLufs: -14, truePeakCeiling: -1.5, profile: 'cvs' },
        ...audioExtra,
      },
      assets: [],
    },
    segments: [
      { kind: 'card', start: 4, end: 5 },
      { kind: 'style', start: 5, end: 8 },
      { kind: 'card', start: 8, end: 9 },
      { kind: 'style', start: 9, end: 12 },
      { kind: 'card', start: 12, end: 13 },
      { kind: 'style', start: 13, end: Math.max(14, duration - 1) },
    ].filter((segment) => segment.start < duration),
  };
}

function synth(plan, dir, name = 'mix.wav') {
  const planPath = path.join(dir, `${name}.plan.json`);
  const out = path.join(dir, name);
  writeJson(planPath, plan);
  const result = runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', planPath, '--out', out]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return out;
}

function qa(wav, planPath, dir, name = 'qa') {
  const out = path.join(dir, `${name}.json`);
  const png = path.join(dir, `${name}.png`);
  const result = runPy([path.join(ROOT, 'scripts', 'qa-audio.py'), wav, '--plan', planPath, '--out', out, '--spectrogram', png, '--strict']);
  return { result, report: fs.existsSync(out) ? readJson(out) : null, out, png };
}

const { normalizeSpec, validateSpec } = await import(pathToFileURL(path.join(ROOT, 'templates', 'spec.mjs')).href);

test('legacy normalized spec hash is unchanged', () => {
  const normalized = normalizeSpec(readJson(FIXTURE));
  assert.equal(sha256(Buffer.from(JSON.stringify(normalized))), LEGACY_NORMALIZE_SHA256);
});

test('legacy demo synthesis remains byte-identical', () => {
  const dir = tmp();
  const out = path.join(dir, 'legacy.wav');
  const result = runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', DEMO_PLAN, '--out', out]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const bytes = fs.readFileSync(out);
  const digest = sha256(bytes);
  if (digest === LEGACY_WAV_SHA256) return;
  // Different NumPy/SciPy builds can flick a float32 ULP near silence. Require
  // deterministic bytes within this toolchain and an unchanged quantized signal.
  const again = path.join(dir, 'legacy-rerun.wav');
  const rerun = runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', DEMO_PLAN, '--out', again]);
  assert.equal(rerun.status, 0, rerun.stderr || rerun.stdout);
  assert.equal(sha256(fs.readFileSync(again)), digest, 'legacy synthesis must be byte-identical across runs on one toolchain');
  assert.equal(quantizedWavSha256(bytes), LEGACY_WAV_QUANTIZED_SHA256,
    `legacy WAV changed beyond float32 ULP noise (sha256=${digest})`);
});

test('spec validation accepts valid premium audio and rejects invalid values', () => {
  const spec = normalizeSpec(readJson(FIXTURE));
  spec.audio.beats = { bpm: 120, offset: 0, subdiv: 2, confidence: 0.8, analyzerVersion: 'test-1' };
  spec.audio.master = { targetLufs: -14, truePeakCeiling: -1.5, profile: 'cvs' };
  spec.audio.duck = { depth: 6, attack: 0.02, release: 0.3, source: 'vo' };
  assert.equal(validateSpec(spec).filter((issue) => issue.level === 'error').length, 0);
  spec.audio.beats.confidence = 2;
  assert.ok(validateSpec(spec).some((issue) => issue.level === 'error' && issue.path === 'audio.beats.confidence'));
});

test('schema exposes optional bgm/beats/master/duck contracts', () => {
  const schema = readJson(path.join(ROOT, 'schema', 'project.spec.schema.json'));
  for (const key of ['bgm', 'beats', 'master', 'duck']) assert.ok(schema.properties.audio.properties[key], `missing audio.${key}`);
  assert.deepEqual(schema.properties.audio.properties.beats.properties.subdiv.enum, [1, 2, 4, 8]);
  assert.equal(schema.properties.audio.properties.duck.properties.source.enum.includes('words'), true);
});

test('style doctrine defines 27 explicit audio families', () => {
  const doctrine = readJson(path.join(ROOT, 'content', 'style-doctrine.json'));
  assert.equal(Object.keys(doctrine.styles).length, 27);
  assert.equal(Object.keys(doctrine.audioFamilies).length, 27);
  for (const [id, style] of Object.entries(doctrine.styles)) {
    assert.ok(style.soundPalette, `${id} missing soundPalette`);
    assert.ok(doctrine.audioFamilies[id], `${id} missing audioFamily`);
  }
});

test('bundled drum samples are hashed, CC0, and below the 8MB default budget', () => {
  const manifestPath = path.join(ROOT, 'assets', 'audio', 'drums', 'manifest.json');
  const manifest = readJson(manifestPath);
  assert.equal(manifest.license, 'CC0-1.0');
  assert.equal(manifest.allowRedistribution, true);
  let total = 0;
  for (const asset of manifest.assets) {
    const file = path.join(path.dirname(manifestPath), asset.path);
    const bytes = fs.readFileSync(file);
    assert.equal(sha256(bytes), asset.sha256, `${asset.path} hash mismatch`);
    assert.equal(bytes.length, asset.bytes, `${asset.path} size mismatch`);
    total += bytes.length;
  }
  assert.ok(total <= 8 * 1024 * 1024, `default audio assets exceed 8MB: ${total}`);
});

test('four styles produce four different premium audio hashes', () => {
  const dir = tmp();
  const hashes = new Set();
  for (const style of ['ink-wash', 'vaporwave', 'cyber-pixel', 'three-d']) {
    const wav = synth(premiumPlan(style, {}, 12), dir, `${style}.wav`);
    hashes.add(sha256(fs.readFileSync(wav)));
  }
  assert.equal(hashes.size, 4, `expected 4 unique hashes, got ${hashes.size}`);
});

test('premium audio meets LRA, LUFS, true-peak, band, and stereo gates', () => {
  const dir = tmp();
  const plan = premiumPlan('vaporwave', {}, 16);
  const wav = synth(plan, dir, 'premium.wav');
  const planPath = path.join(dir, 'premium.wav.plan.json');
  const { result, report } = qa(wav, planPath, dir, 'premium-qa');
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(report.summary.fail, 0, JSON.stringify(report.checks));
  assert.ok(report.loudnessRangeLu >= 6 && report.loudnessRangeLu <= 9, `LRA ${report.loudnessRangeLu}`);
  assert.ok(Math.abs(report.integratedLufs + 14) <= 1, `LUFS ${report.integratedLufs}`);
  assert.ok(report.truePeakDbtp <= -1, `TP ${report.truePeakDbtp}`);
  assert.ok(report.bandEnergy.mid250_2000 >= 0.25 && report.bandEnergy.mid250_2000 <= 0.65, `mid ${report.bandEnergy.mid250_2000}`);
  assert.ok(report.bandEnergy.low20_120 <= 0.35, `low ${report.bandEnergy.low20_120}`);
  assert.ok(report.bandEnergy.high16k_24k <= 0.05, `high ${report.bandEnergy.high16k_24k}`);
  assert.ok(report.stereoCorrelation < 0.9, `correlation ${report.stereoCorrelation}`);
});

test('VO ducking is opt-in and changes the premium mix', () => {
  const dir = tmp();
  const common = { vo: [{ text: '测试旁白', start: 2, duration: 1.2 }] };
  const dry = synth(premiumPlan('minimal', { ...common, duck: { depth: 0, attack: 0.02, release: 0.3, source: 'vo' } }, 8), dir, 'duck-0.wav');
  const wet = synth(premiumPlan('minimal', { ...common, duck: { depth: 8, attack: 0.02, release: 0.3, source: 'vo' } }, 8), dir, 'duck-8.wav');
  assert.notEqual(sha256(fs.readFileSync(dry)), sha256(fs.readFileSync(wet)));
});

test('optional BGM bytes enter the deterministic premium mix', () => {
  const dir = tmp();
  const bgm = path.join(dir, 'bgm.wav');
  writeWav(bgm, { seconds: 8, freq: 110, amp: 0.18 });
  const bgmRecord = {
    id: 'bgm-1', kind: 'audio', path: 'bgm.wav', bytes: fs.statSync(bgm).size,
    sha256: sha256(fs.readFileSync(bgm)), license: 'CC0-1.0', allowRedistribution: true,
  };
  const plain = synth(premiumPlan('flat', {}, 8), dir, 'plain.wav');
  const withBgmPlan = premiumPlan('flat', { bgm: { path: 'bgm.wav', gain: 0.5, offset: 0, loop: true } }, 8);
  withBgmPlan.meta = { root: dir };
  withBgmPlan.spec.assets = [bgmRecord];
  const withBgm = synth(withBgmPlan, dir, 'with-bgm.wav');
  assert.notEqual(sha256(fs.readFileSync(plain)), sha256(fs.readFileSync(withBgm)));
});

test('audio asset policy accepts CC0 and rejects NC/unknown/oversize records', () => {
  const require = createRequire(import.meta.url);
  const { validateAudioAsset } = require(path.join(ROOT, 'scripts', 'lib', 'audio-assets.mjs'));
  const base = { id: 'asset-1', kind: 'audio', path: 'audio/asset.wav', license: 'CC0-1.0', allowRedistribution: true, sha256: 'a'.repeat(64), bytes: 1024 };
  assert.equal(validateAudioAsset(base).ok, true);
  assert.equal(validateAudioAsset({ ...base, license: 'CC-BY-NC-4.0' }).ok, false);
  assert.equal(validateAudioAsset({ ...base, license: 'unknown' }).ok, false);
  assert.equal(validateAudioAsset({ ...base, bytes: 9 * 1024 * 1024 }).ok, false);
});

test('cvs beat emits deterministic bpm/offset/subdiv/confidence JSON', () => {
  const dir = tmp();
  const wav = path.join(dir, 'clicks.wav');
  writeWav(wav, { seconds: 6, clicks: { period: 0.5, amp: 0.8 } });
  const out1 = path.join(dir, 'beat1.json');
  const out2 = path.join(dir, 'beat2.json');
  for (const out of [out1, out2]) {
    const result = run([BIN, 'beat', wav, '--out', out]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
  const first = readJson(out1);
  const second = readJson(out2);
  assert.deepEqual(first, second);
  assert.ok(Math.abs(first.bpm - 120) <= 2, `bpm ${first.bpm}`);
  assert.ok(first.offset >= 0 && first.offset < 0.5, `offset ${first.offset}`);
  assert.ok([1, 2, 4, 8].includes(first.subdiv));
  assert.ok(first.confidence > 0.05, `confidence ${first.confidence}`);
  assert.ok(first.analyzerVersion);
});

test('cvs master runs two-pass loudnorm and writes metrics JSON', () => {
  const dir = tmp();
  const input = path.join(dir, 'mix.wav');
  const output = path.join(dir, 'master.wav');
  const metrics = path.join(dir, 'master.json');
  writeWav(input, { seconds: 3, freq: 440, amp: 0.2 });
  const result = run([BIN, 'master', input, '--out', output, '--json', metrics]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(fs.existsSync(output));
  const report = readJson(metrics);
  assert.ok(report.pass1 && report.pass2);
  assert.ok(Number.isFinite(report.pass2.output_i));
  assert.ok(Number.isFinite(report.pass2.output_tp));
  assert.equal(report.sha256, sha256(fs.readFileSync(output)));
  assert.equal(report.sourceSha256, sha256(fs.readFileSync(input)));
  const qaOut = path.join(dir, 'master-qa.json');
  const checked = runPy([path.join(ROOT, 'scripts', 'qa-audio.py'), output, '--out', qaOut, '--strict']);
  assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
  const qaReport = readJson(qaOut);
  assert.equal(qaReport.clippingSamples, 0);
  assert.ok(Math.abs(qaReport.integratedLufs + 14) <= 1, `master LUFS ${qaReport.integratedLufs}`);
  assert.ok(qaReport.truePeakDbtp <= -1, `master TP ${qaReport.truePeakDbtp}`);
});

test('audio path helpers canonicalize aliases and reject junction escapes', () => {
  const require = createRequire(import.meta.url);
  const { canonicalPath, assertDistinctPaths, resolveInsideRoot } = require(path.join(ROOT, 'scripts', 'lib', 'audio-assets.mjs'));
  const dir = tmp();
  const root = path.join(dir, 'root');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(root); fs.mkdirSync(outside);
  const insideFile = path.join(root, 'inside.wav');
  const outsideFile = path.join(outside, 'escape.wav');
  writeWav(insideFile, { seconds: 0.1 });
  writeWav(outsideFile, { seconds: 0.1 });
  const rawAlias = `${root}${path.sep}.${path.sep}inside.wav`;
  assert.equal(canonicalPath(insideFile), canonicalPath(rawAlias));
  assert.throws(() => assertDistinctPaths([
    ['input', insideFile], ['output', rawAlias],
  ]), /alias|same|distinct/i);
  if (process.platform === 'win32') {
    assert.throws(() => assertDistinctPaths([
      ['input', insideFile], ['output', path.join(root, 'INSIDE.WAV')],
    ]), /alias|same|distinct/i);
  }
  const link = path.join(root, 'link');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveInsideRoot(root, 'link/escape.wav'), /escape|outside|realpath/i);
});

test('beat rejects input/output aliases without modifying the source', () => {
  const dir = tmp();
  const wav = path.join(dir, 'clicks.wav');
  writeWav(wav, { seconds: 2, clicks: { period: 0.5, amp: 0.8 } });
  const before = fs.readFileSync(wav);
  const result = run([BIN, 'beat', wav, '--out', aliasPathFor(wav)]);
  assert.notEqual(result.status, 0, 'aliased output must fail');
  assert.match(result.stderr, /alias|same|distinct/i);
  assert.deepEqual(fs.readFileSync(wav), before);
});

test('master rejects input/output and output/json aliases', () => {
  const dir = tmp();
  const input = path.join(dir, 'mix.wav');
  writeWav(input, { seconds: 1, freq: 440, amp: 0.2 });
  const before = fs.readFileSync(input);
  const same = run([BIN, 'master', input, '--out', aliasPathFor(input)]);
  assert.notEqual(same.status, 0, 'master output must not alias input');
  assert.match(same.stderr, /alias|same|distinct/i);
  assert.deepEqual(fs.readFileSync(input), before);
  const out = path.join(dir, 'master.wav');
  const collide = run([BIN, 'master', input, '--out', out, '--json', aliasPathFor(out)]);
  assert.notEqual(collide.status, 0, 'master JSON must not alias output');
  assert.match(collide.stderr, /alias|same|distinct/i);
  assert.equal(fs.existsSync(out), false);
});

test('beat freeze JSON contains only schema-allowed fields', () => {
  const dir = tmp();
  const wav = path.join(dir, 'clicks.wav');
  writeWav(wav, { seconds: 4, clicks: { period: 0.5, amp: 0.8 } });
  const out = path.join(dir, 'beat.json');
  const result = run([BIN, 'beat', wav, '--out', out]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const allowed = ['analyzerVersion', 'beats', 'bpm', 'confidence', 'offset', 'sourceSha256', 'subdiv'].sort();
  assert.deepEqual(Object.keys(readJson(out)).sort(), allowed);
});

test('audio asset policy requires a complete identifiable record', () => {
  const require = createRequire(import.meta.url);
  const { validateAudioAsset } = require(path.join(ROOT, 'scripts', 'lib', 'audio-assets.mjs'));
  const complete = {
    id: 'bgm-1', kind: 'audio', path: 'audio/bgm.wav', license: 'CC0-1.0',
    allowRedistribution: true, sha256: 'a'.repeat(64), bytes: 1024,
  };
  assert.equal(validateAudioAsset(complete).ok, true);
  for (const key of ['id', 'kind', 'path']) {
    const record = { ...complete }; delete record[key];
    assert.equal(validateAudioAsset(record).ok, false, `missing ${key} must fail`);
  }
});

test('atomic audio JSON replacement leaves no temporary siblings', () => {
  const require = createRequire(import.meta.url);
  const { atomicWriteFileSync } = require(path.join(ROOT, 'scripts', 'lib', 'audio-assets.mjs'));
  const dir = tmp();
  const target = path.join(dir, 'beat.json');
  fs.writeFileSync(target, 'old');
  atomicWriteFileSync(target, 'new\n');
  assert.equal(fs.readFileSync(target, 'utf8'), 'new\n');
  assert.deepEqual(fs.readdirSync(dir), ['beat.json']);
});

test('premium beat analysis folds half-time with explicit raw/folded metadata', () => {
  const dir = tmp();
  const wav = synth(premiumPlan('vaporwave', {}, 16), dir, 'premium-beat.wav');
  const out = path.join(dir, 'beat.json');
  const result = run([BIN, 'beat', wav, '--out', out, '--expected-bpm', '120']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const frozen = readJson(out);
  const meta = readJson(`${out}.meta.json`);
  assert.ok(Math.abs(frozen.bpm - 120) <= 2, `bpm=${frozen.bpm}`);
  assert.equal(meta.foldedBpm, frozen.bpm);
  assert.ok(Number.isFinite(meta.rawBpm));
  assert.equal(meta.tempoAdvisory, true);
  assert.equal(meta.status, 'ok');
});

test('low-confidence beat analysis exits nonzero and does not freeze bpm null', () => {
  const dir = tmp();
  const wav = path.join(dir, 'silence.wav');
  writeWav(wav, { seconds: 3, amp: 0 });
  const out = path.join(dir, 'beat.json');
  fs.writeFileSync(out, 'previous-valid-freeze\n');
  const result = run([BIN, 'beat', wav, '--out', out]);
  assert.notEqual(result.status, 0, 'no-analysis must not exit 0');
  const report = JSON.parse(result.stdout);
  assert.equal(report.bpm, null);
  assert.equal(report.status, 'no-analysis');
  assert.equal(fs.readFileSync(out, 'utf8'), 'previous-valid-freeze\n');
  const meta = readJson(`${out}.meta.json`);
  assert.equal(meta.status, 'no-analysis');
  assert.equal(meta.bpm, null);
});

test('beat rejects overlong input before analysis', () => {
  const dir = tmp();
  const wav = path.join(dir, 'long.wav');
  writeWav(wav, { seconds: 11, clicks: { period: 0.5, amp: 0.8 } });
  const result = run([BIN, 'beat', wav, '--max-duration', '10']);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /unknown argument/i);
  assert.match(result.stderr, /maximum duration|max-duration/i);
});

test('BGM path is confined to the project realpath root', () => {
  for (const mode of ['absolute', 'traversal']) {
    const dir = tmp();
    const root = path.join(dir, 'root');
    fs.mkdirSync(root);
    const outside = path.join(dir, 'outside.wav');
    writeWav(outside, { seconds: 1, freq: 110, amp: 0.1 });
    const bgmPath = mode === 'absolute' ? outside : '../outside.wav';
    const plan = premiumPlan('flat', { bgm: { path: bgmPath, loop: false } }, 2);
    plan.meta = { root };
    const planPath = path.join(dir, 'plan.json');
    writeJson(planPath, plan);
    const result = runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', planPath, '--out', path.join(dir, 'mix.wav')], { timeout: 60000 });
    assert.notEqual(result.status, 0, `${mode} BGM path must fail`);
    assert.doesNotMatch(result.stderr, /Traceback/);
    assert.match(result.stderr, /BGM|root|relative|escape/i);
  }
});

test('BGM assetId requires a complete verified audio asset record', () => {
  const dir = tmp();
  const root = path.join(dir, 'root');
  fs.mkdirSync(root);
  const bgm = path.join(root, 'bgm.wav');
  writeWav(bgm, { seconds: 1, freq: 110, amp: 0.1 });
  const record = {
    id: 'bgm-1', kind: 'audio', path: 'bgm.wav', bytes: fs.statSync(bgm).size,
    sha256: sha256(fs.readFileSync(bgm)), license: 'CC0-1.0', allowRedistribution: true,
  };
  const runAsset = (asset) => {
    const plan = premiumPlan('flat', { bgm: { assetId: 'bgm-1', loop: false } }, 2);
    plan.meta = { root }; plan.spec.assets = [asset];
    const planPath = path.join(dir, 'plan.json'); writeJson(planPath, plan);
    return runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', planPath, '--out', path.join(dir, 'mix.wav')], { timeout: 60000 });
  };
  const valid = runAsset(record);
  assert.equal(valid.status, 0, valid.error?.message || valid.stderr || valid.stdout);
  for (const mutate of [
    (a) => ({ ...a, sha256: '0'.repeat(64) }),
    (a) => ({ ...a, bytes: a.bytes + 1 }),
    (a) => ({ ...a, license: 'CC-BY-NC-4.0' }),
    (a) => { const out = { ...a }; delete out.license; return out; },
  ]) {
    const result = runAsset(mutate(record));
    assert.notEqual(result.status, 0, 'invalid asset record must fail');
    assert.match(result.stderr, /asset|sha256|bytes|license|redistribution/i);
  }
});

test('negative BGM offset fails fast without Python indexing crashes', () => {
  const dir = tmp();
  const bgm = path.join(dir, 'bgm.wav');
  writeWav(bgm, { seconds: 1, freq: 110, amp: 0.1 });
  const record = {
    id: 'bgm-1', kind: 'audio', path: 'bgm.wav', bytes: fs.statSync(bgm).size,
    sha256: sha256(fs.readFileSync(bgm)), license: 'CC0-1.0', allowRedistribution: true,
  };
  const plan = premiumPlan('flat', { bgm: { path: 'bgm.wav', offset: -0.1, loop: false } }, 2);
  plan.meta = { root: dir }; plan.spec.assets = [record];
  const planPath = path.join(dir, 'plan.json'); writeJson(planPath, plan);
  const result = runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', planPath, '--out', path.join(dir, 'mix.wav')], { timeout: 60000 });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /Traceback/);
  assert.match(result.stderr, /offset/i);
});

test('empty looped WAV fails instead of hanging', () => {
  const dir = tmp();
  const bgm = path.join(dir, 'empty.wav');
  writeWav(bgm, { seconds: 0, amp: 0 });
  const record = {
    id: 'bgm-1', kind: 'audio', path: 'empty.wav', bytes: fs.statSync(bgm).size,
    sha256: sha256(fs.readFileSync(bgm)), license: 'CC0-1.0', allowRedistribution: true,
  };
  const plan = premiumPlan('flat', { bgm: { path: 'empty.wav', loop: true } }, 2);
  plan.meta = { root: dir }; plan.spec.assets = [record];
  const planPath = path.join(dir, 'plan.json'); writeJson(planPath, plan);
  const result = runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', planPath, '--out', path.join(dir, 'mix.wav')], { timeout: 60000 });
  assert.notEqual(result.status, 0, 'empty WAV must fail');
  assert.match(result.stderr, /empty|no samples|zero/i, result.error?.message || result.stderr);
});

test('ducking refuses to estimate a missing VO duration', () => {
  const dir = tmp();
  const plan = premiumPlan('minimal', {
    vo: [{ text: '测试旁白', start: 2 }],
    duck: { depth: 8, attack: 0.02, release: 0.3, source: 'vo' },
  }, 6);
  const planPath = path.join(dir, 'plan.json'); writeJson(planPath, plan);
  const result = runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', planPath, '--out', path.join(dir, 'mix.wav')], { timeout: 60000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /duration|vo-timings|timing/i);
});

test('ducking consumes actual VO timings when line duration is absent', () => {
  const dir = tmp();
  const plan = premiumPlan('minimal', {
    vo: [{ text: '测试旁白', start: 2 }],
    duck: { depth: 8, attack: 0.02, release: 0.3, source: 'words' },
  }, 6);
  const planPath = path.join(dir, 'plan.json'); writeJson(planPath, plan);
  const timings = path.join(dir, 'vo-timings.json');
  writeJson(timings, [
    { text: '测', start: 2.0, duration: 0.2 },
    { text: '试', start: 2.2, duration: 0.2 },
  ]);
  const result = runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', planPath, '--out', path.join(dir, 'mix.wav'), '--vo-timings', timings], { timeout: 60000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
});

test('VO mix filter has a single ducking owner', () => {
  const require = createRequire(import.meta.url);
  const { voMixFilter, resolveVoDuckingOwner } = require(path.join(ROOT, 'scripts', 'lib', 'audio-assets.mjs'));
  const ducked = { vo: [{ text: 'x', start: 0, duration: 1 }], duck: { depth: 8, attack: 0.02, release: 0.3, source: 'vo' } };
  assert.equal(resolveVoDuckingOwner(ducked), 'synth');
  assert.doesNotMatch(voMixFilter(ducked), /sidechaincompress/);
  assert.match(voMixFilter(ducked), /amix/);
  assert.equal(resolveVoDuckingOwner({ vo: [{ text: 'x', start: 0, duration: 1 }] }), 'compile');
  assert.match(voMixFilter({ vo: [{ text: 'x', start: 0, duration: 1 }] }), /sidechaincompress/);
});

test('unified master args carry profile target true-peak and LRA', () => {
  const require = createRequire(import.meta.url);
  const { buildMasterArgs } = require(path.join(ROOT, 'scripts', 'lib', 'audio-assets.mjs'));
  const args = buildMasterArgs({
    input: 'mix.wav', output: 'master.wav', json: 'master.json',
    config: { profile: 'youtube', targetLufs: -13, truePeakCeiling: -1.2, lra: 8 },
  });
  assert.deepEqual(args, [
    'mix.wav', '--out', 'master.wav', '--json', 'master.json', '--profile', 'youtube',
    '--target-lufs', '-13', '--true-peak', '-1.2', '--lra', '8',
  ]);
});

test('synth can defer mastering to the post-VO unified master', () => {
  const dir = tmp();
  const plan = premiumPlan('vaporwave', { master: { targetLufs: -14, truePeakCeiling: -1.5, profile: 'cvs' } }, 16);
  const planPath = path.join(dir, 'plan.json'); writeJson(planPath, plan);
  const normal = path.join(dir, 'normal.wav');
  const deferred = path.join(dir, 'deferred.wav');
  const first = runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', planPath, '--out', normal], { timeout: 60000 });
  const second = runPy([path.join(ROOT, 'templates', 'synth_audio.py'), '--plan', planPath, '--out', deferred, '--no-master'], { timeout: 60000 });
  assert.equal(first.status, 0, first.error?.message || first.stderr);
  assert.equal(second.status, 0, second.error?.message || second.stderr);
  assert.notEqual(sha256(fs.readFileSync(normal)), sha256(fs.readFileSync(deferred)));
  const mastered = path.join(dir, 'mastered.wav');
  const metrics = path.join(dir, 'mastered.json');
  const masterRun = run([BIN, 'master', deferred, '--out', mastered, '--json', metrics, '--profile', 'cvs', '--target-lufs', '-14', '--true-peak', '-1.5', '--lra', '11']);
  assert.equal(masterRun.status, 0, masterRun.error?.message || masterRun.stderr);
  const checked = qa(mastered, planPath, dir, 'deferred-master-qa');
  assert.equal(checked.result.status, 0, `${checked.result.stdout}\n${checked.result.stderr}`);
  assert.ok(Math.abs(checked.report.integratedLufs + 14) <= 1, `LUFS ${checked.report.integratedLufs}`);
  assert.ok(checked.report.truePeakDbtp <= -1, `TP ${checked.report.truePeakDbtp}`);
});

test('compile wires unified master after VO mix and disables shell loudnorm', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'compile.mjs'), 'utf8');
  assert.match(source, /buildMasterArgs\(/);
  assert.match(source, /master\.json/);
  assert.match(source, /--no-master/);
  assert.match(source, /--no-loudnorm/);
  assert.match(source, /voMixFilter\(spec\.audio\)/);
});

test('QA reports raw and folded tempo without manufacturing PASS', () => {
  const dir = tmp();
  const wav = path.join(dir, 'sixty.wav');
  writeWav(wav, { seconds: 8, clicks: { period: 1, amp: 0.8 } });
  const plan = premiumPlan('flat', {}, 8);
  const planPath = path.join(dir, 'plan.json'); writeJson(planPath, plan);
  const out = path.join(dir, 'qa.json');
  const result = runPy([path.join(ROOT, 'scripts', 'qa-audio.py'), wav, '--plan', planPath, '--out', out], { timeout: 60000 });
  assert.ok(fs.existsSync(out), result.stderr || result.stdout);
  const report = readJson(out);
  assert.ok(Math.abs(report.rawBpm - 60) <= 3, `raw=${report.rawBpm}`);
  assert.ok(Math.abs(report.foldedBpm - 120) <= 3, `folded=${report.foldedBpm}`);
  assert.equal(report.detectedBpm, report.rawBpm);
  const tempo = report.checks.find((check) => check.name === 'tempo');
  assert.equal(tempo.status, 'ADVISORY');
  assert.match(tempo.detail, /raw/i);
  assert.match(tempo.detail, /folded/i);
});

test('QA resamples non-48k audio and marks unmeasurable bands N/A', () => {
  const dir = tmp();
  const wav = path.join(dir, 'rate22050.wav');
  writeWav(wav, { seconds: 4, sr: 22050, freq: 440, amp: 0.2 });
  const out = path.join(dir, 'qa.json');
  const result = runPy([path.join(ROOT, 'scripts', 'qa-audio.py'), wav, '--out', out], { timeout: 60000 });
  assert.ok(fs.existsSync(out), result.stderr || result.stdout);
  const report = readJson(out);
  assert.equal(report.originalSampleRate, 22050);
  assert.equal(report.measurementSampleRate, 48000);
  assert.equal(report.bandEnergy.high16k_24k, null);
  assert.ok(report.bandEnergyUnavailable.includes('high16k_24k'));
});

test('QA K-weighting is sample-rate consistent after resampling', () => {
  const dir = tmp();
  const values = [];
  for (const sr of [22050, 48000]) {
    const wav = path.join(dir, `tone-${sr}.wav`);
    writeWav(wav, { seconds: 4, sr, freq: 440, amp: 0.2 });
    const out = path.join(dir, `qa-${sr}.json`);
    const result = runPy([path.join(ROOT, 'scripts', 'qa-audio.py'), wav, '--out', out], { timeout: 60000 });
    assert.ok(fs.existsSync(out), result.stderr || result.stdout);
    values.push(readJson(out).integratedLufs);
  }
  assert.ok(Math.abs(values[0] - values[1]) <= 0.3, `LUFS 22050=${values[0]} 48000=${values[1]}`);
});

test('npm package includes every bundled drum asset and license', async () => {
  const manifest = readJson(path.join(ROOT, 'assets', 'audio', 'drums', 'manifest.json'));
  const required = [
    'assets/audio/drums/manifest.json', 'assets/audio/drums/LICENSE.txt',
    ...manifest.assets.map((asset) => `assets/audio/drums/${asset.path}`),
  ];
  const npmCli = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean).find((candidate) => fs.existsSync(candidate));
  assert.ok(npmCli, 'npm CLI not found; tried npm_execpath and Node install layouts');
  const npmModules = path.resolve(path.dirname(npmCli), '..', 'node_modules');
  const packlistPath = path.join(npmModules, 'npm-packlist', 'lib', 'index.js');
  const arboristPath = path.join(npmModules, '@npmcli', 'arborist', 'lib', 'arborist', 'index.js');
  assert.ok(fs.existsSync(packlistPath), `npm-packlist not found: ${packlistPath}`);
  assert.ok(fs.existsSync(arboristPath), `npm Arborist not found: ${arboristPath}`);
  const { default: packlist } = await import(pathToFileURL(packlistPath).href);
  const { default: Arborist } = await import(pathToFileURL(arboristPath).href);
  const tree = await new Arborist({ path: ROOT }).loadActual();
  const files = new Set(await packlist(tree));
  const missing = required.filter((file) => !files.has(file));
  assert.deepEqual(missing, [], `npm pack omitted: ${missing.join(', ')}`);
});

test('all 27 audio families have configs and layered samples cover distinct timbre/rhythm/cutoff', () => {
  const helper = path.join(ROOT, 'scripts', 'audio-style-probe.py');
  const result = runPy([helper, '--dump-config'], { timeout: 60000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const { familyConfig, audioFamilies } = JSON.parse(result.stdout);
  assert.equal(Object.keys(audioFamilies).length, 27);
  for (const [style, family] of Object.entries(audioFamilies)) assert.ok(familyConfig[family], `${style}: missing ${family}`);
  const sample = ['cyber-pixel', 'ink-wash', 'whiteboard', 'three-d', 'vaporwave', 'data-viz', 'editorial'];
  const configs = sample.map((style) => familyConfig[audioFamilies[style]]);
  assert.ok(new Set(configs.map((cfg) => cfg[0])).size >= 5, 'lead-wave layering too narrow');
  assert.ok(new Set(configs.map((cfg) => cfg[3])).size >= 5, 'drum-pattern layering too narrow');
  assert.ok(new Set(configs.map((cfg) => Math.floor(cfg[2] / 1000))).size >= 4, 'cutoff layering too narrow');
});

test('real multi-style recipe plan changes per-segment family config and spectrum', async () => {
  const { nl2spec } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'nl2spec.mjs')).href);
  const { buildPlanFromSpec } = await import(pathToFileURL(path.join(ROOT, 'templates', 'plan.mjs')).href);
  const styles = ['cyber-pixel', 'ink-wash', 'whiteboard', 'three-d', 'vaporwave', 'data-viz', 'editorial'];
  const base = nl2spec('做个宣传片', { style: styles[0] });
  base.rounds = styles.map((style, index) => {
    const row = nl2spec('做个宣传片', { style }).rounds[0];
    return { ...row, id: `r${String(index + 1).padStart(2, '0')}`, name: row.name || style };
  });
  base.structure = { ...base.structure, opening: 1, round: 2, card: 0.5, ending: 1, moreCard: 0.5, flash: { count: 0, each: 0.5 } };
  base.format = { ...base.format, duration: 16.5 };
  base.audio = { ...base.audio, bpm: 120, master: { targetLufs: -14, truePeakCeiling: -1.5, profile: 'cvs' } };
  const { plan } = buildPlanFromSpec(base, { root: ROOT });
  const styleSegments = plan.segments.filter((segment) => segment.kind === 'style');
  assert.equal(styleSegments.length, styles.length);
  for (const segment of styleSegments) assert.match(segment.page, /templates\/[^?]+\.html\?.*recipe=/);
  const dir = tmp();
  const wav = synth(plan, dir, 'multi-style.wav');
  const helper = path.join(ROOT, 'scripts', 'audio-style-probe.py');
  const probe = runPy([helper, '--audio', wav, '--plan', path.join(dir, 'multi-style.wav.plan.json')], { timeout: 60000 });
  assert.equal(probe.status, 0, probe.error?.message || probe.stderr);
  const { rows } = JSON.parse(probe.stdout);
  assert.deepEqual(rows.map((row) => row.style), styles);
  assert.equal(new Set(rows.map((row) => row.family)).size, styles.length);
  assert.equal(new Set(rows.map((row) => JSON.stringify(row.config))).size, styles.length);
  const signatures = rows.map((row) => JSON.stringify(row.features));
  assert.ok(new Set(signatures).size >= 5, `only ${new Set(signatures).size} unique spectra`);
  let changedBoundaries = 0;
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1].features, b = rows[i].features;
    if (Math.abs(a.centroidHz - b.centroidHz) > Math.max(20, a.centroidHz * .03) ||
        Math.abs(a.mid250_2000 - b.mid250_2000) > .01 ||
        Math.abs(a.high8k_16k - b.high8k_16k) > .001) changedBoundaries++;
  }
  assert.ok(changedBoundaries >= styles.length - 2, `only ${changedBoundaries} changed style boundaries`);
  console.log(`  styles=${styles.length} families=${new Set(rows.map((row) => row.family)).size} spectra=${new Set(signatures).size} changedBoundaries=${changedBoundaries}/${styles.length - 1}`);

  // Negative control: flattening every real recipe page must collapse the probe to one family.
  const flat = structuredClone(plan);
  for (const segment of flat.segments) if (segment.kind === 'style') segment.page = 'recipe-flat.html';
  const flatWav = synth(flat, dir, 'flat-control.wav');
  const flatProbe = runPy([helper, '--audio', flatWav, '--plan', path.join(dir, 'flat-control.wav.plan.json')], { timeout: 60000 });
  assert.equal(flatProbe.status, 0, flatProbe.error?.message || flatProbe.stderr);
  assert.equal(new Set(JSON.parse(flatProbe.stdout).rows.map((row) => row.family)).size, 1);
});

await Promise.all(pending);
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
