/**
 * Shared DNS-rebinding and cross-origin write guard for local HTTP servers.
 *
 * Host is the security boundary for DNS rebinding: a browser may keep using an
 * attacker-controlled hostname after DNS changes, so binding to 127.0.0.1 alone
 * is not sufficient. Origin is checked only for state-changing methods; GETs
 * remain readable by same-origin pages and non-browser clients.
 */
import net from 'node:net';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const DEFAULT_PORTS = new Map([['http:', 80], ['https:', 443]]);

function parsePort(value) {
  if (value === undefined || value === '') return null;
  if (!/^\d+$/.test(value)) return null;
  const port = Number(value);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : null;
}

function validHostname(hostname) {
  if (net.isIP(hostname)) return true;
  if (!hostname || hostname.length > 253) return false;
  const labels = hostname.split('.');
  return labels.every((label) => (
    label.length >= 1
    && label.length <= 63
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  ));
}

/** Parse a Host/authority value into a canonical hostname and numeric port. */
function parseHost(value) {
  const raw = String(value || '').trim();
  if (!raw || /[\s/@\\?#,%]/.test(raw)) return null;

  if (raw.startsWith('[')) {
    const match = raw.match(/^\[([0-9a-fA-F:]+)\](?::(\d+))?$/);
    if (!match) return null;
    const hostname = match[1].toLowerCase();
    if (net.isIP(hostname) !== 6) return null;
    const port = parsePort(match[2]);
    return port === null && match[2] !== undefined ? null : { hostname, port };
  }

  const parts = raw.split(':');
  if (parts.length > 2) return null;
  const hostname = parts[0].toLowerCase().replace(/\.$/, '');
  if (!validHostname(hostname)) return null;
  const port = parsePort(parts[1]);
  return port === null && parts[1] !== undefined ? null : { hostname, port };
}

function configuredHosts(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(',');
  const hosts = new Set();
  for (const value of values) {
    const parsed = parseHost(value);
    if (parsed) hosts.add(parsed.hostname);
  }
  return hosts;
}

function effectivePort(host, protocol) {
  return host.port ?? DEFAULT_PORTS.get(protocol) ?? null;
}

function sendRejection(req, res, code, error) {
  if (typeof req.resume === 'function') req.resume();
  if (res.writableEnded) return false;
  const body = JSON.stringify({ ok: false, code, error });
  res.writeHead(403, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
  return false;
}

/**
 * @param {{allowedHosts?: string|string[]}} [options]
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean}
 */
export function createHttpGuard({ allowedHosts = process.env.CVS_ALLOWED_HOSTS } = {}) {
  const hosts = new Set([...LOOPBACK_HOSTS, ...configuredHosts(allowedHosts)]);

  return function guardHttpRequest(req, res) {
    const requestHost = parseHost(req.headers?.host);
    if (!requestHost || !hosts.has(requestHost.hostname)) {
      return sendRejection(req, res, 'E_HOST_REJECTED', 'This host is not allowed.');
    }

    const method = String(req.method || 'GET').toUpperCase();
    const origin = req.headers?.origin;
    if (!WRITE_METHODS.has(method) || origin === undefined || origin === null) return true;

    let parsedOrigin = null;
    try { parsedOrigin = new URL(origin); } catch { /* rejected below */ }
    const expectedProtocol = req.socket?.encrypted ? 'https:' : 'http:';
    const originHost = parsedOrigin ? parseHost(parsedOrigin.host) : null;
    const sameOrigin = parsedOrigin
      && originHost
      && parsedOrigin.protocol === expectedProtocol
      && parsedOrigin.username === ''
      && parsedOrigin.password === ''
      && parsedOrigin.pathname === '/'
      && parsedOrigin.search === ''
      && parsedOrigin.hash === ''
      && originHost.hostname === requestHost.hostname
      && effectivePort(originHost, parsedOrigin.protocol) === effectivePort(requestHost, expectedProtocol);

    if (!sameOrigin) {
      return sendRejection(req, res, 'E_ORIGIN_REJECTED', 'Cross-origin writes are not allowed.');
    }
    return true;
  };
}
