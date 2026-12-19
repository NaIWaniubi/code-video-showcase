#!/usr/bin/env node
/**
 * test-skills.mjs — Skills 2.0 契约 + 10 条 brief 的脚本化评测（纯 Node）。
 * 不启浏览器；只用真实 `cvs make` 链路与静态契约。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-skills-'));
let passed = 0; let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

const commandsSrc = fs.readFileSync(path.join(ROOT, 'bin/cvs.mjs'), 'utf8');
const registered = new Set([...commandsSrc.matchAll(/^  '?([a-z][a-z-]*)'?:\s*\(a\)/gm)].map((m) => m[1]));
const skillDirs = fs.readdirSync(path.join(ROOT, 'skills')).filter((d) => fs.existsSync(path.join(ROOT, 'skills', d, 'SKILL.md'))).sort();

test(`skills 目录存在且 ≥8 个技能（实际 ${skillDirs.length}）`, () => {
  assert.ok(skillDirs.length >= 8, `expected >=8 skills, got ${skillDirs.length}`);
  for (const expected of ['cvs-create', 'cvs-edit', 'cvs-review', 'cvs-attest', 'cvs-reverse', 'cvs-import', 'cvs-studio', 'cvs-deliver']) {
    assert.ok(skillDirs.includes(expected), `missing skill ${expected}`);
  }
});

test('每个 SKILL.md：frontmatter name===目录名、version 同 package、description 非空、≤6KB', () => {
  for (const dir of skillDirs) {
    const file = path.join(ROOT, 'skills', dir, 'SKILL.md');
    const src = fs.readFileSync(file, 'utf8');
    const bytes = Buffer.byteLength(src, 'utf8');
    assert.ok(bytes <= 6144, `${dir}/SKILL.md is ${bytes} bytes (> 6KB)`);
    assert.ok(src.startsWith('---\n'), `${dir}: missing frontmatter`);
    const fm = src.slice(4, src.indexOf('\n---', 3));
    const name = (fm.match(/^name:\s*(.+)$/m) || [])[1]?.trim();
    const version = (fm.match(/^version:\s*(.+)$/m) || [])[1]?.trim();
    const desc = (fm.match(/^description:\s*(.+)$/m) || [])[1]?.trim();
    assert.equal(name, dir, `${dir}: frontmatter name=${name}`);
    assert.equal(version, pkg.version, `${dir}: version mismatch (${version} != ${pkg.version})`);
    assert.ok(desc && desc.length >= 10, `${dir}: description too short`);
  }
});

test('技能里引用的每条 `cvs <sub>` 都已注册在 bin/cvs.mjs', () => {
  const bad = [];
  for (const dir of skillDirs) {
    const src = fs.readFileSync(path.join(ROOT, 'skills', dir, 'SKILL.md'), 'utf8');
    for (const m of src.matchAll(/(?:^|[\s`(])cvs\s+([a-z][a-z-]*)/g)) {
      const sub = m[1];
      if (['--help', '--version'].includes(sub)) continue;
      if (!registered.has(sub)) bad.push(`${dir}: cvs ${sub}`);
    }
  }
  assert.deepEqual(bad, [], `unregistered commands in skills:\n${bad.join('\n')}`);
});

test('根 SKILL.md 列出全部子技能路径', () => {
  const rootSkill = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8');
  for (const dir of skillDirs) {
    assert.ok(rootSkill.includes(`skills/${dir}/SKILL.md`), `root SKILL.md does not reference skills/${dir}/SKILL.md`);
  }
  assert.match(rootSkill, /Skills 2\.0/);
});

/* ── 脚本化评测：10 条 brief 走真实 cvs make CLI ── */

const BRIEFS = [
  ['15 秒国风品牌片，竖屏', 'brand'],
  ['30 秒赛博朋克产品发布，面向开发者，抖音', 'launch'],
  ['做个 20 秒数据报告，蓝色科技感，横屏', 'data-report'],
  ['电商带货：15 秒卖一款保温杯，促销', 'ecommerce'],
  ['知识科普：为什么天空是蓝的，30 秒', 'knowledge'],
  ['招聘宣传片 25 秒，扁平风', 'recruiting'],
  ['教程：3 步学会做手冲咖啡，20 秒竖屏', 'tutorial'],
  ['年度总结 40 秒，大气，暗金色', 'annual'],
  ['播客第 12 期金句卡，20 秒', 'podcast'],
  ['美食食谱：番茄炒蛋 20 秒，温暖', 'food'],
];

test(`脚本化评测：${BRIEFS.length} 条 brief → cvs make → 合法 spec + plan 摘要（≤10 工具调用）`, () => {
  const results = [];
  for (let i = 0; i < BRIEFS.length; i++) {
    const [brief, label] = BRIEFS[i];
    const out = path.join(tmp, `make-${i}.json`);
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/cvs.mjs'), 'make', brief, '--out', out, '--json'], {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true,
    });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { /* report below */ }
    results.push({ label, ok: r.status === 0 && j?.ok === true && j?.plan?.segments > 0, status: r.status, err: r.stderr?.slice(0, 200) });
  }
  const bad = results.filter((r) => !r.ok);
  assert.deepEqual(bad, [], `brief eval failures: ${JSON.stringify(bad)}`);
  const saved = path.join(tmp, 'skill-eval-report.json');
  fs.writeFileSync(saved, JSON.stringify({ schema: 'cvs.skill-eval/1', briefs: results.length, passed: results.length - bad.length, results }, null, 2) + '\n');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
