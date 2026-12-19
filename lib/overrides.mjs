/**
 * lib/overrides.mjs — 人工覆盖层（spec 之外的独立补丁文件）。
 *
 * 为什么：Agent/脚本重写 spec 时不能覆盖人手动改过的标题、配色、时长。
 * overrides.json 与 spec 分开存：重写 spec 不改 overrides；re-apply 时用稳定的
 * 路径选择器（如 rounds[id=r01].style.copy.title）重新落位，不靠数组下标。
 *
 * 文件格式（版本 1）：
 *   {
 *     "version": 1,
 *     "items": [
 *       { "id": "ov-1", "op": "set", "path": "rounds[id=r01].style.copy.title", "value": "新标题", "by": "user" }
 *     ]
 *   }
 *
 * op: set（默认）| merge（对象递归合并）| delete
 * path: 点分路径 + 可选 [index] / [id=xxx] / [name=xxx] 选择器。
 * 渲染身份：只有 {op, path, value} 进入 digest；by/reason/时间不进。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const OVERRIDES_VERSION = 1;
export const OVERRIDES_FILE = 'overrides.json';

export class OverrideError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Split "rounds[id=r01].style.copy[0].title" → ['rounds','[id=r01]','style','copy','[0]','title']. */
function tokenize(p) {
  const s = String(p ?? '').trim();
  if (!s) throw new OverrideError('E_OVERRIDE_PATH', 'override path must be a non-empty string');
  const tokens = [];
  let i = 0;
  let buf = '';
  const flush = () => { if (buf) { tokens.push({ kind: 'key', value: buf }); buf = ''; } };
  while (i < s.length) {
    const c = s[i];
    if (c === '.') { flush(); i++; if (i >= s.length) throw new OverrideError('E_OVERRIDE_PATH', `invalid override path "${s}": trailing dot`); continue; }
    if (c === '[') {
      flush();
      const end = s.indexOf(']', i + 1);
      if (end < 0) throw new OverrideError('E_OVERRIDE_PATH', `invalid override path "${s}": unclosed "["`);
      const inner = s.slice(i + 1, end).trim();
      if (!inner) throw new OverrideError('E_OVERRIDE_PATH', `invalid override path "${s}": empty selector`);
      if (/^\d+$/.test(inner)) {
        tokens.push({ kind: 'index', value: Number(inner) });
      } else {
        const m = inner.match(/^([A-Za-z_$][\w$-]*)\s*=\s*(.*)$/);
        if (!m) throw new OverrideError('E_OVERRIDE_PATH', `invalid override selector "[${inner}]" in "${s}"`);
        let val = m[2].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
        tokens.push({ kind: 'match', key: m[1], value: val });
      }
      i = end + 1;
      continue;
    }
    if (c === ']') throw new OverrideError('E_OVERRIDE_PATH', `invalid override path "${s}": unexpected "]"`);
    buf += c;
    i++;
  }
  flush();
  if (!tokens.length) throw new OverrideError('E_OVERRIDE_PATH', `invalid override path "${s}"`);
  return tokens;
}

function resolveArrayIndex(arr, tok, pathStr) {
  if (tok.kind === 'index') {
    if (tok.value < 0 || tok.value >= arr.length) {
      throw new OverrideError('E_OVERRIDE_PATH', `override path "${pathStr}": index ${tok.value} out of range (length ${arr.length})`);
    }
    return tok.value;
  }
  if (tok.kind === 'match') {
    const idx = arr.findIndex((el) => isPlainObject(el) && String(el[tok.key]) === tok.value);
    if (idx < 0) throw new OverrideError('E_OVERRIDE_PATH', `override path "${pathStr}": no element with ${tok.key}=${tok.value}`);
    return idx;
  }
  throw new OverrideError('E_OVERRIDE_PATH', `override path "${pathStr}": expected array selector, got key "${tok.value}"`);
}

/**
 * Walk a path to the container + last token. Returns { container, last }.
 * Throws OverrideError('E_OVERRIDE_PATH') if any intermediate segment is missing.
 */
function locate(root, pathStr) {
  const tokens = tokenize(pathStr);
  let cur = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const tok = tokens[i];
    if (Array.isArray(cur)) {
      cur = cur[resolveArrayIndex(cur, tok, pathStr)];
    } else if (isPlainObject(cur)) {
      if (tok.kind !== 'key') throw new OverrideError('E_OVERRIDE_PATH', `override path "${pathStr}": selector on non-array at "${tok.value ?? ''}"`);
      if (!(tok.value in cur)) throw new OverrideError('E_OVERRIDE_PATH', `override path "${pathStr}": missing "${tok.value}"`);
      cur = cur[tok.value];
    } else {
      throw new OverrideError('E_OVERRIDE_PATH', `override path "${pathStr}": cannot descend into ${cur === null ? 'null' : typeof cur}`);
    }
  }
  const last = tokens[tokens.length - 1];
  if (!isPlainObject(cur) && !Array.isArray(cur)) {
    throw new OverrideError('E_OVERRIDE_PATH', `override path "${pathStr}": parent is not an object/array`);
  }
  return { container: cur, last };
}

export function getAtPath(root, pathStr) {
  const { container, last } = locate(root, pathStr);
  if (Array.isArray(container)) return container[resolveArrayIndex(container, last, pathStr)];
  if (last.kind !== 'key') throw new OverrideError('E_OVERRIDE_PATH', `override path "${pathStr}": selector requires an array`);
  return container[last.value];
}

export function hasAtPath(root, pathStr) {
  try {
    const { container, last } = locate(root, pathStr);
    if (Array.isArray(container)) { resolveArrayIndex(container, last, pathStr); return true; }
    return last.kind === 'key' && Object.prototype.hasOwnProperty.call(container, last.value);
  } catch {
    return false;
  }
}

function deepMerge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return structuredClone(patch);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : structuredClone(v);
  }
  return out;
}

/** Apply one op to the spec object (mutates). Returns { op, path } or throws OverrideError. */
export function applyOverrideOp(spec, item) {
  if (!isPlainObject(item)) throw new OverrideError('E_OVERRIDES_INVALID', 'override item must be an object');
  const op = String(item.op || 'set');
  const pathStr = String(item.path || '');
  if (!['set', 'merge', 'delete'].includes(op)) {
    throw new OverrideError('E_OVERRIDE_PATH', `override "${pathStr || '?'}": unsupported op "${op}"`);
  }
  const { container, last } = locate(spec, pathStr);
  if (Array.isArray(container)) {
    const idx = resolveArrayIndex(container, last, pathStr);
    if (op === 'delete') container.splice(idx, 1);
    else if (op === 'merge') container[idx] = deepMerge(container[idx], item.value);
    else container[idx] = structuredClone(item.value ?? null);
    return { op, path: pathStr };
  }
  if (last.kind !== 'key') throw new OverrideError('E_OVERRIDE_PATH', `override path "${pathStr}": selector requires an array`);
  const key = last.value;
  if (op === 'delete') {
    if (!(key in container)) throw new OverrideError('E_OVERRIDE_PATH', `override path "${pathStr}": missing "${key}"`);
    delete container[key];
  } else if (op === 'merge') {
    container[key] = deepMerge(container[key], item.value);
  } else {
    container[key] = structuredClone(item.value ?? null);
  }
  return { op, path: pathStr };
}

/** Parse an overrides file body (object or bare array) into { version, items }. */
export function normalizeOverrides(raw) {
  const data = Array.isArray(raw) ? { version: OVERRIDES_VERSION, items: raw } : raw;
  if (!isPlainObject(data)) throw new OverrideError('E_OVERRIDES_INVALID', 'overrides must be an object or array');
  if (data.version !== undefined && Number(data.version) !== OVERRIDES_VERSION) {
    throw new OverrideError('E_OVERRIDES_INVALID', `unsupported overrides version ${data.version}`);
  }
  const items = data.items === undefined ? [] : data.items;
  if (!Array.isArray(items)) throw new OverrideError('E_OVERRIDES_INVALID', 'overrides.items must be an array');
  return {
    version: OVERRIDES_VERSION,
    items: items.map((it, i) => {
      if (!isPlainObject(it)) throw new OverrideError('E_OVERRIDES_INVALID', `overrides.items[${i}] must be an object`);
      const path = String(it.path || '');
      tokenize(path); // validates syntax early
      return {
        ...(it.id !== undefined ? { id: String(it.id) } : {}),
        op: it.op === undefined ? 'set' : String(it.op),
        path,
        ...(Object.prototype.hasOwnProperty.call(it, 'value') ? { value: it.value } : {}),
        ...(it.by !== undefined ? { by: String(it.by) } : {}),
        ...(it.reason !== undefined ? { reason: String(it.reason) } : {}),
      };
    }),
  };
}

/** Deterministic digest over render-affecting fields only (op/path/value). */
export function overridesDigest(doc) {
  const norm = normalizeOverrides(doc);
  const payload = norm.items.map((it) => ({
    op: it.op,
    path: it.path,
    ...(Object.prototype.hasOwnProperty.call(it, 'value') ? { value: it.value } : {}),
  }));
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

/**
 * Apply document to a deep copy of spec. Never throws on individual bad paths:
 * returns warnings so a stale override (after a rewrite) degrades visibly instead
 * of failing the whole build.
 */
export function applyOverrides(spec, doc) {
  const norm = normalizeOverrides(doc);
  const out = structuredClone(spec);
  const applied = [];
  const warnings = [];
  for (let i = 0; i < norm.items.length; i++) {
    const item = norm.items[i];
    try {
      const r = applyOverrideOp(out, item);
      applied.push({ index: i, ...r, ...(item.id ? { id: item.id } : {}) });
    } catch (e) {
      if (!(e instanceof OverrideError)) throw e;
      warnings.push({
        code: 'W_OVERRIDE_SKIPPED',
        path: item.path,
        message: e.message,
        ...(item.id ? { id: item.id } : {}),
      });
    }
  }
  return { spec: out, applied, warnings, count: norm.items.length, digest: overridesDigest(norm) };
}

/** Read an overrides file; throws OverrideError E_OVERRIDES_READ / E_OVERRIDES_INVALID. */
export function readOverridesFile(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new OverrideError('E_OVERRIDES_READ', `cannot read/parse overrides ${file}: ${e.message}`);
  }
  try {
    return normalizeOverrides(raw);
  } catch (e) {
    throw new OverrideError(e.code || 'E_OVERRIDES_INVALID', `${file}: ${e.message}`);
  }
}

/** Default overrides path for a spec file: sibling overrides.json. */
export function defaultOverridesPath(specPath) {
  if (!specPath) return null;
  const abs = path.resolve(specPath);
  return path.join(path.dirname(abs), OVERRIDES_FILE);
}

/**
 * Resolve overrides for a build/plan: explicit path wins; otherwise sibling
 * overrides.json if present; --no-overrides disables discovery.
 * Returns null when nothing to apply (so no-override callers stay byte-identical).
 */
export function resolveOverrides({ specPath = null, explicit = null, disabled = false } = {}) {
  if (disabled) return null;
  if (explicit) {
    const file = path.resolve(String(explicit));
    if (!fs.existsSync(file)) throw new OverrideError('E_OVERRIDES_READ', `overrides file not found: ${file}`);
    return { ...readOverridesFile(file), file };
  }
  const auto = defaultOverridesPath(specPath);
  if (auto && fs.existsSync(auto)) return { ...readOverridesFile(auto), file: auto };
  return null;
}

export function writeOverridesFile(file, doc) {
  const norm = normalizeOverrides(doc);
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(norm, null, 2) + '\n');
  return norm;
}

export function emptyOverridesDoc() {
  return { version: OVERRIDES_VERSION, items: [] };
}
