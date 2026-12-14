#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { planWorkflow, validateWorkflow, topoSort, WORKFLOW_TEMPLATES } from '../lib/workflow/index.mjs';

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

test('four workflow templates are available', () => {
  assert.equal(WORKFLOW_TEMPLATES.length, 4);
  assert.deepEqual(WORKFLOW_TEMPLATES.map((x) => x.id), ['product-launch', 'explainer', 'brand-film', 'social-ad']);
});

test('brief produces a valid spec and ordered workflow', () => {
  const out = planWorkflow({ brief: '做一个 30 秒赛博像素产品发布片', duration: 30, platform: 'douyin' });
  assert.equal(out.template, 'product-launch');
  assert.equal(out.spec.format.width, 1080);
  assert.equal(out.spec.format.height, 1920);
  assert.ok(out.shots.length >= 4);
  assert.equal(validateWorkflow(out.workflow).ok, true);
  assert.deepEqual(topoSort(out.workflow), ['brief', 'script', 'images', 'grade', 'motion', 'compile', 'qa']);
});

test('knowledge brief selects explainer and landscape default', () => {
  const out = planWorkflow({ brief: '科普：黑洞是怎么形成的', duration: 36, platform: 'youtube' });
  assert.equal(out.template, 'explainer');
  assert.equal(out.spec.format.width, 1920);
  assert.equal(out.spec.format.height, 1080);
});

test('invalid DAG shapes are rejected', () => {
  assert.equal(validateWorkflow({ nodes: [], edges: [] }).ok, true);
  assert.equal(validateWorkflow({ nodes: [{ id: 'a', type: 'brief' }], edges: [['a', 'missing']] }).ok, false);
  assert.equal(validateWorkflow({ nodes: [{ id: 'a', type: 'brief' }, { id: 'b', type: 'script' }], edges: [['a', 'b'], ['b', 'a']] }).ok, false);
  assert.equal(validateWorkflow({ nodes: [{ id: 'a', type: 'bogus' }], edges: [] }).ok, false);
});

test('CLI plan writes workflow and validate accepts it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-workflow-'));
  try {
    const out = path.join(dir, 'workflow.json');
    const r = spawnSync(process.execPath, [path.resolve('scripts/workflow.mjs'), 'plan', '--brief', '品牌短片', '--duration', '24', '--out', out], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(out));
    const v = spawnSync(process.execPath, [path.resolve('scripts/workflow.mjs'), 'validate', out], { encoding: 'utf8' });
    assert.equal(v.status, 0, v.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

console.log(`\n${passed} checks passed`);
