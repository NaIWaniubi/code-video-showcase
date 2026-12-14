/** Bounded, metadata-only browser diagnostics for Agent troubleshooting. */
import { redactBrowserUrl } from './history.mjs';

const SECRET_ASSIGNMENT_RE = /((?:cookie|token|password|passwd|secret|authorization|api[_-]?key|access_token|refresh_token|code|state|ticket|SAMLResponse|sig)\s*[=:]\s*)([^\s&;]+)/gi;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi;

function sanitizeDiagnosticText(value, maxLength = 1000) {
  let text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 4000);
  text = text.replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, (url) => redactBrowserUrl(url));
  text = text.replace(BEARER_RE, '$1[redacted]');
  text = text.replace(SECRET_ASSIGNMENT_RE, '$1[redacted]');
  return text.slice(0, maxLength);
}

function pushBounded(list, value, max, onDrop) {
  let dropped = null;
  if (list.length === max) {
    dropped = list.shift();
    onDrop();
  }
  list.push(value);
  return dropped;
}

export function createBrowserObservability(page, {
  maxNetwork = 500,
  maxConsole = 200,
  maxPageErrors = 100,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
} = {}) {
  if (typeof page.on !== 'function' || typeof page.off !== 'function') {
    return {
      async inspect() {
        return {
          url: redactBrowserUrl(page.url?.() || ''),
          title: sanitizeDiagnosticText(await page.title?.() || '', 300),
          network: [],
          console: [],
          pageErrors: [],
          total: 0,
          dropped: { network: 0, console: 0, pageErrors: 0 },
        };
      },
      close() {},
    };
  }
  const limits = {
    network: Math.max(1, Math.min(2000, Number(maxNetwork) || 500)),
    console: Math.max(1, Math.min(1000, Number(maxConsole) || 200)),
    pageErrors: Math.max(1, Math.min(500, Number(maxPageErrors) || 100)),
  };
  const network = [];
  const consoleEntries = [];
  const pageErrors = [];
  const requests = new Map();
  const dropped = { network: 0, console: 0, pageErrors: 0 };
  let seq = 0;

  const onRequest = (req) => {
    const entry = {
      seq: ++seq,
      at: now(),
      method: String(typeof req.method === 'function' ? req.method() : req.method || 'GET').toUpperCase().slice(0, 16),
      url: redactBrowserUrl(req.url?.() || ''),
      resourceType: String(typeof req.resourceType === 'function' ? req.resourceType() : req.resourceType || 'other').slice(0, 64),
      status: null,
      ok: null,
      failure: null,
      durationMs: null,
      startedAtMs: nowMs(),
    };
    Object.defineProperty(entry, 'request', { value: req, enumerable: false });
    requests.set(req, entry);
    const droppedEntry = pushBounded(network, entry, limits.network, () => { dropped.network += 1; });
    if (droppedEntry) requests.delete(droppedEntry.request);
  };
  const onResponse = (response) => {
    const entry = requests.get(typeof response.request === 'function' ? response.request() : response.request);
    if (!entry) return;
    entry.status = Number(response.status?.());
    entry.ok = Number.isInteger(entry.status) ? entry.status >= 200 && entry.status < 400 : null;
  };
  const onRequestFinished = (req) => {
    const entry = requests.get(req);
    if (!entry) return;
    entry.durationMs = Math.max(0, nowMs() - entry.startedAtMs);
    entry.ok = entry.ok ?? true;
    requests.delete(req);
  };
  const onRequestFailed = (req, error) => {
    const entry = requests.get(req);
    if (!entry) return;
    entry.durationMs = Math.max(0, nowMs() - entry.startedAtMs);
    entry.ok = false;
    entry.failure = sanitizeDiagnosticText(error?.errorText?.() || String(error || 'request failed'), 300);
    requests.delete(req);
  };
  const onConsole = (message) => {
    pushBounded(consoleEntries, {
      seq: ++seq,
      at: now(),
      type: String(message.type?.() || 'log').slice(0, 32),
      message: sanitizeDiagnosticText(message.text?.() || ''),
    }, limits.console, () => { dropped.console += 1; });
  };
  const onPageError = (error) => {
    pushBounded(pageErrors, {
      seq: ++seq,
      at: now(),
      type: 'pageerror',
      message: sanitizeDiagnosticText(error?.message || String(error)),
    }, limits.pageErrors, () => { dropped.pageErrors += 1; });
  };

  page.on('request', onRequest);
  page.on('response', onResponse);
  page.on('requestfinished', onRequestFinished);
  page.on('requestfailed', onRequestFailed);
  page.on('console', onConsole);
  page.on('pageerror', onPageError);

  return {
    async inspect(args = {}) {
      const networkLimit = Number.isInteger(args.networkLimit) ? args.networkLimit : 50;
      const consoleLimit = Number.isInteger(args.consoleLimit) ? args.consoleLimit : 50;
      const urlPattern = args.urlPattern ? String(args.urlPattern) : '';
      const method = args.method ? String(args.method).toUpperCase() : '';
      const status = Number.isInteger(args.status) ? args.status : null;
      const resourceType = args.resourceType ? String(args.resourceType) : '';
      const filterNetwork = (entry) => (!urlPattern || entry.url.includes(urlPattern))
        && (!method || entry.method === method)
        && (status === null || entry.status === status)
        && (!resourceType || entry.resourceType === resourceType);
      const filteredNetwork = network.filter(filterNetwork);
      const result = {
        url: redactBrowserUrl(page.url?.() || ''),
        title: sanitizeDiagnosticText(await page.title?.() || '', 300),
        network: (networkLimit === 0 ? [] : filteredNetwork.slice(-networkLimit)).map((entry) => {
          const { startedAtMs, ...safe } = entry;
          return safe;
        }),
        console: (consoleLimit === 0 ? [] : consoleEntries.slice(-consoleLimit)).map((entry) => ({ ...entry })),
        pageErrors: (consoleLimit === 0 ? [] : pageErrors.slice(-consoleLimit)).map((entry) => ({ ...entry })),
        total: filteredNetwork.length,
        dropped: { ...dropped },
      };
      if (args.clear === true) {
        network.length = 0;
        consoleEntries.length = 0;
        pageErrors.length = 0;
        requests.clear();
        dropped.network = 0;
        dropped.console = 0;
        dropped.pageErrors = 0;
      }
      return result;
    },
    close() {
      page.off('request', onRequest);
      page.off('response', onResponse);
      page.off('requestfinished', onRequestFinished);
      page.off('requestfailed', onRequestFailed);
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      requests.clear();
    },
  };
}
