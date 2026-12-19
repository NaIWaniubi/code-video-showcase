#!/usr/bin/env node
/**
 * import-otio.mjs — OpenTimelineIO → CVS spec / override patch（R3 往返导入）。
 *
 *   node scripts/import-otio.mjs <timeline.otio> [--out spec.json] [--json]
 *   node scripts/import-otio.mjs <timeline.otio> --spec project.spec.json [--out patch.json] [--json]
 *
 * 两种模式：
 *   1) 无 --spec：把 OTIO 转成一个全新的 CVS spec（页用 templates/segment.html /
 *      templates/big-card.html 等仓内现有模板；轮数与时长按 clips 推导；无法映射
 *      的字段写进 meta.notes，绝不静默丢）。输出必过 normalizeSpec + validateSpec。
 *   2) 有 --spec：对照现有 spec 给出 override patch 建议（{version:1, items:[...]}，
 *      走 lib/overrides.mjs 的 set/delete 路径语法；语义对齐 cvs edit 的
 *      trim / move / drop）。默认不写盘，--out 写出；内部会用 applyOverrides +
 *      normalizeSpec + validateSpec 自检，保证建议可校验，否则失败退出不输出坏建议。
 *
 * 兼容两种 OTIO 形态：
 *   - `cvs edit --otio` 导出（OTIO_VERSION + tracks[] + 数值 source_range）；
 *   - 标准 OpenTimelineIO（OTIO_SCHEMA/Timeline.1 + Stack/Track + RationalTime）。
 *
 * 退出码：0 成功 · 2 用法 · 10 读取/解析/结构错误（E_OTIO_READ / E_OTIO_FORMAT）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseStrict, rejectUnknown } from './lib/strict-flags.mjs';
import { isMainModule } from './lib/is-main.mjs';
import { normalizeSpec, validateSpec, SPEC_VERSION } from '../templates/spec.mjs';
import { THEMES } from '../templates/themes.js';
import { layoutSeconds } from './lib/spec-edit.mjs';
import { applyOverrides, OVERRIDES_VERSION } from '../lib/overrides.mjs';

const PROG = 'node scripts/import-otio.mjs';
const KNOWN = new Set(['spec', 'out', 'json', 'help']);
const VALUE_FLAGS = new Set(['spec', 'out']);
const EPS = 1e-6;
const MAX_ROUNDS = 24;
const MOODS = ['electronic', 'restrained', 'epic', 'upbeat', 'guofeng'];
const KIND_SET = new Set(['opening', 'card', 'style', 'more', 'flash', 'ending']);
const PAGE_SEGMENT = 'templates/segment.html';
const PAGE_CARD = 'templates/big-card.html';

export class OtioError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OtioError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new OtioError(code, message); };
const round6 = (x) => Math.round(Number(x) * 1e6) / 1e6;
const hasOwn = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const cjkLength = (s) => [...String(s ?? '')].length;
const truncateCps = (s, n) => {
  const cps = [...String(s ?? '')];
  return cps.length > n ? cps.slice(0, n).join('') : cps.join('');
};
const firstString = (...vals) => {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return null;
};
const snippet = (v) => {
  let s;
  try { s = JSON.stringify(v); } catch { s = String(v); }
  if (s === undefined) s = String(v);
  return s.length > 160 ? `${s.slice(0, 157)}…` : s;
};
const allEqual = (arr, eps = EPS) => arr.length <= 1 || arr.every((v) => Math.abs(Number(v) - Number(arr[0])) <= eps);
const sameNumList = (a, b, eps = EPS) => a.length === b.length && a.every((v, i) => Math.abs(Number(v) - Number(b[i])) <= eps);

// Known OTIO keys: everything outside these sets is preserved verbatim into meta.notes.
const KNOWN_TOP_KEYS = new Set(['OTIO_VERSION', 'OTIO_SCHEMA', 'schema_name', 'metadata', 'name', 'tracks', 'global_start_time']);
const KNOWN_TRACK_KEYS = new Set(['OTIO_SCHEMA', 'schema_name', 'name', 'kind', 'children', 'metadata', 'source_range', 'enabled', 'effects', 'markers']);
const KNOWN_CLIP_KEYS = new Set([
  'OTIO_SCHEMA', 'schema_name', 'name', 'source_range', 'target_range', 'available_range',
  'metadata', 'media_reference', 'media_references', 'effects', 'markers', 'enabled', 'color', 'children',
]);
const KNOWN_TIMELINE_META = new Set(['title', 'source', 'theme', 'brand', 'width', 'height', 'fps', 'bpm', 'mood', 'cta', 'description', 'locale', 'tags']);
const KNOWN_TRACK_META = new Set(['name', 'title', 'source']);
const KNOWN_CLIP_META = new Set(['frame_rate', 'kind', 'first', 'keyword', 'title', 'subtitle', 'copy', 'word', 'words', 'name', 'layout', 'color', 'theme']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** RationalTime `{value,rate}` / TimeRange / plain seconds → seconds. */
export function rationalToSeconds(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  }
  if (isPlainObject(value)) {
    const raw = value.value ?? value.start_time ?? value.duration;
    if (raw === undefined) return NaN;
    const rate = value.rate === undefined ? 1 : Number(value.rate);
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isFinite(rate) || rate <= 0) return NaN;
    return n / rate;
  }
  return NaN;
}

function rateOf(...vals) {
  for (const v of vals) {
    if (isPlainObject(v) && Number(v.rate) > 0) return Number(v.rate);
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

function classifyKind(metaKind, name, notes) {
  if (metaKind != null) {
    const k = String(metaKind).trim().toLowerCase();
    if (KIND_SET.has(k)) return k;
    notes.push(`otio: clip "${name}" has unknown metadata.kind ${snippet(metaKind)}; inferred from name`);
  }
  const n = String(name || '').toLowerCase();
  if (n === 'opening' || /^00-opening/.test(n) || /(^|[-_\s])opening($|[-_\s0-9])/.test(n)) return 'opening';
  if (n === 'ending' || /^99-ending/.test(n) || /(^|[-_\s])ending($|[-_\s0-9])/.test(n)) return 'ending';
  if (n === 'more' || /^99-more/.test(n) || /(^|[-_\s])more($|[-_\s0-9])/.test(n)) return 'more';
  if (/(^|[-_\s])flash($|[-_\s0-9])/.test(n)) return 'flash';
  if (n === 'card' || /[-_\s]card$/.test(n)) return 'card';
  if (n === 'style' || /[-_\s]style$/.test(n)) return 'style';
  notes.push(`otio: clip "${name}" has no recognizable kind; treated as a style clip`);
  return 'unknown';
}

/** Collect the ordered list of clips from an OTIO timeline (tracks / stacks / tracks arrays). */
function extractClips(otio, notes) {
  const rawTracks = otio.tracks;
  let tracks = [];
  if (Array.isArray(rawTracks)) {
    tracks = rawTracks;
  } else if (isPlainObject(rawTracks)) {
    const schema = String(rawTracks.OTIO_SCHEMA || rawTracks.schema_name || '');
    if (Array.isArray(rawTracks.children)) {
      const kids = rawTracks.children;
      const trackLike = kids.some((c) => isPlainObject(c) && (Array.isArray(c.children) || /Track/i.test(String(c.OTIO_SCHEMA || c.schema_name || ''))));
      if (trackLike) tracks = kids;
      else if (/Stack|Timeline/i.test(schema)) tracks = [{ name: rawTracks.name || 'Stack', kind: 'Video', children: kids }];
      else tracks = [rawTracks];
    } else if (Array.isArray(rawTracks.tracks)) {
      tracks = rawTracks.tracks;
    } else if (rawTracks.source_range) {
      tracks = [rawTracks];
    } else {
      fail('E_OTIO_FORMAT', 'OTIO "tracks" object has no children/tracks array');
    }
  } else {
    fail('E_OTIO_FORMAT', `OTIO structure missing "tracks" (got ${rawTracks === undefined ? 'undefined' : typeof rawTracks})`);
  }
  if (!Array.isArray(tracks) || tracks.length === 0) fail('E_OTIO_FORMAT', 'OTIO "tracks" is empty');

  const flattenTrack = (track) => {
    if (!isPlainObject(track)) return [];
    for (const k of Object.keys(track)) {
      if (!KNOWN_TRACK_KEYS.has(k)) notes.push(`otio: unknown track field "${k}" = ${snippet(track[k])}`);
    }
    if (isPlainObject(track.metadata)) {
      for (const k of Object.keys(track.metadata)) {
        if (!KNOWN_TRACK_META.has(k)) notes.push(`otio: unknown track metadata "${k}" = ${snippet(track.metadata[k])}`);
      }
    }
    const out = [];
    const walk = (items, depth) => {
      if (depth > 8) { notes.push('otio: nested track/stack deeper than 8 levels skipped'); return; }
      for (const item of items) {
        if (!isPlainObject(item)) { notes.push(`otio: ignored non-object track item ${snippet(item)}`); continue; }
        const schema = String(item.OTIO_SCHEMA || item.schema_name || '');
        if (Array.isArray(item.children)) { walk(item.children, depth + 1); continue; }
        if (/Gap/i.test(schema)) {
          const d = rationalToSeconds(item.source_range?.duration ?? item.duration);
          notes.push(`otio: skipped Gap item "${item.name || 'gap'}" (${Number.isFinite(d) ? round6(d) : '?'}s) — CVS timelines have no gaps`);
          continue;
        }
        if (/Transition/i.test(schema)) {
          notes.push(`otio: skipped Transition item "${item.name || ''}" — map transitions via spec render.transition instead`);
          continue;
        }
        out.push(item);
      }
    };
    if (Array.isArray(track.children)) walk(track.children, 0);
    else if (track.source_range) out.push(track);
    return out;
  };

  const withClips = tracks.map((t) => ({ track: t, clips: flattenTrack(t) })).filter((x) => x.clips.length);
  if (!withClips.length) fail('E_OTIO_FORMAT', 'OTIO contains no clips (tracks[].children[] has no Clip items)');
  const videoTracks = withClips.filter((x) => /video/i.test(String(x.track?.kind || x.track?.OTIO_SCHEMA || x.track?.schema_name || '')) || /^v\d*$/i.test(String(x.track?.name || '')));
  const chosen = videoTracks.length ? videoTracks : withClips;
  for (const extra of chosen.slice(1)) {
    notes.push(`otio: additional track "${extra.track?.name || 'track'}" (${extra.clips.length} clips) ignored`);
  }
  return chosen[0].clips;
}

function parseClips(otio, notes) {
  for (const k of Object.keys(otio)) {
    if (!KNOWN_TOP_KEYS.has(k)) notes.push(`otio: unknown top-level field "${k}" = ${snippet(otio[k])}`);
  }
  const tmeta = isPlainObject(otio.metadata) ? otio.metadata : {};
  for (const k of Object.keys(tmeta)) {
    if (!KNOWN_TIMELINE_META.has(k)) notes.push(`otio: unknown metadata field "${k}" = ${snippet(tmeta[k])}`);
  }
  if (otio.global_start_time != null) {
    const gst = rationalToSeconds(otio.global_start_time);
    if (Number.isFinite(gst) && Math.abs(gst) > EPS) {
      notes.push(`otio: global_start_time ${round6(gst)}s ignored (imported timeline starts at 0)`);
    } else if (!Number.isFinite(gst)) {
      notes.push(`otio: unreadable global_start_time ${snippet(otio.global_start_time)} ignored`);
    }
  }
  const rawClips = extractClips(otio, notes);
  return rawClips.map((raw, i) => {
    const meta = isPlainObject(raw.metadata) ? raw.metadata : {};
    const name = String(firstString(raw.name, meta.name) || `clip-${String(i + 1).padStart(2, '0')}`);
    for (const k of Object.keys(raw)) {
      if (!KNOWN_CLIP_KEYS.has(k)) notes.push(`otio: clip "${name}" unknown field "${k}" = ${snippet(raw[k])}`);
    }
    for (const k of Object.keys(meta)) {
      if (!KNOWN_CLIP_META.has(k)) notes.push(`otio: clip "${name}" unknown metadata "${k}" = ${snippet(meta[k])}`);
    }
    const sr = raw.source_range ?? raw.target_range;
    if (!isPlainObject(sr)) fail('E_OTIO_FORMAT', `clip "${name}" is missing source_range`);
    const duration = rationalToSeconds(sr.duration);
    const start = sr.start_time === undefined ? 0 : rationalToSeconds(sr.start_time);
    if (!Number.isFinite(duration) || duration <= 0) {
      fail('E_OTIO_FORMAT', `clip "${name}" has invalid source_range.duration: ${snippet(sr.duration)}`);
    }
    if (!Number.isFinite(start) || start < 0) {
      fail('E_OTIO_FORMAT', `clip "${name}" has invalid source_range.start_time: ${snippet(sr.start_time)}`);
    }
    const rate = rateOf(meta.frame_rate, sr.duration, sr.start_time);
    const kind = classifyKind(meta.kind, name, notes);
    return {
      name,
      kind,
      start: round6(start),
      duration: round6(duration),
      fps: rate,
      meta: {
        first: meta.first,
        keyword: meta.keyword,
        title: meta.title,
        subtitle: meta.subtitle,
        word: meta.word,
        words: meta.words,
        name: meta.name,
        color: meta.color,
      },
    };
  });
}

function analyzeClips(clips, notes) {
  const openings = clips.filter((c) => c.kind === 'opening');
  const endings = clips.filter((c) => c.kind === 'ending');
  const mores = clips.filter((c) => c.kind === 'more');
  const flashes = clips.filter((c) => c.kind === 'flash');
  if (openings.length > 1) notes.push(`otio: ${openings.length} opening clips found; using the first ("${openings[0].name}")`);
  if (endings.length > 1) notes.push(`otio: ${endings.length} ending clips found; using the last ("${endings[endings.length - 1].name}")`);
  if (mores.length > 1) notes.push(`otio: ${mores.length} more-card clips found; using the first ("${mores[0].name}")`);

  const pairs = [];
  let pendingCard = null;
  for (const c of clips) {
    if (c.kind === 'opening' || c.kind === 'ending' || c.kind === 'more' || c.kind === 'flash') continue;
    if (c.kind === 'card') {
      if (pendingCard) pairs.push({ card: pendingCard, style: null });
      pendingCard = c;
    } else {
      if (pendingCard) { pairs.push({ card: pendingCard, style: c }); pendingCard = null; }
      else pairs.push({ card: null, style: c });
    }
  }
  if (pendingCard) pairs.push({ card: pendingCard, style: null });
  return {
    opening: openings[0] || null,
    ending: endings.length ? endings[endings.length - 1] : null,
    more: mores[0] || null,
    flashes,
    pairs,
  };
}

function baseIdFromPair(pair) {
  for (const c of [pair.card, pair.style]) {
    if (!c) continue;
    const stripped = String(c.name || '').replace(/[-_\s]+(card|style)$/i, '').trim();
    if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(stripped)) return stripped;
    const sanitized = stripped.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    if (sanitized && /^[A-Za-z0-9]/.test(sanitized)) return sanitized.slice(0, 64);
  }
  return null;
}

function uniqueRoundId(base, used) {
  let id = base;
  let n = 2;
  while (used.has(id)) {
    const suffix = `-${n++}`;
    id = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  }
  used.add(id);
  return id;
}

/** Pair cards/styles into rounds; a missing half is split 25/75 so total duration is preserved. */
function buildRoundSpecs(analysis, notes) {
  const used = new Set();
  const rounds = [];
  analysis.pairs.forEach((pair, i) => {
    let cardDur = pair.card ? round6(pair.card.duration) : null;
    let styleDur = pair.style ? round6(pair.style.duration) : null;
    if (cardDur == null && styleDur == null) return;
    if (cardDur == null) {
      const total = styleDur;
      cardDur = round6(total * 0.25);
      if (!(cardDur > 0) || cardDur >= total) cardDur = round6(total / 2);
      styleDur = round6(total - cardDur);
      notes.push(`otio: round from clip "${pair.style.name}" has no card clip; split ${round6(total)}s into card ${cardDur}s + style ${styleDur}s`);
    } else if (styleDur == null) {
      const total = cardDur;
      const c = round6(total / 2);
      styleDur = round6(total - c);
      cardDur = c;
      notes.push(`otio: round from clip "${pair.card.name}" has no style clip; split ${round6(total)}s into card ${cardDur}s + style ${styleDur}s`);
    }
    const base = baseIdFromPair(pair) || `r${String(i + 1).padStart(2, '0')}`;
    const id = uniqueRoundId(base, used);
    const cardMeta = pair.card?.meta || {};
    const styleMeta = pair.style?.meta || {};
    const title = firstString(styleMeta.title);
    const subtitle = firstString(styleMeta.subtitle);
    const firstCopy = truncateCps(firstString(cardMeta.first) || '想做', 8);
    const keyword = truncateCps(firstString(cardMeta.keyword) || id, 12);
    const color = firstString(cardMeta.color);
    const round = {
      id,
      name: id,
      cardDur,
      styleDur,
      card: {
        page: PAGE_CARD,
        layout: i % 4,
        first: firstCopy,
        keyword,
        ...(color ? { color } : {}),
      },
      style: {
        page: PAGE_SEGMENT,
        t0: 0,
        speed: 1,
        ...((title || subtitle) ? { copy: { ...(title ? { title } : {}), ...(subtitle ? { subtitle } : {}) } } : {}),
      },
    };
    rounds.push(round);
  });
  return rounds;
}

function flashWord(clip, i) {
  const wordsArr = Array.isArray(clip.meta.words) ? clip.meta.words : [];
  const name = String(clip.name || '').trim();
  const shortName = /^99-flash-(\d+)$/i.test(name) ? `flash-${/^99-flash-(\d+)$/i.exec(name)[1]}` : name;
  const direct = firstString(clip.meta.word, wordsArr[0], clip.meta.first, clip.meta.name, shortName) || `F${i + 1}`;
  const trimmed = direct.trim() || `F${i + 1}`;
  return truncateCps(trimmed, 8);
}

function deriveFps(otio, tmeta, clips, notes) {
  let fps = null;
  if (tmeta.fps != null) {
    const n = Number(tmeta.fps);
    if (Number.isFinite(n) && n > 0) fps = n;
    else notes.push(`otio: invalid metadata.fps ${snippet(tmeta.fps)}; falling back to clip frame rate`);
  }
  if (fps == null) {
    const clipRates = clips.map((c) => c.fps).filter((v) => Number.isFinite(v) && v > 0);
    if (clipRates.length) fps = clipRates[0];
  }
  if (fps == null && isPlainObject(otio.global_start_time) && Number(otio.global_start_time.rate) > 0) {
    fps = Number(otio.global_start_time.rate);
  }
  if (fps == null) fps = 30;
  if (!Number.isInteger(fps) || fps < 1 || fps > 120) {
    notes.push(`otio: frame rate ${fps} is not an integer in 1..120; using 30`);
    fps = 30;
  }
  const mixed = [...new Set(clips.map((c) => c.fps).filter((v) => Number.isFinite(v) && v > 0 && Math.abs(v - fps) > EPS))];
  if (mixed.length) notes.push(`otio: mixed clip frame rates (${[fps, ...mixed].join(', ')}); using ${fps}`);
  return fps;
}

/**
 * Convert an OTIO timeline document to a new CVS spec object.
 * @returns {{ spec: object, issues: Array<object>, notes: string[], clips: number, segments: number }}
 */
export function otioToSpec(otio, { fileName = 'timeline.otio' } = {}) {
  if (!isPlainObject(otio)) fail('E_OTIO_FORMAT', 'OTIO root must be a JSON object');
  const notes = [];
  const clips = parseClips(otio, notes);
  const tmeta = isPlainObject(otio.metadata) ? otio.metadata : {};
  const fps = deriveFps(otio, tmeta, clips, notes);
  const analysis = analyzeClips(clips, notes);
  const roundsInfo = buildRoundSpecs(analysis, notes);
  if (roundsInfo.length === 0) fail('E_OTIO_FORMAT', 'OTIO contains no card/style clips to form rounds');
  if (roundsInfo.length > MAX_ROUNDS) {
    fail('E_OTIO_FORMAT', `OTIO yields ${roundsInfo.length} rounds; CVS supports at most ${MAX_ROUNDS} rounds per film`);
  }

  const oneFrame = round6(1 / fps);
  let openingDur = analysis.opening ? round6(analysis.opening.duration) : null;
  let endingDur = analysis.ending ? round6(analysis.ending.duration) : null;
  let moreDur = analysis.more ? round6(analysis.more.duration) : null;
  if (openingDur == null) { openingDur = oneFrame; notes.push(`otio: no opening clip found; synthesized opening = 1 frame (${oneFrame}s)`); }
  if (endingDur == null) { endingDur = oneFrame; notes.push(`otio: no ending clip found; synthesized ending = 1 frame (${oneFrame}s)`); }
  if (moreDur == null) { moreDur = oneFrame; notes.push(`otio: no more-card clip found; synthesized moreCard = 1 frame (${oneFrame}s)`); }

  const flashDurs = analysis.flashes.map((c) => round6(c.duration));
  const cardDurs = roundsInfo.map((r) => r.cardDur);
  const styleDurs = roundsInfo.map((r) => r.styleDur);
  const roundsUniform = allEqual(cardDurs) && allEqual(styleDurs);
  const flashUniform = allEqual(flashDurs);
  const uniform = roundsUniform && flashUniform;

  const structure = {
    opening: openingDur,
    round: round6(cardDurs[0] + styleDurs[0]),
    card: cardDurs[0],
    ending: endingDur,
    moreCard: moreDur,
    flash: flashDurs.length
      ? { count: flashDurs.length, each: flashDurs[0] }
      : { count: 0, each: 0.5 },
  };

  const opening = { page: PAGE_SEGMENT, name: 'opening' };
  const ending = { page: PAGE_SEGMENT, name: 'ending' };
  const moreMeta = analysis.more?.meta || {};
  const moreCard = {
    page: PAGE_CARD,
    layout: roundsInfo.length % 4,
    first: truncateCps(firstString(moreMeta.first) || '还有', 8),
    keyword: truncateCps(firstString(moreMeta.keyword) || '更多？', 12),
  };
  const flash = { page: PAGE_CARD };
  if (flashDurs.length) {
    flash.words = analysis.flashes.map((c, i) => flashWord(c, i));
    if (!flashUniform) flash.durations = flashDurs;
  }
  if (!uniform) {
    if (analysis.opening) opening.duration = openingDur;
    if (analysis.ending) ending.duration = endingDur;
    if (analysis.more) moreCard.duration = moreDur;
  }

  const rounds = roundsInfo.map((r) => ({
    id: r.id,
    name: r.name,
    card: { ...r.card, ...(uniform ? {} : { duration: r.cardDur }) },
    style: { ...r.style, ...(uniform ? {} : { duration: r.styleDur }) },
  }));

  // meta
  const fileBase = path.basename(String(fileName), path.extname(String(fileName)));
  let title = firstString(tmeta.title, otio.name, fileBase, 'OTIO Import') || 'OTIO Import';
  if (/^(untitled|segment)$/i.test(title)) title = 'OTIO Import';
  if (cjkLength(title) > 24) {
    notes.push(`otio: title truncated from ${cjkLength(title)} to 24 characters`);
    title = truncateCps(title, 24);
  }
  let name = String(fileBase || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  if (!name) name = 'otio-import';
  let brand = firstString(tmeta.brand);
  if (!brand || brand === '{{BRAND}}') {
    brand = 'OTIO Import';
    if (brand === title || brand === name) brand = 'OTIO Studio';
    if (brand === title || brand === name) brand = 'OTIO Brand';
  }
  let theme = 'coral-noir';
  if (tmeta.theme != null) {
    const t = String(tmeta.theme).trim();
    if (Object.prototype.hasOwnProperty.call(THEMES, t)) theme = t;
    else notes.push(`otio: unknown theme "${t}"; using coral-noir`);
  }
  let bpm = 120;
  if (tmeta.bpm != null) {
    const b = Number(tmeta.bpm);
    if (Number.isFinite(b) && b > 0) bpm = b;
    else notes.push(`otio: invalid metadata.bpm ${snippet(tmeta.bpm)}; using 120`);
  }
  let mood = 'electronic';
  if (tmeta.mood != null) {
    const m = String(tmeta.mood).trim();
    if (MOODS.includes(m)) mood = m;
    else notes.push(`otio: unknown audio mood "${m}"; using electronic`);
  }
  let width = Number(tmeta.width);
  let height = Number(tmeta.height);
  if (!(Number.isFinite(width) && width > 0)) width = 1920;
  if (!(Number.isFinite(height) && height > 0)) height = 1080;
  width = Math.round(width);
  height = Math.round(height);
  const tags = Array.isArray(tmeta.tags) ? tmeta.tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()) : [];
  const description = firstString(tmeta.description) || '';
  const cta = firstString(tmeta.cta) || '';
  const locale = firstString(tmeta.locale) || 'zh-CN';

  const meta = {
    name,
    title,
    brand,
    cta,
    locale,
    ...(description ? { description } : {}),
    ...(tags.length ? { tags } : {}),
    ...(notes.length ? { notes } : {}),
  };

  const rawSpec = {
    specVersion: SPEC_VERSION,
    meta,
    format: { width, height, fps },
    look: { mode: 'showcase', style: null, theme, accentOverride: null, motion: null, filters: [] },
    audio: { mood, bpm },
    structure,
    opening,
    rounds,
    moreCard,
    flash,
    ending,
    assets: [],
    patches: [],
    render: { quality: 'master', preset: 'master', concurrency: 4, outDir: 'out', allowRemotePages: false },
  };

  const spec = normalizeSpec(rawSpec);
  const issues = validateSpec(spec);
  const errors = issues.filter((i) => i.level === 'error');
  if (errors.length) {
    fail('E_OTIO_FORMAT', `OTIO produces an invalid spec: ${errors.map((e) => `[${e.code}] ${e.path}: ${e.message}`).join('; ')}`);
  }
  const flashCount = Number(spec.structure.flash?.count ?? 0);
  return {
    spec,
    issues,
    notes,
    clips: clips.length,
    segments: 2 * spec.rounds.length + flashCount + 3,
  };
}

/* ────────────────────────── patch mode (--spec) ────────────────────────── */

function rawHasDurationOverrides(spec) {
  if (!isPlainObject(spec)) return false;
  if (hasOwn(spec.opening, 'duration') || hasOwn(spec.moreCard, 'duration') || hasOwn(spec.ending, 'duration') || hasOwn(spec.flash, 'durations')) return true;
  return (Array.isArray(spec.rounds) ? spec.rounds : []).some((r) => hasOwn(r?.card, 'duration') || hasOwn(r?.style, 'duration'));
}

function makeRoundObject(r, index) {
  return {
    id: r.id,
    name: r.id,
    card: { page: PAGE_CARD, layout: index % 4, first: truncateCps(r.first || '想做', 8), keyword: truncateCps(r.keyword || r.id, 12) },
    style: { page: PAGE_SEGMENT, t0: 0, speed: 1, ...(r.copy ? { copy: r.copy } : {}) },
  };
}

function targetRoundsFromClips(analysis, normSpec, rowsById, notes) {
  const used = new Set();
  const out = [];
  analysis.pairs.forEach((pair, i) => {
    let cardDur = pair.card ? round6(pair.card.duration) : null;
    let styleDur = pair.style ? round6(pair.style.duration) : null;
    if (cardDur == null && styleDur == null) return;
    const base = baseIdFromPair(pair) || `r${String(i + 1).padStart(2, '0')}`;
    const id = uniqueRoundId(base, used);
    const curCardRow = rowsById.get(`${id}-card`);
    const curStyleRow = rowsById.get(`${id}-style`);
    if (cardDur == null) {
      if (curCardRow && curCardRow.end - curCardRow.start > 0) cardDur = round6(curCardRow.end - curCardRow.start);
      else {
        const total = styleDur;
        cardDur = round6(total * 0.25);
        if (!(cardDur > 0) || cardDur >= total) cardDur = round6(total / 2);
        styleDur = round6(total - cardDur);
        notes.push(`otio: round "${id}" is missing its card clip; split style ${round6(total)}s into card ${cardDur}s + style ${styleDur}s`);
      }
    }
    if (styleDur == null) {
      if (curStyleRow && curStyleRow.end - curStyleRow.start > 0) styleDur = round6(curStyleRow.end - curStyleRow.start);
      else {
        const total = cardDur;
        const c = round6(total / 2);
        styleDur = round6(total - c);
        cardDur = c;
        notes.push(`otio: round "${id}" is missing its style clip; split card ${round6(total)}s into card ${cardDur}s + style ${styleDur}s`);
      }
    }
    const styleMeta = pair.style?.meta || {};
    const cardMeta = pair.card?.meta || {};
    const copyTitle = firstString(styleMeta.title);
    const copySub = firstString(styleMeta.subtitle);
    out.push({
      id, cardDur, styleDur,
      first: firstString(cardMeta.first) || '',
      keyword: firstString(cardMeta.keyword) || '',
      copy: (copyTitle || copySub) ? { ...(copyTitle ? { title: copyTitle } : {}), ...(copySub ? { subtitle: copySub } : {}) } : null,
    });
  });
  return out;
}

function emitSet(items, id, p, value, reason) {
  items.push({ id, op: 'set', path: p, value, by: 'import-otio', reason });
}
function emitDelete(items, id, p, reason) {
  items.push({ id, op: 'delete', path: p, by: 'import-otio', reason });
}

/**
 * Compare an existing spec against an OTIO timeline and propose an override patch.
 * @returns {{ doc: {version:number, items:Array<object>, notes?:string[]}, verification: object, notes: string[] }}
 */
export function otioToPatch(specRaw, otio, { fileName = 'timeline.otio' } = {}) {
  if (!isPlainObject(specRaw)) fail('E_SPEC', 'spec must be a JSON object');
  if (!isPlainObject(otio)) fail('E_OTIO_FORMAT', 'OTIO root must be a JSON object');
  if (specRaw.specVersion !== SPEC_VERSION && specRaw.version === 1) {
    fail('E_SPEC', '--spec expects a spec.json (specVersion=1); timeline v1 files are not patchable');
  }
  if (!Array.isArray(specRaw.rounds)) fail('E_SPEC', '--spec expects a spec with explicit rounds[] (script-only specs are not patchable)');

  let normSpec;
  try { normSpec = normalizeSpec(specRaw); }
  catch (e) { fail('E_SPEC', `invalid --spec: ${e.message || e}`); }

  const notes = [];
  const clips = parseClips(otio, notes);
  const analysis = analyzeClips(clips, notes);
  const lay = layoutSeconds(normSpec);
  const rowsById = new Map(lay.rows.map((r) => [r.id, r]));
  const rowDur = (id) => {
    const r = rowsById.get(id);
    return r ? round6(r.end - r.start) : null;
  };
  const targetRounds = targetRoundsFromClips(analysis, normSpec, rowsById, notes);
  if (targetRounds.length === 0) fail('E_OTIO_FORMAT', 'OTIO contains no card/style clips to form rounds');
  if (targetRounds.length > MAX_ROUNDS) {
    fail('E_OTIO_FORMAT', `OTIO yields ${targetRounds.length} rounds; CVS supports at most ${MAX_ROUNDS} rounds per film`);
  }

  const specIds = normSpec.rounds.map((r) => r.id);
  const targetIds = targetRounds.map((r) => r.id);
  const dropped = specIds.filter((id) => !targetIds.includes(id));
  const added = targetIds.filter((id) => !specIds.includes(id));
  const specCommon = specIds.filter((id) => targetIds.includes(id));
  const targetCommon = targetIds.filter((id) => specIds.includes(id));
  const orderChanged = specCommon.length === targetCommon.length && specCommon.some((id, i) => id !== targetCommon[i]);

  const targetOpening = analysis.opening ? round6(analysis.opening.duration) : rowDur('00-opening');
  const targetEnding = analysis.ending ? round6(analysis.ending.duration) : rowDur('99-ending');
  const targetMore = analysis.more ? round6(analysis.more.duration) : rowDur('99-more');
  const targetFlashDurs = analysis.flashes.map((c) => round6(c.duration));

  const items = [];

  // 1) drops (cvs edit --drop semantics)
  for (const id of dropped) {
    emitDelete(items, `drop-${id}`, `rounds[id=${id}]`, `drop: round "${id}" is absent from OTIO (cvs edit --drop semantics)`);
  }
  // 2) reorder / add (cvs edit --move semantics; new rounds synthesized)
  if (added.length || orderChanged) {
    const rawById = new Map((specRaw.rounds || []).map((r) => [String(r.id), r]));
    const byTargetId = new Map(targetRounds.map((r) => [r.id, r]));
    const nextRounds = [];
    targetIds.forEach((id, i) => {
      if (rawById.has(id)) {
        nextRounds.push(JSON.parse(JSON.stringify(rawById.get(id))));
      } else {
        const t = byTargetId.get(id);
        nextRounds.push(makeRoundObject(t, i));
      }
    });
    const idsNow = (specRaw.rounds || []).map((r) => String(r.id));
    const changedOrder = idsNow.length !== targetIds.length || idsNow.some((id, i) => id !== targetIds[i]);
    if (changedOrder) {
      const itemId = added.length ? `add-${added.join('-')}` : 'move';
      const reason = added.length
        ? `move/add: OTIO round order is [${targetIds.join(', ')}] (new: ${added.join(', ')}; cvs edit --move semantics)`
        : `move: reorder rounds to [${targetIds.join(', ')}] (cvs edit --move semantics)`;
      emitSet(items, itemId, 'rounds', nextRounds, reason);
    }
  }

  // 3) optional metadata suggestions (only when OTIO carries them and they differ)
  const tmeta = isPlainObject(otio.metadata) ? otio.metadata : {};
  if (typeof tmeta.title === 'string' && tmeta.title.trim()) {
    const tTitle = tmeta.title.trim();
    const curTitle = String(normSpec.meta?.title ?? '');
    if (tTitle !== curTitle) {
      if (cjkLength(tTitle) <= 24) {
        emitSet(items, 'title', 'meta.title', tTitle, `title: meta.title "${curTitle}" → "${tTitle}" (from OTIO metadata.title)`);
      } else {
        notes.push(`otio: metadata.title is ${cjkLength(tTitle)} chars (>24); not suggested as meta.title`);
      }
    }
  }
  if (tmeta.theme != null) {
    const t = String(tmeta.theme).trim();
    if (Object.prototype.hasOwnProperty.call(THEMES, t)) {
      if (t !== normSpec.look?.theme) emitSet(items, 'theme', 'look.theme', t, `theme: look.theme "${normSpec.look?.theme}" → "${t}" (from OTIO metadata.theme)`);
    } else {
      notes.push(`otio: unknown theme "${t}" in metadata; not suggested`);
    }
  }

  // 4) durations
  const cardDurs = targetRounds.map((r) => r.cardDur);
  const styleDurs = targetRounds.map((r) => r.styleDur);
  const targetUniform = allEqual(cardDurs) && allEqual(styleDurs) && allEqual(targetFlashDurs);
  const compact = targetUniform && !rawHasDurationOverrides(specRaw);
  const rawHasStructure = isPlainObject(specRaw.structure);
  const curSt = normSpec.structure;
  const setStructureField = (field, value, reason) => {
    if (rawHasStructure) emitSet(items, `trim-${field}`, `structure.${field}`, value, reason);
    else emitSet(items, `trim-${field}`, 'structure', { ...curSt, [field]: value }, reason);
  };
  const setStructureFlashField = (field, value, reason) => {
    if (rawHasStructure) emitSet(items, `trim-flash-${field}`, `structure.flash.${field}`, value, reason);
    else emitSet(items, `trim-flash-${field}`, 'structure', { ...curSt, flash: { ...(curSt.flash || {}), [field]: value } }, reason);
  };

  const curFlashDurs = Array.from({ length: Number(curSt.flash?.count ?? 0) }, (_, k) => rowDur(`99-flash-${k + 1}`) ?? 0);
  const flashChanged = !sameNumList(curFlashDurs, targetFlashDurs);
  const targetTotal = round6(
    targetOpening + targetEnding + targetMore + targetFlashDurs.reduce((s, d) => s + d, 0)
    + targetRounds.reduce((s, r) => s + r.cardDur + r.styleDur, 0),
  );

  if (compact) {
    const desiredRound = round6(cardDurs[0] + styleDurs[0]);
    const desired = {
      opening: targetOpening,
      round: desiredRound,
      card: cardDurs[0],
      moreCard: targetMore,
      ending: targetEnding,
    };
    for (const [k, v] of Object.entries(desired)) {
      if (Math.abs(Number(curSt[k]) - Number(v)) > EPS) {
        setStructureField(k, round6(v), `trim: structure.${k} ${curSt[k]} → ${round6(v)} (cvs edit --trim/--drop reflow semantics)`);
      }
    }
    const targetFlashCount = targetFlashDurs.length;
    if (Number(curSt.flash?.count ?? 0) !== targetFlashCount) {
      setStructureFlashField('count', targetFlashCount, `trim: structure.flash.count ${curSt.flash?.count} → ${targetFlashCount} (cvs edit trim/flash count semantics)`);
    }
    if (targetFlashCount > 0) {
      const each = targetFlashDurs[0];
      if (Number(curSt.flash?.count ?? 0) !== targetFlashCount || Math.abs(Number(curSt.flash?.each) - Number(each)) > EPS) {
        setStructureFlashField('each', each, `trim: structure.flash.each ${curSt.flash?.each} → ${each}`);
      }
    }
    if (hasOwn(specRaw.flash, 'durations')) {
      if (targetFlashCount === 0) emitDelete(items, 'trim-flash-durations', 'flash.durations', 'trim: remove flash.durations (OTIO has no flash clips)');
      else if (!Array.isArray(specRaw.flash.durations) || !sameNumList(specRaw.flash.durations.map(Number), targetFlashDurs)) {
        emitSet(items, 'trim-flash-durations', 'flash.durations', targetFlashDurs, 'trim: flash.durations aligned to OTIO flash clips');
      }
    }
  } else {
    // Per-segment duration overrides (exact clip durations).
    const curOpening = rowDur('00-opening');
    if (curOpening != null && Math.abs(targetOpening - curOpening) > EPS) {
      if (isPlainObject(specRaw.opening)) emitSet(items, 'trim-opening', 'opening.duration', targetOpening, `trim: opening ${curOpening}s → ${targetOpening}s`);
      else emitSet(items, 'trim-opening', 'opening', { ...normSpec.opening, duration: targetOpening }, `trim: opening ${curOpening}s → ${targetOpening}s`);
    }
    for (const r of targetRounds) {
      const curCard = rowDur(`${r.id}-card`);
      const curStyle = rowDur(`${r.id}-style`);
      const rawRound = (specRaw.rounds || []).find((x) => String(x?.id) === r.id);
      if (curCard == null || Math.abs(r.cardDur - curCard) > EPS) {
        if (rawRound && isPlainObject(rawRound.card)) {
          emitSet(items, `trim-${r.id}-card`, `rounds[id=${r.id}].card.duration`, r.cardDur, `trim: ${r.id} card ${curCard == null ? '(new)' : `${curCard}s`} → ${r.cardDur}s`);
        } else {
          const normRound = normSpec.rounds.find((x) => x.id === r.id);
          emitSet(items, `trim-${r.id}-card`, `rounds[id=${r.id}].card`, { ...(normRound?.card || {}), duration: r.cardDur }, `trim: ${r.id} card ${curCard == null ? '(new)' : `${curCard}s`} → ${r.cardDur}s`);
        }
      }
      if (curStyle == null || Math.abs(r.styleDur - curStyle) > EPS) {
        if (rawRound && isPlainObject(rawRound.style)) {
          emitSet(items, `trim-${r.id}-style`, `rounds[id=${r.id}].style.duration`, r.styleDur, `trim: ${r.id} style ${curStyle == null ? '(new)' : `${curStyle}s`} → ${r.styleDur}s`);
        } else {
          const normRound = normSpec.rounds.find((x) => x.id === r.id);
          emitSet(items, `trim-${r.id}-style`, `rounds[id=${r.id}].style`, { ...(normRound?.style || {}), duration: r.styleDur }, `trim: ${r.id} style ${curStyle == null ? '(new)' : `${curStyle}s`} → ${r.styleDur}s`);
        }
      }
    }
    const curMore = rowDur('99-more');
    if (curMore != null && Math.abs(targetMore - curMore) > EPS) {
      if (isPlainObject(specRaw.moreCard)) emitSet(items, 'trim-moreCard', 'moreCard.duration', targetMore, `trim: moreCard ${curMore}s → ${targetMore}s`);
      else emitSet(items, 'trim-moreCard', 'moreCard', { ...normSpec.moreCard, duration: targetMore }, `trim: moreCard ${curMore}s → ${targetMore}s`);
    }
    const curEnding = rowDur('99-ending');
    if (curEnding != null && Math.abs(targetEnding - curEnding) > EPS) {
      if (isPlainObject(specRaw.ending)) emitSet(items, 'trim-ending', 'ending.duration', targetEnding, `trim: ending ${curEnding}s → ${targetEnding}s`);
      else emitSet(items, 'trim-ending', 'ending', { ...normSpec.ending, duration: targetEnding }, `trim: ending ${curEnding}s → ${targetEnding}s`);
    }
    if (flashChanged) {
      const n = targetFlashDurs.length;
      if (Number(curSt.flash?.count ?? 0) !== n) {
        setStructureFlashField('count', n, `trim: structure.flash.count ${curSt.flash?.count} → ${n}`);
      }
      if (n > 0) {
        if (Number(curSt.flash?.count ?? 0) !== n || Math.abs(Number(curSt.flash?.each) - Number(targetFlashDurs[0])) > EPS) {
          setStructureFlashField('each', targetFlashDurs[0], `trim: structure.flash.each ${curSt.flash?.each} → ${targetFlashDurs[0]}`);
        }
        if (hasOwn(specRaw.flash, 'durations') || !allEqual(targetFlashDurs)) {
          if (isPlainObject(specRaw.flash)) {
            emitSet(items, 'trim-flash-durations', 'flash.durations', targetFlashDurs, 'trim: flash.durations aligned to OTIO flash clips');
          } else {
            emitSet(items, 'trim-flash-durations', 'flash', { ...normSpec.flash, durations: targetFlashDurs }, 'trim: flash.durations aligned to OTIO flash clips');
          }
        }
      } else if (hasOwn(specRaw.flash, 'durations')) {
        emitDelete(items, 'trim-flash-durations', 'flash.durations', 'trim: remove flash.durations (OTIO has no flash clips)');
      }
    }
  }

  const curTotal = Number(normSpec.format?.duration);
  if (Number.isFinite(curTotal) && Math.abs(targetTotal - curTotal) > EPS) {
    emitSet(items, 'trim-duration', 'format.duration', targetTotal, `trim: format.duration ${curTotal}s → ${targetTotal}s`);
  }

  if (flashChanged) {
    notes.push('otio: flash clip count/durations changed; review flash.words alignment manually');
  }

  const doc = { version: OVERRIDES_VERSION, items, ...(notes.length ? { notes } : {}) };

  // 5) fail-closed self-check: applyOverrides + normalizeSpec + validateSpec must pass.
  let verification;
  try {
    const applied = applyOverrides(specRaw, doc);
    if (applied.warnings.length) {
      const msg = applied.warnings.map((w) => `${w.path}: ${w.message}`).join('; ');
      if (items.length === 0) fail('E_SPEC', `--spec is not valid: ${msg}`);
      fail('E_OTIO_FORMAT', `generated patch could not be applied cleanly: ${msg}`);
    }
    const patchedRaw = applied.spec;
    const patched = normalizeSpec(patchedRaw);
    const issues = validateSpec(patched);
    const errors = issues.filter((i) => i.level === 'error');
    if (errors.length) {
      const msg = errors.map((e) => `[${e.code}] ${e.path}: ${e.message}`).join('; ');
      fail(items.length === 0 ? 'E_SPEC' : 'E_OTIO_FORMAT', `patch would produce an invalid spec: ${msg}`);
    }
    const fps = Number(patched.format?.fps) || 30;
    if (Math.abs(Number(patched.format?.duration) - targetTotal) > Math.max(1e-3, 0.5 / fps)) {
      fail('E_OTIO_FORMAT', `patch verification duration drift: got ${patched.format?.duration}s, expected ${targetTotal}s`);
    }
    verification = { spec: patched, issues, duration: patched.format.duration, rounds: patched.rounds.length };
  } catch (e) {
    if (e instanceof OtioError) throw e;
    fail('E_OTIO_FORMAT', `patch verification failed: ${e.message || e}`);
  }

  return { doc, verification, notes, target: { duration: targetTotal, rounds: targetRounds.length, clips: clips.length } };
}

/* ─────────────────────────────── CLI ─────────────────────────────── */

export function readOtioFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { throw new OtioError('E_OTIO_READ', `cannot read OTIO ${file}: ${e.message}`); }
  let data;
  try { data = JSON.parse(text); }
  catch (e) { throw new OtioError('E_OTIO_READ', `cannot parse OTIO JSON ${file}: ${e.message}`); }
  if (!isPlainObject(data)) throw new OtioError('E_OTIO_FORMAT', `OTIO ${file} must be a JSON object`);
  return data;
}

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
  console.log(`Usage: node scripts/import-otio.mjs <timeline.otio> [options]
  <timeline.otio>       OpenTimelineIO JSON (cvs edit --otio export or standard OTIO)
  --spec <spec.json>    compare against an existing CVS spec and emit override patch
                        suggestions ({version:1, items:[...]}); nothing is written
                        unless --out is given
  --out <file>          write the generated spec (no --spec) or patch (with --spec)
  --json                machine-readable JSON on stdout (human summary on stderr)
  --help                show this help

Without --out, JSON goes to stdout. Exit codes: 0 ok · 2 usage · 10 read/parse/format error.`);
}

function writeJson(file, value) {
  const abs = path.resolve(process.cwd(), String(file));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(value, null, 2) + '\n');
  return abs;
}

function main(argv) {
  const { args, unknown, positional } = parseArgv(argv, KNOWN, VALUE_FLAGS);
  if (unknown.length) rejectUnknown(PROG, unknown, KNOWN);
  if (args.help || positional.length === 0) {
    usage();
    return args.help ? 0 : 2;
  }
  if (positional.length > 1) {
    console.error(`[error] [E_USAGE] expected exactly one <timeline.otio> argument, got ${positional.length}`);
    return 2;
  }
  for (const k of ['out', 'spec']) {
    if (args[k] === true) {
      console.error(`[error] [E_USAGE] --${k} requires a value`);
      return 2;
    }
  }
  const otioPath = path.resolve(process.cwd(), String(positional[0]));
  let otio;
  try {
    otio = readOtioFile(otioPath);
  } catch (e) {
    console.error(`[error] [${e.code || 'E_OTIO_READ'}] ${e.message || e}`);
    return 10;
  }

  if (args.spec != null) {
    const specPath = path.resolve(process.cwd(), String(args.spec));
    let specRaw;
    try { specRaw = JSON.parse(fs.readFileSync(specPath, 'utf8')); }
    catch (e) {
      const code = e instanceof SyntaxError ? 'E_SPEC' : 'E_READ';
      console.error(`[error] [${code}] cannot read/parse spec ${specPath}: ${e.message}`);
      return 10;
    }
    let res;
    try {
      res = otioToPatch(specRaw, otio, { fileName: path.basename(otioPath) });
    } catch (e) {
      console.error(`[error] [${e.code || 'E_OTIO_FORMAT'}] ${e.message || e}`);
      return 10;
    }
    for (const n of res.notes) console.error(`[import-otio] note: ${n}`);
    let outAbs = null;
    if (args.out) {
      try { outAbs = writeJson(args.out, res.doc); }
      catch (e) { console.error(`[error] [E_READ] cannot write ${args.out}: ${e.message}`); return 10; }
    }
    console.error(`[import-otio] patch: ${res.doc.items.length} item(s) · ${path.basename(specPath)} → ${res.target.duration}s / ${res.target.rounds} rounds${outAbs ? ` · wrote ${outAbs}` : ' · dry-run (no --out)'}`);
    if (args.json || !args.out) process.stdout.write(JSON.stringify(res.doc, null, 2) + '\n');
    return 0;
  }

  let res;
  try {
    res = otioToSpec(otio, { fileName: path.basename(otioPath) });
  } catch (e) {
    console.error(`[error] [${e.code || 'E_OTIO_FORMAT'}] ${e.message || e}`);
    return 10;
  }
  for (const n of res.notes) console.error(`[import-otio] note: ${n}`);
  let outAbs = null;
  if (args.out) {
    try { outAbs = writeJson(args.out, res.spec); }
    catch (e) { console.error(`[error] [E_READ] cannot write ${args.out}: ${e.message}`); return 10; }
  }
  console.error(`[import-otio] spec: ${res.spec.format.duration}s · ${res.spec.rounds.length} rounds · ${res.segments} segments ← ${res.clips} clips${outAbs ? ` · wrote ${outAbs}` : ' · stdout'}`);
  if (args.json) {
    const summary = {
      ok: true,
      mode: 'spec',
      otio: otioPath,
      out: outAbs,
      duration: res.spec.format.duration,
      rounds: res.spec.rounds.length,
      clips: res.clips,
      segments: res.segments,
      notes: res.notes,
      warnings: res.issues.filter((i) => i.level === 'warn'),
      spec: res.spec,
    };
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } else if (!args.out) {
    process.stdout.write(JSON.stringify(res.spec, null, 2) + '\n');
  }
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
