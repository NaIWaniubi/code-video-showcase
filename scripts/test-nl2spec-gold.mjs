#!/usr/bin/env node
/** test-nl2spec-gold.mjs — the 50-case semantic gold set must stay green. */
import assert from 'node:assert/strict';
import { runGoldEval } from './eval-nl2spec.mjs';

const report = runGoldEval();
assert.equal(report.total, 50, 'gold set must contain exactly 50 cases');
assert.equal(report.failed, 0, `gold failures:\n${report.failures.map((r) => `${r.id}: ${r.errors.join(' | ')}`).join('\n')}`);
assert.equal(report.validRate, 1, 'validRate must be 1');
assert.equal(report.determinismRate, 1, 'determinismRate must be 1');
assert.equal(report.semanticPassRate, 1, 'semanticPassRate must be 1');
console.log(`✓ nl2spec gold ${report.passed}/${report.total} (valid/determinism/semantic all 100%)`);
