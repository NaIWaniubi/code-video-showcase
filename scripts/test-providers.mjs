#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { listProviders, generateImage, searchAssets, importAsset, fetchWithLimit } from '../lib/providers/index.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-providers-'));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
let passed = 0;
let failed = 0;
let total = 0;
const test = async (name, fn) => {
  total++;
  try { await fn(); passed++; console.log(`✓ ${name}`); }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.stack || e.message}`); process.exitCode = 1; }
};

let historyCalls = 0;
let comfyPromptRequest = null;
let crossBase = '';
let sameOriginAuthorization = null;
let sameOriginCookie = null;
let sameOriginMethod = null;
let sameOriginBody = '';
const crossRequests = [];
const server = http.createServer((req, res) => {
  if (req.url === '/prompt') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      comfyPromptRequest = JSON.parse(body || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ prompt_id: 'p1' }));
    });
    return;
  }
  if (req.url === '/history/p1') {
    historyCalls++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (historyCalls === 1) res.end('{}');
    else res.end(JSON.stringify({ p1: { outputs: { node: { images: [{ type: 'output', filename: 'x.png', subfolder: '', type: 'output' }] } } } }));
    return;
  }
  if (req.url.startsWith('/view?')) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
    res.end(png);
    return;
  }
  if (req.url === '/v1/images/generations') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const j = JSON.parse(body || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }], model: j.model }));
    });
    return;
  }
  if (req.url === '/asset.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
    res.end(png);
    return;
  }
  if (req.url === '/redirect') {
    res.writeHead(302, { Location: '/asset.png' });
    res.end();
    return;
  }
  if (req.url === '/redirect-cross-302') {
    res.writeHead(302, { Location: `${crossBase}/capture` });
    res.end();
    return;
  }
  if (req.url === '/redirect-cross-307') {
    res.writeHead(307, { Location: `${crossBase}/capture` });
    res.end();
    return;
  }
  if (req.url === '/redirect-cross-308') {
    res.writeHead(308, { Location: `${crossBase}/capture` });
    res.end();
    return;
  }
  if (req.url === '/redirect-same-origin-auth') {
    res.writeHead(302, { Location: '/auth-target' });
    res.end();
    return;
  }
  if (req.url === '/redirect-same-origin-307') {
    res.writeHead(307, { Location: '/auth-target' });
    res.end();
    return;
  }
  if (req.url === '/auth-target') {
    sameOriginAuthorization = req.headers.authorization || null;
    sameOriginCookie = req.headers.cookie || null;
    sameOriginMethod = req.method;
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      sameOriginBody = body;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
      res.end(png);
    });
    return;
  }
  if (req.url === '/big') {
    res.writeHead(200, { 'Content-Length': '1000000' });
    res.end(Buffer.alloc(1000000));
    return;
  }
  res.writeHead(404).end('no');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const crossServer = http.createServer((req, res) => {
  crossRequests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
  req.resume();
  res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
  res.end(png);
});
await new Promise((resolve) => crossServer.listen(0, '127.0.0.1', resolve));
crossBase = `http://127.0.0.1:${crossServer.address().port}`;
const oldEnv = { ...process.env };
process.env.CVS_ALLOW_PRIVATE_PROVIDERS = '1';
process.env.CVS_OPENAI_BASE_URL = `${base}/v1`;
process.env.CVS_OPENAI_API_KEY = 'test-key';
process.env.CVS_OPENAI_IMAGE_MODEL = 'mock-image';

try {
  await test('provider registry reports key requirements', () => {
    const p = listProviders();
    assert.ok(p.some((x) => x.id === 'pollinations' && x.available));
    assert.ok(p.some((x) => x.id === 'openai' && x.available));
    assert.ok(p.some((x) => x.id === 'motion' && x.available));
  });

  await test('OpenAI-compatible image adapter follows the common contract', async () => {
    const out = await generateImage({ provider: 'openai', prompt: 'a red cube', width: 64, height: 64 });
    assert.equal(out.provider, 'openai');
    assert.equal(out.mime, 'image/png');
    assert.deepEqual([...out.bytes], [...png]);
    assert.match(out.meta.sha256, /^[a-f0-9]{64}$/);
  });

  await test('ComfyUI maps prompt inputs and waits for asynchronous history output', async () => {
    const workflowPath = path.join(tmp, 'comfy-workflow.json');
    const workflow = {
      clip: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'mock.safetensors' } },
      positive: { class_type: 'CLIPTextEncode', inputs: { text: 'old prompt', clip: ['clip', 0] } },
      negative: { class_type: 'CLIPTextEncode', inputs: { text: 'old negative', clip: ['clip', 0] } },
      sampler: {
        class_type: 'KSampler',
        inputs: { seed: 1, positive: ['positive', 0], negative: ['negative', 0], latent_image: ['latent', 0] },
      },
      latent: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    };
    fs.writeFileSync(workflowPath, JSON.stringify(workflow));
    process.env.CVS_COMFYUI_URL = base;
    process.env.CVS_COMFYUI_WORKFLOW = workflowPath;
    historyCalls = 0;
    comfyPromptRequest = null;
    const out = await generateImage({
      provider: 'comfyui',
      prompt: 'mapped prompt',
      negative: 'mapped negative',
      width: 64,
      height: 32,
      seed: 42,
    });
    assert.deepEqual([...out.bytes], [...png]);
    assert.ok(historyCalls >= 2);
    assert.equal(comfyPromptRequest.prompt.positive.inputs.text, 'mapped prompt');
    assert.equal(comfyPromptRequest.prompt.negative.inputs.text, 'mapped negative');
    assert.equal(comfyPromptRequest.prompt.latent.inputs.width, 64);
    assert.equal(comfyPromptRequest.prompt.latent.inputs.height, 32);
    assert.equal(comfyPromptRequest.prompt.sampler.inputs.seed, 42);
  });

  await test('ComfyUI rejects workflows whose input nodes cannot be determined', async () => {
    const workflowPath = path.join(tmp, 'comfy-unmappable-workflow.json');
    fs.writeFileSync(workflowPath, JSON.stringify({ prompt: {} }));
    process.env.CVS_COMFYUI_URL = base;
    process.env.CVS_COMFYUI_WORKFLOW = workflowPath;
    comfyPromptRequest = null;
    await assert.rejects(
      () => generateImage({ provider: 'comfyui', prompt: 'must not silently reuse workflow' }),
      (error) => {
        assert.equal(error.code, 'E_PROVIDER_WORKFLOW_INPUT');
        assert.equal(error.reason, 'missing-ksampler');
        return true;
      },
    );
    assert.equal(comfyPromptRequest, null, 'unmappable workflow was posted to ComfyUI');
  });

  await test('asset import stores content-addressed bytes', async () => {
    const out = await importAsset(`${base}/asset.png`, { root: tmp });
    assert.equal(out.mime, 'image/png');
    assert.equal(out.bytes, png.length);
    assert.ok(fs.existsSync(path.join(tmp, out.path)));
    assert.match(out.path, /^assets\/imported\//);
  });

  await test('same-origin redirects are followed explicitly', async () => {
    const out = await importAsset(`${base}/redirect`, { root: tmp, allowPrivate: true });
    assert.equal(out.bytes, png.length);
  });

  await test('cross-origin 302 strips sensitive headers before following', async () => {
    crossRequests.length = 0;
    const out = await fetchWithLimit(`${base}/redirect-cross-302`, {
      headers: {
        aUtHoRiZaTiOn: 'Bearer cross-origin-secret',
        cOoKiE: 'session=cross-origin-secret',
        CoOkIe2: 'session=cross-origin-secret-2',
        'pRoXy-AuThOrIzAtIoN': 'Basic cross-origin-proxy-secret',
        'X-API-Key': 'cross-origin-api-key',
        'X-Custom': 'keep-me',
      },
      allowPrivate: true,
    });
    assert.deepEqual([...out], [...png]);
    assert.equal(crossRequests.length, 1);
    const headers = crossRequests[0].headers;
    for (const name of ['authorization', 'cookie', 'cookie2', 'proxy-authorization', 'x-api-key']) {
      assert.equal(headers[name], undefined, `${name} leaked across origins`);
    }
    assert.equal(headers['x-custom'], 'keep-me');
  });

  await test('cross-origin 307 rejects body replay with a structured error', async () => {
    crossRequests.length = 0;
    await assert.rejects(
      () => fetchWithLimit(`${base}/redirect-cross-307`, {
        method: 'POST',
        headers: { Authorization: 'Bearer cross-origin-secret' },
        body: 'must-not-be-replayed',
        allowPrivate: true,
      }),
      (error) => {
        assert.equal(error.code, 'E_PROVIDER_REDIRECT');
        assert.equal(error.reason, 'cross-origin-body-replay');
        assert.equal(error.redirectStatus, 307);
        assert.equal(error.from, base);
        assert.equal(error.to, crossBase);
        return true;
      },
    );
    assert.equal(crossRequests.length, 0, 'cross-origin target received a replayed request');
  });

  await test('cross-origin 308 rejects body replay with a structured error', async () => {
    crossRequests.length = 0;
    await assert.rejects(
      () => fetchWithLimit(`${base}/redirect-cross-308`, {
        method: 'POST',
        headers: { Authorization: 'Bearer cross-origin-secret' },
        body: 'must-not-be-replayed',
        allowPrivate: true,
      }),
      (error) => {
        assert.equal(error.code, 'E_PROVIDER_REDIRECT');
        assert.equal(error.reason, 'cross-origin-body-replay');
        assert.equal(error.redirectStatus, 308);
        assert.equal(error.from, base);
        assert.equal(error.to, crossBase);
        return true;
      },
    );
    assert.equal(crossRequests.length, 0, 'cross-origin target received a replayed request');
  });

  await test('same-origin redirects preserve authorization and cookie headers', async () => {
    sameOriginAuthorization = null;
    sameOriginCookie = null;
    const out = await fetchWithLimit(`${base}/redirect-same-origin-auth`, {
      headers: { Authorization: 'Bearer same-origin-token', Cookie: 'session=same-origin' },
      allowPrivate: true,
    });
    assert.deepEqual([...out], [...png]);
    assert.equal(sameOriginAuthorization, 'Bearer same-origin-token');
    assert.equal(sameOriginCookie, 'session=same-origin');
  });

  await test('same-origin 307 preserves method, body, and authorization', async () => {
    sameOriginAuthorization = null;
    sameOriginMethod = null;
    sameOriginBody = '';
    const out = await fetchWithLimit(`${base}/redirect-same-origin-307`, {
      method: 'POST',
      headers: { Authorization: 'Bearer same-origin-token' },
      body: 'same-origin-body',
      allowPrivate: true,
    });
    assert.deepEqual([...out], [...png]);
    assert.equal(sameOriginMethod, 'POST');
    assert.equal(sameOriginBody, 'same-origin-body');
    assert.equal(sameOriginAuthorization, 'Bearer same-origin-token');
  });

  await test('response size limit fails closed', async () => {
    await assert.rejects(() => fetchWithLimit(`${base}/big`, { maxBytes: 1000 }), /too large/);
  });

  await test('private URL is blocked unless explicitly allowed', async () => {
    delete process.env.CVS_ALLOW_PRIVATE_PROVIDERS;
    await assert.rejects(() => fetchWithLimit(`${base}/asset.png`), /private\/local URL blocked|private\/metadata URL blocked/);
    const mapped = base.replace('127.0.0.1', '[::ffff:127.0.0.1]');
    await assert.rejects(() => fetchWithLimit(`${mapped}/asset.png`), /private\/metadata URL blocked/);
    process.env.CVS_ALLOW_PRIVATE_PROVIDERS = '1';
  });

  await test('local asset search is deterministic', async () => {
    fs.mkdirSync(path.join(tmp, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'assets', 'a.png'), png);
    const out = await searchAssets({ provider: 'local', query: '', root: tmp });
    assert.equal(out.items.length, 1);
    assert.equal(out.items[0].id, 'a.png');
  });
} finally {
  await Promise.all([
    new Promise((resolve) => server.close(resolve)),
    new Promise((resolve) => crossServer.close(resolve)),
  ]);
  process.env = oldEnv;
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} checks passed`);
if (failed) console.log(`${failed} checks failed`);
console.log(`Ran ${total} tests`);
console.log(`${passed} passed${failed ? `, ${failed} failed` : ''}`);
