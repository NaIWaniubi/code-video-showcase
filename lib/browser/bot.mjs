import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  openBrowserSession,
  restoreBrowserSession,
  saveBrowserSession,
  closeBrowserSession,
  appendBrowserHistory,
  redactBrowserUrl,
} from './index.mjs';
import {
  validateBrowserTask,
  validateBrowserActions,
  validateBrowserEndpoint,
} from './actions.mjs';
import { describeLocator } from './locator.mjs';
import { resolveBrowserActionSecrets } from './secrets.mjs';

export { validateBrowserTask } from './actions.mjs';

const MAX_EXTRACT_VALUE_CHARS = 200000;
const REDACTED_VALUE = '[redacted]';
const SENSITIVE_SELECTOR_RE = /password|passwd|pwd|passphrase|token|secret|cookie|authorization|api[_-]?key|session|credential|private[_-]?key|csrf|xsrf|(?:^|[^a-z0-9])auth(?:[^a-z0-9]|$)/i;
const SENSITIVE_VALUE_RE = /cookie|token|password|passwd|passphrase|secret|authorization|api[_-]?key|session[\s_-]?id|credential|private[\s_-]?key|csrf|xsrf|jwt|bearer\s+[a-z0-9._~+\/-]+=*|\beyJ[a-z0-9_-]*\.[a-z0-9_-]+\.[a-z0-9_-]+\b/i;

function nowIso() {
  return new Date().toISOString();
}

function makeRunId() {
  return `run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

function durationMs(startedAt) {
  const start = Date.parse(startedAt);
  return Number.isFinite(start) ? Math.max(0, Date.now() - start) : 0;
}

function emit(onEvent, event) {
  if (typeof onEvent !== 'function') return;
  try {
    onEvent(event);
  } catch {
    // Observers must not be able to corrupt a run after browser side effects begin.
  }
}

function abortError() {
  const error = new Error('browser run cancelled');
  error.code = 'E_BROWSER_CANCELLED';
  return error;
}

function timeoutError() {
  const error = new Error('browser step timed out');
  error.code = 'E_BROWSER_TIMEOUT';
  return error;
}

function errorCode(error, fallback = 'E_BROWSER_ACTION') {
  if (error && typeof error.code === 'string' && error.code) return error.code;
  if (error && error.name === 'TimeoutError') return 'E_BROWSER_TIMEOUT';
  return fallback;
}

function safeErrorMessage(error, action) {
  let message = error instanceof Error ? error.message : String(error || 'unknown error');
  if (action?.action === 'type' && typeof action.params?.text === 'string' && action.params.text.length > 0) {
    message = message.split(action.params.text).join('[redacted]');
  }
  message = message.replace(/\b(?:https?|about):[^\s<>"']+/gi, (value) => redactBrowserUrl(value));
  return message.slice(0, 2000);
}

function waitWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function runWithLimits(operation, timeoutMs, signal, cancelGraceMs = 25) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    let timedOut = false;
    let timer = null;
    let graceTimer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const cancel = (error) => {
      if (settled) return;
      controller.abort(error);
      graceTimer = setTimeout(() => finish(reject, error), cancelGraceMs);
    };
    const onAbort = () => cancel(abortError());
    if (signal?.aborted) {
      finish(reject, abortError());
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      cancel(timeoutError());
    }, timeoutMs);
    let promise;
    try {
      promise = operation(controller.signal);
    } catch (error) {
      finish(reject, error);
      return;
    }
    Promise.resolve(promise).then(
      (value) => {
        if (timedOut) finish(reject, timeoutError());
        else if (signal?.aborted) finish(reject, abortError());
        else finish(resolve, value);
      },
      (error) => finish(reject, timedOut ? timeoutError() : signal?.aborted ? abortError() : error),
    );
  });
}

function rootFromSession(session, explicitRoot) {
  if (explicitRoot) return path.resolve(explicitRoot);
  if (session?.root) return path.resolve(session.root);
  if (session?.historyPath) {
    let current = path.dirname(path.resolve(session.historyPath));
    for (let i = 0; i < 4; i += 1) current = path.dirname(current);
    return current;
  }
  return process.cwd();
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function assertNoSymlinkComponents(root, target) {
  const relative = path.relative(path.resolve(root), target);
  let current = path.resolve(root);
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        const error = new Error('artifact path contains a symbolic link');
        error.code = 'E_BROWSER_PATH';
        throw error;
      }
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
}

function artifactDirectory(root, runId) {
  if (typeof runId !== 'string' || !/^run-[A-Za-z0-9-]+$/.test(runId)) {
    const error = new Error('invalid run id');
    error.code = 'E_BROWSER_PATH';
    throw error;
  }
  const resolvedRoot = path.resolve(root);
  const base = path.resolve(resolvedRoot, '.cvs', 'browser', 'artifacts', runId);
  if (!isInside(resolvedRoot, base)) {
    const error = new Error('artifact directory escapes root');
    error.code = 'E_BROWSER_PATH';
    throw error;
  }
  return base;
}

function resolveArtifactPath(root, runId, outPath) {
  const base = artifactDirectory(root, runId);
  if (typeof outPath !== 'string' || !outPath || path.isAbsolute(outPath) || path.win32.isAbsolute(outPath)) {
    const error = new Error('screenshot outPath must be relative');
    error.code = 'E_BROWSER_PATH';
    throw error;
  }
  const normalized = outPath.replace(/\\/g, '/');
  if (normalized.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    const error = new Error('screenshot outPath escapes run artifact directory');
    error.code = 'E_BROWSER_PATH';
    throw error;
  }
  const target = path.resolve(base, ...normalized.split('/'));
  if (!isInside(base, target) || target === base) {
    const error = new Error('screenshot outPath escapes run artifact directory');
    error.code = 'E_BROWSER_PATH';
    throw error;
  }
  assertNoSymlinkComponents(path.resolve(root), target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  assertNoSymlinkComponents(path.resolve(root), target);
  return target;
}

function inferMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'application/octet-stream';
}

function verifyArtifact(root, runId, returned, fallbackPath) {
  const base = artifactDirectory(root, runId);
  const rawPath = returned?.path || fallbackPath;
  const filePath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(base, rawPath);
  if (!isInside(base, filePath)) {
    const error = new Error('adapter returned an artifact outside the run directory');
    error.code = 'E_BROWSER_PATH';
    throw error;
  }
  assertNoSymlinkComponents(path.resolve(root), filePath);
  let bytes;
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('artifact is not a regular file');
    bytes = fs.readFileSync(filePath);
  } catch (cause) {
    const error = new Error(`could not read screenshot artifact: ${cause.message}`);
    error.code = 'E_BROWSER_PATH';
    throw error;
  }
  return {
    path: filePath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    mime: returned?.mime || inferMime(filePath),
  };
}

function historyTarget(action) {
  switch (action.action) {
    case 'navigate': return redactBrowserUrl(action.params.url);
    case 'click':
    case 'type':
    case 'extract':
    case 'assert':
    case 'select':
    case 'press': return action.params.selector == null ? null : describeLocator(action.params.selector);
    case 'screenshot': return action.params.outPath;
    case 'wait': return (action.params.selector == null ? null : describeLocator(action.params.selector))
      || (action.params.urlPattern ? redactBrowserUrl(action.params.urlPattern) : null);
    default: return null;
  }
}

function sanitizeExtractValue(selector, value) {
  const description = selector == null ? '' : describeLocator(selector);
  if (description && SENSITIVE_SELECTOR_RE.test(description)) {
    return { value: REDACTED_VALUE, truncated: false };
  }
  if (typeof value !== 'string') return { value: value ?? null, truncated: false };
  if (SENSITIVE_VALUE_RE.test(value)) return { value: REDACTED_VALUE, truncated: false };
  const truncated = value.length > MAX_EXTRACT_VALUE_CHARS;
  return {
    value: truncated ? value.slice(0, MAX_EXTRACT_VALUE_CHARS) : value,
    truncated,
    ...(truncated ? { originalLength: value.length } : {}),
  };
}

function safeOutputTitle(value) {
  if (typeof value !== 'string') return value ?? null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value.trim())) return redactBrowserUrl(value);
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 500);
}

function publicOutput(action, output) {
  if (!output || typeof output !== 'object') return output ?? null;
  let safe;
  if (action.action === 'type') {
    safe = {
      selector: output.selector ?? action.params.selector ?? null,
      length: output.length ?? null,
      fromUrl: output.fromUrl ?? null,
      url: output.url ?? null,
    };
  } else if (action.action === 'extract') {
    const selector = output.selector ?? action.params.selector ?? null;
    const extracted = sanitizeExtractValue(selector, output.value);
    safe = {
      mode: output.mode ?? action.params.mode ?? 'text',
      selector,
      value: extracted.value,
      truncated: extracted.truncated,
      ...(extracted.originalLength === undefined ? {} : { originalLength: extracted.originalLength }),
    };
  } else if (action.action === 'assert') {
    safe = { ...output };
    if (safe.mode === 'url') {
      if (typeof safe.expected === 'string') safe.expected = redactBrowserUrl(safe.expected);
      if (typeof safe.contains === 'string' && /^[a-z][a-z0-9+.-]*:/i.test(safe.contains)) safe.contains = redactBrowserUrl(safe.contains);
    }
  } else {
    safe = { ...output };
  }
  for (const key of ['fromUrl', 'toUrl', 'url']) {
    if (key in safe) safe[key] = redactBrowserUrl(safe[key]);
  }
  if ('title' in safe) safe.title = safeOutputTitle(safe.title);
  return safe;
}

function historyStatus(status) {
  if (status === 'done') return 'ok';
  return status;
}

async function recordHistory({ root, session, action, step, artifact, appendHistory }) {
  const output = step.output && typeof step.output === 'object' ? publicOutput(action, step.output) : {};
  const entry = {
    root,
    profileName: session.profileName,
    sessionId: session.sessionId,
    action: action.action,
    target: historyTarget(action),
    status: historyStatus(step.status),
    durationMs: step.durationMs,
    fromUrl: output.fromUrl ?? null,
    toUrl: output.url ?? null,
    errorCode: step.errorCode,
    artifact: artifact?.path ?? null,
  };
  if (typeof appendHistory === 'function') return appendHistory(entry);
  if (session?.adapter?.historyManaged === false) return appendBrowserHistory(entry);
  return null;
}

function emptyStep(action, status, output = null, errorCodeValue = null, errorMessage = null) {
  const at = nowIso();
  return {
    id: action?.id || 'invalid',
    action: action?.action || 'invalid',
    status,
    attempts: 0,
    startedAt: at,
    finishedAt: at,
    durationMs: 0,
    output,
    errorCode: errorCodeValue,
    errorMessage,
  };
}

function baseResult({ runId, taskName, profileName, status, startedAt, steps, historyPath = null, statePath = null, artifacts = [] }) {
  return {
    ok: status === 'done',
    runId,
    taskName,
    profileName,
    status,
    startedAt,
    finishedAt: nowIso(),
    steps,
    historyPath,
    statePath,
    artifacts,
  };
}

function applyCleanupError(result, error, fallbackCode) {
  const details = {
    errorCode: errorCode(error, fallbackCode),
    errorMessage: safeErrorMessage(error),
  };
  if (!result || result.status !== 'done') return details;
  result.status = 'failed';
  result.ok = false;
  Object.assign(result, details);
  return details;
}

function plannedResult(task, runId) {
  const startedAt = nowIso();
  const steps = task.steps.map((action) => emptyStep(action, 'skipped', { planned: true }));
  return baseResult({
    runId,
    taskName: task.name,
    profileName: task.profileName,
    status: 'done',
    startedAt,
    steps,
  });
}

function invalidTaskResult(input, runId, { code = 'E_BOT_TASK', message = 'invalid browser bot task' } = {}) {
  const rawSteps = Array.isArray(input?.steps) ? input.steps : [];
  const steps = rawSteps.map((action) => emptyStep(action, 'skipped'));
  if (steps[0]) {
    steps[0].status = 'failed';
    steps[0].errorCode = code;
    steps[0].errorMessage = message;
  }
  return baseResult({
    runId,
    taskName: typeof input?.name === 'string' ? input.name : 'browser-bot',
    profileName: typeof input?.profileName === 'string' ? input.profileName : 'default',
    status: 'failed',
    startedAt: nowIso(),
    steps,
  });
}

export async function runBrowserActions({
  session,
  actions,
  signal = null,
  onEvent = null,
  root = null,
  runId = null,
  taskName = 'browser-actions',
  retries = 0,
  retryBaseMs = 100,
  retryMaxMs = 2000,
  defaultTimeoutMs = 30000,
  allowPrivateNetwork = false,
  appendHistory = null,
  cancelGraceMs = 25,
  sensitiveOutput = false,
  deadlineAt = null,
}) {
  const resolvedRunId = runId || makeRunId();
  const startedAt = nowIso();
  const profileName = session?.profileName || 'default';
  const resolvedRoot = rootFromSession(session, root);
  const steps = [];
  const artifacts = [];
  const checked = validateBrowserActions(actions, { allowPrivateNetwork });
  emit(onEvent, { type: 'run.started', runId: resolvedRunId, status: 'running' });

  if (!checked.ok) {
    const firstPath = checked.errors[0]?.path || 'steps[0]';
    const match = /^steps\[(\d+)\]/.exec(firstPath);
    const errorIndex = match ? Number(match[1]) : 0;
    const rawActions = Array.isArray(actions) ? actions : [];
    for (let index = 0; index < rawActions.length; index += 1) {
      const action = rawActions[index];
      if (index === errorIndex) {
        const isEscape = firstPath.includes('outPath');
        steps.push(emptyStep(
          action,
          'failed',
          null,
          isEscape ? 'E_BROWSER_PATH' : 'E_BROWSER_ACTION',
          checked.errors[0]?.message || 'invalid action',
        ));
      } else {
        steps.push(emptyStep(action, 'skipped'));
      }
    }
    const result = baseResult({
      runId: resolvedRunId,
      taskName,
      profileName,
      status: 'failed',
      startedAt,
      steps,
      historyPath: session?.historyPath || null,
      statePath: session?.statePath || null,
      artifacts,
    });
    emit(onEvent, { type: 'run.failed', runId: resolvedRunId, status: 'failed', errorCode: 'E_BROWSER_ACTION' });
    return result;
  }

  const runtime = resolveBrowserActionSecrets(checked.value, { required: true });
  if (!runtime.ok) {
    const match = /^steps\[(\d+)\]/.exec(runtime.errors[0]?.path || '');
    const errorIndex = match ? Number(match[1]) : 0;
    const runtimeSteps = checked.value.map((action, index) => index === errorIndex
      ? emptyStep(action, 'failed', null, 'E_BOT_TASK', runtime.errors[0]?.message || 'secret resolution failed')
      : emptyStep(action, 'skipped'));
    const result = baseResult({
      runId: resolvedRunId,
      taskName,
      profileName,
      status: 'failed',
      startedAt,
      steps: runtimeSteps,
      historyPath: session?.historyPath || null,
      statePath: session?.statePath || null,
      artifacts,
    });
    emit(onEvent, { type: 'run.failed', runId: resolvedRunId, status: 'failed', errorCode: 'E_BOT_TASK' });
    return result;
  }
  const runtimeActions = runtime.actions;

  let stopped = false;
  for (let index = 0; index < checked.value.length; index += 1) {
    const action = runtimeActions[index];
    if (stopped || signal?.aborted) {
      steps.push(emptyStep(action, 'skipped'));
      emit(onEvent, { type: 'step.skipped', runId: resolvedRunId, stepId: action.id, action: action.action, status: 'skipped' });
      continue;
    }
    if (deadlineAt != null && Date.now() >= deadlineAt) {
      const step = emptyStep(action, 'failed', null, 'E_BROWSER_TIMEOUT', 'browser run deadline exceeded');
      steps.push(step);
      stopped = true;
      emit(onEvent, {
        type: 'step.failed', runId: resolvedRunId, stepId: step.id, action: step.action,
        status: step.status, errorCode: step.errorCode,
      });
      continue;
    }

    const stepStartedAt = nowIso();
    const step = {
      id: action.id,
      action: action.action,
      status: 'running',
      attempts: 0,
      startedAt: stepStartedAt,
      finishedAt: null,
      durationMs: 0,
      output: null,
      errorCode: null,
      errorMessage: null,
    };
    let screenshotPath = null;
    if (action.action === 'screenshot') {
      try {
        screenshotPath = resolveArtifactPath(resolvedRoot, resolvedRunId, action.params.outPath);
      } catch (error) {
        step.status = 'failed';
        step.finishedAt = nowIso();
        step.durationMs = durationMs(stepStartedAt);
        step.errorCode = errorCode(error, 'E_BROWSER_PATH');
        step.errorMessage = safeErrorMessage(error, action);
        steps.push(step);
        stopped = true;
        emit(onEvent, { type: 'step.failed', runId: resolvedRunId, stepId: step.id, action: step.action, status: step.status, errorCode: step.errorCode });
        continue;
      }
    }

    emit(onEvent, { type: 'step.started', runId: resolvedRunId, stepId: action.id, action: action.action, status: 'running' });
    const retryCount = Number.isInteger(retries) ? Math.max(0, Math.min(3, retries)) : 0;
    const maxAttempts = retryCount + 1;
    while (step.attempts < maxAttempts) {
      if (signal?.aborted) {
        step.status = 'cancelled';
        step.errorCode = 'E_BROWSER_CANCELLED';
        step.errorMessage = 'browser run cancelled';
        break;
      }
      const remaining = deadlineAt == null ? Infinity : deadlineAt - Date.now();
      if (remaining <= 0) {
        step.status = 'failed';
        step.errorCode = 'E_BROWSER_TIMEOUT';
        step.errorMessage = 'browser run deadline exceeded';
        break;
      }
      step.attempts += 1;
      const requestedTimeout = action.params.timeoutMs ?? defaultTimeoutMs;
      const params = {
        ...action.params,
        timeoutMs: Math.max(1, Math.min(requestedTimeout, remaining)),
      };
      if (action.action === 'screenshot') params.outPath = screenshotPath;
      emit(onEvent, {
        type: 'step.attempt', runId: resolvedRunId, stepId: step.id, action: step.action,
        status: 'running', attempt: step.attempts,
      });
      try {
        const output = await runWithLimits(
          (attemptSignal) => session.adapter[action.action]({ ...params, signal: attemptSignal }),
          params.timeoutMs,
          signal,
          cancelGraceMs,
        );
        step.output = output;
        if (action.action === 'screenshot') {
          step.output = verifyArtifact(resolvedRoot, resolvedRunId, output, screenshotPath);
          artifacts.push(step.output);
        }
        step.status = 'done';
        step.errorCode = null;
        step.errorMessage = null;
        break;
      } catch (error) {
        if (signal?.aborted || errorCode(error) === 'E_BROWSER_CANCELLED') {
          step.status = 'cancelled';
          step.errorCode = 'E_BROWSER_CANCELLED';
          step.errorMessage = 'browser run cancelled';
          break;
        }
        step.output = null;
        step.errorCode = errorCode(error);
        step.errorMessage = safeErrorMessage(error, action);
        const canRetry = step.attempts < maxAttempts
          && step.errorCode !== 'E_BROWSER_PATH'
          && step.errorCode !== 'E_BROWSER_TIMEOUT';
        if (!canRetry) {
          step.status = 'failed';
          break;
        }
        const retryBudget = deadlineAt == null ? Infinity : Math.max(0, deadlineAt - Date.now());
        const delay = Math.min(retryMaxMs, retryBaseMs * (2 ** (step.attempts - 1)), retryBudget);
        emit(onEvent, {
          type: 'step.retrying',
          runId: resolvedRunId,
          stepId: step.id,
          action: step.action,
          status: 'retrying',
          errorCode: step.errorCode,
        });
        try {
          await waitWithAbort(delay, signal);
        } catch (abort) {
          step.status = 'cancelled';
          step.errorCode = 'E_BROWSER_CANCELLED';
          step.errorMessage = 'browser run cancelled';
          break;
        }
      }
    }

    step.finishedAt = nowIso();
    step.durationMs = durationMs(stepStartedAt);
    steps.push(step);
    let artifact = null;
    if (step.status === 'done' && action.action === 'screenshot') artifact = step.output;
    if (typeof appendHistory === 'function' || session?.adapter?.historyManaged === false) {
      try {
        await recordHistory({
          root: resolvedRoot,
          session,
          action,
          step,
          artifact,
          appendHistory,
        });
      } catch (error) {
        emit(onEvent, {
          type: 'history.warning',
          runId: resolvedRunId,
          stepId: step.id,
          action: step.action,
          status: step.status,
          errorCode: 'E_BROWSER_HISTORY',
          errorMessage: safeErrorMessage(error, action),
        });
      }
    }
    emit(onEvent, {
      type: `step.${step.status}`,
      runId: resolvedRunId,
      stepId: step.id,
      action: step.action,
      status: step.status,
      output: step.status === 'done' ? publicOutput(action, step.output) : undefined,
      errorCode: step.errorCode || undefined,
    });
    if (step.status !== 'done') stopped = true;
  }

  for (let index = 0; index < steps.length; index += 1) {
    if (steps[index].status === 'done' && (!sensitiveOutput || checked.value[index].action === 'type')) {
      steps[index].output = publicOutput(checked.value[index], steps[index].output);
    }
  }

  const status = signal?.aborted || steps.some((step) => step.status === 'cancelled')
    ? 'cancelled'
    : steps.some((step) => step.status === 'failed') ? 'failed' : 'done';
  const result = baseResult({
    runId: resolvedRunId,
    taskName,
    profileName,
    status,
    startedAt,
    steps,
    historyPath: session?.historyPath || null,
    statePath: session?.statePath || null,
    artifacts,
  });
  emit(onEvent, { type: `run.${status}`, runId: resolvedRunId, status });
  return result;
}

export async function runBrowserBot({
  root,
  task,
  executablePath = null,
  endpoint = null,
  allowPrivateNetwork = false,
  signal = null,
  onEvent = null,
  sensitiveOutput = false,
  adapter = null,
}) {
  const runId = makeRunId();
  const startedAt = nowIso();
  const effectivePrivate = Boolean(task?.allowPrivateNetwork || allowPrivateNetwork);
  const candidate = task && typeof task === 'object' ? { ...task, allowPrivateNetwork: effectivePrivate } : task;
  const validated = validateBrowserTask(candidate);
  if (!validated.ok) {
    const message = validated.errors[0]?.message || 'invalid browser bot task';
    emit(onEvent, { type: 'run.failed', runId, status: 'failed', errorCode: 'E_BOT_TASK', errorMessage: message });
    return invalidTaskResult(task, runId, { code: 'E_BOT_TASK', message });
  }
  const checkedEndpoint = validateBrowserEndpoint(endpoint);
  if (!checkedEndpoint.ok) {
    emit(onEvent, { type: 'run.failed', runId, status: 'failed', errorCode: checkedEndpoint.code, errorMessage: checkedEndpoint.message });
    return invalidTaskResult(task, runId, { code: checkedEndpoint.code, message: checkedEndpoint.message });
  }
  const normalized = validated.value;
  const deadlineAt = Date.now() + Math.min(600000, normalized.timeoutMs * (normalized.steps.length + 3));
  if (!normalized.apply) {
    const result = plannedResult(normalized, runId);
    emit(onEvent, { type: 'run.planned', runId, status: 'done' });
    return result;
  }
  if (signal?.aborted) {
    const steps = normalized.steps.map((action) => emptyStep(action, 'skipped'));
    const result = baseResult({
      runId,
      taskName: normalized.name,
      profileName: normalized.profileName,
      status: 'cancelled',
      startedAt,
      steps,
    });
    emit(onEvent, { type: 'run.cancelled', runId, status: 'cancelled', errorCode: 'E_BROWSER_CANCELLED' });
    return result;
  }

  let session = null;
  let result;
  let statePath = null;
  try {
    const sessionOptions = {
      root: path.resolve(root),
      profileName: normalized.profileName,
      headless: normalized.headless,
      executablePath,
      endpoint: checkedEndpoint.value,
      allowPrivateNetwork: effectivePrivate,
      timeoutMs: normalized.timeoutMs,
      adapter,
    };
    session = normalized.storageStatePath
      ? await runWithLimits(
        () => restoreBrowserSession({ ...sessionOptions, statePath: normalized.storageStatePath }),
        normalized.timeoutMs,
        signal,
      )
      : await runWithLimits(() => openBrowserSession(sessionOptions), normalized.timeoutMs, signal);
    statePath = session.statePath || null;
    try {
      Object.defineProperty(session.adapter, 'historyManaged', { value: true, configurable: true });
    } catch {
      // Older/custom session adapters may be non-extensible; the default no-write path still applies.
    }
    emit(onEvent, { type: 'run.started', runId, status: 'running' });
    result = await runBrowserActions({
      session,
      actions: normalized.steps,
      signal,
      onEvent,
      root: path.resolve(root),
      runId,
      taskName: normalized.name,
      retries: normalized.retries,
      defaultTimeoutMs: normalized.timeoutMs,
      allowPrivateNetwork: effectivePrivate,
      sensitiveOutput,
      deadlineAt,
    });
  } catch (error) {
    const code = signal?.aborted ? 'E_BROWSER_CANCELLED' : errorCode(error, 'E_BROWSER_SESSION');
    const message = signal?.aborted ? 'browser run cancelled' : safeErrorMessage(error);
    const steps = normalized.steps.map((action) => emptyStep(action, 'skipped'));
    if (steps[0]) {
      steps[0].status = signal?.aborted ? 'cancelled' : 'failed';
      steps[0].errorCode = code;
      steps[0].errorMessage = message;
    }
    result = baseResult({
      runId,
      taskName: normalized.name,
      profileName: normalized.profileName,
      status: signal?.aborted ? 'cancelled' : 'failed',
      startedAt,
      steps,
      historyPath: session?.historyPath || null,
      statePath,
    });
    emit(onEvent, {
      type: `run.${result.status}`,
      runId,
      status: result.status,
      errorCode: code,
      errorMessage: message,
    });
  } finally {
    if (session) {
      // 收尾预算按「总截止时间」给，而不是按单步 timeoutMs：
      // 关一个 Chrome 在机器繁忙时可能要十几秒，被单步预算（常常只有几秒）砍掉，
      // 会把「其实已跑完」报成 E_BROWSER_TIMEOUT——宁可收尾多用一点时间，
      // 也不能留下没释放的浏览器进程。上限 30s，且永远不超过总截止时间。
      const cleanupBudgetMs = Math.max(50, Math.min(30000, deadlineAt - Date.now()));
      const saveBudgetMs = normalized.saveState ? Math.max(1, Math.floor(cleanupBudgetMs * 0.5)) : 0;
      const closeBudgetMs = normalized.saveState ? Math.max(1, cleanupBudgetMs - saveBudgetMs) : cleanupBudgetMs;
      if (normalized.saveState) {
        try {
          const saved = await runWithLimits(
            () => saveBrowserSession({ root: path.resolve(root), sessionId: session.sessionId }),
            saveBudgetMs,
            null,
            0,
          );
          statePath = saved?.statePath || statePath;
          if (result) result.statePath = statePath;
        } catch (error) {
          const cleanupError = applyCleanupError(result, error, 'E_BROWSER_STATE');
          emit(onEvent, {
            type: 'run.error',
            runId,
            status: result?.status || 'failed',
            ...cleanupError,
          });
        }
      }
      try {
        await runWithLimits(
          () => closeBrowserSession({ root: path.resolve(root), sessionId: session.sessionId }),
          closeBudgetMs,
          null,
          0,
        );
      } catch (error) {
        const cleanupError = applyCleanupError(result, error, 'E_BROWSER_SESSION');
        emit(onEvent, {
          type: 'run.error',
          runId,
          status: result?.status || 'failed',
          ...cleanupError,
        });
      }
    }
  }
  if (!result) {
    result = invalidTaskResult(normalized, runId, { code: 'E_BOT_RUN', message: 'browser bot run did not produce a result' });
  }
  result.finishedAt = nowIso();
  result.historyPath = session?.historyPath || result.historyPath || null;
  result.statePath = statePath || result.statePath || null;
  return result;
}
