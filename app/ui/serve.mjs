#!/usr/bin/env node
/**
 * serve.mjs — 统一工作台：一个端口跑齐创作界面、Browser Cockpit、帧 API 与评审反代。
 *
 *   node app/ui/serve.mjs                 # http://127.0.0.1:5180/app/
 *   node app/ui/serve.mjs --port 5199
 *   cvs ui
 *
 * 为什么要有它：六个 surface 原本各起一个端口（5181–5186），彼此没有入口也没有
 * 返回路径；用户从 README 里一个个抄 URL。统一服务器把静态页、/frames/api/*、
 * /jobs/*（反代到 API）挂在同一 origin，/app/ 首页就是导航。
 *
 * 仍然可以单独起某个 surface（`cvs canvas` / `cvs frames` / `cvs review`），
 * 行为不变。默认只绑 127.0.0.1。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFrameServer, DEFAULT_ROOT } from '../frames/serve.mjs';
import { createReviewServer } from '../review/serve.mjs';
import { createProjectHandler } from '../shared/project-store.mjs';
import { createStudioHandler } from '../../server/studio-api.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PORT = 5180;
export { DEFAULT_ROOT };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function normalizeHostHeader(value) {
  const raw = String(value || '').trim();
  if (!raw || /[\s/@\\?#]/.test(raw)) return null;
  if (raw.startsWith('[')) {
    const match = raw.match(/^\[([0-9a-fA-F:]+)\](?::(\d+))?$/);
    if (!match) return null;
    return match[1].toLowerCase();
  }
  const parts = raw.split(':');
  if (parts.length > 2) return null;
  const host = parts[0].toLowerCase().replace(/\.$/, '');
  if (!host || host === '.') return null;
  if (parts[1] !== undefined && !/^\d+$/.test(parts[1])) return null;
  return host;
}

function configuredHosts(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(',');
  return values.map(normalizeHostHeader).filter(Boolean);
}

function sendJson(res, status, body) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function guardHostAndOrigin(req, res, allowedHosts) {
  const requestHost = normalizeHostHeader(req.headers.host);
  if (!requestHost || !allowedHosts.has(requestHost)) {
    sendJson(res, 403, { ok: false, code: 'E_HOST_REJECTED', error: 'This host is not allowed.' });
    return false;
  }
  const method = String(req.method || 'GET').toUpperCase();
  const origin = req.headers.origin;
  if (WRITE_METHODS.has(method) && origin) {
    let parsed = null;
    let expectedOrigin = null;
    try {
      parsed = new URL(origin);
      expectedOrigin = new URL(`${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`).origin;
    } catch { /* rejected below */ }
    if (!parsed || !expectedOrigin || parsed.origin !== expectedOrigin) {
      sendJson(res, 403, { ok: false, code: 'E_ORIGIN_REJECTED', error: 'Cross-origin writes are not allowed.' });
      return false;
    }
  }
  return true;
}

function createBrowserApiBridge(root, opts = {}) {
  if (typeof opts.browserApiHandler === 'function') return () => Promise.resolve(opts.browserApiHandler);
  let pending = null;
  return () => {
    if (!pending) {
      pending = (async () => {
        const module = await import('../../server/bot-api.mjs');
        const factory = module.createBotApiHandler || module.createBotApi;
        if (typeof factory !== 'function') throw new Error('createBotApiHandler export is missing');
        const factoryOptions = { root };
        if (opts.botRunner) factoryOptions.runner = opts.botRunner;
        const handler = await factory(factoryOptions);
        if (typeof handler === 'function') return handler;
        if (handler && typeof handler.handler === 'function') return handler.handler;
        if (handler && typeof handler.handle === 'function') return handler.handle;
        throw new Error('createBotApiHandler did not return a request handler');
      })().catch(() => null);
    }
    return pending;
  };
}

/** 把各 surface 的 request listener 按路径前缀挂到同一个 server。 */
export function createUiServer(root = DEFAULT_ROOT, opts = {}) {
  const frames = createFrameServer(root);
  const review = createReviewServer(root, { apiTarget: opts.apiTarget, readOnly: false });
  const frameHandler = frames.listeners('request')[0];
  const reviewHandler = review.listeners('request')[0];
  const packageStatic = createFrameServer(DEFAULT_ROOT);
  const packageHandler = packageStatic.listeners('request')[0];
  const projectHandler = createProjectHandler(root);
  const studioHandler = createStudioHandler(root);
  const allowedHosts = new Set([...LOOPBACK_HOSTS, ...configuredHosts(opts.allowedHosts), ...configuredHosts(process.env.CVS_ALLOWED_HOSTS)]);
  const getBrowserApiHandler = createBrowserApiBridge(root, opts);

  const server = http.createServer((req, res) => {
    if (!guardHostAndOrigin(req, res, allowedHosts)) return;
    let pathname;
    try { pathname = new URL(req.url || '/', 'http://localhost').pathname; } catch { res.writeHead(400).end('bad request'); return; }
    // R3-审计（RT-03 #8）：仓库根没有 index.html，直敲 http://127.0.0.1:5180/ 会吃到裸 404。
    // 「一个端口跑齐」的承诺要求第一眼就落在首页。
    if (pathname === '/') {
      res.writeHead(302, { Location: '/app/' }).end();
      return;
    }
    if (pathname === '/app/browser') {
      res.writeHead(308, { Location: '/app/browser/' }).end();
      return;
    }
    if (pathname === '/app/browser/' || pathname.startsWith('/app/browser/')) { packageHandler(req, res); return; }
    if (pathname === '/api/browser' || pathname.startsWith('/api/browser/') || pathname === '/api/bot' || pathname.startsWith('/api/bot/')) {
      void getBrowserApiHandler().then((handler) => {
        if (!handler) {
          sendJson(res, 503, { ok: false, code: 'E_BROWSER_API_UNAVAILABLE', error: '浏览器服务未启动，请先启动本地服务。' });
          return;
        }
        try { Promise.resolve(handler(req, res)).catch(() => {
          if (!res.writableEnded) sendJson(res, 500, { ok: false, code: 'E_BROWSER_SERVER', error: '浏览器服务暂时不可用。' });
        }); }
        catch { if (!res.writableEnded) sendJson(res, 500, { ok: false, code: 'E_BROWSER_SERVER', error: '浏览器服务暂时不可用。' }); }
      });
      return;
    }
    if (pathname === '/frames/api' || pathname.startsWith('/frames/api/')) { frameHandler(req, res); return; }
    if (pathname === '/api/project' || pathname.startsWith('/api/project/') || pathname === '/api/projects' || pathname.startsWith('/api/projects/')) { Promise.resolve(projectHandler(req, res)).catch((e) => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, code: e.code || 'E_PROJECT', error: String(e.message || e) }));
    }); return; }
    if (pathname === '/api/studio' || pathname.startsWith('/api/studio/')) { Promise.resolve(studioHandler(req, res)).catch((e) => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, code: e.code || 'E_PROVIDER', error: String(e.message || e) }));
    }); return; }
    if (pathname === '/health' || pathname === '/jobs' || pathname.startsWith('/jobs/')) { reviewHandler(req, res); return; }
    // Product UI and runtime libraries always come from the installed package,
    // not from the user's project root. Templates prefer the project and fall
    // back to package defaults so scaffold/external roots keep working.
    if (pathname.startsWith('/app/') || pathname.startsWith('/lib/')) { packageHandler(req, res); return; }
    if (pathname.startsWith('/shared/fonts/') || pathname.startsWith('/fixtures/')) {
      const rel = pathname.slice(1);
      const projectFile = path.resolve(root, rel);
      const packageFile = path.resolve(DEFAULT_ROOT, rel);
      if (fs.existsSync(projectFile) || !fs.existsSync(packageFile)) frameHandler(req, res);
      else packageHandler(req, res);
      return;
    }
    if (pathname.startsWith('/templates/')) {
      const rel = pathname.slice(1);
      const projectFile = path.resolve(root, rel);
      const packageFile = path.resolve(DEFAULT_ROOT, rel);
      if (fs.existsSync(projectFile) || !fs.existsSync(packageFile)) frameHandler(req, res);
      else packageHandler(req, res);
      return;
    }
    frameHandler(req, res);   // 静态资源 + 404，与单独起 frames 时一致
  });

  server.cvsDispose = () => frames.cvsDispose?.();
  server.on('close', () => server.cvsDispose());
  return server;
}

export function startUiServer({ root = DEFAULT_ROOT, port = DEFAULT_PORT, host = '127.0.0.1', apiTarget = null, allowedHosts = null, browserApiHandler = null, botRunner = null } = {}) {
  const server = createUiServer(root, { apiTarget, allowedHosts, browserApiHandler, botRunner });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const actual = server.address().port;
      resolve({ server, port: actual, url: `http://${host}:${actual}` });
    });
  });
}

// ── CLI ────────────────────────────────────────────────────────────────────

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
    console.log(`Usage: node app/ui/serve.mjs [--port 5180] [--root <dir>]

  http://127.0.0.1:5180/app/          持久创作工作台（左侧导航/舞台/检查器）
  /app/overview/ 产品概览与画风案例   /app/studio/   生图/滤镜/视频/流程
  /app/wizard/   生成 spec
  /app/canvas/   画布微调             /app/script/   剧本表格
  /app/versions/ 版本树               /app/review/   评审
  /app/frames/   逐帧实时预览         /app/verify/   离线证书复核
  /app/browser/  Agent 浏览器 / Bot 驾驶舱
  /api/project   统一项目会话         /api/studio/*  Provider 与素材 API
  /api/browser/* 浏览器与 Bot API       /frames/api/*  帧 API
  /jobs/*        反代到 5190 的编译 API`);
    process.exit(0);
  }
  const root = path.resolve(args.root || process.cwd());
  const port = Number.isFinite(args.port) ? args.port : DEFAULT_PORT;
  startUiServer({ root, port })
    .then(({ server, url }) => {
      console.log(`[ui] root: ${root}`);
      console.log(`[ui] ${url}/app/`);
      console.log('[ui] Studio / 向导 / 画布 / 剧本 / 版本 / 评审 / 帧预览 都在这里；Ctrl+C 停止');
      const stop = () => server.close(() => process.exit(0));
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch((e) => {
      if (e && e.code === 'EADDRINUSE') {
        console.error(`[ui] failed: 端口 ${port} 被占（可能已开着另一个 cvs 界面或统一入口）。换一个：node app/ui/serve.mjs --port 5199`);
      } else {
        console.error('[ui] failed:', e && e.message || e);
      }
      process.exit(1);
    });
}
