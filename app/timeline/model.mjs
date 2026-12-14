/** Browser/Node timeline model. Only fields consumed by the current compiler are editable. */
import { specToRows, specTotals } from '../script/model.mjs';
import { TRANSITIONS, isTransition, isTransitionOff, normalizeTransition, shiftSegments } from '../../templates/transitions.mjs';

export const unsupportedEdits = Object.freeze([
  { type: 'setSegmentDuration', reason: '当前编译器只消费 structure 中的整类时长，没有逐段 duration 字段。' },
  { type: 'setSegmentTransition', reason: '当前编译器只消费全局 render.transition，没有逐段转场字段。' },
]);

const clone = (value) => JSON.parse(JSON.stringify(value));
const round3 = (value) => Math.round(Number(value) * 1000) / 1000;

function pageFor(spec, row) {
  if (row.role === 'opening') return spec.opening?.page || '';
  if (row.role === 'more') return spec.moreCard?.page || '';
  if (row.role === 'flash') return spec.flash?.page || '';
  if (row.role === 'ending') return spec.ending?.page || '';
  const round = spec.rounds?.[row.roundIndex];
  return row.role === 'card' ? round?.card?.page || '' : round?.style?.page || '';
}

/** Row ids intentionally match app/script/model.mjs and templates/plan.mjs. */
export function specToTimelineRows(spec) {
  return specToRows(spec).map((row) => ({
    ...row,
    page: pageFor(spec, row),
    transition: null,
    durationEditable: false,
    durationReason: unsupportedEdits[0].reason,
  }));
}

/** Effective master time ranges after the compiler's xfade overlap. */
export function timelineEffectiveRows(spec) {
  const rows = specToTimelineRows(spec);
  const transition = normalizeTransition(spec.render?.transition, spec.render?.transitionDuration);
  return shiftSegments(rows, specTotals(spec).fps, transition);
}

/** Cues are derived from the same shifted ranges used by concat, never hand-maintained. */
export function timelineCues(spec) {
  return timelineEffectiveRows(spec).map((row) => ({
    id: row.id,
    start: row.start,
    end: row.end,
    text: row.first && row.keyword ? `${row.first}${row.keyword}` : row.name,
  }));
}

function setDuration(spec, target, duration) {
  const fps = specTotals(spec).fps;
  const frames = Math.round(Number(duration) * fps);
  if (!Number.isFinite(duration) || !Number.isFinite(frames) || frames < 1) throw new Error('时长必须至少为一帧且为有限数字');
  const seconds = round3(frames / fps);
  const next = clone(spec);
  next.structure ||= {};
  if (target === 'opening') next.structure.opening = seconds;
  else if (target === 'round') next.structure.round = seconds;
  else if (target === 'card') next.structure.card = seconds;
  else if (target === 'more') next.structure.moreCard = seconds;
  else if (target === 'flash') {
    next.structure.flash ||= {};
    next.structure.flash.each = seconds;
  } else if (target === 'ending') next.structure.ending = seconds;
  else throw new Error(`未知时长类别：${target}`);
  if (Number(next.structure.card) >= Number(next.structure.round)) throw new Error('卡片时长必须小于每轮总时长');
  next.format ||= {};
  next.format.duration = specTotals(next).duration;
  return next;
}

/** Immutable spec patch. Throws readable errors instead of writing fields the compiler ignores. */
export function applyTimelineEdit(spec, edit) {
  if (!spec || typeof spec !== 'object') throw new TypeError('spec must be an object');
  if (!edit || typeof edit !== 'object') throw new TypeError('timeline edit is required');
  if (edit.type === 'setSegmentDuration' || edit.type === 'setSegmentTransition') {
    throw new Error(`暂不支持逐段时长/转场：${unsupportedEdits[0].reason} 请使用整类时长或全局转场。`);
  }
  let next;
  if (edit.type === 'setDuration') return setDuration(spec, edit.target, edit.duration);
  if (edit.type === 'setTransition') {
    if (!isTransitionOff(edit.transition) && !isTransition(edit.transition)) throw new Error(`未知转场：${edit.transition}`);
    const duration = edit.duration ?? spec.render?.transitionDuration;
    if (!isTransitionOff(edit.transition)) {
      if (duration != null && (!Number.isFinite(Number(duration)) || Number(duration) <= 0 || Number(duration) > 2)) throw new Error('转场时长必须在 (0, 2] 秒内');
      normalizeTransition(edit.transition, duration);
    }
    next = clone(spec);
    next.render ||= {};
    next.render.transition = isTransitionOff(edit.transition) ? 'none' : edit.transition;
    if (duration != null) next.render.transitionDuration = Number(duration);
    return next;
  }
  if (edit.type === 'moveRound' || edit.type === 'deleteRound') {
    next = clone(spec);
    const rounds = Array.isArray(next.rounds) ? next.rounds : [];
    const index = rounds.findIndex((round) => String(round.id) === String(edit.roundId));
    if (index < 0) throw new Error(`找不到轮次：${edit.roundId}`);
    if (edit.type === 'deleteRound') {
      if (rounds.length <= 1) throw new Error('至少保留一轮，不能删除最后一个轮次');
      rounds.splice(index, 1);
    } else {
      const to = Number(edit.toIndex);
      if (!Number.isInteger(to) || to < 0 || to >= rounds.length) throw new Error('目标顺序超出范围');
      rounds.splice(to, 0, rounds.splice(index, 1)[0]);
    }
    if (next.structure?.rounds != null) next.structure.rounds = rounds.length;
    if (next.structure?.styles != null) next.structure.styles = rounds.length;
    next.format ||= {};
    next.format.duration = specTotals(next).duration;
    return next;
  }
  throw new Error(`未知时间轴操作：${edit.type}`);
}

const rowSignature = (spec, row) => JSON.stringify({
  id: row.id, role: row.role, page: row.page, frames: row.frames,
  first: row.first, keyword: row.keyword, recipe: row.recipe, t0: row.t0, speed: row.speed,
  name: row.name,
  card: row.role === 'card' ? spec.rounds?.[row.roundIndex]?.card : null,
  style: row.role === 'scene' ? spec.rounds?.[row.roundIndex]?.style : null,
});

/**
 * Conservative dirty prediction, not a replacement for the compiler's manifest.
 * startFrame/frames/page/content/global transition are all segmentHash inputs.
 */
export function timelineDirtySegments(before, after) {
  const oldRows = specToTimelineRows(before);
  const newRows = specToTimelineRows(after);
  const oldById = new Map(oldRows.map((row) => [row.id, row]));
  const transitionChanged = JSON.stringify(normalizeTransition(before.render?.transition, before.render?.transitionDuration)) !==
    JSON.stringify(normalizeTransition(after.render?.transition, after.render?.transitionDuration));
  const dirty = [];
  const cached = [];
  for (const row of newRows) {
    const old = oldById.get(row.id);
    if (!old || transitionChanged || old.startFrame !== row.startFrame || rowSignature(before, old) !== rowSignature(after, row)) dirty.push(row.id);
    else cached.push(row.id);
  }
  return { dirty, cached, removed: oldRows.filter((row) => !newRows.some((next) => next.id === row.id)).map((row) => row.id), cacheHit: cached.length > 0 };
}

export function describeTimelineEdit(edit) {
  if (edit.type === 'setDuration') {
    const labels = { opening: '开场', round: '每轮', card: '卡片', more: '更多', flash: '闪卡', ending: '结尾' };
    return `调整${labels[edit.target] || edit.target}时长`;
  }
  if (edit.type === 'moveRound') return '调整轮次顺序';
  if (edit.type === 'deleteRound') return '删除轮次';
  if (edit.type === 'setTransition') return `设置全局转场：${TRANSITIONS[edit.transition]?.label || '硬切'}`;
  return '时间轴编辑';
}
