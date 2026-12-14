#!/usr/bin/env node
/** test-project-session.mjs — shared workbench project store regressions. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createProjectHandler } from '../app/shared/project-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-project-session-'));
let fails = 0;
const ok = (name, cond, note = '') => {
  if (cond) console.log(`  ok  ${name}${note ? ` — ${note}` : ''}`);
  else { fails++; console.error(`  FAIL ${name}${note ? ` — ${note}` : ''}`); }
};

try {
  fs.writeFileSync(path.join(tmp, 'page.html'), '<!doctype html><canvas width="64" height="64"></canvas><script>window.__ready=true;window.renderFrame=()=>{};window.DURATION=1;</script>');
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
  spec.opening.page = 'page.html';
  spec.ending.page = 'page.html';
  spec.moreCard.page = 'page.html';
  spec.flash.page = 'page.html';
  for (const round of spec.rounds) {
    round.card.page = 'page.html';
    round.style.page = 'page.html';
  }

  const server = http.createServer(createProjectHandler(tmp));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const projectUrl = (id = 'default') => `${base}/api/project?project=${encodeURIComponent(id)}`;
  const put = (body, origin = null, projectId = 'default') => fetch(projectUrl(projectId), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify(body),
  });

  const missing = await fetch(projectUrl());
  const missingBody = await missing.json();
  ok('GET missing project returns 404', missing.status === 404);
  ok('missing project has a registered error code', missingBody.code === 'E_PROJECT_MISSING', `code=${missingBody.code}`);

  const rebound = await new Promise((resolve, reject) => {
    const req = http.request(new URL(`${base}/api/projects`), { method: 'GET', headers: { Host: 'evil.example' } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end();
  });
  ok('DNS rebinding Host is rejected', rebound.status === 403 && rebound.body.code === 'E_ORIGIN', `status=${rebound.status}`);

  const invalid = await put({});
  ok('PUT invalid spec returns 400', invalid.status === 400, `status=${invalid.status}`);

  const malformed = await fetch(projectUrl(), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  });
  const malformedBody = await malformed.json();
  ok('malformed project JSON returns 400', malformed.status === 400, `status=${malformed.status}`);
  ok('malformed project JSON names E_PROJECT_WRITE', malformedBody.code === 'E_PROJECT_WRITE', `code=${malformedBody.code}`);

  const unscoped = await fetch(`${base}/api/project`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(spec),
  });
  const unscopedBody = await unscoped.json();
  ok('unscoped PUT is rejected', unscoped.status === 400, `status=${unscoped.status}`);
  ok('unscoped PUT names E_PROJECT_SCOPE', unscopedBody.code === 'E_PROJECT_SCOPE', `code=${unscopedBody.code}`);

  const saved = await put(spec);
  const savedBody = await saved.json();
  ok('PUT valid spec succeeds', saved.status === 200 && savedBody.ok === true, `status=${saved.status}`);
  ok('PUT writes canonical project.spec.json', fs.existsSync(path.join(tmp, 'project.spec.json')));

  const loaded = await fetch(projectUrl());
  const loadedBody = await loaded.json();
  ok('GET returns the same project', loaded.status === 200 && loadedBody.spec.meta.name === spec.meta.name);

  const hostile = await put(spec, 'http://evil.example');
  ok('cross-origin PUT is rejected', hostile.status === 403, `status=${hostile.status}`);

  const alpha = structuredClone(spec);
  alpha.meta.name = 'ALPHA';
  const beta = structuredClone(spec);
  beta.meta.name = 'BETA';
  const alphaSaved = await put(alpha, null, 'alpha');
  const betaSaved = await put(beta, null, 'beta');
  ok('scoped alpha save succeeds', alphaSaved.status === 200, `status=${alphaSaved.status}`);
  ok('scoped beta save succeeds', betaSaved.status === 200, `status=${betaSaved.status}`);
  const alphaLoaded = await (await fetch(projectUrl('alpha'))).json();
  const betaLoaded = await (await fetch(projectUrl('beta'))).json();
  ok('alpha and beta projects are isolated', alphaLoaded.spec.meta.name === 'ALPHA' && betaLoaded.spec.meta.name === 'BETA');
  const alphaAfterBeta = await (await fetch(projectUrl('alpha'))).json();
  ok('saving beta does not overwrite alpha', alphaAfterBeta.spec.meta.name === 'ALPHA');

  const projectFile = path.join(tmp, 'project.spec.json');
  fs.rmSync(projectFile, { force: true });
  fs.mkdirSync(projectFile);
  const blocked = await put(spec);
  const blockedBody = await blocked.json();
  ok('project filesystem failure returns 500, not 400', blocked.status === 500, `status=${blocked.status}`);
  ok('project filesystem failure names E_PROJECT_WRITE', blockedBody.code === 'E_PROJECT_WRITE', `code=${blockedBody.code}`);

  await new Promise((resolve) => server.close(resolve));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fails) { console.error(`[test-project-session] ${fails} FAIL`); process.exit(1); }
console.log('[test-project-session] all green');
