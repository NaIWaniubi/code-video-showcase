/** Named browser profile storage and path safety primitives. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const BROWSER_STATE_VERSION = 1;
export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PROFILE_LOCK_STALE_MS = 10 * 60_000;

export class BrowserError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BrowserError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { ok: false, code: this.code, error: this.message, details: this.details };
  }
}

export function assertProfileName(profileName) {
  if (typeof profileName !== 'string' || !PROFILE_NAME_RE.test(profileName)) {
    throw new BrowserError('E_BROWSER_PROFILE', 'profileName must be a lowercase slug of 1-64 characters', { profileName });
  }
  return profileName;
}

export function browserPaths(root, profileName) {
  assertProfileName(profileName);
  const resolvedRoot = path.resolve(root == null ? process.cwd() : String(root));
  const profileDir = path.join(resolvedRoot, '.cvs', 'browser', 'profiles', profileName);
  return {
    root: resolvedRoot,
    profileName,
    profileDir,
    userDataDir: path.join(profileDir, 'chrome'),
    statePath: path.join(profileDir, 'storage-state.json'),
    historyPath: path.join(profileDir, 'history.jsonl'),
    lockDir: path.join(profileDir, 'lock'),
  };
}

/**
 * Chrome user-data-dir 的缓存根目录（可空）。
 *
 * 为什么需要它：Chrome 的 user-data-dir 是「大量小文件 + 频繁重写」的目录，
 * 在慢盘（网络盘/虚拟盘/同步盘）上启动一次要 10–25 秒，本地盘只要约 1 秒
 * （本机实测：同机 Chrome 冷启动 launch 14.5s / 首次导航 19.0s vs 1.2s / 0.06s）。
 * Profile 的身份（锁、storage-state、历史）必须留在项目里，但 Chrome 的
 * user-data-dir 可以放到本地快盘——用 项目路径+profile 的哈希分桶，隔离性不变。
 */
export function browserProfileCacheRoot(explicit = null) {
  const value = explicit ?? process.env.CVS_BROWSER_PROFILE_CACHE ?? '';
  if (typeof value !== 'string' || !value.trim()) return null;
  return path.resolve(value.trim());
}

/** Profile 身份留在项目里，Chrome user-data-dir 可以改放本地快盘。 */
export function browserUserDataDir(paths, { profileCacheDir = null } = {}) {
  const cacheRoot = browserProfileCacheRoot(profileCacheDir);
  if (!cacheRoot) return paths.userDataDir;
  const key = crypto.createHash('sha256')
    .update(`${paths.root}\u0000${paths.profileName}`)
    .digest('hex')
    .slice(0, 16);
  return path.join(cacheRoot, key, 'chrome');
}

/**
 * 缓存桶的标记文件：记录「这个桶属于哪个项目 / 哪个 Profile / 最后一次使用」。
 *
 * 为什么需要：桶名是哈希，光看目录名无法判断它是否还有主人。没有标记，
 * 缓存只会一直涨（本机跑一轮测试就留下 43 个桶 / 230MB）；有了标记，
 * 就能安全回收「项目已删除」或「长期未用」的桶。
 */
export const PROFILE_CACHE_MARKER = 'bucket.json';

export function writeProfileCacheMarker(cacheRoot, bucketDir, { root, profileName }) {
  const file = path.join(bucketDir, PROFILE_CACHE_MARKER);
  const payload = {
    version: 1,
    root,
    profileName,
    updatedAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(bucketDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // 标记写失败不影响启动；回收时按「无标记」处理。
  }
  return payload;
}

export function readProfileCacheMarker(bucketDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(bucketDir, PROFILE_CACHE_MARKER), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return {
      version: Number(raw.version) || 1,
      root: typeof raw.root === 'string' ? raw.root : null,
      profileName: typeof raw.profileName === 'string' ? raw.profileName : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return null;
  }
}

/** 建 user-data-dir 并收紧权限：里面可能有登录态。 */
export function ensureBrowserUserDataDir(userDataDir, marker = null) {
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  restrictDirectoryPermissions(userDataDir);
  if (marker) writeProfileCacheMarker(marker.cacheRoot, path.dirname(userDataDir), marker);
  return userDataDir;
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function statIfExists(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * 目录解析缓存。
 *
 * 为什么需要：profile 解析要逐级 lstat/realpath/chmod，一次约 15 次文件操作。
 * 在慢盘（网络盘/虚拟盘）上单次操作可达数百毫秒，于是「打开一次会话」要几秒，
 * 「每一步动作追加一条历史」更要再花几秒——实测同机对比：本地盘 17ms，
 * 慢盘 5870ms。
 *
 * 做法：解析结果按 (root, 目标路径) 缓存一个很短的 TTL，命中时只做一次
 * lstat 确认目录还在、还不是符号链接；创建/删除/权限收紧仍然每次都做。
 * TTL 到期后重新全量解析，符号链接与 junction 的拦截不会被削弱。
 */
const RESOLUTION_TTL_MS = 5000;
const rootResolutionCache = new Map();
const chainResolutionCache = new Map();
const profileResolutionCache = new Map();

function cacheGet(cache, key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= RESOLUTION_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(cache, key, value) {
  cache.set(key, { at: Date.now(), value });
  return value;
}

export function resolveBrowserRoot(root, { create = false } = {}) {
  const resolved = path.resolve(root == null ? process.cwd() : String(root));
  const cached = cacheGet(rootResolutionCache, resolved);
  if (cached && statIfExists(cached)) return cached;
  if (create && !statIfExists(resolved)) {
    const missing = [];
    let ancestor = resolved;
    while (!statIfExists(ancestor)) {
      missing.unshift(path.basename(ancestor));
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const realAncestor = fs.realpathSync(ancestor);
    let current = realAncestor;
    for (const segment of missing) {
      current = path.join(current, segment);
      fs.mkdirSync(current, { mode: 0o700 });
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) throw new BrowserError('E_BROWSER_PATH', 'Browser root must not contain a symbolic link', { path: current });
      try { fs.chmodSync(current, 0o700); } catch { /* best effort on Windows */ }
    }
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(resolved);
  } catch (error) {
    throw new BrowserError('E_BROWSER_PATH', 'Browser root does not exist or cannot be resolved', { root: resolved });
  }
  const stat = fs.statSync(realRoot);
  if (!stat.isDirectory()) throw new BrowserError('E_BROWSER_PATH', 'Browser root must be a directory', { root: realRoot });
  return cacheSet(rootResolutionCache, resolved, realRoot);
}

function ensureDirectoryChain(realRoot, target, { create = false } = {}) {
  const cacheKey = `${realRoot}\u0000${target}`;
  const cached = cacheGet(chainResolutionCache, cacheKey);
  if (cached) {
    const stat = statIfExists(cached);
    if (stat && !stat.isSymbolicLink()) return cached;
    chainResolutionCache.delete(cacheKey);
  }
  const relative = path.relative(realRoot, target);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new BrowserError('E_BROWSER_PATH', 'Browser directory escapes root', { root: realRoot, path: target });
  }
  let current = realRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = statIfExists(current);
    if (!stat) {
      if (!create) return null;
      fs.mkdirSync(current, { mode: 0o700 });
      try { fs.chmodSync(current, 0o700); } catch { /* best effort on Windows */ }
      continue;
    }
    if (stat.isSymbolicLink()) {
      throw new BrowserError('E_BROWSER_PATH', 'Browser directory must not contain a symbolic link', { path: current });
    }
    if (!stat.isDirectory()) throw new BrowserError('E_BROWSER_PATH', 'Browser path component is not a directory', { path: current });
    const realCurrent = fs.realpathSync(current);
    if (!isWithin(realRoot, realCurrent)) {
      throw new BrowserError('E_BROWSER_PATH', 'Browser directory escapes root', { path: realCurrent });
    }
  }
  return fs.realpathSync(current);
}

function resolveProfilesDir(root, { create = false } = {}) {
  const realRoot = resolveBrowserRoot(root, { create });
  const lexicalProfiles = path.join(realRoot, '.cvs', 'browser', 'profiles');
  const realProfiles = ensureDirectoryChain(realRoot, lexicalProfiles, { create });
  return { realRoot, realProfiles, lexicalProfiles };
}

function assertProfileChild(realProfileDir, child, label) {
  const relative = path.relative(realProfileDir, child);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new BrowserError('E_BROWSER_PATH', `${label} escapes profile directory`, { path: child });
  }
  let current = realProfileDir;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = statIfExists(current);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new BrowserError('E_BROWSER_PATH', `${label} must not contain a symbolic link`, { path: current });
    }
    const realCurrent = fs.realpathSync(current);
    if (!isWithin(realProfileDir, realCurrent)) {
      throw new BrowserError('E_BROWSER_PATH', `${label} escapes profile directory`, { path: realCurrent });
    }
  }
}

/**
 * 只用 lstat 的版本：命中解析缓存时用它复核子路径。
 *
 * 为什么够用：子路径都是 profile 目录下的单段名（chrome / storage-state.json /
 * history.jsonl / lock / control）。lstat 已经能识别符号链接与 Windows junction；
 * 而「路径解析到别处」只可能由符号链接造成——真实路径的越界判定在缓存建立时
 * 已经做过一次，且任何把子路径换成符号链接的动作都会立刻被 lstat 逮到。
 */
function assertProfileChildNoSymlink(realProfileDir, child, label) {
  const relative = path.relative(realProfileDir, child);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new BrowserError('E_BROWSER_PATH', `${label} escapes profile directory`, { path: child });
  }
  let current = realProfileDir;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = statIfExists(current);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new BrowserError('E_BROWSER_PATH', `${label} must not contain a symbolic link`, { path: current });
    }
  }
}

function restrictDirectoryPermissions(directory) {
  try { fs.chmodSync(directory, 0o700); } catch { /* best effort on Windows */ }
}

function restrictProfilePermissions(profileDir) {
  restrictDirectoryPermissions(profileDir);
  const userDataDir = path.join(profileDir, 'chrome');
  if (!statIfExists(userDataDir)) return;
  const walk = (directory) => {
    restrictDirectoryPermissions(directory);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw new BrowserError('E_BROWSER_PATH', 'Browser profile contains a symbolic link', { path: full });
      if (stat.isDirectory()) walk(full);
      else {
        try { fs.chmodSync(full, 0o600); } catch { /* best effort on Windows */ }
      }
    }
  };
  walk(userDataDir);
}

export function secureBrowserProfileFiles(profileDir) {
  restrictProfilePermissions(profileDir);
}

export function safeBrowserProfile(root, profileName, { create = false } = {}) {
  assertProfileName(profileName);
  const { realRoot, realProfiles, lexicalProfiles } = resolveProfilesDir(root, { create });
  if (!realProfiles) {
    if (create) throw new BrowserError('E_BROWSER_PATH', 'Browser profiles directory is unavailable');
    return { context: null, paths: browserPaths(realRoot, profileName) };
  }
  const paths = browserPaths(realRoot, profileName);
  const lexicalProfile = path.join(realProfiles, profileName);
  const stat = statIfExists(lexicalProfile);
  if (!stat) {
    if (!create) return { context: null, paths };
    fs.mkdirSync(lexicalProfile, { mode: 0o700 });
    restrictDirectoryPermissions(lexicalProfile);
  } else if (stat.isSymbolicLink()) {
    throw new BrowserError('E_BROWSER_PATH', 'Profile directory must not be a symbolic link', { profileName });
  }
  // 命中缓存时只做一次 lstat（目录还在、不是符号链接），跳过逐个子路径的
  // 符号链接遍历——那正是慢盘上每次动作要几秒的来源。窗口由 TTL 封顶（5s），
  // 过期后重新全量校验，符号链接/junction 拦截不会被削弱。
  const profileCacheKey = `${realProfiles}\u0000${profileName}`;
  const cachedProfileDir = cacheGet(profileResolutionCache, profileCacheKey);
  if (cachedProfileDir && stat && stat.isDirectory()) {
    // 命中缓存：子路径仍逐一 lstat 复核（符号链接/junction 立刻可辨），
    // 但跳过昂贵的 realpath 越界判定——它在上一次全量解析时已经成立。
    for (const [label, child] of [
      ['userDataDir', paths.userDataDir],
      ['statePath', paths.statePath],
      ['historyPath', paths.historyPath],
      ['lockDir', paths.lockDir],
      ['controlDir', path.join(paths.profileDir, 'control')],
    ]) assertProfileChildNoSymlink(cachedProfileDir, child, label);
    restrictDirectoryPermissions(cachedProfileDir);
    return { context: { realRoot, realProfiles, lexicalProfiles, realProfileDir: cachedProfileDir }, paths };
  }
  let realProfileDir;
  try {
    realProfileDir = fs.realpathSync(lexicalProfile);
  } catch (error) {
    throw new BrowserError('E_BROWSER_PATH', 'Profile directory cannot be resolved', { profileName });
  }
  if (!isWithin(realProfiles, realProfileDir) || path.dirname(realProfileDir) !== realProfiles) {
    throw new BrowserError('E_BROWSER_PATH', 'Profile directory escapes profiles root', { profileName, path: realProfileDir });
  }
  for (const [label, child] of [
    ['userDataDir', paths.userDataDir],
    ['statePath', paths.statePath],
    ['historyPath', paths.historyPath],
    ['lockDir', paths.lockDir],
    ['controlDir', path.join(paths.profileDir, 'control')],
  ]) assertProfileChild(realProfileDir, child, label);
  restrictDirectoryPermissions(realProfileDir);
  cacheSet(profileResolutionCache, profileCacheKey, realProfileDir);
  return { context: { realRoot, realProfiles, lexicalProfiles, realProfileDir }, paths };
}

export function writePrivateFileAtomic(file, data) {
  const absolute = path.resolve(String(file));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  const temporary = `${absolute}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, data);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    try { fs.chmodSync(temporary, 0o600); } catch { /* best effort on Windows */ }
    fs.renameSync(temporary, absolute);
    try { fs.chmodSync(absolute, 0o600); } catch { /* best effort on Windows */ }
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* ignore */ }
    }
    try { fs.rmSync(temporary, { force: true }); } catch { /* ignore */ }
  }
}

export function writePrivateJsonAtomic(file, value) {
  writePrivateFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJsonIfExists(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function metadataPath(paths) {
  return path.join(paths.profileDir, 'profile.json');
}

export function updateProfileMetadata(paths, patch) {
  const current = readJsonIfExists(metadataPath(paths)) ?? { version: 1, profileName: paths.profileName, createdAt: new Date().toISOString() };
  const next = { ...current, ...patch, version: BROWSER_STATE_VERSION, profileName: paths.profileName, updatedAt: new Date().toISOString() };
  writePrivateJsonAtomic(metadataPath(paths), next);
  return next;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function readLockOwner(lockDir) {
  try {
    const owner = readJsonIfExists(path.join(lockDir, 'owner.json'));
    return owner && typeof owner === 'object' ? owner : null;
  } catch {
    return null;
  }
}

export function profileLockActive(lockDir) {
  if (!statIfExists(lockDir)) return false;
  const owner = readLockOwner(lockDir);
  if (!owner || typeof owner.token !== 'string' || !owner.token) return false;
  if (!isProcessAlive(owner.pid)) return false;
  const heartbeat = Date.parse(owner.heartbeatAt ?? owner.startedAt ?? '');
  return Number.isFinite(heartbeat) && Date.now() - heartbeat <= PROFILE_LOCK_STALE_MS;
}

export function touchProfileLock(lockDir, sessionId) {
  const owner = readLockOwner(lockDir);
  if (!owner || owner.sessionId !== sessionId || typeof owner.token !== 'string') return false;
  writePrivateJsonAtomic(path.join(lockDir, 'owner.json'), { ...owner, heartbeatAt: new Date().toISOString() });
  return true;
}

function countHistoryEntries(historyPath) {
  let text;
  try {
    text = fs.readFileSync(historyPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object') count++;
    } catch {
      // Corrupt lines are counted by readBrowserHistory and ignored here.
    }
  }
  return count;
}

async function summarizeProfile(root, profileName) {
  const { context, paths } = safeBrowserProfile(root, profileName);
  if (!context) return null;
  const metadata = readJsonIfExists(metadataPath(paths)) ?? {};
  const state = readJsonIfExists(paths.statePath);
  return {
    profileName,
    userDataDir: paths.userDataDir,
    statePath: paths.statePath,
    historyPath: paths.historyPath,
    hasProfile: true,
    hasState: Boolean(state),
    lastOpenedAt: metadata.lastOpenedAt ?? null,
    lastSavedAt: state?.savedAt ?? metadata.lastSavedAt ?? null,
    historyEntries: countHistoryEntries(paths.historyPath),
    active: profileLockActive(paths.lockDir),
  };
}

export async function createBrowserProfile({ root, profileName, headless = true } = {}) {
  const { context, paths } = safeBrowserProfile(root, profileName, { create: true });
  if (!context) throw new BrowserError('E_BROWSER_PATH', 'Profile directory could not be created');
  fs.mkdirSync(paths.userDataDir, { mode: 0o700 });
  restrictProfilePermissions(context.realProfileDir);
  const existing = readJsonIfExists(metadataPath(paths));
  if (!existing) {
    writePrivateJsonAtomic(metadataPath(paths), {
      version: BROWSER_STATE_VERSION,
      profileName,
      headless: Boolean(headless),
      createdAt: new Date().toISOString(),
      lastOpenedAt: null,
      lastSavedAt: null,
    });
  }
  return summarizeProfile(paths.root, profileName);
}

export async function listBrowserProfiles({ root } = {}) {
  const resolvedRoot = resolveBrowserRoot(root == null ? process.cwd() : root);
  // 历史是入队落盘的：列之前先刷一次，否则「历史条数」会比真实少几条。
  // 用动态 import 避免 profile ↔ history 的静态循环依赖。
  try {
    const { flushBrowserHistoryForRoot } = await import('./history.mjs');
    await flushBrowserHistoryForRoot(resolvedRoot);
  } catch {
    // 刷历史失败不该挡住「列 Profile」。
  }
  const { realProfiles } = resolveProfilesDir(resolvedRoot);
  if (!realProfiles) return { ok: true, profiles: [] };
  const names = fs.readdirSync(realProfiles, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && PROFILE_NAME_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const profiles = [];
  for (const name of names) {
    try {
      const summary = await summarizeProfile(resolvedRoot, name);
      if (summary) profiles.push(summary);
    } catch (error) {
      if (error instanceof BrowserError && error.code === 'E_BROWSER_PATH') continue;
      throw error;
    }
  }
  return { ok: true, profiles };
}

export async function deleteBrowserProfile({ root, profileName, apply = false } = {}) {
  const { context, paths } = safeBrowserProfile(root, profileName);
  if (!context) return { ok: true, profileName, deleted: false, dryRun: !apply };
  if (profileLockActive(paths.lockDir)) {
    throw new BrowserError('E_BROWSER_PROFILE_ACTIVE', 'Cannot delete an active browser profile', { profileName });
  }
  if (!apply) return { ok: true, profileName, deleted: false, dryRun: true };
  fs.rmSync(context.realProfileDir, { recursive: true, force: true });
  // Chrome 的 user-data-dir 可能放在本地快盘缓存里，删 profile 时一并清掉，
  // 否则登录态会留在缓存盘上。
  const cachedUserDataDir = browserUserDataDir(paths);
  if (cachedUserDataDir !== paths.userDataDir) {
    fs.rmSync(path.dirname(cachedUserDataDir), { recursive: true, force: true });
  }
  return { ok: true, profileName, deleted: true, dryRun: false };
}
