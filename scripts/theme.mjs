#!/usr/bin/env node
/**
 * theme.mjs — C3：W3C DTCG / 平铺 design tokens → theme patch（overrides v1）。
 *
 * 把设计 token 文件里的强调色映射成 spec 的 `look.accentOverride`，输出一份
 * 符合 `lib/overrides.mjs` 形状的 patch JSON（{version:1, items:[...]}）：
 *
 *   node scripts/theme.mjs import <tokens.json> --spec <project.spec.json> [--out <file>] [--apply] [--json]
 *
 *   --out <file>   写出 patch JSON（不碰 spec 目录）
 *   --apply        在 spec 同目录写 / 合并 overrides.json（writeOverridesFile；保留已有其它条目）
 *   --json         只输出一份机器可读 JSON（stdout）
 *   --help         用法
 *   默认 dry：只打印摘要 + patch，不写任何文件。
 *
 * 支持的 token 形状：
 *   DTCG 嵌套   { "color": { "accent": { "$value": "#d97757", "$type": "color" } } }
 *   平铺        { "accent": "#d97757", "accentInk": "#0e0e0d", "name": "Acme" }
 *   别名        { "color": { "brand": { "primary": { "$value": "#d97757" } },
 *                            "accent": { "$value": "{color.brand.primary}" } } }
 *   DTCG 颜色对象 { "$value": { "colorSpace": "srgb", "components": [0.851, 0.467, 0.341] } } 或 { "hex": "#d97757" }
 *
 * accent 必须经 templates/spec.mjs 的 normalizeAccentOverride 校验（#rgb / #rrggbb，
 * 可选 accentInk / accentSoft）；不合法或找不到 accent → E_THEME_TOKEN（exit 10）。
 * 文件读/解析失败 → E_THEME_READ（exit 10）。patch 应用到 spec 后必须仍是
 * normalizeSpec + validateSpec 0 error，否则 E_THEME_APPLY（exit 10）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeAccentOverride, normalizeSpec, validateSpec } from '../templates/spec.mjs';
import {
  applyOverrides, defaultOverridesPath, readOverridesFile, writeOverridesFile, overridesDigest,
} from '../lib/overrides.mjs';
import { isMainModule } from './lib/is-main.mjs';

export const THEME_COMMAND = 'theme import';
export const THEME_PATCH_VERSION = 1;

/** 本工具自己的错误（E_THEME_READ / E_THEME_TOKEN / E_THEME_APPLY；调用方按 code 决定退出码）。 */
export class ThemeError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'ThemeError';
    this.code = code;
    this.detail = detail;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/* ────────────────────────────────────────────────────────────────────────────
 * Token 扁平化（DTCG 嵌套 + 平铺）
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * 把 DTCG / 平铺文档摊平成叶子列表：{ path, parts, value, type, description }。
 * - 带 `$value` 的对象是 DTCG token 叶子（`$type` / `$description` 一并带上）。
 * - 其它普通对象视为分组递归；字符串 / 数字叶子视为平铺 token。
 * - `$` 开头的元数据键（`$type` / `$description` / `$extensions`…）不进入路径。
 */
export function flattenTokens(raw) {
  if (!isPlainObject(raw)) {
    throw new ThemeError('E_THEME_TOKEN', 'tokens root must be a JSON object');
  }
  const leaves = [];
  const visit = (node, parts) => {
    if (hasOwn(node, '$value')) {
      leaves.push({
        path: parts.join('.'),
        parts: [...parts],
        value: node.$value,
        type: typeof node.$type === 'string' ? node.$type : null,
        description: typeof node.$description === 'string' ? node.$description : null,
      });
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      if (key.startsWith('$')) continue;
      const next = [...parts, key];
      if (isPlainObject(val)) visit(val, next);
      else if (typeof val === 'string' || typeof val === 'number') {
        leaves.push({ path: next.join('.'), parts: next, value: val, type: null, description: null });
      }
    }
  };
  visit(raw, []);
  return leaves;
}

/** token 路径段：既有键本身含 `.` 的平铺写法（"color.accent"），也有嵌套分组。 */
function pathSegments(leaf) {
  return leaf.parts
    .flatMap((p) => String(p).split(/[./\\]+/))
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 把一段名字拆成词：accentInk / accent-ink / accent_ink / accent ink → ['accent','ink']。 */
function wordsOf(segment) {
  return String(segment)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((s) => s.toLowerCase());
}

/** 解开 DTCG 别名 `{color.brand.primary}`；也接受 `{path.$value}` 写法与 srgb 颜色对象。 */
export function resolveTokenValue(leaves, leaf, seen = new Set()) {
  const value = leaf.value;
  if (typeof value === 'string') {
    const m = value.trim().match(/^\{([^{}]+)\}$/);
    if (m) {
      const ref = m[1].trim();
      if (seen.has(ref)) {
        throw new ThemeError('E_THEME_TOKEN', `token alias cycle: "${leaf.path}" -> "{${ref}}"`);
      }
      const target = leaves.find((l) => l.path === ref) || leaves.find((l) => l.path === `${ref.replace(/\.\$value$/, '')}`);
      if (!target) {
        throw new ThemeError('E_THEME_TOKEN', `unresolved token alias "{${ref}}" referenced by "${leaf.path}"`);
      }
      const next = new Set(seen);
      next.add(ref);
      return resolveTokenValue(leaves, target, next);
    }
    return value;
  }
  if (isPlainObject(value)) {
    if (typeof value.hex === 'string') return value.hex;
    if (typeof value.$value === 'string') return value.$value;
    const space = String(value.colorSpace || value.color_space || 'srgb').toLowerCase();
    if (Array.isArray(value.components) && value.components.length >= 3 && space === 'srgb') {
      const comps = value.components.slice(0, 3).map(Number);
      if (comps.every((c) => Number.isFinite(c) && c >= 0 && c <= 1)) {
        return `#${comps.map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join('')}`;
      }
    }
  }
  return value;
}

/* ────────────────────────────────────────────────────────────────────────────
 * accent / accentInk / accentSoft / name / notes 识别
 * ──────────────────────────────────────────────────────────────────────────── */

/** accent 的「派生色」词：出现在同一路径里说明是 accentInk / accentSoft 之类，不是主 accent。 */
const DERIVED_WORDS = new Set([
  'ink', 'soft', 'on', 'text', 'bg', 'background', 'hover', 'active', 'pressed',
  'muted', 'subtle', 'contrast', 'disabled', 'border', 'focus', 'visited',
]);

function classifyAccent(leaf) {
  const segs = pathSegments(leaf);
  const all = segs.flatMap(wordsOf);
  if (!all.includes('accent')) return null;
  if (all.some((w) => DERIVED_WORDS.has(w))) return null;
  const last = wordsOf(segs[segs.length - 1] || '');
  let rank;
  if (last.length === 1 && last[0] === 'accent') rank = 0;
  else if (segs.some((seg) => wordsOf(seg).length === 1 && wordsOf(seg)[0] === 'accent')) rank = 1;
  else rank = 2;
  return rank;
}

function classifyPrimary(leaf) {
  const segs = pathSegments(leaf);
  const all = segs.flatMap(wordsOf);
  if (!all.includes('primary')) return null;
  if (all.some((w) => DERIVED_WORDS.has(w))) return null;
  const last = wordsOf(segs[segs.length - 1] || '');
  return last.length === 1 && last[0] === 'primary' ? 0 : 1;
}

function betterCandidate(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.leaf.parts.length !== b.leaf.parts.length) return a.leaf.parts.length - b.leaf.parts.length;
  return a.leaf.path < b.leaf.path ? -1 : a.leaf.path > b.leaf.path ? 1 : 0;
}

/** 找主 accent：优先「末段就是 accent」，其次路径里有 accent 段 / accent 词；都没有再退到 primary。 */
export function findAccentToken(leaves) {
  const accent = [];
  const primary = [];
  for (const leaf of leaves) {
    const rank = classifyAccent(leaf);
    if (rank !== null) accent.push({ leaf, rank });
    const p = classifyPrimary(leaf);
    if (p !== null) primary.push({ leaf, rank: 10 + p });
  }
  const pool = accent.length ? accent : primary;
  if (!pool.length) return null;
  pool.sort(betterCandidate);
  return pool[0].leaf;
}

/** accentInk / accentSoft：末段 accent+ink、on+accent、accent+soft，或路径末两段是 accent.ink / accent.soft。 */
export function findDerivedToken(leaves, kind) {
  const want = kind === 'ink' ? 'ink' : 'soft';
  const found = [];
  for (const leaf of leaves) {
    const segs = pathSegments(leaf);
    const wordSegs = segs.map(wordsOf);
    const last = wordSegs[wordSegs.length - 1] || [];
    let rank = -1;
    if (last.length === 2 && last[0] === 'accent' && last[1] === want) rank = 0;
    else if (kind === 'ink' && last.length === 2 && last[0] === 'on' && last[1] === 'accent') rank = 1;
    else if (wordSegs.length >= 2) {
      const prev = wordSegs[wordSegs.length - 2];
      if (prev.length === 1 && prev[0] === 'accent' && last.length === 1 && last[0] === want) rank = 2;
    }
    if (rank >= 0) found.push({ leaf, rank });
  }
  if (!found.length) return null;
  found.sort(betterCandidate);
  return found[0].leaf;
}

/** 可选 name：末段就是 name（优先最短路径：name / brand.name / meta.name）。 */
function findNameToken(leaves) {
  const found = [];
  for (const leaf of leaves) {
    const segs = pathSegments(leaf);
    const last = wordsOf(segs[segs.length - 1] || '');
    if (last.length === 1 && last[0] === 'name') found.push({ leaf, rank: 0 });
  }
  if (!found.length) return null;
  found.sort(betterCandidate);
  return found[0].leaf;
}

/** 可选 notes：notes / note / description token，或 accent token 的 $description。 */
function findNotesToken(leaves) {
  const found = [];
  for (const leaf of leaves) {
    const segs = pathSegments(leaf);
    const last = wordsOf(segs[segs.length - 1] || '');
    if (last.length === 1 && ['notes', 'note', 'description'].includes(last[0])) found.push({ leaf, rank: 0 });
  }
  if (!found.length) return null;
  found.sort(betterCandidate);
  return found[0].leaf;
}

/**
 * 从 token 文档提取主题信息。
 * 返回 { accentOverride, normalized, accentPath, accentInkPath, accentSoftPath, name, notes }。
 * 不合法 → ThemeError('E_THEME_TOKEN')。
 */
export function extractThemeTokens(rawDoc) {
  const leaves = flattenTokens(rawDoc);
  if (!leaves.length) {
    throw new ThemeError('E_THEME_TOKEN', 'no tokens found in document');
  }
  const accentLeaf = findAccentToken(leaves);
  if (!accentLeaf) {
    throw new ThemeError('E_THEME_TOKEN',
      'no recognizable accent token: expected a token named "accent" (DTCG e.g. {"color":{"accent":{"$value":"#d97757"}}} or flat {"accent":"#d97757"})');
  }
  const rawAccent = resolveTokenValue(leaves, accentLeaf);
  const inkLeaf = findDerivedToken(leaves, 'ink');
  const softLeaf = findDerivedToken(leaves, 'soft');
  const rawInk = inkLeaf ? resolveTokenValue(leaves, inkLeaf) : undefined;
  const rawSoft = softLeaf ? resolveTokenValue(leaves, softLeaf) : undefined;

  let candidate;
  if (typeof rawAccent === 'string') {
    candidate = { accent: rawAccent };
    if (rawInk !== undefined) candidate.accentInk = rawInk;
    if (rawSoft !== undefined) candidate.accentSoft = rawSoft;
  } else if (isPlainObject(rawAccent)) {
    candidate = {
      ...rawAccent,
      ...(rawInk !== undefined ? { accentInk: rawInk } : {}),
      ...(rawSoft !== undefined ? { accentSoft: rawSoft } : {}),
    };
  } else {
    candidate = { accent: rawAccent };
  }

  // 必须走 templates/spec.mjs 的唯一规范化口径：非法 #hex → null。
  const normalized = normalizeAccentOverride(candidate);
  if (!normalized || !normalized.accent) {
    throw new ThemeError('E_THEME_TOKEN',
      `accent token "${accentLeaf.path}" is not a valid accent: expected #rgb or #rrggbb, got ${JSON.stringify(rawAccent)}`);
  }

  // 只带 accent 时写成字符串（最简形态）；带 ink/soft 时写成对象（顺序固定）。
  const accentOverride = normalized.accentInk || normalized.accentSoft
    ? {
      accent: normalized.accent,
      ...(normalized.accentInk ? { accentInk: normalized.accentInk } : {}),
      ...(normalized.accentSoft ? { accentSoft: normalized.accentSoft } : {}),
    }
    : normalized.accent;

  const nameLeaf = findNameToken(leaves);
  const name = nameLeaf && typeof resolveTokenValue(leaves, nameLeaf) === 'string'
    ? resolveTokenValue(leaves, nameLeaf).trim() || null
    : null;
  const notesLeaf = findNotesToken(leaves);
  let notes = notesLeaf ? resolveTokenValue(leaves, notesLeaf) : null;
  if (typeof notes !== 'string' || !notes.trim()) notes = null;
  if (!notes && accentLeaf.description && accentLeaf.description.trim()) notes = accentLeaf.description.trim();
  if (notes) notes = notes.trim();

  return {
    accentOverride,
    normalized,
    accentPath: accentLeaf.path,
    accentInkPath: inkLeaf ? inkLeaf.path : null,
    accentSoftPath: softLeaf ? softLeaf.path : null,
    name,
    notes,
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * patch 构建 / 合并 / 校验
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * 构建 theme patch（overrides v1 文档）。
 * items[0] 必为 look.accentOverride；token 带 notes/description 时追加 meta.notes。
 */
export function buildThemePatch(extracted, { sourceFile = null } = {}) {
  if (!extracted || !extracted.normalized) {
    throw new ThemeError('E_THEME_TOKEN', 'buildThemePatch requires extractThemeTokens() output');
  }
  const src = sourceFile ? path.basename(String(sourceFile)) : null;
  const reason = `theme token "${extracted.accentPath}"${src ? ` from ${src}` : ''}${extracted.name ? ` (${extracted.name})` : ''}`;
  const items = [{
    id: 'theme-accent',
    op: 'set',
    path: 'look.accentOverride',
    value: extracted.accentOverride,
    by: 'theme-token',
    reason,
  }];
  if (extracted.notes) {
    items.push({
      id: 'theme-notes',
      op: 'set',
      path: 'meta.notes',
      value: extracted.notes,
      by: 'theme-token',
      reason: `theme token notes${src ? ` from ${src}` : ''}`,
    });
  }
  return { version: THEME_PATCH_VERSION, items };
}

/**
 * 把 patch 应用到 spec，并确认 normalizeSpec + validateSpec 不新增任何 error。
 * 返回 { spec, applied, warnings, errors, introduced, warningsSpec }。
 * 有问题时抛 ThemeError('E_THEME_APPLY')。
 */
export function applyThemePatchToSpec(specRaw, patch) {
  let base;
  try {
    base = normalizeSpec(specRaw);
  } catch (e) {
    throw new ThemeError('E_THEME_READ', `spec is not a valid spec: ${e.message}`);
  }
  const errorKey = (i) => `${i.code}|${i.path}|${i.message}`;
  const before = new Set(validateSpec(structuredClone(base)).filter((i) => i.level === 'error').map(errorKey));
  const res = applyOverrides(base, patch);
  if (res.warnings.length) {
    throw new ThemeError('E_THEME_APPLY',
      `theme patch could not be applied cleanly: ${res.warnings.map((w) => `${w.path}: ${w.message}`).join('; ')}`,
      { warnings: res.warnings });
  }
  let appliedSpec;
  try {
    appliedSpec = normalizeSpec(res.spec);
  } catch (e) {
    throw new ThemeError('E_THEME_APPLY', `spec is invalid after applying theme patch: ${e.message}`);
  }
  const issues = validateSpec(appliedSpec);
  const errors = issues.filter((i) => i.level === 'error');
  const introduced = errors.filter((i) => !before.has(errorKey(i)));
  if (introduced.length) {
    throw new ThemeError('E_THEME_APPLY',
      `theme patch introduces spec validation error(s): ${introduced.map((i) => `[${i.code}] ${i.path}: ${i.message}`).join('; ')}`,
      { errors: introduced });
  }
  return {
    spec: appliedSpec,
    applied: res.applied,
    warnings: res.warnings,
    errors,
    introduced,
    warningsSpec: issues.filter((i) => i.level === 'warn'),
    digest: res.digest,
  };
}

/**
 * 合并 patch 到已有 overrides 文档：
 * - 保留其它所有条目（user / override CLI / 其它工具写入的）；
 * - patch 涉及的同 path 旧条目被替换（重复 import 不会堆叠）；
 * - 上一次 theme import 自己写的条目（by === 'theme-token'）若不在新 patch 里（例如旧
 *   notes 这次 token 没带）一并移除，避免残留过期主题元数据。
 */
export function mergeThemeOverrides(existingDoc, patch) {
  const existingItems = existingDoc && Array.isArray(existingDoc.items) ? existingDoc.items : [];
  const patchItems = patch && Array.isArray(patch.items) ? patch.items : [];
  const replaced = new Set(patchItems.map((it) => it.path));
  const kept = existingItems.filter((it) => !replaced.has(it.path) && it.by !== 'theme-token');
  return { version: THEME_PATCH_VERSION, items: [...kept, ...patchItems] };
}

/* ────────────────────────────────────────────────────────────────────────────
 * CLI
 * ──────────────────────────────────────────────────────────────────────────── */

function usage() {
  return `Usage: node scripts/theme.mjs import <tokens.json> --spec <project.spec.json> [options]

  --spec <file>   target spec (required; patch is validated against it)
  --out <file>    write the theme patch JSON ({version:1, items:[...]}) to <file>
  --apply         merge the patch into <spec dir>/overrides.json (keeps existing items)
  --json          machine-readable output only
  --help          this text

token shapes: W3C DTCG nested ({"color":{"accent":{"$value":"#d97757"}}}),
flat ({"accent":"#d97757"}), aliases ({color.brand.primary}), srgb color objects.
errors: E_THEME_READ (read/parse), E_THEME_TOKEN (bad/missing accent), E_THEME_APPLY (patch breaks spec).`;
}

function parseArgs(argv) {
  const flags = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const key = a.slice(2);
    if (key === 'help' || key === 'json' || key === 'apply') { flags[key] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[key] = true;
    else { flags[key] = next; i++; }
  }
  return { flags, words };
}

function readJsonFile(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new ThemeError('E_THEME_READ', `cannot read ${label} ${file}: ${e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ThemeError('E_THEME_READ', `cannot parse ${label} ${file}: ${e.message}`);
  }
}

/** 可编程入口：执行一次 theme import，返回结果对象（不打印、不 process.exit）。 */
export function runThemeImport({ tokensPath, specPath, outPath = null, apply = false } = {}) {
  const tokensAbs = path.resolve(String(tokensPath || ''));
  const specAbs = path.resolve(String(specPath || ''));
  const tokensDoc = readJsonFile(tokensAbs, 'tokens');
  const specRaw = readJsonFile(specAbs, 'spec');

  const extracted = extractThemeTokens(tokensDoc);
  const patchOptions = { sourceFile: tokensAbs };
  const patch = buildThemePatch(extracted, patchOptions);
  const check = applyThemePatchToSpec(specRaw, patch);

  let wrotePatch = null;
  if (outPath) {
    const outAbs = path.resolve(String(outPath));
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, `${JSON.stringify(patch, null, 2)}\n`);
    wrotePatch = outAbs;
  }

  let overridesFile = null;
  let overridesCount = null;
  let mergedDigest = null;
  if (apply) {
    overridesFile = defaultOverridesPath(specAbs);
    let existing = { version: THEME_PATCH_VERSION, items: [] };
    if (fs.existsSync(overridesFile)) existing = readOverridesFile(overridesFile);
    const merged = mergeThemeOverrides(existing, patch);
    const saved = writeOverridesFile(overridesFile, merged);
    overridesCount = saved.items.length;
    mergedDigest = overridesDigest(saved);
  }

  return {
    ok: true,
    command: THEME_COMMAND,
    tokensFile: tokensAbs,
    specFile: specAbs,
    accent: extracted.normalized.accent,
    accentOverride: extracted.accentOverride,
    sourcePath: extracted.accentPath,
    accentInkPath: extracted.accentInkPath,
    accentSoftPath: extracted.accentSoftPath,
    name: extracted.name,
    notes: extracted.notes,
    patch,
    patchDigest: overridesDigest(patch),
    dryRun: !outPath && !apply,
    wrotePatch,
    applied: !!apply,
    overridesFile,
    overridesCount,
    overridesDigest: mergedDigest,
    validation: {
      applied: check.applied.length,
      errors: check.introduced.length,
      specErrors: check.errors.length,
      warnings: check.warningsSpec.length,
    },
  };
}

function main(argv = process.argv.slice(2)) {
  const { flags, words } = parseArgs(argv);
  if (flags.help) {
    console.log(usage());
    return 0;
  }
  const sub = words[0];
  if (!sub) {
    console.error(usage());
    console.error('[error] [E_USAGE] missing subcommand (expected: import)');
    return 2;
  }
  if (sub !== 'import') {
    console.error(`[error] [E_UNKNOWN_SUBCOMMAND] cvs theme ${sub}`);
    console.error(usage());
    return 2;
  }
  if (words.length < 2) {
    console.error(usage());
    console.error('[error] [E_USAGE] missing <tokens.json>');
    return 2;
  }
  if (!flags.spec || flags.spec === true) {
    console.error(usage());
    console.error('[error] [E_USAGE] --spec <project.spec.json> is required');
    return 2;
  }
  for (const key of Object.keys(flags)) {
    if (!['spec', 'out', 'apply', 'json', 'help'].includes(key)) {
      console.error(`[error] [E_USAGE] unknown flag --${key}`);
      return 2;
    }
  }
  if (flags.out === true) {
    console.error('[error] [E_USAGE] --out requires a file path');
    return 2;
  }

  try {
    const result = runThemeImport({
      tokensPath: words[1],
      specPath: flags.spec,
      outPath: flags.out || null,
      apply: flags.apply === true,
    });
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    console.log(`[theme] accent ${result.accent} ← token "${result.sourcePath}"${result.name ? ` · ${result.name}` : ''}`);
    console.log(`[theme] override look.accentOverride = ${JSON.stringify(result.accentOverride)} · ${result.patch.items.length} item(s) · patch digest ${result.patchDigest}`);
    console.log(JSON.stringify(result.patch, null, 2));
    if (result.wrotePatch) console.log(`[theme] wrote patch ${result.wrotePatch}`);
    if (result.applied) {
      console.log(`[theme] merged into ${result.overridesFile} (${result.overridesCount} item(s), digest ${result.overridesDigest})`);
    }
    if (result.dryRun) console.log('[dry-run] nothing written (use --out <file> for the patch, --apply for overrides.json)');
    return 0;
  } catch (e) {
    const code = e.code || 'E_THEME_READ';
    console.error(`[error] [${code}] ${e.message}`);
    if (flags.json) console.log(JSON.stringify({ ok: false, command: THEME_COMMAND, code, message: e.message }));
    return 10;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main();
}
