#!/usr/bin/env node
/** U2 Studio build-center regression suite. Pure Node; the compiler is a stub. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as jobApi from '../server/api.mjs';
import { createUiServer } from '../app/ui/serve.mjs';
import { createReviewServer } from '../app/review/serve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const fixtureSpec = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL  ${name}\n      ${error?.stack || error}`);
  }
}

async function jsonFetch(url, init = {}) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  return { res, body, text };
}

async function pollJob(base, id, timeoutMs = 12000, projectId = null) {
  const started = Date.now();
  let last = null;
  const query = projectId ? `?project=${encodeURIComponent(projectId)}` : '';
  while (Date.now() - started < timeoutMs) {
    const { res, body } = await jsonFetch(`${base}/jobs/${id}${query}`);
    assert.equal(res.status, 200, `GET /jobs/${id} -> ${res.status}`);
    last = body;
    if (['done', 'failed', 'cancelled'].includes(body.status)) return body;
    await sleep(40);
  }
  throw new Error(`job ${id} timed out (last=${last?.status})`);
}

function makeSpec(name) {
  const spec = structuredClone(fixtureSpec);
  spec.meta = { ...(spec.meta || {}), name, title: name };
  return spec;
}

function writeStubCompiler(root) {
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  const stub = path.join(scripts, 'compile.mjs');
  fs.writeFileSync(stub, `import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const out = path.resolve(arg('--outdir'));
const specPath = path.resolve(arg('--spec'));
fs.mkdirSync(out, { recursive: true });
const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
const name = spec.meta?.name || 'stub';
const plan = {
  stats: { duration: 1, frames: 30, segments: 2, fps: 30 },
  segments: [{ id: '00-opening' }, { id: 'r01-style' }],
};
fs.writeFileSync(path.join(out, 'plan.json'), JSON.stringify(plan, null, 2));
console.log('[compile] stub start ' + name);
console.log('[plan] stub plan ready');
if (name === 'cancel-stub') {
  const heartbeat = process.env.CVS_STUDIO_HEARTBEAT;
  const child = spawn(process.execPath, ['-e', "const fs=require('fs');const p=process.argv[1];setInterval(()=>fs.appendFileSync(p,'x'),40)", heartbeat], { stdio: 'ignore' });
  fs.writeFileSync(path.join(out, 'child.pid'), String(child.pid));
  console.log('[farm] cancel stub running');
  setInterval(() => {}, 1000);
} else if (name === 'fail-stub' || (name === 'retry-stub' && process.env.CVS_STUDIO_RETRY_MARKER && !fs.existsSync(process.env.CVS_STUDIO_RETRY_MARKER))) {
  if (process.env.CVS_STUDIO_RETRY_MARKER) fs.writeFileSync(process.env.CVS_STUDIO_RETRY_MARKER, 'failed');
  fs.writeFileSync(path.join(out, 'render-manifest.json'), JSON.stringify({ segments: { '00-opening': { status: 'failed' } } }, null, 2));
  fs.writeFileSync(path.join(out, 'error.json'), JSON.stringify({
    code: 'E_RENDER', phase: 'render', message: 'intentional stub failure',
    failedSegment: '00-opening', failedSegments: ['00-opening'],
    detailPath: path.join(out, 'render-manifest.json'),
  }, null, 2));
  console.error('[error] [E_RENDER] intentional stub failure');
  process.exit(1);
} else {
  console.log('[farm] batch mode: 1 workers, 2 segments');
  console.log('[00-opening] ✓ 30 frames in 0.1s');
  console.log('[progress] frames=30 totalFrames=60');
  await new Promise((resolve) => setTimeout(resolve, 260));
  fs.writeFileSync(path.join(out, 'render-manifest.json'), JSON.stringify({ segments: {
    '00-opening': { status: 'done' }, 'r01-style': { status: 'running' },
  } }, null, 2));
  console.log('[r01-style] ✓ 30 frames in 0.1s');
  await new Promise((resolve) => setTimeout(resolve, 260));
  fs.writeFileSync(path.join(out, 'render-manifest.json'), JSON.stringify({ segments: {
    '00-opening': { status: 'done' }, 'r01-style': { status: 'done' },
  } }, null, 2));
  console.log('[master] stub master ready');
  fs.writeFileSync(path.join(out, 'master.mp4'), 'stub-master-bytes');
  fs.writeFileSync(path.join(out, 'bilibili.mp4'), 'stub-bilibili-bytes');
  fs.writeFileSync(path.join(out, 'master.srt'), '1\\n00:00:00,000 --> 00:00:01,000\\nstub\\n');
  console.log('[qa] stub qa start');
  await new Promise((resolve) => setTimeout(resolve, 120));
  console.log('[PASS] stub check');
  console.log('[compile] stub done');
}
`);
  return stub;
}

console.log(`[test-studio-build-center] root: ${ROOT}`);

await test('Studio 接线现有 /jobs API、取消、重试、产物与刷新恢复', () => {
  const html = fs.readFileSync(path.join(ROOT, 'app/studio/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'app/studio/app.js'), 'utf8');
  for (const token of ['/jobs', 'cancelBuild', 'retryBuild', 'artifactPlayer', 'buildCenter', 'localStorage', 'locateFailure', 'buildLogDetails', 'Idempotency-Key']) {
    assert.ok((html + app).includes(token), `missing ${token}`);
  }
  assert.match(app, /method:\s*['"]DELETE['"]/, 'cancel must use HTTP DELETE');
  assert.match(app, /\/jobs\//, 'cancel must target /jobs/<id>');
  assert.match(app, /\/retry/, 'retry must call the retry route');
  assert.match(app, /artifact/, 'completed jobs must render artifacts');
});

await test('进度只来自日志与 manifest，不伪造当前段或百分比', () => {
  const plan = { segments: [{ id: '00-opening' }, { id: 'r01-style' }], stats: { segments: 2 } };
  const manifest = { segments: { '00-opening': { status: 'done' }, 'r01-style': { status: 'running' } } };
  const progress = jobApi.computeJobProgress({
    status: 'running', phase: null, plan, manifest,
    log: '[farm] batch mode\n[00-opening] ✓ 30 frames\n[r01-style] capture\n',
  });
  assert.equal(progress.phase, 'render');
  assert.equal(progress.completedSegments, 1);
  assert.equal(progress.totalSegments, 2);
  assert.equal(progress.currentSegment, 'r01-style');
  assert.equal(progress.percent, null, 'segment counts alone must not invent an overall percentage');
  assert.equal(progress.source, 'observed');

  const bytes = jobApi.computeJobProgress({ status: 'running', plan, manifest, log: '[progress] bytes=50 totalBytes=100\n' });
  assert.equal(bytes.percent, 50);
  assert.equal(bytes.progressSource, 'bytes');
  const frames = jobApi.computeJobProgress({ status: 'running', plan, manifest, log: '[progress] frames=30 totalFrames=120\n' });
  assert.equal(frames.percent, 25);
  assert.equal(frames.progressSource, 'frames');
  const encode = jobApi.computeJobProgress({ status: 'running', plan, manifest, log: '[concat] stub encode\n' });
  assert.equal(encode.percent, null, 'unmeasured encode phase must stay indeterminate');

  const cold = jobApi.computeJobProgress({ status: 'running', phase: null, plan: null, manifest: null, log: '' });
  assert.equal(cold.phase, 'starting');
  assert.equal(cold.percent, null);
  assert.equal(cold.currentSegment, null);
  assert.equal(jobApi.computeJobProgress({ status: 'done', phase: null, plan, manifest, log: '' }).percent, 100);
});

await test('job outDir realpath 校验拒绝目录 junction/symlink 逃逸', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u2-out-link-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u2-out-side-'));
  try {
    fs.symlinkSync(outside, path.join(root, 'out'), 'junction');
    assert.throws(() => jobApi.createJobServer({
      root,
      outDir: path.join(root, 'out', 'api'),
      compileScript: path.join(ROOT, 'scripts', 'compile.mjs'),
      validationRoot: ROOT,
    }), (error) => {
      assert.match(error.code || '', /E_PROJECT_PATH/);
      return true;
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-u2-build-'));
fs.mkdirSync(path.join(tempRoot, 'projects', 'alpha'), { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'projects', 'alpha', 'project.spec.json'), JSON.stringify(makeSpec('alpha-project'), null, 2) + '\n');
const stub = writeStubCompiler(tempRoot);
const heartbeat = path.join(tempRoot, 'heartbeat.txt');
const retryMarker = path.join(tempRoot, 'retry.marker');
const oldHeartbeat = process.env.CVS_STUDIO_HEARTBEAT;
const oldRetryMarker = process.env.CVS_STUDIO_RETRY_MARKER;
process.env.CVS_STUDIO_HEARTBEAT = heartbeat;
process.env.CVS_STUDIO_RETRY_MARKER = retryMarker;
let boot;
let uiServer = null;
let uiBase = null;

try {
  boot = await jobApi.startServer({
    port: 0, host: '127.0.0.1', root: tempRoot,
    outDir: path.join(tempRoot, 'out', 'api'), compileScript: stub, validationRoot: ROOT,
  });
  const base = boot.url;
  uiServer = createUiServer(tempRoot, { apiTarget: base });
  await new Promise((resolve) => uiServer.listen(0, '127.0.0.1', resolve));
  uiBase = `http://127.0.0.1:${uiServer.address().port}`;

  await test('构建任务展示真实阶段/百分比并在完成后列出可播放产物', async () => {
    const post = await jsonFetch(`${base}/jobs`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeSpec('progress-stub')),
    });
    assert.equal(post.res.status, 202, JSON.stringify(post.body));
    let sawRender = false;
    let sawProgress = false;
    const started = Date.now();
    let job;
    while (Date.now() - started < 12000) {
      ({ body: job } = await jsonFetch(`${base}/jobs/${post.body.id}`));
      if (job.progress?.phase === 'render') sawRender = true;
      if (job.progress?.completedSegments >= 1 && job.progress?.percent > 0) sawProgress = true;
      if (['done', 'failed', 'cancelled'].includes(job.status)) break;
      await sleep(35);
    }
    assert.equal(job.status, 'done', JSON.stringify(job));
    assert.ok(sawRender, 'render phase was never observed');
    assert.ok(sawProgress, 'manifest-backed progress was never observed');
    assert.equal(job.progress.percent, 100);
    assert.ok(job.artifacts.some((item) => item.name === 'master.mp4' && item.kind === 'video'));
    assert.ok(job.artifacts.some((item) => item.name === 'bilibili.mp4' && item.kind === 'video'));
    const master = await fetch(`${base}/jobs/${job.id}/files/master.mp4`);
    assert.equal(master.status, 200);
    assert.equal(await master.text(), 'stub-master-bytes');
    const ranged = await fetch(`${base}/jobs/${job.id}/files/bilibili.mp4`, { headers: { Range: 'bytes=0-3' } });
    assert.equal(ranged.status, 206);
    assert.equal(await ranged.text(), 'stub');
    const log = await fetch(`${base}/jobs/${job.id}/log`);
    assert.equal(log.status, 200);
    assert.match(await log.text(), /\[compile\] stub start/);
  });

  await test('GET /jobs 支持按项目恢复最近任务', async () => {
    const post = await jsonFetch(`${base}/jobs?project=alpha`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeSpec('project-stub')),
    });
    assert.equal(post.res.status, 202, JSON.stringify(post.body));
    const job = await pollJob(base, post.body.id, 12000, 'alpha');
    assert.equal(job.status, 'done');
    assert.equal(job.projectId, 'alpha');
    assert.ok(job.outDir.startsWith('projects/alpha/out/api/'), job.outDir);
    const list = await jsonFetch(`${base}/jobs?project=alpha`);
    assert.equal(list.res.status, 200);
    assert.equal(list.body.ok, true);
    assert.ok(list.body.jobs.some((item) => item.id === job.id && item.projectId === 'alpha'));
  });

  await test('真实 UI 反代允许 DELETE /jobs，且取消响应返回时子进程已死亡', async () => {
    const post = await jsonFetch(`${uiBase}/jobs?project=default`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeSpec('cancel-stub')),
    });
    assert.equal(post.res.status, 202, JSON.stringify(post.body));
    const id = post.body.id;
    let running = null;
    for (let i = 0; i < 100; i++) {
      ({ body: running } = await jsonFetch(`${uiBase}/jobs/${id}?project=default`));
      if (running.status === 'running' && fs.existsSync(path.join(tempRoot, 'out', 'api', id, 'child.pid'))) break;
      await sleep(30);
    }
    assert.equal(running.status, 'running');
    const childPid = Number(fs.readFileSync(path.join(tempRoot, 'out', 'api', id, 'child.pid'), 'utf8'));
    const del = await jsonFetch(`${uiBase}/jobs/${id}?project=default`, { method: 'DELETE' });
    assert.equal(del.res.status, 200, JSON.stringify(del.body));
    assert.equal(del.body.status, 'cancelled');
    assert.throws(() => process.kill(childPid, 0), /ESRCH|not found|no such process/i, 'cancel returned before the child process died');
  });

  await test('UI 反代与 API 统一 2MiB body 上限，1.5MiB 请求不被旧 1MiB 代理误拦', async () => {
    const payload = `{${'x'.repeat(1536 * 1024)}`;
    const proxy = await jsonFetch(`${uiBase}/jobs?project=default`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload,
    });
    assert.equal(proxy.res.status, 400, JSON.stringify(proxy.body));
    assert.equal(proxy.body.code, 'E_JSON');
    const tooLarge = await jsonFetch(`${uiBase}/jobs?project=default`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: `{${'x'.repeat(2100 * 1024)}`,
    });
    assert.equal(tooLarge.res.status, 413, JSON.stringify(tooLarge.body));
  });

  await test('取消走独立超时预算：DELETE /jobs 不会被普通请求的短预算误杀成 502', async () => {
    const upstream = http.createServer((req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, method: req.method }));
      }, 1200);
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = upstream.address().port;
    const previous = {
      base: process.env.CVS_API_PROXY_TIMEOUT_MS,
      cancel: process.env.CVS_API_PROXY_CANCEL_TIMEOUT_MS,
    };
    process.env.CVS_API_PROXY_TIMEOUT_MS = '400';
    process.env.CVS_API_PROXY_CANCEL_TIMEOUT_MS = '2500';
    const proxy = createReviewServer(tempRoot, { apiTarget: `http://127.0.0.1:${upstreamPort}`, readOnly: false });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyBase = `http://127.0.0.1:${proxy.address().port}`;
    try {
      const get = await jsonFetch(`${proxyBase}/jobs/abc`);
      assert.equal(get.res.status, 502, JSON.stringify(get.body));
      assert.equal(get.body.code, 'E_API_UNREACHABLE');
      const del = await jsonFetch(`${proxyBase}/jobs/abc`, { method: 'DELETE' });
      assert.equal(del.res.status, 200, JSON.stringify(del.body));
      assert.equal(del.body.method, 'DELETE');
    } finally {
      proxy.close();
      upstream.close();
      if (previous.base === undefined) delete process.env.CVS_API_PROXY_TIMEOUT_MS;
      else process.env.CVS_API_PROXY_TIMEOUT_MS = previous.base;
      if (previous.cancel === undefined) delete process.env.CVS_API_PROXY_CANCEL_TIMEOUT_MS;
      else process.env.CVS_API_PROXY_CANCEL_TIMEOUT_MS = previous.cancel;
    }
  });

  await test('取消实现检查 taskkill 退出码，POSIX 使用独立进程组并等待进程树死亡', () => {
    const source = fs.readFileSync(path.join(ROOT, 'server/api.mjs'), 'utf8');
    assert.match(source, /taskkill[\s\S]*\/T[\s\S]*\/F[\s\S]*status/, 'Windows taskkill exit code must be checked');
    assert.match(source, /detached:\s*process\.platform !== ['"]win32['"]/, 'POSIX compiler must run in its own process group');
    assert.match(source, /process\.kill\(-/, 'POSIX cancellation must kill the whole process group');
    assert.match(source, /async function cancelJob|await cancelJob/, 'DELETE must await cancellation completion');
  });

  await test('取消会杀死编译子进程并稳定保持 cancelled', async () => {
    const post = await jsonFetch(`${base}/jobs`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeSpec('cancel-stub')),
    });
    assert.equal(post.res.status, 202, JSON.stringify(post.body));
    const id = post.body.id;
    let running = null;
    for (let i = 0; i < 200; i++) {
      ({ body: running } = await jsonFetch(`${base}/jobs/${id}`));
      // v4.19 CI 实测（ubuntu 慢 runner）：只等 child.pid 不够——心跳孙进程由 stub
      // 编译器再 spawn 一个 node，冷启动可能晚于取消，heartbeat.txt 从未创建，
      // 随后 statSync ENOENT 会被误判成「取消逻辑坏」。等心跳真实落地（>0 字节）再取消。
      if (running.status === 'running'
        && fs.existsSync(path.join(tempRoot, 'out', 'api', id, 'child.pid'))
        && fs.existsSync(heartbeat) && fs.statSync(heartbeat).size > 0) break;
      await sleep(30);
    }
    assert.equal(running.status, 'running');
    assert.ok(fs.existsSync(heartbeat) && fs.statSync(heartbeat).size > 0,
      'heartbeat stub never started before cancel (test sync precondition)');
    const del = await jsonFetch(`${base}/jobs/${id}`, { method: 'DELETE' });
    assert.equal(del.res.status, 200);
    assert.equal(del.body.status, 'cancelled');
    await sleep(650);
    const size1 = fs.statSync(heartbeat).size;
    await sleep(260);
    const size2 = fs.statSync(heartbeat).size;
    assert.equal(size2, size1, 'cancel left the grandchild process running');
    const again = await jsonFetch(`${base}/jobs/${id}`);
    assert.equal(again.body.status, 'cancelled');
  });

  await test('失败保留 phase/段/日志，并可重试同一 spec', async () => {
    const post = await jsonFetch(`${base}/jobs`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeSpec('retry-stub')),
    });
    assert.equal(post.res.status, 202, JSON.stringify(post.body));
    const failed = await pollJob(base, post.body.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.phase, 'render');
    assert.equal(failed.failedSegment, '00-opening');
    assert.match(failed.logPath || '', /build\.log$/);
    const retry = await jsonFetch(`${base}/jobs/${failed.id}/retry`, { method: 'POST', headers: { 'Idempotency-Key': 'retry-once' } });
    assert.equal(retry.res.status, 202, JSON.stringify(retry.body));
    const duplicate = await jsonFetch(`${base}/jobs/${failed.id}/retry`, { method: 'POST', headers: { 'Idempotency-Key': 'retry-once' } });
    assert.equal(duplicate.res.status, 202, JSON.stringify(duplicate.body));
    assert.equal(duplicate.body.id, retry.body.id, 'duplicate retry clicks must return the same job');
    const done = await pollJob(base, retry.body.id);
    assert.equal(done.status, 'done', JSON.stringify(done));
    assert.notEqual(done.id, failed.id);
  });

  await test('服务重启把中断任务如实标失败，而不是假 running', async () => {
    const dir = path.join(tempRoot, 'out', 'api', 'j-restarted');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({
      id: 'j-restarted', status: 'running', exitCode: null,
      createdAt: new Date().toISOString(), startedAt: new Date().toISOString(),
      finishedAt: null, error: null, root: tempRoot, outDir: 'out/api/j-restarted', projectId: 'default',
    }));
    const restarted = jobApi.createJobServer({
      root: tempRoot, outDir: path.join(tempRoot, 'out', 'api'), compileScript: stub, validationRoot: ROOT,
    });
    await new Promise((resolve) => restarted.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${restarted.address().port}/jobs/j-restarted`;
      const { res, body } = await jsonFetch(url);
      assert.equal(res.status, 200);
      assert.equal(body.status, 'failed');
      assert.match(body.error || '', /restarted|interrupted/i);
    } finally {
      await new Promise((resolve) => restarted.close(resolve));
    }
  });
} finally {
  if (uiServer) await new Promise((resolve) => uiServer.close(resolve));
  if (boot) await boot.server.shutdown();
  if (oldHeartbeat === undefined) delete process.env.CVS_STUDIO_HEARTBEAT; else process.env.CVS_STUDIO_HEARTBEAT = oldHeartbeat;
  if (oldRetryMarker === undefined) delete process.env.CVS_STUDIO_RETRY_MARKER; else process.env.CVS_STUDIO_RETRY_MARKER = oldRetryMarker;
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`\nRan ${passed + failed} tests`);
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
