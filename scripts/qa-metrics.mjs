#!/usr/bin/env node
/**
 * qa-metrics.mjs — 轻量客观质量指标：pHash 重复帧对 + 亮度闪变筛查。
 *
 *   node scripts/qa-metrics.mjs out/master.mp4 [--sample-fps 2] [--json] [--out metrics.json]
 *
 * 实现：单次 ffmpeg 管道，把视频按 sample-fps 采样并缩到 8×8 灰度（每帧 64 字节）；
 * 纯 Node 计算每帧 aHash（64-bit hex，高于均值=1）、相邻帧汉明距离、平均亮度差。
 * 输出 schema cvs.qa-metrics/1；advisory 口径（不改变现有 QA FAIL 阈值）。
 * 退出码：0 完成 · 2 用法 · 14 ffmpeg/输入不可用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const METRICS_SCHEMA = 'cvs.qa-metrics/1';

/** 64 gray bytes -> 64-bit hex string (average hash). */
export function ahash(gray64) {
  if (!gray64 || gray64.length !== 64) throw new Error('ahash expects 64 gray bytes');
  let sum = 0;
  for (let i = 0; i < 64; i++) sum += gray64[i];
  const mean = sum / 64;
  let bits = '';
  for (let i = 0; i < 64; i++) bits += gray64[i] > mean ? '1' : '0';
  let hex = '';
  for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

export function hammingHex(a, b) {
  if (a.length !== b.length) throw new Error('hash length mismatch');
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}

export function meanLuma(gray64) {
  let s = 0;
  for (let i = 0; i < 64; i++) s += gray64[i];
  return s / (64 * 255);
}

/**
 * Analyze sampled 8x8 gray frames.
 * @param {Buffer[]} frames each 64 bytes
 * @param {number} sampleFps
 */
export function analyzeFrames(frames, sampleFps = 2) {
  const items = frames.map((buf, i) => ({ t: Number((i / sampleFps).toFixed(3)), hash: ahash(buf), luma: meanLuma(buf) }));
  const duplicatePairs = [];
  const flickerEvents = [];
  let maxFlickerDelta = 0;
  for (let i = 1; i < items.length; i++) {
    const d = hammingHex(items[i - 1].hash, items[i].hash);
    if (d <= 1) duplicatePairs.push({ t: items[i].t, prevT: items[i - 1].t, hamming: d, hash: items[i].hash });
    const delta = Math.abs(items[i].luma - items[i - 1].luma);
    if (delta > maxFlickerDelta) maxFlickerDelta = delta;
    if (delta >= 0.18) flickerEvents.push({ t: items[i].t, prevT: items[i - 1].t, delta: Number(delta.toFixed(4)) });
  }
  return {
    samples: items.length,
    sampleFps,
    duplicatePairs,
    flickerEvents,
    maxFlickerDelta: Number(maxFlickerDelta.toFixed(4)),
    summary: { duplicates: duplicatePairs.length, flicker: flickerEvents.length, samples: items.length },
  };
}

export function sampleGrayFrames(videoPath, sampleFps = 2, ffmpeg = process.env.FFMPEG_EXE || 'ffmpeg') {
  const r = spawnSync(ffmpeg, [
    '-v', 'error', '-i', String(videoPath),
    '-vf', `fps=${sampleFps},scale=8:8,format=gray`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
  ], { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0) {
    const e = new Error(`ffmpeg failed (${r.status}): ${String(r.stderr || '').trim().slice(0, 200)}`);
    e.code = 'E_QA_METRICS_FFMPEG';
    throw e;
  }
  const buf = r.stdout || Buffer.alloc(0);
  const frames = [];
  for (let off = 0; off + 64 <= buf.length; off += 64) frames.push(buf.subarray(off, off + 64));
  return frames;
}

export function analyzeVideo(videoPath, { sampleFps = 2, ffmpeg } = {}) {
  const frames = sampleGrayFrames(videoPath, sampleFps, ffmpeg);
  return {
    schema: METRICS_SCHEMA,
    video: path.basename(String(videoPath)),
    ...analyzeFrames(frames, sampleFps),
  };
}

function parse(argv) {
  const flags = {}; const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const k = a.slice(2);
    if (['json', 'help'].includes(k)) { flags[k] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[k] = true;
    else { flags[k] = next; i++; }
  }
  return { flags, words };
}

function main() {
  const { flags, words } = parse(process.argv.slice(2));
  if (flags.help || !words[0]) {
    console.log(`Usage: node scripts/qa-metrics.mjs <video.mp4> [options]
  --sample-fps <n>   sampled frames per second (default 2)
  --out <file.json>  write report json
  --json             print report json on stdout only`);
    process.exitCode = flags.help ? 0 : 2;
    return;
  }
  const sampleFps = Math.max(0.5, Math.min(10, Number(flags['sample-fps'] || 2) || 2));
  let report;
  try { report = analyzeVideo(words[0], { sampleFps }); }
  catch (e) { console.error(`[error] [${e.code || 'E_QA_METRICS'}] ${e.message}`); process.exitCode = 14; return; }
  if (flags.out && flags.out !== true) {
    const out = path.resolve(String(flags.out));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  }
  if (flags.json) process.stdout.write(JSON.stringify(report) + '\n');
  else {
    console.log(`[metrics] ${report.video} · ${report.samples} samples @${sampleFps}fps · duplicate frames ${report.summary.duplicates} · flicker events ${report.summary.flicker} · max luma delta ${report.maxFlickerDelta}`);
    if (flags.out && flags.out !== true) console.log(`[metrics] → ${path.resolve(String(flags.out))}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  try { main(); } catch (e) { console.error('[fatal]', e.stack || e.message || e); process.exitCode = 1; }
}
