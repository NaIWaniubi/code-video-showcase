#!/usr/bin/env node
/**
 * test-studio-agent.mjs — Studio BYO-LLM Agent：受控 spec ops 内核 + HTTP 路由回归。
 * 全部本地 fake LLM（127.0.0.1），不访问外网。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const {
  agentConfig, sanitizeOps, applySpecOps, extractJson, planAgentOps, validateCandidate, AgentError,
} = await import(new URL('../lib/llm/agent.mjs', import.meta.url).href);
const { createStudioHandler } = await import(new URL('../server/studio-api.mjs', import.meta.url).href);

let passed = 0; let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
const cleanEnv = { ...process.env };
const clearLlmEnv = () => { for (const k of Object.keys(process.env)) if (k.startsWith('CVS_LLM_')) delete process.env[k]; };

const modelReply = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: typeof obj === 'string' ? obj : JSON.stringify(obj) } }] }) });
const fakeFetch = (obj) => async () => modelReply(obj);

function startHttp(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

await test('agentConfig: 无 env → disabled；有 baseUrl+model → enabled（无 key 标记 requiresKey）', () => {
  clearLlmEnv();
  const off = agentConfig(process.env);
  assert.equal(off.enabled, false);
  const on = agentConfig({ CVS_LLM_BASE_URL: 'https://api.example.com/v1/', CVS_LLM_MODEL: 'm1', CVS_LLM_API_KEY: 'sk-secret' });
  assert.equal(on.enabled, true);
  assert.equal(on.provider, 'openai');
  assert.equal(on.baseUrl, 'https://api.example.com/v1');
  assert.equal(on.model, 'm1');
  assert.equal(on.hasKey, true);
  assert.equal(JSON.stringify(on).includes('sk-secret'), false, '配置对象绝不能包含 key');
  const ollama = agentConfig({ CVS_LLM_PROVIDER: 'ollama', CVS_LLM_MODEL: 'llama3' });
  assert.equal(ollama.enabled, true);
  assert.equal(ollama.requiresKey, false);
  assert.equal(ollama.baseUrl, 'http://127.0.0.1:11434/v1');
  const anthropic = agentConfig({ CVS_LLM_PROVIDER: 'anthropic', CVS_LLM_MODEL: 'claude-x', CVS_LLM_API_KEY: 'k' });
  assert.equal(anthropic.baseUrl, 'https://api.anthropic.com');
});

await test('sanitizeOps: 白名单根字段；拒绝越界/proto/非法 op/超量', () => {
  assert.deepEqual(sanitizeOps([{ path: 'look.theme', value: 'coral-noir' }]), [{ op: 'set', path: 'look.theme', value: 'coral-noir' }]);
  assert.throws(() => sanitizeOps([{ path: 'patches.0.x', value: 1 }]), (e) => e.code === 'E_AGENT_OP');
  assert.throws(() => sanitizeOps([{ path: 'look.__proto__.polluted', value: 1 }]), (e) => e.code === 'E_AGENT_OP');
  assert.throws(() => sanitizeOps([{ path: 'render.transition', op: 'exec', value: 'x' }]), (e) => e.code === 'E_AGENT_OP');
  assert.throws(() => sanitizeOps([{ path: 'meta.title' }]), (e) => e.code === 'E_AGENT_OP', 'set 必须带 value');
  assert.equal(sanitizeOps([{ path: 'meta.description', op: 'delete' }]).length, 1);
  assert.throws(() => sanitizeOps(Array.from({ length: 25 }, () => ({ path: 'meta.title', value: 'x' }))), (e) => e.code === 'E_AGENT_OP');
});

await test('applySpecOps: set/merge/delete 生成 diff；不改原 spec；坏路径收集 issues', () => {
  const before = JSON.stringify(fixture);
  const r = applySpecOps(fixture, [
    { path: 'rounds[id=r01].style.copy.title', value: '新标题' },
    { path: 'rounds[id=r02].card', op: 'merge', value: { keyword: '新关键词' } },
    { path: 'meta.description', op: 'delete' },
    { path: 'rounds[id=r99].style.copy.title', value: 'bad' },
  ]);
  assert.equal(JSON.stringify(fixture), before, '原 spec 不可变');
  assert.equal(r.applied.length, 3);
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0].path, 'rounds[id=r99].style.copy.title');
  assert.equal(r.applied[0].before, '扁平插画');
  assert.equal(r.applied[0].after, '新标题');
  assert.equal(r.spec.rounds[0].style.copy.title, '新标题');
  assert.equal(r.spec.rounds[1].card.keyword, '新关键词');
  assert.equal(r.spec.rounds[1].card.first, '想做', 'merge 保留未提及键');
  assert.equal(Object.prototype.hasOwnProperty.call(r.spec.meta, 'description'), false);
});

await test('extractJson: 去掉 markdown 围栏与前后噪声', () => {
  assert.deepEqual(extractJson('```json\n{"summary":"x","ops":[]}\n```'), { summary: 'x', ops: [] });
  assert.deepEqual(extractJson('sure: {"summary":"y","ops":[]} done'), { summary: 'y', ops: [] });
  assert.throws(() => extractJson('no json here'), (e) => e.code === 'E_AGENT_PARSE');
});

await test('planAgentOps: fake LLM → 解析 ops → 候选合法 → diff 可读', async () => {
  clearLlmEnv();
  const cfg = agentConfig({ CVS_LLM_BASE_URL: 'http://fake/v1', CVS_LLM_MODEL: 'fake', CVS_LLM_API_KEY: 'k' });
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, body: JSON.parse(init.body) };
    return modelReply({ summary: '把第一轮标题改为 AI 标题', ops: [{ op: 'set', path: 'rounds[id=r01].style.copy.title', value: 'AI 标题' }] });
  };
  const res = await planAgentOps({ spec: fixture, message: '把第一轮标题改成 AI 标题', config: cfg, env: { CVS_LLM_API_KEY: 'k' }, fetchImpl });
  assert.equal(res.valid, true);
  assert.equal(res.ok, true);
  assert.equal(res.summary, '把第一轮标题改为 AI 标题');
  assert.equal(res.ops.length, 1);
  assert.equal(res.diff[0].before, '扁平插画');
  assert.equal(res.diff[0].after, 'AI 标题');
  assert.equal(res.candidateSpec.rounds[0].style.copy.title, 'AI 标题');
  assert.equal(seen.url, 'http://fake/v1/chat/completions');
  assert.match(seen.body.messages[0].content, /Allowed roots/);
  assert.equal(JSON.stringify(seen.body).includes('sk-'), false, 'prompt 不应携带 key');
});

await test('planAgentOps: 非法路径 op → 直接拒绝（E_AGENT_OP），不给候选', async () => {
  clearLlmEnv();
  const cfg = agentConfig({ CVS_LLM_BASE_URL: 'http://fake/v1', CVS_LLM_MODEL: 'fake', CVS_LLM_API_KEY: 'k' });
  await assert.rejects(() => planAgentOps({
    spec: fixture, message: 'x', config: cfg, env: { CVS_LLM_API_KEY: 'k' },
    fetchImpl: fakeFetch({ summary: 'bad', ops: [{ op: 'set', path: 'patches.0.inject', value: 'x' }] }),
  }), (e) => e.code === 'E_AGENT_OP');
});

await test('planAgentOps: 不存在的 round 路径 → valid=false + issues；坏主题 → normalize/validate 拦截', async () => {
  clearLlmEnv();
  const cfg = agentConfig({ CVS_LLM_BASE_URL: 'http://fake/v1', CVS_LLM_MODEL: 'fake', CVS_LLM_API_KEY: 'k' });
  const r = await planAgentOps({
    spec: fixture, message: 'x', config: cfg, env: { CVS_LLM_API_KEY: 'k' },
    fetchImpl: fakeFetch({ summary: '改一个不存在的轮', ops: [{ op: 'set', path: 'rounds[id=r99].style.copy.title', value: 'x' }] }),
  });
  assert.equal(r.valid, false);
  assert.equal(r.candidateSpec, null);
  assert.equal(r.issues[0].code, 'E_OVERRIDE_PATH');

  let r2;
  try {
    r2 = await planAgentOps({
      spec: fixture, message: 'x', config: cfg, env: { CVS_LLM_API_KEY: 'k' },
      fetchImpl: fakeFetch({ summary: '坏主题', ops: [{ op: 'set', path: 'look.theme', value: 'theme-does-not-exist' }] }),
    });
  } catch (e) {
    // normalizeSpec 对未知主题可能直接抛错——同样接受，但必须是显式错误。
    assert.ok(e instanceof Error);
    return;
  }
  assert.equal(r2.valid, false, '未知主题必须判非法，不能静默通过');
  assert.ok(r2.issues.length >= 1);
});

await test('planAgentOps: Anthropic 协议体（/v1/messages + system + x-api-key）', async () => {
  const cfg = agentConfig({ CVS_LLM_PROVIDER: 'anthropic', CVS_LLM_MODEL: 'claude-x', CVS_LLM_API_KEY: 'ak-test' });
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, headers: init.headers, body: JSON.parse(init.body) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ summary: 's', ops: [{ op: 'set', path: 'meta.title', value: 'T' }] }) }] }) };
  };
  const r = await planAgentOps({ spec: fixture, message: '改标题', config: cfg, env: { CVS_LLM_API_KEY: 'ak-test' }, fetchImpl });
  assert.equal(r.valid, true);
  assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen.headers['x-api-key'], 'ak-test');
  assert.equal(seen.headers['anthropic-version'], '2023-06-01');
  assert.ok(seen.body.system.includes('Allowed roots'));
  assert.equal(seen.body.messages[0].role, 'user');
});

await test('planAgentOps: 只改 format.duration → 自动 fitStructure 重排结构（不需要模型算时长）', async () => {
  clearLlmEnv();
  const cfg = agentConfig({ CVS_LLM_BASE_URL: 'http://fake/v1', CVS_LLM_MODEL: 'fake', CVS_LLM_API_KEY: 'k' });
  const res = await planAgentOps({
    spec: fixture, message: '缩短到 20 秒', config: cfg, env: { CVS_LLM_API_KEY: 'k' },
    fetchImpl: fakeFetch({ summary: '把时长改为 20 秒', ops: [{ op: 'set', path: 'format.duration', value: 20 }] }),
  });
  assert.equal(res.valid, true, JSON.stringify(res.issues));
  assert.equal(res.autoFit, true);
  assert.equal(res.candidateSpec.format.duration, 20);
  assert.ok(res.ops.some((o) => o.path === 'structure.round'), '应补出 structure.* 自动 op');
  assert.ok(res.ops.some((o) => o.path === 'structure.flash.count'));
  assert.match(res.summary, /自动重排结构/);
  const replay = validateCandidate(fixture, res.ops);
  assert.equal(replay.valid, true, JSON.stringify(replay.issues));
  assert.equal(replay.candidateSpec.format.duration, 20);
  const st = replay.candidateSpec.structure;
  const total = Number(st.opening) + replay.candidateSpec.rounds.length * Number(st.round) + Number(st.moreCard) + st.flash.count * st.flash.each + Number(st.ending);
  assert.ok(Math.abs(total - 20) < 1e-6, 'structure total ' + total + ' != 20');
});

await test('planAgentOps: 15 秒 / 6 轮（fitStructure 会夹轮数）→ 固定轮数 fit 仍精确匹配', async () => {
  clearLlmEnv();
  const cfg = agentConfig({ CVS_LLM_BASE_URL: 'http://fake/v1', CVS_LLM_MODEL: 'fake', CVS_LLM_API_KEY: 'k' });
  const res = await planAgentOps({ spec: fixture, message: '缩短到 15 秒', config: cfg, env: { CVS_LLM_API_KEY: 'k' },
    fetchImpl: fakeFetch({ summary: 's', ops: [{ op: 'set', path: 'format.duration', value: 15 }] }) });
  assert.equal(res.valid, true, JSON.stringify(res.issues));
  assert.equal(res.candidateSpec.rounds.length, fixture.rounds.length);
  const st = res.candidateSpec.structure;
  const total = Number(st.opening) + res.candidateSpec.rounds.length * Number(st.round) + Number(st.moreCard) + st.flash.count * st.flash.each + Number(st.ending);
  assert.ok(Math.abs(total - 15) < 1e-6, 'total ' + total);
  assert.ok(Number(st.card) < Number(st.round));
});

await test('callLlm 未配置 → E_AGENT_DISABLED(status 503)，不发任何请求', async () => {
  let called = false;
  const cfg = agentConfig({});
  await assert.rejects(() => planAgentOps({ spec: fixture, message: 'x', config: cfg, fetchImpl: async () => { called = true; } }),
    (e) => e.code === 'E_AGENT_DISABLED' && e.status === 503);
  assert.equal(called, false);
});

await test('HTTP: GET /api/studio/agent 泄漏检查 + plan/apply 全链路（fake LLM server）+ 不落盘', async () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-agent-proj-'));
  fs.writeFileSync(path.join(projectRoot, 'project.spec.json'), JSON.stringify(fixture, null, 2));
  const fakeLlm = await startHttp((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: '改标题', ops: [{ op: 'set', path: 'rounds[id=r01].style.copy.title', value: 'AI 标题' }] }) } }] }));
    });
  });
  const studio = await startHttp(createStudioHandler(projectRoot));
  try {
    clearLlmEnv();
    let r = await fetch(`${studio.url}/api/studio/agent`);
    let j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.enabled, false);

    // disabled → plan 503 E_AGENT_DISABLED
    r = await fetch(`${studio.url}/api/studio/agent/plan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'x' }) });
    j = await r.json();
    assert.equal(r.status, 503);
    assert.equal(j.code, 'E_AGENT_DISABLED');

    process.env.CVS_LLM_BASE_URL = `${fakeLlm.url}/v1`;
    process.env.CVS_LLM_MODEL = 'fake-model';
    process.env.CVS_LLM_API_KEY = 'sk-should-not-leak';

    r = await fetch(`${studio.url}/api/studio/agent`);
    j = await r.json();
    assert.equal(j.enabled, true);
    assert.equal(j.model, 'fake-model');
    assert.equal(JSON.stringify(j).includes('sk-should-not-leak'), false);

    r = await fetch(`${studio.url}/api/studio/agent/plan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: '把第一轮标题改成 AI 标题' }) });
    j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j));
    assert.equal(j.ok, true);
    assert.equal(j.result.valid, true);
    assert.equal(j.result.diff[0].before, '扁平插画');
    assert.equal(j.result.diff[0].after, 'AI 标题');
    assert.equal(j.config.model, 'fake-model');

    r = await fetch(`${studio.url}/api/studio/agent/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops: j.result.ops }) });
    const applied = await r.json();
    assert.equal(r.status, 200);
    assert.equal(applied.result.valid, true);
    assert.equal(applied.result.candidateSpec.rounds[0].style.copy.title, 'AI 标题');

    // 不静默落盘
    const onDisk = JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.spec.json'), 'utf8'));
    assert.equal(onDisk.rounds[0].style.copy.title, '扁平插画');

    // 非法 op 请求
    r = await fetch(`${studio.url}/api/studio/agent/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops: [{ op: 'set', path: 'patches.0.x', value: 1 }] }) });
    j = await r.json();
    assert.notEqual(r.status, 200);
    assert.match(JSON.stringify(j), /E_AGENT_OP/);
  } finally {
    clearLlmEnv();
    for (const k of Object.keys(cleanEnv)) if (k.startsWith('CVS_LLM_')) process.env[k] = cleanEnv[k];
    await new Promise((r) => studio.server.close(r));
    await new Promise((r) => fakeLlm.server.close(r));
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
