#!/usr/bin/env node
/**
 * test-motion-premium.mjs — V1 Premium 动效引擎契约（纯 Node 默认；--render 追加 640×360 小样）。
 *
 * 真实行为断言，不 mock：cubic-bezier、Motion spring、stagger、track、文字遮罩、
 * 后期预算、seam ledger、profile plan/URL/hash 与 legacy 默认路径兼容。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  cubicBezier, motionSpring, spring, rateFunc, stagger, track,
  premiumTextPlan, drawPremiumText, layoutCJK,
} from '../templates/motion.js';
import * as motionModule from '../templates/motion.js';
import {
  premiumPostPlan, preparePremiumPost, applyPremiumPost, premiumFrameBudget,
} from '../templates/effects.mjs';
import * as effectsModule from '../templates/effects.mjs';
import { premiumCarrier } from '../templates/generative.mjs';
import * as generativeModule from '../templates/generative.mjs';
import { buildSeamLedger, seamContinuityIssues } from '../templates/transitions.mjs';
import { normalizeSpec, validateSpec, renderProfile } from '../templates/spec.mjs';
import { buildPlanFromSpec, pageContentHash, resolveAssetHashes, segmentHash } from '../templates/plan.mjs';
import * as planModule from '../templates/plan.mjs';
import { STYLE_PAGES } from '../templates/style-pages.mjs';
import { browserCandidates } from '../templates/cdp.mjs';
import { renderSegment, withRenderer } from '../templates/render-segment.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FIXTURE = path.join(ROOT, 'fixtures', 'mini-41s', 'spec.json');
const baseSpec = () => JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const planOf = (mut, opts = {}) => {
  const raw = baseSpec();
  if (mut) mut(raw);
  return buildPlanFromSpec(raw, { root: ROOT, checkPages: false, ...opts }).plan;
};

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
}
async function asyncTest(name, fn) {
  try { await fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
}
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b} (±${eps})`);
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ── profile 契约 ───────────────────────────────────────────────────────────
test('render.profile 缺省保持 legacy，且 normalize 不注入新字段', () => {
  const raw = baseSpec();
  delete raw.render.profile;
  const spec = normalizeSpec(raw);
  assert.equal(renderProfile(spec), 'legacy');
  assert.equal(Object.hasOwn(spec.render, 'profile'), false);
  assert.equal(validateSpec(spec).filter((i) => i.level === 'error').length, 0);
});

test('显式 legacy 与缺省 legacy 的 plan/URL/段哈希逐字节一致', () => {
  const a = planOf((s) => { delete s.render.profile; });
  const b = planOf((s) => { s.render.profile = 'legacy'; });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.ok(a.segments.every((s) => !new URLSearchParams(String(s.page).split('?')[1] || '').has('profile')));
});

test('premium 进入 plan meta/spec、每页 URL 与段哈希，切 profile 必须重渲', () => {
  const legacy = planOf((s) => { delete s.render.profile; });
  const premium = planOf((s) => { s.render.profile = 'premium'; });
  assert.equal(premium.meta.profile, 'premium');
  assert.equal(premium.spec.profile, 'premium');
  for (let i = 0; i < premium.segments.length; i++) {
    const s = premium.segments[i];
    assert.equal(new URLSearchParams(String(s.page).split('?')[1] || '').get('profile'), 'premium', s.id);
    assert.notEqual(s.hash, legacy.segments[i].hash, `${s.id} hash must change`);
  }
  assert.equal(JSON.stringify(premium), JSON.stringify(planOf((s) => { s.render.profile = 'premium'; })));
});

test('premium pageHash 从 URL 识别 profile，并包含 premium 依赖字节', () => {
  const premium = planOf((s) => { s.render.profile = 'premium'; }, { checkPages: true });
  for (const s of premium.segments) assert.equal(pageContentHash(ROOT, s.page), s.pageHash, `${s.id} render-time hash must match plan`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-premium-hash-'));
  try {
    fs.writeFileSync(path.join(tmp, 'page.html'), '<script type="module" src="./dep.js"></script>');
    const dep = path.join(tmp, 'dep.js');
    fs.writeFileSync(dep, 'export const a = 1;\n/* PREMIUM_MOTION_START */\nexport const p = 1;\n/* PREMIUM_MOTION_END */\n');
    const legacy1 = pageContentHash(tmp, 'page.html');
    const premium1 = pageContentHash(tmp, 'page.html?profile=premium');
    fs.writeFileSync(dep, 'export const a = 1;\n/* PREMIUM_MOTION_START */\nexport const p = 2;\n/* PREMIUM_MOTION_END */\n');
    assert.equal(pageContentHash(tmp, 'page.html'), legacy1, 'premium-only edit must not invalidate legacy');
    assert.notEqual(pageContentHash(tmp, 'page.html?profile=premium'), premium1, 'premium dependency edit must invalidate premium');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('非法 render.profile 报 E_PROFILE，schema 只接受 legacy|premium', () => {
  const raw = baseSpec();
  raw.render.profile = 'ultra';
  assert.ok(validateSpec(normalizeSpec(raw)).some((i) => i.code === 'E_PROFILE' && i.level === 'error'));
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema/project.spec.schema.json'), 'utf8'));
  assert.deepEqual(schema.properties.render.properties.profile.enum, ['legacy', 'premium']);
});

test('premium 的 style.params.premium 运动语法进入 URL 与段哈希', () => {
  const make = (ease) => planOf((s) => {
    s.render.profile = 'premium';
    s.rounds[0].style.params = { premium: { text: { unit: 'word', ease }, stagger: { from: 'center' } } };
  });
  const a = make('outExpo');
  const b = make([0.16, 1, 0.3, 1]);
  const sa = a.segments.find((s) => s.id.endsWith('-style'));
  const sb = b.segments.find((s) => s.id.endsWith('-style'));
  assert.ok(sa.page.includes('pm=') && sb.page.includes('pm='));
  assert.notEqual(sa.hash, sb.hash);
});

// ── 运动原语 ──────────────────────────────────────────────────────────────
test('任意 cubic-bezier：端点、单调区、过冲与非法 x 控制点', () => {
  const ease = cubicBezier(0.16, 1, 0.3, 1);
  close(ease(0), 0); close(ease(1), 1);
  let prev = -Infinity;
  for (let i = 0; i <= 100; i++) { const v = ease(i / 100); assert.ok(Number.isFinite(v)); assert.ok(v >= prev - 1e-12); prev = v; }
  const overshoot = cubicBezier(0.7, 0, 0.2, 1.2);
  assert.ok(Math.max(...Array.from({ length: 101 }, (_, i) => overshoot(i / 100))) > 1);
  assert.throws(() => cubicBezier(-0.1, 0, 0.5, 1), /x1|x2|control/);
  assert.throws(() => cubicBezier(0.1, 0, 1.1, 1), /x1|x2|control/);
  assert.equal(rateFunc([0.16, 1, 0.3, 1])(0.5), ease(0.5));
});

test('Motion spring({duration,bounce,velocity}) 与旧物理 spring 并存', () => {
  const physical = spring({ stiffness: 170, damping: 26, mass: 1, v0: 0 });
  close(physical(0), 0);
  assert.ok(physical(0.2) > 0 && physical(0.2) < 1.2);
  const motion = motionSpring({ duration: 0.8, bounce: 0.25, velocity: 0 });
  close(motion(0), 0); close(motion(0.8), 1); close(motion(2), 1);
  assert.equal(motion.duration, 0.8);
  const noBounce = motionSpring({ duration: 0.8, bounce: 0 });
  assert.ok(Math.max(...Array.from({ length: 81 }, (_, i) => noBounce(i / 100))) <= 1 + 1e-9);
  const withVelocity = motionSpring({ duration: 0.8, bounce: 0.2, velocity: 8 });
  assert.notEqual(withVelocity(0.08), motion(0.08));
  assert.equal(spring({ duration: 0.8, bounce: 0.2, velocity: 8 })(0.08), withVelocity(0.08));
});

test('stagger 支持 start/center/edges/random、ease、grid，随机种子确定', () => {
  assert.deepEqual(stagger(4), [0, 0.1 / 3, 0.2 / 3, 0.1]);
  const start = stagger(5, { from: 'start', lagRatio: 0.4 });
  const center = stagger(5, { from: 'center', lagRatio: 0.4 });
  const edges = stagger(5, { from: 'edges', lagRatio: 0.4 });
  assert.equal(center[2], 0); assert.equal(edges[0], 0); assert.equal(edges[4], 0);
  assert.ok(center[0] > start[0]);
  const r1 = stagger(12, { from: 'random', seed: 7, lagRatio: 0.5 });
  const r2 = stagger(12, { from: 'random', seed: 7, lagRatio: 0.5 });
  assert.deepEqual(r1, r2); assert.notDeepEqual(r1, stagger(12, { from: 'random', seed: 8, lagRatio: 0.5 }));
  const grid = stagger(6, { from: 'center', grid: { rows: 2, cols: 3 }, lagRatio: 0.5 });
  assert.equal(grid.length, 6); assert.ok(grid.every((v) => v >= 0 && v <= 0.5));
  const eased = stagger(5, { from: 'start', ease: [0.7, 0, 0.2, 1], lagRatio: 0.5 });
  assert.notDeepEqual(eased, start);
});

test('track 支持任意关键帧、数组/对象值与自定义插值', () => {
  const scalar = track([[0, 0], [0.5, 10, 'outCubic'], [1, 20]]);
  close(scalar(0.25), 10 * (1 - Math.pow(0.5, 3)));
  const obj = track([{ t: 0, v: { x: 0, y: 10 } }, { t: 1, v: { x: 20, y: 30 }, ease: [0.16, 1, 0.3, 1] }]);
  assert.deepEqual(obj(0), { x: 0, y: 10 }); assert.deepEqual(obj(1), { x: 20, y: 30 });
  assert.ok(obj(0.5).x > 0 && obj(0.5).x < 20);
  const arr = track([[0, [0, 0]], [1, [10, 20]]]);
  assert.deepEqual(arr(0.5), [5, 10]);
  const custom = track([[0, 0], [1, 100]], { interpolate: (a, b, t) => a + (b - a) * t * t });
  close(custom(0.5), 25);
});

test('逐行/逐词遮罩、字距收紧、scale/skew 入场计划确定且有限', () => {
  const a = premiumTextPlan('第一行\n第二行 words', 0.45, { unit: 'word', tracking: [0.18, -0.04], stagger: { from: 'center', ease: [0.16, 1, 0.3, 1] } });
  const b = premiumTextPlan('第一行\n第二行 words', 0.45, { unit: 'word', tracking: [0.18, -0.04], stagger: { from: 'center', ease: [0.16, 1, 0.3, 1] } });
  assert.deepEqual(a, b);
  assert.ok(a.units.length >= 4);
  assert.ok(a.units.every((u) => Number.isFinite(u.progress) && Number.isFinite(u.tracking) && Number.isFinite(u.scale) && Number.isFinite(u.skew)));
  assert.ok(a.units.some((u) => u.progress > 0 && u.progress < 1));
  assert.equal(typeof drawPremiumText, 'function');
});

// ── 后期 / carrier / seam ──────────────────────────────────────────────────
test('premium 后期计划与帧预算确定，超 25% 给 WARN', () => {
  const a = premiumPostPlan({ W: 640, H: 360, bloom: 0.2, chromatic: 2, vignette: 0.2, grain: 0.04 });
  const b = premiumPostPlan({ W: 640, H: 360, bloom: 0.2, chromatic: 2, vignette: 0.2, grain: 0.04 });
  assert.deepEqual(a, b);
  assert.equal(typeof preparePremiumPost, 'function'); assert.equal(typeof applyPremiumPost, 'function');
  const normal = premiumFrameBudget({ width: 640, height: 360, bloom: 0.2, chromatic: 2, vignette: 0.2, grain: 0.04 });
  const heavy = premiumFrameBudget({ width: 640, height: 360, bloom: 1, chromatic: 64, vignette: 1, grain: 1, grainTile: 4096 });
  assert.equal(normal.warn, false); assert.equal(heavy.warn, true);
  assert.ok(heavy.ratio > 1.25 && normal.ratio <= 1.25);
});

test('premium carrier 是确定性路径且首尾可交接', () => {
  const a = premiumCarrier({ t: 0.5, duration: 2, from: 1.2, to: -0.2 });
  const b = premiumCarrier({ t: 0.5, duration: 2, from: 1.2, to: -0.2 });
  assert.deepEqual(a, b);
  close(premiumCarrier({ t: 0, duration: 2, from: 1.2, to: -0.2 }).x, 1.2);
  close(premiumCarrier({ t: 2, duration: 2, from: 1.2, to: -0.2 }).x, -0.2);
  assert.ok(a.x < 1.2 && a.x > -0.2);
});

test('seam ledger 记录方向/速度/载体，并给 WARN/FAIL 建议', () => {
  const segments = [
    { id: 'a', seam: { exit: { direction: 'left', speed: 1, carrier: 'headline' } } },
    { id: 'b', seam: { entry: { direction: 'left', speed: 1.05, carrier: 'headline' } } },
    { id: 'c', seam: { entry: { direction: 'right', speed: 2.4, carrier: 'scene' } } },
  ];
  const ledger = buildSeamLedger(segments);
  assert.equal(ledger.length, 2);
  assert.deepEqual(ledger[0].exit, { direction: 'left', speed: 1, carrier: 'headline' });
  const issues = seamContinuityIssues(ledger);
  assert.ok(issues.some((i) => i.code === 'W_SEAM_SPEED'));
  assert.ok(issues.some((i) => i.code === 'W_SEAM_CARRIER' && i.level === 'fail'));
});

test('premium plan 输出 seam ledger 与性能/接缝建议，legacy 不新增这些字段', () => {
  const legacy = planOf((s) => { delete s.render.profile; });
  assert.equal(Object.hasOwn(legacy, 'seamLedger'), false);
  const premium = planOf((s) => {
    s.render.profile = 'premium';
    s.rounds[0].style.params = { premium: { seam: { entry: { direction: 'right', speed: 2.4, carrier: 'scene' } } } };
  });
  assert.ok(Array.isArray(premium.seamLedger) && premium.seamLedger.length === premium.segments.length - 1);
  assert.ok(premium.warnings.some((w) => w.code.startsWith('W_SEAM_')));
});

// ── V1 critic regressions (11 findings) ─────────────────────────────────────
function mockTextCanvas() {
  const calls = [];
  const ctx = {
    font: '900 20px "Noto Sans SC"', fillStyle: '#000', textBaseline: 'alphabetic',
    globalAlpha: 1, _transform: [1, 0, 0, 1, 0, 0],
    measureText(text) {
      let w = 0;
      for (const ch of String(text)) w += ch === ' ' ? 5 : /[\u2e80-\u9fff]/.test(ch) ? 20 : 10;
      return { width: w };
    },
    save() { calls.push(['save']); }, restore() { calls.push(['restore']); },
    beginPath() { calls.push(['beginPath']); }, rect() { calls.push(['rect']); },
    clip() { calls.push(['clip']); }, translate() { calls.push(['translate']); },
    transform() { calls.push(['transform']); }, scale() { calls.push(['scale']); },
    fillText(text, x, y) { calls.push(['fillText', String(text), x, y]); },
  };
  return { ctx, calls };
}

test('F3 drawPremiumText 保留词间空格并按 layoutCJK 的实际视觉行重新分配 unit/进度', () => {
  const { ctx, calls } = mockTextCanvas();
  const result = drawPremiumText(ctx, 'alpha beta gamma delta', 0.45, {
    unit: 'word', maxWidth: 105, font: '900 20px "Noto Sans SC"', duration: 0.5,
    stagger: { from: 'start', lagRatio: 0.2 },
  });
  assert.ok(calls.some((c) => c[0] === 'fillText' && c[1] === ' '), 'space unit must reach fillText');
  assert.ok(result.layout.lines.length > 1, 'fixture must wrap');
  assert.deepEqual(result.plan.units.map((u) => u.line), result.layout.lines.flatMap((line, li) => {
    const count = result.plan.unit === 'word' ? Math.max(1, line.text.split(/(\s+)/).filter(Boolean).length) : line.chars.length;
    return Array(count).fill(li);
  }), 'unit.line must follow visual lines, not source newlines');
  const byLine = new Map();
  for (const u of result.plan.units) byLine.set(u.line, [...(byLine.get(u.line) || []), u]);
  assert.ok(byLine.size === result.layout.lines.length);
  assert.ok([...byLine.values()].every((units) => units.some((u) => u.progress > 0 && u.progress < 1)));
});

test('F10 非法 bezier 数组/对象立即抛 E_EASE，不递归爆栈', () => {
  for (const bad of [[0.1], [0, 0, 0], [0, 0, 0, 1, 2], ['x', 0, 1, 1], { x1: 0, y1: 0, x2: 2, y2: 1 }, { x1: 0, y1: 0 }]) {
    let err;
    try { motionModule.resolveEase(bad); } catch (e) { err = e; }
    assert.ok(err, `expected resolveEase to reject ${JSON.stringify(bad)}`);
    assert.equal(err.code, 'E_EASE');
    assert.match(err.message, /ease|bezier/i);
    assert.doesNotMatch(err.message, /Maximum call stack/i);
  }
});

test('F2 grainTile 等 post 数值有硬上限，plan 在 premium 配置阶段拒绝超界', () => {
  assert.throws(() => premiumPostPlan({ W: 640, H: 360, grainTile: 4097 }), (e) => e.code === 'E_POST_PARAM' && /grainTile/.test(e.message));
  assert.throws(() => premiumPostPlan({ W: 640, H: 360, chromatic: 65 }), (e) => e.code === 'E_POST_PARAM');
  assert.throws(() => planOf((s) => {
    s.render.profile = 'premium';
    s.rounds[0].style.params = { premium: { post: { grainTile: 8192 } } };
  }), (e) => e.code === 'SPEC_INVALID' && e.issues.some((i) => i.code === 'E_PREMIUM_CONFIG' && /grainTile/.test(i.message)));
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema/project.spec.schema.json'), 'utf8'));
  assert.equal(schema.definitions.premiumPost.properties.grainTile.maximum, 4096);
  assert.equal(schema.definitions.premiumPost.properties.chromatic.maximum, 64);
});

test('F6 静态 mask/vignette/grain/blur 核只构建一次，动态 pass 与静态构建分离', () => {
  const oldDocument = globalThis.document;
  const counts = { canvases: 0, imageData: 0, gradients: 0, drawImage: 0 };
  const makeCanvas = () => {
    counts.canvases++;
    const canvas = { width: 0, height: 0 };
    const g = {
      canvas, globalAlpha: 1, globalCompositeOperation: 'source-over', fillStyle: null,
      setTransform() {}, clearRect() {}, fillRect() {}, putImageData() {}, save() {}, restore() {}, translate() {},
      createImageData(w, h) { counts.imageData++; return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
      createRadialGradient() { counts.gradients++; return { addColorStop() {} }; },
      createLinearGradient() { return { addColorStop() {} }; },
      createPattern() { return {}; },
      drawImage() { counts.drawImage++; },
    };
    canvas.getContext = () => g;
    return canvas;
  };
  globalThis.document = { createElement: () => makeCanvas() };
  try {
    const source = makeCanvas(); source.width = 64; source.height = 36;
    const opts = { W: 64, H: 36, bloom: 0.2, chromatic: 2, vignette: 0.2, grain: 0.04, grainTile: 64, radius: 8 };
    const first = preparePremiumPost(source, opts);
    const staticAfterFirst = { ...counts };
    const second = preparePremiumPost(source, opts);
    assert.ok(first && second);
    assert.equal(counts.canvases, staticAfterFirst.canvases, 'static canvases must be reused');
    assert.equal(counts.imageData, staticAfterFirst.imageData, 'grain tile must be reused');
    assert.equal(counts.gradients, staticAfterFirst.gradients, 'mask/vignette gradients must be reused');
    assert.ok(counts.drawImage > staticAfterFirst.drawImage, 'dynamic source pass must still run');
    const target = source.getContext();
    applyPremiumPost(target, source, { ...opts, t: 0 });
    const afterFirstApply = { ...counts };
    applyPremiumPost(target, source, { ...opts, t: 0 });
    assert.equal(counts.canvases, afterFirstApply.canvases, 'apply must reuse static canvases');
    assert.equal(counts.gradients, afterFirstApply.gradients, 'mask/vignette gradients must be reused');
    assert.equal(typeof effectsModule.getPremiumPostMetrics, 'function');
    const metrics = effectsModule.getPremiumPostMetrics();
    assert.ok(metrics.staticBuilds >= 3 && metrics.dynamicBuilds >= 2);
  } finally {
    globalThis.document = oldDocument;
  }
});

test('F4/F5 seam、spring、track、transitionParams 真实进入 carrier 参数与像素身份', () => {
  const a = premiumCarrier({ t: 0.4, duration: 1, from: 1.16, to: -0.16, ease: 'linear', seam: { direction: 'left', speed: 1, carrier: 'headline' } });
  const b = premiumCarrier({ t: 0.4, duration: 1, from: 1.16, to: -0.16, ease: 'linear', seam: { direction: 'right', speed: 2, carrier: 'scene' } });
  assert.notDeepEqual(a, b, 'seam must affect carrier state');
  const trackCarrier = premiumCarrier({ t: 0.4, duration: 1, track: [[0, 0], [0.5, 0.8], [1, 1]], ease: 'linear' });
  assert.notEqual(trackCarrier.x, a.x, 'track must affect carrier x');
  const transitionCarrier = premiumCarrier({ t: 0.4, duration: 1, from: 1.16, to: -0.16, ease: 'linear', transition: 'whip', transitionAmp: 2 });
  assert.notEqual(transitionCarrier.x, a.x, 'transitionParams must affect carrier x');
  const textEase = premiumTextPlan('alpha beta', 0.4, { unit: 'word', ease: 'linear', duration: 0.5 });
  const textSpring = premiumTextPlan('alpha beta', 0.4, { unit: 'word', spring: { duration: 0.5, bounce: 0.4, velocity: 2 }, duration: 0.5 });
  const textTrack = premiumTextPlan('alpha beta', 0.4, { unit: 'word', track: [[0, 0], [0.5, 0.8], [1, 1]], duration: 0.5 });
  assert.notDeepEqual(textSpring.units.map((u) => u.progress), textEase.units.map((u) => u.progress));
  assert.notDeepEqual(textTrack.units.map((u) => u.progress), textEase.units.map((u) => u.progress));
});

test('F7 legacy 作者查询串不能绕过 profile，plan URL 与 hash 同源', () => {
  const clean = planOf((s) => { s.rounds[0].style.page += '?theme=coral-noir'; });
  const injected = planOf((s) => { s.rounds[0].style.page += '?theme=coral-noir&profile=premium&pm=%7B%22post%22%3A%7B%22grain%22%3A1%7D%7D'; });
  const a = clean.segments.find((s) => s.id.endsWith('-style'));
  const b = injected.segments.find((s) => s.id.endsWith('-style'));
  assert.equal(b.page, a.page);
  assert.equal(b.hash, a.hash);
  assert.equal(b.pageHash, a.pageHash);
  assert.equal(new URLSearchParams(String(b.page).split('?')[1]).has('profile'), false);
  assert.equal(new URLSearchParams(String(b.page).split('?')[1]).has('pm'), false);
});

test('E3 资产声明兼容完整 64/20/16 位 SHA-256，真实不匹配仍拒绝', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-asset-hash-'));
  try {
    const file = path.join(tmp, 'asset.bin');
    fs.writeFileSync(file, Buffer.from('deterministic asset bytes'));
    const full = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    for (const declared of [full, full.slice(0, 20), full.slice(0, 16)]) {
      const result = resolveAssetHashes({ assets: [{ id: 'a', path: 'asset.bin', hash: declared }] }, tmp);
      assert.equal(result.issues.length, 0, `declared ${declared.length} hex should match`);
      assert.equal(result.hashes.get('asset.bin'), full.slice(0, 16));
    }
    const bad = resolveAssetHashes({ assets: [{ id: 'a', path: 'asset.bin', hash: '0'.repeat(64) }] }, tmp);
    assert.ok(bad.issues.some((i) => i.code === 'E_ASSET_HASH'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('F8 卡片出口与风格入口共享 carrier 边界相位和速度', () => {
  assert.equal(typeof generativeModule.premiumCarrierBoundary, 'function');
  const boundary = generativeModule.premiumCarrierBoundary();
  close(boundary.exit.x + generativeModule.PREMIUM_CARRIER_SPAN, boundary.entry.x);
  close(boundary.exit.vx, boundary.entry.vx);
  assert.equal(boundary.exit.carrier, boundary.entry.carrier);
  assert.equal(boundary.wrapped, true);
});

test('F9 plan --check 复用 normal build 的 premium segment 注解与 seam ledger', () => {
  assert.equal(typeof planModule.checkPlanFromSpec, 'function');
  const raw = baseSpec();
  raw.render.profile = 'premium';
  raw.rounds[0].style.params = { premium: { seam: { entry: { direction: 'right', speed: 3, carrier: 'scene' } } } };
  const checked = planModule.checkPlanFromSpec(raw, { root: ROOT });
  assert.equal(checked.plan.meta.profile, 'premium');
  assert.ok(checked.plan.segments.find((s) => s.id.endsWith('-style')).page.includes('profile=premium'));
  assert.ok(checked.plan.segments.find((s) => s.id.endsWith('-style')).page.includes('pm='));
  for (const segment of checked.plan.segments) {
    const pageIndex = segment.renderArgs.indexOf('--page');
    assert.equal(segment.renderArgs[pageIndex + 1], segment.page, `${segment.id} renderArgs must use the final premium page URL`);
  }
  const identitySegment = checked.plan.segments[0];
  const strippedArgs = identitySegment.renderArgs.slice();
  const strippedPageIndex = strippedArgs.indexOf('--page');
  const strippedUrl = new URL(strippedArgs[strippedPageIndex + 1], 'http://identity.test');
  strippedUrl.searchParams.delete('profile');
  strippedArgs[strippedPageIndex + 1] = `${strippedUrl.pathname}${strippedUrl.search}`;
  const withProfile = segmentHash(identitySegment, checked.plan.meta, checked.spec, { root: ROOT, pageCache: new Map() });
  const withoutProfile = segmentHash({ ...identitySegment, renderArgs: strippedArgs }, checked.plan.meta, checked.spec, { root: ROOT, pageCache: new Map() });
  assert.notEqual(withProfile, withoutProfile, 'premium renderArgs page URL must participate in cache identity');
  assert.ok(checked.issues.some((i) => i.code === 'W_SEAM_CARRIER'));
});

test('F1 所有 STYLE_PAGES 真实页都接入统一 premium hook，unsupported 页 fail-closed', () => {
  for (const [id, page] of Object.entries(STYLE_PAGES)) {
    const src = fs.readFileSync(path.join(ROOT, page), 'utf8');
    assert.match(src, /installPremiumHook\s*\(/, `${id} ${page} missing premium hook`);
    const plan = planOf((s) => { s.render.profile = 'premium'; s.rounds[0].style.page = page; }, { checkPages: false });
    assert.equal(plan.meta.profile, 'premium', `${id} premium plan must succeed`);
  }
  assert.throws(() => planOf((s) => {
    s.render.profile = 'premium';
    s.rounds[0].style.page = 'templates/not-premium.html';
  }, { checkPages: false }), (e) => e.code === 'SPEC_INVALID' && e.issues.some((i) => i.code === 'E_PREMIUM_PAGE'));
});

test('premium 源码无 Date.now/performance.now/Math.random/rAF/CSS animation 调用', () => {
  const files = ['templates/motion.js', 'templates/common.js', 'templates/effects.mjs', 'templates/generative.mjs', 'templates/transitions.mjs', 'templates/premium-hook.js', 'templates/big-card.html', 'templates/segment.html'];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const blocks = [...src.matchAll(/\/\* PREMIUM_MOTION_START \*\/([\s\S]*?)\/\* PREMIUM_MOTION_END \*\//g)].map((m) => m[1]);
    const code = (blocks.length ? blocks.join('\n') : src).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const banned of ['Date.now(', 'performance.now(', 'Math.random(', 'requestAnimationFrame(', 'requestAnimationFrame (']) {
      assert.ok(!code.includes(banned), `${rel} premium block uses ${banned}`);
    }
    assert.ok(!/@keyframes|animation\s*:/.test(code), `${rel} premium block uses CSS animation`);
  }
});

// ── 可选真机小样 ───────────────────────────────────────────────────────────
if (process.argv.includes('--render')) {
  const CHROME = process.env.CHROME_EXE || browserCandidates()[0] || '';
  assert.ok(CHROME, '--render requires Chrome/Edge (CHROME_EXE)');
  const tmp = fs.mkdtempSync(path.join(ROOT, 'out', 'motion-premium-'));
  const framemd5 = (file) => {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-an', '-f', 'framemd5', '-'], { encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').at(-1).trim()).join('\n');
  };
  const lastRaw = (file) => {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'select=eq(n\\,29)', '-vsync', '0', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr?.toString());
    return r.stdout;
  };
  const render = async (ctx, page, name) => {
    console.log(`  [render] ${name}: ${page}`);
    let timer;
    try {
      return await Promise.race([
        ctx.render({
          page, out: path.join(tmp, `${name}.mp4`), duration: 1, fps: 30, width: 640, height: 360,
          format: 'raw', timeout: 90000, log: () => {}, warn: () => {},
        }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`render timeout after 90s: ${name} ${page}`)), 90000); }),
      ]);
    } finally { clearTimeout(timer); }
  };
  const defaultPm = encodeURIComponent(JSON.stringify({
    post: { bloom: 0.2, chromatic: 2, vignette: 0.2, grain: 0.04 },
    carrier: { ease: 'linear' },
    seam: { entry: { direction: 'left', speed: 1, carrier: 'headline' } },
  }));
  const customPm = encodeURIComponent(JSON.stringify({
    post: { bloom: 0.5, chromatic: 8, vignette: 0.45, grain: 0.18 },
    carrier: { ease: [0.16, 1, 0.3, 1], transition: 'whip', transitionAmp: 2 },
    seam: { entry: { direction: 'right', speed: 2, carrier: 'scene' } },
  }));

  await withRenderer({
    root: ROOT, width: 640, height: 360, browser: CHROME, log: () => {}, warn: () => {},
  }, async (ctx) => {
    const page = 'templates/segment.html?profile=premium&theme=coral-noir&title=Premium%20Motion&sub=Deterministic&brand=CVS';
    await asyncTest('F11 640×360 premium segment 两跑 framemd5 一致且确为 30 帧', async () => {
      await render(ctx, page, 'premium-a'); await render(ctx, page, 'premium-b');
      const fa = framemd5(path.join(tmp, 'premium-a.mp4')), fb = framemd5(path.join(tmp, 'premium-b.mp4'));
      assert.equal(fa, fb); assert.equal(fa.split('\n').length, 30);
      await render(ctx, page.replace('profile=premium&', ''), 'legacy');
      assert.notEqual(framemd5(path.join(tmp, 'legacy.mp4')), fa);
    });

    await asyncTest('F8/F11 big-card 出口末帧被吞掉、双跑 framemd5 一致且与 legacy 不同', async () => {
      const card = 'templates/big-card.html?profile=premium&theme=coral-noir&layout=0&index=1&total=1&first=Premium&keyword=Motion&brand=CVS&seconds=1';
      const blank = 'templates/big-card.html?profile=premium&theme=coral-noir&layout=0&index=1&total=1&first=&keyword=&brand=&seconds=1';
      await render(ctx, card, 'card-a'); await render(ctx, card, 'card-b'); await render(ctx, blank, 'card-blank');
      await render(ctx, card.replace('profile=premium&', ''), 'card-legacy');
      const fa = framemd5(path.join(tmp, 'card-a.mp4')), fb = framemd5(path.join(tmp, 'card-b.mp4'));
      assert.equal(fa, fb); assert.equal(fa.split('\n').length, 30);
      assert.notEqual(fa, framemd5(path.join(tmp, 'card-legacy.mp4')));
      const normalPage = await ctx.openPage({ page: card, duration: 1 });
      const blankPage = await ctx.openPage({ page: blank, duration: 1 });
      try {
        const normalLast = await normalPage.ev(() => { window.renderFrame(29 / 30); return document.querySelector('canvas').toDataURL('image/png'); });
        const blankLast = await blankPage.ev(() => { window.renderFrame(29 / 30); return document.querySelector('canvas').toDataURL('image/png'); });
        assert.equal(normalLast, blankLast, 'card last source frame must contain no card content');
      } finally { await normalPage.close(); await blankPage.close(); }
    });

    await asyncTest('F11 至少 3 个真实 STYLE_PAGES 带 pm=：premium 不同、custom 改像素、双跑一致', async () => {
      for (const name of ['flat', 'inkwash', 'threed']) {
        if (name === 'threed') await ctx.restart();
        const base = `templates/recipe-${name}.html?theme=coral-noir`;
        await render(ctx, base, `${name}-legacy`);
        await render(ctx, `${base}&profile=premium&pm=${defaultPm}`, `${name}-premium-a`);
        await render(ctx, `${base}&profile=premium&pm=${defaultPm}`, `${name}-premium-b`);
        await render(ctx, `${base}&profile=premium&pm=${customPm}`, `${name}-custom`);
        const legacy = framemd5(path.join(tmp, `${name}-legacy.mp4`));
        const a = framemd5(path.join(tmp, `${name}-premium-a.mp4`));
        const b = framemd5(path.join(tmp, `${name}-premium-b.mp4`));
        const custom = framemd5(path.join(tmp, `${name}-custom.mp4`));
        assert.equal(a.split('\n').length, 30, `${name}: frame count`);
        assert.notEqual(a, legacy, `${name}: premium must differ from legacy`);
        assert.notEqual(custom, a, `${name}: custom pm must change pixels`);
        assert.equal(a, b, `${name}: premium dual-run must match`);
        console.log(`  ${name}: legacy/premium/custom framemd5 differ; dual-run identical (30 frames)`);
      }
    });

    await asyncTest('F3/F6/F8 真机文字空格、视觉行与 carrier 边界；真实 draw call/墙钟基准', async () => {
      const probe = await ctx.openPage({ page: 'templates/segment.html?profile=premium&theme=coral-noir&title=Real%20Text&sub=Space%20Check&brand=CVS', duration: 1 });
      try {
        const text = await probe.ev(async () => {
          const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 120;
          const g = canvas.getContext('2d'); const seen = [];
          const original = g.fillText.bind(g);
          g.fillText = (s, x, y) => { seen.push(String(s)); original(s, x, y); };
          const { drawPremiumText } = await import('/templates/motion.js');
          const result = drawPremiumText(g, 'alpha beta gamma delta', 0.45, {
            unit: 'word', maxWidth: 105, font: '900 20px "Noto Sans SC"', duration: 0.5,
            stagger: { from: 'start', lagRatio: 0.2 },
          });
          return { seen, lines: result.layout.lines.length, unitLines: result.plan.units.map((u) => u.line) };
        });
        assert.ok(text.seen.includes(' '), 'real canvas must draw word spaces');
        assert.ok(text.lines > 1);
        assert.equal(new Set(text.unitLines).size, text.lines);

        const cardPage = await ctx.openPage({ page: 'templates/big-card.html?profile=premium&theme=coral-noir&layout=0&index=1&total=1&first=Premium&keyword=Motion&brand=CVS&seconds=1', duration: 1 });
        const stylePage = await ctx.openPage({ page: `templates/recipe-flat.html?theme=coral-noir&profile=premium&pm=${defaultPm}`, duration: 1 });
        try {
          const cardState = await cardPage.ev(() => { window.renderFrame(1); return window.__premiumCardExit; });
          const styleState = await stylePage.ev(() => { window.renderFrame(0); return window.__premiumSeamState; });
          assert.ok(cardState && styleState, 'real pages must expose seam boundary state');
          assert.ok(cardState.offscreen, 'card exit must be fully offscreen/masked');
          assert.ok(Math.abs((cardState.carrier.x + styleState.carrier.span) - styleState.carrier.x) < 1e-6);
          assert.ok(Math.abs(cardState.carrier.vx - styleState.carrier.vx) < 1e-6);
        } finally { await cardPage.close(); await stylePage.close(); }
      } finally { await probe.close(); }

      await ctx.restart();
      const bench = async (page) => {
        const p = await ctx.openPage({ page, duration: 1 });
        try {
          return await p.ev(async () => {
            const proto = CanvasRenderingContext2D.prototype;
            const original = proto.drawImage;
            let calls = 0;
            proto.drawImage = function (...args) { calls++; return original.apply(this, args); };
            try {
              for (let i = 0; i < 150; i++) await window.renderFrame(i / 30);
              const samples = [];
              for (let run = 0; run < 3; run++) {
                calls = 0;
                const start = performance.now();
                for (let i = 0; i < 1500; i++) await window.renderFrame(i / 30);
                samples.push({ ms: performance.now() - start, calls });
              }
              samples.sort((a, b) => a.ms - b.ms);
              return samples[1];
            } finally { proto.drawImage = original; }
          });
        } finally { await p.close(); }
      };
      const legacyBench = await bench('templates/recipe-flat.html?theme=coral-noir');
      const premiumBench = await bench(`templates/recipe-flat.html?theme=coral-noir&profile=premium&pm=${defaultPm}`);
      const ratio = premiumBench.ms / legacyBench.ms;
      const warn = ratio > 1.25;
      console.log(`  PERF recipe-flat 1500f: legacy=${legacyBench.ms.toFixed(1)}ms/${legacyBench.calls} drawImage, premium=${premiumBench.ms.toFixed(1)}ms/${premiumBench.calls} drawImage, ratio=${ratio.toFixed(3)}${warn ? ' WARN' : ''}`);
      assert.equal(premiumBench.calls > legacyBench.calls, true, 'premium post/carrier must add real draw calls');
      assert.ok(ratio <= 1.25, `premium wall-clock ratio ${ratio.toFixed(3)} exceeds 1.25 (${premiumBench.ms.toFixed(1)}ms vs ${legacyBench.ms.toFixed(1)}ms)`);
      assert.equal(warn, false, 'measured premium benchmark must not WARN');
    });
  });

  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nRan ${passed + failed} tests`);
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
