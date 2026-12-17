#!/usr/bin/env node
/** test-release-evidence.mjs — evidence collector is local, complete and non-publishing. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { collectReleaseEvidence, writeReleaseEvidence } from './release-evidence.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-release-evidence-'));
try {
  const testsPath = path.join(tmp, 'test-all.json');
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(testsPath, JSON.stringify({
    ok: true, suites: 1, passed: 1, failed: 0, knownRed: 0,
    generatedAt: new Date().toISOString(), gitHead: head, results: [{}],
  }));
  const evidence = collectReleaseEvidence({
    tests: testsPath,
    image: 'cvs:test',
    attestation: 'assets/demos/showcase-360.attestation.json',
  });
  assert.equal(evidence.cvsVersion, JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  assert.ok(evidence.git.head);
  assert.equal(evidence.image.ref, 'cvs:test');
  assert.equal(evidence.tests.suites, 1);
  assert.equal(evidence.tests.total, 1);
  assert.equal(evidence.tests.knownRed, 0);
  assert.equal(evidence.tests.gitHead, head);
  assert.equal(evidence.tests.headMatch, true);
  assert.match(evidence.tests.sourceSha256, /^[a-f0-9]{64}$/);
  assert.equal(evidence.attestation.frames, 1230);
  assert.equal(evidence.attestation.planSegments, 19);
  const dir = writeReleaseEvidence(evidence, tmp);
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'release-evidence.json'), 'utf8'));
  const md = fs.readFileSync(path.join(dir, 'RELEASE-EVIDENCE.md'), 'utf8');
  assert.equal(json.cvsVersion, evidence.cvsVersion);
  assert.match(md, /Release evidence/);
  assert.match(md, /does not publish or sign a release/);
  assert.match(md, /HEAD=/);

  // test-all --json 原生报告：passed=null 时用 knownPassed + unknownPassed 归一。
  const nativePath = path.join(tmp, 'test-all-native.json');
  fs.writeFileSync(nativePath, JSON.stringify({
    ok: true, suites: 2, passed: null, knownPassed: 42, unknownPassed: 1, failed: 0, knownRed: 0,
    generatedAt: new Date().toISOString(), gitHead: head, results: [{}, {}],
  }));
  const nativeEvidence = collectReleaseEvidence({ tests: nativePath });
  assert.equal(nativeEvidence.tests.ok, true);
  assert.equal(nativeEvidence.tests.passed, 42);
  assert.equal(nativeEvidence.tests.unknownSuites, 1);
  assert.equal(nativeEvidence.tests.suites, 2);
  const nativeMd = fs.readFileSync(path.join(writeReleaseEvidence(nativeEvidence, tmp), 'RELEASE-EVIDENCE.md'), 'utf8');
  assert.match(nativeMd, /unknown-suites=1/);

  const stalePath = path.join(tmp, 'stale.json');
  fs.writeFileSync(stalePath, JSON.stringify({
    ok: true, suites: 1, passed: 1, failed: 0, gitHead: '0'.repeat(40), results: [{}],
  }));
  assert.throws(() => collectReleaseEvidence({ tests: stalePath }), /stale test report/);

  const inconsistentPath = path.join(tmp, 'inconsistent.json');
  fs.writeFileSync(inconsistentPath, JSON.stringify({
    ok: true, suites: 1, passed: 1, failed: 1, gitHead: head, results: [{}],
  }));
  assert.throws(() => collectReleaseEvidence({ tests: inconsistentPath }), /contradict/);
  console.log('✓ release evidence: HEAD-bound reports + source hashes + stale/inconsistent rejection');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
