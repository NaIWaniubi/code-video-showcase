#!/usr/bin/env node
/** test-copy-fix.mjs — 文案收敛建议必须可验证、默认不改文件。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { analyzeCopy, applySuggestions } from '../scripts/lib/copy-fix.mjs';
import { estSpeechSeconds } from './qa-text.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
}
const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
const badFixture = structuredClone(fixture);
for (const round of badFixture.rounds) {
  round.card.keyword = '这是一个非常长的卡词';
  round.style.copy.subtitle = '这是一条远远超过三秒阅读时间的长副标题';
}

test('长文案夹具能找出读不完的卡词与风格副标题', () => {
  const s = analyzeCopy(badFixture);
  assert.ok(s.length >= 5, `expected several suggestions, got ${s.length}`);
  assert.ok(s.some((x) => x.segId === 'r01-card' && x.kind === 'card-combined'));
  assert.ok(s.some((x) => x.segId === 'r02-style' && x.kind === 'style-combined'));
  assert.equal(new Set(s.map((x) => JSON.stringify(x.path))).size, s.length, '同一字段不得出现竞争建议');
  for (const x of s) {
    assert.ok(x.requiredSeconds > x.duration);
    assert.ok(x.extendDurationTo >= x.requiredSeconds);
  }
});

test('短写建议必须真的读得完（同一判据）', () => {
  for (const x of analyzeCopy(badFixture)) {
    if (x.suggestionType !== 'shorten') continue;
    assert.ok(Array.from(x.suggestion).length < Array.from(x.original).length);
    assert.ok(estSpeechSeconds(x.suggestion) <= x.duration + 1e-6,
      `${x.suggestion} needs ${estSpeechSeconds(x.suggestion)}s > ${x.duration}s`);
  }
});

test('applySuggestions 默认只改副本，且每个建议都落到正确字段', () => {
  const suggestions = analyzeCopy(badFixture).filter((x) => x.suggestionType === 'shorten');
  const before = JSON.stringify(badFixture);
  const doc = applySuggestions(badFixture, suggestions, 'shorten');
  assert.equal(JSON.stringify(badFixture), before, '原对象不可被修改');
  for (const s of suggestions.slice(0, 3)) {
    let cur = doc;
    for (const k of s.path) cur = cur[k];
    assert.equal(cur, s.suggestion);
  }
});

test('extend 模式不静默改 structure（避免改变整片时长）', () => {
  const suggestions = analyzeCopy(badFixture);
  const before = JSON.stringify(badFixture);
  const doc = applySuggestions(badFixture, suggestions, 'extend');
  assert.equal(JSON.stringify(doc), before);
});

test('CLI --fix 默认只建议；--write 才落盘并留 .bak', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-copy-fix-'));
  try {
    const specPath = path.join(dir, 'spec.json');
    fs.writeFileSync(specPath, JSON.stringify(badFixture, null, 2));
    const before = fs.readFileSync(specPath, 'utf8');
    const dry = spawnSync(process.execPath, [path.join(ROOT, 'scripts/spec-lint.mjs'), '--spec', specPath, '--root', ROOT, '--fix', '--json'], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(fs.readFileSync(specPath, 'utf8'), before, '--fix 默认不可改文件');
    const rep = JSON.parse(dry.stdout);
    assert.ok(rep.suggestions.length > 0);
    const write = spawnSync(process.execPath, [path.join(ROOT, 'scripts/spec-lint.mjs'), '--spec', specPath, '--root', ROOT, '--write', '--json'], { encoding: 'utf8' });
    assert.equal(write.status, 0, write.stderr);
    assert.ok(fs.existsSync(`${specPath}.bak`), '--write 必须留备份');
    const after = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    assert.notEqual(after.rounds[0].style.copy.subtitle, badFixture.rounds[0].style.copy.subtitle);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

console.log(`\n${passed} checks passed`);
