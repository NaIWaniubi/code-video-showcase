#!/usr/bin/env node
/** Studio generated-asset SHA-256 regression: API -> spec asset -> schema -> save. */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStudioHandler } from '../server/studio-api.mjs';
import { readProject, saveProject } from '../app/shared/project-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SCHEMA = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema', 'project.spec.schema.json'), 'utf8'));
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'mini-41s', 'spec.json'), 'utf8'));
const ASSET_SHA256_SCHEMA = SCHEMA.properties.assets.items.properties.sha256;
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL  ${name}\n      ${error?.stack || error}`);
  }
}

function pngBytes() {
  return Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nKsAAAAASUVORK5CYII=', 'base64');
}

function mp4Bytes() {
  const box = (type, data = Buffer.alloc(0)) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + data.length, 0);
    header.write(type, 4, 'ascii');
    return Buffer.concat([header, data]);
  };
  return Buffer.concat([
    box('ftyp', Buffer.concat([Buffer.from('M4A '), Buffer.alloc(4), Buffer.from('M4A '), Buffer.from('isom')])),
    box('moov'),
    box('mdat', Buffer.from([0, 1, 2, 3])),
  ]);
}

const imageBytes = pngBytes();
const videoBytes = mp4Bytes();
const providerCalls = [];
const providerServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    providerCalls.push({ method: req.method, path: url.pathname, bytes: body.length });

    const sendJson = (status, value) => {
      const text = JSON.stringify(value);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method === 'POST' && url.pathname === '/v1/images/generations') {
      return sendJson(200, { data: [{ b64_json: imageBytes.toString('base64') }] });
    }
    if (req.method === 'POST' && url.pathname === '/prompt') {
      return sendJson(200, { prompt_id: 'prompt-1' });
    }
    if (req.method === 'GET' && url.pathname === '/history/prompt-1') {
      return sendJson(200, {
        'prompt-1': {
          outputs: {
            'save-video': { videos: [{ filename: 'remote-clip.mp4', subfolder: '', type: 'output' }] },
          },
        },
      });
    }
    if (req.method === 'GET' && url.pathname === '/view') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': videoBytes.length });
      return res.end(videoBytes);
    }
    return sendJson(404, { error: 'not found' });
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(error?.message || error) }));
  }
});
await new Promise((resolve) => providerServer.listen(0, '127.0.0.1', resolve));
const providerBase = `http://127.0.0.1:${providerServer.address().port}`;

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-studio-generated-assets-'));
const workflowPath = path.join(tempRoot, 'comfy-workflow.json');
fs.writeFileSync(workflowPath, JSON.stringify({
  '1': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
  '2': { class_type: 'EmptyLatentImage', inputs: { width: 1, height: 1 } },
  '3': { class_type: 'KSampler', inputs: { positive: ['1', 0], latent_image: ['2', 0] } },
}));
fs.writeFileSync(path.join(tempRoot, 'page.html'), '<!doctype html><html><body>asset regression</body></html>\n');

const envKeys = [
  'CVS_ALLOW_PRIVATE_PROVIDERS',
  'CVS_OPENAI_BASE_URL',
  'CVS_OPENAI_API_KEY',
  'CVS_COMFYUI_URL',
  'CVS_COMFYUI_WORKFLOW',
];
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
process.env.CVS_ALLOW_PRIVATE_PROVIDERS = '1';
process.env.CVS_OPENAI_BASE_URL = `${providerBase}/v1`;
process.env.CVS_OPENAI_API_KEY = 'studio-asset-regression';
process.env.CVS_COMFYUI_URL = providerBase;
process.env.CVS_COMFYUI_WORKFLOW = workflowPath;

const studioServer = http.createServer(createStudioHandler(tempRoot));
await new Promise((resolve) => studioServer.listen(0, '127.0.0.1', resolve));
const studioBase = `http://127.0.0.1:${studioServer.address().port}`;

async function postJson(endpoint, body) {
  const response = await fetch(`${studioBase}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  return { response, json, text };
}

function assertGeneratedFile(file, { bytes, mime, prefix, ext }) {
  const expected = sha256(bytes);
  assert.equal(path.basename(file.path), `${prefix}-${expected.slice(0, 20)}.${ext}`, 'filename must keep the existing 20-character hash token');
  assert.equal(path.basename(file.path).includes(expected), false, 'full hash must not leak into the filename');
  assert.equal(file.sha256, expected, 'API file.sha256 must retain the full SHA-256');
  assert.match(file.sha256, /^[a-f0-9]{64}$/);
  assert.equal(file.bytes, bytes.length);
  assert.equal(file.mime, mime);
  assert.equal(fs.readFileSync(path.join(tempRoot, file.path)).compare(bytes), 0, 'saved bytes must match provider bytes');
  return expected;
}

function specAsset(file, kind, provider) {
  return {
    id: `gen-${kind}-${file.sha256.slice(0, 10)}`,
    kind,
    path: file.path,
    sha256: file.sha256,
    source: provider,
    provider,
    meta: {},
  };
}

function assertAssetSchema(asset) {
  assert.equal(ASSET_SHA256_SCHEMA.type, 'string');
  const pattern = new RegExp(ASSET_SHA256_SCHEMA.pattern);
  assert.match(asset.sha256, pattern, `assets[].sha256 must match ${ASSET_SHA256_SCHEMA.pattern}; got ${asset.sha256}`);
}

function saveSpecWithAsset(name, asset) {
  assertAssetSchema(asset);
  const spec = structuredClone(FIXTURE);
  spec.meta = { ...(spec.meta || {}), name, title: name };
  spec.opening = { ...(spec.opening || {}), page: 'page.html' };
  spec.rounds = (spec.rounds || []).map((round) => ({
    ...round,
    card: { ...(round.card || {}), page: 'page.html' },
    style: { ...(round.style || {}), page: 'page.html' },
  }));
  spec.moreCard = { ...(spec.moreCard || {}), page: 'page.html' };
  spec.flash = { ...(spec.flash || {}), page: 'page.html' };
  spec.ending = { ...(spec.ending || {}), page: 'page.html' };
  spec.assets = [asset];
  const saved = saveProject(tempRoot, spec);
  const reread = readProject(tempRoot);
  assert.equal(reread.spec.assets[0].sha256, asset.sha256, 'saved project must retain the full SHA-256');
  return saved;
}

try {
  await test('project schema requires a full lowercase SHA-256 for assets', () => {
    assert.equal(ASSET_SHA256_SCHEMA.pattern, '^[a-f0-9]{64}$');
    assert.match('a'.repeat(64), new RegExp(ASSET_SHA256_SCHEMA.pattern));
    assert.doesNotMatch('a'.repeat(20), new RegExp(ASSET_SHA256_SCHEMA.pattern));
  });

  await test('generated image survives API -> asset -> schema -> project save', async () => {
    const { response, json, text } = await postJson('/api/studio/image', {
      provider: 'openai', prompt: 'schema regression image', width: 1, height: 1,
    });
    assert.equal(response.status, 200, text);
    assert.equal(json.ok, true);
    const expected = assertGeneratedFile(json.file, { bytes: imageBytes, mime: 'image/png', prefix: 'image', ext: 'png' });
    assert.equal(json.meta.sha256, expected, 'provider metadata already carries the full hash');
    const asset = specAsset(json.file, 'image', json.provider);
    assert.equal(asset.sha256, expected);
    saveSpecWithAsset('generated-image-sha256', asset);
  });

  await test('remote-generated video survives API -> asset -> schema -> project save', async () => {
    const { response, json, text } = await postJson('/api/studio/video', {
      provider: 'comfyui', prompt: 'schema regression video', duration: 1, fps: 1, width: 1, height: 1,
    });
    assert.equal(response.status, 200, text);
    assert.equal(json.ok, true);
    const expected = assertGeneratedFile(json.file, { bytes: videoBytes, mime: 'video/mp4', prefix: 'video', ext: 'mp4' });
    assert.equal(json.meta.sha256, expected, 'provider metadata already carries the full hash');
    const asset = specAsset(json.file, 'video', json.provider);
    assert.equal(asset.sha256, expected);
    saveSpecWithAsset('remote-video-sha256', asset);
  });

  await test('both generation regressions exercised their real HTTP provider paths', () => {
    for (const pathname of ['/v1/images/generations', '/prompt', '/history/prompt-1', '/view']) {
      assert.ok(providerCalls.some((call) => call.path === pathname), `provider route was not called: ${pathname}`);
    }
  });
} finally {
  await new Promise((resolve) => studioServer.close(resolve));
  await new Promise((resolve) => providerServer.close(resolve));
  for (const key of envKeys) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

if (failed) {
  console.error(`[test-studio-assets] ${passed} passed, ${failed} failed`);
  process.exit(1);
}
console.log(`[test-studio-assets] ${passed} passed, 0 failed`);
