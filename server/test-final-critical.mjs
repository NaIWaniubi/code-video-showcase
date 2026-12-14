#!/usr/bin/env node
/** E4-FINAL-CRITIC behavioral regressions. Pure Node; no browser, Chrome or FFmpeg. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
const { createJobServer, MAX_JOBS } = await import(process.env.CVS_E4_API_MODULE || './api.mjs');
import { createReviewServer } from '../app/review/serve.mjs';
import { createStaticServer } from '../app/canvas/serve.mjs';
import { getActiveProjectId, setActiveProjectId } from '../app/shared/project-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cvs-e4-${label}-`));
}

function projectDir(root, projectId) {
  return projectId === 'default' ? root : path.join(root, 'projects', projectId);
}

function seedJob(root, projectId, id, options = {}) {
  const dir = path.join(projectDir(root, projectId), 'out', 'api', id);
  fs.mkdirSync(dir, { recursive: true });
  const finishedAt = options.finishedAt || new Date(Date.now() - 60000).toISOString();
  const meta = {
    id,
    projectId: options.metaProjectId ?? projectId,
    status: options.status || 'done',
    exitCode: 0,
    createdAt: new Date(Date.now() - 120000).toISOString(),
    startedAt: null,
    finishedAt,
    error: null,
    outDir: path.relative(root, dir).split(path.sep).join('/'),
  };
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(meta, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'project.spec.json'), JSON.stringify({ meta: { name: id }, rounds: [] }));
  fs.writeFileSync(path.join(dir, 'master.mp4'), options.video || `${projectId}-${id}-video`);
  fs.writeFileSync(path.join(dir, 'build.log'), `${projectId}-${id}-log\n`);
  if (options.review) {
    fs.writeFileSync(path.join(dir, 'review.json'), JSON.stringify({
      schema: 'cvs.review/v1', job: id, comments: options.review,
    }));
  }
  return dir;
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  if (typeof server.shutdown === 'function') await server.shutdown();
  else await new Promise((resolve) => server.close(resolve));
}

async function jsonFetch(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* non-JSON response */ }
  return { response, body, text };
}

function reviewRow(id = 'legacy-1', text = '旧评论') {
  return { id, t: 1.5, text, createdAt: '2026-01-01T00:00:00.000Z' };
}

test('F1: retention is per project and reviewed jobs are retained', async (t) => {
  const root = tempRoot('retention');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const betaDir = seedJob(root, 'beta', 'beta-old', {
    finishedAt: '2020-01-01T00:00:00.000Z', review: [reviewRow('beta-review', 'beta secret')],
  });
  const protectedDir = seedJob(root, 'alpha', 'alpha-protected', {
    finishedAt: '2021-01-01T00:00:00.000Z', review: [reviewRow('keep-me', 'do not evict')],
  });
  for (let index = 0; index < MAX_JOBS; index++) {
    seedJob(root, 'alpha', `alpha-${String(index).padStart(3, '0')}`, {
      finishedAt: new Date(Date.UTC(2022, 0, 1, 0, 0, index)).toISOString(),
    });
  }
  const server = createJobServer({ root, compileScript: path.join(root, 'unused.mjs') });
  t.after(() => close(server));
  const base = await listen(server);

  const retry = await jsonFetch(`${base}/jobs/alpha-000/retry?project=alpha`, { method: 'POST' });
  assert.equal(retry.response.status, 202, retry.text);
  assert.equal(retry.body.projectId, 'alpha');
  assert.equal(fs.existsSync(betaDir), true, 'another project must not be evicted');
  assert.equal(fs.existsSync(path.join(betaDir, 'review.json')), true);
  assert.equal(fs.readdirSync(path.join(root, 'projects', 'alpha', 'out', 'api')).length, MAX_JOBS);
  assert.equal(fs.existsSync(protectedDir), true, 'reviewed job must not be auto-deleted');
  assert.equal(fs.existsSync(path.join(protectedDir, 'review.json')), true);
  const health = await (await fetch(`${base}/health`)).json();
  assert.ok(health.lastEvictions.some((item) => item.projectId === 'alpha' && item.retained?.includes('alpha-protected')),
    `retention must be reported: ${JSON.stringify(health.lastEvictions)}`);
});

test('F6: duplicate job ids in different projects remain independently addressable', async (t) => {
  const root = tempRoot('duplicate-id');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  seedJob(root, 'default', 'same-id', { video: 'DEFAULT-VIDEO' });
  seedJob(root, 'beta', 'same-id', { video: 'BETA-VIDEO' });
  setActiveProjectId(root, 'beta');
  const server = createJobServer({ root, compileScript: path.join(root, 'unused.mjs') });
  t.after(() => close(server));
  const base = await listen(server);
  const scopedDefault = await fetch(`${base}/jobs/same-id/master.mp4?project=default`);
  const scopedBeta = await fetch(`${base}/jobs/same-id/master.mp4?project=beta`);
  const activeBeta = await fetch(`${base}/jobs/same-id/master.mp4`);
  assert.equal(scopedDefault.status, 200);
  assert.equal(await scopedDefault.text(), 'DEFAULT-VIDEO');
  assert.equal(scopedBeta.status, 200);
  assert.equal(await scopedBeta.text(), 'BETA-VIDEO');
  assert.equal(activeBeta.status, 200);
  assert.equal(await activeBeta.text(), 'BETA-VIDEO');
});

test('F3: every job subroute defaults to active project and rejects unknown projects', async (t) => {
  const root = tempRoot('routes');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  seedJob(root, 'alpha', 'j-alpha');
  const betaDir = seedJob(root, 'beta', 'j-beta');
  setActiveProjectId(root, 'alpha');
  const server = createJobServer({ root, compileScript: path.join(root, 'unused.mjs') });
  t.after(() => close(server));
  const base = await listen(server);

  for (const [method, suffix] of [
    ['GET', ''], ['DELETE', ''], ['GET', '/master.mp4'], ['GET', '/files/master.mp4'],
    ['GET', '/log'], ['POST', '/retry'],
  ]) {
    const result = await jsonFetch(`${base}/jobs/j-beta${suffix}`, { method });
    assert.equal(result.response.status, 404, `${method} ${suffix} must not cross active-project boundary: ${result.text}`);
  }
  assert.equal(fs.existsSync(betaDir), true);
  assert.equal((await fetch(`${base}/jobs/j-alpha`)).status, 200);
  assert.equal((await fetch(`${base}/jobs/j-alpha/master.mp4`)).status, 200);
  assert.equal((await fetch(`${base}/jobs/j-alpha/files/master.mp4`)).status, 200);
  assert.equal((await fetch(`${base}/jobs/j-alpha/log`)).status, 200);
  const retry = await jsonFetch(`${base}/jobs/j-alpha/retry`, { method: 'POST' });
  assert.equal(retry.response.status, 202, retry.text);
  assert.equal(retry.body.projectId, 'alpha');
  for (const suffix of ['', '/master.mp4', '/log']) {
    const missing = await jsonFetch(`${base}/jobs/j-alpha${suffix}?project=does-not-exist`);
    assert.equal(missing.response.status, 404, `${suffix} must validate project existence`);
    assert.equal(missing.body.code, 'E_PROJECT_MISSING');
  }
});

test('F4: only a missing active-project file falls back to default', async (t) => {
  const root = tempRoot('active');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(getActiveProjectId(root), 'default');
  const activeFile = path.join(root, '.cvs', 'active-project.json');
  fs.mkdirSync(path.dirname(activeFile), { recursive: true });
  for (const broken of ['{broken', '{"id":"../escape"}', '{"id":123}', '{}', '{"id":"missing"}']) {
    fs.writeFileSync(activeFile, broken);
    assert.throws(() => getActiveProjectId(root), (error) => error.code === 'E_ACTIVE_PROJECT', broken);
  }
  fs.writeFileSync(activeFile, '{"id":"alpha"}');
  fs.mkdirSync(path.join(root, 'projects', 'alpha'), { recursive: true });
  assert.equal(getActiveProjectId(root), 'alpha');

  fs.writeFileSync(activeFile, '{broken');
  const api = createJobServer({ root, compileScript: path.join(root, 'unused.mjs') });
  const review = createReviewServer(root, { apiTarget: 'http://127.0.0.1:1' });
  t.after(() => close(api));
  t.after(() => close(review));
  const apiBase = await listen(api);
  const reviewBase = await listen(review);
  const apiResult = await jsonFetch(`${apiBase}/jobs`);
  assert.equal(apiResult.response.status, 500, apiResult.text);
  assert.equal(apiResult.body.code, 'E_ACTIVE_PROJECT');
  const reviewResult = await jsonFetch(`${reviewBase}/api/projects`);
  assert.equal(reviewResult.response.status, 500, reviewResult.text);
  assert.equal(reviewResult.body.code, 'E_ACTIVE_PROJECT');
});

test('F5: job metadata cannot claim a different project from its directory', async (t) => {
  const root = tempRoot('metadata');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = seedJob(root, 'default', 'j-x', {
    metaProjectId: 'beta', review: [reviewRow('secret', 'default-directory secret')],
  });
  fs.mkdirSync(path.join(root, 'projects', 'beta'), { recursive: true });
  const server = createJobServer({ root, compileScript: path.join(root, 'unused.mjs') });
  t.after(() => close(server));
  const base = await listen(server);
  const owned = await jsonFetch(`${base}/jobs/j-x/comments?project=default`);
  assert.equal(owned.response.status, 500, owned.text);
  assert.equal(owned.body.code, 'E_JOB_METADATA');
  const forged = await jsonFetch(`${base}/jobs/j-x/comments?project=beta`);
  assert.equal(forged.response.status, 404, forged.text);
  assert.equal(forged.body.code, 'E_NOT_FOUND');
  seedJob(root, 'beta', 'j-y', { metaProjectId: 'default' });
  const betaMismatch = await jsonFetch(`${base}/jobs/j-y/comments?project=beta`);
  assert.equal(betaMismatch.response.status, 500, betaMismatch.text);
  assert.equal(betaMismatch.body.code, 'E_JOB_METADATA');
  assert.equal(fs.existsSync(path.join(dir, 'review.json')), true);
});

test('F7: standalone review server is read-only and keeps minimal project GETs', async (t) => {
  const root = tempRoot('readonly');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = createReviewServer(root, { apiTarget: 'http://127.0.0.1:1' });
  t.after(() => close(server));
  const base = await listen(server);
  const projects = await jsonFetch(`${base}/api/projects`);
  assert.equal(projects.response.status, 200, projects.text);
  assert.equal(projects.body.active, 'default');
  assert.equal((await fetch(`${base}/api/project`, { method: 'HEAD' })).status, 404);
  for (const [method, route, body] of [
    ['POST', '/api/projects', { name: 'unexpected-project' }],
    ['POST', '/api/projects/default/select', {}],
    ['PUT', '/api/project?project=default', {}],
    ['POST', '/jobs', {}],
    ['DELETE', '/jobs/j-x', null],
  ]) {
    const result = await jsonFetch(`${base}${route}`, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(result.response.status, 405, `${method} ${route}: ${result.text}`);
    assert.equal(result.response.headers.get('allow'), 'GET, HEAD');
  }
  assert.equal(fs.existsSync(path.join(root, 'projects')), false);
  assert.equal(fs.existsSync(path.join(root, '.cvs', 'active-project.json')), false);
});

test('F8: canvas and review static servers reject junction escapes', async (t) => {
  const root = tempRoot('static-root');
  const outside = tempRoot('static-outside');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'safe.txt'), 'SAFE');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET');
  fs.symlinkSync(outside, path.join(root, 'leak'), process.platform === 'win32' ? 'junction' : 'dir');
  const canvas = createStaticServer(root);
  const review = createReviewServer(root, { apiTarget: 'http://127.0.0.1:1' });
  t.after(() => close(canvas));
  t.after(() => close(review));
  const canvasBase = await listen(canvas);
  const reviewBase = await listen(review);
  for (const base of [canvasBase, reviewBase]) {
    assert.equal(await (await fetch(`${base}/safe.txt`)).text(), 'SAFE');
    for (const method of ['GET', 'HEAD']) {
      const escaped = await fetch(`${base}/leak/secret.txt`, { method });
      assert.equal(escaped.status, 403, `${base} ${method} junction escape`);
      if (method === 'GET') assert.notEqual(await escaped.text(), 'TOP-SECRET');
    }
  }
});

test('F2: API imports legacy localStorage comments only for an empty server review and verifies before removal', async (t) => {
  const root = tempRoot('import');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  seedJob(root, 'alpha', 'j-legacy');
  const server = createJobServer({ root, compileScript: path.join(root, 'unused.mjs') });
  t.after(() => close(server));
  const base = await listen(server);
  const legacy = reviewRow();
  const imported = await jsonFetch(`${base}/jobs/j-legacy/comments/import?project=alpha`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ comments: [legacy] }),
  });
  assert.equal(imported.response.status, 201, imported.text);
  assert.deepEqual(imported.body.comments, [legacy]);
  assert.deepEqual((await (await fetch(`${base}/jobs/j-legacy/comments?project=alpha`)).json()).comments, [legacy]);
  const again = await jsonFetch(`${base}/jobs/j-legacy/comments/import?project=alpha`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ comments: [legacy] }),
  });
  assert.equal(again.response.status, 409, again.text);
  assert.equal(again.body.code, 'E_REVIEW_EXISTS');
});

function fakeElement() {
  const attrs = new Map();
  const element = {
    dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {} }, children: [],
    hidden: false, disabled: false, value: '', textContent: '',
    addEventListener() {}, removeEventListener() {}, append(...items) { this.children.push(...items); },
    appendChild(item) { this.children.push(item); return item; }, replaceChildren(...items) { this.children = items; },
    setAttribute(name, value) { attrs.set(name, String(value)); }, getAttribute(name) { return attrs.get(name) ?? null; },
    removeAttribute(name) { attrs.delete(name); }, querySelectorAll() { return []; }, querySelector() { return fakeElement(); },
    focus() {}, click() {}, load() {}, play() { return Promise.resolve(); }, scrollIntoView() {},
  };
  return element;
}

async function runReviewBoot({ serverComments = [], importedComments = [], verifiedComments = importedComments, failImport = false } = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'app', 'review', 'app.js'), 'utf8')
    .replace(/boot\(\);\s*$/, 'globalThis.__bootPromise = boot();');
  const legacy = reviewRow();
  const storage = new Map([['cvs.review.j-legacy', JSON.stringify([legacy])]]);
  const calls = [];
  const elements = new Map();
  let commentGets = 0;
  const context = {
    console, URL, URLSearchParams, AbortController, AbortSignal, setTimeout, clearTimeout,
    location: { search: '?job=j-legacy&project=alpha' },
    localStorage: {
      getItem(key) { return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, String(value)); },
      removeItem(key) { storage.delete(key); },
    },
    crypto: { randomUUID: () => 'generated-id' },
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, fakeElement());
        return elements.get(id);
      },
      createElement() { return fakeElement(); },
      body: fakeElement(), addEventListener() {}, removeEventListener() {},
    },
    fetch: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('/comments/import')) {
        if (failImport) return new Response(JSON.stringify({ error: 'import failed' }), { status: 500 });
        return new Response(JSON.stringify({ ok: true, comments: importedComments }), { status: 201 });
      }
      if (String(url).includes('/comments')) {
        commentGets++;
        const rows = commentGets === 1 ? serverComments : verifiedComments;
        return new Response(JSON.stringify({ ok: true, comments: rows }), { status: 200 });
      }
      if (String(url).includes('/evidence')) return new Response(JSON.stringify({ ok: true, evidence: {} }), { status: 200 });
      if (String(url).includes('/jobs/j-legacy')) {
        return new Response(JSON.stringify({ id: 'j-legacy', projectId: 'alpha', status: 'done' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'app/review/app.js' });
  await context.__bootPromise;
  await sleep(0);
  return { storage, calls, legacy, elements };
}

test('F2: review boot migrates the legacy job key in explicit project scope and removes it after verification', async () => {
  const migrated = reviewRow('legacy-1', '旧评论');
  const result = await runReviewBoot({ importedComments: [migrated], verifiedComments: [migrated] });
  assert.equal(result.storage.has('cvs.review.j-legacy'), false);
  const importCall = result.calls.find((call) => call.url.includes('/comments/import'));
  assert.ok(importCall, 'legacy job comments must be imported through the API');
  assert.match(importCall.url, /project=alpha/);
  assert.deepEqual(JSON.parse(importCall.init.body).comments, [result.legacy]);
  assert.ok(result.calls.some((call) => call.url.includes('/comments') && call.init.method !== 'POST'), 'migration must read back server state');
});

test('F2: review boot preserves the legacy key when server verification fails', async () => {
  const migrated = reviewRow();
  const result = await runReviewBoot({ importedComments: [migrated], verifiedComments: [] });
  assert.equal(result.storage.get('cvs.review.j-legacy'), JSON.stringify([result.legacy]));
  assert.equal(result.elements.get('commentList').children.length, 1, 'legacy comments remain visible read-only');
});

test('F2: review boot preserves the legacy key when import fails', async () => {
  const result = await runReviewBoot({ failImport: true });
  assert.equal(result.storage.get('cvs.review.j-legacy'), JSON.stringify([result.legacy]));
  assert.equal(result.elements.get('commentList').children.length, 1, 'legacy comments remain visible read-only');
});
