#!/usr/bin/env node
/** cvs master — FFmpeg two-pass loudnorm with machine-readable metrics. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { runFfmpeg, sha256File, canonicalPath, assertDistinctPaths, atomicWriteFileSync, atomicReplaceFileSync } from './lib/audio-assets.mjs';

const PROFILES = {
  cvs: { targetLufs: -14, truePeakCeiling: -1.5, lra: 11 },
  youtube: { targetLufs: -14, truePeakCeiling: -1.5, lra: 11 },
  douyin: { targetLufs: -15, truePeakCeiling: -1.5, lra: 11 },
  bilibili: { targetLufs: -15, truePeakCeiling: -1.5, lra: 11 },
  podcast: { targetLufs: -16, truePeakCeiling: -1.5, lra: 11 },
};

function usage() {
  console.log(`cvs master <mix.wav> [--out master.wav] [--json metrics.json]
  [--profile cvs|youtube|douyin|bilibili|podcast|custom]
  [--target-lufs -14] [--true-peak -1.5] [--lra 11]`);
}

function parseArgs(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) return { help: true };
  const args = { input: null, out: null, json: null, profile: 'cvs', targetLufs: null, truePeakCeiling: null, lra: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') args.out = argv[++i];
    else if (arg === '--json') args.json = argv[++i];
    else if (arg === '--profile') args.profile = argv[++i];
    else if (arg === '--target-lufs') args.targetLufs = Number(argv[++i]);
    else if (arg === '--true-peak') args.truePeakCeiling = Number(argv[++i]);
    else if (arg === '--lra') args.lra = Number(argv[++i]);
    else if (!arg.startsWith('--') && !args.input) args.input = arg;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!args.input) throw new Error('input audio path is required');
  if (!fs.existsSync(args.input) || !fs.statSync(args.input).isFile()) throw new Error(`input audio not found: ${args.input}`);
  if (args.profile !== 'custom' && !PROFILES[args.profile]) throw new Error(`unknown profile: ${args.profile}`);
  const preset = PROFILES[args.profile] || PROFILES.cvs;
  args.targetLufs ??= preset.targetLufs;
  args.truePeakCeiling ??= preset.truePeakCeiling;
  args.lra ??= preset.lra;
  if (!Number.isFinite(args.targetLufs) || args.targetLufs < -24 || args.targetLufs > -8) throw new Error('target LUFS must be in [-24,-8]');
  if (!Number.isFinite(args.truePeakCeiling) || args.truePeakCeiling < -6 || args.truePeakCeiling > -.1) throw new Error('true peak must be in [-6,-0.1]');
  if (!Number.isFinite(args.lra) || args.lra <= 0 || args.lra > 20) throw new Error('LRA must be in (0,20]');
  args.input = canonicalPath(args.input);
  args.out = canonicalPath(args.out || args.input.replace(/\.[^.\\/]+$/, '') + '.master.wav');
  if (args.json) args.json = canonicalPath(args.json);
  assertDistinctPaths([
    ['input', args.input], ['output', args.out],
    ...(args.json ? [['json', args.json]] : []),
  ]);
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  if (args.json) fs.mkdirSync(path.dirname(args.json), { recursive: true });
  return args;
}

function parseLoudnorm(stderr) {
  const matches = [...stderr.matchAll(/\{\s*"input_i"[\s\S]*?\}/g)];
  if (!matches.length) throw new Error(`loudnorm JSON not found in FFmpeg output: ${stderr.slice(-2000)}`);
  return normalizeLoudnorm(JSON.parse(matches[matches.length - 1][0]));
}

function normalizeLoudnorm(raw) {
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const number = Number(value);
    out[key] = Number.isFinite(number) ? number : value;
  }
  return out;
}

function filterString(args) {
  // FFmpeg linear loudnorm can land a few hundredths above the requested ceiling;
  // reserve 0.1 dB so the measured deliverable still satisfies the declared contract.
  return `loudnorm=I=${args.targetLufs}:TP=${args.truePeakCeiling - 0.1}:LRA=${args.lra}`;
}

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(`[error] ${error.message}`); process.exit(2); }
  if (args.help) { usage(); return; }
  try {
    const base = filterString(args);
    const pass1 = runFfmpeg(['-nostdin', '-hide_banner', '-i', args.input, '-af', `${base}:print_format=json`, '-f', 'null', '-']);
    if (pass1.status !== 0) throw new Error(`loudnorm pass 1 failed: ${pass1.stderr}`);
    const first = parseLoudnorm(pass1.stderr);
    const measured = [
      `measured_I=${first.input_i}`, `measured_TP=${first.input_tp}`,
      `measured_LRA=${first.input_lra}`, `measured_thresh=${first.input_thresh}`,
      `offset=${first.target_offset}`, 'linear=true', 'print_format=json',
    ].join(':');
    const temp = `${args.out}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp.wav`;
    try {
      const pass2 = runFfmpeg([
        '-nostdin', '-y', '-hide_banner', '-i', args.input,
        '-af', `${base}:${measured}`, '-ar', '48000', '-c:a', 'pcm_s24le', temp,
      ]);
      if (pass2.status !== 0) throw new Error(`loudnorm pass 2 failed: ${pass2.stderr}`);
      const second = parseLoudnorm(pass2.stderr);
      const verify = runFfmpeg(['-nostdin', '-hide_banner', '-i', temp, '-af', `${base}:print_format=json`, '-f', 'null', '-']);
      if (verify.status !== 0) throw new Error(`loudnorm verification failed: ${verify.stderr}`);
      const verification = parseLoudnorm(verify.stderr);
      const digest = sha256File(temp);
      const bytes = fs.statSync(temp).size;
      const sourceSha256 = sha256File(args.input);
      const sourceBytes = fs.statSync(args.input).size;
      atomicReplaceFileSync(temp, args.out);
      const report = {
        input: args.input,
        output: args.out,
        profile: args.profile,
        target: { lufs: args.targetLufs, truePeakCeiling: args.truePeakCeiling, lra: args.lra },
        pass1: first,
        pass2: second,
        verification,
        outputMetrics: {
          integratedLufs: verification.input_i,
          truePeakDbtp: verification.input_tp,
          loudnessRangeLu: verification.input_lra,
        },
        sha256: digest,
        bytes,
        sourceSha256,
        sourceBytes,
      };
      const text = JSON.stringify(report, null, 2) + '\n';
      if (args.json) atomicWriteFileSync(args.json, text);
      process.stdout.write(text);
    } finally {
      try { fs.unlinkSync(temp); } catch {}
    }
  } catch (error) {
    console.error(`[error] master failed: ${error.message}`);
    process.exit(14);
  }
}

main();
