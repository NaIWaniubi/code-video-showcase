/**
 * profile-cache.mjs — Chrome user-data-dir 的本地快盘缓存：查看、设置、清理。
 *
 * 背景见 lib/browser/profile.mjs 的 browserProfileCacheRoot 注释：Chrome 的
 * user-data-dir 在慢盘上启动一次要十几秒，本地盘只要一秒多。这里把「改设置」
 * 和「清理缓存」做成可观测、可幂等的命令，而不是只有环境变量这一个入口。
 */
import fs from 'node:fs';
import path from 'node:path';
import { BrowserError, browserProfileCacheRoot, readProfileCacheMarker } from './profile.mjs';
import { flushBrowserHistoryForRoot } from './history.mjs';

const STALE_DAYS_DEFAULT = 14;

/** 当前生效的缓存根目录（来自环境变量或显式参数）。 */
export function describeProfileCache({ root, cacheDir = null } = {}) {
  const resolvedRoot = path.resolve(root == null ? process.cwd() : String(root));
  const cacheRoot = browserProfileCacheRoot(cacheDir);
  return {
    ok: true,
    root: resolvedRoot,
    cacheRoot,
    fromEnv: cacheRoot ? path.resolve(String(cacheDir ?? process.env.CVS_BROWSER_PROFILE_CACHE ?? '')) === cacheRoot : false,
    profilesDir: path.join(resolvedRoot, '.cvs', 'browser', 'profiles'),
    buckets: cacheRoot ? discoverBuckets(cacheRoot) : [],
    note: cacheRoot
      ? 'Chrome 的 user-data-dir 落在快盘；Profile 身份（锁/登录态/历史）仍在项目里。'
      : '未设置 CVS_BROWSER_PROFILE_CACHE，user-data-dir 留在项目内。',
  };
}

function discoverBuckets(cacheRoot) {
  let buckets = [];
  try {
    buckets = fs.readdirSync(cacheRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const dir = path.join(cacheRoot, entry.name);
        const marker = readProfileCacheMarker(dir);
        return {
          bucket: entry.name,
          dir,
          chromeDir: path.join(dir, 'chrome'),
          bytes: dirSize(dir),
          exists: fs.existsSync(path.join(dir, 'chrome')),
          owner: marker ? { root: marker.root, profileName: marker.profileName, updatedAt: marker.updatedAt } : null,
        };
      });
  } catch {
    return [];
  }
  return buckets.sort((a, b) => b.bytes - a.bytes);
}

/** 桶是否可回收：主人已不存在，或无标记且久未改动。 */
function bucketReclaimable(bucket, { staleDays = STALE_DAYS_DEFAULT, now = Date.now() } = {}) {
  if (bucket.owner) {
    const { root, profileName } = bucket.owner;
    if (typeof root !== 'string' || !root) return { reclaim: true, reason: 'owner-unknown' };
    if (!fs.existsSync(root)) return { reclaim: true, reason: 'project-missing' };
    if (profileName) {
      const profileDir = path.join(root, '.cvs', 'browser', 'profiles', profileName);
      if (!fs.existsSync(profileDir)) return { reclaim: true, reason: 'profile-missing' };
    }
    const stamp = Date.parse(bucket.owner.updatedAt ?? '');
    if (Number.isFinite(stamp) && now - stamp > staleDays * 86_400_000) {
      return { reclaim: true, reason: 'stale' };
    }
    return { reclaim: false, reason: 'in-use' };
  }
  // 无标记（旧版本或标记写失败）：只按时间判断，避免误删正在用的桶。
  let mtime = 0;
  try { mtime = fs.statSync(bucket.chromeDir).mtimeMs; } catch { /* missing */ }
  if (!mtime) return { reclaim: true, reason: 'empty' };
  if (now - mtime > staleDays * 86_400_000) return { reclaim: true, reason: 'unmarked-stale' };
  return { reclaim: false, reason: 'unmarked-recent' };
}

/**
 * 回收缓存桶。默认 dry-run：只报告，不删。
 * 判定规则：项目已删 / Profile 已删 / 超过 staleDays 未用 / 空桶。
 */
export async function gcProfileCache({ root, cacheDir = null, apply = false, staleDays = STALE_DAYS_DEFAULT } = {}) {
  const cacheRoot = browserProfileCacheRoot(cacheDir);
  if (!cacheRoot) throw new BrowserError('E_BROWSER_ACTION', 'profile cache gc requires a cache root (set CVS_BROWSER_PROFILE_CACHE)');
  if (!Number.isFinite(staleDays) || staleDays <= 0) throw new BrowserError('E_BROWSER_ACTION', 'staleDays must be positive');
  const buckets = discoverBuckets(cacheRoot);
  const plan = buckets.map((bucket) => ({ ...bucket, ...bucketReclaimable(bucket, { staleDays }) }));
  const reclaimable = plan.filter((item) => item.reclaim);
  const bytes = reclaimable.reduce((sum, item) => sum + item.bytes, 0);
  if (!apply) {
    return {
      ok: true, dryRun: true, cacheRoot, total: plan.length, reclaimable: reclaimable.length, bytes,
      buckets: plan.map(({ dir, ...rest }) => rest),
    };
  }
  let removed = 0;
  let freed = 0;
  for (const item of reclaimable) {
    try {
      fs.rmSync(item.dir, { recursive: true, force: true });
      removed += 1;
      freed += item.bytes;
    } catch {
      // 正在被 Chrome 占用等情况：跳过，下次再收。
    }
  }
  return {
    ok: true, dryRun: false, cacheRoot, total: plan.length, removed, bytes: freed,
    buckets: plan.filter((item) => !item.reclaim).map(({ dir, ...rest }) => rest),
  };
}

function dirSize(directory) {
  let total = 0;
  const stack = [directory];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) stack.push(full);
      else total += fs.statSync(full).size;
    }
  }
  return total;
}

/**
 * 设置缓存根目录：写一份 profile 缓存配置文件（`.cvs/browser/profile-cache.json`），
 * 进程与 shell 都能从文件读到，环境变量仍是更直接的入口（优先级更高）。
 */
export async function setProfileCache({ root, cacheDir, apply = false } = {}) {
  if (typeof cacheDir !== 'string' || !cacheDir.trim()) {
    throw new BrowserError('E_BROWSER_ACTION', 'profile cache set requires --cache <dir>');
  }
  const resolvedRoot = path.resolve(root == null ? process.cwd() : String(root));
  const cachePath = path.resolve(cacheDir.trim());
  if (!fs.existsSync(cachePath) || !fs.statSync(cachePath).isDirectory()) {
    throw new BrowserError('E_BROWSER_PATH', 'cache directory must exist', { cachePath });
  }
  const file = path.join(resolvedRoot, '.cvs', 'browser', 'profile-cache.json');
  const payload = {
    version: 1,
    cacheRoot: cachePath,
    updatedAt: new Date().toISOString(),
  };
  if (!apply) {
    return { ok: true, dryRun: true, file, cacheRoot: cachePath, bytes: dirSize(cachePath), buckets: discoverBuckets(cachePath).length };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  return { ok: true, dryRun: false, file, cacheRoot: cachePath, bytes: dirSize(cachePath), buckets: discoverBuckets(cachePath).length };
}

/** 清理缓存桶：只删「按项目路径 + Profile 名哈希」分出的桶，不碰别的东西。 */
export async function clearProfileCache({ root, cacheDir = null, apply = false } = {}) {
  const cacheRoot = browserProfileCacheRoot(cacheDir);
  if (!cacheRoot) throw new BrowserError('E_BROWSER_ACTION', 'profile cache clear requires a cache root');
  if (!fs.existsSync(cacheRoot)) return { ok: true, dryRun: apply, cacheRoot, removed: 0, bytes: 0 };
  const buckets = discoverBuckets(cacheRoot);
  if (!apply) return { ok: true, dryRun: true, cacheRoot, removed: 0, bytes: buckets.reduce((sum, item) => sum + item.bytes, 0) };
  let removed = 0;
  let bytes = 0;
  for (const bucket of buckets) {
    fs.rmSync(bucket.dir, { recursive: true, force: true });
    removed += 1;
    bytes += bucket.bytes;
  }
  return { ok: true, dryRun: false, cacheRoot, removed, bytes };
}

export async function browserProfileCacheCommand({ root, cacheDir = null, apply = false, gc = false, staleDays = null } = {}) {
  if (gc) {
    return gcProfileCache({
      root, cacheDir, apply,
      ...(staleDays == null ? {} : { staleDays: Number(staleDays) }),
    });
  }
  if (cacheDir) return setProfileCache({ root, cacheDir, apply });
  return describeProfileCache({ root, cacheDir });
}

/**
 * 慢盘探测：实测项目卷上「小文件追加 + 目录创建」的延迟。
 *
 * 为什么是实测而不是看盘符类型：Chrome 的启动成本由「大量小文件随机写」决定，
 * 而这与本机挂载方式（虚拟盘/同步盘/网络盘）强相关，盘符类型并不可靠。
 * 本机实测同一台机器：本地盘 append ≈0.5ms、项目盘 ≈508ms（差 1000 倍）。
 */
export async function probeProfileDisk({ root, samples = 3 } = {}) {
  const base = path.resolve(root == null ? process.cwd() : String(root));
  const dir = path.join(base, '.cvs', 'browser', 'probe');
  const results = { root: base, samples, appendMs: null, mkdirMs: null, level: 'unknown', advice: null };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'probe.jsonl');
    const appendStart = Date.now();
    for (let i = 0; i < samples; i += 1) fs.appendFileSync(file, `${JSON.stringify({ i, at: Date.now() })}\n`);
    results.appendMs = Math.round(((Date.now() - appendStart) / samples) * 10) / 10;
    const mkdirStart = Date.now();
    for (let i = 0; i < samples; i += 1) fs.mkdirSync(path.join(dir, `d${i}`), { recursive: true });
    results.mkdirMs = Math.round(((Date.now() - mkdirStart) / samples) * 10) / 10;
  } catch (error) {
    results.error = String(error?.code ?? error);
    return results;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  const worst = Math.max(results.appendMs ?? 0, results.mkdirMs ?? 0);
  if (worst >= 100) {
    results.level = 'slow';
    results.advice = '项目卷的小文件写入很慢（Chrome 启动会被拖到十几秒）。建议设置 CVS_BROWSER_PROFILE_CACHE 到本地快盘：cvs browser profile cache --cache <本地目录> --apply';
  } else if (worst >= 20) {
    results.level = 'moderate';
    results.advice = '项目卷写入偏慢，浏览器启动可能变慢；可考虑把 CVS_BROWSER_PROFILE_CACHE 指到本地快盘。';
  } else {
    results.level = 'fast';
  }
  return results;
}
