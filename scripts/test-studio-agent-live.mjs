#!/usr/bin/env node
/**
 * test-studio-agent-live.mjs — 用真实 LLM 端点跑 Studio Agent 全链路（live，非单测）。
 *
 * 需要环境变量（缺任一则 SKIP 退出 0）：
 *   CVS_LLM_BASE_URL   例如 http://127.0.0.1:3425（magpie）或任意 OpenAI/Anthropic 兼容网关
 *   CVS_LLM_MODEL      例如 openai-next/deepseek-v4.1-flash-1214
 *   CVS_LLM_API_KEY    例如 magpie（ollama 可免）
 *   CVS_LLM_PROVIDER   anthropic | openai | ollama（默认按 baseUrl/openai）
 *
 * 流程：临时项目根写入 mini-41s spec → 启动真实 Studio API 路由 → GET /api/studio/agent
 * → POST /api/studio/agent/plan（真实模型）→ 断言 valid + ops + diff → POST /api/studio/agent/apply
 * → 断言 candidateSpec 合法且磁盘未被改写。
 * 退出码：0 通过 · 1 失败 · 0 SKIP（无环境变量）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const { createStudioHandler } = await import(new URL('../server/studio-api.mjs', import.meta.url).href);

if (!process.env.CVS_LLM_BASE_URL || !process.env.CVS_LLM_MODEL) {
  console.log('[live] SKIP: set CVS_LLM_BASE_URL + CVS_LLM_MODEL (+ CVS_LLM_API_KEY) to run');
  process.exit(0);
}

const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-agent-live-'));
const specFile = path.join(projectRoot, 'project.spec.json');
fs.writeFileSync(specFile, JSON.stringify(fixture, null, 2) + '\n');
const beforeDisk = fs.readFileSync(specFile, 'utf8');

const server = await new Promise((resolve) => {
  const s = http.createServer(createStudioHandler(projectRoot));
  s.listen(0, '127.0.0.1', () => resolve({ s, url: `http://127.0.0.1:${s.address().port}` }));
});

let passed = 0; let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

try {
  const cfgRes = await fetch(`${server.url}/api/studio/agent`);
  const cfg = await cfgRes.json();
  check('GET /api/studio/agent enabled', cfgRes.status === 200 && cfg.enabled === true, `${cfg.provider}/${cfg.model}`);
  check('config never leaks key', !JSON.stringify(cfg).includes(String(process.env.CVS_LLM_API_KEY || '__none__')));

  const prompt = '把第一轮标题改成「一句话成片」，主题换成 coral-noir，整体时长缩短到 20 秒';
  const t0 = Date.now();
  const planRes = await fetch(`${server.url}/api/studio/agent/plan`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: prompt }),
  });
  const plan = await planRes.json();
  const ms = Date.now() - t0;
  check('POST /api/studio/agent/plan HTTP 200 + ok', planRes.status === 200 && plan.ok === true, `${ms}ms`);
  const r = plan.result || {};
  check('plan result.valid', r.valid === true, JSON.stringify(r.issues || []).slice(0, 200));
  check('plan returned ops', Array.isArray(r.ops) && r.ops.length >= 1, `${(r.ops || []).length} op(s): ${(r.ops || []).map((o) => `${o.op || 'set'} ${o.path}=${JSON.stringify(o.value)}`).join(' | ').slice(0, 300)}`);
  check('plan has readable diff', Array.isArray(r.diff) && r.diff.length === (r.ops || []).length && r.diff.every((d) => 'before' in d || 'after' in d));
  const diffText = (r.diff || []).map((d) => `${d.path}: ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}`).join('\n  ');
  console.log('  summary:', r.summary || '(none)');
  console.log('  diff:\n  ' + (diffText || '(empty)'));

  const titleChanged = (r.diff || []).some((d) => String(d.path).includes('style.copy.title') && d.after === '一句话成片');
  const themeChanged = (r.candidateSpec?.look?.theme === 'coral-noir') || (r.diff || []).some((d) => d.path === 'look.theme' && d.after === 'coral-noir');
  const durationChanged = (Number(r.candidateSpec?.format?.duration) === 20) || (r.diff || []).some((d) => d.path === 'format.duration' && Number(d.after) === 20);
  check('model actually applied requested changes (title/theme/duration)', titleChanged && themeChanged && durationChanged, JSON.stringify({ titleChanged, themeChanged, durationChanged }));

  if (r.valid && r.ops?.length) {
    const applyRes = await fetch(`${server.url}/api/studio/agent/apply`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops: r.ops }),
    });
    const applied = await applyRes.json();
    check('POST /api/studio/agent/apply valid', applyRes.status === 200 && applied.ok === true && applied.result?.valid === true, JSON.stringify(applied.result?.issues || []).slice(0, 200));
    check('apply candidate matches diff', applied.result?.candidateSpec?.rounds?.[0]?.style?.copy?.title === (r.candidateSpec?.rounds?.[0]?.style?.copy?.title));
  } else {
    check('POST /api/studio/agent/apply skipped (no valid ops to apply)', false);
  }
  check('project.spec.json on disk untouched (no silent write)', fs.readFileSync(specFile, 'utf8') === beforeDisk);
} finally {
  await new Promise((res) => server.s.close(res));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
