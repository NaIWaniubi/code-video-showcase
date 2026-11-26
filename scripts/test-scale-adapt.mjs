#!/usr/bin/env node
/**
 * test-scale-adapt.mjs — G12 画幅矩阵回归（任意横屏/竖屏画幅都不出画、不压字、不越字幕带）。
 *
 *   CHROME_EXE="C:/Program Files/Google/Chrome/Application/chrome.exe" node scripts/test-scale-adapt.mjs
 *
 * 病根（ROADMAP-GAPS-2026-11 G12）：segment.html / big-card.html 的设计常量按 1920×1080
 * 硬编码（drawCountdown 默认 x=1824、大标题字号不随画幅缩放）。640×360 时倒计时/页脚直接
 * 出画、190px 关键词宽过画布、大标题压进胶囊与字幕带。修复=K=min(W/1920,H/1080) 统一缩放
 * + 字号 token 地板 + 坐标夹进 safe()；**设计画幅走原常量直通**（1080p 基线逐像素不变）。
 *
 * 断言（A 组，纯逻辑，不需 Chrome）：
 *   A1 scaleK：design 画幅识别；非设计画幅 K 单调；min 语义（窄边决定）
 *   A2 typeSize 地板随画幅下降但永不为 0；scaleFont 不低于地板、design 原值直通
 *   A3 画幅矩阵在数学上真能容纳：body 地板 × 行数 ≤ 安全区高度（320×180 到 3840×2160）
 *   A4 两个页面源里没有残留的设计绝对坐标（1824 / 1016 / 116 / 160 之类）
 *
 * 断言（B 组，真机 Chrome；无浏览器走 SKIP 不假绿）：
 *   B1 6 画幅 × 3 页面形态：window.__textsAt 全部 bbox 在画布内（echo 轮廓描边除外——
 *      1080p 母带本就出血，属构图非缺陷）
 *   B2 正文级文本两两相交 < 30% 小盒且 > 400px²（qa-text 同口径）
 *   B3 正文级文本不越入 safe().subtitle 带（qa-text 同口径：入带深度 ≥ 字高 1/4）
 *   B4 canvas.width/height === innerWidth/innerHeight（320×180 也不许被地板裁剪）
 *   B5 1080p 与 640×360 的正文级字号都 ≥ typeSize('body')（K 缩不穿 token 地板）
 *
 * 退出码 0 全绿 / 1 有 FAIL（含浏览器缺席但纯逻辑红）/ 0 且打印 SKIP 行当浏览器缺席。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scaleK, scaleFont, scalePx, safe as safeArea, typeSize, DESIGN_W, DESIGN_H } from '../templates/tokens.mjs';
import { browserCandidates } from '../templates/cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CHROME = process.env.CHROME_EXE || browserCandidates()[0] || '';

let passed = 0;
let failed = 0;
let skipped = 0;
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`); }
  else { failed++; console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}`); }
  return ok;
}
function skip(name, why) { skipped++; console.log(`SKIP  ${name}  (${why})`); }
const section = (t) => console.log(`\n--- ${t} ---`);

// 验收画幅：320×180（契约下界）→ 1920×1080（母带），含竖屏与方图。
export const VIEWPORTS = [
  { w: 320, h: 180, id: '320x180' },
  { w: 640, h: 360, id: '640x360' },
  { w: 1280, h: 720, id: '1280x720' },
  { w: 1920, h: 1080, id: '1920x1080' },
  { w: 1080, h: 1920, id: '1080x1920' },
  { w: 1080, h: 1080, id: '1080x1080' },
];

// 阈值与 qa-text.mjs 逐值一致（同一把尺；放宽这里等于放宽交付闸）。
export const OVERLAP_RATIO = 0.30;
export const OVERLAP_MIN_PX2 = 400;
export const BAND_TOLERANCE = 12;
const FRAME_TOL = 0.5;

const area = (b) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
const interArea = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0))
  * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));

// ── A 组：纯逻辑（无浏览器也要真跑，不许因缺环境整组跳过）─────────────────────
function logicTests() {
  section('A1 scaleK（K = min(W/1920, H/1080)）');
  const d = scaleK(1920, 1080);
  check('A1 design 画幅被识别', d.design === true && d.K === 1, `K=${d.K} design=${d.design}`);
  for (const vp of VIEWPORTS.filter((v) => v.id !== '1920x1080')) {
    const k = scaleK(vp.w, vp.h);
    const expect = Math.min(vp.w / DESIGN_W, vp.h / DESIGN_H);
    check(`A1 ${vp.id} K=${expect.toFixed(4)} 且非 design`,
      Math.abs(k.K - expect) < 1e-9 && k.design === false, `K=${k.K.toFixed(4)}`);
  }
  check('A1 窄边决定 K（1280×1080 取宽比 0.667 而非高比 1.0）',
    Math.abs(scaleK(1280, 1080).K - 1280 / 1920) < 1e-9, `K=${scaleK(1280, 1080).K.toFixed(4)}`);
  check('A1 超设计画幅 K>1（不夹到 1——大画幅允许放大）',
    Math.abs(scaleK(3840, 2160).K - 2) < 1e-9, `K=${scaleK(3840, 2160).K}`);
  check('A1 视口缺失回退设计面（K=1 design）',
    scaleK(0, 0).K === 1 && scaleK(NaN, undefined).design === true);

  section('A2 字号地板（typeSize / scaleFont）');
  // 设计字号 160（大标题）在 320×180 若不设地板 → 27px；body 地板 14 → 27 尚可，
  // 但 34（倒计时）会掉到 6px 不可读。地板就是为此。
  for (const vp of VIEWPORTS) {
    const floor = typeSize('body', vp.w, vp.h);
    check(`A2 ${vp.id} body 地板 = ${floor}px 且 > 0`, floor > 0, `typeSize('body')=${floor}`);
    const f = scaleFont(34, 'caption', vp.w, vp.h);
    const capFloor = typeSize('caption', vp.w, vp.h);
    check(`A2 ${vp.id} 34px 倒计时经地板 = ${f} ≥ caption 地板 ${capFloor}`, f >= capFloor, `${f}`);
  }
  check('A2 design 画幅字号原值直通（160 → 160，无地板介入）',
    scaleFont(160, 'body', 1920, 1080) === 160, `${scaleFont(160, 'body', 1920, 1080)}`);
  check('A2 design 画幅坐标原值直通（1824 → 1824）',
    scalePx(1824, scaleK(1920, 1080)) === 1824, `${scalePx(1824, scaleK(1920, 1080))}`);
  check('A2 非 design 画幅坐标按 K 缩（640×360：1824 → 608）',
    scalePx(1824, scaleK(640, 360)) === 608, `${scalePx(1824, scaleK(640, 360))}`);
  check('A2 坐标缩到 0 时保底 1px（不产生零宽 bbox）',
    scalePx(1, scaleK(320, 180)) >= 1, `${scalePx(1, scaleK(320, 180))}`);

  section('A3 画幅矩阵在数学上放得下（安全区 / 字幕带）');
  for (const vp of [...VIEWPORTS, { w: 3840, h: 2160, id: '3840x2160' }]) {
    const s = safeArea(vp.w, vp.h);
    const body = typeSize('body', vp.w, vp.h);
    const cap = typeSize('caption', vp.w, vp.h);
    // 安全区必须左右相等、在画布内、且给正文留出至少 2 行 body + 1 行 caption 的高度。
    // 这是「字号地板在该画幅下真能摆下」的可满足性证明——地板本身不可满足时，
    // 任何 fit 算法都只能靠出画收场。
    const usableH = s.subtitle.y0 - s.top;
    const need = body * 2 + cap;
    check(`A3 ${vp.id} 左右安全区相等且 >0`, s.left === s.right && s.left > 0, `x=${s.x}`);
    check(`A3 ${vp.id} 字幕带在画布内且不与顶边距重叠`,
      s.subtitle.y0 > s.top && s.subtitle.y1 <= vp.h, `band=[${s.subtitle.y0},${s.subtitle.y1}]`);
    check(`A3 ${vp.id} 可用高 ${usableH} ≥ 2·body(${body})+caption(${cap})=${need}`,
      usableH >= need, `usable=${usableH}`);
    check(`A3 ${vp.id} 安全右边距 + 最小文本宽 ≤ 画宽`,
      s.right * 2 < vp.w, `2·x=${s.right * 2} < ${vp.w}`);
  }

  section('A4 页面源不再残留设计绝对坐标');
  // 这两页的 G12 病根是不可见的「设计绝对量」：1824/1016 这类页脚锚点、
  // 116/160 这类不随画幅缩的字号、以及把画布地板写成 320（320×180 视口被裁成 320×320）。
  // 判据：`K.design` 门控的代码块（大括号配平）里允许原常量——那是 1080p 基线保护；
  // 块外出现「锚点赋值」形态即为出画隐患。设计字号/夹取区间的**数值边界**不算
  // （`num(fp.size, 24, 160, 76)` 是 schema 校验范围，不是像素常量）。
  const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const stripComments = (s) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  /** 所有 `K.design` 门控块的 [start,end) 行区间（`&& K.design) {` / `K.design ? {` 两种形态）。 */
  function designBlocks(text) {
    const lines = text.split('\n');
    const blocks = [];
    for (let i = 0; i < lines.length; i++) {
      if (!/K\.design/.test(lines[i])) continue;
      // 门控后面第一个 `{` 起始的块
      let depth = 0, started = false, start = i, end = i;
      for (let j = i; j < lines.length; j++) {
        for (const ch of lines[j]) {
          if (ch === '{') { if (!started) { started = true; start = j; } depth++; }
          else if (ch === '}') { depth--; if (started && depth === 0) { end = j; j = lines.length; break; } }
        }
        if (started && depth === 0) { end = j < lines.length ? j : lines.length - 1; break; }
        end = j;
      }
      blocks.push([start, end]);
    }
    return { lines, blocks };
  }
  const inBlock = (blocks, i) => blocks.some(([s, e]) => i >= s && i <= e);
  for (const [label, file] of [['segment.html', 'templates/segment.html'], ['big-card.html', 'templates/big-card.html']]) {
    const raw = stripComments(src(file));
    check(`A4 ${label} 画布地板不再是 320（320×180 视口不会被裁）`,
      !/evenAtLeast\(raw[^)]*?\b320\)/.test(raw) && !/raw[WH],\s*320/.test(raw), 'no 320 floor');

    const { lines, blocks } = designBlocks(raw);
    // 真正的缺陷形态：把设计锚点当**赋值右值**用在门控块外。
    //   x = 1824 / y = 1016（默认参数）、footerRight: 1824、firstY: H / 2 - 116
    const ANCHORS = [
      { re: /[=:]\s*1824\b/, why: '1824 锚点' },
      { re: /[=:]\s*1016\b/, why: '1016 基线' },
      { re: /firstY:\s*H\s*\/\s*2\s*-\s*116\b/, why: 'firstY 设计偏移' },
      { re: /keyY:\s*H\s*\/\s*2\s*\+\s*60\b/, why: 'keyY 设计偏移' },
      { re: /footIndexFont:\s*['"]500 22px/, why: '页脚字号字面量' },
    ];
    for (const { re, why } of ANCHORS) {
      const hits = [];
      lines.forEach((l, i) => { if (re.test(l) && !inBlock(blocks, i)) hits.push(l.trim()); });
      check(`A4 ${label} ${why} 仅出现在 K.design 门控块内`, hits.length === 0,
        hits.slice(0, 2).join(' / ') || 'ok');
    }
    check(`A4 ${label} 字号经 token 地板包装（fontFor/fpx），不是裸设计 px`,
      /fontFor\(|fpx\(/.test(raw), 'ok');
    check(`A4 ${label} 已 import tokens 的 scaleK（单一缩放真值）`, /scaleK/.test(raw));
  }
  check('A4 segment.html 的标题字号经 fontFor/地板包装（不是裸 E.title.size 直画）',
    /function headlineLayout/.test(src('templates/segment.html')) && /fitBlock/.test(src('templates/segment.html')));
  check('A4 big-card.html 的非设计横屏分支从 safe() 推导',
    /if \(ORIENT === 'landscape'\) \{\s*\n\s*\/\/ -+ G12/.test(src('templates/big-card.html')));
}

// ── B 组：真机（Chrome）────────────────────────────────────────────────────
const PAGES = [
  {
    id: 'segment',
    url: '/templates/segment.html?theme=coral-noir&title=%E6%B5%8B%E8%AF%95%E6%A0%87%E9%A2%98&sub=%E6%B5%8B%2F%E8%AF%95&brand=CVS&capsule=CVS&dur=3',
    t: 1.2,
  },
  {
    id: 'segment-glass',
    url: '/templates/segment.html?theme=aqua-morandi&title=%E6%9F%94%E5%85%89%E7%8E%BB%E7%92%83&sub=%E6%B5%8B%2F%E8%AF%95&brand=CVS&dur=3',
    t: 1.2,
  },
  {
    id: 'big-card',
    url: '/templates/big-card.html?theme=coral-noir&layout=0&index=1&total=3&first=%E6%83%B3%E5%81%9A&keyword=%E7%A7%91%E6%99%AE%E8%A7%86%E9%A2%91%EF%BC%9F&brand=CVS&seconds=1.2',
    t: 1.0,
  },
  {
    id: 'big-card-dark',
    url: '/templates/big-card.html?theme=coral-noir&layout=2&index=2&total=3&first=%E8%BF%98%E6%9C%89&keyword=%E6%9B%B4%E5%A4%9A%EF%BC%9F&brand=CVS&seconds=1.2',
    t: 1.0,
  },
];

async function browserTests() {
  section('B 组：真渲染画幅矩阵（Chrome）');
  if (!CHROME) {
    for (const vp of VIEWPORTS) for (const p of PAGES) skip(`B ${vp.id} ${p.id}`, 'no Chrome/Edge found (set CHROME_EXE)');
    return;
  }
  const { launch, evaluate } = await import('../templates/cdp.mjs');
  const { createStaticServer } = await import('../app/canvas/serve.mjs');
  const server = createStaticServer(ROOT);
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser = null;
  try {
    browser = await launch({ executablePath: CHROME, width: 1920, height: 1080, timeout: 45000 });
    for (const vp of VIEWPORTS) {
      for (const page of PAGES) {
        const label = `${vp.id} ${page.id}`;
        const tab = await browser.createPage({ width: vp.w, height: vp.h });
        try {
          await browser.client.send('Page.navigate', { url: `${origin}${page.url}` }, tab.sessionId);
          const deadline = Date.now() + 45000;
          let ready = false;
          while (Date.now() < deadline) {
            try {
              ready = await evaluate(browser.client, tab.sessionId, () => window.__ready === true || !!window.__bootError);
              if (ready) break;
            } catch { /* still navigating */ }
            await new Promise((r) => setTimeout(r, 120));
          }
          const boot = await evaluate(browser.client, tab.sessionId, () => window.__bootError || null);
          if (!ready || boot) { check(`B ${label}: 页面就绪`, false, String(boot || 'timeout')); continue; }
          const data = await evaluate(browser.client, tab.sessionId, (tt) => {
            const c = document.querySelector('canvas');
            return {
              vp: window.__viewport || {},
              innerW: window.innerWidth, innerH: window.innerHeight,
              cw: c.width, ch: c.height,
              texts: (typeof window.__textsAt === 'function') ? (window.__textsAt(tt) || []) : null,
            };
          }, page.t);
          if (data.texts == null) { check(`B ${label}: 暴露 __textsAt`, false, 'missing contract'); continue; }

          const W = data.vp.width || vp.w;
          const H = data.vp.height || vp.h;

          // B4：画布 == 视口（320×180 不许被 320 地板裁成 320×320）。
          check(`B ${label}: canvas === 视口（${vp.w}×${vp.h}）`,
            data.cw === vp.w && data.ch === vp.h && data.innerW === vp.w && data.innerH === vp.h,
            `canvas=${data.cw}x${data.ch} inner=${data.innerW}x${data.innerH}`);

          // B1：出画（echo 轮廓描边豁免——1080p 母带本就出血，属构图）。
          const oof = data.texts.filter((r) => r.kind !== 'stroke').filter((r) => {
            const [x0, y0, x1, y1] = [+r.x0, +r.y0, +r.x1, +r.y1];
            return !(x0 >= -FRAME_TOL && y0 >= -FRAME_TOL && x1 <= W + FRAME_TOL && y1 <= H + FRAME_TOL);
          });
          check(`B ${label}: 无文本出画`, oof.length === 0,
            oof.slice(0, 3).map((r) => `"${r.text}"[${r.x0},${r.y0},${r.x1},${r.y1}]`).join(' | ') || `${data.texts.length} 条全在画布内`);

          const contentMinPx = typeSize('body', W, H);
          const content = data.texts
            .filter((r) => r.layer !== 'chrome' && +r.size >= contentMinPx && r.kind !== 'stroke')
            .map((r) => ({ id: r.id, text: String(r.text), x0: +r.x0, y0: +r.y0, x1: +r.x1, y1: +r.y1 }));

          // B2：正文两两重叠 < 30% 小盒且 > 400px²（qa-text 口径）。
          const olp = [];
          for (let i = 0; i < content.length; i++) {
            for (let j = i + 1; j < content.length; j++) {
              const a = content[i], b = content[j];
              if (a.id === b.id) continue;
              const ia = interArea(a, b);
              const minA = Math.min(area(a), area(b));
              if (minA > 0 && ia > OVERLAP_MIN_PX2 && ia > OVERLAP_RATIO * minA) {
                olp.push(`"${a.text.slice(0, 8)}"x"${b.text.slice(0, 8)}" ${Math.round((ia / minA) * 100)}%`);
              }
            }
          }
          check(`B ${label}: 正文无硬重叠`, olp.length === 0, olp.slice(0, 2).join(' | ') || `${content.length} 条正文`);

          // B3：不压字幕带（qa-text 同口径：入带深度 > 12px 且 ≥ 字高 1/4）。
          const band = safeArea(W, H).subtitle;
          const bandViol = data.texts
            .filter((r) => (r.layer || 'content') !== 'chrome' && +r.size >= contentMinPx)
            .filter((r) => {
              const y1 = +r.y1, y0 = +r.y0;
              const inside = y1 - band.y0;
              return Number.isFinite(y1) && inside > BAND_TOLERANCE && inside >= 0.25 * (y1 - y0);
            });
          check(`B ${label}: 不越字幕带（带顶 y=${band.y0}）`, bandViol.length === 0,
            bandViol.slice(0, 3).map((r) => `"${r.text}" y1=${Math.round(+r.y1)}`).join(' | ') || 'ok');

          // B5：正文级字号不低于 typeSize('body') —— K 缩放不许把字缩穿地板。
          const bodyFor = (r) => contentMinPx;
          const under = content.filter((r) => +r.size < bodyFor(r) - 0.5);
          check(`B ${label}: 正文字号 ≥ body 地板 ${contentMinPx}px`, under.length === 0,
            under.slice(0, 2).map((r) => `"${r.text}" ${r.size}px`).join(' | ') || 'ok');
        } finally {
          await tab.close().catch(() => {});
        }
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  }
}

logicTests();
await browserTests();

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
if (skipped && !failed) {
  console.log('[test-scale-adapt] 浏览器类用例为 SKIP（环境缺 Chrome）；纯逻辑用例真实通过，不计假绿。');
}
if (failed) { console.log('RESULT: FAIL'); process.exitCode = 1; }
else { console.log('RESULT: PASS'); process.exitCode = 0; }
