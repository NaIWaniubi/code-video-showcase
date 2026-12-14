#!/usr/bin/env node
/** test-verify-page.mjs — browser verifier must be honest about what it checks. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, digestOfLayers, verifyAttestation } from '../app/verify/attestation.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mp4 = fs.readFileSync(path.join(ROOT, 'assets', 'demos', 'showcase-360.mp4'));
const certificate = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'demos', 'showcase-360.attestation.json'), 'utf8'));

assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
assert.equal(await digestOfLayers(certificate.layers), certificate.digest);

const good = await verifyAttestation({ fileBytes: mp4, certificate });
assert.equal(good.verdict, 'pass-with-note');
assert.equal(good.container.status, 'match');
assert.equal(good.certificate.status, 'match');
assert.equal(good.frames.status, 'recorded-only');
assert.match(good.frames.note, /未独立复核/);

const tamperedDigest = structuredClone(certificate);
tamperedDigest.digest = '0'.repeat(64);
const badDigest = await verifyAttestation({ fileBytes: mp4, certificate: tamperedDigest });
assert.equal(badDigest.verdict, 'fail');
assert.equal(badDigest.certificate.status, 'differ');

const tamperedContainer = structuredClone(certificate);
tamperedContainer.layers.container.sha256 = '0'.repeat(64);
const badContainer = await verifyAttestation({ fileBytes: mp4, certificate: tamperedContainer });
assert.equal(badContainer.verdict, 'fail');
assert.equal(badContainer.container.status, 'differ');

const page = fs.readFileSync(path.join(ROOT, 'app', 'verify', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'app', 'verify', 'index.html'), 'utf8');
assert.doesNotMatch(page, /\bfetch\s*\(/, 'browser verifier must not upload files');
assert.match(html, /cvs(?:\.mjs)?\s+attest[\s\S]*--verify/, 'page must expose the complete CLI path');
console.log('✓ verify page: real demo pass-with-note + tamper fail + no upload');
