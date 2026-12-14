#!/usr/bin/env node
/**
 * test-doc-numbers.mjs — 文档数字闸（G17）。
 *
 * 为什么需要：README / COVERAGE / WHY / CHANGELOG 里的「画风数、套件数、断言数、
 * golden projects、MCP 工具数、demo 帧数/段数」一直靠人手同步，审计记录里已经漂了
 * 5 次（v4.14.0 一次性修了一批）。人肉同步的问题是：**错了没人知道，因为没有任何
 * 机器读这些数字**。这个套件把每一条宣称都锚到一个单一真值上：
 *
 *   画风数      → templates/style-pages.mjs 的 STYLE_PAGES（键数）
 *   主题数      → templates/themes.js 的 THEMES（顶层 id 数）
 *   MCP 工具数  → mcp/server.mjs 的 tools 数组（`name: 'cvs_*'` 条数）
 *   golden      → fixtures/golden/manifest.json 的 specs 数 × 每 spec 的 stills 数
 *   demo 帧数   → ffprobe nb_frames（没有 ffprobe 就退回 attestation 的 frames.count）
 *   demo 段数   → assets/demos/showcase-360.plan.json 的 segments 长度
 *
 * 规则（写死在断言里）：**文档里的数字要么等于真值，要么明确写成范围/历史值**。
 * 「历史值」必须带可识别的限定词（`v2.2 旧机型口径`、`advisory`、`≤`、`–`），
 * 裸数字一律按「本版真值」判定 —— 这是能抓到漂移的唯一口径。
 *
 * 第二块：命令存在性。文档里每条 `node <file>.mjs` / `cvs <sub>` 都校验：
 * 文件是否真的在（`node render-segment.mjs` 这种错路径曾存活很久），
 * 子命令是否真的在 bin/cvs.mjs 的 commands 表里。不存在即 FAIL。
 *
 * 零依赖（ffprobe 可选）。退出码 0/1。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { STYLE_PAGES } from '../templates/style-pages.mjs';
import { THEME_IDS } from '../templates/themes.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
let passed = 0, failed = 0;
const failures = [];
const test = (n, fn) => {
  try { fn(); passed++; console.log('✓ ' + n); }
  catch (e) { failed++; failures.push({ name: n, msg: e.message || String(e) }); console.error('✗ ' + n + '\n  ' + (e.message || e)); process.exitCode = 1; }
};
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));

/* ─────────────────────── 真值 ─────────────────────── */

const TRUTH = {};

// 画风：STYLE_PAGES 是「哪个页面渲染这个画风」的单一真值（README:105 自己也这么写）。
TRUTH.styles = Object.keys(STYLE_PAGES).length;

// 主题：themes.js 顶层 id（与 content/combos.json 的 17×27 矩阵同源）。
TRUTH.themes = (() => {
  const src = read('templates/themes.js');
  const block = src.slice(src.indexOf('export const THEMES = {'));
  const end = block.indexOf('\n};');
  const body = block.slice(0, end);
  // 顶层键缩进正好两格；值内嵌对象的键缩进 >= 4 格，不会被这条正则吃掉。
  return [...body.matchAll(/^ {2}'([a-z0-9-]+)':\s*\{/gm)].length;
})();

// MCP 工具：tools 数组里 `name: 'cvs_*'` 的条数（单一真值 = mcp/server.mjs）。
TRUTH.mcpTools = [...read('mcp/server.mjs').matchAll(/name:\s*'cvs_[a-z_]+'/g)].length;

// golden：specs × 每 spec stills（位级基线的实际规模）。
TRUTH.golden = (() => {
  const m = readJson('fixtures/golden/manifest.json');
  const specs = m.specs.length;
  const stills = m.specs.map((s) => s.stills.length);
  return { specs, stills, perSpec: [...new Set(stills)] };
})();

// demo：plan.json 的段数 + 段帧合计（布局层面的真值）。
TRUTH.demoPlan = (() => {
  const p = readJson('assets/demos/showcase-360.plan.json');
  const frames = p.segments.reduce((n, s) => n + (s.frames || 0), 0);
  return { segments: p.segments.length, frames, statsFrames: p.stats && p.stats.frames, duration: p.stats && p.stats.duration };
})();

// demo 容器：ffprobe 实测帧数。没有 ffprobe 退回 attestation 的 frames.count
// （attestation 是入库证据，与 mp4 同源，可接受作退路；但要在输出里说明用的哪一路）。
TRUTH.demoMp4 = (() => {
  const mp4 = path.join(ROOT, 'assets/demos/showcase-360.mp4');
  if (!fs.existsSync(mp4)) return { frames: null, source: 'missing' };
  const probe = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_read_frames', '-of', 'json', mp4], { encoding: 'utf8', timeout: 60000 });
  if (probe.status === 0) {
    try {
      const j = JSON.parse(probe.stdout);
      const n = Number(j.streams && j.streams[0] && j.streams[0].nb_read_frames);
      if (Number.isFinite(n) && n > 0) return { frames: n, source: 'ffprobe' };
    } catch { /* fall through */ }
  }
  const att = readJson('assets/demos/showcase-360.attestation.json');
  return { frames: att.layers.frames.count, source: 'attestation (ffprobe unavailable)' };
})();

const DOCS = ['README.md', 'docs/COVERAGE.md', 'docs/WHY-VERIFIABLE.md', 'CHANGELOG.md'];

/* 定位工具：把「某文件里含 pattern 的行」连行号一起交出，用于 FAIL 时指出该改哪。 */
function linesMatching(rel, re) {
  return read(rel).split(/\r?\n/)
    .map((text, i) => ({ file: rel, line: i + 1, text }))
    .filter((r) => re.test(r.text));
}
function where(rows) { return rows.map((r) => `${r.file}:${r.line}`).join(', '); }

/* ─────────────────────── 1. 画风数 ─────────────────────── */

test(`画风数：STYLE_PAGES=${TRUTH.styles} 与 README/COVERAGE 的每个裸数字一致`, () => {
  const rows = [
    ...linesMatching('README.md', /27 种风格配方|27 styles|画风矩阵已扩到 27|27 种风格|17×27|27 style doctrines|27 画风/),
    ...linesMatching('docs/COVERAGE.md', /##\s*2\.\s*风格|17×27/),
  ];
  assert.ok(rows.length >= 3, `应至少有 3 处画风数宣称，实际 ${rows.length}（${where(rows)}）——宣称被删了也要确认是有意的`);
  // 只看「画风」语境的数字：`35 种段间转场`/`26 个确定性效果` 等是别的真值，不能混进来。
  // 判据 = 数字后紧跟 种/个 且句内出现「风格/画风/style」，或紧邻 `styles` 词本身。
  const bad = [];
  for (const r of rows) {
    const styleContext = /风格|画风|style/i.test(r.text);
    for (const m of r.text.matchAll(/(?<![\d.])(\d{2})(?![\d.])\s*(种|个)?\s*(风格|画风|styles?)/gi)) {
      if (!styleContext) continue;
      const n = Number(m[1]);
      if (n !== TRUTH.styles && !/历史|旧口径|advisory|范围|v2\.\d/.test(r.text)) {
        bad.push(`${r.file}:${r.line} 写 "${m[0].trim()}"，STYLE_PAGES 真值 ${TRUTH.styles}`);
      }
    }
    // `17×27` 的第二维
    for (const m of r.text.matchAll(/17×(\d+)/g)) {
      if (Number(m[1]) !== TRUTH.styles) bad.push(`${r.file}:${r.line} 写 17×${m[1]}，STYLE_PAGES 真值 ${TRUTH.styles}`);
    }
  }
  assert.deepEqual(bad, [], `\n${bad.join('\n')}`);
});

/* ─────────────────────── 2. 主题数 / 画风×主题矩阵 ─────────────────────── */

test(`主题数：THEMES=${TRUTH.themes} 与 README 的「17 套主题」及矩阵维一致`, () => {
  const rows = linesMatching('README.md', /17 套主题|17 套|17×\d+/);
  assert.ok(rows.length >= 2, `应至少 2 处主题数宣称（${where(rows)}）`);
  const bad = [];
  for (const r of rows) {
    for (const m of r.text.matchAll(/(?<![\d.])17(?![\d.])\s*(?:套|×)/g)) {
      if (TRUTH.themes !== 17) bad.push(`${r.file}:${r.line} 写 "${m[0]}"，真值 ${TRUTH.themes}`);
    }
    // 矩阵第二维必须等于画风数：17×27 里的 27
    for (const m of r.text.matchAll(/17×(\d+)/g)) {
      if (Number(m[1]) !== TRUTH.styles) {
        bad.push(`${r.file}:${r.line} 写 17×${m[1]}，画风真值 ${TRUTH.styles}`);
      }
    }
  }
  assert.deepEqual(bad, [], `\n${bad.join('\n')}`);
});

/* ─────────────────────── 3. MCP 工具数 ─────────────────────── */

test(`MCP 工具数：server.mjs=${TRUTH.mcpTools} 与 README 宣称一致，且工具名清单逐一对得上`, () => {
  const rows = linesMatching('README.md', /MCP stdio|个工具|MCP 工具/);
  assert.ok(rows.length >= 1, `README 应有一处 MCP 工具数宣称`);
  const tools = [...read('mcp/server.mjs').matchAll(/name:\s*'cvs_([a-z_]+)'/g)].map((m) => m[1]);
  for (const r of rows) {
    const m = r.text.match(/(\d+)\s*个工具/);
    if (m) {
      assert.equal(Number(m[1]), TRUTH.mcpTools,
        `${r.file}:${r.line} 写「${m[1]} 个工具」，mcp/server.mjs 实际 ${TRUTH.mcpTools} 个`);
    }
  }
  // README 括注的工具名清单必须与真值集合相等（漏一个/多一个都算漂移）。
  const listRow = rows.find((r) => /（[a-z/]+）|\([a-z/]+\)/.test(r.text));
  if (listRow) {
    const inner = (listRow.text.match(/（([a-z/]+)）/) || listRow.text.match(/\(([a-z/]+)\)/) || [])[1];
    if (inner) {
      const claimed = inner.split('/').map((s) => s.trim()).filter(Boolean).sort();
      const actual = [...tools].sort();
      assert.deepEqual(claimed, actual,
        `${listRow.file}:${listRow.line} 工具名清单与 server.mjs 不一致\n  文档: ${claimed.join('/')}\n  实际: ${actual.join('/')}`);
    }
  }
});

test(`模板 chrome 总数从单一真值派生（画风 ${TRUTH.styles} / 主题 ${THEME_IDS.length}）`, () => {
  const dir = path.join(ROOT, 'templates');
  const templates = fs.readdirSync(dir).filter((name) => name.endsWith('.html'));
  let dynamicTemplates = 0;
  for (const name of templates) {
    const src = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(src, /STYLE\s+\d+\s*\/\s*\d+/, `${name} 仍有硬编码画风总数`);
    if (src.includes('STYLE_TOTAL')) {
      dynamicTemplates++;
      assert.match(src, /import\s+\{\s*STYLE_PAGES\s*\}\s+from\s+'\.\/style-pages\.mjs'/, `${name} 必须从 STYLE_PAGES 派生总数`);
      assert.match(src, /const\s+STYLE_TOTAL\s*=\s*(?:Object\.keys\(STYLE_PAGES\)\.length|STYLE_IDS\.length)/, `${name} 缺少 STYLE_TOTAL 真值`);
    }
  }
  assert.ok(dynamicTemplates >= 10, `至少 10 个模板应使用动态画风总数，实际 ${dynamicTemplates}`);
  const cyber = read('templates/cyber-pixel.html');
  assert.match(cyber, /import\s+\{\s*STYLE_PAGES\s*\}\s+from\s+'\.\/style-pages\.mjs'/);
  assert.match(cyber, /STYLE_TOTAL/);
  assert.match(cyber, /STYLE_INDEX|indexOf\(['"]cyber-pixel['"]\)/);
  const board = read('templates/theme-board.html');
  assert.match(board, /THEME_IDS\.length/);
  assert.match(board, /STYLE_PAGES/);
  assert.doesNotMatch(board, /STYLE\s+\d+\s*\/\s*\d+/);
  assert.doesNotMatch(board, /THEME[^\n]*\/\s*13\b/i);
});

/* ─────────────────────── 4. golden projects × frames ─────────────────────── */

test(`golden：${TRUTH.golden.specs} specs × ${TRUTH.golden.perSpec.join('/')} stills 与 README 的「4 projects × 3 frames」一致`, () => {
  const rows = linesMatching('README.md', /golden/i).filter((r) => /projects?\s*×\s*\d+|×\s*\d+\s*frames/i.test(r.text));
  assert.ok(rows.length >= 1, 'README 应有一处 golden 规模宣称');
  // 真值形态必须是「每个 spec stills 数相同」，否则「N projects × M frames」这句话本身就表达不了真值。
  assert.equal(TRUTH.golden.perSpec.length, 1,
    `各 spec 的 stills 数不一致（${TRUTH.golden.stills.join(',')}）——「N projects × M frames」无法表达，请先统一基线`);
  const perSpec = TRUTH.golden.perSpec[0];
  for (const r of rows) {
    const m = r.text.match(/(\d+)\s*projects?\s*×\s*(\d+)\s*frames/i);
    if (!m) continue;
    assert.equal(Number(m[1]), TRUTH.golden.specs,
      `${r.file}:${r.line} 写 ${m[1]} projects，manifest 实际 ${TRUTH.golden.specs}`);
    assert.equal(Number(m[2]), perSpec,
      `${r.file}:${r.line} 写 ${m[2]} frames/spec，manifest 实际 ${perSpec}`);
  }
});

/* ─────────────────────── 5. demo 帧数 / 段数 ─────────────────────── */

test(`demo 段数：plan.json=${TRUTH.demoPlan.segments} 段，README/WHY 的「N 段 / N-segment」必须等于它`, () => {
  assert.ok(TRUTH.demoPlan.segments > 0, 'plan.json 应有 segments');
  // plan 自洽：段帧合计 == stats.frames
  assert.equal(TRUTH.demoPlan.frames, TRUTH.demoPlan.statsFrames,
    `plan.json 自相矛盾：段帧合计 ${TRUTH.demoPlan.frames} ≠ stats.frames ${TRUTH.demoPlan.statsFrames}`);
  const rows = [
    ...linesMatching('README.md', /\d+-segment|\d+ 段/),
    ...linesMatching('docs/WHY-VERIFIABLE.md', /\d+-segment|\d+ 段/),
  ].filter((r) => {
    // 只判「这条宣称说的是 demo/plan 血缘」。反例：README:234 的 `an 11-segment outer loop`
    // 讲的是被逆向的那支 61s 参考样片（11 轮），真值源是 references/ 不是 plan.json。
    if (/reference|参考样片|样片|reverse-engineered|61\s*s/i.test(r.text)) return false;
    return /plan|framemd5|showcase-360|attest|证书|血缘|绑定/i.test(r.text);
  });
  assert.ok(rows.length >= 1, 'README 或 WHY 应有一处 demo 段数宣称（plan 绑定语境）');
  const bad = [];
  for (const r of rows) {
    // 中文「1230 帧 / 23 段」「23 段 plan 绑定」形态
    for (const m of r.text.matchAll(/(\d+)\s*段/g)) {
      const n = Number(m[1]);
      const near = r.text.includes(`${n} 帧`) || /段\s*plan|plan\s*绑定|段\s*血缘|段\s*\/|段\s*）/i.test(r.text);
      if (!near) continue;
      if (n !== TRUTH.demoPlan.segments) bad.push(`${r.file}:${r.line} 写 "${m[0]}"，plan.json 实际 ${TRUTH.demoPlan.segments} 段`);
    }
    // 英文「23-segment plan binding」形态（README:168 就是这种，早期版本漏检）
    for (const m of r.text.matchAll(/(\d+)-segment/gi)) {
      if (Number(m[1]) !== TRUTH.demoPlan.segments) {
        bad.push(`${r.file}:${r.line} 写 "${m[0]}"，plan.json 实际 ${TRUTH.demoPlan.segments} 段`);
      }
    }
  }
  assert.deepEqual(bad, [], `\n${bad.join('\n')}`);
});

test(`demo 帧数：mp4=${TRUTH.demoMp4.frames}（来源 ${TRUTH.demoMp4.source}）与 plan/README 宣称一致`, () => {
  assert.ok(TRUTH.demoMp4.frames > 0, 'demo mp4 帧数应可读');
  // mp4 帧数必须等于 plan 的段帧合计（否则「plan 绑定」这句话是假的）。
  assert.equal(TRUTH.demoPlan.frames, TRUTH.demoMp4.frames,
    `plan 段帧合计 ${TRUTH.demoPlan.frames} ≠ mp4 实测 ${TRUTH.demoMp4.frames}（${TRUTH.demoMp4.source}）——血缘不成立`);
  const rows = [
    ...linesMatching('README.md', /1230|\d+-frame/),
    ...linesMatching('docs/WHY-VERIFIABLE.md', /\d+ 帧/),
  ];
  const bad = [];
  for (const r of rows) {
    for (const m of r.text.matchAll(/(\d{3,5})(?:-|\s*)frame/gi)) {
      if (Number(m[1]) !== TRUTH.demoMp4.frames) bad.push(`${r.file}:${r.line} 写 "${m[0]}"，实测 ${TRUTH.demoMp4.frames}`);
    }
    for (const m of r.text.matchAll(/(\d{3,5})\s*帧/g)) {
      if (Number(m[1]) !== TRUTH.demoMp4.frames) bad.push(`${r.file}:${r.line} 写 "${m[0]}"，实测 ${TRUTH.demoMp4.frames}`);
    }
  }
  assert.deepEqual(bad, [], `\n${bad.join('\n')}`);
});

/* ─────────────────────── 6. 套件/断言数：只校验「本版实测」标注 + 版本号 ─────────────────────── */

test('套件/断言数：动态数字必须是「本版实测」口径且版本号 = package.json', () => {
  const version = readJson('package.json').version;
  const lines = read('CHANGELOG.md').split(/\r?\n/);
  // 只看**当前版本节**：历史节里的「44 套件 581 断言」是当时实测，要求它带「本版实测」
  // 是错的（那会把历史记载改成谎话）。所以先切出 `## [v<current>]` 这一节。
  let inCurrent = false;
  const current = [];
  for (const text of lines) {
    const h = text.match(/^## \[v([\d.]+)\]/);
    if (h) { inCurrent = h[1] === version; continue; }
    if (inCurrent) current.push(text);
  }
  const rows = current
    .map((text, i) => ({ file: 'CHANGELOG.md', line: i + 1, text }))
    .filter((r) => /套\s*\/\s*\d+\s*断言|UNIT \d+ 套/.test(r.text));
  assert.ok(rows.length >= 1, `当前版本节 v${version} 应有一处「N 套 / M 断言」实测`);
  for (const r of rows) {
    assert.match(r.text, /本版实测/,
      `CHANGELOG.md 当前节（v${version}）写了套件/断言数但没有「本版实测」标注——` +
      `动态数字必须标明口径（否则读者会当成永久真值）`);
  }
  // 该节标题的版本号必须等于 package.json（防止在旧版节里改数字）。
  const head = lines.find((l) => /^## \[v[\d.]+\]/.test(l));
  assert.ok(head, 'CHANGELOG 应有版本节标题');
  const tag = (head.match(/^## \[v([\d.]+)\]/) || [])[1];
  assert.equal(tag, version, `CHANGELOG 最新节 v${tag} ≠ package.json ${version}`);
});

/* ─────────────────────── 7. 命令存在性 ─────────────────────── */

test('命令存在性：文档里每条 `node <file>.mjs|.cjs|.js` 的文件都真实存在', () => {
  const files = ['README.md', 'docs/COVERAGE.md', 'docs/PUBLISH.md', 'docs/WHY-VERIFIABLE.md', 'SKILL.md'];
  const bad = [];
  for (const rel of files) {
    for (const r of linesMatching(rel, /node\s+[a-zA-Z0-9_./-]+\.(mjs|cjs|js)/)) {
      for (const m of r.text.matchAll(/node\s+([a-zA-Z0-9_./-]+\.(?:mjs|cjs|js))/g)) {
        // 占位符/示例路径（含 <, >, $, *, …）跳过；`x.mjs` 是 ROADMAP 里的「任意脚本」代称。
        if (/[<>$*…]/.test(m[1])) continue;
        if (m[1] === 'x.mjs') continue;
        const abs = path.resolve(ROOT, m[1]);
        // 显式拒绝越界路径（文档不该教人跑仓库外的脚本）
        if (!abs.startsWith(ROOT)) { bad.push(`${r.file}:${r.line} 指向仓库外：${m[1]}`); continue; }
        if (!fs.existsSync(abs)) bad.push(`${r.file}:${r.line} 引用不存在的文件：${m[1]}`);
      }
    }
  }
  assert.deepEqual(bad, [], `\n${bad.join('\n')}`);
});

test('命令存在性：文档里每条 `cvs <sub>` 都在 bin/cvs.mjs 的 commands 表里', () => {
  const src = read('bin/cvs.mjs');
  const start = src.indexOf('const commands = {');
  const end = src.indexOf('\n};', start);
  assert.ok(start > 0 && end > start, 'bin/cvs.mjs 应有 commands 表');
  const registered = new Set([...src.slice(start, end).matchAll(/^ {2}([a-z][a-z0-9-]*):/gm)].map((m) => m[1]));
  assert.ok(registered.size > 20, `commands 表解析出 ${registered.size} 条——解析器坏了会让闸静默放行`);

  const files = ['README.md', 'docs/COVERAGE.md', 'docs/PUBLISH.md', 'docs/WHY-VERIFIABLE.md', 'SKILL.md'];
  const bad = [];
  for (const rel of files) {
    for (const r of linesMatching(rel, /\bcvs\s+[a-z]/)) {
      for (const m of r.text.matchAll(/\bcvs\s+([a-z][a-z0-9-]*)/g)) {
        const sub = m[1];
        // 非命令语境：`cvs diff`/`cvs bench`/`cvs cost` 之类是 ROADMAP 的目标名，不在 COVERAGE/PUBLISH/WHY/SKILL
        // 里出现；这里扫的四个文件只允许真实可跑的命令。`cvs_` 是 MCP 工具名，跳过。
        if (registered.has(sub)) continue;
        // 允许明确写成「计划/未落地」的目标名
        if (/计划|待落地|未实现|蓝图|TODO/i.test(r.text)) continue;
        bad.push(`${r.file}:${r.line} 引用未知子命令：cvs ${sub}（bin/cvs.mjs 无此 case）`);
      }
    }
  }
  assert.deepEqual(bad, [], `\n${bad.join('\n')}`);
});

/* ─────────────────────── 汇总 ─────────────────────── */

console.log(`\n真值：画风 ${TRUTH.styles} · 主题 ${TRUTH.themes} · MCP ${TRUTH.mcpTools} 工具 · ` +
  `golden ${TRUTH.golden.specs}×${TRUTH.golden.perSpec[0]} · demo ${TRUTH.demoPlan.segments} 段/${TRUTH.demoMp4.frames} 帧（${TRUTH.demoMp4.source}）`);
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log('\n漂移清单（改文档，不要放宽断言）：');
  for (const f of failures) console.log(`  · ${f.name}`);
  process.exit(1);
}
