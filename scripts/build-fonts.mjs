#!/usr/bin/env node
// build-fonts.mjs — build a self-contained, locked OFL font bundle.
//
// The npm-derived bundle is generated into a staging directory first.  Any
// missing source font, stylesheet, license, UI character input, or subset tool
// fails closed before the existing shared/fonts.css + shared/fonts.lock.json +
// shared/fonts/ tree is replaced.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeFontLock } from './lib/font-identity.mjs';

const DEFAULT_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const FONT_RE = /\.(woff2?|ttf|otf)$/i;

function linkOrCopy(source, destination) {
  try { fs.linkSync(source, destination); }
  catch { fs.copyFileSync(source, destination); }
}

const LATIN_RANGE = 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';
const CJK_RANGE = 'U+2E80-2EFF,U+3000-303F,U+3400-4DBF,U+4E00-9FFF,U+F900-FAFF,U+FF00-FFEF';
const MA_SHAN_CHINESE_RANGE = CJK_RANGE;
const MA_SHAN_LATIN_RANGE = LATIN_RANGE;

export const FAMILY_WEIGHTS = Object.freeze({
  'noto-sans-sc': Object.freeze(['400', '500', '600', '700', '900']),
  'noto-serif-sc': Object.freeze(['400', '500', '600', '700', '900']),
  'zcool-kuaile': Object.freeze(['400']),
  'jetbrains-mono': Object.freeze(['400', '500', '600', '700']),
  inter: Object.freeze(['400', '500', '600', '700', '900']),
  'playfair-display': Object.freeze(['400', '500', '600', '700', '900']),
  orbitron: Object.freeze(['400', '500', '600', '700', '900']),
});

export const UI_FACES = Object.freeze([
  { pkg: 'inter', source: 'inter-latin-400-normal.woff2', out: 'inter-ui-400-normal.woff2', family: 'CVS UI Sans', weight: 400, unicodeRange: LATIN_RANGE },
  { pkg: 'inter', source: 'inter-latin-600-normal.woff2', out: 'inter-ui-600-normal.woff2', family: 'CVS UI Sans', weight: 600, unicodeRange: LATIN_RANGE },
  { pkg: 'jetbrains-mono', source: 'jetbrains-mono-latin-400-normal.woff2', out: 'jetbrains-mono-ui-400-normal.woff2', family: 'CVS UI Mono', weight: 400, unicodeRange: LATIN_RANGE },
  { pkg: 'noto-sans-sc', source: 'noto-sans-sc-chinese-simplified-400-normal.woff2', out: 'noto-sans-sc-ui-400-normal.woff2', family: 'CVS UI CJK', weight: 400, unicodeRange: CJK_RANGE, subset: true },
  { pkg: 'noto-sans-sc', source: 'noto-sans-sc-chinese-simplified-600-normal.woff2', out: 'noto-sans-sc-ui-600-normal.woff2', family: 'CVS UI CJK', weight: 600, unicodeRange: CJK_RANGE, subset: true },
]);

const VENDORED_FACES = Object.freeze([
  { family: 'Ma Shan Zheng', file: 'ma-shan-zheng-chinese-simplified-400-normal.woff2', unicodeRange: MA_SHAN_CHINESE_RANGE },
  { family: 'Ma Shan Zheng', file: 'ma-shan-zheng-latin-400-normal.woff2', unicodeRange: MA_SHAN_LATIN_RANGE },
]);
const VENDORED_EXTRA_FILES = Object.freeze(['ma-shan-zheng-chars.txt']);

function readLock(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'shared', 'fonts.lock.json'), 'utf8')); }
  catch { return null; }
}

function licenseFile(dir) {
  if (!fs.existsSync(dir)) return null;
  return fs.readdirSync(dir).find((name) => /^(LICENSE|OFL)(\.txt)?$/i.test(name)) || null;
}

function cssFontSources(css) {
  const sources = [];
  for (const match of String(css).matchAll(/@font-face\s*\{([\s\S]*?)\}/g)) {
    const woff2 = /url\(([^)]+\.woff2)\)/.exec(match[1])?.[1];
    if (woff2) sources.push(woff2.replace(/^\.\//, ''));
  }
  return sources;
}

/** Return every missing npm/vendored input.  Empty means safe to build. */
export function preflightNpmFonts(root = DEFAULT_ROOT) {
  const issues = [];
  const sourceRoot = path.join(root, 'node_modules', '@fontsource');
  for (const [pkg, weights] of Object.entries(FAMILY_WEIGHTS)) {
    const dir = path.join(sourceRoot, pkg);
    if (!fs.existsSync(dir)) {
      issues.push(`missing package: ${pkg}`);
      continue;
    }
    if (!licenseFile(dir)) issues.push(`missing license: ${pkg}/LICENSE`);
    for (const weight of weights) {
      const cssPath = path.join(dir, `${weight}.css`);
      if (!fs.existsSync(cssPath)) {
        issues.push(`missing CSS: ${pkg}/${weight}.css`);
        continue;
      }
      const sources = cssFontSources(fs.readFileSync(cssPath, 'utf8'));
      if (!sources.length) issues.push(`no font sources in CSS: ${pkg}/${weight}.css`);
      for (const rel of sources) {
        const file = path.join(dir, rel);
        if (!fs.existsSync(file) || fs.statSync(file).size === 0) issues.push(`missing font: ${pkg}/${rel}`);
      }
    }
  }
  for (const face of UI_FACES) {
    const file = path.join(sourceRoot, face.pkg, 'files', face.source);
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) issues.push(`missing UI font: ${face.pkg}/files/${face.source}`);
  }
  const fontDir = path.join(root, 'shared', 'fonts');
  for (const face of VENDORED_FACES) {
    const file = path.join(fontDir, face.file);
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) issues.push(`missing vendored font: ${face.file}`);
  }
  for (const name of VENDORED_EXTRA_FILES) {
    if (!fs.existsSync(path.join(fontDir, name))) issues.push(`missing vendored metadata: ${name}`);
  }
  if (!fs.existsSync(path.join(fontDir, 'licenses', 'ma-shan-zheng.txt'))) {
    issues.push('missing vendored license: shared/fonts/licenses/ma-shan-zheng.txt');
  }
  if (!fs.existsSync(path.join(fontDir, 'ui', 'ui-chars.txt'))) {
    issues.push('missing UI character input: shared/fonts/ui/ui-chars.txt');
  }
  return issues;
}

function collectUiCharacters(root) {
  const fontDir = path.join(root, 'shared', 'fonts');
  const chars = new Set();
  const addText = (text) => {
    for (const char of String(text || '')) if (!/\s/.test(char)) chars.add(char);
  };
  const oldChars = path.join(fontDir, 'ui', 'chars.txt');
  if (fs.existsSync(oldChars)) addText(fs.readFileSync(oldChars, 'utf8'));
  addText(fs.readFileSync(path.join(fontDir, 'ui', 'ui-chars.txt'), 'utf8'));
  const appDir = path.join(root, 'app');
  if (fs.existsSync(appDir)) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (/\.(html|js|mjs|css)$/i.test(entry.name)) {
          for (const char of fs.readFileSync(file, 'utf8')) if (/\p{Script=Han}/u.test(char)) chars.add(char);
        }
      }
    };
    walk(appDir);
  }
  return [...chars].sort((a, b) => a.codePointAt(0) - b.codePointAt(0)).join('') + '\n';
}

function uiSourceIdentity(root, charsText) {
  const sourceRoot = path.join(root, 'node_modules', '@fontsource');
  const sources = UI_FACES.map((face) => {
    const file = path.join(sourceRoot, face.pkg, 'files', face.source);
    return { file: `${face.pkg}/${face.source}`, sha256: sha256(fs.readFileSync(file)) };
  });
  const charsSha256 = sha256(charsText);
  return { charsSha256, sourceSha256: sha256(JSON.stringify({ chars: charsSha256, sources })) };
}

function normalizeNotoMetadata(file, weight, env) {
  const python = env.PYTHON || 'python';
  const script = `
from fontTools.ttLib import TTFont
import sys
path = sys.argv[1]
weight = int(sys.argv[2])
font = TTFont(path)
family = 'Noto Sans SC'
subfamily = 'Regular' if weight == 400 else 'SemiBold'
values = {1: family, 2: 'Regular', 4: family + ' ' + subfamily, 6: 'NotoSansSC-' + subfamily, 16: family, 17: subfamily}
for record in font['name'].names:
    if record.nameID in values:
        record.string = values[record.nameID].encode(record.getEncoding())
font.save(path)
`;
  const r = spawnSync(python, ['-I', '-c', script, file, String(weight)], {
    encoding: 'utf8', timeout: 60000, windowsHide: true, env,
  });
  if (r.error || r.status !== 0) {
    throw new Error(`Noto UI metadata normalization failed for ${path}: ${r.error?.message || r.stderr || r.stdout || `exit ${r.status}`}`);
  }
}

function refreshUiFonts(root, stageRoot, previousLock, env) {
  const sourceRoot = path.join(root, 'node_modules', '@fontsource');
  const currentUi = path.join(root, 'shared', 'fonts', 'ui');
  const stageUi = path.join(stageRoot, 'shared', 'fonts', 'ui');
  fs.mkdirSync(stageUi, { recursive: true });
  const charsText = collectUiCharacters(root);
  fs.writeFileSync(path.join(stageUi, 'chars.txt'), charsText, 'utf8');
  fs.copyFileSync(path.join(currentUi, 'ui-chars.txt'), path.join(stageUi, 'ui-chars.txt'));
  const identity = uiSourceIdentity(root, charsText);
  const force = env.CVS_REFRESH_UI_FONTS === '1';
  const changed = !previousLock || previousLock.uiCharsSha256 !== identity.charsSha256 || previousLock.uiSourceSha256 !== identity.sourceSha256;
  for (const face of UI_FACES) {
    const src = path.join(sourceRoot, face.pkg, 'files', face.source);
    const dst = path.join(stageUi, face.out);
    if (!face.subset) {
      fs.copyFileSync(src, dst);
      continue;
    }
    const reusable = path.join(currentUi, face.out);
    if (!force && !changed && fs.existsSync(reusable) && fs.statSync(reusable).size > 0) {
      fs.copyFileSync(reusable, dst);
      continue;
    }
    const python = env.PYTHON || 'python';
    const r = spawnSync(python, [
      '-I', '-m', 'fontTools.subset', src,
      `--text-file=${path.join(stageUi, 'chars.txt')}`,
      '--flavor=woff2',
      `--output-file=${dst}`,
      '--layout-features=*',
      '--no-hinting',
    ], { encoding: 'utf8', timeout: 120000, windowsHide: true, env });
    if (r.error || r.status !== 0) {
      throw new Error(`UI subset failed for ${face.out}: ${r.error?.message || r.stderr || r.stdout || `exit ${r.status}`}`);
    }
    normalizeNotoMetadata(dst, face.weight, env);
  }
  for (const face of UI_FACES) {
    const dst = path.join(stageUi, face.out);
    if (!fs.existsSync(dst) || fs.statSync(dst).size === 0) throw new Error(`missing UI subset output ${dst}`);
  }
  return identity;
}

function writeLockWithUi(stageRoot, baseLock, identity) {
  const stageFont = path.join(stageRoot, 'shared', 'fonts');
  const stageUi = path.join(stageFont, 'ui');
  const uiFiles = fs.readdirSync(stageUi).filter((name) => FONT_RE.test(name)).sort();
  const rows = [...baseLock.files.map((row) => row.name), ...uiFiles.map((name) => `ui/${name}`)].sort();
  const hashedRows = rows.map((name) => {
    const bytes = fs.readFileSync(path.join(stageFont, name));
    return { name, bytes: bytes.length, sha256: sha256(bytes) };
  });
  const lock = {
    ...baseLock,
    count: hashedRows.length,
    totalBytes: hashedRows.reduce((sum, row) => sum + row.bytes, 0),
    setSha256: sha256(hashedRows.map((row) => `${row.name}\t${row.bytes}\t${row.sha256}`).join('\n')),
    files: hashedRows.map(({ name, bytes }) => ({ name, bytes })),
    uiCharsSha256: identity.charsSha256,
    uiSourceSha256: identity.sourceSha256,
  };
  fs.writeFileSync(path.join(stageRoot, 'shared', 'fonts.lock.json'), JSON.stringify(lock) + '\n', 'utf8');
  return lock;
}

function fontFaceBlock({ family, weight = 400, file, unicodeRange }) {
  return `@font-face{font-family: '${family}';font-weight:${weight};font-display:swap;src:url(./fonts/${file}) format('woff2');unicode-range:${unicodeRange};}`;
}

function commitBundle(root, stageRoot) {
  const shared = path.join(root, 'shared');
  const stageShared = path.join(stageRoot, 'shared');
  const backup = fs.mkdtempSync(path.join(shared, '.fonts-backup-'));
  const names = ['fonts', 'fonts.css', 'fonts.lock.json'];
  const movedOld = [];
  const movedNew = [];
  let committed = false;
  try {
    for (const name of names) {
      const current = path.join(shared, name);
      if (fs.existsSync(current)) {
        fs.renameSync(current, path.join(backup, name));
        movedOld.push(name);
      }
    }
    for (const name of names) {
      fs.renameSync(path.join(stageShared, name), path.join(shared, name));
      movedNew.push(name);
    }
    committed = true;
  } catch (error) {
    for (const name of movedNew.reverse()) fs.rmSync(path.join(shared, name), { recursive: true, force: true });
    for (const name of movedOld.reverse()) fs.renameSync(path.join(backup, name), path.join(shared, name));
    throw error;
  } finally {
    if (committed) fs.rmSync(backup, { recursive: true, force: true });
  }
}

/** Build transactionally.  Throws on any missing input or failed subset. */
export function buildFonts({ root = DEFAULT_ROOT, env = process.env } = {}) {
  const issues = preflightNpmFonts(root);
  if (issues.length) throw new Error(`font preflight failed:\n- ${issues.join('\n- ')}`);

  const previousLock = readLock(root);
  const stageRoot = fs.mkdtempSync(path.join(root, 'shared', '.fonts-stage-'));
  try {
    const sourceRoot = path.join(root, 'node_modules', '@fontsource');
    const stageFont = path.join(stageRoot, 'shared', 'fonts');
    fs.mkdirSync(stageFont, { recursive: true });
    const uiIdentity = refreshUiFonts(root, stageRoot, previousLock, env);
    const out = [
      '/* generated by scripts/build-fonts.mjs — do not edit by hand */',
      '/* OFL fonts vendored locally from @fontsource; woff2 only. */',
      '',
    ];
    let blocks = 0;
    let copied = 0;
    let bytes = 0;

    for (const [pkg, weights] of Object.entries(FAMILY_WEIGHTS)) {
      for (const weight of weights) {
        const css = fs.readFileSync(path.join(sourceRoot, pkg, `${weight}.css`), 'utf8');
        for (const match of css.matchAll(/@font-face\s*\{([\s\S]*?)\}/g)) {
          const body = match[1];
          const family = /font-family:\s*'([^']+)'/.exec(body)?.[1];
          const cssWeight = /font-weight:\s*([^;]+);/.exec(body)?.[1]?.trim() || weight;
          const style = /font-style:\s*([^;]+);/.exec(body)?.[1]?.trim() || 'normal';
          const range = /unicode-range:\s*([^;]+);/.exec(body)?.[1]?.trim();
          const woff2 = /url\(([^)]+\.woff2)\)/.exec(body)?.[1];
          if (!family || !woff2) throw new Error(`invalid @font-face in ${pkg}/${weight}.css`);
          const rel = woff2.replace(/^\.\//, '');
          const src = path.join(sourceRoot, pkg, rel);
          const flat = `${pkg}-${path.basename(rel)}`;
          linkOrCopy(src, path.join(stageFont, flat));
          copied++;
          bytes += fs.statSync(src).size;
          out.push(fontFaceBlock({ family, weight: cssWeight, file: flat, unicodeRange: range || LATIN_RANGE }));
          blocks++;
        }
      }
    }

    for (const face of VENDORED_FACES) {
      const src = path.join(root, 'shared', 'fonts', face.file);
      fs.copyFileSync(src, path.join(stageFont, face.file));
      copied++;
      bytes += fs.statSync(src).size;
      out.push(fontFaceBlock({ family: face.family, file: face.file, unicodeRange: face.unicodeRange }));
      blocks++;
    }
    for (const name of VENDORED_EXTRA_FILES) {
      fs.copyFileSync(path.join(root, 'shared', 'fonts', name), path.join(stageFont, name));
    }

    for (const face of UI_FACES) {
      out.push(fontFaceBlock({ family: face.family, weight: face.weight, file: `ui/${face.out}`, unicodeRange: face.unicodeRange }));
      blocks++;
    }

    const licenseDir = path.join(stageFont, 'licenses');
    fs.mkdirSync(licenseDir, { recursive: true });
    let licenses = 0;
    for (const pkg of Object.keys(FAMILY_WEIGHTS)) {
      const dir = path.join(sourceRoot, pkg);
      const hit = licenseFile(dir);
      if (!hit) throw new Error(`missing license for ${pkg}`);
      fs.copyFileSync(path.join(dir, hit), path.join(licenseDir, `${pkg}.txt`));
      licenses++;
    }
    fs.copyFileSync(path.join(root, 'shared', 'fonts', 'licenses', 'ma-shan-zheng.txt'), path.join(licenseDir, 'ma-shan-zheng.txt'));
    licenses++;
    out.push('/* License texts: shared/fonts/licenses/<family>.txt (OFL 1.1) */', '');
    fs.writeFileSync(path.join(stageRoot, 'shared', 'fonts.css'), out.join('\n'), 'utf8');

    const baseLock = writeFontLock(stageRoot);
    const lock = writeLockWithUi(stageRoot, baseLock, uiIdentity);
    for (const match of out.join('\n').matchAll(/src:\s*url\(\.\/fonts\/([^)]+)\)/g)) {
      if (!fs.existsSync(path.join(stageFont, match[1]))) throw new Error(`generated CSS references missing font ${match[1]}`);
    }
    commitBundle(root, stageRoot);
    const uiBytes = UI_FACES.reduce((sum, face) => sum + fs.statSync(path.join(root, 'shared', 'fonts', 'ui', face.out)).size, 0);
    return {
      blocks,
      copied,
      bytes,
      removed: 'replaced transactionally',
      licenses,
      uiBytes,
      uiCharsSha256: lock.uiCharsSha256,
      count: lock.count,
      setSha256: lock.setSha256,
    };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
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

if (isMain) {
  try {
    const result = buildFonts();
    console.log(`[lic]   ${result.licenses}/${Object.keys(FAMILY_WEIGHTS).length + 1} OFL license texts available in shared/fonts/licenses/`);
    console.log(`[done] shared/fonts.css  ${result.blocks} @font-face blocks  ${result.copied} woff2 refreshed  ${result.removed}  ${(result.bytes / 1024 / 1024).toFixed(1)} MB`);
    console.log(`[ui]   ${UI_FACES.length} subsets in shared/fonts/ui (${(result.uiBytes / 1024).toFixed(1)} KB), chars ${result.uiCharsSha256.slice(0, 12)}`);
    console.log(`[lock] ${result.count} files, set ${result.setSha256.slice(0, 12)}`);
  } catch (error) {
    console.error(`[build-fonts] ${error.message || error}`);
    process.exitCode = 1;
  }
}
