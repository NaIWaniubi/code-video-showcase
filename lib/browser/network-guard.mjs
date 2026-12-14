/** Loopback HTTP/CONNECT proxy that connects only to DNS-validated IP addresses. */
import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_HEADER_BYTES = 64 * 1024;

function ipv4Private(address) {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && parts[2] === 0)
    || (a === 192 && b === 0 && parts[2] === 2)
    || (a === 198 && b >= 18 && b <= 19)
    || a >= 224;
}

function ipv6Private(address) {
  const normalized = address.toLowerCase().split('%')[0];
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length);
    if (net.isIP(mapped) === 4) return ipv4Private(mapped);
    const groups = mapped.split(':');
    if (groups.length === 2 && groups.every((group) => group.length >= 1 && group.length <= 4 && !Number.isNaN(Number.parseInt(group, 16)))) {
      const high = Number.parseInt(groups[0], 16);
      const low = Number.parseInt(groups[1], 16);
      return ipv4Private([high >> 8, high & 0xff, low >> 8, low & 0xff].join('.'));
    }
  }
  const first = Number.parseInt(normalized.slice(0, 4) || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xff00) === 0xff00) return true;
  return normalized.startsWith('2001:db8:');
}

export function isPrivateNetworkAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return ipv4Private(address);
  if (family === 6) return ipv6Private(address);
  return true;
}

function parseAuthority(authority) {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(authority);
  if (!match) return null;
  const hostname = match[1] ?? match[2];
  const port = Number(match[3]);
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { hostname, port };
}

function hopHeadersDrop() {
  return new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
}

function sendText(socket, status, text = '') {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${status}\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
  socket.end();
}

export async function createPinnedNetworkGuard({
  allowPrivateNetwork = false,
  lookup = dns.lookup,
  createConnection = net.createConnection,
} = {}) {
  const clientSockets = new Set();
  const upstreamSockets = new Set();
  let closed = false;

  const resolveHostname = async (hostname, port) => {
    const literal = hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(literal)) {
      if (!allowPrivateNetwork && isPrivateNetworkAddress(literal)) {
        throw Object.assign(new Error('private address blocked'), { code: 'E_BROWSER_PRIVATE_NETWORK' });
      }
      return [{ address: literal, family: net.isIP(literal) }];
    }
    if (/^(?:localhost|.*\.localhost|.*\.local)$/i.test(literal) && !allowPrivateNetwork) {
      throw Object.assign(new Error('local hostname blocked'), { code: 'E_BROWSER_PRIVATE_NETWORK' });
    }
    const addresses = await lookup(literal, { all: true, verbatim: true });
    if (!Array.isArray(addresses) || addresses.length === 0) throw Object.assign(new Error('dns lookup failed'), { code: 'E_BROWSER_URL' });
    if (!allowPrivateNetwork && addresses.some((entry) => isPrivateNetworkAddress(entry.address))) {
      throw Object.assign(new Error('private address blocked'), { code: 'E_BROWSER_PRIVATE_NETWORK' });
    }
    return addresses;
  };

  const openUpstream = (address, port) => {
    const socket = createConnection({ host: address, port });
    upstreamSockets.add(socket);
    socket.once('close', () => upstreamSockets.delete(socket));
    socket.once('error', () => {});
    return socket;
  };

  const handle = async (client) => {
    let buffer = Buffer.alloc(0);
    let handled = false;
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (handled) return;
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (buffer.length > MAX_HEADER_BYTES) {
          handled = true;
          sendText(client, '431 Request Header Fields Too Large');
        }
        return;
      }
      handled = true;
      client.off('data', onData);
      void route(client, buffer.subarray(0, headerEnd), buffer.subarray(headerEnd + 4));
    };
    client.on('data', onData);
    client.on('error', () => {});
  };

  const route = async (client, headerBuffer, initialBody) => {
    const headerText = headerBuffer.toString('latin1');
    const lines = headerText.split('\r\n');
    const requestLine = lines.shift() ?? '';
    const [method, target, version] = requestLine.split(' ');
    if (!method || !target || !/^HTTP\/1\.[01]$/.test(version ?? '')) {
      sendText(client, '400 Bad Request');
      return;
    }
    const headers = [];
    const headerMap = new Map();
    for (const line of lines) {
      const index = line.indexOf(':');
      if (index <= 0) continue;
      const name = line.slice(0, index).trim();
      const value = line.slice(index + 1).trim();
      headers.push([name, value]);
      headerMap.set(name.toLowerCase(), value);
    }
    try {
      if (method === 'CONNECT') {
        const authority = parseAuthority(target);
        if (!authority) {
          sendText(client, '400 Bad Request');
          return;
        }
        const addresses = await resolveHostname(authority.hostname, authority.port);
        const upstream = openUpstream(addresses[0].address, authority.port);
        upstream.once('connect', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (initialBody.length) upstream.write(initialBody);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.once('error', () => sendText(client, '502 Bad Gateway'));
        return;
      }
      let url;
      let hostHeader = headerMap.get('host');
      if (/^https?:\/\//i.test(target)) {
        url = new URL(target);
        hostHeader = hostHeader ?? url.host;
      } else if (target.startsWith('/') && hostHeader) {
        url = new URL(`http://${hostHeader}${target}`);
      } else {
        sendText(client, '400 Bad Request');
        return;
      }
      if (url.protocol !== 'http:') {
        sendText(client, '403 Forbidden');
        return;
      }
      const port = url.port ? Number(url.port) : 80;
      const addresses = await resolveHostname(url.hostname, port);
      const upstream = openUpstream(addresses[0].address, port);
      upstream.once('connect', () => {
        const drop = hopHeadersDrop();
        const outgoing = headers.filter(([name]) => !drop.has(name.toLowerCase()));
        if (!outgoing.some(([name]) => name.toLowerCase() === 'host')) outgoing.push(['Host', url.host]);
        const originForm = `${url.pathname}${url.search}`;
        const head = [`${method} ${originForm} HTTP/1.1`, ...outgoing.map(([name, value]) => `${name}: ${value}`), '', ''].join('\r\n');
        upstream.write(head);
        if (initialBody.length) upstream.write(initialBody);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.once('error', () => sendText(client, '502 Bad Gateway'));
    } catch (error) {
      sendText(client, error?.code === 'E_BROWSER_PRIVATE_NETWORK' ? '403 Forbidden' : '502 Bad Gateway');
    }
  };

  const server = net.createServer((client) => {
    clientSockets.add(client);
    client.once('close', () => clientSockets.delete(client));
    void handle(client);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = address.port;
  return {
    host: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    proxyServer: `127.0.0.1:${port}`,
    allowPrivateNetwork,
    address: () => ({ host: '127.0.0.1', port }),
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of clientSockets) socket.destroy();
      for (const socket of upstreamSockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
