#!/usr/bin/env node
/**
 * test-v7-adopt.mjs — v7 采纳面（英文门面 / Action / create-cvs 脚手架）纯 Node 回归。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-adopt-'));
let passed = 0; let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

test('英文门面：README.en.md + docs/en/QUICKSTART.md 存在且含关键命令', () => {
  const en = fs.readFileSync(path.join(ROOT, 'README.en.md'), 'utf8');
  const qs = fs.readFileSync(path.join(ROOT, 'docs/en/QUICKSTART.md'), 'utf8');
  for (const src of [en, qs]) {
    for (const cmd of ['make', 'setup', 'proof', 'override', 'attest', 'share']) {
      assert.match(src, new RegExp(`cvs(?:\\.mjs)?\\s+${cmd}\\b`), `missing "cvs ${cmd}"`);
    }
  }
  assert.match(en, /MIT/);
  // 主 README 链接到英文门面
  const zh = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(zh.includes('README.en.md'));
});

test('GitHub Action：action.yml + examples/pr-preview.yml 存在且引用真实命令', () => {
  const action = fs.readFileSync(path.join(ROOT, '.github/actions/cvs/action.yml'), 'utf8');
  const example = fs.readFileSync(path.join(ROOT, 'examples/pr-preview.yml'), 'utf8');
  assert.match(action, /using:\s*composite/);
  for (const s of ['cvs.mjs lint', 'cvs.mjs plan', 'ARGS=(build', 'cvs.mjs qa', 'cvs.mjs attest', 'cvs.mjs proof', 'upload-artifact']) {
    assert.ok(action.includes(s), `action.yml missing ${s}`);
  }
  assert.match(example, /\.\/\.github\/actions\/cvs/);
  assert.match(example, /pull_request/);
});

test('create-cvs：脚手架写出 project.spec.json + README，拒绝覆盖已有文件', () => {
  const dir = path.join(tmp, 'my-video');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'packages/create-cvs/bin/create-cvs.mjs'), 'my-video', '--brief', '15 秒国风品牌片', '--out', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const spec = JSON.parse(fs.readFileSync(path.join(dir, 'project.spec.json'), 'utf8'));
  assert.ok(spec.meta && spec.format && spec.rounds.length > 0);
  assert.ok((spec.meta.notes || []).some((n) => n.includes('15 秒国风品牌片')));
  assert.ok(fs.existsSync(path.join(dir, 'README.md')));
  const again = spawnSync(process.execPath, [path.join(ROOT, 'packages/create-cvs/bin/create-cvs.mjs'), 'my-video', '--out', dir], { encoding: 'utf8' });
  assert.equal(again.status, 10);
  assert.match(again.stderr, /E_EXISTS/);
});

test('create-cvs 模板 spec 能通过 lint（与主 CLI 同一契约）', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/cvs.mjs'), 'lint', path.join(ROOT, 'packages/create-cvs/template/project.spec.json'), '--root', ROOT], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});

test('package.json files 包含 skills / README.en.md / packages', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const entry of ['skills', 'README.en.md', 'packages', 'lib']) assert.ok(pkg.files.includes(entry), `files missing ${entry}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
