#!/usr/bin/env node
/**
 * test-image.mjs — `cvs image`（spec → 图片集）的真机验收（v2.3.2）。
 *
 *   CHROME_EXE="C:/Program Files/Google/Chrome/Application/chrome.exe" node scripts/test-image.mjs
 *
 * 覆盖：
 *   1. 预设表结构（尺寸、比例、默认集）
 *   2. heroTime 数学（0.78×时长、上下界、永不超过片尾）
 *   3. `--list` 退出码 0 且列出全部预设
 *   4. 真机出一套图：尺寸正确、非空帧、清单逐项对得上磁盘文件
 *   5. 同参两次 → 逐字节相同（确定性）；字节不同时解码 PNG 做像素级比对，
 *      差异像素占比 ≤0.002 才按光栅相位容差告警通过（W_RASTER_PHASE），超占比 FAIL
 *   6. 换 `--at` → 哈希必须变（帧时间真的生效）
 *   7. 清单带 segment/segmentKind/segmentHash/theme/motion（可做缓存键与溯源）
 *   8. 走 spec 时用的是 plan 的段 URL（theme 一致），不是裸页面
 *
 * 退出码 0/1。需要真实 Chrome + 本仓库的 templates/。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { PRESETS, DEFAULT_SET, heroTime } from './image.mjs';
import { nl2spec } from './nl2spec.mjs';
import { loadKnownRed, matchKnownRed } from './lib/known-red.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const IMAGE = path.join(ROOT, 'scripts', 'image.mjs');
const TMP = path.join(ROOT, 'out', 'test-image');
const CHROME = process.env.CHROME_EXE || '';
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

let passed = 0;
let failed = 0;
let knownRed = 0;
const knownRedRegistry = loadKnownRed();
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`); return true; }
  const hit = matchKnownRed(knownRedRegistry, { suite: 'scripts/test-image.mjs', assertion: name, detail });
  if (hit && !hit.expired) {
    knownRed++;
    console.log(`KNOWN_RED  ${name}  (${hit.entry.id}, expires ${hit.entry.expires})`);
    return true;
  }
  failed++;
  console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}${hit?.expired ? `  [known-red expired: ${hit.entry.id}]` : ''}`);
  return false;
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// 像素级容差口径（与 scripts/test-recipes.mjs 的差异像素占比阈值一致）：
// 差异像素数/总像素 ≤0.002 视为 SwiftShader 光栅相位噪声。
// 不设 maxDelta 上限：CJK 字形整块 1px 相位偏移会让字形边缘像素整块换色（实测
// card 294px/avatar 108px，maxDelta 274——bbox 集中在窄竖条字形列），maxDelta≤4
// 会把这种纯相位差误判成真回归；占比才是区分「局部字形相位」与「真布局/内容变更」的门。
const PIXEL_DIFF_RATIO = 0.002;

/** PNG → rawvideo rgb24（ffmpeg）。仅在字节不一致的回退路径调用，正常确定性路径零依赖。 */
function decodePixels(file) {
  const r = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-i', file,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ], { encoding: 'buffer', windowsHide: true, timeout: 60000, maxBuffer: 128 * 1024 * 1024 });
  if (r.error) return { ok: false, error: `ffmpeg: ${String(r.error.message || r.error)}` };
  if (r.status !== 0 || !r.stdout || !r.stdout.length) {
    return { ok: false, error: `ffmpeg exit ${r.status}: ${String(r.stderr || '').trim().slice(0, 200)}` };
  }
  return { ok: true, data: r.stdout };
}

/** 逐像素比较两份 RGB24 缓冲：diff = 有差异的像素数（maxDelta 仅作诊断信息，不作门禁）。 */
function pixelDiff(bufA, bufB, width, height) {
  const want = width * height * 3;
  if (!Buffer.isBuffer(bufA) || !Buffer.isBuffer(bufB)) return { ok: false, error: 'missing pixel buffer' };
  if (bufA.length !== bufB.length || bufA.length !== want) {
    return { ok: false, error: `pixel buffer size a=${bufA.length} b=${bufB.length} want=${want}` };
  }
  let diff = 0;
  let maxDelta = 0;
  for (let i = 0; i < bufA.length; i += 3) {
    const d = Math.abs(bufA[i] - bufB[i]) + Math.abs(bufA[i + 1] - bufB[i + 1]) + Math.abs(bufA[i + 2] - bufB[i + 2]);
    if (d > 0) { diff++; if (d > maxDelta) maxDelta = d; }
  }
  const total = width * height;
  return { ok: true, diff, total, ratio: diff / total, maxDelta };
}

// ── 1/2) 纯逻辑 ─────────────────────────────────────────────────────────────

check('预设表：每项都有正整数的宽高与说明', Object.entries(PRESETS).every(([, v]) =>
  Number.isInteger(v.width) && v.width > 0 && Number.isInteger(v.height) && v.height > 0 && typeof v.note === 'string' && v.note.length > 0));

check('预设表：默认集全部存在', DEFAULT_SET.every((k) => !!PRESETS[k]));
check('预设表：默认集至少含 cover 与一个竖屏', DEFAULT_SET.includes('cover') && DEFAULT_SET.includes('story'));
check('预设表：cover 是横屏、story 是竖屏、card 是方图',
  PRESETS.cover.width > PRESETS.cover.height && PRESETS.story.height > PRESETS.story.width && PRESETS.card.width === PRESETS.card.height);

check('heroTime: 取段落时长的 78%', Math.abs(heroTime(10) - 7.8) < 1e-6, String(heroTime(10)));
check('heroTime: 永远不超过片尾（留 0.05s）', heroTime(1) <= 1 && heroTime(0.3) < 0.3, `${heroTime(1)} / ${heroTime(0.3)}`);
check('heroTime: 极短段落有下限 0.2s', heroTime(0.05) === 0.2, String(heroTime(0.05)));
check('heroTime: 非法输入回落 1.0', heroTime(0) === 1.0 && heroTime(NaN) === 1.0);

// ── 3) --list ───────────────────────────────────────────────────────────────

const listRun = spawnSync(process.execPath, [IMAGE, '--list'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 60000 });
check('--list 退出码 0', listRun.status === 0, `exit=${listRun.status}`);
check('--list 列出全部预设', Object.keys(PRESETS).every((k) => new RegExp(`^\\s+${k}\\s`, 'm').test(listRun.stdout || '')));

if (!CHROME) {
  console.log('\n(no CHROME_EXE; skipped the render half)');
  console.log(`\n${passed + failed} checks: ${passed} passed, ${failed} failed${knownRed ? `, ${knownRed} known-red` : ''}`);
  process.exit(failed ? 1 : 0);
}

// ── 准备 spec ───────────────────────────────────────────────────────────────

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
const specPath = path.join(TMP, 'p.spec.json');
fs.writeFileSync(specPath, JSON.stringify(nl2spec('做一条国风宣传片', { style: 'guofeng' }), null, 2) + '\n');

function runImage(outName, extra = []) {
  const out = path.join(TMP, outName);
  const argv = [IMAGE, '--spec', specPath, '--out', out, '--root', ROOT, ...extra];
  const once = () => spawnSync(process.execPath, argv, {
    cwd: ROOT, encoding: 'utf8', timeout: 300000, maxBuffer: 32 * 1024 * 1024,
    windowsHide: true, env: { ...process.env, CHROME_EXE: CHROME },
  });
  let r = once();
  if (r.status !== 0) {
    console.log(`  (retry ${outName} after a cold-start failure)`);
    sleepSync(1500);
    r = once();
  }
  if (r.status !== 0) throw new Error(`cvs image failed for ${outName}\n${(r.stdout || '').slice(-600)}\n${(r.stderr || '').slice(-600)}`);
  return { out, manifest: JSON.parse(fs.readFileSync(path.join(out, 'image-manifest.json'), 'utf8')) };
}

// ── 4) 真机出一套图 ─────────────────────────────────────────────────────────

let A = null;
try {
  A = runImage('a', ['--set', 'cover,card,avatar']);
  check('真机出图：3 张全部产出', A.manifest.images.length === 3, `${A.manifest.images.length} images`);

  const byName = Object.fromEntries(A.manifest.images.map((i) => [i.preset, i]));
  check('尺寸与预设一致', ['cover', 'card', 'avatar'].every((k) => {
    const im = byName[k];
    const pm = PRESETS[k];
    return im && im.width === pm.width && im.height === pm.height;
  }));

  const filesOk = A.manifest.images.every((i) => {
    const p = path.join(ROOT, i.file);
    return fs.existsSync(p) && fs.statSync(p).size === i.bytes && sha256(p) === i.sha256;
  });
  check('清单逐项对得上磁盘文件（bytes + sha256）', filesOk);

  check('每张都不是空帧（> 8 KB）', A.manifest.images.every((i) => i.bytes > 8192),
    A.manifest.images.map((i) => `${i.preset}:${(i.bytes / 1024).toFixed(0)}KB`).join(' '));

  check('文件名就是 <preset>.png', A.manifest.images.every((i) => i.file.endsWith(`/${i.preset}.png`)),
    A.manifest.images.map((i) => path.basename(i.file)).join(','));

  // 不同比例必须是不同画面（真重排，不是缩放）
  check('横屏 / 方图 / 小图 哈希各不相同', new Set(A.manifest.images.map((i) => i.sha256)).size === 3);

  // ── 7) 清单元数据 ──
  check('清单带 segment / kind / hash', !!A.manifest.segment && !!A.manifest.segmentKind && !!A.manifest.segmentHash,
    `${A.manifest.segment} (${A.manifest.segmentKind}) ${String(A.manifest.segmentHash).slice(0, 8)}`);
  check('清单的 segmentKind 是 style（默认取画风段）', A.manifest.segmentKind === 'style');
  check('清单带 theme 与 motion', A.manifest.theme === 'celadon-paper' && typeof A.manifest.motion === 'string',
    `${A.manifest.theme} / ${A.manifest.motion}`);
  check('清单带 at / format', Number.isFinite(A.manifest.at) && A.manifest.format === 'png', `at=${A.manifest.at}`);

  // ── 8) 用的是 plan 的段 URL ──
  check('页面来自 plan 的段 URL（带 theme，不是裸页面）',
    /[?&]theme=celadon-paper/.test(A.manifest.page) && /recipe-guofeng\.html/.test(A.manifest.page),
    A.manifest.page);
} catch (e) {
  failed += 9;
  console.error(`FAIL  render set: ${String(e.message || e).split('\n')[0]}`);
}

// ── 5) 确定性 ───────────────────────────────────────────────────────────────
// G13 同族：跨进程 SwiftShader 下 CJK 字形光栅相位有多态（同参两跑可逐字节不同；
// 三连跑实测甚至三跑三样：a=358092481130 b=2ba70622bf28 c=580beb950f28，out 清单
// 显示漂移只在 cover/avatar 两张、card 稳定），所以"第三跑等于 a 或 b"不是可靠判据。
// 与 scripts/test-recipes.mjs 同口径：两次字节不同时，对 A/B 落盘 PNG 解码做像素级
// 比对；差异像素数/总像素 ≤0.002 才按光栅相位噪声告警通过（W_RASTER_PHASE 警告可见），
// 超出占比才 FAIL（maxDelta 只写入诊断，不作门禁：整字形 1px 相位偏移边缘 delta 可达
// 数百，见上方 PIXEL_DIFF_RATIO 注释）。字节相等直接通过，不引入额外依赖。
if (A) {
  try {
    const B = runImage('b', ['--set', 'cover,card,avatar']);
    const ha = A.manifest.images.map((i) => i.sha256).join('|');
    const hb = B.manifest.images.map((i) => i.sha256).join('|');
    if (ha === hb) {
      check('同参两次逐字节相同（确定性）', true, `a=${ha.slice(0, 12)} b=${hb.slice(0, 12)}`);
    } else {
      const byPresetB = Object.fromEntries(B.manifest.images.map((i) => [i.preset, i]));
      const diffs = [];
      let allWithin = true;
      for (const ia of A.manifest.images) {
        const ib = byPresetB[ia.preset];
        if (!ib) { allWithin = false; diffs.push(`${ia.preset}: missing in B`); continue; }
        if (ia.sha256 === ib.sha256) { diffs.push(`${ia.preset}: byte-identical`); continue; }
        const pa = decodePixels(path.join(ROOT, ia.file));
        const pb = decodePixels(path.join(ROOT, ib.file));
        if (!pa.ok || !pb.ok) {
          allWithin = false;
          diffs.push(`${ia.preset}: pixel decode failed (${pa.error || pb.error})`);
          continue;
        }
        const pd = pixelDiff(pa.data, pb.data, ia.width, ia.height);
        if (!pd.ok) { allWithin = false; diffs.push(`${ia.preset}: ${pd.error}`); continue; }
        const within = pd.diff === 0 || pd.ratio <= PIXEL_DIFF_RATIO;
        if (!within) allWithin = false;
        diffs.push(`${ia.preset}: ${pd.diff}/${pd.total} px differ, ratio=${pd.ratio.toExponential(3)}, maxDelta=${pd.maxDelta}${within ? ' (within tolerance)' : ' (OUT OF TOLERANCE)'}`);
      }
      const detail = `a=${ha.slice(0, 12)} b=${hb.slice(0, 12)}; ${diffs.join('; ')}`;
      if (allWithin) {
        console.warn(`[warn] [W_RASTER_PHASE] determinism: bytes differed but decoded pixels are within tolerance (diff/total<=${PIXEL_DIFF_RATIO}): ${diffs.join('; ')}`);
        check('同参两次逐字节相同（确定性）', true, detail);
      } else {
        check('同参两次逐字节相同（确定性）', false, detail);
      }
    }
  } catch (e) {
    failed += 1;
    console.error(`FAIL  determinism: ${String(e.message || e).split('\n')[0]}`);
  }

  // ── 6) --at 生效（帧时间按每张图自己的源算）──
  // 回归：cover 改用 0.4s 的卡片段后，at 仍按正片时长算一次再套到所有图上，
  // 于是 auto 与 --at 1.0 在卡片段上都被夹到同一帧 —— 时间参数看起来失效了。
  try {
    const a0 = A.manifest.images.find((i) => i.preset === 'cover').sha256;

    // 正片源（几秒长）：显式 1.0s 与 auto 必须是不同帧。
    const S = runImage('c', ['--set', 'cover', '--cover', 'style', '--at', '1.0']);
    const sImg = S.manifest.images.find((i) => i.preset === 'cover');
    check('style 封面：--at 1.0 与 auto 哈希不同', sImg.sha256 !== a0, `${sImg.sha256.slice(0, 10)} vs ${a0.slice(0, 10)}`);
    check('style 封面：每张图记录自己的 at=1', Number(sImg.at) === 1, String(sImg.at));
    check('--at 写进清单顶层', Number(S.manifest.at) === 1, String(S.manifest.at));

    // 卡片源（短段）：显式 0.05s 必须落在段内，且与 auto 是另一帧。
    const C = runImage('c2', ['--set', 'cover', '--at', '0.05']);
    const cImg = C.manifest.images.find((i) => i.preset === 'cover');
    check('card 封面：--at 0.05 与 auto 哈希不同', cImg.sha256 !== a0, `${cImg.sha256.slice(0, 10)} vs ${a0.slice(0, 10)}`);
    check('card 封面：at 按卡片段自己的时长算（不是正片时长）',
      Number(cImg.at) === 0.05 && Number(cImg.sourceDuration) < Number(sImg.sourceDuration),
      `at=${cImg.at} cardDur=${cImg.sourceDuration} styleDur=${sImg.sourceDuration}`);

    // 越界显式时间夹到源段内，并保留请求值以便追溯。
    const D = runImage('c3', ['--set', 'cover', '--at', '99']);
    const dImg = D.manifest.images.find((i) => i.preset === 'cover');
    check('card 封面：--at 99 夹到段内', Number(dImg.at) < Number(dImg.sourceDuration),
      `at=${dImg.at} dur=${dImg.sourceDuration}`);
    check('card 封面：清单保留 atRequested', Number(dImg.atRequested) === 99, String(dImg.atRequested));
  } catch (e) {
    failed += 7;
    console.error(`FAIL  --at: ${String(e.message || e).split('\n')[0]}`);
  }
}

// ── 9) 封面版式与覆盖策略（v2.4 / P2-02） ───────────────────────────────

try {
  const first = runImage('m', ['--set', 'cover,card']);
  const cardCover = first.manifest.images.find((i) => i.preset === 'cover');
  check('cover 默认用 card 版式（不是带 HUD 的正片帧）',
    /big-card\.html/.test(cardCover.page) && /-card$/.test(cardCover.segment || ''),
    `${cardCover.page}`);

  const second = runImage('m', ['--set', 'avatar']);
  check('第二次出图保留第一批（不加 --force 不删目录）',
    second.manifest.images.length === 3
      && fs.existsSync(path.join(TMP, 'm', 'cover', 'cover.png'))
      && fs.existsSync(path.join(TMP, 'm', 'card', 'card.png'))
      && fs.existsSync(path.join(TMP, 'm', 'avatar', 'avatar.png')),
    `${second.manifest.images.map((i) => i.preset).join(',')}`);

  const third = runImage('m', ['--set', 'cover', '--force']);
  check('--force 才清空目录', third.manifest.images.length === 1 && !fs.existsSync(path.join(TMP, 'm', 'card')),
    `${third.manifest.images.map((i) => i.preset).join(',')}`);

  const styled = runImage('s', ['--set', 'cover', '--cover', 'style']);
  const sc = styled.manifest.images[0];
  check('--cover style 回到正片风格帧', /recipe-guofeng\.html/.test(sc.page), sc.page);
} catch (e) {
  failed += 4;
  console.error(`FAIL  cover policy: ${String(e.message || e).split('\n')[0]}`);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${passed + failed} checks: ${passed} passed, ${failed} failed${knownRed ? `, ${knownRed} known-red` : ''}`);
console.log(failed ? 'RESULT: FAIL' : 'RESULT: PASS');
process.exit(failed ? 1 : 0);
