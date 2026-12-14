const ACTIONS = new Set(['navigate', 'click', 'type', 'extract', 'screenshot', 'wait', 'back', 'forward', 'assert', 'inspect', 'select', 'press']);
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

export function createDefaultTask({ profileName = 'default' } = {}) {
  return {
    version: 1,
    apply: false,
    name: '示例任务',
    profileName,
    headless: true,
    saveState: true,
    storageStatePath: null,
    allowPrivateNetwork: false,
    timeoutMs: 30000,
    retries: 0,
    steps: [
      {
        id: 'open-page',
        action: 'navigate',
        params: { url: 'https://example.com', timeoutMs: 30000, waitUntil: 'domcontentloaded' },
      },
      {
        id: 'read-heading',
        action: 'extract',
        params: { selector: 'h1', mode: 'text', timeoutMs: 30000 },
      },
    ],
  };
}

function isLocator(value) {
  if (typeof value === 'string') return Boolean(value.trim()) && value.length <= 4096;
  if (!isObject(value)) return false;
  const strategies = ['css', 'role', 'label', 'placeholder', 'testId', 'title', 'alt', 'text'];
  const present = strategies.filter((key) => Object.hasOwn(value, key));
  if (present.length !== 1) return false;
  if (Object.keys(value).some((key) => ![...strategies, 'name', 'exact'].includes(key))) return false;
  if (typeof value[present[0]] !== 'string' || !value[present[0]].trim()) return false;
  if (Object.hasOwn(value, 'name') && (present[0] !== 'role' || typeof value.name !== 'string' || !value.name.trim())) return false;
  if (Object.hasOwn(value, 'exact') && typeof value.exact !== 'boolean') return false;
  if (Object.hasOwn(value, 'exact') && ['css', 'testId'].includes(present[0])) return false;
  return true;
}

function isSecretText(value) {
  return typeof value === 'string' || (isObject(value)
    && Object.keys(value).length === 1
    && typeof value.env === 'string'
    && /^[A-Z_][A-Z0-9_]{0,127}$/.test(value.env));
}

function validateStep(step, index, errors) {
  const at = `steps[${index}]`;
  if (!isObject(step)) {
    errors.push({ path: at, message: '每一步必须是对象。' });
    return;
  }
  if (typeof step.id !== 'string' || !STEP_ID_RE.test(step.id)) errors.push({ path: `${at}.id`, message: '步骤标识需以字母或数字开头，仅含字母、数字、下划线或连字符。' });
  if (typeof step.action !== 'string' || !ACTIONS.has(step.action)) errors.push({ path: `${at}.action`, message: '步骤类型不受支持。' });
  if (!isObject(step.params)) errors.push({ path: `${at}.params`, message: '步骤参数必须是对象。' });
  if (!isObject(step.params)) return;

  const params = step.params;
  if (step.action === 'navigate') {
    let valid = false;
    try {
      const url = new URL(params.url);
      valid = ['http:', 'https:', 'about:'].includes(url.protocol) && (url.protocol !== 'about:' || url.href === 'about:blank');
    } catch { /* reported below */ }
    if (!valid) errors.push({ path: `${at}.params.url`, message: '请输入 http、https 或 about:blank 地址。' });
  }
  const locatorActions = ['click', 'type', 'extract', 'wait', 'assert', 'select', 'press'];
  if (locatorActions.includes(step.action)) {
    const optionalSelector = ['extract', 'wait', 'press'].includes(step.action) || (step.action === 'assert' && ['title', 'url'].includes(params.mode));
    if (!optionalSelector && !isLocator(params.selector)) errors.push({ path: `${at}.params.selector`, message: '请填写 CSS 选择器或智能定位对象。' });
    if (optionalSelector && params.selector != null && !isLocator(params.selector)) errors.push({ path: `${at}.params.selector`, message: '定位格式不正确。' });
    if (params.fallbackSelectors !== undefined) {
      if (!Array.isArray(params.fallbackSelectors) || params.fallbackSelectors.length > 8 || !params.fallbackSelectors.every(isLocator)) {
        errors.push({ path: `${at}.params.fallbackSelectors`, message: '回退定位需为最多 8 个合法定位。' });
      }
    }
  }
  if (step.action === 'type' && !isSecretText(params.text)) errors.push({ path: `${at}.params.text`, message: '要输入的内容必须是文本或 {env:"CVS_SECRET_NAME"} 引用。' });
  if (step.action === 'screenshot' && (typeof params.outPath !== 'string' || !params.outPath.trim())) errors.push({ path: `${at}.params.outPath`, message: '请填写截图保存位置。' });
  if (step.action === 'extract' && params.mode !== undefined && !['text', 'html', 'value'].includes(params.mode)) errors.push({ path: `${at}.params.mode`, message: '提取方式仅支持 text、html 或 value。' });
  if (step.action === 'assert') {
    if (!['visible', 'hidden', 'text', 'value', 'html', 'attribute', 'title', 'url', 'count'].includes(params.mode || 'visible')) errors.push({ path: `${at}.params.mode`, message: '断言方式不正确。' });
    if ((params.expected === undefined) === (params.contains === undefined) && !['visible', 'hidden'].includes(params.mode || 'visible')) errors.push({ path: `${at}.params`, message: '内容断言需且仅需 expected 或 contains。' });
    if (params.mode === 'attribute' && typeof params.attribute !== 'string') errors.push({ path: `${at}.params.attribute`, message: '属性断言需填写属性名。' });
    if (params.mode === 'count' && (!Number.isInteger(params.expected) || params.expected < 0)) errors.push({ path: `${at}.params.expected`, message: '数量断言需为非负整数。' });
  }
  if (step.action === 'select') {
    const strategies = ['value', 'label', 'index'].filter((key) => params[key] !== undefined);
    if (strategies.length !== 1) errors.push({ path: `${at}.params`, message: '下拉选择需且仅需 value、label 或 index。' });
    if (params.index !== undefined && (!Number.isInteger(params.index) || params.index < 0)) errors.push({ path: `${at}.params.index`, message: '下拉索引需为非负整数。' });
  }
  if (step.action === 'press' && (typeof params.key !== 'string' || !params.key.trim())) errors.push({ path: `${at}.params.key`, message: '键盘按键不能为空。' });
  if (step.action === 'inspect') {
    if (params.networkLimit !== undefined && (!Number.isInteger(params.networkLimit) || params.networkLimit < 0 || params.networkLimit > 200)) errors.push({ path: `${at}.params.networkLimit`, message: '网络证据上限为 0–200。' });
    if (params.consoleLimit !== undefined && (!Number.isInteger(params.consoleLimit) || params.consoleLimit < 0 || params.consoleLimit > 100)) errors.push({ path: `${at}.params.consoleLimit`, message: '控制台证据上限为 0–100。' });
  }
}

export function validateTaskDraft(input) {
  const errors = [];
  if (!isObject(input)) return { ok: false, errors: [{ path: '$', message: '任务配置必须是对象。' }], value: null };
  const value = clone(input);

  if (value.version !== 1) errors.push({ path: 'version', message: '任务配置版本必须为 1。' });
  if (typeof value.apply !== 'boolean') errors.push({ path: 'apply', message: '请选择预演或正式执行。' });
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80) errors.push({ path: 'name', message: '任务名称需为 1–80 个字符。' });
  if (typeof value.profileName !== 'string' || !PROFILE_NAME_RE.test(value.profileName)) errors.push({ path: 'profileName', message: 'Profile 名称需为小写字母、数字或连字符，最多 64 位。' });
  for (const key of ['headless', 'saveState', 'allowPrivateNetwork']) {
    if (typeof value[key] !== 'boolean') errors.push({ path: key, message: '该选项必须为 true 或 false。' });
  }
  if (value.storageStatePath !== null && (typeof value.storageStatePath !== 'string' || !value.storageStatePath.trim())) errors.push({ path: 'storageStatePath', message: '登录态路径需为 null 或非空文本。' });
  if (!Number.isInteger(value.timeoutMs) || value.timeoutMs < 1000 || value.timeoutMs > 300000) errors.push({ path: 'timeoutMs', message: '超时时间需为 1000–300000 毫秒。' });
  if (!Number.isInteger(value.retries) || value.retries < 0 || value.retries > 3) errors.push({ path: 'retries', message: '重试次数需为 0–3 的整数。' });

  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > 100) {
    errors.push({ path: 'steps', message: '任务需包含 1–100 个步骤。' });
  } else {
    const ids = new Set();
    value.steps.forEach((step, index) => {
      validateStep(step, index, errors);
      if (step && typeof step.id === 'string') {
        if (ids.has(step.id)) errors.push({ path: `steps[${index}].id`, message: '步骤标识不能重复。' });
        ids.add(step.id);
      }
    });
  }
  return { ok: errors.length === 0, errors, value: errors.length === 0 ? value : null };
}

export function parseTaskDraft(text) {
  let value;
  try { value = JSON.parse(String(text || '')); }
  catch (error) { return { ok: false, errors: [{ path: '$', message: `JSON 格式不正确：${error.message}` }], value: null }; }
  return validateTaskDraft(value);
}

export function planTaskDraft(task, { runId = `preview-${Date.now()}`, createdAt = new Date().toISOString() } = {}) {
  return {
    runId,
    projectId: null,
    taskName: task.name,
    profileName: task.profileName,
    status: 'done',
    createdAt,
    startedAt: null,
    finishedAt: createdAt,
    attempt: 1,
    retryOf: null,
    preview: true,
    steps: task.steps.map((step) => ({
      id: step.id,
      action: step.action,
      status: 'skipped',
      attempts: 0,
      startedAt: null,
      finishedAt: null,
      durationMs: 0,
      output: { planned: true },
      errorCode: null,
      errorMessage: null,
    })),
  };
}

export function stepStatusLabel(step = {}) {
  const attempts = Number(step.attempts) || 0;
  const suffix = attempts > 1 ? ` · 尝试 ${attempts} 次` : '';
  switch (step.status) {
    case 'done': return `已完成${suffix}`;
    case 'failed': return `失败${suffix}`;
    case 'cancelled': return '已取消';
    case 'skipped': return '已跳过';
    case 'running': return `进行中${suffix}`;
    case 'queued': return '等待中';
    default: return '等待中';
  }
}
