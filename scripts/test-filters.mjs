#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  FILTER_PRESETS, FILTER_TYPES, getFilterPreset, normalizeFilterStack,
  validateFilterStack, applyFilterStack, ffmpegFilterGraph, filterStackIdentity,
} from '../lib/filters/index.mjs';
import { parseCubeLut, validateCubeLut, normalizeLutMetadata } from '../lib/filters/lut.mjs';

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

test('12 套预设完整且 id 唯一', () => {
  assert.equal(FILTER_PRESETS.length, 12);
  assert.equal(new Set(FILTER_PRESETS.map((p) => p.id)).size, 12);
  for (const p of FILTER_PRESETS) {
    assert.ok(p.name && p.description && Array.isArray(p.stack) && p.stack.length);
    assert.deepEqual(validateFilterStack(p.stack).issues, [], p.id);
  }
});

test('预设名与栈可互相规范化', () => {
  for (const p of FILTER_PRESETS) {
    assert.deepEqual(normalizeFilterStack(p.id), normalizeFilterStack(p.stack));
    assert.equal(getFilterPreset(p.id).id, p.id);
  }
  assert.equal(getFilterPreset('nope'), null);
});

test('空栈是严格 no-op', () => {
  let calls = 0;
  const ctx = new Proxy({}, { get: () => () => { calls++; } });
  assert.equal(applyFilterStack(ctx, []), false);
  assert.equal(calls, 0);
  assert.equal(ffmpegFilterGraph([]), '');
});

test('非法类型/范围/缺 LUT 路径被拒', () => {
  assert.equal(validateFilterStack([{ type: 'bogus', amount: 0 }]).ok, false);
  assert.equal(validateFilterStack([{ type: 'exposure', amount: 99 }]).ok, false);
  assert.equal(validateFilterStack([{ type: 'lut', amount: 0.5 }]).ok, false);
  assert.equal(validateFilterStack([{ type: 'lut', amount: 0.5, path: 'x.cube' }]).ok, true);
});

test('规范化会夹紧数值并丢弃未知项', () => {
  const out = normalizeFilterStack([
    { type: 'exposure', amount: 99 },
    { type: 'contrast', amount: -99 },
    { type: 'bogus', amount: 1 },
  ]);
  assert.deepEqual(out, [{ type: 'exposure', amount: 2 }, { type: 'contrast', amount: -1 }]);
});

test('FFmpeg graph 与栈同源且可重复', () => {
  const stack = FILTER_PRESETS[0].stack;
  const a = ffmpegFilterGraph(stack);
  assert.equal(a, ffmpegFilterGraph(stack));
  assert.match(a, /eq=/);
  assert.match(a, /vignette=/);
  assert.equal(filterStackIdentity(stack), filterStackIdentity(normalizeFilterStack(stack)));
});

test('LUT 路径进入 FFmpeg graph', () => {
  const g = ffmpegFilterGraph([{ type: 'lut', amount: 1, path: 'C:/looks/My Look.cube' }]);
  assert.match(g, /lut3d=/);
  assert.match(g, /My Look\.cube/);
});

test('fade graph uses the real clip duration', () => {
  const g = ffmpegFilterGraph([{ type: 'fade', amount: 1 }], { duration: 4 });
  assert.match(g, /fade=t=out:st=3\.650/);
});

test('FFmpeg graph preserves stack order', () => {
  const g = ffmpegFilterGraph([{ type: 'temperature', amount: 0.2 }, { type: 'exposure', amount: 0.1 }]);
  assert.ok(g.indexOf('colorbalance') < g.indexOf('eq=brightness'));
});

test('Canvas 管线对空/基础栈不抛错', () => {
  const ctx = {
    canvas: { width: 8, height: 8 },
    save() {}, restore() {}, clearRect() {}, drawImage() {}, fillRect() {},
    createRadialGradient: () => ({ addColorStop() {} }),
    createPattern: () => ({}), translate() {}, set filter(v) {}, get filter() { return 'none'; },
    globalCompositeOperation: '', globalAlpha: 1, fillStyle: '',
  };
  assert.equal(applyFilterStack(ctx, [{ type: 'contrast', amount: 0.2 }], { width: 8, height: 8 }), false);
});

test('built-in presets carry redistribution metadata', () => {
  for (const p of FILTER_PRESETS) {
    assert.equal(p.author, 'CVS');
    assert.equal(p.license, 'MIT');
    assert.equal(p.allowRedistribution, true);
  }
});

test('LUT metadata survives normalisation but not pixel identity', () => {
  const a = normalizeFilterStack([{ type: 'lut', amount: 1, path: 'a.cube', name: 'A', author: 'Alice', license: 'CC0', allowRedistribution: true }]);
  const b = normalizeFilterStack([{ type: 'lut', amount: 1, path: 'a.cube', name: 'B', author: 'Bob', license: 'MIT', allowRedistribution: false }]);
  assert.equal(a[0].author, 'Alice');
  assert.equal(a[0].allowRedistribution, true);
  assert.equal(filterStackIdentity(a), filterStackIdentity(b));
});

test('cube parser accepts a valid 2x2x2 LUT', () => {
  const text = 'LUT_3D_SIZE 2\n' + Array.from({ length: 8 }, (_, i) => `${i % 2} ${Math.floor(i / 2) % 2} ${Math.floor(i / 4)}`).join('\n');
  const lut = parseCubeLut(text);
  assert.equal(lut.size, 2);
  assert.equal(lut.data.length, 8);
  assert.equal(validateCubeLut(text).ok, true);
});

test('cube parser rejects wrong data count and bad metadata', () => {
  assert.equal(validateCubeLut('LUT_3D_SIZE 2\n0 0 0\n').ok, false);
  assert.throws(() => normalizeLutMetadata({ sourceUrl: 'file:///etc/passwd' }), /http/);
  assert.equal(normalizeLutMetadata({ allowRedistribution: 'true' }).allowRedistribution, false);
});

console.log(`\n${passed} checks passed`);
