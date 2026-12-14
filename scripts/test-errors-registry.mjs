#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY_PATH = path.join(ROOT, 'schema', 'errors.json');
const DOC_PATH = path.join(ROOT, 'docs', 'ERRORS.md');
const ERRORS_SCRIPT = path.join(ROOT, 'scripts', 'errors.mjs');

const requiredCodes = [
  'E_ACTIVE_PROJECT', 'E_ASR_BACKUP', 'E_ASR_CANCELLED', 'E_ASR_MEDIA', 'E_ASR_TIMEOUT',
  'E_ASSET_COLLISION', 'E_ASSET_EMPTY', 'E_ASSET_KIND', 'E_ASSET_LICENSE', 'E_ASSET_SIGNATURE',
  'E_ASSET_TYPE', 'E_ASSET_WRITE', 'E_AUDIO_DUCK_EXPLICIT', 'E_AUDIO_MASTER', 'E_AUDIO_MASTER_REQUIRED',
  'E_CANCEL_TIMEOUT', 'E_CAPTION_STYLE', 'E_CAPTION_VO', 'E_COMMENT_ID', 'E_COMMENT_IMPORT',
  'E_COMMENT_TEXT', 'E_COMMENT_TIME', 'E_EASE', 'E_EVIDENCE_READ', 'E_FLASH_DURATIONS',
  'E_JOB_ACTIVE', 'E_JOB_DUPLICATE', 'E_JOB_METADATA', 'E_JOB_READ', 'E_POST_PARAM',
  'E_PREMIUM_CONFIG', 'E_PREMIUM_HOOK', 'E_PREMIUM_PAGE', 'E_PROFILE', 'E_PROJECT_ID',
  'E_PROJECT_PATH', 'E_PROJECT_SCOPE', 'E_REVIEW_EXISTS', 'E_REVIEW_LOCK', 'E_REVIEW_LOCK_STALE',
  'E_REVIEW_READ', 'E_REVIEW_WRITE', 'E_SEGMENT_DURATION', 'E_TRANSITION_OUT', 'E_VERSION_CONFLICT',
  'E_VOICE_ARG', 'E_VOICE_ASSET', 'E_VOICE_ASSET_ID', 'E_VOICE_BACKEND', 'E_VOICE_BACKUP',
  'E_VOICE_CANCELLED', 'E_VOICE_COMMAND', 'E_VOICE_HASH', 'E_VOICE_MEDIA', 'E_VOICE_MODEL',
  'E_VOICE_QA_THRESHOLD', 'E_VOICE_RUN', 'E_VOICE_SOURCE', 'E_VOICE_TEXT', 'E_VOICE_TIMEOUT',
  'E_VOICE_TIMING', 'E_VOICE_WAV', 'E_VOICE_WORDS', 'E_VOICE_WORDS_REQUIRED',
];

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok ${passed + failed} - ${name}`);
    console.error(error?.stack || error);
  }
}

const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));

test('all 64 emitted codes have complete non-placeholder registry entries', () => {
  assert.equal(requiredCodes.length, 64);
  const problems = [];
  for (const code of requiredCodes) {
    const entry = registry.codes[code];
    if (!entry) {
      problems.push(`${code}: missing`);
      continue;
    }
    if (typeof entry.phase !== 'string' || !entry.phase.trim()) problems.push(`${code}: invalid phase`);
    if (!Number.isInteger(entry.exit)) problems.push(`${code}: invalid exit`);
    if (typeof entry.meaning !== 'string' || entry.meaning.trim().length < 8 || entry.meaning.includes('自动登记')) {
      problems.push(`${code}: placeholder meaning`);
    }
    if (typeof entry.action !== 'string' || entry.action.trim().length < 8 || entry.action.includes('自动登记')) {
      problems.push(`${code}: placeholder action`);
    }
    if (entry.auto === true) problems.push(`${code}: auto placeholder`);
  }
  assert.deepEqual(problems, []);
});

test('main-thread MCP registrations are preserved', () => {
  assert.equal(registry.codes.E_MCP_BUSY?.phase, 'mcp');
  assert.equal(registry.codes.E_MCP_BUSY?.exit, 429);
  assert.equal(registry.codes.E_MCP_DUPLICATE_ID?.phase, 'mcp');
  assert.equal(registry.codes.E_MCP_DUPLICATE_ID?.exit, 2);
});

test('errors scanner reports zero unregistered codes', () => {
  const result = spawnSync(process.execPath, [ERRORS_SCRIPT, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.unknown, []);
  assert.equal(report.coverage, 100);
});

test('errors gate passes and generated docs contain every registered code', () => {
  const result = spawnSync(process.execPath, [ERRORS_SCRIPT, '--check'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /coverage 100%/);
  const doc = fs.readFileSync(DOC_PATH, 'utf8');
  const missing = Object.keys(registry.codes).filter((code) => !doc.includes(`\`${code}\``));
  assert.deepEqual(missing, []);
  assert.match(doc, /- 未注册：0\n/);
});

console.log(`Ran ${passed + failed} tests`);
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
