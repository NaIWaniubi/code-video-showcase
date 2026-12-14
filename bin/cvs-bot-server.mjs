#!/usr/bin/env node
/** Standalone same-origin Browser Session / Bot Run API server. */
import http from 'node:http';
import path from 'node:path';
import { createBotApiHandler } from '../server/bot-api.mjs';

function usage() {
  return [
    'Usage: node bin/cvs-bot-server.mjs [options]',
    '',
    'Options:',
    '  --root <dir>              Workspace root (default: cwd)',
    '  --host <host>             Bind host (default: 127.0.0.1)',
    '  --port <port>             Bind port (default: 5191; 0 picks a free port)',
    '  --executable-path <path>  Server-configured Chrome executable',
    '  --help                    Show this help',
  ].join('\n');
}

function parseArgs(argv) {
  const out = { root: process.cwd(), host: '127.0.0.1', port: 5191, executablePath: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (arg === '--root' || arg === '--host' || arg === '--port' || arg === '--executable-path') {
      const value = argv[++i];
      if (value == null || value.startsWith('--')) throw new Error(`missing value for ${arg}`);
      if (arg === '--root') out.root = value;
      else if (arg === '--host') out.host = value;
      else if (arg === '--executable-path') out.executablePath = value;
      else out.port = Number(value);
      continue;
    }
    throw new Error(`unknown option: ${arg}`);
  }
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) throw new Error('invalid --port');
  out.root = path.resolve(out.root);
  return out;
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) {
    console.error(`[cvs-bot-server] ${error.message}`);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  const bindHost = options.host.replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(bindHost)) {
    console.error('[cvs-bot-server] only loopback bind hosts are allowed');
    process.exitCode = 2;
    return;
  }

  const api = createBotApiHandler({
    root: options.root,
    executablePath: options.executablePath || process.env.CVS_BROWSER_EXECUTABLE_PATH || null,
  });
  const server = http.createServer(api.handle);
  server.on('error', (error) => {
    console.error(`[cvs-bot-server] ${error.code || 'ERROR'}: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(options.port, options.host, () => {
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : options.port;
    console.log(`[cvs-bot-server] listening on http://${options.host}:${port}`);
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const force = setTimeout(() => process.exit(1), 5000);
    force.unref?.();
    await api.close();
    await new Promise((resolve) => server.close(resolve));
    clearTimeout(force);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error(`[cvs-bot-server] ${error?.stack || error}`);
  process.exitCode = 1;
});
