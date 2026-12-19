#!/usr/bin/env node
/**
 * test-import-otio.mjs — OTIO 导入（R3 往返）纯 Node 回归。
 *
 * 覆盖：
 *   - `cvs edit --otio` 导出 → import-otio → 新 spec 过 normalizeSpec+validateSpec，
 *     时长/轮数/段数/顺序与 fixture 一致；
 *   - 未知字段写 meta.notes；标准 OTIO（OTIO_SCHEMA/RationalTime）可读；非均匀时长；
 *   - `--spec` patch 模式：同文件空 diff、trim/drop/move/非均匀 的 patch 建议
 *     经 applyOverrides + normalizeSpec + validateSpec 后可校验；默认不写盘；
 *   - 错误：E_OTIO_READ / E_OTIO_FORMAT 非零退出、不落盘；unknown flag exit 2。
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
const specMod = await import(pathToFileURL(path.join(ROOT, 'templates/spec.mjs')).href);
const editKernel = await import(pathToFileURL(path.join(ROOT, 'scripts/lib/spec-edit.mjs')).href);
const overridesMod = await import(pathToFileURL(path.join(ROOT, 'lib/overrides.mjs')).href);
const importer = await import(pathToFileURL(path.join(ROOT, 'scripts/import-otio.mjs')).href);
const timelineCore = await import(pathToFileURL(path.join(ROOT, 'templates/timeline-core.mjs')).href);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-import-otio-'));
let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const baseSpec = () => read(FIXTURE);
const run = (args, opts = {}) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/import-otio.mjs'), ...args], {
  cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true, ...opts,
});
const editor = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/edit.mjs'), ...args], {
  cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true,
});
const errorsOf = (issues) => issues.filter((i) => i.level === 'error');
const assertValid = (raw, label) => {
  const spec = specMod.normalizeSpec(raw);
  const issues = specMod.validateSpec(spec);
  assert.deepEqual(errorsOf(issues).map((e) => `${e.code}@${e.path}`), [], label);
  return { spec, issues };
};

/** Mirror of scripts/edit.mjs --otio export shape (used for edited timelines). */
function writeOtioFor(spec, file) {
  const lay = editKernel.layoutSeconds(spec);
  const otio = {
    OTIO_VERSION: '0.15.0',
    metadata: { title: spec.meta?.title || spec.meta?.name || null, source: 'code-video-showcase' },
    name: 'spec.json',
    tracks: [{
      name: 'Video', kind: 'Video',
      children: lay.rows.map((row) => ({
        schema_name: 'Clip',
        name: row.id,
        source_range: { start_time: row.start, duration: row.end - row.start },
        target_range: null,
        metadata: { frame_rate: spec.format?.fps || 30, kind: row.kind },
      })),
    }],
  };
  fs.writeFileSync(file, JSON.stringify(otio, null, 2) + '\n');
  return otio;
}

/* ── 1) round-trip: fixture → cvs edit --otio → import-otio ─────────────── */
const baseOtioPath = path.join(tmp, 'mini.otio');
{
  const r = editor([FIXTURE, '--otio', baseOtioPath]);
  assert.equal(r.status, 0, (r.stderr || '') + (r.stdout || ''));
}
const baseOtio = read(baseOtioPath);

test('edit --otio 导出含 19 clips（opening/card/style/more/flash/ending）', () => {
  const clips = baseOtio.tracks[0].children;
  assert.equal(clips.length, 19);
  assert.equal(clips[0].name, '00-opening');
  assert.equal(clips[clips.length - 1].name, '99-ending');
  assert.equal(clips.filter((c) => c.metadata.kind === 'card').length, 6);
  assert.equal(clips.filter((c) => c.metadata.kind === 'flash').length, 4);
});

const roundSpecPath = path.join(tmp, 'round.spec.json');
let roundJson;
test('import-otio：fixture OTIO → 新 spec，duration/rounds/clips/segments 一致且合法', () => {
  const r = run([baseOtioPath, '--out', roundSpecPath, '--json']);
  assert.equal(r.status, 0, r.stderr);
  roundJson = JSON.parse(r.stdout);
  assert.equal(roundJson.ok, true);
  assert.equal(roundJson.mode, 'spec');
  assert.equal(roundJson.duration, 41);
  assert.equal(roundJson.rounds, 6);
  assert.equal(roundJson.clips, 19);
  assert.equal(roundJson.segments, 19);
  assert.equal(roundJson.notes.length, 0, '干净导出不应有 notes');
  assert.equal(roundJson.warnings.length, 0, `不应有 warnings: ${JSON.stringify(roundJson.warnings)}`);
  const imported = read(roundSpecPath);
  const { spec, issues } = assertValid(imported, 'round-trip spec');
  assert.deepEqual(issues, [], '归一化后的导入 spec 应零 issue');
  assert.equal(spec.format.duration, 41);
  assert.equal(spec.rounds.length, 6);
  assert.deepEqual(spec.structure, { opening: 8, round: 4, card: 1, ending: 6, moreCard: 1, flash: { count: 4, each: 0.5 } });
  assert.equal(spec.meta.title, baseOtio.metadata.title, 'title 从 OTIO metadata 带入');
  assert.equal(spec.rounds[0].id, 'r01');
  assert.equal(spec.rounds[5].id, 'r06');
  for (const p of [spec.opening.page, spec.ending.page, spec.rounds[0].card.page, spec.rounds[0].style.page, spec.flash.page]) {
    assert.equal(fs.existsSync(path.join(ROOT, p.split('?')[0])), true, `page exists: ${p}`);
  }
});

test('round-trip 段数与顺序一致：layoutSeconds 行 ids/kinds 与 OTIO clips 对齐', () => {
  const original = editKernel.layoutSeconds(baseSpec());
  const imported = specMod.normalizeSpec(read(roundSpecPath));
  const lay = editKernel.layoutSeconds(imported);
  assert.equal(lay.rows.length, original.rows.length);
  assert.deepEqual(lay.rows.map((r) => r.id), original.rows.map((r) => r.id));
  assert.deepEqual(lay.rows.map((r) => r.kind), original.rows.map((r) => r.kind));
  assert.ok(Math.abs(lay.total - 41) < 1e-6, `total=${lay.total}`);
  for (let i = 0; i < lay.rows.length; i++) {
    assert.ok(Math.abs(lay.rows[i].end - lay.rows[i].start - (original.rows[i].end - original.rows[i].start)) < 1e-6, `row ${i} duration`);
  }
});

test('导入确定性：同一 OTIO 两次输出逐字节一致', () => {
  const out2 = path.join(tmp, 'round2.spec.json');
  const r = run([baseOtioPath, '--out', out2]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(roundSpecPath, 'utf8'), fs.readFileSync(out2, 'utf8'));
});

/* ── 2) 未知字段 / 标准 OTIO / 非均匀时长 ────────────────────────────── */

test('未知字段写 meta.notes 不静默丢（顶层/剪片字段/剪片 metadata/Gap）', () => {
  const weird = JSON.parse(JSON.stringify(baseOtio));
  weird.metadata.customField = { hello: 'world' };
  weird.tracks[0].children[0].mystery = 42;
  weird.tracks[0].children[0].metadata.foo = 'bar';
  const res = importer.otioToSpec(weird, { fileName: 'weird.otio' });
  const notes = res.spec.meta.notes || [];
  assert.ok(Array.isArray(notes) && notes.length >= 3, JSON.stringify(notes));
  assert.ok(notes.some((n) => /customField/.test(n) && /hello/.test(n)), '顶层未知 metadata 保留');
  assert.ok(notes.some((n) => /clip "00-opening" unknown field "mystery"/.test(n)), 'clip 未知字段保留');
  assert.ok(notes.some((n) => /unknown metadata "foo"/.test(n)), 'clip metadata 未知键保留');
  assertValid(res.spec, 'notes spec');
});

test('标准 OpenTimelineIO（Stack/Track/RationalTime/fps=24）可导入并保留 title/theme', () => {
  const std = {
    OTIO_SCHEMA: 'Timeline.1',
    name: 'std',
    metadata: { title: 'Std Timeline', theme: 'amber-noir' },
    global_start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: 24, value: 0 },
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      children: [{
        OTIO_SCHEMA: 'Track.1', name: 'V1', kind: 'Video',
        children: [
          { OTIO_SCHEMA: 'Clip.1', name: '00-opening', source_range: { OTIO_SCHEMA: 'TimeRange.1', start_time: { value: 0, rate: 24 }, duration: { value: 48, rate: 24 } } },
          { OTIO_SCHEMA: 'Gap.1', name: 'gap', source_range: { OTIO_SCHEMA: 'TimeRange.1', start_time: { value: 0, rate: 24 }, duration: { value: 12, rate: 24 } } },
          { OTIO_SCHEMA: 'Clip.1', name: 'r01-card', source_range: { OTIO_SCHEMA: 'TimeRange.1', start_time: { value: 0, rate: 24 }, duration: { value: 24, rate: 24 } } },
          { OTIO_SCHEMA: 'Clip.1', name: 'r01-style', source_range: { OTIO_SCHEMA: 'TimeRange.1', start_time: { value: 0, rate: 24 }, duration: { value: 72, rate: 24 } } },
          { OTIO_SCHEMA: 'Clip.1', name: '99-ending', source_range: { OTIO_SCHEMA: 'TimeRange.1', start_time: { value: 0, rate: 24 }, duration: { value: 48, rate: 24 } } },
        ],
      }],
    },
  };
  const res = importer.otioToSpec(std, { fileName: 'std.otio' });
  const { spec } = assertValid(res.spec, 'std otio spec');
  assert.equal(spec.format.fps, 24);
  assert.equal(spec.meta.title, 'Std Timeline');
  assert.equal(spec.look.theme, 'amber-noir');
  assert.equal(spec.rounds.length, 1);
  const oneFrame = Math.round((1 / 24) * 1e6) / 1e6;
  const expected = Math.round((2 + 4 + 2 + oneFrame + oneFrame) * 1e6) / 1e6; // opening+round+ending+synth more+synth? flash=0 so only moreCard
  assert.ok(Math.abs(spec.format.duration - (2 + 4 + 2 + oneFrame)) < 1e-6, `duration=${spec.format.duration} expected~${2 + 4 + 2 + oneFrame}`);
  void expected;
  const notes = spec.meta.notes || [];
  assert.ok(notes.some((n) => /Gap/.test(n)), 'Gap 被记录');
  assert.ok(notes.some((n) => /synthesized moreCard/.test(n)), '缺失 moreCard 合成留痕');
});

test('非均匀 clips 时长 → 逐段 duration 覆盖，总时长精确且合法', () => {
  const weird = JSON.parse(JSON.stringify(baseOtio));
  weird.tracks[0].children.find((c) => c.name === 'r01-style').source_range.duration = 2;
  weird.tracks[0].children.find((c) => c.name === '99-flash-1').source_range.duration = 0.25;
  const res = importer.otioToSpec(weird, { fileName: 'weird.otio' });
  const { spec } = assertValid(res.spec, 'non-uniform spec');
  assert.equal(spec.format.duration, 39.75);
  assert.equal(spec.rounds[0].style.duration, 2);
  assert.equal(spec.rounds[1].style.duration, 3);
  assert.deepEqual(spec.flash.durations, [0.25, 0.5, 0.5, 0.5]);
  // 逐段 duration 覆盖下总时长以 timeline-core.totalDuration 为准（edit.mjs layoutSeconds 只读 structure）
  assert.ok(Math.abs(timelineCore.totalDuration(spec) - 39.75) < 1e-6, `totalDuration=${timelineCore.totalDuration(spec)}`);
});

/* ── 3) --spec patch 模式 ─────────────────────────────────────────────── */

test('patch：同 OTIO vs fixture → 空 items，默认不写盘', () => {
  const out = path.join(tmp, 'same.patch.json');
  const r = run([baseOtioPath, '--spec', FIXTURE, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.version, 1);
  assert.deepEqual(doc.items, []);
  assert.equal(fs.existsSync(out), false);
  assert.match(r.stderr, /dry-run/);
});

test('patch trim（35s）：structure/format 字段建议；applyOverrides 后可校验且 D=35', () => {
  const otioFilePath = path.join(tmp, 'trim35.otio');
  writeOtioFor(editKernel.trimToSeconds(baseSpec(), 35), otioFilePath);
  const out = path.join(tmp, 'trim35.patch.json');
  const r = run([otioFilePath, '--spec', FIXTURE, '--out', out, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const doc = read(out);
  assert.equal(doc.version, 1);
  assert.ok(doc.items.length >= 3, JSON.stringify(doc.items));
  assert.ok(doc.items.some((it) => it.path === 'structure.opening' && it.value === 7.13), 'structure.opening 7.13');
  assert.ok(doc.items.some((it) => it.path === 'structure.round' && it.value === 2.96), 'structure.round 2.96');
  assert.ok(doc.items.some((it) => it.path === 'format.duration' && it.value === 35), 'format.duration 35');
  assert.doesNotThrow(() => overridesMod.normalizeOverrides(doc));
  const raw = baseSpec();
  const applied = overridesMod.applyOverrides(raw, doc);
  assert.equal(applied.warnings.length, 0, JSON.stringify(applied.warnings));
  const { spec } = assertValid(applied.spec, 'trim patch');
  assert.equal(spec.format.duration, 35);
  assert.equal(spec.rounds.length, 6);
  assert.equal(Math.round(editKernel.layoutSeconds(spec).total * 100), 3500);
});

test('patch drop（r02）：delete rounds[id=r02]；apply 后 5 轮、D=41、合法', () => {
  const otioFilePath = path.join(tmp, 'drop.otio');
  writeOtioFor(editKernel.dropRound(baseSpec(), 'r02'), otioFilePath);
  const r = run([otioFilePath, '--spec', FIXTURE, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  const drop = doc.items.find((it) => it.op === 'delete' && it.path === 'rounds[id=r02]');
  assert.ok(drop, JSON.stringify(doc.items));
  assert.match(drop.id, /^drop-/);
  const applied = overridesMod.applyOverrides(baseSpec(), doc);
  assert.equal(applied.warnings.length, 0, JSON.stringify(applied.warnings));
  const { spec } = assertValid(applied.spec, 'drop patch');
  assert.deepEqual(spec.rounds.map((x) => x.id), ['r01', 'r03', 'r04', 'r05', 'r06']);
  assert.equal(spec.format.duration, 41);
});

test('patch move（r05→1）：set rounds 换序；apply 后首轮为 r05、D=41、合法', () => {
  const otioFilePath = path.join(tmp, 'move.otio');
  writeOtioFor(editKernel.moveRound(baseSpec(), 'r05', 1), otioFilePath);
  const r = run([otioFilePath, '--spec', FIXTURE, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  const move = doc.items.find((it) => it.op === 'set' && it.path === 'rounds');
  assert.ok(move && Array.isArray(move.value), JSON.stringify(doc.items));
  assert.equal(move.value[0].id, 'r05');
  const applied = overridesMod.applyOverrides(baseSpec(), doc);
  assert.equal(applied.warnings.length, 0, JSON.stringify(applied.warnings));
  const { spec } = assertValid(applied.spec, 'move patch');
  assert.deepEqual(spec.rounds.map((x) => x.id), ['r05', 'r01', 'r02', 'r03', 'r04', 'r06']);
  assert.equal(spec.format.duration, 41);
});

test('patch 非均匀时长：逐段 duration 覆盖；apply 后 D=39.75、合法', () => {
  const weird = JSON.parse(JSON.stringify(baseOtio));
  weird.tracks[0].children.find((c) => c.name === 'r01-style').source_range.duration = 2;
  weird.tracks[0].children.find((c) => c.name === '99-flash-1').source_range.duration = 0.25;
  const otioFilePath = path.join(tmp, 'weird.otio');
  fs.writeFileSync(otioFilePath, JSON.stringify(weird, null, 2) + '\n');
  const r = run([otioFilePath, '--spec', FIXTURE, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.ok(doc.items.some((it) => it.path === 'rounds[id=r01].style.duration' && it.value === 2), JSON.stringify(doc.items));
  assert.ok(doc.items.some((it) => it.path === 'flash.durations'), 'flash.durations 建议');
  const applied = overridesMod.applyOverrides(baseSpec(), doc);
  assert.equal(applied.warnings.length, 0, JSON.stringify(applied.warnings));
  const { spec } = assertValid(applied.spec, 'non-uniform patch');
  assert.equal(spec.format.duration, 39.75);
  assert.equal(spec.rounds[0].style.duration, 2);
});

/* ── 4) 错误路径 ──────────────────────────────────────────────────────── */

test('错误：文件不存在/坏 JSON → E_OTIO_READ exit 10，不落盘', () => {
  const out = path.join(tmp, 'never.json');
  const missing = run([path.join(tmp, 'missing.otio'), '--out', out]);
  assert.notEqual(missing.status, 0);
  assert.equal(missing.status, 10);
  assert.match(missing.stderr, /E_OTIO_READ/);
  const badPath = path.join(tmp, 'bad.otio');
  fs.writeFileSync(badPath, '{not json');
  const bad = run([badPath, '--out', out]);
  assert.equal(bad.status, 10);
  assert.match(bad.stderr, /E_OTIO_READ/);
  assert.equal(fs.existsSync(out), false);
});

test('错误：结构缺失（无 tracks/空 tracks/缺 source_range）→ E_OTIO_FORMAT exit 10', () => {
  const cases = [
    ['notracks.otio', { OTIO_VERSION: '0.15.0', name: 'x' }],
    ['empty.otio', { OTIO_VERSION: '0.15.0', tracks: [] }],
    ['nosr.otio', { OTIO_VERSION: '0.15.0', tracks: [{ name: 'V', kind: 'Video', children: [{ schema_name: 'Clip', name: 'a' }] }] }],
    ['badur.otio', { OTIO_VERSION: '0.15.0', tracks: [{ name: 'V', kind: 'Video', children: [{ schema_name: 'Clip', name: 'a', source_range: { start_time: 0, duration: 0 } }] }] }],
  ];
  for (const [name, data] of cases) {
    const p = path.join(tmp, name);
    fs.writeFileSync(p, JSON.stringify(data));
    const r = run([p, '--out', path.join(tmp, `${name}.out.json`)]);
    assert.equal(r.status, 10, `${name}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /E_OTIO_FORMAT/, name);
    assert.equal(fs.existsSync(path.join(tmp, `${name}.out.json`)), false, `${name} 不落盘`);
  }
});

test('用法：缺参数 exit 2、未知 flag exit 2、--help exit 0', () => {
  const none = run([]);
  assert.equal(none.status, 2);
  const bogus = run([baseOtioPath, '--bogus']);
  assert.equal(bogus.status, 2);
  assert.match(bogus.stderr, /E_USAGE/);
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
});

console.log(`Ran ${passed + failed} tests`);
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
