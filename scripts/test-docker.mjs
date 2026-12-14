#!/usr/bin/env node
/** test-docker.mjs — static guards for the reproducible render image. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dockerfile = fs.readFileSync(path.join(ROOT, 'docker', 'Dockerfile'), 'utf8');
const ignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');

for (const pattern of ['.git', 'node_modules', 'out', '.tower', '.zcode-fleet']) {
  assert.ok(ignore.split(/\r?\n/).includes(pattern), `.dockerignore must exclude ${pattern}`);
}
assert.match(dockerfile, /node scripts\/build-fonts\.mjs/, 'image must build the locked @fontsource bytes');
assert.doesNotMatch(dockerfile, /CVS_ALLOW_SYSTEM_FONTS=1/, 'image must not switch to system fonts');
assert.doesNotMatch(dockerfile, /fonts-noto-cjk/, 'image must not install a different CJK font stack');
assert.match(dockerfile, /doctor\.mjs --preflight-only/, 'image self-check must stay lightweight');
assert.match(dockerfile, /USER node\b/, 'image must run as non-root');
assert.match(dockerfile, /CVS_NO_SANDBOX=1/, 'container Chromium sandbox switch must be explicit');
assert.match(dockerfile, /ARG NODE_IMAGE=node:22-bookworm-slim/, 'base image must be overridable for digest pinning');
console.log('✓ docker: context hygiene + same font stack + non-root + lightweight self-check');
