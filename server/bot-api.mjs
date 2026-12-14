#!/usr/bin/env node
/** Same-origin Browser Session and Bot Run HTTP API. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getActiveProjectId } from '../app/shared/project-store.mjs';
import { isPathAllowed } from '../lib/path-containment.mjs';
import { isSecretReference } from '../lib/browser/secrets.mjs';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled']);
const ACTION_NAMES = new Set(['navigate', 'click', 'type', 'extract', 'screenshot', 'wait', 'back', 'forward', 'assert', 'inspect', 'select', 'press']);
const REDACTED_TEXT = '[REDACTED]';
const SHUTDOWN_MESSAGE = 'bot server shut down before completion';
const SENSITIVE_KEY_RE = /cookie|token|password|passwd|secret|authorization|api[_-]?key|form[_-]?text|formdata|value|^text$|^input$/i;
const URL_SECRET_RE = /([?&](?:access_token|refresh_token|token|password|passwd|secret|api[_-]?key|authorization|cookie|code|state|ticket|SAMLResponse|sig)=)[^&#\s]*/gi;
const TEXT_SECRET_RE = /((?:cookie|token|password|passwd|secret|authorization|api[_-]?key|access_token|refresh_token|code|state|ticket|SAMLResponse|sig)\s*[=:]\s*)([^\s&;]+)/gi;
let redactBrowserUrl = (value) => {
  let text = String(value ?? '');
  text = text.replace(URL_SECRET_RE, '$1<redacted>');
  text = text.replace(/(https?:\/\/[^/\s]+)\/(reset|recover|verify)\/[^/?#\s]+/gi, '$1/$2/<redacted>');
  return text;
};
let browserRedactorPromise = null;
function loadBrowserRedactor() {
  if (!browserRedactorPromise) {
    browserRedactorPromise = import('../lib/browser/index.mjs').then((mod) => {
      if (typeof mod.redactBrowserUrl === 'function') redactBrowserUrl = mod.redactBrowserUrl;
    }).catch(() => {});
  }
  return browserRedactorPromise;
}
const REDACT_BROWSER_URL = (value) => redactBrowserUrl(value);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new HttpError(status, code, message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function redactText(value) {
  let text = String(value ?? '');
  text = text.replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, (url) => REDACT_BROWSER_URL(url));
  text = text.replace(URL_SECRET_RE, '$1<redacted>');
  text = text.replace(TEXT_SECRET_RE, '$1<redacted>');
  text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1<redacted>@');
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1<redacted>');
  return text;
}

function sanitizeValue(value, key = '') {
  if (value == null) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'function' || typeof value === 'undefined') return undefined;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    if (/cookie|origins?|sessionstorage/i.test(key)) return value.length;
    return value.map((item) => sanitizeValue(item, key));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(childKey)) {
        if (childValue == null || typeof childValue === 'number' || typeof childValue === 'boolean') out[childKey] = childValue;
        else if (Array.isArray(childValue)) out[childKey] = childValue.length;
        else if (typeof childValue === 'object') out[childKey] = '<redacted>';
        else if (/^(value|text|input)$/i.test(childKey) || /form/i.test(childKey)) continue;
        else out[childKey] = '<redacted>';
      } else if (/^(origins|sessionStorageOrigins)$/i.test(childKey) && Array.isArray(childValue)) {
        out[childKey] = childValue.length;
      } else {
        const safe = sanitizeValue(childValue, childKey);
        if (safe !== undefined) out[childKey] = safe;
      }
    }
    return out;
  }
  return value;
}

function sanitizeStep(step) {
  const safe = sanitizeValue(step);
  if (safe && ['type', 'extract'].includes(String(step?.action)) && safe.errorMessage) {
    safe.errorMessage = 'browser action failed';
  }
  return safe;
}

function sanitizeSteps(steps) {
  return Array.isArray(steps) ? steps.map(sanitizeStep) : [];
}

function taskSteps(task) {
  return Array.isArray(task?.steps) ? task.steps : [];
}

function taskHasRedactedSecrets(task) {
  return taskSteps(task).some((step) => step?.action === 'type' && step?.params?.text === REDACTED_TEXT);
}

function taskHasRedactedUrls(task) {
  return taskSteps(task).some((step) => step?.action === 'navigate' && typeof step?.params?.url === 'string' && step.params.url.includes('<redacted>'));
}

function taskSecretValues(task) {
  const values = [];
  for (const step of taskSteps(task)) {
    if (step?.action !== 'type') continue;
    const text = step.params?.text;
    if (isSecretReference(text)) {
      const value = process.env[text.env];
      if (typeof value === 'string' && value.length > 0) values.push(value);
    } else if (typeof text === 'string' && text.length > 0 && text !== REDACTED_TEXT) {
      values.push(text);
    }
  }
  return [...new Set(values)];
}

function redactKnownSecrets(value, secrets) {
  if (!secrets.length) return value;
  if (typeof value === 'string') {
    let text = value;
    for (const secret of secrets) text = text.split(secret).join('<redacted>');
    return text;
  }
  if (Array.isArray(value)) return value.map((item) => redactKnownSecrets(item, secrets));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = redactKnownSecrets(child, secrets);
    return out;
  }
  return value;
}

function taskForDisk(task) {
  const copy = structuredClone(task);
  for (const step of taskSteps(copy)) {
    if (step?.action === 'type' && isPlainObject(step.params) && typeof step.params.text === 'string') {
      step.params.text = REDACTED_TEXT;
    }
    if (step?.action === 'navigate' && isPlainObject(step.params) && typeof step.params.url === 'string') {
      step.params.url = REDACT_BROWSER_URL(step.params.url);
    }
  }
  return copy;
}

function clearTaskSecrets(task) {
  for (const step of taskSteps(task)) {
    if (step?.action === 'type' && isPlainObject(step.params) && typeof step.params.text === 'string') {
      step.params.text = REDACTED_TEXT;
    }
  }
}

function assertRetryableTask(task) {
  if (taskHasRedactedSecrets(task) || taskHasRedactedUrls(task)) {
    fail(409, 'E_BOT_TASK', 'tasks containing cleared secrets or redacted URLs cannot be retried');
  }
}

function assertResumableTask(task, remainingSteps) {
  assertRetryableTask(task);
  if (remainingSteps.some((step) => ['click', 'type', 'select', 'press'].includes(step?.action))) {
    fail(409, 'E_BOT_TASK', 'remaining side-effect steps cannot be resumed safely');
  }
}

function normalizeTimestamp(now) {
  const value = typeof now === 'function' ? now() : now;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  const text = String(value ?? '');
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
}

function normalizeHost(value) {
  let host = String(value || '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end >= 0 ? host.slice(0, end + 1) : host;
  }
  return host.replace(/:\d+$/, '');
}

function makeAllowedHosts() {
  const hosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
  for (const item of String(process.env.CVS_ALLOWED_HOSTS || '').split(',')) {
    const host = normalizeHost(item);
    if (host) hosts.add(host);
  }
  return hosts;
}

function assertInside(root, target, code = 'E_BROWSER_PATH', message = 'path escapes allowed root') {
  const rel = path.relative(root, target);
  if (rel === '') return target;
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return target;
  // 词法判定越界：可能只是同一目录的别名（subst 盘符、junction）。
  // 真实层再判一次——两层都判定在外才拒绝（别名目录本来就在根目录内）。
  if (isPathAllowed(root, target)) return target;
  fail(400, code, message);
}

function assertRealInside(root, target, code = 'E_BROWSER_PATH') {
  assertInside(root, target, code);
  const realRoot = fs.realpathSync(root);
  let ancestor = target;
  const suffix = [];
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
  const realAncestor = fs.realpathSync(ancestor);
  const realTarget = path.join(realAncestor, ...suffix);
  assertInside(realRoot, realTarget, code);
  return realTarget;
}

function ensureSafeDirectory(root, dir, code = 'E_BROWSER_PATH') {
  assertInside(root, dir, code);
  const realRoot = fs.realpathSync(root);
  const rel = path.relative(root, dir);
  if (!rel) return realRoot;
  let current = realRoot;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    const next = path.join(current, part);
    let stat = null;
    try { stat = fs.lstatSync(next); }
    catch (error) {
      if (error?.code !== 'ENOENT') fail(400, code, 'unsafe directory component');
      try { fs.mkdirSync(next, { mode: 0o700 }); }
      catch (mkdirError) { fail(400, code, 'unsafe directory component'); }
      stat = fs.lstatSync(next);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail(400, code, 'unsafe directory component');
    const realNext = fs.realpathSync(next);
    assertInside(realRoot, realNext, code);
    current = realNext;
  }
  return current;
}

function ensureSafeParent(root, file, code = 'E_BROWSER_PATH') {
  assertInside(root, file, code);
  const safeDir = ensureSafeDirectory(root, path.dirname(file), code);
  const safeFile = path.join(safeDir, path.basename(file));
  if (fs.existsSync(safeFile)) {
    const stat = fs.lstatSync(safeFile);
    if (stat.isSymbolicLink() || !stat.isFile()) fail(400, code, 'unsafe journal path');
  }
  return safeFile;
}

function writeJson(root, file, value, mode = 0o600) {
  const safeFile = ensureSafeParent(root, file);
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const temp = path.join(path.dirname(safeFile), `.${path.basename(safeFile)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(temp, 'w', mode);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, safeFile);
    fs.chmodSync(safeFile, mode);
  } catch (error) {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* best effort */ } }
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

function appendJsonLine(root, file, value) {
  const safeFile = ensureSafeParent(root, file);
  const fd = fs.openSync(safeFile, 'a', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(value)}\n`); } finally { fs.closeSync(fd); }
  fs.chmodSync(safeFile, 0o600);
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readRecordFile(file) {
  try { return readJsonFile(file); }
  catch { fail(409, 'E_BOT_RUN', 'bot journal is corrupt'); }
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function validateProjectId(projectId) {
  if (!PROJECT_ID_RE.test(projectId) || projectId === '.' || projectId === '..') {
    fail(400, 'E_PROJECT_ID', 'invalid project id');
  }
  return projectId;
}

function resolveProjectId(root, value) {
  const projectId = value == null || value === '' ? getActiveProjectId(root) : String(value);
  return validateProjectId(projectId);
}

function projectRoot(root, projectId) {
  return projectId === 'default' ? root : assertInside(root, path.join(root, 'projects', projectId), 'E_PROJECT_ID');
}

function runDirectory(root, projectId) {
  return assertInside(root, path.join(root, '.cvs', 'bot', 'runs', validateProjectId(projectId)), 'E_PROJECT_ID');
}

function journalFile(root, projectId, runId) {
  if (!RUN_ID_RE.test(runId)) fail(404, 'E_BOT_RUN', 'bot run not found');
  return path.join(runDirectory(root, projectId), `${runId}.json`);
}

function taskFile(root, projectId, runId) {
  return path.join(runDirectory(root, projectId), `${runId}.task.json`);
}

function resultFile(root, projectId, runId) {
  return path.join(runDirectory(root, projectId), `${runId}.result.json`);
}

function eventsFile(root, projectId, runId) {
  return path.join(runDirectory(root, projectId), `${runId}.events.jsonl`);
}

function optionsFile(root, projectId, runId) {
  return path.join(runDirectory(root, projectId), `${runId}.options.json`);
}

function publicRecord(record) {
  return sanitizeValue({
    runId: record.runId,
    projectId: record.projectId,
    taskName: record.taskName,
    profileName: record.profileName,
    status: record.status,
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    attempt: record.attempt,
    retryOf: record.retryOf,
    taskPath: record.taskPath,
    resultPath: record.resultPath,
    historyPath: record.historyPath,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    steps: sanitizeSteps(record.steps),
  });
}

function makeRecord({ runId, projectId, task, createdAt, attempt = 1, retryOf = null, root }) {
  return {
    runId,
    projectId,
    taskName: String(task.name || 'bot-run'),
    profileName: String(task.profileName || 'default'),
    status: 'queued',
    createdAt,
    startedAt: null,
    finishedAt: null,
    attempt,
    retryOf,
    taskPath: toPosix(path.relative(root, taskFile(root, projectId, runId))),
    resultPath: toPosix(path.relative(root, resultFile(root, projectId, runId))),
    historyPath: null,
    errorCode: null,
    errorMessage: null,
    steps: [],
  };
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function cleanupStaleProfileLocks(root, profileNames) {
  for (const profileName of new Set(profileNames)) {
    if (!PROFILE_NAME_RE.test(String(profileName || ''))) continue;
    const profileDir = path.join(root, '.cvs', 'browser', 'profiles', profileName);
    const lockDir = path.join(profileDir, 'lock');
    if (!fs.existsSync(lockDir)) continue;
    let owner = null;
    try { owner = readJsonFile(path.join(lockDir, 'owner.json')); } catch { owner = null; }
    if (owner && processIsAlive(owner.pid)) continue;
    try {
      fs.rmSync(lockDir, { recursive: true, force: true });
      fs.rmSync(path.join(profileDir, 'session.json'), { force: true });
      fs.rmSync(path.join(profileDir, 'control'), { recursive: true, force: true });
    } catch { /* S1 will also reclaim an invalid stale lock on next open. */ }
  }
}

function recoverJournals(root, now) {
  const runsRoot = path.join(root, '.cvs', 'bot', 'runs');
  if (!fs.existsSync(runsRoot)) return;
  const finishedAt = normalizeTimestamp(now);
  const interruptedProfiles = [];
  for (const projectEntry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
    if (!projectEntry.isDirectory() || !PROJECT_ID_RE.test(projectEntry.name)) continue;
    const projectId = projectEntry.name;
    const dir = path.join(runsRoot, projectId);
    for (const fileEntry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!fileEntry.isFile()) continue;
      const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.json$/.exec(fileEntry.name);
      if (!match) continue;
      const file = path.join(dir, fileEntry.name);
      let record;
      try { record = readJsonFile(file); } catch { continue; }
      if (!record || !['queued', 'running'].includes(record.status)) continue;
      record.status = 'failed';
      record.finishedAt = finishedAt;
      record.errorCode = 'E_BOT_RUN';
      record.errorMessage = 'bot run interrupted by server restart';
      interruptedProfiles.push(record.profileName);
      writeJson(root, file, record);
    }
  }
  cleanupStaleProfileLocks(root, interruptedProfiles);
}

function findRecord(root, runId, projectId = null) {
  if (!RUN_ID_RE.test(runId)) fail(404, 'E_BOT_RUN', 'bot run not found');
  const runsRoot = path.join(root, '.cvs', 'bot', 'runs');
  const projectIds = projectId ? [validateProjectId(projectId)] : (fs.existsSync(runsRoot)
    ? fs.readdirSync(runsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory() && PROJECT_ID_RE.test(entry.name)).map((entry) => entry.name)
    : []);
  for (const id of projectIds) {
    const file = journalFile(root, id, runId);
    if (!fs.existsSync(file)) continue;
    const record = readRecordFile(file);
    if (record?.runId === runId) return { record, file, projectId: id };
  }
  fail(404, 'E_BOT_RUN', 'bot run not found');
}

function listRecords(root, projectId, limit = 100) {
  const dir = runDirectory(root, projectId);
  if (!fs.existsSync(dir)) return [];
  const records = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.json$/.exec(entry.name);
    if (!match) continue;
    try {
      const record = readJsonFile(path.join(dir, entry.name));
      if (record?.runId === match[1]) records.push(record);
    } catch { /* A corrupt unrelated journal must not hide valid runs. */ }
  }
  records.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || String(b.runId).localeCompare(String(a.runId)));
  return records.slice(0, limit);
}

function parseLimit(value, fallback, max) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) fail(400, 'E_QUERY', 'invalid pagination value');
  return Math.min(parsed, max);
}

function sendJson(res, status, body) {
  const text = JSON.stringify(sanitizeValue(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

async function readJson(req) {
  const contentType = String(req.headers['content-type'] || '');
  if (contentType && !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    fail(415, 'E_CONTENT_TYPE', 'content type must be application/json');
  }
  const length = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) fail(413, 'E_BODY_TOO_LARGE', 'request body too large');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) fail(413, 'E_BODY_TOO_LARGE', 'request body too large');
    chunks.push(chunk);
  }
  if (!bytes) return {};
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { fail(400, 'E_JSON', 'invalid JSON body'); }
  if (!isPlainObject(value)) fail(400, 'E_JSON', 'JSON body must be an object');
  return value;
}

function browserError(error) {
  if (error instanceof HttpError) return error;
  const code = String(error?.code || 'E_BROWSER_ACTION');
  if (code === 'ERR_MODULE_NOT_FOUND') return new HttpError(500, 'E_BROWSER_SESSION', 'browser module unavailable');
  if (/ACTIVE|IN_USE/i.test(code)) return new HttpError(409, code, 'browser profile is active');
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500) {
    return new HttpError(error.status, code, redactText(error.message || 'browser request failed'));
  }
  return new HttpError(500, code, 'browser operation failed');
}

/**
 * Create the S4 HTTP handler. The returned object can be mounted with
 * http.createServer(api.handle) or called by an existing same-origin server.
 */
export function createBotApiHandler(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  fs.mkdirSync(root, { recursive: true });
  void loadBrowserRedactor();
  const now = options.now || (() => new Date().toISOString());
  const allowedHosts = makeAllowedHosts();
  const active = new Map();
  const activePromises = new Map();
  const activeProfiles = new Map();
  const secretValues = new Map();
  const sessions = new Map();
  const sessionMeta = new Map();
  const locks = new Map();
  let botModulePromise = null;
  let browserModulePromise = null;
  let closing = false;

  async function getBotModule() {
    if (!botModulePromise) {
      botModulePromise = import('../lib/browser/bot.mjs').catch((error) => {
        botModulePromise = null;
        throw error;
      });
    }
    return botModulePromise;
  }

  async function getBrowserModule() {
    if (options.browser) return options.browser;
    if (!browserModulePromise) {
      browserModulePromise = import('../lib/browser/index.mjs').catch((error) => {
        browserModulePromise = null;
        throw error;
      });
    }
    return browserModulePromise;
  }

  const validateTask = options.validateTask || (async (input) => {
    const mod = await getBotModule();
    return mod.validateBrowserTask(input);
  });
  const runner = options.runner || (async (input) => {
    const mod = await getBotModule();
    return mod.runBrowserBot(input);
  });

  function lockRun(runId, fn) {
    const previous = locks.get(runId) || Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    locks.set(runId, next);
    next.finally(() => {
      if (locks.get(runId) === next) locks.delete(runId);
    }).catch(() => {});
    return next;
  }

  async function browserCall(name, args) {
    let mod;
    try { mod = await getBrowserModule(); }
    catch (error) { throw browserError(error); }
    if (typeof mod[name] !== 'function') fail(501, 'E_BROWSER_ACTION', `browser operation ${name} is unavailable`);
    try { return await mod[name](args); }
    catch (error) { throw browserError(error); }
  }

  function recordEvent(record, event) {
    return lockRun(record.runId, async () => {
      const safe = redactKnownSecrets(
        sanitizeValue({ ...(event || {}), runId: record.runId }),
        secretValues.get(record.runId) || [],
      );
      const file = journalFile(root, record.projectId, record.runId);
      const current = readJsonFile(file);
      if (safe.stepId) {
        const steps = Array.isArray(current.steps) ? current.steps : [];
        let step = steps.find((item) => item.id === safe.stepId);
        if (!step) {
          step = {
            id: safe.stepId,
            action: safe.action || null,
            status: 'running',
            attempts: 0,
            startedAt: null,
            finishedAt: null,
            durationMs: 0,
            output: null,
            errorCode: null,
            errorMessage: null,
          };
          steps.push(step);
        }
        if (safe.action) step.action = safe.action;
        if (safe.status) {
          step.status = safe.status;
          if (safe.status === 'running') {
            if (Number.isInteger(safe.attempt) && safe.attempt >= 1) step.attempts = safe.attempt;
            else step.attempts = Number(step.attempts || 0) + 1;
            step.startedAt ||= normalizeTimestamp(now);
          }
          if (['done', 'failed', 'cancelled', 'skipped'].includes(safe.status)) step.finishedAt = normalizeTimestamp(now);
        }
        if (safe.output !== undefined) step.output = safe.output;
        if (safe.errorCode !== undefined) step.errorCode = safe.errorCode;
        current.steps = sanitizeSteps(steps);
      }
      writeJson(root, file, current);
      appendJsonLine(root, eventsFile(root, record.projectId, record.runId), safe);
    });
  }

  function acquireProfile(task, runId) {
    if (task?.apply !== true) return;
    const profileName = String(task.profileName || 'default');
    if (activeProfiles.has(profileName)) fail(409, 'E_BROWSER_PROFILE_ACTIVE', 'browser profile is already active');
    activeProfiles.set(profileName, runId);
  }

  function releaseProfile(task, runId) {
    if (task?.apply !== true) return;
    const profileName = String(task.profileName || 'default');
    if (activeProfiles.get(profileName) === runId) activeProfiles.delete(profileName);
  }

  function startRun(record, task, runOptions, priorSteps = []) {
    const promise = executeRun(record, task, runOptions, priorSteps);
    activePromises.set(record.runId, promise);
    promise.finally(() => {
      if (activePromises.get(record.runId) === promise) activePromises.delete(record.runId);
    }).catch(() => {});
    return promise;
  }

  function waitBounded(promise, timeoutMs) {
    if (!promise) return Promise.resolve();
    return Promise.race([
      promise,
      new Promise((resolve) => setTimeout(resolve, timeoutMs).unref?.()),
    ]);
  }

  async function executeRun(record, task, runOptions, priorSteps = []) {
    if (closing) return;
    const controller = new AbortController();
    active.set(record.runId, controller);
    const secrets = taskSecretValues(task);
    secretValues.set(record.runId, secrets);
    let eventError = null;
    let eventChain = Promise.resolve();
    try {
      const started = await lockRun(record.runId, async () => {
        const file = journalFile(root, record.projectId, record.runId);
        const current = readJsonFile(file);
        if (current.status !== 'queued') return false;
        current.status = 'running';
        current.startedAt = normalizeTimestamp(now);
        writeJson(root, file, current);
        return true;
      });
      if (!started || controller.signal.aborted) return;
      let result;
      try {
        result = await runner({
          root,
          task,
          executablePath: runOptions.executablePath ?? null,
          endpoint: runOptions.endpoint ?? null,
          allowPrivateNetwork: runOptions.allowPrivateNetwork === true,
          signal: controller.signal,
          onEvent: (event) => {
            eventChain = eventChain
              .then(() => recordEvent(record, event))
              .catch((error) => { eventError ||= error; });
          },
        });
      } catch (error) {
        result = {
          ok: false,
          status: controller.signal.aborted ? 'cancelled' : 'failed',
          steps: [],
          errorCode: error?.code || 'E_BOT_RUN',
          errorMessage: error?.message || 'bot run failed',
        };
      }
      await eventChain;
      if (eventError) {
        result = {
          ...(result || {}),
          ok: false,
          status: 'failed',
          errorCode: 'E_BOT_RUN',
          errorMessage: 'failed to persist bot event',
        };
      }
      const cancelled = controller.signal.aborted || result?.status === 'cancelled';
      const done = !cancelled && result?.status === 'done' && result?.ok !== false;
      const finalStatus = cancelled ? 'cancelled' : done ? 'done' : 'failed';
      const steps = redactKnownSecrets([...sanitizeSteps(priorSteps), ...sanitizeSteps(result?.steps)], secrets);
      const resultView = redactKnownSecrets(sanitizeValue({ ...(result || {}), runId: record.runId, steps }), secrets);
      const resultPath = resultFile(root, record.projectId, record.runId);
      let journalError = null;
      try { writeJson(root, resultPath, resultView); }
      catch (error) { journalError = error; }
      await lockRun(record.runId, async () => {
        const file = journalFile(root, record.projectId, record.runId);
        const current = readJsonFile(file);
        if (current.status === 'failed' && current.errorMessage === SHUTDOWN_MESSAGE) return;
        if (current.status === 'cancelled') {
          current.steps = steps;
          current.historyPath = result?.historyPath || current.historyPath || null;
          writeJson(root, file, current);
          return;
        }
        current.status = journalError ? 'failed' : finalStatus;
        current.startedAt = result?.startedAt || current.startedAt;
        current.finishedAt = result?.finishedAt || normalizeTimestamp(now);
        current.steps = steps;
        current.historyPath = result?.historyPath || null;
        if (current.status === 'done') {
          current.errorCode = null;
          current.errorMessage = null;
        } else if (current.status === 'cancelled') {
          current.errorCode = 'E_BROWSER_CANCELLED';
          current.errorMessage = 'bot run cancelled';
        } else if (journalError) {
          current.errorCode = 'E_BOT_RUN';
          current.errorMessage = 'failed to persist bot result';
        } else {
          const failedStep = steps.find((step) => step.status === 'failed');
          current.errorCode = result?.errorCode || failedStep?.errorCode || 'E_BOT_RUN';
          current.errorMessage = redactText(redactKnownSecrets(result?.errorMessage || failedStep?.errorMessage || 'bot run failed', secrets));
        }
        writeJson(root, file, current);
      });
    } catch (error) {
      try {
        await lockRun(record.runId, async () => {
          const file = journalFile(root, record.projectId, record.runId);
          const current = readJsonFile(file);
          if (current.status === 'cancelled' || (current.status === 'failed' && current.errorMessage === SHUTDOWN_MESSAGE)) return;
          current.status = 'failed';
          current.finishedAt = normalizeTimestamp(now);
          current.errorCode = 'E_BOT_RUN';
          current.errorMessage = 'failed to persist bot journal';
          writeJson(root, file, current);
        });
      } catch { /* The original journal failure is already terminal. */ }
    } finally {
      clearTaskSecrets(task);
      secretValues.delete(record.runId);
      releaseProfile(task, record.runId);
      active.delete(record.runId);
    }
  }

  async function loadTask(rootValue, projectId, rawTask) {
    let value;
    if (typeof rawTask === 'string') {
      if (!rawTask.trim()) fail(400, 'E_BOT_TASK', 'task path is empty');
      const base = projectRoot(rootValue, projectId);
      const candidates = path.isAbsolute(rawTask)
        ? [rawTask]
        : [path.resolve(base, rawTask), path.resolve(rootValue, rawTask)];
      let selected = null;
      for (const candidate of candidates) {
        assertInside(rootValue, candidate, 'E_BROWSER_PATH', 'task path escapes root');
        if (projectId !== 'default') assertInside(base, candidate, 'E_BROWSER_PATH', 'task path escapes project');
        if (fs.existsSync(candidate)) { selected = candidate; break; }
      }
      if (!selected) fail(400, 'E_BROWSER_PATH', 'task path escapes root or does not exist');
      assertRealInside(rootValue, selected, 'E_BROWSER_PATH');
      if (projectId !== 'default') assertRealInside(base, selected, 'E_BROWSER_PATH');
      const stat = fs.statSync(selected);
      if (!stat.isFile() || stat.size > MAX_BODY_BYTES) fail(400, 'E_BOT_TASK', 'invalid task file');
      try { value = readJsonFile(selected); }
      catch { fail(400, 'E_BOT_TASK', 'task file is not valid JSON'); }
    } else if (isPlainObject(rawTask)) {
      value = structuredClone(rawTask);
    } else {
      fail(400, 'E_BOT_TASK', 'task must be an object or JSON file path');
    }
    return value;
  }

  async function normalizeRunOptions(body) {
    if (Object.hasOwn(body, 'executablePath')) {
      fail(400, 'E_BROWSER_OPTIONS', 'executablePath must be configured by the server, not the HTTP client');
    }
    const executablePath = options.executablePath ?? process.env.CVS_BROWSER_EXECUTABLE_PATH ?? null;
    let endpoint = body.endpoint ?? null;
    if (endpoint != null && typeof endpoint !== 'string') fail(400, 'E_BROWSER_OPTIONS', 'endpoint must be a string');
    if (endpoint) {
      let parsed;
      try { parsed = new URL(endpoint); }
      catch { fail(400, 'E_BROWSER_URL', 'invalid browser endpoint'); }
      if (!['ws:', 'wss:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]', '::1'].includes(normalizeHost(parsed.host))) {
        fail(400, 'E_BROWSER_URL', 'browser endpoint must be a loopback websocket URL');
      }
      try {
        const mod = await getBrowserModule();
        if (typeof mod.validateBrowserEndpoint === 'function') {
          const validation = await mod.validateBrowserEndpoint(endpoint);
          if (validation?.ok === false) fail(400, 'E_BROWSER_URL', 'browser endpoint rejected');
        }
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw browserError(error);
      }
      endpoint = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    }
    const allowPrivateNetwork = body.allowPrivateNetwork === true;
    return { executablePath, endpoint, allowPrivateNetwork };
  }

  async function validateOrFail(task) {
    let validation;
    try { validation = await validateTask(task); }
    catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND') fail(500, 'E_BOT_RUN', 'bot module unavailable');
      throw error;
    }
    if (!validation?.ok) {
      const detail = Array.isArray(validation?.errors)
        ? validation.errors.map((item) => `${item.path || 'task'}: ${item.message}`).join('; ')
        : 'invalid browser bot task';
      fail(400, 'E_BOT_TASK', redactText(detail));
    }
    return validation.value || task;
  }

  function assertTaskArtifactPaths(task, runId) {
    for (const step of taskSteps(task)) {
      if (step?.action !== 'screenshot' || !step.params?.outPath) continue;
      const outPath = step.params.outPath;
      if (typeof outPath !== 'string' || path.isAbsolute(outPath) || path.win32.isAbsolute(outPath)) {
        fail(400, 'E_BROWSER_PATH', 'screenshot outPath must be relative to the S2 run artifact directory');
      }
      const segments = outPath.replace(/\\/g, '/').split('/');
      if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
        fail(400, 'E_BROWSER_PATH', 'screenshot outPath escapes the S2 run artifact directory');
      }
    }
  }

  async function createRun(body, requireApply) {
    if (requireApply && body.apply !== true) fail(400, 'E_BROWSER_APPLY_REQUIRED', 'apply:true is required');
    const apply = body.apply === true;
    const projectId = resolveProjectId(root, body.projectId);
    const loaded = await loadTask(root, projectId, body.task);
    const runId = crypto.randomUUID();
    const task = await validateOrFail({ ...loaded, apply });
    assertTaskArtifactPaths(task, runId);
    const runOptions = await normalizeRunOptions(body);
    const record = makeRecord({ root, runId, projectId, task, createdAt: normalizeTimestamp(now) });
    acquireProfile(task, runId);
    try {
      writeJson(root, taskFile(root, projectId, runId), taskForDisk(task), 0o600);
      writeJson(root, optionsFile(root, projectId, runId), runOptions, 0o600);
      writeJson(root, journalFile(root, projectId, runId), record, 0o600);
      startRun(record, task, runOptions);
    } catch (error) {
      releaseProfile(task, runId);
      throw error;
    }
    return record;
  }

  async function cancelRun(runId) {
    const found = findRecord(root, runId);
    if (TERMINAL_STATUSES.has(found.record.status)) return found.record;
    active.get(runId)?.abort();
    await waitBounded(activePromises.get(runId), 2000);
    const current = await lockRun(runId, async () => {
      const file = journalFile(root, found.projectId, runId);
      const latest = readJsonFile(file);
      if (TERMINAL_STATUSES.has(latest.status)) return latest;
      latest.status = 'cancelled';
      latest.finishedAt = normalizeTimestamp(now);
      latest.errorCode = 'E_BROWSER_CANCELLED';
      latest.errorMessage = 'bot run cancelled';
      writeJson(root, file, latest);
      return latest;
    });
    if (current.status === 'cancelled' && current.errorCode === 'E_BROWSER_CANCELLED') {
      await recordEvent(current, { type: 'run', status: 'cancelled', errorCode: 'E_BROWSER_CANCELLED' });
    }
    return current;
  }

  function readRunInputs(record) {
    const taskPath = path.resolve(root, record.taskPath);
    assertRealInside(root, taskPath, 'E_BROWSER_PATH');
    if (!fs.existsSync(taskPath)) fail(409, 'E_BOT_TASK', 'bot task file is missing');
    const task = readJsonFile(taskPath);
    const optionPath = optionsFile(root, record.projectId, record.runId);
    const runOptions = fs.existsSync(optionPath) ? readJsonFile(optionPath) : {};
    return { task, runOptions };
  }

  async function retryRun(runId, body, requireApply) {
    if (requireApply && body.apply !== true) fail(400, 'E_BROWSER_APPLY_REQUIRED', 'apply:true is required');
    const found = findRecord(root, runId);
    if (!TERMINAL_STATUSES.has(found.record.status)) fail(409, 'E_BOT_RUN', 'bot run is still active');
    const inputs = readRunInputs(found.record);
    assertRetryableTask(inputs.task);
    const apply = requireApply ? true : body.apply === undefined ? inputs.task.apply === true : body.apply === true;
    const newRunId = crypto.randomUUID();
    const task = await validateOrFail({ ...inputs.task, apply });
    assertTaskArtifactPaths(task, newRunId);
    const record = makeRecord({
      root,
      runId: newRunId,
      projectId: found.projectId,
      task,
      createdAt: normalizeTimestamp(now),
      attempt: Number(found.record.attempt || 1) + 1,
      retryOf: found.record.runId,
    });
    acquireProfile(task, newRunId);
    try {
      writeJson(root, taskFile(root, found.projectId, newRunId), taskForDisk(task), 0o600);
      writeJson(root, optionsFile(root, found.projectId, newRunId), inputs.runOptions, 0o600);
      writeJson(root, journalFile(root, found.projectId, newRunId), record, 0o600);
      startRun(record, task, inputs.runOptions);
    } catch (error) {
      releaseProfile(task, newRunId);
      throw error;
    }
    return record;
  }

  async function resumeRun(runId, body) {
    if (body.apply !== true) fail(400, 'E_BROWSER_APPLY_REQUIRED', 'apply:true is required');
    const found = findRecord(root, runId);
    if (!['failed', 'cancelled'].includes(found.record.status)) fail(409, 'E_BOT_RUN', 'only failed or cancelled runs can resume');
    const inputs = readRunInputs(found.record);
    const previousSteps = sanitizeSteps(found.record.steps);
    let completedCount = 0;
    while (completedCount < previousSteps.length && previousSteps[completedCount].status === 'done') completedCount += 1;
    const completedSteps = previousSteps.slice(0, completedCount);
    const fullTask = { ...inputs.task, apply: true };
    const remainingSteps = taskSteps(fullTask).slice(completedCount);
    if (!remainingSteps.length) fail(409, 'E_BOT_RUN', 'bot run has no remaining steps to resume');
    assertResumableTask(inputs.task, remainingSteps);
    const resumeTask = await validateOrFail({ ...fullTask, steps: remainingSteps });
    assertTaskArtifactPaths(resumeTask, runId);
    acquireProfile(resumeTask, runId);
    try {
      writeJson(root, taskFile(root, found.projectId, runId), taskForDisk(fullTask), 0o600);
      writeJson(root, path.join(runDirectory(root, found.projectId), `${runId}.resume.task.json`), taskForDisk(resumeTask), 0o600);
      writeJson(root, optionsFile(root, found.projectId, runId), inputs.runOptions, 0o600);
      fs.rmSync(resultFile(root, found.projectId, runId), { force: true });
      const record = await lockRun(runId, async () => {
        const file = journalFile(root, found.projectId, runId);
        const current = readJsonFile(file);
        current.status = 'queued';
        current.startedAt = null;
        current.finishedAt = null;
        current.attempt = Number(current.attempt || 1) + 1;
        current.errorCode = null;
        current.errorMessage = null;
        current.historyPath = null;
        current.steps = completedSteps;
        writeJson(root, file, current);
        return current;
      });
      startRun(record, resumeTask, inputs.runOptions, completedSteps);
      return record;
    } catch (error) {
      releaseProfile(resumeTask, runId);
      throw error;
    }
  }

  function validateProfileName(value, fallback = null) {
    const profileName = value == null || value === '' ? fallback : String(value);
    if (!profileName || !PROFILE_NAME_RE.test(profileName)) fail(400, 'E_BROWSER_PROFILE', 'invalid browser profile name');
    return profileName;
  }

  function validateSessionId(value) {
    const sessionId = String(value || '');
    if (!SESSION_ID_RE.test(sessionId)) fail(404, 'E_BROWSER_SESSION', 'browser session not found');
    return sessionId;
  }

  function safeStatePath(value) {
    if (value == null || value === '') return value || null;
    if (typeof value !== 'string') fail(400, 'E_BROWSER_PATH', 'browser path must be a string');
    const absolute = path.isAbsolute(value) ? value : path.resolve(root, value);
    const allowed = path.join(root, '.cvs', 'browser');
    assertInside(allowed, absolute, 'E_BROWSER_PATH', 'browser state path escapes .cvs/browser');
    return assertRealInside(root, absolute, 'E_BROWSER_PATH');
  }

  function safeArtifactPath(value, scope) {
    if (typeof value !== 'string' || !value) fail(400, 'E_BROWSER_PATH', 'screenshot outPath is required');
    const absolute = path.isAbsolute(value) ? value : path.resolve(root, value);
    const allowed = path.join(root, '.cvs', 'browser', 'artifacts', scope);
    assertInside(allowed, absolute, 'E_BROWSER_PATH', 'screenshot outPath escapes browser artifact directory');
    return assertRealInside(root, absolute, 'E_BROWSER_PATH');
  }

  async function openSession(body, restore) {
    const profileName = validateProfileName(body.profileName, 'default');
    const headless = body.headless === undefined ? true : body.headless;
    if (typeof headless !== 'boolean') fail(400, 'E_BROWSER_SESSION', 'headless must be boolean');
    const storageStatePath = safeStatePath(body.storageStatePath ?? body.statePath);
    const allowPrivateNetwork = body.allowPrivateNetwork === true;
    const args = { root, profileName, headless, storageStatePath, statePath: storageStatePath, allowPrivateNetwork };
    const session = await browserCall(restore ? 'restoreBrowserSession' : 'openBrowserSession', args);
    if (session?.sessionId) {
      sessions.set(session.sessionId, session);
      sessionMeta.set(session.sessionId, { allowPrivateNetwork });
    }
    return { ok: true, session };
  }

  async function closeSession(sessionId) {
    sessionId = validateSessionId(sessionId);
    const result = await browserCall('closeBrowserSession', { root, sessionId });
    sessions.delete(sessionId);
    sessionMeta.delete(sessionId);
    return result?.ok ? result : { ok: true, ...result };
  }

  async function saveState(sessionId, body) {
    if (body.apply !== true) fail(400, 'E_BROWSER_APPLY_REQUIRED', 'apply:true is required');
    sessionId = validateSessionId(sessionId);
    const outPath = safeStatePath(body.outPath);
    const state = await browserCall('saveBrowserSession', { root, sessionId, outPath });
    return { ok: true, state };
  }

  function validateActions(actions, actionRunId) {
    if (!Array.isArray(actions) || actions.length === 0 || actions.length > 100) {
      fail(400, 'E_BROWSER_ACTION', 'actions must be a non-empty array with at most 100 items');
    }
    return actions.map((item) => {
      if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id || item.id.length > 128) {
        fail(400, 'E_BROWSER_ACTION', 'each action requires a non-empty id');
      }
      if (!ACTION_NAMES.has(item.action)) fail(400, 'E_BROWSER_ACTION', 'unsupported browser action');
      if (!isPlainObject(item.params)) fail(400, 'E_BROWSER_ACTION', 'action params must be an object');
      if (item.action === 'screenshot') item.params.outPath = safeArtifactPath(item.params.outPath, actionRunId);
      return item;
    });
  }

  async function runActions(sessionId, body) {
    if (body.apply !== true) fail(400, 'E_BROWSER_APPLY_REQUIRED', 'apply:true is required');
    sessionId = validateSessionId(sessionId);
    const timeoutMs = body.timeoutMs ?? 30000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) {
      fail(400, 'E_BROWSER_OPTIONS', 'timeoutMs must be an integer between 1 and 300000');
    }
    const retries = body.retries ?? 0;
    if (!Number.isInteger(retries) || retries < 0 || retries > 3) {
      fail(400, 'E_BROWSER_OPTIONS', 'retries must be an integer between 0 and 3');
    }
    const hasScreenshot = Array.isArray(body.actions) && body.actions.some((item) => item?.action === 'screenshot');
    if (hasScreenshot && !RUN_ID_RE.test(String(body.runId || ''))) {
      fail(400, 'E_BROWSER_PATH', 'screenshot actions require a valid runId');
    }
    const actionRunId = hasScreenshot ? String(body.runId) : crypto.randomUUID();
    const actions = validateActions(body.actions, actionRunId);
    let session = sessions.get(sessionId);
    const mod = await getBrowserModule();
    if (!session && typeof mod.getBrowserSession === 'function') session = await mod.getBrowserSession({ root, sessionId });
    if (!session?.adapter) fail(404, 'E_BROWSER_SESSION', 'browser session not found');
    const botMod = await getBotModule();
    if (typeof botMod.runBrowserActions !== 'function') fail(501, 'E_BROWSER_ACTION', 'browser action runtime is unavailable');
    const artifactBase = path.join(root, '.cvs', 'browser', 'artifacts', actionRunId);
    const runtimeActions = actions.map((item) => {
      const copy = { ...item, params: { ...item.params } };
      if (copy.action === 'screenshot') copy.params.outPath = toPosix(path.relative(artifactBase, copy.params.outPath));
      return copy;
    });
    const shouldAppendHistory = session.historyManaged === false && typeof mod.appendBrowserHistory === 'function';
    const appendHistory = async (entry) => {
      if (!shouldAppendHistory) return;
      try { await mod.appendBrowserHistory(entry); }
      catch { console.warn('[cvs-bot-api] browser history warning'); }
    };
    const result = await botMod.runBrowserActions({
      session,
      actions: runtimeActions,
      root,
      runId: actionRunId,
      taskName: 'browser-api-actions',
      retries,
      defaultTimeoutMs: timeoutMs,
      allowPrivateNetwork: sessionMeta.get(sessionId)?.allowPrivateNetwork === true,
      appendHistory,
    });
    const safeResult = sanitizeValue(result);
    if (!result.ok) {
      const failedStep = result.steps?.find((step) => step.status === 'failed');
      const error = new HttpError(502, result.errorCode || failedStep?.errorCode || 'E_BROWSER_ACTION', 'browser action failed');
      error.result = safeResult;
      throw error;
    }
    return {
      ok: true,
      sessionId,
      runId: actionRunId,
      profileName: session.profileName,
      results: safeResult.steps.map((step) => step.output),
      result: safeResult,
    };
  }

  function guardRequest(req) {
    const host = normalizeHost(req.headers.host);
    if (!host || !allowedHosts.has(host)) fail(403, 'E_HOST', 'host not allowed');
    const method = String(req.method || 'GET').toUpperCase();
    if (['GET', 'HEAD'].includes(method)) return;
    const origin = req.headers.origin;
    if (!origin) return;
    let same = false;
    try {
      const parsed = new URL(origin);
      same = parsed.protocol === 'http:' && parsed.host.toLowerCase() === String(req.headers.host).toLowerCase();
    } catch { same = false; }
    if (!same) fail(403, 'E_ORIGIN', 'cross-origin write denied');
  }

  async function route(req, res) {
    let url;
    let pathname;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = decodeURIComponent(url.pathname);
    } catch { fail(400, 'E_URL', 'malformed URL'); }
    const parts = pathname.split('/').filter(Boolean);
    const method = String(req.method || 'GET').toUpperCase();

    if (parts[0] !== 'api') fail(404, 'E_NOT_FOUND', 'not found');

    if (parts[1] === 'bot' && parts[2] === 'runs') {
      if (parts.length === 3) {
        if (method === 'GET') {
          const projectId = resolveProjectId(root, url.searchParams.get('projectId'));
          const limit = parseLimit(url.searchParams.get('limit'), 100, 1000);
          sendJson(res, 200, { ok: true, projectId, runs: listRecords(root, projectId, limit).map(publicRecord) });
          return;
        }
        if (method === 'POST') {
          const record = await createRun(await readJson(req), false);
          sendJson(res, 202, { ok: true, run: publicRecord(record) });
          return;
        }
        fail(405, 'E_METHOD', 'method not allowed');
      }
      const runId = parts[3];
      if (!RUN_ID_RE.test(runId)) fail(404, 'E_BOT_RUN', 'bot run not found');
      if (parts.length === 4 && method === 'GET') {
        const projectId = url.searchParams.get('projectId');
        const found = findRecord(root, runId, projectId || null);
        sendJson(res, 200, { ok: true, run: publicRecord(found.record) });
        return;
      }
      if (parts.length === 5 && parts[4] === 'cancel' && method === 'POST') {
        const record = await cancelRun(runId);
        sendJson(res, 200, { ok: true, run: publicRecord(record) });
        return;
      }
      if (parts.length === 5 && parts[4] === 'retry' && method === 'POST') {
        const record = await retryRun(runId, await readJson(req), false);
        sendJson(res, 202, { ok: true, run: publicRecord(record) });
        return;
      }
      if (parts.length === 5 && parts[4] === 'events' && method === 'GET') {
        const found = findRecord(root, runId, url.searchParams.get('projectId') || null);
        const file = eventsFile(root, found.projectId, runId);
        const events = [];
        if (fs.existsSync(file)) {
          for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try { events.push(sanitizeValue(JSON.parse(line))); } catch { /* Ignore a torn final line. */ }
          }
        }
        sendJson(res, 200, { ok: true, runId, events });
        return;
      }
      fail(405, 'E_METHOD', 'method not allowed');
    }

    if (parts[1] === 'browser' && parts[2] === 'bot' && parts[3] === 'runs') {
      if (parts.length === 4) {
        if (method === 'GET') {
          const projectId = resolveProjectId(root, url.searchParams.get('projectId'));
          const limit = parseLimit(url.searchParams.get('limit'), 100, 1000);
          sendJson(res, 200, { ok: true, projectId, runs: listRecords(root, projectId, limit).map(publicRecord) });
          return;
        }
        if (method === 'POST') {
          const record = await createRun(await readJson(req), true);
          sendJson(res, 202, { ok: true, run: publicRecord(record) });
          return;
        }
        fail(405, 'E_METHOD', 'method not allowed');
      }
      const runId = parts[4];
      if (!RUN_ID_RE.test(runId)) fail(404, 'E_BOT_RUN', 'bot run not found');
      if (parts.length === 5 && method === 'GET') {
        const found = findRecord(root, runId, url.searchParams.get('projectId') || null);
        sendJson(res, 200, { ok: true, run: publicRecord(found.record) });
        return;
      }
      if (parts.length === 5 && method === 'DELETE') {
        const record = await cancelRun(runId);
        sendJson(res, 200, { ok: true, run: publicRecord(record) });
        return;
      }
      if (parts.length === 6 && parts[5] === 'resume' && method === 'POST') {
        const record = await resumeRun(runId, await readJson(req));
        sendJson(res, 202, { ok: true, run: publicRecord(record) });
        return;
      }
      if (parts.length === 6 && parts[5] === 'retry' && method === 'POST') {
        const record = await retryRun(runId, await readJson(req), true);
        sendJson(res, 202, { ok: true, run: publicRecord(record) });
        return;
      }
      if (parts.length === 6 && parts[5] === 'cancel' && method === 'POST') {
        const record = await cancelRun(runId);
        sendJson(res, 200, { ok: true, run: publicRecord(record) });
        return;
      }
      if (parts.length === 6 && parts[5] === 'events' && method === 'GET') {
        const found = findRecord(root, runId, url.searchParams.get('projectId') || null);
        const file = eventsFile(root, found.projectId, runId);
        const events = [];
        if (fs.existsSync(file)) {
          for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try { events.push(sanitizeValue(JSON.parse(line))); } catch { /* Ignore a torn final line. */ }
          }
        }
        sendJson(res, 200, { ok: true, runId, events });
        return;
      }
      fail(405, 'E_METHOD', 'method not allowed');
    }

    if (parts[1] === 'browser' && parts[2] === 'profiles') {
      if (parts.length === 3 && method === 'GET') {
        sendJson(res, 200, await browserCall('listBrowserProfiles', { root }));
        return;
      }
      if (parts.length === 3 && method === 'POST') {
        const body = await readJson(req);
        const profileName = validateProfileName(body.profileName);
        const headless = body.headless === undefined ? true : body.headless;
        if (typeof headless !== 'boolean') fail(400, 'E_BROWSER_SESSION', 'headless must be boolean');
        const profile = await browserCall('createBrowserProfile', { root, profileName, headless });
        sendJson(res, 200, { ok: true, profile });
        return;
      }
      if (parts.length === 4 && method === 'DELETE') {
        const profileName = validateProfileName(parts[3]);
        const apply = url.searchParams.get('apply') === 'true';
        sendJson(res, 200, await browserCall('deleteBrowserProfile', { root, profileName, apply }));
        return;
      }
      fail(405, 'E_METHOD', 'method not allowed');
    }

    if (parts[1] === 'browser' && parts[2] === 'history' && parts.length === 3 && method === 'GET') {
      const profileName = validateProfileName(url.searchParams.get('profileName'), 'default');
      const limit = parseLimit(url.searchParams.get('limit'), 100, 1000);
      const offset = parseLimit(url.searchParams.get('offset'), 0, 1000000);
      sendJson(res, 200, await browserCall('readBrowserHistory', { root, profileName, limit, offset }));
      return;
    }

    if (parts[1] === 'browser' && parts[2] === 'sessions') {
      if (parts.length === 3 && method === 'POST') {
        sendJson(res, 200, await openSession(await readJson(req), false));
        return;
      }
      if (parts.length === 4 && method === 'DELETE') {
        sendJson(res, 200, await closeSession(parts[3]));
        return;
      }
      if (parts.length === 5 && parts[4] === 'actions' && method === 'POST') {
        sendJson(res, 200, await runActions(parts[3], await readJson(req)));
        return;
      }
      if (parts.length === 5 && parts[4] === 'state' && method === 'POST') {
        sendJson(res, 200, await saveState(parts[3], await readJson(req)));
        return;
      }
      fail(405, 'E_METHOD', 'method not allowed');
    }

    if (parts[1] === 'browser' && parts.length === 3 && method === 'POST') {
      if (parts[2] === 'open') {
        sendJson(res, 200, await openSession(await readJson(req), false));
        return;
      }
      if (parts[2] === 'restore') {
        sendJson(res, 200, await openSession(await readJson(req), true));
        return;
      }
      if (parts[2] === 'save-state') {
        const body = await readJson(req);
        sendJson(res, 200, await saveState(body.sessionId, body));
        return;
      }
      if (parts[2] === 'close') {
        const body = await readJson(req);
        sendJson(res, 200, await closeSession(body.sessionId));
        return;
      }
    }

    fail(404, 'E_NOT_FOUND', 'not found');
  }

  async function handle(req, res) {
    try {
      guardRequest(req);
      await route(req, res);
    } catch (error) {
      if (res.writableEnded) return;
      if (res.headersSent) { res.destroy(); return; }
      const known = error instanceof HttpError;
      const status = known ? error.status : 500;
      const code = known ? error.code : 'E_INTERNAL';
      const message = known ? redactText(error.message) : 'internal server error';
      sendJson(res, status, {
        ok: false,
        code,
        error: message,
        ...(error?.result ? { result: error.result } : {}),
      });
    }
  }

  async function close() {
    if (closing) return;
    closing = true;
    const ids = [...active.keys()];
    for (const id of ids) active.get(id)?.abort();
    await Promise.all(ids.map((id) => waitBounded(activePromises.get(id), 2000)));
    await Promise.all(ids.map((id) => lockRun(id, async () => {
      const found = findRecord(root, id);
      if (TERMINAL_STATUSES.has(found.record.status)) return;
      found.record.status = 'failed';
      found.record.finishedAt = normalizeTimestamp(now);
      found.record.errorCode = 'E_BOT_RUN';
      found.record.errorMessage = SHUTDOWN_MESSAGE;
      writeJson(root, found.file, found.record);
    })));
    const sessionIds = [...sessions.keys()];
    await Promise.allSettled(sessionIds.map((sessionId) => browserCall('closeBrowserSession', { root, sessionId })));
    sessions.clear();
    sessionMeta.clear();
    activeProfiles.clear();
  }

  recoverJournals(root, now);
  return { handle, close };
}

export const createBotApi = createBotApiHandler;
