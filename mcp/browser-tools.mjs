/**
 * Optional MCP Browser/Bot tools (S3).
 *
 * This module deliberately has no static S1/S2 imports: the legacy MCP server
 * must remain importable when the optional browser runtime is absent. The
 * server opts in with CVS_ENABLE_BROWSER_TOOLS=1; tests may inject fake S1/S2
 * implementations so no Chrome process is ever launched.
 */

import path from 'node:path';

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SESSION_PUBLIC_KEYS = ['sessionId', 'profileName', 'headless', 'attached', 'userDataDir', 'statePath', 'historyPath'];
const PROFILE_PUBLIC_KEYS = [
  'profileName', 'userDataDir', 'statePath', 'historyPath', 'hasProfile', 'hasState',
  'lastOpenedAt', 'lastSavedAt', 'historyEntries', 'active',
];
const SAVE_PUBLIC_KEYS = [
  'profileName', 'sessionId', 'statePath', 'savedAt', 'cookies', 'origins',
  'sessionStorageOrigins', 'bytes', 'sha256',
];
const HISTORY_PUBLIC_KEYS = [
  'seq', 'at', 'profileName', 'sessionId', 'action', 'target', 'status',
  'durationMs', 'fromUrl', 'toUrl', 'errorCode', 'artifact',
];
const ACTION_NAMES = ['navigate', 'click', 'type', 'extract', 'screenshot', 'wait', 'back', 'forward', 'assert', 'inspect', 'select', 'press'];
const EXTRACT_TEXT_KEYS = new Set(['value', 'text', 'formtext', 'form_text', 'html', 'innertext', 'textcontent', 'outerhtml', 'inputvalue', 'typedtext']);
const SENSITIVE_KEY_RE = /^(?:cookie|cookies|authorization|password|passwd|token|secret|credential|credentials|api[_-]?key|session)$/i;
const SENSITIVE_SELECTOR_RE = /(?:password|passwd|token|secret|cookie|authorization|api[_-]?key|session|credential)/i;

function usageError(message, code = 'E_USAGE') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function rejectUnknownArgs(args, allowed) {
  const unknown = Object.keys(args || {}).filter((key) => !allowed.includes(key));
  if (unknown.length) throw usageError(`unknown argument(s): ${unknown.join(', ')}`);
}

function stringArg(args, key, { required = false, label = key, defaultValue = null } = {}) {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) throw usageError(`${label} is required`);
    return defaultValue;
  }
  if (typeof value !== 'string' || !value.trim()) throw usageError(`${label} must be a non-empty string`);
  return value;
}

function booleanArg(args, key, defaultValue = false) {
  const value = args[key];
  if (value === undefined) return defaultValue;
  if (typeof value !== 'boolean') throw usageError(`${key} must be a boolean`);
  return value;
}

function numberArg(args, key, { min = -Infinity, max = Infinity, integer = false, defaultValue = null } = {}) {
  const value = args[key];
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw usageError(`${key} must be a finite number`);
  if (integer && !Number.isInteger(value)) throw usageError(`${key} must be an integer`);
  if (value < min || value > max) throw usageError(`${key} must be between ${min} and ${max}`);
  return value;
}

function profileNameArg(args) {
  const value = stringArg(args, 'profileName', { defaultValue: 'default' });
  if (!PROFILE_NAME_RE.test(value)) {
    throw usageError('profileName must match /^[a-z0-9][a-z0-9-]{0,63}$/', 'E_BROWSER_PROFILE_NAME');
  }
  return value;
}

function pick(source, keys) {
  const output = {};
  for (const key of keys) {
    if (source && Object.prototype.hasOwnProperty.call(source, key)) output[key] = source[key];
  }
  return output;
}

function sanitizeUrl(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  try {
    const parsed = new URL(text);
    if (!['http:', 'https:', 'about:', 'ws:', 'wss:'].includes(parsed.protocol)) return '[blocked-url]';
    parsed.username = '';
    parsed.password = '';
    // MCP is a metadata boundary: do not echo any query value or fragment.
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return '[invalid-url]';
  }
}

function redactSecretsInText(value, { allowPlainAssignments = false } = {}) {
  let text = String(value);
  try {
    text = text.replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, (match) => sanitizeUrl(match));
  } catch { /* keep the original text if redaction fails */ }
  const sensitiveNames = 'cookie|authorization|password|passwd|token|secret|api[_-]?key|session|credential';
  const assignmentNames = allowPlainAssignments ? sensitiveNames : `${sensitiveNames}|value|text`;
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[redacted]');
  text = text.replace(new RegExp(`((?:${assignmentNames})\\s*[=:]\\s*)[^\\s&;,]+`, 'gi'), '$1[redacted]');
  return text;
}

function selectorText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    try { return JSON.stringify(value); } catch { return String(value); }
  }
  return String(value ?? '');
}

function looksSecretLike(value) {
  const text = String(value).trim();
  if (!text) return false;
  if (/(?:password|passwd|token|secret|cookie|authorization|api[_-]?key|session|credential)\s*[=:]/i.test(text)) return true;
  if (/^Bearer\s+\S+/i.test(text)) return true;
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(text)) return true;
  if (/^(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]+$/i.test(text)) return true;
  if (/^gh[pousr]_[A-Za-z0-9]{20,}$/.test(text)) return true;
  if (/^AKIA[0-9A-Z]{16}$/.test(text)) return true;
  if (/^[A-Fa-f0-9]{32,}$/.test(text)) return true;
  return /(?:password|passwd|token|secret|cookie|authorization|api[_-]?key|session|credential)/i.test(text);
}

function sanitizeForMcp(value, key = '', context = {}) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const normalizedKey = key.toLowerCase();
    const extractText = context.action === 'extract' && context.inExtractOutput && EXTRACT_TEXT_KEYS.has(normalizedKey);
    if (extractText) {
      if (context.sensitiveExtract || looksSecretLike(value)) return '[redacted]';
      return redactSecretsInText(value, { allowPlainAssignments: true });
    }
    if (EXTRACT_TEXT_KEYS.has(normalizedKey)) return '[redacted]';
    if (/^(?:url|fromUrl|toUrl|target|endpoint)$/i.test(key)) return sanitizeUrl(value);
    return redactSecretsInText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'function') return undefined;
  if (Array.isArray(value)) return value.map((item) => sanitizeForMcp(item, key, context));
  if (typeof value === 'object') {
    const output = {};
    const action = typeof value.action === 'string' ? value.action : context.action;
    for (const [childKey, childValue] of Object.entries(value)) {
      if (/^(?:adapter|saveState|storageState|localStorage|sessionStorage)$/i.test(childKey)) continue;
      const publicSessionWrapper = /^session$/i.test(childKey)
        && childValue && typeof childValue === 'object' && !Array.isArray(childValue);
      if (SENSITIVE_KEY_RE.test(childKey) && typeof childValue !== 'number' && !publicSessionWrapper) {
        output[childKey] = '[redacted]';
        continue;
      }
      const childContext = childKey === 'output' && action === 'extract'
        ? {
          ...context,
          action,
          inExtractOutput: true,
          sensitiveExtract: SENSITIVE_SELECTOR_RE.test(selectorText(
            value.selector || (childValue && typeof childValue === 'object' ? childValue.selector : '') || '',
          )),
        }
        : { ...context, action };
      const sanitized = sanitizeForMcp(childValue, childKey, childContext);
      if (sanitized !== undefined) output[childKey] = sanitized;
    }
    return output;
  }
  return String(value);
}

function publicSession(session) {
  return sanitizeForMcp(pick(session, SESSION_PUBLIC_KEYS));
}

function publicProfiles(result) {
  return {
    ok: true,
    profiles: Array.isArray(result?.profiles) ? result.profiles.map((profile) => sanitizeForMcp(pick(profile, PROFILE_PUBLIC_KEYS))) : [],
  };
}

function publicSave(result) {
  return { ok: true, state: sanitizeForMcp(pick(result, SAVE_PUBLIC_KEYS)) };
}

function publicHistory(result) {
  return {
    ok: true,
    profileName: result?.profileName,
    total: result?.total,
    entries: Array.isArray(result?.entries)
      ? result.entries.map((entry) => sanitizeForMcp(pick(entry, HISTORY_PUBLIC_KEYS)))
      : [],
    corruptLines: result?.corruptLines,
  };
}

function nextActionFor(code) {
  switch (code) {
    case 'E_OUTPATH_ESCAPE':
      return 'Retry with root/statePath/outPath inside the project root; do not use symlinks that escape it.';
    case 'E_BROWSER_PROFILE_NAME':
      return 'Use a profileName matching /^[a-z0-9][a-z0-9-]{0,63}$/, then retry.';
    case 'E_BROWSER_SESSION_NOT_FOUND':
      return 'Call cvs_browser_session_open first, then retry with the returned sessionId.';
    case 'E_BOT_TASK':
      return 'Fix the validation errors and call cvs_bot_plan again before executing.';
    case 'E_BROWSER_ASSERTION':
      return 'The page did not match the assertion; use inspect for redacted diagnostics, then fix selector/fallbackSelectors/expected and retry.';
    case 'E_BROWSER_TIMEOUT':
      return 'Raise timeoutMs, or narrow the wait/assertion; the step exceeded its budget.';
    case 'E_BROWSER_UNAVAILABLE':
    case 'E_BOT_UNAVAILABLE':
      return 'Install/repair the S1/S2 browser runtime, then retry; no browser was launched.';
    default:
      return 'Inspect the error code, correct the input or runtime state, then retry the same tool.';
  }
}

function toolError(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : 'E_BROWSER_ERROR';
  const rawMessage = error instanceof Error ? error.message : String(error || 'unknown browser tool error');
  const message = redactSecretsInText(rawMessage);
  const rawDetail = code === 'E_BOT_TASK' && Array.isArray(error.errors)
    ? { message: 'invalid browser bot task', errors: error.errors }
    : message;
  const structuredContent = sanitizeForMcp({
    ok: false,
    code,
    error: rawDetail,
    nextAction: nextActionFor(code),
  });
  return {
    isError: true,
    code,
    text: `[error] [${code}] ${message}`,
    structuredContent,
    payload: structuredContent,
  };
}

function botResultErrorCode(result) {
  if (typeof result?.errorCode === 'string' && result.errorCode) return result.errorCode;
  const failedStep = Array.isArray(result?.steps)
    ? result.steps.find((step) => step?.status === 'failed' && typeof step.errorCode === 'string' && step.errorCode)
    : null;
  return failedStep?.errorCode || 'E_BOT_TASK';
}

function toolSuccess(payload) {
  const safePayload = sanitizeForMcp(payload);
  const status = safePayload?.result?.status;
  if (status === undefined) {
    return {
      isError: false,
      text: JSON.stringify(safePayload),
      structuredContent: safePayload,
      payload: safePayload,
    };
  }
  if (status === 'done' || status === 'planned') {
    safePayload.ok = true;
    return {
      isError: false,
      text: JSON.stringify(safePayload),
      structuredContent: safePayload,
      payload: safePayload,
    };
  }
  const code = botResultErrorCode(safePayload.result);
  safePayload.ok = false;
  safePayload.code = code;
  return {
    isError: true,
    code,
    text: JSON.stringify(safePayload),
    structuredContent: safePayload,
    payload: safePayload,
  };
}

function taskSchema() {
  return {
    type: 'object',
    description: 'BrowserBotTask v1. apply is ignored by MCP dry-run semantics; only dryRun=false executes. type.text may be a string or {env:"CVS_SECRET_NAME"}; values are resolved only at execution and never returned.',
    required: ['version', 'name', 'profileName', 'steps'],
    properties: {
      version: { type: 'integer', const: 1 },
      apply: { type: 'boolean', default: false },
      name: { type: 'string', minLength: 1, maxLength: 120 },
      profileName: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}$' },
      headless: { type: 'boolean', default: true },
      saveState: { type: 'boolean', default: true },
      storageStatePath: { type: ['string', 'null'] },
      allowPrivateNetwork: { type: 'boolean', default: false },
      timeoutMs: { type: 'integer', minimum: 1, maximum: 300000, default: 30000 },
      retries: { type: 'integer', minimum: 0, maximum: 3, default: 0 },
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: {
          type: 'object',
          required: ['id', 'action', 'params'],
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 80 },
            action: { type: 'string', enum: ACTION_NAMES },
            params: { type: 'object', description: 'Action-specific parameters validated by S2.' },
          },
        },
      },
    },
  };
}

function actionsSchema() {
  return taskSchema().properties.steps;
}

function rootProperty() {
  return { type: 'string', description: 'Optional project root; must resolve inside the MCP project root.' };
}

function profileProperty() {
  return {
    type: 'string',
    pattern: '^[a-z0-9][a-z0-9-]{0,63}$',
    default: 'default',
    description: 'Named browser profile slug.',
  };
}

function dryRunProperty() {
  return {
    type: 'boolean',
    default: true,
    description: 'Default true: validate and return planned steps only. Only false executes browser side effects.',
  };
}

/**
 * Create the eight optional tool definitions.
 *
 * @param {object} options
 * @param {string} options.root Project root used by the existing realpath gate.
 * @param {Function} options.assertInsideRoot Existing syntax+realpath boundary gate.
 * @param {object} [options.browserApi] Injectable S1 API (tests).
 * @param {object} [options.botApi] Injectable S2 API (tests).
 */
export function createBrowserTools({
  root,
  assertInsideRoot,
  browserApi = null,
  botApi = null,
  loadBrowserApi = () => import('../lib/browser/index.mjs'),
  loadBotApi = () => import('../lib/browser/bot.mjs'),
} = {}) {
  if (typeof assertInsideRoot !== 'function') throw new Error('createBrowserTools requires assertInsideRoot');
  const projectRoot = path.resolve(root);
  const sessions = new Map();
  const sessionMeta = new Map();
  let browserApiPromise = null;
  let botApiPromise = null;

  const getBrowserApi = async () => {
    if (browserApi) return browserApi;
    if (!browserApiPromise) {
      browserApiPromise = Promise.resolve().then(loadBrowserApi).catch((error) => {
        browserApiPromise = null;
        throw usageError(`browser runtime unavailable: ${error.message}`, 'E_BROWSER_UNAVAILABLE');
      });
    }
    return browserApiPromise;
  };
  const getBotApi = async () => {
    if (botApi) return botApi;
    if (!botApiPromise) {
      botApiPromise = Promise.resolve().then(loadBotApi).catch((error) => {
        botApiPromise = null;
        throw usageError(`browser bot runtime unavailable: ${error.message}`, 'E_BOT_UNAVAILABLE');
      });
    }
    return botApiPromise;
  };

  const resolveRoot = (args) => {
    const value = stringArg(args, 'root', { defaultValue: projectRoot });
    return assertInsideRoot(projectRoot, value);
  };
  const resolvePath = (resolvedRoot, value, label) => assertInsideRoot(resolvedRoot, value);
  const requireCachedSession = (resolvedRoot, sessionId) => {
    const session = sessions.get(sessionId);
    const meta = sessionMeta.get(sessionId);
    if (!session || !meta || path.resolve(meta.root) !== path.resolve(resolvedRoot)) {
      throw usageError(`browser session was not found in this MCP process: ${sessionId}`, 'E_BROWSER_SESSION_NOT_FOUND');
    }
    return { session, meta };
  };
  const validateTask = async (task, resolvedRoot) => {
    const candidate = structuredClone(task);
    if (typeof candidate?.storageStatePath === 'string' && candidate.storageStatePath) {
      candidate.storageStatePath = resolvePath(resolvedRoot, candidate.storageStatePath, 'storageStatePath');
    }
    const api = await getBotApi();
    const checked = api.validateBrowserTask(candidate);
    if (!checked?.ok) {
      const error = usageError('invalid browser bot task', 'E_BOT_TASK');
      error.errors = Array.isArray(checked?.errors) ? checked.errors : [{ path: '$', message: 'task validation failed' }];
      throw error;
    }
    return checked.value;
  };
  const runSafely = async (fn) => {
    try {
      return await fn();
    } catch (error) {
      return toolError(error);
    }
  };

  const tools = [
    {
      name: 'cvs_browser_profiles',
      description: '列出命名浏览器 Profile 及状态/历史元数据。何时用：确认可用 profile、是否活跃或已有登录态。示例：{"root":"."}。何时不用：已知 Profile 且只需打开页面时，直接用 cvs_browser_session_open。副作用：无，只读本地元数据。默认 dry-run：不适用（只读）。失败下一步：修正 root 或检查 .cvs/browser/profiles 权限后重试。',
      inputSchema: { type: 'object', properties: { root: rootProperty() }, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: (args) => runSafely(async () => {
        rejectUnknownArgs(args, ['root']);
        const resolvedRoot = resolveRoot(args);
        const api = await getBrowserApi();
        const result = await api.listBrowserProfiles({ root: resolvedRoot });
        return toolSuccess(publicProfiles(result));
      }),
    },
    {
      name: 'cvs_browser_session_open',
      description: '打开（或从 statePath 恢复）命名 Profile 的浏览器会话并缓存在 MCP 进程内。何时用：需要后续 act/save/close；默认 headless，有头仅交互式登录。示例：{"profileName":"default","headless":true}。何时不用：只需校验任务或读取历史时，用 cvs_bot_plan 或 cvs_browser_history。副作用：启动浏览器、创建 Profile 目录与锁；非只读。默认 dry-run：不适用（打开即执行）。失败下一步：检查 Profile 锁、root、endpoint/statePath，关闭旧会话后重试。',
      inputSchema: {
        type: 'object',
        properties: {
          root: rootProperty(),
          profileName: profileProperty(),
          headless: { type: 'boolean', default: true },
          statePath: { type: ['string', 'null'], description: 'Optional storage-state path inside root; supplied means restore.' },
          endpoint: { type: ['string', 'null'], description: 'Optional loopback ws:// CDP endpoint.' },
          allowPrivateNetwork: { type: 'boolean', default: false },
          timeoutMs: { type: 'integer', minimum: 1, maximum: 300000, default: 30000 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      run: (args) => runSafely(async () => {
        rejectUnknownArgs(args, ['root', 'profileName', 'headless', 'statePath', 'endpoint', 'allowPrivateNetwork', 'timeoutMs']);
        const resolvedRoot = resolveRoot(args);
        const profileName = profileNameArg(args);
        const headless = booleanArg(args, 'headless', true);
        const allowPrivateNetwork = booleanArg(args, 'allowPrivateNetwork', false);
        const timeoutMs = numberArg(args, 'timeoutMs', { min: 1, max: 300000, integer: true, defaultValue: 30000 });
        const statePath = stringArg(args, 'statePath');
        const endpoint = stringArg(args, 'endpoint');
        const api = await getBrowserApi();
        const options = {
          root: resolvedRoot,
          profileName,
          headless,
          endpoint,
          allowPrivateNetwork,
          timeoutMs,
        };
        let session;
        if (statePath) {
          session = await api.restoreBrowserSession({ ...options, statePath: resolvePath(resolvedRoot, statePath, 'statePath') });
        } else {
          session = await api.openBrowserSession(options);
        }
        sessions.set(session.sessionId, session);
        sessionMeta.set(session.sessionId, { root: resolvedRoot, allowPrivateNetwork });
        return toolSuccess({ ok: true, session: publicSession(session) });
      }),
    },
    {
      name: 'cvs_browser_session_close',
      description: '关闭本 MCP 进程缓存的浏览器会话并释放 Profile 锁。何时用：完成 act/登录/保存后清理资源。示例：{"sessionId":"session-1"}。何时不用：会话还需继续 act 或 save 时不要关闭。副作用：关闭浏览器、写历史元数据并移除锁；幂等，重复关闭返回 alreadyClosed。默认 dry-run：不适用（关闭即执行）。失败下一步：重试 close；若仍失败，检查 Profile 锁与进程状态。',
      inputSchema: {
        type: 'object',
        properties: { root: rootProperty(), sessionId: { type: 'string', minLength: 1 } },
        required: ['sessionId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      run: (args) => runSafely(async () => {
        rejectUnknownArgs(args, ['root', 'sessionId']);
        const resolvedRoot = resolveRoot(args);
        const sessionId = stringArg(args, 'sessionId', { required: true });
        if (!sessions.has(sessionId)) {
          return toolSuccess({ ok: true, sessionId, profileName: null, closedAt: null, alreadyClosed: true });
        }
        requireCachedSession(resolvedRoot, sessionId);
        const api = await getBrowserApi();
        try {
          const result = await api.closeBrowserSession({ root: resolvedRoot, sessionId });
          return toolSuccess(result);
        } finally {
          sessions.delete(sessionId);
          sessionMeta.delete(sessionId);
        }
      }),
    },
    {
      name: 'cvs_browser_act',
      description: '执行一组浏览器动作：传 sessionId 作用于已打开会话，不传则创建一次性 Bot 会话。何时用：导航/点击/输入/下拉选择/键盘按键/提取/截图/等待/前进后退，或用 assert 自证页面结果、用 inspect 读取脱敏网络/控制台诊断。type.text 可用 {env:"CVS_SECRET_NAME"} 引用凭据。selector 支持 CSS 字符串或 role/label/placeholder/testId/title/alt/text 对象，并可用 fallbackSelectors 回退。示例：{"actions":[{"id":"h","action":"extract","params":{"selector":{"role":"heading","name":"Welcome"},"mode":"text"}}],"dryRun":false}。何时不用：只需校验 DSL 时用 cvs_bot_plan；只需保存缓存会话时用 cvs_browser_save_state。extract 普通文本可用，敏感字段脱敏；type.text 永不返回。dryRun 默认 true。传 sessionId 的缓存会话路径不会按 saveState 自动保存，请调用 cvs_browser_save_state；一次性 Bot 路径才使用 saveState。副作用：dryRun=false 才操作页面、写历史与截图；默认 dry-run 只校验并返回 planned steps。失败下一步：先看 result.steps 的 errorCode，修正动作或用 cvs_bot_plan 校验后重试。',
      inputSchema: {
        type: 'object',
        properties: {
          root: rootProperty(),
          sessionId: { type: 'string', description: 'Optional cached session from cvs_browser_session_open.' },
          actions: actionsSchema(),
          dryRun: dryRunProperty(),
          profileName: profileProperty(),
          headless: { type: 'boolean', default: true },
          saveState: { type: 'boolean', default: true },
          storageStatePath: { type: ['string', 'null'] },
          allowPrivateNetwork: { type: 'boolean', default: false },
          timeoutMs: { type: 'integer', minimum: 1, maximum: 300000, default: 30000 },
          retries: { type: 'integer', minimum: 0, maximum: 3, default: 0 },
        },
        required: ['actions'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      run: (args, context = {}) => runSafely(async () => {
        rejectUnknownArgs(args, [
          'root', 'sessionId', 'actions', 'dryRun', 'profileName', 'headless', 'saveState',
          'storageStatePath', 'allowPrivateNetwork', 'timeoutMs', 'retries',
        ]);
        const resolvedRoot = resolveRoot(args);
        const dryRun = booleanArg(args, 'dryRun', true);
        const actions = args.actions;
        const timeoutMs = numberArg(args, 'timeoutMs', { min: 1, max: 600000, integer: true, defaultValue: 30000 });
        const retries = numberArg(args, 'retries', { min: 0, max: 3, integer: true, defaultValue: 0 });
        const sessionId = stringArg(args, 'sessionId');
        const cached = sessionId ? requireCachedSession(resolvedRoot, sessionId) : null;
        const session = cached?.session || null;
        const allowPrivateNetwork = cached?.meta.allowPrivateNetwork ?? booleanArg(args, 'allowPrivateNetwork', false);
        const storageStatePath = stringArg(args, 'storageStatePath');
        const task = {
          version: 1,
          apply: !dryRun,
          name: 'mcp-browser-act',
          profileName: session?.profileName || profileNameArg(args),
          headless: session?.headless ?? booleanArg(args, 'headless', true),
          saveState: booleanArg(args, 'saveState', true),
          storageStatePath: storageStatePath ? resolvePath(resolvedRoot, storageStatePath, 'storageStatePath') : null,
          allowPrivateNetwork,
          timeoutMs,
          retries,
          steps: actions,
        };
        const validated = await validateTask(task, resolvedRoot);
        const api = await getBotApi();
        if (session && !dryRun) {
          const result = await api.runBrowserActions({
            session,
            actions: validated.steps,
            signal: context.signal || null,
            root: resolvedRoot,
            taskName: validated.name,
            retries: validated.retries,
            defaultTimeoutMs: validated.timeoutMs,
            allowPrivateNetwork: validated.allowPrivateNetwork,
          });
          return toolSuccess({ ok: true, result });
        }
        const result = await api.runBrowserBot({
          root: resolvedRoot,
          task: validated,
          signal: context.signal || null,
          allowPrivateNetwork: validated.allowPrivateNetwork,
        });
        return toolSuccess({ ok: true, result });
      }),
    },
    {
      name: 'cvs_browser_save_state',
      description: '把当前浏览器会话的 cookies/localStorage/sessionStorage 保存到 Profile 内。何时用：交互式登录后持久化登录态，尤其是 cvs_browser_act 的缓存会话路径。示例：{"sessionId":"session-1"}。何时不用：只想读取历史或提取页面文本时，用 cvs_browser_history 或 cvs_browser_act。副作用：写本地 storage-state.json 与历史元数据；非破坏性写入，不返回 cookie/value。默认 dry-run：不适用（保存即写盘）。失败下一步：确认 sessionId 仍打开、Profile 目录可写，然后重试。',
      inputSchema: {
        type: 'object',
        properties: {
          root: rootProperty(),
          sessionId: { type: 'string', minLength: 1 },
          outPath: { type: ['string', 'null'], description: 'Optional state output path inside the project root.' },
        },
        required: ['sessionId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run: (args) => runSafely(async () => {
        rejectUnknownArgs(args, ['root', 'sessionId', 'outPath']);
        const resolvedRoot = resolveRoot(args);
        const sessionId = stringArg(args, 'sessionId', { required: true });
        requireCachedSession(resolvedRoot, sessionId);
        const outPath = stringArg(args, 'outPath');
        const api = await getBrowserApi();
        const result = await api.saveBrowserSession({
          root: resolvedRoot,
          sessionId,
          outPath: outPath ? resolvePath(resolvedRoot, outPath, 'outPath') : null,
        });
        return toolSuccess(publicSave(result));
      }),
    },
    {
      name: 'cvs_browser_history',
      description: '读取命名 Profile 的元数据历史（动作、URL、状态、耗时、产物），并报告损坏行数。何时用：审计浏览器/Bot 操作或排查失败。示例：{"profileName":"default","limit":20}。何时不用：需要当前页面内容时，用 cvs_browser_act 的 extract。副作用：无，只读；URL 查询值与片段会被移除。默认 dry-run：不适用（只读）。失败下一步：检查 root/profileName 与 history.jsonl 权限；损坏行已计数并跳过。',
      inputSchema: {
        type: 'object',
        properties: {
          root: rootProperty(),
          profileName: profileProperty(),
          limit: { type: 'integer', minimum: 0, maximum: 1000, default: 100 },
          offset: { type: 'integer', minimum: 0, default: 0 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: (args) => runSafely(async () => {
        rejectUnknownArgs(args, ['root', 'profileName', 'limit', 'offset']);
        const resolvedRoot = resolveRoot(args);
        const profileName = profileNameArg(args);
        const limit = numberArg(args, 'limit', { min: 0, max: 1000, integer: true, defaultValue: 100 });
        const offset = numberArg(args, 'offset', { min: 0, integer: true, defaultValue: 0 });
        const api = await getBrowserApi();
        const result = await api.readBrowserHistory({ root: resolvedRoot, profileName, limit, offset });
        return toolSuccess(publicHistory(result));
      }),
    },
    {
      name: 'cvs_bot_plan',
      description: '校验 BrowserBotTask v1 并返回规范化任务与 errors，绝不启动浏览器或写文件。何时用：执行前 dry-run 检查动作 DSL、智能 locator/回退链、select/press、assert/inspect、secret env 引用、Profile、URL 与路径。示例：{"task":{"version":1,"name":"check","profileName":"default","steps":[{"id":"nav","action":"navigate","params":{"url":"https://example.test/"}}]}}。何时不用：需要实际执行时，用 cvs_bot_run 并显式 dryRun=false。副作用：无；type 文本在返回中脱敏，extract 普通文本可用、敏感字段脱敏。默认 dry-run：始终开启。失败下一步：按 errors 逐项修正后再次调用 cvs_bot_plan。',
      inputSchema: {
        type: 'object',
        properties: { root: rootProperty(), task: taskSchema() },
        required: ['task'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: (args) => runSafely(async () => {
        rejectUnknownArgs(args, ['root', 'task']);
        const resolvedRoot = resolveRoot(args);
        if (!args.task || typeof args.task !== 'object' || Array.isArray(args.task)) {
          const error = usageError('task is required', 'E_BOT_TASK');
          error.errors = [{ path: '$', message: 'task must be an object' }];
          throw error;
        }
        const validated = await validateTask(args.task, resolvedRoot);
        return toolSuccess({ ok: true, result: validated, errors: [] });
      }),
    },
    {
      name: 'cvs_bot_run',
      description: '校验并运行完整 BrowserBotTask v1。何时用：需要可重试的多步浏览器自动化。示例：{"task":{"version":1,"name":"demo","profileName":"default","steps":[{"id":"nav","action":"navigate","params":{"url":"https://example.test/"}}]},"dryRun":false}。何时不用：仅校验时用 cvs_bot_plan；单次简单动作用 cvs_browser_act。extract 普通文本可用、敏感字段脱敏；type.text 字面量与 env 引用值永不返回。dryRun 默认 true。副作用：默认 dry-run 只返回 planned steps；仅 dryRun=false 才启动浏览器、操作页面、写历史/状态/截图。失败下一步：查看 result.status/steps.errorCode，修正任务后用 cvs_bot_plan 复核再执行。',
      inputSchema: {
        type: 'object',
        properties: { root: rootProperty(), task: taskSchema(), dryRun: dryRunProperty() },
        required: ['task'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      run: (args, context = {}) => runSafely(async () => {
        rejectUnknownArgs(args, ['root', 'task', 'dryRun']);
        const resolvedRoot = resolveRoot(args);
        const dryRun = booleanArg(args, 'dryRun', true);
        if (!args.task || typeof args.task !== 'object' || Array.isArray(args.task)) {
          const error = usageError('task is required', 'E_BOT_TASK');
          error.errors = [{ path: '$', message: 'task must be an object' }];
          throw error;
        }
        const task = await validateTask({ ...args.task, apply: !dryRun }, resolvedRoot);
        const api = await getBotApi();
        const result = await api.runBrowserBot({
          root: resolvedRoot,
          task,
          signal: context.signal || null,
          allowPrivateNetwork: task.allowPrivateNetwork,
        });
        return toolSuccess({ ok: true, result });
      }),
    },
  ];

  return tools;
}
