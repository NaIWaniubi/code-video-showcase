/**
 * filters/index.mjs — deterministic, non-destructive colour and texture stack.
 * No Node APIs: the same module powers CLI/FFmpeg, Studio preview and render pages.
 */

export const FILTER_TYPES = Object.freeze([
  'exposure', 'contrast', 'saturation', 'temperature', 'tint', 'vignette',
  'grain', 'halation', 'chromatic', 'sharpen', 'fade', 'lut',
]);

const RANGES = Object.freeze({
  exposure: [-2, 2], contrast: [-1, 1], saturation: [-1, 2], temperature: [-1, 1],
  tint: [-1, 1], vignette: [0, 1], grain: [0, 1], halation: [0, 1],
  chromatic: [0, 1], sharpen: [0, 1], fade: [0, 1], lut: [0, 1],
});

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (v, fallback = 0) => Number.isFinite(Number(v)) ? Number(v) : fallback;
const round = (v, n = 4) => Number(v.toFixed(n));

export const FILTER_PRESETS = Object.freeze([
  { id: 'teal-orange', name: 'Teal & Orange', description: '电影感冷暖分离，肤色通透，阴影偏青。', stack: [
    { type: 'contrast', amount: 0.16 }, { type: 'saturation', amount: 0.12 },
    { type: 'temperature', amount: 0.16 }, { type: 'vignette', amount: 0.24 },
    { type: 'sharpen', amount: 0.18 },
  ] },
  { id: 'noir', name: 'Noir', description: '高反差黑白，深黑与硬高光。', stack: [
    { type: 'saturation', amount: -1 }, { type: 'contrast', amount: 0.42 },
    { type: 'exposure', amount: -0.08 }, { type: 'vignette', amount: 0.38 },
    { type: 'grain', amount: 0.16, seed: 7 },
  ] },
  { id: 'warm-film', name: 'Warm Film', description: '暖褐胶片、柔和对比与细腻颗粒。', stack: [
    { type: 'temperature', amount: 0.34 }, { type: 'contrast', amount: -0.08 },
    { type: 'saturation', amount: -0.08 }, { type: 'grain', amount: 0.2, seed: 11 },
    { type: 'vignette', amount: 0.18 }, { type: 'fade', amount: 0.08 },
  ] },
  { id: 'cool-cinematic', name: 'Cool Cinematic', description: '冷蓝阴影、克制高光，适合科技与品牌。', stack: [
    { type: 'temperature', amount: -0.28 }, { type: 'contrast', amount: 0.12 },
    { type: 'saturation', amount: 0.04 }, { type: 'sharpen', amount: 0.12 },
    { type: 'vignette', amount: 0.2 },
  ] },
  { id: 'vintage', name: 'Vintage 16mm', description: '褪色暖调、黑位抬升与明显胶片颗粒。', stack: [
    { type: 'temperature', amount: 0.22 }, { type: 'saturation', amount: -0.24 },
    { type: 'contrast', amount: -0.18 }, { type: 'fade', amount: 0.2 },
    { type: 'grain', amount: 0.32, seed: 19 }, { type: 'vignette', amount: 0.3 },
  ] },
  { id: 'cyberpunk', name: 'Cyberpunk', description: '洋红高光、青蓝阴影与色差边缘。', stack: [
    { type: 'contrast', amount: 0.24 }, { type: 'saturation', amount: 0.38 },
    { type: 'temperature', amount: -0.18 }, { type: 'tint', amount: 0.24 },
    { type: 'chromatic', amount: 0.28 }, { type: 'halation', amount: 0.22 },
  ] },
  { id: 'dreamy', name: 'Dreamy', description: '柔光、低对比与暖色光晕。', stack: [
    { type: 'contrast', amount: -0.2 }, { type: 'saturation', amount: 0.08 },
    { type: 'temperature', amount: 0.12 }, { type: 'halation', amount: 0.34 },
    { type: 'fade', amount: 0.1 },
  ] },
  { id: 'documentary', name: 'Documentary', description: '自然肤色、清晰细节与中性色温。', stack: [
    { type: 'contrast', amount: 0.08 }, { type: 'saturation', amount: -0.04 },
    { type: 'sharpen', amount: 0.24 }, { type: 'vignette', amount: 0.08 },
  ] },
  { id: 'vibrant', name: 'Vibrant', description: '高饱和、明亮锐利，适合社交与产品。', stack: [
    { type: 'saturation', amount: 0.42 }, { type: 'contrast', amount: 0.14 },
    { type: 'exposure', amount: 0.08 }, { type: 'sharpen', amount: 0.22 },
  ] },
  { id: 'monochrome', name: 'Monochrome', description: '纯净黑白与均衡灰阶。', stack: [
    { type: 'saturation', amount: -1 }, { type: 'contrast', amount: 0.12 },
    { type: 'sharpen', amount: 0.1 },
  ] },
  { id: 'sepia', name: 'Sepia', description: '经典棕褐调，柔和怀旧。', stack: [
    { type: 'temperature', amount: 0.48 }, { type: 'saturation', amount: -0.52 },
    { type: 'contrast', amount: -0.04 }, { type: 'fade', amount: 0.12 },
    { type: 'vignette', amount: 0.2 },
  ] },
  { id: 'matrix', name: 'Matrix Green', description: '数字绿单色、扫描感与冷黑位。', stack: [
    { type: 'saturation', amount: -0.86 }, { type: 'temperature', amount: -0.36 },
    { type: 'tint', amount: 0.52 }, { type: 'contrast', amount: 0.28 },
    { type: 'grain', amount: 0.12, seed: 23 },
  ] },
]);

for (const preset of FILTER_PRESETS) {
  preset.author ||= 'CVS';
  preset.sourceUrl ||= 'https://github.com/NaIWaniubi/cvs-verifiable-video';
  preset.license ||= 'MIT';
  preset.licenseUrl ||= 'https://github.com/NaIWaniubi/cvs-verifiable-video/blob/main/LICENSE';
  preset.allowRedistribution ??= true;
}

const PRESET_MAP = new Map(FILTER_PRESETS.map((p) => [p.id, p]));

export function getFilterPreset(id) {
  return PRESET_MAP.get(String(id || '')) || null;
}

export function normalizeFilterStack(input) {
  if (input == null || input === '') return [];
  if (typeof input === 'string') return normalizeFilterStack(getFilterPreset(input)?.stack || []);
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const type = String(raw.type || '');
    if (!FILTER_TYPES.includes(type)) continue;
    const [min, max] = RANGES[type];
    const item = { type, amount: round(clamp(num(raw.amount, type === 'saturation' ? 0 : 0.5), min, max)) };
    if (raw.seed != null) item.seed = Math.trunc(num(raw.seed, 1));
    if (raw.path != null) item.path = String(raw.path);
    for (const key of ['name', 'author', 'sourceUrl', 'license', 'licenseUrl', 'sha256']) {
      if (raw[key] != null && String(raw[key]).trim()) item[key] = String(raw[key]).trim();
    }
    if (raw.allowRedistribution != null) item.allowRedistribution = raw.allowRedistribution === true;
    out.push(item);
  }
  return out;
}

export function validateFilterStack(input) {
  const issues = [];
  if (input == null || input === '') return { ok: true, issues, stack: [] };
  if (typeof input === 'string') {
    if (!getFilterPreset(input)) issues.push({ code: 'E_FILTER_PRESET', message: `unknown filter preset: ${input}` });
    return { ok: issues.length === 0, issues, stack: normalizeFilterStack(input) };
  }
  if (!Array.isArray(input)) {
    issues.push({ code: 'E_FILTER_STACK', message: 'look.filters must be an array or preset id' });
    return { ok: false, issues, stack: [] };
  }
  input.forEach((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      issues.push({ code: 'E_FILTER_ENTRY', path: `look.filters[${i}]`, message: 'entry must be an object' });
      return;
    }
    if (!FILTER_TYPES.includes(raw.type)) {
      issues.push({ code: 'E_FILTER_TYPE', path: `look.filters[${i}].type`, message: `unknown filter type: ${raw.type}` });
      return;
    }
    const [min, max] = RANGES[raw.type];
    const amount = Number(raw.amount);
    if (!Number.isFinite(amount) || amount < min || amount > max) {
      issues.push({ code: 'E_FILTER_RANGE', path: `look.filters[${i}].amount`, message: `${raw.type}.amount must be in [${min}, ${max}]` });
    }
    if (raw.type === 'lut' && (typeof raw.path !== 'string' || !raw.path.trim())) {
      issues.push({ code: 'E_FILTER_LUT', path: `look.filters[${i}].path`, message: 'lut filter requires a .cube path' });
    } else if (raw.type === 'lut' && !/\.cube$/i.test(String(raw.path).split('?')[0].split('#')[0])) {
      issues.push({ code: 'E_FILTER_LUT', path: `look.filters[${i}].path`, message: 'lut filter path must end in .cube' });
    }
  });
  return { ok: issues.length === 0, issues, stack: normalizeFilterStack(input) };
}

function hash01(n, seed = 0) {
  let h = Math.imul((n | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(seed | 0, 0xc2b2ae35);
  h ^= h >>> 13; h = Math.imul(h, 0x27d4eb2f); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function noiseTile(seed, size = 128) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const img = g.createImageData(size, size);
  for (let i = 0; i < img.data.length; i += 4) {
    const p = (i / 4) | 0;
    const v = Math.floor(hash01(p, seed) * 255);
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c;
}

/** Apply a stack to an existing 2D canvas. Empty stack is a strict no-op. */
export function applyFilterStack(ctx, input, { width, height, time = 0 } = {}) {
  const stack = normalizeFilterStack(input);
  if (!stack.length) return false;
  if (typeof document === 'undefined') return false;
  const w = Math.max(1, Math.trunc(width || ctx.canvas?.width || 1));
  const h = Math.max(1, Math.trunc(height || ctx.canvas?.height || 1));
  const source = ctx.canvas;
  if (!source || typeof ctx.drawImage !== 'function') return false;

  for (const f of stack) {
    if (['exposure', 'contrast', 'saturation'].includes(f.type)) {
      const layer = document.createElement('canvas');
      layer.width = w; layer.height = h;
      const g = layer.getContext('2d');
      const brightness = f.type === 'exposure' ? 2 ** f.amount : 1;
      const contrast = f.type === 'contrast' ? 1 + f.amount : 1;
      const saturate = f.type === 'saturation' ? Math.max(0, 1 + f.amount) : 1;
      g.filter = `brightness(${brightness}) contrast(${contrast}) saturate(${saturate})`;
      g.drawImage(source, 0, 0, w, h);
      ctx.save();
      ctx.filter = 'none';
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(layer, 0, 0);
      ctx.restore();
    } else if (f.type === 'temperature' || f.type === 'tint') {
      ctx.save();
      ctx.globalCompositeOperation = 'soft-light';
      ctx.globalAlpha = Math.abs(f.amount) * 0.42;
      ctx.fillStyle = f.type === 'temperature'
        ? (f.amount >= 0 ? '#ff9a4d' : '#5aa7ff')
        : (f.amount >= 0 ? '#ff5fa2' : '#62ffb0');
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    } else if (f.type === 'vignette' && f.amount > 0) {
      ctx.save();
      const r = Math.hypot(w, h) * 0.56;
      const grad = ctx.createRadialGradient(w / 2, h / 2, r * 0.28, w / 2, h / 2, r);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(0.68, `rgba(0,0,0,${f.amount * 0.12})`);
      grad.addColorStop(1, `rgba(0,0,0,${f.amount * 0.72})`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    } else if (f.type === 'grain' && f.amount > 0) {
      ctx.save();
      const tile = noiseTile(f.seed || 1);
      const pattern = ctx.createPattern(tile, 'repeat');
      ctx.globalCompositeOperation = 'overlay';
      ctx.globalAlpha = f.amount * 0.22;
      ctx.fillStyle = pattern;
      ctx.translate((Math.floor(time * 24) * 17) % 128, (Math.floor(time * 24) * 29) % 128);
      ctx.fillRect(-128, -128, w + 256, h + 256);
      ctx.restore();
    } else if (f.type === 'halation' && f.amount > 0) {
      const layer = document.createElement('canvas');
      layer.width = w; layer.height = h;
      const g = layer.getContext('2d');
      g.filter = `blur(${Math.max(2, Math.round(Math.min(w, h) * 0.012))}px) brightness(1.25)`;
      g.drawImage(source, 0, 0, w, h);
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = f.amount * 0.24;
      ctx.drawImage(layer, 0, 0);
      ctx.restore();
    } else if (f.type === 'chromatic' && f.amount > 0) {
      const d = Math.max(1, Math.round(Math.min(w, h) * 0.0025 * f.amount));
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = f.amount * 0.32;
      ctx.drawImage(source, d, 0);
      ctx.drawImage(source, -d, 0);
      ctx.restore();
    } else if (f.type === 'sharpen' && f.amount > 0) {
      ctx.save();
      ctx.globalCompositeOperation = 'overlay';
      ctx.globalAlpha = f.amount * 0.12;
      ctx.filter = `contrast(${1 + f.amount * 0.35}) brightness(1.08)`;
      ctx.drawImage(source, 0, 0, w, h);
      ctx.restore();
    } else if (f.type === 'fade' && f.amount > 0) {
      ctx.save();
      ctx.globalAlpha = f.amount * 0.24;
      ctx.fillStyle = '#f4efe6';
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    } else if (f.type === 'lut' && f.amount > 0) {
      // Exact LUT colour transform is applied by FFmpeg. Canvas keeps a stable,
      // explicitly approximate preview so the Studio never shows a blank frame.
      ctx.save();
      ctx.globalCompositeOperation = 'soft-light';
      ctx.globalAlpha = f.amount * 0.16;
      ctx.fillStyle = '#d9b48f';
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
  }
  return true;
}

const ffNum = (v, n = 3) => Number(v).toFixed(n);
const ffPath = (p) => String(p || '').replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");

/** Equivalent FFmpeg filter graph for final encode. */
export function ffmpegFilterGraph(input, { duration = 1 } = {}) {
  const stack = normalizeFilterStack(input);
  if (!stack.length) return '';
  const parts = [];
  const totalDuration = Math.max(0.001, Number(duration) || 1);
  for (const f of stack) {
    switch (f.type) {
      case 'exposure': parts.push(`eq=brightness=${ffNum(f.amount * 0.18)}`); break;
      case 'contrast': parts.push(`eq=contrast=${ffNum(1 + f.amount)}`); break;
      case 'saturation': parts.push(`eq=saturation=${ffNum(Math.max(0, 1 + f.amount))}`); break;
      case 'temperature': parts.push(`colorbalance=rs=${ffNum(f.amount * 0.18)}:bs=${ffNum(-f.amount * 0.18)}`); break;
      case 'tint': parts.push(`colorbalance=gm=${ffNum(-f.amount * 0.12)}:bm=${ffNum(f.amount * 0.12)}`); break;
      case 'vignette': parts.push(`vignette=angle=PI/${ffNum(5 + (1 - f.amount) * 4, 2)}`); break;
      case 'grain': parts.push(`noise=alls=${Math.round(f.amount * 28)}:allf=t+u`); break;
      case 'halation': parts.push(`gblur=sigma=${ffNum(2 + f.amount * 10)},colorchannelmixer=rr=1.12:gg=1.02:bb=0.92,blend=all_mode=screen:all_opacity=${ffNum(f.amount * 0.22)}`); break;
      case 'chromatic': parts.push(`rgbashift=rh=${Math.round(f.amount * 5)}:bh=${-Math.round(f.amount * 5)}`); break;
      case 'sharpen': parts.push(`unsharp=5:5:${ffNum(f.amount * 1.4)}:5:5:0`); break;
      case 'fade': {
        const d = Math.max(0.001, f.amount * 0.35);
        parts.push(`fade=t=in:st=0:d=${ffNum(d)},fade=t=out:st=${ffNum(Math.max(0, totalDuration - d))}:d=${ffNum(d)}`);
        break;
      }
      case 'lut': parts.push(`lut3d=file='${ffPath(f.path)}':interp=tetrahedral`); break;
      default: break;
    }
  }
  return parts.join(',');
}

export function filterStackIdentity(input) {
  return JSON.stringify(normalizeFilterStack(input).map((f) => {
    const pixel = { type: f.type, amount: f.amount };
    if (f.seed != null) pixel.seed = f.seed;
    if (f.path != null) pixel.path = f.path;
    return pixel;
  }));
}
