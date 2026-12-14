/** Structured, deterministic Playwright locators with bounded fallback chains. */
const STRATEGIES = Object.freeze(['css', 'role', 'label', 'placeholder', 'testId', 'title', 'alt', 'text']);
const STRATEGY_SET = new Set(STRATEGIES);
const EXACT_STRATEGIES = new Set(['role', 'label', 'placeholder', 'title', 'alt', 'text']);
const MAX_LOCATOR_CHARS = 4096;
const MAX_FALLBACKS = 8;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function addError(errors, pathName, message) {
  errors.push({ path: pathName, message });
}

function readText(value, errors, pathName, { max = MAX_LOCATOR_CHARS } = {}) {
  if (typeof value !== 'string' || !value.trim()) {
    addError(errors, pathName, 'must be a non-empty string');
    return '';
  }
  if (value.length > max) addError(errors, pathName, `must be at most ${max} characters`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    addError(errors, pathName, 'must not contain control characters');
  }
  return value;
}

export function validateLocatorSpec(input, errors, pathName = 'selector') {
  if (typeof input === 'string') {
    const value = readText(input, errors, pathName);
    return value;
  }
  if (!isPlainObject(input)) {
    addError(errors, pathName, 'must be a CSS selector string or a locator object');
    return null;
  }
  const keys = Object.keys(input);
  for (const key of keys) {
    if (![...STRATEGIES, 'name', 'exact'].includes(key)) addError(errors, `${pathName}.${key}`, 'is not allowed');
  }
  const present = STRATEGIES.filter((key) => Object.hasOwn(input, key));
  if (present.length !== 1) {
    addError(errors, pathName, `must contain exactly one of: ${STRATEGIES.join(', ')}`);
    return null;
  }
  const strategy = present[0];
  const output = {};
  output[strategy] = readText(input[strategy], errors, `${pathName}.${strategy}`, {
    max: strategy === 'role' || strategy === 'testId' ? 160 : MAX_LOCATOR_CHARS,
  });
  if (Object.hasOwn(input, 'name')) {
    if (strategy !== 'role') addError(errors, `${pathName}.name`, 'is only allowed with role');
    else output.name = readText(input.name, errors, `${pathName}.name`);
  }
  if (Object.hasOwn(input, 'exact')) {
    if (!EXACT_STRATEGIES.has(strategy)) addError(errors, `${pathName}.exact`, `is not supported for ${strategy}`);
    else if (typeof input.exact !== 'boolean') addError(errors, `${pathName}.exact`, 'must be a boolean');
    else output.exact = input.exact;
  } else if (EXACT_STRATEGIES.has(strategy)) {
    output.exact = false;
  }
  return output;
}

function quote(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n\t]/g, ' ');
}

export function describeLocator(spec) {
  if (typeof spec === 'string') return spec;
  if (!isPlainObject(spec)) return '[invalid-locator]';
  const strategy = STRATEGIES.find((key) => Object.hasOwn(spec, key));
  if (!strategy) return '[invalid-locator]';
  if (strategy === 'css') return String(spec.css);
  if (strategy === 'testId') return `testId=${quote(spec.testId)}`;
  const name = Object.hasOwn(spec, 'name') ? `[name="${quote(spec.name)}"]` : '';
  const exact = spec.exact === true ? '[exact]' : '';
  return `${strategy}="${quote(spec[strategy])}"${name}${exact}`;
}

export function validateFallbackLocators(input, errors, pathName = 'fallbackSelectors') {
  if (!Array.isArray(input)) {
    addError(errors, pathName, 'must be an array');
    return [];
  }
  if (input.length > MAX_FALLBACKS) addError(errors, pathName, `must contain at most ${MAX_FALLBACKS} locators`);
  const output = [];
  const seen = new Set();
  input.forEach((candidate, index) => {
    const candidatePath = `${pathName}[${index}]`;
    const normalized = validateLocatorSpec(candidate, errors, candidatePath);
    if (!normalized) return;
    const description = describeLocator(normalized);
    if (seen.has(description)) addError(errors, candidatePath, 'must be unique within the fallback chain');
    seen.add(description);
    output.push(normalized);
  });
  return output;
}

export function resolveLocator(page, spec) {
  if (typeof spec === 'string') return page.locator(spec);
  if (!isPlainObject(spec)) throw new Error('invalid locator');
  if (spec.css) return page.locator(spec.css);
  if (spec.role) return page.getByRole(spec.role, { name: spec.name, exact: spec.exact === true });
  if (spec.label) return page.getByLabel(spec.label, { exact: spec.exact === true });
  if (spec.placeholder) return page.getByPlaceholder(spec.placeholder, { exact: spec.exact === true });
  if (spec.testId) return page.getByTestId(spec.testId);
  if (spec.title) return page.getByTitle(spec.title, { exact: spec.exact === true });
  if (spec.alt) return page.getByAltText(spec.alt, { exact: spec.exact === true });
  if (spec.text) return page.getByText(spec.text, { exact: spec.exact === true });
  throw new Error('invalid locator');
}

function locatorError() {
  const error = new Error('no locator in the fallback chain matched the page');
  error.code = 'E_BROWSER_ACTION';
  error.reason = 'locator-fallback-exhausted';
  return error;
}

export async function resolveActionLocator(page, selector, fallbackSelectors = [], { timeoutMs = 30000, state = 'attached' } = {}) {
  const candidates = [selector, ...(Array.isArray(fallbackSelectors) ? fallbackSelectors : [])]
    .filter((candidate) => candidate != null);
  if (!candidates.length) throw locatorError();
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 1);
  let lastError = null;
  for (let index = 0; index < candidates.length; index += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const slices = candidates.length - index;
    const timeout = index === candidates.length - 1 ? remaining : Math.max(1, Math.floor(remaining / slices));
    try {
      const locator = resolveLocator(page, candidates[index]).first();
      await locator.waitFor({ state, timeout });
      return { locator, selector: describeLocator(candidates[index]) };
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError?.name === 'TimeoutError' || lastError?.code === 'E_BROWSER_ACTION') throw locatorError();
  throw locatorError();
}
