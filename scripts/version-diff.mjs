#!/usr/bin/env node
/**
 * version-diff.mjs — 版本/规格差异报告（R4 轻量可靠版）。
 *
 *   node scripts/version-diff.mjs <a.json> <b.json> [--out diff.html] [--json]
 *
 * 输入可为 spec.json 或 plan.json（自动识别：plan 看 `segments` 数组；spec 看
 * `specVersion`/`rounds`/`look`；其他 JSON 按通用对象 diff）。
 *
 * 输出结构化差异：
 *   - 字段级 before→after（path 语法对齐 lib/overrides.mjs：`rounds[id=r01].style.copy.title`）；
 *   - plan 段列表增删、段 hash / renderHash 变化（以及段字段变化）；
 *   - spec 轮次增删/换序；
 *   - 时长 / 帧数 / 主题 / 风格 / 标题 / 轮数 / 段数差异；
 *   - `--out diff.html` 产出单文件自包含 HTML（内联样式、无外链、无脚本）。
 *
 * 退出码：0 完成（有/无差异都 0）· 2 用法 · 10 读取/解析失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseStrict, rejectUnknown } from './lib/strict-flags.mjs';
import { isMainModule } from './lib/is-main.mjs';

const PROG = 'node scripts/version-diff.mjs';
const KNOWN = new Set(['out', 'json', 'help']);
const VALUE_FLAGS = new Set(['out']);
const round6 = (x) => Math.round(Number(x) * 1e6) / 1e6;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const deltaOrNull = (a, b) => (a != null && b != null ? round6(b - a) : null);
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export class DiffError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DiffError';
    this.code = code;
  }
}

/** Read and parse a spec/plan JSON file. Throws DiffError('E_READ') on failure. */
export function loadDoc(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { throw new DiffError('E_READ', `cannot read ${file}: ${e.message}`); }
  let data;
  try { data = JSON.parse(text); }
  catch (e) { throw new DiffError('E_READ', `cannot parse JSON ${file}: ${e.message}`); }
  if (!isPlainObject(data)) throw new DiffError('E_READ', `${file} must contain a JSON object`);
  return data;
}

export function detectKind(doc) {
  if (!isPlainObject(doc)) return 'generic';
  if (Array.isArray(doc.segments)) return 'plan';
  if (doc.specVersion === 1 || Array.isArray(doc.rounds) || isPlainObject(doc.look) || isPlainObject(doc.structure)) return 'spec';
  return 'generic';
}

/**
 * Flatten a document into path → leaf value.
 * Objects descend by key; arrays of id-bearing objects use `[id=xxx]` selectors
 * (same syntax lib/overrides.mjs accepts); arrays of primitives stay a leaf.
 */
export function flattenDoc(value, prefix = '', out = new Map()) {
  if (Array.isArray(value)) {
    if (value.length === 0) { if (prefix) out.set(prefix, []); return out; }
    const objItems = value.filter((v) => isPlainObject(v));
    if (objItems.length === value.length && objItems.every((v) => typeof v.id === 'string' && v.id)) {
      const seen = new Map();
      for (const el of value) {
        const count = seen.get(el.id) || 0;
        seen.set(el.id, count + 1);
        const key = count === 0 ? el.id : `${el.id}#${count}`;
        flattenDoc(el, `${prefix}[id=${key}]`, out);
      }
      return out;
    }
    if (objItems.length > 0) {
      value.forEach((el, i) => flattenDoc(el, `${prefix}[${i}]`, out));
      return out;
    }
    if (prefix) out.set(prefix, value);
    return out;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) { if (prefix) out.set(prefix, {}); return out; }
    for (const k of keys) flattenDoc(value[k], prefix ? `${prefix}.${k}` : k, out);
    return out;
  }
  if (prefix) out.set(prefix, value);
  return out;
}

function collectOrderChanges(a, b, prefix, out) {
  if (Array.isArray(a) && Array.isArray(b)) {
    const aObj = a.every((v) => isPlainObject(v) && typeof v.id === 'string' && v.id);
    const bObj = b.every((v) => isPlainObject(v) && typeof v.id === 'string' && v.id);
    if (aObj && bObj && a.length && b.length) {
      const idsA = a.map((v) => v.id);
      const idsB = b.map((v) => v.id);
      if (idsA.length !== idsB.length || idsA.some((id, i) => id !== idsB[i])) {
        out.push({ path: prefix, op: 'reordered', before: idsA, after: idsB });
      }
      const mapA = new Map(a.map((v) => [v.id, v]));
      const mapB = new Map(b.map((v) => [v.id, v]));
      for (const id of idsA) {
        if (mapB.has(id)) collectOrderChanges(mapA.get(id), mapB.get(id), `${prefix}[id=${id}]`, out);
      }
    }
    return;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    for (const k of Object.keys(a)) {
      if (k in b) collectOrderChanges(a[k], b[k], prefix ? `${prefix}.${k}` : k, out);
    }
  }
}

export function diffFields(docA, docB) {
  const flatA = flattenDoc(docA);
  const flatB = flattenDoc(docB);
  const keys = [...new Set([...flatA.keys(), ...flatB.keys()])].sort();
  const fields = [];
  for (const p of keys) {
    const hasA = flatA.has(p);
    const hasB = flatB.has(p);
    if (hasA && hasB) {
      if (!sameValue(flatA.get(p), flatB.get(p))) fields.push({ path: p, op: 'changed', before: flatA.get(p), after: flatB.get(p) });
    } else if (hasA) {
      fields.push({ path: p, op: 'removed', before: flatA.get(p), after: null });
    } else {
      fields.push({ path: p, op: 'added', before: null, after: flatB.get(p) });
    }
  }
  const orderChanges = [];
  collectOrderChanges(docA, docB, '', orderChanges);
  const orderMerged = orderChanges.map((o) => ({ ...o, path: o.path || '(root)' }));
  return { fields, orderChanges: orderMerged };
}

export function extractSummary(doc, kind) {
  if (kind === 'plan') {
    const stats = isPlainObject(doc.stats) ? doc.stats : {};
    const spec = isPlainObject(doc.spec) ? doc.spec : {};
    const duration = numOrNull(stats.duration ?? spec.duration ?? stats.nominalDuration);
    const fps = numOrNull(doc.meta?.fps ?? spec.format?.fps ?? stats.fps) ?? 30;
    const frames = numOrNull(stats.frames) ?? (duration != null ? Math.round(duration * fps) : null);
    const segs = Array.isArray(doc.segments) ? doc.segments : [];
    const rounds = numOrNull(stats.rounds) ?? segs.filter((s) => s && s.kind === 'card').length;
    return {
      duration, frames, fps,
      theme: doc.meta?.theme ?? spec.look?.theme ?? null,
      style: spec.look?.style ?? null,
      title: doc.meta?.title ?? spec.copy?.title ?? null,
      brand: doc.meta?.brand ?? null,
      rounds,
      segments: segs.length,
      width: doc.meta?.width ?? spec.format?.width ?? null,
      height: doc.meta?.height ?? spec.format?.height ?? null,
    };
  }
  if (kind === 'spec') {
    const fps = numOrNull(doc.format?.fps) ?? 30;
    const duration = numOrNull(doc.format?.duration);
    const rounds = Array.isArray(doc.rounds) ? doc.rounds.length : 0;
    const flashCount = numOrNull(doc.structure?.flash?.count) ?? (Array.isArray(doc.flash?.durations) ? doc.flash.durations.length : 0);
    const frames = duration != null ? Math.round(duration * fps) : null;
    const segments = rounds > 0 ? 2 * rounds + flashCount + 3 : (Array.isArray(doc.rounds) ? 3 : 0);
    return {
      duration, frames, fps,
      theme: doc.look?.theme ?? null,
      style: doc.look?.style ?? null,
      title: doc.meta?.title ?? doc.meta?.name ?? null,
      brand: doc.meta?.brand ?? null,
      rounds,
      segments,
      width: doc.format?.width ?? null,
      height: doc.format?.height ?? null,
    };
  }
  return { duration: null, frames: null, fps: null, theme: null, style: null, title: null, brand: null, rounds: null, segments: null, width: null, height: null };
}

function segBrief(s) {
  if (!isPlainObject(s)) return { id: null, hash: null, kind: null, duration: null };
  return { id: s.id ?? null, hash: s.hash ?? null, kind: s.kind ?? null, duration: numOrNull(s.duration) };
}

export function diffPlanSegments(docA, docB) {
  const A = Array.isArray(docA.segments) ? docA.segments : [];
  const B = Array.isArray(docB.segments) ? docB.segments : [];
  const idOf = (s, i) => String((s && (s.id ?? s.name)) ?? `#${i}`);
  const orderA = A.map(idOf);
  const orderB = B.map(idOf);
  const mapA = new Map(A.map((s, i) => [idOf(s, i), s]));
  const mapB = new Map(B.map((s, i) => [idOf(s, i), s]));
  const added = orderB.filter((id) => !mapA.has(id)).map((id) => segBrief(mapB.get(id)));
  const removed = orderA.filter((id) => !mapB.has(id)).map((id) => segBrief(mapA.get(id)));
  const FIELDS = ['hash', 'renderHash', 'pageHash', 'kind', 'duration', 'frames', 'startFrame', 'endFrame', 'start', 'end', 'page'];
  const changed = [];
  const changedHash = [];
  for (const id of orderA) {
    if (!mapB.has(id)) continue;
    const sa = mapA.get(id) || {};
    const sb = mapB.get(id) || {};
    const fields = {};
    for (const f of FIELDS) {
      if (sa[f] === undefined && sb[f] === undefined) continue;
      if (!sameValue(sa[f], sb[f])) fields[f] = { before: sa[f] ?? null, after: sb[f] ?? null };
    }
    if (Object.keys(fields).length) {
      changed.push({ id, fields });
      if (fields.hash || fields.renderHash) {
        changedHash.push({
          id,
          kind: sb.kind ?? sa.kind ?? null,
          before: sa.hash ?? null,
          after: sb.hash ?? null,
          ...(fields.renderHash ? { renderHashBefore: sa.renderHash ?? null, renderHashAfter: sb.renderHash ?? null } : {}),
        });
      }
    }
  }
  const orderChanged = orderA.length === orderB.length && orderA.some((id, i) => id !== orderB[i]);
  return { before: A.length, after: B.length, added, removed, changedHash, changed, orderChanged, order: { before: orderA, after: orderB } };
}

export function diffSpecRounds(docA, docB) {
  const A = Array.isArray(docA.rounds) ? docA.rounds : [];
  const B = Array.isArray(docB.rounds) ? docB.rounds : [];
  const idsA = A.map((r, i) => String(r?.id ?? `#${i}`));
  const idsB = B.map((r, i) => String(r?.id ?? `#${i}`));
  const added = idsB.filter((id) => !idsA.includes(id));
  const removed = idsA.filter((id) => !idsB.includes(id));
  const commonA = idsA.filter((id) => idsB.includes(id));
  const commonB = idsB.filter((id) => idsA.includes(id));
  const orderChanged = commonA.length === commonB.length && commonA.some((id, i) => id !== commonB[i]);
  return { before: A.length, after: B.length, added, removed, orderChanged, order: { before: idsA, after: idsB } };
}

/**
 * Compute the full structured diff between two documents.
 * @returns {object} deterministic JSON-serializable result
 */
export function diffDocs(docA, docB, { aPath = null, bPath = null } = {}) {
  const kindA = detectKind(docA);
  const kindB = detectKind(docB);
  const { fields, orderChanges } = diffFields(docA, docB);
  const sa = extractSummary(docA, kindA);
  const sb = extractSummary(docB, kindB);
  const summary = {
    duration: { before: sa.duration, after: sb.duration, delta: deltaOrNull(sa.duration, sb.duration) },
    frames: { before: sa.frames, after: sb.frames, delta: deltaOrNull(sa.frames, sb.frames) },
    theme: { before: sa.theme, after: sb.theme, changed: sa.theme !== sb.theme },
    style: { before: sa.style, after: sb.style, changed: sa.style !== sb.style },
    title: { before: sa.title, after: sb.title, changed: sa.title !== sb.title },
    rounds: { before: sa.rounds, after: sb.rounds, delta: deltaOrNull(sa.rounds, sb.rounds) },
    segments: { before: sa.segments, after: sb.segments, delta: deltaOrNull(sa.segments, sb.segments) },
    fps: { before: sa.fps, after: sb.fps, changed: sa.fps !== sb.fps },
    brand: { before: sa.brand, after: sb.brand, changed: sa.brand !== sb.brand },
  };
  const result = {
    version: 1,
    a: { path: aPath, kind: kindA },
    b: { path: bPath, kind: kindB },
    identical: fields.length === 0 && orderChanges.length === 0,
    summary,
    fields,
    orderChanges,
  };
  if (kindA === 'plan' || kindB === 'plan') result.segments = diffPlanSegments(docA, docB);
  if (kindA === 'spec' || kindB === 'spec') result.rounds = diffSpecRounds(docA, docB);
  return result;
}

/* ───────────────────────────── rendering ───────────────────────────── */

const showVal = (v) => {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'string') return JSON.stringify(v);
  try { return JSON.stringify(v); } catch { return String(v); }
};
const shortVal = (v, max = 90) => {
  const s = showVal(v);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

export function renderText(diff) {
  const lines = [];
  lines.push(`version-diff: ${diff.a.kind} → ${diff.b.kind}`);
  lines.push(`a: ${diff.a.path || '(inline)'}`);
  lines.push(`b: ${diff.b.path || '(inline)'}`);
  lines.push(`identical: ${diff.identical ? 'yes' : 'no'} (${diff.fields.length} field change(s), ${diff.orderChanges.length} order change(s))`);
  const s = diff.summary;
  lines.push('summary:');
  lines.push(`  duration: ${showVal(s.duration.before)} → ${showVal(s.duration.after)}${s.duration.delta != null ? ` (${s.duration.delta >= 0 ? '+' : ''}${s.duration.delta})` : ''}`);
  lines.push(`  frames:   ${showVal(s.frames.before)} → ${showVal(s.frames.after)}${s.frames.delta != null ? ` (${s.frames.delta >= 0 ? '+' : ''}${s.frames.delta})` : ''}`);
  lines.push(`  theme:    ${showVal(s.theme.before)} → ${showVal(s.theme.after)}${s.theme.changed ? ' *' : ''}`);
  lines.push(`  style:    ${showVal(s.style.before)} → ${showVal(s.style.after)}${s.style.changed ? ' *' : ''}`);
  lines.push(`  title:    ${showVal(s.title.before)} → ${showVal(s.title.after)}${s.title.changed ? ' *' : ''}`);
  lines.push(`  rounds:   ${showVal(s.rounds.before)} → ${showVal(s.rounds.after)}${s.rounds.delta != null && s.rounds.delta !== 0 ? ` (${s.rounds.delta >= 0 ? '+' : ''}${s.rounds.delta})` : ''}`);
  lines.push(`  segments: ${showVal(s.segments.before)} → ${showVal(s.segments.after)}${s.segments.delta != null && s.segments.delta !== 0 ? ` (${s.segments.delta >= 0 ? '+' : ''}${s.segments.delta})` : ''}`);
  if (diff.fields.length) {
    lines.push(`fields (${diff.fields.length}):`);
    for (const f of diff.fields) lines.push(`  [${f.op}] ${f.path}: ${shortVal(f.before)} → ${shortVal(f.after)}`);
  }
  if (diff.orderChanges.length) {
    lines.push(`order changes (${diff.orderChanges.length}):`);
    for (const o of diff.orderChanges) lines.push(`  [reordered] ${o.path}: [${o.before.join(', ')}] → [${o.after.join(', ')}]`);
  }
  if (diff.segments) {
    const seg = diff.segments;
    lines.push(`plan segments: ${seg.before} → ${seg.after}`);
    if (seg.added.length) lines.push(`  added: ${seg.added.map((x) => x.id).join(', ')}`);
    if (seg.removed.length) lines.push(`  removed: ${seg.removed.map((x) => x.id).join(', ')}`);
    if (seg.changedHash.length) {
      lines.push('  hash changed:');
      for (const c of seg.changedHash) lines.push(`    ${c.id}: ${showVal(c.before)} → ${showVal(c.after)}`);
    }
    if (seg.orderChanged) lines.push(`  order: [${seg.order.before.join(', ')}] → [${seg.order.after.join(', ')}]`);
  }
  if (diff.rounds) {
    const r = diff.rounds;
    lines.push(`spec rounds: ${r.before} → ${r.after}`);
    if (r.added.length) lines.push(`  added: ${r.added.join(', ')}`);
    if (r.removed.length) lines.push(`  removed: ${r.removed.join(', ')}`);
    if (r.orderChanged) lines.push(`  order: [${r.order.before.join(', ')}] → [${r.order.after.join(', ')}]`);
  }
  return lines.join('\n');
}

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
/** Escape for HTML and neutralize scheme prefixes so the output contains no external URL references. */
function htmlVal(v, max = 140) {
  const s = max == null ? showVal(v) : shortVal(v, max);
  return escHtml(s).replace(/https?:\/\//gi, (m) => `${m.slice(0, -3)}&#58;//`);
}
function htmlText(s) {
  return escHtml(s).replace(/https?:\/\//gi, (m) => `${m.slice(0, -3)}&#58;//`);
}

export function renderHtml(diff) {
  const s = diff.summary;
  const row = (label, before, after, delta) => {
    const changed = !sameValue(before, after);
    return `<tr class="${changed ? 'chg' : ''}"><th>${escHtml(label)}</th><td>${htmlVal(before)}</td><td>${htmlVal(after)}</td><td>${delta != null && delta !== 0 ? `${delta > 0 ? '+' : ''}${escHtml(delta)}` : '—'}</td></tr>`;
  };
  const fieldRows = diff.fields.map((f) => `<tr><td class="mono">${escHtml(f.path)}</td><td><span class="op ${escHtml(f.op)}">${escHtml(f.op)}</span></td><td>${htmlVal(f.before)}</td><td>${htmlVal(f.after)}</td></tr>`).join('\n');
  const orderRows = diff.orderChanges.map((o) => `<tr><td class="mono">${escHtml(o.path)}</td><td><span class="op reordered">reordered</span></td><td>${escHtml((o.before || []).join(', '))}</td><td>${escHtml((o.after || []).join(', '))}</td></tr>`).join('\n');
  let segSection = '';
  if (diff.segments) {
    const seg = diff.segments;
    const addedRows = seg.added.map((x) => `<tr><td class="mono">${escHtml(x.id)}</td><td>${escHtml(x.kind ?? '—')}</td><td class="mono">${escHtml(x.hash ?? '—')}</td></tr>`).join('');
    const removedRows = seg.removed.map((x) => `<tr><td class="mono">${escHtml(x.id)}</td><td>${escHtml(x.kind ?? '—')}</td><td class="mono">${escHtml(x.hash ?? '—')}</td></tr>`).join('');
    const hashRows = seg.changedHash.map((c) => `<tr><td class="mono">${escHtml(c.id)}</td><td>${escHtml(c.kind ?? '—')}</td><td class="mono">${escHtml(c.before ?? '—')}</td><td class="mono">${escHtml(c.after ?? '—')}</td></tr>`).join('');
    segSection = `<section>
<h2>Plan segments</h2>
<p class="meta">segments: ${seg.before} → ${seg.after}${seg.orderChanged ? ' · order changed' : ''}</p>
${seg.added.length ? `<h3>Added (${seg.added.length})</h3><table class="grid"><thead><tr><th>id</th><th>kind</th><th>hash</th></tr></thead><tbody>${addedRows}</tbody></table>` : ''}
${seg.removed.length ? `<h3>Removed (${seg.removed.length})</h3><table class="grid"><thead><tr><th>id</th><th>kind</th><th>hash</th></tr></thead><tbody>${removedRows}</tbody></table>` : ''}
${seg.changedHash.length ? `<h3>Hash changed (${seg.changedHash.length})</h3><table class="grid"><thead><tr><th>id</th><th>kind</th><th>before</th><th>after</th></tr></thead><tbody>${hashRows}</tbody></table>` : ''}
${!seg.added.length && !seg.removed.length && !seg.changedHash.length ? '<p class="meta">no segment additions / removals / hash changes</p>' : ''}
</section>`;
  }
  let roundsSection = '';
  if (diff.rounds) {
    const r = diff.rounds;
    roundsSection = `<section>
<h2>Spec rounds</h2>
<p class="meta">rounds: ${r.before} → ${r.after}${r.added.length ? ` · added: ${escHtml(r.added.join(', '))}` : ''}${r.removed.length ? ` · removed: ${escHtml(r.removed.join(', '))}` : ''}${r.orderChanged ? ' · order changed' : ''}</p>
<p class="meta mono">A: [${escHtml(r.order.before.join(', '))}]</p>
<p class="meta mono">B: [${escHtml(r.order.after.join(', '))}]</p>
</section>`;
  }
  const titleNote = diff.identical ? 'identical' : `${diff.fields.length} field change(s)`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CVS version diff — ${escHtml(titleNote)}</title>
<style>
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; background: #f5f6f8; color: #16181d; line-height: 1.5; }
header, main, footer { max-width: 1120px; margin: 0 auto; }
header h1 { margin: 0 0 6px; font-size: 22px; }
.sub, .meta { color: #5a6070; font-size: 13px; margin: 4px 0; }
.banner { margin: 14px 0 18px; padding: 10px 14px; border-radius: 8px; font-weight: 600; }
.banner.ok { background: #e6f4ea; border: 1px solid #9bd0a9; color: #14532d; }
.banner.diff { background: #fff4e5; border: 1px solid #f0c078; color: #7a3d00; }
section { background: #fff; border: 1px solid #dfe2e8; border-radius: 10px; padding: 16px 18px; margin: 0 0 16px; }
h2 { font-size: 16px; margin: 0 0 10px; }
h3 { font-size: 14px; margin: 14px 0 6px; color: #333846; }
table.grid { width: 100%; border-collapse: collapse; font-size: 13px; }
table.grid th, table.grid td { border: 1px solid #e3e6ec; padding: 6px 8px; text-align: left; vertical-align: top; word-break: break-word; }
table.grid thead th { background: #f1f3f6; font-weight: 600; }
tr.chg td, tr.chg th { background: #fff8ec; }
.mono { font-family: ui-monospace, Consolas, "Courier New", monospace; font-size: 12px; }
.op { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11px; background: #eef1f5; color: #3b4150; }
.op.added { background: #e6f4ea; color: #14532d; }
.op.removed { background: #fde8e8; color: #7f1d1d; }
.op.changed { background: #fff4e5; color: #7a3d00; }
.op.reordered { background: #e8eefc; color: #1e3a8a; }
pre.plain { margin: 0; white-space: pre-wrap; font-size: 12px; font-family: ui-monospace, Consolas, "Courier New", monospace; }
footer { color: #6b7280; font-size: 12px; padding: 8px 0 24px; }
</style>
</head>
<body>
<header>
<h1>CVS Version Diff</h1>
<p class="sub">A (${escHtml(diff.a.kind)}): <span class="mono">${escHtml(diff.a.path || '(inline)')}</span></p>
<p class="sub">B (${escHtml(diff.b.kind)}): <span class="mono">${escHtml(diff.b.path || '(inline)')}</span></p>
</header>
<main>
<div class="banner ${diff.identical ? 'ok' : 'diff'}">${diff.identical ? 'Identical — no differences' : `Different — ${diff.fields.length} field change(s), ${diff.orderChanges.length} order change(s)`}</div>
<section>
<h2>Summary</h2>
<table class="grid">
<thead><tr><th>metric</th><th>A</th><th>B</th><th>delta</th></tr></thead>
<tbody>
${row('duration (s)', s.duration.before, s.duration.after, s.duration.delta)}
${row('frames', s.frames.before, s.frames.after, s.frames.delta)}
${row('theme', s.theme.before, s.theme.after, null)}
${row('style', s.style.before, s.style.after, null)}
${row('title', s.title.before, s.title.after, null)}
${row('rounds', s.rounds.before, s.rounds.after, s.rounds.delta)}
${row('segments', s.segments.before, s.segments.after, s.segments.delta)}
${row('fps', s.fps.before, s.fps.after, null)}
</tbody>
</table>
</section>
<section>
<h2>Field changes (${diff.fields.length})</h2>
${diff.fields.length ? `<table class="grid"><thead><tr><th>path</th><th>op</th><th>before</th><th>after</th></tr></thead><tbody>${fieldRows}</tbody></table>` : '<p class="meta">no field differences</p>'}
${diff.orderChanges.length ? `<h3>Order changes (${diff.orderChanges.length})</h3><table class="grid"><thead><tr><th>path</th><th>op</th><th>before</th><th>after</th></tr></thead><tbody>${orderRows}</tbody></table>` : ''}
</section>
${segSection}
${roundsSection}
<section>
<h2>Plain summary</h2>
<pre class="plain">${htmlText(renderText(diff))}</pre>
</section>
</main>
<footer>generated by scripts/version-diff.mjs — offline, self-contained (inline styles, no external resources)</footer>
</body>
</html>
`;
}

/* ─────────────────────────────── CLI ─────────────────────────────── */

function parseArgv(raw, known, valueFlags) {
  const argv = raw.map((a) => {
    const m = /^--([A-Za-z0-9-]+)=(.*)$/.exec(a);
    return m ? [`--${m[1]}`, m[2]] : a;
  }).flat();
  const { args, unknown } = parseStrict(argv, known);
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (String(a).startsWith('--')) {
      const name = String(a).slice(2);
      if (valueFlags.has(name) && i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) i++;
      continue;
    }
    positional.push(a);
  }
  return { args, unknown, positional };
}

function usage() {
  console.log(`Usage: node scripts/version-diff.mjs <a.json> <b.json> [options]
  <a.json> <b.json>     spec.json or plan.json files (auto-detected)
  --out <diff.html>     write a self-contained HTML diff report (inline styles, no external refs)
  --json                machine-readable structured diff on stdout
  --help                show this help

Exit codes: 0 diff completed (identical or not) · 2 usage · 10 read/parse failure.`);
}

function main(argv) {
  const { args, unknown, positional } = parseArgv(argv, KNOWN, VALUE_FLAGS);
  if (unknown.length) rejectUnknown(PROG, unknown, KNOWN);
  if (args.help) { usage(); return 0; }
  if (positional.length !== 2) {
    console.error(`[error] [E_USAGE] expected exactly two input files (<a.json> <b.json>), got ${positional.length}`);
    usage();
    return 2;
  }
  if (args.out === true) {
    console.error('[error] [E_USAGE] --out requires a file path');
    return 2;
  }
  const aPath = path.resolve(process.cwd(), String(positional[0]));
  const bPath = path.resolve(process.cwd(), String(positional[1]));
  let docA; let docB;
  try {
    docA = loadDoc(aPath);
    docB = loadDoc(bPath);
  } catch (e) {
    console.error(`[error] [${e.code || 'E_READ'}] ${e.message || e}`);
    return 10;
  }
  const diff = diffDocs(docA, docB, { aPath, bPath });
  let outAbs = null;
  if (args.out) {
    try {
      outAbs = path.resolve(process.cwd(), String(args.out));
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, renderHtml(diff));
    } catch (e) {
      console.error(`[error] [E_READ] cannot write ${args.out}: ${e.message}`);
      return 10;
    }
  }
  if (args.json) {
    process.stdout.write(JSON.stringify(diff, null, 2) + '\n');
  } else {
    const text = renderText(diff);
    process.stdout.write(text + '\n' + (outAbs ? `html: ${outAbs}\n` : ''));
  }
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
