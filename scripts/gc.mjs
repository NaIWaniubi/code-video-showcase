#!/usr/bin/env node
/**
 * gc.mjs — 可再生产物的回收（G6-4 段缓存 + G16 目录白名单）。
 *
 * 渲染段缓存（`<outDir>/.cache/<hash>[.knobs].mp4` + 同名 `.json`）是**可再生**的：
 * 删了下次构建重渲即可。但它只增不减——审计实测单仓 out/ 涨到 21GB、E 盘仅剩 16GB，
 * 长跑用户会把盘撑爆（ROADMAP 风险表 worktree×N 磁盘条的同族）。本命令按「最近 N 个
 * / 超过 M 天」回收，只删 .cache 目录里的 .mp4+.json 对，**绝不碰**成片与非 .cache 内容。
 *
 *   node scripts/gc.mjs                          # 回收 out/.cache，只报告（不删）；需 --keep/--older-than 触发删除
 *   node scripts/gc.mjs --cache out/.cache --keep 200
 *   node scripts/gc.mjs --cache out/.cache --older-than 14
 *   node scripts/gc.mjs --dry-run --json         # 只算将释放多少字节，不删
 *
 * 目录白名单模式（G16，2026-11-26 实测）：out/ 15GB 里 7.3GB 是 107 个历史 api/e2e job
 * 目录（`out/api/j-<14位时间戳>-<6位hex>/`，每个都是一整片可全量重渲的产物）。旧护栏
 * 只认 basename === '.cache'，把这些一个不落地挡住了——护栏防住了误删，也挡住了合理回收。
 * 于是新增**显式**白名单：
 *
 *   node scripts/gc.mjs --dir out/api --older-than 7 --json   # 删 7 天前的 job 目录
 *   node scripts/gc.mjs --dir out --keep 0 --dry-run          # 先看账
 *
 * 两道闸串联，任一不过即跳过（一个字节都不删）：
 *   ① 目标路径必须显式传 `--dir`（没有默认值，永不隐式开启）；
 *   ② 每个**条目名**必须匹配已知可再生模式（见 REGENERABLE），且不得命中 PROTECTED。
 * 母带与基线（`mini-41s` / `demo-360` / `golden`）在任何策略下都不删，即使 `--keep 0`。
 *
 * 安全闸（缓存模式）：目标目录 basename 必须是 `.cache`，否则拒绝（防把 `--cache out`
 * 误指向成片目录）。`--dir` 与 `--cache` 互斥。
 * 退出码：0 正常 · 2 用法/路径非法。零依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) continue;
  const key = a.slice(2);
  const next = process.argv[i + 1];
  if (!next || next.startsWith('--')) args[key] = true;
  else { args[key] = next; i++; }
}

const HELP = `Usage: node scripts/gc.mjs [--cache <dir> | --dir <path>] [--keep <N>] [--older-than <days>] [--dry-run] [--allow-any-dir] [--json]
  --cache <dir>        segment cache directory to prune (default out/.cache; basename must be ".cache")
  --dir <path>         directory-whitelist mode: prune regenerable ENTRY dirs inside <path>
                       (job dirs j-<ts>-<hex>, "_"-prefixed scratch, e2e*/perf*/apitest/smoke*).
                       Names not on the regenerable list are skipped; mini-41s/demo-360/golden
                       are never deleted. Mutually exclusive with --cache.
  --keep <N>           keep the N newest entries by mtime; delete older ones (0 = clear all)
  --older-than <days>  delete entries whose mtime is older than <days> days
  --dry-run            report what would be reclaimed; delete nothing
  --allow-any-dir      bypass the ".cache basename" safety guard (cache mode only)
  --json               machine-readable report
If neither --keep nor --older-than is given, --dry-run is implied (report only).`;

if (args.help) { console.log(HELP); process.exit(0); }

const json = !!args.json;
const dryRun = !!args['dry-run'];
const keepArg = args.keep;
const olderArg = args['older-than'];
const hasPolicy = keepArg !== undefined || olderArg !== undefined;
// 无任何回收策略时只报告，不动手（防「跑一下就清空缓存」）。
if (!hasPolicy && !dryRun) { args['dry-run'] = true; }
const effectiveDry = dryRun || !hasPolicy;

function die(msg, code = 2) {
  if (json) console.log(JSON.stringify({ ok: false, error: msg }));
  else console.error('[gc] ' + msg);
  process.exit(code);
}

// 策略解析（缓存与目录两种模式共用，先算好再决定目标，避免半途 die 后状态不明）
let keep = null, olderDays = null;
if (keepArg !== undefined) {
  keep = Math.max(0, Number(keepArg));
  if (!Number.isFinite(keep)) die(`--keep must be a number, got ${keepArg}`);
}
if (olderArg !== undefined) {
  olderDays = Number(olderArg);
  if (!Number.isFinite(olderDays) || olderDays < 0) die(`--older-than must be a non-negative number, got ${olderArg}`);
}
const now = Date.now();
const isDoomed = (e, rank) => {
  // rank = 0-based position in the newest→oldest ordering (keep 只看可再生候选)
  if (keep !== null && rank >= keep) return true;
  if (olderDays !== null && e.mtimeMs < now - olderDays * 86400000) return true;
  return false;
};

/* ── 目录白名单模式的命名闸 ────────────────────────────────────────────────
 * 只放「删了能原样再生成」的目录名。前缀约定：`_` = 手工调试残渣；j-<ts>-<hex> = job。
 * 新增模式必须同时在 test-gc.mjs 里补一条「保留名不删」的用例，否则闸会悄悄放宽。
 */
const REGENERABLE = [
  /^j-\d{14}-[0-9a-f]{6}$/,        // api/e2e job 目录
  /^_/,                             // _e2e / _smoke / _scaffold / _audit-stills / _probe*.log …
  /^e2e(-.*)?$/,                    // e2e / e2e-3s / e2e-v24 / e2e-final
  /^transition-e2e$/,
  /^apitest$/,
  /^perf(-.*)?$/,                   // perf / perf-quick / perf2 (见下一条)
  /^perf\d+$/,
  /^bench-(batch|one)$/,
  /^hangrepro$/,
  /^smoke\d*$/,
  /\.(log|err|tmp)$/i,              // out/ 顶层的散落日志
];
// 母带 / 位级基线 / 版本快照 / 用户可读脚手架：任何策略下都不删（--keep 0 也不）。
// `_ai` 特别收录——它虽以 `_` 开头（刮擦残渣约定），实际是 `npm run ai:init` 写出的
// README+lane.json+prompts 脚手架，删掉后 `ai-lane.mjs validate` 会因缺 lane.json 报错。
// 同名风险：任何「文档/样例」性质的 `_` 目录都要往这里加，别靠前缀猜。
const PROTECTED = new Set([
  'mini-41s', 'demo-360', 'golden', 'versions', '.cache', 'audio', 'qa', 'recipes', 'style-pages',
  '_ai',
]);
const isRegenerable = (name) => REGENERABLE.some((re) => re.test(name));
const isProtected = (name) => PROTECTED.has(name) || name.startsWith('.');

function dirSize(p) {
  let total = 0;
  let st;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (!st.isDirectory()) return st.size;
  let names;
  try { names = fs.readdirSync(p); } catch { return 0; }
  for (const n of names) total += dirSize(path.join(p, n));
  return total;
}

/* ── 模式选择 ───────────────────────────────────────────────────────────── */
const dirMode = args.dir !== undefined;
if (dirMode && args.cache !== undefined) {
  die('--dir and --cache are mutually exclusive (互斥：一次只清一个目标)');
}

if (dirMode) {
  /* ── 目录白名单模式 ── */
  const dirArg = String(args.dir);
  const dirAbs = path.resolve(ROOT, dirArg);
  if (!fs.existsSync(dirAbs)) die(`dir not found: ${dirArg}`);
  let dst;
  try { dst = fs.statSync(dirAbs); } catch (e) { die(`cannot stat ${dirArg}: ${e.message}`); }
  if (!dst.isDirectory()) die(`--dir must be a directory, got ${dirArg}`);
  // 目标本身不能是仓库根或证据目录（--dir . 会把 assets 一起纳入扫描）
  if (dirAbs === ROOT) die('refusing to prune the repo root: pass a specific scratch dir (e.g. out/api)');
  const assetsAbs = path.join(ROOT, 'assets');
  if (dirAbs === assetsAbs || dirAbs.startsWith(assetsAbs + path.sep)) {
    die('refusing to prune assets/ (shipped evidence, not regenerable)');
  }

  const names = fs.readdirSync(dirAbs);
  const all = [];
  let skippedNonRegenerable = 0, skippedProtected = 0;
  for (const name of names) {
    const p = path.join(dirAbs, name);
    let size = 0, mtimeMs = 0, isDir = false;
    try { const s = fs.lstatSync(p); mtimeMs = s.mtimeMs; isDir = s.isDirectory(); } catch { continue; }
    if (isProtected(name)) { skippedProtected++; skippedNonRegenerable++; continue; }
    if (!isRegenerable(name)) { skippedNonRegenerable++; continue; }
    size = dirSize(p);
    all.push({ name, path: p, bytes: size, mtimeMs, isDir });
  }
  const candidates = all.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const doomed = candidates.filter((e, i) => isDoomed(e, i));
  const reclaim = doomed.reduce((n, e) => n + e.bytes, 0);
  const totalBytes = all.reduce((n, e) => n + e.bytes, 0);
  let deleted = 0;
  if (!effectiveDry) {
    for (const e of doomed) {
      try { fs.rmSync(e.path, { recursive: true, force: true }); deleted++; } catch { /* ignore */ }
    }
  }
  const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';
  if (json) {
    console.log(JSON.stringify({
      ok: true, dir: dirArg, mode: 'dir', dryRun: effectiveDry,
      entries: all.length, totalBytes, toDelete: doomed.length,
      reclaimBytes: reclaim, deletedFiles: effectiveDry ? 0 : deleted,
      skippedNonRegenerable, skippedProtected,
    }));
  } else {
    console.log(`[gc] dir ${dirArg}: ${all.length} regenerable entries (${mb(totalBytes)})` +
      `${skippedNonRegenerable ? `, ${skippedNonRegenerable} skipped (not a known-regenerable name)` : ''}`);
    console.log(effectiveDry
      ? `[gc] ${doomed.length ? `would reclaim ${mb(reclaim)} from ${doomed.length} entr${doomed.length === 1 ? 'y' : 'ies'}` : 'nothing to reclaim'}${hasPolicy ? '' : '  (no --keep/--older-than given → dry-run only)'}`
      : `[gc] reclaimed ${mb(reclaim)}: ${doomed.length} entr${doomed.length === 1 ? 'y' : 'ies'} removed`);
    console.log('[gc] protected names are never deleted: mini-41s / demo-360 / golden / versions / .cache / …');
  }
  process.exit(0);
}

/* ── 缓存模式（默认） ────────────────────────────────────────────────────── */
const cacheArg = args.cache === undefined ? 'out/.cache' : String(args.cache);
const cacheAbs = path.resolve(ROOT, cacheArg);

if (!fs.existsSync(cacheAbs)) die(`cache dir not found: ${cacheArg}`);
let st;
try { st = fs.statSync(cacheAbs); } catch (e) { die(`cannot stat ${cacheArg}: ${e.message}`); }
if (!st.isDirectory()) die(`--cache must be a directory, got ${cacheArg}`);
// 护栏：非 .cache 名的目录默认拒绝——误指成片目录会 rm -rf 掉交付物。
if (!args['allow-any-dir'] && path.basename(cacheAbs) !== '.cache') {
  die(`refusing to prune "${cacheArg}": basename is not ".cache" (pass --allow-any-dir if intentional)`);
}

const names = fs.readdirSync(cacheAbs);
// 一个缓存条目 = 一个 .mp4（可再生画面字节）+ 同名 .json（记账）。按 basename 配对。
const entries = [];
for (const name of names) {
  if (!name.endsWith('.mp4')) continue;
  const base = name.slice(0, -'.mp4'.length);
  const mp4 = path.join(cacheAbs, name);
  const meta = path.join(cacheAbs, base + '.json');
  let size = 0, mtimeMs = 0;
  try { const s = fs.statSync(mp4); size = s.size; mtimeMs = s.mtimeMs; } catch { continue; }
  const files = [mp4];
  let metaSize = 0;
  if (fs.existsSync(meta)) {
    try { metaSize = fs.statSync(meta).size; files.push(meta); } catch { /* ignore */ }
  }
  entries.push({ base, mp4: name, size, metaSize, bytes: size + metaSize, mtimeMs, files });
}

// 非 .mp4/.json 的杂项（不该存在于 .cache）只报告不删，避免误伤未知用途文件。
const stray = names.filter((n) => !/\.(mp4|json)$/i.test(n));
// 孤儿 .json（没有配对 .mp4）也计入可回收（记账文件无画面引用即无用）。
const orphans = names.filter((n) => n.endsWith('.json') && !entries.some((e) => e.base === n.slice(0, -'.json'.length)))
  .map((n) => { let b = 0, m = 0; try { const s = fs.statSync(path.join(cacheAbs, n)); b = s.size; m = s.mtimeMs; } catch {} return { base: n.slice(0, -5), bytes: b, mtimeMs: m, files: [path.join(cacheAbs, n)] }; });

const totalEntries = entries.length;
const totalBytes = entries.reduce((n, e) => n + e.bytes, 0) + orphans.reduce((n, e) => n + e.bytes, 0);

// 决定删除集：--keep（按 mtime 保留最新 N 个）与 --older-than（按年龄）取并集删除。
// 合并 entries + orphans 到统一按 mtime 排序的候选（orphan .json 也参与 keep 年龄判定）。
const candidates = [...entries, ...orphans].sort((a, b) => b.mtimeMs - a.mtimeMs); // 新→旧
const doomedArr = candidates.filter((e, i) => isDoomed(e, i));
const reclaim = doomedArr.reduce((n, e) => n + e.bytes, 0);
let deleted = 0;
if (!effectiveDry) {
  for (const e of doomedArr) {
    for (const f of e.files) { try { fs.rmSync(f, { force: true }); deleted++; } catch { /* ignore */ } }
  }
}

const report = {
  ok: true,
  cache: cacheArg,
  dryRun: effectiveDry,
  entries: totalEntries,
  orphanJson: orphans.length,
  totalBytes,
  toDelete: doomedArr.length,
  reclaimBytes: reclaim,
  deletedFiles: effectiveDry ? 0 : deleted,
  stray: stray.length,
};
if (json) {
  console.log(JSON.stringify(report));
} else {
  const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';
  console.log(`[gc] cache ${cacheArg}: ${totalEntries} entries (${mb(totalBytes)})${stray.length ? `, ${stray.length} stray files (left untouched)` : ''}`);
  console.log(effectiveDry
    ? `[gc] ${totalEntries ? `would reclaim ${mb(reclaim)} from ${doomedArr.length} entr${doomedArr.length === 1 ? 'y' : 'ies'}` : 'nothing to reclaim'}${hasPolicy ? '' : '  (no --keep/--older-than given → dry-run only)'}`
    : `[gc] reclaimed ${mb(reclaim)}: ${doomedArr.length} entr${doomedArr.length === 1 ? 'y' : 'ies'}, ${deleted} files deleted`);
  console.log(effectiveDry ? '[gc] (dry-run: nothing deleted)' : '[gc] cache entries are regenerable — next build re-renders missing ones (warm→cold for those segments)');
}
process.exit(0);
