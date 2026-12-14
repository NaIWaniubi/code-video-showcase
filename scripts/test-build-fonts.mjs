#!/usr/bin/env node
/** Fail-closed and transactional regressions for scripts/build-fonts.mjs. */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAMILY_WEIGHTS, UI_FACES, buildFonts, preflightNpmFonts } from './build-fonts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (error) { failed++; console.error(`✗ ${name}\n  ${error.stack || error}`); process.exitCode = 1; }
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fakeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-build-fonts-'));
  for (const [pkg, weights] of Object.entries(FAMILY_WEIGHTS)) {
    const dir = path.join(root, 'node_modules', '@fontsource', pkg);
    write(path.join(dir, 'LICENSE'), `OFL fixture for ${pkg}\n`);
    for (const weight of weights) {
      const font = `${pkg}-fixture-${weight}-normal.woff2`;
      write(path.join(dir, 'files', font), `font:${pkg}:${weight}`);
      write(path.join(dir, `${weight}.css`), `@font-face {\n  font-family: '${pkg}';\n  font-style: normal;\n  font-weight: ${weight};\n  src: url(./files/${font}) format('woff2');\n  unicode-range: U+0000-00FF;\n}\n`);
    }
  }
  const fontDir = path.join(root, 'shared', 'fonts');
  write(path.join(fontDir, 'ma-shan-zheng-chinese-simplified-400-normal.woff2'), 'ma-shan-cn');
  write(path.join(fontDir, 'ma-shan-zheng-latin-400-normal.woff2'), 'ma-shan-latin');
  write(path.join(fontDir, 'licenses', 'ma-shan-zheng.txt'), 'OFL fixture for Ma Shan Zheng\n');
  write(path.join(fontDir, 'ma-shan-zheng-chars.txt'), 'A中\n');
  write(path.join(fontDir, 'old-generated.woff2'), 'old-font-sentinel');
  write(path.join(root, 'shared', 'fonts.css'), 'old-css-sentinel\n');
  write(path.join(root, 'shared', 'fonts.lock.json'), 'old-lock-sentinel\n');
  write(path.join(root, 'app', 'index.html'), '<p>中文字</p>');

  const uiDir = path.join(fontDir, 'ui');
  const chars = 'A中字文\n';
  write(path.join(uiDir, 'chars.txt'), chars);
  write(path.join(uiDir, 'ui-chars.txt'), 'A\n');
  const sources = UI_FACES.map((face) => {
    const file = path.join(root, 'node_modules', '@fontsource', face.pkg, 'files', face.source);
    write(file, `ui:${face.pkg}:${face.source}`);
    write(path.join(uiDir, face.out), `old:${face.out}`);
    return { file: `${face.pkg}/${face.source}`, sha256: sha256(fs.readFileSync(file)) };
  });
  const sourceSha256 = sha256(JSON.stringify({ chars: sha256(chars), sources }));
  write(path.join(root, 'shared', 'fonts.lock.json'), JSON.stringify({ uiCharsSha256: sha256(chars), uiSourceSha256: sourceSha256 }));
  return root;
}

test('preflight reports missing npm CSS, font bytes, and licenses', () => {
  const root = fakeRoot();
  try {
    fs.rmSync(path.join(root, 'node_modules', '@fontsource', 'inter', 'LICENSE'));
    fs.rmSync(path.join(root, 'node_modules', '@fontsource', 'inter', 'files', 'inter-fixture-400-normal.woff2'));
    fs.rmSync(path.join(root, 'node_modules', '@fontsource', 'orbitron', '400.css'));
    const issues = preflightNpmFonts(root);
    assert.ok(issues.some((issue) => /inter.*LICENSE|license.*inter/i.test(issue)), JSON.stringify(issues));
    assert.ok(issues.some((issue) => /inter-fixture-400-normal\.woff2/.test(issue)), JSON.stringify(issues));
    assert.ok(issues.some((issue) => /orbitron.*400\.css/.test(issue)), JSON.stringify(issues));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build-fonts fails before touching the old bundle when an npm license is missing', () => {
  const root = fakeRoot();
  try {
    fs.rmSync(path.join(root, 'node_modules', '@fontsource', 'inter', 'LICENSE'));
    const lockBefore = fs.readFileSync(path.join(root, 'shared', 'fonts.lock.json'), 'utf8');
    const cssBefore = fs.readFileSync(path.join(root, 'shared', 'fonts.css'), 'utf8');
    assert.throws(() => buildFonts({ root, env: { ...process.env, CVS_REFRESH_UI_FONTS: '0' } }), /license/i);
    assert.equal(fs.readFileSync(path.join(root, 'shared', 'fonts.lock.json'), 'utf8'), lockBefore);
    assert.equal(fs.readFileSync(path.join(root, 'shared', 'fonts.css'), 'utf8'), cssBefore);
    assert.equal(fs.readFileSync(path.join(root, 'shared', 'fonts', 'old-generated.woff2'), 'utf8'), 'old-font-sentinel');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build-fonts commits a complete staged bundle and only then removes stale fonts', () => {
  const root = fakeRoot();
  try {
    buildFonts({ root, env: { ...process.env, CVS_REFRESH_UI_FONTS: '0' } });
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'shared', 'fonts.lock.json'), 'utf8'));
    assert.ok(lock.count > 0);
    assert.equal(fs.existsSync(path.join(root, 'shared', 'fonts', 'old-generated.woff2')), false);
    const css = fs.readFileSync(path.join(root, 'shared', 'fonts.css'), 'utf8');
    assert.match(css, /font-family: 'Ma Shan Zheng'/);
    assert.match(css, /font-family: 'CVS UI CJK'/);
    assert.equal(fs.existsSync(path.join(root, 'shared', 'fonts', 'ui', 'noto-sans-sc-ui-600-normal.woff2')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
