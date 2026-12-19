#!/usr/bin/env node
/**
 * test-overrides.mjs — 人工覆盖层（overrides.json）纯 Node 回归。
 * 不启浏览器/FFmpeg；只验证 lib、plan 集成与 CLI 读写。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const { applyOverrides, overridesDigest, getAtPath, normalizeOverrides, OverrideError } =
  await import(new URL('../lib/overrides.mjs', import.meta.url).href);
const { buildPlanFromSpec } = await import(new URL('../templates/plan.mjs', import.meta.url).href);

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
const clone = (x) => structuredClone(x);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-overrides-'));

test('getAtPath: 支持数组下标与 [id=xxx] 选择器', () => {
  assert.equal(getAtPath(fixture, 'rounds[0].id'), 'r01');
  assert.equal(getAtPath(fixture, 'rounds[id=r02].style.copy.title'), '数据竞赛');
  assert.equal(getAtPath(fixture, 'meta.name'), 'mini-41s');
});

test('getAtPath: 缺失路径抛 E_OVERRIDE_PATH（不静默 undefined）', () => {
  assert.throws(() => getAtPath(fixture, 'rounds[id=nope].style'), (e) => e instanceof OverrideError && e.code === 'E_OVERRIDE_PATH');
  assert.throws(() => getAtPath(fixture, 'rounds[99].id'), (e) => e.code === 'E_OVERRIDE_PATH');
  assert.throws(() => getAtPath(fixture, 'rounds[id=r01'), (e) => e.code === 'E_OVERRIDE_PATH');
});

test('applyOverrides: set 通过 id 选择器改标题；原 spec 不被就地改', () => {
  const before = JSON.stringify(fixture);
  const res = applyOverrides(fixture, {
    version: 1,
    items: [{ id: 'ov-1', path: 'rounds[id=r02].style.copy.title', value: '人工标题', by: 'user' }],
  });
  assert.equal(res.applied.length, 1);
  assert.equal(res.warnings.length, 0);
  assert.equal(getAtPath(res.spec, 'rounds[id=r02].style.copy.title'), '人工标题');
  assert.equal(JSON.stringify(fixture), before, '原 spec 不可变');
});

test('applyOverrides: merge 递归合并对象；delete 删除键', () => {
  const res = applyOverrides(fixture, {
    version: 1,
    items: [
      { path: 'rounds[id=r01].style.copy', op: 'merge', value: { title: '合并标题' } },
      { path: 'meta.description', op: 'delete' },
    ],
  });
  assert.equal(res.applied.length, 2);
  assert.equal(getAtPath(res.spec, 'rounds[id=r01].style.copy.title'), '合并标题');
  assert.equal(getAtPath(res.spec, 'rounds[id=r01].style.copy.subtitle'), '色块构成', 'merge 保留未提及字段');
  assert.equal(Object.prototype.hasOwnProperty.call(res.spec.meta, 'description'), false);
});

test('applyOverrides: 过期路径降级为 W_OVERRIDE_SKIPPED 警告，不炸整次构建', () => {
  const res = applyOverrides(fixture, {
    version: 1,
    items: [
      { path: 'rounds[id=r99].style.copy.title', value: 'x' },
      { path: 'rounds[id=r01].style.copy.title', value: '有效' },
    ],
  });
  assert.equal(res.applied.length, 1);
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0].code, 'W_OVERRIDE_SKIPPED');
  assert.equal(getAtPath(res.spec, 'rounds[id=r01].style.copy.title'), '有效');
});

test('digest: by/reason 不入身份；value 变则 digest 变', () => {
  const a = { version: 1, items: [{ path: 'meta.title', value: 'A', by: 'user' }] };
  const b = { version: 1, items: [{ path: 'meta.title', value: 'A', by: 'agent', reason: 'why' }] };
  const c = { version: 1, items: [{ path: 'meta.title', value: 'B', by: 'user' }] };
  assert.equal(overridesDigest(a), overridesDigest(b));
  assert.notEqual(overridesDigest(a), overridesDigest(c));
});

test('normalizeOverrides: 非法版本 / 非数组 items 被拒', () => {
  assert.throws(() => normalizeOverrides({ version: 99, items: [] }), (e) => e.code === 'E_OVERRIDES_INVALID');
  assert.throws(() => normalizeOverrides({ version: 1, items: {} }), (e) => e.code === 'E_OVERRIDES_INVALID');
});

test('plan 集成：无 override 时 plan 不带 overrides 字段，且与基线逐字节一致', () => {
  const base = buildPlanFromSpec(clone(fixture), { root: ROOT });
  assert.equal(base.plan.overrides, undefined);
  const again = buildPlanFromSpec(clone(fixture), { root: ROOT });
  assert.equal(JSON.stringify(base.plan), JSON.stringify(again.plan));
  assert.equal(JSON.stringify(base.plan), JSON.stringify(buildPlanFromSpec(clone(fixture), { root: ROOT, overrides: null }).plan));
});

test('plan 集成：override 改变受影响段哈希、写入 plan.overrides；未受影响段不变', () => {
  const base = buildPlanFromSpec(clone(fixture), { root: ROOT });
  const doc = { version: 1, items: [{ id: 'ov-1', path: 'rounds[id=r01].style.copy.title', value: 'Override 标题' }] };
  const out = buildPlanFromSpec(clone(fixture), { root: ROOT, overrides: doc, overridesFile: 'overrides.json' });
  const byId = (plan) => new Map(plan.segments.map((s) => [s.id, s]));
  const b = byId(base.plan);
  const o = byId(out.plan);
  assert.ok(out.plan.overrides, 'plan.overrides 应存在');
  assert.equal(out.plan.overrides.applied, 1);
  assert.equal(out.plan.overrides.digest, overridesDigest(doc));
  assert.equal(o.get('r01-style').hash !== b.get('r01-style').hash, true, 'r01-style 段哈希应变化');
  assert.equal(o.get('r01-card').hash, b.get('r01-card').hash, 'r01-card 未受影响');
  assert.equal(o.get('99-ending').hash, b.get('99-ending').hash, '结尾段未受影响');
  assert.equal(out.spec.rounds[0].style.copy.title, 'Override 标题');
});

const cli = (args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/cvs.mjs'), ...args], {
  cwd: ROOT, encoding: 'utf8', timeout: 120000,
});

test('CLI: override set → list → validate → apply → remove → clear', () => {
  const dir = path.join(tmp, 'proj');
  fs.mkdirSync(dir, { recursive: true });
  const specPath = path.join(dir, 'project.spec.json');
  fs.writeFileSync(specPath, JSON.stringify(fixture, null, 2));
  let r = cli(['override', 'set', 'rounds[id=r01].style.copy.title', 'CLI 覆盖', '--spec', specPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const setOut = JSON.parse(r.stdout);
  assert.equal(setOut.ok, true);
  assert.ok(fs.existsSync(path.join(dir, 'overrides.json')));

  r = cli(['override', 'list', '--spec', specPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).count, 1);

  r = cli(['override', 'validate', '--spec', specPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);

  r = cli(['override', 'apply', '--spec', specPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const applied = JSON.parse(r.stdout);
  assert.equal(applied.rounds[0].style.copy.title, 'CLI 覆盖');

  r = cli(['override', 'set', 'rounds[id=r99].style.title', 'x', '--spec', specPath]);
  assert.equal(r.status, 10, '错路径应拒绝且非零退出');
  assert.match(r.stderr, /E_OVERRIDE_PATH/);

  r = cli(['override', 'remove', 'rounds[id=r01].style.copy.title', '--spec', specPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).removed, 1);

  r = cli(['override', 'clear', '--spec', specPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'overrides.json'), 'utf8')).items.length, 0);
});

test('CLI plan: 自动读取同级 overrides.json；--no-overrides 忽略它', () => {
  const dir = path.join(tmp, 'planproj');
  fs.mkdirSync(dir, { recursive: true });
  const specPath = path.join(dir, 'project.spec.json');
  fs.writeFileSync(specPath, JSON.stringify(fixture, null, 2));
  const r0 = spawnSync(process.execPath, [path.join(ROOT, 'templates/plan.mjs'), '--spec', specPath, '--root', ROOT, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r0.status, 0, r0.stderr);
  const basePlan = JSON.parse(r0.stdout);
  fs.writeFileSync(path.join(dir, 'overrides.json'), JSON.stringify({ version: 1, items: [
    { id: 'ov-1', path: 'rounds[id=r01].style.copy.title', value: 'Plan CLI 覆盖' },
  ] }, null, 2));
  const r1 = spawnSync(process.execPath, [path.join(ROOT, 'templates/plan.mjs'), '--spec', specPath, '--root', ROOT, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r1.status, 0, r1.stderr);
  const overPlan = JSON.parse(r1.stdout);
  assert.equal(overPlan.overrides.applied, 1);
  const hash = (plan, id) => plan.segments.find((s) => s.id === id).hash;
  assert.notEqual(hash(overPlan, 'r01-style'), hash(basePlan, 'r01-style'));
  const r2 = spawnSync(process.execPath, [path.join(ROOT, 'templates/plan.mjs'), '--spec', specPath, '--root', ROOT, '--json', '--no-overrides'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  const plain = JSON.parse(r2.stdout);
  assert.equal(plain.overrides, undefined);
  assert.equal(hash(plain, 'r01-style'), hash(basePlan, 'r01-style'));
});

test('compile: --overrides 未知文件 fail 且不静默继续', () => {
  const dir = path.join(tmp, 'compileproj');
  fs.mkdirSync(dir, { recursive: true });
  const specPath = path.join(dir, 'project.spec.json');
  fs.writeFileSync(specPath, JSON.stringify(fixture, null, 2));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/compile.mjs'), '--spec', specPath, '--root', ROOT, '--overrides', path.join(dir, 'missing.json'), '--dry-run'], { cwd: ROOT, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /E_OVERRIDES_READ/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
