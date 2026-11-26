#!/usr/bin/env node
/**
 * test-cache-identity.mjs — cache keys and cache hits must describe bytes.
 *
 * Regression wave 2026-11-25: renderArgs/font bytes/ffmpeg executable/cache
 * metadata used to be outside the identity, so a warm build could silently
 * return a different video under the same key.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { segmentHash, pageContentHash } from '../templates/plan.mjs';
import { knobsCacheSuffix } from '../templates/render-segment.mjs';
import { fontSetIdentity, writeFontLock, clearFontIdentityCache } from '../scripts/lib/font-identity.mjs';
import { readCacheEntry, writeCacheEntry, sha256File } from '../templates/cache-entry.mjs';
import { writeJsonAtomic } from '../scripts/lib/atomic.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-cache-id-'));
const rm = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } };

test('segmentHash：--vars 改变像素输入，哈希必变', () => {
  const s = { id: 'x', kind: 'style', page: 'templates/recipe-flat.html', startFrame: 0, frames: 30, t0: 0, speed: 1, motion: '', renderArgs: ['--vars', '{"seed":1}'] };
  const m = { fps: 30, width: 1920, height: 1080, bpm: 120, theme: 'coral-noir' };
  const a = segmentHash(s, m, {}, {});
  const b = segmentHash({ ...s, renderArgs: ['--vars', '{"seed":2}'] }, m, {}, {});
  assert.notEqual(a, b);
});

test('knobsCacheSuffix：默认 raw 与显式 raw 同键，png 必隔离', () => {
  assert.equal(knobsCacheSuffix({}), '');
  assert.equal(knobsCacheSuffix({ format: 'raw' }), '');
  assert.notEqual(knobsCacheSuffix({ format: 'png' }), '');
  assert.notEqual(knobsCacheSuffix({ capture: 'cdp' }), '');
});

test('pageContentHash：二进制按原始字节哈希，非法 UTF-8 不再碰撞', () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'page.html'), '<img src="./asset.bin">');
    fs.writeFileSync(path.join(d, 'asset.bin'), Buffer.from([0x80]));
    const a = pageContentHash(d, 'page.html');
    fs.writeFileSync(path.join(d, 'asset.bin'), Buffer.from([0x81]));
    const b = pageContentHash(d, 'page.html');
    assert.notEqual(a, b);
  } finally { rm(d); }
});

test('fontSetIdentity：同路径同长度替换 woff2 必失配并改哈希', () => {
  const d = tmp();
  try {
    fs.mkdirSync(path.join(d, 'shared', 'fonts'), { recursive: true });
    fs.writeFileSync(path.join(d, 'shared', 'fonts', 'a.woff2'), Buffer.from([1, 2, 3, 4]));
    fs.writeFileSync(path.join(d, 'shared', 'fonts.css'), '/* index */');
    writeFontLock(d);
    clearFontIdentityCache();
    const a = fontSetIdentity(d);
    assert.equal(a.ok, true);
    fs.writeFileSync(path.join(d, 'shared', 'fonts', 'a.woff2'), Buffer.from([1, 2, 3, 5]));
    clearFontIdentityCache();
    const b = fontSetIdentity(d);
    assert.equal(b.ok, false);
    assert.notEqual(a.hash, b.hash);
  } finally { rm(d); clearFontIdentityCache(); }
});

test('cache entry：真 MP4 四项校验（hash/knobs/sha/geometry）', () => {
  const d = tmp();
  try {
    const mp4 = path.join(d, 'seg.mp4');
    const r = spawnSync(process.env.FFMPEG_EXE || 'ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=30:duration=0.2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '1', mp4,
    ], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr || r.stdout || 'ffmpeg failed');
    const cache = path.join(d, '.cache');
    const expected = { hash: 'abc123', knobs: 'default', frames: 6, width: 32, height: 32, fps: 30 };
    const written = writeCacheEntry(cache, 'abc123', mp4, expected);
    assert.equal(written.sha256, sha256File(mp4));
    const hit = readCacheEntry(cache, 'abc123', expected);
    assert.ok(hit, 'valid entry must hit');
    assert.equal(readCacheEntry(cache, 'abc123', { ...expected, hash: 'other' }), null, 'wrong plan hash must miss');
    assert.equal(readCacheEntry(cache, 'abc123', { ...expected, knobs: '.deadbeef' }), null, 'wrong knobs must miss');
    assert.equal(readCacheEntry(cache, 'abc123', { ...expected, width: 64 }), null, 'wrong width must miss');
    const metaPath = path.join(cache, 'abc123.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    meta.sha256 = '0'.repeat(64);
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    assert.equal(readCacheEntry(cache, 'abc123', expected), null, 'MP4 digest mismatch must miss');
  } finally { rm(d); }
});

test('原子写：连续替换 JSON 不残留 tmp，读到的总是完整对象', () => {
  const d = tmp();
  try {
    const p = path.join(d, 'nested', 'manifest.json');
    for (let i = 0; i < 20; i++) writeJsonAtomic(p, { i, ok: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(p, 'utf8')), { i: 19, ok: true });
    assert.deepEqual(fs.readdirSync(path.dirname(p)), ['manifest.json']);
  } finally { rm(d); }
});

test('pageContentHash：菱形依赖顺序无关（plan 缓存值必须等于渲染期重算值）', () => {
  const d = tmp();
  try {
    fs.mkdirSync(path.join(d, 'templates'), { recursive: true });
    fs.writeFileSync(path.join(d, 'templates', 'leaf.js'), 'export const x = 1;');
    fs.writeFileSync(path.join(d, 'templates', 'a.js'), 'import "./leaf.js";');
    fs.writeFileSync(path.join(d, 'templates', 'b.js'), 'import "./leaf.js";');
    fs.writeFileSync(path.join(d, 'templates', 'p1.html'), '<script type="module" src="./a.js"></script><script type="module" src="./b.js"></script>');
    fs.writeFileSync(path.join(d, 'templates', 'p2.html'), '<script type="module" src="./b.js"></script><script type="module" src="./a.js"></script>');
    const cache = new Map();
    const shared = pageContentHash(d, 'templates/leaf.js');
    const withCache = pageContentHash(d, 'templates/p1.html', new Set(), 0, null, cache);
    const fresh = pageContentHash(d, 'templates/p1.html');
    assert.equal(withCache, fresh, '页缓存不得改变哈希值');
    assert.equal(shared, pageContentHash(d, 'templates/leaf.js', new Set(), 0, null, cache));
    assert.equal(pageContentHash(d, 'templates/p2.html'), pageContentHash(d, 'templates/p2.html', new Set(), 0, null, cache));
  } finally { rm(d); }
});

test('CONTRACT_VERSION 跨文件一致，且进入段哈希（契约变了缓存必失效）', () => {
  const commonSrc = fs.readFileSync(path.join(ROOT, 'templates/common.js'), 'utf8');
  const specSrc = fs.readFileSync(path.join(ROOT, 'templates/spec.mjs'), 'utf8');
  const planSrc = fs.readFileSync(path.join(ROOT, 'templates/plan.mjs'), 'utf8');
  const c = /export const CONTRACT_VERSION\s*=\s*(\d+)/.exec(commonSrc);
  const s = /export const CONTRACT_VERSION\s*=\s*(\d+)/.exec(specSrc);
  assert.ok(c, 'common.js 必须导出 CONTRACT_VERSION');
  assert.ok(s, 'spec.mjs 必须导出 CONTRACT_VERSION');
  assert.equal(Number(c[1]), Number(s[1]), 'common.js 与 spec.mjs 的 CONTRACT_VERSION 必须同值');
  assert.match(planSrc, /contract:\s*CONTRACT_VERSION/, 'segmentHash payload 必须包含 contract 版本（否则改契约不会失效缓存）');
});

console.log(`\n${passed} checks passed`);
