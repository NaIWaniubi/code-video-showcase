/**
 * Optional in-frame VO captions. Pure functions of (cues, t, style); no DOM,
 * network, clock, randomness, CSS animation or frame callbacks.
 * Default is disabled so existing templates remain pixel-identical.
 */
export function normalizeCaptionLayer(options = {}) {
  const nested = options.style && typeof options.style === 'object' ? options.style : {};
  const merged = { ...options, ...nested };
  const number = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  };
  const safe = {
    top: number(merged.safeArea?.top, 0.08, 0, 0.45),
    bottom: number(merged.safeArea?.bottom, 0.12, 0, 0.45),
    left: number(merged.safeArea?.left, 0.05, 0, 0.45),
    right: number(merged.safeArea?.right, 0.05, 0, 0.45),
  };
  return {
    enabled: options.enabled === true,
    position: ['top-safe', 'center', 'bottom-safe'].includes(merged.position) ? merged.position : 'bottom-safe',
    safeArea: safe,
    style: {
      font: String(merged.font || 'Noto Sans CJK SC'),
      fontSize: number(merged.fontSize, 48, 8, 200),
      color: String(merged.color || '#FFFFFF'),
      activeColor: String(merged.activeColor || '#FFCF5C'),
      outlineColor: String(merged.outlineColor || '#101216'),
      background: String(merged.background || 'rgba(12,15,20,0.78)'),
      borderColor: String(merged.borderColor || 'rgba(255,255,255,0.22)'),
      padding: number(merged.padding, 18, 0, 80),
      radius: number(merged.radius, 14, 0, 80),
      maxChars: Math.round(number(merged.maxChars, 16, 4, 80)),
      maxLines: Math.round(number(merged.maxLines, 2, 1, 4)),
      wordHighlight: merged.wordHighlight !== false,
    },
  };
}

export function captionStateAt(cues, t) {
  const time = Number(t);
  if (!Number.isFinite(time)) return null;
  for (const cue of cues || []) {
    const start = Number(cue.start ?? cue.t0);
    const end = Number(cue.end ?? cue.t1);
    if (time < start || time >= end) continue;
    const words = Array.isArray(cue.words) ? cue.words : [];
    let wordIndex = -1;
    for (let i = 0; i < words.length; i++) {
      const w0 = Number(words[i].t0 ?? words[i].start);
      const w1 = Number(words[i].t1 ?? words[i].end);
      if (time >= w0 && time < w1) { wordIndex = i; break; }
    }
    if (wordIndex < 0 && words.length) {
      for (let i = 0; i < words.length; i++) {
        if (Number(words[i].t0 ?? words[i].start) > time) { wordIndex = Math.max(0, i - 1); break; }
      }
      if (wordIndex < 0) wordIndex = words.length - 1;
    }
    return { cue, wordIndex, word: wordIndex >= 0 ? words[wordIndex] : null, progress: Math.max(0, Math.min(1, (time - start) / Math.max(0.001, end - start))) };
  }
  return null;
}

function wrapText(text, maxChars, maxLines) {
  const source = String(text || '').trim();
  if (!source) return [];
  if (/[A-Za-z0-9]/.test(source) && !/[\u3400-\u9fff\uf900-\ufaff]/u.test(source)) {
    const words = source.split(/\s+/);
    const lines = [];
    let line = '';
    for (const word of words) {
      if (!line) line = word;
      else if (`${line} ${word}`.length <= maxChars) line += ` ${word}`;
      else { lines.push(line); line = word; }
    }
    if (line) lines.push(line);
    if (lines.length <= maxLines) return lines;
    const kept = lines.slice(0, maxLines);
    const remaining = lines.slice(maxLines).join(' ');
    if (remaining) {
      const budget = Math.max(1, maxChars - 1);
      kept[kept.length - 1] = [...kept[kept.length - 1]].slice(0, budget).join('') + '…';
    }
    return kept;
  }
  const lines = [];
  for (const ch of source) {
    if (!lines.length || [...lines[lines.length - 1]].length >= maxChars) lines.push(ch);
    else lines[lines.length - 1] += ch;
  }
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const remaining = lines.slice(maxLines).join('');
  if (remaining) {
    const budget = Math.max(1, maxChars - 1);
    kept[kept.length - 1] = [...kept[kept.length - 1]].slice(0, budget).join('') + '…';
  }
  return kept;
}

export function layoutCaptionCue(cue, { width, height, options = {} } = {}) {
  const opts = normalizeCaptionLayer(options);
  const w = Number(width) || 1920;
  const h = Number(height) || 1080;
  const style = opts.style;
  const lines = wrapText(cue.text, style.maxChars, style.maxLines);
  const lineHeight = style.fontSize * 1.28;
  const textWidth = Math.max(style.fontSize, ...lines.map((line) => [...line].length * style.fontSize * 0.62));
  const boxWidth = Math.min(w * (1 - opts.safeArea.left - opts.safeArea.right), textWidth + style.padding * 2);
  const boxHeight = lines.length * lineHeight + style.padding * 2;
  const x = w * (opts.safeArea.left + (1 - opts.safeArea.left - opts.safeArea.right) / 2) - boxWidth / 2;
  let y;
  if (opts.position === 'top-safe') y = h * opts.safeArea.top;
  else if (opts.position === 'center') y = (h - boxHeight) / 2;
  else y = h * (1 - opts.safeArea.bottom) - boxHeight;
  return { x, y, width: boxWidth, height: boxHeight, lines, lineHeight, options: opts };
}

function roundedRect(ctx, x, y, width, height, radius) {
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, width, height, radius);
  else ctx.rect(x, y, width, height);
}

export function drawSubtitleLayer(ctx, cues, t, options = {}) {
  const opts = normalizeCaptionLayer(options);
  if (!opts.enabled) return [];
  const state = captionStateAt(cues, t);
  if (!state) return [];
  const canvas = ctx.canvas || { width: 1920, height: 1080 };
  const layout = layoutCaptionCue(state.cue, { width: canvas.width, height: canvas.height, options: opts });
  const style = layout.options.style;
  const records = [];
  ctx.save();
  ctx.globalAlpha = 0.96;
  ctx.fillStyle = style.background;
  ctx.strokeStyle = style.borderColor;
  ctx.lineWidth = 1;
  roundedRect(ctx, layout.x, layout.y, layout.width, layout.height, style.radius);
  ctx.fill();
  ctx.stroke();
  ctx.save();
  ctx.beginPath();
  ctx.rect(layout.x + 1, layout.y + 1, Math.max(0, layout.width - 2), Math.max(0, layout.height - 2));
  ctx.clip();
  ctx.font = `600 ${style.fontSize}px "${style.font}"`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  const words = Array.isArray(state.cue.words) && state.cue.words.length ? state.cue.words : [{ w: state.cue.text, t0: state.cue.start, t1: state.cue.end }];
  let globalIndex = 0;
  for (let lineIndex = 0; lineIndex < layout.lines.length; lineIndex++) {
    const line = layout.lines[lineIndex];
    const totalWidth = ctx.measureText(line).width;
    let cursor = layout.x + (layout.width - totalWidth) / 2;
    const baseline = layout.y + style.padding + layout.lineHeight * (lineIndex + 0.5);
    for (const ch of line) {
      const chWidth = ctx.measureText(ch).width;
      let wordIndex = -1;
      let consumed = 0;
      for (let i = 0; i < words.length; i++) {
        consumed += [...String(words[i].w)].length;
        if (globalIndex < consumed) { wordIndex = i; break; }
      }
      globalIndex++;
      const active = style.wordHighlight && wordIndex === state.wordIndex;
      ctx.fillStyle = active ? style.activeColor : style.color;
      ctx.strokeStyle = style.outlineColor;
      ctx.lineWidth = Math.max(2, style.fontSize * 0.06);
      ctx.strokeText(ch, cursor + chWidth / 2, baseline);
      ctx.fillText(ch, cursor + chWidth / 2, baseline);
      records.push({ text: ch, wordIndex, x: cursor, y: baseline, width: chWidth, active });
      cursor += chWidth;
    }
  }
  ctx.restore();
  ctx.restore();
  return records;
}
