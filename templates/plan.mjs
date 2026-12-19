#!/usr/bin/env node
/**
 * plan.mjs — spec.json (IR) → plan.json（带段哈希的渲染计划）
 *
 * 在 timeline.mjs 的帧对齐逻辑之上补三件事：
 *   1. spec 归一化 + 校验（错误直接阻断）；
 *   2. 每段一个内容哈希 segmentHash（缓存/增量的唯一依据）；
 *   3. plan 里记录 spec 摘要、资产哈希与渲染选项，供 render-farm / compile 使用。
 *
 *   node templates/plan.mjs --spec project.spec.json --out out/plan.json --concat out/segments.txt --print
 *   node templates/plan.mjs --spec project.spec.json --check
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { buildPlan as buildLegacyPlan, concatList, formatPlan, resolveFlashEach } from './timeline.mjs';
import { normalizeSpec, validateSpec, specToTimeline, specDuration, SPEC_VERSION, ENGINE_VERSION, CONTRACT_VERSION } from './spec.mjs';
import { browserCandidates, resolveOnPath } from './cdp.mjs';
import { renderIdentity } from './render-segment.mjs';
import { fontSetIdentity } from '../scripts/lib/font-identity.mjs';
import { filterStackIdentity } from '../lib/filters/index.mjs';
import { voToCaptionDoc } from '../scripts/caption.mjs';
import { applyOverrides, resolveOverrides } from '../lib/overrides.mjs';
/* PREMIUM_MOTION_START */
import { renderProfile } from './spec.mjs';
import { buildSeamLedger, seamContinuityIssues } from './transitions.mjs';
import { premiumFrameBudget } from './effects.mjs';
/* PREMIUM_MOTION_END */

const require = createRequire(import.meta.url);
// G10/S3-3 seam gate 的数据面：入场向量语义是仓内既有定义，不新造账本——
// MOTION_PROFILES[level].transition 是「入场转场」（motion-profile.mjs 字段注释），
// transitionParams(name, 0) 给出该入场在 t=0 的初始位移 {x,y}（motion.js：位移随 t→1
// 归零，即元素从该位移处滑入）。出场侧同表只有标量档（easeOut 回弹缓动名，无方向），
// 所以静态判据落在「相邻段入场位移向量是否一致」上——方向学编辑的第一矛盾。
import { motionParams, isMotionLevel } from './motion-profile.mjs';
import { transitionParams } from './motion.js';

export const PLAN_VERSION = 2;
/* PREMIUM_MOTION_START */
/** Legacy identity strips opt-in premium blocks, so adding them cannot invalidate old caches. */
function stripPremiumMarkers(bytes) {
  const lines = bytes.toString('utf8').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const marker = lines[i].trim();
    if (marker === '/* PREMIUM_MOTION_REPLACE') {
      const original = [];
      i++;
      while (i < lines.length && lines[i].trim() !== '*/') original.push(lines[i++]);
      i++;
      while (i < lines.length && lines[i].trim() !== '/* PREMIUM_MOTION_REPLACE_END */') i++;
      out.push(...original);
      continue;
    }
    if (marker === '/* PREMIUM_MOTION_START */') {
      while (i < lines.length && lines[i].trim() !== '/* PREMIUM_MOTION_END */') i++;
      continue;
    }
    out.push(lines[i]);
  }
  return Buffer.from(out.join('\n'), 'utf8');
}
function isTextSource(abs) { return /\.(?:js|mjs|html|css|json)$/i.test(abs); }
function legacyRendererIdentity(root = process.cwd()) {
  const h = crypto.createHash('sha256');
  for (const rel of RENDER_IDENTITY_FILES) {
    try {
      const bytes = fs.readFileSync(path.join(root, rel));
      h.update(rel); h.update(isTextSource(rel) ? stripPremiumMarkers(bytes) : bytes);
    } catch { h.update(rel); h.update('missing'); }
  }
  return h.digest('hex').slice(0, 16);
}
function appendPremiumPage(page, config) {
  const raw = String(page || '');
  const q = raw.indexOf('?');
  const pathname = q >= 0 ? raw.slice(0, q) : raw;
  const params = new URLSearchParams(q >= 0 ? raw.slice(q + 1) : '');
  params.delete('profile'); params.delete('pm');
  params.set('profile', 'premium');
  if (config && typeof config === 'object' && Object.keys(config).length) params.set('pm', JSON.stringify(config));
  return `${pathname}?${params.toString()}`;
}
function stripLegacyProfileParams(page) {
  const raw = String(page || '');
  const q = raw.indexOf('?');
  if (q < 0) return raw;
  const pathname = raw.slice(0, q), params = new URLSearchParams(raw.slice(q + 1));
  params.delete('profile'); params.delete('pm');
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}
function premiumPageSupported(root, page) {
  const bare = String(page || '').split('?')[0].split('#')[0];
  if (!bare || isAbsoluteUrl(bare)) return false;
  const abs = path.resolve(root, bare);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return false;
  const src = fs.readFileSync(abs, 'utf8');
  if (/(?:^|\/)big-card\.html$/.test(bare) || /(?:^|\/)segment\.html$/.test(bare)) {
    return src.includes('isPremiumProfile') && src.includes('applyPremiumPost');
  }
  return src.includes('installPremiumHook') && src.includes('PREMIUM_MOTION_START');
}
/* PREMIUM_MOTION_END */

// S5a 运动模糊档位 → tmix 权重（词数=子帧采样倍率 N）。
export const BLUR_WEIGHTS = { weak: '1 1', normal: '1 2 1', strong: '1 2 3 2 1' };

const isAbsoluteUrl = (s) => /^https?:\/\//i.test(String(s || ''));

/** 从 HTML/JS/CSS 文本里抽本地依赖（import / @import / link / script src /
 *  CSS url() / <img src>）。
 *  S0-4：区分两类引用——importish（模块说明符，可能是 node_modules 的 bare
 *  specifier）与 resourceish（url/src/href 资源路径）。bare import 不进哈希
 *  是同类「假绿」里最难查的一种：`npm update` 改了库字节，段缓存命中出旧画面
 *  且 build 报成功。零依赖是 CVS 的卖点，所以这里升级成 E_PAGE_BARE 硬闸。 */
function localRefs(text) {
  const importish = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    // v4.9.3（证伪 F5）：动态 import('pkg') 以前两头都漏——既不进 bare 闸也不进递归。
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /@import\s+(?:url\()?['"]?([^'")\s]+)['"]?\)?/g,
  ];
  const resourceish = [
    /<link[^>]+href=["']([^"']+)["']/gi,
    /<script[^>]+src=["']([^"']+)["']/gi,
    // R3-审计（RT-04 #2）：CSS `url()` 与 `<img src>` 以前不在引用面——页面里
    // background-image 指向的素材被换掉，路径不变 hash 不变，缓存命中出旧画面。
    /url\(\s*['"]?([^'")\s]+)['"]?\)/g,
    /<img[^>]+src=["']([^"']+)["']/gi,
    /<img[^>]+srcset=["']([^"']+)["']/gi,
    /<(?:video|audio|source)[^>]+(?:src|poster)=["']([^"']+)["']/gi,
  ];
  const grab = (pats) => { const s = new Set(); for (const re of pats) for (const m of text.matchAll(re)) s.add(m[1]); return [...s]; };
  return { imports: grab(importish), resources: grab(resourceish) };
}

/**
 * 页面内容哈希：页面本身 + 递归依赖（本地 JS/CSS，深度 ≤4）。
 *
 * 为什么必须进段哈希：v2.3.4 的 segmentHash 只有页面**路径**。
 * 改 `recipe-greatwall.html` 或 `common.js` 后，路径没变、hash 没变、
 * 缓存命中 → 出片还是旧画面，而 build 报成功。这是最危险的一种「假绿」。
 *
 * @param {string} root 项目根
 * @param {string} pagePath 页面路径（可带 ?query）
 * @param {Set<string>} [seen] 递归去重集（内部用）
 * @param {number} [depth] 递归深度（内部用）
 * @param {string[]} [bare] 传入数组时收集 bare 模块说明符（S0-4 硬闸探测面）
 * @returns {string} 16 位 sha256；远程页面或缺失文件返回带前缀的标记
 */
export function pageContentHash(root, pagePath, seen = new Set(), depth = 0, bare = null, cache = null) {
  const barePath = String(pagePath || '').split('?')[0].split('#')[0];
  if (!barePath) return 'none';
  if (isAbsoluteUrl(barePath)) return `remote-uncacheable:${barePath}`;
  const abs = path.resolve(root, barePath);
  // `seen` is the current DFS path, not a global visited set: a diamond
  // dependency must hash identically whether it is reached from one page or
  // another, otherwise plan-time (cached) and render-time (fresh) disagree.
  if (seen.has(abs)) return 'cycle';
  seen.add(abs);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { seen.delete(abs); return `missing:${barePath}`; }
  if (cache && cache.has(abs)) { seen.delete(abs); return cache.get(abs); }
  if (depth >= 64) {
    const e = new Error(`E_PAGE_DEPTH: local dependency chain exceeds 64 levels at ${barePath}; simplify the page graph before rendering`);
    e.code = 'E_PAGE_DEPTH';
    throw e;
  }

  // Hash raw bytes.  Decoding binary resources as UTF-8 collapses distinct
  // invalid byte sequences to U+FFFD and used to let changed assets keep the
  // same page hash.
  /* PREMIUM_MOTION_REPLACE
  const bytes = fs.readFileSync(abs);
  */
  const rawBytes = fs.readFileSync(abs);
  const requestedProfile = arguments[6] || new URLSearchParams(String(pagePath).split('?')[1] || '').get('profile');
  const bytes = requestedProfile === 'premium' || !isTextSource(abs) ? rawBytes : stripPremiumMarkers(rawBytes);
  /* PREMIUM_MOTION_REPLACE_END */
  const own = crypto.createHash('sha256').update(bytes).digest('hex');
  const text = bytes.toString('utf8');

  const deps = [];
  // fonts.css is an index over ~1187 woff2 subsets.  Hash the actual font byte
  // set once per process (memoized by lock + stat signature) instead of either
  // trusting the lock blindly or re-reading 30 MB for every page.
  const normRel = path.relative(root, abs).split(path.sep).join('/');
  if (normRel === 'shared/fonts.css') {
    const fonts = fontSetIdentity(root, { allowSystemFonts: process.env.CVS_ALLOW_SYSTEM_FONTS === '1' });
    const h = crypto.createHash('sha256').update(`${own}|fonts:${fonts.hash}`).digest('hex').slice(0, 16);
    if (cache) cache.set(abs, h);
    seen.delete(abs);
    return h;
  }
  const { imports, resources } = localRefs(text);
  // S0-4 硬闸的探测面：bare 模块说明符（node_modules/CDN 包名）。data:/http/
  // 相对/仓内前缀之外的一律视为 bare，交给 assertPages 报 E_PAGE_BARE。
  const ROOT_PREFIXES = ['templates/', 'shared/', 'assets/', 'content/'];
  if (Array.isArray(bare)) {
    for (const ref of imports) {
      if (!ref || isAbsoluteUrl(ref) || ref.startsWith('data:') || ref.startsWith('.') || ref.startsWith('/')) continue;
      if (ROOT_PREFIXES.some((p) => ref.startsWith(p))) continue;
      bare.push(`${normRel} → ${ref}`);
    }
  }
  for (const ref of [...imports, ...resources]) {
    if (!ref || isAbsoluteUrl(ref) || ref.startsWith('data:')) continue;
    // S0-4：assets//content/ 根相对引用以前被静默跳过（换素材字节 hash 不变 =
    // RT-04 #2 同族假绿）。现在进递归哈希。
    if (!(ref.startsWith('.') || ref.startsWith('/') || ROOT_PREFIXES.some((p) => ref.startsWith(p)))) continue;
    let rel;
    if (ref.startsWith('/')) rel = ref.slice(1);
    else if (ROOT_PREFIXES.some((p) => ref.startsWith(p))) rel = ref;
    else rel = path.relative(root, path.resolve(path.dirname(abs), ref));
    /* PREMIUM_MOTION_REPLACE
    const h = pageContentHash(root, rel, seen, depth + 1, bare, cache);
    */
    const h = pageContentHash(root, rel, seen, depth + 1, bare, cache, arguments[6] || requestedProfile);
    /* PREMIUM_MOTION_REPLACE_END */
    if (h && !h.startsWith('cycle')) deps.push(`${rel.replace(/\\/g, '/')}:${h}`);
  }
  deps.sort();
  const out = crypto.createHash('sha256').update(`${own}|${deps.join('|')}`).digest('hex').slice(0, 16);
  if (cache) cache.set(abs, out);
  seen.delete(abs);
  return out;
}

/** Resolve a command exactly as the renderer does (bare names via PATH). */
function resolveExecutable(name) {
  if (!name) return null;
  const s = String(name);
  return s.includes('/') || s.includes('\\') ? path.resolve(s) : (resolveOnPath(s) || s);
}

function executableVersion(exe, args = ['--version']) {
  if (!exe) return 'missing';
  try {
    const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const line = (String((r && r.stdout) || '').trim().split('\n')[0] || path.basename(exe)).slice(0, 120);
    return `${exe}@${line}`;
  } catch { return `${exe}@unreadable`; }
}

/** Fast binary identity: path + size + mtime.  Updating Chrome/ffmpeg changes
 *  this without spawning several multi-second `--version` processes per plan. */
function executableIdentity(exe) {
  if (!exe) return 'missing';
  try {
    const st = fs.statSync(exe);
    return `${exe}:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch { return `${exe}:missing`; }
}

function playwrightExecutable() {
  for (const pkg of ['playwright', 'playwright-core']) {
    try {
      const mod = require(pkg);
      if (mod && mod.chromium && typeof mod.chromium.executablePath === 'function') {
        return { pkg, exe: mod.chromium.executablePath() };
      }
    } catch { /* try next */ }
  }
  return null;
}

function pythonToolchain() {
  const py = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const version = executableVersion(resolveExecutable(py), ['--version']);
  let numerics = 'no-numpy-scipy';
  try {
    const r = spawnSync(resolveExecutable(py), ['-c', 'import numpy,scipy; print(numpy.__version__, scipy.__version__)'], {
      encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    if (r.status === 0) numerics = String(r.stdout || '').trim().slice(0, 80);
  } catch { /* keep default */ }
  return `${version};numerics=${numerics}`;
}

const RENDER_IDENTITY_FILES = [
  'templates/render-segment.mjs', 'templates/cdp.mjs', 'templates/concat-and-encode.sh',
  'templates/synth_audio.py', 'templates/plan.mjs', 'templates/spec.mjs',
];

function rendererIdentity(root = process.cwd()) {
  const h = crypto.createHash('sha256');
  for (const rel of RENDER_IDENTITY_FILES) {
    try { h.update(rel); h.update(fs.readFileSync(path.join(root, rel))); }
    catch { h.update(rel); h.update('missing'); }
  }
  return h.digest('hex').slice(0, 16);
}

/** Toolchain identity used by both segment hashes and attestation.
 *  Shape stays node<...>|ffmpeg<...>|browser<...> for attest.mjs compatibility;
 *  subfields are semicolon-separated inside the ffmpeg/browser slots. */
let buildFpCache = null;
export function toolchainFingerprint() {
  /* PREMIUM_MOTION_START */
  const profile = arguments[0] === 'premium' ? 'premium' : 'legacy';
  /* PREMIUM_MOTION_END */
  /* PREMIUM_MOTION_REPLACE
  const renderer = rendererIdentity();
  */
  const renderer = profile === 'premium' ? rendererIdentity() : legacyRendererIdentity();
  /* PREMIUM_MOTION_REPLACE_END */
  /* PREMIUM_MOTION_REPLACE
  const envKey = JSON.stringify([
    process.env.FFMPEG_EXE || '', process.env.FFMPEG || '', process.env.FFPROBE || '',
    process.env.CHROME_EXE || '', process.env.PYTHON || '', browserCandidates().join('|'), renderer,
  ]);
  */
  const envKey = JSON.stringify([
    process.env.FFMPEG_EXE || '', process.env.FFMPEG || '', process.env.FFPROBE || '',
    process.env.CHROME_EXE || '', process.env.PYTHON || '', browserCandidates().join('|'), renderer, profile,
  ]);
  /* PREMIUM_MOTION_REPLACE_END */
  if (buildFpCache && buildFpCache.key === envKey) return buildFpCache.value;

  const versionCache = new Map();
  const ver = (exe) => {
    if (!exe) return 'missing';
    if (!versionCache.has(exe)) versionCache.set(exe, executableIdentity(exe));
    return versionCache.get(exe);
  };
  const segFfmpeg = resolveExecutable(process.env.FFMPEG_EXE || 'ffmpeg');
  const finalFfmpeg = resolveExecutable(process.env.FFMPEG || process.env.FFMPEG_EXE || 'ffmpeg');
  const ffprobe = resolveExecutable(process.env.FFPROBE || 'ffprobe');
  const ffmpeg = `seg=${ver(segFfmpeg)};final=${ver(finalFfmpeg)};probe=${ver(ffprobe)}`;

  const configured = process.env.CHROME_EXE ? resolveExecutable(process.env.CHROME_EXE) : null;
  const pw = playwrightExecutable();
  const fallback = browserCandidates()[0] || null;
  const browser = [
    `configured=${ver(configured)}`,
    `playwright=${pw ? `${pw.pkg}:${ver(pw.exe)}` : 'not-installed'}`,
    `fallback=${ver(fallback)}`,
    `renderer=${renderer}`,
  ].join(';');

  const value = `node${process.versions.node};python=${pythonToolchain()}|ffmpeg${ffmpeg}|${browser}`;
  buildFpCache = { key: envKey, value };
  return value;
}

/** 重算本地素材字节哈希。
 * R3-审计（RT-04 #3）：segmentHash 以前只信 spec 里自报的 hash——同路径换素材、
 * 声明 hash 不更新，内容寻址就命中旧字节。实测优先：声明的与实测不符 → E_ASSET_HASH；
 * 无声明时把实测值并入，返回的 Map 按 path 索引，供段哈希与 plan.spec.assets 使用。 */
export function resolveAssetHashes(spec, root) {
  const issues = [];
  const hashes = new Map();
  for (const [i, a] of (spec.assets || []).entries()) {
    if (!a || typeof a.path !== 'string' || isAbsoluteUrl(a.path)) continue;
    const bare = String(a.path).split('?')[0].split('#')[0];
    const abs = path.resolve(root, bare);
    let stat = null;
    try { stat = fs.statSync(abs); } catch { /* missing 已由 assertPages/E_ASSET_MISSING 报 */ }
    if (!stat || !stat.isFile()) continue;
    try {
      const rootReal = fs.realpathSync(root);
      const fileReal = fs.realpathSync(abs);
      if (fileReal !== rootReal && !fileReal.startsWith(rootReal + path.sep)) {
        issues.push({ code: 'E_ASSET_PATH', path: `assets[${i}].path`, level: 'error', message: `asset resolves outside project root: ${bare}` });
        continue;
      }
    } catch { /* missing/unreadable handled by existence gates */ }
    const h = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex').slice(0, 16);
    hashes.set(String(a.path), h);
    /* PREMIUM_MOTION_REPLACE
    const declared = a.hash || a.sha256;
    if (declared && String(declared).toLowerCase() !== h) {
      issues.push({
        code: 'E_ASSET_HASH', path: `assets[${i}].path`, level: 'error',
        message: `asset bytes changed since the recorded hash (${bare}): declared ${String(declared).toLowerCase().slice(0, 16)}, actual ${h}`,
      });
    }
    */
    const declared = a.hash || a.sha256;
    const declaredHex = declared ? String(declared).toLowerCase() : '';
    // Segment identity intentionally stores a 16-hex prefix. Studio imports may
    // carry the full 64-hex SHA-256 (or a 20-hex prefix), so compare after
    // normalising to that same prefix contract; a different prefix still fails.
    if (declaredHex && declaredHex !== h && !declaredHex.startsWith(h)) {
      issues.push({
        code: 'E_ASSET_HASH', path: `assets[${i}].path`, level: 'error',
        message: `asset bytes changed since the recorded hash (${bare}): declared ${declaredHex.slice(0, 16)}, actual ${h}`,
      });
    }
    /* PREMIUM_MOTION_REPLACE_END */
  }
  return { issues, hashes };
}

/** FINDING-9（v4.12/G4）：brand.mjs 把 logo 写进 meta.brandKit（不进 spec.assets），
 *  resolveAssetHashes 覆盖不到它——同路径换 logo 字节，段哈希不变、缓存命中出旧
 *  画面且 build 报成功。logo 直接决定画面像素（big-card drawBrandLogo），必须进
 *  哈希面：实测字节哈希（路径不变字节变 → 缓存失效）。missing: 前缀让「给了路径
 *  但文件不存在」同样可区分（渲染期会以 __bootError 失败，这里先把账留全）。 */
export function brandLogoHash(spec, root) {
  const p = spec && spec.meta && spec.meta.brandKit && spec.meta.brandKit.logo && spec.meta.brandKit.logo.path;
  if (!p || typeof p !== 'string') return '';
  const bare = String(p).split('?')[0].split('#')[0];
  if (!bare) return '';
  if (isAbsoluteUrl(bare)) return `remote:${bare}`;
  const abs = path.resolve(root, bare);
  // 与 assets/page 同一条 containment 规矩：品牌 kit 也是 spec 可写字段，
  // 不能变成服务端任意文件读取 oracle（哈希就是探针）。
  const rootAbs = path.resolve(root);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return `escaped:${bare}`;
  try {
    if (!fs.statSync(abs).isFile()) return `missing:${bare}`;
    return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex').slice(0, 16);
  } catch { return `missing:${bare}`; }
}

/** 段哈希：任何影响该段像素的输入都必须进来。 */
export function segmentHash(segment, meta, spec, opts = {}) {
  // R3（RT-04 #3/#4）：素材用实测哈希（与 spec.assets 同序对齐），再垫工具链指纹。
  const assetList = Array.isArray(spec.assets) ? spec.assets : [];
  let hashes;
  if (opts.assetHashes && Array.isArray(opts.assetHashes) && opts.assetHashes.length === assetList.length) {
    hashes = opts.assetHashes;
  } else {
    hashes = assetList.map((a) => a.hash || a.sha256 || null);
  }
  const assetHashes = hashes.filter(Boolean).sort();
  const scopedPatches = (spec.patches || []).filter((p) => !p.scope || p.scope === segment.id);
  const globalTransition = meta.transition ? JSON.stringify(meta.transition) : '';
  const outgoingTransition = segment.transitionOut ? JSON.stringify(segment.transitionOut) : '';
  const incomingTransition = segment.transitionIn ? JSON.stringify(segment.transitionIn) : '';
  // Only authored duration overrides need an extra hash field: frames/startFrame
  // already carry the effective quantised timing for every segment. This keeps
  // pre-edit legacy hashes byte-identical when the first E1 field is introduced.
  let durationOverride;
  let defaultDuration;
  const structure = spec.structure || {};
  if (segment.kind === 'opening') {
    durationOverride = spec.opening?.duration;
    defaultDuration = structure.opening;
  } else if (segment.kind === 'more') {
    durationOverride = spec.moreCard?.duration;
    defaultDuration = structure.moreCard;
  } else if (segment.kind === 'ending') {
    durationOverride = spec.ending?.duration;
    defaultDuration = structure.ending;
  } else if (segment.kind === 'flash') {
    durationOverride = spec.flash?.durations?.[Number(segment.index) || 0];
    defaultDuration = resolveFlashEach(spec);
  } else if (segment.kind === 'card' || segment.kind === 'style') {
    const round = Array.isArray(spec.rounds) ? spec.rounds[Number(segment.index) - 1] : null;
    durationOverride = round?.[segment.kind]?.duration;
    defaultDuration = segment.kind === 'card' ? structure.card : Number(structure.round) - Number(structure.card);
  }
  const changedDurationOverride = durationOverride !== undefined &&
    Math.abs(Number(durationOverride) - Number(defaultDuration)) > 1e-9;
  const effectiveDuration = segment.effectiveDuration ?? (segment.frames / Number(meta.fps || 30));
  const explicitEffectiveTiming = Math.abs(Number(effectiveDuration) - (segment.frames / Number(meta.fps || 30))) > 1e-9 ||
    (segment.effectiveStartFrame !== undefined && segment.effectiveStartFrame !== segment.startFrame) ||
    (segment.effectiveEndFrame !== undefined && segment.effectiveEndFrame !== segment.endFrame);
  const payload = JSON.stringify({
    plan: PLAN_VERSION,
    engine: ENGINE_VERSION,
    /* PREMIUM_MOTION_START */
    ...(meta.profile === 'premium' ? { profile: 'premium' } : {}),
    /* PREMIUM_MOTION_END */
    // v4.15/G14-F：页面契约字段面版本。QA 的可读性结论依赖它——契约变了，
    // 缓存里的旧片就不再是「同一份可判读输入」。
    contract: CONTRACT_VERSION,
    // R3（RT-04 #4）：Node/ffmpeg 版本进 payload，换工具链后缓存自然全量失效。
    /* PREMIUM_MOTION_REPLACE
    toolchain: opts.root ? toolchainFingerprint() : '',
    */
    toolchain: opts.root ? toolchainFingerprint(meta.profile === 'premium' ? 'premium' : 'legacy') : '',
    /* PREMIUM_MOTION_REPLACE_END */
    id: segment.id,
    kind: segment.kind,
    page: segment.page,
    // v2.3.5：页面及其依赖的内容哈希。没有 root（例如单测只调 hash）时留空。
    /* PREMIUM_MOTION_REPLACE
    pageHash: opts.root ? pageContentHash(opts.root, segment.page, new Set(), 0, null, opts.pageCache || null) : '',
    */
    pageHash: opts.root ? pageContentHash(opts.root, segment.page, new Set(), 0, null, opts.pageCache || null, meta.profile === 'premium' ? 'premium' : 'legacy') : '',
    /* PREMIUM_MOTION_REPLACE_END */
    // renderArgs are executable render options (--vars/--tune/--capture/...).
    // They used to be passed to the renderer but omitted from the cache key.
    render: renderIdentity(segment.renderArgs || [], {
      ...(opts.root ? { root: opts.root } : {}),
      premium: meta.profile === 'premium',
    }),
    ...(opts.renderHash ? {} : { startFrame: segment.startFrame }),
    frames: segment.frames,
    // E1：frames/startFrame 已是有效量化时序；仅显式 duration override 额外留痕。
    // outgoing 改动能脏到本段，incoming 改动能脏到下一段；与 global 相同的继承值不重复入哈希。
    ...((changedDurationOverride || explicitEffectiveTiming) ? {
      effectiveDuration,
      ...(segment.effectiveStartFrame !== undefined && segment.effectiveStartFrame !== segment.startFrame ? { effectiveStartFrame: segment.effectiveStartFrame } : {}),
      ...(segment.effectiveEndFrame !== undefined && segment.effectiveEndFrame !== segment.endFrame ? { effectiveEndFrame: segment.effectiveEndFrame } : {}),
    } : {}),
    ...(!opts.renderHash && outgoingTransition && outgoingTransition !== globalTransition ? { transitionOut: outgoingTransition } : {}),
    ...(!opts.renderHash && incomingTransition && incomingTransition !== globalTransition ? { transitionIn: incomingTransition } : {}),
    // 分辨率/帧率直接决定像素（竖屏重排、t=i/fps 采样）。缺了它们，换画幅/帧率
    // 而帧数不变时缓存命中 → 横屏帧被拷进「竖屏」成片，build 还报成功（假绿）。
    fps: meta.fps,
    width: meta.width,
    height: meta.height,
    // FINDING-6（v4.12/G4）：bpm 决定拍网格上的动效相位（generative 打拍、
    // flash 拍对齐）。以前改 bpm 全部段哈希不变 → 90BPM 片子命中 120BPM 旧缓存。
    bpm: Number(meta.bpm || (spec && spec.audio && spec.audio.bpm) || 120),
    // FINDING-9：brandKit logo 的实测字节哈希（同路径换 logo 必须失效）。
    logo: opts.logoHash || '',
    t0: segment.t0 ?? null,
    speed: segment.speed ?? null,
    motion: segment.motion || meta.motion || '',
    // 转场（v2.5）：换转场/时长必须让完整段身份失效（它改变成片拼接结果）。
    // renderHash 是纯像素身份，故意排除转场与母版起点，供增量渲染复用段文件。
    ...(opts.renderHash ? {} : { transition: meta.transition ? JSON.stringify(meta.transition) : '' }),
    theme: meta.theme || '',
    accent: meta.accent ? JSON.stringify(meta.accent) : '',
    brand: meta.brand || '',
    // S5a 运动模糊进哈希：换档位必须让全部段缓存失效（它改变每个像素的时间采样）。
    blur: meta.blur || '',
    filters: filterStackIdentity(spec?.look?.filters || []),
    video: segment.video ? JSON.stringify(segment.video) : '',
    assets: assetHashes,
    patches: scopedPatches,
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * G10/S3-3 seam gate：静态校验相邻段「出场/入场运动向量」一致性。
 *
 * 判据（纯静态、零新依赖；表数据全部来自 motion-profile.mjs + motion.js 既有定义）：
 *   - 段的有效档位 = segment.motion || plan.meta.motion || 'standard'；
 *   - 入场向量 = transitionParams(MOTION_PROFILES[档位].transition, 0) 的初始位移 (x, y)。
 *     现有四档里只有 dynamic/whip 带横向位移（+0.18，即从右侧甩入），
 *     slam/fade/glitch 均无方向分量——所以本闸当前恰好拦「whip 贴着非 whip」
 *     这类方向接缝，calm↔standard↔maximal 相邻不误报（各向同性入场视为一致）。
 *   - 不一致 → W_SEAM_DIRECTION（warn）。默认不拦；plan.mjs --strict 升级为拦截。
 *
 * @param {{segments?:Array<object>, meta?:object}} plan buildPlanFromSpec 产物或其片段
 * @returns {Array<{code:string, path:string, level:string, message:string}>}
 */
export function seamDirectionIssues(plan) {
  const issues = [];
  const segments = (plan && Array.isArray(plan.segments)) ? plan.segments : [];
  const metaMotion = plan && plan.meta && plan.meta.motion;
  const fallback = isMotionLevel(metaMotion) ? metaMotion : 'standard';
  const entry = (seg) => {
    const level = isMotionLevel(seg && seg.motion) ? seg.motion : fallback;
    const p = motionParams(level);
    const t0 = transitionParams(p.transition, 0);
    return { level, transition: p.transition, x: Number(t0.x) || 0, y: Number(t0.y) || 0 };
  };
  for (let i = 0; i + 1 < segments.length; i++) {
    const a = entry(segments[i]);
    const b = entry(segments[i + 1]);
    if (a.x === b.x && a.y === b.y) continue;
    const fmt = (v) => `${v.level}/${v.transition}(${v.x.toFixed(2)},${v.y.toFixed(2)})`;
    issues.push({
      code: 'W_SEAM_DIRECTION',
      path: `${segments[i] && segments[i].id}→${segments[i + 1] && segments[i + 1].id}`,
      level: 'warn',
      message: `seam motion vector mismatch: ${fmt(a)} next to ${fmt(b)} — unify look.motion or the per-segment style.motion (or accept the cut); --strict blocks this seam`,
    });
  }
  return issues;
}

function assertPages(spec, root, pageCache = null) {
  const missing = [];
  // fonts.css is only an index; verify the actual woff2 bytes against the lock
  // before any segment can be cached or rendered.
  if (fs.existsSync(path.join(root, 'shared', 'fonts.css'))) {
    const fonts = fontSetIdentity(root, { allowSystemFonts: process.env.CVS_ALLOW_SYSTEM_FONTS === '1' });
    if (!fonts.ok) {
      missing.push({
        code: 'E_FONT_SET_MISMATCH', path: 'shared/fonts', level: 'error',
        message: `font bytes do not match fonts.lock.json (expected ${fonts.expected || '-'}, actual ${fonts.actual || '-'}, missing ${fonts.missing?.length || 0}); run node scripts/build-fonts.mjs or restore the locked bundle`,
      });
    }
  }
  const pages = [
    ['opening.page', spec.opening.page],
    ...spec.rounds.flatMap((r, i) => [[`rounds[${i}].card.page`, r.card.page], [`rounds[${i}].style.page`, r.style.page]]),
    ['moreCard.page', spec.moreCard.page],
    ['flash.page', spec.flash.page],
    ['ending.page', spec.ending.page],
  ];
  for (const [label, page] of pages) {
    if (!page || isAbsoluteUrl(page)) continue;
    const p = String(page).split('?')[0];
    // R2-34：ERRORS.md 承诺「报错里会回显 root」——--root 指错是新手 #1 错法，
    // 不回显就等于让用户以为仓库缺文件。
    if (!fs.existsSync(path.resolve(root, p))) {
      missing.push({ code: 'E_PAGE_MISSING', path: label, message: `page not found: ${p} (resolved from --root "${root}"; run from the project root or pass --root <dir> containing ${p})`, level: 'error' });
    }
  }
  // 素材存在性：路径约束由 validateSpec 负责，这里补磁盘检查（Node 侧）。
  for (const [i, a] of (spec.assets || []).entries()) {
    const p = a && typeof a.path === 'string' ? a.path.split('?')[0].split('#')[0] : '';
    if (!p || isAbsoluteUrl(p)) continue;
    if (!fs.existsSync(path.resolve(root, p))) {
      missing.push({ code: 'E_ASSET_MISSING', path: `assets[${i}].path`, message: `asset not found: ${p}`, level: 'error' });
    }
  }
  // S0-4（内审 F5）：页面依赖图里的 bare 模块说明符（node_modules/CDN 包名）
  // 不进段哈希——库一升级就缓存命中出旧画面且 build 报成功。零依赖是卖点，
  // 升级为 plan 期硬闸（同文件去重，一次遍历顺带覆盖整条递归链）。
  const scanned = new Set();
  for (const [, page] of pages) {
    if (!page || isAbsoluteUrl(page)) continue;
    const p = String(page).split('?')[0];
    if (scanned.has(p) || !fs.existsSync(path.resolve(root, p))) continue;
    scanned.add(p);
    const bare = [];
    pageContentHash(root, p, new Set(), 0, bare, pageCache);
    for (const b of bare) {
      missing.push({ code: 'E_PAGE_BARE', path: `page ${p}`, message: `bare module import escapes segmentHash (zero-dep invariant violated): ${b}`, level: 'error' });
    }
  }
  return missing;
}

/**
 * @param {object} input  spec v1 或 timeline v1
 * @param {{root?:string,outDir?:string,checkPages?:boolean}} opts
 */
export function buildPlanFromSpec(input, opts = {}) {
  let spec = normalizeSpec(input);
  const overrideInput = opts.overrides || null;
  let overrideResult = null;
  if (overrideInput) {
    overrideResult = applyOverrides(spec, overrideInput);
    spec = overrideResult.spec;
  }
  const root = path.resolve(opts.root || process.env.CVS_ROOT || process.cwd());
  const issues = validateSpec(spec);
  if (overrideResult) issues.push(...overrideResult.warnings.map((w) => ({ ...w, level: 'warn' })));
  const pageCache = new Map();
  if (opts.checkPages !== false) issues.push(...assertPages(spec, root, pageCache));
  // R3（RT-04 #3）：素材字节哈希重算并入校验——声明与实测不符即 E_ASSET_HASH。
  const assetRes = resolveAssetHashes(spec, root);
  issues.push(...assetRes.issues);

  const errors = issues.filter((i) => i.level === 'error');
  const warnings = issues.filter((i) => i.level === 'warn');
  if (errors.length) {
    const e = new Error('invalid spec:\n  - ' + errors.map((x) => `[${x.code}] ${x.path}: ${x.message}`).join('\n  - '));
    e.code = 'SPEC_INVALID';
    e.issues = issues;
    throw e;
  }

  const timeline = specToTimeline(spec, { root, outDir: opts.outDir });
  // V3: bind frozen beat analysis to the actual BGM bytes when a BGM is declared.
  const beatBgm = spec.audio?.beats ? spec.audio?.bgm : null;
  const beatBgmAsset = beatBgm?.assetId
    ? (spec.assets || []).find((asset) => asset && asset.id === beatBgm.assetId)
    : null;
  const beatSourcePath = beatBgmAsset?.path || beatBgm?.path;
  const expectedBeatSourceSha256 = beatSourcePath
    ? (assetRes.hashes.get(String(beatSourcePath)) || null)
    : null;
  if (expectedBeatSourceSha256) timeline.meta.expectedBeatSourceSha256 = expectedBeatSourceSha256;
  const plan = buildLegacyPlan(timeline, { root, outDir: opts.outDir });
  /* PREMIUM_MOTION_START */
  const profile = renderProfile(spec);
  if (profile === 'legacy') {
    for (const s of plan.segments) s.page = stripLegacyProfileParams(s.page);
  } else {
    const unsupported = plan.segments.filter((s) => !premiumPageSupported(root, s.page));
    if (unsupported.length) {
      const issues = unsupported.map((s) => ({
        code: 'E_PREMIUM_PAGE', path: `segment ${s.id}`, level: 'error',
        message: `premium profile cannot render unsupported page "${s.page}"; add the shared premium hook or use legacy`,
      }));
      const e = new Error('invalid spec:\n  - ' + issues.map((x) => `[${x.code}] ${x.path}: ${x.message}`).join('\n  - '));
      e.code = 'SPEC_INVALID'; e.issues = issues; throw e;
    }
  }
  /* PREMIUM_MOTION_END */

  plan.version = PLAN_VERSION;
  plan.generatedBy = 'templates/plan.mjs';
  // S0-2：把工具链指纹写进 plan 文档本体——segmentHash payload 里一直有它，
  // 但外不可见；golden/跨机对账与「这台机器与产片机指纹是否一致」现在一眼可读。
  /* PREMIUM_MOTION_REPLACE
  plan.meta.toolchain = toolchainFingerprint();
  */
  plan.meta.toolchain = toolchainFingerprint(profile);
  /* PREMIUM_MOTION_REPLACE_END */
  plan.spec = {
    version: SPEC_VERSION,
    engine: ENGINE_VERSION,
    authoredBy: spec._authoredBy,
    duration: specDuration(spec),
    look: spec.look,
    format: spec.format,
    audio: spec.audio,
    motion: plan.meta.motion || null,   // v2.3：实际生效的动效档位
    accent: plan.meta.accent || null,   // v2.3.1：实际下发给页面的强调色覆盖
    copy: {
      title: plan.meta.copyTitle || null,
      sub: plan.meta.copySub || null,
      cta: plan.meta.copyCta || null,
    },
    assets: (spec.assets || []).map((a) => {
      const actual = assetRes.hashes.get(String(a.path)) || null;
      return a.kind === 'audio'
        ? { ...a, hash: actual || a.hash || a.sha256 || null }
        : { id: a.id, hash: actual || a.hash || a.sha256 || null, kind: a.kind || null, path: a.path || null };
    }),
    patches: spec.patches || [],
  };
  /* PREMIUM_MOTION_START */
  let premiumPageCache = null;
  if (profile === 'premium') {
    plan.meta.profile = 'premium';
    plan.spec.profile = 'premium';
    premiumPageCache = new Map();
    const premiumById = new Map();
    premiumById.set('00-opening', spec.opening?.params?.premium || {});
    premiumById.set('99-more', spec.moreCard?.params?.premium || {});
    premiumById.set('99-ending', spec.ending?.params?.premium || {});
    for (let i = 0; i < spec.rounds.length; i++) {
      const r = spec.rounds[i];
      premiumById.set(`${r.id}-card`, r.card?.params?.premium || {});
      premiumById.set(`${r.id}-style`, r.style?.params?.premium || {});
    }
    for (let i = 0; i < Number(spec.structure.flash.count); i++) {
      premiumById.set(`f${String(i + 1).padStart(2, '0')}`, spec.flash?.params?.premium || {});
    }
    for (const s of plan.segments) {
      const config = premiumById.get(s.id) || {};
      s.page = appendPremiumPage(s.page, config);
      const pageArg = s.renderArgs.indexOf('--page');
      if (pageArg >= 0) s.renderArgs[pageArg + 1] = s.page;
      s.premium = config;
      if (config.seam) s.seam = config.seam;
    }
  }
  /* PREMIUM_MOTION_END */
  plan.warnings = warnings.map((w) => ({ code: w.code, path: w.path, message: w.message }));
  // G10/S3-3：seam gate —— 段表成形后才能查相邻段入场向量；结果同时进
  // issues（返回值）与 plan.warnings（交付物），下游 compile/qa 只读不改。
  const seamIssues = seamDirectionIssues(plan);
  for (const s of seamIssues) {
    issues.push(s);
    plan.warnings.push({ code: s.code, path: s.path, message: s.message });
  }
  /* PREMIUM_MOTION_START */
  if (profile === 'premium') {
    plan.seamLedger = buildSeamLedger(plan.segments);
    const premiumSeam = seamContinuityIssues(plan.seamLedger);
    plan.seamIssues = premiumSeam;
    for (const s of premiumSeam) {
      issues.push(s);
      plan.warnings.push({ code: s.code, path: s.path, message: s.message, level: s.level });
    }
    const budgets = plan.segments.map((s) => premiumFrameBudget({
      width: spec.format.width, height: spec.format.height, ...(s.premium?.post || {}),
    }));
    plan.premiumBudget = budgets.reduce((max, b) => b.ratio > max.ratio ? b : max, budgets[0]);
    if (plan.premiumBudget.warn) {
      const w = { code: 'W_PREMIUM_BUDGET', path: 'render.profile', level: 'warn',
        message: `premium frame budget ratio ${plan.premiumBudget.ratio.toFixed(3)} exceeds 1.25; reduce post intensity` };
      issues.push(w); plan.warnings.push({ code: w.code, path: w.path, message: w.message });
    }
  }
  /* PREMIUM_MOTION_END */
  // S5a 运动模糊：档位 → tmix 权重（进 meta.blur → segmentHash）；渲染参数下发走
  // renderArgs（farm/batch 纯透传），qa/probe/concat 看到的输出帧率帧数与关时同构。
  plan.meta.blur = BLUR_WEIGHTS[spec.render?.motionBlur] || '';
  plan.meta.filters = spec.look?.filters || [];

  // FINDING-9：logo 哈希一次性算好，进全部段 payload（同路径换字节 = 全缓存失效）。
  const logoHash = brandLogoHash(spec, root);
  const assetById = new Map((spec.assets || []).map((a) => [a.id, a]));
  const roundByStyleId = new Map((spec.rounds || []).map((r) => [`${r.id}-style`, r]));
  const captionDoc = spec.render?.captions?.enabled === true && Array.isArray(spec.audio?.vo) && spec.audio.vo.length
    ? voToCaptionDoc(spec)
    : null;

  for (const s of plan.segments) {
    // 页面哈希同时写进段对象，便于排查「hash 为什么变了」。
    if (plan.meta.blur) s.renderArgs = [...(s.renderArgs || []), '--motion-blur', plan.meta.blur];
    if (plan.meta.filters.length) s.renderArgs = [...(s.renderArgs || []), '--filters', JSON.stringify(plan.meta.filters)];
    const round = roundByStyleId.get(s.id);
    const video = round?.style?.video;
    if (video) {
      const asset = assetById.get(video.assetId);
      const assetPath = asset?.path ? String(asset.path).split('?')[0].split('#')[0] : '';
      const assetHash = assetRes.hashes.get(assetPath) || asset?.hash || asset?.sha256 || null;
      s.video = {
        assetId: video.assetId,
        assetPath,
        assetHash,
        start: Number(video.start) || 0,
        speed: Number(video.speed) || 1,
        fit: video.fit || 'cover',
        opacity: Number.isFinite(Number(video.opacity)) ? Number(video.opacity) : 1,
        blend: video.blend || 'normal',
      };
      s.renderArgs = [...(s.renderArgs || []), '--video-asset', assetPath, '--video-config', JSON.stringify(s.video)];
    }
    if (captionDoc) {
      // Canvas 字幕吃的是母版时间轴；style.t0 是场景内偏移，不是段起点。
      // 与 plan.audio.cues / concat 一样读取 shift 后的有效 start。
      const start = Number(s.start) || 0;
      const duration = Number(s.duration) || (Number(s.frames) / (plan.meta.fps || 30));
      const end = start + duration;
      const cues = captionDoc.segments.filter((cue) => Number(cue.end) > start && Number(cue.start) < end);
      if (cues.length) {
        s.renderArgs = [...(s.renderArgs || []), '--caption-config', JSON.stringify({
          enabled: true,
          offset: start,
          cues,
          options: { ...(spec.render.captions || {}), enabled: true },
        })];
      }
    }
    /* PREMIUM_MOTION_REPLACE
    s.pageHash = pageContentHash(root, s.page, new Set(), 0, null, pageCache);
    */
    const hashCache = profile === 'premium' ? premiumPageCache : pageCache;
    s.pageHash = pageContentHash(root, s.page, new Set(), 0, null, hashCache, profile);
    /* PREMIUM_MOTION_REPLACE_END */
    const hashOptions = {
      root,
      logoHash,
      /* PREMIUM_MOTION_REPLACE
      pageCache,
      */
      pageCache: hashCache,
      /* PREMIUM_MOTION_REPLACE_END */
      assetHashes: (spec.assets || []).map((a) => assetRes.hashes.get(String(a.path)) || a.hash || a.sha256 || null),
    };
    s.hash = segmentHash(s, plan.meta, spec, hashOptions);
    if (s.effectiveDuration !== undefined) {
      s.renderHash = segmentHash(s, plan.meta, spec, { ...hashOptions, renderHash: true });
    }
  }
  plan.stats.hashed = plan.segments.length;
  if (overrideResult && overrideResult.applied.length) {
    plan.overrides = {
      digest: overrideResult.digest,
      applied: overrideResult.applied.length,
      total: overrideResult.count,
      skipped: overrideResult.warnings.length,
      ...(opts.overridesFile ? { file: path.basename(String(opts.overridesFile)) } : {}),
    };
    plan.spec.overrides = plan.overrides;
  } else if (opts.overrideMeta && opts.overrideMeta.applied) {
    plan.overrides = opts.overrideMeta;
    plan.spec.overrides = plan.overrides;
  }

  return { plan, spec, issues };
}

/* PREMIUM_MOTION_START */
/** --check uses the exact normal-build annotation path (premium URL/pm/seam/hash). */
export function checkPlanFromSpec(input, opts = {}) {
  return buildPlanFromSpec(input, { ...opts, checkPages: opts.checkPages !== false });
}
/* PREMIUM_MOTION_END */
// ── CLI ─────────────────────────────────────────────────────────────────────
// 注意：本模块同时被 compile.mjs 当库 import——CLI 解析必须收在 main() 里，
// 模块顶层解析会在库进程里拿 compile 的 argv 去查 plan 白名单（--dry-run 等
// 一律被拒），这是把 build 全链打红的回归点。
import { parseStrict, rejectUnknown } from '../scripts/lib/strict-flags.mjs';
const PROG_PLAN = 'node templates/plan.mjs';
const PLAN_KNOWN = new Set(['spec', 'out', 'concat', 'root', 'outdir', 'check', 'print', 'json', 'strict', 'help', 'overrides', 'no-overrides']);

function main() {
  // CLI 解析收在这里（本模块也作为库被 compile.mjs import，顶层解析会误伤）。
  const { args, unknown } = parseStrict(process.argv.slice(2), PLAN_KNOWN);
  if (unknown.length) rejectUnknown(PROG_PLAN, unknown, PLAN_KNOWN);
  // R2-15（N04-F3）：SKILL §0.0 的退出码表只有 0/2/10/11/12/13/14。
  // 此前 spec 错误一律 exit 1——agent 路由表没有这一支，用户写错 spec
  // 会被上报成"编译器坏了"。usage→2、spec 类错误→10、崩溃才是 1。
  if (args.help) {
    console.log(`Usage: node templates/plan.mjs --spec <project.spec.json> [options]
  --out <plan.json>       default <outDir>/plan.json
  --concat <segments.txt> default <outDir>/segments.txt
  --root <dir>            project root (default cwd)
  --outdir <dir>          override outDir
  --check                 validate only
  --strict                W_SEAM_DIRECTION (adjacent-segment motion vectors) blocks
  --print                 print segment table
  --overrides <file>      apply user overrides (default: sibling overrides.json if present)
  --no-overrides          ignore sibling overrides.json
  --json                  print plan JSON (only JSON on stdout; progress → stderr)`);
    process.exit(0);
  }
  if (!args.spec) {
    console.error('usage: node templates/plan.mjs --spec <project.spec.json> [options]  (see --help)');
    process.exit(2);
  }

  const specPath = path.resolve(String(args.spec));
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  } catch (e) {
    console.error(`[error] [E_READ] cannot read/parse spec ${specPath}: ${e.message}`);
    process.exit(10);
  }
  const root = path.resolve(String(args.root || process.cwd()));
  let overrideDoc = null;
  try {
    overrideDoc = resolveOverrides({
      specPath,
      explicit: typeof args.overrides === 'string' ? args.overrides : null,
      disabled: args['no-overrides'] === true,
    });
  } catch (e) {
    console.error(`[error] [${e.code || 'E_OVERRIDES_INVALID'}] ${e.message}`);
    process.exit(10);
  }

  if (args.check) {
    const spec = overrideDoc ? applyOverrides(normalizeSpec(raw), overrideDoc).spec : normalizeSpec(raw);
    const issues = [...validateSpec(spec), ...assertPages(spec, root, new Map())];
    // G10/S3-3：seam gate 只在 spec 无硬错时跑（有错则 timeline 构造可能抛，跳过即可）。
    if (!issues.some((i) => i.level === 'error')) {
      try {
        const tl = specToTimeline(spec, { root });
        issues.push(...seamDirectionIssues(buildLegacyPlan(tl, { root })));
      } catch { /* timeline 构造异常不是 seam 的锅，交给正常 build 路径报 */ }
    }
    /* PREMIUM_MOTION_START */
    if (renderProfile(spec) === 'premium') {
      try {
        const checked = checkPlanFromSpec(raw, { root });
        issues.splice(0, issues.length, ...checked.issues);
      } catch (e) {
        console.error(String(e.message || e));
        process.exit(e && e.code ? 10 : 1);
      }
    }
    /* PREMIUM_MOTION_END */
    for (const i of issues) console.error(`[${i.level}] [${i.code}] ${i.path}: ${i.message}`);
    // --strict：W_SEAM_DIRECTION 升级为拦截（与 compile/lint 的 strict 语义一致）。
    /* PREMIUM_MOTION_REPLACE
    const blocking = issues.filter((i) => i.level === 'error' || (args.strict && i.code === 'W_SEAM_DIRECTION'));
    */
    const blocking = issues.filter((i) => i.level === 'error' || (args.strict && i.code.startsWith('W_SEAM_')));
    /* PREMIUM_MOTION_REPLACE_END */
    if (blocking.length) {
      if (args.strict && !issues.some((i) => i.level === 'error') && issues.some((i) => i.code === 'W_SEAM_DIRECTION')) {
        console.error('[strict] W_SEAM_DIRECTION 视为失败：统一 look.motion 或去掉 --strict 接受该接缝');
      }
      process.exit(10);
    }
    console.log(`✓ spec valid: ${spec.rounds.length} rounds, ${specDuration(spec)}s @ ${spec.format.fps}fps, ${spec.look.theme}`);
    return;
  }

  let built;
  try {
    built = buildPlanFromSpec(raw, {
      root,
      outDir: args.outdir ? String(args.outdir) : undefined,
      ...(overrideDoc ? { overrides: overrideDoc, overridesFile: overrideDoc.file } : {}),
    });
  } catch (e) {
    console.error(String(e.message || e));
    // R2-15：spec 校验失败（buildPlanFromSpec 抛 SPEC_INVALID，或 E_* 码）→ 10；
    // 真正的意外崩溃才用 1。旧版一律 1，agent 路由表无法区分「用户 spec 错」与「编译器坏」。
    const code = e && e.code ? String(e.code) : '';
    process.exit(code === 'SPEC_INVALID' || code.startsWith('E_') ? 10 : 1);
  }
  const { plan, spec } = built;
  for (const w of plan.warnings) console.error(`[warn] [${w.code}] ${w.path}: ${w.message}`);
  // --strict：seam 不一致拦在写盘之前（plan.json 不落半成品账）。
  /* PREMIUM_MOTION_REPLACE
  if (args.strict && plan.warnings.some((w) => w.code === 'W_SEAM_DIRECTION')) {
    console.error('[strict] W_SEAM_DIRECTION 视为失败：统一 look.motion 或去掉 --strict 接受这些接缝');
    process.exit(10);
  }
  */
  if (args.strict && plan.warnings.some((w) => w.code.startsWith('W_SEAM_'))) {
    console.error('[strict] W_SEAM_* 视为失败：统一主方向/速度/载体或去掉 --strict 接受这些接缝');
    process.exit(10);
  }
  /* PREMIUM_MOTION_REPLACE_END */

  const outDir = plan.meta.outDir;
  const planPath = path.resolve(String(args.out || path.join(root, outDir, 'plan.json')));
  const concatPath = path.resolve(String(args.concat || path.join(root, outDir, 'segments.txt')));
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.mkdirSync(path.dirname(concatPath), { recursive: true });
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
  fs.writeFileSync(concatPath, concatList(plan));

  // R2-14（N04-F2）：--json 时 stdout 只有一行 JSON，进度行退到 stderr——
  // 此前 JSON 后面还挂着 4 行 [spec]/[plan]/…，parse 必炸。
  if (args.json) process.stdout.write(JSON.stringify(plan) + '\n');
  if (args.print && !args.json) console.log(formatPlan(plan));
  const say = args.json ? (...a) => console.error(...a) : (...a) => console.log(...a);
  say(`[spec]   ${specPath}`);
  say(`[plan]   ${planPath}`);
  say(`[concat] ${concatPath}`);
  say(`[stats]  ${plan.stats.duration.toFixed(3)}s / ${plan.stats.frames} frames / ${plan.stats.segments} segments / every segment hashed`);
}

const invokedDirectly = process.argv[1] && path.basename(process.argv[1]) === 'plan.mjs';
if (invokedDirectly) {
  try { main(); } catch (e) { console.error('[fatal]', e.stack || e); process.exit(1); }
}
