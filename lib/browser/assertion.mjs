/** Deterministic page assertions; failures never include the observed value. */
import { describeLocator, resolveActionLocator, resolveLocator } from './locator.mjs';

function assertionError(mode, selector, reason) {
  const error = new Error(`browser assertion failed (${mode}${reason ? `: ${reason}` : ''})`);
  error.code = 'E_BROWSER_ASSERTION';
  error.reason = reason || 'mismatch';
  error.mode = mode;
  error.selector = selector;
  return error;
}

function normalized(value, trim) {
  return typeof value === 'string' && trim ? value.trim() : value;
}

function equalValue(actual, expected, { trim, caseSensitive }) {
  const left = normalized(actual, trim);
  const right = normalized(expected, trim);
  if (typeof left === 'string' && typeof right === 'string' && !caseSensitive) {
    return left.toLocaleLowerCase() === right.toLocaleLowerCase();
  }
  return Object.is(left, right);
}

function containsValue(actual, expected, { trim, caseSensitive }) {
  let left = String(actual ?? '');
  let right = String(expected ?? '');
  if (trim) {
    left = left.trim();
    right = right.trim();
  }
  if (!caseSensitive) {
    left = left.toLocaleLowerCase();
    right = right.toLocaleLowerCase();
  }
  return left.includes(right);
}

export async function runPageAssertion(page, args = {}) {
  const mode = args.mode || 'visible';
  const timeoutMs = args.timeoutMs ?? 30000;
  const selectorDescription = args.selector == null ? null : describeLocator(args.selector);
  const comparison = {
    trim: args.trim !== false,
    caseSensitive: args.caseSensitive === true,
  };
  let locator = null;
  let selector = selectorDescription;
  let actual;
  if (mode === 'count') {
    if (args.selector == null) throw assertionError(mode, selector, 'locator-required');
    const candidates = [args.selector, ...(Array.isArray(args.fallbackSelectors) ? args.fallbackSelectors : [])];
    locator = resolveLocator(page, candidates[0]);
    selector = describeLocator(candidates[0]);
    actual = await locator.count();
    for (let index = 1; index < candidates.length && actual === 0; index += 1) {
      const candidate = resolveLocator(page, candidates[index]);
      const count = await candidate.count();
      if (count > 0) {
        locator = candidate;
        selector = describeLocator(candidates[index]);
        actual = count;
      }
    }
  } else if (mode !== 'title' && mode !== 'url') {
    if (args.selector != null) {
      try {
        const resolved = await resolveActionLocator(page, args.selector, args.fallbackSelectors, {
          timeoutMs,
          state: mode === 'visible' || mode === 'hidden' ? mode : 'attached',
        });
        locator = resolved.locator;
        selector = resolved.selector;
      } catch (error) {
        if (error?.code === 'E_BROWSER_TIMEOUT') throw error;
        throw assertionError(mode, selectorDescription, 'locator-missing');
      }
    }
  }

  if (mode === 'visible' || mode === 'hidden') {
    if (!locator) throw assertionError(mode, selector, 'locator-required');
    return { mode, selector, matched: true };
  }

  if (mode !== 'count') {
    switch (mode) {
      case 'text':
        actual = await locator.textContent({ timeout: timeoutMs });
        break;
      case 'value':
        actual = await locator.inputValue({ timeout: timeoutMs });
        break;
      case 'html':
        actual = await locator.innerHTML({ timeout: timeoutMs });
        break;
      case 'attribute':
        actual = await locator.getAttribute(args.attribute);
        break;
      case 'title':
        actual = await page.title();
        break;
      case 'url':
        actual = page.url();
        break;
      default:
        throw assertionError(mode, selector, 'unsupported-mode');
    }
  }

  const matched = args.expected !== undefined
    ? equalValue(actual, args.expected, comparison)
    : containsValue(actual, args.contains, comparison);
  if (!matched) throw assertionError(mode, selector, 'mismatch');
  return {
    mode,
    selector,
    matched: true,
    ...(args.expected !== undefined ? { expected: args.expected } : {}),
    ...(args.contains !== undefined ? { contains: args.contains } : {}),
  };
}
