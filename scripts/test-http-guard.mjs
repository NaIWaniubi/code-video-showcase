#!/usr/bin/env node
/**
 * test-http-guard.mjs — standalone static servers 的 DNS rebinding / CSRF 回归。
 *
 * 纯 Node：直接启动真实 HTTP 服务并发原始请求，不启动 Chrome。
 * 覆盖统一 guard、六个独立入口、缺失 Host，以及统一 UI 复用 surface handler 的兼容性。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStaticServer as createCanvasServer } from '../app/canvas/serve.mjs';
import { createFrameServer } from '../app/frames/serve.mjs';
import { createReviewServer } from '../app/review/serve.mjs';
import { createStaticServer as createScriptServer, startStaticServer } from '../app/script/serve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const originalAllowedHosts = process.env.CVS_ALLOWED_HOSTS;
delete process.env.CVS_ALLOWED_HOSTS;

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}`);
    console.error(error?.stack || error);
  }
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function withServer(server, fn) {
  if (!server.listening) await listen(server);
  const port = server.address().port;
  try {
    await fn(port);
  } finally {
    await close(server);
  }
}

function request(port, pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    let response = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { response += chunk; });
    socket.on('error', reject);
    socket.on('end', () => resolve(response));
  });
}

function bodyJson(response) {
  try { return JSON.parse(response.text); } catch { return null; }
}

function assertHostRejected(response) {
  assert.equal(response.status, 403);
  assert.equal(bodyJson(response)?.code, 'E_HOST_REJECTED');
}

function assertOriginRejected(response) {
  assert.equal(response.status, 403);
  assert.equal(bodyJson(response)?.code, 'E_ORIGIN_REJECTED');
}

function invokeGuard(guard, { method = 'GET', host, origin, encrypted = false } = {}) {
  const req = {
    method,
    headers: {},
    socket: { encrypted },
    resume() {},
  };
  if (host !== undefined) req.headers.host = host;
  if (origin !== undefined) req.headers.origin = origin;
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
      return this;
    },
    end(body = '') {
      this.body = body;
      return this;
    },
  };
  const allowed = guard(req, res);
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* non-JSON response */ }
  return { allowed, status: res.statusCode, json };
}

async function startWizard() {
  const child = spawn(process.execPath, [path.join(ROOT, 'app', 'wizard', 'serve.mjs'), '--port', '0', '--host', '127.0.0.1'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`wizard startup timeout: ${stderr}`)), 10000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`wizard exited before startup (code=${code}): ${stderr}`));
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const match = stdout.match(/open\s+http:\/\/127\.0\.0\.1:(\d+)\/app\/wizard\//);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });
  return {
    port,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill('SIGTERM');
      });
    },
  };
}

async function main() {
  await test('统一 guard 拒绝缺失、非法与恶意 Host', async () => {
    const { createHttpGuard } = await import('../app/shared/http-guard.mjs');
    const guard = createHttpGuard();
    for (const host of [undefined, '', 'evil.example', 'bad host', 'localhost:abc', '[::1', 'localhost:80:90', 'localhost,evil.example', 'localhost@evil.example', 'localhost\\evil.example']) {
      const result = invokeGuard(guard, { host });
      assert.equal(result.allowed, false, `Host ${JSON.stringify(host)} must be rejected`);
      assert.equal(result.status, 403);
      assert.equal(result.json?.code, 'E_HOST_REJECTED');
    }
  });

  await test('统一 guard 默认允许三个回环 Host 并规范化大小写/尾点', async () => {
    const { createHttpGuard } = await import('../app/shared/http-guard.mjs');
    const guard = createHttpGuard();
    for (const host of ['localhost:5180', '127.0.0.1:5180', '[::1]:5180', 'LOCALHOST:5180', 'localhost.:5180']) {
      const result = invokeGuard(guard, { host });
      assert.equal(result.allowed, true, `Host ${host} must be allowed`);
      assert.equal(result.status, 0);
    }
  });

  await test('统一 guard 对跨 Origin 写请求返回 E_ORIGIN_REJECTED', async () => {
    const { createHttpGuard } = await import('../app/shared/http-guard.mjs');
    const guard = createHttpGuard();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const result = invokeGuard(guard, { method, host: 'localhost:5180', origin: 'http://evil.example' });
      assert.equal(result.allowed, false, `${method} must be rejected`);
      assert.equal(result.status, 403);
      assert.equal(result.json?.code, 'E_ORIGIN_REJECTED');
    }
  });

  await test('统一 guard 允许同源写、无 Origin 客户端与跨 Origin GET', async () => {
    const { createHttpGuard } = await import('../app/shared/http-guard.mjs');
    const guard = createHttpGuard();
    assert.equal(invokeGuard(guard, { method: 'POST', host: 'localhost:5180', origin: 'http://localhost:5180' }).allowed, true);
    assert.equal(invokeGuard(guard, { method: 'POST', host: 'localhost:5180' }).allowed, true);
    assert.equal(invokeGuard(guard, { method: 'GET', host: 'localhost:5180', origin: 'http://evil.example' }).allowed, true);
  });

  await test('统一 guard 的 Origin 比较包含协议与端口', async () => {
    const { createHttpGuard } = await import('../app/shared/http-guard.mjs');
    const guard = createHttpGuard();
    for (const origin of ['http://localhost:5181', 'https://localhost:5180', 'null']) {
      const result = invokeGuard(guard, { method: 'POST', host: 'localhost:5180', origin });
      assert.equal(result.allowed, false, `${origin} must be rejected`);
      assert.equal(result.json?.code, 'E_ORIGIN_REJECTED');
    }
    assert.equal(invokeGuard(guard, { method: 'POST', host: 'localhost:5180', origin: 'https://localhost:5180', encrypted: true }).allowed, true);
  });

  await test('统一 guard 支持显式与 CVS_ALLOWED_HOSTS 配置', async () => {
    const { createHttpGuard } = await import('../app/shared/http-guard.mjs');
    assert.equal(invokeGuard(createHttpGuard({ allowedHosts: ['studio.example'] }), { host: 'studio.example:9999' }).allowed, true);
    process.env.CVS_ALLOWED_HOSTS = 'env.example';
    try {
      assert.equal(invokeGuard(createHttpGuard(), { host: 'env.example:9999' }).allowed, true);
    } finally {
      delete process.env.CVS_ALLOWED_HOSTS;
    }
  });

  await test('canvas 独立入口拒绝 evil Host、接受正常 Host 与同源 GET', async () => {
    const server = createCanvasServer(ROOT);
    await withServer(server, async (port) => {
      const host = `127.0.0.1:${port}`;
      assertHostRejected(await request(port, '/app/canvas/', { headers: { Host: 'evil.example' } }));
      const normal = await request(port, '/app/canvas/', { headers: { Host: host, Origin: `http://${host}` } });
      assert.equal(normal.status, 200);
    });
  });

  await test('frames 独立入口拒绝 evil Host、接受正常 Host 与同源 GET', async () => {
    const server = createFrameServer(ROOT);
    await withServer(server, async (port) => {
      const host = `127.0.0.1:${port}`;
      assertHostRejected(await request(port, '/frames/api/health', { headers: { Host: 'evil.example' } }));
      const normal = await request(port, '/frames/api/health', { headers: { Host: host, Origin: `http://${host}` } });
      assert.equal(normal.status, 200);
      assert.equal(bodyJson(normal)?.ok, true);
    });
  });

  await test('review 独立入口拒绝 evil Host、接受正常 Host 与同源 GET', async () => {
    const server = createReviewServer(ROOT, { apiTarget: 'http://127.0.0.1:1' });
    await withServer(server, async (port) => {
      const host = `127.0.0.1:${port}`;
      assertHostRejected(await request(port, '/app/review/', { headers: { Host: 'evil.example' } }));
      const normal = await request(port, '/app/review/', { headers: { Host: host, Origin: `http://${host}` } });
      assert.equal(normal.status, 200);
    });
  });

  await test('script 独立入口拒绝 evil Host、接受正常 Host 与同源 GET', async () => {
    const server = createScriptServer({ root: ROOT, redirect: '/app/script/' });
    await withServer(server, async (port) => {
      const host = `127.0.0.1:${port}`;
      assertHostRejected(await request(port, '/app/script/', { headers: { Host: 'evil.example' } }));
      const normal = await request(port, '/app/script/', { headers: { Host: host, Origin: `http://${host}` } });
      assert.equal(normal.status, 200);
    });
  });

  await test('versions 独立入口拒绝 evil Host、接受正常 Host 与同源 GET', async () => {
    const server = startStaticServer({ root: ROOT, port: 0, host: '127.0.0.1', redirect: '/app/versions/', quiet: true });
    await withServer(server, async (port) => {
      const host = `127.0.0.1:${port}`;
      assertHostRejected(await request(port, '/app/versions/', { headers: { Host: 'evil.example' } }));
      const normal = await request(port, '/app/versions/', { headers: { Host: host, Origin: `http://${host}` } });
      assert.equal(normal.status, 200);
    });
  });

  await test('wizard 独立入口拒绝 evil Host、接受正常 Host 与同源 GET', async () => {
    const wizard = await startWizard();
    try {
      const host = `127.0.0.1:${wizard.port}`;
      assertHostRejected(await request(wizard.port, '/app/wizard/', { headers: { Host: 'evil.example' } }));
      const normal = await request(wizard.port, '/app/wizard/', { headers: { Host: host, Origin: `http://${host}` } });
      assert.equal(normal.status, 200);
    } finally {
      await wizard.stop();
    }
  });

  await test('六个独立入口的跨 Origin 写请求都在业务处理前返回 403', async () => {
    const cases = [
      [() => createCanvasServer(ROOT), '/app/canvas/'],
      [() => createFrameServer(ROOT), '/frames/api/health'],
      [() => createReviewServer(ROOT, { apiTarget: 'http://127.0.0.1:1' }), '/api/projects'],
      [() => createScriptServer({ root: ROOT, redirect: '/app/script/' }), '/app/script/'],
      [() => startStaticServer({ root: ROOT, port: 0, host: '127.0.0.1', redirect: '/app/versions/', quiet: true }), '/app/versions/'],
    ];
    for (const [createServer, pathname] of cases) {
      const server = createServer();
      await withServer(server, async (port) => {
        const host = `127.0.0.1:${port}`;
        assertOriginRejected(await request(port, pathname, {
          method: 'POST',
          headers: { Host: host, Origin: 'http://evil.example' },
        }));
      });
    }
    const wizard = await startWizard();
    try {
      assertOriginRejected(await request(wizard.port, '/api/analyze-ref', {
        method: 'POST',
        headers: { Host: `127.0.0.1:${wizard.port}`, Origin: 'http://evil.example' },
      }));
    } finally {
      await wizard.stop();
    }
  });

  await test('真实 HTTP/1.0 缺失 Host 返回 E_HOST_REJECTED', async () => {
    const server = createCanvasServer(ROOT);
    await withServer(server, async (port) => {
      const response = await rawRequest(port, 'GET /app/canvas/ HTTP/1.0\r\nConnection: close\r\n\r\n');
      assert.match(response, /^HTTP\/1\.[01] 403\b/);
      assert.match(response, /E_HOST_REJECTED/);
    });
  });

  await test('统一 UI 复用 surface handler 时仍尊重自身 allowedHosts', async () => {
    const { createUiServer } = await import('../app/ui/serve.mjs');
    const server = createUiServer(ROOT, { apiTarget: 'http://127.0.0.1:1', allowedHosts: ['cockpit.test'] });
    await withServer(server, async (port) => {
      const custom = await request(port, '/app/browser/', { headers: { Host: 'cockpit.test' } });
      assert.equal(custom.status, 200);
      assertHostRejected(await request(port, '/app/', { headers: { Host: 'evil.example' } }));
    });
  });

  await test('所有独立服务源码复用同一 createHttpGuard', async () => {
    for (const relative of ['app/canvas/serve.mjs', 'app/frames/serve.mjs', 'app/review/serve.mjs', 'app/script/serve.mjs', 'app/wizard/serve.mjs']) {
      const source = fs.readFileSync(path.join(ROOT, relative), 'utf8');
      assert.match(source, /createHttpGuard/, `${relative} must reuse createHttpGuard`);
    }
    const versions = fs.readFileSync(path.join(ROOT, 'app/versions/serve.mjs'), 'utf8');
    assert.match(versions, /startStaticServer/, 'versions must reuse the guarded script server');
  });
}

main()
  .catch((error) => {
    failed++;
    console.error(error?.stack || error);
  })
  .finally(() => {
    if (originalAllowedHosts === undefined) delete process.env.CVS_ALLOWED_HOSTS;
    else process.env.CVS_ALLOWED_HOSTS = originalAllowedHosts;
    console.log(`[test-http-guard] ${passed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
  });
