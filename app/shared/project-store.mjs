/** Shared browser-project store used by every workbench surface. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deepValidate } from '../../templates/spec-check.mjs';
import { writeJsonAtomic } from '../../scripts/lib/atomic.mjs';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export function projectFilePath(root) {
  return path.join(path.resolve(root), 'project.spec.json');
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function realpathAllowMissing(target) {
  let current = path.resolve(target);
  const suffix = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...suffix);
}

/** Resolve symlinks/junctions and fail closed when target escapes root. */
export function assertInsideRoot(root, target) {
  const base = path.resolve(root);
  if (!fs.existsSync(base)) {
    const error = new Error('root path does not exist');
    error.code = 'E_PROJECT_PATH';
    error.status = 400;
    throw error;
  }
  const realBase = fs.realpathSync(base);
  const candidate = path.resolve(target);
  const realTarget = fs.existsSync(candidate) ? fs.realpathSync(candidate) : realpathAllowMissing(candidate);
  if (!isInside(realBase, realTarget)) {
    const error = new Error('project path escapes workspace root');
    error.code = 'E_PROJECT_PATH';
    error.status = 400;
    throw error;
  }
  return realTarget;
}

function defaultValidationRoot(root) {
  return path.resolve(root);
}

const MISSING_RESOURCE_CODES = new Set(['E_PAGE_MISSING', 'E_ASSET_MISSING']);

function validateWithPackageFallback(input, root) {
  const primary = deepValidate(input, { root });
  if (path.resolve(root) === PACKAGE_ROOT || !primary.issues.some((issue) => MISSING_RESOURCE_CODES.has(issue.code))) {
    return primary;
  }
  try {
    const fallback = deepValidate(input, { root: PACKAGE_ROOT });
    const fallbackMissing = new Set(
      fallback.issues
        .filter((issue) => MISSING_RESOURCE_CODES.has(issue.code))
        .map((issue) => `${issue.code}:${issue.path}`),
    );
    return {
      ...primary,
      issues: primary.issues.filter((issue) => !(
        MISSING_RESOURCE_CODES.has(issue.code)
        && !fallbackMissing.has(`${issue.code}:${issue.path}`)
      )),
    };
  } catch {
    return primary;
  }
}

export function readProject(root) {
  const resolved = path.resolve(root);
  if (!fs.existsSync(resolved)) return null;
  const safeRoot = assertInsideRoot(root, root);
  const file = projectFilePath(safeRoot);
  if (!fs.existsSync(file)) return null;
  assertInsideRoot(safeRoot, file);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const spec = JSON.parse(raw);
    return {
      spec,
      source: 'project.spec.json',
      updatedAt: fs.statSync(file).mtime.toISOString(),
      version: crypto.createHash('sha256').update(raw).digest('hex'),
    };
  } catch (error) {
    const e = new Error(`cannot parse project.spec.json: ${error.message}`);
    e.code = 'E_PROJECT_READ';
    throw e;
  }
}

export function saveProject(root, input, { validationRoot, expectedVersion } = {}) {
  const safeRoot = assertInsideRoot(root, root);
  const file = projectFilePath(safeRoot);
  if (expectedVersion) {
    const current = readProject(safeRoot);
    if (!current || current.version !== expectedVersion) {
      const error = new Error('project changed since it was loaded; reload before saving');
      error.code = 'E_VERSION_CONFLICT';
      error.status = 409;
      throw error;
    }
  }
  let validated;
  try {
    validated = validateWithPackageFallback(input, path.resolve(validationRoot || safeRoot));
  } catch (error) {
    error.code ||= 'E_SPEC';
    error.status = 400;
    throw error;
  }
  const { spec, issues } = validated;
  const errors = issues.filter((issue) => issue.level === 'error');
  if (errors.length) {
    const e = new Error(`${errors.length} spec error(s); first: ${errors[0].path}: ${errors[0].message}`);
    e.code = errors[0].code || 'E_SPEC';
    e.issues = errors;
    e.status = 400;
    throw e;
  }
  assertInsideRoot(safeRoot, file);
  writeJsonAtomic(file, spec);
  const saved = readProject(safeRoot);
  return { spec: saved.spec, source: saved.source, updatedAt: saved.updatedAt, version: saved.version };
}

function activeProjectFile(root) {
  return path.join(path.resolve(root), '.cvs', 'active-project.json');
}

function metadataFile(projectRoot) {
  return path.join(path.resolve(projectRoot), 'project.json');
}

function readMetadata(projectRoot) {
  try {
    const file = metadataFile(projectRoot);
    assertInsideRoot(projectRoot, file);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return null; }
}

function writeMetadata(projectRoot, metadata) {
  fs.mkdirSync(projectRoot, { recursive: true });
  assertInsideRoot(projectRoot, metadataFile(projectRoot));
  writeJsonAtomic(metadataFile(projectRoot), metadata);
}

export function resolveProjectRoot(root, id = 'default') {
  const base = assertInsideRoot(root, root);
  const projectId = String(id || 'default');
  if (projectId === 'default') return base;
  if (!PROJECT_ID_RE.test(projectId)) {
    const error = new Error(`invalid project id: ${projectId}`);
    error.code = 'E_PROJECT_ID';
    error.status = 400;
    throw error;
  }
  const projectRoot = path.join(base, 'projects', projectId);
  return assertInsideRoot(base, projectRoot);
}

export function getActiveProjectId(root) {
  const base = assertInsideRoot(root, root);
  const file = activeProjectFile(base);
  let raw;
  try {
    assertInsideRoot(base, file);
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return 'default';
    throw error;
  }
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.id !== 'string' || !value.id) {
      throw new Error('active project must contain a non-empty string id');
    }
    const projectRoot = resolveProjectRoot(base, value.id);
    if (!fs.existsSync(projectRoot)) throw new Error(`active project directory does not exist: ${value.id}`);
    return value.id;
  } catch (error) {
    const e = new Error(`invalid active-project.json: ${error.message}`);
    e.code = 'E_ACTIVE_PROJECT';
    e.status = 500;
    throw e;
  }
}

export function setActiveProjectId(root, id = 'default') {
  const base = assertInsideRoot(root, root);
  const projectRoot = resolveProjectRoot(base, id);
  fs.mkdirSync(path.dirname(activeProjectFile(base)), { recursive: true });
  assertInsideRoot(base, activeProjectFile(base));
  writeJsonAtomic(activeProjectFile(base), { id: String(id || 'default'), updatedAt: new Date().toISOString() });
  if (projectRoot !== path.resolve(root)) {
    const metadata = readMetadata(projectRoot) || { id: String(id), name: String(id), createdAt: new Date().toISOString() };
    metadata.lastOpenedAt = new Date().toISOString();
    writeMetadata(projectRoot, metadata);
  }
  return String(id || 'default');
}

function touchProject(root, id) {
  if (id === 'default') return;
  const projectRoot = resolveProjectRoot(root, id);
  const metadata = readMetadata(projectRoot) || { id, name: id, createdAt: new Date().toISOString() };
  metadata.lastOpenedAt = new Date().toISOString();
  writeMetadata(projectRoot, metadata);
}

function projectSummary(root, id, active = getActiveProjectId(root)) {
  const projectRoot = resolveProjectRoot(root, id);
  const metadata = readMetadata(projectRoot);
  let project = null;
  let readError = null;
  try { project = readProject(projectRoot); } catch (error) { readError = error.message; }
  const name = metadata?.name || project?.spec?.meta?.title || project?.spec?.meta?.name || (id === 'default' ? '默认项目' : id);
  const updatedAt = [project?.updatedAt, metadata?.updatedAt].filter(Boolean).sort().at(-1) || metadata?.createdAt || null;
  return {
    id,
    name,
    active: id === active,
    exists: Boolean(project),
    updatedAt,
    lastOpenedAt: metadata?.lastOpenedAt || updatedAt,
    root: id === 'default' ? '.' : `projects/${id}`,
    ...(readError ? { readError } : {}),
  };
}

export function listProjects(root) {
  const base = assertInsideRoot(root, root);
  const active = getActiveProjectId(base);
  const ids = new Set(['default']);
  const projectsDir = path.join(base, 'projects');
  try {
    assertInsideRoot(base, projectsDir);
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && PROJECT_ID_RE.test(entry.name)) ids.add(entry.name);
    }
  } catch { /* no projects directory yet */ }
  const projects = [...ids].map((id) => projectSummary(base, id, active));
  projects.sort((a, b) => String(b.lastOpenedAt || '').localeCompare(String(a.lastOpenedAt || ''))
    || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    || a.id.localeCompare(b.id));
  return { ok: true, active, projects };
}

function slugify(name) {
  const slug = String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || 'project';
}

export function createProject(root, { name, spec = null } = {}) {
  const base = assertInsideRoot(root, root);
  const id = `${slugify(name)}-${crypto.randomBytes(3).toString('hex')}`;
  const projectRoot = resolveProjectRoot(base, id);
  fs.mkdirSync(projectRoot, { recursive: true });
  assertInsideRoot(base, projectRoot);
  const now = new Date().toISOString();
  writeMetadata(projectRoot, { id, name: String(name || '未命名项目'), createdAt: now, updatedAt: now, lastOpenedAt: now });
  if (spec) saveProject(projectRoot, spec, { validationRoot: defaultValidationRoot(base) });
  setActiveProjectId(base, id);
  return projectSummary(base, id, id);
}

export function selectProject(root, id) {
  const base = assertInsideRoot(root, root);
  const selected = setActiveProjectId(base, id);
  touchProject(base, selected);
  return projectSummary(base, selected, selected);
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

function sameOrigin(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host.toLowerCase() === host; }
  catch { return false; }
}

async function readJson(req) {
  const length = Number(req.headers['content-length'] || 0);
  if (length > MAX_BODY_BYTES) {
    const error = new Error('project spec exceeds 2 MiB');
    error.code = 'E_BODY_TOO_LARGE';
    error.status = 413;
    throw error;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      const error = new Error('project spec exceeds 2 MiB');
      error.code = 'E_BODY_TOO_LARGE';
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch {
    const error = new Error('invalid JSON body');
    error.code = 'E_PROJECT_WRITE';
    error.status = 400;
    throw error;
  }
}

function projectResponse(root, id) {
  const projectRoot = resolveProjectRoot(root, id);
  const project = readProject(projectRoot);
  if (!project) return { status: 404, body: { ok: false, code: 'E_PROJECT_MISSING', error: 'project.spec.json does not exist yet' } };
  return { status: 200, body: { ok: true, ...project, project: projectSummary(root, id) } };
}

/** HTTP handler for /api/project and /api/projects. */
export function createProjectHandler(root) {
  const base = assertInsideRoot(root, root);
  const validationRoot = defaultValidationRoot(base);
  const saveScoped = (id, input, url) => {
    const projectRoot = resolveProjectRoot(base, id);
    fs.mkdirSync(projectRoot, { recursive: true });
    assertInsideRoot(base, projectRoot);
    const project = saveProject(projectRoot, input, {
      validationRoot,
      expectedVersion: url.searchParams.get('version') || null,
    });
    if (id !== 'default') {
      const metadata = readMetadata(projectRoot) || { id, name: input?.meta?.title || input?.meta?.name || id, createdAt: new Date().toISOString() };
      metadata.updatedAt = new Date().toISOString();
      if (!metadata.name || metadata.name === id) metadata.name = input?.meta?.title || input?.meta?.name || metadata.name;
      writeMetadata(projectRoot, metadata);
    }
    return project;
  };
  return async (req, res) => {
    const readMethod = req.method === 'GET' || req.method === 'HEAD';
    if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, code: 'E_ORIGIN', error: 'cross-origin project access denied' });
    let url;
    try { url = new URL(req.url || '/', 'http://localhost'); }
    catch { return sendJson(res, 400, { ok: false, code: 'E_URL', error: 'malformed URL' }); }
    const parts = url.pathname.split('/').filter(Boolean).map((part) => {
      try { return decodeURIComponent(part); } catch { return ''; }
    });

    try {
      if (parts[0] !== 'api') return sendJson(res, 404, { ok: false, code: 'E_ROUTE', error: 'unknown project route' });

      if (parts.length === 2 && parts[1] === 'projects') {
        if (readMethod) return sendJson(res, 200, listProjects(base));
        if (req.method === 'POST') {
          const body = await readJson(req);
          const project = createProject(base, { name: body.name, spec: body.spec || null });
          return sendJson(res, 201, { ok: true, project });
        }
        res.setHeader('Allow', 'GET, POST');
        return sendJson(res, 405, { ok: false, code: 'E_METHOD', error: 'use GET or POST' });
      }

      if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'select') {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return sendJson(res, 405, { ok: false, code: 'E_METHOD', error: 'use POST' });
        }
        const project = selectProject(base, parts[2]);
        return sendJson(res, 200, { ok: true, project });
      }

      if (parts.length === 3 && parts[1] === 'projects') {
        const id = parts[2];
        resolveProjectRoot(base, id);
        if (readMethod) {
          const result = projectResponse(base, id);
          return sendJson(res, result.status, result.body);
        }
        if (req.method === 'PUT') {
          const input = await readJson(req);
          const project = saveScoped(id, input, url);
          return sendJson(res, 200, { ok: true, ...project, project: projectSummary(base, id) });
        }
        res.setHeader('Allow', 'GET, PUT');
        return sendJson(res, 405, { ok: false, code: 'E_METHOD', error: 'use GET or PUT' });
      }

      if (parts.length === 2 && parts[1] === 'project') {
        const requestedId = url.searchParams.get('project');
        if (req.method === 'PUT' && !requestedId) {
          const error = new Error('project writes require an explicit projectId');
          error.code = 'E_PROJECT_SCOPE';
          error.status = 400;
          throw error;
        }
        const id = requestedId || getActiveProjectId(base);
        resolveProjectRoot(base, id);
        if (readMethod) {
          const result = projectResponse(base, id);
          return sendJson(res, result.status, result.body);
        }
        if (req.method === 'PUT') {
          const input = await readJson(req);
          const project = saveScoped(id, input, url);
          return sendJson(res, 200, { ok: true, ...project, project: projectSummary(base, id) });
        }
        res.setHeader('Allow', 'GET, PUT');
        return sendJson(res, 405, { ok: false, code: 'E_METHOD', error: 'use GET or PUT' });
      }

      if (parts.length === 3 && parts[1] === 'project' && parts[2] === 'status') {
        if (!readMethod) {
          res.setHeader('Allow', 'GET, HEAD');
          return sendJson(res, 405, { ok: false, code: 'E_METHOD', error: 'use GET' });
        }
        const id = url.searchParams.get('project') || getActiveProjectId(base);
        const projectRoot = resolveProjectRoot(base, id);
        return sendJson(res, 200, { ok: true, exists: fs.existsSync(projectFilePath(projectRoot)), projectId: id, project: projectSummary(base, id) });
      }

      return sendJson(res, 404, { ok: false, code: 'E_ROUTE', error: 'unknown project route' });
    } catch (error) {
      const status = Number(error.status) || (error instanceof SyntaxError ? 400 : 500);
      const code = /^E_/.test(String(error.code || '')) ? error.code : 'E_PROJECT_WRITE';
      return sendJson(res, status, { ok: false, code, error: error.message, issues: error.issues });
    }
  };
}
