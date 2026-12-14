/**
 * url-policy.mjs — 浏览器可访问的 URL 策略（单一真值）。
 *
 * 单独成模块的原因：适配器（lib/browser/adapters/playwright-adapter.mjs）也要用同一条
 * 策略，而会话层（session.mjs）依赖适配器——放在一起会形成循环依赖。
 */
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { BrowserError } from './profile.mjs';
import { isPrivateNetworkAddress } from './network-guard.mjs';

export async function validateBrowserUrl(url, { allowPrivateNetwork = false } = {}) {
  if (typeof url !== 'string' || !url) throw new BrowserError('E_BROWSER_URL', 'A non-empty URL is required');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new BrowserError('E_BROWSER_URL', 'URL is invalid', { url });
  }
  if (!['http:', 'https:', 'about:'].includes(parsed.protocol)) {
    throw new BrowserError('E_BROWSER_URL', 'Only http, https, and about:blank URLs are allowed', { protocol: parsed.protocol });
  }
  if (parsed.protocol === 'about:') {
    if (parsed.href !== 'about:blank') throw new BrowserError('E_BROWSER_URL', 'Only about:blank is allowed');
    return parsed;
  }
  if (parsed.username || parsed.password) throw new BrowserError('E_BROWSER_URL', 'URL credentials are not allowed');
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) throw new BrowserError('E_BROWSER_URL', 'URL hostname is missing');
  const literalFamily = isIP(hostname);
  if (literalFamily) {
    if (!allowPrivateNetwork && isPrivateNetworkAddress(hostname)) {
      throw new BrowserError('E_BROWSER_PRIVATE_NETWORK', 'Private, loopback, and link-local addresses are blocked', { hostname });
    }
    return parsed;
  }
  if (/^(?:localhost|.*\.localhost|.*\.local)$/i.test(hostname) && !allowPrivateNetwork) {
    throw new BrowserError('E_BROWSER_PRIVATE_NETWORK', 'Local hostnames are blocked', { hostname });
  }
  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new BrowserError('E_BROWSER_URL', 'URL hostname could not be resolved', { hostname });
  }
  if (!allowPrivateNetwork && addresses.some((entry) => isPrivateNetworkAddress(entry.address))) {
    throw new BrowserError('E_BROWSER_PRIVATE_NETWORK', 'URL resolves to a private, loopback, or link-local address', { hostname });
  }
  return parsed;
}
