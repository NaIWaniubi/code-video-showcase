/** Browser client for the Studio API. */
async function request(url, options = {}) {
  const { timeout = 0, signal: externalSignal = null, ...init } = options;
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(externalSignal?.reason || new DOMException('请求已取消', 'AbortError'));
  if (externalSignal) {
    if (externalSignal.aborted) onAbort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = timeout > 0 ? setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException(`请求超时（${Math.round(timeout / 1000)} 秒）`, 'TimeoutError'));
  }, timeout) : null;
  try {
    const res = await fetch(url, { cache: 'no-store', ...init, signal: controller.signal });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      const error = new Error(body.error || `HTTP ${res.status}`);
      error.status = res.status;
      error.code = body.code || null;
      throw error;
    }
    return body;
  } catch (error) {
    if (timedOut) throw new Error(`请求超时（${Math.round(timeout / 1000)} 秒），请重试。`);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

export async function loadStudioProject({ projectId = null, signal = null } = {}) {
  let id = projectId;
  if (!id) {
    const list = await fetch('/api/projects', { cache: 'no-store', signal });
    const body = await list.json().catch(() => ({}));
    if (!list.ok || !body.ok) throw new Error(body.error || `HTTP ${list.status}`);
    id = String(body.active || 'default');
  }
  const res = await fetch(`/api/projects/${encodeURIComponent(id)}`, { cache: 'no-store', signal });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok || !body.spec) {
    const error = new Error(body.error || `HTTP ${res.status}`);
    error.status = res.status;
    error.code = body.code || null;
    throw error;
  }
  return { spec: body.spec, projectId: id, version: body.version || null, source: `/api/projects/${id}`, updatedAt: body.updatedAt || null };
}

function withProject(url, projectId) {
  if (!projectId) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}project=${encodeURIComponent(projectId)}`;
}

export function listProviders() {
  return request('/api/studio/providers').then((x) => x.providers);
}

export function listLuts({ projectId = null, signal = null } = {}) {
  return request(withProject('/api/studio/luts', projectId), { signal }).then((x) => x.luts);
}

export function importLut(payload, { projectId = null, signal = null } = {}) {
  return request(withProject('/api/studio/luts/import', projectId), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal,
  }).then((x) => x.lut);
}

export function searchAssets({ provider = 'openverse', query = '', page = 1, pageSize = 12, projectId = null, signal = null, timeout = 12000 } = {}) {
  const keyword = String(query || '').trim();
  const q = new URLSearchParams({ provider, query: keyword, q: keyword, page: String(page), pageSize: String(pageSize) });
  return request(withProject(`/api/studio/assets?${q}`, projectId), { signal, timeout });
}

export function importAsset(url, { projectId = null, signal = null } = {}) {
  return request(withProject('/api/studio/assets/import', projectId), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }), signal,
  }).then((x) => x.asset);
}

export function uploadAsset(file, { kind, projectId = null, signal = null, metadata = {}, timeout = 120000 } = {}) {
  const params = new URLSearchParams({
    kind,
    filename: file.name || 'upload',
    license: metadata.license || 'unknown',
  });
  if (metadata.creator) params.set('creator', metadata.creator);
  if (metadata.sourceUrl) params.set('sourceUrl', metadata.sourceUrl);
  return request(withProject(`/api/studio/assets/upload?${params}`, projectId), {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
    signal,
    timeout,
  }).then((x) => x.asset);
}

export function generateImage(options) {
  const { projectId = null, signal = null, ...payload } = options;
  return request(withProject('/api/studio/image', projectId), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal,
  });
}

export function generateVideo(options) {
  const { projectId = null, signal = null, ...payload } = options;
  return request(withProject('/api/studio/video', projectId), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal,
  });
}

/* ── Studio Agent (BYO-LLM, typed spec ops only) ───────────────────────── */

export function getAgentConfig({ projectId = null, signal = null } = {}) {
  return request(withProject('/api/studio/agent', projectId), { signal });
}

export function planAgent({ message, spec, projectId = null, signal = null, timeout = 90000 } = {}) {
  return request(withProject('/api/studio/agent/plan', projectId), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message, spec }), signal, timeout,
  });
}

export function applyAgentOps({ spec, ops, projectId = null, signal = null } = {}) {
  return request(withProject('/api/studio/agent/apply', projectId), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ spec, ops }), signal,
  }).then((x) => x.result);
}
