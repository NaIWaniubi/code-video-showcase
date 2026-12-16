#!/usr/bin/env node
/** Catalog freshness and real npm tarball regressions (integration layer). */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CATALOG_SAMPLE,
  CATALOG_TRUTH_PATH,
  catalogDependencyManifest,
  computeCatalogSourceHash,
  generatorSha256,
} from './make-catalog.mjs';
import { fontSetIdentity } from './lib/font-identity.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
// Windows 本地通常只有 python；Linux/macOS 用 python3，和 workflow 的
// `python3 -m pip` 安装解释器保持一致（也仍可被 PYTHON 覆盖）。
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
let passed = 0, failed = 0;
const test = (n, fn) => { try { fn(); passed++; console.log('✓ ' + n); } catch (e) { failed++; console.error('✗ ' + n + '\n  ' + (e.message || e)); process.exitCode = 1; } };

const doctrine = JSON.parse(fs.readFileSync(path.join(ROOT, 'content/style-doctrine.json'), 'utf8'));
const styleIds = Object.keys(doctrine.styles).filter((k) => !k.startsWith('$'));
const PREVIEW_MAX_AGE_DAYS = 180;
const PREVIEW_TRUTH = JSON.parse(fs.readFileSync(CATALOG_TRUTH_PATH, 'utf8'));
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function formatSpawnFailure(label, result) {
  const tail = (value) => String(value || '').trim().split(/\r?\n/).slice(-12).join('\n');
  return [
    `${label} failed`,
    `status=${result.status}`,
    `signal=${result.signal}`,
    `error=${result.error ? `${result.error.code || ''}: ${result.error.message || result.error}` : 'none'}`,
    `stdout:\n${tail(result.stdout) || '(empty)'}`,
    `stderr:\n${tail(result.stderr) || '(empty)'}`,
  ].join('\n');
}

// fontTools probe 以 `python -I`（隔离模式：忽略 PYTHONPATH/cwd，且隐含 -s 忽略
// user site）运行，防项目内同名模块劫持。若 pip 把 fonttools 装进用户级
// site-packages（CI runner 无系统目录写权限时 pip 的默认行为，或本地
// `pip install --user`），-I 会看不见它。这里只显式信任两个由环境声明的目录：
// CVS_FONTTOOLS_PATH（workflow 用 `pip --target` 装出的目录）与当前解释器的
// user site；两者都没有 fontTools 时仍以 ModuleNotFoundError 硬失败，不放宽断言。
const FONTTOOLS_BOOTSTRAP = [
  'import os, sys, site',
  'try:',
  '    _user_site = site.getusersitepackages()',
  'except Exception:',
  '    _user_site = None',
  'if _user_site and os.path.isdir(_user_site) and _user_site not in sys.path:',
  '    sys.path.insert(0, _user_site)',
  "_target = os.environ.get('CVS_FONTTOOLS_PATH', '').strip()",
  'if _target and os.path.isdir(_target) and _target not in sys.path:',
  '    sys.path.insert(0, _target)',
].join('\n');

function runFontToolsProbe(label, script, fontPath) {
  const r = spawnSync(PYTHON, ['-I', '-c', `${FONTTOOLS_BOOTSTRAP}\n${script}`, fontPath], {
    encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.error, undefined, formatSpawnFailure(label, r));
  assert.equal(r.status, 0, formatSpawnFailure(label, r));
  return JSON.parse(String(r.stdout).trim().split(/\r?\n/).at(-1));
}

function parsePackJson(output) {
  const text = String(output || '');
  const start = text.search(/^\[\s*$/m);
  const end = text.lastIndexOf(']');
  assert.ok(start >= 0 && end > start, `npm pack JSON array not found:\n${text.slice(-2000)}`);
  return JSON.parse(text.slice(start, end + 1));
}

function runOk(label, command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...options });
  assert.equal(r.error, undefined, formatSpawnFailure(label, r));
  assert.equal(r.status, 0, formatSpawnFailure(label, r));
  return r;
}

function tarEntries(tarball) {
  const r = runOk('tar list', 'tar', ['--force-local', '-tf', tarball.replace(/\\/g, '/')]);
  return String(r.stdout).split(/\r?\n/).filter(Boolean);
}

function assertSafeTarEntries(entries) {
  assert.ok(entries.length > 0, 'tarball is empty');
  for (const entry of entries) {
    assert.ok(entry.startsWith('package/'), `tarball entry escapes package root: ${entry}`);
    const rel = entry.slice('package/'.length);
    assert.ok(!path.posix.isAbsolute(rel), `absolute tarball path: ${entry}`);
    assert.ok(!rel.includes('\\'), `backslash tarball path: ${entry}`);
    assert.ok(!rel.split('/').includes('..'), `parent traversal tarball path: ${entry}`);
  }
}

function extractTar(tarball, destination) {
  fs.mkdirSync(destination, { recursive: true });
  runOk('tar extract', 'tar', ['--force-local', '-xzf', tarball.replace(/\\/g, '/'), '-C', destination.replace(/\\/g, '/')]);
  return path.join(destination, 'package');
}

function makeTempRoot(prefix) {
  try { return fs.mkdtempSync(path.join(path.dirname(ROOT), `.${prefix}-`)); }
  catch { return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)); }
}

function npmCliPath() {
  return process.env.npm_execpath || [
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
  ].find((candidate) => fs.existsSync(candidate));
}

function linkFontSources(packageRoot) {
  const destRoot = path.join(packageRoot, 'node_modules', '@fontsource');
  fs.mkdirSync(destRoot, { recursive: true });
  for (const pkg of ['noto-sans-sc', 'noto-serif-sc', 'zcool-kuaile', 'jetbrains-mono', 'inter', 'playfair-display', 'orbitron']) {
    const source = path.join(ROOT, 'node_modules', '@fontsource', pkg);
    assert.ok(fs.existsSync(source), `missing npm font source ${source}; run npm ci first`);
    fs.symlinkSync(source, path.join(destRoot, pkg), process.platform === 'win32' ? 'junction' : 'dir');
  }
}

test('旗舰 demo 存在、≤8MB、非空壳', () => {
  const f = path.join(ROOT, 'assets/demos/showcase-360.mp4');
  assert.ok(fs.existsSync(f), '先跑 node scripts/ship-demo.mjs');
  const b = fs.statSync(f).size;
  assert.ok(b > 200_000 && b <= 8 * 1024 * 1024, `size ${b} not in (200KB, 8MB]`);
});

test('demo 的 attestation 在且 digest 字段齐', () => {
  const f = path.join(ROOT, 'assets/demos/showcase-360.attestation.json');
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.ok(j.digest && j.layers && j.layers.frames && j.layers.container, 'attestation layers/digest present');
});

test('demo 血缘随包分发，离线 verify 的 plan 层必须 match', () => {
  for (const n of ['showcase-360.plan.json', 'showcase-360.manifest.json']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'assets/demos', n)), `缺分发血缘 ${n}`);
  }
  const r = spawnSync(process.execPath, ['bin/cvs.mjs', 'attest', 'assets/demos/showcase-360.mp4',
    '--verify', 'assets/demos/showcase-360.attestation.json', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, `离线 verify 应 exit 0：${r.stdout}${r.stderr}`);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.layers.container.status, 'match');
  assert.equal(rep.layers.frames.status, 'match');
  assert.equal(rep.layers.plan.status, 'match');
  assert.ok(rep.verdict === 'pass' || rep.verdict === 'pass-with-note');
});

test('.gitignore 豁免生效：demo 与 catalog PNG 不被忽略', () => {
  const probe = (p) => spawnSync('git', ['check-ignore', '-q', p], { cwd: ROOT, encoding: 'utf8' }).status === 0;
  assert.ok(!probe('assets/demos/showcase-360.mp4'), 'demo 不应被 ignore');
  assert.ok(!probe('assets/catalog/cyber-pixel.png'), 'catalog png 不应被 ignore');
});

test('catalog.html 条目数与教义画风数一致', () => {
  const html = fs.readFileSync(path.join(ROOT, 'assets/catalog.html'), 'utf8');
  for (const id of styleIds) {
    assert.ok(html.includes(`catalog/${encodeURIComponent(id)}.png`) || html.includes(`catalog/${id}.png`), `catalog 缺 ${id}`);
  }
  const figures = (html.match(/<figure/g) || []).length;
  assert.equal(figures, styleIds.length, `figure 数 ${figures} ≠ 画风数 ${styleIds.length}`);
});

test('catalog 真值由生成器写入且覆盖全部真实渲染依赖与采样参数', () => {
  assert.equal(PREVIEW_TRUTH.schema, 'cvs.catalog.truth/v2');
  assert.equal(PREVIEW_TRUTH.generator.file, 'scripts/make-catalog.mjs');
  assert.equal(PREVIEW_TRUTH.generator.sha256, generatorSha256());
  assert.deepEqual(PREVIEW_TRUTH.sample, CATALOG_SAMPLE);
  const dependencies = catalogDependencyManifest();
  for (const required of [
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
    'content/style-doctrine.json',
  ]) assert.ok(dependencies[required], `catalog dependency manifest missing ${required}`);
  assert.deepEqual(dependencies, PREVIEW_TRUTH.dependencies);
  assert.notEqual(
    computeCatalogSourceHash('cyber-pixel', { sample: { ...CATALOG_SAMPLE, t: CATALOG_SAMPLE.t + 0.01 } }),
    PREVIEW_TRUTH.previews['cyber-pixel'].sourceSha256,
    'sampling parameters must be part of the catalog source hash',
  );
});

test('catalog 27 张预览图 hash、生成时间与来源内容均新鲜', () => {
  const generatedAt = Date.parse(PREVIEW_TRUTH.generatedAt);
  assert.ok(Number.isFinite(generatedAt), 'catalog truth generatedAt 必须是 ISO 时间');
  const ageDays = (Date.now() - generatedAt) / 86400000;
  assert.ok(ageDays <= PREVIEW_MAX_AGE_DAYS, `catalog 预览已过期 ${ageDays.toFixed(1)} 天（上限 ${PREVIEW_MAX_AGE_DAYS}）`);
  assert.equal(styleIds.length, 27);
  assert.deepEqual(Object.keys(PREVIEW_TRUTH.previews).sort(), [...styleIds].sort(), '预览真值必须覆盖每个画风');
  for (const id of styleIds) {
    const file = path.join(ROOT, 'assets', 'catalog', `${id}.png`);
    assert.ok(fs.existsSync(file), `catalog 缺 ${id}.png`);
    const bytes = fs.readFileSync(file);
    assert.equal(sha256(bytes), PREVIEW_TRUTH.previews[id].sha256, `${id} 预览 hash 已漂移`);
    assert.equal(computeCatalogSourceHash(id), PREVIEW_TRUTH.previews[id].sourceSha256, `${id} 预览来源已变化，请重渲 catalog`);
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `${id} 不是 PNG`);
    assert.equal(bytes.readUInt32BE(16), 640, `${id} 预览宽度不是 640`);
    assert.equal(bytes.readUInt32BE(20), 360, `${id} 预览高度不是 360`);
  }
});

test('Noto UI 400/600 子集内部 family、OS/2 字重与 app CJK cmap 覆盖真实一致', () => {
  const script = `
from fontTools.ttLib import TTFont
import json, sys
f = TTFont(sys.argv[1])
names = {}
for rec in f['name'].names:
    if rec.nameID in (1, 2, 4, 6, 16, 17):
        try: names.setdefault(rec.nameID, rec.toUnicode())
        except Exception: pass
print(json.dumps({'weight': f['OS/2'].usWeightClass, 'names': names, 'cmap': sorted(f.getBestCmap().keys())}, ensure_ascii=False))
`;
  const appCjk = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(html|js|mjs|css)$/i.test(entry.name)) {
        for (const char of fs.readFileSync(file, 'utf8')) if (/\p{Script=Han}/u.test(char)) appCjk.add(char);
      }
    }
  };
  walk(path.join(ROOT, 'app'));
  assert.ok(appCjk.size > 0, 'app CJK scan must not be empty');
  for (const [weight, file] of [[400, 'noto-sans-sc-ui-400-normal.woff2'], [600, 'noto-sans-sc-ui-600-normal.woff2']]) {
    const meta = runFontToolsProbe(`${file} font metadata probe`, script, path.join(ROOT, 'shared', 'fonts', 'ui', file));
    assert.equal(meta.weight, weight, `${file} OS/2 weight`);
    assert.equal(meta.names['1'], 'Noto Sans SC', `${file} internal family`);
    assert.doesNotMatch(meta.names['4'] || '', /Thin/i, `${file} full name must not say Thin`);
    const cmap = new Set(meta.cmap);
    const missing = [...appCjk].filter((char) => !cmap.has(char.codePointAt(0)));
    assert.deepEqual(missing, [], `${file} cmap missing ${missing.length} app CJK chars: ${missing.join('')}`);
  }
});

test('Ma Shan Zheng 字符清单与实际 cmap 一致', () => {
  const script = `from fontTools.ttLib import TTFont\nimport json,sys\nprint(json.dumps(sorted(TTFont(sys.argv[1]).getBestCmap().keys())))`;
  const cmap = new Set(runFontToolsProbe('Ma Shan Zheng cmap probe', script, path.join(ROOT, 'shared/fonts/ma-shan-zheng-chinese-simplified-400-normal.woff2')));
  assert.ok(cmap.size >= 4000, `Ma Shan Zheng subset unexpectedly small: ${cmap.size}`);
  const listed = [...fs.readFileSync(path.join(ROOT, 'shared/fonts/ma-shan-zheng-chars.txt'), 'utf8')]
    .filter((char) => char !== '\n' && char !== '\r');
  assert.deepEqual([...new Set(listed)].sort(), [...cmap].map((cp) => String.fromCodePoint(cp)).sort(), 'Ma Shan character list must match cmap');
});

test('README 不再自认无成片，且指向 demo/catalog', () => {
  const rm = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(!/There is no finished demo video/i.test(rm), 'README 仍写「无成片」');
  assert.ok(/assets\/demos\//.test(rm) && /assets\/catalog\.html/.test(rm), 'README 应指向 demo 与目录页');
  assert.ok(/attest/i.test(rm), 'README 应有 attest 线索');
});

test('spawn 失败诊断暴露 status/signal/error/stderr，不用 null 冒充成功', () => {
  const r = spawnSync('__cvs_intentionally_missing_command__', [], { encoding: 'utf8' });
  const detail = formatSpawnFailure('intentional spawn probe', r);
  assert.match(detail, /status=null/);
  assert.match(detail, /signal=/);
  assert.match(detail, /error=/);
  assert.match(detail, /stdout:/);
  assert.match(detail, /stderr:/);
});

test('npm pack 在临时副本执行 prepack，并解包校验真实 tarball', () => {
  const npmCli = npmCliPath();
  assert.ok(npmCli, '找不到 npm CLI；请通过 npm 运行测试或把 npm_execpath 指向 npm-cli.js');
  const sourceCss = path.join(ROOT, 'shared', 'fonts.css');
  const sourceLock = path.join(ROOT, 'shared', 'fonts.lock.json');
  const before = { css: fs.statSync(sourceCss).mtimeMs, lock: fs.statSync(sourceLock).mtimeMs };
  const temp = makeTempRoot('cvs-pack-real');
  try {
    const incoming = path.join(temp, 'incoming');
    fs.mkdirSync(incoming);
    const first = runOk('npm pack source', process.execPath, [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', incoming], { cwd: ROOT });
    const firstReport = parsePackJson(first.stdout);
    const sourceTar = path.join(incoming, firstReport[0].filename);
    assertSafeTarEntries(tarEntries(sourceTar));
    const stagedPackage = extractTar(sourceTar, path.join(temp, 'stage'));
    linkFontSources(stagedPackage);

    const prepack = runOk('isolated prepack', process.execPath, ['scripts/build-fonts.mjs'], { cwd: stagedPackage });
    assert.match(`${prepack.stdout}\n${prepack.stderr}`, /\[done\] shared\/fonts\.css|\[lock\]/,
      'isolated prepack must build fonts and lock');

    const finalDir = path.join(temp, 'final');
    fs.mkdirSync(finalDir);
    const finalPack = runOk('npm pack final', process.execPath, [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', finalDir], { cwd: stagedPackage });
    const finalReport = parsePackJson(finalPack.stdout);
    const tarball = path.join(finalDir, finalReport[0].filename);
    const tarBytes = fs.statSync(tarball).size;
    // 38MB：v4.19 renderStills warmUp 后 27 画风 catalog 重导（13 张 PNG 字节变化），
    // 本机实测 npm pack 37,362,194B。护栏仍远离 GitHub 100MB 单文件硬限。
    assert.ok(tarBytes <= 38.0 * 1_000_000, `npm tarball ${tarBytes} bytes exceeds 38MB`);

    const entries = tarEntries(tarball);
    assertSafeTarEntries(entries);
    for (const prefix of ['node_modules/', 'out/', 'analysis/', '.team/', '.cluster/', '.zcode-fleet/']) {
      assert.ok(!entries.some((entry) => entry === `package/${prefix}` || entry.startsWith(`package/${prefix}`)),
        `npm tarball 不应包含 ${prefix}`);
    }

    const verifiedPackage = extractTar(tarball, path.join(temp, 'verify'));
    for (const required of [
      'assets/demos/showcase-360.mp4',
      'assets/demos/showcase-360.plan.json',
      'assets/demos/showcase-360.manifest.json',
      'assets/demos/showcase-360.attestation.json',
      ...fs.readdirSync(path.join(ROOT, 'assets', 'audio', 'drums')).map((name) => `assets/audio/drums/${name}`),
      'shared/fonts.css',
      'shared/fonts.lock.json',
      'shared/fonts/ma-shan-zheng-chinese-simplified-400-normal.woff2',
      'shared/fonts/ma-shan-zheng-latin-400-normal.woff2',
      'shared/fonts/ma-shan-zheng-chars.txt',
      'shared/fonts/licenses/ma-shan-zheng.txt',
      'shared/fonts/ui/inter-ui-400-normal.woff2',
      'shared/fonts/ui/inter-ui-600-normal.woff2',
      'shared/fonts/ui/jetbrains-mono-ui-400-normal.woff2',
      'shared/fonts/ui/noto-sans-sc-ui-400-normal.woff2',
      'shared/fonts/ui/noto-sans-sc-ui-600-normal.woff2',
      'shared/fonts/ui/chars.txt',
      'shared/fonts/ui/ui-chars.txt',
      'docs/ROADMAP-v4.17.md',
    ]) {
      const file = path.join(verifiedPackage, required);
      assert.ok(fs.existsSync(file), `npm tarball 缺少实际文件 ${required}`);
      assert.ok(fs.statSync(file).size > 0, `npm tarball 文件为空 ${required}`);
    }
    const packedIdentity = fontSetIdentity(verifiedPackage);
    assert.equal(packedIdentity.ok, true, `packed font lock invalid: ${JSON.stringify(packedIdentity)}`);
    assert.equal(fs.statSync(sourceCss).mtimeMs, before.css, 'catalog pack test polluted source fonts.css');
    assert.equal(fs.statSync(sourceLock).mtimeMs, before.lock, 'catalog pack test polluted source fonts.lock.json');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
