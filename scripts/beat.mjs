#!/usr/bin/env node
/** cvs beat — bounded deterministic BPM/offset analysis, frozen into audio.beats. */
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256File, canonicalPath, assertDistinctPaths, atomicWriteFileSync, probeAudio } from './lib/audio-assets.mjs';

export const ANALYZER_VERSION = 'cvs-lightweight-onset-2.0';
const DEFAULT_MIN_CONFIDENCE = 0.12;

function usage() {
  console.log(`cvs beat <audio> [--out analysis.json] [--sr 22050] [--hop 128]
  [--expected-bpm 120] [--max-duration 600] [--timeout-ms 20000] [--min-confidence 0.12]
Writes schema-compatible audio.beats JSON; diagnostic raw/folded metadata goes to <out>.meta.json.
Low-confidence/no-analysis exits 15 and never freezes bpm:null.`);
}

function parseArgs(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) return { help: true };
  const out = {
    input: null, out: null, sr: 22050, hop: 128, expectedBpm: null,
    maxDuration: 600, timeoutMs: 20000, minConfidence: DEFAULT_MIN_CONFIDENCE,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') out.out = argv[++i];
    else if (arg === '--sr') out.sr = Number(argv[++i]);
    else if (arg === '--hop') out.hop = Number(argv[++i]);
    else if (arg === '--expected-bpm') out.expectedBpm = Number(argv[++i]);
    else if (arg === '--max-duration') out.maxDuration = Number(argv[++i]);
    else if (arg === '--timeout-ms') out.timeoutMs = Number(argv[++i]);
    else if (arg === '--min-confidence') out.minConfidence = Number(argv[++i]);
    else if (!arg.startsWith('--') && !out.input) out.input = arg;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!out.input) throw new Error('audio path is required');
  if (!fs.existsSync(out.input) || !fs.statSync(out.input).isFile()) throw new Error(`audio not found: ${out.input}`);
  if (!Number.isInteger(out.sr) || out.sr < 8000 || out.sr > 48000) throw new Error('--sr must be an integer in 8000..48000');
  if (!Number.isInteger(out.hop) || out.hop < 64 || out.hop > 2048) throw new Error('--hop must be an integer in 64..2048');
  if (out.expectedBpm != null && (!Number.isFinite(out.expectedBpm) || out.expectedBpm < 30 || out.expectedBpm > 300)) {
    throw new Error('--expected-bpm must be in 30..300');
  }
  if (!Number.isFinite(out.maxDuration) || out.maxDuration < 1 || out.maxDuration > 3600) throw new Error('--max-duration must be in 1..3600 seconds');
  if (!Number.isInteger(out.timeoutMs) || out.timeoutMs < 1000 || out.timeoutMs > 120000) throw new Error('--timeout-ms must be an integer in 1000..120000');
  if (!Number.isFinite(out.minConfidence) || out.minConfidence < 0 || out.minConfidence > 1) throw new Error('--min-confidence must be in 0..1');
  out.input = canonicalPath(out.input);
  if (out.out) out.out = canonicalPath(out.out);
  assertDistinctPaths([['input', out.input], ...(out.out ? [['output', out.out]] : [])]);
  return out;
}

function decodeMono(file, sr, options = {}) {
  const ffmpeg = process.env.FFMPEG || 'ffmpeg';
  const maxDuration = options.maxDuration ?? 600;
  const timeoutMs = options.timeoutMs ?? 20000;
  const probe = probeAudio(file);
  const duration = Number(probe?.format?.duration);
  if (Number.isFinite(duration) && duration > maxDuration + 1e-6) {
    throw new Error(`audio exceeds maximum duration ${maxDuration}s (got ${duration.toFixed(3)}s)`);
  }
  const result = spawnSync(ffmpeg, [
    '-v', 'error', '-i', file, '-t', String(maxDuration), '-ac', '1', '-ar', String(sr), '-f', 'f32le', '-',
  ], {
    encoding: null,
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
    timeout: timeoutMs,
  });
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') throw new Error(`ffmpeg decode timed out after ${timeoutMs}ms`);
    throw result.error;
  }
  if (result.status !== 0) throw new Error(`ffmpeg decode failed: ${result.stderr?.toString('utf8') || result.status}`);
  const usable = result.stdout.length - (result.stdout.length % 4);
  return new Float32Array(result.stdout.buffer, result.stdout.byteOffset, usable / 4);
}

export function onsetEnvelope(samples, hop) {
  const frame = hop * 2;
  const count = Math.max(1, Math.floor(samples.length / hop));
  const rms = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const start = i * hop;
    const end = Math.min(samples.length, start + frame);
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j] * samples[j];
    rms[i] = Math.sqrt(sum / Math.max(1, end - start));
  }
  const raw = new Float64Array(count);
  for (let i = 1; i < count; i++) raw[i] = Math.max(0, rms[i] - rms[i - 1]);
  // The first frame is an onset too (silence -> signal); dropping it biases short clips to half-time.
  raw[0] = rms[0];
  const smooth = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    let sum = 0, weight = 0;
    for (let k = -1; k <= 1; k++) {
      const j = i + k;
      if (j >= 0 && j < count) { sum += raw[j] * (k === 0 ? 2 : 1); weight += k === 0 ? 2 : 1; }
    }
    smooth[i] = sum / weight;
  }
  let max = 0;
  for (const value of smooth) max = Math.max(max, value);
  if (max > 0) for (let i = 0; i < count; i++) smooth[i] /= max;
  return smooth;
}

function fft(real, imag, inverse = false) {
  const n = real.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [real[i], real[j]] = [real[j], real[i]];
      [imag[i], imag[j]] = [imag[j], imag[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (inverse ? 2 : -2) * Math.PI / len;
    const wLenReal = Math.cos(angle), wLenImag = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wReal = 1, wImag = 0;
      for (let j = 0; j < len / 2; j++) {
        const even = i + j, odd = even + len / 2;
        const oddReal = real[odd] * wReal - imag[odd] * wImag;
        const oddImag = real[odd] * wImag + imag[odd] * wReal;
        real[odd] = real[even] - oddReal;
        imag[odd] = imag[even] - oddImag;
        real[even] += oddReal;
        imag[even] += oddImag;
        const nextReal = wReal * wLenReal - wImag * wLenImag;
        wImag = wReal * wLenImag + wImag * wLenReal;
        wReal = nextReal;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { real[i] /= n; imag[i] /= n; }
}

/** FFT autocorrelation: O(n log n), safe for five-minute onset envelopes. */
export function autocorrelation(env) {
  const n = env.length;
  if (!n) return new Float64Array(0);
  let size = 1;
  while (size < n * 2) size <<= 1;
  const real = new Float64Array(size);
  const imag = new Float64Array(size);
  const mean = env.reduce((sum, value) => sum + value, 0) / n;
  for (let i = 0; i < n; i++) real[i] = env[i] - mean;
  fft(real, imag, false);
  for (let i = 0; i < size; i++) {
    real[i] = real[i] * real[i] + imag[i] * imag[i];
    imag[i] = 0;
  }
  fft(real, imag, true);
  const ac = new Float64Array(n);
  for (let i = 0; i < n; i++) ac[i] = real[i] / size;
  return ac;
}

function refinePeak(ac, lag) {
  if (lag <= 0 || lag + 1 >= ac.length) return lag;
  const y0 = ac[lag - 1], y1 = ac[lag], y2 = ac[lag + 1];
  const denom = y0 - 2 * y1 + y2;
  return Math.abs(denom) > 1e-12 ? lag + 0.5 * (y0 - y2) / denom : lag;
}

function rawTempo(env, frameDt) {
  if (env.length < 16) return { bpm: null, confidence: 0 };
  const ac = autocorrelation(env);
  const minLag = Math.max(2, Math.floor((60 / 200) / frameDt));
  const maxLag = Math.min(ac.length - 2, Math.ceil((60 / 60) / frameDt));
  if (maxLag <= minLag || ac[0] <= 1e-15) return { bpm: null, confidence: 0 };
  let best = minLag, peak = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) if (ac[lag] > peak) { peak = ac[lag]; best = lag; }
  const sorted = Array.from(ac.slice(minLag, maxLag + 1)).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 0;
  const confidence = Math.max(0, Math.min(1, (peak - median) / Math.max(1e-12, ac[0] - median)));
  const refined = refinePeak(ac, best);
  return { bpm: 60 / (refined * frameDt), confidence };
}

function localEnergy(env, frameDt, time, tolerance) {
  const center = Math.round(time / frameDt);
  const radius = Math.max(1, Math.ceil(tolerance / frameDt));
  let value = 0;
  for (let k = -radius; k <= radius; k++) {
    const i = center + k;
    if (i >= 0 && i < env.length) value = Math.max(value, env[i]);
  }
  return value;
}

export function gridScore(env, frameDt, bpm, subdiv, duration) {
  const step = 60 / bpm / subdiv;
  const tolerance = Math.max(.018, Math.min(.03, step * .08));
  let best = { offset: 0, score: -1, hits: 0, total: 0 };
  for (let offset = 0; offset < step - 1e-9; offset += .005) {
    let score = 0, hits = 0, total = 0;
    for (let t = offset; t + step <= duration + frameDt; t += step) {
      const local = localEnergy(env, frameDt, t, tolerance);
      score += local;
      if (local >= .12) hits++;
      total++;
    }
    if (score > best.score) best = { offset, score, hits, total };
  }
  best.rate = best.total ? best.hits / best.total : 0;
  best.mean = best.total ? best.score / best.total : 0;
  return best;
}

function accentContrast(env, frameDt, bpm, offset, duration) {
  const beat = 60 / bpm;
  const tolerance = Math.max(.018, Math.min(.03, beat * .08));
  const first = [], rest = [];
  for (let t = offset, index = 0; t + beat <= duration + frameDt; t += beat, index++) {
    const value = localEnergy(env, frameDt, t, tolerance);
    (index % 4 === 0 ? first : rest).push(value);
  }
  if (!first.length || !rest.length) return 0;
  const avg = (rows) => rows.reduce((sum, value) => sum + value, 0) / rows.length;
  const a = avg(first), b = avg(rest);
  return (a - b) / Math.max(1e-12, a + b);
}

function frontBackScore(env, frameDt, bpm, offset, duration) {
  const beat = 60 / bpm;
  const tolerance = Math.max(.018, Math.min(.03, beat * .08));
  let sum = 0, count = 0;
  for (let t = offset; t + beat < duration; t += beat) {
    const a = localEnergy(env, frameDt, t, tolerance);
    const b = localEnergy(env, frameDt, t + beat, tolerance);
    sum += Math.min(a, b); count++;
  }
  return count ? sum / count : 0;
}

function chooseOctave(env, frameDt, duration, raw, expectedBpm) {
  const candidates = [];
  for (let k = -2; k <= 2; k++) {
    const bpm = raw * (2 ** k);
    if (bpm >= 60 && bpm <= 200) candidates.push(bpm);
  }
  if (expectedBpm != null && Number.isFinite(expectedBpm)) candidates.push(expectedBpm);
  const unique = [...new Set(candidates.map((bpm) => Number(bpm.toFixed(6))))];
  const rows = unique.map((bpm) => {
    const grid = gridScore(env, frameDt, bpm, 1, duration);
    const accent = accentContrast(env, frameDt, bpm, grid.offset, duration);
    const frontBack = frontBackScore(env, frameDt, bpm, grid.offset, duration);
    const expectedPenalty = expectedBpm != null ? .5 * Math.abs(Math.log2(bpm / expectedBpm)) : 0;
    const rawPenalty = .01 * Math.abs(Math.log2(bpm / raw));
    const tempoPreference = .02 * Math.log2(bpm / 60);
    const score = grid.rate + .5 * Math.max(0, accent) + .1 * frontBack + .1 * grid.mean + tempoPreference - expectedPenalty - rawPenalty;
    return { bpm, score, rate: grid.rate, accent, frontBack, expectedPenalty, grid };
  }).sort((a, b) => b.score - a.score || a.bpm - b.bpm);
  const best = rows[0];
  const margin = rows.length > 1 ? Math.max(0, best.score - rows[1].score) : 0;
  return { best, rows, margin };
}

function chooseSubdivision(env, frameDt, bpm, duration) {
  const totalEnergy = env.reduce((sum, value) => sum + value, 0) + 1e-12;
  const rows = [1, 2, 4, 8].map((subdiv) => {
    const grid = gridScore(env, frameDt, bpm, subdiv, duration);
    const coverage = Math.min(1, grid.score / totalEnergy);
    const penalty = .015 * Math.log2(subdiv);
    return { subdiv, coverage, penalty, value: coverage - penalty, ...grid };
  });
  rows.sort((a, b) => b.value - a.value || a.subdiv - b.subdiv);
  return { best: rows[0], rows };
}

export function analyze(samples, sr, hop, options = {}) {
  const started = performance.now();
  const timeoutMs = options.timeoutMs ?? 20000;
  const maxDuration = options.maxDuration ?? 600;
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const duration = samples.length / sr;
  if (duration > maxDuration + 1e-6) throw new Error(`audio exceeds maximum duration ${maxDuration}s (got ${duration.toFixed(3)}s)`);
  const checkTime = () => {
    if (performance.now() - started > timeoutMs) throw new Error(`beat analysis timed out after ${timeoutMs}ms`);
  };
  const env = onsetEnvelope(samples, hop);
  checkTime();
  const frameDt = hop / sr;
  const raw = rawTempo(env, frameDt);
  checkTime();
  if (!raw.bpm || raw.confidence < .02) {
    return { bpm: null, rawBpm: null, foldedBpm: null, offset: 0, subdiv: 1, confidence: 0, status: 'no-analysis', beats: [], octaveCandidates: [], subdivisionCandidates: [] };
  }
  const octave = chooseOctave(env, frameDt, duration, raw.bpm, options.expectedBpm);
  checkTime();
  const confidence = Math.max(0, Math.min(1, raw.confidence * .45 + octave.best.rate * .35 + octave.margin * .2));
  const status = confidence >= minConfidence ? 'ok' : 'low-confidence';
  if (status !== 'ok') {
    return {
      bpm: null, rawBpm: Number(raw.bpm.toFixed(3)), foldedBpm: null,
      offset: 0, subdiv: 1, confidence: Number(confidence.toFixed(6)), status, beats: [],
      octaveCandidates: octave.rows.map(({ bpm, score, rate, accent, expectedPenalty }) => ({ bpm, score, rate, accent, expectedPenalty })),
      subdivisionCandidates: [],
    };
  }
  const subdivision = chooseSubdivision(env, frameDt, octave.best.bpm, duration);
  checkTime();
  const beats = [];
  for (let t = subdivision.best.offset; t < duration; t += 60 / octave.best.bpm) beats.push(Number(t.toFixed(6)));
  return {
    bpm: Number(octave.best.bpm.toFixed(3)),
    rawBpm: Number(raw.bpm.toFixed(3)),
    foldedBpm: Number(octave.best.bpm.toFixed(3)),
    offset: Number(subdivision.best.offset.toFixed(6)),
    subdiv: subdivision.best.subdiv,
    confidence: Number(confidence.toFixed(6)),
    status,
    beats,
    octaveCandidates: octave.rows.map(({ bpm, score, rate, accent, expectedPenalty }) => ({ bpm, score, rate, accent, expectedPenalty })),
    subdivisionCandidates: subdivision.rows.map(({ subdiv, coverage, penalty, value, rate }) => ({ subdiv, coverage, penalty, value, rate })),
  };
}

function freezeReport(analysis, sourceSha256) {
  return {
    bpm: analysis.bpm,
    offset: analysis.offset,
    subdiv: analysis.subdiv,
    confidence: analysis.confidence,
    analyzerVersion: ANALYZER_VERSION,
    sourceSha256,
    beats: analysis.beats,
  };
}

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(`[error] ${error.message}`); process.exit(2); }
  if (args.help) { usage(); return; }
  try {
    const samples = decodeMono(args.input, args.sr, args);
    const analysis = analyze(samples, args.sr, args.hop, args);
    const sourceSha256 = sha256File(args.input);
    const metadata = {
      analyzerEngine: 'lightweight-onset-fft-autocorrelation',
      duration: Number((samples.length / args.sr).toFixed(6)),
      sampleRate: args.sr,
      hop: args.hop,
      rawBpm: analysis.rawBpm,
      foldedBpm: analysis.foldedBpm,
      tempoAdvisory: true,
      status: analysis.status,
      confidence: analysis.confidence,
      bpm: analysis.bpm,
      octaveCandidates: analysis.octaveCandidates,
      subdivisionCandidates: analysis.subdivisionCandidates,
      sourceSha256,
    };
    if (analysis.status !== 'ok') {
      const report = { ...freezeReport(analysis, sourceSha256), status: analysis.status };
      if (args.out) atomicWriteFileSync(`${args.out}.meta.json`, JSON.stringify(metadata, null, 2) + '\n');
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      process.exitCode = 15;
      return;
    }
    const report = freezeReport(analysis, sourceSha256);
    const text = JSON.stringify(report, null, 2) + '\n';
    if (args.out) {
      atomicWriteFileSync(args.out, text);
      atomicWriteFileSync(`${args.out}.meta.json`, JSON.stringify(metadata, null, 2) + '\n');
    }
    process.stdout.write(text);
  } catch (error) {
    console.error(`[error] beat analysis failed: ${error.message}`);
    process.exit(14);
  }
}

const invokedDirectly = process.argv[1] && canonicalPath(fileURLToPath(import.meta.url)) === canonicalPath(process.argv[1]);
if (invokedDirectly) main();
