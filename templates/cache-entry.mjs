/**
 * cache-entry.mjs — validated, content-addressed segment cache entries.
 *
 * A cache hit is a claim about bytes, not about filenames.  Every hit therefore
 * checks the plan hash, the requested render knobs, the MP4 SHA-256 and the real
 * video geometry/frame count.  Old v1 entries (hash/frames only) are ignored.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const CACHE_SCHEMA = 'cvs.segment.cache/v2';

export function sha256File(file) {
  const fd = fs.openSync(file, 'r');
  const h = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function fpsNumber(value) {
  const s = String(value || '').trim();
  if (!s || s === '0/0') return 0;
  const [a, b] = s.split('/').map(Number);
  return b ? a / b : a;
}

/** Probe the decoded video stream. Returns null when ffprobe cannot read it. */
export function probeVideo(file, ffprobe = process.env.FFPROBE || 'ffprobe') {
  if (!file || !fs.existsSync(file)) return null;
  const r = spawnSync(ffprobe, [
    '-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,avg_frame_rate,r_frame_rate,nb_read_frames',
    '-of', 'json', file,
  ], { encoding: 'utf8', timeout: 120000, windowsHide: true });
  if (r.status !== 0) return null;
  try {
    const streams = JSON.parse(r.stdout).streams || [];
    const s = streams[0];
    if (!s) return null;
    return {
      width: Number(s.width) || 0,
      height: Number(s.height) || 0,
      fps: fpsNumber(s.avg_frame_rate || s.r_frame_rate),
      frames: Number(s.nb_read_frames) || 0,
    };
  } catch { return null; }
}

export function probeFrames(file, ffprobe) {
  return probeVideo(file, ffprobe)?.frames ?? -1;
}

function sameFps(a, b) {
  return Math.abs(Number(a) - Number(b)) <= 1e-6;
}

/**
 * Validate one cache pair.  Any missing/legacy/corrupt field is a miss.
 * Expected: {hash, knobs, frames, width, height, fps}.
 */
export function readCacheEntry(cacheDir, base, expected, ffprobe) {
  const mp4 = path.join(cacheDir, `${base}.mp4`);
  const json = path.join(cacheDir, `${base}.json`);
  if (!fs.existsSync(mp4) || !fs.existsSync(json)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(json, 'utf8'));
    if (meta.schema !== CACHE_SCHEMA) return null;
    if (String(meta.hash) !== String(expected.hash)) return null;
    if (String(meta.knobs || 'default') !== String(expected.knobs || 'default')) return null;
    if (Number(meta.frames) !== Number(expected.frames)) return null;
    if (!meta.sha256 || sha256File(mp4) !== meta.sha256) return null;
    const p = probeVideo(mp4, ffprobe);
    if (!p) return null;
    if (p.frames !== Number(expected.frames)) return null;
    if (expected.width && p.width !== Number(expected.width)) return null;
    if (expected.height && p.height !== Number(expected.height)) return null;
    if (expected.fps && !sameFps(p.fps, Number(expected.fps))) return null;
    return { ...meta, file: mp4, probe: p };
  } catch { return null; }
}

export function copyFileAtomic(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dest);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

/** Write a v2 cache pair atomically enough that a reader never sees half a file. */
export function writeCacheEntry(cacheDir, base, outAbs, expected, extra = {}) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const p = probeVideo(outAbs, extra.ffprobe);
  if (!p) throw new Error('cannot cache: ffprobe could not read rendered MP4');
  if (p.frames !== Number(expected.frames)) throw new Error(`cannot cache: frame mismatch ${p.frames}/${expected.frames}`);
  if (expected.width && p.width !== Number(expected.width)) throw new Error(`cannot cache: width mismatch ${p.width}/${expected.width}`);
  if (expected.height && p.height !== Number(expected.height)) throw new Error(`cannot cache: height mismatch ${p.height}/${expected.height}`);
  if (expected.fps && !sameFps(p.fps, Number(expected.fps))) throw new Error(`cannot cache: fps mismatch ${p.fps}/${expected.fps}`);

  const sha256 = sha256File(outAbs);
  const mp4 = path.join(cacheDir, `${base}.mp4`);
  const json = path.join(cacheDir, `${base}.json`);
  const tmpMp4 = `${mp4}.tmp-${process.pid}-${Date.now()}`;
  const tmpJson = `${json}.tmp-${process.pid}-${Date.now()}`;
  const meta = {
    schema: CACHE_SCHEMA,
    id: extra.id || null,
    hash: expected.hash,
    knobs: expected.knobs || 'default',
    frames: p.frames,
    width: p.width,
    height: p.height,
    fps: p.fps,
    sha256,
    bytes: fs.statSync(outAbs).size,
    seconds: extra.seconds ?? null,
    capture: extra.capture || null,
    at: new Date().toISOString(),
  };
  try {
    fs.copyFileSync(outAbs, tmpMp4);
    fs.writeFileSync(tmpJson, JSON.stringify(meta, null, 2));
    fs.renameSync(tmpMp4, mp4);
    fs.renameSync(tmpJson, json);
  } finally {
    try { fs.rmSync(tmpMp4, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(tmpJson, { force: true }); } catch { /* ignore */ }
  }
  return meta;
}
