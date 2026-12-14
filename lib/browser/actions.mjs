import path from 'node:path';
import { isIP } from 'node:net';
import { PROFILE_NAME_RE, isPrivateNetworkAddress } from './index.mjs';
import { validateLocatorSpec, validateFallbackLocators, describeLocator } from './locator.mjs';
import { validateSecretReference } from './secrets.mjs';

export const BROWSER_ACTIONS = Object.freeze([
  'navigate',
  'click',
  'type',
  'extract',
  'screenshot',
  'wait',
  'back',
  'forward',
  'assert',
  'inspect',
  'select',
  'press',
]);

const ACTION_SET = new Set(BROWSER_ACTIONS);
const TASK_KEYS = new Set([
  'version', 'apply', 'name', 'profileName', 'headless', 'saveState',
  'storageStatePath', 'allowPrivateNetwork', 'timeoutMs', 'retries', 'steps',
]);
const ACTION_KEYS = {
  navigate: new Set(['url', 'timeoutMs', 'waitUntil']),
  click: new Set(['selector', 'fallbackSelectors', 'timeoutMs', 'button', 'clickCount']),
  type: new Set(['selector', 'fallbackSelectors', 'text', 'timeoutMs', 'clear', 'delayMs']),
  extract: new Set(['selector', 'fallbackSelectors', 'mode', 'timeoutMs']),
  screenshot: new Set(['outPath', 'fullPage', 'timeoutMs']),
  wait: new Set(['selector', 'fallbackSelectors', 'state', 'timeoutMs', 'urlPattern']),
  back: new Set(['timeoutMs']),
  forward: new Set(['timeoutMs']),
  assert: new Set([
    'selector', 'fallbackSelectors', 'mode', 'attribute', 'expected', 'contains',
    'trim', 'caseSensitive', 'timeoutMs',
  ]),
  inspect: new Set([
    'networkLimit', 'consoleLimit', 'urlPattern', 'method', 'status',
    'resourceType', 'clear', 'timeoutMs',
  ]),
  select: new Set(['selector', 'fallbackSelectors', 'value', 'label', 'index', 'timeoutMs']),
  press: new Set(['selector', 'fallbackSelectors', 'key', 'timeoutMs']),
};

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function error(errors, pathName, message) {
  errors.push({ path: pathName, message });
}

function readBoolean(value, fallback, errors, pathName) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    error(errors, pathName, 'must be a boolean');
    return fallback;
  }
  return value;
}

function readTimeout(value, fallback, errors, pathName) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > 300000) {
    error(errors, pathName, 'must be an integer between 1 and 300000');
    return fallback;
  }
  return value;
}

function readString(value, errors, pathName, { allowEmpty = false, max = 4096 } = {}) {
  if (typeof value !== 'string') {
    error(errors, pathName, 'must be a string');
    return '';
  }
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) {
    error(errors, pathName, 'must not be empty');
  }
  if (value.length > max) {
    error(errors, pathName, `must be at most ${max} characters`);
  }
  return value;
}

function readLocator(value, errors, pathName, { optional = false } = {}) {
  if (optional && (value === undefined || value === null)) return null;
  return validateLocatorSpec(value, errors, pathName);
}

function readFallbackLocators(params, errors, paramsPath) {
  if (params.fallbackSelectors === undefined) return;
  params.fallbackSelectors = validateFallbackLocators(params.fallbackSelectors, errors, `${paramsPath}.fallbackSelectors`);
  if (params.selector == null && params.fallbackSelectors.length) {
    error(errors, `${paramsPath}.fallbackSelectors`, 'requires selector');
  } else if (params.selector != null) {
    const primary = describeLocator(params.selector);
    if (params.fallbackSelectors.some((candidate) => describeLocator(candidate) === primary)) {
      error(errors, `${paramsPath}.fallbackSelectors`, 'must not duplicate selector');
    }
  }
}

function readOptionalPrimitive(value, errors, pathName) {
  if (value === undefined) return;
  if (!['string', 'number', 'boolean'].includes(typeof value)) {
    error(errors, pathName, 'must be a string, number or boolean');
  }
}

function validateRelativeOutPath(value, errors, pathName) {
  const raw = readString(value, errors, pathName, { max: 1024 });
  if (!raw) return '';
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('\\\\')) {
    error(errors, pathName, 'must be relative to the run artifact directory');
    return raw;
  }
  const normalized = raw.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (normalized.startsWith('/') || normalized.includes(':') || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    error(errors, pathName, 'must stay inside the run artifact directory');
    return raw;
  }
  return normalized;
}

export function validateBrowserUrl(url, { allowPrivateNetwork = false } = {}) {
  if (typeof url !== 'string' || url.trim().length === 0) {
    return { ok: false, code: 'E_BROWSER_URL', message: 'URL must be a non-empty string' };
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, code: 'E_BROWSER_URL', message: 'URL is not valid' };
  }
  if (parsed.protocol === 'about:' && parsed.href === 'about:blank') {
    return { ok: true, value: parsed.href };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'E_BROWSER_URL', message: 'only http, https and about:blank URLs are allowed' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'E_BROWSER_URL', message: 'URL credentials are not allowed' };
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  const localName = hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local');
  const family = isIP(hostname);
  const privateIp = family ? isPrivateNetworkAddress(hostname) : false;
  if (!allowPrivateNetwork && (localName || privateIp)) {
    return {
      ok: false,
      code: 'E_BROWSER_PRIVATE_NETWORK',
      message: 'private, loopback and link-local URLs require allowPrivateNetwork=true',
    };
  }
  return { ok: true, value: parsed.href };
}

export function validateBrowserEndpoint(endpoint) {
  if (endpoint === null || endpoint === undefined || endpoint === '') {
    return { ok: true, value: null };
  }
  if (typeof endpoint !== 'string') {
    return { ok: false, code: 'E_BROWSER_URL', message: 'endpoint must be a websocket URL string' };
  }
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { ok: false, code: 'E_BROWSER_URL', message: 'endpoint is not a valid URL' };
  }
  if (parsed.protocol !== 'ws:') {
    return { ok: false, code: 'E_BROWSER_URL', message: 'endpoint must use ws' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'E_BROWSER_URL', message: 'endpoint must not contain credentials' };
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  if (!loopback) {
    return { ok: false, code: 'E_BROWSER_URL', message: 'endpoint host must be loopback' };
  }
  return { ok: true, value: parsed.href };
}

function rejectUnknownKeys(object, allowed, errors, pathName) {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) error(errors, `${pathName}.${key}`, 'is not allowed');
  }
}

function normalizeAction(input, index, errors, allowPrivateNetwork) {
  const pathName = `steps[${index}]`;
  if (!isPlainObject(input)) {
    error(errors, pathName, 'must be an object');
    return null;
  }
  rejectUnknownKeys(input, new Set(['id', 'action', 'params']), errors, pathName);
  const id = readString(input.id, errors, `${pathName}.id`, { max: 80 });
  if (id && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    error(errors, `${pathName}.id`, 'must contain only letters, numbers, dot, underscore or hyphen');
  }
  const action = input.action;
  if (typeof action !== 'string' || !ACTION_SET.has(action)) {
    error(errors, `${pathName}.action`, `must be one of: ${BROWSER_ACTIONS.join(', ')}`);
    return null;
  }
  if (!isPlainObject(input.params)) {
    error(errors, `${pathName}.params`, 'must be an object');
    return null;
  }
  const params = { ...input.params };
  const paramsPath = `${pathName}.params`;
  rejectUnknownKeys(params, ACTION_KEYS[action], errors, paramsPath);
  params.timeoutMs = readTimeout(params.timeoutMs, undefined, errors, `${paramsPath}.timeoutMs`);

  switch (action) {
    case 'navigate': {
      params.url = readString(params.url, errors, `${paramsPath}.url`, { max: 8192 });
      if (params.url) {
        const checked = validateBrowserUrl(params.url, { allowPrivateNetwork });
        if (!checked.ok) error(errors, `${paramsPath}.url`, checked.message);
      }
      if (params.waitUntil === undefined) params.waitUntil = 'domcontentloaded';
      if (!['load', 'domcontentloaded', 'networkidle'].includes(params.waitUntil)) {
        error(errors, `${paramsPath}.waitUntil`, 'must be load, domcontentloaded or networkidle');
      }
      break;
    }
    case 'click': {
      params.selector = readLocator(params.selector, errors, `${paramsPath}.selector`);
      readFallbackLocators(params, errors, paramsPath);
      if (params.button === undefined) params.button = 'left';
      if (!['left', 'right', 'middle'].includes(params.button)) {
        error(errors, `${paramsPath}.button`, 'must be left, right or middle');
      }
      if (params.clickCount === undefined) params.clickCount = 1;
      if (!Number.isInteger(params.clickCount) || params.clickCount < 1 || params.clickCount > 3) {
        error(errors, `${paramsPath}.clickCount`, 'must be an integer between 1 and 3');
      }
      break;
    }
    case 'type': {
      params.selector = readLocator(params.selector, errors, `${paramsPath}.selector`);
      readFallbackLocators(params, errors, paramsPath);
      params.text = validateSecretReference(params.text, errors, `${paramsPath}.text`);
      if (params.clear === undefined) params.clear = true;
      if (typeof params.clear !== 'boolean') error(errors, `${paramsPath}.clear`, 'must be a boolean');
      if (params.delayMs === undefined) params.delayMs = 0;
      if (!Number.isInteger(params.delayMs) || params.delayMs < 0 || params.delayMs > 5000) {
        error(errors, `${paramsPath}.delayMs`, 'must be an integer between 0 and 5000');
      }
      break;
    }
    case 'extract': {
      params.selector = readLocator(params.selector, errors, `${paramsPath}.selector`, { optional: true });
      readFallbackLocators(params, errors, paramsPath);
      if (params.mode === undefined) params.mode = 'text';
      if (!['text', 'html', 'value'].includes(params.mode)) {
        error(errors, `${paramsPath}.mode`, 'must be text, html or value');
      }
      break;
    }
    case 'screenshot': {
      params.outPath = validateRelativeOutPath(params.outPath, errors, `${paramsPath}.outPath`);
      if (params.fullPage === undefined) params.fullPage = false;
      if (typeof params.fullPage !== 'boolean') error(errors, `${paramsPath}.fullPage`, 'must be a boolean');
      break;
    }
    case 'wait': {
      params.selector = readLocator(params.selector, errors, `${paramsPath}.selector`, { optional: true });
      readFallbackLocators(params, errors, paramsPath);
      if (params.state === undefined) params.state = 'visible';
      if (!['visible', 'hidden', 'attached', 'detached'].includes(params.state)) {
        error(errors, `${paramsPath}.state`, 'must be visible, hidden, attached or detached');
      }
      if (params.urlPattern !== undefined && params.urlPattern !== null) {
        params.urlPattern = readString(params.urlPattern, errors, `${paramsPath}.urlPattern`, { max: 4096 });
      } else {
        params.urlPattern = null;
      }
      break;
    }
    case 'assert': {
      params.selector = readLocator(params.selector, errors, `${paramsPath}.selector`, { optional: true });
      readFallbackLocators(params, errors, paramsPath);
      if (params.mode === undefined) params.mode = 'visible';
      if (!['title', 'url'].includes(params.mode) && params.selector == null) {
        error(errors, `${paramsPath}.selector`, 'is required for this assertion mode');
      }
      if (!['visible', 'hidden', 'text', 'value', 'html', 'attribute', 'title', 'url', 'count'].includes(params.mode)) {
        error(errors, `${paramsPath}.mode`, 'must be visible, hidden, text, value, html, attribute, title, url or count');
      }
      readOptionalPrimitive(params.expected, errors, `${paramsPath}.expected`);
      if (params.contains !== undefined) readString(params.contains, errors, `${paramsPath}.contains`, { allowEmpty: true, max: 4096 });
      if (params.attribute !== undefined) readString(params.attribute, errors, `${paramsPath}.attribute`, { max: 160 });
      if (params.trim === undefined) params.trim = true;
      if (typeof params.trim !== 'boolean') error(errors, `${paramsPath}.trim`, 'must be a boolean');
      if (params.caseSensitive === undefined) params.caseSensitive = false;
      if (typeof params.caseSensitive !== 'boolean') error(errors, `${paramsPath}.caseSensitive`, 'must be a boolean');
      const contentMode = ['text', 'value', 'html', 'attribute', 'title', 'url'].includes(params.mode);
      if (contentMode && (params.expected === undefined) === (params.contains === undefined)) {
        error(errors, `${paramsPath}`, 'content assertions require exactly one of expected or contains');
      }
      if (params.mode === 'attribute' && !params.attribute) error(errors, `${paramsPath}.attribute`, 'is required for attribute assertions');
      if (params.mode === 'count') {
        if (!Number.isInteger(params.expected) || params.expected < 0) error(errors, `${paramsPath}.expected`, 'must be a non-negative integer for count assertions');
      }
      if (['visible', 'hidden'].includes(params.mode) && (params.expected !== undefined || params.contains !== undefined)) {
        error(errors, `${paramsPath}`, 'visibility assertions do not accept expected or contains');
      }
      break;
    }
    case 'inspect': {
      if (params.networkLimit === undefined) params.networkLimit = 50;
      if (!Number.isInteger(params.networkLimit) || params.networkLimit < 0 || params.networkLimit > 200) {
        error(errors, `${paramsPath}.networkLimit`, 'must be an integer between 0 and 200');
      }
      if (params.consoleLimit === undefined) params.consoleLimit = 50;
      if (!Number.isInteger(params.consoleLimit) || params.consoleLimit < 0 || params.consoleLimit > 100) {
        error(errors, `${paramsPath}.consoleLimit`, 'must be an integer between 0 and 100');
      }
      if (params.urlPattern !== undefined) readString(params.urlPattern, errors, `${paramsPath}.urlPattern`, { max: 4096 });
      if (params.method !== undefined) {
        params.method = String(params.method).toUpperCase();
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(params.method)) {
          error(errors, `${paramsPath}.method`, 'is not a supported HTTP method');
        }
      }
      if (params.status !== undefined && (!Number.isInteger(params.status) || params.status < 100 || params.status > 599)) {
        error(errors, `${paramsPath}.status`, 'must be an integer between 100 and 599');
      }
      if (params.resourceType !== undefined) readString(params.resourceType, errors, `${paramsPath}.resourceType`, { max: 64 });
      if (params.clear === undefined) params.clear = false;
      if (typeof params.clear !== 'boolean') error(errors, `${paramsPath}.clear`, 'must be a boolean');
      break;
    }
    case 'select': {
      params.selector = readLocator(params.selector, errors, `${paramsPath}.selector`);
      readFallbackLocators(params, errors, paramsPath);
      const strategies = ['value', 'label', 'index'].filter((key) => params[key] !== undefined);
      if (strategies.length !== 1) error(errors, `${paramsPath}`, 'select requires exactly one of value, label or index');
      if (params.value !== undefined) {
        if (typeof params.value === 'string') {
          if (params.value.length > 4096) error(errors, `${paramsPath}.value`, 'must be at most 4096 characters');
        } else if (Array.isArray(params.value)) {
          if (params.value.length < 1 || params.value.length > 100 || params.value.some((item) => typeof item !== 'string' || item.length > 4096)) {
            error(errors, `${paramsPath}.value`, 'must contain between 1 and 100 strings of at most 4096 characters');
          }
        } else {
          error(errors, `${paramsPath}.value`, 'must be a string or an array of strings');
        }
      }
      if (params.label !== undefined) readString(params.label, errors, `${paramsPath}.label`, { max: 4096 });
      if (params.index !== undefined && (!Number.isInteger(params.index) || params.index < 0 || params.index > 10000)) {
        error(errors, `${paramsPath}.index`, 'must be an integer between 0 and 10000');
      }
      break;
    }
    case 'press': {
      params.selector = readLocator(params.selector, errors, `${paramsPath}.selector`, { optional: true });
      readFallbackLocators(params, errors, paramsPath);
      params.key = readString(params.key, errors, `${paramsPath}.key`, { max: 64 });
      break;
    }
    case 'back':
    case 'forward':
      break;
    default:
      break;
  }
  if (params.timeoutMs === undefined) delete params.timeoutMs;
  return { id, action, params };
}

export function validateBrowserActions(input, { allowPrivateNetwork = false } = {}) {
  const errors = [];
  if (!Array.isArray(input)) {
    error(errors, 'steps', 'must be an array');
    return { ok: false, errors, value: [] };
  }
  if (input.length < 1 || input.length > 100) {
    error(errors, 'steps', 'must contain between 1 and 100 actions');
  }
  const ids = new Set();
  const steps = [];
  input.forEach((action, index) => {
    const normalized = normalizeAction(action, index, errors, allowPrivateNetwork);
    if (!normalized) return;
    if (ids.has(normalized.id)) error(errors, `steps[${index}].id`, 'must be unique');
    ids.add(normalized.id);
    if (normalized.action === 'navigate') {
      const checked = validateBrowserUrl(normalized.params.url, { allowPrivateNetwork });
      if (!checked.ok && !errors.some((item) => item.path === `steps[${index}].params.url`)) {
        error(errors, `steps[${index}].params.url`, checked.message);
      }
      if (checked.ok) normalized.params.url = checked.value;
    }
    steps.push(normalized);
  });
  return { ok: errors.length === 0, errors, value: steps };
}

export function validateBrowserTask(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    error(errors, '$', 'task must be an object');
    return { ok: false, errors, value: null };
  }
  rejectUnknownKeys(input, TASK_KEYS, errors, '$');
  const value = {
    version: input.version,
    apply: readBoolean(input.apply, false, errors, 'apply'),
    name: readString(input.name, errors, 'name', { max: 120 }),
    profileName: readString(input.profileName, errors, 'profileName', { max: 64 }),
    headless: readBoolean(input.headless, true, errors, 'headless'),
    saveState: readBoolean(input.saveState, true, errors, 'saveState'),
    storageStatePath: input.storageStatePath ?? null,
    allowPrivateNetwork: readBoolean(input.allowPrivateNetwork, false, errors, 'allowPrivateNetwork'),
    timeoutMs: readTimeout(input.timeoutMs, 30000, errors, 'timeoutMs'),
    retries: input.retries ?? 0,
    steps: [],
  };
  if (value.version !== 1) error(errors, 'version', 'must be 1');
  if (!PROFILE_NAME_RE.test(value.profileName)) {
    error(errors, 'profileName', 'must match /^[a-z0-9][a-z0-9-]{0,63}$/');
  }
  if (value.storageStatePath !== null) {
    value.storageStatePath = readString(value.storageStatePath, errors, 'storageStatePath', { max: 4096 });
  }
  if (!Number.isInteger(value.retries) || value.retries < 0 || value.retries > 3) {
    error(errors, 'retries', 'must be an integer between 0 and 3');
    value.retries = 0;
  }
  const checkedActions = validateBrowserActions(input.steps, { allowPrivateNetwork: value.allowPrivateNetwork });
  errors.push(...checkedActions.errors);
  value.steps = checkedActions.value;
  return { ok: errors.length === 0, errors, value };
}
