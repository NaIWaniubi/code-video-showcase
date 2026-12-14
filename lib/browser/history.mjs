/** Metadata-only JSONL browser history with atomic writes and corruption recovery. */
import fs from 'node:fs';
import path from 'node:path';
import {
  BrowserError,
  safeBrowserProfile,
  writePrivateFileAtomic,
} from './profile.mjs';

const HISTORY_LOCK_STALE_MS = 30_000;
const SENSITIVE_PATH_RE = /(?:token|secret|password|passwd|authorization|auth|cookie|session|credential|api[-_]?key|access[-_]?key|private[-_]?key|signature|saml|reset|ticket|code|state|sig)/i;
const HISTORY_TAIL_BYTES = 64 * 1024;

/**
 * 写入队列：动作路径不再等磁盘。
 *
 * 为什么需要：原来的实现每条历史都「读全量 → push → 原子写全量（带 fsync）」，
 * 成本是 O(条目数) 的读写 + 一次 fsync。本机实测（慢盘）：500 条时每次动作
 * 约 1.3s，慢盘上 Browser 每一步都被这条日志拖住；同一条日志在本地盘只有
 * 几毫秒，等于「能不能用浏览器」取决于项目放在哪种盘上。
 *
 * 现在：
 *   - 日志是纯追加（append-only），写入是 O(1)；
 *   - 落盘在后台按文件串行进行，动作立即返回；
 *   - 读取前 flush，保证「读到的一定写进去了」；
 *   - 进程退出时未落盘的写会让事件循环保持存活，因此正常退出不会丢行；
 *     崩溃/断电最多丢最后几条（历史是辅助时间线，不是主证据）。
 *   - 需要强持久时用 flushBrowserHistory({ fsync: true })。
 */
const pendingWrites = new Map(); // historyPath → { chain: Promise, queue: [], counter, error }

function cleanText(value, maxLength = 512) {
  if (value == null) return null;
  return String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, maxLength);
}

function looksLikePathToken(segment) {
  if (segment.length >= 16 && /^[a-f0-9]+$/i.test(segment)) return true;
  if (segment.length >= 24 && /[a-z]/i.test(segment) && /\d/.test(segment) && /^[a-z0-9_-]+$/i.test(segment)) return true;
  return segment.split('.').length >= 3 && segment.length >= 24 && /^[a-z0-9_-]+(?:\.[a-z0-9_-]+){2,}$/i.test(segment);
}

export function redactBrowserUrl(value) {
  if (value == null) return null;
  const text = cleanText(value, 4096);
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return '[invalid-url]';
  }
  if (!['http:', 'https:', 'about:'].includes(parsed.protocol)) return `[blocked:${parsed.protocol}]`;
  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) parsed.searchParams.set(key, '');
  const segments = parsed.pathname.split('/').map((segment, index, all) => {
    const previous = index > 0 ? all[index - 1] : '';
    if (SENSITIVE_PATH_RE.test(segment) || SENSITIVE_PATH_RE.test(previous) || looksLikePathToken(segment)) return '[redacted]';
    return segment;
  });
  parsed.pathname = segments.join('/');
  return parsed.href;
}

function sanitizeUrl(value) {
  return redactBrowserUrl(value);
}

function sanitizeTarget(value) {
  if (value == null) return null;
  const text = cleanText(value, 1024);
  return /^[a-z][a-z0-9+.-]*:/i.test(text) ? sanitizeUrl(text) : text;
}

function normalizeEntry(input) {
  const seq = Number(input?.seq);
  if (!Number.isSafeInteger(seq) || seq < 1) return null;
  if (typeof input?.action !== 'string' || !input.action) return null;
  return {
    seq,
    at: cleanText(input.at, 64) ?? new Date(0).toISOString(),
    profileName: cleanText(input.profileName, 64),
    sessionId: cleanText(input.sessionId, 128),
    action: cleanText(input.action, 64),
    target: sanitizeTarget(input.target),
    status: cleanText(input.status, 64) ?? 'ok',
    durationMs: Number.isFinite(Number(input.durationMs)) ? Math.max(0, Math.trunc(Number(input.durationMs))) : 0,
    fromUrl: sanitizeUrl(input.fromUrl),
    toUrl: sanitizeUrl(input.toUrl),
    errorCode: cleanText(input.errorCode, 128),
    artifact: cleanText(input.artifact, 1024),
  };
}

function parseHistory(text) {
  const entries = [];
  let corruptLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = normalizeEntry(JSON.parse(line));
      if (!entry) corruptLines++;
      else entries.push(entry);
    } catch {
      corruptLines++;
    }
  }
  entries.sort((a, b) => a.seq - b.seq);
  return { entries, corruptLines };
}

function readHistoryLocked(historyPath) {
  try {
    return parseHistory(fs.readFileSync(historyPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return { entries: [], corruptLines: 0 };
    throw error;
  }
}

/** 发现坏行就记一笔：下一次追加时顺手把文件修好（保持旧的「自愈」语义）。 */
function noteCorruption(historyPath, corruptLines) {
  if (!corruptLines) return;
  const state = pendingWrites.get(historyPath);
  if (state) state.needsRepair = true;
}

function withHistoryLock(historyPath, fn) {
  const lockPath = `${historyPath}.lock`;
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  for (let attempt = 0; attempt < 30; attempt++) {
    let descriptor;
    try {
      descriptor = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(descriptor, `${process.pid}\n`);
      fs.closeSync(descriptor);
      descriptor = undefined;
      break;
    } catch (error) {
      if (descriptor !== undefined) {
        try { fs.closeSync(descriptor); } catch { /* ignore */ }
      }
      if (error?.code !== 'EEXIST') throw error;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > HISTORY_LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue;
        throw statError;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      if (attempt === 29) throw new BrowserError('E_BROWSER_HISTORY', 'Browser history is locked by another writer', { historyPath });
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
  }
}

function serializeHistory(entries) {
  return entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length ? '\n' : '');
}

/** 读文件尾部，取出已落盘的最大 seq（只读尾部，长日志也不扫全量）。 */
async function maxSeqOnDisk(historyPath) {
  let handle = null;
  try {
    handle = await fs.promises.open(historyPath, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return 0;
    const length = Math.min(size, HISTORY_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split(/\r?\n/).filter((line) => line.trim());
    if (size > length) lines.shift(); // 头部可能被截断，丢掉
    let max = 0;
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        const seq = Number(parsed?.seq);
        if (Number.isSafeInteger(seq) && seq > max) max = seq;
      } catch {
        // 坏行由读取路径计数，这里直接忽略。
      }
    }
    return max;
  } finally {
    await handle.close().catch(() => {});
  }
}

function stateFor(historyPath) {
  let state = pendingWrites.get(historyPath);
  if (!state) {
    state = { queue: [], chain: Promise.resolve(), counter: 0, error: null, needsRepair: false };
    pendingWrites.set(historyPath, state);
  }
  return state;
}

/**
 * 后台写入器：按文件串行，保证行序；写失败不炸进程，但会被记住，
 * 下一次 flush 时如实抛出（不能静默丢证据）。
 */
async function drainHistory(historyPath) {
  const state = stateFor(historyPath);
  while (state.queue.length) {
    const item = state.queue.shift();
    try {
      const onDisk = await maxSeqOnDisk(historyPath);
      const seq = Math.max(onDisk, state.counter) + 1;
      state.counter = seq;
      item.entry.seq = seq;
      const line = `${JSON.stringify(item.entry)}\n`;
      await fs.promises.mkdir(path.dirname(historyPath), { recursive: true });
      await fs.promises.appendFile(historyPath, line, { mode: 0o600 });
      state.error = null;
      if (state.needsRepair) {
        state.needsRepair = false;
        await repairHistory(historyPath);
      }
    } catch (error) {
      state.error = error;
      console.warn(`[cvs-browser] history warning: ${error?.code ?? 'E_BROWSER_HISTORY'}`);
    }
  }
}

/** 自愈：把坏行剔掉后原子重写（旧语义：追加即修复）。只在真有坏行时才做。 */
async function repairHistory(historyPath) {
  const { entries, corruptLines } = readHistoryLocked(historyPath);
  if (!corruptLines) return;
  writePrivateFileAtomic(historyPath, serializeHistory(entries));
}

/**
 * 等待待写的历史落盘。
 *
 * profileName 省略时刷该项目下的全部 Profile（调用方往往只知道 root）。
 *
 * 写失败不会抛：动作已经成功了，历史只是辅助证据。失败会被记下来并在这里
 * 如实回报（error 字段），同时写入时已经打过一条 console.warn。
 */
export async function flushBrowserHistory({ root, profileName = null, fsync = false } = {}) {
  if (profileName == null) {
    const result = await flushBrowserHistoryForRoot(root);
    if (fsync) {
      for (const historyPath of pendingWrites.keys()) {
        if (!historyPath.startsWith(path.resolve(root == null ? process.cwd() : String(root)))) continue;
        const handle = await fs.promises.open(historyPath, 'r+').catch(() => null);
        if (handle) {
          try { await handle.sync(); } finally { await handle.close().catch(() => {}); }
        }
      }
    }
    return { ok: result.ok, profileName: null, flushed: result.flushed, error: result.error };
  }
  const { context, paths } = safeBrowserProfile(root, profileName);
  if (!context) return { ok: true, profileName, flushed: 0, error: null };
  const state = pendingWrites.get(paths.historyPath);
  if (state?.chain) await state.chain.catch(() => {});
  const error = state?.error
    ? { code: state.error.code ?? 'E_BROWSER_HISTORY', message: String(state.error.message ?? state.error) }
    : null;
  if (error && state) state.error = null;
  if (fsync) {
    const handle = await fs.promises.open(paths.historyPath, 'r+').catch(() => null);
    if (handle) {
      try { await handle.sync(); } finally { await handle.close().catch(() => {}); }
    }
  }
  return { ok: !error, profileName, flushed: state?.queue?.length ?? 0, error };
}

/** 刷掉某个项目下所有待写的历史（给「列 Profile」这类只读入口用）。 */
export async function flushBrowserHistoryForRoot(root) {
  const base = path.resolve(root == null ? process.cwd() : String(root));
  const tasks = [];
  let error = null;
  for (const [historyPath, state] of pendingWrites) {
    // 注意：不能只看队列长度——写入正在进行时队列已经是空的，但文件还没落盘。
    // 必须等写入链自己结束。
    if (!historyPath.startsWith(base + path.sep) && historyPath !== base) continue;
    tasks.push(state.chain.catch(() => {}));
  }
  await Promise.all(tasks);
  for (const state of pendingWrites.values()) {
    if (!state.error) continue;
    error = error ?? { code: state.error.code ?? 'E_BROWSER_HISTORY', message: String(state.error.message ?? state.error) };
    state.error = null;
  }
  return { ok: !error, flushed: tasks.length, error };
}

export function appendBrowserHistory({
  root,
  profileName,
  sessionId,
  action,
  target = null,
  status = 'ok',
  durationMs = 0,
  fromUrl = null,
  toUrl = null,
  errorCode = null,
  artifact = null,
} = {}) {
  const { context, paths } = safeBrowserProfile(root, profileName, { create: true });
  if (!context) throw new BrowserError('E_BROWSER_PATH', 'Profile directory is unavailable for history');
  const entry = normalizeEntry({
    seq: 1,
    at: new Date().toISOString(),
    profileName,
    sessionId,
    action,
    target,
    status,
    durationMs,
    fromUrl,
    toUrl,
    errorCode,
    artifact,
  });
  if (!entry) throw new BrowserError('E_BROWSER_HISTORY', 'Invalid browser history entry');
  const state = stateFor(paths.historyPath);
  // seq 在落盘时按「文件里的最大值 + 1」定稿；这里先占位，写完会回填到同一个对象。
  entry.seq = state.counter + 1;
  state.queue.push({ entry });
  state.chain = state.chain.then(() => drainHistory(paths.historyPath)).catch(() => {});
  return entry;
}

function paginate(entries, limit, offset) {
  const safeLimit = Number.isInteger(limit) && limit >= 0 ? limit : 100;
  const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;
  return entries.slice(safeOffset, safeOffset + safeLimit);
}

export async function readBrowserHistory({ root, profileName = 'default', limit = 100, offset = 0 } = {}) {
  const { context, paths } = safeBrowserProfile(root, profileName);
  if (!context) return { ok: true, profileName, total: 0, entries: [], corruptLines: 0 };
  await flushBrowserHistory({ root, profileName });   // 先落盘，再读：读到的一定写进去了
  const { entries, corruptLines } = readHistoryLocked(paths.historyPath);
  noteCorruption(paths.historyPath, corruptLines);    // 读到的坏行，下一次追加时顺手修掉
  return { ok: true, profileName, total: entries.length, entries: paginate(entries, limit, offset), corruptLines };
}

function matchesQuery(entry, query) {
  if (!query) return true;
  const needle = String(query).toLowerCase();
  return [entry.action, entry.target, entry.fromUrl, entry.toUrl, entry.errorCode, entry.artifact, entry.status]
    .some((value) => typeof value === 'string' && value.toLowerCase().includes(needle));
}

export async function searchBrowserHistory({ root, profileName = 'default', query = '', limit = 100, offset = 0 } = {}) {
  const result = await readBrowserHistory({ root, profileName, limit: Number.MAX_SAFE_INTEGER, offset: 0 });
  const entries = result.entries.filter((entry) => matchesQuery(entry, query));
  return { ...result, total: entries.length, entries: paginate(entries, limit, offset) };
}

export async function clearBrowserHistory({ root, profileName = 'default', all = false, retention = null, olderThanDays = null } = {}) {
  const { context, paths } = safeBrowserProfile(root, profileName);
  if (!context) return { ok: true, profileName, removed: 0, remaining: 0 };
  if (!all && retention == null && olderThanDays == null) {
    throw new BrowserError('E_BROWSER_HISTORY', 'Specify --all, --retention, or --older-than-days', { profileName });
  }
  if (retention != null && (!Number.isInteger(retention) || retention < 0)) {
    throw new BrowserError('E_BROWSER_HISTORY', 'retention must be a non-negative integer');
  }
  if (olderThanDays != null && (!Number.isFinite(olderThanDays) || olderThanDays <= 0)) {
    throw new BrowserError('E_BROWSER_HISTORY', 'olderThanDays must be a positive number');
  }
  await flushBrowserHistory({ root, profileName });   // 先把队列写完，再整份重写
  return withHistoryLock(paths.historyPath, () => {
    const { entries, corruptLines } = readHistoryLocked(paths.historyPath);
    let kept = entries;
    if (all) kept = [];
    else if (retention != null) kept = entries.slice(Math.max(0, entries.length - retention));
    else if (olderThanDays != null) {
      const cutoff = Date.now() - olderThanDays * 86_400_000;
      kept = entries.filter((entry) => {
        const time = Date.parse(entry.at);
        return Number.isFinite(time) && time >= cutoff;
      });
    }
    writePrivateFileAtomic(paths.historyPath, serializeHistory(kept));
    // 重写后文件里的 seq 变小，内存计数器要跟着回落，避免下一次写入跳号。
    const state = pendingWrites.get(paths.historyPath);
    if (state) state.counter = kept.reduce((max, entry) => Math.max(max, entry.seq), 0);
    return { ok: true, profileName, removed: entries.length - kept.length + corruptLines, remaining: kept.length };
  });
}
