import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SHA_RE = /^[a-f0-9]{64}$/i;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

export function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function realpathAllowMissing(target) {
  let current = path.resolve(target);
  const suffix = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...suffix);
}

function inside(root, candidate) {
  const rootReal = fs.realpathSync(root);
  const candidateReal = fs.existsSync(candidate) ? fs.realpathSync(candidate) : realpathAllowMissing(candidate);
  const rel = path.relative(rootReal, candidateReal);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Read RIFF/WAVE metadata incrementally without decoding or importing a media library. */
export function readWavMetadata(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const header = Buffer.alloc(12);
    if (fs.readSync(fd, header, 0, 12, 0) !== 12 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('E_VOICE_WAV: expected a RIFF/WAVE file');
    }
    const riffEnd = header.readUInt32LE(4) + 8;
    if (riffEnd < 12 || riffEnd > fileSize) throw new Error('E_VOICE_WAV: truncated RIFF container');
    let offset = 12;
    let format = null;
    let dataBytes = 0;
    while (offset + 8 <= riffEnd) {
      const chunk = Buffer.alloc(8);
      if (fs.readSync(fd, chunk, 0, 8, offset) !== 8) throw new Error('E_VOICE_WAV: truncated chunk header');
      const type = chunk.toString('ascii', 0, 4);
      const size = chunk.readUInt32LE(4);
      const start = offset + 8;
      const end = start + size;
      if (end > riffEnd) throw new Error('E_VOICE_WAV: chunk exceeds RIFF container');
      if (type === 'fmt ') {
        if (size < 16) throw new Error('E_VOICE_WAV: invalid fmt chunk');
        const fmt = Buffer.alloc(Math.min(size, 40));
        if (fs.readSync(fd, fmt, 0, fmt.length, start) !== fmt.length) throw new Error('E_VOICE_WAV: truncated fmt chunk');
        format = {
          encoding: fmt.readUInt16LE(0),
          channels: fmt.readUInt16LE(2),
          sampleRate: fmt.readUInt32LE(4),
          byteRate: fmt.readUInt32LE(8),
          blockAlign: fmt.readUInt16LE(12),
          bitsPerSample: fmt.readUInt16LE(14),
        };
      } else if (type === 'data') {
        if (!size) throw new Error('E_VOICE_WAV: empty data chunk');
        dataBytes = size;
      }
      offset = end + (size & 1);
    }
    if (!format || !format.sampleRate || !format.channels || !format.bitsPerSample || !format.blockAlign || !format.byteRate || !dataBytes) {
      throw new Error('E_VOICE_WAV: missing or invalid fmt/data chunk');
    }
    if (format.byteRate !== format.sampleRate * format.blockAlign) throw new Error('E_VOICE_WAV: inconsistent byteRate/blockAlign');
    if (format.encoding === 1 || format.encoding === 3) {
      const expectedAlign = format.channels * Math.ceil(format.bitsPerSample / 8);
      if (format.blockAlign !== expectedAlign || dataBytes % format.blockAlign !== 0) {
        throw new Error('E_VOICE_WAV: blockAlign does not match channels/bitsPerSample');
      }
    }
    return {
      duration: Number((dataBytes / format.byteRate).toFixed(6)),
      sampleRate: format.sampleRate,
      channels: format.channels,
      bitsPerSample: format.bitsPerSample,
      blockAlign: format.blockAlign,
      encoding: format.encoding === 1 ? 'pcm' : format.encoding === 3 ? 'float' : String(format.encoding),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeWords(words, start = 0, duration = Infinity) {
  if (!Array.isArray(words)) return undefined;
  if (!words.length) throw new Error('E_VOICE_WORDS: words must be a non-empty array when provided');
  let previousEnd = -Infinity;
  return words.map((word) => {
    const w = String(word.w ?? word.text ?? '').trim();
    const t0 = Number(word.t0 ?? word.start);
    const t1 = Number(word.t1 ?? word.end);
    if (!w || !Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0
      || t0 < start || t1 > start + duration || t0 < previousEnd - 0.02) {
      throw new Error('E_VOICE_WORDS: each word needs non-empty w and finite ordered timestamps inside its VO cue');
    }
    previousEnd = t1;
    return {
      w,
      t0: Number(t0.toFixed(3)),
      t1: Number(t1.toFixed(3)),
      ...(word.probability != null ? { probability: Number(Number(word.probability).toFixed(4)) } : {}),
    };
  });
}

export function createVoiceAsset({
  root,
  audio,
  assetId,
  source = 'user-import',
  license = 'user-provided',
  meta = {},
  backend,
  model,
  voice,
  speed,
  seed,
} = {}) {
  if (!root || !audio) throw new Error('E_VOICE_ARG: root and audio are required');
  const absRoot = path.resolve(root);
  const absAudio = path.resolve(audio);
  if (!fs.existsSync(absAudio) || !fs.statSync(absAudio).isFile()) throw new Error(`E_VOICE_MEDIA: no such file: ${absAudio}`);
  const id = String(assetId || `vo-${sha256File(absAudio).slice(0, 16)}`);
  if (!SAFE_ID_RE.test(id)) throw new Error('E_VOICE_ASSET_ID: unsafe asset id');
  const info = readWavMetadata(absAudio);
  const hash = sha256File(absAudio);
  const relativePath = path.posix.join('assets', 'vo', `${id}${path.extname(absAudio).toLowerCase() || '.wav'}`);
  const absolutePath = path.join(absRoot, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  if (!inside(absRoot, absolutePath)) throw new Error('E_VOICE_ASSET: destination escapes project root');
  if (path.resolve(absAudio) !== path.resolve(absolutePath)) fs.copyFileSync(absAudio, absolutePath);
  const asset = {
    id,
    kind: 'audio',
    path: relativePath,
    hash,
    source,
    meta: {
      sha256: hash,
      duration: info.duration,
      sampleRate: info.sampleRate,
      channels: info.channels,
      bitsPerSample: info.bitsPerSample,
      encoding: info.encoding,
      source,
      license,
      ...(backend ? { backend } : {}),
      ...(model ? { model } : {}),
      ...(voice ? { voice } : {}),
      ...(speed != null ? { speed } : {}),
      ...(seed != null ? { seed } : {}),
      ...meta,
    },
  };
  return { asset, absolutePath, relativePath, metadata: info };
}

export function attachVoiceAsset(spec, created, {
  text,
  start = 0,
  duration,
  words,
  backend,
  model,
  voice,
  speed,
  seed,
  license,
} = {}) {
  if (!String(text || '').trim()) throw new Error('E_VOICE_TEXT: transcript text is required');
  const startValue = Number(start);
  const durationValue = Number(duration ?? created.metadata.duration);
  if (!Number.isFinite(startValue) || startValue < 0 || !Number.isFinite(durationValue) || durationValue <= 0) {
    throw new Error('E_VOICE_TIMING: start must be non-negative and duration must be positive');
  }
  const next = structuredClone(spec || {});
  next.assets = Array.isArray(next.assets) ? next.assets : [];
  next.audio = next.audio && typeof next.audio === 'object' ? next.audio : {};
  next.audio.vo = Array.isArray(next.audio.vo) ? next.audio.vo : [];
  const idx = next.assets.findIndex((asset) => asset.id === created.asset.id);
  if (idx >= 0) next.assets[idx] = created.asset; else next.assets.push(created.asset);
  const normalizedWords = normalizeWords(words, startValue, durationValue);
  const row = {
    text: String(text).trim(),
    start: Number(startValue.toFixed(3)),
    duration: Number(durationValue.toFixed(3)),
    source: {
      kind: 'asset',
      assetId: created.asset.id,
      path: created.relativePath,
      sha256: created.asset.hash,
      ...(backend || created.asset.meta.backend ? { engine: backend || created.asset.meta.backend } : {}),
      ...(model || created.asset.meta.model ? { model: model || created.asset.meta.model } : {}),
      ...(voice || created.asset.meta.voice ? { voice: voice || created.asset.meta.voice } : {}),
      ...(speed != null || created.asset.meta.speed != null ? { speed: speed ?? created.asset.meta.speed } : {}),
      ...(seed != null || created.asset.meta.seed != null ? { seed: seed ?? created.asset.meta.seed } : {}),
      license: license || created.asset.meta.license || 'user-provided',
    },
    ...(normalizedWords ? { words: normalizedWords } : {}),
  };
  next.audio.vo.push(row);
  return next;
}

export function resolveVoiceAssetPath(source, root) {
  if (!source || source.kind !== 'asset' || !source.path) throw new Error('E_VOICE_SOURCE: VO row is not bound to an asset path');
  const absolutePath = path.resolve(root, ...String(source.path).split('/'));
  if (!inside(path.resolve(root), absolutePath)) throw new Error('E_VOICE_ASSET: path escapes project root');
  if (!fs.existsSync(absolutePath)) throw new Error(`E_VOICE_ASSET: file not found: ${absolutePath}`);
  const actual = sha256File(absolutePath);
  if (!source.sha256 || !SHA_RE.test(source.sha256) || actual !== source.sha256.toLowerCase()) {
    throw new Error(`E_VOICE_HASH: sha256 mismatch for ${source.path}`);
  }
  return absolutePath;
}

export function resolveVoiceAsset(spec, vo, root) {
  const source = vo?.source;
  if (!source || source.kind !== 'asset') throw new Error('E_VOICE_SOURCE: VO row is not bound to an asset');
  const assets = Array.isArray(spec?.assets) ? spec.assets : [];
  const asset = source.assetId
    ? assets.find((item) => item.id === source.assetId)
    : assets.find((item) => item.kind === 'audio' && item.hash === source.sha256);
  if (!asset) throw new Error(`E_VOICE_ASSET: asset not found: ${source.assetId || source.sha256}`);
  const rel = source.path || asset.path;
  if (!rel) throw new Error('E_VOICE_ASSET: asset path missing');
  const absolutePath = path.resolve(root, ...String(rel).split('/'));
  if (!inside(path.resolve(root), absolutePath)) throw new Error('E_VOICE_ASSET: path escapes project root');
  if (!fs.existsSync(absolutePath)) throw new Error(`E_VOICE_ASSET: file not found: ${absolutePath}`);
  const actual = sha256File(absolutePath);
  const expected = source.sha256 || asset.hash || asset.meta?.sha256;
  if (!expected || !SHA_RE.test(expected) || actual !== expected.toLowerCase()) {
    throw new Error(`E_VOICE_HASH: sha256 mismatch for ${rel}`);
  }
  return { asset, absolutePath, sha256: actual };
}

function nextBackupPath(file) {
  if (!fs.existsSync(file)) return file;
  for (let i = 1; i < 1000; i++) {
    const candidate = `${file}.${i}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error('E_VOICE_BACKUP: no free backup slot');
}

export function applyVoiceAsset({ root, specPath, audio, assetId, text, start = 0, words, source, license, meta, spec } = {}) {
  if (!specPath && !spec) throw new Error('E_VOICE_ARG: specPath or spec is required');
  const target = specPath ? path.resolve(specPath) : null;
  const doc = spec || JSON.parse(fs.readFileSync(target, 'utf8'));
  const created = createVoiceAsset({ root, audio, assetId, source, license, meta });
  const next = attachVoiceAsset(doc, created, { text, start, words, source, license, meta });
  if (target) {
    if (fs.existsSync(target)) {
      const backup = nextBackupPath(target + '.bak');
      fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
    }
    fs.writeFileSync(target, JSON.stringify(next, null, 2) + '\n');
  }
  return { spec: next, ...created };
}

export function stableSpecHash(spec) {
  const volatile = new Set(['appliedAt', 'firstAppliedAt', 'checkedAt', 'createdAt']);
  const canonical = (value) => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) if (!volatile.has(key)) out[key] = canonical(value[key]);
      return out;
    }
    return value;
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical(spec))).digest('hex');
}

export function captionSourceFromDoc(doc) {
  return {
    engine: doc.engine || 'faster-whisper',
    model: doc.model || null,
    mediaSha256: doc.mediaSha256 || null,
    ...(doc.engineVersion ? { engineVersion: doc.engineVersion } : {}),
    ...(doc.parameters ? { parameters: doc.parameters } : {}),
  };
}
