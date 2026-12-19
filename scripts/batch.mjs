#!/usr/bin/env node
/**
 * batch.mjs — E3：CSV 数据驱动批产。
 *
 *   node scripts/batch.mjs <data.csv> --template <spec.json> --out <dir> [--limit N] [--dry-run] [--json]
 *
 * 每行 CSV → 一份合法变体 spec：
 *   <out>/<row-slug>/project.spec.json   归一化 + 校验通过的 spec
 *   <out>/manifest.json                   行 → 目录 → spec 摘要 → sha256
 *   <out>/failures.json                   被隔离的坏行（行号 / 物理行 / 原因 / 错误码）；无失败时为 []
 *
 * CSV（纯 Node，无依赖）：支持 UTF-8 BOM、CRLF/LF/CR、空行跳过、引号字段（逗号/换行/
 * 转义 `""`）、未加引号字段两端去空白。首条非空记录是表头。
 *
 * 列映射（列名大小写不敏感；空单元格 = 沿用模板；未知列忽略并记入 ignoredColumns）：
 *   name | meta.name                     → meta.name
 *   title | meta.title                   → meta.title
 *   brand | meta.brand                   → meta.brand
 *   cta | meta.cta                       → meta.cta
 *   theme | look.theme                   → look.theme（必须是 templates/themes.js 的 17 个 id 之一）
 *   accentOverride | look.accentOverride → look.accentOverride（JSON 或 #hex 字符串）
 *   duration | format.duration           → format.duration（有限数 > 0；需与 structure 总时长一致）
 *   set:<path>                           → 经 lib/overrides.mjs path 语法应用到 spec（值先试 JSON.parse，否则按字符串）
 *
 * 行级失败隔离：主题非法 / 路径不存在 / 校验报 error 的行只进 failures.json，其余行照常产出。
 * 有失败行时退出码 10（产物与清单仍已写出）；全部成功退出码 0；用法错误 2。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeSpec, validateSpec } from '../templates/spec.mjs';
import { THEMES, THEME_IDS } from '../templates/themes.js';
import { applyOverrides, OverrideError } from '../lib/overrides.mjs';
import { isMainModule } from './lib/is-main.mjs';

export const BATCH_COMMAND = 'batch';
export const MANIFEST_VERSION = 1;

/** 本工具自己的错误（E_BATCH_READ / E_BATCH_TEMPLATE；行级错误不抛，走 failures.json）。 */
export class BatchError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'BatchError';
    this.code = code;
    this.detail = detail;
  }
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/* ────────────────────────────────────────────────────────────────────────────
 * CSV 解析（RFC 4180 风格，纯状态机）
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * 解析 CSV 文本。返回 { header: string[], rows: [{ line, cells, values, extraCells }] }。
 * 空行跳过；`line` 是该记录起始的物理行号（1-based，含表头与空行）。
 * 结构非法（空表头 / 重复列 / 危险列名 / 未闭合引号 / 闭引号后有多余字符）→ E_BATCH_READ。
 */
export function parseCsv(input) {
  let text = String(input ?? '');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const n = text.length;
  const records = [];
  let i = 0;
  let line = 1;
  let recordLine = 1;
  let cells = [];
  let field = '';
  let quoted = false;
  let inQuotes = false;
  let afterQuote = false;

  const finishField = () => {
    cells.push(quoted ? field : field.trim());
    field = '';
    quoted = false;
    afterQuote = false;
  };
  const finishRecord = () => {
    finishField();
    const blank = cells.every((c) => c === '');
    if (!blank) records.push({ cells, line: recordLine });
    cells = [];
    recordLine = line;
  };

  while (i < n) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false;
        afterQuote = true;
        i++;
        continue;
      }
      if (ch === '\r') {
        if (text[i + 1] === '\n') { field += '\n'; i += 2; line++; continue; }
        field += '\n'; i++; line++; continue;
      }
      if (ch === '\n') { field += '\n'; i++; line++; continue; }
      field += ch;
      i++;
      continue;
    }
    if (afterQuote) {
      if (ch === ' ' || ch === '\t') { i++; continue; }
      if (ch === ',') { finishField(); i++; continue; }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[i + 1] === '\n') i += 2; else i++;
        line++;
        finishRecord();
        continue;
      }
      throw new BatchError('E_BATCH_READ', `malformed CSV on line ${line}: unexpected character ${JSON.stringify(ch)} after closing quote`);
    }
    if (ch === '"') {
      if (field.trim() === '' && !quoted) {
        field = '';
        inQuotes = true;
        quoted = true;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === ',') { finishField(); i++; continue; }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 2; else i++;
      line++;
      finishRecord();
      continue;
    }
    field += ch;
    i++;
  }
  if (inQuotes) {
    throw new BatchError('E_BATCH_READ', `malformed CSV: unterminated quoted field starting on line ${recordLine}`);
  }
  if (field !== '' || cells.length > 0 || quoted) finishRecord();

  if (!records.length) throw new BatchError('E_BATCH_READ', 'CSV is empty: expected a header row');
  const header = records[0].cells.map((h) => h.trim());
  if (header.some((h) => !h)) {
    throw new BatchError('E_BATCH_READ', `CSV header has an empty column name (line ${records[0].line})`);
  }
  const seen = new Set();
  for (const h of header) {
    if (seen.has(h)) throw new BatchError('E_BATCH_READ', `CSV header has duplicate column "${h}"`);
    if (['__proto__', 'constructor', 'prototype'].includes(h)) {
      throw new BatchError('E_BATCH_READ', `CSV header column "${h}" is not allowed`);
    }
    seen.add(h);
  }
  const rows = records.slice(1).map((r) => {
    const values = {};
    header.forEach((h, idx) => { values[h] = idx < r.cells.length ? r.cells[idx] : ''; });
    const extraCells = r.cells.length > header.length ? r.cells.slice(header.length).filter((c) => c !== '') : [];
    return { line: r.line, cells: r.cells, values, extraCells };
  });
  return { header, rows };
}

/* ────────────────────────────────────────────────────────────────────────────
 * 列映射 / 行 spec 构建
 * ──────────────────────────────────────────────────────────────────────────── */

/** 固定列名（小写键）→ spec 路径 + 值类型。也接受完整 path 作为列名。 */
const FIELD_COLUMNS = new Map([
  ['name', { path: 'meta.name', kind: 'string' }],
  ['meta.name', { path: 'meta.name', kind: 'string' }],
  ['title', { path: 'meta.title', kind: 'string' }],
  ['meta.title', { path: 'meta.title', kind: 'string' }],
  ['brand', { path: 'meta.brand', kind: 'string' }],
  ['meta.brand', { path: 'meta.brand', kind: 'string' }],
  ['cta', { path: 'meta.cta', kind: 'string' }],
  ['meta.cta', { path: 'meta.cta', kind: 'string' }],
  ['theme', { path: 'look.theme', kind: 'theme' }],
  ['look.theme', { path: 'look.theme', kind: 'theme' }],
  ['accentoverride', { path: 'look.accentOverride', kind: 'json-or-string' }],
  ['look.accentoverride', { path: 'look.accentOverride', kind: 'json-or-string' }],
  ['duration', { path: 'format.duration', kind: 'number' }],
  ['format.duration', { path: 'format.duration', kind: 'number' }],
]);

/** 值先试 JSON.parse（对象/数组/数字/布尔/带引号字符串），失败则按原字符串。 */
export function parseCellValue(raw) {
  const s = String(raw);
  const t = s.trim();
  if (t === '') return '';
  const looksJson = /^[[{"]/.test(t) || t === 'true' || t === 'false' || t === 'null' || /^-?\d/.test(t);
  if (looksJson) {
    try { return JSON.parse(t); } catch { /* fall through to string */ }
  }
  return s;
}

function isColumnFixed(col) {
  return FIELD_COLUMNS.has(col.trim().toLowerCase());
}

function isColumnSet(col) {
  return col.trim().toLowerCase().startsWith('set:');
}

function formatErrors(errors) {
  return errors.map((e) => `[${e.code}]${e.path ? ` ${e.path}:` : ''} ${e.message}`).join('; ');
}

/**
 * 把一行 CSV 应用到归一化后的模板 spec。
 * 返回 { ok:true, spec, slugSource, applied } 或 { ok:false, errors:[{code,path,message}] }。
 * 纯函数：不改模板、不写盘。
 */
export function buildRowSpec(templateSpec, row) {
  const errors = [];
  const items = [];
  let nameValue = null;
  let titleValue = null;

  for (const [col, rawValue] of Object.entries(row.values || {})) {
    if (rawValue === '') continue; // 空单元格 = 沿用模板
    if (isColumnSet(col)) {
      const p = col.trim().slice(4).trim();
      if (!p) {
        errors.push({ code: 'E_OVERRIDE_PATH', path: col, message: 'set: column needs a non-empty override path' });
        continue;
      }
      const value = parseCellValue(rawValue);
      items.push({ op: 'set', path: p, value, by: 'batch', reason: `csv column ${col.trim()}` });
      if (p === 'meta.name' && typeof value === 'string' && value.trim()) nameValue = value.trim();
      if (p === 'meta.title' && typeof value === 'string' && value.trim()) titleValue = value.trim();
      continue;
    }
    const mapped = FIELD_COLUMNS.get(col.trim().toLowerCase());
    if (!mapped) continue; // 未知列忽略（调用方在 ignoredColumns 列出）
    if (mapped.kind === 'string') {
      items.push({ op: 'set', path: mapped.path, value: String(rawValue), by: 'batch', reason: `csv column ${col.trim()}` });
      if (mapped.path === 'meta.name' && String(rawValue).trim()) nameValue = String(rawValue).trim();
      if (mapped.path === 'meta.title' && String(rawValue).trim()) titleValue = String(rawValue).trim();
    } else if (mapped.kind === 'theme') {
      const theme = String(rawValue).trim();
      if (!hasOwn(THEMES, theme)) {
        errors.push({
          code: 'E_THEME_UNKNOWN',
          path: 'look.theme',
          message: `unknown theme "${theme}"; known: ${THEME_IDS.join(', ')}`,
        });
      } else {
        items.push({ op: 'set', path: 'look.theme', value: theme, by: 'batch', reason: `csv column ${col.trim()}` });
      }
    } else if (mapped.kind === 'number') {
      const num = Number(String(rawValue).trim());
      if (!Number.isFinite(num) || num <= 0) {
        errors.push({ code: 'E_DURATION', path: mapped.path, message: `must be a finite number > 0, got ${JSON.stringify(rawValue)}` });
      } else {
        items.push({ op: 'set', path: mapped.path, value: num, by: 'batch', reason: `csv column ${col.trim()}` });
      }
    } else if (mapped.kind === 'json-or-string') {
      items.push({ op: 'set', path: mapped.path, value: parseCellValue(rawValue), by: 'batch', reason: `csv column ${col.trim()}` });
    }
  }

  if (errors.length) return { ok: false, errors };

  let res;
  try {
    res = applyOverrides(templateSpec, { version: 1, items });
  } catch (e) {
    if (e instanceof OverrideError) {
      return { ok: false, errors: [{ code: e.code || 'E_OVERRIDE_PATH', path: '', message: e.message }] };
    }
    throw e;
  }
  if (res.warnings.length) {
    return {
      ok: false,
      errors: res.warnings.map((w) => ({
        code: w.code === 'W_OVERRIDE_SKIPPED' ? 'E_OVERRIDE_PATH' : (w.code || 'E_OVERRIDE_PATH'),
        path: w.path,
        message: w.message,
      })),
    };
  }

  let spec;
  try {
    spec = normalizeSpec(res.spec);
  } catch (e) {
    return { ok: false, errors: [{ code: 'E_SPEC', path: '', message: e.message }] };
  }
  const issues = validateSpec(spec).filter((iss) => iss.level === 'error');
  if (issues.length) {
    return { ok: false, errors: issues.map((iss) => ({ code: iss.code, path: iss.path, message: iss.message })) };
  }
  return { ok: true, spec, slugSource: nameValue || titleValue || null, applied: res.applied.length };
}

/* ────────────────────────────────────────────────────────────────────────────
 * slug / 工具
 * ──────────────────────────────────────────────────────────────────────────── */

/** 行 slug：NFKC + 小写；只保留 [a-z0-9] 与 CJK，其余折叠为 `-`；空则 row-<n>。 */
export function slugify(raw, rowNumber = 1) {
  let s = String(raw ?? '').normalize('NFKC').toLowerCase();
  s = s.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  s = [...s].slice(0, 48).join('').replace(/-+$/g, '');
  if (!s) s = `row-${Number.isInteger(rowNumber) && rowNumber > 0 ? rowNumber : 1}`;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = `row-${s}`;
  return s;
}

function nextUniqueSlug(base, used) {
  let slug = base;
  let k = 2;
  while (used.has(slug)) slug = `${base}-${k++}`;
  return slug;
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function isSafeRelativeOut(outArg) {
  const s = String(outArg);
  if (!s || path.isAbsolute(s)) return false;
  if (/^[A-Za-z]:/.test(s) || /^[\\/]/.test(s)) return false;
  if (/[\x00-\x1f]/.test(s)) return false;
  if (s.split(/[\\/]+/).includes('..')) return false;
  return true;
}

function normalizeOutArg(outDir) {
  return String(outDir ?? '').replace(/\\/g, '/').replace(/\/+$/, '') || '.';
}

/* ────────────────────────────────────────────────────────────────────────────
 * 批处理核心
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * 执行一次批产（可编程入口，不打印、不 exit）。
 * 返回 { ok, dryRun, csvFile, templateFile, outDir, total, csvRows, succeeded, failed,
 *        ignoredColumns, rows, failures, manifest }。
 * 文件读取/CSV 结构/模板非法 → 抛 BatchError。
 */
export function runBatch({ csvPath, templatePath, outDir, limit = null, dryRun = false } = {}) {
  const csvAbs = path.resolve(String(csvPath || ''));
  const templateAbs = path.resolve(String(templatePath || ''));
  const outArg = normalizeOutArg(outDir);
  const outAbs = path.resolve(outArg);

  let csvText;
  try {
    csvText = fs.readFileSync(csvAbs, 'utf8');
  } catch (e) {
    throw new BatchError('E_BATCH_READ', `cannot read CSV ${csvAbs}: ${e.message}`);
  }
  let templateBytes;
  try {
    templateBytes = fs.readFileSync(templateAbs);
  } catch (e) {
    throw new BatchError('E_BATCH_READ', `cannot read template ${templateAbs}: ${e.message}`);
  }
  let templateRaw;
  try {
    templateRaw = JSON.parse(templateBytes.toString('utf8'));
  } catch (e) {
    throw new BatchError('E_BATCH_READ', `cannot parse template ${templateAbs}: ${e.message}`);
  }

  const { header, rows: allRows } = parseCsv(csvText);
  const rows = limit != null ? allRows.slice(0, limit) : allRows;

  let templateSpec;
  try {
    templateSpec = normalizeSpec(templateRaw);
  } catch (e) {
    throw new BatchError('E_BATCH_TEMPLATE', `template is not a valid spec: ${e.message}`);
  }
  const templateErrors = validateSpec(structuredClone(templateSpec)).filter((i) => i.level === 'error');
  if (templateErrors.length) {
    throw new BatchError('E_BATCH_TEMPLATE',
      `template spec fails validation: ${templateErrors.map((i) => `[${i.code}] ${i.path}: ${i.message}`).join('; ')}`,
      { errors: templateErrors });
  }

  const ignoredColumns = header.filter((h) => !isColumnFixed(h) && !isColumnSet(h));
  const outRelSafe = isSafeRelativeOut(outArg);
  const used = new Set();
  const rowsOut = [];
  const failures = [];

  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    const rowNumber = idx + 1;
    const fail = (errors) => {
      failures.push({
        row: rowNumber,
        line: row.line,
        code: errors[0]?.code || null,
        reason: formatErrors(errors),
        errors,
      });
    };
    if (row.extraCells.length) {
      fail([{
        code: 'E_BATCH_READ',
        path: '',
        message: `CSV row has ${row.cells.length} cells but header has ${header.length} (extra: ${JSON.stringify(row.extraCells)})`,
      }]);
      continue;
    }
    let built;
    try {
      built = buildRowSpec(templateSpec, row);
    } catch (e) {
      fail([{ code: 'E_SPEC', path: '', message: e.message || String(e) }]);
      continue;
    }
    if (!built.ok) { fail(built.errors); continue; }

    const baseSlug = slugify(built.slugSource || '', rowNumber);
    const slug = nextUniqueSlug(baseSlug, used);
    let spec = built.spec;
    if (outRelSafe) {
      // 每行独立 outDir，避免批产各变体 build 时互相覆盖（同 templates/variants.mjs）。
      spec = { ...spec, render: { ...(spec.render || {}), outDir: `${outArg}/${slug}` } };
      const afterOut = validateSpec(spec).filter((i) => i.level === 'error');
      if (afterOut.length) { fail(afterOut.map((i) => ({ code: i.code, path: i.path, message: i.message }))); continue; }
    }
    used.add(slug);

    const specText = `${JSON.stringify(spec, null, 2)}\n`;
    const sha256 = sha256Text(specText);
    const specPathRel = `${slug}/project.spec.json`;
    const summary = {
      name: spec.meta.name,
      title: spec.meta.title || '',
      brand: spec.meta.brand,
      cta: spec.meta.cta || '',
      theme: spec.look.theme,
      accentOverride: spec.look.accentOverride ?? null,
      duration: spec.format.duration,
      rounds: spec.rounds.length,
      width: spec.format.width,
      height: spec.format.height,
    };

    if (!dryRun) {
      const dirAbs = path.join(outAbs, slug);
      fs.mkdirSync(dirAbs, { recursive: true });
      fs.writeFileSync(path.join(dirAbs, 'project.spec.json'), specText);
    }
    rowsOut.push({
      row: rowNumber,
      line: row.line,
      slug,
      dir: slug,
      specPath: specPathRel,
      sha256,
      summary,
    });
  }

  const total = rows.length;
  const manifest = {
    version: MANIFEST_VERSION,
    generatedBy: 'scripts/batch.mjs',
    template: String(templatePath || '').replace(/\\/g, '/'),
    templateSha256: crypto.createHash('sha256').update(templateBytes).digest('hex'),
    out: outArg,
    limit: limit == null ? null : limit,
    csvRows: allRows.length,
    total,
    succeeded: rowsOut.length,
    failed: failures.length,
    ignoredColumns,
    rows: rowsOut,
  };
  const failuresDoc = {
    version: MANIFEST_VERSION,
    generatedBy: 'scripts/batch.mjs',
    total,
    succeeded: rowsOut.length,
    failed: failures.length,
    failures,
  };

  if (!dryRun) {
    fs.mkdirSync(outAbs, { recursive: true });
    fs.writeFileSync(path.join(outAbs, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    fs.writeFileSync(path.join(outAbs, 'failures.json'), `${JSON.stringify(failuresDoc, null, 2)}\n`);
  }

  return {
    ok: failures.length === 0,
    command: BATCH_COMMAND,
    dryRun: !!dryRun,
    csvFile: csvAbs,
    templateFile: templateAbs,
    outDir: outAbs,
    total,
    csvRows: allRows.length,
    succeeded: rowsOut.length,
    failed: failures.length,
    ignoredColumns,
    rows: rowsOut,
    failures,
    manifest,
    failuresDoc,
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * CLI
 * ──────────────────────────────────────────────────────────────────────────── */

function usage() {
  return `Usage: node scripts/batch.mjs <data.csv> --template <spec.json> --out <dir> [options]

  --template <file>  base spec (must pass normalizeSpec + validateSpec)
  --out <dir>        output directory (one <row-slug>/project.spec.json per row)
  --limit <N>        process only the first N data rows
  --dry-run          write nothing; print/return the summary only
  --json             machine-readable output only (stdout)
  --help             this text

columns: name, title, brand, cta, theme, accentOverride, duration (or full paths
meta.name / meta.title / meta.brand / meta.cta / look.theme / look.accentOverride /
format.duration), plus generic set:<path> using lib/overrides.mjs path syntax.
empty cell = keep template value; unknown columns are ignored and listed in ignoredColumns.
bad rows are quarantined into <out>/failures.json; exit 10 when any row failed.`;
}

function parseArgs(argv) {
  const flags = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const key = a.slice(2);
    if (key === 'help' || key === 'json' || key === 'dry-run') { flags[key] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[key] = true;
    else { flags[key] = next; i++; }
  }
  return { flags, words };
}

function usageError(msg) {
  console.error(`[error] [E_USAGE] ${msg}`);
  console.error(usage());
  return 2;
}

function main(argv = process.argv.slice(2)) {
  const { flags, words } = parseArgs(argv);
  if (flags.help) {
    console.log(usage());
    return 0;
  }
  for (const key of Object.keys(flags)) {
    if (!['template', 'out', 'limit', 'dry-run', 'json', 'help'].includes(key)) {
      return usageError(`unknown flag --${key}`);
    }
  }
  if (!words.length) return usageError('missing <data.csv>');
  if (!flags.template || flags.template === true) return usageError('--template <spec.json> is required');
  if (!flags.out || flags.out === true) return usageError('--out <dir> is required');

  let limit = null;
  if (flags.limit !== undefined) {
    if (flags.limit === true || !/^\d+$/.test(String(flags.limit)) || Number(flags.limit) < 1) {
      return usageError(`--limit must be a positive integer, got ${JSON.stringify(flags.limit)}`);
    }
    limit = Number(flags.limit);
  }

  let result;
  try {
    result = runBatch({
      csvPath: words[0],
      templatePath: flags.template,
      outDir: flags.out,
      limit,
      dryRun: flags['dry-run'] === true,
    });
  } catch (e) {
    const code = e.code || 'E_BATCH_READ';
    console.error(`[error] [${code}] ${e.message}`);
    if (flags.json) console.log(JSON.stringify({ ok: false, command: BATCH_COMMAND, code, message: e.message }));
    return 10;
  }

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const r of result.rows) {
      console.log(`[batch] row ${r.row} (line ${r.line}) ✓ ${r.slug} → ${r.specPath} · ${r.summary.theme} · ${r.summary.duration}s`);
    }
    for (const f of result.failures) {
      console.error(`[batch] row ${f.row} (line ${f.line}) ✗ ${f.code || 'E_BATCH_READ'}: ${f.reason}`);
    }
    if (result.ignoredColumns.length) console.log(`[batch] ignored columns: ${result.ignoredColumns.join(', ')}`);
    if (result.dryRun) {
      console.log(`[dry-run] 0 files written (would write ${result.succeeded} spec(s) + manifest.json + failures.json under ${result.outDir})`);
    } else {
      console.log(`[batch] ${result.succeeded} succeeded, ${result.failed} failed of ${result.total} row(s) → ${result.outDir}`);
      console.log(`[manifest] ${path.join(result.outDir, 'manifest.json')}`);
      console.log(`[failures] ${path.join(result.outDir, 'failures.json')}`);
    }
  }
  return result.ok ? 0 : 10;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main();
}
