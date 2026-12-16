#!/usr/bin/env node
/**
 * V4 voice/caption contract tests. No model downloads and no browser rendering.
 * External speech engines are represented by deterministic local stubs; the
 * built-in synth path is exercised for real.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-v4-'));
const PYTHON = process.env.PYTHON || 'python';
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL ${name} — ${String(error?.stack || error).split('\n').slice(0, 5).join(' | ')}`);
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function runNode(args, opts = {}) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120000, ...opts });
}
function runPython(args, opts = {}) {
  return spawnSync(PYTHON, args, { encoding: 'utf8', timeout: 120000, ...opts });
}
function pcmWav({ seconds = 0.1, sampleRate = 8000, channels = 1, frequency = 440 } = {}) {
  const frames = Math.max(1, Math.round(seconds * sampleRate));
  const dataBytes = frames * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28); buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(Math.sin(2 * Math.PI * frequency * i / sampleRate) * 12000);
    for (let ch = 0; ch < channels; ch++) buf.writeInt16LE(sample, 44 + (i * channels + ch) * 2);
  }
  return buf;
}

const legacyLines = [{ text: '你好，世界。', start: 0.25, duration: 1.6 }];
const legacyWavSha = 'e95bc0b4e840d838e56497418b3b917709b06f4736f75a52bb24b38bba4b0218';
const captionDoc = {
  engine: 'faster-whisper', model: 'fixture', mediaSha256: 'a'.repeat(64),
  segments: [{ start: 0.25, end: 1.85, text: '真实旁白', words: [
    { w: '真实', t0: 0.25, t1: 0.75, probability: 0.98 },
    { w: '旁白', t0: 0.75, t1: 1.85, probability: 0.97 },
  ] }],
};

console.log('[test-voice-captions] V4 contract suite');

await test('V4-01 voice asset import records hash and WAV metadata', async () => {
  const { createVoiceAsset, attachVoiceAsset, sha256File } = await import('./lib/voice-assets.mjs');
  const root = path.join(TMP, 'asset-contract');
  const audio = path.join(root, 'input.wav');
  fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(audio, pcmWav());
  const created = createVoiceAsset({ root, audio, assetId: 'vo-user-001', source: 'user-import', license: 'CC-BY-4.0' });
  assert.equal(created.asset.kind, 'audio');
  assert.equal(created.asset.hash, sha256File(audio));
  assert.equal(created.asset.meta.sha256, created.asset.hash);
  assert.equal(created.asset.meta.duration, 0.1);
  assert.equal(created.asset.meta.sampleRate, 8000);
  assert.equal(created.asset.meta.channels, 1);
  assert.equal(created.asset.meta.source, 'user-import');
  assert.equal(created.asset.meta.license, 'CC-BY-4.0');
  const spec = attachVoiceAsset({ assets: [], audio: { vo: [] } }, created, {
    text: '真实旁白', start: 0.25, duration: 1.6, words: captionDoc.segments[0].words,
  });
  assert.equal(spec.audio.vo[0].source.kind, 'asset');
  assert.equal(spec.audio.vo[0].source.assetId, 'vo-user-001');
  assert.equal(spec.audio.vo[0].source.sha256, created.asset.hash);
  assert.equal(spec.audio.vo[0].words[0].probability, 0.98);
});

await test('V4-02 asset consumer fails closed on hash mismatch', async () => {
  const { createVoiceAsset, attachVoiceAsset, resolveVoiceAsset } = await import('./lib/voice-assets.mjs');
  const root = path.join(TMP, 'asset-mismatch');
  const audio = path.join(root, 'input.wav');
  fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(audio, pcmWav());
  const created = createVoiceAsset({ root, audio, assetId: 'vo-user-002' });
  const spec = attachVoiceAsset({ assets: [], audio: { vo: [] } }, created, { text: 'x', start: 0 });
  fs.writeFileSync(created.absolutePath, Buffer.from('tampered'));
  assert.throws(() => resolveVoiceAsset(spec, spec.audio.vo[0], root), /hash|sha256/i);
});

await test('V4-03 synth_voice consumes user VO verbatim without re-synthesis', () => {
  const root = path.join(TMP, 'verbatim-vo');
  const sourceRel = 'assets/vo/user.wav';
  const source = path.join(root, sourceRel);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  const wav = pcmWav({ seconds: 0.2, sampleRate: 16000 });
  fs.writeFileSync(source, wav);
  const lines = [{ text: '真实旁白', start: 0.25, duration: 0.2,
    source: { kind: 'asset', path: sourceRel, sha256: sha256(wav) },
    words: [{ w: '真实', t0: 0.25, t1: 0.45, probability: 0.99 }, { w: '旁白', t0: 0.45, t1: 0.55, probability: 0.98 }],
  }];
  const linesFile = path.join(root, 'lines.json'); writeJson(linesFile, lines);
  const out = path.join(root, 'out.wav'); const timing = path.join(root, 'timings.json');
  const r = runPython(['-I', path.join(ROOT, 'templates/synth_voice.py'), '--lines', linesFile, '--out', out, '--timing', timing], { cwd: root });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(out), wav);
  const words = readJson(timing);
  assert.equal(words.length, 2);
  assert.equal(words[0].text, '真实');
  assert.equal(words[0].start, 0.25);
});

await test('V4-04 legacy offline voice bytes stay unchanged', () => {
  const root = path.join(TMP, 'legacy-voice');
  fs.mkdirSync(root, { recursive: true });
  const lines = path.join(root, 'lines.json'); writeJson(lines, legacyLines);
  const out = path.join(root, 'vo.wav');
  const r = runPython(['-I', path.join(ROOT, 'templates/synth_voice.py'), '--lines', lines, '--provider', 'offline', '--out', out], { cwd: root });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sha256(fs.readFileSync(out)), legacyWavSha);
});

await test('V4-05 caption apply is spec-hash stable and moves appliedAt to sidecar', () => {
  const root = path.join(TMP, 'caption-stable'); fs.mkdirSync(root, { recursive: true });
  const cap = path.join(root, 'cap.json'); writeJson(cap, captionDoc);
  const spec = path.join(root, 'spec.json');
  writeJson(spec, { assets: [{ id: 'vo-a', kind: 'audio', path: 'assets/vo/a.wav', hash: 'a'.repeat(64), meta: { license: 'CC0' } }], audio: { vo: [] }, copy: { title: '画面文案' } });
  const args = [path.join(ROOT, 'scripts/caption.mjs'), '--apply', cap, '--into', spec, '--replace-vo'];
  const first = runNode(args); assert.equal(first.status, 0, first.stderr);
  const bytes1 = fs.readFileSync(spec);
  const second = runNode(args); assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(fs.readFileSync(spec), bytes1);
  const applied = readJson(spec);
  assert.equal(applied.audio.captionSource.appliedAt, undefined);
  assert.equal(applied.audio.captionSource.firstAppliedAt, undefined);
  assert.equal(applied.audio.vo[0].source.assetId, 'vo-a');
  assert.equal(applied.audio.vo[0].words[0].probability, 0.98);
  assert.ok(fs.existsSync(spec + '.caption-provenance.json'));
});

await test('V4-06 caption SRT/VTT/ASS come only from VO, never plan copy', () => {
  const root = path.join(TMP, 'caption-from-vo'); fs.mkdirSync(root, { recursive: true });
  const spec = path.join(root, 'spec.json');
  writeJson(spec, { copy: { title: '画面文案禁止冒充旁白' }, audio: { vo: [{ text: '真实旁白', start: 0.25, duration: 1.6, words: captionDoc.segments[0].words }] } });
  const srt = path.join(root, 'master.srt'); const vtt = path.join(root, 'master.vtt'); const ass = path.join(root, 'master.ass');
  const r = runNode([path.join(ROOT, 'scripts/caption.mjs'), '--from-vo', spec, '--srt', srt, '--vtt', vtt, '--ass', ass]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(srt, 'utf8'), /真实旁白/);
  assert.doesNotMatch(fs.readFileSync(srt, 'utf8'), /画面文案/);
  assert.match(fs.readFileSync(vtt, 'utf8'), /^WEBVTT/);
  assert.match(fs.readFileSync(ass, 'utf8'), /\[Script Info\]/);
  const noVo = path.join(root, 'no-vo.json'); writeJson(noVo, { copy: { title: '只有画面文案' }, audio: { vo: [] } });
  const denied = runNode([path.join(ROOT, 'scripts/caption.mjs'), '--from-vo', noVo, '--srt', path.join(root, 'no.srt')]);
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /VO|voice|旁白/i);
});

await test('V4-07 legacy SRT bytes stay stable while windowsSafe output is opt-in', async () => {
  const { toSrt, toVtt } = await import('./caption.mjs');
  const doc = { segments: [{ start: 0.25, end: 1.85, text: '你好，世界。', words: [] }] };
  assert.equal(sha256(Buffer.from(toSrt(doc))), '3033533ef4c79a325f0e671f8cc1239dcaad1e8c10f0e3b2c244b4b84fc06e2c');
  assert.equal(sha256(Buffer.from(toSrt(doc, { windowsSafe: true }))), '624b9c1e4839e5aca9c39f15eea6b190a82ca5bac259cc73a0521dc067f72d87');
  assert.equal(sha256(Buffer.from(toVtt(doc))), '4a0fb8eba65a2e034258c98883e399bc4faccb5c50215fc3e48842b4b50896c5');
});

await test('V4-08 faster-whisper adapter records probability and runtime versions', () => {
  const root = path.join(TMP, 'asr-stub'); const pkg = path.join(root, 'faster_whisper');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, '__init__.py'), `__version__ = 'test-1.2.1'\nclass W:\n def __init__(self, word, start, end, probability):\n  self.word=word; self.start=start; self.end=end; self.probability=probability\nclass S:\n def __init__(self):\n  self.start=0.25; self.end=1.85; self.text=' 真实旁白'; self.words=[W('真实',0.25,0.75,0.98),W('旁白',0.75,1.85,0.97)]\nclass I:\n language='zh'; language_probability=0.99\nclass WhisperModel:\n def __init__(self, model, device=None, compute_type=None): self.model=model\n def transcribe(self, media, **kwargs):\n  yield S(), I()\n`);
  const media = path.join(root, 'vo.wav'); fs.writeFileSync(media, pcmWav());
  const out = path.join(root, 'asr.json');
  const env = { ...process.env, PYTHONPATH: pkg + path.delimiter + (process.env.PYTHONPATH || '') };
  const r = runPython([path.join(ROOT, 'scripts/asr_whisper.py'), '--media', media, '--model', 'tiny', '--device', 'cpu', '--language', 'zh', '--json', out], { cwd: root, env });
  assert.equal(r.status, 0, r.stderr);
  const doc = readJson(out);
  assert.equal(doc.segments[0].words[0].probability, 0.98);
  assert.equal(doc.wordTimestamps, true);
  assert.match(doc.engineVersion, /test-1\.2\.1/);
  assert.ok(doc.parameters.beam === 5);
  assert.ok(doc.parameters.vadFilter === true);
  assert.equal(doc.mediaSha256, sha256(fs.readFileSync(media)));
});

await test('V4-09 missing ASR engine is explicitly unavailable, never success', () => {
  const out = path.join(TMP, 'asr-unavailable.json');
  const r = runPython(['-S', path.join(ROOT, 'scripts/asr_whisper.py'), '--media', path.join(TMP, 'none.wav'), '--probe', '--json', out]);
  assert.equal(r.status, 2, r.stderr);
  const doc = readJson(out);
  assert.equal(doc.status, 'unavailable');
  assert.equal(doc.available, false);
  assert.match(doc.error.code, /E_ASR_ENV/);
});

await test('V4-10 caption cache key includes ASR engine and parameters', async () => {
  const { captionCacheKey } = await import('./caption.mjs');
  const base = { model: 'small', device: 'cpu', language: 'zh', beam: 5, vad: true, engineVersion: 'fw-1' };
  assert.equal(captionCacheKey('a'.repeat(64), base), captionCacheKey('a'.repeat(64), { ...base }));
  assert.notEqual(captionCacheKey('a'.repeat(64), base), captionCacheKey('a'.repeat(64), { ...base, beam: 1 }));
  assert.notEqual(captionCacheKey('a'.repeat(64), base), captionCacheKey('a'.repeat(64), { ...base, engineVersion: 'fw-2' }));
});

await test('V4-11 backend auto detection prefers installed neural CPU backend then synth', async () => {
  const { selectBackend } = await import('./voice.mjs');
  assert.equal(selectBackend('auto', { kokoro: true, sherpa: true, piper: true }), 'kokoro');
  assert.equal(selectBackend('auto', { sherpa: true, piper: true }), 'sherpa');
  assert.equal(selectBackend('auto', { piper: true }), 'piper');
  assert.equal(selectBackend('auto', {}), 'synth');
  assert.equal(selectBackend('synth', { kokoro: true }), 'synth');
  assert.throws(() => selectBackend('unknown', {}), /backend/i);
});

await test('V4-12 TTS synth is deterministic and writes a complete manifest', () => {
  const root = path.join(TMP, 'tts-determinism'); fs.mkdirSync(root, { recursive: true });
  const lines = path.join(root, 'lines.json'); writeJson(lines, legacyLines);
  const out1 = path.join(root, 'one.wav'); const out2 = path.join(root, 'two.wav');
  const man1 = path.join(root, 'one.manifest.json'); const man2 = path.join(root, 'two.manifest.json');
  for (const [out, man] of [[out1, man1], [out2, man2]]) {
    const r = runNode([path.join(ROOT, 'scripts/voice.mjs'), 'synth', '--lines', lines, '--backend', 'synth', '--seed', '7', '--out', out, '--manifest', man], { cwd: root });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.deepEqual(fs.readFileSync(out1), fs.readFileSync(out2));
  assert.deepEqual(fs.readFileSync(man1), fs.readFileSync(man2));
  assert.equal(sha256(fs.readFileSync(out1)), legacyWavSha);
  const manifest = readJson(man1);
  assert.equal(manifest.backend, 'synth');
  assert.equal(manifest.seed, 7);
  assert.equal(manifest.output.sha256, legacyWavSha);
  assert.ok(manifest.license);
  assert.ok(manifest.model);
  assert.ok(manifest.runtimeVersion);
});

await test('V4-13 subtitle style emits deterministic ASS metadata and word karaoke', async () => {
  const { renderAss, normalizeSubtitleStyle, splitSubtitleText } = await import('./subtitle-style.mjs');
  const style = normalizeSubtitleStyle({ font: 'Noto Sans CJK SC', fontSize: 54, outline: 2, position: 'top-safe', wordHighlight: true });
  const ass = renderAss(captionDoc, style);
  assert.match(ass, /\[V4\+ Styles\]/);
  assert.match(ass, /Style: Default,Noto Sans CJK SC,54/);
  assert.match(ass, /Outline,2/);
  assert.match(ass, /\\kf/);
  assert.match(ass, /真实旁白/);
  assert.equal(renderAss(captionDoc, style), ass);
  assert.deepEqual(splitSubtitleText('第一段内容，第二段内容继续。', { maxChars: 8, maxLines: 2 }), ['第一段内容，', '第二段内容继续。']);
  assert.deepEqual(splitSubtitleText('Hello world again', { maxChars: 8, maxLines: 2 }), ['Hello world', 'again']);
});

await test('V4-14 Canvas subtitle layer is off by default and pure when enabled', async () => {
  const { drawSubtitleLayer, captionStateAt, normalizeCaptionLayer } = await import('../templates/subtitle-layer.js');
  const cues = [{ start: 0.25, end: 1.85, text: '真实旁白', words: captionDoc.segments[0].words }];
  const calls = [];
  const ctx = new Proxy({}, { get(_t, prop) { if (prop === 'measureText') return (text) => ({ width: String(text).length * 20 }); return (...args) => calls.push([prop, ...args]); }, set() { return true; } });
  assert.deepEqual(drawSubtitleLayer(ctx, cues, 0.5, {}), []);
  assert.equal(calls.length, 0);
  const opts = normalizeCaptionLayer({ enabled: true, style: { position: 'top-safe' } });
  const drawn = drawSubtitleLayer(ctx, cues, 0.5, opts);
  assert.ok(drawn.length > 0);
  assert.equal(captionStateAt(cues, 0.5).wordIndex, 0);
  assert.equal(captionStateAt(cues, 1.0).wordIndex, 1);
  assert.equal(captionStateAt(cues, 2.0), null);
  assert.deepEqual(drawSubtitleLayer(ctx, cues, 0.5, opts), drawn);
  const source = fs.readFileSync(path.join(ROOT, 'templates/subtitle-layer.js'), 'utf8');
  assert.doesNotMatch(source, /Date\.now|Math\.random|requestAnimationFrame/);
});

await test('V4-15 CER/WER normalize punctuation and report unavailable without reference', async () => {
  const { computeCer, computeWer, normalizeSpeechText, analyzeVoiceCaptions } = await import('./qa-text.mjs');
  assert.equal(normalizeSpeechText('你好，世界！'), '你好世界');
  assert.equal(computeCer('你好世界', '你好世间'), 0.25);
  assert.equal(computeWer('hello world', 'hello there'), 0.5);
  const vo = [{ text: '你好世界', start: 0, duration: 1, words: [{ w: '你', t0: 0, t1: 0.5 }, { w: '好', t0: 0.5, t1: 1 }] }];
  const report = analyzeVoiceCaptions({ vo, references: [], highlightSamples: [{ wordIndex: 0, actualStart: 0.12 }, { wordIndex: 1, actualStart: 0.62 }] });
  const cer = report.checks.find((c) => c.name === 'CER');
  const wer = report.checks.find((c) => c.name === 'WER');
  assert.equal(cer.status, 'ADVISORY');
  assert.equal(cer.metric, null);
  assert.equal(wer.status, 'ADVISORY');
  assert.equal(wer.metric, null);
});

await test('V4-16 word-highlight drift has a hard 120ms boundary', async () => {
  const { analyzeVoiceCaptions } = await import('./qa-text.mjs');
  const vo = [{ text: '甲乙', start: 0, duration: 1, words: [{ w: '甲', t0: 0, t1: 0.5 }, { w: '乙', t0: 0.5, t1: 1 }] }];
  const atBoundary = analyzeVoiceCaptions({ vo, references: ['甲乙'], highlightSamples: [{ wordIndex: 0, actualStart: 0.12 }, { wordIndex: 1, actualStart: 0.62 }], thresholdMs: 120 });
  const drift = atBoundary.checks.find((c) => c.name === 'word highlight drift');
  assert.equal(drift.status, 'PASS');
  assert.equal(drift.maxDriftMs, 120);
  assert.equal(atBoundary.exit, 0);
  const over = analyzeVoiceCaptions({ vo, references: ['甲乙'], highlightSamples: [{ wordIndex: 0, actualStart: 0.1201 }, { wordIndex: 1, actualStart: 0.62 }], thresholdMs: 120 });
  assert.equal(over.checks.find((c) => c.name === 'word highlight drift').status, 'FAIL');
  assert.equal(over.exit, 1);
});

await test('V4-17 voice QA CLI fails above 120ms and writes evidence', () => {
  const root = path.join(TMP, 'qa-cli'); fs.mkdirSync(root, { recursive: true });
  const spec = path.join(root, 'spec.json');
  writeJson(spec, { audio: { vo: [{ text: '甲乙', start: 0, duration: 1, words: [{ w: '甲', t0: 0, t1: 0.5 }, { w: '乙', t0: 0.5, t1: 1 }] }] } });
  const samples = path.join(root, 'samples.json'); writeJson(samples, [{ wordIndex: 0, actualStart: 0.121 }, { wordIndex: 1, actualStart: 0.61 }]);
  const out = path.join(root, 'qa.json');
  const r = runNode([path.join(ROOT, 'scripts/qa-text.mjs'), '--voice', spec, '--highlight-samples', samples, '--json', out, '--strict']);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  const report = readJson(out);
  assert.equal(report.checks.find((c) => c.name === 'word highlight drift').status, 'FAIL');
  assert.equal(report.summary.fail, 1);
});

await test('V4-18 asset hash and word timestamps participate in stable spec hash', async () => {
  const { stableSpecHash } = await import('./lib/voice-assets.mjs');
  const a = { assets: [{ id: 'vo', kind: 'audio', path: 'a.wav', hash: 'a'.repeat(64) }], audio: { vo: [{ text: 'x', start: 0, words: [{ w: 'x', t0: 0, t1: 0.1 }] }] } };
  const b = structuredClone(a); b.audio.vo[0].words[0].t0 = 0.01;
  const c = structuredClone(a); c.assets[0].hash = 'b'.repeat(64);
  assert.equal(stableSpecHash(a), stableSpecHash(structuredClone(a)));
  assert.notEqual(stableSpecHash(a), stableSpecHash(b));
  assert.notEqual(stableSpecHash(a), stableSpecHash(c));
});

await test('V4-19 V4 CLIs run through Windows workspace aliases', () => {
  for (const script of ['qa-text.mjs', 'caption.mjs', 'voice.mjs']) {
    const r = runNode([path.join(ROOT, 'scripts', script), '--help']);
    assert.equal(r.status, 0, `${script}: ${r.stderr}`);
    assert.ok(r.stdout.length > 100, `${script} printed no help`);
  }
});

await test('V4-20 voice QA requires real samples and rejects NaN thresholds', () => {
  const root = path.join(TMP, 'qa-hard-gate'); fs.mkdirSync(root, { recursive: true });
  const spec = path.join(root, 'spec.json');
  writeJson(spec, { audio: { vo: [{ text: '甲', start: 0, duration: 0.5, words: [{ w: '甲', t0: 0, t1: 0.5 }] }] } });
  const missing = runNode([path.join(ROOT, 'scripts/qa-text.mjs'), '--voice', spec, '--json', path.join(root, 'qa.json'), '--strict']);
  assert.equal(missing.status, 1, missing.stderr + missing.stdout);
  assert.equal(readJson(path.join(root, 'qa.json')).checks.find((c) => c.name === 'word highlight drift').status, 'FAIL');
  const nan = runNode([path.join(ROOT, 'scripts/qa-text.mjs'), '--voice', spec, '--threshold-ms', 'NaN', '--strict']);
  assert.equal(nan.status, 2, nan.stderr + nan.stdout);
  assert.match(nan.stderr, /E_VOICE_QA_THRESHOLD/);
});

await test('V4-21 CER/WER remain advisory without calibrated thresholds', async () => {
  const { analyzeVoiceCaptions } = await import('./qa-text.mjs');
  const result = analyzeVoiceCaptions({ vo: [{ text: '完全错误' }], references: ['正确旁白'], highlightSamples: [] });
  assert.equal(result.checks.find((c) => c.name === 'CER').status, 'ADVISORY');
  assert.equal(result.checks.find((c) => c.name === 'WER').status, 'ADVISORY');
});

await test('V4-22 caption apply rejects invalid timestamps and missing assets without writing', () => {
  const root = path.join(TMP, 'caption-apply-hardening'); fs.mkdirSync(root, { recursive: true });
  const spec = path.join(root, 'spec.json');
  writeJson(spec, { assets: [{ id: 'vo-a', kind: 'audio', path: 'assets/vo/a.wav', hash: 'a'.repeat(64) }], audio: { vo: [] } });
  const original = fs.readFileSync(spec);
  const invalid = path.join(root, 'invalid.json');
  writeJson(invalid, { mediaSha256: 'a'.repeat(64), segments: [{ start: 'bad', end: 2, text: 'x' }] });
  const invalidRun = runNode([path.join(ROOT, 'scripts/caption.mjs'), '--apply', invalid, '--into', spec, '--replace-vo']);
  assert.equal(invalidRun.status, 2, invalidRun.stderr);
  assert.deepEqual(fs.readFileSync(spec), original);
  const noAsset = path.join(root, 'no-asset.json');
  writeJson(noAsset, { assets: [], audio: { vo: [] } });
  const valid = path.join(root, 'valid.json'); writeJson(valid, captionDoc);
  const missingAsset = runNode([path.join(ROOT, 'scripts/caption.mjs'), '--apply', valid, '--into', noAsset, '--replace-vo']);
  assert.equal(missingAsset.status, 2, missingAsset.stderr);
  assert.match(missingAsset.stderr, /E_VOICE_ASSET/);
});

await test('V4-23 repeated caption apply preserves the original backup', () => {
  const root = path.join(TMP, 'caption-backup'); fs.mkdirSync(root, { recursive: true });
  const spec = path.join(root, 'spec.json');
  writeJson(spec, { assets: [{ id: 'vo-a', kind: 'audio', path: 'assets/vo/a.wav', hash: 'a'.repeat(64) }], audio: { vo: [] } });
  const original = fs.readFileSync(spec, 'utf8');
  const cap = path.join(root, 'cap.json'); writeJson(cap, captionDoc);
  const args = [path.join(ROOT, 'scripts/caption.mjs'), '--apply', cap, '--into', spec, '--replace-vo'];
  assert.equal(runNode(args).status, 0);
  assert.equal(runNode(args).status, 0);
  assert.equal(fs.readFileSync(spec + '.bak', 'utf8'), original);
  assert.ok(fs.existsSync(spec + '.bak.1'));
});

await test('V4-24 truncated WAV metadata fails closed', async () => {
  const { readWavMetadata } = await import('./lib/voice-assets.mjs');
  const root = path.join(TMP, 'wav-truncated'); fs.mkdirSync(root, { recursive: true });
  const wav = pcmWav(); wav.writeUInt32LE(160000, 40);
  const file = path.join(root, 'truncated.wav'); fs.writeFileSync(file, wav);
  assert.throws(() => readWavMetadata(file), /truncated|chunk|RIFF/i);
});

await test('V4-25 multiple VO assets are mixed by absolute start time', async () => {
  const root = path.join(TMP, 'multi-vo'); fs.mkdirSync(path.join(root, 'assets', 'vo'), { recursive: true });
  const a = pcmWav({ seconds: 0.1, sampleRate: 16000, frequency: 440 });
  const b = pcmWav({ seconds: 0.1, sampleRate: 16000, frequency: 660 });
  fs.writeFileSync(path.join(root, 'assets', 'vo', 'a.wav'), a);
  fs.writeFileSync(path.join(root, 'assets', 'vo', 'b.wav'), b);
  const lines = [
    { text: '甲', start: 0, source: { kind: 'asset', path: 'assets/vo/a.wav', sha256: sha256(a) } },
    { text: '乙', start: 0.2, source: { kind: 'asset', path: 'assets/vo/b.wav', sha256: sha256(b) } },
  ];
  const linesFile = path.join(root, 'lines.json'); writeJson(linesFile, lines);
  const out = path.join(root, 'mix.wav');
  const r = runPython(['-I', path.join(ROOT, 'templates/synth_voice.py'), '--lines', linesFile, '--out', out], { cwd: root });
  assert.equal(r.status, 0, r.stderr);
  const meta = (await import('./lib/voice-assets.mjs')).readWavMetadata(out);
  assert.ok(meta.duration >= 0.29 && meta.duration <= 0.31, `duration=${meta.duration}`);
});

await test('V4-26 asset VO bypasses neural TTS and preserves source bytes', async () => {
  const { synthesizeVoice } = await import('./voice.mjs');
  const root = path.join(TMP, 'asset-bypass'); fs.mkdirSync(path.join(root, 'assets', 'vo'), { recursive: true });
  const wav = pcmWav({ seconds: 0.1, sampleRate: 16000 });
  const rel = 'assets/vo/source.wav'; fs.writeFileSync(path.join(root, rel), wav);
  const out = path.join(root, 'out.wav');
  const result = synthesizeVoice({
    backend: 'piper', root, out,
    lines: [{ text: '甲', start: 0, source: { kind: 'asset', path: rel, sha256: sha256(wav), license: 'CC0' } }],
    probes: { piper: true, executables: { piper: 'unused' }, models: { piper: 'unused' } },
  });
  assert.equal(result.backend, 'asset');
  assert.deepEqual(fs.readFileSync(out), wav);
});

await test('V4-27 subtitle outputs share text and clamp hostile styles', async () => {
  const { splitSubtitleText, renderAss, renderSrt } = await import('./subtitle-style.mjs');
  const { normalizeCaptionLayer } = await import('../templates/subtitle-layer.js');
  const lines = splitSubtitleText('甲'.repeat(100), { maxChars: 16, maxLines: 2 });
  assert.equal(lines.length, 2);
  assert.ok([...lines[1]].length <= 16);
  assert.match(lines[1], /…$/);
  const doc = { segments: [{ start: 0, end: 1, text: '真实旁白', words: [{ w: '真实', t0: 0, t1: 0.5 }, { w: '旁白', t0: 0.5, t1: 1 }] }] };
  const ass = renderAss(doc, { wordHighlight: true });
  const dialogue = ass.split('\n').find((line) => line.startsWith('Dialogue:'));
  assert.ok(dialogue);
  assert.equal(dialogue.replace(/\{\\kf\d+\}/g, ''), 'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,真实旁白');
  const srt = renderSrt(doc);
  assert.equal(srt.charCodeAt(0), 0xfeff);
  assert.match(srt, /\r\n/);
  const normalized = normalizeCaptionLayer({ enabled: true, style: { fontSize: -100, padding: -50, maxChars: 0 } });
  assert.equal(normalized.style.fontSize, 8);
  assert.equal(normalized.style.padding, 0);
  assert.equal(normalized.style.maxChars, 4);
});

await test('V4-28 voice import requires word timestamps', () => {
  const root = path.join(TMP, 'voice-import-words'); fs.mkdirSync(root, { recursive: true });
  const audio = path.join(root, 'vo.wav'); fs.writeFileSync(audio, pcmWav());
  const spec = path.join(root, 'spec.json'); writeJson(spec, { assets: [], audio: { vo: [] } });
  const r = runNode([path.join(ROOT, 'scripts/voice.mjs'), 'import', '--audio', audio, '--spec', spec, '--root', root, '--text', '旁白']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /E_VOICE_WORDS_REQUIRED/);
});

await test('V4-29 voice QA fails closed on missing words or incomplete sample coverage', async () => {
  const { analyzeVoiceCaptions } = await import('./qa-text.mjs');
  const noWords = analyzeVoiceCaptions({ vo: [{ text: '甲', start: 0, duration: 1 }] });
  assert.equal(noWords.exit, 1);
  assert.equal(noWords.checks.find((c) => c.name === 'vo word timestamps').status, 'FAIL');
  const partial = analyzeVoiceCaptions({
    vo: [{ text: '甲乙', start: 0, duration: 1, words: [{ w: '甲', t0: 0, t1: 0.5 }, { w: '乙', t0: 0.5, t1: 1 }] }],
    highlightSamples: [{ wordIndex: 0, actualStart: 0 }],
  });
  assert.equal(partial.exit, 1);
  assert.equal(partial.checks.find((c) => c.name === 'word highlight drift').status, 'FAIL');
});

await test('V4-30 caption apply rejects words outside their cue', () => {
  const root = path.join(TMP, 'caption-outside-cue'); fs.mkdirSync(root, { recursive: true });
  const spec = path.join(root, 'spec.json');
  writeJson(spec, { assets: [{ id: 'vo-a', kind: 'audio', path: 'assets/vo/a.wav', hash: 'a'.repeat(64) }], audio: { vo: [] } });
  const original = fs.readFileSync(spec);
  const cap = path.join(root, 'cap.json');
  writeJson(cap, { mediaSha256: 'a'.repeat(64), segments: [{ start: 0, end: 1, text: '甲', words: [{ w: '甲', t0: 5, t1: 6 }] }] });
  const r = runNode([path.join(ROOT, 'scripts/caption.mjs'), '--apply', cap, '--into', spec, '--replace-vo']);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(fs.readFileSync(spec), original);
});

await test('V4-31 caption apply rejects ambiguous duplicate-hash assets', () => {
  const root = path.join(TMP, 'caption-duplicate-hash'); fs.mkdirSync(root, { recursive: true });
  const spec = path.join(root, 'spec.json');
  writeJson(spec, { assets: [
    { id: 'a1', kind: 'audio', path: 'assets/vo/a1.wav', hash: 'a'.repeat(64) },
    { id: 'a2', kind: 'audio', path: 'assets/vo/a2.wav', hash: 'a'.repeat(64) },
  ], audio: { vo: [] } });
  const cap = path.join(root, 'cap.json'); writeJson(cap, captionDoc);
  const r = runNode([path.join(ROOT, 'scripts/caption.mjs'), '--apply', cap, '--into', spec, '--replace-vo']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /E_VOICE_ASSET/);
});

await test('V4-32 resolver never substitutes a different asset for a missing id', async () => {
  const { resolveVoiceAsset } = await import('./lib/voice-assets.mjs');
  const spec = { assets: [{ id: 'actual', kind: 'audio', path: 'a.wav', hash: 'a'.repeat(64) }] };
  assert.throws(() => resolveVoiceAsset(spec, { source: { kind: 'asset', assetId: 'missing', path: 'a.wav', sha256: 'a'.repeat(64) } }, process.cwd()), /asset not found/i);
});

await test('V4-33 voice import rejects empty words and invalid start without writing', () => {
  const root = path.join(TMP, 'voice-import-invalid'); fs.mkdirSync(root, { recursive: true });
  const audio = path.join(root, 'vo.wav'); fs.writeFileSync(audio, pcmWav());
  const spec = path.join(root, 'spec.json'); writeJson(spec, { assets: [], audio: { vo: [] } });
  const original = fs.readFileSync(spec);
  const words = path.join(root, 'words.json'); writeJson(words, {});
  const r = runNode([path.join(ROOT, 'scripts/voice.mjs'), 'import', '--audio', audio, '--spec', spec, '--root', root, '--text', '旁白', '--words', words, '--start', 'bad']);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(fs.readFileSync(spec), original);
});

await test('V4-34 long ASS cue is truncated like SRT', async () => {
  const { renderAss, renderSrt } = await import('./subtitle-style.mjs');
  const text = '甲'.repeat(100);
  const doc = { segments: [{ start: 0, end: 5, text, words: [{ w: '甲', t0: 0, t1: 5 }] }] };
  const ass = renderAss(doc, { maxChars: 16, maxLines: 2, wordHighlight: true });
  const dialogue = ass.split('\n').find((line) => line.startsWith('Dialogue:'));
  assert.ok(dialogue.includes('…'));
  assert.ok([...dialogue.replace(/\{\\kf\d+\}/g, '')].length < 100);
  assert.ok(renderSrt(doc, { maxChars: 16, maxLines: 2 }).includes('…'));
});

await test('V4-35 WAV blockAlign must match channels and bit depth', async () => {
  const { readWavMetadata } = await import('./lib/voice-assets.mjs');
  const root = path.join(TMP, 'wav-align'); fs.mkdirSync(root, { recursive: true });
  const wav = pcmWav(); wav.writeUInt16LE(1, 32); wav.writeUInt32LE(8000, 28);
  const file = path.join(root, 'bad-align.wav'); fs.writeFileSync(file, wav);
  assert.throws(() => readWavMetadata(file), /blockAlign/);
});

await test('V4-36 plan wires VO cues into Canvas render args and cache identity', async () => {
  const { buildPlanFromSpec } = await import('../templates/plan.mjs');
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
  spec.audio = { ...(spec.audio || {}), mood: 'electronic', bpm: 120, vo: [{ text: '真实旁白', start: 0, duration: 2, words: [{ w: '真实', t0: 0, t1: 1 }, { w: '旁白', t1: 2, t0: 1 }] }] };
  spec.render = { ...(spec.render || {}), captions: { enabled: true, style: { fontSize: 48 } } };
  const first = buildPlanFromSpec(spec, { root: ROOT, outDir: 'out/v4-caption-a' });
  assert.equal(first.issues.filter((issue) => issue.level === 'error').length, 0, JSON.stringify(first.issues));
  assert.ok(first.plan.segments.some((segment) => (segment.renderArgs || []).includes('--caption-config')));
  spec.render.captions.style.fontSize = 64;
  const second = buildPlanFromSpec(spec, { root: ROOT, outDir: 'out/v4-caption-b' });
  assert.ok(first.plan.segments.some((segment, index) => segment.hash !== second.plan.segments[index]?.hash));
});

await test('V4-37 renderer identity includes caption configuration', async () => {
  const { renderIdentity } = await import('../templates/render-segment.mjs');
  const a = renderIdentity([], { captionConfig: { enabled: true, cues: [{ start: 0, end: 1, text: '甲' }] } });
  const b = renderIdentity([], { captionConfig: { enabled: true, cues: [{ start: 0, end: 1, text: '乙' }] } });
  assert.notDeepEqual(a.captionConfig, b.captionConfig);
});

await test('V4-38 delivery subtitles prefer VO and use stable spec hash', async () => {
  const { stableSpecHash } = await import('./lib/voice-assets.mjs');
  const root = path.join(TMP, 'deliver-vo'); fs.mkdirSync(root, { recursive: true });
  const outDir = path.join(root, 'out'); fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'master.mp4'), Buffer.from('not-real-but-present'));
  const spec = {
    meta: { title: '画面文案', locale: 'zh-CN' },
    copy: { title: '画面文案' },
    audio: { vo: [{ text: '真实旁白', start: 0, duration: 1, words: [{ w: '真实', t0: 0, t1: 0.5 }, { w: '旁白', t0: 0.5, t1: 1 }] }] },
    render: { outDir: 'out', captions: { enabled: true, style: { fontSize: 48 } } },
  };
  const specPath = path.join(root, 'spec.json'); writeJson(specPath, spec);
  const r = runNode([path.join(ROOT, 'scripts/deliver.mjs'), '--spec', specPath, '--root', root, '--outdir', outDir]);
  assert.equal(r.status, 0, r.stderr);
  const srt = fs.readFileSync(path.join(outDir, 'master.srt'), 'utf8');
  assert.match(srt, /真实旁白/);
  assert.doesNotMatch(srt, /画面文案/);
  assert.ok(fs.existsSync(path.join(outDir, 'master.ass')));
  const manifest = readJson(path.join(outDir, 'delivery.json'));
  assert.equal(manifest.specHash, stableSpecHash(spec).slice(0, 12));
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`[test-voice-captions] ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);

// ── V4 cancellation / timeout regression slice ─────────────────────────────
// These tests intentionally use local child-process stubs. They never download a
// model, launch Chrome, or invoke a real FFmpeg render.
const CANCEL_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-v4-cancel-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function makeWrapper(dir, name, script) {
  const win = process.platform === 'win32';
  const file = path.join(dir, name + (win ? '.cmd' : '.sh'));
  writeText(file, win
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  if (!win) fs.chmodSync(file, 0o755);
  return file;
}

async function waitForFile(file, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    await sleep(25);
  }
  return false;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForDead(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && pidAlive(pid)) await sleep(25);
  if (pidAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  return !pidAlive(pid);
}

function runNodeAsync(args, { env = {}, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let stdout = ''; let stderr = ''; let settled = false;
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      finish(new Error(`test child timed out: ${stdout}\n${stderr}`));
    }, timeout);
    child.on('error', (error) => finish(error));
    child.on('close', (status, signal) => finish(null, { status, signal, stdout, stderr }));
  });
}

function treeStubSource() {
  return String.raw`const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const ready = process.env.CVS_STUB_READY;
if (args.includes('--probe')) {
  process.stdout.write(JSON.stringify({ engineVersion: 'stub-1', ctranslate2Version: 'stub-2' }));
  process.exit(0);
}
if (ready) fs.writeFileSync(ready, JSON.stringify({ pid: process.pid, args }));
if (process.env.CVS_STUB_CHILD === '1') {
  const child = spawn(process.execPath, ['-e', "const fs=require('node:fs');fs.writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)", ready + '.child'], { stdio: 'ignore' });
  child.unref();
}
if (process.env.CVS_STUB_EXIT_AFTER) {
  setTimeout(() => process.exit(Number(process.env.CVS_STUB_EXIT_AFTER)), Number(process.env.CVS_STUB_DELAY || 2000));
} else {
  setInterval(() => {}, 1000);
}
`;
}

function asrSuccessStubSource() {
  return String.raw`const fs = require('node:fs');
const crypto = require('node:crypto');
const args = process.argv.slice(2);
if (args.includes('--probe')) {
  process.stdout.write(JSON.stringify({ engineVersion: 'stub-ok', ctranslate2Version: 'stub-ok' }));
  process.exit(0);
}
const media = args[args.indexOf('--media') + 1];
const mediaSha256 = crypto.createHash('sha256').update(fs.readFileSync(media)).digest('hex');
process.stdout.write(JSON.stringify({
  status: 'ok', available: true, engine: 'faster-whisper', engineVersion: 'stub-ok',
  ctranslate2Version: 'stub-ok', mediaSha256, language: 'zh', wordTimestamps: true,
  segments: [{ start: 0, end: 1, text: 'stub 旁白', words: [{ w: 'stub', t0: 0, t1: 0.4, probability: 0.99 }, { w: '旁白', t0: 0.4, t1: 1, probability: 0.98 }] }]
}));
`;
}

await test('V4-39 async process runner rejects a pre-aborted signal without spawning', async () => {
  const { runProcess } = await import('./lib/process-tree.mjs');
  const marker = path.join(CANCEL_TMP, 'pre-aborted-marker');
  await assert.rejects(
    runProcess(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'bad')`], {
      signal: AbortSignal.abort(new Error('stop before spawn')),
    }),
    (error) => error.name === 'AbortError' && error.code === 'ABORT_ERR',
  );
  assert.equal(fs.existsSync(marker), false);
});

await test('V4-40 async process timeout kills and awaits the whole process tree', async () => {
  const { runProcess } = await import('./lib/process-tree.mjs');
  const root = path.join(CANCEL_TMP, 'process-tree'); fs.mkdirSync(root, { recursive: true });
  const stub = path.join(root, 'tree-stub.cjs'); writeText(stub, treeStubSource());
  const ready = path.join(root, 'ready.json');
  try {
    await assert.rejects(
      runProcess(process.execPath, [stub], {
        env: { ...process.env, CVS_STUB_READY: ready, CVS_STUB_CHILD: '1' },
        timeoutMs: 2000,
      }),
      (error) => error.name === 'TimeoutError' && error.code === 'ETIMEDOUT',
    );
    assert.equal(await waitForFile(ready), true, 'stub never became ready');
    const parentPid = Number(readJson(ready).pid);
    const childPid = Number(fs.readFileSync(ready + '.child', 'utf8'));
    assert.ok(Number.isInteger(parentPid) && parentPid > 0);
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    assert.equal(await waitForDead(parentPid), true, `parent ${parentPid} survived timeout`);
    assert.equal(await waitForDead(childPid), true, `grandchild ${childPid} survived timeout`);
  } finally {
    if (fs.existsSync(ready)) {
      const parentPid = Number(readJson(ready).pid);
      if (Number.isInteger(parentPid) && pidAlive(parentPid)) await waitForDead(parentPid, 1000);
    }
    if (fs.existsSync(ready + '.child')) {
      const childPid = Number(fs.readFileSync(ready + '.child', 'utf8'));
      if (Number.isInteger(childPid) && pidAlive(childPid)) await waitForDead(childPid, 1000);
    }
  }
});

await test('V4-41 CLI signal scope forwards SIGINT and SIGTERM to AbortSignal', async () => {
  const { createSignalScope } = await import('./lib/process-tree.mjs');
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const before = process.listenerCount(signal);
    const scope = createSignalScope();
    try {
      assert.equal(process.listenerCount(signal), before + 1);
      process.emit(signal);
      assert.equal(scope.signal.aborted, true, `${signal} did not abort`);
      assert.equal(scope.reason, signal);
    } finally {
      scope.dispose();
    }
    assert.equal(process.listenerCount(signal), before);
  }
});

await test('V4-42 caption CLI timeout cancels ASR, kills its tree, and leaves no caption artifacts', async () => {
  const root = path.join(CANCEL_TMP, 'caption-timeout'); fs.mkdirSync(root, { recursive: true });
  const media = path.join(root, 'media.wav'); fs.writeFileSync(media, pcmWav());
  const stub = path.join(root, 'asr-stub.cjs'); writeText(stub, treeStubSource());
  const python = makeWrapper(root, 'python-stub', stub);
  const ready = path.join(root, 'asr-ready.json');
  const requestedSrt = path.join(root, 'requested.srt');
  const cacheDir = path.join(ROOT, 'out', 'captions');
  const before = new Set(fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : []);
  const result = await runNodeAsync([
    path.join(ROOT, 'scripts/caption.mjs'), media, '--out', requestedSrt, '--timeout', '4000',
  ], { env: { PYTHON: python, CVS_STUB_READY: ready, CVS_STUB_CHILD: '1' } });
  assert.equal(result.status, 124, result.stderr + result.stdout);
  assert.match(result.stderr, /timed out|timeout|超时/i);
  assert.equal(await waitForFile(ready), true, 'ASR stub never started');
  const parentPid = Number(readJson(ready).pid);
  const childPid = Number(fs.readFileSync(ready + '.child', 'utf8'));
  assert.equal(await waitForDead(parentPid), true, `ASR parent ${parentPid} survived`);
  assert.equal(await waitForDead(childPid), true, `ASR grandchild ${childPid} survived`);
  assert.equal(fs.existsSync(requestedSrt), false);
  const after = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
  assert.deepEqual(after.filter((name) => !before.has(name)), [], 'cancelled ASR left cache/srt/vtt files');
});

await test('V4-43 caption CLI completes a deterministic ASR stub with async timeout enabled', async () => {
  const root = path.join(CANCEL_TMP, 'caption-success'); fs.mkdirSync(root, { recursive: true });
  const media = path.join(root, 'media.wav'); fs.writeFileSync(media, pcmWav());
  const stub = path.join(root, 'asr-success.cjs'); writeText(stub, asrSuccessStubSource());
  const python = makeWrapper(root, 'python-success', stub);
  const requestedSrt = path.join(root, 'requested.srt');
  const result = await runNodeAsync([
    path.join(ROOT, 'scripts/caption.mjs'), media, '--out', requestedSrt, '--timeout', '5000', '--json',
  ], { env: { PYTHON: python } });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(payload.ok, true);
  assert.equal(payload.segments, 1);
  assert.match(fs.readFileSync(requestedSrt, 'utf8'), /stub 旁白/);
  assert.equal(readJson(payload.json).mediaSha256, sha256(fs.readFileSync(media)));
});

await test('V4-44 voice synth CLI timeout removes staged WAV, timing, manifest, and temp dirs', async () => {
  const root = path.join(CANCEL_TMP, 'voice-synth-timeout'); fs.mkdirSync(root, { recursive: true });
  const lines = path.join(root, 'lines.json'); writeJson(lines, legacyLines);
  const stub = path.join(root, 'synth-stub.cjs'); writeText(stub, treeStubSource());
  const python = makeWrapper(root, 'python-synth-stub', stub);
  const ready = path.join(root, 'synth-ready.json');
  const out = path.join(root, 'vo.wav'); const timing = path.join(root, 'timing.json'); const manifest = path.join(root, 'manifest.json');
  const result = await runNodeAsync([
    path.join(ROOT, 'scripts/voice.mjs'), 'synth', '--lines', lines, '--backend', 'synth', '--out', out,
    '--timing', timing, '--manifest', manifest, '--timeout', '4000',
  ], { env: { PYTHON: python, CVS_STUB_READY: ready, CVS_STUB_CHILD: '1' } });
  assert.equal(result.status, 124, result.stderr + result.stdout);
  assert.match(result.stderr, /timed out|timeout|超时/i);
  assert.equal(await waitForFile(ready), true, 'synth stub never started');
  const parentPid = Number(readJson(ready).pid);
  const childPid = Number(fs.readFileSync(ready + '.child', 'utf8'));
  assert.equal(await waitForDead(parentPid), true, `synth parent ${parentPid} survived`);
  assert.equal(await waitForDead(childPid), true, `synth grandchild ${childPid} survived`);
  for (const file of [out, timing, manifest]) assert.equal(fs.existsSync(file), false, `partial ${path.basename(file)} left behind`);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('.voice-')), [], 'staged voice temp dir left behind');
});

await test('V4-45 piper, kokoro, and sherpa CLI timeouts all cancel and clean staged outputs', async () => {
  for (const backend of ['piper', 'kokoro', 'sherpa']) {
    const root = path.join(CANCEL_TMP, `voice-${backend}-timeout`); fs.mkdirSync(root, { recursive: true });
    const lines = path.join(root, 'lines.json'); writeJson(lines, legacyLines);
    const stub = path.join(root, `${backend}-stub.cjs`); writeText(stub, treeStubSource());
    const exe = makeWrapper(root, `${backend}-stub`, stub);
    const ready = path.join(root, 'ready.json');
    const out = path.join(root, 'vo.wav'); const timing = path.join(root, 'timing.json'); const manifest = path.join(root, 'manifest.json');
    const env = {
      [`CVS_${backend.toUpperCase()}_EXE`]: exe,
      [`CVS_${backend.toUpperCase()}_MODEL`]: 'stub-model',
      CVS_STUB_READY: ready, CVS_STUB_DELAY: '8000', CVS_STUB_EXIT_AFTER: '1',
    };
    const result = await runNodeAsync([
      path.join(ROOT, 'scripts/voice.mjs'), 'synth', '--lines', lines, '--backend', backend, '--out', out,
      '--timing', timing, '--manifest', manifest, '--timeout', '4000',
    ], { env });
    assert.equal(result.status, 124, `${backend}: ${result.stderr}${result.stdout}`);
    assert.equal(await waitForFile(ready), true, `${backend} stub never started`);
    for (const file of [out, timing, manifest]) assert.equal(fs.existsSync(file), false, `${backend} left partial ${path.basename(file)}`);
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('.voice-')), [], `${backend} left staged temp dir`);
  }
});

await test('V4-46 ffmpeg mix CLI timeout cancels the mixer and leaves no partial voice bundle', async () => {
  const root = path.join(CANCEL_TMP, 'voice-mix-timeout'); fs.mkdirSync(path.join(root, 'assets', 'vo'), { recursive: true });
  const a = pcmWav({ seconds: 0.1, sampleRate: 16000, frequency: 440 });
  const b = pcmWav({ seconds: 0.1, sampleRate: 16000, frequency: 660 });
  fs.writeFileSync(path.join(root, 'assets', 'vo', 'a.wav'), a);
  fs.writeFileSync(path.join(root, 'assets', 'vo', 'b.wav'), b);
  const lines = path.join(root, 'lines.json');
  writeJson(lines, [
    { text: '甲', start: 0, source: { kind: 'asset', path: 'assets/vo/a.wav', sha256: sha256(a) } },
    { text: '乙', start: 0.2, source: { kind: 'asset', path: 'assets/vo/b.wav', sha256: sha256(b) } },
  ]);
  const stub = path.join(root, 'ffmpeg-stub.cjs'); writeText(stub, treeStubSource());
  const ffmpeg = makeWrapper(root, 'ffmpeg-stub', stub);
  const ready = path.join(root, 'ffmpeg-ready.json');
  const out = path.join(root, 'mix.wav'); const timing = path.join(root, 'timing.json'); const manifest = path.join(root, 'manifest.json');
  const result = await runNodeAsync([
    path.join(ROOT, 'scripts/voice.mjs'), 'synth', '--lines', lines, '--backend', 'synth', '--root', root, '--out', out,
    '--timing', timing, '--manifest', manifest, '--timeout', '4000',
  ], { env: { FFMPEG: ffmpeg, CVS_STUB_READY: ready, CVS_STUB_DELAY: '8000', CVS_STUB_EXIT_AFTER: '1' } });
  assert.equal(result.status, 124, result.stderr + result.stdout);
  assert.equal(await waitForFile(ready), true, 'ffmpeg stub never started');
  for (const file of [out, timing, manifest]) assert.equal(fs.existsSync(file), false, `mix left partial ${path.basename(file)}`);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('.voice-')), [], 'mix left staged temp dir');
});

await test('V4-47 synthesizeVoiceAsync preserves legacy bytes while synchronous API remains available', async () => {
  const voice = await import('./voice.mjs');
  assert.equal(typeof voice.synthesizeVoice, 'function');
  assert.equal(typeof voice.synthesizeVoiceAsync, 'function');
  const root = path.join(CANCEL_TMP, 'voice-async-success'); fs.mkdirSync(root, { recursive: true });
  const asyncOut = path.join(root, 'async.wav'); const asyncTiming = path.join(root, 'async-timing.json'); const asyncManifest = path.join(root, 'async-manifest.json');
  const asyncResult = await voice.synthesizeVoiceAsync({
    backend: 'synth', lines: legacyLines, out: asyncOut, timing: asyncTiming, manifest: asyncManifest,
    python: PYTHON, probes: { synth: true },
  });
  assert.equal(sha256(fs.readFileSync(asyncOut)), legacyWavSha);
  assert.equal(asyncResult.output.sha256, legacyWavSha);
  assert.equal(readJson(asyncManifest).backend, 'synth');
  assert.ok(fs.existsSync(asyncTiming));
  const syncOut = path.join(root, 'sync.wav');
  const syncResult = voice.synthesizeVoice({ backend: 'synth', lines: legacyLines, out: syncOut, python: PYTHON, probes: { synth: true } });
  assert.equal(syncResult.output.sha256, legacyWavSha);
  assert.deepEqual(fs.readFileSync(syncOut), fs.readFileSync(asyncOut));
});

await test('V4-48 abort after spawn kills and awaits the whole process tree', async () => {
  const { runProcess } = await import('./lib/process-tree.mjs');
  const root = path.join(CANCEL_TMP, 'process-abort'); fs.mkdirSync(root, { recursive: true });
  const stub = path.join(root, 'tree-stub.cjs'); writeText(stub, treeStubSource());
  const ready = path.join(root, 'ready.json');
  const controller = new AbortController();
  const pending = runProcess(process.execPath, [stub], {
    env: { ...process.env, CVS_STUB_READY: ready, CVS_STUB_CHILD: '1' }, signal: controller.signal,
  });
  assert.equal(await waitForFile(ready), true, 'stub never became ready');
  // Slow runners can take a moment to spawn the grandchild stub; wait for its
  // marker before aborting so the process-tree assertion has a real tree to kill.
  assert.equal(await waitForFile(ready + '.child'), true, 'stub grandchild never became ready');
  controller.abort('SIGTERM');
  await assert.rejects(pending, (error) => error.name === 'AbortError' && error.code === 'ABORT_ERR');
  const parentPid = Number(readJson(ready).pid);
  const childPid = Number(fs.readFileSync(ready + '.child', 'utf8'));
  assert.equal(await waitForDead(parentPid), true, `parent ${parentPid} survived abort`);
  assert.equal(await waitForDead(childPid), true, `grandchild ${childPid} survived abort`);
});

await test('V4-49 synthesizeVoiceAsync honors AbortSignal and cleans staged outputs', async () => {
  const { synthesizeVoiceAsync } = await import('./voice.mjs');
  const root = path.join(CANCEL_TMP, 'voice-async-abort'); fs.mkdirSync(root, { recursive: true });
  const stub = path.join(root, 'synth-stub.cjs'); writeText(stub, treeStubSource());
  const python = makeWrapper(root, 'python-abort-stub', stub);
  const ready = path.join(root, 'ready.json');
  const out = path.join(root, 'vo.wav'); const timing = path.join(root, 'timing.json'); const manifest = path.join(root, 'manifest.json');
  const controller = new AbortController();
  const pending = synthesizeVoiceAsync({
    backend: 'synth', lines: legacyLines, out, timing, manifest, python,
    probes: { synth: true }, env: { ...process.env, CVS_STUB_READY: ready, CVS_STUB_CHILD: '1' }, signal: controller.signal,
  });
  assert.equal(await waitForFile(ready), true, 'synth stub never became ready');
  controller.abort('SIGINT');
  await assert.rejects(pending, (error) => error.name === 'AbortError' && error.code === 'ABORT_ERR');
  for (const file of [out, timing, manifest]) assert.equal(fs.existsSync(file), false, `abort left partial ${path.basename(file)}`);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('.voice-')), [], 'abort left staged temp dir');
});

await test('V4-50 Windows cmd stubs preserve metacharacters without shell injection', async () => {
  const { runProcess } = await import('./lib/process-tree.mjs');
  const root = path.join(CANCEL_TMP, 'cmd-escape'); fs.mkdirSync(root, { recursive: true });
  const stub = path.join(root, 'args.cjs');
  writeText(stub, "require('node:fs').writeFileSync(process.env.CVS_STUB_ARGS, JSON.stringify(process.argv.slice(2)));\n");
  const wrapper = makeWrapper(root, 'args-stub', stub);
  const argsFile = path.join(root, 'args.json'); const injected = path.join(root, 'injected');
  const hostile = `safe&echo injected>${injected}`;
  const result = await runProcess(wrapper, [hostile], { env: { ...process.env, CVS_STUB_ARGS: argsFile } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), [hostile]);
  assert.equal(fs.existsSync(injected), false, 'cmd metacharacters escaped the stub wrapper');
});

await test('V4-51 deterministic external TTS and ffmpeg mix stubs still complete successfully', async () => {
  const templateWav = path.join(CANCEL_TMP, 'template.wav'); fs.writeFileSync(templateWav, pcmWav({ seconds: 0.1, sampleRate: 16000 }));
  const stubSource = String.raw`const fs = require('node:fs');
const args = process.argv.slice(2);
const backend = process.env.CVS_STUB_BACKEND;
let out;
if (backend === 'piper') out = args[args.indexOf('-f') + 1];
else if (backend === 'kokoro') out = args[args.indexOf('--out') + 1];
else if (backend === 'sherpa') out = args[args.indexOf('--output-wav') + 1];
else if (backend === 'ffmpeg') out = args[args.length - 1];
if (!out) process.exit(3);
fs.copyFileSync(process.env.CVS_STUB_WAV, out);
`;
  for (const backend of ['piper', 'kokoro', 'sherpa']) {
    const root = path.join(CANCEL_TMP, `voice-${backend}-success`); fs.mkdirSync(root, { recursive: true });
    const lines = path.join(root, 'lines.json'); writeJson(lines, legacyLines);
    const stub = path.join(root, `${backend}-stub.cjs`); writeText(stub, stubSource);
    const exe = makeWrapper(root, `${backend}-stub`, stub);
    const out = path.join(root, 'vo.wav'); const timing = path.join(root, 'timing.json'); const manifest = path.join(root, 'manifest.json');
    const env = {
      [`CVS_${backend.toUpperCase()}_EXE`]: exe, [`CVS_${backend.toUpperCase()}_MODEL`]: 'stub-model',
      CVS_STUB_BACKEND: backend, CVS_STUB_WAV: templateWav,
    };
    const result = await runNodeAsync([
      path.join(ROOT, 'scripts/voice.mjs'), 'synth', '--lines', lines, '--backend', backend, '--out', out,
      '--timing', timing, '--manifest', manifest, '--timeout', '5000',
    ], { env });
    assert.equal(result.status, 0, `${backend}: ${result.stderr}${result.stdout}`);
    assert.equal(sha256(fs.readFileSync(out)), sha256(fs.readFileSync(templateWav)));
    assert.equal(readJson(manifest).backend, backend);
    assert.ok(fs.existsSync(timing));
  }

  const root = path.join(CANCEL_TMP, 'voice-mix-success'); fs.mkdirSync(path.join(root, 'assets', 'vo'), { recursive: true });
  const a = pcmWav({ seconds: 0.1, sampleRate: 16000, frequency: 440 });
  const b = pcmWav({ seconds: 0.1, sampleRate: 16000, frequency: 660 });
  fs.writeFileSync(path.join(root, 'assets', 'vo', 'a.wav'), a);
  fs.writeFileSync(path.join(root, 'assets', 'vo', 'b.wav'), b);
  const lines = path.join(root, 'lines.json');
  writeJson(lines, [
    { text: '甲', start: 0, source: { kind: 'asset', path: 'assets/vo/a.wav', sha256: sha256(a) } },
    { text: '乙', start: 0.2, source: { kind: 'asset', path: 'assets/vo/b.wav', sha256: sha256(b) } },
  ]);
  const stub = path.join(root, 'ffmpeg-stub.cjs'); writeText(stub, stubSource);
  const ffmpeg = makeWrapper(root, 'ffmpeg-stub', stub);
  const out = path.join(root, 'mix.wav'); const timing = path.join(root, 'timing.json'); const manifest = path.join(root, 'manifest.json');
  const result = await runNodeAsync([
    path.join(ROOT, 'scripts/voice.mjs'), 'synth', '--lines', lines, '--backend', 'synth', '--root', root, '--out', out,
    '--timing', timing, '--manifest', manifest, '--timeout', '5000',
  ], { env: { FFMPEG: ffmpeg, CVS_STUB_BACKEND: 'ffmpeg', CVS_STUB_WAV: templateWav } });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(readJson(manifest).backend, 'asset');
  assert.equal(readJson(timing).length, 2);
  assert.equal(sha256(fs.readFileSync(out)), sha256(fs.readFileSync(templateWav)));
});

fs.rmSync(CANCEL_TMP, { recursive: true, force: true });
console.log(`[test-voice-captions] final: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
