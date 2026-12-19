#!/usr/bin/env node
/**
 * test-studio-agent-ui.mjs — 真浏览器 + 真模型：Studio「AI 助手」面板端到端验收（live）。
 *
 * 需要环境变量（缺任一则 SKIP 退出 0）：
 *   CVS_LLM_BASE_URL / CVS_LLM_MODEL / CVS_LLM_API_KEY / CVS_LLM_PROVIDER（可选）
 * 外加本机 Chrome/Edge 与 playwright-core（仓内已装）。
 *
 * 覆盖：面板启用态 → 输入提示 → 生成预览(diff) → 应用到项目 → 自动保存落盘 →
 *       快捷指令 chip 再次生成 → 丢弃不改盘 → 0 console error / 0 HTTP 4xx-5xx。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
if (!process.env.CVS_LLM_BASE_URL || !process.env.CVS_LLM_MODEL) {
  console.log('[live-ui] SKIP: set CVS_LLM_BASE_URL + CVS_LLM_MODEL (+ CVS_LLM_API_KEY) to run');
  process.exit(0);
}
const { chromium } = await import('playwright-core');
const { createUiServer } = await import('../app/ui/serve.mjs');
const { browserCandidates } = await import('../templates/cdp.mjs');
const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));

let passed = 0; let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-agent-ui-'));
fs.writeFileSync(path.join(tempRoot, 'project.spec.json'), JSON.stringify(fixture, null, 2) + '\n');
fs.cpSync(path.join(ROOT, 'templates'), path.join(tempRoot, 'templates'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'assets'), { recursive: true });
fs.cpSync(path.join(ROOT, 'assets/catalog'), path.join(tempRoot, 'assets/catalog'), { recursive: true });

const jobsStub = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, jobs: [] })); });
const jobsPort = await new Promise((resolve) => jobsStub.listen(0, '127.0.0.1', () => resolve(jobsStub.address().port)));
const server = createUiServer(tempRoot, { apiTarget: 'http://127.0.0.1:' + jobsPort });
const port = await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const baseUrl = `http://127.0.0.1:${port}`;
const chromePath = browserCandidates()[0];
check('found Chrome/Edge executable', Boolean(chromePath), chromePath || 'none');

let browser; let page;
const errors = [];
if (chromePath) {
  browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('response', (r) => { if (r.status() >= 400) errors.push(`http ${r.status()}: ${r.url()}`); });
}

try {
  await page.goto(`${baseUrl}/app/studio/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#projectName')?.textContent !== '载入中…', null, { timeout: 20000 });
  await page.click('.nav-item[data-panel="agent"]');
  await page.waitForFunction(() => /已启用|未配置/.test(document.querySelector('#agentBadge')?.textContent || ''), null, { timeout: 10000 });
  const badge = (await page.locator('#agentBadge').textContent()).trim();
  check('AI 助手面板显示已启用（真模型配置生效）', /已启用/.test(badge), badge);

  // 1) 输入提示 → 生成预览
  const prompt = '把第一轮标题改成「浏览器实测」，主题换成 aqua-morandi，整体时长缩短到 24 秒';
  await page.fill('#agentMessage', prompt);
  const t0 = Date.now();
  await page.click('#agentPlan');
  await page.waitForFunction(() => /已生成|未通过校验/.test(document.querySelector('#agentStatus')?.textContent || ''), null, { timeout: 120000 });
  const elapsed = Date.now() - t0;
  const status = (await page.locator('#agentStatus').textContent()).trim();
  check('真实模型生成修改预览成功', /已生成/.test(status), `${elapsed}ms · ${status}`);
  const diffText = await page.locator('#agentDiff').innerText();
  check('预览 diff 含 标题/主题/时长 三处改动', diffText.includes('浏览器实测') && diffText.includes('aqua-morandi') && diffText.includes('24'), diffText.replace(/\s+/g, ' ').slice(0, 220));
  check('应用按钮已可用', await page.locator('#agentApply').isEnabled());

  // 2) 应用 → 自动保存落盘
  await page.click('#agentApply');
  await page.waitForFunction(() => /已应用/.test(document.querySelector('#agentStatus')?.textContent || ''), null, { timeout: 15000 });
  await page.waitForFunction(() => /已保存/.test(document.querySelector('#saveState')?.textContent || ''), null, { timeout: 15000 });
  const onDisk = JSON.parse(fs.readFileSync(path.join(tempRoot, 'project.spec.json'), 'utf8'));
  const st = onDisk.structure || {};
  const total = Number(st.opening) + onDisk.rounds.length * Number(st.round) + Number(st.moreCard) + Number(st.flash?.count || 0) * Number(st.flash?.each || 0) + Number(st.ending);
  check('落盘：第一轮标题已改', onDisk.rounds[0].style.copy.title === '浏览器实测', onDisk.rounds[0].style.copy.title);
  check('落盘：主题已改', onDisk.look.theme === 'aqua-morandi', onDisk.look.theme);
  check('落盘：时长 24s 且结构总和精确匹配', Number(onDisk.format.duration) === 24 && Math.abs(total - 24) < 1e-6, `duration=${onDisk.format.duration} total=${total}`);
  check('保存状态条显示已保存', /已保存/.test(await page.locator('#saveState').textContent()));

  // 3) 快捷指令 chip（第二次真模型调用）→ 丢弃不改盘
  const beforeChip = fs.readFileSync(path.join(tempRoot, 'project.spec.json'), 'utf8');
  await page.click('[data-agent-suggest="整体时长缩短到 15 秒"]');
  await page.waitForFunction(() => /已生成|未通过校验/.test(document.querySelector('#agentStatus')?.textContent || ''), null, { timeout: 120000 });
  const chipStatus = (await page.locator('#agentStatus').textContent()).trim();
  const chipDiff = await page.locator('#agentDiff').innerText();
  check('快捷指令 chip 触发真实生成并给出 15 秒预览', /已生成/.test(chipStatus) && chipDiff.includes('15'), `${chipStatus} · ${chipDiff.replace(/\s+/g, ' ').slice(0, 160)}`);
  await page.click('#agentDiscard');
  await wait(600);
  check('丢弃后磁盘未变化', fs.readFileSync(path.join(tempRoot, 'project.spec.json'), 'utf8') === beforeChip);

  // 4) console/HTTP 干净
  check('console error / pageerror / HTTP≥400 为 0', errors.length === 0, errors.slice(0, 4).join(' | '));
} catch (error) {
  check('live UI flow completed', false, error.message);
  console.log((await page?.locator('#agentStatus').textContent().catch(() => '')) || '');
} finally {
  if (browser) await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await new Promise((r) => jobsStub.close(r));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
