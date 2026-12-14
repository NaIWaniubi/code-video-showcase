#!/usr/bin/env node
/**
 * test-mcp-server.mjs — MCP stdio 接口层验收。
 *
 *   node scripts/test-mcp-server.mjs
 *
 * 驱动真实子进程 + 真线协议（newline-delimited JSON-RPC 2.0）：
 *   initialize → tools/list（23 工具 + inputSchema）→ 既有工具实调
 *   → 8 个新增工具的参数/CLI 错误路径 → 根目录逃逸 → 错误码 → EOF。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_LINT_TIMEOUT_SECONDS, killProcessTree } from '../mcp/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = process.execPath;
const CLIENT_TIMEOUT_MS = 150000; // server lint budget (120s) + 30s startup/transport margin
let passed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitForMessage = (messages, predicate, timeoutMs = 3000) => new Promise((resolve, reject) => {
  const deadline = Date.now() + timeoutMs;
  const tick = () => {
    const found = messages.find(predicate);
    if (found) return resolve(found);
    if (Date.now() >= deadline) return reject(new Error('timeout waiting for MCP message'));
    setTimeout(tick, 20);
  };
  tick();
});

function startServer(env = {}) {
  const child = spawn(BIN, ['mcp/server.mjs'], {
    cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env },
  });
  const pending = new Map();
  const messages = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      messages.push(msg);
      if (msg.id != null && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });
  const send = (req, timeoutMs = CLIENT_TIMEOUT_MS) => {
    // JSON-RPC notifications have no id and intentionally produce no response.
    if (req.id == null) {
      child.stdin.write(JSON.stringify(req) + '\n');
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(req.id);
        reject(new Error(`timeout waiting for ${req.method} id=${req.id} tool=${req.params?.name || '-'} args=${JSON.stringify(req.params?.arguments || {})}`));
      }, timeoutMs);
      pending.set(req.id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify(req) + '\n');
    });
  };
  const cancelPending = (id) => {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
  };
  return { child, send, cancelPending, messages };
}

async function rpc(send, id, method, params) {
  return send({ jsonrpc: '2.0', id, method, params: params || {} });
}

(async () => {
  const { child, send, messages } = startServer();
  try {
    // 1) initialize
    let r = await rpc(send, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } });
    assert.equal(r.result.serverInfo.name, 'code-video-showcase');
    assert.ok(r.result.protocolVersion);
    passed++;

    // Client budget must outlive the server's default cvs_lint budget.
    assert.ok(CLIENT_TIMEOUT_MS > MCP_LINT_TIMEOUT_SECONDS * 1000 + 10000,
      `client ${CLIENT_TIMEOUT_MS}ms must exceed lint ${MCP_LINT_TIMEOUT_SECONDS}s plus margin`);
    passed++;

    // 2) 通知不产生回复（无 id 的消息不回——此处只验证不崩、流程继续）
    const beforeNotification = messages.length;
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', method: 'ping' });
    await sleep(150);
    assert.equal(messages.length, beforeNotification, 'notifications must not emit JSON-RPC responses');
    passed++;

    // 2b) Malformed envelopes fail closed without killing the stdio session.
    child.stdin.write('null\n');
    const nullRequest = await waitForMessage(messages, (msg) => msg.id === null && msg.error?.code === -32600);
    assert.equal(nullRequest.error.code, -32600);
    child.stdin.write('[]\n');
    const arrayRequest = await waitForMessage(messages, (msg) => msg.id === null && msg.error?.code === -32600 && msg !== nullRequest);
    assert.equal(arrayRequest.error.code, -32600);
    r = await rpc(send, 2099, 'ping');
    assert.deepEqual(r.result, {}, 'server must remain usable after invalid requests');
    passed++;

    child.stdin.write(`${JSON.stringify({ jsonrpc: '1.0', id: 2100, method: 'ping' })}\n`);
    const wrongVersion = await waitForMessage(messages, (msg) => msg.id === 2100);
    assert.equal(wrongVersion.error.code, -32600);
    r = await send({ jsonrpc: '2.0', id: 2101, method: 'ping', params: null });
    assert.equal(r.error.code, -32602);
    r = await rpc(send, 2102, 'tools/call', { name: 'cvs_suggest', arguments: 1 });
    assert.equal(r.error.code, -32602, 'non-object tool arguments must be rejected before registration');
    r = await rpc(send, 2102, 'tools/call', { name: 'cvs_suggest', arguments: { specPath: 'fixtures/mini-41s/spec.json' } });
    assert.equal(r.result.isError, false, 'the same id must remain usable after invalid arguments');
    const beforeClientResponse = messages.length;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2103, result: {} })}\n`);
    await sleep(100);
    assert.equal(messages.length, beforeClientResponse, 'client response objects must be ignored');
    passed++;

    // 3) tools/list —— 23 个工具全带 inputSchema；既有 15 个名称与顺序不变。
    r = await rpc(send, 2, 'tools/list');
    const names = r.result.tools.map((t) => t.name);
    const existing = ['cvs_new','cvs_suggest','cvs_lint','cvs_plan','cvs_build','cvs_edit','cvs_qa','cvs_diff','cvs_ship','cvs_demo','cvs_image','cvs_taste','cvs_caption','cvs_attest','cvs_health'];
    const added = ['cvs_ref','cvs_ref_video','cvs_deliver','cvs_flow','cvs_ingest','cvs_score','cvs_variant','cvs_gc'];
    assert.deepEqual(names.slice(0, existing.length), existing, '既有 15 个工具的名称/顺序必须不变');
    for (const n of added) assert.ok(names.includes(n), `缺工具 ${n}`);
    assert.equal(names.length, 23, `工具数应为 23，实际 ${names.length}：${names.join(',')}`);
    assert.ok(r.result.tools.every((t) => t.inputSchema && t.inputSchema.properties), '每个工具都要有 inputSchema');
    const byName = new Map(r.result.tools.map((t) => [t.name, t]));
    assert.deepEqual(byName.get('cvs_flow').inputSchema.properties.action.enum, ['plan', 'validate']);
    assert.ok(byName.get('cvs_ref_video').inputSchema.properties.emitSpec);
    assert.ok(byName.get('cvs_ingest').inputSchema.properties.asr);
    assert.ok(byName.get('cvs_gc').inputSchema.properties.dryRun);
    passed++;

    // 3b) resources/prompts are part of the same stdio protocol surface.
    r = await rpc(send, 2001, 'resources/list');
    assert.deepEqual(r.result.resources.map((item) => item.uri), [
      'cvs://schema/project.spec', 'cvs://roadmap/v6', 'cvs://skill', 'cvs://errors',
    ]);
    assert.ok(r.result.resources.every((item) => item.mimeType && item.description));
    passed++;

    r = await rpc(send, 2002, 'resources/read', { uri: 'cvs://schema/project.spec' });
    assert.equal(r.result.contents[0].mimeType, 'application/json');
    assert.equal(JSON.parse(r.result.contents[0].text).$schema, 'http://json-schema.org/draft-07/schema#');
    r = await rpc(send, 2003, 'resources/read', { uri: 'cvs://missing' });
    assert.equal(r.error.code, -32602);
    passed++;

    r = await rpc(send, 2004, 'prompts/list');
    assert.deepEqual(r.result.prompts.map((item) => item.name), [
      'cvs-create-video', 'cvs-review-video', 'cvs-debug-build',
    ]);
    r = await rpc(send, 2005, 'prompts/get', {
      name: 'cvs-create-video', arguments: { goal: '30 秒产品发布片', style: 'flat' },
    });
    assert.match(r.result.messages[0].content.text, /30 秒产品发布片/);
    assert.match(r.result.messages[0].content.text, /flat/);
    assert.doesNotMatch(r.result.messages[0].content.text, /\{\{goal\}\}/);
    r = await rpc(send, 2006, 'prompts/get', { name: 'cvs-create-video', arguments: {} });
    assert.equal(r.error.code, -32602, 'required prompt arguments must be validated');
    passed++;

    // 4) cvs_suggest —— 内核直调，瞬时
    r = await rpc(send, 3, 'tools/call', { name: 'cvs_suggest', arguments: { specPath: 'fixtures/mini-41s/spec.json' } });
    assert.equal(r.result.isError, false);
    assert.match(r.result.content[0].text, /cuts:/);
    assert.match(r.result.content[0].text, /r01-card/);
    passed++;

    // 5) cvs_lint —— fixture 过 lint
    r = await rpc(send, 4, 'tools/call', { name: 'cvs_lint', arguments: { specPath: 'fixtures/mini-41s/spec.json' } });
    assert.equal(r.result.isError, false, r.result.content[0].text.slice(-400));
    passed++;

    // 6) cvs_new —— 内核直调，自然语言 → spec
    r = await rpc(send, 5, 'tools/call', { name: 'cvs_new', arguments: { text: '做一条 20 秒赛博竖屏宣传片' } });
    assert.equal(r.result.isError, false);
    assert.match(r.result.content[0].text, /spec 已生成/);
    passed++;

    // 7) 新增工具全部实调参数错误路径：必须存在且 fail closed，不能落成 unknown tool。
    const invalidCases = [
      ['cvs_ref', {}, /image/i],
      ['cvs_ref_video', {}, /video/i],
      ['cvs_deliver', {}, /specPath|spec/i],
      ['cvs_flow', {}, /action/i],
      ['cvs_flow', { action: 'plan' }, /brief/i],
      ['cvs_ingest', {}, /input/i],
      ['cvs_score', {}, /videoPath|video/i],
      ['cvs_variant', {}, /specPath|spec/i],
      ['cvs_gc', { cache: 'out/.cache', dir: 'out' }, /mutually exclusive|互斥/i],
    ];
    let id = 6;
    for (const [name, args, pattern] of invalidCases) {
      r = await rpc(send, id++, 'tools/call', { name, arguments: args });
      assert.ok(r.result, `${name} 应返回 tool result，而不是 JSON-RPC error`);
      assert.equal(r.result.isError, true, `${name} 非法参数必须 isError=true`);
      assert.match(r.result.content[0].text, pattern, `${name} 错误信息应指出参数问题`);
    }
    passed++;

    // 8) 轻量 CLI 错误路径：真实子进程，但不触碰 FFmpeg/浏览器/渲染。
    r = await rpc(send, id++, 'tools/call', { name: 'cvs_deliver', arguments: { specPath: 'fixtures/__mcp_missing_spec__.json' } });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /E_JSON|cannot read|ENOENT/i);
    r = await rpc(send, id++, 'tools/call', { name: 'cvs_flow', arguments: { action: 'validate', workflowPath: 'fixtures/__mcp_missing_workflow__.json' } });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /ENOENT|no such file|E_WORKFLOW/i);
    r = await rpc(send, id++, 'tools/call', { name: 'cvs_gc', arguments: { cache: 'fixtures', dryRun: true } });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /basename is not "\.cache"|不是 \.cache/i);
    passed++;

    // 9) 新工具输出路径仍受仓库根目录闸约束。
    r = await rpc(send, id++, 'tools/call', { name: 'cvs_ref', arguments: { image: 'fixtures/mini-41s/spec.json', out: '../__mcp_escape__.json' } });
    assert.equal(r.result.isError, true);
    assert.equal(r.result.code, 'E_OUTPATH_ESCAPE');
    r = await rpc(send, id++, 'tools/call', { name: 'cvs_ref_video', arguments: { video: 'fixtures/mini-41s/spec.json', applySpec: '../__mcp_escape__.json' } });
    assert.equal(r.result.isError, true);
    assert.equal(r.result.code, 'E_OUTPATH_ESCAPE');
    r = await rpc(send, id++, 'tools/call', { name: 'cvs_plan', arguments: { specPath: 'fixtures/mini-41s/spec.json', root: '../__mcp_outside__' } });
    assert.equal(r.result.isError, true);
    assert.equal(r.result.code, 'E_OUTPATH_ESCAPE');
    r = await rpc(send, id++, 'tools/call', { name: 'cvs_build', arguments: { specPath: 'fixtures/mini-41s/spec.json', apply: 'false' } });
    assert.equal(r.result.isError, true);
    assert.equal(r.result.code, 'E_USAGE');
    r = await rpc(send, id++, 'tools/call', { name: 'cvs_build', arguments: { specPath: 'fixtures/mini-41s/spec.json', root: '../__mcp_outside__' } });
    assert.equal(r.result.isError, true);
    assert.equal(r.result.code, 'E_OUTPATH_ESCAPE');
    fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
    const evilDir = fs.mkdtempSync(path.join(ROOT, 'out', 'mcp-evil-'));
    const evilSpec = path.join(evilDir, 'evil.json');
    fs.writeFileSync(evilSpec, JSON.stringify({ specVersion: 1, render: { outDir: '../__mcp_escape__' } }));
    r = await rpc(send, id++, 'tools/call', { name: 'cvs_deliver', arguments: { specPath: evilSpec } });
    assert.equal(r.result.isError, true);
    assert.equal(r.result.code, 'E_OUTPATH_ESCAPE');
    fs.rmSync(evilDir, { recursive: true, force: true });
    passed++;

    // 10) 未知工具 → -32602
    r = await rpc(send, id++, 'tools/call', { name: 'no_such_tool', arguments: {} });
    assert.equal(r.error.code, -32602);
    passed++;

    // 11) 未知方法 → -32601
    r = await rpc(send, id++, 'no_such_method', {});
    assert.equal(r.error.code, -32601);
    passed++;

    // 12) Duplicate active ids in one scope are rejected instead of overwriting bookkeeping.
    const duplicate = startServer({ CVS_MCP_MAX_CONCURRENT_TOOL_CALLS: '2' });
    try {
      await rpc(duplicate.send, 3000, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'duplicate-test' } });
      const duplicateCall = { jsonrpc: '2.0', id: 3001, method: 'tools/call', params: { name: 'cvs_lint', arguments: { specPath: 'fixtures/mini-41s/spec.json' } } };
      duplicate.child.stdin.write(`${JSON.stringify(duplicateCall)}\n${JSON.stringify(duplicateCall)}\n`);
      const rejected = await waitForMessage(duplicate.messages, (msg) => msg.id === 3001 && msg.result?.code === 'E_MCP_DUPLICATE_ID');
      assert.equal(rejected.result.isError, true);
      const completed = await waitForMessage(duplicate.messages, (msg) => msg.id === 3001 && msg.result?.isError === false, CLIENT_TIMEOUT_MS);
      assert.equal(completed.result.isError, false);
      passed++;
    } finally {
      duplicate.child.stdin.end();
      const code = await new Promise((res) => duplicate.child.on('exit', res));
      assert.equal(code, 0, `duplicate-id MCP EOF exit ${code}`);
    }

    // 13) Concurrency gate: with one slot, two simultaneous lint calls cannot both enter.
    const controlled = startServer({ CVS_MCP_MAX_CONCURRENT_TOOL_CALLS: '1' });
    try {
      await rpc(controlled.send, 1001, 'initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'control-test' },
      });
      controlled.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const lintArgs = { name: 'cvs_lint', arguments: { specPath: 'fixtures/mini-41s/spec.json' } };
      const first = rpc(controlled.send, 1002, 'tools/call', lintArgs);
      const second = rpc(controlled.send, 1003, 'tools/call', lintArgs);
      const [a, b] = await Promise.all([first, second]);
      const busy = [a, b].find((msg) => msg.result?.code === 'E_MCP_BUSY');
      assert.ok(busy, 'concurrent call beyond the limit must return E_MCP_BUSY');
      assert.equal([a, b].filter((msg) => msg.result?.isError === false).length, 1);
      passed++;

      // 13) Cancellation is ordered after the request starts; the cancelled id gets no reply.
      const cancelledId = 1004;
      rpc(controlled.send, cancelledId, 'tools/call', lintArgs).catch(() => {});
      controlled.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelledId } });
      await sleep(250);
      assert.equal(controlled.messages.some((msg) => msg.id === cancelledId), false,
        'cancelled request must not produce a late tool reply');
      controlled.cancelPending(cancelledId);
      const ping = await rpc(controlled.send, 1005, 'ping');
      assert.deepEqual(ping.result, {});
      let slotReleased = false;
      for (let attempt = 0; attempt < 150; attempt++) {
        const probe = await rpc(controlled.send, 1100 + attempt, 'tools/call', {
          name: 'cvs_suggest', arguments: { specPath: 'fixtures/mini-41s/spec.json' },
        });
        if (probe.result?.code !== 'E_MCP_BUSY') {
          assert.equal(probe.result.isError, false, probe.result.content?.[0]?.text);
          slotReleased = true;
          break;
        }
        await sleep(100);
      }
      assert.equal(slotReleased, true, 'cancelled child slot must be released only after process-tree death');
      passed++;

      // 14) Cancellation also covers synchronous in-process tools such as cvs_new.
      const syncCancelledId = 1006;
      controlled.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: syncCancelledId, method: 'tools/call', params: { name: 'cvs_new', arguments: { text: '做一条 20 秒赛博竖屏宣传片' } } })}\n`);
      controlled.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: syncCancelledId } })}\n`);
      await sleep(300);
      assert.equal(controlled.messages.some((msg) => msg.id === syncCancelledId), false,
        'cancelled synchronous tool must not produce a late reply');
      controlled.cancelPending(syncCancelledId);
      const afterSyncCancel = await rpc(controlled.send, 1007, 'tools/call', {
        name: 'cvs_suggest', arguments: { specPath: 'fixtures/mini-41s/spec.json' },
      });
      assert.equal(afterSyncCancel.result.isError, false, 'tool slot must be released after synchronous cancellation completes');
      passed++;
    } finally {
      controlled.child.stdin.end();
      const code = await new Promise((res) => controlled.child.on('exit', res));
      assert.equal(code, 0, `controlled MCP EOF exit ${code}`);
    }

    // 15) Windows taskkill is awaited and the whole process tree is dead before resolution.
    const treeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-mcp-tree-'));
    const grandchildPidFile = path.join(treeDir, 'grandchild.pid');
    const treeChild = spawn(BIN, ['-e', `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(process.argv[1], String(grandchild.pid));
      setInterval(() => {}, 1000);
    `, grandchildPidFile], {
      cwd: ROOT,
      stdio: 'ignore',
      detached: process.platform !== 'win32',
    });
    try {
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(grandchildPidFile) && Date.now() < deadline) await sleep(50);
      assert.ok(fs.existsSync(grandchildPidFile), 'grandchild pid file was not written');
      const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8'));
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      await killProcessTree(treeChild);
      await sleep(150);
      assert.ok(treeChild.exitCode !== null || treeChild.signalCode !== null, 'child process must be closed');
      assert.throws(() => process.kill(grandchildPid, 0), /ESRCH|not found|No such process/i,
        `grandchild ${grandchildPid} survived process-tree cancellation`);
      passed++;
    } finally {
      if (treeChild.exitCode === null && treeChild.signalCode === null) await killProcessTree(treeChild);
      fs.rmSync(treeDir, { recursive: true, force: true });
    }

    console.log('PASS  MCP 线协议握手 + 23 工具 + 既有实调 + 新增工具错误路径 + 根目录闸 + 错误码 + 取消/并发闸 + EOF');
  } finally {
    child.stdin.end();          // EOF → server 应干净退出
    const code = await new Promise((res) => child.on('exit', res));
    assert.equal(code, 0, `EOF 后应 exit 0，实际 ${code}`);
  }
  console.log(`\n${passed} checks passed`);
  if (passed === 0) process.exit(1);
})().catch((e) => { console.error('\n[mcp-test fatal]', e); process.exit(1); });
