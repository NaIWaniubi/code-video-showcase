#!/usr/bin/env node
/**
 * test-v7-cli.mjs — v7 新增 CLI 面（make / setup / proof / bench repro / share）纯 Node 回归。
 * 不启浏览器；只用临时目录与既有 demo 产物。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-v7-cli-'));
let passed = 0; let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};
const cvs = (args, opts = {}) => spawnSync(process.execPath, [path.join(ROOT, 'bin/cvs.mjs'), ...args], {
  cwd: ROOT, encoding: 'utf8', timeout: 180000, windowsHide: true, ...opts,
});
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/* ── make ─────────────────────────────────────────────── */

test('make: 同一 brief 两次运行 spec 逐字节一致（确定性）；抖音 → 9:16', () => {
  const a = path.join(tmp, 'make-a.json');
  const b = path.join(tmp, 'make-b.json');
  const r1 = cvs(['make', '做个 15 秒赛博朋克新品发布，抖音竖屏', '--out', a, '--json']);
  assert.equal(r1.status, 0, r1.stderr);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.ok, true);
  assert.equal(j1.spec.width, 1080);
  assert.equal(j1.spec.height, 1920);
  assert.equal(j1.spec.duration, 15);
  assert.ok(j1.plan && j1.plan.segments > 0, '应输出 plan 摘要');
  const r2 = cvs(['make', '做个 15 秒赛博朋克新品发布，抖音竖屏', '--out', b, '--json']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(fs.readFileSync(a, 'utf8'), fs.readFileSync(b, 'utf8'), 'spec 字节应完全一致');
});

test('make: 不覆盖已有 --out（E_EXISTS）；--force 可覆盖；未知 flag exit 2', () => {
  const out = path.join(tmp, 'make-exists.json');
  fs.writeFileSync(out, '{"sentinel":true}\n');
  const r = cvs(['make', '15 秒知识科普', '--out', out, '--json']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /E_EXISTS/);
  assert.equal(fs.readFileSync(out, 'utf8'), '{"sentinel":true}\n', '失败不得改写已有文件');
  const f = cvs(['make', '15 秒知识科普', '--out', out, '--force', '--json']);
  assert.equal(f.status, 0, f.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).format.duration, 15);
  const u = cvs(['make', '15 秒知识科普', '--out', path.join(tmp, 'x.json'), '--bogus']);
  assert.equal(u.status, 2);
  assert.match(u.stderr, /E_UNKNOWN_FLAG/);
});

/* ── setup ───────────────────────────────────────────── */

test('setup: --json 输出完整检查表且 ok 与缺失项一致', () => {
  const r = cvs(['setup', '--json']);
  assert.ok(r.status === 0 || r.status === 14, `exit=${r.status}`);
  const j = JSON.parse(r.stdout);
  assert.equal(typeof j.ok, 'boolean');
  assert.ok(Array.isArray(j.rows) && j.rows.length >= 6);
  const ids = j.rows.map((x) => x.id);
  for (const id of ['node', 'deps', 'fonts', 'browser', 'ffmpeg', 'ffprobe', 'python']) assert.ok(ids.includes(id), `missing check ${id}`);
  for (const row of j.rows) {
    assert.equal(typeof row.ok, 'boolean');
    assert.equal(typeof row.name, 'string');
    assert.equal(typeof row.fix, 'string');
  }
  assert.equal(j.ok, j.missing.length === 0);
  assert.equal(r.status === 0, j.ok, 'exit code 必须与 ok 强一致');
});

test('setup: --help 不执行检查、exit 0', () => {
  const r = cvs(['setup', '--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage: cvs setup/);
});

/* ── proof ───────────────────────────────────────────── */

const demoMp4 = path.join(ROOT, 'assets', 'demos', 'showcase-360.mp4');
const demoAtt = path.join(ROOT, 'assets', 'demos', 'showcase-360.attestation.json');

test('proof: demo 产物 → PASS；HTML 自包含；包含录制 sha 与验证命令', () => {
  const out = path.join(tmp, 'proof-pass.html');
  const r = cvs(['proof', demoMp4, '--attestation', demoAtt, '--root', ROOT, '--out', out, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.verdict, 'PASS');
  assert.equal(j.layers.container.match, true);
  const html = fs.readFileSync(out, 'utf8');
  assert.match(html, /cvs-proof\/v1/);
  assert.ok(html.includes(j.layers.container.recorded), 'proof 应包含录制容器 sha');
  assert.match(html, /attest[^<\n]*--verify/, 'proof 应包含可复制的验证命令');
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["']https?:\/\//i, '自包含页面不得引用外部资源');
});

test('proof: 篡改视频一个字节 → FAIL 且 exit 1', () => {
  const bad = path.join(tmp, 'tampered.mp4');
  const buf = fs.readFileSync(demoMp4);
  buf[buf.length - 1] ^= 0xff;
  fs.writeFileSync(bad, buf);
  const out = path.join(tmp, 'proof-fail.html');
  const r = cvs(['proof', bad, '--attestation', demoAtt, '--root', ROOT, '--out', out, '--json']);
  assert.equal(r.status, 1, '篡改必须非零退出');
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, 'FAIL');
  assert.equal(j.layers.container.match, false);
});

test('proof: 无 attestation 也能生成（UNVERIFIED，不假绿；不误用别的视频证书）', () => {
  const lone = path.join(tmp, 'lone');
  fs.mkdirSync(lone, { recursive: true });
  const loneMp4 = path.join(lone, 'other.mp4');
  fs.copyFileSync(demoMp4, loneMp4);
  const out = path.join(tmp, 'proof-unverified.html');
  const r = cvs(['proof', loneMp4, '--root', ROOT, '--out', out, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, 'UNVERIFIED');
  assert.equal(j.layers.container.match, undefined);
});

/* ── bench repro ─────────────────────────────────────── */

test('bench repro: 2 次独立 plan 逐字节一致，schema/字段完整', () => {
  const r = cvs(['bench', 'repro', 'fixtures/mini-41s/spec.json', '--root', ROOT, '--runs', '2', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.schema, 'cvs.repro/1');
  assert.equal(j.identical, true);
  assert.equal(j.runs, 2);
  assert.equal(j.segments, 19);
  assert.equal(j.frames, 1230);
  assert.equal(j.timingsMs.length, 2);
  assert.equal(j.drift, undefined);
});

/* ── share ───────────────────────────────────────────── */

test('share: 生成自包含评审包（index/preview/proof/comments/bundle.json）+ 哈希清单一致', () => {
  const dir = path.join(tmp, 'bundle');
  const r = cvs(['share', 'fixtures/mini-41s/spec.json', '--root', ROOT, '--video', demoMp4, '--attestation', demoAtt, '--out', dir, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  for (const f of ['index.html', 'preview.mp4', 'proof.html', 'comments.json', 'bundle.json']) {
    assert.ok(fs.existsSync(path.join(dir, f)), `${f} should exist`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
  assert.equal(manifest.schema, 'cvs.share-bundle/1');
  assert.ok(manifest.files.length >= 4);
  for (const f of manifest.files) {
    assert.equal(sha(path.join(dir, f.path)), f.sha256, `${f.path} hash mismatch`);
    assert.equal(fs.statSync(path.join(dir, f.path)).size, f.bytes);
  }
  assert.equal(manifest.preview.sha256, sha(demoMp4));
  const index = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.doesNotMatch(index, /(?:src|href)\s*=\s*["']https?:\/\//i, '评审页不得引用外部资源');
  assert.match(index, /comments\.json/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
