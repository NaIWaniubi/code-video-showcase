/** Browser-side shared project session for all workbench pages. */
export const PROJECT_API = '/api/project';

let sessionProjectId = null;
let sessionProjectVersion = null;

function projectUrl(projectId, version = null) {
  const params = new URLSearchParams({ project: String(projectId || 'default') });
  if (version) params.set('version', String(version));
  return `${PROJECT_API}?${params}`;
}

async function resolveProjectId(projectId, signal) {
  if (projectId) return String(projectId);
  if (sessionProjectId) return sessionProjectId;
  const res = await fetch('/api/projects', { cache: 'no-store', signal });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) throw new Error(body.error || `HTTP ${res.status}`);
  sessionProjectId = String(body.active || 'default');
  return sessionProjectId;
}

export async function loadProject({ fallback = null, projectId = null, signal = null } = {}) {
  const id = await resolveProjectId(projectId, signal);
  const res = await fetch(projectUrl(id), { cache: 'no-store', signal });
  if (res.ok) {
    const body = await res.json();
    if (!body.ok || !body.spec) throw new Error('项目会话返回了空 spec');
    sessionProjectId = id;
    sessionProjectVersion = body.version || null;
    return { spec: body.spec, projectId: id, version: body.version || null, source: PROJECT_API, updatedAt: body.updatedAt || null };
  }
  if (res.status === 404 && fallback) return loadProjectUrl(fallback);
  let message = `HTTP ${res.status}`;
  let code = null;
  try { const body = await res.json(); message = body.error || message; code = body.code || null; } catch { /* non-JSON */ }
  const error = new Error(message);
  error.status = res.status;
  error.code = code;
  throw error;
}

export async function loadProjectUrl(url, { signal = null } = {}) {
  const res = await fetch(url, { cache: 'no-store', signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  return { spec: await res.json(), source: url, updatedAt: null };
}

export async function saveProject(spec, { projectId = null, version = null, signal = null } = {}) {
  const id = await resolveProjectId(projectId, signal);
  const expectedVersion = version || (id === sessionProjectId ? sessionProjectVersion : null);
  const res = await fetch(projectUrl(id, expectedVersion), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(spec),
    signal,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) {
    const error = new Error(body.error || `HTTP ${res.status}`);
    error.status = res.status;
    error.code = body.code || null;
    throw error;
  }
  sessionProjectId = id;
  sessionProjectVersion = body.version || null;
  window.dispatchEvent(new CustomEvent('cvs:project-saved', {
    detail: { spec: body.spec, projectId: id, version: body.version || null, updatedAt: body.updatedAt },
  }));
  return body;
}

export function getProjectScope() {
  return { projectId: sessionProjectId, version: sessionProjectVersion };
}

export function onProjectSaved(handler) {
  const listener = (event) => handler(event.detail);
  window.addEventListener('cvs:project-saved', listener);
  return () => window.removeEventListener('cvs:project-saved', listener);
}
