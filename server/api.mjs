#!/usr/bin/env node
/**
 * api.mjs — 零依赖本地编译 API：spec → job → 成片。
 *
 *   node server/api.mjs                       # http://127.0.0.1:5190
 *   node server/api.mjs --port 5190
 *   node server/api.mjs --concurrency 2
 *
 * 契约（C7-03）：
 *   POST   /jobs                    spec v1 JSON（≤2MiB）→ 202 {id,status:'queued'}
 *   GET    /jobs/<id>               {id,status,exitCode,startedAt,finishedAt,stats,logTail}
 *   GET    /jobs/<id>/master.mp4    流式返回（支持 Range）；未完成 409
 *   DELETE /jobs/<id>               排队中移除 / 运行中 kill → cancelled
 *   GET    /health                  {ok:true,queue,concurrency}
 *
 * 仅绑定 127.0.0.1；job id 白名单 ^[a-z0-9-]+$；所有响应 JSON（mp4 除外）。
 * 以 import 方式使用时不会自动监听（供 server/test-api.mjs 复用 startServer）。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPlanFromSpec } from '../templates/plan.mjs';
import { getActiveProjectId, resolveProjectRoot, assertInsideRoot, MAX_BODY_BYTES } from '../app/shared/project-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, '..');
export const DEFAULT_PORT = 5190;
export { MAX_BODY_BYTES };
export const ID_RE = /^[a-z0-9-]+$/;
const ID_MAX = 128;
const LOG_TAIL_BYTES = 16 * 1024;
const PROGRESS_LOG_BYTES = 512 * 1024;
const ARTIFACT_EXTENSIONS = new Set(['.mp4', '.webm', '.gif', '.mp3', '.srt', '.vtt', '.json']);
const INTERNAL_ARTIFACTS = new Set(['job.json', 'plan.json', 'error.json', 'render-manifest.json', 'concat.json', 'run.json']);

/** 队列上限：防止一个页面（或一个脚本）无限灌任务把磁盘和 CPU 吃光。 */
export const MAX_QUEUE = 32;
/** 每个项目保留的 job 数上限（超出后淘汰最老且无评审的已完成 job）。 */
export const MAX_JOBS = 200;

/**
 * CORS：默认**不开**。
 *
 * 之前是 `Access-Control-Allow-Origin: *`，意味着用户在浏览器里随便打开一个
 * 恶意页面，它就能往 127.0.0.1:5190 灌 job、读 spec 与 build.log、甚至下载
 * 成片。服务只监听回环地址，但 CORS 头让别的源也能访问它。
 *
 * 现在默认同源（不发 CORS 头）。需要跨源时用 --cors <origin> 显式指定。
 */
const CORS_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
};

/**
 * G5-3（2026-11 安全审计）：ALLOWED_ORIGINS / AUTH_TOKEN 此前是**模块级 let**——
 * 一个进程里 createJobServer(A, {cors}) 会把白名单泄给同进程的 server B（复现：
 * B 对 A 的 origin 也回 ACAO）；token 同理互相污染，先建带 token 的 server 会
 * 把 AUTH_TOKEN 永久留给后建的不带 token 的实例（反之亦然）。
 * 现在 CORS/Host 白名单与 token 都收进 createJobServer 闭包，按实例隔离。
 */

/** 将 Host/Origin 的 host 规范化：忽略端口，保留 IPv6 方括号。 */
function normalizeHost(value) {
  const host = String(value || '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
    return match ? `[${match[1]}]` : host;
  }
  // 未加方括号的 IPv6 包含多个冒号，不能把最后一段误当端口。
  if ((host.match(/:/g) || []).length === 1) return host.replace(/:\d+$/, '');
  return host;
}

/** Host 头是否指向本机（含端口）。空值不再视为本机。 */
export function isLoopbackHost(hostHeader) {
  const host = normalizeHost(hostHeader);
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

function makeAllowedHosts(configuredHosts) {
  const hosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
  const configured = Array.isArray(configuredHosts) ? configuredHosts : String(configuredHosts || '').split(',');
  for (const item of [...configured, ...String(process.env.CVS_ALLOWED_HOSTS || '').split(',')]) {
    const host = normalizeHost(item);
    if (host) hosts.add(host);
  }
  return hosts;
}

/** 所有请求都必须先通过 Host 白名单，阻止 DNS rebinding 读取本地 API。 */
function makeAssertRequestHost(allowedHosts) {
  return function assertRequestHost(req) {
    const host = normalizeHost(req.headers?.host);
    if (!host || !allowedHosts.has(host)) {
      throw new HttpError(403, `host not allowed: ${req.headers?.host}`, 'E_HOST');
    }
  };
}

/** 实例级 CSRF 防线：仅写操作校验 Origin。
 * 只靠「监听 127.0.0.1」不够——浏览器里的任意网页都能向 127.0.0.1:5190
 * 发一个 text/plain POST（simple request，不触发预检），服务端照样解析 body。
 * 所以：有 Origin 就必须是回环或 CORS 白名单。Host 由独立的 guard 全请求校验。 */
function makeAssertRequestOrigin(allowedOrigins) {
  return function assertRequestOrigin(req) {
    const origin = req.headers?.origin;
    if (!origin) return;
    let ok = false;
    try { ok = isLoopbackHost(new URL(origin).host); } catch { ok = false; }
    if (!ok && !allowedOrigins.has(String(origin))) {
      throw new HttpError(403, `origin not allowed: ${origin}`, 'E_ORIGIN');
    }
  };
}

/** 实例级 CORS 头：本实例白名单命中才发。 */
function makeCorsHeaders(allowedOrigins) {
  return function corsHeaders(req) {
    const origin = req && req.headers && req.headers.origin;
    if (!origin || !allowedOrigins.has(origin)) return {};
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
  };
}

/**
 * 剥掉可能泄露的绝对路径：把 `E:\...` / `/home/user/...` 之类替换成占位符。
 * 错误信息对使用者仍然有用（知道是哪个文件），但不暴露本机目录结构。
 */
export function scrubMessage(msg) {
  return String(msg == null ? '' : msg)
    .replace(/[A-Za-z]:[\\/][^\s'"]*/g, '<path>')
    .replace(/(?:\/home\/|\/Users\/|\/var\/|\/tmp\/|\/root\/)[^\s'"]*/g, '<path>');
}

// ── 子进程清理（进程退出兜底） ───────────────────────────────────────────────

/** @type {Set<import('node:child_process').ChildProcess>} */
const LIVE_CHILDREN = new Set();
let exitHookInstalled = false;

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  if (process.platform === 'win32' && child.pid) {
    try {
      const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      if (result.status === 0) return true;
    } catch { /* fall through to direct kill */ }
  }
  if (process.platform !== 'win32' && child.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); return true; } catch { /* fall through */ }
  }
  try { child.kill('SIGKILL'); return true; } catch { return false; }
}

function waitForChildExit(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (alive) => {
      if (settled) return;
      settled = true;
      child.off('close', onClose);
      child.off('exit', onExit);
      resolve(alive);
    };
    const onClose = () => finish(false);
    const onExit = () => finish(false);
    child.once('close', onClose);
    child.once('exit', onExit);
    setTimeout(() => finish(child.exitCode === null && child.signalCode === null), timeoutMs).unref?.();
  });
}

function trackChild(child) {
  LIVE_CHILDREN.add(child);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', () => {
      for (const c of LIVE_CHILDREN) killTree(c);
      LIVE_CHILDREN.clear();
    });
  }
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

class HttpError extends Error {
  constructor(status, message, code = 'E_HTTP') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function sendJsonWith(corsHeaders) {
  return function sendJson(res, status, body, extra = {}, req = null) {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      ...CORS_HEADERS,
      ...corsHeaders(req),
      ...extra,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  };
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      reject(new HttpError(413, `request body exceeds ${limit} bytes`, 'E_BODY_TOO_LARGE'));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        req.resume(); // 继续排空，让 413 响应能写回去
        reject(new HttpError(413, `request body exceeds ${limit} bytes`, 'E_BODY_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

function readLogTail(file, maxBytes = LOG_TAIL_BYTES) {
  let fd = null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size === 0) return '';
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, len, st.size - len);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

function planSegmentList(plan) {
  return Array.isArray(plan?.segments) ? plan.segments.filter((segment) => segment && segment.id) : [];
}

/** Pure projection of observed compiler evidence; never invents time-based progress. */
export function computeJobProgress({ status = 'queued', phase = null, plan = null, manifest = null, log = '' } = {}) {
  const segments = planSegmentList(plan);
  const ids = new Set(segments.map((segment) => String(segment.id)));
  const completed = new Set();
  for (const segment of segments) {
    const state = manifest?.segments?.[segment.id]?.status;
    if (state === 'done' || state === 'cached' || state === 'skipped') completed.add(String(segment.id));
  }
  const text = String(log || '');
  let measuredBytes = null;
  let measuredFrames = null;
  let measuredSegments = null;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\[([^\]]+)\]\s+(?:✓|✅|cache hit|resume hit)/.exec(line.trim());
    if (match && ids.has(match[1])) completed.add(String(match[1]));
    const bytes = /\bbytes=(\d+)\s+totalBytes=(\d+)/i.exec(line);
    if (bytes) measuredBytes = { value: Number(bytes[1]), total: Number(bytes[2]) };
    const frames = /\bframes=(\d+)\s+totalFrames=(\d+)/i.exec(line);
    if (frames) measuredFrames = { value: Number(frames[1]), total: Number(frames[2]) };
    const segmentEvent = /\bcompletedSegments=(\d+)\s+totalSegments=(\d+)/i.exec(line);
    if (segmentEvent) measuredSegments = { value: Number(segmentEvent[1]), total: Number(segmentEvent[2]) };
    if (line.trim().startsWith('{')) {
      try {
        const event = JSON.parse(line);
        if (event.type === 'progress' || event.event === 'progress') {
          if (Number.isFinite(event.bytes) && Number.isFinite(event.totalBytes)) measuredBytes = { value: event.bytes, total: event.totalBytes };
          if (Number.isFinite(event.frames) && Number.isFinite(event.totalFrames)) measuredFrames = { value: event.frames, total: event.totalFrames };
          if (Number.isFinite(event.completedSegments) && Number.isFinite(event.totalSegments)) measuredSegments = { value: event.completedSegments, total: event.totalSegments };
        }
      } catch { /* not a JSON progress event */ }
    }
  }
  const total = segments.length || Number(plan?.stats?.segments) || measuredSegments?.total || 0;
  let observed = 'starting';
  if (/\[preflight\]|\[warn\]|\[error\]/.test(text)) observed = 'validate';
  if (/\[compile\]|\[plan\]/.test(text)) observed = 'plan';
  if (/\[audio\]|\[vo\]/.test(text)) observed = 'audio';
  if (/\[farm\]|\[capture\]|\[done\]|^\[[^\]]+\]\s+✓/m.test(text)) observed = 'render';
  if (/\[concat\]|\[master\]|\[platform\]/.test(text)) observed = 'encode';
  if (/\[PASS\]|\[FAIL\]|\[WARN\]|\[pixel text\]|pass · .*warn/.test(text)) observed = 'qa';

  let currentSegment = null;
  if (observed === 'render' && completed.size < total) {
    let lastIndex = -1;
    for (const id of ids) {
      const index = text.lastIndexOf(`[${id}]`);
      if (index > lastIndex) { lastIndex = index; currentSegment = id; }
    }
  }

  const effectivePhase = status === 'done' ? 'done' : status === 'cancelled' ? 'cancelled' : status === 'failed' ? (phase || observed) : observed;
  let percent = null;
  let progressSource = null;
  if (effectivePhase === 'done') {
    percent = 100;
    progressSource = 'complete';
  } else {
    for (const [source, measured] of [['bytes', measuredBytes], ['frames', measuredFrames], ['segments', measuredSegments]]) {
      if (measured && measured.total > 0 && Number.isFinite(measured.value)) {
        percent = Math.max(0, Math.min(100, Math.round(measured.value / measured.total * 100)));
        progressSource = source;
        break;
      }
    }
  }

  return {
    phase: effectivePhase,
    percent,
    progressSource,
    completedSegments: completed.size,
    totalSegments: total,
    currentSegment,
    source: 'observed',
    note: total ? `已观察 ${completed.size}/${total} 段完成${percent === null ? '；总体进度暂不可测' : ''}` : '等待可测量的编译进度事件',
  };
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === '') {
    if (m[2] === '') return null;
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { unsatisfiable: true };
    if (end >= size) end = size - 1;
  }
  if (!Number.isFinite(size) || size <= 0) return { unsatisfiable: true };
  if (start < 0 || start >= size || start > end) return { unsatisfiable: true };
  return { start, end };
}

// ── job 队列 ────────────────────────────────────────────────────────────────

function createQueue({ concurrency, onRun, onError }) {
  const pending = [];
  const active = new Set();
  const api = {
    concurrency,
    pending,
    active,
    push(job) {
      pending.push(job);
      api.pump();
    },
    remove(job) {
      const i = pending.indexOf(job);
      if (i < 0) return false;
      pending.splice(i, 1);
      return true;
    },
    counts() {
      return { queued: pending.length, running: active.size };
    },
    pump() {
      while (active.size < concurrency && pending.length) {
        const job = pending.shift();
        if (!job || job.status !== 'queued') continue;
        active.add(job);
        Promise.resolve()
          .then(() => onRun(job))
          .catch((e) => onError(job, e))
          .finally(() => {
            active.delete(job);
            api.pump();
          });
      }
    },
  };
  return api;
}

// ── server ──────────────────────────────────────────────────────────────────

/**
 * @param {object} [opts]
 * @param {string} [opts.root]        仓库根（页面/脚本解析基准）
 * @param {string} [opts.outDir]      job 目录，默认 <root>/out/api
 * @param {number} [opts.concurrency] 并发编译数，默认 1
 * @param {string|string[]} [opts.cors] 允许的跨源 origin（默认空 = 同源）
 * @param {string|string[]} [opts.allowedHosts] 额外允许的 Host（默认回环，亦读取 CVS_ALLOWED_HOSTS）
 */
export function createJobServer(opts = {}) {
  const requestedRoot = path.resolve(opts.root || DEFAULT_ROOT);
  const root = assertInsideRoot(requestedRoot, requestedRoot);
  const validationRoot = path.resolve(opts.validationRoot || root);
  const jobsDir = assertInsideRoot(root, path.resolve(opts.outDir || path.join(root, 'out', 'api')));
  const concurrency = Math.max(1, Math.min(16, Math.floor(Number(opts.concurrency)) || 1));
  const compileScript = path.resolve(opts.compileScript || path.join(root, 'scripts', 'compile.mjs'));
  const compileArg = opts.compileScript ? compileScript : 'scripts/compile.mjs';

  function projectJobsDir(projectId) {
    const dir = projectId === 'default' ? jobsDir : path.join(resolveProjectRoot(root, projectId), 'out', 'api');
    return assertInsideRoot(root, dir);
  }

  function allJobsDirs() {
    const dirs = [jobsDir];
    try {
      const projectsDir = path.join(root, 'projects');
      assertInsideRoot(root, projectsDir);
      for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try { dirs.push(projectJobsDir(entry.name)); } catch { /* invalid directory name */ }
      }
    } catch { /* no project jobs yet */ }
    return [...new Set(dirs)];
  }

  function projectIdFromJobsDir(dir) {
    if (path.resolve(dir) === path.resolve(jobsDir)) return 'default';
    const projectRoot = path.dirname(path.dirname(path.resolve(dir)));
    return path.basename(projectRoot);
  }

  // G5-3：实例级 CORS/Host 白名单与 token——绝不写模块变量，一进程多 server 互不污染。
  const ALLOWED_ORIGINS = (() => {
    if (!opts.cors) return new Set();
    const list = Array.isArray(opts.cors) ? opts.cors : String(opts.cors).split(',');
    return new Set(list.map((s) => String(s).trim()).filter(Boolean));
  })();
  const ALLOWED_HOSTS = makeAllowedHosts(opts.allowedHosts);
  const AUTH_TOKEN = opts.token ? String(opts.token) : '';
  const corsHeaders = makeCorsHeaders(ALLOWED_ORIGINS);
  const assertRequestHost = makeAssertRequestHost(ALLOWED_HOSTS);
  const assertRequestOrigin = makeAssertRequestOrigin(ALLOWED_ORIGINS);
  const sendJson = sendJsonWith(corsHeaders);

  /** @type {Map<string, any>} Keys are projectId + NUL + id; ids are only project-unique. */
  const jobs = new Map();
  /** @type {Set<import('node:child_process').ChildProcess>} */
  const children = new Set();
  const loadErrors = [];
  let lastEvictions = [];

  function jobKey(projectId, id) {
    return `${projectId || 'default'}\0${id}`;
  }

  function requireProjectExists(projectId) {
    let projectRoot;
    try { projectRoot = resolveProjectRoot(root, projectId); }
    catch (error) {
      if (error.code === 'E_PROJECT_ID') throw error;
      throw new HttpError(404, 'project not found', 'E_PROJECT_MISSING');
    }
    if (!fs.existsSync(projectRoot)) throw new HttpError(404, 'project not found', 'E_PROJECT_MISSING');
    return projectId;
  }

  function requestProjectId(url) {
    return requireProjectExists(url.searchParams.get('project') || getActiveProjectId(root));
  }

  function jobPath(job, name) {
    return assertInsideRoot(job.dir, path.join(job.dir, name));
  }

  function readJobText(job, name) {
    try { return fs.readFileSync(jobPath(job, name), 'utf8'); }
    catch { return null; }
  }

  function jobFileExists(job, name) {
    try { return fs.existsSync(jobPath(job, name)); }
    catch { return false; }
  }

  function readEvidenceFile(job, relativePath) {
    const file = jobPath(job, relativePath);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (error) {
      if (error && error.code === 'ENOENT') return { status: 'missing', value: null };
      throw new HttpError(500, `could not read evidence: ${relativePath}`, 'E_EVIDENCE_READ');
    }
    try {
      const value = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { status: 'corrupt', value: null };
      return { status: 'valid', value };
    } catch { return { status: 'corrupt', value: null }; }
  }

  function evidenceValue(record) {
    if (record.status === 'corrupt') throw new HttpError(500, 'evidence file is malformed', 'E_EVIDENCE_READ');
    return record.value;
  }

  async function withReviewLock(job, operation) {
    const lock = path.join(job.dir, 'review.lock');
    const ownerFile = path.join(lock, 'owner');
    const token = crypto.randomUUID();
    const started = Date.now();
    for (;;) {
      try {
        fs.mkdirSync(lock);
        try { fs.writeFileSync(ownerFile, token); }
        catch (error) {
          try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* best-effort */ }
          throw error;
        }
        break;
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw new HttpError(500, 'could not acquire review lock', 'E_REVIEW_LOCK');
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 30000) {
            throw new HttpError(503, 'review lock is stale; remove review.lock after confirming no writer is active', 'E_REVIEW_LOCK_STALE');
          }
        } catch (statError) {
          if (statError instanceof HttpError) throw statError;
          /* lock disappeared; retry */
        }
        if (Date.now() - started > 5000) throw new HttpError(503, 'review lock timeout', 'E_REVIEW_LOCK');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    try { return await operation(); }
    finally {
      try {
        if (fs.readFileSync(ownerFile, 'utf8') === token) fs.rmSync(lock, { recursive: true, force: true });
      } catch { /* best-effort release */ }
    }
  }

  function normalizeReviewComment(row) {
    if (!row || typeof row.id !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(row.id)
      || typeof row.t !== 'number' || !Number.isFinite(row.t) || row.t < 0
      || typeof row.text !== 'string' || !row.text.trim()
      || (row.createdAt != null && typeof row.createdAt !== 'string')) {
      throw new Error('invalid review comment row');
    }
    return { id: row.id, t: row.t, text: row.text, createdAt: row.createdAt || null };
  }

  function readReviews(job) {
    const file = jobPath(job, 'review.json');
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (error) {
      if (error && error.code === 'ENOENT') return [];
      throw new HttpError(500, 'could not read review comments', 'E_REVIEW_READ');
    }
    try {
      const payload = JSON.parse(text);
      if (!payload || payload.schema !== 'cvs.review/v1' || payload.job !== job.id || !Array.isArray(payload.comments)) {
        throw new Error('review schema/job mismatch');
      }
      const ids = new Set();
      const rows = payload.comments.map((row) => {
        const normalized = normalizeReviewComment(row);
        if (ids.has(normalized.id)) throw new Error('duplicate review comment id');
        ids.add(normalized.id);
        return normalized;
      });
      return rows.sort((a, b) => a.t - b.t);
    } catch {
      throw new HttpError(500, 'review.json is malformed', 'E_REVIEW_READ');
    }
  }

  function writeReviews(job, comments) {
    const file = jobPath(job, 'review.json');
    const temp = jobPath(job, `.review-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
    const payload = {
      schema: 'cvs.review/v1',
      job: job.id,
      comments,
    };
    try {
      fs.writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n');
      fs.renameSync(temp, file);
    } catch {
      try { fs.rmSync(temp, { force: true }); } catch { /* best-effort cleanup */ }
      throw new HttpError(500, 'could not persist review comments', 'E_REVIEW_WRITE');
    }
  }

  function persist(job) {
    try {
      fs.mkdirSync(job.dir, { recursive: true });
      const meta = {
        id: job.id,
        status: job.status,
        exitCode: job.exitCode ?? null,
        createdAt: job.createdAt || null,
        startedAt: job.startedAt || null,
        finishedAt: job.finishedAt || null,
        error: job.error || null,
        root,
        projectId: job.projectId || 'default',
        outDir: path.relative(root, job.dir).split(path.sep).join('/'),
        idempotencyKey: job.idempotencyKey || null,
        retryOf: job.retryOf || null,
        retryJobId: job.retryJobId || null,
      };
      fs.writeFileSync(jobPath(job, 'job.json'), JSON.stringify(meta, null, 2) + '\n');
    } catch { /* 状态持久化是 best-effort，不影响任务执行 */ }
  }

  function readStats(job) {
    try {
      const plan = JSON.parse(readJobText(job, 'plan.json'));
      const st = plan.stats || {};
      return {
        duration: st.duration ?? null,
        frames: st.frames ?? null,
        segments: st.segments ?? null,
        fps: st.fps ?? null,
      };
    } catch {
      return null;
    }
  }

  /** 机器可读的失败对象（v2.4/P1-04）：compile 写的 <job>/error.json 原样投影。 */
  function jobFailure(job) {
    let e = null;
    try { e = JSON.parse(readJobText(job, 'error.json')); } catch { /* 旧 job / 非 compile 失败 */ }
    if (!e || typeof e !== 'object') {
      if (!job.error) return null;
      // 无 error.json（spawn 失败/硬杀）也要给出 logPath——build.log 通常仍在。
      const logPath = jobFileExists(job, 'build.log')
        ? path.relative(root, jobPath(job, 'build.log')).split(path.sep).join('/') : null;
      return { code: 'E_JOB', phase: null, message: scrubMessage(job.error), failedSegment: null, failedSegments: [], logPath, detailPath: null, errorPath: null };
    }
    const rel = (p) => (typeof p === 'string' && p ? path.relative(root, p).split(path.sep).join('/') : null);
    return {
      code: e.code || 'E_JOB',
      phase: e.phase || null,
      message: scrubMessage(e.message || job.error || ''),
      failedSegment: e.failedSegment || (Array.isArray(e.failedSegments) ? e.failedSegments[0] : null) || null,
      failedSegments: Array.isArray(e.failedSegments) ? e.failedSegments : (e.failedSegment ? [e.failedSegment] : []),
      // logPath 恒指构建日志（评审页 logTail 读的就是它）；阶段诊断产物走 detailPath。
      // 兼容 v2.4 早期 error.json：那时 compile 把 manifest 写在 logPath 名下。
      logPath: jobFileExists(job, 'build.log') ? rel(jobPath(job, 'build.log')) : null,
      detailPath: rel(e.detailPath || e.logPath),
      errorPath: rel(jobPath(job, 'error.json')),
    };
  }

  function readJobProgress(job) {
    let plan = null;
    let manifest = null;
    try { plan = JSON.parse(readJobText(job, 'plan.json')); } catch { /* not planned yet */ }
    try { manifest = JSON.parse(readJobText(job, 'render-manifest.json')); } catch { /* not rendering yet */ }
    const log = readLogTail(jobPath(job, 'build.log'), PROGRESS_LOG_BYTES);
    const failure = job.status === 'failed' ? jobFailure(job) : null;
    const progress = computeJobProgress({ status: job.status, phase: failure?.phase || null, plan, manifest, log });
    if (job.progress && job.status === 'running') {
      const rank = { starting: 0, validate: 1, plan: 2, audio: 3, render: 4, encode: 5, qa: 6 };
      if ((rank[job.progress.phase] ?? -1) > (rank[progress.phase] ?? -1)) progress.phase = job.progress.phase;
    }
    job.progress = progress;
    return progress;
  }

  function artifactKind(name) {
    const ext = path.extname(name).toLowerCase();
    if (['.mp4', '.webm', '.gif'].includes(ext)) return 'video';
    if (['.mp3', '.wav', '.m4a'].includes(ext)) return 'audio';
    if (['.srt', '.vtt'].includes(ext)) return 'subtitle';
    return 'data';
  }

  function listJobArtifacts(job) {
    if (job.status !== 'done') return [];
    let entries;
    try { entries = fs.readdirSync(job.dir, { withFileTypes: true }); } catch { return []; }
    const artifacts = [];
    for (const entry of entries) {
      if (!entry.isFile() || INTERNAL_ARTIFACTS.has(entry.name) || !ARTIFACT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      const file = path.join(job.dir, entry.name);
      try {
        assertInsideRoot(job.dir, file);
        const stat = fs.statSync(file);
        artifacts.push({
          name: entry.name,
          kind: artifactKind(entry.name),
          bytes: stat.size,
          path: path.relative(root, file).split(path.sep).join('/'),
          url: `/jobs/${job.id}/files/${encodeURIComponent(entry.name)}`,
        });
      } catch { /* file disappeared while listing */ }
    }
    artifacts.sort((a, b) => (a.name === 'master.mp4' ? -1 : b.name === 'master.mp4' ? 1 : a.name.localeCompare(b.name)));
    return artifacts;
  }

  function jobView(job) {
    // 成功的 job 不投影失败字段：outDir 里可能躺着上一次构建的 error.json，
    // 不看状态就读它，等于让成功的 job 顶着旧错误码（假红）。
    const failure = job.status === 'done' ? null : jobFailure(job);
    return {
      id: job.id,
      projectId: job.projectId || 'default',
      outDir: path.relative(root, job.dir).split(path.sep).join('/'),
      status: job.status,
      exitCode: job.exitCode ?? null,
      createdAt: job.createdAt || null,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      stats: readStats(job),
      progress: readJobProgress(job),
      artifacts: listJobArtifacts(job),
      logTail: scrubMessage(readLogTail(jobPath(job, 'build.log'))),
      // job.error 可能是绝对路径/完整堆栈（failJob），与 logTail/message 一样要 scrub。
      error: scrubMessage(job.error || '') || null,
      // 失败契约：CI 可以只看这几个字段分流，不必 grep 日志正文。
      errorCode: failure ? failure.code : null,
      phase: failure ? failure.phase : null,
      failedSegment: failure ? failure.failedSegment : null,
      failedSegments: failure ? failure.failedSegments : [],
      logPath: failure ? failure.logPath : null,
      detailPath: failure ? failure.detailPath : null,
      errorPath: failure ? failure.errorPath : null,
      artifactPath: job.status === 'done' && jobFileExists(job, 'master.mp4')
        ? path.relative(root, jobPath(job, 'master.mp4')).split(path.sep).join('/')
        : null,
      // spec 路径不再让前端猜（--outdir/--root 变体会猜错）；存在才投影。
      specPath: jobFileExists(job, 'project.spec.json')
        ? path.relative(root, jobPath(job, 'project.spec.json')).split(path.sep).join('/')
        : null,
    };
  }

  function loadJobFromDisk(id, baseDir = jobsDir) {
    if (!ID_RE.test(id) || id.length > ID_MAX) return null;
    const dir = path.join(baseDir, id);
    if (!isInside(baseDir, dir)) return null;
    try { assertInsideRoot(baseDir, dir); } catch { return null; }
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(assertInsideRoot(baseDir, path.join(dir, 'job.json')), 'utf8'));
    } catch {
      return null;
    }
    if (!meta || meta.id !== id) return null;
    // Directory ownership is authoritative. Trusting a stale/malicious
    // meta.projectId here would re-label another project's evidence and comments.
    const projectId = projectIdFromJobsDir(baseDir);
    if (meta.projectId != null && meta.projectId !== projectId) {
      throw new HttpError(500, `job metadata projectId does not match directory ownership (${projectId})`, 'E_JOB_METADATA');
    }
    return { ...meta, projectId, dir, child: null, cancelRequested: false };
  }

  function loadPersistedJobs() {
    for (const baseDir of allJobsDirs()) {
      let entries = [];
      try { entries = fs.readdirSync(baseDir, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        if (!ent.isDirectory() || !ID_RE.test(ent.name)) continue;
        let job;
        try { job = loadJobFromDisk(ent.name, baseDir); }
        catch (error) {
          loadErrors.push({ id: ent.name, projectId: projectIdFromJobsDir(baseDir), code: error.code || 'E_JOB_READ', error: scrubMessage(error.message) });
          continue;
        }
        if (!job) continue;
        // 上一个进程留下的 queued/running 已经不可能继续执行：如实标记失败
        if (job.status === 'queued' || job.status === 'running') {
          job.status = 'failed';
          job.exitCode = job.exitCode ?? null;
          job.finishedAt = job.finishedAt || nowIso();
          job.error = 'server restarted before the job finished';
          persist(job);
        }
        const key = jobKey(job.projectId, job.id);
        if (jobs.has(key)) {
          loadErrors.push({ id: job.id, projectId: job.projectId, code: 'E_JOB_DUPLICATE', error: 'duplicate job key was not loaded' });
          continue;
        }
        jobs.set(key, job);
      }
    }
  }

  function newJobId(spec, projectId = 'default') {
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const baseDir = projectJobsDir(projectId);
    for (let i = 0; i < 20; i++) {
      const hash = crypto.createHash('sha256')
        .update(JSON.stringify(spec))
        .update(String(Date.now()))
        .update(crypto.randomBytes(8))
        .digest('hex')
        .slice(0, 6);
      const id = `j-${ts}-${hash}`;
      if (!jobs.has(jobKey(projectId, id)) && !fs.existsSync(path.join(baseDir, id))) return id;
    }
    throw new Error('could not allocate a unique job id');
  }

  function validCompileScript() {
    try { return fs.statSync(compileScript).isFile(); } catch { return false; }
  }

  function runJob(job) {
    return new Promise((resolve) => {
      job.status = 'running';
      job.startedAt = nowIso();
      job.finishedAt = null;
      job.exitCode = null;
      job.error = null;
      persist(job);

      if (!validCompileScript()) {
        job.status = 'failed';
        job.finishedAt = nowIso();
        job.error = `compile script not found: ${compileScript}`;
        persist(job);
        resolve();
        return;
      }

      const logPath = jobPath(job, 'build.log');
      let logStream;
      try {
        logStream = fs.createWriteStream(logPath, { flags: 'w' });
      } catch (e) {
        job.status = 'failed';
        job.finishedAt = nowIso();
        job.error = `cannot open build.log: ${e.message}`;
        persist(job);
        resolve();
        return;
      }
      logStream.on('error', () => { /* 日志写失败不阻断编译 */ });

      const relSpec = path.relative(root, jobPath(job, 'project.spec.json')).split(path.sep).join('/');
      const relOut = path.relative(root, job.dir).split(path.sep).join('/');
      // R2-19（N04-F6）：尊重 spec.render.concurrency，不再硬编 2。
      // render-farm 侧的 CPU 钳制（R2-10）会兜底防过订。
      let specConc = 2;
      try {
        const sj = JSON.parse(fs.readFileSync(jobPath(job, 'project.spec.json'), 'utf8'));
        specConc = Math.max(1, Number(sj.render?.concurrency) || 2);
      } catch { /* 读不到就用默认 */ }
      const args = [
        compileArg,
        '--spec', relSpec,
        '--root', root,
        '--outdir', relOut,
        '--concurrency', String(specConc),
      ];
      job.command = `${process.execPath} ${args.join(' ')}`;

      let child;
      try {
        child = spawn(process.execPath, args, {
          cwd: root,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
        });
      } catch (e) {
        logStream.end();
        job.status = 'failed';
        job.finishedAt = nowIso();
        job.error = `spawn failed: ${e.message}`;
        persist(job);
        resolve();
        return;
      }

      job.child = child;
      children.add(child);
      trackChild(child);

      child.stdout.on('data', (d) => logStream.write(d));
      child.stderr.on('data', (d) => logStream.write(d));

      let settled = false;
      const finish = (code, spawnError) => {
        if (settled) return;
        settled = true;
        children.delete(child);
        job.child = null;
        job.exitCode = code === undefined ? null : code;
        job.finishedAt = nowIso();
        if (spawnError && !job.error) job.error = String(spawnError.message || spawnError);
        job.status = job.cancelRequested ? 'cancelled' : (code === 0 ? 'done' : 'failed');
        if (job.status === 'failed' && !job.error) job.error = `compile exited with code ${code}`;
        if (job.status === 'cancelled') job.error = null;
        logStream.end(() => {
          persist(job);
          resolve();
        });
      };

      child.on('error', (e) => finish(null, e));
      child.on('close', (code) => finish(code));
    });
  }

  function failJob(job, error) {
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') return;
    job.status = 'failed';
    job.finishedAt = nowIso();
    job.error = String((error && error.stack) || error);
    persist(job);
  }

  const queue = createQueue({ concurrency, onRun: runJob, onError: failJob });

  async function cancelJob(job) {
    if (job.status === 'cancelled') return;
    if (job.status === 'queued') {
      queue.remove(job);
      job.status = 'cancelled';
      job.finishedAt = nowIso();
      persist(job);
      return;
    }
    if (job.status === 'running') {
      job.cancelRequested = true;
      persist(job);
      if (job.child) {
        killTree(job.child);
        const stillAlive = await waitForChildExit(job.child);
        if (stillAlive) throw new HttpError(500, 'cancel timed out before the process tree exited', 'E_CANCEL_TIMEOUT');
      }
      if (job.status === 'running') {
        job.status = 'cancelled';
        job.finishedAt = nowIso();
        job.error = null;
        persist(job);
      }
    }
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────

  function enqueueJob(spec, projectId = 'default', { idempotencyKey = null, retryOf = null } = {}) {
    requireProjectExists(projectId);
    if (idempotencyKey) {
      const existing = [...jobs.values()].find((job) => (job.projectId || 'default') === projectId && job.idempotencyKey === idempotencyKey);
      if (existing) return existing;
    }
    const counts = queue.counts();
    if (counts.queued + counts.running >= MAX_QUEUE) {
      throw new HttpError(429, `queue is full (${MAX_QUEUE} jobs); retry later`, 'E_QUEUE_FULL');
    }
    const id = newJobId(spec, projectId);
    const dir = path.join(projectJobsDir(projectId), id);
    if (!isInside(root, dir)) throw new HttpError(400, 'bad job id', 'E_JOB_ID');
    fs.mkdirSync(dir, { recursive: true });
    assertInsideRoot(root, dir);
    fs.writeFileSync(path.join(dir, 'project.spec.json'), JSON.stringify(spec, null, 2) + '\n');
    const job = {
      id,
      projectId,
      dir,
      status: 'queued',
      exitCode: null,
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      error: null,
      child: null,
      cancelRequested: false,
      idempotencyKey: idempotencyKey || null,
      retryOf: retryOf || null,
      retryJobId: null,
    };
    const key = jobKey(projectId, id);
    if (jobs.has(key)) throw new HttpError(409, 'job id already exists in this project', 'E_JOB_DUPLICATE');
    jobs.set(key, job);
    evictOldJobs(projectId);
    persist(job);
    queue.push(job);
    return job;
  }

  async function handleJobsCreate(req, res, url) {
    // 只接受 application/json：跨源页面无法在不触发预检的情况下伪造这个类型，
    // 再配合 Origin 校验，普通网页就灌不进 job 了。
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (ct !== 'application/json') {
      throw new HttpError(415, 'Content-Type must be application/json', 'E_CONTENT_TYPE');
    }
    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw.toString('utf8') || 'null');
    } catch (e) {
      throw new HttpError(400, `invalid JSON: ${e.message}`, 'E_JSON');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'spec must be a JSON object', 'E_SPEC');
    }
    // 远程页面只能由服务启动者用 CLI 开关放行，不能由 HTTP 客户端自带。
    // 否则任意网页可以提交 allowRemotePages + 169.254.169.254，让无头 Chrome 替它打内网。
    if (body.render && typeof body.render === 'object') delete body.render.allowRemotePages;

    let built;
    try {
      built = buildPlanFromSpec(body, { root: validationRoot });
    } catch (e) {
      const issues = Array.isArray(e && e.issues) && e.issues.length
        ? e.issues
        : [{ code: (e && e.code) || 'E_SPEC', path: '', message: String((e && e.message) || e), level: 'error' }];
      sendJson(res, 400, { error: 'invalid spec', issues }, {}, req);
      return;
    }
    const projectId = url.searchParams.get('project') || getActiveProjectId(root);
    const idempotencyKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']).slice(0, 200) : null;
    const job = enqueueJob(built.spec, projectId, { idempotencyKey });
    sendJson(res, 202, { id: job.id, projectId: job.projectId, status: job.status }, {}, req);
  }

  /** 每个项目独立执行 MAX_JOBS；含评审的 job 永不自动删除，并显式报告保留。 */
  function evictOldJobs(projectId) {
    const scoped = [...jobs.values()].filter((job) => (job.projectId || 'default') === projectId);
    let excess = scoped.length - MAX_JOBS;
    if (excess <= 0) { lastEvictions = []; return; }
    const report = { projectId, deleted: [], retained: [], failed: [], overLimit: 0 };
    const finished = scoped
      .filter((job) => job.status === 'done' || job.status === 'failed' || job.status === 'cancelled')
      .sort((a, b) => String(a.finishedAt || '').localeCompare(String(b.finishedAt || '')));
    for (const job of finished) {
      if (excess <= 0) break;
      if (jobFileExists(job, 'review.json')) {
        report.retained.push(job.id);
        continue;
      }
      try {
        if (!job.dir) throw new Error('job directory is missing');
        assertInsideRoot(root, job.dir);
        fs.rmSync(job.dir, { recursive: true, force: true });
      } catch (error) {
        report.failed.push({ id: job.id, error: scrubMessage(error.message) });
        continue;
      }
      jobs.delete(jobKey(job.projectId || 'default', job.id));
      report.deleted.push(job.id);
      excess--;
    }
    report.overLimit = Math.max(0, excess);
    lastEvictions = [report];
    if (report.retained.length || report.failed.length || report.overLimit) {
      console.warn('[api] retention limit requires explicit cleanup:', JSON.stringify(report));
    }
  }

  function getJobOr404(id, projectId = null) {
    const scope = requireProjectExists(projectId || getActiveProjectId(root));
    const key = jobKey(scope, id);
    let job = jobs.get(key);
    if (!job) {
      // Only inspect the requested project's directory. Scanning every project
      // both leak metadata and allowed duplicate ids to overwrite one another.
      job = loadJobFromDisk(id, projectJobsDir(scope));
      if (job) {
        const existing = jobs.get(key);
        if (existing) job = existing;
        else jobs.set(key, job);
      }
    }
    if (!job) throw new HttpError(404, 'job not found', 'E_NOT_FOUND');
    return job;
  }

  function artifactContentType(name) {
    const ext = path.extname(name).toLowerCase();
    if (ext === '.mp4') return 'video/mp4';
    if (ext === '.webm') return 'video/webm';
    if (ext === '.gif') return 'image/gif';
    if (ext === '.mp3') return 'audio/mpeg';
    if (ext === '.srt') return 'application/x-subrip; charset=utf-8';
    if (ext === '.vtt') return 'text/vtt; charset=utf-8';
    return 'application/json; charset=utf-8';
  }

  function serveJobFile(req, res, job, filename = 'master.mp4') {
    if (job.status !== 'done') {
      sendJson(res, 409, { error: 'job not finished', id: job.id, status: job.status }, {}, req);
      return;
    }
    const allowed = listJobArtifacts(job).some((item) => item.name === filename);
    const file = path.join(job.dir, filename);
    if (!allowed || !isInside(job.dir, file)) {
      sendJson(res, 404, { error: `${filename} not found`, id: job.id, status: job.status }, {}, req);
      return;
    }
    try { assertInsideRoot(job.dir, file); } catch {
      sendJson(res, 404, { error: `${filename} not found`, id: job.id, status: job.status }, {}, req);
      return;
    }
    let st;
    try { st = fs.statSync(file); } catch {
      sendJson(res, 404, { error: `${filename} not found`, id: job.id, status: job.status }, {}, req);
      return;
    }
    if (!st.isFile()) {
      sendJson(res, 404, { error: `${filename} not found`, id: job.id, status: job.status }, {}, req);
      return;
    }

    const size = st.size;
    const rangeHeader = req.headers.range;
    let status = 200;
    let start = 0;
    let end = size - 1;

    if (rangeHeader) {
      const parsed = parseRange(rangeHeader, size);
      if (!parsed || parsed.unsatisfiable) {
        sendJson(res, 416, { error: 'range not satisfiable', size }, { 'Content-Range': `bytes */${size}` }, req);
        return;
      }
      status = 206;
      start = parsed.start;
      end = parsed.end;
    }

    const headers = {
      ...CORS_HEADERS,
      ...corsHeaders(req),
      'Content-Type': artifactContentType(filename),
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') { res.end(); return; }

    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  async function route(req, res) {
    const method = req.method || 'GET';
    // Host 必须先于鉴权、CORS 预检和所有路由，覆盖 GET/HEAD/OPTIONS 等读面。
    assertRequestHost(req);

    let pathname;
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, 'malformed URL', 'E_URL');
    }
    const parts = pathname.split('/').filter(Boolean);

    if (AUTH_TOKEN && method !== 'OPTIONS') {
      const auth = String(req.headers.authorization || '');
      if (auth !== `Bearer ${AUTH_TOKEN}`) throw new HttpError(401, 'missing or invalid bearer token', 'E_AUTH');
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) assertRequestOrigin(req);

    if (method === 'OPTIONS') {
      const pre = corsHeaders(req);
      res.writeHead(204, pre['Access-Control-Allow-Origin']
        ? { ...CORS_HEADERS, ...pre, 'Access-Control-Max-Age': '600' }
        : { 'Content-Length': '0' });
      res.end();
      return;
    }

    if (parts.length === 1 && parts[0] === 'health') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method not allowed', 'E_METHOD');
      const counts = queue.counts();
      sendJson(res, 200, {
        ok: true,
        queue: counts.queued,
        running: counts.running,
        concurrency: queue.concurrency,
        jobs: jobs.size,
        lastEvictions,
        loadErrors,
      }, {}, req);
      return;
    }

    if (parts.length === 1 && parts[0] === 'jobs') {
      if (method === 'GET' || method === 'HEAD') {
        const projectId = requestProjectId(url);
        const recent = [...jobs.values()]
          .filter((job) => (job.projectId || 'default') === projectId)
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
          .slice(0, 50)
          .map((job) => jobView(job));
        sendJson(res, 200, { ok: true, projectId, jobs: recent }, {}, req);
        return;
      }
      if (method !== 'POST') throw new HttpError(405, 'method not allowed', 'E_METHOD');
      await handleJobsCreate(req, res, url);
      return;
    }

    if (parts[0] !== 'jobs' || parts.length < 2) {
      sendJson(res, 404, { error: 'not found' }, {}, req);
      return;
    }

    const id = parts[1];
    if (!ID_RE.test(id) || id.length > ID_MAX) {
      // 路径穿越 / 非法 id 一律按不存在处理，不触碰文件系统
      sendJson(res, 404, { error: 'job not found' }, {}, req);
      return;
    }
    const projectId = requestProjectId(url);

    if (parts.length === 2) {
      if (method === 'GET' || method === 'HEAD') {
        const job = getJobOr404(id, projectId);
        sendJson(res, 200, jobView(job), {}, req);
        return;
      }
      if (method === 'DELETE') {
        const job = getJobOr404(id, projectId);
        await cancelJob(job);
        sendJson(res, 200, { id: job.id, status: job.status }, {}, req);
        return;
      }
      throw new HttpError(405, 'method not allowed', 'E_METHOD');
    }

    if (parts.length === 3 && parts[2] === 'retry') {
      if (method !== 'POST') throw new HttpError(405, 'method not allowed', 'E_METHOD');
      const previous = getJobOr404(id, projectId);
      if (previous.retryJobId) {
        const existing = getJobOr404(previous.retryJobId, previous.projectId || 'default');
        sendJson(res, 202, { id: existing.id, projectId: existing.projectId, status: existing.status }, {}, req);
        return;
      }
      if (previous.status === 'queued' || previous.status === 'running') {
        throw new HttpError(409, 'job is still active', 'E_JOB_ACTIVE');
      }
      let spec;
      try { spec = JSON.parse(fs.readFileSync(jobPath(previous, 'project.spec.json'), 'utf8')); }
      catch { throw new HttpError(404, 'job spec not found', 'E_NOT_FOUND'); }
      const idempotencyKey = req.headers['idempotency-key']
        ? String(req.headers['idempotency-key']).slice(0, 200)
        : `retry:${previous.id}`;
      const job = enqueueJob(spec, previous.projectId || 'default', { idempotencyKey, retryOf: previous.id });
      previous.retryJobId = job.id;
      // enqueueJob may have evicted the oldest retry source. Do not recreate its
      // directory after eviction merely to persist this back-reference.
      if (jobs.has(jobKey(previous.projectId || 'default', previous.id))) persist(previous);
      sendJson(res, 202, { id: job.id, projectId: job.projectId, status: job.status }, {}, req);
      return;
    }

    if (parts.length === 3 && parts[2] === 'log') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method not allowed', 'E_METHOD');
      const job = getJobOr404(id, projectId);
      const file = jobPath(job, 'build.log');
      if (!fs.existsSync(file)) throw new HttpError(404, 'build log not found', 'E_NOT_FOUND');
      const text = readLogTail(file, 1024 * 1024);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(text);
      return;
    }

    if (parts.length === 3 && parts[2] === 'evidence') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method not allowed', 'E_METHOD');
      const job = getJobOr404(id, projectId);
      const primaryAttestation = readEvidenceFile(job, 'master.attestation.json');
      const fallbackAttestation = primaryAttestation.status === 'missing' ? readEvidenceFile(job, 'attestation.json') : primaryAttestation;
      const evidence = {
        qaVideo: evidenceValue(readEvidenceFile(job, path.join('qa', 'qa-video.json'))),
        qaAudio: evidenceValue(readEvidenceFile(job, path.join('qa', 'qa-audio.json'))),
        taste: evidenceValue(readEvidenceFile(job, path.join('qa', 'taste.json'))),
        score: evidenceValue(readEvidenceFile(job, path.join('qa', 'score.json'))),
        attestation: evidenceValue(fallbackAttestation),
      };
      sendJson(res, 200, { ok: true, id: job.id, evidence }, {}, req);
      return;
    }

    if (parts.length === 3 && parts[2] === 'comments') {
      const job = getJobOr404(id, projectId);
      if (method === 'GET' || method === 'HEAD') {
        sendJson(res, 200, { ok: true, id: job.id, comments: readReviews(job) }, {}, req);
        return;
      }
      if (method === 'POST') {
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json') throw new HttpError(415, 'Content-Type must be application/json', 'E_CONTENT_TYPE');
        const raw = await readBody(req);
        let body;
        try { body = JSON.parse(raw.toString('utf8') || '{}'); }
        catch { throw new HttpError(400, 'invalid JSON body', 'E_JSON'); }
        if (!body || typeof body.t !== 'number' || !Number.isFinite(body.t) || body.t < 0) throw new HttpError(400, 'comment time must be a non-negative number', 'E_COMMENT_TIME');
        if (typeof body.text !== 'string' || !body.text.trim() || body.text.trim().length > 2000) throw new HttpError(400, 'comment text must contain 1–2000 characters', 'E_COMMENT_TEXT');
        const comment = await withReviewLock(job, () => {
          const comments = readReviews(job);
          const row = { id: crypto.randomUUID(), t: body.t, text: body.text.trim(), createdAt: new Date().toISOString() };
          comments.push(row);
          comments.sort((a, b) => a.t - b.t);
          writeReviews(job, comments);
          return row;
        });
        sendJson(res, 201, { ok: true, id: job.id, comment }, {}, req);
        return;
      }
      throw new HttpError(405, 'method not allowed', 'E_METHOD');
    }

    if (parts.length === 4 && parts[2] === 'comments' && parts[3] === 'import') {
      if (method !== 'POST') throw new HttpError(405, 'method not allowed', 'E_METHOD');
      const job = getJobOr404(id, projectId);
      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'application/json') throw new HttpError(415, 'Content-Type must be application/json', 'E_CONTENT_TYPE');
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw.toString('utf8') || '{}'); }
      catch { throw new HttpError(400, 'invalid JSON body', 'E_JSON'); }
      if (!body || !Array.isArray(body.comments) || body.comments.length === 0 || body.comments.length > 1000) {
        throw new HttpError(400, 'comments must be a non-empty array of at most 1000 rows', 'E_COMMENT_IMPORT');
      }
      let rows;
      try {
        const ids = new Set();
        rows = body.comments.map((row) => {
          const normalized = normalizeReviewComment(row);
          if (normalized.text.length > 2000) throw new Error('comment text too long');
          if (ids.has(normalized.id)) throw new Error('duplicate comment id');
          ids.add(normalized.id);
          return normalized;
        });
        rows.sort((a, b) => a.t - b.t);
      } catch {
        throw new HttpError(400, 'invalid legacy comment row', 'E_COMMENT_IMPORT');
      }
      const imported = await withReviewLock(job, () => {
        if (jobFileExists(job, 'review.json')) throw new HttpError(409, 'server review already exists; legacy import was not merged', 'E_REVIEW_EXISTS');
        writeReviews(job, rows);
        return rows;
      });
      sendJson(res, 201, { ok: true, id: job.id, comments: imported }, {}, req);
      return;
    }

    if (parts.length === 4 && parts[2] === 'comments') {
      if (method !== 'DELETE') throw new HttpError(405, 'method not allowed', 'E_METHOD');
      const commentId = parts[3];
      if (!/^[a-zA-Z0-9-]{1,128}$/.test(commentId)) throw new HttpError(400, 'invalid comment id', 'E_COMMENT_ID');
      const job = getJobOr404(id, projectId);
      await withReviewLock(job, () => {
        const comments = readReviews(job);
        const next = comments.filter((comment) => comment.id !== commentId);
        if (next.length === comments.length) throw new HttpError(404, 'comment not found', 'E_NOT_FOUND');
        writeReviews(job, next);
      });
      sendJson(res, 200, { ok: true, id: job.id, commentId }, {}, req);
      return;
    }

    if (parts.length === 3 && parts[2] === 'master.mp4') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method not allowed', 'E_METHOD');
      const job = getJobOr404(id, projectId);
      serveJobFile(req, res, job, 'master.mp4');
      return;
    }

    if (parts.length === 4 && parts[2] === 'files') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method not allowed', 'E_METHOD');
      const job = getJobOr404(id, projectId);
      serveJobFile(req, res, job, parts[3]);
      return;
    }

    sendJson(res, 404, { error: 'not found' }, {}, req);
  }

  loadPersistedJobs();

  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      if (res.headersSent) { try { res.destroy(); } catch { /* ignore */ } return; }
      const status = Number(e && e.status) || 500;
      const code = (e && e.code) || 'E_INTERNAL';
      if (status >= 500) console.error('[api]', e && e.stack || e);
      sendJson(res, status, { error: scrubMessage((e && e.message) || e), code }, {}, req);
    });
  });

  server.jobs = jobs;
  server.queue = queue;
  server.jobsDir = jobsDir;
  server.root = root;
  server.concurrency = concurrency;

  server.shutdown = async () => {
    for (const job of jobs.values()) {
      if (job.status === 'running' || job.status === 'queued') {
        await cancelJob(job).catch(() => { /* shutdown still cleans up remaining children */ });
      }
    }
    for (const child of LIVE_CHILDREN) killTree(child);
    LIVE_CHILDREN.clear();
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      server.close(finish);
      server.closeIdleConnections?.();
      const timer = setTimeout(() => {
        server.closeAllConnections?.();
        finish();
      }, 1000);
      timer.unref?.();
    });
  };

  return server;
}

/**
 * 监听并返回 { server, port, url }。port=0 时由系统分配（测试用）。
 */
export function startServer({ port = DEFAULT_PORT, host = '127.0.0.1', root, outDir, concurrency, cors, allowedHosts, token, compileScript, validationRoot } = {}) {
  // 非回环监听必须有鉴权：否则 `--host 0.0.0.0` 等于把源码、out/、spec 全公开。
  if (!isLoopbackHost(host) && !token) {
    return Promise.reject(new Error('refusing to listen on a non-loopback host without --token'));
  }
  const server = createJobServer({ root, outDir, concurrency, cors, allowedHosts, token, compileScript, validationRoot });
  return new Promise((resolve, reject) => {
    const onError = (e) => reject(e);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const actual = server.address().port;
      resolve({ server, port: actual, url: `http://${host}:${actual}` });
    });
  });
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--concurrency') out.concurrency = Number(argv[++i]);
    else if (a === '--root') out.root = argv[++i];
    else if (a === '--outdir') out.outDir = argv[++i];
    else if (a === '--cors') out.cors = argv[++i];
    else if (a === '--host') out.host = argv[++i];
    else if (a === '--token') out.token = argv[++i];
  }
  return out;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage: node server/api.mjs [--port 5190] [--concurrency 1] [--root <dir>] [--outdir <dir>]
                      [--host 127.0.0.1] [--token <token>] [--cors <origin>]

  POST   /jobs                    validate spec + enqueue a compile job
  GET    /jobs/<id>               job status, stats, build log tail
  GET    /jobs/<id>/master.mp4    finished film (Range supported)
  DELETE /jobs/<id>               cancel a queued/running job
  GET    /health                  { ok, queue, running, concurrency }

  CORS 默认关闭（同源可用）。需要跨源访问时用 --cors <origin> 显式放行。
  所有请求先校验 Host（默认仅回环，可用 CVS_ALLOWED_HOSTS 扩展）；写操作再校验 Origin。
  --host 非回环时必须同时给 --token，否则拒绝启动。`);
    process.exit(0);
  }
  const port = Number.isFinite(args.port) ? args.port : DEFAULT_PORT;
  const concurrency = Number.isFinite(args.concurrency) ? Math.max(1, Math.floor(args.concurrency)) : 1;
  startServer({ port, host: args.host, token: args.token, root: args.root, outDir: args.outDir, concurrency, cors: args.cors })
    .then(({ server, port: actual, url }) => {
      console.log(`[api] root: ${server.root}`);
      console.log(`[api] jobs: ${server.jobsDir}`);
      console.log(`[api] ${url}  (concurrency=${server.concurrency})`);
      const stop = () => {
        server.shutdown().finally(() => process.exit(0));
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch((e) => {
      console.error('[api] failed:', (e && e.message) || e);
      process.exit(1);
    });
}
