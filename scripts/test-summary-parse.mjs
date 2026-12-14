#!/usr/bin/env node
/** Regression tests for suite summary parsing and truthful aggregation. */
import assert from 'node:assert/strict';
import { parseSummary, tallySuite } from './summary-parse.mjs';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.message}`); process.exitCode = 1; }
}

const FORMATS = [
  ['Ran 21 tests: 20 passed, 1 failed', { total: 21, passed: 20, failed: 1, skipped: 0 }],
  ['34 tests: 32 passed, 2 failed', { total: 34, passed: 32, failed: 2, skipped: 0 }],
  ['33 checks: 32 passed, 1 failed', { total: 33, passed: 32, failed: 1, skipped: 0 }],
  ['51 passed, 4 failed', { total: 55, passed: 51, failed: 4, skipped: 0 }],
  ['22 tests passed', { total: 22, passed: 22, failed: 0, skipped: 0 }],
  ['55 passed, 0 failed', { total: 55, passed: 55, failed: 0, skipped: 0 }],
  ['Ran 8 tests: 5 passed, 1 failed, 2 skipped', { total: 8, passed: 5, failed: 1, skipped: 2 }],
  ['5 checks passed, 3 skipped', { total: 8, passed: 5, failed: 0, skipped: 3 }],
  ['5 passed, 0 failed, 3 skipped', { total: 8, passed: 5, failed: 0, skipped: 3 }],
  ['3 skipped', { total: 3, passed: 0, failed: 0, skipped: 3 }],
];

for (const [text, want] of FORMATS) {
  test(`格式读对：${text}`, () => assert.deepEqual(parseSummary(text), want));
}

test('失败断言数不会被丢成 0（回归 m.length 误判）', () => {
  const r = parseSummary('51 passed, 4 failed\nRESULT: FAIL');
  assert.equal(r.failed, 4);
  assert.equal(r.total, 55);
});

test('带 RESULT 行与前置噪声仍能读对（从后往前找，全量扫描）', () => {
  const noise = Array.from({ length: 40 }, (_, i) => `PASS  case ${i}`).join('\n');
  assert.deepEqual(parseSummary(`${noise}\n\n51 passed, 4 failed\nRESULT: FAIL\n`),
    { total: 55, passed: 51, failed: 4, skipped: 0 });
});

test('全量扫描：汇总行出现在输出中段也能读到', () => {
  const early = Array.from({ length: 30 }, (_, i) => `✓ case ${i}`).join('\n');
  const lateNoise = Array.from({ length: 30 }, (_, i) => `note line ${i}`).join('\n');
  assert.deepEqual(parseSummary(`${early}\n20 tests: 15 passed, 5 failed\n${lateNoise}\nRESULT: FAIL\n`),
    { total: 20, passed: 15, failed: 5, skipped: 0 });
});

test('CRLF 与缩进不影响解析', () => {
  assert.deepEqual(parseSummary('  51 passed, 4 failed  \r\nRESULT: FAIL\r\n'),
    { total: 55, passed: 51, failed: 4, skipped: 0 });
});

test('total 与 passed+failed+skipped 不符时以自洽值为准', () => {
  assert.deepEqual(parseSummary('Ran 9 tests: 5 passed, 2 failed, 1 skipped'),
    { total: 8, passed: 5, failed: 2, skipped: 1 });
});

test('用例名里含汇总格式字符串时，仍取最后一条真实汇总', () => {
  const out = [
    '✓ 格式读对：Ran 21 tests: 20 passed, 1 failed',
    '✓ 格式读对：51 passed, 4 failed',
    '',
    '12 tests: 12 passed, 0 failed',
  ].join('\n');
  assert.deepEqual(parseSummary(out), { total: 12, passed: 12, failed: 0, skipped: 0 });
});

test('没有汇总行 → null（不臆造计数）', () => {
  for (const value of ['nothing to see here', '', null, undefined]) assert.equal(parseSummary(value), null);
});

test('只有 passed 的格式不误报 failed', () => {
  assert.deepEqual(parseSummary('22 tests passed'), { total: 22, passed: 22, failed: 0, skipped: 0 });
  assert.deepEqual(parseSummary('17 passed'), { total: 17, passed: 17, failed: 0, skipped: 0 });
});

test('中点分隔 / 分数 / 反序格式都读对', () => {
  assert.deepEqual(parseSummary('Ran 24 tests · 24 passed · 0 failed'), { total: 24, passed: 24, failed: 0, skipped: 0 });
  assert.deepEqual(parseSummary('Ran 24 tests · 22 passed · 2 failed'), { total: 24, passed: 22, failed: 2, skipped: 0 });
  assert.deepEqual(parseSummary('✓ 20/20'), { total: 20, passed: 20, failed: 0, skipped: 0 });
  assert.deepEqual(parseSummary('✓ 18/20'), { total: 20, passed: 18, failed: 2, skipped: 0 });
  assert.deepEqual(parseSummary('✗ edl — 2 failed, 20 passed'), { total: 22, passed: 20, failed: 2, skipped: 0 });
});

test('tallySuite：exit≠0 且解析不出汇总 → failed=1 + failedUnparsed', () => {
  assert.deepEqual(tallySuite({ exit: 1, parsed: null }),
    { ok: false, failed: 1, failedUnparsed: true, skipped: 0 });
});

test('tallySuite：exit≠0 且解析到 failed=0 → 仍按 1 计并标 failedUnparsed', () => {
  assert.deepEqual(tallySuite({ exit: 1, parsed: { total: 5, passed: 5, failed: 0, skipped: 0 } }),
    { ok: false, failed: 1, failedUnparsed: true, skipped: 0 });
});

test('tallySuite：exit≠0 且解析到 failed=3 → 如实计 3', () => {
  assert.deepEqual(tallySuite({ exit: 1, parsed: { total: 20, passed: 17, failed: 3, skipped: 0 } }),
    { ok: false, failed: 3, failedUnparsed: false, skipped: 0 });
});

test('tallySuite：exit=0 正常 → ok:true failed:0', () => {
  assert.deepEqual(tallySuite({ exit: 0, parsed: { total: 22, passed: 22, failed: 0, skipped: 0 } }),
    { ok: true, failed: 0, failedUnparsed: false, skipped: 0 });
});

test('tallySuite：exit=0 但输出里报 failed>0 → 视为撒谎套件', () => {
  assert.deepEqual(tallySuite({ exit: 0, parsed: { total: 10, passed: 5, failed: 5, skipped: 0 } }),
    { ok: false, failed: 5, failedUnparsed: false, skipped: 0 });
});

test('tallySuite：exit=0 解析不出汇总 → 信任退出码，failed=0 不标记', () => {
  assert.deepEqual(tallySuite({ exit: 0, parsed: null }),
    { ok: true, failed: 0, failedUnparsed: false, skipped: 0 });
});

test('tallySuite：spawn 失败（exit=null）→ failed≥1 + failedUnparsed', () => {
  assert.deepEqual(tallySuite({ exit: null, parsed: null }),
    { ok: false, failed: 1, failedUnparsed: true, skipped: 0 });
});

test('tallySuite：零测试不能假绿', () => {
  const t = tallySuite({ exit: 0, parsed: { total: 0, passed: 0, failed: 0, skipped: 0 } });
  assert.equal(t.ok, false);
  assert.equal(t.failed, 1);
  assert.equal(t.failedUnparsed, true);
});

test('tallySuite：全 skip 不能假绿，部分 skip 不计 passed', () => {
  const all = tallySuite({ exit: 0, parsed: { total: 3, passed: 0, failed: 0, skipped: 3 } });
  assert.equal(all.ok, false);
  assert.equal(all.failed, 1);
  assert.equal(all.skipped, 3);
  const partial = tallySuite({ exit: 0, parsed: { total: 8, passed: 5, failed: 0, skipped: 3 } });
  assert.equal(partial.ok, true);
  assert.equal(partial.skipped, 3);
});

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
