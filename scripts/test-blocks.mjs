#!/usr/bin/env node
/**
 * test-blocks.mjs — CVS 可安装积木库（C1）纯 Node 回归。
 *
 * 不启浏览器/FFmpeg；验证：
 *   - index/block 文件 schema、许可、唯一 id、≥24 块、内容哈希一致；
 *   - 每个 block 通过 applyOverrides 套到 mini-41s 后 normalizeSpec+validateSpec 0 error；
 *   - 轮次类积木默认 r01、--round r02 只改目标轮；全球类积木不受 --round 影响；
 *   - add 默认不改原文件、--out 写副本、--apply 才回写；坏 patch/未知 id/坏轮次非零退出；
 *   - list/show JSON 可解析；gallery 自包含无外链且确定性。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const modUrl = (rel) => pathToFileURL(path.join(ROOT, rel)).href;
const {
  loadIndex, loadBlock, applyBlockToSpec, renderGalleryHtml, blockHash, BlockError,
  INDEX_SCHEMA, BLOCK_SCHEMA, DEFAULT_ROUND, ROUND_TOKEN, MIN_BLOCKS, BLOCKS_DIR, listBlocks,
} = await import(modUrl('scripts/blocks.mjs'));
const { normalizeSpec, validateSpec } = await import(modUrl('templates/spec.mjs'));
const { applyOverrides } = await import(modUrl('lib/overrides.mjs'));

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
const clone = (x) => structuredClone(x);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-blocks-'));
const INDEX = loadIndex();
const ALL_BLOCKS = INDEX.blocks.map((b) => loadBlock(b.id));
const byId = new Map(ALL_BLOCKS.map((b) => [b.id, b]));
const ROUND_BLOCKS = ALL_BLOCKS.filter((b) => b.scope === 'round');
const GLOBAL_BLOCKS = ALL_BLOCKS.filter((b) => b.scope !== 'round');

const cli = (args, opts = {}) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/blocks.mjs'), ...args], {
  cwd: opts.cwd || ROOT, encoding: 'utf8', timeout: 120000,
});
const errPrefix = (r, code) => {
  assert.notEqual(r.status, 0, `expected non-zero exit for ${code}`);
  assert.match(r.stderr, new RegExp(`^\\[error\\] \\[${code}\\]`), `stderr should start with [error] [${code}]: ${r.stderr}`);
};
const assertValidSpec = (spec, label) => {
  const norm = normalizeSpec(clone(spec));
  const issues = validateSpec(norm);
  const errors = issues.filter((i) => i.level === 'error');
  assert.deepEqual(errors, [], `${label}: ${errors.map((e) => `${e.code} ${e.path}: ${e.message}`).join('; ')}`);
  return issues;
};
const makeSpecFile = (name, content = fixture) => {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  const file = path.join(dir, 'project.spec.json');
  fs.writeFileSync(file, JSON.stringify(content, null, 2) + '\n');
  return { dir, file };
};

/* ─────────────── 1. index schema / 许可 / 唯一 id / ≥24 块 ─────────────── */

test(`index: schema=${INDEX_SCHEMA}, ≥${MIN_BLOCKS} blocks (实际 ${INDEX.blocks.length}), 唯一 id, 许可/字段齐全`, () => {
  assert.equal(INDEX.schema, INDEX_SCHEMA);
  assert.equal(INDEX.version, 1);
  assert.ok(INDEX.blocks.length >= MIN_BLOCKS, `expected >= ${MIN_BLOCKS} blocks, got ${INDEX.blocks.length}`);
  assert.equal(INDEX.blocks.length, 50, 'ROADMAP-v7 C1 口径：50 个积木');
  const seen = new Set();
  for (const b of INDEX.blocks) {
    for (const k of ['id', 'name', 'category', 'description', 'version', 'license', 'file', 'hash']) {
      assert.ok(typeof b[k] === 'string' && b[k].trim(), `${b.id || '?'}: missing ${k}`);
    }
    assert.match(b.id, /^[a-z0-9][a-z0-9-]+$/, `bad id ${b.id}`);
    assert.equal(seen.has(b.id), false, `duplicate id ${b.id}`);
    seen.add(b.id);
    assert.match(b.hash, /^[a-f0-9]{64}$/, `bad sha256 for ${b.id}`);
    assert.equal(b.license, 'MIT', `${b.id}: license should be MIT`);
    assert.equal(b.file, `${b.id}/block.json`, `${b.id}: file should be ${b.id}/block.json`);
    assert.doesNotMatch(b.description, /https?:\/\//, `${b.id}: description must not contain external links`);
  }
  const cats = new Map(INDEX.categories.map((c) => [c.id, c]));
  const counts = new Map();
  for (const b of INDEX.blocks) counts.set(b.category, (counts.get(b.category) || 0) + 1);
  for (const c of INDEX.categories) assert.equal(c.count, counts.get(c.id) || 0, `category count mismatch for ${c.id}`);
  for (const required of ['opening', 'ending', 'title', 'subtitle', 'cta', 'card', 'steps', 'quote', 'stat', 'comparison', 'code', 'terminal', 'price', 'rating', 'countdown']) {
    assert.ok(cats.has(required), `required category missing: ${required}`);
    assert.ok(counts.get(required) > 0, `required category empty: ${required}`);
  }
  assert.ok(INDEX.categories.reduce((n, c) => n + c.count, 0) === INDEX.blocks.length);
});

test('block files: schema/幂等字段/id 一致/内容哈希一致/patch 形状合法/scope 与 {{round}} 一致', () => {
  for (const entry of INDEX.blocks) {
    const file = path.join(BLOCKS_DIR, entry.file);
    assert.ok(fs.existsSync(file), `missing block file ${entry.file}`);
    const block = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(block.schema, BLOCK_SCHEMA, `${entry.id}: schema`);
    assert.equal(block.id, entry.id);
    assert.equal(block.category, entry.category);
    assert.equal(block.license, 'MIT');
    assert.equal(block.version, entry.version);
    assert.equal(blockHash(block), entry.hash, `${entry.id}: content hash drift`);
    assert.ok(Array.isArray(block.params) && block.params.length > 0, `${entry.id}: params[] should be non-empty`);
    assert.ok(block.patch && block.patch.version === 1 && Array.isArray(block.patch.items) && block.patch.items.length > 0, `${entry.id}: bad patch`);
    for (const it of block.patch.items) {
      assert.ok(['set', 'merge', 'delete'].includes(it.op), `${entry.id}: bad op ${it.op}`);
      assert.ok(typeof it.path === 'string' && it.path.length > 0, `${entry.id}: empty path`);
    }
    const usesToken = JSON.stringify(block.patch).includes(ROUND_TOKEN);
    if (block.scope === 'round') {
      assert.equal(usesToken, true, `${entry.id}: round-scoped block must reference ${ROUND_TOKEN}`);
      assert.ok(block.params.every((p) => !p.startsWith('rounds[')), `${entry.id}: params should be round-relative`);
    } else {
      assert.equal(usesToken, false, `${entry.id}: global block must not reference ${ROUND_TOKEN}`);
    }
  }
  assert.equal(ROUND_BLOCKS.length > 0 && GLOBAL_BLOCKS.length > 0, true);
});

/* ─────────────── 2. 每个 block 套到 mini-41s：0 warning / 0 error / 确定性 ─────────────── */

test(`all ${ALL_BLOCKS.length}/${ALL_BLOCKS.length} blocks → applyOverrides → normalizeSpec + validateSpec 0 error`, () => {
  const before = JSON.stringify(fixture);
  const bad = [];
  for (const block of ALL_BLOCKS) {
    let res;
    try { res = applyBlockToSpec(fixture, block, { round: DEFAULT_ROUND }); }
    catch (e) { bad.push(`${block.id}: ${e.code || e.name} ${e.message}`); continue; }
    if (res.warnings.length) bad.push(`${block.id}: apply warnings ${JSON.stringify(res.warnings)}`);
    const errs = res.issues.filter((i) => i.level === 'error');
    if (errs.length) bad.push(`${block.id}: ${errs[0].code} ${errs[0].path}`);
    const warns = res.issues.filter((i) => i.level === 'warn');
    if (warns.length) bad.push(`${block.id}: validate warnings ${warns.map((w) => w.code).join(',')}`);
    if (JSON.stringify(res.spec) === before) bad.push(`${block.id}: patch changed nothing`);
    const again = applyBlockToSpec(fixture, block, { round: DEFAULT_ROUND });
    if (JSON.stringify(again.spec) !== JSON.stringify(res.spec)) bad.push(`${block.id}: non-deterministic output`);
  }
  assert.equal(JSON.stringify(fixture), before, 'fixture object must stay untouched');
  assert.deepEqual(bad, [], bad.join('\n'));
});

test('所有 block 的 patch 都等价于直接 applyOverrides（同一结果/digest）', () => {
  for (const block of ALL_BLOCKS) {
    const expanded = JSON.parse(JSON.stringify(block.patch).split(ROUND_TOKEN).join(DEFAULT_ROUND));
    const direct = applyOverrides(fixture, expanded);
    const res = applyBlockToSpec(fixture, block, { round: DEFAULT_ROUND });
    assert.equal(JSON.stringify(res.spec), JSON.stringify(direct.spec), `${block.id}: spec differs from direct applyOverrides`);
    assert.equal(res.digest, direct.digest, `${block.id}: digest differs from direct applyOverrides`);
  }
});

/* ─────────────── 3. --round 语义 ─────────────── */

test(`round-scoped (${ROUND_BLOCKS.length}) 默认 r01 只改 r01；--round r02 只改 r02；其余轮次/块不动`, () => {
  const before = clone(fixture);
  for (const block of ROUND_BLOCKS) {
    const r1 = applyBlockToSpec(fixture, block, { round: 'r01' });
    assert.notDeepEqual(r1.spec.rounds[0], before.rounds[0], `${block.id}: r01 should change`);
    for (let i = 1; i < before.rounds.length; i++) {
      assert.deepEqual(r1.spec.rounds[i], before.rounds[i], `${block.id}: r01 must not touch rounds[${i}]`);
    }
    for (const k of ['meta', 'format', 'look', 'audio', 'structure', 'opening', 'moreCard', 'flash', 'ending']) {
      assert.deepEqual(r1.spec[k], before[k], `${block.id}: r01 must not touch ${k}`);
    }
    const r2 = applyBlockToSpec(fixture, block, { round: 'r02' });
    assert.notDeepEqual(r2.spec.rounds[1], before.rounds[1], `${block.id}: r02 should change`);
    assert.deepEqual(r2.spec.rounds[0], before.rounds[0], `${block.id}: r02 must not touch r01`);
    for (let i = 2; i < before.rounds.length; i++) {
      assert.deepEqual(r2.spec.rounds[i], before.rounds[i], `${block.id}: r02 must not touch rounds[${i}]`);
    }
    for (const k of ['meta', 'format', 'structure', 'opening', 'moreCard', 'flash', 'ending']) {
      assert.deepEqual(r2.spec[k], before[k], `${block.id}: r02 must not touch ${k}`);
    }
    assert.ok(r2.applied.every((a) => a.path.startsWith('rounds[id=r02].')), `${block.id}: applied paths should target r02`);
  }
});

test(`global (${GLOBAL_BLOCKS.length}) 不受 --round 影响：rounds 全等，改的是 meta/opening/ending/flash/structure`, () => {
  const before = clone(fixture);
  for (const block of GLOBAL_BLOCKS) {
    const res = applyBlockToSpec(fixture, block, { round: 'r03' });
    assert.deepEqual(res.spec.rounds, before.rounds, `${block.id}: global block must not touch rounds`);
    assert.notEqual(JSON.stringify(res.spec), JSON.stringify(before), `${block.id}: should change spec`);
  }
});

/* ─────────────── 4. applyBlockToSpec 错误路径 ─────────────── */

test('applyBlockToSpec: 非法/缺失轮次 → E_BLOCK_ROUND；坏 patch → E_BLOCK_PATCH；坏结果 → E_BLOCK_VALIDATE', () => {
  const block = byId.get('card-problem');
  assert.throws(() => applyBlockToSpec(fixture, block, { round: '../evil' }), (e) => e instanceof BlockError && e.code === 'E_BLOCK_ROUND');
  assert.throws(() => applyBlockToSpec(fixture, block, { round: 'r99' }), (e) => e instanceof BlockError && e.code === 'E_BLOCK_ROUND');
  const badPath = { ...block, patch: { version: 1, items: [{ op: 'set', path: 'rounds[id={{round}}].style.nope.deep', value: 1 }] } };
  assert.throws(() => applyBlockToSpec(fixture, badPath, { round: 'r01' }), (e) => e instanceof BlockError && e.code === 'E_BLOCK_PATCH');
  assert.throws(() => applyBlockToSpec(fixture, { ...block, patch: { version: 1, items: [] } }), (e) => e.code === 'E_BLOCK_PATCH');
  assert.throws(() => applyBlockToSpec(fixture, { ...block, patch: { version: 1, items: [{ op: 'replace', path: 'meta.title', value: 'x' }] } }), (e) => e.code === 'E_BLOCK_PATCH');
  assert.throws(() => applyBlockToSpec(fixture, { ...block, patch: { version: 1, items: [{ op: 'set', path: 'meta.title', value: 'x' }] } }), (e) => e.code === 'E_BLOCK_PATCH', 'round-scoped without token');
  assert.throws(() => applyBlockToSpec(fixture, { ...block, scope: 'global', patch: { version: 1, items: [{ op: 'set', path: 'rounds[id={{round}}].card.first', value: 'x' }] } }), (e) => e.code === 'E_BLOCK_PATCH', 'global with token');
  const badValue = { id: 'bad-theme', scope: 'global', patch: { version: 1, items: [{ op: 'set', path: 'look.theme', value: 'definitely-not-a-theme' }] } };
  assert.throws(() => applyBlockToSpec(fixture, badValue), (e) => e instanceof BlockError && e.code === 'E_BLOCK_VALIDATE');
  assert.throws(() => applyBlockToSpec(fixture, block, { round: 'bad round!' }), (e) => e.code === 'E_BLOCK_ROUND');
});

test('pacing-dense: 结构 + format.duration 同步，validate 0 error（29.3s / flash 6×0.25）', () => {
  const res = applyBlockToSpec(fixture, byId.get('pacing-dense'));
  assert.equal(res.spec.structure.opening, 5);
  assert.equal(res.spec.structure.round, 3);
  assert.equal(res.spec.structure.card, 0.8);
  assert.deepEqual(res.spec.structure.flash, { count: 6, each: 0.25 });
  assert.equal(res.spec.format.duration, 29.3);
  assert.equal(res.spec.flash.words.length, 6);
  assertValidSpec(res.spec, 'pacing-dense');
  assert.equal(res.issues.filter((i) => i.level === 'warn').length, 0);
});

/* ─────────────── 5. CLI: list / show ─────────────── */

test('CLI list: --json 可解析 / --category 过滤 / 文本含 id 与分类', () => {
  const all = cli(['list', '--json']);
  assert.equal(all.status, 0, all.stderr);
  const j = JSON.parse(all.stdout);
  assert.equal(j.schema, INDEX_SCHEMA);
  assert.equal(j.total, INDEX.blocks.length);
  assert.equal(j.count, INDEX.blocks.length);
  assert.equal(j.blocks.length, INDEX.blocks.length);
  assert.ok(j.blocks.every((b) => b.id && b.name && b.category && b.description && b.license));
  assert.equal(j.blocks[0].patch, undefined, 'list summary should not embed full patches');

  const stat = cli(['list', '--category', 'stat', '--json']);
  assert.equal(stat.status, 0, stat.stderr);
  const s = JSON.parse(stat.stdout);
  assert.equal(s.category, 'stat');
  assert.equal(s.count, 4);
  assert.ok(s.blocks.length === 4 && s.blocks.every((b) => b.category === 'stat'));

  const text = cli(['list']);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /stat-big-number/);
  assert.match(text.stdout, /\[stat\]/);

  const none = cli(['list', '--category', 'nope', '--json']);
  assert.equal(none.status, 0, none.stderr);
  assert.equal(JSON.parse(none.stdout).count, 0);
});

test('CLI show: --json 可解析 / 文本含 patch / 未知 id → E_BLOCK_NOT_FOUND', () => {
  const jr = cli(['show', 'steps-three', '--json']);
  assert.equal(jr.status, 0, jr.stderr);
  const j = JSON.parse(jr.stdout);
  assert.equal(j.id, 'steps-three');
  assert.equal(j.schema, BLOCK_SCHEMA);
  assert.equal(j.patch.items.length, 4);
  assert.equal(j.hash, byId.get('steps-three').hash);

  const tr = cli(['show', 'steps-three']);
  assert.equal(tr.status, 0, tr.stderr);
  assert.match(tr.stdout, /steps-three/);
  assert.match(tr.stdout, /三步流程/);
  assert.match(tr.stdout, /set rounds\[id=\{\{round\}\}\]\.card\.first/);

  const bad = cli(['show', 'nope-block', '--json']);
  errPrefix(bad, 'E_BLOCK_NOT_FOUND');
  assert.equal(bad.status, 10);

  const missing = cli(['show']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /\[E_USAGE\]/);
});

/* ─────────────── 6. CLI: add ─────────────── */

test('CLI add 未知 id → 非零 + [error] [E_BLOCK_NOT_FOUND]，原 spec 不动', () => {
  const { file } = makeSpecFile('unknown-id');
  const before = fs.readFileSync(file, 'utf8');
  const r = cli(['add', 'does-not-exist', '--spec', file]);
  errPrefix(r, 'E_BLOCK_NOT_FOUND');
  assert.equal(r.status, 10);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('CLI add 默认（dry-run）不改原文件；--json 可解析且 patched 合法；重复运行逐字节一致', () => {
  const { file } = makeSpecFile('dry');
  const before = fs.readFileSync(file, 'utf8');
  const r = cli(['add', 'card-problem', '--spec', file, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.block.id, 'card-problem');
  assert.equal(j.round, 'r01');
  assert.equal(j.roundScoped, true);
  assert.equal(j.written, false);
  assert.equal(j.out, null);
  assert.equal(j.applied.length, 2);
  assert.equal(j.issues.errors, 0);
  assert.equal(j.patched.rounds[0].card.first, '总是');
  assert.equal(j.patched.rounds[0].card.keyword, '没灵感？');
  assert.equal(j.patched.rounds[1].card.first, fixture.rounds[1].card.first);
  assert.equal(fs.readFileSync(file, 'utf8'), before, '原 spec 文件必须逐字节不变');
  assertValidSpec(j.patched, 'dry-run patched');
  const again = cli(['add', 'card-problem', '--spec', file, '--json']);
  assert.equal(again.stdout, r.stdout, '同输入同输出（确定性）');

  const plain = cli(['add', 'card-problem', '--spec', file]);
  assert.equal(plain.status, 0, plain.stderr);
  const specOut = JSON.parse(plain.stdout);
  assert.equal(specOut.rounds[0].card.first, '总是');
  assert.match(plain.stderr, /\[blocks\] card-problem → dry-run/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('CLI add --out 写副本、原 spec 不动；--apply 才回写原文件（且幂等）', () => {
  const { dir, file } = makeSpecFile('out');
  const before = fs.readFileSync(file, 'utf8');
  const outFile = path.join(dir, 'patched.spec.json');
  const r = cli(['add', 'stat-big-number', '--spec', file, '--out', outFile, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.written, true);
  assert.equal(j.out, outFile);
  assert.equal(fs.readFileSync(file, 'utf8'), before, '--out 不能改原 spec');
  const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(written.rounds[0].style.copy.title, '120%');
  assert.equal(written.rounds[1].style.copy.title, fixture.rounds[1].style.copy.title);
  assertValidSpec(written, '--out file');

  const { file: file2 } = makeSpecFile('apply');
  const r2 = cli(['add', 'stat-big-number', '--spec', file2, '--apply', '--json']);
  assert.equal(r2.status, 0, r2.stderr);
  const j2 = JSON.parse(r2.stdout);
  assert.equal(j2.written, true);
  assert.equal(j2.out, file2);
  const after1 = fs.readFileSync(file2, 'utf8');
  assert.notEqual(after1, before);
  const appliedSpec = JSON.parse(after1);
  assert.equal(appliedSpec.rounds[0].style.copy.title, '120%');
  assertValidSpec(appliedSpec, '--apply file');
  const r3 = cli(['add', 'stat-big-number', '--spec', file2, '--apply']);
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(fs.readFileSync(file2, 'utf8'), after1, 'set-op 再次 --apply 应幂等');
});

test('CLI add --round r02 只改 r02；--round r01 默认；非法/缺失轮次 → E_BLOCK_ROUND', () => {
  const { file } = makeSpecFile('round');
  const r2 = cli(['add', 'card-promise', '--spec', file, '--round', 'r02', '--json']);
  assert.equal(r2.status, 0, r2.stderr);
  const j = JSON.parse(r2.stdout);
  assert.equal(j.round, 'r02');
  assert.equal(j.patched.rounds[1].card.first, '三步');
  assert.equal(j.patched.rounds[1].card.keyword, '做出成片');
  assert.deepEqual(j.patched.rounds[0], fixture.rounds[0], 'r02 不应改 r01');
  for (let i = 2; i < fixture.rounds.length; i++) assert.deepEqual(j.patched.rounds[i], fixture.rounds[i]);
  assert.ok(j.applied.every((a) => a.path.includes('rounds[id=r02]')));
  assertValidSpec(j.patched, '--round r02');

  const r1 = cli(['add', 'card-promise', '--spec', file, '--json']);
  assert.equal(r1.status, 0, r1.stderr);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.round, 'r01');
  assert.equal(j1.patched.rounds[0].card.first, '三步');
  assert.deepEqual(j1.patched.rounds[1], fixture.rounds[1]);

  const before = fs.readFileSync(file, 'utf8');
  const missing = cli(['add', 'card-promise', '--spec', file, '--round', 'r99']);
  errPrefix(missing, 'E_BLOCK_ROUND');
  assert.equal(missing.status, 10);
  const bad = cli(['add', 'card-promise', '--spec', file, '--round', '../x']);
  errPrefix(bad, 'E_BLOCK_ROUND');
  assert.equal(fs.readFileSync(file, 'utf8'), before, '失败时不得写盘');
});

test('CLI add 全局积木配 --round 不影响轮次（roundScoped=false）', () => {
  const { file } = makeSpecFile('global-round');
  const r = cli(['add', 'title-short-punch', '--spec', file, '--round', 'r02', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.roundScoped, false);
  assert.equal(j.patched.meta.title, '三秒抓住你');
  assert.deepEqual(j.patched.rounds, fixture.rounds);
  assertValidSpec(j.patched, 'global round');
});

test('CLI add 输出冲突/坏 spec/未知 flag/未知子命令：错误码与退出码', () => {
  const { file } = makeSpecFile('errors');
  const before = fs.readFileSync(file, 'utf8');

  const outSame = cli(['add', 'title-short-punch', '--spec', file, '--out', file]);
  errPrefix(outSame, 'E_BLOCK_OUT');
  assert.equal(outSame.status, 10);
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  const both = cli(['add', 'title-short-punch', '--spec', file, '--apply', '--out', path.join(path.dirname(file), 'x.json')]);
  assert.equal(both.status, 2);
  assert.match(both.stderr, /\[E_USAGE\]/);

  const missing = cli(['add', 'title-short-punch', '--spec', path.join(tmp, 'no-such-spec.json')]);
  errPrefix(missing, 'E_SPEC_MISSING');
  assert.equal(missing.status, 10);

  const badJsonPath = path.join(path.dirname(file), 'bad.json');
  fs.writeFileSync(badJsonPath, '{not json');
  const badJson = cli(['add', 'title-short-punch', '--spec', badJsonPath]);
  errPrefix(badJson, 'E_BLOCK_SPEC');
  assert.equal(badJson.status, 10);

  const invalidSpec = clone(fixture);
  invalidSpec.format.fps = 0;
  const { file: invalidFile } = makeSpecFile('invalid', invalidSpec);
  const invalidBefore = fs.readFileSync(invalidFile, 'utf8');
  const invalid = cli(['add', 'title-short-punch', '--spec', invalidFile]);
  errPrefix(invalid, 'E_BLOCK_VALIDATE');
  assert.equal(invalid.status, 10);
  assert.equal(fs.readFileSync(invalidFile, 'utf8'), invalidBefore, '校验失败不得写盘');

  const badFlag = cli(['list', '--nope']);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /\[E_USAGE\]/);

  const badSub = cli(['frobnicate']);
  assert.equal(badSub.status, 2);
  assert.match(badSub.stderr, /\[E_UNKNOWN_SUBCOMMAND\]/);
});

test('CLI add pacing-dense --apply → duration/structure 与 validate 同步；--help exit 0', () => {
  const { file } = makeSpecFile('pacing');
  const r = cli(['add', 'pacing-dense', '--spec', file, '--apply', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.patched.format.duration, 29.3);
  assert.equal(j.patched.structure.flash.count, 6);
  assertValidSpec(j.patched, 'pacing --apply');
  const help = cli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: cvs blocks/);
});

/* ─────────────── 7. gallery ─────────────── */

test('gallery: 自包含无外链、列全部分类/名称/描述/patch 摘要、确定性、与仓库 assets/blocks.html 同步', () => {
  const html = renderGalleryHtml(INDEX, ALL_BLOCKS);
  assert.match(html, /^<!doctype html>/);
  assert.doesNotMatch(html, /https?:\/\//i, 'gallery must not contain external URLs');
  assert.doesNotMatch(html, /<script[^>]+src=/i, 'gallery must not load external scripts');
  assert.doesNotMatch(html, /<link[^>]+href=/i, 'gallery must not load external stylesheets');
  assert.doesNotMatch(html, /url\(/i, 'gallery CSS must not reference external resources');
  for (const b of ALL_BLOCKS) {
    assert.ok(html.includes(`id="block-${b.id}"`), `gallery missing block ${b.id}`);
    assert.ok(html.includes(b.name.replace(/&/g, '&amp;')), `gallery missing name for ${b.id}`);
  }
  for (const c of INDEX.categories) {
    assert.ok(html.includes(`id="cat-${c.id}"`), `gallery missing category ${c.id}`);
  }
  assert.equal(renderGalleryHtml(INDEX, ALL_BLOCKS), html, 'render must be deterministic');

  const outFile = path.join(tmp, 'gallery-a.html');
  const outFile2 = path.join(tmp, 'gallery-b.html');
  const r = cli(['gallery', '--out', outFile, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.out, outFile);
  assert.equal(j.blocks, ALL_BLOCKS.length);
  assert.equal(fs.readFileSync(outFile, 'utf8'), html);
  const r2 = cli(['gallery', '--out', outFile2]);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(fs.readFileSync(outFile2, 'utf8'), fs.readFileSync(outFile, 'utf8'), 'gallery CLI must be byte-deterministic');

  const repoGallery = path.join(ROOT, 'assets', 'blocks.html');
  assert.ok(fs.existsSync(repoGallery), 'assets/blocks.html should be checked in (run: node scripts/blocks.mjs gallery --out assets/blocks.html)');
  assert.equal(fs.readFileSync(repoGallery, 'utf8'), html, 'assets/blocks.html is stale — regenerate with `node scripts/blocks.mjs gallery --out assets/blocks.html`');
});

test('模块导出：listBlocks 分类计数与 index 汇总一致', () => {
  const { total, blocks } = listBlocks({ category: 'quote' });
  assert.equal(total, INDEX.blocks.length);
  assert.equal(blocks.length, 2);
  assert.ok(blocks.every((b) => b.category === 'quote' && b.scope === 'round'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
