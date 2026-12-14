#!/usr/bin/env node
/** Read-only package/font contract tests; never run prepack in the source tree. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fontSetIdentity } from './lib/font-identity.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const cssPath = path.join(ROOT, 'shared', 'fonts.css');
const lockPath = path.join(ROOT, 'shared', 'fonts.lock.json');
const sourceSnapshot = () => ({
  css: fs.statSync(cssPath).mtimeMs,
  lock: fs.statSync(lockPath).mtimeMs,
  cssHash: fs.readFileSync(cssPath),
  lockHash: fs.readFileSync(lockPath),
});
const before = sourceSnapshot();

assert.ok(Array.isArray(pkg.files) && pkg.files.length >= 10, 'package.json needs an explicit files whitelist');
for (const required of ['bin', 'scripts', 'templates', 'app', 'shared/fonts.css', 'shared/fonts', 'shared/fonts.lock.json', 'assets/demos', 'assets/audio', 'mcp', 'SKILL.md']) {
  assert.ok(pkg.files.includes(required), `files whitelist missing ${required}`);
}
for (const forbidden of ['.team', '.tower', '.zcode', 'out', 'node_modules', 'analysis']) {
  assert.ok(!pkg.files.includes(forbidden), `files whitelist must not include ${forbidden}`);
}
assert.equal(pkg.scripts.prepack, 'node scripts/build-fonts.mjs', 'prepack must build locked font bytes');

const themes = fs.readFileSync(path.join(ROOT, 'templates', 'themes.js'), 'utf8');
assert.match(themes, /Ma Shan Zheng/, 'theme still references Ma Shan Zheng');
const css = fs.readFileSync(cssPath, 'utf8');
const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
const identity = fontSetIdentity(ROOT);
assert.equal(identity.ok, true, `font lock must match actual bytes: ${JSON.stringify(identity)}`);

function fontFaceBlocks(family) {
  return [...css.matchAll(/@font-face\s*\{([\s\S]*?)\}/g)]
    .map((m) => m[1])
    .filter((body) => body.includes(`font-family: '${family}'`));
}
function rangeCovers(range, cp) {
  return String(range).split(',').some((part) => {
    const m = part.trim().match(/^U\+([0-9A-F]{4,6})(?:-([0-9A-F]{4,6}))?$/i);
    if (!m) return false;
    const lo = parseInt(m[1], 16), hi = m[2] ? parseInt(m[2], 16) : lo;
    return cp >= lo && cp <= hi;
  });
}

const maShan = fontFaceBlocks('Ma Shan Zheng');
assert.equal(maShan.length, 2, 'Ma Shan Zheng must expose Chinese and Latin subsets');
const chineseIndex = maShan.findIndex((body) => body.includes('ma-shan-zheng-chinese-simplified-400-normal.woff2'));
const latinIndex = maShan.findIndex((body) => body.includes('ma-shan-zheng-latin-400-normal.woff2'));
assert.ok(chineseIndex >= 0 && latinIndex > chineseIndex, 'Chinese subset must precede the Latin fallback');
for (const [index, name] of [[chineseIndex, 'Chinese'], [latinIndex, 'Latin']]) {
  const range = /unicode-range:\s*([^;]+);/.exec(maShan[index])?.[1];
  assert.ok(range, `Ma Shan Zheng ${name} subset needs unicode-range`);
}
const chineseRange = /unicode-range:\s*([^;]+);/.exec(maShan[chineseIndex])?.[1];
const latinRange = /unicode-range:\s*([^;]+);/.exec(maShan[latinIndex])?.[1];
assert.ok(rangeCovers(chineseRange, 0x4E2D), 'Chinese range must cover 中');
assert.ok(rangeCovers(latinRange, 0x0041), 'Latin range must cover A');
assert.ok(!rangeCovers(latinRange, 0x4E2D), 'Latin fallback must not claim Chinese glyphs');

const maShanFiles = lock.files.map((entry) => entry.name).filter((name) => name.startsWith('ma-shan-zheng-'));
assert.ok(maShanFiles.length >= 2, `Ma Shan Zheng subsets missing from lock: ${maShanFiles.join(',')}`);
for (const name of maShanFiles) {
  const file = path.join(ROOT, 'shared', 'fonts', name);
  assert.ok(fs.existsSync(file), `locked font missing: ${name}`);
  assert.equal(fs.statSync(file).size, lock.files.find((entry) => entry.name === name).bytes);
}
assert.ok(fs.existsSync(path.join(ROOT, 'shared', 'fonts', 'licenses', 'ma-shan-zheng.txt')), 'Ma Shan Zheng OFL license missing');

const uiDir = path.join(ROOT, 'shared', 'fonts', 'ui');
const uiFiles = [
  'inter-ui-400-normal.woff2',
  'inter-ui-600-normal.woff2',
  'jetbrains-mono-ui-400-normal.woff2',
  'noto-sans-sc-ui-400-normal.woff2',
  'noto-sans-sc-ui-600-normal.woff2',
];
for (const name of uiFiles) assert.ok(fs.existsSync(path.join(uiDir, name)), `UI font subset missing: ${name}`);
const uiChars = fs.readFileSync(path.join(uiDir, 'chars.txt'), 'utf8');
const uiExtraChars = fs.readFileSync(path.join(uiDir, 'ui-chars.txt'), 'utf8');
const uniqueChars = new Set([...uiChars].filter((char) => !/\s/.test(char)));
const appHan = new Set();
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\.(html|js|mjs|css)$/i.test(entry.name)) {
      for (const char of fs.readFileSync(file, 'utf8')) if (/\p{Script=Han}/u.test(char)) appHan.add(char);
    }
  }
}
walk(path.join(ROOT, 'app'));
for (const char of appHan) assert.ok(uniqueChars.has(char), `UI subset missing app Han character: ${char}`);
for (const char of uiExtraChars) if (!/\s/.test(char)) assert.ok(uniqueChars.has(char), `UI subset missing ui-chars.txt character: ${char}`);
const uiLock = lock.files.filter((entry) => entry.name.startsWith('ui/'));
assert.equal(uiLock.length, uiFiles.length, 'fonts.lock.json must include every UI subset');
for (const name of uiFiles) {
  const entry = uiLock.find((row) => row.name === `ui/${name}`);
  assert.ok(entry, `UI subset not locked: ${name}`);
  assert.equal(fs.statSync(path.join(uiDir, name)).size, entry.bytes);
}
for (const [family, weights] of [['CVS UI Sans', [400, 600]], ['CVS UI Mono', [400]], ['CVS UI CJK', [400, 600]]]) {
  const blocks = fontFaceBlocks(family);
  for (const weight of weights) {
    const block = blocks.find((body) => new RegExp(`font-weight:\\s*${weight};`).test(body));
    assert.ok(block, `${family} ${weight} @font-face missing`);
    assert.match(block, /unicode-range:\s*U\+/, `${family} ${weight} needs unicode-range`);
  }
}

function ignored(rel) {
  return spawnSync('git', ['check-ignore', '-q', rel], { cwd: ROOT, encoding: 'utf8' }).status === 0;
}
for (const rel of [
  'shared/fonts/ma-shan-zheng-chinese-simplified-400-normal.woff2',
  'shared/fonts/ma-shan-zheng-latin-400-normal.woff2',
  'shared/fonts/ma-shan-zheng-chars.txt',
  'shared/fonts/ui/noto-sans-sc-ui-600-normal.woff2',
  'shared/fonts/licenses/ma-shan-zheng.txt',
]) assert.equal(ignored(rel), false, `${rel} must be visible to git`);
assert.equal(ignored('shared/fonts/inter-inter-latin-400-normal.woff2'), true,
  'generated npm font bytes should remain ignored');

const after = sourceSnapshot();
assert.equal(after.css, before.css, 'test-package must not rewrite shared/fonts.css');
assert.equal(after.lock, before.lock, 'test-package must not rewrite shared/fonts.lock.json');
assert.deepEqual(after.cssHash, before.cssHash, 'test-package must not mutate shared/fonts.css');
assert.deepEqual(after.lockHash, before.lockHash, 'test-package must not mutate shared/fonts.lock.json');
console.log('✓ package: read-only font lock + precise unignore + Ma Shan Zheng ranges + complete UI subsets + no workspace noise');
console.log('1 passed, 0 failed');
