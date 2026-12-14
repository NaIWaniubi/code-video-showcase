/** Shared audio asset policy and FFmpeg helpers for V3 beat/master commands. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const AUDIO_ASSET_LIMITS = Object.freeze({
  maxDefaultBytes: 8 * 1024 * 1024,
  maxSingleBytes: 8 * 1024 * 1024,
});

const CLEAR_LICENSES = new Set(['cc0', 'cc0-1.0', 'public-domain', 'pd']);
const ATTRIBUTION_LICENSES = new Set(['cc-by-4.0', 'cc-by-3.0']);

export function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** Resolve symlinks/junctions through the nearest existing ancestor, including missing outputs. */
export function canonicalPath(file) {
  const absolute = path.resolve(String(file));
  const suffix = [];
  let cursor = absolute;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cursor);
      return path.join(real, ...suffix);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function pathIdentity(file) {
  const canonical = canonicalPath(file);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function assertDistinctPaths(entries) {
  const seen = new Map();
  for (const [label, file] of entries) {
    const identity = pathIdentity(file);
    const previous = seen.get(identity);
    if (previous) throw new Error(`${label} and ${previous} alias the same file; paths must be distinct`);
    seen.set(identity, label);
  }
}

export function atomicWriteFileSync(file, data) {
  const target = path.resolve(String(file));
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(temp, 'wx');
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;
    fs.renameSync(temp, target);
  } catch (error) {
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

export function atomicReplaceFileSync(temp, target) {
  fs.renameSync(temp, target);
}

export function resolveInsideRoot(root, relative) {
  if (typeof relative !== 'string' || !relative.trim()) throw new Error('asset path must be a non-empty string');
  const portable = relative.replace(/\\/g, '/');
  if (path.isAbsolute(relative) || path.isAbsolute(portable) || /^[a-z]:/i.test(portable) || portable.startsWith('//')) {
    throw new Error(`asset path must be project-relative: ${relative}`);
  }
  if (portable.split('/').some((segment) => segment === '..')) {
    throw new Error(`asset path escapes project root: ${relative}`);
  }
  const base = canonicalPath(root);
  const resolved = path.resolve(base, ...portable.split('/'));
  const real = canonicalPath(resolved);
  const rel = path.relative(base, real);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`asset path escapes project root through realpath: ${relative}`);
  }
  return real;
}

export function validateAudioAsset(record, options = {}) {
  const issues = [];
  const maxBytes = options.maxBytes || AUDIO_ASSET_LIMITS.maxSingleBytes;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, issues: ['asset record must be an object'] };
  }
  for (const key of ['id', 'kind', 'path']) {
    if (typeof record[key] !== 'string' || !record[key].trim()) issues.push(`${key} is required`);
  }
  if (typeof record.path === 'string' && record.path.trim()) {
    const portable = record.path.replace(/\\/g, '/');
    if (path.isAbsolute(record.path) || path.isAbsolute(portable) || /^[a-z]:/i.test(portable) || portable.startsWith('//') || portable.split('/').includes('..')) {
      issues.push('path must be a safe project-relative path');
    }
  }
  const license = String(record.license || '').trim();
  const normalized = license.toLowerCase();
  if (!license) issues.push('license is required');
  else if (/nc|nd|sampling\+/i.test(license)) issues.push(`non-commercial/no-derivatives/sampling+ license is not allowed: ${license}`);
  else if (!CLEAR_LICENSES.has(normalized) && !ATTRIBUTION_LICENSES.has(normalized)) {
    issues.push(`unverified license is not allowed: ${license}`);
  } else if (ATTRIBUTION_LICENSES.has(normalized) && !String(record.attribution || '').trim()) {
    issues.push(`attribution is required for ${license}`);
  }
  if (record.allowRedistribution !== true) issues.push('allowRedistribution must be true');
  const bytes = Number(record.bytes ?? options.actualBytes);
  if (!Number.isFinite(bytes) || bytes < 0 || !Number.isInteger(bytes)) issues.push('bytes must be a finite non-negative integer');
  else if (bytes > maxBytes) issues.push(`asset bytes ${bytes} exceed limit ${maxBytes}`);
  if (options.actualBytes != null && Number(record.bytes) !== Number(options.actualBytes)) issues.push('bytes does not match file bytes');
  if (!/^[a-f0-9]{64}$/.test(String(record.sha256 || ''))) issues.push('sha256 must be a lowercase 64-character digest');
  if (options.actualSha256 && record.sha256 !== options.actualSha256) issues.push('sha256 does not match file bytes');
  return { ok: issues.length === 0, issues };
}

export function validateAudioManifest(manifest, options = {}) {
  const issues = [];
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.assets)) {
    return { ok: false, issues: ['manifest.assets must be an array'], totalBytes: 0 };
  }
  const top = validateAudioAsset({
    id: '__manifest__', kind: 'manifest', path: 'manifest.json',
    license: manifest.license,
    allowRedistribution: manifest.allowRedistribution,
    sha256: manifest.sha256 || '0'.repeat(64),
    bytes: 0,
    attribution: manifest.attribution,
  });
  issues.push(...top.issues.filter((issue) => !issue.startsWith('sha256')));
  let totalBytes = 0;
  for (let i = 0; i < manifest.assets.length; i++) {
    const asset = manifest.assets[i];
    const checked = validateAudioAsset({ ...asset, license: asset?.license || manifest.license, allowRedistribution: asset?.allowRedistribution ?? manifest.allowRedistribution });
    issues.push(...checked.issues.map((issue) => `assets[${i}]: ${issue}`));
    totalBytes += Number(asset?.bytes) || 0;
    if (options.root && options.verifyHashes !== false && asset?.path) {
      try {
        const file = resolveInsideRoot(options.root, asset.path);
        const stat = fs.statSync(file);
        if (!stat.isFile()) issues.push(`assets[${i}]: not a regular file`);
        else {
          if (stat.size !== asset.bytes) issues.push(`assets[${i}]: bytes mismatch`);
          const digest = sha256File(file);
          if (digest !== asset.sha256) issues.push(`assets[${i}]: sha256 mismatch`);
        }
      } catch (error) {
        issues.push(`assets[${i}]: ${error.message}`);
      }
    }
  }
  if (totalBytes > AUDIO_ASSET_LIMITS.maxDefaultBytes) issues.push(`default audio assets exceed 8MB: ${totalBytes}`);
  return { ok: issues.length === 0, issues, totalBytes };
}

export function buildMasterArgs({ input, output, json, config = {} }) {
  const args = [input, '--out', output, '--json', json, '--profile', config.profile || 'cvs'];
  if (config.targetLufs != null) args.push('--target-lufs', String(config.targetLufs));
  if (config.truePeakCeiling != null) args.push('--true-peak', String(config.truePeakCeiling));
  if (config.lra != null) args.push('--lra', String(config.lra));
  return args;
}

export function resolveVoDuckingOwner(audio) {
  return audio?.duck ? 'synth' : 'compile';
}

export function voMixFilter(audio) {
  const mix = '[mduck][1:a]amix=inputs=2:duration=longest:normalize=0[aout]';
  if (resolveVoDuckingOwner(audio) === 'synth') return `[0:a][1:a]amix=inputs=2:duration=longest:normalize=0[aout]`;
  return `[0:a][1:a]sidechaincompress=threshold=0.04:ratio=10:attack=15:release=350[mduck];${mix}`;
}

export function runFfmpeg(args, options = {}) {
  const ffmpeg = options.ffmpeg || process.env.FFMPEG || 'ffmpeg';
  const result = spawnSync(ffmpeg, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: options.env || process.env,
  });
  if (result.error) throw result.error;
  return result;
}

export function probeAudio(file, options = {}) {
  const ffprobe = options.ffprobe || process.env.FFPROBE || 'ffprobe';
  const result = spawnSync(ffprobe, [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries',
    'stream=codec_name,sample_rate,channels:format=duration,size', '-of', 'json', file,
  ], { encoding: 'utf8', maxBuffer: 1024 * 1024, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`ffprobe failed: ${result.stderr.trim()}`);
  return JSON.parse(result.stdout);
}
