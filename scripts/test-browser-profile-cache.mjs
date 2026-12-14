#!/usr/bin/env node
/**
 * test-browser-profile-cache.mjs — 快盘缓存：标记、回收、盘速探测（纯 Node）。
 *
 * 为什么需要：缓存桶名是哈希，没有标记就无法判断主人是谁；没有回收，
 * 跑一轮测试就会留下几十个桶（本机实测 43 个 / 230MB）。这里锁住三件事：
 *   1. 打开会话时写标记（root + profileName）；
 *   2. 项目/Profile 已删或长期未用的桶可回收，正在用的绝不回收；
 *   3. 盘速探测给出分级与可执行建议，且探测不留下垃圾。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
let passed = 0;
let failed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const api = () => import('../lib/browser/index.mjs');
const cacheApi = () => import('../lib/browser/profile-cache.mjs');

function tempRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cvs-cache-${label}-`));
}

test('打开会话时写缓存标记（root + profileName + 时间）', async () => {
  const { openBrowserSession, closeBrowserSession, browserPaths } = await api();
  const { readProfileCacheMarker } = await import('../lib/browser/profile.mjs');
  const cache = tempRoot('marker');
  const previous = process.env.CVS_BROWSER_PROFILE_CACHE;
  process.env.CVS_BROWSER_PROFILE_CACHE = cache;
  const root = tempRoot('project');
  const adapter = async () => ({
    adapter: {
      async navigate() { return { url: 'about:blank' }; },
      async click() {}, async type() {}, async extract() { return {}; }, async screenshot() { return {}; },
      async wait() {}, async back() {}, async forward() {}, async close() {},
    },
  });
  try {
    const session = await openBrowserSession({ root, profileName: 'marker', adapter });
    try {
      const userDataDir = session.userDataDir;
      const bucketDir = path.dirname(userDataDir);
      const marker = readProfileCacheMarker(bucketDir);
      assert.ok(marker, '缓存桶必须有标记');
      assert.equal(marker.root, fs.realpathSync(root));
      assert.equal(marker.profileName, 'marker');
      assert.ok(marker.updatedAt && Number.isFinite(Date.parse(marker.updatedAt)));
      assert.equal(path.dirname(path.dirname(userDataDir)), fs.realpathSync(cache));
    } finally {
      await closeBrowserSession({ root, sessionId: session.sessionId });
    }
  } finally {
    if (previous === undefined) delete process.env.CVS_BROWSER_PROFILE_CACHE;
    else process.env.CVS_BROWSER_PROFILE_CACHE = previous;
    fs.rmSync(cache, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('GC：项目已删 / Profile 已删 / 长期未用可回收，在用桶不回收', async () => {
  const { gcProfileCache } = await cacheApi();
  const cache = tempRoot('gc');
  const liveRoot = tempRoot('live');
  const goneRoot = path.join(tempRoot('gone'), 'project');
  try {
    fs.mkdirSync(path.join(liveRoot, '.cvs', 'browser', 'profiles', 'default'), { recursive: true });
    fs.mkdirSync(path.join(goneRoot, '.cvs', 'browser', 'profiles', 'default'), { recursive: true });

    const makeBucket = (name, marker) => {
      const dir = path.join(cache, name);
      fs.mkdirSync(path.join(dir, 'chrome'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'chrome', 'Cache'), 'x'.repeat(1024));
      fs.writeFileSync(path.join(dir, 'bucket.json'), JSON.stringify(marker));
      return dir;
    };
    const live = makeBucket('live000000000000', { version: 1, root: fs.realpathSync(liveRoot), profileName: 'default', updatedAt: new Date().toISOString() });
    const profileGone = makeBucket('profilegone0000', { version: 1, root: fs.realpathSync(liveRoot), profileName: 'removed', updatedAt: new Date().toISOString() });
    const projectGone = makeBucket('projectgone0000', { version: 1, root: goneRoot, profileName: 'default', updatedAt: new Date().toISOString() });
    const stale = makeBucket('stale00000000000', { version: 1, root: fs.realpathSync(liveRoot), profileName: 'default', updatedAt: new Date(Date.now() - 40 * 86_400_000).toISOString() });
    fs.rmSync(goneRoot, { recursive: true, force: true });

    const dry = await gcProfileCache({ cacheDir: cache, staleDays: 14 });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.reclaimable, 3, JSON.stringify(dry.buckets));
    const reasons = Object.fromEntries(dry.buckets.map((item) => [item.bucket, item.reason]));
    assert.equal(reasons.live000000000000, 'in-use');
    assert.equal(reasons.profilegone0000, 'profile-missing');
    assert.equal(reasons.projectgone0000, 'project-missing');
    assert.equal(reasons.stale00000000000, 'stale');
    // dry-run 不得删任何东西
    for (const dir of [live, profileGone, projectGone, stale]) assert.equal(fs.existsSync(dir), true);

    const applied = await gcProfileCache({ cacheDir: cache, staleDays: 14, apply: true });
    assert.equal(applied.removed, 3);
    assert.equal(fs.existsSync(live), true, '在用的桶必须保留');
    assert.equal(fs.existsSync(profileGone), false);
    assert.equal(fs.existsSync(projectGone), false);
    assert.equal(fs.existsSync(stale), false);
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
    fs.rmSync(liveRoot, { recursive: true, force: true });
  }
});

test('GC 默认不碰无标记的新桶（旧版本缓存不能误删）', async () => {
  const { gcProfileCache } = await cacheApi();
  const cache = tempRoot('gc-unmarked');
  try {
    const recent = path.join(cache, 'unmarkedrecent00');
    fs.mkdirSync(path.join(recent, 'chrome'), { recursive: true });
    fs.writeFileSync(path.join(recent, 'chrome', 'Cache'), 'x');
    const result = await gcProfileCache({ cacheDir: cache, staleDays: 14, apply: true });
    assert.equal(result.removed, 0, JSON.stringify(result.buckets));
    assert.equal(fs.existsSync(recent), true);
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

test('盘速探测：分级明确、给出可执行建议、不留垃圾', async () => {
  const { probeProfileDisk } = await cacheApi();
  const root = tempRoot('probe');
  try {
    const probe = await probeProfileDisk({ root, samples: 2 });
    assert.ok(['fast', 'moderate', 'slow', 'unknown'].includes(probe.level), probe.level);
    assert.ok(Number.isFinite(probe.appendMs), JSON.stringify(probe));
    assert.ok(Number.isFinite(probe.mkdirMs), JSON.stringify(probe));
    if (probe.level === 'slow') {
      assert.match(String(probe.advice), /CVS_BROWSER_PROFILE_CACHE/, '慢盘必须给出缓存建议');
    }
    assert.equal(fs.existsSync(path.join(root, '.cvs', 'browser', 'probe')), false, '探测目录必须清理');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('profile cache CLI：查看 / 设置 / 回收 三个动作都可用', async () => {
  const { spawnSync } = await import('node:child_process');
  const root = tempRoot('cli');
  const cache = tempRoot('cli-cache');
  try {
    const run = (args, env = {}) => {
      const result = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cvs-browser.mjs'), ...args, '--root', root], {
        encoding: 'utf8',
        env: { ...process.env, CVS_BROWSER_PROFILE_CACHE: '', ...env },
      });
      assert.equal(result.status, 0, `cvs-browser ${args.join(' ')} failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim());
    };
    const describe = run(['profile', 'cache']);
    assert.equal(describe.ok, true);
    assert.equal(describe.cacheRoot, null);

    const setDry = run(['profile', 'cache', '--cache', cache]);
    assert.equal(setDry.dryRun, true);
    const setApplied = run(['profile', 'cache', '--cache', cache, '--apply']);
    assert.equal(setApplied.dryRun, false);
    assert.equal(fs.existsSync(setApplied.file), true);

    const withEnv = run(['profile', 'cache'], { CVS_BROWSER_PROFILE_CACHE: cache });
    assert.equal(withEnv.cacheRoot, fs.realpathSync(cache));

    const gc = run(['profile', 'cache', '--gc'], { CVS_BROWSER_PROFILE_CACHE: cache });
    assert.equal(gc.dryRun, true);
    assert.equal(typeof gc.reclaimable, 'number');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

for (const [name, fn] of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}\n      ${error?.stack || error}`);
  }
}
console.log(`\nRan ${tests.length} tests\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
