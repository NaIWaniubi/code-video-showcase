#!/usr/bin/env node
/**
 * test-theme-tokens.mjs — C3 主题 token 导入（scripts/theme.mjs）纯 Node 回归。
 *
 *   node scripts/test-theme-tokens.mjs
 *
 * 覆盖：DTCG 嵌套 / 平铺 / 别名 / srgb 对象解析；非法 accent 与读失败的错误码；
 * patch 形状（overrides v1）可直接 applyOverrides 且 normalizeSpec+validateSpec 0 error；
 * CLI dry-run / --out / --apply（合并已有 overrides、重复导入不堆叠、保留其它条目）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const theme = await load('scripts/theme.mjs');
const { normalizeSpec, validateSpec, normalizeAccentOverride } = await load('templates/spec.mjs');
const { applyOverrides, readOverridesFile } = await load('lib/overrides.mjs');

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-theme-tokens-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

const FIXTURE_TEXT = fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8');
const FIXTURE = JSON.parse(FIXTURE_TEXT);
const clone = (v) => JSON.parse(JSON.stringify(v));
const errorsOf = (spec) => validateSpec(normalizeSpec(spec)).filter((i) => i.level === 'error');
const write = (name, content) => {
  const p = path.join(tmp, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return p;
};
const runTheme = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/theme.mjs'), ...args], {
  cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true,
});

/* ── 解析：DTCG 嵌套 / 平铺 / 别名 / srgb ─────────────────────────────── */

test('DTCG 嵌套：color.accent.$value → accent；带 accentInk/accentSoft/name', () => {
  const doc = {
    color: {
      accent: { $value: '#d97757', $type: 'color', $description: '品牌主色' },
      accentInk: { $value: '#0e0e0d' },
      accentSoft: { $value: '#f0b49c' },
    },
    brand: { name: { $value: 'Acme Studio' } },
  };
  const ex = theme.extractThemeTokens(doc);
  assert.equal(ex.accentPath, 'color.accent');
  assert.equal(ex.normalized.accent, '#d97757');
  assert.equal(ex.accentInkPath, 'color.accentInk');
  assert.equal(ex.accentSoftPath, 'color.accentSoft');
  assert.deepEqual(ex.accentOverride, { accent: '#d97757', accentInk: '#0e0e0d', accentSoft: '#f0b49c' });
  assert.equal(ex.name, 'Acme Studio');
  assert.equal(ex.notes, '品牌主色');
});

test('DTCG 嵌套：只有 accent → override 是最简字符串，且经 normalizeAccentOverride 同值', () => {
  const ex = theme.extractThemeTokens({ color: { accent: { $value: '#AB12CD' } } });
  assert.equal(ex.accentPath, 'color.accent');
  assert.equal(ex.accentOverride, '#AB12CD');
  assert.deepEqual(normalizeAccentOverride('#AB12CD'), { accent: '#AB12CD' });
});

test('平铺 tokens：{"accent":"#6e9fae"} 与 3 位 #rgb', () => {
  assert.equal(theme.extractThemeTokens({ accent: '#6e9fae' }).accentOverride, '#6e9fae');
  assert.equal(theme.extractThemeTokens({ accent: '#abc' }).accentOverride, '#abc');
  const ex = theme.extractThemeTokens({ accent: '#d97757', accentInk: '#0e0e0d', name: 'Flat Co' });
  assert.deepEqual(ex.accentOverride, { accent: '#d97757', accentInk: '#0e0e0d' });
  assert.equal(ex.name, 'Flat Co');
});

test('DTCG 别名 {color.brand.primary} 解析；带 .$value 后缀也行', () => {
  const doc = {
    color: {
      brand: { primary: { $value: '#2456d6' } },
      accent: { $value: '{color.brand.primary}' },
      accentSoft: { $value: '{color.brand.primary.$value}' },
    },
  };
  const ex = theme.extractThemeTokens(doc);
  assert.deepEqual(ex.accentOverride, { accent: '#2456d6', accentSoft: '#2456d6' });
  assert.equal(ex.accentSoftPath, 'color.accentSoft');
});

test('DTCG srgb 颜色对象（components）/ {hex} 对象', () => {
  const a = theme.extractThemeTokens({ color: { accent: { $value: { colorSpace: 'srgb', components: [1, 0.5, 0] } } } });
  assert.equal(a.accentOverride, '#ff8000');
  const b = theme.extractThemeTokens({ color: { accent: { $value: { hex: '#112233' } } } });
  assert.equal(b.accentOverride, '#112233');
});

test('accentInk/accentSoft 不会误当主 accent；color.accent.ink 也可识别', () => {
  const doc = { color: { accent: { $value: '#d97757' }, 'accent-ink': { $value: '#111111' }, 'accent-soft': { $value: '#ffccbb' } } };
  const ex = theme.extractThemeTokens(doc);
  assert.equal(ex.accentPath, 'color.accent');
  assert.deepEqual(ex.accentOverride, { accent: '#d97757', accentInk: '#111111', accentSoft: '#ffccbb' });
});

test('非法/缺失 accent → E_THEME_TOKEN（不静默回退）', () => {
  const bads = [
    {},
    { color: { bg: { $value: '#ffffff' } } },
    { accent: 'red' },
    { accent: '#12' },
    { accent: '#d97757ff' },
    { color: { accent: { $value: 'rgb(217,119,87)' } } },
    { accent: 'nope', accentInk: '#ffffff' },
    { accent: '{color.missing}' },
    { accent: '{a}', a: '{accent}' },
  ];
  for (const doc of bads) {
    assert.throws(
      () => theme.extractThemeTokens(doc),
      (e) => e.code === 'E_THEME_TOKEN',
      `expected E_THEME_TOKEN for ${JSON.stringify(doc)}`,
    );
  }
  assert.throws(() => theme.flattenTokens([]), (e) => e.code === 'E_THEME_TOKEN');
});

/* ── patch 构建 / 应用 ────────────────────────────────────────────────── */

test('patch 形状符合 overrides v1，applyOverrides 后 normalizeSpec+validateSpec 0 error', () => {
  const before = JSON.stringify(FIXTURE);
  const ex = theme.extractThemeTokens({ color: { accent: { $value: '#00a3a3' } } });
  const patch = theme.buildThemePatch(ex, { sourceFile: 'tokens.json' });
  assert.equal(patch.version, 1);
  assert.ok(Array.isArray(patch.items));
  assert.equal(patch.items[0].op, 'set');
  assert.equal(patch.items[0].path, 'look.accentOverride');
  assert.equal(patch.items[0].value, '#00a3a3');

  const res = applyOverrides(FIXTURE, patch);
  assert.deepEqual(res.warnings, []);
  assert.equal(res.applied.length, patch.items.length);
  assert.equal(res.spec.look.accentOverride, '#00a3a3');
  const errors = errorsOf(res.spec);
  assert.deepEqual(errors, [], JSON.stringify(errors));
  assert.equal(JSON.stringify(FIXTURE), before, 'fixture 不可被就地修改');
  assert.equal(theme.applyThemePatchToSpec(FIXTURE, patch).introduced.length, 0);
});

test('带 notes/description 时追加 meta.notes，应用后仍 0 error', () => {
  const ex = theme.extractThemeTokens({
    color: { accent: { $value: '#d97757', $description: '品牌主色 #d97757' } },
  });
  const patch = theme.buildThemePatch(ex, { sourceFile: 'theme.tokens.json' });
  assert.deepEqual(patch.items.map((i) => i.path), ['look.accentOverride', 'meta.notes']);
  assert.equal(patch.items[1].value, '品牌主色 #d97757');
  const res = applyOverrides(FIXTURE, patch);
  assert.deepEqual(res.warnings, []);
  assert.equal(res.spec.meta.notes, '品牌主色 #d97757');
  assert.deepEqual(errorsOf(res.spec), []);
});

test('mergeThemeOverrides：保留已有其它条目，同 path 旧条目被替换而非堆叠', () => {
  const existing = {
    version: 1,
    items: [
      { id: 'ov-1', op: 'set', path: 'meta.cta', value: '保留 CTA', by: 'user' },
      { id: 'ov-2', op: 'set', path: 'look.accentOverride', value: '#000000', by: 'user' },
    ],
  };
  const ex1 = theme.extractThemeTokens({ accent: '#336699' });
  const patch1 = theme.buildThemePatch(ex1);
  const merged1 = theme.mergeThemeOverrides(existing, patch1);
  assert.equal(merged1.items.length, 2);
  assert.equal(merged1.items[0].path, 'meta.cta');
  assert.equal(merged1.items[0].value, '保留 CTA');
  assert.equal(merged1.items[1].path, 'look.accentOverride');
  assert.equal(merged1.items[1].value, '#336699');

  const ex2 = theme.extractThemeTokens({ accent: '#abcdef' });
  const merged2 = theme.mergeThemeOverrides(merged1, theme.buildThemePatch(ex2));
  assert.equal(merged2.items.length, 2, '重复导入不得堆叠');
  assert.equal(merged2.items[1].value, '#abcdef');
  assert.equal(merged2.items[0].value, '保留 CTA');

  // 上一次 theme-token 写的 notes 在新 token 没带 notes 时被清掉；用户条目不动
  const withNotes = {
    version: 1,
    items: [
      { id: 'ov-1', op: 'set', path: 'meta.cta', value: '保留 CTA', by: 'user' },
      { id: 'theme-accent', op: 'set', path: 'look.accentOverride', value: '#111111', by: 'theme-token' },
      { id: 'theme-notes', op: 'set', path: 'meta.notes', value: '旧主题备注', by: 'theme-token' },
    ],
  };
  const merged3 = theme.mergeThemeOverrides(withNotes, theme.buildThemePatch(ex2));
  assert.deepEqual(merged3.items.map((i) => i.path), ['meta.cta', 'look.accentOverride']);
  assert.equal(merged3.items[0].value, '保留 CTA');
});

/* ── CLI ──────────────────────────────────────────────────────────────── */

test('CLI dry-run --json：exit 0、不写任何文件、返回 patch 与校验结果', () => {
  const tokens = write('dry/tokens.json', { color: { accent: { $value: '#336699' } } });
  const dir = path.join(tmp, 'dry');
  const spec = write('dry/project.spec.json', FIXTURE_TEXT);
  const r = runTheme(['import', tokens, '--spec', spec, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.dryRun, true);
  assert.equal(j.accent, '#336699');
  assert.equal(j.patch.version, 1);
  assert.equal(j.validation.errors, 0);
  assert.equal(fs.existsSync(path.join(dir, 'overrides.json')), false, 'dry-run 不得写 overrides.json');
  assert.equal(fs.existsSync(path.join(dir, 'patch.json')), false, 'dry-run 不得写 patch');
  const applied = applyOverrides(FIXTURE, j.patch);
  assert.equal(applied.spec.look.accentOverride, '#336699');
  assert.deepEqual(errorsOf(applied.spec), []);
});

test('CLI --out：写出 overrides v1 patch 文件，可直接 applyOverrides', () => {
  const tokens = write('outcase/tokens.json', { color: { accent: { $value: '#2456d6' }, accentInk: { $value: '#f7f8fa' } } });
  const spec = write('outcase/project.spec.json', FIXTURE_TEXT);
  const outFile = path.join(tmp, 'outcase', 'theme.patch.json');
  const r = runTheme(['import', tokens, '--spec', spec, '--out', outFile, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.wrotePatch, outFile);
  const patch = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.deepEqual(Object.keys(patch).sort(), ['items', 'version']);
  assert.equal(patch.version, 1);
  const res = applyOverrides(FIXTURE, patch);
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.spec.look.accentOverride, { accent: '#2456d6', accentInk: '#f7f8fa' });
  assert.deepEqual(errorsOf(res.spec), []);
  assert.equal(fs.existsSync(path.join(tmp, 'outcase', 'overrides.json')), false, '--out 不碰 overrides.json');
});

test('CLI --apply：合并已有 overrides.json（保留其它条目、替换旧 accent、重复导入不堆叠）', () => {
  const dir = path.join(tmp, 'applycase');
  const spec = write('applycase/project.spec.json', FIXTURE_TEXT);
  const overridesFile = path.join(dir, 'overrides.json');
  write('applycase/overrides.json', {
    version: 1,
    items: [
      { id: 'ov-1', op: 'set', path: 'meta.cta', value: '保留 CTA', by: 'user' },
      { id: 'ov-2', op: 'set', path: 'look.accentOverride', value: '重复导入不得堆叠旧值', by: 'user' },
    ],
  });
  const tokens = write('applycase/tokens.json', {
    color: {
      accent: { $value: '#336699', $description: '导入的强调色' },
      accentInk: { $value: '#ffffff' },
    },
  });
  let r = runTheme(['import', tokens, '--spec', spec, '--apply', '--json']);
  assert.equal(r.status, 0, r.stderr);
  let j = JSON.parse(r.stdout);
  assert.equal(j.applied, true);
  assert.equal(j.overridesFile, overridesFile);
  assert.ok(fs.existsSync(overridesFile));
  let doc = readOverridesFile(overridesFile);
  assert.equal(doc.items.filter((i) => i.path === 'look.accentOverride').length, 1);
  assert.equal(doc.items.find((i) => i.path === 'meta.cta').value, '保留 CTA');
  assert.equal(doc.items.find((i) => i.path === 'meta.notes').value, '导入的强调色');
  let applied = applyOverrides(FIXTURE, doc);
  assert.deepEqual(applied.warnings, []);
  assert.deepEqual(applied.spec.look.accentOverride, { accent: '#336699', accentInk: '#ffffff' });
  assert.equal(applied.spec.meta.cta, '保留 CTA');
  assert.equal(applied.spec.meta.notes, '导入的强调色');
  assert.deepEqual(errorsOf(applied.spec), []);

  // 换一个 token 再导入：条目数不增、旧 accent 被替换、其它条目仍在
  const tokens2 = write('applycase/tokens2.json', { color: { accent: { $value: '#abcdef', $description: '导入的强调色' }, accentInk: { $value: '#0e0e0d' } } });
  r = runTheme(['import', tokens2, '--spec', spec, '--apply', '--json']);
  assert.equal(r.status, 0, r.stderr);
  j = JSON.parse(r.stdout);
  doc = readOverridesFile(overridesFile);
  assert.equal(doc.items.filter((i) => i.path === 'look.accentOverride').length, 1);
  assert.equal(doc.items.filter((i) => i.path === 'meta.notes').length, 1);
  assert.equal(doc.items.find((i) => i.path === 'meta.cta').value, '保留 CTA');
  assert.deepEqual(doc.items.find((i) => i.path === 'look.accentOverride').value, { accent: '#abcdef', accentInk: '#0e0e0d' });
  assert.equal(j.overridesCount, doc.items.length);
  applied = applyOverrides(FIXTURE, doc);
  assert.deepEqual(errorsOf(applied.spec), []);
});

test('CLI 错误码：读/解析失败 → E_THEME_READ；非法 accent → E_THEME_TOKEN；均非零退出', () => {
  const spec = write('errcase/project.spec.json', FIXTURE_TEXT);
  const goodTokens = write('errcase/good.json', { accent: '#d97757' });
  const badJson = write('errcase/broken.json', '{not json');
  const badAccent = write('errcase/bad-accent.json', { accent: 'tomato' });
  const noAccent = write('errcase/no-accent.json', { color: { bg: '#ffffff' } });

  let r = runTheme(['import', path.join(tmp, 'errcase', 'missing.json'), '--spec', spec, '--json']);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /E_THEME_READ/);
  assert.equal(JSON.parse(r.stdout).code, 'E_THEME_READ');

  r = runTheme(['import', badJson, '--spec', spec]);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /E_THEME_READ/);

  r = runTheme(['import', goodTokens, '--spec', path.join(tmp, 'errcase', 'missing-spec.json')]);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /E_THEME_READ/);

  r = runTheme(['import', badAccent, '--spec', spec, '--json']);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /E_THEME_TOKEN/);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, false);
  assert.equal(j.code, 'E_THEME_TOKEN');

  r = runTheme(['import', noAccent, '--spec', spec]);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /E_THEME_TOKEN/);
  assert.equal(fs.existsSync(path.join(tmp, 'errcase', 'overrides.json')), false);
});

test('CLI 用法：--help exit 0；未知子命令 / 缺 --spec → exit 2；dry-run 输出含 patch', () => {
  let r = runTheme(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage: node scripts\/theme\.mjs import/);

  r = runTheme(['bogus']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /E_UNKNOWN_SUBCOMMAND/);

  const tokens = write('usage/tokens.json', { accent: '#d97757' });
  r = runTheme(['import', tokens]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /E_USAGE/);

  const spec = write('usage/project.spec.json', FIXTURE_TEXT);
  r = runTheme(['import', tokens, '--spec', spec]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /look\.accentOverride/);
  assert.match(r.stdout, /\[dry-run\]/);
});

test('确定性：同一 token 两次导入 patch / digest 完全一致', () => {
  const tokens = write('det/tokens.json', {
    color: {
      accent: { $value: '#d97757', $description: '主色' },
      accentInk: { $value: '#0e0e0d' },
      accentSoft: { $value: '#f0b49c' },
    },
    brand: { name: { $value: 'Acme' } },
  });
  const spec = write('det/project.spec.json', FIXTURE_TEXT);
  const a = JSON.parse(runTheme(['import', tokens, '--spec', spec, '--json']).stdout);
  const b = JSON.parse(runTheme(['import', tokens, '--spec', spec, '--json']).stdout);
  assert.deepEqual(a.patch, b.patch);
  assert.equal(a.patchDigest, b.patchDigest);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
