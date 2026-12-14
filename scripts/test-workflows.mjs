#!/usr/bin/env node
/** test-workflows.mjs — keep CI green for the reasons the product claims. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WF = path.join(ROOT, '.github', 'workflows');
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { console.error(`✗ ${name}\n  ${e.message}`); process.exitCode = 1; }
}
const read = (n) => fs.readFileSync(path.join(WF, n), 'utf8');

test('所有 workflow 使用 Node24 action（无 Node20 弃用警告）', () => {
  for (const f of fs.readdirSync(WF).filter((n) => /\.ya?ml$/.test(n))) {
    const s = read(f);
    assert.doesNotMatch(s, /actions\/checkout@v[1-4]\b/, `${f}: checkout 仍为 Node20 代`);
    assert.doesNotMatch(s, /actions\/setup-node@v[1-4]\b/, `${f}: setup-node 仍为 Node20 代`);
    assert.doesNotMatch(s, /actions\/upload-artifact@v[1-5]\b/, `${f}: upload-artifact 仍为 Node20 代`);
  }
});

test('render-smoke 用产品同款 @fontsource 字体栈，不借系统字体证明确定性', () => {
  const s = read('render-smoke.yml').split(/\r?\n/).filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.match(s, /node scripts\/build-fonts\.mjs/);
  assert.doesNotMatch(s, /fonts-noto-cjk|Font placeholder/);
});

test('apt 安装全部 --no-install-recommends，避免 ffmpeg 拉 GUI 依赖树', () => {
  for (const f of fs.readdirSync(WF).filter((n) => /\.ya?ml$/.test(n))) {
    const s = read(f);
    for (const line of s.split(/\r?\n/).filter((l) => /apt-get\s+install\s+-y\b/.test(l) && !l.includes('.deb'))) {
      assert.match(line, /--no-install-recommends/, `${f}: ${line.trim()}`);
    }
  }
});

test('compiler/render-smoke 有同 ref 并发取消，避免发布连推烧 runner 额度', () => {
  for (const f of ['compiler.yml', 'render-smoke.yml']) {
    const s = read(f);
    assert.match(s, /concurrency:/, `${f} 缺 concurrency`);
    assert.match(s, /cancel-in-progress:\s*true/, `${f} 不取消旧 run`);
  }
});

test('test-all 的 tee 管线保留 pipefail', () => {
  for (const f of ['compiler.yml', 'test-browser-nightly.yml']) {
    const s = read(f);
    assert.match(s, /set -o pipefail[\s\S]*test-all\.mjs[^\n]*\|\s*tee/, `${f} 可能吃掉测试退出码`);
  }
});

test('golden CI 先对提交基线，再做同机稳定性', () => {
  const s = read('compiler.yml');
  const check = s.indexOf('scripts/golden.mjs --check');
  const self = s.indexOf('scripts/golden.mjs --selfcheck');
  assert.ok(check >= 0 && self > check, 'golden 必须先 check 再 selfcheck');
});

test('nightly 覆盖完整 strict e2e、attest 与硬视频确定性门禁', () => {
  const s = read('test-browser-nightly.yml');
  assert.match(s, /npm run fixture:e2e/);
  assert.match(s, /attest out\/mini-41s\/master\.mp4/);
  assert.match(s, /--verify out\/mini-41s\/master\.attestation\.json/);
  assert.doesNotMatch(s, /Video-level cold re-run determinism[\s\S]{0,200}continue-on-error:\s*true/);
});

console.log(`\n${passed} checks passed`);
