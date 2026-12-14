import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { masterUrl, selectMasterJob, previewStatus, clampSeek, frameAtTime, shouldCorrectDrift, loopBounds } from '../app/timeline/preview.mjs';

const jobs = [
  { id: 'old', projectId: 'p1', status: 'done', createdAt: '2026-01-01', artifacts: [{ name: 'master.mp4' }] },
  { id: 'new', projectId: 'p1', status: 'done', createdAt: '2026-01-02', artifacts: [{ name: 'master.mp4' }] },
  { id: 'other', projectId: 'p2', status: 'done', createdAt: '2026-01-03', artifacts: [{ name: 'master.mp4' }] },
  { id: 'failed', projectId: 'p1', status: 'failed', createdAt: '2026-01-04', artifacts: [{ name: 'master.mp4' }] },
];

test('master selection stays in project scope and ignores incomplete jobs', () => {
  assert.equal(selectMasterJob(jobs, 'p1').id, 'new');
  assert.equal(selectMasterJob(jobs, 'missing'), null);
  assert.equal(selectMasterJob(jobs, 'p2').id, 'other');
});

test('master URL uses the existing Range-capable job endpoint', () => {
  assert.equal(masterUrl({ id: 'abc' }, 'p1'), '/jobs/abc/master.mp4?project=p1');
  assert.throws(() => masterUrl({ id: '../bad' }, 'p1'), /job|id/i);
});

test('dirty preview is explicitly stale and never claims draft audio', () => {
  const status = previewStatus({ built: true, dirty: true, draftAvailable: false, fps: 30 });
  assert.equal(status.audible, false);
  assert.match(status.message, /母版|已构建/);
  assert.match(status.message, /无声|不支持|草稿/);
  assert.equal(previewStatus({ built: false, dirty: false, draftAvailable: false }).audible, false);
  assert.equal(previewStatus({ built: true, dirty: false, draftAvailable: false }).audible, true);
});

test('seek clamps to media and frame stepping is deterministic', () => {
  assert.equal(clampSeek(12, 10), 10);
  assert.equal(clampSeek(-1, 10), 0);
  assert.equal(clampSeek(Number.NaN, 10), 0);
  assert.equal(frameAtTime(1.01, 30), 30);
  assert.equal(frameAtTime(1.02, 30), 31);
});

test('A/V correction threshold is 120ms and loop bounds are ordered', () => {
  assert.equal(shouldCorrectDrift(0.12, false), false);
  assert.equal(shouldCorrectDrift(0.121, false), true);
  assert.equal(shouldCorrectDrift(0.001, true), true);
  assert.deepEqual(loopBounds(5, 2, 10), [2, 5]);
  assert.deepEqual(loopBounds(1, 5, 10), [1, 5]);
});

test('frames UI wires video sync, safe area, letterbox, fullscreen and honest draft notice', async () => {
  const html = await readFile(new URL('../app/frames/index.html', import.meta.url), 'utf8');
  const js = await readFile(new URL('../app/frames/app.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../app/frames/style.css', import.meta.url), 'utf8');
  for (const token of ['masterVideo', 'safe-area', 'letterbox', 'fullscreenBtn', 'masterStatus']) assert.ok(html.includes(token), `missing ${token}`);
  for (const token of ["from '../timeline/preview.mjs'", 'requestVideoFrameCallback', 'shouldCorrectDrift', 'loadMaster', 'currentTime =']) {
    assert.ok(js.includes(token), `missing ${token}`);
  }
  assert.ok(js.includes('job.specPath.replace'), 'built spec must use the static artifact path, not the restricted job-files endpoint');
  assert.ok(js.includes('drawImage(el.masterVideo'), 'master frame download must not call the frame API without a source id');
  assert.ok(css.includes('object-fit: contain'), 'letterbox must preserve the whole frame');
  assert.ok(html.includes('低清') && html.includes('草稿') && html.includes('暂不支持'), 'draft limitation must be visible');
});
