import { spawn } from 'node:child_process';

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 750;
const DEFAULT_EXIT_WAIT_MS = 5000;

export class ProcessAbortedError extends Error {
  constructor(reason, result = {}) {
    const label = typeof reason === 'string' ? reason : reason?.signal || reason?.name || 'AbortSignal';
    super(`process aborted by ${label}`);
    this.name = 'AbortError';
    this.code = 'ABORT_ERR';
    this.cause = reason;
    this.result = result;
  }
}

export class ProcessTimeoutError extends Error {
  constructor(timeoutMs, result = {}) {
    super(`process timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
    this.code = 'ETIMEDOUT';
    this.timeoutMs = timeoutMs;
    this.result = result;
  }
}

/**
 * Forward console termination signals to an AbortSignal without exiting before
 * the caller has killed and awaited its child process tree.
 */
export function createSignalScope(signals = ['SIGINT', 'SIGTERM']) {
  const controller = new AbortController();
  let reason = null;
  const listeners = signals.map((signal) => {
    const listener = () => {
      if (controller.signal.aborted) return;
      reason = signal;
      controller.abort(signal);
    };
    process.on(signal, listener);
    return [signal, listener];
  });
  return {
    signal: controller.signal,
    get reason() { return reason; },
    dispose() {
      for (const [signal, listener] of listeners) process.off(signal, listener);
    },
  };
}

/** Shared wall-clock budget for multi-process operations such as TTS + mix. */
export function createDeadline(timeoutMs) {
  const deadline = timeoutMs == null ? null : Date.now() + Math.max(1, Number(timeoutMs) || 1);
  return {
    remaining() {
      return deadline == null ? null : Math.max(1, deadline - Date.now());
    },
    expired() {
      return deadline != null && Date.now() >= deadline;
    },
  };
}

function escapeCmdArgument(value) {
  let arg = String(value);
  arg = arg.replace(/(\\*)"/g, '$1$1\\"');
  arg = arg.replace(/(\\*)$/, '$1$1');
  arg = `"${arg}"`;
  return arg.replace(/([()\][%!^"`<>&|;, *?])/g, '^$1');
}

function normalizeSpawn(command, args, options) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(command))) {
    const line = [escapeCmdArgument(command), ...args.map(escapeCmdArgument)].join(' ');
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/v:off', '/c', `"${line}"`],
      options: { ...options, windowsVerbatimArguments: true },
    };
  }
  return { command, args, options };
}

function collectStream(stream, limit, state) {
  if (!stream) return;
  stream.on('data', (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    const available = Math.max(0, limit - buffer.length);
    if (available > 0) state.chunks.push(buffer.subarray(0, available));
    state.bytes += buffer.length;
    if (state.bytes > limit) state.truncated = true;
  });
}

function outputText(state, encoding) {
  const length = state.chunks.reduce((total, chunk) => total + chunk.length, 0);
  const buffer = Buffer.concat(state.chunks, length);
  return encoding === null || encoding === 'buffer' ? buffer : buffer.toString(encoding || 'utf8');
}

function taskkill(pid) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true,
      });
      child.once('error', () => finish(false));
      child.once('close', (code) => finish(code === 0));
    } catch {
      finish(false);
    }
  });
}

function signalTree(child, signal) {
  if (!child?.pid) return false;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, signal); return true; } catch { /* fall through */ }
  }
  try { child.kill(signal); return true; } catch { return false; }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function terminateTree(child, closed, { graceMs = DEFAULT_KILL_GRACE_MS, exitWaitMs = DEFAULT_EXIT_WAIT_MS } = {}) {
  if (!child?.pid) {
    await closed;
    return;
  }

  if (process.platform === 'win32') {
    const killed = await taskkill(child.pid);
    if (!killed) signalTree(child, 'SIGKILL');
  } else {
    signalTree(child, 'SIGTERM');
    const exited = await Promise.race([
      closed.then(() => true),
      delay(graceMs).then(() => false),
    ]);
    if (!exited) signalTree(child, 'SIGKILL');
  }

  const exited = await Promise.race([
    closed.then(() => true),
    delay(exitWaitMs).then(() => false),
  ]);
  if (!exited) signalTree(child, 'SIGKILL');
  await Promise.race([
    closed,
    delay(exitWaitMs),
  ]);
}

/**
 * Async spawn with bounded output, AbortSignal cancellation, timeout, and
 * process-tree termination. Non-zero exits are returned; cancellation and
 * timeout reject only after the child tree has been signalled and awaited.
 */
export async function runProcess(command, args = [], {
  cwd,
  env,
  signal,
  timeoutMs = null,
  maxBuffer = DEFAULT_MAX_BUFFER,
  input,
  encoding = 'utf8',
  windowsHide = true,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  exitWaitMs = DEFAULT_EXIT_WAIT_MS,
} = {}) {
  if (signal?.aborted) throw new ProcessAbortedError(signal.reason);

  const normalized = normalizeSpawn(command, args, {
    cwd, env, windowsHide,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const child = spawn(normalized.command, normalized.args, normalized.options);
  const stdoutState = { chunks: [], bytes: 0, truncated: false };
  const stderrState = { chunks: [], bytes: 0, truncated: false };
  collectStream(child.stdout, maxBuffer, stdoutState);
  collectStream(child.stderr, maxBuffer, stderrState);

  let spawnError = null;
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  child.once('error', (error) => {
    spawnError = error;
    resolveClosed({ status: null, signal: null });
  });
  child.once('close', (status, childSignal) => {
    resolveClosed({ status, signal: childSignal });
  });

  if (input != null) {
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  } else {
    child.stdin.end();
  }

  let stop = null;
  let stopping = null;
  const requestStop = (kind, reason) => {
    if (stop || spawnError) return;
    stop = kind === 'timeout' ? { kind, timeoutMs } : { kind, reason };
    stopping = terminateTree(child, closed, { graceMs: killGraceMs, exitWaitMs });
  };
  const onAbort = () => requestStop('abort', signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const timer = timeoutMs == null ? null : setTimeout(() => requestStop('timeout'), Math.max(1, Number(timeoutMs) || 1));

  try {
    const result = await closed;
    if (stopping) await stopping;
    if (spawnError) throw spawnError;
    const stdout = outputText(stdoutState, encoding);
    const stderr = outputText(stderrState, encoding);
    if (stop?.kind === 'timeout') throw new ProcessTimeoutError(stop.timeoutMs, { ...result, stdout, stderr, pid: child.pid });
    if (stop?.kind === 'abort') throw new ProcessAbortedError(stop.reason, { ...result, stdout, stderr, pid: child.pid });
    return {
      ...result, stdout, stderr, pid: child.pid,
      stdoutTruncated: stdoutState.truncated,
      stderrTruncated: stderrState.truncated,
    };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
