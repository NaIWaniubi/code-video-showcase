#!/usr/bin/env node
/**
 * test-qa-metrics.mjs — pHash/闪变指标纯逻辑 + 一次真实 ffmpeg 采样冒烟。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const { ahash, hammingHex, analyzeFrames, analyzeVideo } = await import(new URL('../scripts/qa-metrics.mjs', import.meta.url).href);

let passed = 0; let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.message}`); process.exitCode = 1; }
};

const frame = (v) => Buffer.alloc(64, v);

test('ahash: 全同图输出固定 hex；左亮右暗与镜像不同', () => {
  assert.equal(ahash(frame(0)), '0000000000000000');
  assert.equal(ahash(frame(255)), '0000000000000000', '全白也全 0（均值相等）');
  const left = Buffer.from([...Array(64)].map((_, i) => (i % 8) < 4 ? 255 : 0));
  const right = Buffer.from([...Array(64)].map((_, i) => (i % 8) < 4 ? 0 : 255));
  assert.notEqual(ahash(left), ahash(right));
  assert.equal(ahash(left).length, 16);
  assert.throws(() => ahash(Buffer.alloc(10)), /64/);
});

test('hammingHex: 相同=0；一位差=1；互补=64', () => {
  assert.equal(hammingHex('0000000000000000', '0000000000000000'), 0);
  assert.equal(hammingHex('0000000000000000', '0000000000000001'), 1);
  assert.equal(hammingHex('f0f0f0f0f0f0f0f0', '0f0f0f0f0f0f0f0f'), 64);
});

const clamp = (v) => Math.max(0, Math.min(255, v));
const horiz = (base, amp) => Buffer.from([...Array(64)].map((_, i) => clamp(base + ((i % 8) - 3.5) * amp)));
const vert = (base, amp) => Buffer.from([...Array(64)].map((_, i) => clamp(base + (Math.floor(i / 8) - 3.5) * amp)));
/** 2x2 bright block at position k on dark field (same mean for all k). */
const block = (k) => Buffer.from([...Array(64)].map((_, i) => {
  const x = i % 8; const y = Math.floor(i / 8);
  const bx = (k % 4) * 2; const by = Math.floor(k / 4) * 4;
  return x >= bx && x < bx + 2 && y >= by && y < by + 2 ? 255 : 60;
}));

test('analyzeFrames: 静止重复帧对 + 亮度突变闪变事件', () => {
  const frames = [horiz(40, 20), horiz(40, 20), horiz(40, 20), vert(200, 20), vert(200, 20)];
  const r = analyzeFrames(frames, 2);
  assert.equal(r.samples, 5);
  assert.equal(r.duplicatePairs.length, 3, JSON.stringify(r.duplicatePairs));
  assert.equal(r.flickerEvents.length, 1, JSON.stringify(r.flickerEvents));
  assert.ok(r.maxFlickerDelta > 0.3);
  assert.equal(r.summary.duplicates, 3);
  assert.equal(r.summary.flicker, 1);
  assert.equal(r.duplicatePairs[0].t, 0.5);
});

test('analyzeFrames: 平滑变化不产生重复帧/闪变', () => {
  const frames = [block(0), block(1), block(2), block(3)];
  const r = analyzeFrames(frames, 2);
  assert.equal(r.duplicatePairs.length, 0, JSON.stringify(r.duplicatePairs));
  assert.equal(r.flickerEvents.length, 0, JSON.stringify(r.flickerEvents));
});

test('analyzeVideo: 真实 demo mp4 ffmpeg 采样（无 ffmpeg 时跳过）', () => {
  const demo = path.join(ROOT, 'assets/demos/showcase-360.mp4');
  const probe = spawnSync(process.env.FFMPEG_EXE || 'ffmpeg', ['-version'], { encoding: 'utf8', windowsHide: true });
  if (probe.status !== 0) { console.log('  (skip: ffmpeg not found)'); return; }
  const report = analyzeVideo(demo, { sampleFps: 2 });
  assert.equal(report.schema, 'cvs.qa-metrics/1');
  assert.equal(report.video, 'showcase-360.mp4');
  assert.ok(report.samples >= 10, `samples=${report.samples}`);
  assert.ok(report.summary.duplicates <= report.samples);
  assert.ok(Array.isArray(report.flickerEvents));
  assert.ok(report.maxFlickerDelta >= 0 && report.maxFlickerDelta <= 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
