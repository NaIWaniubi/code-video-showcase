/** Video asset probing, deterministic frame-cache preparation and motion clips. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 600;
const MAX_FRAMES = 18000;

function ffmpegBin() { return process.env.FFMPEG_EXE || 'ffmpeg'; }
function ffprobeBin() { return process.env.FFPROBE_EXE || 'ffprobe'; }

function run(bin, args, { timeout = 120000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout, maxBuffer, windowsHide: true });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const e = new Error(`${bin} exited ${r.status}: ${String(r.stderr || r.stdout || '').slice(-2000)}`);
    e.code = 'E_VIDEO_FFMPEG';
    throw e;
  }
  return r;
}

function runAsync(bin, args, { timeout = 300000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    const stdout = [];
    const stderr = [];
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      const e = new Error(`${bin} timeout after ${timeout}ms`);
      e.code = 'E_VIDEO_TIMEOUT';
      finish(e);
    }, timeout);
    const onAbort = () => {
      child.kill('SIGKILL');
      const e = new Error('video operation aborted');
      e.code = 'E_VIDEO_ABORTED';
      finish(e);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout?.on('data', (d) => stdout.push(Buffer.from(d)));
    child.stderr?.on('data', (d) => stderr.push(Buffer.from(d)));
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (code === 0) finish(null, Buffer.concat(stdout));
      else {
        const e = new Error(`${bin} exited ${code}: ${Buffer.concat(stderr).toString('utf8').slice(-2000)}`);
        e.code = 'E_VIDEO_FFMPEG';
        finish(e);
      }
    });
  });
}

function inside(root, file) {
  const r = path.resolve(root);
  const f = path.resolve(file);
  return f === r || f.startsWith(r + path.sep);
}

function resolveRootPath(root, file) {
  return path.isAbsolute(String(file || '')) ? path.resolve(String(file)) : path.resolve(root, String(file || ''));
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function assertFile(root, file, label = 'video') {
  const abs = resolveRootPath(root, file);
  if (!inside(root, abs)) {
    const e = new Error(`${label} path escapes project root: ${file}`);
    e.code = 'E_VIDEO_PATH';
    throw e;
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    const e = new Error(`${label} not found: ${file}`);
    e.code = 'E_VIDEO_INPUT';
    throw e;
  }
  const size = fs.statSync(abs).size;
  if (size <= 0 || size > MAX_VIDEO_BYTES) {
    const e = new Error(`${label} size ${size} outside (0, ${MAX_VIDEO_BYTES}]`);
    e.code = 'E_VIDEO_SIZE';
    throw e;
  }
  return abs;
}

export function probeVideo(file) {
  const abs = path.resolve(String(file || ''));
  const r = run(ffprobeBin(), [
    '-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=codec_name,width,height,r_frame_rate,avg_frame_rate,nb_read_frames,duration:format=duration',
    '-of', 'json', abs,
  ]);
  const j = JSON.parse(r.stdout || '{}');
  const s = j.streams?.[0] || {};
  const rate = String(s.avg_frame_rate || s.r_frame_rate || '0');
  const [rn, rd] = rate.split('/').map(Number);
  const fps = rn / (rd || 1);
  const duration = Number(s.duration || j.format?.duration || 0);
  const frames = Number(s.nb_read_frames || Math.round(duration * fps));
  if (!(s.width > 0 && s.height > 0 && fps > 0 && duration > 0)) {
    const e = new Error(`invalid video stream: ${JSON.stringify(s)}`);
    e.code = 'E_VIDEO_PROBE';
    throw e;
  }
  if (duration > MAX_VIDEO_SECONDS || frames > MAX_FRAMES) {
    const e = new Error(`video exceeds limits: ${duration}s / ${frames} frames`);
    e.code = 'E_VIDEO_LIMIT';
    throw e;
  }
  return { width: Number(s.width), height: Number(s.height), fps, duration, frames, codec: s.codec_name || null };
}

function frameFiles(dir) {
  return fs.readdirSync(dir).filter((n) => /^frame-\d{6}\.jpg$/.test(n)).sort();
}

function frameDigest(dir, files) {
  const hash = crypto.createHash('sha256');
  for (const name of files) {
    const data = fs.readFileSync(path.join(dir, name));
    if (!data.length) throw new Error(`empty video frame: ${name}`);
    hash.update(name);
    hash.update(':');
    hash.update(String(data.length));
    hash.update(':');
    hash.update(crypto.createHash('sha256').update(data).digest('hex'));
    hash.update('\n');
  }
  return hash.digest('hex');
}

export async function prepareVideoFrames({ file, root = process.cwd(), fps = 30, width = 1280, height = 720, signal = null } = {}) {
  const abs = assertFile(root, file);
  const probe = probeVideo(abs);
  fps = Math.trunc(Number(fps) || probe.fps || 30);
  width = Math.trunc(Number(width) || probe.width);
  height = Math.trunc(Number(height) || probe.height);
  if (!(fps >= 1 && fps <= 120 && width >= 2 && height >= 2)) {
    const e = new Error(`invalid frame geometry: ${width}x${height}@${fps}`);
    e.code = 'E_VIDEO_GEOMETRY';
    throw e;
  }
  const hash = sha256(abs).slice(0, 20);
  const dir = path.join(path.resolve(root), 'out', 'video-cache', `${hash}-${fps}-${width}x${height}`);
  const manifestPath = path.join(dir, 'manifest.json');
  const expected = Math.max(1, Math.round(probe.duration * fps));
  if (fs.existsSync(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const files = frameFiles(dir);
      const digest = frameDigest(dir, files);
      if (m.sha256 === hash && m.frames === expected && files.length === expected && m.fps === fps && m.width === width && m.height === height && m.frameDigest === digest) {
        return { ...m, dir, pattern: path.join(dir, 'frame-%06d.jpg'), cached: true };
      }
    } catch { /* rebuild corrupt cache */ }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await runAsync(ffmpegBin(), [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', abs,
    '-vf', `fps=${fps},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`,
    '-q:v', '2', '-start_number', '1', path.join(dir, 'frame-%06d.jpg'),
  ], { timeout: 300000, signal });
  const files = frameFiles(dir);
  if (files.length < expected) {
    const e = new Error(`frame extraction incomplete: ${files.length} < ${expected}`);
    e.code = 'E_VIDEO_FRAMES';
    throw e;
  }
  const manifest = {
    version: 2, sha256: hash, source: path.relative(root, abs).replace(/\\/g, '/'),
    width, height, fps, frames: files.length, duration: files.length / fps,
    frameDigest: frameDigest(dir, files), generatedBy: 'lib/video/index.mjs',
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { ...manifest, dir, pattern: path.join(dir, 'frame-%06d.jpg'), cached: false };
}

export async function generateMotionClip({ image, out, root = process.cwd(), duration = 4, fps = 30, width = 1280, height = 720, zoom = 0.12, signal = null } = {}) {
  const img = assertFile(root, image, 'image');
  const target = resolveRootPath(root, out || path.join('assets', 'generated', `motion-${Date.now()}.mp4`));
  if (!inside(root, target)) {
    const e = new Error(`output path escapes project root: ${out}`);
    e.code = 'E_VIDEO_PATH';
    throw e;
  }
  duration = Number(duration);
  fps = Math.trunc(Number(fps));
  width = Math.trunc(Number(width));
  height = Math.trunc(Number(height));
  zoom = Math.min(0.8, Math.max(0, Number(zoom) || 0));
  if (!(duration > 0 && duration <= 60 && fps >= 1 && fps <= 120 && width >= 2 && height >= 2)) {
    const e = new Error('invalid motion clip parameters');
    e.code = 'E_VIDEO_GEOMETRY';
    throw e;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const frames = Math.round(duration * fps);
  const z = `min(zoom+${zoom.toFixed(4)},${(1 + zoom).toFixed(4)})`;
  await runAsync(ffmpegBin(), [
    '-hide_banner', '-loglevel', 'error', '-y', '-loop', '1', '-i', img,
    '-vf', `scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase,crop=${width * 2}:${height * 2},zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`,
    '-t', String(duration), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', target,
  ], { timeout: 300000, signal });
  const probe = probeVideo(target);
  return { path: target, sha256: sha256(target), ...probe };
}

export function videoCacheRelative(dir, root = process.cwd()) {
  return path.relative(root, dir).replace(/\\/g, '/');
}
