#!/usr/bin/env node
/**
 * test-batch.mjs — E3 CSV 数据驱动批产（scripts/batch.mjs）纯 Node 回归。
 *
 *   node scripts/test-batch.mjs
 *
 * 覆盖：CSV 解析（BOM / CRLF / 引号转义 / 引号内逗号与换行 / 空行 / 错误）；
 * 列映射与 set:<path>；主题非法 / 时长冲突 / 坏路径 / 坏 accent 的行级隔离（failures.json）；
 * 重名 slug（-2）与非法字符清理；manifest（行→目录→摘要→sha256）；--limit / --dry-run /
 * 相对 --out 的 render.outDir；读/模板/用法错误码；确定性（二次运行逐字节一致）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const batch = await load('scripts/batch.mjs');
const { normalizeSpec, validateSpec } = await load('templates/spec.mjs');
const { THEME_IDS } = await load('templates/themes.js');

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-batch-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

const FIXTURE_TEXT = fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8');
const FIXTURE = JSON.parse(FIXTURE_TEXT);
const clone = (v) => JSON.parse(JSON.stringify(v));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const errorsOf = (spec) => validateSpec(normalizeSpec(spec)).filter((i) => i.level === 'error');
const write = (rel, content) => {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
};
const runBatch = (args, opts = {}) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/batch.mjs'), ...args], {
  cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true, ...opts,
});

/* ── CSV 解析 ─────────────────────────────────────────────────────────── */

test('parseCsv：BOM + CRLF + 引号内逗号/转义 ""/换行 + 空行跳过 + 未引号字段去空白', () => {
  const csv = '\uFEFFname, title ,brand\r\n'
    + '"Spring, Launch","新品 ""首发""","Acme, Inc"\r\n'
    + '\r\n'
    + '  padded  ,"multi\nline",plain\r\n'
    + '\r\n';
  const { header, rows } = batch.parseCsv(csv);
  assert.deepEqual(header, ['name', 'title', 'brand']);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].line, 2);
  assert.deepEqual(rows[0].values, { name: 'Spring, Launch', title: '新品 "首发"', brand: 'Acme, Inc' });
  assert.equal(rows[1].line, 4, '空行也占物理行号');
  assert.deepEqual(rows[1].values, { name: 'padded', title: 'multi\nline', brand: 'plain' });
  assert.deepEqual(rows[1].cells, ['padded', 'multi\nline', 'plain']);
});

test('parseCsv：行尾多逗号 / 少列 / 多列 extraCells / 纯 CR 行尾', () => {
  const { header, rows } = batch.parseCsv('a,b,c\r1,2\r1,2,3,EXTRA\r1,2,\r');
  assert.deepEqual(header, ['a', 'b', 'c']);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0].values, { a: '1', b: '2', c: '' });
  assert.deepEqual(rows[1].extraCells, ['EXTRA']);
  assert.deepEqual(rows[2].values, { a: '1', b: '2', c: '' });
  assert.deepEqual(rows[2].extraCells, []);
});

test('parseCsv：结构错误 → E_BATCH_READ（未闭合引号 / 重复列 / 空表头 / 危险列名 / 闭引号后杂字 / 空文档）', () => {
  const bads = [
    'a,b\n"oops,1\n',
    'a,a\n1,2\n',
    'a,,c\n1,2,3\n',
    '__proto__,b\n1,2\n',
    'a,b\n"x"y,1\n',
    '',
    '  \r\n\r\n',
  ];
  for (const text of bads) {
    assert.throws(() => batch.parseCsv(text), (e) => e.code === 'E_BATCH_READ', JSON.stringify(text));
  }
});

/* ── slug / 值解析 / 行 spec 构建 ─────────────────────────────────────── */

test('slugify：非法字符清理、CJK 保留、空 → row-N、保留设备名、长度上限', () => {
  assert.equal(batch.slugify('Spring Launch'), 'spring-launch');
  assert.equal(batch.slugify('  A/B:C*?<>|"  '), 'a-b-c');
  assert.equal(batch.slugify('春季 发布'), '春季-发布');
  assert.equal(batch.slugify('', 7), 'row-7');
  assert.equal(batch.slugify('!!!', 3), 'row-3');
  assert.equal(batch.slugify('CON'), 'row-con');
  assert.equal(batch.slugify('x'.repeat(80)).length <= 48, true);
});

test('parseCellValue：JSON 优先，失败按字符串；#hex 保持字符串', () => {
  assert.equal(batch.parseCellValue('132'), 132);
  assert.equal(batch.parseCellValue('1.5'), 1.5);
  assert.equal(batch.parseCellValue('true'), true);
  assert.deepEqual(batch.parseCellValue('{"accent":"#fff"}'), { accent: '#fff' });
  assert.deepEqual(batch.parseCellValue('[1,2]'), [1, 2]);
  assert.equal(batch.parseCellValue('"quoted"'), 'quoted');
  assert.equal(batch.parseCellValue('#d97757'), '#d97757');
  assert.equal(batch.parseCellValue('plain text'), 'plain text');
  assert.equal(batch.parseCellValue('hello, world'), 'hello, world');
});

test('buildRowSpec：固定列 + set:<path>；主题非法 / 坏路径 / 时长冲突各自报错', () => {
  const base = normalizeSpec(FIXTURE);
  const row = {
    values: {
      name: 'Row A',
      title: '标题 A',
      brand: 'Brand A',
      cta: 'CTA',
      theme: 'terminal-phosphor',
      accentOverride: '#57f28f',
      duration: '41',
      'set:rounds[id=r01].style.copy.title': '行覆盖标题',
      'set:audio.bpm': '132',
    },
  };
  const ok = batch.buildRowSpec(base, row);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.slugSource, 'Row A');
  assert.equal(ok.spec.meta.name, 'Row A');
  assert.equal(ok.spec.meta.title, '标题 A');
  assert.equal(ok.spec.meta.brand, 'Brand A');
  assert.equal(ok.spec.meta.cta, 'CTA');
  assert.equal(ok.spec.look.theme, 'terminal-phosphor');
  assert.equal(ok.spec.look.accentOverride, '#57f28f');
  assert.equal(ok.spec.format.duration, 41);
  assert.equal(ok.spec.rounds[0].style.copy.title, '行覆盖标题');
  assert.equal(ok.spec.audio.bpm, 132);
  assert.deepEqual(errorsOf(ok.spec), []);

  const badTheme = batch.buildRowSpec(base, { values: { name: 'x', theme: 'not-a-theme' } });
  assert.equal(badTheme.ok, false);
  assert.equal(badTheme.errors[0].code, 'E_THEME_UNKNOWN');
  assert.match(badTheme.errors[0].message, /known: coral-noir/);

  const badPath = batch.buildRowSpec(base, { values: { 'set:rounds[id=r99].style.copy.title': 'x' } });
  assert.equal(badPath.ok, false);
  assert.equal(badPath.errors[0].code, 'E_OVERRIDE_PATH');

  const badDuration = batch.buildRowSpec(base, { values: { duration: '30' } });
  assert.equal(badDuration.ok, false);
  assert.equal(badDuration.errors[0].code, 'E_DURATION');

  const badAccent = batch.buildRowSpec(base, { values: { accentOverride: 'tomato' } });
  assert.equal(badAccent.ok, false);
  assert.equal(badAccent.errors[0].code, 'E_ACCENT');

  assert.deepEqual(THEME_IDS.length, 17);
});

/* ── CLI：混合好行/坏行 ──────────────────────────────────────────────── */

const MIXED_CSV = '\uFEFFname,title,brand,cta,theme,accentOverride,duration,set:rounds[id=r01].style.copy.title,set:audio.bpm,note,set:rounds[id=r99].style.copy.title\r\n'
  + '"Spring, Launch","新品 ""首发""","Acme, Inc",现在试试,cyber-neon,#00a3a3,41,标题一,132,hello\r\n'
  + 'Bad Theme,坏主题,品牌C,,nope,,41,,,\r\n'
  + 'Same Name,同名,品牌A,,amber-noir,"{ ""accent"": ""#c9a45a"", ""accentInk"": ""#0c0a08"" }",41,标题二,,\r\n'
  + '\r\n'
  + 'Same Name,同名2,品牌B,,ice-minimal,,41,标题三,,\r\n'
  + 'Bad Duration,坏时长,品牌D,,coral-noir,,30,,,\r\n'
  + 'Bad Path,坏路径,品牌E,,coral-noir,,41,,,,坏路径值\r\n'
  + 'Bad Accent,坏配色,品牌F,,coral-noir,tomato,41,,,\r\n';

test('CLI 混合批：好行产出 + 坏行隔离（failures.json 保留行号/物理行/原因/错误码）+ manifest sha256', () => {
  const dir = path.join(tmp, 'mixed');
  const csv = write('mixed/data.csv', MIXED_CSV);
  const template = write('mixed/template.json', FIXTURE_TEXT);
  const out = path.join(dir, 'out');
  const r = runBatch([csv, '--template', template, '--out', out, '--json']);
  assert.equal(r.status, 10, `expected exit 10 on partial failures, got ${r.status}: ${r.stderr}`);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, false);
  assert.equal(j.total, 7);
  assert.equal(j.succeeded, 3);
  assert.equal(j.failed, 4);
  assert.deepEqual(j.ignoredColumns, ['note']);

  // 目录：3 个好行 + 清单；失败行无目录
  const entries = fs.readdirSync(out).sort();
  assert.deepEqual(entries, ['failures.json', 'manifest.json', 'same-name', 'same-name-2', 'spring-launch']);

  // 第 1 行：引号转义 / JSON 数字 / set 路径
  const spec1 = JSON.parse(fs.readFileSync(path.join(out, 'spring-launch', 'project.spec.json'), 'utf8'));
  assert.equal(spec1.meta.name, 'Spring, Launch');
  assert.equal(spec1.meta.title, '新品 "首发"');
  assert.equal(spec1.meta.brand, 'Acme, Inc');
  assert.equal(spec1.meta.cta, '现在试试');
  assert.equal(spec1.look.theme, 'cyber-neon');
  assert.equal(spec1.look.accentOverride, '#00a3a3');
  assert.equal(spec1.format.duration, 41);
  assert.equal(spec1.rounds[0].style.copy.title, '标题一');
  assert.equal(spec1.audio.bpm, 132);
  assert.equal(typeof spec1.audio.bpm, 'number');
  assert.deepEqual(errorsOf(spec1), []);

  // 重名 slug：Same Name → same-name / same-name-2；JSON accentOverride 单元格（带引号 CSV）
  const spec3 = JSON.parse(fs.readFileSync(path.join(out, 'same-name', 'project.spec.json'), 'utf8'));
  assert.deepEqual(spec3.look.accentOverride, { accent: '#c9a45a', accentInk: '#0c0a08' });
  assert.equal(spec3.look.theme, 'amber-noir');
  assert.equal(spec3.meta.name, 'Same Name');
  const spec4 = JSON.parse(fs.readFileSync(path.join(out, 'same-name-2', 'project.spec.json'), 'utf8'));
  assert.equal(spec4.look.theme, 'ice-minimal');
  assert.equal(spec4.meta.title, '同名2');
  assert.deepEqual(errorsOf(spec3), []);
  assert.deepEqual(errorsOf(spec4), []);

  // manifest：行 → 目录 → 摘要 → sha256（与磁盘字节一致）
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.generatedBy, 'scripts/batch.mjs');
  assert.equal(manifest.total, 7);
  assert.equal(manifest.succeeded, 3);
  assert.equal(manifest.failed, 4);
  assert.equal(manifest.templateSha256, sha256(fs.readFileSync(template)));
  assert.deepEqual(manifest.ignoredColumns, ['note']);
  assert.deepEqual(manifest.rows.map((x) => x.row), [1, 3, 4]);
  assert.deepEqual(manifest.rows.map((x) => x.slug), ['spring-launch', 'same-name', 'same-name-2']);
  for (const row of manifest.rows) {
    assert.equal(row.specPath, `${row.slug}/project.spec.json`);
    const bytes = fs.readFileSync(path.join(out, row.slug, 'project.spec.json'));
    assert.equal(row.sha256, sha256(bytes), `sha256 mismatch for ${row.slug}`);
    const spec = JSON.parse(bytes.toString('utf8'));
    assert.equal(row.summary.name, spec.meta.name);
    assert.equal(row.summary.title, spec.meta.title);
    assert.equal(row.summary.brand, spec.meta.brand);
    assert.equal(row.summary.cta, spec.meta.cta);
    assert.equal(row.summary.theme, spec.look.theme);
    assert.deepEqual(row.summary.accentOverride, spec.look.accentOverride);
    assert.equal(row.summary.duration, spec.format.duration);
    assert.equal(row.summary.rounds, spec.rounds.length);
  }
  assert.equal(manifest.rows[0].line, 2);
  assert.equal(manifest.rows[1].line, 4);
  assert.equal(manifest.rows[2].line, 6);

  // failures.json：行号 / 物理行 / 原因 / 错误码
  const fdoc = JSON.parse(fs.readFileSync(path.join(out, 'failures.json'), 'utf8'));
  assert.equal(fdoc.failed, 4);
  assert.deepEqual(fdoc.failures.map((f) => f.row), [2, 5, 6, 7]);
  assert.deepEqual(fdoc.failures.map((f) => f.line), [3, 7, 8, 9]);
  assert.deepEqual(fdoc.failures.map((f) => f.code), ['E_THEME_UNKNOWN', 'E_DURATION', 'E_OVERRIDE_PATH', 'E_ACCENT']);
  for (const f of fdoc.failures) {
    assert.equal(typeof f.reason, 'string');
    assert.ok(f.reason.includes(f.code), f.reason);
    assert.ok(Array.isArray(f.errors) && f.errors.length >= 1);
  }
  assert.match(fdoc.failures[0].reason, /unknown theme "nope"/);
  assert.match(fdoc.failures[1].reason, /duration/i);
  assert.match(fdoc.failures[2].reason, /no element with id=r99|missing/i);
  assert.match(fdoc.failures[3].reason, /accentOverride/i);

  // --json 输出的 failures 与 failures.json 一致
  assert.deepEqual(j.failures, fdoc.failures);
  assert.deepEqual(j.manifest, manifest);
});

/* ── 全绿批 + 确定性 + 重名/非法字符 slug ─────────────────────────────── */

test('CLI 全绿批：exit 0、failures.json 为空数组、重名 slug -2、非法字符清理、二次运行逐字节一致', () => {
  const dir = path.join(tmp, 'good');
  const csvText = 'name,title,theme,duration\r\nAlpha,甲,claude-light,41\r\nAlpha,乙,coral-noir,41\r\nA/B:C*?,丙,blueprint-stone,41\r\n';
  const csv = write('good/data.csv', csvText);
  const template = write('good/template.json', FIXTURE_TEXT);
  const out = path.join(dir, 'out');

  const r1 = runBatch([csv, '--template', template, '--out', out, '--json']);
  assert.equal(r1.status, 0, r1.stderr);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.ok, true);
  assert.equal(j1.succeeded, 3);
  assert.equal(j1.failed, 0);
  assert.deepEqual(j1.failures, []);
  assert.deepEqual(j1.rows.map((x) => x.slug), ['alpha', 'alpha-2', 'a-b-c']);
  const fdoc = JSON.parse(fs.readFileSync(path.join(out, 'failures.json'), 'utf8'));
  assert.deepEqual(fdoc.failures, []);
  assert.equal(fdoc.failed, 0);

  const snap = (root) => {
    const files = {};
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else files[path.relative(root, p).split(path.sep).join('/')] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(root);
    return files;
  };
  const first = snap(out);
  const manifest1 = fs.readFileSync(path.join(out, 'manifest.json'), 'utf8');

  const r2 = runBatch([csv, '--template', template, '--out', out, '--json']);
  assert.equal(r2.status, 0, r2.stderr);
  const second = snap(out);
  assert.deepEqual(Object.keys(second).sort(), Object.keys(first).sort());
  for (const key of Object.keys(first)) assert.equal(second[key], first[key], `non-deterministic file: ${key}`);
  assert.equal(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'), manifest1);

  for (const slug of ['alpha', 'alpha-2', 'a-b-c']) {
    const spec = JSON.parse(first[`${slug}/project.spec.json`]);
    assert.deepEqual(errorsOf(spec), []);
  }
  assert.equal(JSON.parse(first['alpha/project.spec.json']).look.theme, 'claude-light');
  assert.equal(JSON.parse(first['alpha-2/project.spec.json']).meta.title, '乙');
  assert.equal(JSON.parse(first['a-b-c/project.spec.json']).look.theme, 'blueprint-stone');
});

/* ── --limit / --dry-run / 相对 outDir ────────────────────────────────── */

test('CLI --limit 2：只处理前 2 行（坏行在 limit 之外不参与），csvRows 仍报总行数', () => {
  const dir = path.join(tmp, 'limit');
  const csv = write('limit/data.csv', 'name,theme\r\nOne,coral-noir\r\nTwo,amber-noir\r\nThree,not-a-theme\r\nFour,coral-noir\r\n');
  const template = write('limit/template.json', FIXTURE_TEXT);
  const out = path.join(dir, 'out');
  const r = runBatch([csv, '--template', template, '--out', out, '--limit', '2', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.total, 2);
  assert.equal(j.csvRows, 4);
  assert.equal(j.succeeded, 2);
  assert.deepEqual(j.rows.map((x) => x.slug), ['one', 'two']);
  assert.equal(j.manifest.csvRows, 4);
  assert.equal(j.manifest.limit, 2);
  assert.deepEqual(fs.readdirSync(out).sort(), ['failures.json', 'manifest.json', 'one', 'two']);
});

test('CLI --dry-run：不写盘（out 目录不创建），--json 返回将产出的行与 sha256', () => {
  const dir = path.join(tmp, 'dry');
  const csv = write('dry/data.csv', 'name,theme\r\nOne,coral-noir\r\nTwo,amber-noir\r\n');
  const template = write('dry/template.json', FIXTURE_TEXT);
  const out = path.join(dir, 'out-should-not-exist');
  const r = runBatch([csv, '--template', template, '--out', out, '--dry-run', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.dryRun, true);
  assert.equal(j.succeeded, 2);
  assert.equal(j.failed, 0);
  assert.deepEqual(j.rows.map((x) => x.slug), ['one', 'two']);
  for (const row of j.rows) assert.match(row.sha256, /^[a-f0-9]{64}$/);
  assert.equal(j.manifest.row, undefined);
  assert.equal(j.manifest.rows.length, 2);
  assert.equal(fs.existsSync(out), false, 'dry-run 不得创建输出目录');
});

test('CLI 相对 --out：每行 spec.render.outDir = <out>/<slug> 且仍通过校验', () => {
  const dir = path.join(tmp, 'rel');
  fs.mkdirSync(dir, { recursive: true });
  write('rel/data.csv', 'name,title\r\nRel One,相对输出\r\n');
  write('rel/template.json', FIXTURE_TEXT);
  const r = runBatch(['data.csv', '--template', 'template.json', '--out', 'out/batch', '--json'], { cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.manifest.out, 'out/batch');
  const spec = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'batch', 'rel-one', 'project.spec.json'), 'utf8'));
  assert.equal(spec.render.outDir, 'out/batch/rel-one');
  assert.deepEqual(errorsOf(spec), []);
});

/* ── 错误路径 ─────────────────────────────────────────────────────────── */

test('CLI 错误码：CSV/模板读失败 → E_BATCH_READ；模板非法 → E_BATCH_TEMPLATE；--json 报 JSON', () => {
  const dir = path.join(tmp, 'err');
  const template = write('err/template.json', FIXTURE_TEXT);
  const csv = write('err/data.csv', 'name\r\nGood\r\n');
  let r = runBatch([path.join(dir, 'missing.csv'), '--template', template, '--out', path.join(dir, 'o1'), '--json']);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /E_BATCH_READ/);
  assert.equal(JSON.parse(r.stdout).code, 'E_BATCH_READ');

  const badJson = write('err/bad-template.json', '{oops');
  r = runBatch([csv, '--template', badJson, '--out', path.join(dir, 'o2'), '--json']);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /E_BATCH_READ/);
  assert.equal(JSON.parse(r.stdout).code, 'E_BATCH_READ');

  r = runBatch([csv, '--template', path.join(dir, 'missing-template.json'), '--out', path.join(dir, 'o3')]);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /E_BATCH_READ/);

  const badTemplate = clone(FIXTURE);
  badTemplate.look.theme = 'not-a-theme';
  const badTemplatePath = write('err/invalid-template.json', JSON.stringify(badTemplate));
  r = runBatch([csv, '--template', badTemplatePath, '--out', path.join(dir, 'o4'), '--json']);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /E_BATCH_TEMPLATE/);
  assert.equal(JSON.parse(r.stdout).code, 'E_BATCH_TEMPLATE');
  assert.equal(fs.existsSync(path.join(dir, 'o4')), false, '模板非法时不写产物');
});

test('CLI 用法错误 → exit 2；--help exit 0；多余单元格行被隔离', () => {
  const dir = path.join(tmp, 'usage');
  const template = write('usage/template.json', FIXTURE_TEXT);
  const csv = write('usage/data.csv', 'name,theme\r\nGood,coral-noir\r\nExtra,coral-noir,oops\r\n');
  let r = runBatch(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage: node scripts\/batch\.mjs/);

  r = runBatch([]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /E_USAGE/);

  r = runBatch([csv, '--out', path.join(dir, 'o')]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /E_USAGE/);

  r = runBatch([csv, '--template', template]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /E_USAGE/);

  r = runBatch([csv, '--template', template, '--out', path.join(dir, 'o'), '--limit', '0']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /E_USAGE/);

  r = runBatch([csv, '--template', template, '--out', path.join(dir, 'o'), '--limit', 'abc']);
  assert.equal(r.status, 2);

  r = runBatch([csv, '--template', template, '--out', path.join(dir, 'o'), '--bogus']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /E_USAGE/);

  // 多余单元格：该行隔离（E_BATCH_READ），好行照常产出
  const out = path.join(dir, 'extra');
  r = runBatch([csv, '--template', template, '--out', out, '--json']);
  assert.equal(r.status, 10);
  const j = JSON.parse(r.stdout);
  assert.equal(j.succeeded, 1);
  assert.equal(j.failed, 1);
  assert.equal(j.failures[0].row, 2);
  assert.equal(j.failures[0].code, 'E_BATCH_READ');
  assert.match(j.failures[0].reason, /cells/);
  assert.deepEqual(fs.readdirSync(out).sort(), ['failures.json', 'good', 'manifest.json']);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
