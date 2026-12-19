/** Same-origin Studio API: providers, open assets, image/video generation. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  listProviders, searchAssets, importAsset, generateImage, generateVideo,
} from '../lib/providers/index.mjs';
import { parseCubeLut, normalizeLutMetadata } from '../lib/filters/lut.mjs';
import { agentConfig, planAgentOps, validateCandidate, AgentError } from '../lib/llm/agent.mjs';
import { assertInsideRoot, getActiveProjectId, resolveProjectRoot, readProject, MAX_BODY_BYTES } from '../app/shared/project-store.mjs';

const MAX_BODY = MAX_BODY_BYTES;

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

function sameOrigin(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host.toLowerCase() === host; }
  catch { return false; }
}

async function readJson(req) {
  const length = Number(req.headers['content-length'] || 0);
  if (length > MAX_BODY) { const e = new Error('request body exceeds 2 MiB'); e.code = 'E_BODY_TOO_LARGE'; e.status = 413; throw e; }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY) { const e = new Error('request body exceeds 2 MiB'); e.code = 'E_BODY_TOO_LARGE'; e.status = 413; throw e; }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { const e = new Error('invalid JSON body'); e.code = 'E_PROJECT_WRITE'; e.status = 400; throw e; }
}

function projectContext(root, url) {
  const id = String(url.searchParams.get('project') || getActiveProjectId(root));
  const projectRoot = resolveProjectRoot(root, id);
  return { id, projectRoot };
}

function workspaceRelative(root, file) {
  const safeRoot = assertInsideRoot(root, root);
  const safeFile = assertInsideRoot(safeRoot, file);
  return path.relative(safeRoot, safeFile).replace(/\\/g, '/');
}

function saveGenerated(root, projectRoot, bytes, mime, prefix) {
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const filenameHash = hash.slice(0, 20);
  const ext = mime.includes('mp4') ? 'mp4' : mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png';
  const dir = path.join(projectRoot, 'assets', 'generated');
  fs.mkdirSync(dir, { recursive: true });
  assertInsideRoot(projectRoot, dir);
  const file = path.join(dir, `${prefix}-${filenameHash}.${ext}`);
  assertInsideRoot(projectRoot, file);
  if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
  const rel = workspaceRelative(root, file);
  return { path: rel, url: `/${rel}`, sha256: hash, bytes: bytes.length, mime };
}

function importLocalAsset(root, projectRoot, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(String(urlPath).split('?')[0].split('#')[0]); }
  catch { const e = new Error('invalid local asset path'); e.code = 'E_ASSET_PATH'; throw e; }
  let abs;
  try { abs = assertInsideRoot(projectRoot, path.resolve(projectRoot, '.' + decoded)); }
  catch {
    const e = new Error('local asset path escapes project root');
    e.code = 'E_ASSET_PATH';
    e.status = 400;
    throw e;
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    const e = new Error(`local asset not found: ${decoded}`); e.code = 'E_ASSET_MISSING'; throw e;
  }
  const bytes = fs.readFileSync(abs);
  if (!bytes.length || bytes.length > 64 * 1024 * 1024) {
    const e = new Error('local asset size outside (0, 64MiB]'); e.code = 'E_ASSET_SIZE'; throw e;
  }
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const ext = path.extname(abs).slice(1).toLowerCase();
  const mime = ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
    : ext === 'webp' ? 'image/webp' : ext === 'svg' ? 'image/svg+xml'
    : ext === 'mp4' ? 'video/mp4' : ext === 'webm' ? 'video/webm' : 'application/octet-stream';
  const dir = path.join(projectRoot, 'assets', 'imported');
  fs.mkdirSync(dir, { recursive: true });
  assertInsideRoot(projectRoot, dir);
  const file = path.join(dir, `${hash.slice(0, 20)}.${ext || 'bin'}`);
  assertInsideRoot(projectRoot, file);
  if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
  return { path: workspaceRelative(root, file), sha256: hash, mime, bytes: bytes.length, source: 'local' };
}

const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_UPLOADS = 2;
let activeUploads = 0;
const uploadWaiters = [];

async function acquireUploadSlot() {
  if (activeUploads < MAX_CONCURRENT_UPLOADS) {
    activeUploads++;
    return;
  }
  await new Promise((resolve) => uploadWaiters.push(resolve));
}

function releaseUploadSlot() {
  const next = uploadWaiters.shift();
  if (next) next();
  else activeUploads = Math.max(0, activeUploads - 1);
}

const UPLOAD_TYPES = {
  image: { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' },
  video: { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' },
  audio: { '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac' },
  logo: { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' },
};

function uploadError(code, message, status = 400) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function normalizeUpload(filename, kind) {
  const selectedKind = String(kind || '').toLowerCase();
  const allowed = UPLOAD_TYPES[selectedKind];
  if (!allowed) throw uploadError('E_ASSET_KIND', 'asset kind must be image, video, audio or logo');
  const name = path.basename(String(filename || '')).replace(/[^\w.\-]+/g, '_').slice(-160) || 'upload';
  const ext = path.extname(name).toLowerCase();
  if (!allowed[ext]) {
    throw uploadError('E_ASSET_TYPE', `${selectedKind} does not accept ${ext || 'files without an extension'}`);
  }
  return { kind: selectedKind, name, ext, mime: allowed[ext] };
}

async function validateUploadContainer(file, ext) {
  const b = await fs.promises.readFile(file);
  const ascii = (offset, length) => b.subarray(offset, offset + length).toString('ascii');
  const u16le = (offset) => b.readUInt16LE(offset);
  const u32le = (offset) => b.readUInt32LE(offset);
  const u32be = (offset) => b.readUInt32BE(offset);
  const u16be = (offset) => b.readUInt16BE(offset);
  try {
    switch (ext) {
      case '.png': {
        if (b.length < 45 || !b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return false;
        let offset = 8;
        let ihdr = false;
        let idat = false;
        let iend = false;
        while (offset + 12 <= b.length) {
          const length = u32be(offset);
          const type = ascii(offset + 4, 4);
          const end = offset + 12 + length;
          if (end > b.length) return false;
          if (!ihdr) {
            if (type !== 'IHDR' || length !== 13 || u32be(offset + 8) === 0 || u32be(offset + 12) === 0) return false;
            ihdr = true;
          }
          if (type === 'IDAT') idat = true;
          if (type === 'IEND') { if (length !== 0) return false; iend = true; break; }
          offset = end;
        }
        return ihdr && idat && iend;
      }
      case '.jpg':
      case '.jpeg': {
        if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return false;
        let offset = 2;
        let sof = false;
        let sos = false;
        while (offset + 4 <= b.length) {
          if (b[offset] !== 0xff) return false;
          while (offset < b.length && b[offset] === 0xff) offset++;
          if (offset >= b.length) return false;
          const marker = b[offset++];
          if (marker === 0xd9) return sof && sos;
          if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
          if (offset + 2 > b.length) return false;
          const length = u16be(offset);
          if (length < 2 || offset + length > b.length) return false;
          offset += length;
          if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
            || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) sof = true;
          if (marker === 0xda) {
            sos = true;
            const eoi = b.indexOf(Buffer.from([0xff, 0xd9]), offset);
            if (eoi < 0) return false;
            const scan = b.subarray(offset, eoi);
            if (scan.length < 2 || scan.every((value) => value === 0)) return false;
            return sof && sos;
          }
        }
        return false;
      }
      case '.webp': {
        if (b.length < 20 || ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WEBP' || u32le(4) + 8 > b.length) return false;
        let offset = 12;
        let payload = false;
        while (offset + 8 <= b.length) {
          const type = ascii(offset, 4);
          const length = u32le(offset + 4);
          const end = offset + 8 + length + (length & 1);
          if (end > b.length) return false;
          if (['VP8 ', 'VP8L', 'VP8X', 'ANIM', 'ANMF'].includes(type)) payload = true;
          offset = end;
        }
        return payload;
      }
      case '.wav': {
        if (b.length < 12 || ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') return false;
        const riffEnd = u32le(4) + 8;
        if (riffEnd < 12 || riffEnd > b.length) return false;
        let offset = 12;
        let fmt = false;
        let data = false;
        while (offset + 8 <= riffEnd) {
          const type = ascii(offset, 4);
          const length = u32le(offset + 4);
          const end = offset + 8 + length;
          if (end > riffEnd) return false;
          if (type === 'fmt ') {
            if (length < 16) return false;
            const format = u16le(offset + 8);
            const channels = u16le(offset + 10);
            const sampleRate = u32le(offset + 12);
            const byteRate = u32le(offset + 16);
            const blockAlign = u16le(offset + 20);
            const bits = u16le(offset + 22);
            if (!format || !channels || !sampleRate || !byteRate || !blockAlign || !bits || byteRate !== sampleRate * blockAlign) return false;
            fmt = true;
          }
          if (type === 'data') {
            if (!length) return false;
            data = true;
          }
          offset = end + (length & 1);
        }
        return fmt && data;
      }
      case '.mp3': {
        if (b.length < 8) return false;
        let offset = 0;
        if (ascii(0, 3) === 'ID3') {
          if (b.length < 10 || b[3] > 4) return false;
          const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
          offset = 10 + size + (b[5] & 0x10 ? 10 : 0);
          if (offset + 4 > b.length) return false;
        }
        const frameLength = (at) => {
          if (at + 4 > b.length) return 0;
          const header = b.readUInt32BE(at);
          if (((header >>> 21) & 0x7ff) !== 0x7ff) return 0;
          const versionBits = (header >>> 19) & 3;
          const layerBits = (header >>> 17) & 3;
          const bitrateIndex = (header >>> 12) & 15;
          const sampleIndex = (header >>> 10) & 3;
          const padding = (header >>> 9) & 1;
          if (versionBits === 1 || layerBits !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || sampleIndex === 3) return 0;
          const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
          const bitrates = version === 1
            ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
            : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
          const sampleRate = [44100, 48000, 32000][sampleIndex] / (version === 1 ? 1 : version === 2 ? 2 : 4);
          const length = Math.floor((version === 1 ? 144 : 72) * bitrates[bitrateIndex] * 1000 / sampleRate) + padding;
          return length >= 4 && at + length <= b.length ? length : 0;
        };
        const first = frameLength(offset);
        if (!first) return false;
        const second = frameLength(offset + first);
        if (!second) return false;
        return true;
      }
      case '.m4a':
      case '.mp4':
      case '.mov': {
        let offset = 0;
        let ftyp = false;
        let moov = false;
        let mdat = false;
        while (offset + 8 <= b.length) {
          let size = u32be(offset);
          const type = ascii(offset + 4, 4);
          let header = 8;
          if (size === 1) {
            if (offset + 16 > b.length) return false;
            size = Number(b.readBigUInt64BE(offset + 8));
            header = 16;
          } else if (size === 0) {
            size = b.length - offset;
          }
          if (size < header || offset + size > b.length) return false;
          if (type === 'ftyp') ftyp = true;
          if (type === 'moov') moov = true;
          if (type === 'mdat') mdat = true;
          offset += size;
        }
        if (ext === '.mov') return ftyp || moov || mdat;
        return ftyp && moov && (ext === '.m4a' || mdat);
      }
      case '.ogg': {
        if (b.length < 28 || ascii(0, 4) !== 'OggS' || b[4] !== 0) return false;
        const segments = b[26];
        if (27 + segments > b.length) return false;
        let pageSize = 27 + segments;
        for (let i = 0; i < segments; i++) pageSize += b[27 + i];
        return pageSize <= b.length && /vorbis|OpusHead/i.test(b.subarray(0, Math.min(b.length, pageSize)).toString('latin1'));
      }
      case '.flac': {
        if (b.length < 42 || ascii(0, 4) !== 'fLaC' || (b[4] & 0x7f) !== 0) return false;
        const length = (b[5] << 16) | (b[6] << 8) | b[7];
        if (length !== 34 || 8 + length > b.length) return false;
        const packed = b.readBigUInt64BE(10);
        const sampleRate = Number((packed >> 44n) & 0xfffffn);
        const channels = Number((packed >> 41n) & 7n) + 1;
        const bits = Number((packed >> 36n) & 1n) + 16;
        return sampleRate > 0 && channels > 0 && bits >= 8;
      }
      case '.webm': {
        if (b.length < 16 || !b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return false;
        const head = b.subarray(0, Math.min(b.length, 1024));
        return head.includes(Buffer.from([0x18, 0x53, 0x80, 0x67])) && /webm/i.test(head.toString('latin1'));
      }
      default: return false;
    }
  } catch {
    return false;
  }
}

function hashFile(file) {
  const fd = fs.openSync(file, 'r');
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

async function readUploadToTemp(req, projectRoot) {
  const dir = path.join(projectRoot, 'assets', 'imported');
  fs.mkdirSync(dir, { recursive: true });
  assertInsideRoot(projectRoot, dir);
  const temp = path.join(dir, `.upload-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  assertInsideRoot(projectRoot, temp);
  const fd = fs.openSync(temp, 'wx');
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  let head = Buffer.alloc(0);
  try {
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > MAX_UPLOAD_BYTES) throw uploadError('E_ASSET_SIZE', 'asset exceeds 64 MiB', 413);
      if (head.length < 64) head = Buffer.concat([head, chunk.subarray(0, 64 - head.length)]);
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const written = fs.writeSync(fd, chunk, offset, chunk.length - offset);
        if (!written) throw uploadError('E_ASSET_WRITE', 'could not write uploaded asset', 500);
        offset += written;
      }
    }
    if (!bytes) throw uploadError('E_ASSET_EMPTY', 'uploaded asset is empty');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    return { temp, bytes, sha256: hash.digest('hex'), head };
  } catch (error) {
    try { fs.closeSync(fd); } catch {}
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

async function uploadLocalAsset(root, projectRoot, req, url) {
  const normalized = normalizeUpload(url.searchParams.get('filename'), url.searchParams.get('kind'));
  const license = String(url.searchParams.get('license') || 'unknown');
  const creator = String(url.searchParams.get('creator') || '').trim();
  const sourceUrl = String(url.searchParams.get('sourceUrl') || '').trim();
  const licenseKey = license.toLowerCase().replace(/[\s_-]+/g, '');
  if (licenseKey.startsWith('ccby')) {
    if (!creator || !sourceUrl) throw uploadError('E_ASSET_LICENSE', 'CC BY assets require creator and sourceUrl');
    try {
      const parsed = new URL(sourceUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol');
    } catch {
      throw uploadError('E_ASSET_LICENSE', 'CC BY sourceUrl must be a valid http(s) URL');
    }
  }
  const uploaded = await readUploadToTemp(req, projectRoot);
  try {
    if (!await validateUploadContainer(uploaded.temp, normalized.ext)) {
      throw uploadError('E_ASSET_SIGNATURE', `file content is not a valid ${normalized.ext} container`);
    }
    const dir = path.join(projectRoot, 'assets', 'imported');
    const file = path.join(dir, `${uploaded.sha256}${normalized.ext}`);
    assertInsideRoot(projectRoot, file);
    if (fs.existsSync(file)) {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size !== uploaded.bytes || hashFile(file) !== uploaded.sha256) {
        throw uploadError('E_ASSET_COLLISION', 'content-addressed asset already exists with different bytes', 409);
      }
      fs.rmSync(uploaded.temp, { force: true });
    } else {
      fs.renameSync(uploaded.temp, file);
    }
    const rel = workspaceRelative(root, file);
    const meta = {
      originalName: normalized.name,
      license,
    };
    if (creator) meta.creator = creator;
    if (sourceUrl) meta.sourceUrl = sourceUrl;
    return {
      id: `asset-${normalized.kind}-${uploaded.sha256.slice(0, 20)}`,
      kind: normalized.kind,
      path: rel,
      url: `/${rel}`,
      hash: uploaded.sha256,
      sha256: uploaded.sha256,
      mime: normalized.mime,
      bytes: uploaded.bytes,
      source: 'local',
      provider: null,
      meta,
    };
  } catch (error) {
    fs.rmSync(uploaded.temp, { force: true });
    throw error;
  }
}

function lutDirectory(projectRoot) {
  return path.join(projectRoot, 'assets', 'luts', 'imported');
}

function importLut(root, projectRoot, body) {
  const filename = String(body.filename || 'look.cube');
  if (!/\.cube$/i.test(filename)) {
    const e = new Error('LUT filename must end in .cube'); e.code = 'E_LUT_INVALID'; throw e;
  }
  const content = String(body.content || '');
  if (!content || Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) {
    const e = new Error('LUT content is empty or exceeds 2 MiB'); e.code = 'E_LUT_SIZE'; throw e;
  }
  const lut = parseCubeLut(content);
  const meta = normalizeLutMetadata({
    name: body.name || lut.title || filename.replace(/\.cube$/i, ''),
    author: body.author,
    sourceUrl: body.sourceUrl,
    license: body.license,
    licenseUrl: body.licenseUrl,
    allowRedistribution: body.allowRedistribution,
  });
  if (meta.allowRedistribution && ['unknown', 'all rights reserved', 'ARR'].includes(meta.license.toLowerCase())) {
    const e = new Error('allowRedistribution requires an explicit open licence'); e.code = 'E_LUT_LICENSE'; throw e;
  }
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const dir = lutDirectory(projectRoot);
  fs.mkdirSync(dir, { recursive: true });
  assertInsideRoot(projectRoot, dir);
  const file = path.join(dir, `${sha256.slice(0, 20)}.cube`);
  const sidecar = path.join(dir, `${sha256.slice(0, 20)}.json`);
  assertInsideRoot(projectRoot, file);
  assertInsideRoot(projectRoot, sidecar);
  if (!fs.existsSync(file)) fs.writeFileSync(file, content);
  const asset = {
    path: workspaceRelative(root, file),
    sha256,
    bytes: Buffer.byteLength(content, 'utf8'),
    lutSize: lut.size,
    importedAt: new Date().toISOString(),
    ...meta,
  };
  fs.writeFileSync(sidecar, `${JSON.stringify(asset, null, 2)}\n`);
  return asset;
}

function listLuts(projectRoot) {
  const dir = lutDirectory(projectRoot);
  if (!fs.existsSync(dir)) return [];
  assertInsideRoot(projectRoot, dir);
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort().map((name) => {
    try {
      const file = path.join(dir, name);
      assertInsideRoot(projectRoot, file);
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { return null; }
  }).filter(Boolean);
}

export function createStudioHandler(root = process.cwd()) {
  root = path.resolve(root);
  return async (req, res) => {
    if (!sameOrigin(req)) return send(res, 403, { ok: false, code: 'E_ORIGIN', error: 'cross-origin studio access denied' });
    const url = new URL(req.url || '/', 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/api/studio/providers') {
        return send(res, 200, { ok: true, providers: listProviders() });
      }
      if (req.method === 'GET' && url.pathname === '/api/studio/luts') {
        const { projectRoot } = projectContext(root, url);
        return send(res, 200, { ok: true, luts: listLuts(projectRoot) });
      }
      if (req.method === 'POST' && url.pathname === '/api/studio/luts/import') {
        const body = await readJson(req);
        const { projectRoot } = projectContext(root, url);
        return send(res, 200, { ok: true, lut: importLut(root, projectRoot, body) });
      }
      if (req.method === 'GET' && url.pathname === '/api/studio/assets') {
        const { projectRoot } = projectContext(root, url);
        const controller = new AbortController();
        res.on('close', () => { if (!res.writableEnded) controller.abort(); });
        const result = await searchAssets({
          provider: url.searchParams.get('provider') || 'openverse',
          query: url.searchParams.get('query') ?? url.searchParams.get('q') ?? '',
          page: Number(url.searchParams.get('page') || 1),
          pageSize: Number(url.searchParams.get('pageSize') || 12),
          root: projectRoot,
          signal: controller.signal,
        });
        return send(res, 200, { ok: true, ...result });
      }
      if (req.method === 'POST' && url.pathname === '/api/studio/assets/upload') {
        await acquireUploadSlot();
        try {
          const { projectRoot } = projectContext(root, url);
          const asset = await uploadLocalAsset(root, projectRoot, req, url);
          return send(res, 201, { ok: true, asset });
        } finally {
          releaseUploadSlot();
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/studio/assets/import') {
        const body = await readJson(req);
        const { projectRoot } = projectContext(root, url);
        const source = String(body.url || '');
        const asset = source.startsWith('/') ? importLocalAsset(root, projectRoot, source) : await importAsset(source, { root: projectRoot });
        return send(res, 200, { ok: true, asset });
      }
      if (req.method === 'GET' && url.pathname === '/api/studio/agent') {
        const cfg = agentConfig(process.env);
        return send(res, 200, {
          ok: true, enabled: cfg.enabled, provider: cfg.provider, model: cfg.model, hasKey: cfg.hasKey,
          hint: cfg.enabled ? null : 'Set CVS_LLM_BASE_URL + CVS_LLM_MODEL (and CVS_LLM_API_KEY unless provider=ollama) to enable the agent.',
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/studio/agent/plan') {
        const body = await readJson(req);
        const { projectRoot } = projectContext(root, url);
        const cfg = agentConfig(process.env);
        if (!cfg.enabled) throw new AgentError('E_AGENT_DISABLED', 'LLM agent is not configured', { status: 503 });
        let spec = body.spec;
        if (!spec) { const p = readProject(projectRoot); spec = p?.spec || null; }
        if (!spec) throw new AgentError('E_AGENT_INPUT', 'no spec available (send spec or save project first)');
        const result = await planAgentOps({ spec, message: body.message, config: cfg });
        return send(res, 200, { ok: true, result, config: { provider: cfg.provider, model: cfg.model } });
      }
      if (req.method === 'POST' && url.pathname === '/api/studio/agent/apply') {
        const body = await readJson(req);
        const { projectRoot } = projectContext(root, url);
        let spec = body.spec;
        if (!spec) { const p = readProject(projectRoot); spec = p?.spec || null; }
        if (!spec) throw new AgentError('E_AGENT_INPUT', 'no spec available (send spec or save project first)');
        const out = validateCandidate(spec, body.ops || []);
        return send(res, 200, { ok: true, result: out });
      }
      if (req.method === 'POST' && url.pathname === '/api/studio/image') {
        const body = await readJson(req);
        const { projectRoot } = projectContext(root, url);
        const controller = new AbortController();
        res.on('close', () => { if (!res.writableEnded) controller.abort(); });
        const out = await generateImage({ ...body, root: projectRoot, signal: controller.signal });
        const file = saveGenerated(root, projectRoot, out.bytes, out.mime, 'image');
        return send(res, 200, { ok: true, file, provider: out.provider, meta: out.meta });
      }
      if (req.method === 'POST' && url.pathname === '/api/studio/video') {
        const body = await readJson(req);
        const { projectRoot } = projectContext(root, url);
        const controller = new AbortController();
        res.on('close', () => { if (!res.writableEnded) controller.abort(); });
        const out = await generateVideo({ ...body, root: projectRoot, signal: controller.signal });
        const file = out.path
          ? { path: workspaceRelative(root, out.path), url: `/${workspaceRelative(root, out.path)}`, sha256: out.meta.sha256, bytes: out.bytes.length, mime: out.mime }
          : saveGenerated(root, projectRoot, out.bytes, out.mime, 'video');
        return send(res, 200, { ok: true, file, provider: out.provider, meta: out.meta });
      }
      return send(res, 404, { ok: false, code: 'E_ROUTE', error: 'unknown studio route' });
    } catch (error) {
      const code = error.code || 'E_PROVIDER';
      let status = error.status || 502;
      if (!error.status && (code.startsWith('E_ASSET') || code.startsWith('E_' + 'VIDEO_') || code.startsWith('E_' + 'LUT_') || code === 'E_PROJECT_WRITE' || ['E_PROVIDER_KEY', 'E_PROVIDER_PROMPT', 'E_PROVIDER_UNKNOWN'].includes(code))) status = 400;
      if (code === 'E_BODY_TOO_LARGE') status = 413;
      return send(res, status, { ok: false, code, error: String(error.message || error) });
    }
  };
}
