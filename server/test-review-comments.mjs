#!/usr/bin/env node
/** test-review-comments.mjs — server-side review comment regressions. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createJobServer } from './api.mjs';
import { createReviewServer } from '../app/review/serve.mjs';
import { createUiServer } from '../app/ui/serve.mjs';
import { setActiveProjectId } from '../app/shared/project-store.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-review-comments-'));
const jobDir = path.join(tmp, 'out', 'api', 'review-test');
fs.mkdirSync(jobDir, { recursive: true });
const server = createJobServer({ root: tmp, compileScript: path.join(tmp, 'unused.mjs') });
const jobKey = 'default\0review-test';
server.jobs.set(jobKey, {
  id: 'review-test',
  dir: jobDir,
  status: 'done',
  projectId: 'default',
  createdAt: new Date().toISOString(),
  startedAt: null,
  finishedAt: new Date().toISOString(),
  exitCode: 0,
  error: null,
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const endpoint = `${base}/jobs/review-test/comments`;
let passes = 0;
let fails = 0;
const ok = (name, fn) => {
  try { fn(); passes++; console.log(`  ok  ${name}`); }
  catch (error) { fails++; console.error(`  FAIL ${name}\n${error.stack || error}`); }
};

try {
  const empty = await fetch(endpoint);
  const emptyBody = await empty.json();
  ok('missing review.json returns an empty comment list', () => {
    assert.equal(empty.status, 200);
    assert.deepEqual(emptyBody.comments, []);
  });

  const created = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ t: 12.5, text: '镜头推进太快，建议留 200ms' }),
  });
  const createdBody = await created.json();
  ok('POST persists a validated comment', () => {
    assert.equal(created.status, 201);
    assert.equal(createdBody.comment.t, 12.5);
    assert.equal(createdBody.comment.text, '镜头推进太快，建议留 200ms');
    assert.match(createdBody.comment.id, /^[a-f0-9-]{36}$/);
    assert.ok(createdBody.comment.createdAt);
  });
  ok('review.json is written inside the job directory', () => {
    const payload = JSON.parse(fs.readFileSync(path.join(jobDir, 'review.json'), 'utf8'));
    assert.equal(payload.schema, 'cvs.review/v1');
    assert.equal(payload.job, 'review-test');
    assert.equal(payload.comments.length, 1);
  });

  const listed = await fetch(endpoint);
  const listedBody = await listed.json();
  ok('GET returns the persisted comment', () => assert.deepEqual(listedBody.comments, [createdBody.comment]));

  const badTime = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: -1, text: 'x' }),
  });
  const badTimeBody = await badTime.json();
  ok('negative comment time is rejected', () => {
    assert.equal(badTime.status, 400);
    assert.equal(badTimeBody.code, 'E_COMMENT_TIME');
  });

  const badText = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 1, text: '   ' }),
  });
  const badTextBody = await badText.json();
  ok('blank comment text is rejected', () => {
    assert.equal(badText.status, 400);
    assert.equal(badTextBody.code, 'E_COMMENT_TEXT');
  });

  const wrongType = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  const wrongTypeBody = await wrongType.json();
  ok('non-JSON comment POST is rejected', () => {
    assert.equal(wrongType.status, 415);
    assert.equal(wrongTypeBody.code, 'E_CONTENT_TYPE');
  });

  const coercibleTime = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: null, text: 'x' }),
  });
  const coercibleTimeBody = await coercibleTime.json();
  ok('non-number comment time is rejected without coercion', () => {
    assert.equal(coercibleTime.status, 400);
    assert.equal(coercibleTimeBody.code, 'E_COMMENT_TIME');
  });
  const numericText = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 1, text: 123 }),
  });
  const numericTextBody = await numericText.json();
  ok('non-string comment text is rejected without coercion', () => {
    assert.equal(numericText.status, 400);
    assert.equal(numericTextBody.code, 'E_COMMENT_TEXT');
  });
  const tooLarge = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 1, text: 'x'.repeat(2 * 1024 * 1024) }),
  });
  const tooLargeBody = await tooLarge.json();
  ok('oversized comment request preserves 413', () => {
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLargeBody.code, 'E_BODY_TOO_LARGE');
  });

  const removed = await fetch(`${endpoint}/${encodeURIComponent(createdBody.comment.id)}`, { method: 'DELETE' });
  ok('DELETE removes the comment', () => assert.equal(removed.status, 200));
  const afterDelete = await (await fetch(endpoint)).json();
  ok('deleted comment stays deleted', () => assert.deepEqual(afterDelete.comments, []));

  const lockDir = path.join(jobDir, 'review.lock');
  fs.mkdirSync(lockDir);
  const pendingLocked = fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 2, text: 'locked write' }),
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  fs.rmdirSync(lockDir);
  const locked = await pendingLocked;
  ok('review write waits for the per-job lock and cleans it up', () => {
    assert.equal(locked.status, 201);
    assert.equal(fs.existsSync(lockDir), false);
  });

  fs.mkdirSync(lockDir);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lockDir, old, old);
  const staleLock = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 2.5, text: 'stale lock' }),
  });
  const staleLockBody = await staleLock.json();
  ok('stale lock fails closed without unsafe takeover', () => {
    assert.equal(staleLock.status, 503);
    assert.equal(staleLockBody.code, 'E_REVIEW_LOCK_STALE');
    assert.equal(fs.existsSync(lockDir), true);
  });
  fs.rmdirSync(lockDir);

  const secondServer = createJobServer({ root: tmp, compileScript: path.join(tmp, 'unused.mjs') });
  secondServer.jobs.set(jobKey, { ...server.jobs.get(jobKey), child: null });
  await new Promise((resolve) => secondServer.listen(0, '127.0.0.1', resolve));
  try {
    const beforeCount = JSON.parse(fs.readFileSync(path.join(jobDir, 'review.json'), 'utf8')).comments.length;
    const writes = Array.from({ length: 40 }, (_, index) => {
      const target = index % 2 === 0 ? base : `http://127.0.0.1:${secondServer.address().port}`;
      return fetch(`${target}/jobs/review-test/comments`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ t: index + 10, text: `concurrent-${index}` }),
      });
    });
    const responses = await Promise.all(writes);
    const afterCount = JSON.parse(fs.readFileSync(path.join(jobDir, 'review.json'), 'utf8')).comments.length;
    ok('two API instances serialize concurrent review writes without loss', () => {
      assert.equal(responses.every((response) => response.status === 201), true);
      assert.equal(afterCount - beforeCount, 40);
      assert.equal(fs.existsSync(lockDir), false);
    });
  } finally {
    await secondServer.shutdown();
  }

  fs.mkdirSync(path.join(tmp, 'projects', 'alpha'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'projects', 'beta'), { recursive: true });
  setActiveProjectId(tmp, 'alpha');
  const wrongProject = await fetch(`${endpoint}?project=beta`);
  const wrongProjectBody = await wrongProject.json();
  ok('project scope prevents cross-project comment access', () => {
    assert.equal(wrongProject.status, 404);
    assert.equal(wrongProjectBody.code, 'E_NOT_FOUND');
  });
  const omittedProject = await fetch(endpoint);
  const omittedProjectBody = await omittedProject.json();
  ok('omitting project defaults to the active project and fails closed', () => {
    assert.equal(omittedProject.status, 404);
    assert.equal(omittedProjectBody.code, 'E_NOT_FOUND');
  });

  const reviewServer = createReviewServer(tmp, { apiTarget: 'http://127.0.0.1:1' });
  await new Promise((resolve) => reviewServer.listen(0, '127.0.0.1', resolve));
  try {
    const projects = await fetch(`http://127.0.0.1:${reviewServer.address().port}/api/projects`);
    const projectsBody = await projects.json();
    ok('standalone review server exposes active project resolution', () => {
      assert.equal(projects.status, 200);
      assert.equal(projectsBody.ok, true);
      assert.equal(projectsBody.active, 'alpha');
    });
    const standaloneWrite = await fetch(`http://127.0.0.1:${reviewServer.address().port}/jobs/review-test/comments?project=default`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 1, text: 'blocked' }),
    });
    ok('standalone review server remains strictly read-only', () => assert.equal(standaloneWrite.status, 405));
  } finally {
    await new Promise((resolve) => reviewServer.close(resolve));
  }

  const proxyCalls = [];
  const mockApi = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      proxyCalls.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, proxied: true }));
    });
  });
  await new Promise((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
  const uiServer = createUiServer(tmp, { apiTarget: `http://127.0.0.1:${mockApi.address().port}` });
  await new Promise((resolve) => uiServer.listen(0, '127.0.0.1', resolve));
  try {
    const payload = JSON.stringify({ t: 4, text: 'through unified UI' });
    const proxied = await fetch(`http://127.0.0.1:${uiServer.address().port}/jobs/review-test/comments?project=default`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload,
    });
    const proxiedBody = await proxied.json();
    ok('unified UI proxies review writes to the writable API', () => {
      assert.equal(proxied.status, 201);
      assert.equal(proxiedBody.proxied, true);
      assert.deepEqual(proxyCalls, [{ method: 'POST', url: '/jobs/review-test/comments?project=default', body: payload }]);
    });
  } finally {
    await new Promise((resolve) => uiServer.close(resolve));
    await new Promise((resolve) => mockApi.close(resolve));
  }

  ok('review UI carries project scope and migrates legacy local master comments', () => {
    const app = fs.readFileSync(new URL('../app/review/app.js', import.meta.url), 'utf8');
    assert.match(app, /cvs\.review\.master/);
    assert.match(app, /function projectQuery\(\)/);
    assert.match(app, /commentsReady/);
    assert.match(app, /master\.mp4\$\{projectQuery\(\)\}/);
  });

  fs.mkdirSync(path.join(jobDir, 'qa'), { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'qa', 'qa-video.json'), JSON.stringify({ ok: true, frames: 300 }));
  fs.writeFileSync(path.join(jobDir, 'qa', 'qa-audio.json'), JSON.stringify({ ok: true, lufs: -14 }));
  fs.writeFileSync(path.join(jobDir, 'qa', 'taste.json'), JSON.stringify({ blocking: false }));
  fs.writeFileSync(path.join(jobDir, 'master.attestation.json'), JSON.stringify({ layers: { container: { sha256: 'abc' } } }));
  const evidence = await fetch(`${base}/jobs/review-test/evidence?project=default`);
  const evidenceBody = await evidence.json();
  ok('evidence endpoint projects QA, taste and attestation summaries', () => {
    assert.equal(evidence.status, 200);
    assert.equal(evidenceBody.evidence.qaVideo.frames, 300);
    assert.equal(evidenceBody.evidence.qaAudio.lufs, -14);
    assert.equal(evidenceBody.evidence.taste.blocking, false);
    assert.equal(evidenceBody.evidence.attestation.layers.container.sha256, 'abc');
    assert.equal(evidenceBody.evidence.score, null);
  });

  fs.writeFileSync(path.join(jobDir, 'qa', 'qa-video.json'), '{broken');
  fs.writeFileSync(path.join(jobDir, 'attestation.json'), JSON.stringify({ stale: true }));
  const corruptEvidence = await fetch(`${base}/jobs/review-test/evidence?project=default`);
  const corruptEvidenceBody = await corruptEvidence.json();
  ok('corrupt evidence fails closed and does not fall back to stale attestation', () => {
    assert.equal(corruptEvidence.status, 500);
    assert.equal(corruptEvidenceBody.code, 'E_EVIDENCE_READ');
  });

  fs.writeFileSync(path.join(jobDir, 'qa', 'qa-video.json'), 'null');
  const nullEvidence = await fetch(`${base}/jobs/review-test/evidence?project=default`);
  const nullEvidenceBody = await nullEvidence.json();
  ok('JSON null evidence is corrupt rather than missing', () => {
    assert.equal(nullEvidence.status, 500);
    assert.equal(nullEvidenceBody.code, 'E_EVIDENCE_READ');
  });

  const corruptReview = JSON.stringify({ schema: 'wrong', job: 'someone-else', comments: [{ id: 'x', t: 'bad', text: '' }] });
  fs.writeFileSync(path.join(jobDir, 'review.json'), corruptReview);
  const corruptReviewGet = await fetch(`${endpoint}?project=default`);
  const corruptReviewGetBody = await corruptReviewGet.json();
  const corruptReviewPost = await fetch(`${endpoint}?project=default`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 3, text: 'must not rewrite' }),
  });
  const corruptReviewPostBody = await corruptReviewPost.json();
  ok('structurally corrupt review storage is never silently filtered or rewritten', () => {
    assert.equal(corruptReviewGet.status, 500);
    assert.equal(corruptReviewGetBody.code, 'E_REVIEW_READ');
    assert.equal(corruptReviewPost.status, 500);
    assert.equal(corruptReviewPostBody.code, 'E_REVIEW_READ');
    assert.equal(fs.readFileSync(path.join(jobDir, 'review.json'), 'utf8'), corruptReview);
  });

  fs.writeFileSync(path.join(jobDir, 'review.json'), '{broken');
  const malformed = await fetch(`${endpoint}?project=default`);
  const malformedBody = await malformed.json();
  ok('malformed review storage fails closed', () => {
    assert.equal(malformed.status, 500);
    assert.equal(malformedBody.code, 'E_REVIEW_READ');
  });
} finally {
  await server.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fails) { console.error(`[test-review-comments] ${passes} passed, ${fails} failed`); process.exit(1); }
console.log(`[test-review-comments] ${passes} passed, ${fails} failed — all green`);
