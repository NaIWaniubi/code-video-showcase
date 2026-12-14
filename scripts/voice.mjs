#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/is-main.mjs';
import { createDeadline, createSignalScope, runProcess } from './lib/process-tree.mjs';
import { applyVoiceAsset, readWavMetadata, sha256File, resolveVoiceAssetPath } from './lib/voice-assets.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BACKENDS = new Set(['auto', 'synth', 'piper', 'kokoro', 'sherpa']);
const VALUE_FLAGS = new Set(['lines', 'text', 'out', 'manifest', 'timing', 'voice', 'model', 'backend', 'speed', 'seed', 'license', 'root', 'audio', 'spec', 'words', 'start', 'asset-id', 'source', 'timeout', 'timeout-ms']);
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function executable(name, env) {
  const configured = Object.values(env).find((value) => value && fs.existsSync(value));
  if (configured) return configured;
  const probe = process.platform === 'win32'
    ? spawnSync('where', [name], { encoding: 'utf8', windowsHide: true })
    : spawnSync('which', [name], { encoding: 'utf8', windowsHide: true });
  if (probe.status === 0) return String(probe.stdout || '').split(/\r?\n/).find(Boolean) || null;
  return null;
}

export function probeBackends({ env = process.env } = {}) {
  const piperExe = executable('piper', { PIPER_EXE: env.CVS_PIPER_EXE, PIPER_BIN: env.PIPER_EXE });
  const kokoroExe = executable('kokoro', { KOKORO_EXE: env.CVS_KOKORO_EXE, KOKORO_BIN: env.KOKORO_EXE });
  const sherpaExe = executable('sherpa-onnx-offline-tts', { SHERPA_EXE: env.CVS_SHERPA_EXE, SHERPA_BIN: env.SHERPA_ONNX_EXE });
  return {
    synth: true,
    piper: !!(piperExe && (env.CVS_PIPER_MODEL || env.PIPER_MODEL)),
    kokoro: !!(kokoroExe && (env.CVS_KOKORO_MODEL || env.KOKORO_MODEL)),
    sherpa: !!(sherpaExe && (env.CVS_SHERPA_MODEL || env.SHERPA_MODEL)),
    executables: { piper: piperExe, kokoro: kokoroExe, sherpa: sherpaExe },
    models: {
      piper: env.CVS_PIPER_MODEL || env.PIPER_MODEL || null,
      kokoro: env.CVS_KOKORO_MODEL || env.KOKORO_MODEL || null,
      sherpa: env.CVS_SHERPA_MODEL || env.SHERPA_MODEL || null,
    },
  };
}

export function selectBackend(requested = 'auto', probes = {}) {
  if (!BACKENDS.has(requested)) throw new Error(`E_VOICE_BACKEND: unsupported backend ${requested}`);
  if (requested !== 'auto') {
    if (requested !== 'synth' && !probes[requested]) throw new Error(`E_VOICE_BACKEND: ${requested} is unavailable (executable/model not configured)`);
    return requested;
  }
  for (const name of ['kokoro', 'sherpa', 'piper']) if (probes[name]) return name;
  return 'synth';
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

function parseTimeoutMs(args) {
  const raw = args['timeout-ms'] ?? args.timeout;
  if (raw == null) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error('E_VOICE_ARG: --timeout/--timeout-ms must be a positive integer in milliseconds');
  return value;
}

function pythonVersion(python) {
  const r = spawnSync(python, ['--version'], { encoding: 'utf8', windowsHide: true });
  return String(r.stdout || r.stderr || 'unknown').trim();
}

async function pythonVersionAsync(python, { env = process.env, signal, deadline } = {}) {
  const r = await runProcess(python, ['--version'], {
    env, encoding: 'utf8', signal, windowsHide: true,
    timeoutMs: deadline?.remaining() ?? 30000, maxBuffer: 1024 * 1024,
  });
  return String(r.stdout || r.stderr || 'unknown').trim();
}

function linesFromArgs(args) {
  if (args.lines) return JSON.parse(fs.readFileSync(path.resolve(args.lines), 'utf8'));
  if (args.text) {
    const text = String(args.text);
    const sentences = text.split(/[，。！？；]/).map((s) => s.trim()).filter(Boolean);
    return [{ text, start: 0, duration: Math.max(0.5, (sentences.length ? text.length : 1) / 4.2) }];
  }
  throw new Error('E_VOICE_ARG: --lines or --text is required');
}

function externalCommand(backend, exe, { model, voice, text, out, speed, seed }) {
  if (backend === 'piper') return [exe, '-m', model, '-f', out, '--', text];
  if (backend === 'kokoro') return [exe, '--model', model, '--voice', voice || 'zf_xiaobei', '--text', text, '--out', out, '--speed', String(speed), '--seed', String(seed)];
  if (backend === 'sherpa') return [exe, '--kokoro-model-dir', model, '--voices', voice || 'zf_xiaobei', '--text', text, '--output-wav', out];
  throw new Error(`E_VOICE_BACKEND: no external adapter for ${backend}`);
}

function defaultVoiceLicense(selected) {
  if (selected === 'sherpa') return 'Apache-2.0 (runtime); model license separately declared';
  if (selected === 'kokoro') return 'Apache-2.0';
  if (selected === 'piper') return 'model-license-unverified';
  return 'MIT';
}

function mixInputsAndFilter(generated) {
  const inputs = generated.flatMap((item) => ['-i', item.wav]);
  const filters = generated.map((item, i) => `[${i}:a]aresample=48000,adelay=${Math.round(item.start * 1000)}|${Math.round(item.start * 1000)}[a${i}]`);
  filters.push(generated.map((_item, i) => `[a${i}]`).join('') + `amix=inputs=${generated.length}:duration=longest:normalize=0[aout]`);
  return { inputs, filter: filters.join(';') };
}

function buildVoiceManifest({ selected, actualModel, actualLicense, voice, speed, seed, runtimeVersion, rows, outputPath }) {
  const outputHash = sha256File(outputPath);
  const outputMeta = readWavMetadata(outputPath);
  return {
    schema: 'cvs.voice-manifest/v1',
    backend: selected,
    model: actualModel,
    modelSha256: actualModel && fs.existsSync(actualModel) && fs.statSync(actualModel).isFile() ? sha256File(actualModel) : null,
    license: actualLicense,
    voice: selected === 'synth' || selected === 'asset' ? null : voice,
    speed,
    seed,
    runtimeVersion,
    input: { sha256: sha256(JSON.stringify(rows)), lines: rows.length, textSha256: sha256(rows.map((row) => String(row.text || '')).join('\n')) },
    output: { sha256: outputHash, duration: outputMeta.duration, sampleRate: outputMeta.sampleRate, channels: outputMeta.channels },
  };
}

function mixWavs(generated, out) {
  if (generated.length === 1) {
    fs.copyFileSync(generated[0].wav, out);
    return;
  }
  const ffmpeg = process.env.FFMPEG || 'ffmpeg';
  const { inputs, filter } = mixInputsAndFilter(generated);
  const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', ...inputs, '-filter_complex', filter, '-map', '[aout]', out], { encoding: 'utf8', timeout: 600000, windowsHide: true });
  if (r.status !== 0) throw new Error(`E_VOICE_RUN: ffmpeg mix exit=${r.status}: ${String(r.stderr || '').slice(-300)}`);
}

function runExternal({ backend, exe, model, lines, out, voice, speed, seed }) {
  const dir = fs.mkdtempSync(path.join(path.dirname(out), '.voice-'));
  const timings = [];
  try {
    const generated = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const wav = path.join(dir, `line-${i}.wav`);
      const cmd = externalCommand(backend, exe, { model, voice, text: String(line.text || ''), out: wav, speed, seed });
      const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', timeout: 600000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
      if (r.status !== 0 || !fs.existsSync(wav)) throw new Error(`E_VOICE_RUN: ${backend} exit=${r.status}: ${String(r.stderr || '').slice(-300)}`);
      const meta = readWavMetadata(wav);
      generated.push({ wav, start: Number(line.start || 0), duration: meta.duration });
      timings.push({ text: String(line.text || ''), start: Number(line.start || 0), duration: meta.duration });
    }
    mixWavs(generated, out);
    return timings;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function mixWavsAsync(generated, out, { env = process.env, signal, deadline } = {}) {
  if (generated.length === 1) {
    fs.copyFileSync(generated[0].wav, out);
    return;
  }
  const ffmpeg = env.FFMPEG || 'ffmpeg';
  const { inputs, filter } = mixInputsAndFilter(generated);
  const r = await runProcess(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', ...inputs, '-filter_complex', filter, '-map', '[aout]', out], {
    env, encoding: 'utf8', signal, windowsHide: true,
    timeoutMs: deadline?.remaining() ?? 600000, maxBuffer: 32 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`E_VOICE_RUN: ffmpeg mix exit=${r.status}: ${String(r.stderr || '').slice(-300)}`);
}

async function runExternalAsync({ backend, exe, model, lines, out, workDir, voice, speed, seed, env = process.env, signal, deadline }) {
  const timings = [];
  const generated = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const wav = path.join(workDir, `line-${i}.wav`);
    const cmd = externalCommand(backend, exe, { model, voice, text: String(line.text || ''), out: wav, speed, seed });
    const r = await runProcess(cmd[0], cmd.slice(1), {
      env, encoding: 'utf8', signal, windowsHide: true,
      timeoutMs: deadline?.remaining() ?? 600000, maxBuffer: 32 * 1024 * 1024,
    });
    if (r.status !== 0 || !fs.existsSync(wav)) throw new Error(`E_VOICE_RUN: ${backend} exit=${r.status}: ${String(r.stderr || '').slice(-300)}`);
    const meta = readWavMetadata(wav);
    generated.push({ wav, start: Number(line.start || 0), duration: meta.duration });
    timings.push({ text: String(line.text || ''), start: Number(line.start || 0), duration: meta.duration });
  }
  await mixWavsAsync(generated, out, { env, signal, deadline });
  return timings;
}

export function synthesizeVoice({
  backend = 'auto', lines, text, out, manifest, timing, voice = 'zf_xiaobei', model,
  speed = 1, seed = 7, license, root = ROOT, env = process.env, python = env.PYTHON || 'python',
  probes = probeBackends({ env }),
} = {}) {
  if (!out) throw new Error('E_VOICE_ARG: --out is required');
  const rows = lines || linesFromArgs({ text });
  if (!Array.isArray(rows) || !rows.length) throw new Error('E_VOICE_ARG: no VO lines');
  const assetRows = rows.filter((row) => row?.source?.kind === 'asset');
  if (assetRows.length && assetRows.length !== rows.length) throw new Error('E_VOICE_SOURCE: mixed asset and synthesized VO rows are not supported');
  const selected = assetRows.length ? 'asset' : selectBackend(backend, probes);
  const absOut = path.resolve(out);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const timingPath = timing ? path.resolve(timing) : null;
  let actualModel = model || probes.models?.[selected] || null;
  let actualLicense = license || defaultVoiceLicense(selected);
  let runtimeVersion;
  if (selected === 'asset') {
    const generated = rows.map((row) => {
      const wav = resolveVoiceAssetPath(row.source, root);
      return { wav, start: Number(row.start || 0), duration: readWavMetadata(wav).duration };
    });
    mixWavs(generated, absOut);
    if (timingPath) fs.writeFileSync(timingPath, JSON.stringify(generated.map(({ wav, start, duration }) => ({ text: '', start, duration, path: wav })), null, 1) + '\n');
    actualModel = 'user-asset';
    actualLicense = rows[0].source.license || 'user-provided';
    runtimeVersion = 'asset-copy';
  } else if (selected === 'synth') {
    const dir = fs.mkdtempSync(path.join(path.dirname(absOut), '.voice-'));
    const linesPath = path.join(dir, 'lines.json');
    fs.writeFileSync(linesPath, JSON.stringify(rows, null, 2) + '\n');
    const args = [path.join(ROOT, 'templates', 'synth_voice.py'), '--lines', linesPath, '--provider', 'offline', '--seed', String(seed), '--out', absOut];
    if (timingPath) args.push('--timing', timingPath);
    let r;
    try { r = spawnSync(python, ['-I', ...args], { cwd: root, encoding: 'utf8', timeout: 600000, windowsHide: true }); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
    if (r.status !== 0) throw new Error(`E_VOICE_RUN: synth exit=${r.status}: ${String(r.stderr || '').slice(-300)}`);
    actualModel = actualModel || 'builtin-formant-v1';
    runtimeVersion = pythonVersion(python);
  } else {
    if (!actualModel) throw new Error(`E_VOICE_MODEL: ${selected} requires --model or CVS_${selected.toUpperCase()}_MODEL`);
    const exe = probes.executables?.[selected];
    if (!exe) throw new Error(`E_VOICE_BACKEND: ${selected} executable unavailable`);
    const timings = runExternal({ backend: selected, exe, model: actualModel, lines: rows, out: absOut, voice, speed, seed });
    if (timingPath) fs.writeFileSync(timingPath, JSON.stringify(timings, null, 1) + '\n');
    runtimeVersion = `${selected}-cli`;
  }
  if (!fs.existsSync(absOut)) throw new Error('E_VOICE_RUN: backend produced no WAV');
  const doc = buildVoiceManifest({ selected, actualModel, actualLicense, voice, speed, seed, runtimeVersion, rows, outputPath: absOut });
  const manifestPath = manifest ? path.resolve(manifest) : absOut + '.manifest.json';
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(doc, null, 2) + '\n');
  return { ...doc, outputPath: absOut, manifestPath, timingPath };
}

/**
 * Cancellable counterpart to synthesizeVoice. The synchronous export above is
 * intentionally kept for existing callers; the CLI uses this staged async path
 * so cancellation can never publish a partial WAV/timing/manifest bundle.
 */
export async function synthesizeVoiceAsync({
  backend = 'auto', lines, text, out, manifest, timing, voice = 'zf_xiaobei', model,
  speed = 1, seed = 7, license, root = ROOT, env = process.env, python = env.PYTHON || 'python',
  probes = probeBackends({ env }), signal, timeoutMs = null,
} = {}) {
  if (!out) throw new Error('E_VOICE_ARG: --out is required');
  const rows = lines || linesFromArgs({ text });
  if (!Array.isArray(rows) || !rows.length) throw new Error('E_VOICE_ARG: no VO lines');
  const assetRows = rows.filter((row) => row?.source?.kind === 'asset');
  if (assetRows.length && assetRows.length !== rows.length) throw new Error('E_VOICE_SOURCE: mixed asset and synthesized VO rows are not supported');
  const selected = assetRows.length ? 'asset' : selectBackend(backend, probes);
  const absOut = path.resolve(out);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const timingPath = timing ? path.resolve(timing) : null;
  const manifestPath = manifest ? path.resolve(manifest) : absOut + '.manifest.json';
  const workDir = fs.mkdtempSync(path.join(path.dirname(absOut), '.voice-'));
  const stagedOut = path.join(workDir, 'voice.wav');
  const stagedTiming = path.join(workDir, 'timing.json');
  const stagedManifest = path.join(workDir, 'manifest.json');
  const deadline = createDeadline(timeoutMs);
  let actualModel = model || probes.models?.[selected] || null;
  let actualLicense = license || defaultVoiceLicense(selected);
  let runtimeVersion;
  try {
    if (selected === 'asset') {
      const generated = rows.map((row) => {
        const wav = resolveVoiceAssetPath(row.source, root);
        return { wav, start: Number(row.start || 0), duration: readWavMetadata(wav).duration };
      });
      await mixWavsAsync(generated, stagedOut, { env, signal, deadline });
      if (timingPath) fs.writeFileSync(stagedTiming, JSON.stringify(generated.map(({ wav, start, duration }) => ({ text: '', start, duration, path: wav })), null, 1) + '\n');
      actualModel = 'user-asset';
      actualLicense = rows[0].source.license || 'user-provided';
      runtimeVersion = 'asset-copy';
    } else if (selected === 'synth') {
      const linesPath = path.join(workDir, 'lines.json');
      fs.writeFileSync(linesPath, JSON.stringify(rows, null, 2) + '\n');
      const args = [path.join(ROOT, 'templates', 'synth_voice.py'), '--lines', linesPath, '--provider', 'offline', '--seed', String(seed), '--out', stagedOut];
      if (timingPath) args.push('--timing', stagedTiming);
      const r = await runProcess(python, ['-I', ...args], {
        cwd: root, env, encoding: 'utf8', signal, windowsHide: true,
        timeoutMs: deadline.remaining() ?? 600000, maxBuffer: 32 * 1024 * 1024,
      });
      if (r.status !== 0) throw new Error(`E_VOICE_RUN: synth exit=${r.status}: ${String(r.stderr || '').slice(-300)}`);
      actualModel = actualModel || 'builtin-formant-v1';
      runtimeVersion = await pythonVersionAsync(python, { env, signal, deadline });
    } else {
      if (!actualModel) throw new Error(`E_VOICE_MODEL: ${selected} requires --model or CVS_${selected.toUpperCase()}_MODEL`);
      const exe = probes.executables?.[selected];
      if (!exe) throw new Error(`E_VOICE_BACKEND: ${selected} executable unavailable`);
      const timings = await runExternalAsync({ backend: selected, exe, model: actualModel, lines: rows, out: stagedOut, workDir, voice, speed, seed, env, signal, deadline });
      if (timingPath) fs.writeFileSync(stagedTiming, JSON.stringify(timings, null, 1) + '\n');
      runtimeVersion = `${selected}-cli`;
    }
    if (!fs.existsSync(stagedOut)) throw new Error('E_VOICE_RUN: backend produced no WAV');
    if (timingPath && !fs.existsSync(stagedTiming)) throw new Error('E_VOICE_RUN: backend produced no timing file');
    const doc = buildVoiceManifest({ selected, actualModel, actualLicense, voice, speed, seed, runtimeVersion, rows, outputPath: stagedOut });
    fs.writeFileSync(stagedManifest, JSON.stringify(doc, null, 2) + '\n');
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    if (timingPath) fs.mkdirSync(path.dirname(timingPath), { recursive: true });
    fs.renameSync(stagedOut, absOut);
    if (timingPath) fs.renameSync(stagedTiming, timingPath);
    fs.renameSync(stagedManifest, manifestPath);
    return { ...doc, outputPath: absOut, manifestPath, timingPath };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function help() {
  console.log(`Usage:
  node scripts/voice.mjs synth --text "..." | --lines lines.json --out vo.wav [--backend auto|synth|piper|kokoro|sherpa] [--model path] [--voice id] [--speed 1] [--seed 7] [--manifest f] [--timing f] [--timeout ms]
  node scripts/voice.mjs import --audio vo.wav --spec spec.json --root . --text "..." --words words.json [--start 0] [--asset-id id] [--source user-import] [--license CC0]
  node scripts/voice.mjs probe --json
No command downloads a model. Neural backends require a locally installed executable and model.
Long synth/mix runs are cancellable with Ctrl+C/SIGTERM; --timeout is a wall-clock budget in milliseconds.`);
}

async function main(argv, signal) {
  const args = parseArgs(argv);
  let command = 'help';
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      if (VALUE_FLAGS.has(token.slice(2))) i++;
      continue;
    }
    command = token;
    break;
  }
  if (command === 'help' || args.help) { help(); return 0; }
  if (command === 'probe') {
    const probes = probeBackends();
    const selected = selectBackend('auto', probes);
    if (args.json) process.stdout.write(JSON.stringify({ selected, ...probes }, null, 2) + '\n');
    else console.log(`auto=${selected} synth=available piper=${probes.piper} kokoro=${probes.kokoro} sherpa=${probes.sherpa}`);
    return 0;
  }
  if (command === 'synth') {
    const result = await synthesizeVoiceAsync({
      backend: args.backend || 'auto', lines: args.lines ? linesFromArgs(args) : undefined, text: args.text,
      out: args.out, manifest: args.manifest, timing: args.timing, voice: args.voice, model: args.model,
      speed: args.speed == null ? 1 : Number(args.speed), seed: args.seed == null ? 7 : Number(args.seed), license: args.license,
      root: args.root ? path.resolve(args.root) : ROOT, signal, timeoutMs: parseTimeoutMs(args),
    });
    if (args.json) process.stdout.write(JSON.stringify({ ok: true, ...result }, null, 2) + '\n');
    else console.log(`[voice] backend=${result.backend} sha256=${result.output.sha256} manifest=${result.manifestPath}`);
    return 0;
  }
  if (command === 'import') {
    if (!args.audio || !args.spec || !args.text) throw new Error('E_VOICE_ARG: import requires --audio, --spec and --text');
    if (!args.words) throw new Error('E_VOICE_WORDS_REQUIRED: import requires --words <words.json>; run cvs caption first for word timestamps');
    const transcript = String(args.text);
    const words = args.words ? JSON.parse(fs.readFileSync(path.resolve(args.words), 'utf8')) : undefined;
    if (!Array.isArray(words) || !words.length) throw new Error('E_VOICE_WORDS_REQUIRED: --words must contain a non-empty array');
    const result = applyVoiceAsset({
      root: args.root ? path.resolve(args.root) : ROOT, specPath: path.resolve(args.spec), audio: path.resolve(args.audio),
      assetId: args['asset-id'], text: transcript, start: args.start == null ? 0 : Number(args.start), words,
      source: args.source || 'user-import', license: args.license || 'user-provided',
    });
    if (args.json) process.stdout.write(JSON.stringify({ ok: true, asset: result.asset, spec: args.spec }, null, 2) + '\n');
    else console.log(`[voice] imported ${result.asset.id} sha256=${result.asset.hash} -> ${args.spec}`);
    return 0;
  }
  throw new Error(`E_VOICE_COMMAND: unknown command ${command}`);
}

const ENTRY = isMainModule(import.meta.url);
if (ENTRY) {
  const scope = createSignalScope();
  main(process.argv.slice(2), scope.signal)
    .then((code) => { process.exitCode = code ?? 0; })
    .catch((error) => {
      if (error?.code === 'ETIMEDOUT') {
        console.error(`[error] [E_VOICE_TIMEOUT] ${error.message}`);
        process.exitCode = 124;
      } else if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        console.error(`[error] [E_VOICE_CANCELLED] ${scope.reason || error?.cause || 'SIGINT'}`);
        process.exitCode = scope.reason === 'SIGTERM' ? 143 : 130;
      } else {
        console.error(`[error] ${error.message || error}`);
        process.exitCode = 2;
      }
    })
    .finally(() => scope.dispose());
}
