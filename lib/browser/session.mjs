/** Browser session lifecycle, Playwright adapter, URL policy, and state persistence. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  BROWSER_STATE_VERSION,
  BrowserError,
  safeBrowserProfile,
  writePrivateJsonAtomic,
  readJsonIfExists,
  updateProfileMetadata,
  readLockOwner,
  touchProfileLock,
  secureBrowserProfileFiles,
  profileLockActive,
  browserUserDataDir,
  browserProfileCacheRoot,
  ensureBrowserUserDataDir,
} from './profile.mjs';
import { appendBrowserHistory } from './history.mjs';
import { createPinnedNetworkGuard, isPrivateNetworkAddress } from './network-guard.mjs';
import { resolveBrowserExecutable } from './executable.mjs';
import { validateLocatorSpec, validateFallbackLocators, describeLocator } from './locator.mjs';
import { createPlaywrightAdapter } from './adapters/playwright-adapter.mjs';
import { validateBrowserUrl } from './url-policy.mjs';

export { validateBrowserUrl };

const sessions = new Map();
const SESSION_FILE = 'session.json';
const CONTROL_DIR = 'control';

function nowIso() {
  return new Date().toISOString();
}

function canonicalSessionRoot(root) {
  const resolved = path.resolve(root == null ? process.cwd() : String(root));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function validateTimeout(timeoutMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300_000) {
    throw new BrowserError('E_BROWSER_TIMEOUT', 'timeoutMs must be an integer between 1 and 300000', { timeoutMs });
  }
  return timeoutMs;
}

function validateEndpoint(endpoint) {
  if (endpoint == null) return null;
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new BrowserError('E_BROWSER_URL', 'endpoint must be a loopback websocket URL');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = hostname === '127.0.0.1' || hostname === '::1' || hostname === 'localhost';
  if (parsed.protocol !== 'ws:' || !loopback || parsed.username || parsed.password) {
    throw new BrowserError('E_BROWSER_URL', 'endpoint must be a loopback ws:// URL', { endpoint });
  }
  return parsed.href;
}

function normalizeStorageState(input, profileName) {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new BrowserError('E_BROWSER_STATE', 'storage state must be an object');
  if (input.version !== BROWSER_STATE_VERSION) throw new BrowserError('E_BROWSER_STATE', 'Unsupported storage state version');
  if (input.profileName !== profileName) throw new BrowserError('E_BROWSER_STATE', 'Storage state profileName does not match');
  if (!Array.isArray(input.cookies) || !Array.isArray(input.origins) || !Array.isArray(input.sessionStorage ?? [])) {
    throw new BrowserError('E_BROWSER_STATE', 'Storage state cookies, origins, and sessionStorage must be arrays');
  }
  return {
    version: BROWSER_STATE_VERSION,
    profileName,
    savedAt: typeof input.savedAt === 'string' ? input.savedAt : null,
    cookies: input.cookies,
    origins: input.origins,
    sessionStorage: input.sessionStorage ?? [],
  };
}

function readStorageState(statePath, profileName) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new BrowserError('E_BROWSER_STATE', 'Storage state file is not valid JSON', { statePath });
  }
  return normalizeStorageState(raw, profileName);
}

function resolveProfileFile(realProfileDir, candidate, { createParent = false, root = null } = {}) {
  const absolute = path.resolve(root ?? process.cwd(), candidate);
  const parent = path.dirname(absolute);
  const relativeParent = path.relative(realProfileDir, parent);
  if (relativeParent.startsWith(`..${path.sep}`) || relativeParent === '..' || path.isAbsolute(relativeParent)) {
    throw new BrowserError('E_BROWSER_STATE', 'Storage state must remain inside the profile directory', { path: absolute });
  }
  let current = realProfileDir;
  for (const segment of relativeParent.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let stat = null;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (!stat) {
      if (!createParent) throw new BrowserError('E_BROWSER_STATE', 'Storage state parent directory does not exist', { path: current });
      fs.mkdirSync(current, { mode: 0o700 });
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink()) throw new BrowserError('E_BROWSER_STATE', 'Storage state path must not contain a symbolic link', { path: current });
    if (!stat.isDirectory()) throw new BrowserError('E_BROWSER_STATE', 'Storage state parent path is not a directory', { path: current });
    const realCurrent = fs.realpathSync(current);
    const realRelative = path.relative(realProfileDir, realCurrent);
    if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      throw new BrowserError('E_BROWSER_STATE', 'Storage state path escapes the profile directory', { path: realCurrent });
    }
  }
  if (fs.existsSync(absolute) && fs.lstatSync(absolute).isSymbolicLink()) {
    throw new BrowserError('E_BROWSER_STATE', 'Storage state file must not be a symbolic link', { path: absolute });
  }
  return path.join(fs.realpathSync(parent), path.basename(absolute));
}

function sessionFile(paths) {
  return path.join(paths.profileDir, SESSION_FILE);
}

function controlDir(paths) {
  return path.join(paths.profileDir, CONTROL_DIR);
}

function writeSessionRecord(paths, record) {
  writePrivateJsonAtomic(sessionFile(paths), record);
}

function removeSessionRecord(paths) {
  fs.rmSync(sessionFile(paths), { force: true });
  fs.rmSync(controlDir(paths), { recursive: true, force: true });
}

function acquireProfileLock(paths, owner) {
  fs.mkdirSync(paths.profileDir, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.mkdirSync(paths.lockDir);
      writePrivateJsonAtomic(path.join(paths.lockDir, 'owner.json'), owner);
      return;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const existing = readLockOwner(paths.lockDir);
      if (profileLockActive(paths.lockDir)) {
        throw new BrowserError('E_BROWSER_LOCK', 'Browser profile is already in use', { profileName: paths.profileName, sessionId: existing?.sessionId ?? null });
      }
      fs.rmSync(paths.lockDir, { recursive: true, force: true });
    }
  }
  throw new BrowserError('E_BROWSER_LOCK', 'Browser profile lock could not be acquired', { profileName: paths.profileName });
}

function releaseProfileLock(paths, sessionId, lockToken) {
  try {
    const owner = readLockOwner(paths.lockDir);
    if (!owner || (owner.sessionId === sessionId && owner.token === lockToken)) fs.rmSync(paths.lockDir, { recursive: true, force: true });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

// 域内错误码必须原样透出：断言失败（E_BROWSER_ASSERTION）与普通动作失败
// （E_BROWSER_ACTION）对 Agent 是两件事——前者说明「页面没有我预期的结果」，
// 需要改 selector/expected；后者说明浏览器动作本身出了问题。
// 之前这里把任何非 BrowserError 统一压成 E_BROWSER_ACTION，
// 于是 README/错误表承诺的 E_BROWSER_ASSERTION 在真实链路上根本到不了 Agent。
const PRESERVED_ADAPTER_CODES = new Set([
  'E_BROWSER_ASSERTION',
  'E_BROWSER_CANCELLED',
  'E_BROWSER_PATH',
  'E_BROWSER_STATE',
  'E_BROWSER_TIMEOUT',
]);

function adapterError(error, action) {
  if (error instanceof BrowserError) return error;
  const name = error?.name ?? '';
  if (name === 'TimeoutError') return new BrowserError('E_BROWSER_TIMEOUT', `Browser ${action} timed out`, { action });
  if (error?.code && PRESERVED_ADAPTER_CODES.has(error.code)) {
    // 断言失败只回显模式与原因，绝不回显页面实际值。
    const reason = typeof error.reason === 'string' ? error.reason : 'mismatch';
    const mode = typeof error.mode === 'string' ? error.mode : null;
    return new BrowserError(
      error.code,
      error.code === 'E_BROWSER_ASSERTION'
        ? `Browser assertion failed (${mode ? `${mode}: ` : ''}${reason})`
        : `Browser ${action} failed (${error.code})`,
      { action },
    );
  }
  if (/closed|target.*close|browser.*closed/i.test(error?.message ?? '')) {
    return new BrowserError('E_BROWSER_SESSION', 'Browser session is closed', { action });
  }
  return new BrowserError('E_BROWSER_ACTION', `Browser ${action} failed`, { action });
}

function requireSelector(selector, { optional = false } = {}) {
  if (optional && (selector === undefined || selector === null)) return null;
  const errors = [];
  const value = validateLocatorSpec(selector, errors, 'selector');
  if (errors.length) throw new BrowserError('E_BROWSER_ACTION', errors[0].message, { path: errors[0].path });
  return value;
}

function optionalFallbacks(value) {
  if (value === undefined) return [];
  const errors = [];
  const normalized = validateFallbackLocators(value, errors, 'fallbackSelectors');
  if (errors.length) throw new BrowserError('E_BROWSER_ACTION', errors[0].message, { path: errors[0].path });
  return normalized;
}

function abortSignalPromise(signal, rawAdapter) {
  let onAbort;
  const promise = new Promise((resolve, reject) => {
    onAbort = async () => {
      try {
        await rawAdapter.close();
      } catch {
        // Cancellation still wins even if the underlying close fails.
      }
      reject(new BrowserError('E_BROWSER_CANCELLED', 'Browser action was cancelled', { action: 'aborted' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) void onAbort();
  });
  promise.cleanup = () => signal.removeEventListener('abort', onAbort);
  return promise;
}

function historyTarget(action, args, result) {
  if (action === 'navigate') return args.url;
  if (['click', 'type', 'extract', 'assert', 'select', 'press'].includes(action)) return args.selector == null ? null : describeLocator(args.selector);
  if (action === 'wait') return (args.selector == null ? null : describeLocator(args.selector)) ?? args.urlPattern ?? null;
  if (action === 'screenshot') return result?.path ?? args.outPath ?? null;
  return null;
}

function wrapAdapter(rawAdapter, { root, paths, sessionId, allowPrivateNetwork, touch = () => {} }) {
  const record = (action, args, result, startedAt, error = null) => {
    try {
      appendBrowserHistory({
        root,
        profileName: paths.profileName,
        sessionId,
        action,
        target: historyTarget(action, args, result),
        status: action === 'navigate' && result?.status != null ? String(result.status) : error ? 'error' : 'ok',
        durationMs: Date.now() - startedAt,
        fromUrl: result?.fromUrl ?? null,
        toUrl: result?.url ?? (action === 'navigate' ? args.url : null),
        errorCode: error?.code ?? null,
        artifact: action === 'screenshot' && result?.path ? result.path : null,
      });
    } catch (historyError) {
      console.warn(`[cvs-browser] history warning: ${historyError?.code ?? 'E_BROWSER_HISTORY'}`);
    }
  };
  const invoke = async (action, args, fn) => {
    const startedAt = Date.now();
    let abortPromise = null;
    try {
      if (args.signal?.aborted) {
        await rawAdapter.close();
        throw new BrowserError('E_BROWSER_CANCELLED', 'Browser action was cancelled', { action: 'aborted' });
      }
      const operation = fn(args);
      if (args.signal) abortPromise = abortSignalPromise(args.signal, rawAdapter);
      const result = abortPromise ? await Promise.race([operation, abortPromise]) : await operation;
      record(action, args, result, startedAt);
      return result;
    } catch (error) {
      const normalized = adapterError(error, action);
      record(action, args, null, startedAt, normalized);
      throw normalized;
    } finally {
      abortPromise?.cleanup?.();
      try {
        touch();
      } catch (lockError) {
        console.warn('[cvs-browser] lock warning: E_BROWSER_LOCK');
      }
    }
  };
  return {
    async navigate(args = {}) {
      await validateBrowserUrl(args.url, { allowPrivateNetwork });
      return invoke('navigate', args, (input) => rawAdapter.navigate({
        url: input.url,
        timeoutMs: validateTimeout(input.timeoutMs ?? 30000),
        waitUntil: input.waitUntil ?? 'domcontentloaded',
      }));
    },
    async click(args = {}) {
      const selector = requireSelector(args.selector);
      const fallbackSelectors = optionalFallbacks(args.fallbackSelectors);
      return invoke('click', { ...args, selector, fallbackSelectors }, (input) => rawAdapter.click({
        selector: input.selector,
        fallbackSelectors: input.fallbackSelectors,
        timeoutMs: validateTimeout(input.timeoutMs ?? 30000),
        button: input.button ?? 'left',
        clickCount: input.clickCount ?? 1,
      }));
    },
    async type(args = {}) {
      const selector = requireSelector(args.selector);
      const fallbackSelectors = optionalFallbacks(args.fallbackSelectors);
      if (typeof args.text !== 'string') throw new BrowserError('E_BROWSER_ACTION', 'text must be a string');
      return invoke('type', { ...args, selector, fallbackSelectors }, (input) => rawAdapter.type({
        selector: input.selector,
        fallbackSelectors: input.fallbackSelectors,
        text: input.text,
        timeoutMs: validateTimeout(input.timeoutMs ?? 30000),
        clear: input.clear ?? true,
        delayMs: input.delayMs ?? 0,
      }));
    },
    async extract(args = {}) {
      const selector = requireSelector(args.selector, { optional: true });
      const fallbackSelectors = optionalFallbacks(args.fallbackSelectors);
      return invoke('extract', { ...args, selector, fallbackSelectors }, (input) => rawAdapter.extract({
        selector: input.selector ?? null,
        fallbackSelectors: input.fallbackSelectors,
        mode: input.mode ?? 'text',
        timeoutMs: validateTimeout(input.timeoutMs ?? 30000),
      }));
    },
    async screenshot(args = {}) {
      if (typeof args.outPath !== 'string' || !args.outPath) throw new BrowserError('E_BROWSER_ACTION', 'outPath is required');
      return invoke('screenshot', args, (input) => rawAdapter.screenshot({
        outPath: path.resolve(input.outPath),
        fullPage: input.fullPage ?? false,
        timeoutMs: validateTimeout(input.timeoutMs ?? 30000),
      }));
    },
    async wait(args = {}) {
      const selector = requireSelector(args.selector, { optional: true });
      const fallbackSelectors = optionalFallbacks(args.fallbackSelectors);
      return invoke('wait', { ...args, selector, fallbackSelectors }, (input) => rawAdapter.wait({
        selector: input.selector ?? null,
        fallbackSelectors: input.fallbackSelectors,
        state: input.state ?? 'visible',
        timeoutMs: validateTimeout(input.timeoutMs ?? 30000),
        urlPattern: input.urlPattern ?? null,
      }));
    },
    async assert(args = {}) {
      const selector = requireSelector(args.selector, { optional: true });
      const fallbackSelectors = optionalFallbacks(args.fallbackSelectors);
      return invoke('assert', { ...args, selector, fallbackSelectors }, (input) => {
        if (typeof rawAdapter.assert !== 'function') throw new BrowserError('E_BROWSER_ACTION', 'adapter does not support assert');
        return rawAdapter.assert({ ...input, timeoutMs: validateTimeout(input.timeoutMs ?? 30000) });
      });
    },
    async inspect(args = {}) {
      return invoke('inspect', args, (input) => {
        if (typeof rawAdapter.inspect !== 'function') throw new BrowserError('E_BROWSER_ACTION', 'adapter does not support inspect');
        return rawAdapter.inspect({ ...input, timeoutMs: validateTimeout(input.timeoutMs ?? 30000) });
      });
    },
    async select(args = {}) {
      const selector = requireSelector(args.selector);
      const fallbackSelectors = optionalFallbacks(args.fallbackSelectors);
      return invoke('select', { ...args, selector, fallbackSelectors }, (input) => {
        if (typeof rawAdapter.select !== 'function') throw new BrowserError('E_BROWSER_ACTION', 'adapter does not support select');
        return rawAdapter.select({ ...input, timeoutMs: validateTimeout(input.timeoutMs ?? 30000) });
      });
    },
    async press(args = {}) {
      const selector = requireSelector(args.selector, { optional: true });
      const fallbackSelectors = optionalFallbacks(args.fallbackSelectors);
      return invoke('press', { ...args, selector, fallbackSelectors }, (input) => {
        if (typeof rawAdapter.press !== 'function') throw new BrowserError('E_BROWSER_ACTION', 'adapter does not support press');
        return rawAdapter.press({ ...input, timeoutMs: validateTimeout(input.timeoutMs ?? 30000) });
      });
    },
    async back(args = {}) {
      return invoke('back', args, (input) => rawAdapter.back({ timeoutMs: validateTimeout(input.timeoutMs ?? 30000) }));
    },
    async forward(args = {}) {
      return invoke('forward', args, (input) => rawAdapter.forward({ timeoutMs: validateTimeout(input.timeoutMs ?? 30000) }));
    },
    async close() {
      try {
        await rawAdapter.close();
      } catch (error) {
        throw adapterError(error, 'close');
      }
    },
  };
}

function assertNineMethodAdapter(adapter) {
  const methods = ['navigate', 'click', 'type', 'extract', 'screenshot', 'wait', 'back', 'forward', 'close'];
  if (!adapter || methods.some((method) => typeof adapter[method] !== 'function')) {
    throw new BrowserError('E_BROWSER_ACTION', 'adapter must implement all nine browser methods');
  }
  return adapter;
}

async function instantiateAdapter(adapter, options) {
  if (adapter == null) return createPlaywrightAdapter(options);
  let produced;
  if (typeof adapter === 'function') produced = await adapter(options);
  else if (typeof adapter.open === 'function') produced = await adapter.open(options);
  else if (typeof adapter.navigate === 'function') produced = { adapter, saveState: adapter.saveState?.bind(adapter) };
  else if (adapter.chromium) return createPlaywrightAdapter({ ...options, chromium: adapter.chromium });
  else throw new BrowserError('E_BROWSER_ACTION', 'adapter must be a factory, an open() provider, or a nine-method adapter');
  if (produced?.adapter && typeof produced.adapter.navigate === 'function') {
    return { adapter: assertNineMethodAdapter(produced.adapter), saveState: typeof produced.saveState === 'function' ? produced.saveState.bind(produced) : null };
  }
  if (produced && typeof produced.navigate === 'function') {
    return { adapter: assertNineMethodAdapter(produced), saveState: typeof produced.saveState === 'function' ? produced.saveState.bind(produced) : null };
  }
  throw new BrowserError('E_BROWSER_ACTION', 'adapter factory must return an adapter with navigate()');
}

export async function openBrowserSession({
  root,
  profileName = 'default',
  headless = true,
  executablePath = null,
  endpoint = null,
  storageStatePath = null,
  allowPrivateNetwork = false,
  timeoutMs = 30000,
  adapter = null,
  profileCacheDir = null,
} = {}) {
  validateTimeout(timeoutMs);
  const safeEndpoint = validateEndpoint(endpoint);
  const { context, paths } = safeBrowserProfile(root, profileName, { create: true });
  if (!context) throw new BrowserError('E_BROWSER_PATH', 'Profile directory is unavailable');
  // Profile 身份（锁/状态/历史）留在项目里；Chrome 的 user-data-dir 可以搬到本地快盘。
  const userDataDir = browserUserDataDir(paths, { profileCacheDir });
  const cacheRoot = browserProfileCacheRoot(profileCacheDir);
  ensureBrowserUserDataDir(userDataDir, cacheRoot ? { cacheRoot, root: paths.root, profileName } : null);
  const statePath = storageStatePath == null ? paths.statePath : resolveProfileFile(context.realProfileDir, storageStatePath, { root: context.realRoot });
  if (storageStatePath != null && !fs.existsSync(statePath)) {
    throw new BrowserError('E_BROWSER_STATE', 'Storage state file does not exist', { statePath });
  }
  const storageState = readStorageState(statePath, profileName);
  const sessionId = crypto.randomUUID();
  const lockToken = crypto.randomUUID();
  const startedAt = nowIso();
  acquireProfileLock(paths, { sessionId, profileName, pid: process.pid, startedAt, heartbeatAt: startedAt, token: lockToken });
  try {
    secureBrowserProfileFiles(context.realProfileDir);
    updateProfileMetadata(paths, { lastOpenedAt: startedAt, headless: Boolean(headless) });
    writeSessionRecord(paths, { sessionId, profileName, pid: process.pid, startedAt, lastSeenAt: startedAt, status: 'open', headless: Boolean(headless), attached: Boolean(safeEndpoint) });
    const produced = await instantiateAdapter(adapter, {
      sessionId,
      profileName,
      headless: Boolean(headless),
      executablePath,
      endpoint: safeEndpoint,
      userDataDir,
      statePath,
      historyPath: paths.historyPath,
      storageState,
      allowPrivateNetwork: Boolean(allowPrivateNetwork),
      timeoutMs,
    });
    const wrapped = wrapAdapter(produced.adapter, {
      root: paths.root,
      paths,
      sessionId,
      allowPrivateNetwork: Boolean(allowPrivateNetwork),
      touch: () => touchProfileLock(paths.lockDir, sessionId),
    });
    const session = {
      sessionId,
      profileName,
      headless: Boolean(headless),
      attached: Boolean(safeEndpoint),
      userDataDir,
      statePath,
      historyPath: paths.historyPath,
      adapter: wrapped,
    };
    const entry = { session, root: paths.root, paths, saveState: produced.saveState, lockToken };
    entry.heartbeat = setInterval(() => touchProfileLock(paths.lockDir, sessionId), 30_000);
    entry.heartbeat.unref?.();
    sessions.set(sessionId, entry);
    return session;
  } catch (error) {
    releaseProfileLock(paths, sessionId, lockToken);
    removeSessionRecord(paths);
    throw error;
  }
}

export async function restoreBrowserSession({
  root,
  profileName = 'default',
  headless = true,
  executablePath = null,
  endpoint = null,
  statePath = null,
  allowPrivateNetwork = false,
  timeoutMs = 30000,
  adapter = null,
  profileCacheDir = null,
} = {}) {
  return openBrowserSession({
    root,
    profileName,
    headless,
    executablePath,
    endpoint,
    storageStatePath: statePath,
    allowPrivateNetwork,
    timeoutMs,
    adapter,
    profileCacheDir,
  });
}

export async function saveBrowserSession({ root, sessionId, outPath = null } = {}) {
  const entry = sessions.get(sessionId);
  if (!entry || entry.root !== canonicalSessionRoot(root)) {
    throw new BrowserError('E_BROWSER_SESSION', 'Browser session was not found in this process', { sessionId });
  }
  if (typeof entry.saveState !== 'function') throw new BrowserError('E_BROWSER_STATE', 'Injected adapter does not implement saveState()');
  touchProfileLock(entry.paths.lockDir, sessionId);
  let raw;
  try {
    raw = await entry.saveState();
  } catch (error) {
    throw adapterError(error, 'save-state');
  }
  if (raw?.version !== undefined) raw = { cookies: raw.cookies, origins: raw.origins, sessionStorage: raw.sessionStorage };
  const state = normalizeStorageState({ ...raw, version: BROWSER_STATE_VERSION, profileName: entry.session.profileName, savedAt: nowIso() }, entry.session.profileName);
  const destination = outPath == null ? entry.session.statePath : resolveProfileFile(entry.paths.profileDir, outPath, { createParent: true, root: entry.root });
  const savedAt = nowIso();
  state.savedAt = savedAt;
  writePrivateJsonAtomic(destination, state);
  const bytes = fs.readFileSync(destination);
  updateProfileMetadata(entry.paths, { lastSavedAt: savedAt });
  const record = readJsonIfExists(sessionFile(entry.paths));
  if (record) writeSessionRecord(entry.paths, { ...record, lastSeenAt: savedAt, lastSavedAt: savedAt, status: 'open' });
  try {
    appendBrowserHistory({
      root: entry.root,
      profileName: entry.session.profileName,
      sessionId,
      action: 'save-state',
      target: destination,
      artifact: destination,
    });
  } catch (historyError) {
    console.warn(`[cvs-browser] history warning: ${historyError?.code ?? 'E_BROWSER_HISTORY'}`);
  }
  return {
    ok: true,
    profileName: entry.session.profileName,
    sessionId,
    statePath: destination,
    savedAt,
    cookies: state.cookies.length,
    origins: state.origins.length,
    sessionStorageOrigins: state.sessionStorage.length,
    bytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

export async function closeBrowserSession({ root, sessionId } = {}) {
  const resolvedRoot = canonicalSessionRoot(root);
  const entry = sessions.get(sessionId);
  if (!entry || entry.root !== resolvedRoot) {
    throw new BrowserError('E_BROWSER_SESSION', 'Browser session was not found in this process', { sessionId });
  }
  let closeError = null;
  try {
    await entry.session.adapter.close();
  } catch (error) {
    closeError = adapterError(error, 'close');
  } finally {
    const closedAt = nowIso();
    if (entry.heartbeat) clearInterval(entry.heartbeat);
    try { secureBrowserProfileFiles(entry.paths.profileDir); } catch { /* cleanup must still release the lock */ }
    try {
      try {
        appendBrowserHistory({ root: entry.root, profileName: entry.session.profileName, sessionId, action: 'close', status: closeError ? 'error' : 'ok', errorCode: closeError?.code ?? null });
      } catch (historyError) {
        console.warn(`[cvs-browser] history warning: ${historyError?.code ?? 'E_BROWSER_HISTORY'}`);
      }
    } finally {
      releaseProfileLock(entry.paths, sessionId, entry.lockToken);
      removeSessionRecord(entry.paths);
      sessions.delete(sessionId);
    }
  }
  if (closeError) throw closeError;
  return { ok: true, sessionId, profileName: entry.session.profileName, closedAt: nowIso() };
}

export async function readBrowserSessionStatus({ root, profileName = 'default' } = {}) {
  const { context, paths } = safeBrowserProfile(root, profileName);
  if (!context) return { ok: true, profileName, active: false, session: null };
  const record = readJsonIfExists(sessionFile(paths));
  const active = Boolean(record && profileLockActive(paths.lockDir));
  return { ok: true, profileName, active, session: active ? record : null };
}

export async function listBrowserSessions({ root } = {}) {
  const { listBrowserProfiles } = await import('./profile.mjs');
  const listed = await listBrowserProfiles({ root });
  const sessions = [];
  for (const profile of listed.profiles) {
    const status = await readBrowserSessionStatus({ root, profileName: profile.profileName });
    if (status.active) sessions.push(status.session);
  }
  return { ok: true, sessions };
}
