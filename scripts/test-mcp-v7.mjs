#!/usr/bin/env node
/**
 * test-mcp-v7.mjs — MCP v7 opt-in 工具面（CVS_ENABLE_V7_TOOLS=1）验收。
 *
 *   node scripts/test-mcp-v7.mjs
 *
 * 驱动真实子进程 + 真线协议（newline-delimited JSON-RPC 2.0）：
 *   A. 默认关闭：仍 23 工具、v7 工具不出现且 tools/call 返回 -32602
 *   B. 开 env：28 工具（23 旧契约逐字段不变 + 5 个 v7 工具）、schema 合法
 *   C. 每个 v7 工具至少 1 次真调用（临时目录在 gitignored 的 out/ 下，跑完清理）
 *      + 参数/安全错误路径（E_USAGE / E_OUTPATH_ESCAPE / E_EXISTS / FAIL verdict）
 *   D. CVS_ENABLE_BROWSER_TOOLS=1 + CVS_ENABLE_V7_TOOLS=1：36 工具，无重名
 *   E. HTTP transport 同样暴露 v7 工具（28 工具 + 实调 bench repro）
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = process.execPath;
const CLIENT_TIMEOUT_MS = 120000;
const V7_NAMES = ['cvs_make', 'cvs_proof', 'cvs_share', 'cvs_bench_repro', 'cvs_override'];
const BROWSER_NAMES = [
  'cvs_browser_profiles', 'cvs_browser_session_open', 'cvs_browser_session_close', 'cvs_browser_act',
  'cvs_browser_save_state', 'cvs_browser_history', 'cvs_bot_plan', 'cvs_bot_run',
];
let passed = 0;
const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const toPosix = (p) => p.replace(/\\/g, '/');

function startServer(env = {}) {
  const child = spawn(BIN, ['mcp/server.mjs'], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CVS_ENABLE_BROWSER_TOOLS: '',
      CVS_ENABLE_V7_TOOLS: '',
      ...env,
    },
    windowsHide: true,
  });
  const pending = new Map();
  let buf = '';
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });
  const send = (req, timeoutMs = CLIENT_TIMEOUT_MS) => {
    if (req.id == null) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(req.id);
        reject(new Error(`timeout waiting for ${req.method} id=${req.id} tool=${req.params?.name || '-'} stderr=${stderr.slice(-400)}`));
      }, timeoutMs);
      pending.set(req.id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify(req)}\n`);
    });
  };
  return { child, send, stderr: () => stderr };
}

const rpc = (send, id, method, params) => send({ jsonrpc: '2.0', id, method, params: params || {} });

async function stopServer(server, label) {
  server.child.stdin.end();
  const code = await new Promise((resolve) => server.child.on('exit', resolve));
  assert.equal(code, 0, `${label} EOF 后应 exit 0，实际 ${code}；stderr=${server.stderr().slice(-400)}`);
}

async function callTool(send, id, name, args) {
  const r = await rpc(send, id, 'tools/call', { name, arguments: args });
  assert.ok(r.result, `${name} 应返回 tool result（而非 JSON-RPC error）：${JSON.stringify(r.error || {})}`);
  return r.result;
}

function assertSchemaValid(tool) {
  assert.equal(typeof tool.name, 'string');
  assert.match(tool.name, /^cvs_[a-z0-9_]+$/);
  assert.ok(typeof tool.description === 'string' && tool.description.length > 20, `${tool.name} description 应清晰`);
  const schema = tool.inputSchema;
  assert.equal(schema?.type, 'object', `${tool.name} inputSchema.type 应为 object`);
  assert.ok(schema.properties && typeof schema.properties === 'object' && Object.keys(schema.properties).length > 0, `${tool.name} 应有 properties`);
  assert.equal(schema.additionalProperties, false, `${tool.name} 应 additionalProperties:false`);
  if (schema.required !== undefined) {
    assert.ok(Array.isArray(schema.required), `${tool.name} required 应为数组`);
    for (const key of schema.required) assert.ok(Object.prototype.hasOwnProperty.call(schema.properties, key), `${tool.name} required ${key} 不在 properties 中`);
  }
  for (const [key, prop] of Object.entries(schema.properties)) {
    assert.ok(prop && typeof prop === 'object', `${tool.name}.${key} 应为 schema 对象`);
    if (prop.enum) assert.ok(Array.isArray(prop.enum) && prop.enum.length >= 2, `${tool.name}.${key} enum 应非空`);
  }
  assert.ok(tool.annotations && typeof tool.annotations === 'object', `${tool.name} 应有 annotations`);
  for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
    assert.equal(typeof tool.annotations[key], 'boolean', `${tool.name}.annotations.${key} 应为 boolean`);
  }
}

(async () => {
  /* ── A. 默认关闭：23 工具契约不变，v7 工具不可见/不可调 ─────────────── */
  const off = startServer();
  let defaultTools = null;
  try {
    await rpc(off.send, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v7-test-off' } });
    const listed = await rpc(off.send, 2, 'tools/list');
    defaultTools = listed.result.tools;
    const names = defaultTools.map((t) => t.name);
    assert.equal(names.length, 23, `默认应仍为 23 工具，实际 ${names.length}`);
    for (const name of V7_NAMES) assert.ok(!names.includes(name), `默认关闭时不应出现 ${name}`);
    const rejected = await rpc(off.send, 3, 'tools/call', { name: 'cvs_make', arguments: { brief: 'x' } });
    assert.equal(rejected.error?.code, -32602, '默认关闭时调用 v7 工具应返回 -32602 unknown tool');
    passed++;
    console.log('PASS  默认关闭：23 工具且 v7 工具不可见 / -32602');
  } finally {
    await stopServer(off, 'default');
  }

  /* ── B + C. 开启 v7：28 工具、schema 合法、每个工具真调用 + 错误路径 ──── */
  fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(ROOT, 'out', 'mcp-v7-test-'));
  const rel = toPosix(path.relative(ROOT, tmp));
  const demoMp4 = path.join(ROOT, 'assets', 'demos', 'showcase-360.mp4');
  const demoAtt = path.join(ROOT, 'assets', 'demos', 'showcase-360.attestation.json');
  const fixtureSpec = path.join(ROOT, 'fixtures', 'mini-41s', 'spec.json');
  const v7 = startServer({ CVS_ENABLE_V7_TOOLS: '1' });
  try {
    await rpc(v7.send, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v7-test-on' } });

    // B) tools/list：23 旧契约逐字段不变（含顺序）+ 5 新工具，无重名。
    const listed = await rpc(v7.send, 2, 'tools/list');
    const tools = listed.result.tools;
    const names = tools.map((t) => t.name);
    assert.equal(names.length, 28, `v7 开启后应为 28 工具，实际 ${names.length}：${names.join(',')}`);
    assert.equal(new Set(names).size, names.length, '工具名不得重复');
    assert.deepEqual(tools.slice(0, 23), defaultTools, '默认 23 工具（名称/顺序/描述/schema/annotations）必须逐字段不变');
    assert.deepEqual(names.slice(23).sort(), [...V7_NAMES].sort(), 'v7 开启后追加的 5 个工具名');
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of V7_NAMES) assertSchemaValid(byName.get(name));

    // 具体 schema 断言（参数面清晰、默认安全）。
    const makeSchema = byName.get('cvs_make').inputSchema;
    for (const key of ['brief', 'listCases', 'fromCase', 'outPath', 'force', 'build', 'strict', 'noProof', 'root', 'timeoutSeconds']) {
      assert.ok(makeSchema.properties[key], `cvs_make 缺参数 ${key}`);
    }
    assert.equal(makeSchema.properties.force.default, false);
    assert.equal(makeSchema.properties.build.default, false);
    assert.ok(makeSchema.properties.platform.enum.includes('douyin'));
    assert.ok(makeSchema.properties.aspect.enum.includes('9:16'));

    const proofSchema = byName.get('cvs_proof').inputSchema;
    for (const key of ['specPath', 'videoPath', 'attestationPath', 'outPath', 'verify', 'root', 'timeoutSeconds']) {
      assert.ok(proofSchema.properties[key], `cvs_proof 缺参数 ${key}`);
    }
    assert.equal(proofSchema.properties.verify.default, false);

    const shareSchema = byName.get('cvs_share').inputSchema;
    for (const key of ['specPath', 'videoPath', 'attestationPath', 'outDir', 'title', 'noProof', 'root']) {
      assert.ok(shareSchema.properties[key], `cvs_share 缺参数 ${key}`);
    }
    assert.equal(shareSchema.properties.noProof.default, false);

    const reproSchema = byName.get('cvs_bench_repro').inputSchema;
    assert.deepEqual(reproSchema.required, ['specPath']);
    assert.equal(reproSchema.properties.runs.type, 'integer');
    assert.equal(reproSchema.properties.runs.minimum, 1);
    assert.equal(reproSchema.properties.runs.maximum, 20);

    const overrideSchema = byName.get('cvs_override').inputSchema;
    assert.deepEqual(overrideSchema.required, ['action', 'specPath']);
    assert.deepEqual(overrideSchema.properties.action.enum, ['list', 'validate', 'apply', 'set', 'remove', 'clear']);
    assert.equal(overrideSchema.properties.dryRun.default, true, 'cvs_override 写动作默认 dry-run');
    passed++;
    console.log('PASS  v7 开启：28 工具、旧 23 契约逐字段不变、5 新工具 schema 合法');

    let id = 100;

    // C1) cvs_make —— listCases（只读）+ 真写 spec + 拒绝覆盖 + 越界 + 参数错误
    let r = await callTool(v7.send, id++, 'cvs_make', { listCases: true });
    assert.equal(r.isError, false, r.content[0].text.slice(-300));
    assert.equal(r.structuredContent.ok, true);
    assert.ok(Array.isArray(r.structuredContent.result?.cases) && r.structuredContent.result.cases.length >= 20, 'listCases 应返回 curated cases');
    assert.ok(!fs.existsSync(path.join(ROOT, 'project.spec.json')), 'listCases 不得写 project.spec.json 到仓库根');

    const madePath = path.join(tmp, 'made.spec.json');
    r = await callTool(v7.send, id++, 'cvs_make', {
      brief: '做个 15 秒赛博朋克新品发布，抖音竖屏',
      outPath: `${rel}/made.spec.json`,
    });
    assert.equal(r.isError, false, r.content[0].text.slice(-400));
    assert.equal(r.structuredContent.ok, true);
    assert.equal(r.structuredContent.outPath, madePath);
    assert.equal(r.structuredContent.result.ok, true);
    assert.equal(r.structuredContent.result.spec.width, 1080);
    assert.equal(r.structuredContent.result.spec.height, 1920);
    assert.equal(r.structuredContent.result.spec.duration, 15);
    assert.ok(r.structuredContent.result.plan && r.structuredContent.result.plan.segments > 0, '应返回 Plan 摘要');
    assert.ok(fs.existsSync(madePath), 'make 应把 spec 写到 outPath');
    const madeBytes = fs.readFileSync(madePath, 'utf8');
    assert.equal(JSON.parse(madeBytes).format.duration, 15);

    // 不覆盖已有文件：E_EXISTS，且原文件字节不变。
    r = await callTool(v7.send, id++, 'cvs_make', {
      brief: '做个 15 秒赛博朋克新品发布，抖音竖屏',
      outPath: `${rel}/made.spec.json`,
    });
    assert.equal(r.isError, true, '已存在 outPath 且无 force 必须失败');
    assert.equal(r.code, 'E_EXISTS');
    assert.equal(r.structuredContent.code, 'E_EXISTS');
    assert.ok(r.structuredContent.nextAction);
    assert.match(r.content[0].text, /E_EXISTS/);
    assert.equal(fs.readFileSync(madePath, 'utf8'), madeBytes, '失败不得改写已有 spec');

    // 显式 force:true 才覆盖。
    r = await callTool(v7.send, id++, 'cvs_make', {
      brief: '做个 12 秒知识科普，横屏',
      outPath: `${rel}/made.spec.json`,
      force: true,
    });
    assert.equal(r.isError, false, r.content[0].text.slice(-400));
    assert.equal(JSON.parse(fs.readFileSync(madePath, 'utf8')).format.duration, 12);

    // 根目录闸：outPath 逃逸 → E_OUTPATH_ESCAPE。
    r = await callTool(v7.send, id++, 'cvs_make', { brief: '20 秒宣传片', outPath: '../__mcp_v7_escape__.json' });
    assert.equal(r.isError, true);
    assert.equal(r.code, 'E_OUTPATH_ESCAPE');
    assert.equal(r.structuredContent.code, 'E_OUTPATH_ESCAPE');

    // 参数错误：未知参数 / 缺 outPath / 缺 brief → E_USAGE。
    r = await callTool(v7.send, id++, 'cvs_make', { brief: '20 秒宣传片', outPath: `${rel}/x.json`, bogus: true });
    assert.equal(r.isError, true);
    assert.equal(r.code, 'E_USAGE');
    r = await callTool(v7.send, id++, 'cvs_make', { brief: '20 秒宣传片' });
    assert.equal(r.isError, true);
    assert.equal(r.code, 'E_USAGE');
    assert.match(r.content[0].text, /outPath/i);
    r = await callTool(v7.send, id++, 'cvs_make', { outPath: `${rel}/y.json` });
    assert.equal(r.isError, true);
    assert.equal(r.code, 'E_USAGE');
    passed++;
    console.log('PASS  cvs_make：listCases / 真写 spec / E_EXISTS 不覆盖 / force / E_OUTPATH_ESCAPE / E_USAGE');

    // C2) cvs_proof —— PASS（demo 产物）+ FAIL（篡改一个字节）+ 参数错误
    r = await callTool(v7.send, id++, 'cvs_proof', {
      videoPath: 'assets/demos/showcase-360.mp4',
      attestationPath: 'assets/demos/showcase-360.attestation.json',
      outPath: `${rel}/proof-pass.html`,
    });
    assert.equal(r.isError, false, r.content[0].text.slice(-500));
    assert.equal(r.structuredContent.ok, true);
    assert.equal(r.structuredContent.result.verdict, 'PASS');
    assert.equal(r.structuredContent.result.layers.container.match, true);
    assert.ok(fs.existsSync(path.join(tmp, 'proof-pass.html')));
    const passHtml = fs.readFileSync(path.join(tmp, 'proof-pass.html'), 'utf8');
    assert.match(passHtml, /cvs-proof\/v1/);
    assert.ok(passHtml.includes(r.structuredContent.result.layers.container.recorded), 'proof 应含录制容器 sha');
    assert.doesNotMatch(passHtml, /(?:src|href)\s*=\s*["']https?:\/\//i, 'proof 自包含，不得引用外部资源');

    const tampered = path.join(tmp, 'tampered.mp4');
    const tamperedBuf = fs.readFileSync(demoMp4);
    tamperedBuf[tamperedBuf.length - 1] ^= 0xff;
    fs.writeFileSync(tampered, tamperedBuf);
    r = await callTool(v7.send, id++, 'cvs_proof', {
      videoPath: `${rel}/tampered.mp4`,
      attestationPath: 'assets/demos/showcase-360.attestation.json',
      outPath: `${rel}/proof-fail.html`,
    });
    assert.equal(r.isError, true, '篡改成片后 proof 必须 isError');
    assert.equal(r.structuredContent.ok, false);
    assert.equal(r.structuredContent.exitCode, 1);
    assert.equal(r.structuredContent.result.verdict, 'FAIL');
    assert.equal(r.structuredContent.result.layers.container.match, false);
    assert.ok(r.structuredContent.nextAction, '失败应带 nextAction');
    assert.ok(fs.existsSync(path.join(tmp, 'proof-fail.html')), 'FAIL 也应写出 proof html 供排查');

    r = await callTool(v7.send, id++, 'cvs_proof', {});
    assert.equal(r.isError, true);
    assert.equal(r.code, 'E_USAGE');
    passed++;
    console.log('PASS  cvs_proof：PASS 证明生成 / 篡改 FAIL(isError, exit 1) / 参数校验');

    // C3) cvs_share —— 自包含评审包 + 哈希清单一致
    const bundleDir = path.join(tmp, 'bundle');
    r = await callTool(v7.send, id++, 'cvs_share', {
      specPath: 'fixtures/mini-41s/spec.json',
      videoPath: 'assets/demos/showcase-360.mp4',
      attestationPath: 'assets/demos/showcase-360.attestation.json',
      outDir: `${rel}/bundle`,
      title: 'MCP 评审包',
    });
    assert.equal(r.isError, false, r.content[0].text.slice(-500));
    assert.equal(r.structuredContent.ok, true);
    assert.equal(r.structuredContent.outDir, bundleDir);
    assert.equal(r.structuredContent.result.ok, true);
    for (const file of ['index.html', 'preview.mp4', 'proof.html', 'comments.json', 'bundle.json']) {
      assert.ok(fs.existsSync(path.join(bundleDir, file)), `share 应生成 ${file}`);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'bundle.json'), 'utf8'));
    assert.equal(manifest.schema, 'cvs.share-bundle/1');
    assert.equal(manifest.title, 'MCP 评审包');
    for (const entry of manifest.files) {
      assert.equal(sha256File(path.join(bundleDir, entry.path)), entry.sha256, `${entry.path} 哈希不一致`);
    }
    assert.equal(manifest.preview.sha256, sha256File(demoMp4));
    const shareIndex = fs.readFileSync(path.join(bundleDir, 'index.html'), 'utf8');
    assert.doesNotMatch(shareIndex, /(?:src|href)\s*=\s*["']https?:\/\//i, '评审页不得引用外部资源');

    r = await callTool(v7.send, id++, 'cvs_share', {});
    assert.equal(r.isError, true);
    assert.equal(r.code, 'E_USAGE');
    passed++;
    console.log('PASS  cvs_share：评审包 5 文件 + bundle.json 哈希一致 + 参数校验');

    // C4) cvs_bench_repro —— 确定 identical + 报告落盘
    const reproPath = path.join(tmp, 'repro.json');
    r = await callTool(v7.send, id++, 'cvs_bench_repro', {
      specPath: 'fixtures/mini-41s/spec.json',
      runs: 2,
      outPath: `${rel}/repro.json`,
    });
    assert.equal(r.isError, false, r.content[0].text.slice(-500));
    assert.equal(r.structuredContent.ok, true);
    const repro = r.structuredContent.result;
    assert.equal(repro.schema, 'cvs.repro/1');
    assert.equal(repro.identical, true);
    assert.equal(repro.runs, 2);
    assert.equal(repro.segments, 19);
    assert.equal(repro.frames, 1230);
    assert.equal(repro.timingsMs.length, 2);
    assert.ok(fs.existsSync(reproPath), 'outPath 应写报告 JSON');
    assert.equal(JSON.parse(fs.readFileSync(reproPath, 'utf8')).planSha256, repro.planSha256);

    r = await callTool(v7.send, id++, 'cvs_bench_repro', { specPath: 'fixtures/mini-41s/spec.json', runs: 0 });
    assert.equal(r.isError, true);
    assert.equal(r.code, 'E_USAGE');
    passed++;
    console.log('PASS  cvs_bench_repro：2 次 plan 逐字节一致 + outPath 报告 + runs 校验');

    // C5) cvs_override —— 只读 / 默认 dry-run / 显式落盘 / validate / apply / remove
    const ovDir = path.join(tmp, 'ov');
    fs.mkdirSync(ovDir, { recursive: true });
    const ovSpec = path.join(ovDir, 'spec.json');
    fs.copyFileSync(fixtureSpec, ovSpec);
    const ovFile = path.join(ovDir, 'overrides.json');

    r = await callTool(v7.send, id++, 'cvs_override', { action: 'list', specPath: `${rel}/ov/spec.json` });
    assert.equal(r.isError, false, r.content[0].text.slice(-400));
    assert.equal(r.structuredContent.result.count, 0);
    assert.deepEqual(r.structuredContent.result.items, []);

    // 默认 dryRun=true：不写 overrides.json。
    r = await callTool(v7.send, id++, 'cvs_override', {
      action: 'set', specPath: `${rel}/ov/spec.json`,
      path: 'rounds[id=r01].style.copy.title', value: 'MCP 覆盖标题',
    });
    assert.equal(r.isError, false);
    assert.equal(r.structuredContent.dryRun, true);
    assert.ok(r.structuredContent.wouldRun.includes('override'));
    assert.ok(r.structuredContent.wouldRun.includes('set'));
    assert.ok(!fs.existsSync(ovFile), '默认 dry-run 不得写 overrides.json');

    // 显式 dryRun:false 才落盘。
    r = await callTool(v7.send, id++, 'cvs_override', {
      action: 'set', specPath: `${rel}/ov/spec.json`,
      path: 'rounds[id=r01].style.copy.title', value: 'MCP 覆盖标题', dryRun: false,
    });
    assert.equal(r.isError, false, r.content[0].text.slice(-400));
    assert.equal(r.structuredContent.result.ok, true);
    assert.equal(r.structuredContent.result.item.path, 'rounds[id=r01].style.copy.title');
    assert.ok(fs.existsSync(ovFile), 'dryRun:false 应写 overrides.json');
    const ovDoc = JSON.parse(fs.readFileSync(ovFile, 'utf8'));
    assert.equal(ovDoc.version, 1);
    assert.equal(ovDoc.items.length, 1);
    assert.equal(ovDoc.items[0].value, 'MCP 覆盖标题');

    r = await callTool(v7.send, id++, 'cvs_override', { action: 'validate', specPath: `${rel}/ov/spec.json` });
    assert.equal(r.isError, false, r.content[0].text.slice(-400));
    assert.equal(r.structuredContent.result.ok, true);
    assert.equal(r.structuredContent.result.applied, 1);
    assert.equal(r.structuredContent.result.count, 1);

    // apply：无 outPath 只读（stdout 即合并后的 spec）；有 outPath 才写副本。
    r = await callTool(v7.send, id++, 'cvs_override', { action: 'apply', specPath: `${rel}/ov/spec.json` });
    assert.equal(r.isError, false, r.content[0].text.slice(-400));
    assert.equal(r.structuredContent.result.format.duration, 41);
    assert.ok(!fs.existsSync(path.join(ovDir, 'applied.spec.json')), 'apply 无 outPath 不得写文件');

    r = await callTool(v7.send, id++, 'cvs_override', {
      action: 'apply', specPath: `${rel}/ov/spec.json`, outPath: `${rel}/ov/applied.spec.json`,
    });
    assert.equal(r.isError, false, r.content[0].text.slice(-400));
    assert.equal(r.structuredContent.outPath, path.join(ovDir, 'applied.spec.json'));
    assert.ok(fs.existsSync(path.join(ovDir, 'applied.spec.json')));
    const applied = JSON.parse(fs.readFileSync(path.join(ovDir, 'applied.spec.json'), 'utf8'));
    assert.equal(applied.rounds[0].style.copy.title, 'MCP 覆盖标题');

    // 非法路径：CLI 报 E_OVERRIDE_PATH，MCP 透传 code；overrides 文件不被改坏。
    r = await callTool(v7.send, id++, 'cvs_override', {
      action: 'set', specPath: `${rel}/ov/spec.json`, path: 'rounds[id=nope].style.copy.title', value: 'x', dryRun: false,
    });
    assert.equal(r.isError, true);
    assert.equal(r.code, 'E_OVERRIDE_PATH');
    assert.equal(JSON.parse(fs.readFileSync(ovFile, 'utf8')).items.length, 1);

    // remove（显式 dryRun:false）→ 0 条。
    r = await callTool(v7.send, id++, 'cvs_override', {
      action: 'remove', specPath: `${rel}/ov/spec.json`, path: 'rounds[id=r01].style.copy.title', dryRun: false,
    });
    assert.equal(r.isError, false, r.content[0].text.slice(-400));
    assert.equal(r.structuredContent.result.removed, 1);
    assert.equal(r.structuredContent.result.remaining, 0);

    // 参数误用：非 set 传 path / 非 remove 传 id → E_USAGE。
    r = await callTool(v7.send, id++, 'cvs_override', { action: 'list', specPath: `${rel}/ov/spec.json`, path: 'meta.name' });
    assert.equal(r.isError, true);
    assert.equal(r.code, 'E_USAGE');
    r = await callTool(v7.send, id++, 'cvs_override', { action: 'clear', specPath: `${rel}/ov/spec.json`, id: 'ov-1' });
    assert.equal(r.isError, true);
    assert.equal(r.code, 'E_USAGE');
    passed++;
    console.log('PASS  cvs_override：list / 默认 dry-run 不写 / dryRun:false 落盘 / validate / apply / E_OVERRIDE_PATH / remove / E_USAGE');
  } finally {
    try { await stopServer(v7, 'v7-enabled'); }
    finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  }

  /* ── D. Browser + v7 组合：36 工具、无重名 ─────────────────────────── */
  const both = startServer({ CVS_ENABLE_BROWSER_TOOLS: '1', CVS_ENABLE_V7_TOOLS: '1' });
  try {
    await rpc(both.send, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v7-test-both' } });
    const listed = await rpc(both.send, 2, 'tools/list');
    const tools = listed.result.tools;
    const names = tools.map((t) => t.name);
    assert.equal(names.length, 36, `Browser+v7 组合应为 23+8+5=36 工具，实际 ${names.length}`);
    assert.equal(new Set(names).size, 36, '组合后工具名不得重复');
    assert.deepEqual(names.slice(0, 23), defaultTools.map((t) => t.name), '前 23 个旧工具名称/顺序不变');
    for (const name of BROWSER_NAMES) assert.ok(names.includes(name), `组合缺浏览器工具 ${name}`);
    for (const name of V7_NAMES) assert.ok(names.includes(name), `组合缺 v7 工具 ${name}`);
    const v7Tools = tools.filter((t) => V7_NAMES.includes(t.name));
    assert.equal(v7Tools.length, 5);
    for (const tool of v7Tools) assertSchemaValid(tool);
    // 组合下 v7 工具仍可真实调用（只读 listCases，不写盘）。
    const r = await callTool(both.send, 3, 'cvs_make', { listCases: true });
    assert.equal(r.isError, false, r.content[0].text.slice(-300));
    assert.equal(r.structuredContent.result.ok, true);
    passed++;
    console.log('PASS  CVS_ENABLE_BROWSER_TOOLS=1 + CVS_ENABLE_V7_TOOLS=1：36 工具、无重名、v7 可调用');
  } finally {
    await stopServer(both, 'browser+v7');
  }

  /* ── E. HTTP transport：v7 env 生效（28 工具 + 实调） ──────────────── */
  const httpChild = spawn(BIN, ['mcp/server.mjs', '--http', '--port', '0', '--host', '127.0.0.1'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CVS_ENABLE_BROWSER_TOOLS: '', CVS_ENABLE_V7_TOOLS: '1' },
    windowsHide: true,
  });
  let httpStderr = '';
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP HTTP startup timeout: ${httpStderr}`)), 10000);
      httpChild.once('error', (error) => { clearTimeout(timer); reject(error); });
      httpChild.once('exit', (code) => { clearTimeout(timer); reject(new Error(`MCP HTTP exited ${code}: ${httpStderr}`)); });
      httpChild.stderr.on('data', (chunk) => {
        httpStderr += chunk.toString('utf8');
        const match = httpStderr.match(/http:\/\/127\.0\.0\.1:(\d+)\/mcp/);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
    });
    const post = async (body) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    const listed = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = listed.result.tools.map((t) => t.name);
    assert.equal(names.length, 28, `HTTP v7 开启应 28 工具，实际 ${names.length}`);
    assert.equal(new Set(names).size, 28);
    for (const name of V7_NAMES) assert.ok(names.includes(name), `HTTP 缺 v7 工具 ${name}`);
    const called = await post({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'cvs_bench_repro', arguments: { specPath: 'fixtures/mini-41s/spec.json', runs: 1 } },
    });
    assert.equal(called.result.isError, false, called.result.content[0].text.slice(-400));
    assert.equal(called.result.structuredContent.result.schema, 'cvs.repro/1');
    assert.equal(called.result.structuredContent.result.identical, true);
    passed++;
    console.log('PASS  HTTP transport：v7 开启 28 工具且 cvs_bench_repro 实调成功');
  } finally {
    if (httpChild.exitCode === null && httpChild.signalCode === null) {
      const closed = new Promise((resolve) => httpChild.once('close', resolve));
      httpChild.kill('SIGTERM');
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (httpChild.exitCode === null && httpChild.signalCode === null) {
        try { httpChild.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
  }

  console.log(`\n${passed} checks passed`);
  if (passed === 0) process.exit(1);
})().catch((e) => { console.error('\n[mcp-v7-test fatal]', e); process.exit(1); });
