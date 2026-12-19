#!/usr/bin/env node
/**
 * test-cases.mjs — 已验证案例库契约（24 领域 × 1 starter brief）纯 Node 回归。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const { nl2spec, KIND_IDS } = await import(pathToFileURL(path.join(ROOT, 'scripts/nl2spec.mjs')).href);
const { validateSpec, normalizeSpec } = await import(pathToFileURL(path.join(ROOT, 'templates/spec.mjs')).href);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-cases-'));
let passed = 0; let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'content/cases/index.json'), 'utf8'));
const cases = data.cases;
const ASPECT = { douyin: '9:16', xiaohongshu: '9:16', bilibili: '16:9', youtube: '16:9', wechat: '16:9', square: '1:1' };

test(`cases index: schema/字段完整，${cases.length} 条覆盖全部 ${KIND_IDS.length} 个领域`, () => {
  assert.equal(data.schema, 'cvs.cases/1');
  assert.equal(cases.length, KIND_IDS.length);
  const seen = new Set();
  for (const c of cases) {
    assert.ok(c.id && c.title && c.brief && c.kind, `incomplete case ${JSON.stringify(c)}`);
    assert.ok(KIND_IDS.includes(c.kind), `bad kind ${c.kind}`);
    assert.equal(seen.has(c.kind), false, `duplicate kind ${c.kind}`);
    seen.add(c.kind);
    assert.ok(Number.isFinite(Number(c.duration)) && Number(c.duration) >= 4, `bad duration in ${c.id}`);
    assert.ok(['douyin', 'xiaohongshu', 'bilibili', 'youtube', 'wechat', 'square'].includes(c.platform), `bad platform in ${c.id}`);
  }
  assert.equal(seen.size, KIND_IDS.length);
});

test('24/24 案例 brief → nl2spec(kind+duration+aspect) → 合法 spec / 指定 kind & 时长 / 画幅匹配平台', () => {
  const bad = [];
  for (const c of cases) {
    const ov = { kind: c.kind, duration: c.duration, aspect: ASPECT[c.platform] };
    const spec = normalizeSpec(nl2spec(c.brief, ov));
    const errs = validateSpec(spec).filter((i) => i.level === 'error');
    if (errs.length) { bad.push(`${c.id}: ${errs[0].code} ${errs[0].path}`); continue; }
    if (spec.meta.kind !== c.kind) bad.push(`${c.id}: kind ${spec.meta.kind}`);
    if (Number(spec.format.duration) !== Number(c.duration)) bad.push(`${c.id}: duration ${spec.format.duration}`);
    if (spec.format.aspect !== ASPECT[c.platform]) bad.push(`${c.id}: aspect ${spec.format.aspect}`);
    if (!spec.rounds.length) bad.push(`${c.id}: no rounds`);
  }
  assert.deepEqual(bad, [], bad.join('\n'));
});

test('CLI: cvs make --from-case promo → ok + plan；默认输出 promo.spec.json；--list-cases 24 条', () => {
  const cwd = fs.mkdtempSync(path.join(tmp, 'cwd-'));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/cvs.mjs'), 'make', '--from-case', 'promo', '--json'], { cwd, encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.spec.kind, 'promo');
  assert.equal(j.spec.duration, 20);
  assert.equal(j.spec.width, 1920);
  assert.equal(j.plan.segments > 0, true);
  assert.ok(fs.existsSync(path.join(cwd, 'promo.spec.json')));
  const list = spawnSync(process.execPath, [path.join(ROOT, 'bin/cvs.mjs'), 'make', '--list-cases', '--json'], { cwd, encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout).cases.length, 24);
  const bad = spawnSync(process.execPath, [path.join(ROOT, 'bin/cvs.mjs'), 'make', '--from-case', 'nope', '--out', path.join(cwd, 'x.json')], { cwd, encoding: 'utf8' });
  assert.equal(bad.status, 10);
  assert.match(bad.stderr, /E_CASE_NOT_FOUND/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
