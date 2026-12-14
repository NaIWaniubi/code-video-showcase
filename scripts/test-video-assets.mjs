#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { probeVideo, prepareVideoFrames, generateMotionClip } from '../lib/video/index.mjs';
import { segmentHash } from '../templates/plan.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-video-assets-'));
const ffmpeg = process.env.FFMPEG_EXE || 'ffmpeg';
let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};
const run = (args) => {
  const r = spawnSync(ffmpeg, args, { encoding: 'utf8', timeout: 120000, windowsHide: true });
  assert.equal(r.status, 0, r.stderr || r.stdout);
};

try {
  const clip = path.join(tmp, 'clip.mp4');
  run(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=10:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip]);

  await test('probeVideo reads geometry/fps/duration/frames', () => {
    const p = probeVideo(clip);
    assert.equal(p.width, 320);
    assert.equal(p.height, 180);
    assert.equal(p.fps, 10);
    assert.equal(p.frames, 10);
    assert.ok(p.duration >= 0.9 && p.duration <= 1.1);
  });

  await test('prepareVideoFrames extracts the expected frame count', async () => {
    const p = await prepareVideoFrames({ file: clip, root: tmp, fps: 5, width: 160, height: 90 });
    assert.equal(p.frames, 5);
    assert.equal(p.fps, 5);
    assert.equal(p.width, 160);
    assert.equal(p.height, 90);
    assert.ok(fs.existsSync(path.join(p.dir, 'frame-000001.jpg')));
    assert.ok(fs.existsSync(path.join(p.dir, 'frame-000005.jpg')));
  });

  await test('frame cache is idempotent', async () => {
    const a = await prepareVideoFrames({ file: clip, root: tmp, fps: 5, width: 160, height: 90 });
    const b = await prepareVideoFrames({ file: clip, root: tmp, fps: 5, width: 160, height: 90 });
    assert.equal(b.cached, true);
    assert.equal(a.sha256, b.sha256);
  });

  await test('cache detects a missing middle frame', async () => {
    const p = await prepareVideoFrames({ file: clip, root: tmp, fps: 5, width: 160, height: 90 });
    fs.rmSync(path.join(p.dir, 'frame-000003.jpg'));
    const rebuilt = await prepareVideoFrames({ file: clip, root: tmp, fps: 5, width: 160, height: 90 });
    assert.equal(rebuilt.cached, false);
    assert.ok(fs.existsSync(path.join(rebuilt.dir, 'frame-000003.jpg')));
  });

  await test('path escape is rejected', async () => {
    await assert.rejects(() => prepareVideoFrames({ file: path.join(tmp, '..', 'escape.mp4'), root: tmp }), /escapes project root/);
  });

  await test('relative image paths resolve against root', async () => {
    const image = path.join(tmp, 'still.png');
    run(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=1', '-frames:v', '1', image]);
    const out = await generateMotionClip({ image: 'still.png', out: 'motion-relative.mp4', root: tmp, duration: 0.5, fps: 10, width: 160, height: 90, zoom: 0.1 });
    assert.ok(fs.existsSync(out.path));
  });

  await test('generateMotionClip creates a decodable MP4', async () => {
    const image = path.join(tmp, 'still.png');
    run(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=1', '-frames:v', '1', image]);
    const out = path.join(tmp, 'motion.mp4');
    const p = await generateMotionClip({ image, out, root: tmp, duration: 1, fps: 10, width: 160, height: 90, zoom: 0.1 });
    assert.ok(fs.existsSync(out));
    assert.equal(p.width, 160);
    assert.equal(p.height, 90);
    assert.equal(p.fps, 10);
    assert.ok(p.frames >= 9 && p.frames <= 11);
  });
  await test('filter and video changes invalidate segment identity', () => {
    const meta = { fps: 30, width: 320, height: 180, bpm: 120 };
    const seg = { id: 'r01-style', kind: 'style', page: 'templates/segment.html', startFrame: 0, frames: 30 };
    const spec = { look: { filters: [] }, assets: [] };
    const a = segmentHash(seg, meta, spec);
    const b = segmentHash(seg, meta, { look: { filters: [{ type: 'contrast', amount: 0.2 }] }, assets: [] });
    const c = segmentHash({ ...seg, video: { assetId: 'bg', assetHash: 'abc' } }, meta, spec);
    assert.notEqual(a, b);
    assert.notEqual(a, c);
  });
  await test('scaffold includes runtime filter and video modules', () => {
    const dir = path.join(tmp, 'scaffold');
    const r = spawnSync(process.execPath, [path.resolve('scripts/new-project.mjs'), '--out', dir, '--styles', '1', '--force'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.ok(fs.existsSync(path.join(dir, 'lib', 'filters', 'index.mjs')));
    assert.ok(fs.existsSync(path.join(dir, 'lib', 'video', 'index.mjs')));
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} checks passed`);
