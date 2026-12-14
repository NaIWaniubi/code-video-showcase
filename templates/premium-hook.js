/**
 * premium-hook.js — shared opt-in premium channel for real recipe pages.
 *
 * Legacy pages never import this module at runtime: the HTML injection is inside
 * PREMIUM_MOTION_START/END and dynamically imports only for ?profile=premium.
 */
import { isPremiumProfile, premiumConfigFromSearch } from './common.js';
import { applyPremiumPost, premiumPostPlan } from './effects.mjs';
import { premiumCarrier, PREMIUM_CARRIER_SPAN } from './generative.mjs';
import { resolveEase } from './motion.js';
import { PREMIUM_SEAM_DEFAULTS } from './transitions.mjs';

const own = (v, k) => Object.prototype.hasOwnProperty.call(v, k);
const finite = (v) => Number.isFinite(Number(v));
const plainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const safe = (v) => { try { return JSON.stringify(v); } catch { return String(v); } };

function issue(path, message) {
  return { code: 'E_PREMIUM_CONFIG', path, message, level: 'error' };
}

function checkKeys(value, allowed, path, issues) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issues.push(issue(`${path}.${key}`, `unknown premium field "${key}"`));
  }
}

function checkNumber(value, path, min, max, issues) {
  if (!finite(value) || Number(value) < min || Number(value) > max) {
    issues.push(issue(path, `must be a finite number in [${min},${max}], got ${safe(value)}`));
  }
}

function checkEase(value, path, issues) {
  try { resolveEase(value); }
  catch (e) { issues.push(issue(path, e.message)); }
}

function checkSpring(value, path, issues) {
  if (!plainObject(value)) { issues.push(issue(path, 'spring must be an object')); return; }
  checkKeys(value, ['duration', 'bounce', 'velocity', 'from', 'to'], path, issues);
  if (own(value, 'duration')) checkNumber(value.duration, `${path}.duration`, 0.001, 32, issues);
  if (own(value, 'bounce')) checkNumber(value.bounce, `${path}.bounce`, -1, 1, issues);
  if (own(value, 'velocity')) checkNumber(value.velocity, `${path}.velocity`, -1000, 1000, issues);
  if (own(value, 'from')) checkNumber(value.from, `${path}.from`, -1000000, 1000000, issues);
  if (own(value, 'to')) checkNumber(value.to, `${path}.to`, -1000000, 1000000, issues);
}

function checkValue(value, path, issues) {
  if (Array.isArray(value)) { value.forEach((v, i) => checkValue(v, `${path}[${i}]`, issues)); return; }
  if (plainObject(value)) {
    for (const [k, v] of Object.entries(value)) checkValue(v, `${path}.${k}`, issues);
    return;
  }
  if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'boolean' && value !== null) {
    issues.push(issue(path, 'track values must be finite scalars, arrays or plain objects'));
  }
}

function checkTrack(value, path, issues) {
  if (!Array.isArray(value) || value.length < 1) { issues.push(issue(path, 'track must be a non-empty keyframe array')); return; }
  value.forEach((point, i) => {
    const p = `${path}[${i}]`;
    if (Array.isArray(point)) {
      if (![2, 3].includes(point.length) || !finite(point[0]) || !own(point, 1)) {
        issues.push(issue(p, 'track tuple must be [t, value] or [t, value, ease]')); return;
      }
      if (point.length === 3) checkEase(point[2], `${p}[2]`, issues);
      checkValue(point[1], `${p}[1]`, issues);
      return;
    }
    if (!plainObject(point) || !own(point, 't') || !own(point, 'v') || !finite(point.t)) {
      issues.push(issue(p, 'track object must contain finite t and v')); return;
    }
    if (own(point, 'ease')) checkEase(point.ease, `${p}.ease`, issues);
    checkValue(point.v, `${p}.v`, issues);
  });
}

function checkScalarTrack(value, path, issues) {
  checkTrack(value, path, issues);
  if (!Array.isArray(value)) return;
  value.forEach((point, i) => {
    const v = Array.isArray(point) ? point[1] : point?.v;
    if (typeof v !== 'number' || !Number.isFinite(v)) issues.push(issue(`${path}[${i}]`, 'motion track value must be a finite number'));
  });
}

function checkMotion(value, path, issues) {
  if (!plainObject(value)) { issues.push(issue(path, 'must be an object')); return; }
  checkKeys(value, ['ease', 'spring', 'track', 'transition', 'transitionDur', 'transitionAmp', 'from', 'to', 'color'], path, issues);
  if (own(value, 'ease')) checkEase(value.ease, `${path}.ease`, issues);
  if (own(value, 'spring')) checkSpring(value.spring, `${path}.spring`, issues);
  if (own(value, 'track')) checkScalarTrack(value.track, `${path}.track`, issues);
  if (own(value, 'transition') && !['none', 'slam', 'whip', 'glitch', 'fade'].includes(value.transition)) {
    issues.push(issue(`${path}.transition`, 'must be one of none|slam|whip|glitch|fade'));
  }
  if (own(value, 'transitionDur')) checkNumber(value.transitionDur, `${path}.transitionDur`, 0.001, 32, issues);
  if (own(value, 'transitionAmp')) checkNumber(value.transitionAmp, `${path}.transitionAmp`, 0, 16, issues);
  if (own(value, 'from')) checkNumber(value.from, `${path}.from`, -1000000, 1000000, issues);
  if (own(value, 'to')) checkNumber(value.to, `${path}.to`, -1000000, 1000000, issues);
  if (own(value, 'color') && (typeof value.color !== 'string' || value.color.length > 64)) issues.push(issue(`${path}.color`, 'must be a CSS color string <=64 chars'));
}

/** Validate the opt-in params.premium object without throwing. */
export function validatePremiumConfig(config, path = 'params.premium') {
  const issues = [];
  if (config === undefined || config === null) return issues;
  if (!plainObject(config)) return [issue(path, 'premium config must be an object')];
  checkKeys(config, ['text', 'stagger', 'post', 'seam', 'carrier', 'card', 'exitStart', 'spring', 'track', 'transition', 'transitionDur', 'transitionAmp', 'color'], path, issues);

  if (own(config, 'text')) {
    const text = config.text, p = `${path}.text`;
    if (!plainObject(text)) issues.push(issue(p, 'text config must be an object'));
    else {
      checkKeys(text, ['unit', 'ease', 'tracking', 'scaleFrom', 'skewFrom', 'duration', 'spring', 'track', 'stagger'], p, issues);
      if (own(text, 'unit') && !['line', 'word', 'char'].includes(text.unit)) issues.push(issue(`${p}.unit`, 'must be line|word|char'));
      if (own(text, 'ease')) checkEase(text.ease, `${p}.ease`, issues);
      if (own(text, 'tracking')) {
        if (Array.isArray(text.tracking)) {
          if (text.tracking.length !== 2 || !text.tracking.every(finite)) issues.push(issue(`${p}.tracking`, 'must be a number or [from,to] finite pair'));
        } else checkNumber(text.tracking, `${p}.tracking`, -2, 2, issues);
      }
      if (own(text, 'scaleFrom')) checkNumber(text.scaleFrom, `${p}.scaleFrom`, 0, 4, issues);
      if (own(text, 'skewFrom')) checkNumber(text.skewFrom, `${p}.skewFrom`, -4, 4, issues);
      if (own(text, 'duration')) checkNumber(text.duration, `${p}.duration`, 0.001, 32, issues);
      if (own(text, 'spring')) checkSpring(text.spring, `${p}.spring`, issues);
      if (own(text, 'track')) checkScalarTrack(text.track, `${p}.track`, issues);
      if (own(text, 'stagger')) {
        const s = text.stagger, sp = `${p}.stagger`;
        if (!plainObject(s)) issues.push(issue(sp, 'stagger must be an object'));
        else {
          checkKeys(s, ['from', 'lagRatio', 'total', 'ease', 'grid', 'seed'], sp, issues);
          if (own(s, 'from') && !['start', 'center', 'edges', 'random'].includes(s.from)) issues.push(issue(`${sp}.from`, 'must be start|center|edges|random'));
          if (own(s, 'lagRatio')) checkNumber(s.lagRatio, `${sp}.lagRatio`, 0, 1, issues);
          if (own(s, 'total')) checkNumber(s.total, `${sp}.total`, 0.001, 1024, issues);
          if (own(s, 'ease')) checkEase(s.ease, `${sp}.ease`, issues);
          if (own(s, 'seed')) checkNumber(s.seed, `${sp}.seed`, -2147483648, 2147483647, issues);
          if (own(s, 'grid')) {
            const g = s.grid;
            if (Array.isArray(g)) {
              if (g.length !== 2 || !g.every((n) => Number.isInteger(Number(n)) && Number(n) > 0)) issues.push(issue(`${sp}.grid`, 'must be [rows,cols] positive integers'));
            } else if (!plainObject(g) || !Number.isInteger(Number(g.rows)) || Number(g.rows) <= 0 || !Number.isInteger(Number(g.cols)) || Number(g.cols) <= 0) {
              issues.push(issue(`${sp}.grid`, 'must be an object with positive integer rows/cols'));
            }
          }
        }
      }
    }
  }

  if (own(config, 'stagger')) {
    const s = config.stagger, p = `${path}.stagger`;
    if (!plainObject(s)) issues.push(issue(p, 'stagger must be an object'));
    else {
      checkKeys(s, ['from', 'lagRatio', 'total', 'ease', 'grid', 'seed'], p, issues);
      if (own(s, 'from') && !['start', 'center', 'edges', 'random'].includes(s.from)) issues.push(issue(`${p}.from`, 'must be start|center|edges|random'));
      if (own(s, 'lagRatio')) checkNumber(s.lagRatio, `${p}.lagRatio`, 0, 1, issues);
      if (own(s, 'total')) checkNumber(s.total, `${p}.total`, 0.001, 1024, issues);
      if (own(s, 'ease')) checkEase(s.ease, `${p}.ease`, issues);
      if (own(s, 'seed')) checkNumber(s.seed, `${p}.seed`, -2147483648, 2147483647, issues);
      if (own(s, 'grid')) {
        const g = s.grid;
        if (Array.isArray(g)) {
          if (g.length !== 2 || !g.every((n) => Number.isInteger(Number(n)) && Number(n) > 0)) issues.push(issue(`${p}.grid`, 'must be [rows,cols] positive integers'));
        } else if (!plainObject(g) || !Number.isInteger(Number(g.rows)) || Number(g.rows) <= 0 || !Number.isInteger(Number(g.cols)) || Number(g.cols) <= 0) {
          issues.push(issue(`${p}.grid`, 'must be an object with positive integer rows/cols'));
        }
      }
    }
  }

  if (own(config, 'post')) {
    const post = config.post, p = `${path}.post`;
    if (!plainObject(post)) issues.push(issue(p, 'post config must be an object'));
    else {
      checkKeys(post, ['W', 'H', 'bloom', 'chromatic', 'vignette', 'grain', 'grainTile', 'seed', 'radius'], p, issues);
      try { premiumPostPlan({ W: 1920, H: 1080, ...post }); }
      catch (e) { issues.push(issue(p, e.message)); }
    }
  }

  if (own(config, 'seam')) {
    const seam = config.seam, p = `${path}.seam`;
    if (!plainObject(seam)) issues.push(issue(p, 'seam must be an object'));
    else {
      checkKeys(seam, ['entry', 'exit'], p, issues);
      for (const side of ['entry', 'exit']) {
        if (!own(seam, side)) continue;
        const v = seam[side], vp = `${p}.${side}`;
        if (!plainObject(v)) { issues.push(issue(vp, 'seam side must be an object')); continue; }
        checkKeys(v, ['direction', 'speed', 'carrier'], vp, issues);
        if (own(v, 'direction') && !['left', 'right', 'up', 'down'].includes(v.direction)) issues.push(issue(`${vp}.direction`, 'must be left|right|up|down'));
        if (own(v, 'speed')) checkNumber(v.speed, `${vp}.speed`, 0.001, 32, issues);
        if (own(v, 'carrier') && (typeof v.carrier !== 'string' || !v.carrier.trim() || v.carrier.length > 64)) issues.push(issue(`${vp}.carrier`, 'must be a non-empty string <=64 chars'));
      }
    }
  }

  for (const key of ['carrier', 'card']) if (own(config, key)) checkMotion(config[key], `${path}.${key}`, issues);
  if (own(config, 'exitStart')) checkNumber(config.exitStart, `${path}.exitStart`, 0, 1, issues);
  if (own(config, 'spring')) checkSpring(config.spring, `${path}.spring`, issues);
  if (own(config, 'track')) checkTrack(config.track, `${path}.track`, issues);
  if (own(config, 'transition') && !['none', 'slam', 'whip', 'glitch', 'fade'].includes(config.transition)) issues.push(issue(`${path}.transition`, 'must be one of none|slam|whip|glitch|fade'));
  if (own(config, 'transitionDur')) checkNumber(config.transitionDur, `${path}.transitionDur`, 0.001, 32, issues);
  if (own(config, 'transitionAmp')) checkNumber(config.transitionAmp, `${path}.transitionAmp`, 0, 16, issues);
  if (own(config, 'color') && (typeof config.color !== 'string' || config.color.length > 64)) issues.push(issue(`${path}.color`, 'must be a CSS color string <=64 chars'));
  return issues;
}

function drawHookCarrier(ctx, canvas, state, config) {
  const color = config.carrier?.color || config.color || '#ffcf5c';
  const x = state.x * canvas.width, y = state.y * canvas.height;
  const len = canvas.width * 0.18;
  ctx.save();
  ctx.globalAlpha = 0.55;
  ctx.strokeStyle = color; ctx.fillStyle = color;
  ctx.lineWidth = Math.max(2, canvas.width * 0.0025);
  ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + (state.direction === 'left' ? len : -len), y); ctx.stroke();
  if (state.carrier === 'scene') {
    ctx.beginPath(); ctx.arc(x, y, Math.max(4, canvas.width * 0.006), 0, Math.PI * 2); ctx.stroke();
  } else {
    const s = Math.max(5, canvas.width * 0.005); ctx.fillRect(x - s / 2, y - s / 2, s, s);
  }
  ctx.restore();
}

/** Wrap a real recipe renderFrame only when profile=premium. Legacy is a no-op. */
export function installPremiumHook() {
  if (!isPremiumProfile()) return null;
  if (window.__premiumHookInstalled) return window.__premiumHook;
  const render = window.renderFrame;
  const canvas = document.querySelector('canvas');
  if (typeof render !== 'function' || !canvas) {
    const e = new Error('E_PREMIUM_HOOK: premium page must expose window.renderFrame and a canvas before installPremiumHook()');
    e.code = 'E_PREMIUM_HOOK'; throw e;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const e = new Error('E_PREMIUM_HOOK: premium page canvas must have a 2D context');
    e.code = 'E_PREMIUM_HOOK'; throw e;
  }
  const config = premiumConfigFromSearch();
  const hook = { config, canvas, ctx, profile: 'premium', span: PREMIUM_CARRIER_SPAN };
  window.__premiumHook = hook;
  window.__premiumHookInstalled = true;
  window.renderFrame = function premiumRenderFrame(u) {
    const result = render.call(this, u);
    const duration = Number(window.DURATION || window.__seg?.duration || 1);
    const state = premiumCarrier({
      t: u, duration, ease: config.carrier?.ease || 'linear',
      seam: config.seam?.entry || PREMIUM_SEAM_DEFAULTS.style.entry,
      spring: config.carrier?.spring || config.spring || null,
      track: config.carrier?.track || config.track || null,
      transition: config.carrier?.transition || config.transition || 'none',
      transitionDur: config.carrier?.transitionDur ?? config.transitionDur ?? 1,
      transitionAmp: config.carrier?.transitionAmp ?? config.transitionAmp ?? 1,
      from: config.carrier?.from, to: config.carrier?.to,
    });
    applyPremiumPost(ctx, canvas, { W: canvas.width, H: canvas.height, t: u, ...(config.post || {}) });
    drawHookCarrier(ctx, canvas, state, config);
    window.__premiumSeamState = { carrier: state, config, profile: 'premium' };
    return result;
  };
  return hook;
}
