/** Provider registry and adapters for images, video and open asset libraries. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';

const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT = 120000;
const SENSITIVE_REQUEST_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'cookie2',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-csrf-token',
  'x-xsrf-token',
]);

const env = (k, d = '') => process.env[k] ?? d;

export function providerConfig() {
  return {
    image: env('CVS_IMAGE_PROVIDER', 'pollinations'),
    video: env('CVS_VIDEO_PROVIDER', 'motion'),
    openai: {
      baseUrl: env('CVS_OPENAI_BASE_URL', 'https://api.openai.com/v1').replace(/\/+$/, ''),
      apiKey: env('CVS_OPENAI_API_KEY', ''),
      model: env('CVS_OPENAI_IMAGE_MODEL', 'gpt-image-1'),
    },
    replicate: {
      apiToken: env('CVS_REPLICATE_API_TOKEN', ''),
      imageModel: env('CVS_REPLICATE_IMAGE_MODEL', ''),
      videoModel: env('CVS_REPLICATE_VIDEO_MODEL', ''),
    },
    comfyui: {
      url: env('CVS_COMFYUI_URL', 'http://127.0.0.1:8188').replace(/\/+$/, ''),
      workflow: env('CVS_COMFYUI_WORKFLOW', ''),
    },
    openverse: { baseUrl: env('CVS_OPENVERSE_BASE_URL', 'https://api.openverse.org/v1').replace(/\/+$/, '') },
    wikimedia: { baseUrl: env('CVS_WIKIMEDIA_BASE_URL', 'https://commons.wikimedia.org/w/api.php') },
  };
}

export function listProviders() {
  const c = providerConfig();
  return [
    { id: 'pollinations', kind: 'image', available: true, keyRequired: false, note: '开放生图，无需 key' },
    { id: 'openai', kind: 'image', available: !!c.openai.apiKey, keyRequired: true, model: c.openai.model },
    { id: 'replicate', kind: 'image', available: !!c.replicate.apiToken && !!c.replicate.imageModel, keyRequired: true, model: c.replicate.imageModel || null },
    { id: 'comfyui', kind: 'image', available: !!c.comfyui.workflow, keyRequired: false, note: '本地 ComfyUI workflow' },
    { id: 'motion', kind: 'video', available: true, keyRequired: false, note: '静帧转确定性运动视频' },
    { id: 'replicate', kind: 'video', available: !!c.replicate.apiToken && !!c.replicate.videoModel, keyRequired: true, model: c.replicate.videoModel || null },
    { id: 'comfyui', kind: 'video', available: !!c.comfyui.workflow, keyRequired: false, note: '本地 ComfyUI workflow' },
    { id: 'openverse', kind: 'asset', available: true, keyRequired: false },
    { id: 'wikimedia', kind: 'asset', available: true, keyRequired: false },
    { id: 'picsum', kind: 'asset', available: true, keyRequired: false },
    { id: 'local', kind: 'asset', available: true, keyRequired: false },
  ];
}

function ipv6Bytes(input) {
  let ip = String(input || '').split('%')[0].toLowerCase();
  if (ip.includes('.')) {
    const at = ip.lastIndexOf(':');
    const v4 = ip.slice(at + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
    ip = `${ip.slice(0, at + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = [...left, ...Array(missing).fill('0'), ...right];
  const bytes = parts.map((x) => parseInt(x, 16));
  return bytes.length === 8 && bytes.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? bytes : null;
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224 ||
      (p[0] === 192 && p[1] === 0 && p[2] === 0) ||
      (p[0] === 192 && p[1] === 0 && p[2] === 2) ||
      (p[0] === 198 && (p[1] === 18 || p[1] === 19)) ||
      (p[0] === 198 && p[1] === 51 && p[2] === 100) ||
      (p[0] === 203 && p[1] === 0 && p[2] === 113);
  }
  const b = ipv6Bytes(ip);
  if (!b) return true;
  if (b.slice(0, 5).every((x) => x === 0) && b[5] === 0xffff) {
    return isPrivateIp([b[6] >> 8, b[6] & 0xff, b[7] >> 8, b[7] & 0xff].join('.'));
  }
  if (b.every((x) => x === 0)) return true;
  if (b.slice(0, 7).every((x) => x === 0) && b[7] === 1) return true;
  if (b.slice(0, 6).every((x) => x === 0)) return true;
  if ((b[0] & 0xfe00) === 0xfc00) return true;
  if ((b[0] & 0xffc0) === 0xfe80) return true;
  if (b[0] === 0xff00) return true;
  if (b[0] === 0x2001 && b[1] === 0x0db8) return true;
  return false;
}

async function resolveAddresses(host, allowPrivate) {
  if (net.isIP(host)) {
    if (!allowPrivate && isPrivateIp(host)) throw new Error(`private/metadata URL blocked: ${host}`);
    return [{ address: host, family: net.isIP(host) }];
  }
  if (host === 'localhost') {
    if (!allowPrivate) throw new Error(`private/local URL blocked: ${host}`);
    return [{ address: '127.0.0.1', family: 4 }];
  }
  let addresses;
  try { addresses = await dns.lookup(host, { all: true, verbatim: true }); }
  catch { throw new Error(`DNS lookup failed: ${host}`); }
  if (!addresses.length) throw new Error(`DNS lookup returned no addresses: ${host}`);
  if (!allowPrivate && addresses.some((x) => isPrivateIp(x.address))) throw new Error(`private/metadata URL blocked: ${host}`);
  return addresses.map((x) => ({ address: x.address, family: Number(x.family) }));
}

async function assertPublicUrl(raw, { allowPrivate = false } = {}) {
  const u = new URL(String(raw));
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`unsupported URL protocol: ${u.protocol}`);
  if (u.username || u.password) throw new Error('URL credentials are not allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  await resolveAddresses(host, allowPrivate);
  return u;
}

function requestOnce(url, { method, headers, body, signal, maxBytes, allowPrivate }) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const lookup = (hostname, options, callback) => {
      resolveAddresses(hostname, allowPrivate).then((addresses) => {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      }).catch((error) => callback(error));
    };
    const req = lib.request(url, { method, headers, lookup, signal }, (res) => {
      const status = Number(res.statusCode || 0);
      const location = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        res.resume();
        resolve({ status, location, headers: res.headers, body: Buffer.alloc(0) });
        return;
      }
      const len = Number(res.headers['content-length'] || 0);
      if (len > maxBytes) {
        res.destroy();
        const e = new Error(`response too large: ${len} > ${maxBytes}`);
        e.code = 'E_PROVIDER_SIZE';
        reject(e);
        return;
      }
      const chunks = [];
      let total = 0;
      let failed = false;
      res.on('data', (chunk) => {
        if (failed) return;
        total += chunk.length;
        if (total > maxBytes) {
          failed = true;
          res.destroy();
          const e = new Error(`response too large: ${total} > ${maxBytes}`);
          e.code = 'E_PROVIDER_SIZE';
          reject(e);
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      res.on('end', () => {
        if (!failed) resolve({ status, headers: res.headers, body: Buffer.concat(chunks, total) });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function stripSensitiveRequestHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !SENSITIVE_REQUEST_HEADERS.has(name.toLowerCase())));
}

export async function fetchWithLimit(url, { method = 'GET', headers = {}, body = null, timeout = DEFAULT_TIMEOUT, maxBytes = MAX_DOWNLOAD_BYTES, signal = null, allowPrivate = false } = {}) {
  allowPrivate = allowPrivate || process.env.CVS_ALLOW_PRIVATE_PROVIDERS === '1';
  let u = await assertPublicUrl(url, { allowPrivate });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`request timeout after ${timeout}ms`)), timeout);
  const onAbort = () => controller.abort(signal?.reason || new Error('aborted'));
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    let requestMethod = method;
    let requestBody = body;
    let requestHeaders = { ...headers };
    for (let redirects = 0; redirects < 5; redirects++) {
      const res = await requestOnce(u, { method: requestMethod, headers: requestHeaders, body: requestBody, signal: controller.signal, maxBytes, allowPrivate });
      const location = res.headers.location;
      if (![301, 302, 303, 307, 308].includes(res.status) || !location) {
        if (res.status < 200 || res.status >= 300) {
          const e = new Error(`HTTP ${res.status} from ${u.host}: ${res.body.toString('utf8').slice(0, 1000)}`);
          e.code = 'E_PROVIDER_HTTP';
          e.status = res.status;
          throw e;
        }
        return res.body;
      }
      if (redirects === 4) {
        const e = new Error('too many provider redirects');
        e.code = 'E_PROVIDER_REDIRECT';
        throw e;
      }
      const next = new URL(location, u);
      if (next.origin !== u.origin) {
        if (res.status === 307 || res.status === 308) {
          const e = new Error(`cross-origin ${res.status} redirect cannot replay request body`);
          e.code = 'E_PROVIDER_REDIRECT';
          e.reason = 'cross-origin-body-replay';
          e.redirectStatus = res.status;
          e.from = u.origin;
          e.to = next.origin;
          throw e;
        }
        requestHeaders = stripSensitiveRequestHeaders(requestHeaders);
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && requestMethod === 'POST')) {
        requestMethod = 'GET';
        requestBody = null;
        requestHeaders = Object.fromEntries(Object.entries(requestHeaders).filter(([k]) => !/^(content-length|content-type)$/i.test(k)));
      }
      u = await assertPublicUrl(next, { allowPrivate });
    }
    const e = new Error('too many provider redirects');
    e.code = 'E_PROVIDER_REDIRECT';
    throw e;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function jsonRequest(url, options = {}) {
  const buf = await fetchWithLimit(url, options);
  try { return JSON.parse(buf.toString('utf8')); }
  catch { const e = new Error('provider returned non-JSON response'); e.code = 'E_PROVIDER_JSON'; throw e; }
}

function extFromMime(mime, fallback = 'png') {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  if (m.includes('webp')) return 'webp';
  if (m.includes('mp4')) return 'mp4';
  return fallback;
}

function imageFromResponse(j) {
  const item = Array.isArray(j.data) ? j.data[0] : j;
  if (item?.b64_json) return { bytes: Buffer.from(item.b64_json, 'base64'), mime: 'image/png' };
  if (item?.url) return { url: item.url, mime: item.mime || 'image/png' };
  if (Array.isArray(j.images) && j.images[0]) return { bytes: Buffer.from(j.images[0], 'base64'), mime: 'image/png' };
  if (j.image) return { bytes: Buffer.from(j.image, 'base64'), mime: j.mime || 'image/png' };
  const e = new Error('provider response has no image data');
  e.code = 'E_PROVIDER_RESPONSE';
  throw e;
}

async function pollReplicate(id, token, signal) {
  for (let i = 0; i < 120; i++) {
    const j = await jsonRequest(`https://api.replicate.com/v1/predictions/${id}`, {
      headers: { Authorization: `Bearer ${token}` }, signal,
    });
    if (j.status === 'succeeded') return j;
    if (j.status === 'failed' || j.status === 'canceled') {
      const e = new Error(`replicate ${j.status}: ${j.error || 'unknown error'}`);
      e.code = 'E_PROVIDER_VIDEO';
      throw e;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const e = new Error('replicate polling timeout');
  e.code = 'E_PROVIDER_TIMEOUT';
  throw e;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')); };
    if (signal) {
      if (signal.aborted) { clearTimeout(timer); reject(new Error('aborted')); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function waitComfyHistory(baseUrl, promptId, signal, timeout = 300000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const history = await jsonRequest(`${baseUrl}/history/${promptId}`, { signal, allowPrivate: true });
    const entry = history?.[promptId];
    if (entry?.outputs && Object.keys(entry.outputs).length) return entry;
    if (entry?.status?.status === 'error' || entry?.status?.completed === false && entry?.status?.messages?.some((m) => String(m.type || '').includes('error'))) {
      const e = new Error(`ComfyUI execution error: ${JSON.stringify(entry?.status || {}).slice(0, 1000)}`);
      e.code = 'E_PROVIDER_RESPONSE';
      throw e;
    }
    await sleep(1000, signal);
  }
  const e = new Error('ComfyUI polling timeout');
  e.code = 'E_PROVIDER_TIMEOUT';
  throw e;
}

function comfyWorkflowInputError(reason, message, details = {}) {
  const e = new Error(`ComfyUI workflow input mapping failed: ${message}`);
  e.code = 'E_PROVIDER_WORKFLOW_INPUT';
  e.reason = reason;
  Object.assign(e, details);
  return e;
}

function comfyNodeType(node) {
  return String(node?.class_type || node?.type || '');
}

function comfyNodeInputs(node, nodeId) {
  if (!node || typeof node !== 'object' || !node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs)) {
    throw comfyWorkflowInputError('missing-inputs', `node ${nodeId} has no inputs object`, { nodeId: String(nodeId) });
  }
  return node.inputs;
}

function comfyNodeRef(workflow, ref, ownerId, field, expectedType) {
  if (!Array.isArray(ref) || ref.length === 0 || !['string', 'number'].includes(typeof ref[0])) {
    throw comfyWorkflowInputError('missing-node-reference', `node ${ownerId}.${field} is not a node reference`, {
      nodeId: String(ownerId),
      field,
    });
  }
  const nodeId = String(ref[0]);
  const node = workflow[nodeId];
  if (!node) {
    throw comfyWorkflowInputError('missing-node-reference', `node ${ownerId}.${field} points to missing node ${nodeId}`, {
      nodeId: String(ownerId),
      field,
      targetNodeId: nodeId,
    });
  }
  if (comfyNodeType(node) !== expectedType) {
    throw comfyWorkflowInputError('unexpected-node-type', `node ${nodeId} must be ${expectedType}`, {
      nodeId: String(ownerId),
      field,
      targetNodeId: nodeId,
      expectedType,
      actualType: comfyNodeType(node) || null,
    });
  }
  return { nodeId, node };
}

function applyComfyWorkflowInputs(workflow, { prompt, negative, width, height, seed }) {
  if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) {
    throw comfyWorkflowInputError('invalid-workflow', 'workflow must be a node object');
  }
  const samplers = Object.entries(workflow).filter(([, node]) => comfyNodeType(node) === 'KSampler');
  if (!samplers.length) throw comfyWorkflowInputError('missing-ksampler', 'workflow has no KSampler node');
  for (const [samplerId, sampler] of samplers) {
    const samplerInputs = comfyNodeInputs(sampler, samplerId);
    const positive = comfyNodeRef(workflow, samplerInputs.positive, samplerId, 'positive', 'CLIPTextEncode');
    comfyNodeInputs(positive.node, positive.nodeId).text = String(prompt ?? '');
    if (negative !== undefined) {
      const negativeNode = comfyNodeRef(workflow, samplerInputs.negative, samplerId, 'negative', 'CLIPTextEncode');
      comfyNodeInputs(negativeNode.node, negativeNode.nodeId).text = String(negative ?? '');
    }
    const latent = comfyNodeRef(workflow, samplerInputs.latent_image, samplerId, 'latent_image', 'EmptyLatentImage');
    const latentInputs = comfyNodeInputs(latent.node, latent.nodeId);
    latentInputs.width = width;
    latentInputs.height = height;
    if (seed != null) samplerInputs.seed = seed;
  }
  return workflow;
}

export async function generateImage({ provider = 'pollinations', prompt, negative = '', width = 1024, height = 1024, seed = null, model = null, signal = null } = {}) {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    const e = new Error('prompt is required'); e.code = 'E_PROVIDER_PROMPT'; throw e;
  }
  const c = providerConfig();
  provider = String(provider || c.image);
  let bytes, mime = 'image/png', meta = { provider, prompt, width, height, seed };
  if (provider === 'pollinations') {
    const u = new URL(`https://image.pollinations.ai/prompt/${encodeURIComponent(prompt.trim())}`);
    u.searchParams.set('width', String(width));
    u.searchParams.set('height', String(height));
    u.searchParams.set('model', String(model || 'flux'));
    u.searchParams.set('nologo', 'true');
    if (seed != null) u.searchParams.set('seed', String(seed));
    if (negative) u.searchParams.set('negative_prompt', negative);
    bytes = await fetchWithLimit(u, { signal });
    mime = 'image/jpeg';
  } else if (provider === 'openai' || provider === 'openai-compatible') {
    if (!c.openai.apiKey) { const e = new Error('OpenAI API key missing'); e.code = 'E_PROVIDER_KEY'; throw e; }
    const j = await jsonRequest(`${c.openai.baseUrl}/images/generations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.openai.apiKey}` },
      body: JSON.stringify({ model: model || c.openai.model, prompt, n: 1, size: `${width}x${height}` }), signal,
    });
    const out = imageFromResponse(j);
    if (out.url) bytes = await fetchWithLimit(out.url, { signal });
    else bytes = out.bytes;
    mime = out.mime || mime;
  } else if (provider === 'replicate') {
    if (!c.replicate.apiToken || !(model || c.replicate.imageModel)) { const e = new Error('Replicate token/model missing'); e.code = 'E_PROVIDER_KEY'; throw e; }
    const version = model || c.replicate.imageModel;
    const input = version.includes(':')
      ? { prompt, negative_prompt: negative || undefined, width, height, seed: seed ?? undefined }
      : { prompt, negative_prompt: negative || undefined, width, height, seed: seed ?? undefined };
    const j = await jsonRequest('https://api.replicate.com/v1/predictions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.replicate.apiToken}` },
      body: JSON.stringify(version.includes(':') ? { version: version.split(':')[0], input } : { model: version, input }), signal,
    });
    const done = j.status === 'succeeded' ? j : await pollReplicate(j.id, c.replicate.apiToken, signal);
    const out = Array.isArray(done.output) ? done.output[0] : done.output;
    if (!out) { const e = new Error('Replicate returned no output'); e.code = 'E_PROVIDER_RESPONSE'; throw e; }
    bytes = await fetchWithLimit(out, { signal });
    meta.replicateId = done.id;
  } else if (provider === 'comfyui') {
    if (!c.comfyui.workflow) { const e = new Error('CVS_COMFYUI_WORKFLOW is required'); e.code = 'E_PROVIDER_COMFYUI'; throw e; }
    const workflow = JSON.parse(fs.readFileSync(path.resolve(c.comfyui.workflow), 'utf8'));
    applyComfyWorkflowInputs(workflow, { prompt, negative, width, height, seed });
    const j = await jsonRequest(`${c.comfyui.url}/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: workflow }), signal, allowPrivate: true,
    });
    const entry = await waitComfyHistory(c.comfyui.url, j.prompt_id, signal);
    const outputs = entry.outputs || {};
    const imageNode = Object.values(outputs).flatMap((o) => o.images || []).find((x) => x.type === 'output');
    if (!imageNode) { const e = new Error('ComfyUI workflow produced no image'); e.code = 'E_PROVIDER_RESPONSE'; throw e; }
    bytes = await fetchWithLimit(`${c.comfyui.url}/view?filename=${encodeURIComponent(imageNode.filename)}&subfolder=${encodeURIComponent(imageNode.subfolder || '')}&type=${imageNode.type || 'output'}`, { signal, allowPrivate: true });
    meta.comfyuiPromptId = j.prompt_id;
  } else {
    const e = new Error(`unknown image provider: ${provider}`); e.code = 'E_PROVIDER_UNKNOWN'; throw e;
  }
  return { bytes, mime, provider, meta: { ...meta, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') } };
}

export async function generateVideo({ provider = 'motion', prompt = '', image = null, duration = 4, fps = 30, width = 1280, height = 720, zoom = 0.12, seed = null, root = process.cwd(), out = null, signal = null } = {}) {
  const c = providerConfig();
  provider = String(provider || c.video);
  if (provider === 'motion') {
    if (!image) { const e = new Error('motion provider requires an image'); e.code = 'E_PROVIDER_VIDEO_INPUT'; throw e; }
    const { generateMotionClip } = await import('../video/index.mjs');
    const target = out || path.join(root, 'assets', 'generated', `motion-${Date.now()}.mp4`);
    const motionZoom = Math.min(0.8, Math.max(0, Number(zoom) || 0));
    const result = await generateMotionClip({ image, out: target, root, duration, fps, width, height, zoom: motionZoom, signal });
    return { bytes: fs.readFileSync(target), mime: 'video/mp4', provider, path: target, meta: { ...result, zoom: motionZoom } };
  }
  if (provider === 'replicate') {
    if (!c.replicate.apiToken || !c.replicate.videoModel) { const e = new Error('Replicate video token/model missing'); e.code = 'E_PROVIDER_KEY'; throw e; }
    const input = { prompt, duration, fps, width, height, seed: seed ?? undefined };
    if (image) {
      const b64 = fs.readFileSync(path.isAbsolute(image) ? image : path.resolve(root, image)).toString('base64');
      input.image = `data:image/png;base64,${b64}`;
    }
    const j = await jsonRequest('https://api.replicate.com/v1/predictions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.replicate.apiToken}` },
      body: JSON.stringify({ model: c.replicate.videoModel, input }), signal,
    });
    const done = j.status === 'succeeded' ? j : await pollReplicate(j.id, c.replicate.apiToken, signal);
    const url = Array.isArray(done.output) ? done.output[0] : done.output;
    if (!url) { const e = new Error('Replicate returned no video'); e.code = 'E_PROVIDER_RESPONSE'; throw e; }
    const bytes = await fetchWithLimit(url, { signal });
    return { bytes, mime: 'video/mp4', provider, meta: { replicateId: done.id, sha256: crypto.createHash('sha256').update(bytes).digest('hex') } };
  }
  if (provider === 'comfyui') {
    if (!c.comfyui.workflow) { const e = new Error('CVS_COMFYUI_WORKFLOW is required'); e.code = 'E_PROVIDER_COMFYUI'; throw e; }
    const workflow = JSON.parse(fs.readFileSync(path.resolve(c.comfyui.workflow), 'utf8'));
    applyComfyWorkflowInputs(workflow, { prompt, width, height, seed });
    const j = await jsonRequest(`${c.comfyui.url}/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: workflow }), signal, allowPrivate: true,
    });
    const entry = await waitComfyHistory(c.comfyui.url, j.prompt_id, signal);
    const outputs = entry.outputs || {};
    const videoNode = Object.values(outputs).flatMap((o) => o.gifs || o.videos || []).find((x) => x.filename);
    if (!videoNode) { const e = new Error('ComfyUI workflow produced no video'); e.code = 'E_PROVIDER_RESPONSE'; throw e; }
    const bytes = await fetchWithLimit(`${c.comfyui.url}/view?filename=${encodeURIComponent(videoNode.filename)}&subfolder=${encodeURIComponent(videoNode.subfolder || '')}&type=${videoNode.type || 'output'}`, { signal, allowPrivate: true });
    return { bytes, mime: 'video/mp4', provider, meta: { comfyuiPromptId: j.prompt_id, sha256: crypto.createHash('sha256').update(bytes).digest('hex') } };
  }
  const e = new Error(`unknown video provider: ${provider}`); e.code = 'E_PROVIDER_UNKNOWN'; throw e;
}

export async function searchAssets({ provider = 'openverse', query = '', page = 1, pageSize = 12, root = process.cwd(), signal = null } = {}) {
  const c = providerConfig();
  provider = String(provider || 'openverse');
  pageSize = Math.max(1, Math.min(50, Math.trunc(Number(pageSize) || 12)));
  if (provider === 'openverse') {
    const u = new URL(`${c.openverse.baseUrl}/images/`);
    u.searchParams.set('q', query);
    u.searchParams.set('page', String(page));
    u.searchParams.set('page_size', String(pageSize));
    const j = await jsonRequest(u, { signal });
    return { provider, page, hasMore: !!j.next, items: (j.results || []).map((x) => ({
      id: x.id, title: x.title || 'untitled', url: x.url, thumbnail: x.thumbnail || x.url,
      license: x.license || 'unknown', source: x.source || 'openverse',
      width: x.width || null, height: x.height || null, creator: x.creator || null, foreignLandingUrl: x.foreign_landing_url || null,
    })) };
  }
  if (provider === 'wikimedia') {
    const u = new URL(c.wikimedia.baseUrl);
    u.searchParams.set('action', 'query');
    u.searchParams.set('generator', 'search');
    u.searchParams.set('gsrsearch', query);
    u.searchParams.set('gsrnamespace', '6');
    u.searchParams.set('gsrlimit', String(pageSize));
    u.searchParams.set('prop', 'imageinfo');
    u.searchParams.set('iiprop', 'url|extmetadata|size');
    u.searchParams.set('format', 'json');
    u.searchParams.set('origin', '*');
    const j = await jsonRequest(u, { signal });
    const pages = Object.values(j.query?.pages || {}).sort((a, b) => a.index - b.index);
    return { provider, page, hasMore: pages.length === pageSize, items: pages.map((x) => {
      const ii = x.imageinfo?.[0] || {};
      return { id: String(x.pageid), title: x.title, url: ii.url, thumbnail: ii.thumburl || ii.url,
        license: ii.extmetadata?.LicenseShortName?.value || 'unknown', source: 'wikimedia',
        width: ii.width || null, height: ii.height || null, creator: ii.extmetadata?.Artist?.value || null,
        foreignLandingUrl: ii.descriptionurl || null };
    }) };
  }
  if (provider === 'picsum') {
    const items = Array.from({ length: pageSize }, (_, i) => {
      const seed = encodeURIComponent(`${query || 'cvs'}-${page}-${i}`);
      return { id: seed, title: `Picsum ${seed}`, url: `https://picsum.photos/seed/${seed}/1600/900`,
        thumbnail: `https://picsum.photos/seed/${seed}/480/270`, license: 'https://picsum.photos/', source: 'picsum',
        width: 1600, height: 900, creator: null, foreignLandingUrl: 'https://picsum.photos/' };
    });
    return { provider, page, hasMore: true, items };
  }
  if (provider === 'local') {
    const dir = path.join(root, 'assets');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && /\.(png|jpe?g|webp|svg|mp4|webm)$/i.test(e.name)).map((e) => e.name).sort() : [];
    const start = (page - 1) * pageSize;
    const items = files.slice(start, start + pageSize).map((name) => ({
      id: name, title: name, url: `/assets/${encodeURIComponent(name)}`, thumbnail: `/assets/${encodeURIComponent(name)}`,
      license: 'local', source: 'local', width: null, height: null, creator: null, foreignLandingUrl: null,
    }));
    return { provider, page, hasMore: start + pageSize < files.length, items };
  }
  const e = new Error(`unknown asset provider: ${provider}`); e.code = 'E_PROVIDER_UNKNOWN'; throw e;
}

export async function importAsset(url, { root = process.cwd(), signal = null, allowPrivate = false } = {}) {
  const bytes = await fetchWithLimit(url, { signal, maxBytes: MAX_DOWNLOAD_BYTES, allowPrivate });
  if (!bytes.length) { const e = new Error('empty asset'); e.code = 'E_ASSET_EMPTY'; throw e; }
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const mime = bytes.subarray(0, 12).toString('hex').startsWith('89504e47') ? 'image/png'
    : bytes.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg'
    : bytes.subarray(0, 4).toString() === 'RIFF' ? 'image/webp'
    : bytes.subarray(4, 8).toString() === 'ftyp' ? 'video/mp4' : 'application/octet-stream';
  const ext = extFromMime(mime, 'bin');
  const dir = path.join(root, 'assets', 'imported');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${hash.slice(0, 20)}.${ext}`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
  return { path: path.relative(root, file).replace(/\\/g, '/'), sha256: hash, mime, bytes: bytes.length, source: new URL(url).hostname };
}
