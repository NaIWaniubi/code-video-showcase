#!/usr/bin/env node
/** test-studio-assets.mjs — local Studio asset upload regressions. */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createStudioHandler } from './studio-api.mjs';
import { mergeWorkflowSpec, upsertSpecAsset } from '../app/shared/spec-merge.mjs';
import { captureProjectScope, isProjectScopeCurrent } from '../app/shared/scope-guard.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-studio-assets-'));
let fails = 0;
const ok = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (error) { fails++; console.error(`  FAIL ${name}\n${error.stack || error}`); }
};

function wavBytes() {
  const buffer = Buffer.alloc(46);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(38, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24);
  buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(2, 40);
  return buffer;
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
    box('mdat', Buffer.from([0])),
  ]);
}

const server = http.createServer(createStudioHandler(tmp));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function upload({ bytes = wavBytes(), kind = 'audio', filename = 'tone.wav', project = 'default', origin = null, license = 'CC0', creator = '', sourceUrl = '' } = {}) {
  const query = new URLSearchParams({ kind, filename, license });
  if (creator) query.set('creator', creator);
  if (sourceUrl) query.set('sourceUrl', sourceUrl);
  if (project !== 'default') query.set('project', project);
  return fetch(`${base}/api/studio/assets/upload?${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', ...(origin ? { Origin: origin } : {}) },
    body: bytes,
  });
}

try {
  const first = await upload();
  const firstBody = await first.json();
  ok('valid WAV upload returns 201', () => assert.equal(first.status, 201));
  ok('upload records full SHA-256 and kind', () => {
    assert.equal(firstBody.asset.kind, 'audio');
    assert.equal(firstBody.asset.sha256, crypto.createHash('sha256').update(wavBytes()).digest('hex'));
    assert.equal(firstBody.asset.hash, firstBody.asset.sha256);
    assert.equal(firstBody.asset.meta.license, 'CC0');
  });
  ok('uploaded bytes are content-addressed inside the project', () => {
    const file = path.join(tmp, firstBody.asset.path);
    assert.equal(fs.readFileSync(file).compare(wavBytes()), 0);
    assert.equal(path.relative(tmp, file).startsWith('..'), false);
  });

  const duplicate = await upload();
  const duplicateBody = await duplicate.json();
  ok('duplicate upload is idempotent', () => {
    assert.equal(duplicate.status, 201);
    assert.equal(duplicateBody.asset.path, firstBody.asset.path);
    assert.equal(fs.readdirSync(path.join(tmp, 'assets', 'imported')).filter((name) => name.endsWith('.wav')).length, 1);
  });

  const alpha = await upload({ project: 'alpha', filename: '../../voice.wav' });
  const alphaBody = await alpha.json();
  ok('scoped project upload is isolated and filename traversal is neutralized', () => {
    assert.equal(alpha.status, 201);
    assert.match(alphaBody.asset.path, /^projects\/alpha\/assets\/imported\//);
    assert.equal(alphaBody.asset.meta.originalName, 'voice.wav');
    assert.equal(fs.existsSync(path.join(tmp, 'projects', 'alpha', 'assets', 'imported', path.basename(alphaBody.asset.path))), true);
  });

  const logo = await upload({ bytes: pngBytes(), kind: 'logo', filename: 'brand.png', project: 'alpha' });
  const logoBody = await logo.json();
  ok('PNG brand logo upload is accepted as logo', () => {
    assert.equal(logo.status, 201);
    assert.equal(logoBody.asset.kind, 'logo');
    assert.equal(logoBody.asset.mime, 'image/png');
  });

  const forged = await upload({ bytes: Buffer.from('this is not a wave file'), filename: 'fake.wav' });
  const forgedBody = await forged.json();
  ok('forged file signature is rejected', () => {
    assert.equal(forged.status, 400);
    assert.equal(forgedBody.code, 'E_ASSET_SIGNATURE');
  });

  const forgedMagic = await upload({ bytes: Buffer.concat([wavBytes().subarray(0, 12), Buffer.from('this is not audio')]), filename: 'fake-magic.wav' });
  const forgedMagicBody = await forgedMagic.json();
  ok('valid magic prefix with invalid container structure is rejected', () => {
    assert.equal(forgedMagic.status, 400);
    assert.equal(forgedMagicBody.code, 'E_ASSET_SIGNATURE');
  });

  const pseudoJpeg = await upload({ bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0, 0]), kind: 'image', filename: 'fake.jpg' });
  const pseudoJpegBody = await pseudoJpeg.json();
  ok('minimal pseudo JPEG without SOF/SOS is rejected', () => {
    assert.equal(pseudoJpeg.status, 400);
    assert.equal(pseudoJpegBody.code, 'E_ASSET_SIGNATURE');
  });

  const sof = Buffer.from('ffc00011080001000103011100021100031100', 'hex');
  const sos = Buffer.from('ffda0008010100003f00', 'hex');
  const pseudoScanJpeg = await upload({ bytes: Buffer.concat([Buffer.from('ffd8', 'hex'), sof, sos, Buffer.from('ffd9', 'hex')]), kind: 'image', filename: 'fake-scan.jpg' });
  const pseudoScanJpegBody = await pseudoScanJpeg.json();
  ok('SOF+SOS JPEG without scan data is rejected', () => {
    assert.equal(pseudoScanJpeg.status, 400);
    assert.equal(pseudoScanJpegBody.code, 'E_ASSET_SIGNATURE');
  });
  const pseudoMp3 = Buffer.alloc(128);
  pseudoMp3.writeUInt32BE(0xfffb9000, 0);
  const pseudoMp3Result = await upload({ bytes: pseudoMp3, kind: 'audio', filename: 'fake.mp3' });
  const pseudoMp3Body = await pseudoMp3Result.json();
  ok('single-frame-header MP3 is rejected', () => {
    assert.equal(pseudoMp3Result.status, 400);
    assert.equal(pseudoMp3Body.code, 'E_ASSET_SIGNATURE');
  });

  const ccByMissing = await upload({ bytes: pngBytes(), kind: 'image', filename: 'ccby.png', license: 'CC BY' });
  const ccByMissingBody = await ccByMissing.json();
  ok('CC BY upload requires server-side attribution', () => {
    assert.equal(ccByMissing.status, 400);
    assert.equal(ccByMissingBody.code, 'E_ASSET_LICENSE');
  });
  const ccByVariant = await upload({ bytes: pngBytes(), kind: 'image', filename: 'ccby-variant.png', license: 'CC-BY' });
  const ccByVariantBody = await ccByVariant.json();
  ok('CC-BY license variants cannot bypass attribution', () => {
    assert.equal(ccByVariant.status, 400);
    assert.equal(ccByVariantBody.code, 'E_ASSET_LICENSE');
  });
  const ccByBadUrl = await upload({ bytes: pngBytes(), kind: 'image', filename: 'ccby-url.png', license: 'CC BY 4.0', creator: 'Test Author', sourceUrl: 'not-a-url' });
  const ccByBadUrlBody = await ccByBadUrl.json();
  ok('CC BY source URL must be valid http(s)', () => {
    assert.equal(ccByBadUrl.status, 400);
    assert.equal(ccByBadUrlBody.code, 'E_ASSET_LICENSE');
  });
  const ccByValid = await upload({ bytes: pngBytes(), kind: 'image', filename: 'ccby.png', license: 'CC BY', creator: 'Test Author', sourceUrl: 'https://example.test/asset' });
  const ccByValidBody = await ccByValid.json();
  ok('CC BY upload retains creator and source URL', () => {
    assert.equal(ccByValid.status, 201);
    assert.equal(ccByValidBody.asset.meta.creator, 'Test Author');
    assert.equal(ccByValidBody.asset.meta.sourceUrl, 'https://example.test/asset');
  });

  const audioMp4 = await upload({ bytes: mp4Bytes(), kind: 'audio', filename: 'voice.m4a' });
  const videoMp4 = await upload({ bytes: mp4Bytes(), kind: 'video', filename: 'clip.mp4' });
  const audioMp4Body = await audioMp4.json();
  const videoMp4Body = await videoMp4.json();
  ok('identical content in different asset roles keeps distinct ids', () => {
    assert.equal(audioMp4.status, 201);
    assert.equal(videoMp4.status, 201);
    assert.notEqual(audioMp4Body.asset.id, videoMp4Body.asset.id);
    assert.equal(audioMp4Body.asset.kind, 'audio');
    assert.equal(videoMp4Body.asset.kind, 'video');
  });

  const rebound = await new Promise((resolve, reject) => {
    const req = http.request(new URL(`${base}/api/studio/assets/upload?kind=audio&filename=rebind.wav`), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Host: 'evil.example' },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(wavBytes());
  });
  ok('DNS rebinding Host is rejected', () => {
    assert.equal(rebound.status, 403);
    assert.equal(rebound.body.code, 'E_ORIGIN');
  });

  const badKind = await upload({ kind: 'executable', filename: 'tone.wav' });
  const badKindBody = await badKind.json();
  ok('unsupported asset kind is rejected', () => {
    assert.equal(badKind.status, 400);
    assert.equal(badKindBody.code, 'E_ASSET_KIND');
  });

  const hostile = await upload({ origin: 'http://evil.example' });
  const hostileBody = await hostile.json();
  ok('cross-origin upload is rejected', () => {
    assert.equal(hostile.status, 403);
    assert.equal(hostileBody.code, 'E_ORIGIN');
  });

  ok('failed uploads leave no temporary files', () => {
    const files = fs.readdirSync(path.join(tmp, 'assets', 'imported'));
    assert.equal(files.some((name) => name.startsWith('.upload-')), false);
  });

  ok('workflow spec merge preserves assets, BGM, VO and brand logo', () => {
    const assets = [{ id: 'asset-audio-1', kind: 'audio', path: 'assets/imported/a.wav' }];
    const bgm = { assetId: 'asset-audio-1', gain: 0.8, loop: true };
    const vo = [{ text: '保留旁白', start: 0, source: { kind: 'asset', sha256: 'a'.repeat(64) } }];
    const duck = { depth: 8, attackMs: 20, releaseMs: 300 };
    const brandKit = { logo: { path: 'assets/imported/logo.png' } };
    const merged = mergeWorkflowSpec(
      { assets, audio: { bgm, vo, duck, mood: 'old' }, meta: { brandKit, name: '旧' } },
      { assets: [], audio: { mood: 'new' }, meta: { name: '新' } },
    );
    assert.deepEqual(merged.assets, assets);
    assert.deepEqual(merged.audio.bgm, bgm);
    assert.deepEqual(merged.audio.vo, vo);
    assert.deepEqual(merged.audio.duck, duck);
    assert.equal(merged.audio.mood, 'new');
    assert.deepEqual(merged.meta.brandKit, brandKit);
    assert.equal(merged.meta.name, '新');
  });

  ok('asset upsert keeps same-path image and logo roles separate', () => {
    const image = { id: 'asset-image-h', kind: 'image', path: 'assets/imported/h.png' };
    const logo = { id: 'asset-logo-h', kind: 'logo', path: 'assets/imported/h.png' };
    const list = upsertSpecAsset(upsertSpecAsset([], image), logo);
    assert.equal(list.length, 2);
    assert.deepEqual(list.map((row) => row.kind), ['image', 'logo']);
  });

  ok('stale project responses are rejected after a project switch', () => {
    const state = { projectId: 'alpha', projectEpoch: 1 };
    const stale = captureProjectScope(state);
    state.projectId = 'beta';
    state.projectEpoch = 2;
    assert.equal(isProjectScopeCurrent(stale, state), false);
    assert.equal(isProjectScopeCurrent(captureProjectScope(state), state), true);
  });

  ok('Studio asset UI refreshes on undo/reset and exposes cancel plus attribution fields', () => {
    const app = fs.readFileSync(new URL('../app/studio/app.js', import.meta.url), 'utf8');
    const html = fs.readFileSync(new URL('../app/studio/index.html', import.meta.url), 'utf8');
    const client = fs.readFileSync(new URL('../app/shared/studio-api.mjs', import.meta.url), 'utf8');
    assert.match(app, /function renderSpecState\(\)[\s\S]*?renderProjectAssets\(\)/);
    assert.match(app, /function resetTransientState\(\)[\s\S]*?renderProjectAssets\(\)/);
    assert.match(app, /projectSwitchQueued/);
    assert.match(app, /function loadExampleProject\(\)[\s\S]*?autosaver\?\.cancel\(\)/);
    assert.match(app, /ownsController[\s\S]*?isCurrentScope\(scope\)/);
    assert.match(app, /assetUploadCancel/);
    assert.match(html, /id="assetUploadCreator"/);
    assert.match(html, /id="assetUploadSourceUrl"/);
    assert.match(client, /timeout = 120000/);
  });

  const link = path.join(os.tmpdir(), `cvs-studio-assets-link-${process.pid}-${Date.now()}`);
  fs.symlinkSync(tmp, link, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedServer = http.createServer(createStudioHandler(link));
  await new Promise((resolve) => linkedServer.listen(0, '127.0.0.1', resolve));
  try {
    const linkedBase = `http://127.0.0.1:${linkedServer.address().port}`;
    const query = new URLSearchParams({ kind: 'audio', filename: 'linked.wav', license: 'CC0' });
    const linked = await fetch(`${linkedBase}/api/studio/assets/upload?${query}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: wavBytes(),
    });
    const linkedBody = await linked.json();
    ok('canonical workspace root keeps asset paths relative through a junction', () => {
      assert.equal(linked.status, 201);
      assert.match(linkedBody.asset.path, /^assets\/imported\/[a-f0-9]{64}\.wav$/);
      assert.equal(path.isAbsolute(linkedBody.asset.path), false);
    });
  } finally {
    await new Promise((resolve) => linkedServer.close(resolve));
    if (process.platform === 'win32') fs.rmdirSync(link);
    else fs.unlinkSync(link);
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fails) { console.error(`[test-studio-assets] ${fails} FAIL`); process.exit(1); }
console.log('[test-studio-assets] all green');
