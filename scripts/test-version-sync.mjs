#!/usr/bin/env node
/**
 * test-version-sync.mjs — 版本一致性回归（R11-W4）。
 *
 * 六方必须同值：package.json / package-lock.json / SKILL.md frontmatter / cvs --version /
 * CHANGELOG 最新条目头 / Cargo workspace + crate 版本。任何一处漂移都算交付事故。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { console.error(`✗ ${name}\n  ${e.message}`); process.exitCode = 1; }
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const pkgVersion = pkg.version;

test('package-lock 根包版本和 Node 要求与 package.json 一致', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, pkgVersion, 'package-lock 顶层版本漂移');
  assert.equal(lock.packages?.['']?.version, pkgVersion, 'package-lock 根包版本漂移');
  assert.equal(lock.packages?.['']?.engines?.node, pkg.engines?.node, 'package-lock Node 要求漂移');
});

test('cvs --version 与 package.json 一致', () => {
  const r = spawnSync(process.execPath, ['bin/cvs.mjs', '--version'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(String(r.stdout).trim(), pkgVersion);
});

test('SKILL.md 顶层与 metadata.version 均与 package.json 一致', () => {
  const fm = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8');
  const versions = [...fm.matchAll(/^\s*version:\s*(\S+)/gm)].map((m) => m[1]);
  assert.ok(versions.length >= 2, 'SKILL.md frontmatter 应同时有顶层 version 与 metadata.version');
  for (const v of versions) assert.equal(v, pkgVersion, `SKILL.md version 漂移：${v}`);
});

test('CHANGELOG 最新条目头与 package.json 一致', () => {
  const cl = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  const m = cl.match(/^## \[v?([0-9]+\.[0-9]+\.[0-9]+[^\]]*)\]/m);
  assert.ok(m, 'CHANGELOG 没有版本条目头');
  assert.equal(m[1], pkgVersion);
});

test('Cargo workspace 与 cvs-* crate 版本与 package.json 一致', () => {
  const cargoToml = fs.readFileSync(path.join(ROOT, 'Cargo.toml'), 'utf8');
  const wsSection = cargoToml.split('[workspace.package]')[1] || '';
  const ws = wsSection.match(/version\s*=\s*"([^"]+)"/);
  assert.ok(ws, 'Cargo.toml 缺少 [workspace.package].version');
  assert.equal(ws[1], pkgVersion, `Cargo.toml workspace 版本漂移：${ws[1]}`);
  const lock = fs.readFileSync(path.join(ROOT, 'Cargo.lock'), 'utf8');
  const versions = new Map();
  for (const chunk of lock.split('[[package]]').slice(1)) {
    const name = chunk.match(/name = "([^"]+)"/)?.[1];
    const ver = chunk.match(/version = "([^"]+)"/)?.[1];
    if (name && ver) versions.set(name, ver);
  }
  for (const name of ['cvs-cdp', 'cvs-cli', 'cvs-core', 'cvs-mcp']) {
    assert.ok(versions.has(name), `Cargo.lock 缺少 ${name}`);
    assert.equal(versions.get(name), pkgVersion, `Cargo.lock ${name} 版本漂移：${versions.get(name)}`);
  }
});

console.log(`\n${passed} checks passed`);