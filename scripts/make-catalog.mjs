#!/usr/bin/env node
/**
 * make-catalog.mjs — render 27 representative frames and write the freshness
 * truth consumed by scripts/test-catalog.mjs.
 *
 * Existing PNGs are skipped only when both their bytes and their complete
 * render-dependency hash still match the previous truth.  --force re-renders
 * every target.  A failed render never publishes a new truth file.
 * --truth-only --allow-source-changes refreshes source hashes without rendering
 * only after an external legacy-invariance check; PNG hashes must still match.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stylePageFor, styleQueryFor } from '../templates/style-pages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
const RENDERER = path.join(ROOT, 'templates/render-segment.mjs');
const DEST = path.join(ROOT, 'assets', 'catalog');
const HTML = path.join(ROOT, 'assets', 'catalog.html');
export const CATALOG_TRUTH_PATH = path.join(DEST, 'truth.json');
export const CATALOG_SAMPLE = Object.freeze({
  t: 0.8,
  width: 640,
  height: 360,
  duration: 3,
  format: 'png',
  rendererTimeoutMs: 90000,
  attempts: 3,
});
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const doctrine = JSON.parse(fs.readFileSync(path.join(ROOT, 'content/style-doctrine.json'), 'utf8'));
const styles = doctrine.styles || doctrine;
export const STYLE_IDS = Object.keys(styles).filter((id) => !id.startsWith('$'));

function resolveLocal(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const clean = specifier.split(/[?#]/)[0];
  const base = path.resolve(path.dirname(fromFile), clean);
  const candidates = [base, `${base}.mjs`, `${base}.js`, path.join(base, 'index.mjs'), path.join(base, 'index.js')];
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) || null;
}

function renderDependencyFiles(entry) {
  const found = new Set();
  const visit = (file) => {
    if (!file || found.has(file)) return;
    found.add(file);
    const text = fs.readFileSync(file, 'utf8');
    const specs = [];
    if (file.endsWith('.html')) {
      for (const match of text.matchAll(/(?:src|href)=["'](\.[^"']+\.(?:mjs|js))["']/g)) specs.push(match[1]);
    }
    for (const match of text.matchAll(/(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) specs.push(match[1]);
    for (const match of text.matchAll(/\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g)) specs.push(match[1]);
    for (const spec of specs) visit(resolveLocal(file, spec));
  };
  visit(entry);
  return found;
}

const SHARED_DEPENDENCY_FILES = Object.freeze([
  'templates/common.js',
  'templates/motion.js',
  'templates/effects.mjs',
  'templates/generative.mjs',
  'templates/transitions.mjs',
  'templates/themes.js',
  'templates/recipes/util.js',
  'templates/render-segment.mjs',
  'templates/style-pages.mjs',
  'shared/fonts.css',
  'shared/fonts/ma-shan-zheng-chinese-simplified-400-normal.woff2',
  'shared/fonts/ma-shan-zheng-latin-400-normal.woff2',
  'content/style-doctrine.json',
]);

function dependencyManifestForPages(pages) {
  const files = new Set(SHARED_DEPENDENCY_FILES.map((rel) => path.join(ROOT, rel)));
  for (const page of pages) files.add(path.join(ROOT, page));
  for (const file of [...files]) for (const dep of renderDependencyFiles(file)) files.add(dep);
  return Object.fromEntries([...files]
    .map((file) => [path.relative(ROOT, file).replace(/\\/g, '/'), sha256(fs.readFileSync(file))])
    .sort(([a], [b]) => a.localeCompare(b)));
}

/** Hash every file that can change any catalog frame. */
export function catalogDependencyManifest() {
  return dependencyManifestForPages(STYLE_IDS.map((id) => stylePageFor(id)));
}

function catalogSourceDependencies(id) {
  return dependencyManifestForPages([stylePageFor(id)]);
}

export function generatorSha256() {
  return sha256(fs.readFileSync(fileURLToPath(import.meta.url)));
}

export function computeCatalogSourceHash(id, { sample = CATALOG_SAMPLE, dependencies = catalogSourceDependencies(id) } = {}) {
  const style = styles[id] || {};
  const payload = {
    id,
    page: stylePageFor(id),
    query: styleQueryFor(id),
    theme: style?.themes?.[0] || 'coral-noir',
    title: id,
    subtitle: String(style?.essence || '').slice(0, 24),
    sample,
    dependencies,
  };
  return sha256(JSON.stringify(payload));
}

function readTruth() {
  try { return JSON.parse(fs.readFileSync(CATALOG_TRUTH_PATH, 'utf8')); }
  catch { return null; }
}

function writeTruth(truth) {
  const temp = `${CATALOG_TRUTH_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(temp, JSON.stringify(truth, null, 2) + '\n', 'utf8');
  fs.renameSync(temp, CATALOG_TRUTH_PATH);
}

function optimizePng(file) {
  const python = process.env.PYTHON || 'python';
  const script = `
from PIL import Image
import sys
path = sys.argv[1]
image = Image.open(path).convert('RGB')
image = image.quantize(colors=256, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.FLOYDSTEINBERG)
image.save(path, format='PNG', optimize=True, compress_level=9)
`;
  const r = spawnSync(python, ['-I', '-c', script, file], {
    encoding: 'utf8', timeout: 60000, windowsHide: true,
  });
  if (r.error || r.status !== 0) {
    throw new Error(`PNG optimization failed for ${file}: ${r.error?.message || r.stderr || r.stdout || `exit ${r.status}`}`);
  }
}

function buildTruth(generatedAt, { previous = null, targets = STYLE_IDS } = {}) {
  const dependencies = catalogDependencyManifest();
  const targetSet = new Set(targets);
  const previews = {};
  for (const id of STYLE_IDS) {
    const file = path.join(DEST, `${id}.png`);
    const bytes = fs.readFileSync(file);
    const sourceSha256 = computeCatalogSourceHash(id);
    if (!targetSet.has(id)) {
      const old = previous?.previews?.[id];
      const sourceDependencies = catalogSourceDependencies(id);
      const pageUnchanged = old && Object.entries(sourceDependencies)
        .every(([file, hash]) => previous?.dependencies?.[file] === hash);
      if (!old || !pageUnchanged || old.sha256 !== sha256(bytes)) {
        throw new Error(`cannot update partial truth: ${id} is stale; run a full --force render`);
      }
      previews[id] = { ...old, bytes: bytes.length, sourceSha256 };
      continue;
    }
    previews[id] = { sha256: sha256(bytes), bytes: bytes.length, sourceSha256 };
  }
  return {
    schema: 'cvs.catalog.truth/v2',
    generatedAt,
    generator: { file: 'scripts/make-catalog.mjs', sha256: generatorSha256() },
    sample: CATALOG_SAMPLE,
    dependencies,
    previews,
  };
}

function renderStill(id) {
  const page = stylePageFor(id);
  const q = styleQueryFor(id) || '';
  const url = `${page}?${q ? q + '&' : ''}theme=${encodeURIComponent(styles[id]?.themes?.[0] || 'coral-noir')}&title=${encodeURIComponent(id)}&sub=${encodeURIComponent(String(styles[id]?.essence || '').slice(0, 24))}`;
  const outdir = path.join(ROOT, 'out', 'catalog-tmp', id);
  fs.rmSync(outdir, { recursive: true, force: true });
  fs.mkdirSync(outdir, { recursive: true });
  for (let attempt = 1; attempt <= CATALOG_SAMPLE.attempts; attempt++) {
    const r = spawnSync(process.execPath, [RENDERER,
      '--page', url, '--still', String(CATALOG_SAMPLE.t), '--outdir', outdir, '--root', ROOT,
      '--width', String(CATALOG_SAMPLE.width), '--height', String(CATALOG_SAMPLE.height), '--duration', String(CATALOG_SAMPLE.duration),
      '--format', CATALOG_SAMPLE.format, '--timeout', String(CATALOG_SAMPLE.rendererTimeoutMs),
    ], { cwd: ROOT, encoding: 'utf8', timeout: 220000, windowsHide: true });
    const png = r.status === 0 && fs.readdirSync(outdir).find((f) => /^still-.*\.png$/.test(f));
    if (png) {
      fs.copyFileSync(path.join(outdir, png), path.join(DEST, `${id}.png`));
      fs.rmSync(outdir, { recursive: true, force: true });
      optimizePng(path.join(DEST, `${id}.png`));
      return { ok: true, bytes: fs.statSync(path.join(DEST, `${id}.png`)).size };
    }
    if (attempt === CATALOG_SAMPLE.attempts) return { ok: false, err: String((r.stderr || r.stdout || `exit ${r.status}`)).slice(-300) };
    spawnSync(process.execPath, ['-e', `setTimeout(()=>{},${4000 * attempt})`], { windowsHide: true });
  }
  return { ok: false, err: 'unreachable' };
}

function writeHtml(targets, results) {
  const cards = targets.map((id) => {
    const s = styles[id] || {};
    const esc = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const cmd = `cvs image --page "${stylePageFor(id)}?${styleQueryFor(id) || ''}" --out preview-${id}.png`;
    return `<figure class="card${results[id] ? (results[id].ok ? '' : ' missing') : (fs.existsSync(path.join(DEST, `${id}.png`)) ? '' : ' missing')}">
  <img loading="lazy" src="catalog/${encodeURIComponent(id)}.png" alt="${esc(id)} representative frame" width="${CATALOG_SAMPLE.width}" height="${CATALOG_SAMPLE.height}">
  <figcaption><b>${esc(id)}</b>
  <p>${esc(s.essence || '')}</p>
  <p class="dims">${esc(['colourLogic', 'typeRules', 'motionQuality', 'soundPalette'].map((k) => s[k] ? `${k}: ${String(s[k]).slice(0, 60)}` : '').filter(Boolean).join(' · '))}</p>
  <code>${esc(cmd)}</code></figcaption>
</figure>`;
  }).join('\n');
  fs.writeFileSync(HTML, `<!doctype html><meta charset="utf-8"><title>CVS style catalog (${targets.length})</title>
<style>body{font:14px/1.5 system-ui;background:#0e0e0d;color:#eee;margin:2rem auto;max-width:1200px;padding:0 1rem}
h1{font-size:1.3rem}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:1rem}
.card{background:#17161a;border:1px solid #2a2930;border-radius:8px;overflow:hidden;margin:0}
.card img{width:100%;display:block}.card figcaption{padding:.6rem .8rem}
.card.missing{opacity:.35}.dims{color:#9a96a6;font-size:.8rem}code{font-size:.75rem;color:#8fd0a8}</style>
<h1>CVS 画风目录 · ${targets.length} styles · 由 scripts/make-catalog.mjs 生成，参数复制即用</h1>
<div class="grid">\n${cards}\n</div>
`);
}

function main() {
  const args = process.argv.slice(2);
  const has = (flag) => args.includes(flag);
  const val = (key) => { const item = args.find((x) => x.startsWith(`--${key}=`)); return item && item.slice(key.length + 3); };
  fs.mkdirSync(DEST, { recursive: true });
  const only = val('only') ? val('only').split(',').map((s) => s.trim()) : null;
  const targets = only ? STYLE_IDS.filter((id) => only.includes(id)) : STYLE_IDS;
  const previous = readTruth();
  if (has('--truth-only')) {
    try {
      const allowSourceChanges = has('--allow-source-changes');
      for (const id of STYLE_IDS) {
        const file = path.join(DEST, `${id}.png`);
        const old = previous?.previews?.[id];
        if (!old || old.sha256 !== sha256(fs.readFileSync(file))) {
          throw new Error(`truth-only refresh refused: ${id} PNG bytes changed; render it first`);
        }
        if (!allowSourceChanges && old.sourceSha256 !== computeCatalogSourceHash(id)) {
          throw new Error(`truth-only refresh refused: ${id} source changed; render it or pass --allow-source-changes after legacy invariance verification`);
        }
      }
      writeTruth(buildTruth(new Date().toISOString(), { previous, targets: STYLE_IDS }));
      writeHtml(STYLE_IDS, {});
      console.log(`[catalog] truth ${path.relative(ROOT, CATALOG_TRUTH_PATH)} refreshed from verified PNGs (${STYLE_IDS.length} previews)`);
      return;
    } catch (error) {
      console.error(`[catalog] ${error.message || error}`);
      process.exitCode = 1;
      return;
    }
  }
  if (has('--optimize-existing')) {
    const tempDir = fs.mkdtempSync(path.join(DEST, '.optimize-'));
    try {
      for (const id of STYLE_IDS) {
        const file = path.join(DEST, `${id}.png`);
        const old = previous?.previews?.[id];
        if (!old || old.sourceSha256 !== computeCatalogSourceHash(id) || old.sha256 !== sha256(fs.readFileSync(file))) {
          throw new Error(`optimize-existing refused: ${id} is stale; render it first`);
        }
        const temp = path.join(tempDir, `${id}.png`);
        fs.copyFileSync(file, temp);
        optimizePng(temp);
      }
      for (const id of STYLE_IDS) fs.renameSync(path.join(tempDir, `${id}.png`), path.join(DEST, `${id}.png`));
      writeTruth(buildTruth(new Date().toISOString(), { previous, targets: STYLE_IDS }));
      writeHtml(STYLE_IDS, {});
      console.log(`[catalog] optimized ${STYLE_IDS.length} existing PNGs and refreshed truth`);
    } catch (error) {
      console.error(`[catalog] ${error.message || error}`);
      process.exitCode = 1;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    return;
  }
  const results = {};
  if (!has('--html-only')) {
    const force = has('--force');
    for (const id of targets) {
      const file = path.join(DEST, `${id}.png`);
      const sourceHash = computeCatalogSourceHash(id);
      const fresh = !force && fs.existsSync(file) && previous?.previews?.[id]?.sourceSha256 === sourceHash
        && previous?.previews?.[id]?.sha256 === sha256(fs.readFileSync(file));
      if (fresh) {
        results[id] = { ok: true, skipped: true };
        console.log(`[catalog] ${id} fresh, skip`);
        continue;
      }
      process.stdout.write(`[catalog] ${id} … `);
      const started = Date.now();
      results[id] = renderStill(id);
      console.log(results[id].ok ? `${((Date.now() - started) / 1000).toFixed(1)}s ${(results[id].bytes / 1024).toFixed(0)}KB` : `FAIL ${results[id].err}`);
    }
  } else {
    for (const id of targets) results[id] = { ok: fs.existsSync(path.join(DEST, `${id}.png`)), skipped: true };
  }

  const htmlTargets = only ? STYLE_IDS : targets;
  writeHtml(htmlTargets, results);
  console.log(`[catalog] wrote ${path.relative(ROOT, HTML)} (${htmlTargets.length} entries)`);
  const missing = targets.filter((id) => !results[id]?.ok);
  if (missing.length) {
    console.error(`[catalog] MISSING ${missing.length}: ${missing.join(', ')}`);
    process.exitCode = 1;
    return;
  }
  if (!has('--html-only')) {
    try {
      writeTruth(buildTruth(new Date().toISOString(), { previous, targets }));
      console.log(`[catalog] truth ${path.relative(ROOT, CATALOG_TRUTH_PATH)} (${STYLE_IDS.length} previews${only ? `, updated ${targets.length}` : ''})`);
    } catch (error) {
      console.error(`[catalog] ${error.message || error}`);
      process.exitCode = 1;
      return;
    }
  } else {
    console.log('[catalog] truth unchanged (html-only run)');
  }
  console.log(`[catalog] all ${targets.length} present`);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const canonical = (value) => {
    try { return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value); }
    catch { return path.resolve(value); }
  };
  const a = canonical(process.argv[1]);
  const b = canonical(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) main();
