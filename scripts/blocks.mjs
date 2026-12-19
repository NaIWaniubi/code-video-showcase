#!/usr/bin/env node
/**
 * blocks.mjs — CVS 可安装积木库（C1）：确定性 block registry + 安装入口。
 *
 * 积木 = 若干确定性 spec 补丁（与 lib/overrides.mjs 同形：{version:1, items:[{op,path,value}]}）。
 * 安装积木 = 把补丁通过 applyOverrides 套到目标 spec 的副本上，再用 templates/spec.mjs 的
 * normalizeSpec + validateSpec 复核；默认不写盘，--apply 才回写原 spec，--out 写副本。
 *
 *   node scripts/blocks.mjs list [--category x] [--json]
 *   node scripts/blocks.mjs show <id> [--json]
 *   node scripts/blocks.mjs add <id> --spec <project.spec.json> [--out <file>] [--apply]
 *                                  [--round <r01>] [--json]
 *   node scripts/blocks.mjs gallery [--out assets/blocks.html] [--json]
 *
 * 说明：
 *   - 轮次类积木的 patch 路径含 `{{round}}` 占位（如 rounds[id={{round}}].style.copy.title），
 *     由 --round 展开（默认 r01）；未知轮次 → E_BLOCK_ROUND。
 *   - 内容文件：content/blocks/index.json + content/blocks/<id>/block.json；
 *     每个 block 的 hash 是稳定 JSON（键排序）的 sha256，改内容不改 hash 会被 load 拒收。
 *   - 纯本地、零外链、确定性：同输入同字节输出。
 *
 * 退出码：0 ok · 2 usage · 10 blocks/spec 错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/is-main.mjs';
import { writeFileAtomic } from './lib/atomic.mjs';
import { applyOverrides, normalizeOverrides, OverrideError } from '../lib/overrides.mjs';
import { normalizeSpec, validateSpec } from '../templates/spec.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
export const BLOCKS_DIR = path.join(ROOT, 'content', 'blocks');
export const INDEX_FILE = 'index.json';
export const INDEX_SCHEMA = 'cvs.blocks/1';
export const BLOCK_SCHEMA = 'cvs.block/1';
export const DEFAULT_ROUND = 'r01';
export const MIN_BLOCKS = 24;
/** 与 templates/spec.mjs 的 SAFE_ID_RE 同口径：round.id 会进文件名。 */
export const ROUND_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const BLOCK_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const ROUND_TOKEN = '{{round}}';
export const BLOCK_REQUIRED_FIELDS = ['id', 'name', 'category', 'description', 'version', 'license'];

export class BlockError extends Error {
  constructor(code, message, exitCode = 10, detail = {}) {
    super(message);
    this.name = 'BlockError';
    this.code = code;
    this.exitCode = exitCode;
    this.detail = detail;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;

/** 稳定 JSON：对象键排序、无多余空白 — 内容哈希不依赖格式化/键顺序。 */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 积木内容哈希：覆盖除 hash 外的全部语义字段（元数据 + 补丁）。 */
export function blockHash(block) {
  const payload = {
    id: block.id,
    name: block.name,
    category: block.category,
    description: block.description,
    version: block.version,
    license: block.license,
    scope: block.scope || 'global',
    params: Array.isArray(block.params) ? block.params : [],
    patch: block.patch,
  };
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function assertSafeChildPath(dir, rel, label) {
  if (!nonEmptyString(rel)) throw new BlockError('E_BLOCK_INDEX', `${label}: file must be a non-empty relative path`);
  const norm = String(rel).replace(/\\/g, '/');
  const segs = norm.split('/');
  if (path.isAbsolute(norm) || /^[A-Za-z]:/.test(norm) || segs.includes('..')) {
    throw new BlockError('E_BLOCK_INDEX', `${label}: file "${rel}" escapes content/blocks`);
  }
  const abs = path.resolve(dir, norm);
  const rootAbs = path.resolve(dir);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw new BlockError('E_BLOCK_INDEX', `${label}: file "${rel}" escapes content/blocks`);
  }
  return abs;
}

function readJsonFile(file, code, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new BlockError(code, `cannot read ${label} ${file}: ${e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new BlockError(code, `cannot parse ${label} ${file}: ${e.message}`);
  }
}

/** 读取并校验 index.json。任何结构损坏 → E_BLOCK_INDEX。 */
export function loadIndex(blocksDir = BLOCKS_DIR) {
  const file = path.join(blocksDir, INDEX_FILE);
  const doc = readJsonFile(file, 'E_BLOCK_INDEX', 'block index');
  if (!isPlainObject(doc)) throw new BlockError('E_BLOCK_INDEX', `block index ${file} must be a JSON object`);
  if (doc.schema !== INDEX_SCHEMA) {
    throw new BlockError('E_BLOCK_INDEX', `block index schema must be "${INDEX_SCHEMA}", got ${JSON.stringify(doc.schema)}`);
  }
  if (!Array.isArray(doc.categories) || !doc.categories.length) {
    throw new BlockError('E_BLOCK_INDEX', 'block index categories[] must be a non-empty array');
  }
  const catIds = new Set();
  for (const c of doc.categories) {
    if (!isPlainObject(c) || typeof c.id !== 'string' || !c.id || typeof c.name !== 'string' || !c.name) {
      throw new BlockError('E_BLOCK_INDEX', `block index has an invalid category entry: ${JSON.stringify(c)}`);
    }
    if (catIds.has(c.id)) throw new BlockError('E_BLOCK_INDEX', `duplicate category id "${c.id}"`);
    catIds.add(c.id);
  }
  if (!Array.isArray(doc.blocks)) throw new BlockError('E_BLOCK_INDEX', 'block index blocks[] must be an array');
  const seen = new Set();
  doc.blocks.forEach((b, i) => {
    const at = `blocks[${i}]`;
    if (!isPlainObject(b)) throw new BlockError('E_BLOCK_INDEX', `${at} must be an object`);
    for (const k of BLOCK_REQUIRED_FIELDS) {
      if (!nonEmptyString(b[k])) throw new BlockError('E_BLOCK_INDEX', `${at}.${k} is required and must be a non-empty string`);
    }
    if (!BLOCK_ID_RE.test(b.id)) throw new BlockError('E_BLOCK_INDEX', `${at}.id "${b.id}" must match ${BLOCK_ID_RE}`);
    if (seen.has(b.id)) throw new BlockError('E_BLOCK_INDEX', `duplicate block id "${b.id}"`);
    seen.add(b.id);
    if (!catIds.has(b.category)) throw new BlockError('E_BLOCK_INDEX', `${at}.category "${b.category}" is not declared in categories[]`);
    assertSafeChildPath(blocksDir, b.file, `${at}.file`);
    if (b.hash !== undefined && !/^[a-f0-9]{64}$/.test(String(b.hash))) {
      throw new BlockError('E_BLOCK_INDEX', `${at}.hash must be a lowercase sha256 hex string`);
    }
  });
  return doc;
}

/** 校验 patch 形状并归一化成 overrides 文档；坏形状 → E_BLOCK_PATCH。 */
export function normalizePatch(rawPatch, label = 'patch') {
  if (rawPatch == null) throw new BlockError('E_BLOCK_PATCH', `${label} is missing`);
  const doc = Array.isArray(rawPatch) ? { version: 1, items: rawPatch } : rawPatch;
  if (!isPlainObject(doc)) throw new BlockError('E_BLOCK_PATCH', `${label} must be an object {version,items} or an items array`);
  if (doc.version !== undefined && Number(doc.version) !== 1) {
    throw new BlockError('E_BLOCK_PATCH', `${label}.version must be 1, got ${JSON.stringify(doc.version)}`);
  }
  if (!Array.isArray(doc.items) || doc.items.length === 0) {
    throw new BlockError('E_BLOCK_PATCH', `${label}.items must be a non-empty array`);
  }
  const items = doc.items.map((it, i) => {
    if (!isPlainObject(it)) throw new BlockError('E_BLOCK_PATCH', `${label}.items[${i}] must be an object {op,path,value}`);
    const op = it.op === undefined ? 'set' : String(it.op);
    if (!['set', 'merge', 'delete'].includes(op)) {
      throw new BlockError('E_BLOCK_PATCH', `${label}.items[${i}]: unsupported op "${op}" (allowed: set, merge, delete)`);
    }
    if (!nonEmptyString(it.path)) throw new BlockError('E_BLOCK_PATCH', `${label}.items[${i}].path must be a non-empty string`);
    if (op !== 'delete' && !Object.prototype.hasOwnProperty.call(it, 'value')) {
      throw new BlockError('E_BLOCK_PATCH', `${label}.items[${i}]: op "${op}" requires a value`);
    }
    return { ...it, op, path: String(it.path) };
  });
  try {
    return normalizeOverrides({ version: 1, items });
  } catch (e) {
    if (e instanceof OverrideError) throw new BlockError('E_BLOCK_PATCH', `${label}: ${e.message}`);
    throw e;
  }
}

function validateBlockDoc(block, id, file) {
  if (!isPlainObject(block)) throw new BlockError('E_BLOCK_INDEX', `${file} must contain a JSON object`);
  if (block.schema !== BLOCK_SCHEMA) {
    throw new BlockError('E_BLOCK_INDEX', `${file}: schema must be "${BLOCK_SCHEMA}", got ${JSON.stringify(block.schema)}`);
  }
  if (block.id !== id) throw new BlockError('E_BLOCK_INDEX', `${file}: block id "${block.id}" does not match index id "${id}"`);
  for (const k of BLOCK_REQUIRED_FIELDS) {
    if (!nonEmptyString(block[k])) throw new BlockError('E_BLOCK_INDEX', `${file}: ${k} is required and must be a non-empty string`);
  }
  if (block.scope !== undefined && !['global', 'round'].includes(block.scope)) {
    throw new BlockError('E_BLOCK_INDEX', `${file}: scope must be "global" or "round", got ${JSON.stringify(block.scope)}`);
  }
  normalizePatch(block.patch, `${file}: patch`);
}

function summarize(entry) {
  return {
    id: entry.id,
    name: entry.name,
    category: entry.category,
    description: entry.description,
    version: entry.version,
    license: entry.license,
    scope: entry.scope || 'global',
    params: Array.isArray(entry.params) ? entry.params : [],
    file: entry.file,
    hash: entry.hash,
  };
}

/** 读取单个积木完整定义（含 patch / hash）；未知 id → E_BLOCK_NOT_FOUND。 */
export function loadBlock(id, blocksDir = BLOCKS_DIR) {
  const index = loadIndex(blocksDir);
  const entry = index.blocks.find((b) => b.id === id);
  if (!entry) {
    throw new BlockError('E_BLOCK_NOT_FOUND', `unknown block "${id}"; run \`cvs blocks list\` to see ${index.blocks.length} blocks`);
  }
  const abs = assertSafeChildPath(blocksDir, entry.file, `block ${id}`);
  const block = readJsonFile(abs, 'E_BLOCK_INDEX', `block ${id}`);
  validateBlockDoc(block, id, abs);
  const actual = blockHash(block);
  if (entry.hash && entry.hash !== actual) {
    throw new BlockError('E_BLOCK_INDEX', `block "${id}" content hash drift: index ${entry.hash.slice(0, 12)}… != file ${actual.slice(0, 12)}… — regenerate index or restore the block`);
  }
  return { ...block, scope: block.scope || 'global', hash: actual, file: entry.file };
}

/** list 用：index 摘要（不读每个 block 文件）。 */
export function listBlocks({ category = null, blocksDir = BLOCKS_DIR } = {}) {
  const index = loadIndex(blocksDir);
  const blocks = index.blocks.map(summarize);
  const filtered = category ? blocks.filter((b) => b.category === category) : blocks;
  return { index, blocks: filtered, total: blocks.length, category: category || null };
}

function substituteDeep(value, round) {
  if (typeof value === 'string') return value.split(ROUND_TOKEN).join(round);
  if (Array.isArray(value)) return value.map((v) => substituteDeep(v, round));
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteDeep(v, round);
    return out;
  }
  return value;
}

function hasRoundToken(value) {
  if (typeof value === 'string') return value.includes(ROUND_TOKEN);
  if (Array.isArray(value)) return value.some((v) => hasRoundToken(v));
  if (isPlainObject(value)) return Object.values(value).some((v) => hasRoundToken(v));
  return false;
}

/**
 * 把 block 的 patch 套到 spec 的副本上（不修改入参）。
 * 返回 { spec, applied, digest, warnings, issues, round, roundScoped }；
 * 出错抛 BlockError：
 *   E_BLOCK_ROUND     --round 非法 / 目标轮不存在
 *   E_BLOCK_PATCH     patch 形状坏 / 路径失效 / 未命中任何 op
 *   E_BLOCK_VALIDATE  套用后 normalizeSpec/validateSpec 有 error
 */
export function applyBlockToSpec(spec, block, { round = DEFAULT_ROUND } = {}) {
  if (!isPlainObject(spec)) throw new BlockError('E_BLOCK_SPEC', 'target spec must be a JSON object');
  if (!isPlainObject(block)) throw new BlockError('E_BLOCK_PATCH', 'block definition must be an object');
  const roundId = round == null ? DEFAULT_ROUND : String(round);
  if (!ROUND_RE.test(roundId)) {
    throw new BlockError('E_BLOCK_ROUND', `invalid round id "${roundId}" (must match ${ROUND_RE}; it becomes a segment filename)`);
  }
  const patch = normalizePatch(block.patch, `block ${block.id || '?'} patch`);
  const roundScoped = block.scope === 'round';
  const usesToken = hasRoundToken(patch);
  if (roundScoped && !usesToken) {
    throw new BlockError('E_BLOCK_PATCH', `block "${block.id}" is round-scoped but its patch never references ${ROUND_TOKEN}`);
  }
  if (!roundScoped && usesToken) {
    throw new BlockError('E_BLOCK_PATCH', `block "${block.id}" is global but its patch references ${ROUND_TOKEN}; set scope="round"`);
  }
  const expanded = substituteDeep(patch, roundId);
  const res = applyOverrides(spec, expanded);
  if (res.warnings.length) {
    const w = res.warnings[0];
    const missingRound = roundScoped && /no element with id=/.test(String(w.message));
    if (missingRound) {
      throw new BlockError('E_BLOCK_ROUND', `round "${roundId}" not found in spec (block "${block.id}" targets rounds[id=${roundId}])`);
    }
    throw new BlockError('E_BLOCK_PATCH', `block "${block.id}" patch did not apply cleanly: ${w.path}: ${w.message}`);
  }
  if (!res.applied.length) {
    throw new BlockError('E_BLOCK_PATCH', `block "${block.id}" patch applied 0 operations`);
  }
  let normalized;
  try {
    normalized = normalizeSpec(res.spec);
  } catch (e) {
    throw new BlockError('E_BLOCK_VALIDATE', `block "${block.id}" produced a spec that cannot be normalized: ${e.message}`);
  }
  let issues;
  try {
    issues = validateSpec(normalized);
  } catch (e) {
    throw new BlockError('E_BLOCK_VALIDATE', `block "${block.id}" produced a spec that fails validation: ${e.message}`);
  }
  const errors = issues.filter((i) => i.level === 'error');
  if (errors.length) {
    const detail = errors.slice(0, 3).map((e) => `[${e.code}] ${e.path}: ${e.message}`).join('; ');
    throw new BlockError('E_BLOCK_VALIDATE', `block "${block.id}" would make spec invalid (${errors.length} error(s)): ${detail}`, 10, { issues: errors });
  }
  return {
    spec: res.spec,
    applied: res.applied,
    digest: res.digest,
    warnings: res.warnings,
    issues,
    round: roundId,
    roundScoped,
  };
}

/* ───────────────────────────── gallery ───────────────────────────── */

export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function patchSummaryItems(block) {
  const items = normalizePatch(block.patch, `block ${block.id} patch`).items;
  return items.map((it) => ({
    op: it.op,
    path: it.path,
    ...(Object.prototype.hasOwnProperty.call(it, 'value') ? { value: JSON.stringify(it.value) } : {}),
  }));
}

/** 渲染自包含、无外链、确定性的静态画廊 HTML。 */
export function renderGalleryHtml(index, blocks) {
  const byId = new Map(index.blocks.map((b) => [b.id, b]));
  const catCounts = new Map();
  for (const b of index.blocks) catCounts.set(b.category, (catCounts.get(b.category) || 0) + 1);
  const nav = index.categories
    .filter((c) => catCounts.get(c.id))
    .map((c) => `<a href="#cat-${escapeHtml(c.id)}">${escapeHtml(c.name)} <span class="count">${catCounts.get(c.id)}</span></a>`)
    .join('\n      ');
  const sections = index.categories
    .filter((c) => catCounts.get(c.id))
    .map((c) => {
      const cards = index.blocks
        .filter((b) => b.category === c.id)
        .map((entry) => {
          const block = blocks.find((b) => b.id === entry.id) || byId.get(entry.id);
          const summary = patchSummaryItems(block);
          const ops = summary
            .map((it) => {
              const val = it.op === 'delete' ? '' : ` <span class="arrow">←</span> <code class="val">${escapeHtml(it.value)}</code>`;
              return `<li><span class="op op-${escapeHtml(it.op)}">${escapeHtml(it.op)}</span> <code class="path">${escapeHtml(it.path)}</code>${val}</li>`;
            })
            .join('');
          const params = (Array.isArray(entry.params) ? entry.params : []).map((p) => `<code>${escapeHtml(p)}</code>`).join(' ');
          return `<article class="block" id="block-${escapeHtml(entry.id)}">
          <div class="meta"><code class="id">${escapeHtml(entry.id)}</code><span class="pill">${escapeHtml(entry.category)}</span><span class="pill">v${escapeHtml(entry.version)}</span><span class="pill">${escapeHtml(entry.license)}</span></div>
          <h3>${escapeHtml(entry.name)}</h3>
          <p class="desc">${escapeHtml(entry.description)}</p>
          <div class="params">params: ${params || '<span class="muted">—</span>'}</div>
          <ul class="patch">${ops}</ul>
        </article>`;
        })
        .join('\n        ');
      return `<section class="category" id="cat-${escapeHtml(c.id)}">
        <h2>${escapeHtml(c.name)} <span class="count">${catCounts.get(c.id)}</span></h2>
        <div class="grid">
        ${cards}
        </div>
      </section>`;
    })
    .join('\n      ');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CVS Blocks · 可安装积木库</title>
<style>
:root { color-scheme: light; --bg: #f5f3ee; --card: #fffdf8; --ink: #1e1b16; --muted: #6b6459; --line: #ddd6c8; --accent: #c8553d; --accent-soft: #f6e3dc; }
* { box-sizing: border-box; }
body { margin: 0; padding: 32px 24px 64px; background: var(--bg); color: var(--ink); font: 15px/1.6 "Noto Sans SC", "Microsoft YaHei", system-ui, sans-serif; }
header, nav, main, footer { max-width: 1180px; margin: 0 auto; }
header h1 { margin: 0 0 4px; font-size: 30px; letter-spacing: .02em; }
header p { margin: 0; color: var(--muted); }
.stats { display: flex; flex-wrap: wrap; gap: 10px; margin: 16px 0 0; }
.stats span { background: var(--accent-soft); color: var(--accent); border-radius: 999px; padding: 3px 12px; font-size: 13px; font-weight: 600; }
nav { display: flex; flex-wrap: wrap; gap: 8px; margin: 22px auto 30px; padding: 14px 0; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); }
nav a { color: var(--ink); text-decoration: none; font-size: 13px; padding: 5px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--card); }
nav a:hover { border-color: var(--accent); color: var(--accent); }
.count { color: var(--muted); font-weight: 400; font-size: .82em; }
.category { margin: 0 0 38px; }
.category h2 { font-size: 21px; margin: 0 0 14px; padding-left: 10px; border-left: 4px solid var(--accent); }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(330px, 1fr)); gap: 14px; }
.block { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px 18px; }
.meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 8px; }
.id { font-size: 12px; color: var(--accent); background: var(--accent-soft); padding: 2px 7px; border-radius: 5px; }
.pill { font-size: 11px; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: 1px 8px; }
.block h3 { margin: 0 0 6px; font-size: 17px; }
.desc { margin: 0 0 10px; color: var(--muted); font-size: 13.5px; }
.params { font-size: 11.5px; color: var(--muted); margin-bottom: 8px; word-break: break-all; }
.params code { background: #f0ece2; border-radius: 4px; padding: 1px 5px; margin-right: 3px; }
.patch { list-style: none; margin: 0; padding: 10px 0 0; border-top: 1px dashed var(--line); font-size: 12px; }
.patch li { padding: 2px 0; word-break: break-all; }
.op { display: inline-block; min-width: 38px; text-align: center; font-weight: 700; border-radius: 4px; padding: 0 5px; margin-right: 4px; }
.op-set { background: #e3f1e5; color: #2f6b3a; }
.op-merge { background: #e6eef7; color: #2c5480; }
.op-delete { background: #f7e3e3; color: #8a2f2f; }
.path { color: var(--ink); }
.val { color: #4b4237; background: #f2eee5; border-radius: 4px; padding: 0 4px; }
.arrow { color: var(--muted); }
.muted { color: var(--muted); }
footer { margin-top: 40px; padding-top: 16px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; }
</style>
</head>
<body>
<header>
  <h1>CVS Blocks · 可安装积木库</h1>
  <p>确定性 spec 补丁积木：每块自带 id / 分类 / 描述 / 版本 / 许可 / 内容哈希，用 <code>cvs blocks show &lt;id&gt;</code> 查看，<code>cvs add &lt;id&gt;</code> 安装到 spec。</p>
  <div class="stats"><span>${index.blocks.length} blocks</span><span>${index.categories.filter((c) => catCounts.get(c.id)).length} categories</span><span>schema ${escapeHtml(index.schema)}</span><span>license MIT</span></div>
</header>
<nav>
      ${nav}
</nav>
<main>
      ${sections}
</main>
<footer>
  <p>由 <code>node scripts/blocks.mjs gallery --out assets/blocks.html</code> 从 <code>content/blocks/index.json</code> 生成 · 自包含 / 无外链 / 确定性输出 · 补丁形态与 <code>lib/overrides.mjs</code> 的 overrides 文档一致（<code>{version, items:[{op,path,value}]}</code>）。</p>
</footer>
</body>
</html>
`;
}

/* ───────────────────────────── CLI ───────────────────────────── */

const BOOL_FLAGS = new Set(['json', 'apply', 'help']);
const ALLOWED_FLAGS = {
  list: new Set(['category', 'json', 'help']),
  show: new Set(['json', 'help']),
  add: new Set(['spec', 'out', 'apply', 'round', 'json', 'help']),
  gallery: new Set(['out', 'json', 'help']),
};

const usage = `Usage: cvs blocks <list|show|add|gallery> [options]
  list [--category <id>] [--json]          list installable blocks (${MIN_BLOCKS}+)
  show <id> [--json]                       show one block's metadata + spec patch
  add <id> --spec <project.spec.json> [--out <file>] [--apply] [--round r01] [--json]
                                           apply block patch to a spec copy (validated);
                                           default prints patched spec to stdout, --out writes
                                           a copy, --apply writes back to --spec
  gallery [--out assets/blocks.html] [--json]
                                           generate self-contained static gallery HTML
Build artifacts: content/blocks/index.json + content/blocks/<id>/block.json.`;

function parse(argv) {
  const flags = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const k = a.slice(2);
    if (k === 'help') { flags.help = true; continue; }
    if (BOOL_FLAGS.has(k)) { flags[k] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[k] = true;
    else { flags[k] = next; i++; }
  }
  return { flags, words };
}

function requireValue(flags, key) {
  if (flags[key] === true) throw new BlockError('E_USAGE', `--${key} requires a value`, 2);
  if (flags[key] !== undefined && !nonEmptyString(String(flags[key]))) {
    throw new BlockError('E_USAGE', `--${key} requires a non-empty value`, 2);
  }
}

function formatOpLine(it, idx = null) {
  const prefix = idx == null ? '  ' : `    ${idx + 1}. `;
  const val = Object.prototype.hasOwnProperty.call(it, 'value') ? ` = ${JSON.stringify(it.value)}` : '';
  return `${prefix}${it.op || 'set'} ${it.path}${val}`;
}

function cmdList(flags) {
  requireValue(flags, 'category');
  const category = flags.category ? String(flags.category) : null;
  const { index, blocks, total } = listBlocks({ category });
  if (flags.json) {
    console.log(JSON.stringify({
      schema: index.schema,
      version: index.version,
      total,
      count: blocks.length,
      category,
      categories: index.categories,
      blocks,
    }, null, 2));
    return 0;
  }
  console.log(`blocks (${blocks.length}/${total}) — content/blocks/${INDEX_FILE}${category ? ` · category ${category}` : ''}`);
  if (category && !blocks.length) {
    console.log(`  (no blocks in category "${category}"; known: ${index.categories.map((c) => c.id).join(', ')})`);
    return 0;
  }
  const w = Math.max(...blocks.map((b) => b.id.length), 1);
  for (const b of blocks) console.log(`  ${b.id.padEnd(w)}  [${b.category}]  ${b.name} — ${b.description}`);
  return 0;
}

function cmdShow(id, flags) {
  if (!id) throw new BlockError('E_USAGE', 'usage: cvs blocks show <id> [--json]', 2);
  const block = loadBlock(id);
  if (flags.json) {
    console.log(JSON.stringify({ schema: BLOCK_SCHEMA, ...block }, null, 2));
    return 0;
  }
  const idx = loadIndex();
  const cat = idx.categories.find((c) => c.id === block.category);
  console.log(`${block.id} · ${block.name}`);
  console.log(`  category:  ${block.category}${cat ? ` (${cat.name})` : ''}`);
  console.log(`  version:   ${block.version}`);
  console.log(`  license:   ${block.license}`);
  console.log(`  scope:     ${block.scope}`);
  console.log(`  hash:      ${block.hash}`);
  console.log(`  desc:      ${block.description}`);
  console.log(`  params:    ${block.params.join(', ') || '—'}`);
  console.log(`  patch:     ${block.patch.items.length} op(s)`);
  block.patch.items.forEach((it, i) => console.log(formatOpLine(it, i)));
  return 0;
}

function cmdAdd(id, flags) {
  if (!id) throw new BlockError('E_USAGE', 'usage: cvs blocks add <id> --spec <project.spec.json> [--out <file>] [--apply] [--round r01] [--json]', 2);
  requireValue(flags, 'spec');
  requireValue(flags, 'out');
  requireValue(flags, 'round');
  if (flags.apply === true && flags.out !== undefined) {
    throw new BlockError('E_USAGE', 'use either --apply (write back to --spec) or --out <file>, not both', 2);
  }
  const specPath = path.resolve(String(flags.spec || 'project.spec.json'));
  if (!fs.existsSync(specPath)) {
    throw new BlockError('E_SPEC_MISSING', `spec not found: ${specPath} (pass --spec <project.spec.json>)`);
  }
  let specRaw;
  try {
    specRaw = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  } catch (e) {
    throw new BlockError('E_BLOCK_SPEC', `cannot parse spec ${specPath}: ${e.message}`);
  }
  const block = loadBlock(id);
  const round = flags.round === undefined ? DEFAULT_ROUND : String(flags.round);
  const res = applyBlockToSpec(specRaw, block, { round });
  const text = `${JSON.stringify(res.spec, null, 2)}\n`;
  let destination = null;
  if (flags.out !== undefined) destination = path.resolve(String(flags.out));
  else if (flags.apply === true) destination = specPath;
  if (destination && destination === specPath && flags.apply !== true) {
    throw new BlockError('E_BLOCK_OUT', `--out points at the input spec (${specPath}); pass --apply to overwrite it in place`);
  }
  if (destination) {
    try {
      writeFileAtomic(destination, text);
    } catch (e) {
      throw new BlockError('E_BLOCK_OUT', `cannot write ${destination}: ${e.message}`);
    }
  }
  const warnIssues = res.issues.filter((i) => i.level === 'warn');
  if (flags.json) {
    console.log(JSON.stringify({
      ok: true,
      block: { id: block.id, name: block.name, category: block.category, version: block.version, license: block.license, hash: block.hash },
      round: res.round,
      roundScoped: res.roundScoped,
      spec: specPath,
      out: destination,
      written: Boolean(destination),
      applied: res.applied,
      warnings: res.warnings,
      digest: res.digest,
      issues: { errors: 0, warnings: warnIssues.length },
      patched: res.spec,
    }, null, 2));
    return 0;
  }
  if (destination) {
    console.log(`[blocks] applied ${block.id} → ${destination} (round ${res.round} · ${res.applied.length} op(s) · 0 error(s), ${warnIssues.length} warning(s) · digest ${res.digest})`);
  } else {
    console.error(`[blocks] ${block.id} → dry-run (round ${res.round} · ${res.applied.length} op(s) · 0 error(s), ${warnIssues.length} warning(s) · digest ${res.digest})`);
    process.stdout.write(text);
  }
  return 0;
}

function cmdGallery(flags) {
  requireValue(flags, 'out');
  const index = loadIndex();
  const blocks = index.blocks.map((b) => loadBlock(b.id));
  const html = renderGalleryHtml(index, blocks);
  const outPath = flags.out !== undefined ? path.resolve(String(flags.out)) : path.join(ROOT, 'assets', 'blocks.html');
  try {
    writeFileAtomic(outPath, html);
  } catch (e) {
    throw new BlockError('E_BLOCK_OUT', `cannot write gallery ${outPath}: ${e.message}`);
  }
  if (flags.json) {
    console.log(JSON.stringify({ ok: true, out: outPath, blocks: blocks.length, bytes: Buffer.byteLength(html) }, null, 2));
  } else {
    console.log(`[blocks] gallery → ${outPath} (${blocks.length} blocks, ${Buffer.byteLength(html)} bytes)`);
  }
  return 0;
}

/** 可编程入口：返回退出码，错误已按 `[error] [E_...]` 打到 stderr。 */
export function main(argv = process.argv.slice(2)) {
  try {
    const { flags, words } = parse(argv);
    const sub = words[0];
    if (flags.help || !sub) {
      console.log(usage);
      return flags.help ? 0 : 2;
    }
    const allowed = ALLOWED_FLAGS[sub];
    if (!allowed) {
      throw new BlockError('E_UNKNOWN_SUBCOMMAND', `cvs blocks ${sub}\n${usage}`, 2);
    }
    const unknown = Object.keys(flags).filter((k) => !allowed.has(k));
    if (unknown.length) throw new BlockError('E_USAGE', `unknown flag --${unknown[0]} for "cvs blocks ${sub}"`, 2);
    if (sub === 'list') return cmdList(flags);
    if (sub === 'show') return cmdShow(words[1], flags);
    if (sub === 'add') return cmdAdd(words[1], flags);
    if (sub === 'gallery') return cmdGallery(flags);
    throw new BlockError('E_UNKNOWN_SUBCOMMAND', `cvs blocks ${sub}`, 2);
  } catch (e) {
    if (e instanceof BlockError) {
      console.error(`[error] [${e.code}] ${e.message}`);
      return e.exitCode || 10;
    }
    if (e instanceof OverrideError) {
      console.error(`[error] [${e.code || 'E_BLOCK_PATCH'}] ${e.message}`);
      return 10;
    }
    console.error(`[error] [E_BLOCK] ${e && e.message ? e.message : e}`);
    return 10;
  }
}

if (process.argv[1] && isMainModule(import.meta.url)) {
  process.exitCode = main();
}
