#!/usr/bin/env node
/** test-concat-cache.mjs — warm builds must skip byte-identical concat work. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { concatCacheMatches, sha256File } from './lib/concat-cache.mjs';
import { probeVideo } from '../templates/cache-entry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-concat-cache-'));
const outDir = path.join(tmp, 'out');
const specPath = path.join(tmp, 'spec.json');
const master = path.join(outDir, 'master.mp4');
const cachePath = path.join(outDir, '.cvs', 'concat-cache.json');

function snapshotInputs() {
  const planPath = path.join(outDir, 'plan.json');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  return {
    spec: sha256File(specPath),
    plan: sha256File(planPath),
    audio: sha256File(path.join(outDir, 'audio', 'mix.wav')),
    segments: Object.fromEntries(plan.segments.map((segment) => [segment.id, sha256File(path.resolve(ROOT, segment.out))])),
    master: sha256File(master),
    cacheKey: JSON.parse(fs.readFileSync(cachePath, 'utf8')).key,
    manifest: JSON.parse(fs.readFileSync(path.join(outDir, 'render-manifest.json'), 'utf8')).segments,
  };
}

function runBuild() {
  const args = [
    path.join(ROOT, 'scripts', 'compile.mjs'),
    '--spec', specPath,
    '--root', ROOT,
    '--outdir', outDir,
    '--platform', 'master',
    '--no-qa',
    '--no-deliver',
    '--concurrency', '2',
    '--json',
  ];
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, CVS_PREFLIGHT_DISK_MIN_BYTES: '1GB', CVS_PREFLIGHT_DISK_MIN_PERCENT: '0' },
  });
  assert.equal(result.error, undefined, `build spawn error: ${result.error}`);
  assert.equal(result.status, 0, `build failed:\n${result.stderr}\n${result.stdout}`);
  const lines = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  return { doc: JSON.parse(lines.at(-1)), stderr: String(result.stderr || '') };
}

try {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'mini-41s', 'spec.json'), 'utf8'));
  const spec = structuredClone(base);
  spec.meta.name = 'concat-cache-tiny';
  spec.format = { width: 640, height: 360, fps: 30, aspect: '16:9', duration: 4 };
  spec.structure = {
    opening: 1,
    round: 1,
    card: 0.5,
    ending: 1,
    moreCard: 0.5,
    flash: { count: 1, each: 0.5 },
  };
  delete spec.structure.flash.words;
  spec.rounds = [{
    ...structuredClone(base.rounds[0]),
    style: {
      ...structuredClone(base.rounds[0].style),
      page: 'templates/recipe-minimal.html',
      copy: { title: '缓存', subtitle: '测试' },
    },
  }];
  spec.render = {
    quality: 'master',
    preset: 'master',
    concurrency: 2,
    outDir: 'out',
    transition: 'none',
  };
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2));

  const first = runBuild();
  assert.equal(first.doc.concatCache, 'miss', 'first build must populate the concat cache');
  assert.ok(fs.existsSync(cachePath), 'concat cache file missing after first build');
  const firstHash = sha256File(master);
  const firstMtime = fs.statSync(master).mtimeMs;
  const firstPlan = JSON.parse(fs.readFileSync(path.join(outDir, 'plan.json'), 'utf8'));
  for (const segment of firstPlan.segments) {
    const probe = probeVideo(path.resolve(ROOT, segment.out));
    assert.equal(probe?.width, 640, `${segment.id} width must follow spec.format.width`);
    assert.equal(probe?.height, 360, `${segment.id} height must follow spec.format.height`);
  }
  const firstSnapshot = snapshotInputs();

  const second = runBuild();
  const secondSnapshot = snapshotInputs();
  if (second.doc.concatCache !== 'hit') {
    console.error('concat cache miss diagnostics:', JSON.stringify({ firstSnapshot, secondSnapshot, firstStderr: first.stderr, secondStderr: second.stderr }, null, 2));
  }
  assert.equal(second.doc.concatCache, 'hit', 'second identical build must hit the concat cache');
  assert.match(second.stderr, /\[concat\] cache hit/, 'cache hit must be visible in logs');
  assert.equal(sha256File(master), firstHash, 'cache hit must preserve master bytes');
  assert.equal(fs.statSync(master).mtimeMs, firstMtime, 'cache hit must not rewrite master');

  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  fs.appendFileSync(master, '\ncorrupt');
  assert.equal(concatCacheMatches(cachePath, cache.key, [master]), false, 'output corruption must invalidate the cache');

  console.log('✓ concat cache: miss → hit, byte/mtime stable, output corruption rejected');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
