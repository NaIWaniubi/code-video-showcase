#!/usr/bin/env node
/**
 * test-weak-recipes.mjs — V2 低分画风重做的真实浏览器契约测试。
 *
 * 先红后绿：本文件在业务页重做前运行，必须因缺页面/缺能力/缺中文身份而失败。
 * 测试不渲染视频（视频样片与 framemd5 由 build/v2-weak-recipes 证据链负责），
 * 但会启动真实 Chrome，逐页检查 640×360 画布、纯函数、运动差异、非空画面、
 * 帧预算，以及 vertical 的原生 360×640 重排。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createStaticServer } from '../app/canvas/serve.mjs';
import { launch, evaluate, waitFor, browserCandidates } from '../templates/cdp.mjs';
import { stylePageFor, GENERIC_PAGE } from '../templates/style-pages.mjs';
import { composeDemoSpec } from './lib/demo-spec.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CHROME = process.env.CHROME_EXE || browserCandidates()[0] || '';

const CASES = [
  {
    id: 'three-d', page: 'templates/recipe-threed.html', theme: 'amber-noir',
    title: '等距产品动画', sub: '金属 · 玻璃 · 哑光',
    features: ['software-3d', 'orbit-camera', 'material-trio', 'depth-of-field', 'key-face-hold'],
    forbidden: ['three.js WebGL2', '真 WebGL', 'THREE.JS'],
  },
  {
    id: 'ink-wash', page: 'templates/recipe-inkwash.html', theme: 'celadon-paper',
    title: '山水之间', sub: '墨分五色 · 手卷横移',
    features: ['wet-diffusion', 'five-ink-tones', 'dry-brush', 'handscroll', 'cinnabar-seal', 'fixed-sun'],
  },
  {
    id: 'vertical', page: 'templates/recipe-vertical.html', theme: 'aqua-morandi',
    title: '向上讲故事', sub: '9:16 原生 · 拇指热区',
    features: ['native-9-16', 'vertical-cards', 'thumb-zone', 'upward-momentum', 'platform-safe-area'],
  },
  {
    id: 'fractal', page: 'templates/recipe-fractal.html', theme: 'celadon-paper',
    title: '分形深渊', sub: 'Mandelbrot · 指数推镜',
    features: ['mandelbrot-iteration', 'exponential-zoom', 'magnification-readout', 'infinite-push'],
    forbidden: ['LSYSTEM', 'L-system 式递归'],
  },
  {
    id: 'terrain', page: 'templates/recipe-terrain.html', theme: 'blueprint-stone',
    title: '高程地貌', sub: '高程层染 · 山体抬升',
    features: ['hypsometric-tint', 'terrain-lift', 'cutaway-profile', 'aerial-camera'],
  },
  {
    id: 'skeleton', page: 'templates/recipe-skeleton.html', theme: 'coral-noir',
    title: '骨骼绑定', sub: '全身比例 · IK · 关键帧',
    features: ['full-body-scale', 'anatomy-labels', 'two-bone-ik', 'keyframe-timeline'],
  },
];

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.error(`FAIL  ${name}\n  ${e.message}`); process.exitCode = 1; }
}
async function asyncTest(name, fn) {
  try { await fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.error(`FAIL  ${name}\n  ${e.message}`); process.exitCode = 1; }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

for (const c of CASES) {
  test(`${c.id}: 专属页面存在且实现渲染契约`, () => {
    assert.ok(fs.existsSync(path.join(ROOT, c.page)), `${c.page} missing`);
    const src = read(c.page);
    for (const token of ['window.renderFrame', 'window.__ready', 'window.__bootError', "get('title')", "get('sub')"]) {
      assert.ok(src.includes(token), `${c.page} missing ${token}`);
    }
    for (const banned of ['Math.random(', 'Date.now(', 'performance.now(', 'requestAnimationFrame(']) {
      assert.ok(!src.includes(banned), `${c.page} uses ${banned}`);
    }
  });
  test(`${c.id}: 页面声明可验证的视觉能力`, () => {
    const src = read(c.page);
    assert.ok(src.includes('window.__weakRecipe'), `${c.page} has no __weakRecipe contract`);
    for (const feature of c.features) assert.ok(src.includes(feature), `${c.page} missing feature ${feature}`);
    for (const text of c.forbidden || []) assert.ok(!src.includes(text), `${c.page} still claims ${text}`);
  });
}

test('unknown style: 保留兼容回落但必须发出清晰 WARN', () => {
  const old = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  let page;
  try { page = stylePageFor('definitely-not-a-style'); }
  finally { console.warn = old; }
  assert.equal(page, GENERIC_PAGE);
  assert.equal(warnings.length, 1, 'unknown style must warn exactly once');
  assert.match(warnings[0], /definitely-not-a-style/);
  assert.match(warnings[0], /GENERIC|通用|回落/);
});

test('六个 demo 均有中文身份和内容相关副题，原始 id 不出片', () => {
  const expected = {
    'three-d': ['等距产品动画', '金属'],
    'ink-wash': ['水墨', '墨分五色'],
    vertical: ['竖屏', '9:16'],
    fractal: ['分形', 'Mandelbrot'],
    terrain: ['高程', '层染'],
    skeleton: ['骨骼', 'IK'],
  };
  for (const c of CASES) {
    const spec = composeDemoSpec(c.id, { seconds: 6 });
    const copy = spec.rounds[0].style.copy;
    assert.ok(!copy.title.includes(c.id), `${c.id}: raw id in title`);
    assert.ok(!copy.subtitle.includes(c.id), `${c.id}: raw id in subtitle`);
    for (const token of expected[c.id]) {
      assert.ok(copy.title.includes(token) || copy.subtitle.includes(token), `${c.id}: missing identity token ${token}`);
    }
    assert.notEqual(spec.rounds[0].card.keyword, '看片？', `${c.id}: generic card copy`);
  }
});

test('教义与实现一致：three-d 诚实标注软件 3D，vertical 不再指向通用页', () => {
  const doctrine = JSON.parse(read('content/style-doctrine.json'));
  assert.match(doctrine.styles['three-d'].engine, /软件|等距|Canvas/i);
  assert.doesNotMatch(doctrine.styles['three-d'].engine, /three\.js|WebGL/i);
  assert.match(doctrine.styles.vertical.engine, /recipe-vertical|9:16/i);
  assert.equal(stylePageFor('vertical'), 'templates/recipe-vertical.html');
});

async function browserChecks() {
  if (!CHROME) throw new Error('Chrome/Edge not found; set CHROME_EXE');
  const server = createStaticServer(ROOT);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await launch({ executablePath: CHROME, width: 640, height: 360, timeout: 90000 });
    for (const c of CASES) {
      await asyncTest(`${c.id}: 真实 Chrome 640×360 非空、纯函数、有运动且帧预算达标`, async () => {
        const errors = [];
        const offException = browser.client.on('Runtime.exceptionThrown', (p) => {
          errors.push(p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'page exception');
        });
        const offConsole = browser.client.on('Runtime.consoleAPICalled', (p) => {
          if (p.type === 'error') errors.push('console: ' + (p.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
        });
        try {
          const q = new URLSearchParams({ theme: c.theme, title: c.title, sub: c.sub, seg: '1', t0: '0', speed: '1', dur: '6' });
          const url = `${origin}/${c.page}?${q}`;
          await browser.client.send('Page.navigate', { url }, browser.sessionId);
          await waitFor(browser.client, browser.sessionId,
            `location.pathname.endsWith(${JSON.stringify('/' + c.page)})`, { timeout: 60000, label: `${c.id} navigate` });
          await waitFor(browser.client, browser.sessionId,
            'window.__ready === true || !!window.__bootError', { timeout: 120000, label: `${c.id} ready` });

          const result = await evaluate(browser.client, browser.sessionId, async ({ features, id }) => {
            const c = document.querySelector('canvas');
            if (!c) throw new Error('canvas missing');
            const ctx = c.getContext('2d');
            const hash = () => {
              const b = ctx.getImageData(0, 0, c.width, c.height).data;
              let h = 2166136261;
              for (let i = 0; i < b.length; i += 16) h = Math.imul(h ^ b[i], 16777619);
              return (h >>> 0).toString(16);
            };
            const times = [0.2, 1.2, 2.8, 4.6, 5.7];
            const hashes = times.map((t) => { window.renderFrame(t); return hash(); });
            window.renderFrame(2.8);
            const a = hash();
            window.renderFrame(5.5);
            window.renderFrame(2.8);
            const b = hash();
            const px = ctx.getImageData(0, 0, c.width, c.height).data;
            const colors = new Set();
            let nonBlack = 0;
            for (let i = 0; i < px.length; i += 64) {
              colors.add(`${px[i] >> 3},${px[i + 1] >> 3},${px[i + 2] >> 3}`);
              if (px[i] + px[i + 1] + px[i + 2] > 24) nonBlack++;
            }
            const perf = [];
            for (let i = 0; i < 12; i++) {
              const t0 = performance.now();
              window.renderFrame((i / 12) * 5.8);
              perf.push(performance.now() - t0);
            }
            perf.sort((x, y) => x - y);
            let subject = null;
            if (id === 'three-d') {
              const R = Math.min(c.width, c.height) * 0.31;
              const x0 = Math.max(0, Math.round(c.width * 0.31 - R * 1.15));
              const y0 = Math.max(0, Math.round(c.height * 0.50 - R * 0.95));
              const w = Math.min(c.width - x0, Math.round(R * 2.30));
              const h = Math.min(c.height - y0, Math.round(R * 1.90));
              const data = ctx.getImageData(x0, y0, w, h).data;
              let gold = 0, edges = 0;
              for (let y = 1; y < h - 1; y++) {
                for (let x = 1; x < w - 1; x++) {
                  const i = (y * w + x) * 4;
                  const r = data[i], g = data[i + 1], b = data[i + 2];
                  if (r > 80 && g > 50 && r > g * 1.05 && g > b * 1.35) gold++;
                  const j = i + 4;
                  const delta = Math.abs(r - data[j]) + Math.abs(g - data[j + 1]) + Math.abs(b - data[j + 2]);
                  if (delta > 45) edges++;
                }
              }
              subject = { rect: [x0, y0, w, h], gold, edges };
            }
            return {
              bootError: window.__bootError || null,
              ready: window.__ready === true,
              duration: window.DURATION,
              size: [c.width, c.height],
              canvases: document.querySelectorAll('canvas').length,
              weak: window.__weakRecipe || null,
              hashes,
              same: a === b,
              colors: colors.size,
              nonBlack,
              avgMs: perf.reduce((x, y) => x + y, 0) / perf.length,
              p95Ms: perf[Math.floor(perf.length * 0.95)],
              subject,
              declared: features,
            };
          }, { features: c.features, id: c.id });

          assert.equal(result.bootError, null);
          assert.equal(result.ready, true);
          assert.equal(result.duration, 6);
          assert.deepEqual(result.size, [640, 360]);
          assert.equal(result.canvases, 1);
          assert.equal(errors.length, 0, errors.join(' | '));
          assert.ok(result.weak && result.weak.id === c.id, `__weakRecipe id mismatch: ${JSON.stringify(result.weak)}`);
          for (const feature of result.declared) assert.ok(result.weak.features.includes(feature), `runtime feature missing: ${feature}`);
          assert.ok(new Set(result.hashes).size >= 3, `motion too weak: ${result.hashes.join(',')}`);
          assert.equal(result.same, true, 'renderFrame(t) is not pure');
          assert.ok(result.colors >= 24, `frame looks blank/flat: ${result.colors} sampled colors`);
          assert.ok(result.nonBlack >= 100, `frame mostly black: ${result.nonBlack} samples`);
          assert.ok(result.avgMs < 80, `avg frame ${result.avgMs.toFixed(2)}ms exceeds 80ms`);
          if (c.id === 'three-d') {
            assert.ok(result.subject.gold > 500, `three-d subject is not visibly rendered: gold=${result.subject.gold}, edges=${result.subject.edges}, rect=${result.subject.rect}`);
            assert.ok(result.subject.edges > 1000, `three-d subject lacks readable 3D edges: edges=${result.subject.edges}`);
          }
          console.log(`      ${c.id}: colors=${result.colors} motion=${new Set(result.hashes).size} avg=${result.avgMs.toFixed(2)}ms p95=${result.p95Ms.toFixed(2)}ms${result.subject ? ` subjectGold=${result.subject.gold} subjectEdges=${result.subject.edges}` : ''}`);
        } finally {
          offException();
          offConsole();
        }
      });
    }

    await asyncTest('vertical: 原生 360×640 重排与平台安全区', async () => {
      const c = CASES.find((x) => x.id === 'vertical');
      const q = new URLSearchParams({ theme: c.theme, title: c.title, sub: c.sub, seg: '1', dur: '6' });
      await browser.client.send('Emulation.setDeviceMetricsOverride', {
        width: 360, height: 640, deviceScaleFactor: 1, mobile: false,
      }, browser.sessionId);
      await browser.client.send('Page.navigate', { url: `${origin}/${c.page}?${q}` }, browser.sessionId);
      await waitFor(browser.client, browser.sessionId,
        'window.__ready === true || !!window.__bootError', { timeout: 120000, label: 'vertical native ready' });
      const info = await evaluate(browser.client, browser.sessionId, () => {
        window.renderFrame(1.4);
        const c = document.querySelector('canvas');
        return {
          size: [c.width, c.height], duration: window.DURATION,
          weak: window.__weakRecipe,
          safe: window.__weakRecipe && window.__weakRecipe.safeArea,
        };
      });
      assert.deepEqual(info.size, [360, 640]);
      assert.equal(info.duration, 6);
      assert.equal(info.weak.nativeAspect, '9:16');
      assert.ok(info.safe.left >= 16 && info.safe.right >= 16 && info.safe.top >= 32 && info.safe.bottom >= 80,
        `unsafe platform margins: ${JSON.stringify(info.safe)}`);
      await browser.client.send('Emulation.clearDeviceMetricsOverride', {}, browser.sessionId);
    });
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  }
}

console.log('test-weak-recipes.mjs — V2 weak recipe contracts');
if (!CHROME) {
  console.error('Chrome/Edge not found; set CHROME_EXE');
  process.exitCode = 1;
} else {
  await browserChecks();
}
console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
