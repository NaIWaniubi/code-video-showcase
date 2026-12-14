#!/usr/bin/env node
/**
 * serve.mjs — 评审页的零依赖静态服务器（复用 app/canvas 的 createStaticServer）。
 *
 *   node app/review/serve.mjs                 # http://127.0.0.1:5185/app/review/
 *   node app/review/serve.mjs --port 5185
 *   node app/review/serve.mjs --root .
 *
 * 只读 GET/HEAD；默认服务仓库根，因此评审页可直接读取
 * /out/api/<job>/project.spec.json 与 /out/api/<job>/master.mp4。
 */
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createStaticServer } from '../canvas/serve.mjs';
import { createProjectHandler } from '../shared/project-store.mjs';
import { createHttpGuard } from '../shared/http-guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, '..', '..');
export const DEFAULT_PORT = 5185;
// 评审页与 API 不同源（5185 vs 5190），API 默认关 CORS → 跨源 fetch 被拦。
// 同源反代 /jobs/* 与 /health 到 API，评审页默认即可用（无需开 CORS）。
const DEFAULT_API_TARGET = process.env.REVIEW_API || 'http://127.0.0.1:5190';
// R4-修红：普通请求单跳 8s；取消（DELETE /jobs/<id>）必须等服务端确认子进程树已死，
// 8s 在机器负载高时会先于 taskkill + waitForChildExit(5s) 超时，把「其实已取消」
// 报成 502 E_API_UNREACHABLE。两个预算都可环境覆盖。
const DEFAULT_PROXY_TIMEOUT_MS = 8000;
const CANCEL_PROXY_TIMEOUT_MS = 30000;

function envInt(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isInteger(raw) && raw > 0 ? raw : fallback;
}

function proxyTimeoutMs(method, pathname) {
  const base = envInt('CVS_API_PROXY_TIMEOUT_MS', DEFAULT_PROXY_TIMEOUT_MS);
  if (String(method || 'GET').toUpperCase() !== 'DELETE') return base;
  if (!/^\/jobs\//.test(pathname)) return base;
  return envInt('CVS_API_PROXY_CANCEL_TIMEOUT_MS', CANCEL_PROXY_TIMEOUT_MS);
}

export function createReviewServer(root = DEFAULT_ROOT, opts = {}) {
  const API_TARGET = opts.apiTarget || DEFAULT_API_TARGET;
  const readOnly = opts.readOnly !== false;
  const guard = createHttpGuard({ allowedHosts: opts.allowedHosts });
  const server = createStaticServer(root, { allowedHosts: opts.allowedHosts });
  const staticHandler = server.listeners('request')[0];
  const projectHandler = createProjectHandler(root);
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    // The unified UI borrows this handler and applies its own configurable guard.
    // Enforce here only when review is running as a standalone listening server.
    if (server.listening && !guard(req, res)) return;
    // This listener is deliberately read-only. In particular, do not mount the
    // full project handler here: it also implements project creation/selection
    // and spec writes, which must stay on the unified workbench/API listener.
    if (readOnly && req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'method not allowed', code: 'E_METHOD' }));
      return;
    }
    let pathname = req.url || '/';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { /* keep raw */ }
    const projectReadRoute = pathname === '/api/project'
      || pathname === '/api/project/status'
      || pathname === '/api/projects'
      || /^\/api\/projects\/[^/]+$/.test(pathname);
    if (projectReadRoute) {
      Promise.resolve(projectHandler(req, res)).catch((e) => {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, code: e.code || 'E_PROJECT', error: String(e.message || e) }));
      });
      return;
    }
    if (pathname.startsWith('/api/')) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unknown read-only project route', code: 'E_ROUTE' }));
      return;
    }
    if (pathname === '/health' || pathname === '/jobs' || pathname.startsWith('/jobs/')) {
      // R3-审计（RT-03 #3/#4）：单跳 8s 超时；浏览器断开即销毁上游。
      // 独立评审口只允许 GET/HEAD，写操作必须走统一 API。
      const target = new URL(API_TARGET);
      const upstreamTimeoutMs = proxyTimeoutMs(req.method, pathname);
      let responded = false;
      const fail = (status, message, code) => {
        if (responded || res.headersSent) return;
        responded = true;
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: message, code }));
      };
      const presponds = (pres) => {
        res.writeHead(pres.statusCode || 502, pres.headers);
        pres.pipe(res);
      };
      const preq = http.request({
        hostname: target.hostname, port: target.port || 80,
        path: req.url, method: req.method,
        headers: { ...req.headers, host: target.host },
        timeout: upstreamTimeoutMs,
      }, presponds);
      preq.on('timeout', () => preq.destroy(new Error('upstream timeout')));
      preq.on('error', (e) => {
        fail(502, /timeout/i.test(String(e && e.message)) ? `API 超时（${API_TARGET} ${Math.round(upstreamTimeoutMs / 1000)}s 无响应）` : `API unreachable at ${API_TARGET}`, 'E_API_UNREACHABLE');
      });
      req.pipe(preq);
      req.on('close', () => { if (!req.complete) preq.destroy(); });   // 浏览器断开即收工
      return;
    }
    staticHandler(req, res);
  });
  return server;
}

export function startReviewServer({ root = DEFAULT_ROOT, port = DEFAULT_PORT, host = '127.0.0.1', apiTarget = null, allowedHosts = undefined } = {}) {
  const server = createReviewServer(root, { apiTarget, allowedHosts });
  return new Promise((resolve, reject) => {
    const onError = (e) => reject(e);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const actual = server.address().port;
      resolve({ server, port: actual, url: `http://${host}:${actual}` });
    });
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--root') out.root = argv[++i];
  }
  return out;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node app/review/serve.mjs [--port 5185] [--root <dir>]');
    process.exit(0);
  }
  const port = Number.isFinite(args.port) ? args.port : DEFAULT_PORT;
  const root = path.resolve(args.root || DEFAULT_ROOT);
  startReviewServer({ root, port })
    .then(({ server, url }) => {
      console.log(`[review] root: ${root}`);
      console.log(`[review] ${url}/app/review/`);
      const stop = () => server.close(() => process.exit(0));
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch((e) => {
      if (e && e.code === 'EADDRINUSE') {
        console.error(`[review] failed: 端口 ${port} 被占（可能已开着另一个 cvs 界面或统一入口）。换一个：node app/review/serve.mjs --port 5187`);
      } else {
        console.error('[review] failed:', (e && e.message) || e);
      }
      process.exit(1);
    });
}
