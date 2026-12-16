#!/usr/bin/env node
/** test-known-red.mjs — exact assertion + observed digest + expiry guards. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKnownRed, matchKnownRed, isKnownRedExpired } from './lib/known-red.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const registry = loadKnownRed({ today: '2026-12-05' });
assert.equal(registry.entries.length, 4);
// 豁免只允许「已观测到的 CI digest」：要么留空（报警不涂绿），要么只含 64 位十六进制实测值。
// v4.19 nightly run 49672715286 首次为 G13-D7-BIGCARD-CONTENT 记录了实测 digest，故此处
// 从「全部必须为空」改为「每项要么空、要么全是合法 digest」——守卫本意（不许凭空豁免）不变。
assert.ok(
  registry.entries.every((entry) => entry.allowedDriftDigests.every((d) => /^[0-9a-f]{64}$/.test(d))),
  'waivers may only carry observed 64-hex CI digests',
);

const digest = 'a'.repeat(64);
const synthetic = {
  today: '2026-12-05',
  entries: [{
    id: 'TEST', suite: 'scripts/test-x.mjs', assertions: ['exact assertion'],
    expires: '2027-01-31', allowedDriftDigests: [digest],
    owner: 'test', reason: 'test', evidence: 'test', exitCondition: 'test',
  }],
};
const hit = matchKnownRed(synthetic, {
  suite: 'scripts/test-x.mjs', assertion: 'exact assertion', detail: `drift ${digest}`,
});
assert.ok(hit);
assert.equal(hit.entry.id, 'TEST');
assert.equal(hit.expired, false);

assert.equal(matchKnownRed(synthetic, {
  suite: 'scripts/test-x.mjs', assertion: 'exact assertion', detail: `drift ${'b'.repeat(64)}`,
}), null, 'unobserved digest must not match');
assert.equal(matchKnownRed(synthetic, {
  suite: 'scripts/test-x.mjs', assertion: 'exact assertion', detail: 'no digest',
}), null, 'missing digest must not match');
assert.equal(matchKnownRed(synthetic, {
  suite: 'scripts/test-x.mjs', assertion: 'exact assertion (extra)', detail: `drift ${digest}`,
}), null, 'partial assertion names must not match');
assert.equal(matchKnownRed(synthetic, {
  suite: 'scripts/test-other.mjs', assertion: 'exact assertion', detail: `drift ${digest}`,
}), null, 'other suites must not match');

const expired = matchKnownRed(synthetic, {
  suite: 'scripts/test-x.mjs', assertion: 'exact assertion', detail: `drift ${digest}`, today: '2027-02-01',
});
assert.ok(expired);
assert.equal(expired.expired, true);
assert.equal(isKnownRedExpired(synthetic.entries[0], '2027-02-01'), true);

const reflow = fs.readFileSync(path.join(ROOT, 'scripts', 'test-reflow-pages.mjs'), 'utf8');
assert.match(reflow, /KNOWN_RED/);
assert.match(reflow, /matchKnownRed/);
assert.match(reflow, /assertion: name, detail/);
const testAll = fs.readFileSync(path.join(ROOT, 'scripts', 'test-all.mjs'), 'utf8');
assert.match(testAll, /knownRed/);
assert.match(testAll, /detail: out\.slice\(-4000\)/);
console.log('✓ known-red: exact assertion + observed digest + expiry + no silent skip');
