/**
 * copy-fix.mjs — 文案可读性收敛建议（不猜意思，只给可验证的短写/延长选项）。
 *
 * 判据与 qa-text.mjs 同源：CJK ≈4.5 字/秒，拉丁数字 ≈12 字符/秒，+0.25s 起落；
 * 最短停留 1.8s。超过段时长就给两条路：① 截短到能读完的前缀；② 把段延长到建议秒数。
 */
import { estSpeechSeconds } from '../qa-text.mjs';

const EPS = 1e-6;

function fitPrefix(text, seconds) {
  const chars = Array.from(String(text || ''));
  let lo = 0, hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estSpeechSeconds(chars.slice(0, mid).join('')) <= seconds + EPS) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join('');
}

function push(out, spec, path, text, duration, segId, kind) {
  const value = String(text || '').trim();
  if (!value) return;
  const required = Math.max(1.8, estSpeechSeconds(value));
  if (required <= Number(duration) + EPS) return;
  const shortened = fitPrefix(value, Number(duration));
  out.push({
    segId, kind, path,
    original: value,
    duration: Number(duration),
    requiredSeconds: Math.ceil(required * 100) / 100,
    suggestion: shortened,
    suggestionType: shortened && shortened !== value ? 'shorten' : 'extend',
    extendDurationTo: Math.ceil(required * 10) / 10,
    reason: `${value.length} 码点在 ${duration}s 内需 ${required.toFixed(2)}s（最短 1.8s）`,
  });
}

function pushCombined(out, path, first, second, duration, segId, kind, minChars = 0) {
  const a = String(first || '').trim();
  const b = String(second || '').trim();
  if (!a || !b) return;
  // 大字卡 2+2 码点是 demo 实测可读的组合；≤4 码点不报警（与 qa-text 的短词豁免一致）。
  if (Array.from(a + b).length <= minChars) return;
  const required = Math.max(1.8, estSpeechSeconds(a) + estSpeechSeconds(b));
  if (required <= Number(duration) + EPS) return;
  const remaining = Math.max(0, Number(duration) - estSpeechSeconds(a));
  const shortened = fitPrefix(b, remaining);
  out.push({
    segId, kind, path,
    original: b,
    duration: Number(duration),
    requiredSeconds: Math.ceil(required * 100) / 100,
    suggestion: shortened,
    suggestionType: shortened && shortened !== b ? 'shorten' : 'extend',
    extendDurationTo: Math.ceil(required * 10) / 10,
    reason: `同行合计「${a}${b}」在 ${duration}s 内需 ${required.toFixed(2)}s（最短 1.8s）`,
  });
}

/** 返回 [{segId,kind,path,original,duration,requiredSeconds,suggestion,suggestionType,extendDurationTo,reason}] */
export function analyzeCopy(spec) {
  const out = [];
  const st = spec.structure || {};
  const opening = Number(st.opening || 0);
  push(out, spec, ['meta', 'title'], spec.meta?.title, opening, '00-opening', 'opening-title');
  push(out, spec, ['meta', 'description'], spec.meta?.description, opening, '00-opening', 'opening-sub');
  (spec.rounds || []).forEach((r, i) => {
    const id = r.id || `r${String(i + 1).padStart(2, '0')}`;
    const cardDur = Number(st.card || 0);
    pushCombined(out, ['rounds', i, 'card', 'keyword'], r.card?.first, r.card?.keyword, cardDur, `${id}-card`, 'card-combined', 4);
    const styleDur = Math.max(0, Number(st.round || 0) - cardDur);
    push(out, spec, ['rounds', i, 'style', 'copy', 'title'], r.style?.copy?.title, styleDur, `${id}-style`, 'style-title');
    push(out, spec, ['rounds', i, 'style', 'copy', 'subtitle'], r.style?.copy?.subtitle, styleDur, `${id}-style`, 'style-subtitle');
    pushCombined(out, ['rounds', i, 'style', 'copy', 'subtitle'], r.style?.copy?.title, r.style?.copy?.subtitle, styleDur, `${id}-style`, 'style-combined');
  });
  const moreDur = Number(st.moreCard || 0);
  pushCombined(out, ['moreCard', 'keyword'], spec.moreCard?.first, spec.moreCard?.keyword, moreDur, '99-more', 'card-combined', 4);
  // 同一字段可能同时被“单词可读”和“整行可读”命中；只保留要求更严的一条，
  // 否则 --write 会把两个竞争建议依次写进同一字段，结果不可预测。
  const byPath = new Map();
  for (const item of out) {
    const key = JSON.stringify(item.path);
    const prev = byPath.get(key);
    if (!prev || item.requiredSeconds > prev.requiredSeconds) byPath.set(key, item);
  }
  return [...byPath.values()];
}

export function applySuggestions(raw, suggestions, mode = 'shorten') {
  const doc = structuredClone(raw);
  for (const s of suggestions) {
    if (mode === 'extend') {
      // 延长需要改 structure，影响整轮/整片，不做静默猜测；只报告建议。
      continue;
    }
    if (!s.suggestion || s.suggestion === s.original) continue;
    let cur = doc;
    for (let i = 0; i < s.path.length - 1; i++) {
      if (!cur || typeof cur !== 'object') { cur = null; break; }
      cur = cur[s.path[i]];
    }
    if (cur && typeof cur === 'object') cur[s.path[s.path.length - 1]] = s.suggestion;
  }
  return doc;
}
