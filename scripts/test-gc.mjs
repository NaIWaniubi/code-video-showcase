#!/usr/bin/env node
/**
 * test-gc.mjs — G6-4 缓存回收的回归。用 tmp 假缓存目录，绝不动真 out/。
 * 钉死：只删 .cache 下的 mp4+json 对；非 .cache 目录被护栏拒；stray 文件不碰；
 * --keep/--older-than 语义；无策略时只 dry-run。零依赖。退出码 0/1。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const GC = path.join(ROOT, 'scripts/gc.mjs');
let passed = 0, failed = 0;
const test = (n, fn) => { try { fn(); passed++; console.log('✓ ' + n); } catch (e) { failed++; console.error('✗ ' + n + '\n  ' + (e.message || e)); process.exitCode = 1; } };

function mkCache(entries) {
  // entries: [{base, ageDays}] → 造 <tmp>/.cache/<base>.mp4 + .json，按 age 设 mtime
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-gc-'));
  const cache = path.join(dir, '.cache');
  fs.mkdirSync(cache, { recursive: true });
  for (const { base, ageDays } of entries) {
    const mp4 = path.join(cache, base + '.mp4');
    fs.writeFileSync(mp4, 'x'.repeat(1000 + base.length));
    fs.writeFileSync(path.join(cache, base + '.json'), JSON.stringify({ base }));
    const when = Date.now() - (ageDays || 0) * 86400000;
    fs.utimesSync(mp4, new Date(when), new Date(when));
    fs.utimesSync(path.join(cache, base + '.json'), new Date(when), new Date(when));
  }
  return { dir, cache };
}
function run(args) {
  return spawnSync(process.execPath, [GC, ...args], { encoding: 'utf8', cwd: ROOT });
}
function readJson(r) { return JSON.parse(r.stdout.trim()); }

test('护栏：目标 basename 非 .cache 时拒绝（exit 2），不删任何文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-gc-deliv-'));
  fs.writeFileSync(path.join(dir, 'master.mp4'), 'master-bytes');
  const r = run(['--cache', dir, '--keep', '0', '--json']);
  assert.equal(r.status, 2, 'non-.cache dir must be refused');
  assert.ok(fs.existsSync(path.join(dir, 'master.mp4')), 'deliverable must survive the guard');
  assert.match(readJson(r).error, /\.cache/);
});

test('--keep 0 清空 .cache 的 mp4+json 对（护栏内目录）', () => {
  const { cache } = mkCache([{ base: 'aaaa' }, { base: 'bbbb' }, { base: 'cccc' }]);
  const before = fs.readdirSync(cache).length;
  assert.equal(before, 6, '3 entries = 6 files');
  const r = run(['--cache', cache, '--keep', '0', '--json']);
  assert.equal(r.status, 0);
  const j = readJson(r);
  assert.equal(j.deletedFiles, 6, `expected 6 files deleted, got ${j.deletedFiles}`);
  assert.equal(fs.readdirSync(cache).length, 0, 'cache should be empty');
});

test('--keep 2 只保留最新 2 个，删较旧 1 个', () => {
  const { cache } = mkCache([{ base: 'new1', ageDays: 0 }, { base: 'new2', ageDays: 0 }, { base: 'old', ageDays: 30 }]);
  const r = run(['--cache', cache, '--keep', '2', '--json']);
  const j = readJson(r);
  assert.equal(j.toDelete, 1);
  assert.ok(fs.existsSync(path.join(cache, 'new1.mp4')) && fs.existsSync(path.join(cache, 'new2.mp4')), 'newest kept');
  assert.ok(!fs.existsSync(path.join(cache, 'old.mp4')), 'oldest deleted');
  assert.ok(!fs.existsSync(path.join(cache, 'old.json')), 'paired json deleted too');
});

test('--older-than 14 删 30 天前的、留 1 天前的', () => {
  const { cache } = mkCache([{ base: 'fresh', ageDays: 1 }, { base: 'stale', ageDays: 30 }]);
  const r = run(['--cache', cache, '--older-than', '14', '--json']);
  assert.equal(readJson(r).toDelete, 1);
  assert.ok(fs.existsSync(path.join(cache, 'fresh.mp4')) && !fs.existsSync(path.join(cache, 'stale.mp4')));
});

test('无 --keep/--older-than 时只 dry-run，一文件不删', () => {
  const { cache } = mkCache([{ base: 'a' }, { base: 'b' }]);
  const r = run(['--cache', cache, '--json']);
  const j = readJson(r);
  assert.equal(j.dryRun, true, 'must be dry-run when no policy given');
  assert.equal(j.deletedFiles, 0);
  assert.equal(fs.readdirSync(cache).length, 4, 'nothing deleted');
});

test('--dry-run 报告 reclaim 字节但不删', () => {
  const { cache } = mkCache([{ base: 'x' }, { base: 'y' }]);
  const r = run(['--cache', cache, '--keep', '0', '--dry-run', '--json']);
  const j = readJson(r);
  assert.equal(j.dryRun, true);
  assert.ok(j.reclaimBytes > 0, 'reclaim bytes reported');
  assert.ok(fs.existsSync(path.join(cache, 'x.mp4')), 'dry-run deletes nothing');
});

test('stray 文件（非 mp4/json）不动；孤儿 json 计入可回收', () => {
  const { cache } = mkCache([{ base: 'p' }]);
  fs.writeFileSync(path.join(cache, 'README.keep'), 'do not touch');       // stray
  fs.writeFileSync(path.join(cache, 'dangling.json'), '{}');               // 孤儿 json，无配对 mp4
  const r = run(['--cache', cache, '--keep', '0', '--json']);
  const j = readJson(r);
  assert.equal(j.stray, 1);
  assert.ok(fs.existsSync(path.join(cache, 'README.keep')), 'stray untouched');
  assert.ok(!fs.existsSync(path.join(cache, 'dangling.json')), 'orphan json reclaimed');
  assert.ok(!fs.existsSync(path.join(cache, 'p.mp4')));
});

test('knobs 后缀缓存（G2 <hash>.k<fp>.mp4）按 basename 正确配对删除', () => {
  const { cache } = mkCache([{ base: 'hash1.kabc123def' }, { base: 'hash2' }]);
  const r = run(['--cache', cache, '--keep', '1', '--json']);
  assert.equal(readJson(r).toDelete, 1);
  // 两者之一被删，剩一个 mp4+json
  const left = fs.readdirSync(cache).filter((f) => f.endsWith('.mp4'));
  assert.equal(left.length, 1);
});

test('缓存不存在 → exit 2 且不崩', () => {
  const r = run(['--cache', path.join(os.tmpdir(), 'definitely-not-here-' + Date.now(), '.cache')]);
  assert.equal(r.status, 2);
});

/* ── G16：--dir 白名单模式（out/api/j-* 这类可再生**目录**，不在 .cache 名下） ──
 * 真实背景：out/ 15GB 里 7.3GB 是 107 个历史 e2e/api job 目录（out/api/j-<ts>-<hex>），
 * 每个都是整片渲染产物，可全量重生成。旧 gc 只认 basename === '.cache'，一个都删不了，
 * 护栏把「合理回收」也挡住了。修法：显式 --dir <path> 白名单，且被删对象的**名字**
 * 必须匹配已知可再生模式（job 目录 j-<14位时间戳>-<6位hex>、_e2e/_smoke/_scaffold 等
 * 探针残渣前缀）——两道闸都过才动手，否则一律拒绝。
 */
function mkJobs(dirName, jobs) {
  // jobs: [{name, ageDays, bytes}] → <tmp>/<dirName>/<name>/master.mp4
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-gc-dir-'));
  const base = path.join(dir, dirName);
  fs.mkdirSync(base, { recursive: true });
  for (const { name, ageDays, bytes } of jobs) {
    const p = path.join(base, name);
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'master.mp4'), 'y'.repeat(bytes || 1000));
    const when = Date.now() - (ageDays || 0) * 86400000;
    fs.utimesSync(p, new Date(when), new Date(when));
  }
  return { dir, base };
}

test('--dir：名字匹配可再生模式的 job 目录按 --older-than 删除', () => {
  const { base } = mkJobs('api', [
    { name: 'j-20260101120000-aaaaaa', ageDays: 30 },
    { name: 'j-20260102120000-bbbbbb', ageDays: 1 },
  ]);
  const r = run(['--dir', base, '--older-than', '14', '--json']);
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  const j = readJson(r);
  assert.equal(j.toDelete, 1, `expected 1 dir, got ${j.toDelete}`);
  assert.ok(!fs.existsSync(path.join(base, 'j-20260101120000-aaaaaa')), 'stale job deleted');
  assert.ok(fs.existsSync(path.join(base, 'j-20260102120000-bbbbbb')), 'fresh job kept');
});

test('--dir：--keep N 按 mtime 保留最新 N 个 job 目录', () => {
  const { base } = mkJobs('api', [
    { name: 'j-20260301000000-cccccc', ageDays: 0 },
    { name: 'j-20260201000000-dddddd', ageDays: 20 },
    { name: 'j-20260101000000-eeeeee', ageDays: 40 },
  ]);
  const r = run(['--dir', base, '--keep', '1', '--json']);
  assert.equal(readJson(r).toDelete, 2);
  assert.ok(fs.existsSync(path.join(base, 'j-20260301000000-cccccc')));
});

test('--dir：白名单外的名字默认拒删（不是 job 模式就一个字都不删）', () => {
  const { base } = mkJobs('whatever', [
    { name: 'mini-41s', ageDays: 90 },
    { name: 'golden', ageDays: 90 },
    { name: 'demo-360', ageDays: 90 },
  ]);
  const r = run(['--dir', base, '--keep', '0', '--json']);
  // 目录本身可以跑（--dir 是显式授权），但每个条目名字都要过可再生模式匹配；
  // 母带/基线名字不在模式内 → 一个都不删，且报 skipped 计数。
  const j = readJson(r);
  assert.equal(j.toDelete, 0, `must refuse non-regenerable names, deleted ${j.toDelete}`);
  assert.equal(j.skippedNonRegenerable, 3, 'three names rejected');
  for (const n of ['mini-41s', 'golden', 'demo-360']) {
    assert.ok(fs.existsSync(path.join(base, n)), `${n} must survive`);
  }
});

test('--dir：受保护的母带目录名即使显式点名也不删（mini-41s/demo-360/golden）', () => {
  // 即便有人把 --dir 指到一个「看起来像可再生」的父目录，命中保留名也不删。
  const { base } = mkJobs('api', [
    { name: 'j-20260101000000-ffffff', ageDays: 90 },
    { name: 'golden', ageDays: 90 },
  ]);
  const r = run(['--dir', base, '--keep', '0', '--json']);
  const j = readJson(r);
  assert.equal(j.toDelete, 1, 'only the job dir goes');
  assert.ok(fs.existsSync(path.join(base, 'golden')), 'protected name survives even at keep 0');
});

test('--dir 与 --cache 互斥（同一次调用既清缓存又扫目录 = 用法错误 exit 2）', () => {
  const { base } = mkJobs('api', [{ name: 'j-20260101000000-111111', ageDays: 30 }]);
  const r = run(['--dir', base, '--cache', 'out/.cache', '--keep', '0', '--json']);
  assert.equal(r.status, 2, 'ambiguous target must be refused');
  assert.match(readJson(r).error, /mutually exclusive|互斥/i);
});

test('--dir：无 --keep/--older-than 时同样只 dry-run', () => {
  const { base } = mkJobs('api', [{ name: 'j-20260101000000-222222', ageDays: 90 }]);
  const r = run(['--dir', base, '--json']);
  const j = readJson(r);
  assert.equal(j.dryRun, true);
  assert.equal(j.deletedFiles, 0);
  assert.ok(fs.existsSync(path.join(base, 'j-20260101000000-222222')));
});

test('--dir：dry-run 报告 reclaim 字节且目录原样', () => {
  const { base } = mkJobs('api', [{ name: 'j-20260101000000-333333', ageDays: 90, bytes: 5000 }]);
  const r = run(['--dir', base, '--keep', '0', '--dry-run', '--json']);
  const j = readJson(r);
  assert.equal(j.dryRun, true);
  assert.ok(j.reclaimBytes >= 5000, `reclaim ${j.reclaimBytes}`);
  assert.ok(fs.existsSync(path.join(base, 'j-20260101000000-333333')));
});

test('--dir：`^_` 刮擦前缀不放行文档脚手架 out/_ai（ai:init 产物，删了 validate 就没 lane.json）', () => {
  // 真实风险：`_` 前缀是库内刮擦残渣约定（_e2e/_smoke/_scaffold…），但 out/_ai 是
  // README + lane.json + prompts 的**用户可读脚手架**——被 `^_` 一刀切掉后，
  // `node scripts/ai-lane.mjs validate` 会因缺 lane.json 报错，用户以为功能坏了。
  const { base } = mkJobs('out', [
    { name: '_e2e', ageDays: 90 },
    { name: '_ai', ageDays: 90 },
  ]);
  const r = run(['--dir', base, '--keep', '0', '--json']);
  const j = readJson(r);
  assert.ok(fs.existsSync(path.join(base, '_e2e')) === false, '_e2e is scratch → reclaimed');
  assert.ok(fs.existsSync(path.join(base, '_ai')), 'out/_ai scaffold must survive (protected)');
  assert.equal(j.skippedProtected >= 1, true, 'protected counter must name it');
});

test('--dir：拒绝仓库根与 assets/（证据目录不是再生缓存）', () => {
  const rootRun = run(['--dir', '.', '--keep', '0', '--json']);
  assert.equal(rootRun.status, 2, 'repo root must be refused');
  assert.match(readJson(rootRun).error, /repo root/i);
  const assetsRun = run(['--dir', 'assets', '--keep', '0', '--json']);
  assert.equal(assetsRun.status, 2, 'assets/ must be refused');
  assert.match(readJson(assetsRun).error, /assets/i);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
