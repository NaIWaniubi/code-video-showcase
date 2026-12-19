#!/usr/bin/env node
/**
 * test-version-diff.mjs — 版本/规格差异报告（R4 轻量可靠版）纯 Node 回归。
 *
 * 覆盖：
 *   - 同文件 diff 为空（spec & plan）；
 *   - 改 title/theme/duration 后字段级 before→after 能列出对应字段；
 *   - spec rounds 增删/换序；plan 段列表增删 + 段 hash 变化能指出；
 *   - HTML 自包含（内联样式、无外链、无 http(s):// 引用）；
 *   - 退出码 0（有/无差异）· 2 用法 · 10 读取/解析失败。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FIXTURE = path.join(ROOT, 'fixtures/mini-41s/spec.json');
const vd = await import(pathToFileURL(path.join(ROOT, 'scripts/version-diff.mjs')).href);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-version-diff-'));
let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const write = (name, data) => {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n');
  return p;
};
const run = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/version-diff.mjs'), ...args], {
  cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true,
});
const baseSpec = () => read(FIXTURE);

/* ── spec diff ─────────────────────────────────────────────────────────── */

test('同 spec 文件 diff 为空（identical=true, fields=[]）exit 0', () => {
  const r = run([FIXTURE, FIXTURE, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.a.kind, 'spec');
  assert.equal(j.b.kind, 'spec');
  assert.equal(j.identical, true);
  assert.deepEqual(j.fields, []);
  assert.deepEqual(j.orderChanges, []);
  assert.equal(j.summary.duration.delta, 0);
  assert.equal(j.summary.theme.changed, false);
  assert.equal(j.summary.rounds.delta, 0);
  assert.equal(j.summary.segments.delta, 0);
});

test('改 title/theme/duration → 字段级 before→after 列出 meta.title/look.theme/format.duration 与 summary', () => {
  const mod = baseSpec();
  mod.meta.title = '新标题 · 35 秒';
  mod.look.theme = 'amber-noir';
  mod.format.duration = 35;
  const bPath = write('spec-b.json', mod);
  const r = run([FIXTURE, bPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.identical, false);
  const byPath = new Map(j.fields.map((f) => [f.path, f]));
  assert.deepEqual(byPath.get('meta.title'), { path: 'meta.title', op: 'changed', before: '纯代码卡点视频 · 41 秒', after: '新标题 · 35 秒' });
  assert.deepEqual(byPath.get('look.theme'), { path: 'look.theme', op: 'changed', before: 'coral-noir', after: 'amber-noir' });
  assert.deepEqual(byPath.get('format.duration'), { path: 'format.duration', op: 'changed', before: 41, after: 35 });
  assert.deepEqual(j.summary.duration, { before: 41, after: 35, delta: -6 });
  assert.deepEqual(j.summary.frames, { before: 1230, after: 1050, delta: -180 });
  assert.equal(j.summary.theme.before, 'coral-noir');
  assert.equal(j.summary.theme.after, 'amber-noir');
  assert.equal(j.summary.theme.changed, true);
  assert.equal(j.summary.title.changed, true);
});

test('spec rounds：删一轮/加一轮/换序 → rounds 增删/顺序 + 字段路径 [id=...]', () => {
  const mod = baseSpec();
  const removed = mod.rounds.splice(1, 1)[0]; // drop r02
  mod.rounds.reverse();
  mod.rounds.push({ id: 'r99', name: '新增轮', card: { page: 'templates/big-card.html', first: '新', keyword: '轮' }, style: { page: 'templates/segment.html', t0: 0, speed: 1 } });
  const bPath = write('spec-rounds-b.json', mod);
  const r = run([FIXTURE, bPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.rounds.before, 6);
  assert.equal(j.rounds.after, 6);
  assert.deepEqual(j.rounds.added, ['r99']);
  assert.deepEqual(j.rounds.removed, [removed.id]);
  assert.equal(j.rounds.orderChanged, true);
  assert.ok(j.fields.some((f) => f.path === `rounds[id=${removed.id}]` || /^rounds\[id=r02\]/.test(f.path)), 'removed round fields listed');
  assert.ok(j.fields.some((f) => f.path.startsWith('rounds[id=r99].')), 'added round fields listed');
  assert.ok(j.orderChanges.some((o) => o.path === 'rounds'), 'round order change listed');
});

test('spec 页含 URL 值 → HTML 仍无 http(s):// 明文外链引用', () => {
  const mod = baseSpec();
  mod.meta.description = 'see https://example.com/x and http://example.org/y';
  const bPath = write('spec-url-b.json', mod);
  const htmlPath = path.join(tmp, 'spec-url-diff.html');
  const r = run([FIXTURE, bPath, '--out', htmlPath]);
  assert.equal(r.status, 0, r.stderr);
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.equal(/https?:\/\//i.test(html), false, 'HTML 不应含 http(s):// 外链明文');
  assert.equal(/<link\b|<script\b|src\s*=|href\s*=/i.test(html), false, 'HTML 不应含外链/脚本标签');
  assert.match(html, /<style>/, '内联样式');
});

/* ── HTML 输出（spec） ────────────────────────────────────────────────── */

test('--out diff.html：自包含（内联样式/无外链）、含摘要 + 差异表 + 值；重复运行逐字节一致', () => {
  const mod = baseSpec();
  mod.meta.title = 'Diff 标题';
  mod.look.theme = 'amber-noir';
  mod.format.duration = 35;
  const bPath = write('spec-html-b.json', mod);
  const out1 = path.join(tmp, 'diff1.html');
  const out2 = path.join(tmp, 'diff2.html');
  const r1 = run([FIXTURE, bPath, '--out', out1]);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /identical: no/);
  assert.match(r1.stdout, /meta\.title/);
  const r2 = run([FIXTURE, bPath, '--out', out2]);
  assert.equal(r2.status, 0, r2.stderr);
  const html = fs.readFileSync(out1, 'utf8');
  assert.equal(html, fs.readFileSync(out2, 'utf8'), 'HTML 输出确定性');
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /<style>/);
  assert.equal(/https?:\/\//i.test(html), false, '无 http(s):// 外链');
  assert.equal(/<link\b/i.test(html), false, '无 <link> 外链');
  assert.equal(/<script\b/i.test(html), false, '无脚本（含外链）');
  assert.equal(/<img\b/i.test(html), false, '无图片外链');
  assert.match(html, /Summary/, '摘要表');
  assert.match(html, /Field changes/, '差异表');
  assert.ok(html.includes('Diff 标题'), '新标题出现在 HTML');
  assert.ok(html.includes('amber-noir'), '新主题出现在 HTML');
  assert.ok(html.includes('format.duration'), 'duration 字段路径出现在 HTML');
});

test('同文件 HTML：显示 Identical，无字段差异', () => {
  const htmlPath = path.join(tmp, 'same.html');
  const r = run([FIXTURE, FIXTURE, '--out', htmlPath]);
  assert.equal(r.status, 0, r.stderr);
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.match(html, /Identical/);
  assert.equal(/https?:\/\//i.test(html), false);
});

/* ── plan diff ────────────────────────────────────────────────────────── */

function makePlan(overrides = {}) {
  const segs = [
    { id: '00-opening', kind: 'opening', index: 0, label: 'opening', page: 'templates/segment.html?theme=coral-noir', duration: 8, frames: 240, startFrame: 0, endFrame: 240, start: 0, end: 8, pageHash: 'pp00', hash: 'h00aaaaaaaaaaaaa' },
    { id: 'r01-card', kind: 'card', index: 1, label: 'r01 · card', page: 'templates/big-card.html?theme=coral-noir', duration: 1, frames: 30, startFrame: 240, endFrame: 270, start: 8, end: 9, pageHash: 'pp01', hash: 'h01aaaaaaaaaaaaa' },
    { id: 'r01-style', kind: 'style', index: 1, label: 'r01', page: 'templates/recipe-flat.html?theme=coral-noir', duration: 3, frames: 90, startFrame: 270, endFrame: 360, start: 9, end: 12, pageHash: 'pp02', hash: 'h02aaaaaaaaaaaaa' },
    { id: '99-ending', kind: 'ending', index: 2, label: 'ending', page: 'templates/segment.html?theme=coral-noir', duration: 6, frames: 180, startFrame: 360, endFrame: 540, start: 12, end: 18, pageHash: 'pp03', hash: 'h03aaaaaaaaaaaaa' },
  ];
  const plan = {
    version: 2,
    generatedBy: 'templates/plan.mjs',
    meta: { title: 'plan-demo', brand: 'Demo', theme: 'coral-noir', fps: 30, width: 1920, height: 1080 },
    stats: { nominalDuration: 18, duration: 18, frames: 540, fps: 30, segments: 4, hashed: 4 },
    segments: segs,
    spec: { version: 1, duration: 18, look: { mode: 'showcase', style: null, theme: 'coral-noir' }, format: { width: 1920, height: 1080, fps: 30, duration: 18 } },
    warnings: [],
  };
  return { ...plan, ...overrides };
}

test('plan 同文件 diff 为空；自动识别 kind=plan', () => {
  const p = write('plan-a.json', makePlan());
  const r = run([p, p, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.a.kind, 'plan');
  assert.equal(j.b.kind, 'plan');
  assert.equal(j.identical, true);
  assert.deepEqual(j.fields, []);
  assert.equal(j.segments.before, 4);
  assert.deepEqual(j.segments.added, []);
  assert.deepEqual(j.segments.removed, []);
  assert.deepEqual(j.segments.changedHash, []);
});

test('plan 段 hash 变化能指出（changedHash + 字段路径）；段增删/时长帧数差', () => {
  const a = makePlan();
  const b = makePlan();
  b.segments[2].hash = 'h02bbbbbbbbbbbbb';
  b.segments[2].renderHash = 'r02bbbbbbbbbbbbb';
  b.segments = b.segments.filter((s) => s.id !== 'r01-card');
  b.segments.push({ id: 'f99-new', kind: 'flash', index: 99, label: 'flash new', page: 'templates/big-card.html', duration: 0.5, frames: 15, startFrame: 525, endFrame: 540, start: 17.5, end: 18, pageHash: 'pp99', hash: 'h99aaaaaaaaaaaaa' });
  b.stats.duration = 18.5;
  b.stats.frames = 555;
  b.stats.segments = 4;
  const aPath = write('plan-diff-a.json', a);
  const bPath = write('plan-diff-b.json', b);
  const r = run([aPath, bPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.identical, false);
  assert.deepEqual(j.segments.added.map((x) => x.id), ['f99-new']);
  assert.deepEqual(j.segments.removed.map((x) => x.id), ['r01-card']);
  assert.equal(j.segments.changedHash.length, 1);
  assert.equal(j.segments.changedHash[0].id, 'r01-style');
  assert.equal(j.segments.changedHash[0].before, 'h02aaaaaaaaaaaaa');
  assert.equal(j.segments.changedHash[0].after, 'h02bbbbbbbbbbbbb');
  assert.equal(j.segments.changedHash[0].renderHashBefore, null);
  assert.equal(j.segments.changedHash[0].renderHashAfter, 'r02bbbbbbbbbbbbb');
  const byPath = new Map(j.fields.map((f) => [f.path, f]));
  assert.deepEqual(byPath.get('segments[id=r01-style].hash'), { path: 'segments[id=r01-style].hash', op: 'changed', before: 'h02aaaaaaaaaaaaa', after: 'h02bbbbbbbbbbbbb' });
  assert.equal(byPath.get('segments[id=r01-card].hash').op, 'removed');
  assert.equal(byPath.get('segments[id=f99-new].hash').op, 'added');
  assert.deepEqual(j.summary.duration, { before: 18, after: 18.5, delta: 0.5 });
  assert.deepEqual(j.summary.frames, { before: 540, after: 555, delta: 15 });
  // HTML 报告同样指出段 hash 变化
  const htmlPath = path.join(tmp, 'plan-diff.html');
  const rh = run([aPath, bPath, '--out', htmlPath]);
  assert.equal(rh.status, 0, rh.stderr);
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(html.includes('r01-style') && html.includes('h02bbbbbbbbbbbbb'), 'HTML 含 hash 变化段');
  assert.ok(html.includes('f99-new'), 'HTML 含新增段');
  assert.ok(html.includes('r01-card'), 'HTML 含删除段');
  assert.equal(/https?:\/\//i.test(html), false, 'plan HTML 无 http(s):// 外链');
});

test('plan / spec 混比：kind 分别识别，不崩且给出 summary', () => {
  const specPath = FIXTURE;
  const planPath = write('plan-mix.json', makePlan());
  const r = run([specPath, planPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.a.kind, 'spec');
  assert.equal(j.b.kind, 'plan');
  assert.equal(j.identical, false);
  assert.equal(typeof j.summary.duration.before, 'number');
  assert.equal(typeof j.summary.duration.after, 'number');
});

/* ── 库级 helpers ─────────────────────────────────────────────────────── */

test('flattenDoc 路径语法对齐 overrides（rounds[id=r01].style.copy.title / [0] / 原始数组叶子）', () => {
  const spec = baseSpec();
  const flat = vd.flattenDoc(spec);
  assert.equal(flat.get('rounds[id=r01].style.copy.title'), '扁平插画');
  assert.equal(flat.get('meta.title'), '纯代码卡点视频 · 41 秒');
  assert.deepEqual(flat.get('flash.words'), ['纯代码', '逐帧渲', '可复现', '零模型']);
  const generic = vd.flattenDoc({ list: [{ a: 1 }, { a: 2 }] });
  assert.equal(generic.get('list[0].a'), 1);
  assert.equal(generic.get('list[1].a'), 2);
  assert.equal(vd.detectKind(spec), 'spec');
  assert.equal(vd.detectKind(makePlan()), 'plan');
  assert.equal(vd.detectKind({ hello: 1 }), 'generic');
});

test('diffDocs 纯函数：同一对象 identical=true；无差异文本含 identical: yes', () => {
  const spec = baseSpec();
  const d = vd.diffDocs(spec, structuredClone(spec), { aPath: 'a', bPath: 'b' });
  assert.equal(d.identical, true);
  assert.match(vd.renderText(d), /identical: yes/);
});

/* ── 退出码 / 错误路径 ───────────────────────────────────────────────── */

test('退出码：缺参数/单参数/未知 flag/--out 缺值 → 2；--help → 0', () => {
  assert.equal(run([]).status, 2);
  assert.equal(run([FIXTURE]).status, 2);
  const bogus = run([FIXTURE, FIXTURE, '--bogus']);
  assert.equal(bogus.status, 2);
  assert.match(bogus.stderr, /E_USAGE/);
  const noVal = run([FIXTURE, FIXTURE, '--out']);
  assert.equal(noVal.status, 2);
  assert.match(noVal.stderr, /E_USAGE/);
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
});

test('退出码：读取/解析失败 → 10（E_READ），不写 --out', () => {
  const missing = run([path.join(tmp, 'nope.json'), FIXTURE]);
  assert.equal(missing.status, 10);
  assert.match(missing.stderr, /E_READ/);
  const bad = write('bad.json', '{broken');
  const out = path.join(tmp, 'bad-out.html');
  const r = run([FIXTURE, bad, '--out', out]);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /E_READ/);
  assert.equal(fs.existsSync(out), false, '读取失败不得写 --out');
  const arr = write('arr.json', '[1,2,3]');
  assert.equal(run([FIXTURE, arr]).status, 10);
});

console.log(`Ran ${passed + failed} tests`);
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
