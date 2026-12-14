#!/usr/bin/env node
/**
 * test-ref-video.mjs — 参考片反推引擎回归（R4 旗舰能力）。
 *
 * 纯函数单元 + FFmpeg 合成片端到端。所有用例先注册、统一执行，最后才输出汇总；
 * FFmpeg 缺失时 e2e 明确失败，绝不把未执行算成 passed。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)));

function spawnDetail(result) {
  const tail = (value) => String(value || '').trim().split(/\r?\n/).slice(-12).join('\n');
  return `status=${result.status} signal=${result.signal} error=${result.error ? `${result.error.code || ''}: ${result.error.message || result.error}` : 'none'}\nstdout:\n${tail(result.stdout) || '(empty)'}\nstderr:\n${tail(result.stderr) || '(empty)'}`;
}

function assertSpawnOk(label, result) {
  assert.equal(result.error, undefined, `${label}: ${spawnDetail(result)}`);
  assert.equal(result.status, 0, `${label}: ${spawnDetail(result)}`);
}

function ffmpegAvailable() {
  const bin = process.env.FFMPEG || 'ffmpeg';
  return spawnSync(bin, ['-version'], { encoding: 'utf8', timeout: 10000 }).status === 0;
}

const HAS_FFMPEG = ffmpegAvailable();
const FFMPEG = process.env.FFMPEG || 'ffmpeg';

function syntheticVideo(dir, duration, frequency) {
  const mp4 = path.join(dir, 'syn.mp4');
  const gen = spawnSync(FFMPEG, [
    '-f', 'lavfi', '-i', `testsrc=duration=${duration}:size=320x240:rate=30`,
    '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${duration}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', mp4,
  ], { encoding: 'utf8', timeout: 120000 });
  assertSpawnOk('ffmpeg 生成合成片', gen);
  return mp4;
}

const { inferStructure, buildReport } = await load('scripts/lib/ref-video-core.mjs');

test('inferStructure：BPM 在场时 flash.each 一拍派生（R2-25 硬约束）', () => {
  const cuts = [8, 9, 13, 14, 18, 19, 23, 24, 27,
    27.5, 28, 28.5, 29,
    29.5, 30, 30.5, 31];
  const st = inferStructure({ duration: 41, cuts, bpm: 120 });
  assert.equal(st.ok, true);
  assert.equal(st.flash.each, 0.5, `each 应按 60/bpm=0.5 派生，实际 ${st.flash.each}`);
  assert.equal(st.flash.count, 1, `快闪簇应检出 1 组，实际 ${st.flash.count}`);
});

test('inferStructure：无 BPM 时 each 不臆造（null），退化输入残差有界且入 notes', () => {
  const st = inferStructure({ duration: 41, cuts: [8], bpm: null });
  assert.equal(st.flash.each, null);
  assert.ok(Math.abs(st.residualVsSource) <= 3.5, `残差应有界：${st.residualVsSource}`);
  assert.ok((st.notes || []).some((n) => /残差|兜底/.test(n)), `notes 应含残差/兜底说明：${JSON.stringify(st.notes)}`);
});

test('inferStructure：card 必须小于 round 的 55%（结构闸不松）', () => {
  const cuts = [];
  for (let t = 8; t < 36; t += 3.5) cuts.push(Number(t.toFixed(2)));
  cuts.push(38);
  const st = inferStructure({ duration: 41, cuts, bpm: 100 });
  assert.ok(st.card <= st.round * 0.55 + 1e-9, `card=${st.card} round=${st.round}`);
  assert.ok(st.card >= 1 && st.card <= 2 && st.round >= 3 && st.round <= 8, `范围越界：${JSON.stringify(st)}`);
});

test('inferStructure：invalid duration 直接 ok:false', () => {
  assert.equal(inferStructure({ duration: -1 }).ok, false);
  assert.equal(inferStructure({}).ok, false);
});

test('buildReport：specPatch 结构完整、theme 只取 id（无别名）', () => {
  const structure = inferStructure({ duration: 41, cuts: [8], bpm: 120 });
  const report = buildReport({
    source: 'demo.mp4',
    probe: { duration: 41, fps: 30, width: 1920, height: 1080, hasAudio: true },
    clusters: [],
    structure,
    tempo: { method: 'energy-flux-autocorr', bpm: 120, confidence: 0.6 },
    appliedTheme: { theme: { id: 'coral-noir', name: '珊瑚暗夜', confidence: 0.7 }, palette: [], metrics: {}, hints: {} },
  });
  assert.equal(report.ok, true);
  assert.equal(report.specPatch.look.theme, 'coral-noir');
  assert.equal(report.specPatch.audio.bpm, 120);
  assert.equal(report.specPatch.structure.opening, structure.opening);
  assert.equal(report.specPatch.structure.flash.count, structure.flash.count);
  assert.equal(report.tempo.bpm, 120);
});

test('e2e：合成片反推产出可解析报告（含 probe/structure/visual）', () => {
  assert.ok(HAS_FFMPEG, 'FFmpeg is required for ref-video integration tests');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-refvideo-'));
  try {
    const mp4 = syntheticVideo(dir, 12, 440);
    const outDir = path.join(dir, 'report');
    const r = spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'ref-video.mjs'), '--video', mp4, '--out', outDir, '--json',
    ], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    assertSpawnOk('ref-video e2e', r);
    const j = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.ok(j.probe.duration > 10, `时长：${j.probe.duration}`);
    assert.equal(j.probe.width, 320);
    assert.ok(j.structure.ok, '结构推断应成功');
    assert.ok(Number.isInteger(j.structure.flash.count) && j.structure.flash.count >= 0);
    assert.ok(typeof j.visual?.theme?.id === 'string', `theme=${JSON.stringify(j.visual?.theme)}`);
    assert.ok(fs.existsSync(path.join(outDir, 'ref-report.json')), '报告应落在临时 --out 目录');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('e2e --apply：把 patch 并入既有 spec 且不毁原内容', () => {
  assert.ok(HAS_FFMPEG, 'FFmpeg is required for ref-video integration tests');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-refvideo-apply-'));
  try {
    const mp4 = syntheticVideo(dir, 12, 440);
    const spec0 = path.join(dir, 'base.json');
    fs.writeFileSync(spec0, JSON.stringify({
      meta: { name: 'demo' },
      look: { mode: 'showcase', style: 'flat' },
      audio: { mood: 'warm' },
      structure: { opening: 9, round: 5, card: 1, moreCard: 1, ending: 7, flash: { count: 3, each: 0.5 } },
    }, null, 2));
    const r2 = spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'ref-video.mjs'), '--video', mp4,
      '--apply', spec0, '--out', path.join(dir, 'rep'),
    ], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    assertSpawnOk('ref-video --apply', r2);
    const out = JSON.parse(fs.readFileSync(spec0, 'utf8'));
    assert.equal(out.meta.name, 'demo');
    assert.equal(out.look.style, 'flat');
    assert.equal(out.audio.mood, 'warm');
    assert.notEqual(out.structure.opening, 9, 'opening 应被实测值替换');
    assert.ok(typeof out.structure.round === 'number' && out.structure.round >= 3);
    assert.ok(out.look.theme, 'look.theme 应被写入主题 id');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('e2e：参考片 → --emit-spec → 新 spec lint 干净（结构精确闭合）', () => {
  assert.ok(HAS_FFMPEG, 'FFmpeg is required for ref-video integration tests');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-emit-'));
  try {
    const mp4 = syntheticVideo(dir, 8, 330);
    const outSpec = path.join(dir, 'new.spec.json');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/ref-video.mjs'),
      '--video', mp4, '--emit-spec', outSpec], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    assertSpawnOk('ref-video --emit-spec', r);
    const lint = spawnSync(process.execPath, ['bin/cvs.mjs', 'lint', outSpec, '--root', ROOT],
      { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.equal(lint.error, undefined, `emitted spec lint: ${spawnDetail(lint)}`);
    assert.equal(lint.status, 0, `emitted spec lint: ${spawnDetail(lint)}`);
    assert.match((lint.stdout || '') + (lint.stderr || ''), /0 error/, '应无 error（warn 可接受）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

let passed = 0;
let failed = 0;
let skipped = 0;
for (const { name, fn } of tests) {
  try {
    const result = fn();
    if (result === 'skip') {
      skipped++;
      console.log(`- skip ${name}`);
    } else {
      passed++;
      console.log(`✓ ${name}`);
    }
  } catch (error) {
    failed++;
    console.error(`✗ ${name}\n  ${error.stack || error}`);
  }
}

console.log(`\n${passed} checks passed${skipped ? `, ${skipped} skipped` : ''}${failed ? `, ${failed} failed` : ''}`);
if (failed || passed === 0) process.exit(1);
