/** Browser-safe attestation verification primitives. No Node imports. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export async function sha256Hex(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function digestOfLayers(layers) {
  return sha256Hex(new TextEncoder().encode(canonicalJson(layers)));
}

function isHex(value, length) {
  return typeof value === 'string' && new RegExp(`^[0-9a-f]{${length}}$`, 'i').test(value);
}

export async function verifyAttestation({ fileBytes, certificate }) {
  const cert = certificate && typeof certificate === 'object' ? certificate : {};
  const layers = cert.layers && typeof cert.layers === 'object' ? cert.layers : {};
  const container = layers.container && typeof layers.container === 'object' ? layers.container : {};
  const frames = layers.frames && typeof layers.frames === 'object' ? layers.frames : {};
  const toolchain = layers.toolchain && typeof layers.toolchain === 'object' ? layers.toolchain : {};
  const plan = layers.plan && typeof layers.plan === 'object' ? layers.plan : {};

  const actualContainer = await sha256Hex(fileBytes);
  const actualDigest = await digestOfLayers(layers);
  const containerMatch = !!container.sha256 && actualContainer === String(container.sha256).toLowerCase();
  const bytesMatch = Number.isFinite(container.bytes) && Number(container.bytes) === fileBytes.byteLength;
  const selfDigestMatch = !!cert.digest && actualDigest === String(cert.digest).toLowerCase();

  const perFrame = Array.isArray(frames.perFrame) ? frames.perFrame : [];
  const frameShapeOk = frames.algorithm === 'framemd5-md5column-v1'
    && Number.isInteger(frames.count) && frames.count >= 0
    && perFrame.length === frames.count
    && perFrame.every((row) => isHex(row, 32))
    && isHex(frames.digest, 64);

  const hardFail = !containerMatch || !bytesMatch || !selfDigestMatch || !frameShapeOk;
  return {
    verdict: hardFail ? 'fail' : 'pass-with-note',
    container: {
      status: containerMatch && bytesMatch ? 'match' : 'differ',
      expected: container.sha256 || null,
      actual: actualContainer,
      expectedBytes: container.bytes ?? null,
      actualBytes: fileBytes.byteLength,
    },
    certificate: {
      status: selfDigestMatch ? 'match' : 'differ',
      expected: cert.digest || null,
      actual: actualDigest,
    },
    frames: {
      status: frameShapeOk ? 'recorded-only' : 'invalid',
      algorithm: frames.algorithm || null,
      count: frames.count ?? null,
      digest: frames.digest || null,
      note: frameShapeOk
        ? '浏览器不解码 MP4；逐帧 framemd5 未独立复核，请运行 cvs attest --verify。'
        : '证书中的帧层结构不完整或与 perFrame 清单不一致。',
    },
    toolchain: {
      status: 'recorded-only',
      fingerprint: toolchain.fingerprint || null,
      node: toolchain.node || null,
      ffmpeg: toolchain.ffmpeg || null,
      browser: toolchain.browser || null,
      note: '工具链是指纹记录，浏览器无法重建当前渲染环境。',
    },
    plan: {
      status: Array.isArray(plan.segments) && plan.segments.length ? 'recorded-only' : 'unavailable',
      segments: Array.isArray(plan.segments) ? plan.segments.length : 0,
      engineVersion: plan.engineVersion ?? null,
      toolEngineVersion: plan.toolEngineVersion ?? null,
      note: '段哈希绑定已记录；独立复核请提供 plan/manifest 并运行 CLI。',
    },
    notes: hardFail
      ? ['容器字节、证书自摘要或帧层结构校验失败。']
      : ['容器与证书自摘要匹配；帧/工具链/plan 层未在浏览器独立重算，因此不是完整 pass。'],
  };
}
