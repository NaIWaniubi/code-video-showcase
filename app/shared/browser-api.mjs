/** Browser-safe HTTP client for the CVS Browser Cockpit. */
export class BrowserApiError extends Error {
  constructor(message, { code = 'E_BROWSER_REQUEST', status = null, cause = null, nextAction = '' } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'BrowserApiError';
    this.code = code;
    this.status = status;
    this.nextAction = nextAction;
  }
}

const DEFAULT_TIMEOUT = 30000;

function badResponse(detail = '') {
  return new BrowserApiError('本机浏览器服务返回了不完整的数据，请刷新后重试。', {
    code: 'E_BROWSER_BAD_RESPONSE',
    nextAction: '刷新驾驶舱；若持续失败，请确认本地服务已升级到同一版本。',
    cause: detail ? new Error(detail) : null,
  });
}

function mapHttpError(status, code, serverMessage) {
  const message = String(serverMessage || '').trim();
  if (status === 403 && (code === 'E_HOST_REJECTED' || code === 'E_ORIGIN_REJECTED')) {
    return new BrowserApiError('这个访问地址未被允许。请从本机工作台重新打开驾驶舱。', {
      code,
      status,
      nextAction: '关闭当前页面，从创作工作台的“Agent 浏览器 / Bot 驾驶舱”入口重新进入。',
    });
  }
  if (status === 503 || code === 'E_BROWSER_API_UNAVAILABLE') {
    return new BrowserApiError('浏览器服务未启动。请先启动本地浏览器服务，再刷新驾驶舱。', {
      code: code || 'E_BROWSER_API_UNAVAILABLE',
      status,
      nextAction: '启动本地服务后点击“重新连接”。',
    });
  }
  if (code === 'E_BROWSER_APPLY_REQUIRED' || status === 400 && /apply/i.test(message)) {
    return new BrowserApiError('这次操作需要再次确认后才会执行。', {
      code: code || 'E_BROWSER_APPLY_REQUIRED',
      status,
      nextAction: '返回操作面板，确认预览内容后再执行。',
    });
  }
  if (status === 409 || code === 'E_BROWSER_PROFILE_ACTIVE') {
    return new BrowserApiError('这个 Profile 正在使用中。请先关闭它的浏览器会话，再移除登录态。', {
      code: code || 'E_BROWSER_PROFILE_ACTIVE',
      status,
      nextAction: '关闭当前会话后重试。',
    });
  }
  if (status === 400 || status === 422) {
    return new BrowserApiError(message || '提交的内容未通过校验，请检查后重试。', {
      code: code || 'E_BROWSER_VALIDATION',
      status,
      nextAction: '检查标红的输入项后重试。',
    });
  }
  if (status === 404) {
    return new BrowserApiError('请求的内容不存在或已被清理。', {
      code: code || 'E_BROWSER_NOT_FOUND',
      status,
      nextAction: '刷新列表后重新选择。',
    });
  }
  if (status >= 500) {
    return new BrowserApiError('本机浏览器服务暂时不可用，请稍后重试。', {
      code: code || 'E_BROWSER_SERVER',
      status,
      nextAction: '稍后重试；若持续失败，请重新启动本地服务。',
    });
  }
  return new BrowserApiError(message || '操作暂时未完成，请重试。', {
    code: code || 'E_BROWSER_REQUEST',
    status,
    nextAction: '重试；若持续失败，请刷新驾驶舱。',
  });
}

async function request(url, options = {}) {
  const { timeout = DEFAULT_TIMEOUT, signal: externalSignal = null, ...init } = options;
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(externalSignal?.reason || new DOMException('操作已取消', 'AbortError'));
  if (externalSignal?.aborted) onAbort();
  else externalSignal?.addEventListener('abort', onAbort, { once: true });
  const timer = timeout > 0 ? setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('请求超时', 'TimeoutError'));
  }, timeout) : null;

  try {
    const response = await fetch(url, {
      cache: 'no-store',
      ...init,
      headers: { Accept: 'application/json', ...(init.headers || {}) },
      signal: controller.signal,
    });
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : {}; }
    catch {
      if (!response.ok) throw mapHttpError(response.status, null, '');
      throw badResponse('Response was not valid JSON');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.ok !== 'boolean') {
      throw badResponse('Response envelope was missing ok:boolean');
    }
    if (!response.ok || !body.ok) throw mapHttpError(response.status, body.code, body.error);
    return body;
  } catch (error) {
    if (error instanceof BrowserApiError) throw error;
    if (timedOut || error?.name === 'TimeoutError') {
      throw new BrowserApiError('请求超时，请重试。', {
        code: 'E_BROWSER_TIMEOUT',
        cause: error,
        nextAction: '检查本地服务状态后重试。',
      });
    }
    if (error?.name === 'AbortError' || controller.signal.aborted) {
      throw new BrowserApiError('操作已取消。', {
        code: 'E_BROWSER_ABORTED',
        cause: error,
        nextAction: '如需继续，请重新执行。',
      });
    }
    if (error instanceof TypeError || /failed to fetch|networkerror|econnrefused|enotfound/i.test(String(error?.message || ''))) {
      throw new BrowserApiError('无法连接到本机浏览器服务。请确认工作台已启动。', {
        code: 'E_BROWSER_NETWORK',
        cause: error,
        nextAction: '确认本地服务已启动，然后点击“重新连接”。',
      });
    }
    throw new BrowserApiError('操作暂时未完成，请重试。', {
      code: 'E_BROWSER_REQUEST',
      cause: error,
      nextAction: '重试；若持续失败，请刷新驾驶舱。',
    });
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onAbort);
  }
}

function withProject(url, projectId) {
  if (projectId === null || projectId === undefined || projectId === '') return url;
  return `${url}${url.includes('?') ? '&' : '?'}projectId=${encodeURIComponent(String(projectId))}`;
}

function jsonRequest(url, payload, options = {}) {
  return request(url, {
    ...options,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    body: JSON.stringify(payload),
  });
}

function requireProfiles(body) {
  if (!Array.isArray(body.profiles) || body.profiles.some((profile) => !profile || typeof profile.profileName !== 'string')) throw badResponse('profiles[]');
  return body;
}
function requireSession(body) {
  const session = body.session;
  if (!session || typeof session !== 'object' || typeof session.sessionId !== 'string' || typeof session.profileName !== 'string' || typeof session.headless !== 'boolean') throw badResponse('session identity/mode');
  return body;
}
function requireState(body) {
  const state = body.state || body;
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw badResponse('state');
  const hasCounts = ['cookies', 'origins', 'sessionStorageOrigins', 'bytes'].every((key) => typeof state[key] === 'number');
  const hasIdentity = typeof state.profileName === 'string' && typeof state.sessionId === 'string';
  const hasEvidence = typeof state.statePath === 'string' && typeof state.savedAt === 'string' && typeof state.sha256 === 'string';
  if (!hasCounts || !hasIdentity || !hasEvidence) throw badResponse('state identity/counts/evidence');
  return body;
}
function requireHistory(body) {
  if (!Array.isArray(body.entries) || typeof body.total !== 'number') throw badResponse('history.entries/total');
  return body;
}
function requireRun(body) {
  const run = body.run || body.result || (typeof body.runId === 'string' ? body : null);
  if (!run || typeof run !== 'object' || typeof run.runId !== 'string') throw badResponse('run.runId');
  return body;
}
function requireRuns(body) {
  const runs = body.runs || body.entries;
  if (!Array.isArray(runs)) throw badResponse('runs[]');
  return body;
}

export function listBrowserProfiles({ projectId = null, signal = null } = {}) {
  return request(withProject('/api/browser/profiles', projectId), { signal }).then(requireProfiles);
}

export function createBrowserProfile({ projectId = null, profileName, headless = true, signal = null } = {}) {
  return jsonRequest(withProject('/api/browser/profiles', projectId), { profileName, headless }, { signal }).then((body) => {
    const created = body.profile || body;
    if (!created || typeof created.profileName !== 'string') throw badResponse('profile.profileName');
    return body;
  });
}

export function deleteBrowserProfile({ projectId = null, profileName, apply = false, signal = null } = {}) {
  const url = `/api/browser/profiles/${encodeURIComponent(profileName)}?apply=${apply === true}`;
  return request(withProject(url, projectId), { method: 'DELETE', signal });
}

export function openBrowserSession({ projectId = null, profileName = 'default', headless = true, storageStatePath = null, allowPrivateNetwork = false, signal = null } = {}) {
  return jsonRequest(withProject('/api/browser/sessions', projectId), {
    profileName,
    headless,
    storageStatePath,
    allowPrivateNetwork,
  }, { signal, timeout: 45000 }).then(requireSession);
}

export function closeBrowserSession({ projectId = null, sessionId, signal = null } = {}) {
  return request(withProject(`/api/browser/sessions/${encodeURIComponent(sessionId)}`, projectId), { method: 'DELETE', signal });
}

export function runBrowserActions({ projectId = null, sessionId, actions, runId = null, apply = false, signal = null } = {}) {
  const needsRunId = Array.isArray(actions) && actions.some((action) => action?.action === 'screenshot');
  const resolvedRunId = runId || (needsRunId ? globalThis.crypto.randomUUID() : null);
  const payload = { actions, apply: apply === true };
  if (resolvedRunId) payload.runId = resolvedRunId;
  return jsonRequest(withProject(`/api/browser/sessions/${encodeURIComponent(sessionId)}/actions`, projectId), payload, { signal });
}

export function saveBrowserState({ projectId = null, sessionId, outPath = null, apply = false, signal = null } = {}) {
  return jsonRequest(withProject(`/api/browser/sessions/${encodeURIComponent(sessionId)}/state`, projectId), {
    outPath,
    apply: apply === true,
  }, { signal }).then(requireState);
}

export function readBrowserHistory({ projectId = null, profileName = 'default', limit = 100, offset = 0, signal = null } = {}) {
  const query = new URLSearchParams({
    profileName: String(profileName),
    limit: String(limit),
    offset: String(offset),
  });
  return request(withProject(`/api/browser/history?${query}`, projectId), { signal }).then(requireHistory);
}

export function listBotRuns({ projectId = null, signal = null } = {}) {
  return request(withProject('/api/browser/bot/runs', projectId), { signal }).then(requireRuns);
}

export function getBotRun({ projectId = null, runId, signal = null } = {}) {
  return request(withProject(`/api/browser/bot/runs/${encodeURIComponent(runId)}`, projectId), { signal }).then(requireRun);
}

export function createBotRun({ projectId = null, task, apply = false, signal = null } = {}) {
  return jsonRequest(withProject('/api/browser/bot/runs', projectId), { task, apply: apply === true }, { signal }).then(requireRun);
}

export function cancelBotRun({ projectId = null, runId, signal = null } = {}) {
  return request(withProject(`/api/browser/bot/runs/${encodeURIComponent(runId)}`, projectId), { method: 'DELETE', signal }).then(requireRun);
}

export function resumeBotRun({ projectId = null, runId, apply = false, signal = null } = {}) {
  return jsonRequest(withProject(`/api/browser/bot/runs/${encodeURIComponent(runId)}/resume`, projectId), { apply: apply === true }, { signal }).then(requireRun);
}

export function retryBotRun({ projectId = null, runId, apply = false, signal = null } = {}) {
  return jsonRequest(withProject(`/api/browser/bot/runs/${encodeURIComponent(runId)}/retry`, projectId), { apply: apply === true }, { signal }).then(requireRun);
}

/** Optional event endpoint; older S4 builds can return 404 and the UI keeps its local log. */
export function getBotRunEvents({ projectId = null, runId, signal = null } = {}) {
  return request(withProject(`/api/browser/bot/runs/${encodeURIComponent(runId)}/events`, projectId), { signal }).then((body) => {
    const events = body.events || body.entries;
    if (!Array.isArray(events)) throw badResponse('events[]');
    return body;
  });
}
