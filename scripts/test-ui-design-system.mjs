#!/usr/bin/env node
/**
 * U1 design-system acceptance: static contracts + real Chromium behaviour.
 * No test framework and no new dependency: playwright-core is already present.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createUiServer } from '../app/ui/serve.mjs';
import { browserCandidates, resolveOnPath } from '../templates/cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const EVIDENCE = path.resolve(HERE, '../../cvs-cluster-20261207/build/u1-design-system/fix-evidence');
const fixtureSpec = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
fs.mkdirSync(EVIDENCE, { recursive: true });

let passed = 0;
let failed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`);
  } else {
    failed++;
    failures.push({ name, detail });
    console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}`);
  }
}
const read = (rel) => {
  try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { return ''; }
};
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const section = (title) => console.log(`\n--- ${title} ---`);

section('共享文件与设计 token');
const sharedFiles = ['app/shared/tokens.css', 'app/shared/base.css', 'app/shared/ui.css', 'app/shared/ui.js'];
for (const file of sharedFiles) check(`存在 ${file}`, exists(file));
const tokens = read('app/shared/tokens.css');
const base = read('app/shared/base.css');
const ui = read('app/shared/ui.css');
const uiJs = read('app/shared/ui.js');
check('语义 token 完整', ['--background', '--foreground', '--card', '--popover', '--primary', '--secondary', '--muted', '--accent', '--destructive', '--border', '--input', '--ring', '--radius'].every((token) => tokens.includes(`${token}:`)));
check('暗/亮主题使用 light-dark 与 color-scheme', /color-scheme:\s*dark/.test(tokens) && /light-dark\(/.test(tokens));
check('CVS 舞台与播放头 token 保留', tokens.includes('--stage:') && tokens.includes('--cue:'));
check('字号、间距、圆角、阴影、动效阶齐全', ['--text-2xs', '--text-3xl', '--sp-1', '--sp-12', '--r-1', '--r-full', '--shadow-1', '--shadow-3', '--dur-fast', '--dur-slow', '--ease-out'].every((token) => tokens.includes(`${token}:`)));
check('Studio 旧 token 名保留为别名', ['--bg', '--bg-2', '--panel', '--panel-2', '--line', '--line-soft', '--ink', '--muted', '--dim', '--accent', '--accent-2', '--ok', '--warn', '--danger', '--mono', '--sans'].every((token) => new RegExp(`${token}:\\s*var\\(`).test(tokens)));
const sharedBytes = sharedFiles.reduce((sum, file) => sum + (exists(file) ? fs.statSync(path.join(ROOT, file)).size : 0), 0);
check('新增共享 CSS/JS 不超过 60KB', sharedBytes > 0 && sharedBytes <= 60 * 1024, `${sharedBytes} bytes`);

section('基础样式、组件与渐进增强');
check('modern-normalize 思路的 reset 与盒模型', /box-sizing:\s*border-box/.test(base) && /margin:\s*0/.test(base) && /line-height:\s*1\.5/.test(base));
const uiFontFiles = ['inter-ui-400-normal.woff2', 'inter-ui-600-normal.woff2', 'jetbrains-mono-ui-400-normal.woff2', 'noto-sans-sc-ui-400-normal.woff2', 'noto-sans-sc-ui-600-normal.woff2'];
check('UI 字体引用 T 生成的五组 400/600 本地子集', uiFontFiles.every((file) => base.includes(`/shared/fonts/ui/${file}`)) && (base.replace(/\/\*[\s\S]*?\*\//g, '').match(/@font-face/g) || []).length === 5);
check('五组 UI @font-face 均声明 unicode-range', (base.match(/unicode-range:/g) || []).length === 5);
check('T 的五组 UI 字体文件存在', uiFontFiles.every((file) => exists(`shared/fonts/ui/${file}`)));
const appCjk = new Set();
const collectCjk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) collectCjk(file);
    else if (/\.(html|js|css)$/i.test(entry.name)) for (const match of fs.readFileSync(file, 'utf8').matchAll(/[\u3400-\u9fff]/g)) appCjk.add(match[0]);
  }
};
collectCjk(path.join(ROOT, 'app'));
const uiSubsetChars = new Set(read('shared/fonts/ui/chars.txt'));
const missingUiCjk = [...appCjk].filter((char) => !uiSubsetChars.has(char)).sort();
check('T UI 子集覆盖 app 全部 CJK 字符', missingUiCjk.length === 0, `app=${appCjk.size} subset=${uiSubsetChars.size} missing=${missingUiCjk.length}${missingUiCjk.length ? ` ${missingUiCjk.join('')}` : ''}`);
check('首页移除 15 个 Noto shard 全量加载', !/noto-sans-sc-noto-sans-sc-/.test(base) && (base.replace(/\/\*[\s\S]*?\*\//g, '').match(/@font-face/g) || []).length === 5);
check('T 的 400/600 UI 子集已接入 tokens 字体栈', /T-UI-SUBSET/i.test(base) && tokens.includes('"CVS UI Sans"') && tokens.includes('"CVS UI CJK"') && tokens.includes('"CVS UI Mono"'));
check('CJK 600 未就绪时允许合成字重', /font-synthesis-weight:\s*auto/.test(base) && !/font-synthesis-weight:\s*none/.test(base));
check('统一焦点环、选中态与滚动条', /:focus-visible/.test(base) && /::selection/.test(base) && /scrollbar-color/.test(base));
check('prefers-reduced-motion 全覆盖', /prefers-reduced-motion:\s*reduce/.test(base) && /prefers-reduced-motion:\s*reduce/.test(ui));
const componentClasses = ['.cv-btn', '.cv-input', '.cv-choice', '.cv-tag', '.cv-panel', '.cv-toast', '.cv-progress', '.cv-empty', '.cv-dialog', '.cv-drawer', '.cv-command', '.cv-skeleton', '.cv-table', '.cv-timeline', '.cv-player', 'kbd'];
check('组件清单类名齐全', componentClasses.every((name) => ui.includes(name)));
check('原生 dialog / View Transitions 渐进增强', /dialog/.test(ui) && /starting-style/.test(ui) && /view-transition-name/.test(ui));
check('UI JS 暴露主题、Toast、快捷键、命令面板与 i18n', ['CVSUI', 'toast', 'registerShortcut', 'openCommand', 'applyI18n', 'theme'].every((name) => uiJs.includes(name)));

section('图标、许可与页面接线');
const icons = read('lib/ui/icons.svg');
const requiredIcons = ['icon-home', 'icon-studio', 'icon-assets', 'icon-image', 'icon-palette', 'icon-video', 'icon-flow', 'icon-settings', 'icon-play', 'icon-close', 'icon-search', 'icon-build', 'icon-command'];
check('Lucide 雪碧图覆盖核心导航与动作', requiredIcons.every((id) => icons.includes(`id="${id}"`)) && /currentColor/.test(icons));
check('第三方许可登记 Lucide ISC', /Lucide/.test(read('THIRD-PARTY-NOTICES.md')) && /ISC/.test(read('THIRD-PARTY-NOTICES.md')));
const home = read('app/index.html');
const overview = read('app/overview/index.html');
const studio = read('app/studio/index.html');
check('首页接入共享样式与 UI JS', ['shared/tokens.css', 'shared/base.css', 'shared/ui.css', 'shared/ui.js'].every((file) => home.includes(file)));
check('Studio 接入共享样式与 UI JS', ['../shared/tokens.css', '../shared/base.css', '../shared/ui.css', '../shared/ui.js'].every((file) => studio.includes(file)));
check('首页是持久壳层且概览保留 8 个 surface 与产品 CTA', ['workspaceShell', 'workspaceFrame', 'workspaceInspector', 'briefComposer'].every((id) => home.includes(`id="${id}"`)) && (overview.match(/class="card"/g) || []).length === 8 && ['打开 Studio', '一句话', '示例', '证据'].every((text) => overview.includes(text)));
check('Studio 保留五面板并补项目状态条与构建占位', ['assets', 'image', 'filters', 'video', 'flow'].every((panel) => studio.includes(`data-panel="${panel}"`)) && studio.includes('project-status') && studio.includes('buildProject'));
check('页面无 CDN 或远程脚本/样式', ![home, overview, studio, base, ui, uiJs].some((text) => /<(?:script|link)[^>]+(?:src|href)=["']https?:\/\//i.test(text) || /@import\s+url\(["']?https?:\/\//i.test(text)));
check('页面不加载 28.8MB 全量字体表', !home.includes('/shared/fonts.css') && !studio.includes('/shared/fonts.css'));
check('隐私文案区分本机处理与云 Provider 上传', !/零素材上传|所有素材留在你自己的机器上/.test(home + overview + studio) && /Provider/.test(home + overview + studio) && /本机/.test(home + overview + studio));
check('placeholder 与 disabled 使用分离 token', /--placeholder:/.test(tokens) && /--disabled:/.test(tokens) && /--disabled-foreground:/.test(tokens));
check('首页锚点 section 预留 sticky 顶栏滚动间距', /scroll-margin-top:/.test(read('app/style.css')) && /scroll-padding-top:/.test(read('app/style.css')));
check('语义 landmark、语言与可访问名称', /lang="zh-CN"/.test(home) && /<main/.test(home) && /aria-label=/.test(home) && /lang="zh-CN"/.test(studio) && /<main/.test(studio) && /aria-label=/.test(studio));

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
const close = (server) => new Promise((resolve) => server.close(() => resolve()));
// v4.19 nightly 实测：原候选表硬编码 Windows 绝对路径，Linux runner 上
// CHROME_EXE=google-chrome（裸命令名）不 existsSync → 永远「找到可用 Chromium (none)」。
// 复用仓库单一真值 browserCandidates()（含 linux/mac 候选与裸命令名判定）；
// 显式 CHROME_EXE 仍优先。
// v4.20 nightly 实测：裸命令名（如 google-chrome）虽在 PATH 里，但 playwright
// chromium.launch({executablePath}) 要求真实文件路径，直接传裸名会报
// "Failed to launch chromium because executable doesn't exist at google-chrome"。
// 所以每个候选先解析成绝对路径再交给 playwright：绝对路径查存在性，相对路径
// 基于 cwd 补全，裸命令名走 resolveOnPath() 按 PATH/PATHEXT 解析。
const resolveChromeCandidate = (candidate) => {
  if (!candidate) return null;
  if (path.isAbsolute(candidate)) return fs.existsSync(candidate) ? candidate : null;
  if (candidate.includes('/') || candidate.includes('\\')) {
    const abs = path.resolve(candidate);
    return fs.existsSync(abs) ? abs : null;
  }
  const found = resolveOnPath(candidate);
  return found && fs.existsSync(found) ? path.resolve(found) : null;
};
const chromeCandidates = [
  process.env.CHROME_EXE,
  ...browserCandidates(),
].filter(Boolean);
const chromePath = chromeCandidates.map(resolveChromeCandidate).find(Boolean);

const browserErrors = [];
const screenshots = [];
const overflow = [];
const fontResponses = [];
const providerCalls = [];
const videoRequests = [];
let browser;
let server;
let tempRoot;
let mockProvider;
let emptyServer;
let emptyRoot;
let expectedProjectFailure = false;
let oldOpenverseBase;
let oldAllowPrivate;

async function assertNoOverflow(page, label) {
  const result = await page.evaluate(() => ({
    viewport: window.innerWidth,
    scroll: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  const ok = result.scroll <= result.viewport + 1 && result.body <= result.viewport + 1;
  if (!ok) overflow.push({ label, ...result });
  check(`${label} 无横向溢出`, ok, JSON.stringify(result));
}

async function startMockProvider() {
  mockProvider = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    // Studio 构建中心载入项目后会请求 /jobs?project=default 恢复任务。
    // 测试的 apiTarget 以前是 127.0.0.1:1（故意不可达），整合进构建中心后
    // 这里会稳定出现预期 502 污染 console-error 断言；改为指向同一 mock，
    // 返回活着的空任务列表，仍保持「零意外 HTTP 错误」断言不放宽。
    if (url.pathname === '/jobs' || url.pathname === '/health') {
      // POST /jobs 返回 body.ok=false（仍 HTTP 200，不制造 404/502 噪声）：
      // 设计系统验收不启动真实构建，Studio 走可读错误提示路径而不打开构建中心抽屉，
      // 后续面板切换不被 dialog 遮挡。
      const body = url.pathname === '/health'
        ? { ok: true }
        : req.method === 'POST'
          ? { ok: false, code: 'E_TEST_BUILD_DISABLED', error: '设计系统验收环境不启动真实构建' }
          : { ok: true, jobs: [] };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
      return;
    }
    if (!url.pathname.endsWith('/images/')) { res.writeHead(404).end(); return; }
    const query = url.searchParams.get('q') || '';
    providerCalls.push(query);
    const delay = query === 'slow-race' ? 700 : query === 'timeout-case' ? 13000 : 10;
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      if (query === 'fail-case') { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'raw provider detail must not leak' })); return; }
      const id = query || 'empty';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ next: null, results: [{ id, title: `result:${id}`, url: 'https://example.test/image.png', thumbnail: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', license: 'CC0', source: 'mock' }] }));
    }, delay);
    res.on('close', () => clearTimeout(timer));
  });
  await new Promise((resolve) => mockProvider.listen(0, '127.0.0.1', resolve));
  oldOpenverseBase = process.env.CVS_OPENVERSE_BASE_URL;
  oldAllowPrivate = process.env.CVS_ALLOW_PRIVATE_PROVIDERS;
  process.env.CVS_OPENVERSE_BASE_URL = `http://127.0.0.1:${mockProvider.address().port}/v1`;
  process.env.CVS_ALLOW_PRIVATE_PROVIDERS = '1';
}

async function runBrowser() {
  check('找到可用 Chromium', Boolean(chromePath), chromePath || 'none');
  if (!chromePath) return;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u1-'));
  const projectSpec = structuredClone(fixtureSpec);
  const cardHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'assets/card-tiles.jpg'))).digest('hex').slice(0, 16);
  projectSpec.assets = [{ id: 'card-tiles', kind: 'image', path: 'assets/card-tiles.jpg', hash: cardHash, source: 'local', provider: null, meta: { title: 'Card tiles' } }];
  fs.writeFileSync(path.join(tempRoot, 'project.spec.json'), JSON.stringify(projectSpec, null, 2));
  fs.mkdirSync(path.join(tempRoot, 'assets'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'assets/card-tiles.jpg'), path.join(tempRoot, 'assets/card-tiles.jpg'));
  // 概览页的 12 张画风案例图走 /assets/catalog/*.png（包内 UI 资产）。
  // 临时项目根此前只带 card-tiles.jpg，导致 12 个 404 污染 console-error 断言；
  // 把包内 catalog 复制进临时根模拟完整项目根（未放宽「0 个 404」断言）。
  fs.cpSync(path.join(ROOT, 'assets/catalog'), path.join(tempRoot, 'assets/catalog'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'templates'), path.join(tempRoot, 'templates'), { recursive: true });
  await startMockProvider();
  const mockApiTarget = `http://127.0.0.1:${mockProvider.address().port}`;
  server = createUiServer(tempRoot, { apiTarget: mockApiTarget });
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'no-preference' });
  const page = await context.newPage();
  page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
  page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`));
  page.on('response', (response) => {
    if (response.url().includes('/shared/fonts/')) fontResponses.push({ status: response.status(), url: response.url() });
    const expected = response.url().includes('fail-case') || (response.status() === 404 && response.url().endsWith('/api/projects/default')) || (expectedProjectFailure && response.url().endsWith('/api/projects/default'));
    if (response.status() >= 400 && !expected) browserErrors.push(`http ${response.status()}: ${response.url()}`);
  });
  page.on('request', (request) => {
    if (request.url().includes('/api/studio/video') && request.method() === 'POST') videoRequests.push(request.postDataJSON());
  });

  section('Studio API 关键词兼容');
  const queryCompat = await fetch(`${baseUrl}/api/studio/assets?provider=openverse&query=server-query-keyword&page=1&pageSize=2`);
  const legacyCompat = await fetch(`${baseUrl}/api/studio/assets?provider=openverse&q=legacy-q-keyword&page=1&pageSize=2`);
  check('服务端接受 query 并到达 Provider', queryCompat.status === 200 && providerCalls.includes('server-query-keyword'), providerCalls.join(','));
  check('服务端兼容旧 q 并到达 Provider', legacyCompat.status === 200 && providerCalls.includes('legacy-q-keyword'), providerCalls.join(','));

  section('Chromium 工作台与概览');
  await page.goto(`${baseUrl}/app/`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  check('首页 CVSUI 已初始化', await page.evaluate(() => Boolean(window.CVSUI)));
  check('持久工作台 10 个导航入口与创作表单可达', await page.locator('.workspace-nav__item[data-route]').count() === 10 && await page.locator('#briefComposer').isVisible());
  check('首页使用共享字体栈', await page.evaluate(() => getComputedStyle(document.body).fontFamily.includes('CVS UI Sans')));
  const contrast = await page.evaluate(() => {
    const parse = (value) => value.match(/[\d.]+/g).slice(0, 3).map(Number);
    const lum = (rgb) => rgb.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const fg = lum(parse(getComputedStyle(document.body).color));
    const bg = lum(parse(getComputedStyle(document.body).backgroundColor));
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  });
  check('首页正文对比度达到 AA', contrast >= 4.5, contrast.toFixed(2));
  await assertNoOverflow(page, '工作台 1440×900');
  const homeShot = path.join(EVIDENCE, 'workspace-1440.jpg');
  await page.screenshot({ path: homeShot, type: 'jpeg', quality: 80 });
  screenshots.push(homeShot);

  const briefBefore = await page.evaluate(() => ({ shadow: getComputedStyle(document.querySelector('.workspace-composer')).boxShadow, border: getComputedStyle(document.querySelector('.workspace-composer')).borderTopColor }));
  await page.focus('#workspaceBrief');
  const briefFocus = await page.evaluate(() => {
    const input = document.querySelector('#workspaceBrief');
    const form = document.querySelector('.workspace-composer');
    const a = getComputedStyle(input);
    const b = getComputedStyle(form);
    return { outline: a.outlineStyle, shadow: a.boxShadow, formShadow: b.boxShadow, border: b.borderTopColor };
  });
  check('工作台一句话输入框有可见 focus ring', briefFocus.outline !== 'none' || briefFocus.shadow !== 'none' || briefFocus.formShadow !== briefBefore.shadow || briefFocus.border !== briefBefore.border, JSON.stringify({ before: briefBefore, after: briefFocus }));

  await page.goto(`${baseUrl}/app/overview/`, { waitUntil: 'networkidle' });
  check('概览 8 个 surface 卡片可达', await page.locator('a.card').count() === 8);
  await page.click('.topnav a[href="/app/overview/#surfaces"]');
  await page.waitForTimeout(350);
  const anchorPosition = await page.evaluate(() => ({ section: document.querySelector('#surfaces').getBoundingClientRect().top, bar: document.querySelector('.topbar').getBoundingClientRect().bottom }));
  check('概览锚点不被 sticky 顶栏遮挡', anchorPosition.section >= anchorPosition.bar - 1, JSON.stringify(anchorPosition));

  await page.click('[data-theme-toggle]');
  check('主题切换写入 localStorage 与 color-scheme', await page.evaluate(() => document.documentElement.dataset.theme === 'light' && localStorage.getItem('cvs-theme') === 'light' && getComputedStyle(document.documentElement).colorScheme === 'light'));
  const stageContrast = await page.evaluate(() => {
    const parse = (value) => {
      const nums = value.match(/[\d.]+/g).map(Number);
      return nums.length >= 3 ? nums.slice(0, 3) : [0, 0, 0];
    };
    const lum = (rgb) => rgb.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const background = (node) => {
      let current = node;
      while (current) {
        const color = getComputedStyle(current).backgroundColor;
        if (color && color !== 'transparent' && !/^rgba\([^)]*,\s*0\)$/.test(color)) return color;
        current = current.parentElement;
      }
      return 'rgb(255,255,255)';
    };
    return ['.proof-title', '.proof-meta'].map((selector) => {
      const node = document.querySelector(selector);
      const fg = lum(parse(getComputedStyle(node).color));
      const bg = lum(parse(background(node)));
      return { selector, ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) };
    });
  });
  check('亮色主题舞台证明区文字达到 AA', stageContrast.every((item) => item.ratio >= 4.5), JSON.stringify(stageContrast));
  const homeLightShot = path.join(EVIDENCE, 'home-light-1440.jpg');
  await page.screenshot({ path: homeLightShot, type: 'jpeg', quality: 80 });
  screenshots.push(homeLightShot);
  await page.click('[data-theme-toggle]');
  await page.keyboard.press('Control+k');
  check('Ctrl/⌘+K 打开命令面板', await page.locator('#cv-command').evaluate((dialog) => dialog.open));
  await page.keyboard.press('Escape');
  check('Esc 关闭命令面板', await page.locator('#cv-command').evaluate((dialog) => !dialog.open));
  await page.keyboard.press('Meta+k');
  check('Meta+⌘K 打开命令面板', await page.locator('#cv-command').evaluate((dialog) => dialog.open));
  const commandA11y = await page.evaluate(() => {
    const input = document.querySelector('#cv-command input');
    const list = document.querySelector('#cv-command [role="listbox"]');
    const active = input.getAttribute('aria-activedescendant');
    return { role: input.getAttribute('role'), controls: input.getAttribute('aria-controls'), listId: list?.id, active, activeExists: Boolean(active && document.getElementById(active)), focus: document.activeElement === input };
  });
  check('命令面板 combobox/listbox/activedescendant 契约正确', commandA11y.role === 'combobox' && commandA11y.controls === commandA11y.listId && commandA11y.activeExists && commandA11y.focus, JSON.stringify(commandA11y));
  await page.keyboard.press('ArrowDown');
  const commandArrow = await page.evaluate(() => ({ active: document.querySelector('#cv-command input').getAttribute('aria-activedescendant'), focus: document.activeElement === document.querySelector('#cv-command input') }));
  check('方向键在 input 上稳定更新 active option 且不移走焦点', commandArrow.active !== commandA11y.active && commandArrow.focus, JSON.stringify(commandArrow));
  const commandFocus = await page.evaluate(() => {
    const input = document.querySelector('#cv-command input');
    const wrap = document.querySelector('.cv-command__search');
    return { outline: getComputedStyle(input).outlineStyle, shadow: getComputedStyle(input).boxShadow, wrapShadow: getComputedStyle(wrap).boxShadow };
  });
  check('命令面板搜索框有可见 focus ring', commandFocus.outline !== 'none' || commandFocus.shadow !== 'none' || commandFocus.wrapShadow !== 'none', JSON.stringify(commandFocus));
  const commandShot = path.join(EVIDENCE, 'command-palette-1440.jpg');
  await page.screenshot({ path: commandShot, type: 'jpeg', quality: 80 });
  screenshots.push(commandShot);
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'popover-trigger';
    button.type = 'button';
    button.dataset.popoverTarget = 'test-popover';
    button.textContent = 'Popover trigger';
    const popover = document.createElement('div');
    popover.id = 'test-popover';
    popover.className = 'cv-popover';
    popover.setAttribute('popover', 'auto');
    popover.textContent = 'Native popover content';
    document.body.append(button, popover);
  });
  await page.click('#popover-trigger');
  check('Popover 通过原生 API 真实打开', await page.locator('#test-popover').evaluate((node) => node.matches(':popover-open')));
  await page.click('#popover-trigger');
  check('Popover 可通过同一触发器关闭', await page.locator('#test-popover').evaluate((node) => !node.matches(':popover-open')));
  await page.evaluate(() => { HTMLDialogElement.prototype.showModal = undefined; });
  await page.click('[data-command-open]');
  check('dialog 不支持时命令面板回退为可访问浮层', await page.locator('#cv-command').evaluate((dialog) => typeof dialog.showModal !== 'function' && dialog.open && dialog.classList.contains('cv-dialog--fallback')));
  await page.waitForFunction(() => document.activeElement === document.querySelector('#cv-command input'));
  await page.keyboard.press('Escape');
  check('回退浮层可由 Esc 关闭', await page.locator('#cv-command').evaluate((dialog) => !dialog.open));
  await page.evaluate(() => window.CVSUI.toast('设计系统测试', { duration: 80 }));
  check('Toast 堆叠与 live region 可用', await page.locator('.cv-toast').count() > 0 && await page.locator('.cv-toast').first().getAttribute('role') === 'status');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check('减少动态效果时动效 token 降为 1ms', await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--dur-fast').trim() === '1ms'));
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  section('Chromium Studio 六面板');
  await page.route('**/api/projects/default', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });
  await page.goto(`${baseUrl}/app/studio/`, { waitUntil: 'domcontentloaded' });
  const loadingControls = await page.evaluate(() => ({
    preset: document.querySelector('#presetGrid .preset')?.disabled,
    reset: document.querySelector('#resetFilters')?.disabled,
    lut: document.querySelector('#lutImport')?.disabled,
    flow: document.querySelector('#planFlow')?.disabled,
    asset: document.querySelector('#assetSearch')?.disabled,
  }));
  check('项目载入前滤镜/资产/工作流控件禁用', Object.values(loadingControls).every((value) => value === true), JSON.stringify(loadingControls));
  await page.unroute('**/api/projects/default');
  await page.waitForFunction(() => document.querySelector('#projectName')?.textContent !== '载入中…');
  await page.evaluate(() => document.fonts.ready);
  check('Studio CVSUI 已初始化', await page.evaluate(() => Boolean(window.CVSUI)));
  check('Studio 载入统一项目', (await page.locator('#projectName').textContent()).trim() === fixtureSpec.meta.title);
  check('Studio 六面板按钮存在（含 AI 助手）', await page.locator('.nav-item[data-panel]').count() === 6);
  check('Studio 全局项目状态条存在', await page.locator('.project-status').count() === 1);

  section('素材搜索竞态、取消、超时与错误');
  await page.fill('#assetQuery', 'slow-race');
  await page.click('#assetSearch');
  await page.fill('#assetQuery', 'fast-race');
  await page.click('#assetSearch');
  await page.waitForTimeout(950);
  const firstAssetTitle = (await page.locator('#assetGrid .asset-title').first().textContent()).trim();
  check('旧搜索请求不得覆盖新结果', firstAssetTitle === 'result:fast-race', firstAssetTitle);
  check('客户端关键词到达 Provider', providerCalls.includes('slow-race') && providerCalls.includes('fast-race'), providerCalls.join(','));
  const failureRoute = /\/api\/studio\/assets\?.*fail-case/;
  await page.route(failureRoute, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'raw provider detail must not leak' }) }));
  await page.fill('#assetQuery', 'fail-case');
  await page.click('#assetSearch');
  await page.waitForTimeout(700);
  const searchFailure = await page.locator('#assetStatus').textContent();
  check('搜索失败显示可读文案且不泄漏原始错误', searchFailure.includes('暂时不可用') && !searchFailure.includes('raw provider detail'), searchFailure);
  await page.unroute(failureRoute);
  await page.fill('#assetQuery', 'timeout-case');
  await page.click('#assetSearch');
  await page.waitForTimeout(13200);
  check('搜索超时自动中止并给出提示', (await page.locator('#assetStatus').textContent()).includes('超时'), await page.locator('#assetStatus').textContent());

  section('未保存保护、Zoom 与预设焦点');
  // 自动保存（900ms）在慢机器上可能抢在 reload/confirm 断言前落盘并清掉 dirty，
  // 让未保存保护断言变成时序竞态。这里把 PUT 保存请求闸住（不伪造响应、不放宽断言），
  // 使 dirty 在整个未保存保护段落内确定性地保持为 true。
  let releaseSavePut = null;
  const savePutGate = new Promise((resolve) => { releaseSavePut = resolve; });
  const holdSavePut = async (route) => {
    if (route.request().method() === 'PUT') { await savePutGate; await route.continue().catch(() => {}); return; }
    await route.continue();
  };
  // PUT 带 ?version= 查询串，glob '**/api/projects/default' 不匹配，需用正则。
  const projectRoutePattern = /\/api\/projects\/default(\?|$)/;
  await page.route(projectRoutePattern, holdSavePut);
  await page.click('.nav-item[data-panel="filters"]');
  await page.waitForTimeout(280);
  await page.evaluate(() => { window.__presetBefore = document.querySelector('#presetGrid .preset'); window.__presetBefore.focus(); });
  await page.evaluate(() => window.__presetBefore.click());
  const presetState = await page.evaluate(() => ({ same: document.querySelector('#presetGrid .preset') === window.__presetBefore, focused: document.activeElement === document.querySelector('#presetGrid .preset'), dirty: document.querySelector('#saveState').textContent.includes('未保存') }));
  check('点击滤镜预设不重建网格并保留焦点', presetState.same && presetState.focused, JSON.stringify(presetState));
  check('编辑滤镜后进入未保存状态', presetState.dirty, await page.locator('#saveState').textContent());
  await page.locator('.cv-toast__close').evaluateAll((buttons) => buttons.forEach((button) => button.click()));
  const dirtyShot = path.join(EVIDENCE, 'studio-dirty-1440.jpg');
  await page.screenshot({ path: dirtyShot, type: 'jpeg', quality: 80 });
  screenshots.push(dirtyShot);
  const beforeUnload = await page.evaluate(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; });
  check('dirty 时 beforeunload 拦截关闭/重载', beforeUnload === true);
  await page.evaluate(() => { window.__dirtyReloadMarker = 'kept'; });
  let browserReloadDialog = false;
  page.once('dialog', async (dialog) => { browserReloadDialog = true; await dialog.dismiss(); });
  try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 1500 }); } catch { /* dismissed beforeunload aborts Playwright reload */ }
  check('真实浏览器 reload 被 dirty 拦截且稿件保留', browserReloadDialog && await page.evaluate(() => window.__dirtyReloadMarker === 'kept'));
  let reloadConfirmed = false;
  page.once('dialog', async (dialog) => { reloadConfirmed = true; await dialog.dismiss(); });
  await page.evaluate(() => { window.__reloadCancelMarker = 'kept'; });
  await page.click('#reloadProject');
  await page.waitForTimeout(120);
  const reloadStateText = await page.locator('#saveState').textContent();
  // 自动保存可能已进入「保存中…」（仍处于未保存态），取消重载后稿件标记必须保留。
  const reloadCancelledIntact = await page.evaluate(() => window.__reloadCancelMarker === 'kept');
  check('dirty 时点击重载先确认且取消不丢稿', reloadConfirmed && /未保存|保存中/.test(reloadStateText) && reloadCancelledIntact, `${reloadStateText} marker=${reloadCancelledIntact}`);
  releaseSavePut();
  await page.unroute(projectRoutePattern, holdSavePut);
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true })));
  // PUT 保存是异步的：慢 runner 上 300ms 固定等待不够（nightly 实测偶发把已完成的保存判成失败）。
  // 轮询到「已保存」或 3s 超时；断言仍是「快捷键确实触发保存」，超时后才走按钮兜底。
  await page.waitForFunction(() => document.querySelector('#saveState').textContent.includes('已保存'), null, { timeout: 3000 }).catch(() => {});
  const metaSaved = (await page.locator('#saveState').textContent()).includes('已保存');
  check('Meta+⌘S 保存项目', metaSaved, await page.locator('#saveState').textContent());
  if (!metaSaved) await page.click('#saveProject');
  await page.waitForFunction(() => document.querySelector('#saveState').textContent.includes('已保存'));

  await page.click('.nav-item[data-panel="video"]');
  await page.waitForTimeout(280);
  await page.fill('#videoDuration', '1');
  await page.fill('#videoFps', '5');
  await page.fill('#videoZoom', '0.37');
  await page.click('#generateVideo');
  await page.waitForFunction(() => document.querySelector('#videoStatus').textContent.includes('完成'), null, { timeout: 30000 });
  check('Zoom 真实进入 Motion Provider 请求', videoRequests.some((payload) => payload.zoom === 0.37), JSON.stringify(videoRequests));
  const videoMeta = await page.locator('#videoMeta').textContent();
  check('Motion Provider 执行元数据保留 Zoom', videoMeta.includes('0.37'), videoMeta);

  await page.click('#buildProject');
  check('构建入口占位给出明确反馈', (await page.locator('.cv-toast').last().textContent()).includes('构建中心'));
  await page.locator('.cv-toast__close').evaluateAll((buttons) => buttons.forEach((button) => button.click()));
  for (const panel of ['assets', 'image', 'filters', 'video', 'flow', 'agent']) {
    await page.click(`.nav-item[data-panel="${panel}"]`);
    await page.waitForTimeout(280);
    check(`Studio ${panel} 面板可切换`, await page.locator(`.panel[data-panel="${panel}"]`).evaluate((node) => node.classList.contains('active')));
    await assertNoOverflow(page, `Studio ${panel} 1440×900`);
    const shot = path.join(EVIDENCE, `studio-${panel}-1440.jpg`);
    await page.screenshot({ path: shot, type: 'jpeg', quality: 80 });
    screenshots.push(shot);
  }

  section('亮色主题、placeholder 与禁用态');
  await page.click('[data-theme-toggle]');
  await page.click('.nav-item[data-panel="image"]');
  await page.waitForTimeout(280);
  const studioStageContrast = await page.evaluate(() => {
    const parse = (value) => value.match(/[\d.]+/g).slice(0, 3).map(Number);
    const lum = (rgb) => rgb.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const stage = lum(parse(getComputedStyle(document.querySelector('.image-stage')).backgroundColor));
    return ['.image-stage .cv-empty__title', '.image-stage .cv-empty__text', '.video-stage .cv-empty__title', '.video-stage .cv-empty__text'].map((selector) => {
      const node = document.querySelector(selector);
      const fg = lum(parse(getComputedStyle(node).color));
      return { selector, ratio: (Math.max(fg, stage) + 0.05) / (Math.min(fg, stage) + 0.05) };
    });
  });
  check('亮色主题图像/视频空态文字使用舞台前景色并达到 AA', studioStageContrast.every((item) => item.ratio >= 4.5), JSON.stringify(studioStageContrast));
  const studioLightShot = path.join(EVIDENCE, 'studio-light-image-1440.jpg');
  await page.screenshot({ path: studioLightShot, type: 'jpeg', quality: 80 });
  screenshots.push(studioLightShot);
  await page.click('.nav-item[data-panel="assets"]');
  await page.waitForTimeout(280);
  const placeholder = await page.evaluate(() => {
    const input = document.querySelector('#assetQuery');
    const parse = (value) => value.match(/[\d.]+/g).slice(0, 3).map(Number);
    const lum = (rgb) => rgb.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const color = getComputedStyle(input, '::placeholder').color;
    const bg = getComputedStyle(input).backgroundColor;
    const fg = lum(parse(color)); const back = lum(parse(bg));
    return { color, bg, ratio: (Math.max(fg, back) + 0.05) / (Math.min(fg, back) + 0.05) };
  });
  check('placeholder 对比度达到 AA', placeholder.ratio >= 4.5, JSON.stringify(placeholder));
  await page.evaluate(() => { document.querySelector('#assetSearch').disabled = true; });
  await page.waitForTimeout(180);
  const disabled = await page.evaluate(() => { const style = getComputedStyle(document.querySelector('#assetSearch')); return { color: style.color, background: style.backgroundColor, opacity: style.opacity }; });
  await page.evaluate(() => { document.querySelector('#assetSearch').disabled = false; });
  check('disabled 颜色与 placeholder 分离且不靠透明度', disabled.color !== placeholder.color && disabled.opacity === '1' && disabled.background !== 'rgba(0, 0, 0, 0)', JSON.stringify(disabled));
  await page.click('[data-theme-toggle]');

  section('项目载入失败恢复');
  expectedProjectFailure = true;
  await page.route('**/api/projects/default', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'mock project read failure' }) }));
  await page.goto(`${baseUrl}/app/studio/`, { waitUntil: 'networkidle' });
  expectedProjectFailure = false;
  const failureState = await page.evaluate(() => ({ errorVisible: Boolean(document.querySelector('#projectError') && !document.querySelector('#projectError').hidden), presetDisabled: document.querySelector('#presetGrid .preset')?.disabled, flowDisabled: document.querySelector('#planFlow')?.disabled, retry: Boolean(document.querySelector('#retryProject')) }));
  check('项目载入失败显示恢复路径且控件保持禁用', failureState.errorVisible && failureState.presetDisabled && failureState.flowDisabled && failureState.retry, JSON.stringify(failureState));
  await page.unroute('**/api/projects/default');
  if (failureState.retry) {
    await page.click('#retryProject');
    await page.waitForFunction(() => document.querySelector('#projectName')?.textContent !== '载入中…' && document.querySelector('#projectName')?.textContent !== '未命名项目');
    check('点击重试可恢复已保存项目', (await page.locator('#projectName').textContent()).trim() === fixtureSpec.meta.title);
  }

  section('空工作区 404 与示例状态');
  emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u1-empty-'));
  emptyServer = createUiServer(emptyRoot, { apiTarget: mockApiTarget });
  const emptyPort = await listen(emptyServer);
  const emptyPage = await context.newPage();
  emptyPage.on('console', (message) => {
    if (message.type() !== 'error') return;
    // 空工作区读取 /api/projects/default 的预期 404 由 response 监听器放行；
    // Chromium 同时会打一条通用 "Failed to load resource" console error，
    // 仅在 location 指向该端点且文本为 404 时放行，其余错误仍计入。
    const locationUrl = message.location()?.url || '';
    if (message.text().includes('404') && locationUrl.endsWith('/api/projects/default')) return;
    browserErrors.push(`empty console: ${message.text()}`);
  });
  emptyPage.on('pageerror', (error) => browserErrors.push(`empty pageerror: ${error.message}`));
  emptyPage.on('response', (response) => { if (response.status() >= 400 && !(response.status() === 404 && response.url().endsWith('/api/projects/default'))) browserErrors.push(`empty http ${response.status()}: ${response.url()}`); });
  await emptyPage.goto(`http://127.0.0.1:${emptyPort}/app/studio/`, { waitUntil: 'networkidle' });
  const emptyState = await emptyPage.evaluate(() => ({ name: document.querySelector('#projectName').textContent.trim(), save: document.querySelector('#saveState').textContent.trim(), error: Boolean(document.querySelector('#projectError') && !document.querySelector('#projectError').hidden), presetDisabled: document.querySelector('#presetGrid .preset')?.disabled, example: Boolean(document.querySelector('#loadExampleProject')) }));
  check('空工作区不回退示例且明确未保存/无项目', emptyState.name === '未命名项目' && emptyState.save.includes('未保存') && emptyState.save.includes('无项目') && !emptyState.save.includes('已保存'), JSON.stringify(emptyState));
  check('空工作区显示创建/示例恢复路径', emptyState.error && emptyState.example && emptyState.presetDisabled, JSON.stringify(emptyState));
  const emptyShot = path.join(EVIDENCE, 'studio-empty-1440.jpg');
  await emptyPage.screenshot({ path: emptyShot, type: 'jpeg', quality: 80 });
  screenshots.push(emptyShot);
  if (emptyState.example) {
    await emptyPage.click('#loadExampleProject');
    await emptyPage.waitForFunction(() => document.querySelector('#projectName').textContent.includes('纯代码卡点视频'));
    const exampleState = await emptyPage.evaluate(() => ({ save: document.querySelector('#saveState').textContent.trim(), presetDisabled: document.querySelector('#presetGrid .preset')?.disabled }));
    check('示例必须显式载入并标记示例·未保存', exampleState.save.includes('示例') && exampleState.save.includes('未保存') && !exampleState.presetDisabled, JSON.stringify(exampleState));
    check('载入示例不会自动写项目文件', !fs.existsSync(path.join(emptyRoot, 'project.spec.json')));
  }
  const exampleShot = path.join(EVIDENCE, 'studio-example-1440.jpg');
  await emptyPage.screenshot({ path: exampleShot, type: 'jpeg', quality: 80 });
  screenshots.push(exampleShot);
  await emptyPage.close();

  section('响应式与 console');
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(viewport);
    await page.goto(`${baseUrl}/app/`, { waitUntil: 'networkidle' });
    await assertNoOverflow(page, `首页 ${viewport.width}×${viewport.height}`);
    await page.goto(`${baseUrl}/app/studio/`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.querySelector('#projectName')?.textContent !== '载入中…');
    for (const panel of ['assets', 'image', 'filters', 'video', 'flow', 'agent']) {
      await page.click(`.nav-item[data-panel="${panel}"]`);
      await page.waitForTimeout(60);
      await assertNoOverflow(page, `Studio ${panel} ${viewport.width}×${viewport.height}`);
    }
  }
  check('外部项目根字体从包内回退且 0 个 404', fontResponses.length > 0 && fontResponses.every((item) => item.status === 200), JSON.stringify(fontResponses));
  check('T 的五组 UI 子集全部真实请求且 200', uiFontFiles.every((file) => fontResponses.some((item) => item.url.endsWith(`/shared/fonts/ui/${file}`) && item.status === 200)), JSON.stringify(fontResponses.filter((item) => item.url.includes('/shared/fonts/ui/'))));
  check('外部项目根不请求 Noto 全量 shard', fontResponses.every((item) => !/noto-sans-sc-noto-sans-sc-/.test(item.url)), JSON.stringify(fontResponses));
  check('console error / pageerror / HTTP 错误为 0', browserErrors.length === 0, browserErrors.join(' | '));
  await context.close();
}

try {
  await runBrowser();
} catch (error) {
  check('浏览器验收执行完成', false, error && error.stack || String(error));
} finally {
  if (browser) await browser.close();
  if (server) await close(server);
  if (emptyServer) await close(emptyServer);
  if (mockProvider) await new Promise((resolve) => mockProvider.close(() => resolve()));
  if (oldOpenverseBase === undefined) delete process.env.CVS_OPENVERSE_BASE_URL; else process.env.CVS_OPENVERSE_BASE_URL = oldOpenverseBase;
  if (oldAllowPrivate === undefined) delete process.env.CVS_ALLOW_PRIVATE_PROVIDERS; else process.env.CVS_ALLOW_PRIVATE_PROVIDERS = oldAllowPrivate;
  if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
  if (emptyRoot) fs.rmSync(emptyRoot, { recursive: true, force: true });
}

const report = {
  command: 'node scripts/test-ui-design-system.mjs',
  passed,
  failed,
  total: passed + failed,
  consoleErrors: browserErrors,
  fontResponses,
  providerCalls,
  videoRequests,
  overflow,
  screenshots: screenshots.map((file) => path.relative(ROOT, file)),
  failures,
};
fs.writeFileSync(path.join(EVIDENCE, 'browser-report.json'), JSON.stringify(report, null, 2) + '\n');
if (failures.length) console.log(`FAILED_CHECKS: ${failures.map((item) => item.name).join(' | ')}`);
console.log(`\n${passed} passed, ${failed} failed`);
console.log(`Ran ${passed + failed} tests`);
process.exit(failed ? 1 : 0);
