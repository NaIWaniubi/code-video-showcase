const DEFAULT_STYLE = Object.freeze({
  font: 'Noto Sans CJK SC',
  fontSize: 54,
  primaryColor: '#FFFFFF',
  outlineColor: '#101216',
  backColor: '#000000',
  bold: false,
  italic: false,
  underline: false,
  strikeout: false,
  outline: 2,
  shadow: 0,
  spacing: 0,
  alignment: 2,
  marginL: 80,
  marginR: 80,
  marginV: 90,
  position: 'bottom-safe',
  safeArea: { top: 0.08, bottom: 0.12, left: 0.05, right: 0.05 },
  maxChars: 16,
  maxLines: 2,
  wordHighlight: true,
});

export function normalizeSubtitleStyle(style = {}) {
  const merged = { ...DEFAULT_STYLE, ...style, safeArea: { ...DEFAULT_STYLE.safeArea, ...(style.safeArea || {}) } };
  merged.font = String(merged.font || DEFAULT_STYLE.font);
  merged.fontSize = Math.max(8, Number(merged.fontSize) || DEFAULT_STYLE.fontSize);
  merged.outline = Math.max(0, Number(merged.outline) || 0);
  merged.shadow = Math.max(0, Number(merged.shadow) || 0);
  merged.maxChars = Math.max(4, Number(merged.maxChars) || DEFAULT_STYLE.maxChars);
  merged.maxLines = Math.min(4, Math.max(1, Number(merged.maxLines) || DEFAULT_STYLE.maxLines));
  merged.position = ['top-safe', 'center', 'bottom-safe'].includes(merged.position) ? merged.position : DEFAULT_STYLE.position;
  if (merged.position === 'top-safe') merged.alignment = 8;
  else if (merged.position === 'center') merged.alignment = 5;
  else merged.alignment = 2;
  for (const key of ['bold', 'italic', 'underline', 'strikeout', 'wordHighlight']) merged[key] = !!merged[key];
  return merged;
}

const isCjk = (ch) => /[\u3400-\u9fff\uf900-\ufaff]/u.test(ch);

/** Punctuation-first CJK wrapping; Latin/digit runs are never split mid-word. */
export function splitSubtitleText(text, { maxChars = 16, maxLines = 2 } = {}) {
  const source = String(text || '').replace(/\s+/g, ' ').trim();
  if (!source) return [];
  const clauses = source.match(/[^，。！？；、,.!?;]+[，。！？；、,.!?;]?\s*/g) || [source];
  const lines = [];
  for (const raw of clauses) {
    const clause = raw.trim();
    if (!clause) continue;
    if (/[A-Za-z0-9]/.test(clause) && !isCjk(clause[0] || '')) {
      const words = clause.split(/\s+/);
      let line = '';
      for (const word of words) {
        if (!line) line = word;
        else if (`${line} ${word}`.length <= maxChars + 4) line += ` ${word}`;
        else { lines.push(line); line = word; }
      }
      if (line) lines.push(line);
      continue;
    }
    const clauseLines = [];
    for (const ch of clause) {
      if (!clauseLines.length || [...clauseLines[clauseLines.length - 1]].length >= maxChars) clauseLines.push(ch);
      else clauseLines[clauseLines.length - 1] += ch;
    }
    lines.push(...clauseLines);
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

function roundMs(seconds) {
  return Math.max(0, Math.round(Number(seconds || 0) * 1000));
}
function srtTime(seconds) {
  const ms = roundMs(seconds);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}
function vttTime(seconds) { return srtTime(seconds).replace(',', '.'); }
function assTime(seconds) {
  const cs = Math.max(0, Math.round(Number(seconds || 0) * 100));
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${Math.floor(cs / 360000)}:${pad(Math.floor(cs / 6000) % 60)}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`;
}
function assColor(hex) {
  const value = String(hex || '#FFFFFF').replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value.padEnd(6, '0').slice(0, 6);
  return `&H00${full.slice(4, 6)}${full.slice(2, 4)}${full.slice(0, 2)}`.toUpperCase();
}
function assEscape(text) {
  return String(text || '').replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\r?\n/g, '\\N');
}

export function buildAssStyle(style = {}) {
  const s = normalizeSubtitleStyle(style);
  return `Style: Default,${s.font.replace(/[,\r\n]/g, ' ')},${s.fontSize},${assColor(s.primaryColor)},${assColor(s.outlineColor)},${assColor(s.backColor)},${assColor(s.backColor)},${s.bold ? -1 : 0},${s.italic ? -1 : 0},${s.underline ? -1 : 0},${s.strikeout ? -1 : 0},100,100,${s.spacing},0,${s.borderStyle ?? 1},${s.outline},${s.shadow},${s.alignment},${s.marginL},${s.marginR},${s.marginV},1`;
}

export function renderSrt(doc, style = {}) {
  const s = normalizeSubtitleStyle(style);
  const body = (doc.segments || []).map((segment, index) => {
    const text = splitSubtitleText(segment.text, s).join('\n');
    return `${index + 1}\r\n${srtTime(segment.start)} --> ${srtTime(segment.end)}\r\n${text}\r\n`;
  }).join('\r\n');
  return '\uFEFF' + body + ((doc.segments || []).length ? '\r\n' : '');
}

export function renderVtt(doc, style = {}) {
  return 'WEBVTT\n\n' + renderSrt(doc, style).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2');
}

export function renderAss(doc, style = {}) {
  const s = normalizeSubtitleStyle(style);
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `Title: CVS VO captions — ${s.font} ${s.fontSize}px`,
    'PlayResX: 1920',
    'PlayResY: 1080',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    `; V4 Style Metadata: Font,FontSize,Outline,Position,WordHighlight`,
    `; Default,${s.font},${s.fontSize},${s.outline},${s.position},${s.wordHighlight}`,
    `; Outline,${s.outline}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    buildAssStyle(s),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ].join('\n');
  const events = (doc.segments || []).map((segment) => {
    const words = Array.isArray(segment.words) ? segment.words : [];
    const source = String(segment.text || '');
    const display = splitSubtitleText(source, s).join(' ');
    let text = '';
    if (s.wordHighlight && words.length) {
      let cursor = 0;
      const parts = [];
      let matched = true;
      for (const word of words) {
        const token = String(word.w || '').trim();
        const index = token ? display.indexOf(token, cursor) : -1;
        if (index < 0) { matched = false; break; }
        parts.push(assEscape(display.slice(cursor, index)));
        const duration = Math.max(1, Math.round((Number(word.t1) - Number(word.t0)) * 100));
        parts.push(`{\\kf${duration}}${assEscape(display.slice(index, index + token.length))}`);
        cursor = index + token.length;
      }
      if (matched) parts.push(assEscape(display.slice(cursor)));
      text = matched ? parts.join('') : assEscape(display);
    } else {
      text = assEscape(display);
    }
    return `Comment: 0,${assTime(segment.start)},${assTime(segment.end)},Default,,0,0,0,,; Source transcript: ${assEscape(source)}\nDialogue: 0,${assTime(segment.start)},${assTime(segment.end)},Default,,0,0,0,,${text}`;
  });
  return header + '\n' + events.join('\n') + (events.length ? '\n' : '');
}
