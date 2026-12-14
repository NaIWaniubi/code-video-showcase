#!/usr/bin/env node
/** Observable CLI for named browser profiles, sessions, and metadata history. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  BrowserError,
  browserPaths,
  createBrowserProfile,
  deleteBrowserProfile,
  listBrowserProfiles,
  openBrowserSession,
  saveBrowserSession,
  closeBrowserSession,
  readBrowserSessionStatus,
  listBrowserSessions,
  readBrowserHistory,
  searchBrowserHistory,
  clearBrowserHistory,
} from '../lib/browser/index.mjs';
import { touchProfileLock, writePrivateJsonAtomic } from '../lib/browser/profile.mjs';
import { browserProfileCacheCommand } from '../lib/browser/profile-cache.mjs';

const VALUE_FLAGS = new Set([
  'root', 'name', 'profile', 'executable-path', 'endpoint', 'storage-state', 'state', 'out',
  'timeout-ms', 'limit', 'offset', 'retention', 'older-than-days', 'cache', 'stale-days',
]);
const BOOL_FLAGS = new Set(['headful', 'allow-private-network', 'yes', 'all', 'once', 'json', 'help', 'apply', 'gc']);

function parseArgs(argv) {
  const options = { root: process.cwd() };
  const positional = [];
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const [rawKey, inlineValue] = token.slice(2).split('=', 2);
    const key = rawKey;
    if (VALUE_FLAGS.has(key)) {
      const value = inlineValue ?? argv[++index];
      if (value == null) throw new BrowserError('E_BROWSER_ACTION', `Missing value for --${key}`);
      options[key] = value;
    } else if (BOOL_FLAGS.has(key)) {
      options[key] = inlineValue == null ? true : !['0', 'false', 'no'].includes(inlineValue.toLowerCase());
    } else {
      throw new BrowserError('E_BROWSER_ACTION', `Unknown option --${key}`);
    }
  }
  return { options, positional };
}

function integerOption(value, fallback, name) {
  if (value == null) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw new BrowserError('E_BROWSER_ACTION', `${name} must be an integer`, { value });
  return parsed;
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function usage() {
  return `Usage: cvs-browser <command> [options]

Commands:
  profile list
  profile create --name <slug> [--headful]
  profile remove --name <slug> [--yes]
  profile cache [--cache <dir> [--apply]]      # 查看/设置 Chrome user-data-dir 快盘缓存
  profile cache --gc [--stale-days N] [--apply] # 回收孤儿缓存桶（项目/Profile 已删或长期未用）
  session status [--profile <slug>]
  session open [--profile <slug>] [--headful] [--endpoint <ws://127.0.0.1:...>] [--once]
  session save-state [--profile <slug>] [--out <profile-relative-path>]
  session close [--profile <slug>]
  history list [--profile <slug>] [--limit N] [--offset N]
  history search [--profile <slug>] <query>
  history clear [--profile <slug>] (--all | --retention N | --older-than-days N) --yes

Global: --root <directory> (default: cwd)

Examples:
  # Create a named profile
  node bin/cvs-browser.mjs profile create --name team-01

  # Interactive headful login (foreground; Ctrl+C closes the session)
  node bin/cvs-browser.mjs session open --profile team-01 --headful

  # From a second terminal, save login state; reopening restores storage-state.json
  node bin/cvs-browser.mjs session save-state --profile team-01
  node bin/cvs-browser.mjs session open --profile team-01 --headful

  # Search metadata history and delete the profile when finished
  node bin/cvs-browser.mjs history search --profile team-01 example.com
  node bin/cvs-browser.mjs profile remove --name team-01 --yes`;
}

function controlPaths(root, profileName) {
  const paths = browserPaths(root, profileName);
  return { ...paths, controlDir: path.join(paths.profileDir, 'control') };
}

function activeSessionRecord(paths) {
  try {
    return JSON.parse(fs.readFileSync(path.join(paths.profileDir, 'session.json'), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new BrowserError('E_BROWSER_SESSION', 'Session status could not be read', { profileName: paths.profileName });
  }
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

async function runForegroundSession(session, options) {
  const paths = controlPaths(options.root, session.profileName);
  const controlDir = paths.controlDir;
  let closed = false;
  try {
    emit({ ok: true, event: 'open', session: {
      sessionId: session.sessionId,
      profileName: session.profileName,
      headless: session.headless,
      attached: session.attached,
      userDataDir: session.userDataDir,
      statePath: session.statePath,
      historyPath: session.historyPath,
    } });
    fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 });
    if (options.once) {
      let saved;
      try {
        saved = await saveBrowserSession({ root: options.root, sessionId: session.sessionId });
        emit({ ok: true, event: 'saved', saved });
      } finally {
        const result = await closeBrowserSession({ root: options.root, sessionId: session.sessionId });
        closed = true;
        emit({ ok: true, event: 'closed', closed: result });
      }
      return;
    }
    await new Promise((resolve, reject) => {
      let busy = false;
      let stopping = false;
      const stop = async () => {
        if (stopping) return;
        stopping = true;
        try {
          const result = await closeBrowserSession({ root: options.root, sessionId: session.sessionId });
          closed = true;
          emit({ ok: true, event: 'closed', closed: result });
          resolve();
        } catch (error) {
          reject(error);
        }
      };
      const timer = setInterval(async () => {
        if (busy || stopping) return;
        busy = true;
        try {
          touchProfileLock(paths.lockDir, session.sessionId);
          const closeRequest = path.join(controlDir, 'close.request');
          if (fs.existsSync(closeRequest)) {
            fs.rmSync(closeRequest, { force: true });
            await stop();
            return;
          }
          const saveRequest = path.join(controlDir, 'save.request');
          if (fs.existsSync(saveRequest)) {
            const request = JSON.parse(fs.readFileSync(saveRequest, 'utf8'));
            const saved = await saveBrowserSession({ root: options.root, sessionId: session.sessionId, outPath: request.outPath ?? null });
            writePrivateJsonAtomic(path.join(controlDir, 'save.result'), { ok: true, requestId: request.requestId ?? null, saved });
            fs.rmSync(saveRequest, { force: true });
          }
        } catch (error) {
          stopping = true;
          reject(error);
        } finally {
          busy = false;
          if (stopping) clearInterval(timer);
        }
      }, 100);
      const signalHandler = () => { void stop(); };
      process.once('SIGINT', signalHandler);
      process.once('SIGTERM', signalHandler);
    });
  } catch (error) {
    if (!closed) {
      try { await closeBrowserSession({ root: options.root, sessionId: session.sessionId }); } catch { /* preserve original error */ }
    }
    throw error;
  }
}

async function requestSessionSave(options) {
  const paths = controlPaths(options.root, options.profileName);
  const record = activeSessionRecord(paths);
  if (!record) throw new BrowserError('E_BROWSER_SESSION', 'No active browser session for profile', { profileName: options.profileName });
  fs.mkdirSync(paths.controlDir, { recursive: true, mode: 0o700 });
  const requestFile = path.join(paths.controlDir, 'save.request');
  const resultFile = path.join(paths.controlDir, 'save.result');
  fs.rmSync(resultFile, { force: true });
  fs.rmSync(requestFile, { force: true });
  const requestId = crypto.randomUUID();
  writePrivateJsonAtomic(requestFile, { requestId, outPath: options.out ?? null });
  const timeoutMs = integerOption(options['timeout-ms'], 30000, '--timeout-ms');
  const result = await waitFor(() => {
    if (!fs.existsSync(resultFile)) return null;
    const value = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    if (value.requestId !== requestId) return null;
    fs.rmSync(resultFile, { force: true });
    return value;
  }, timeoutMs);
  if (!result) {
    fs.rmSync(requestFile, { force: true });
    throw new BrowserError('E_BROWSER_TIMEOUT', 'Timed out waiting for browser session save-state');
  }
  return result;
}

async function requestSessionClose(options) {
  const paths = controlPaths(options.root, options.profileName);
  const record = activeSessionRecord(paths);
  if (!record) return { ok: true, profileName: options.profileName, closed: false, reason: 'not-open' };
  fs.mkdirSync(paths.controlDir, { recursive: true, mode: 0o700 });
  writePrivateJsonAtomic(path.join(paths.controlDir, 'close.request'), { requestedAt: new Date().toISOString() });
  const timeoutMs = integerOption(options['timeout-ms'], 30000, '--timeout-ms');
  const closed = await waitFor(() => !fs.existsSync(path.join(paths.profileDir, 'session.json')), timeoutMs);
  if (!closed) throw new BrowserError('E_BROWSER_TIMEOUT', 'Timed out waiting for browser session close');
  return { ok: true, profileName: options.profileName, closed: true };
}

async function main(argv) {
  const { options, positional } = parseArgs(argv);
  if (options.help || positional.length === 0) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const [command, subcommand, ...rest] = positional;
  const profileName = options.profile ?? options.name ?? 'default';
  if (command === 'profile') {
    if (subcommand === 'list') emit(await listBrowserProfiles({ root: options.root }));
    else if (subcommand === 'create') {
      if (!options.name) throw new BrowserError('E_BROWSER_ACTION', 'profile create requires --name');
      const profile = await createBrowserProfile({ root: options.root, profileName: options.name, headless: !options.headful });
      emit({ ok: true, profile });
    } else if (subcommand === 'remove') {
      if (!options.name) throw new BrowserError('E_BROWSER_ACTION', 'profile remove requires --name');
      emit(await deleteBrowserProfile({ root: options.root, profileName: options.name, apply: Boolean(options.yes) }));
    } else if (subcommand === 'cache') {
      emit(await browserProfileCacheCommand({
        root: options.root,
        cacheDir: options.cache,
        staleDays: options['stale-days'] ?? null,
        ...(options.apply ? { apply: true } : {}),
        ...(options.gc ? { gc: true } : {}),
      }));
    } else throw new BrowserError('E_BROWSER_ACTION', `Unknown profile command: ${subcommand ?? ''}`);
    return;
  }
  if (command === 'session') {
    if (subcommand === 'status') {
      if (options.profile || options.name) emit(await readBrowserSessionStatus({ root: options.root, profileName }));
      else emit(await listBrowserSessions({ root: options.root }));
    } else if (subcommand === 'open') {
      const session = await openBrowserSession({
        root: options.root,
        profileName,
        headless: !options.headful,
        executablePath: options['executable-path'] ?? null,
        endpoint: options.endpoint ?? null,
        storageStatePath: options['storage-state'] ?? options.state ?? null,
        allowPrivateNetwork: Boolean(options['allow-private-network']),
        timeoutMs: integerOption(options['timeout-ms'], 30000, '--timeout-ms'),
      });
      await runForegroundSession(session, { ...options, profileName });
    } else if (subcommand === 'save-state') {
      emit(await requestSessionSave({ ...options, profileName }));
    } else if (subcommand === 'close') {
      emit(await requestSessionClose({ ...options, profileName }));
    } else throw new BrowserError('E_BROWSER_ACTION', `Unknown session command: ${subcommand ?? ''}`);
    return;
  }
  if (command === 'history') {
    if (subcommand === 'list') {
      emit(await readBrowserHistory({
        root: options.root,
        profileName,
        limit: integerOption(options.limit, 100, '--limit'),
        offset: integerOption(options.offset, 0, '--offset'),
      }));
    } else if (subcommand === 'search') {
      const query = rest.join(' ').trim();
      if (!query) throw new BrowserError('E_BROWSER_ACTION', 'history search requires a query');
      emit(await searchBrowserHistory({
        root: options.root,
        profileName,
        query,
        limit: integerOption(options.limit, 100, '--limit'),
        offset: integerOption(options.offset, 0, '--offset'),
      }));
    } else if (subcommand === 'clear') {
      if (!options.yes) throw new BrowserError('E_BROWSER_APPLY_REQUIRED', 'history clear requires --yes');
      emit(await clearBrowserHistory({
        root: options.root,
        profileName,
        all: Boolean(options.all),
        retention: options.retention == null ? null : integerOption(options.retention, null, '--retention'),
        olderThanDays: options['older-than-days'] == null ? null : Number(options['older-than-days']),
      }));
    } else throw new BrowserError('E_BROWSER_ACTION', `Unknown history command: ${subcommand ?? ''}`);
    return;
  }
  throw new BrowserError('E_BROWSER_ACTION', `Unknown command: ${command}`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const normalized = error instanceof BrowserError ? error : new BrowserError('E_BROWSER_ACTION', error?.message ?? 'Browser command failed');
  process.stderr.write(`${JSON.stringify(normalized.toJSON())}\n`);
  process.exitCode = 1;
}
