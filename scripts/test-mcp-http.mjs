#!/usr/bin/env node
/**
 * test-mcp-http.mjs — stateless MCP HTTP transport and loopback security.
 *
 *   node scripts/test-mcp-http.mjs
 *
 * Starts the real server on an ephemeral loopback port and exercises JSON-RPC,
 * resources/prompts, body limits, origin checks and token enforcement.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = process.execPath;
let passed = 0;

function check(name, fn) {
  fn();
  passed++;
  console.log(`PASS  ${name}`);
}

function startServer(args = []) {
  const child = spawn(BIN, ['mcp/server.mjs', '--http', '--port', '0', '--host', '127.0.0.1', ...args], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP HTTP startup timeout: ${stderr}`)), 10000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`MCP HTTP exited ${code}: ${stderr}`)); });
    child.stderr.on('data', () => {
      const match = stderr.match(/http:\/\/127\.0\.0\.1:(\d+)\/mcp/);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
  return { child, ready, stderr: () => stderr };
}

async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.kill('SIGTERM');
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

async function post(port, body, { raw = false, headers = {} } = {}) {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: raw ? body : JSON.stringify(body),
  });
}

function rawPost(port, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/mcp', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function jsonPost(port, id, method, params = {}, headers = {}) {
  const response = await post(port, { jsonrpc: '2.0', id, method, params }, { headers });
  return { response, body: await response.json() };
}

(async () => {
  const server = startServer();
  let port;
  try {
    port = await server.ready;

    const initialized = await jsonPost(port, 1, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'http-test' },
    });
    check('HTTP initialize advertises tools/resources/prompts', () => {
      assert.equal(initialized.response.status, 200);
      assert.equal(initialized.body.id, 1);
      assert.equal(initialized.body.result.serverInfo.name, 'code-video-showcase');
      assert.deepEqual(Object.keys(initialized.body.result.capabilities).sort(), ['prompts', 'resources', 'tools']);
      assert.equal(initialized.response.headers.get('cache-control'), 'no-store');
      assert.match(initialized.response.headers.get('content-type') || '', /application\/json/);
    });

    const notification = await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' });
    check('notification returns 202 without a JSON-RPC response', () => {
      assert.equal(notification.status, 202);
    });

    const resources = await jsonPost(port, 2, 'resources/list');
    check('resources/list exposes the four CVS resources', () => {
      assert.equal(resources.response.status, 200);
      assert.deepEqual(resources.body.result.resources.map((item) => item.uri), [
        'cvs://schema/project.spec', 'cvs://roadmap/v6', 'cvs://skill', 'cvs://errors',
      ]);
      assert.ok(resources.body.result.resources.every((item) => item.mimeType && item.description));
    });

    const schema = await jsonPost(port, 3, 'resources/read', { uri: 'cvs://schema/project.spec' });
    check('resources/read returns the authoritative spec schema', () => {
      assert.equal(schema.response.status, 200);
      const doc = JSON.parse(schema.body.result.contents[0].text);
      assert.equal(schema.body.result.contents[0].mimeType, 'application/json');
      assert.equal(doc.$schema, 'http://json-schema.org/draft-07/schema#');
    });

    const missingResource = await jsonPost(port, 4, 'resources/read', { uri: 'cvs://missing' });
    check('unknown resource returns JSON-RPC -32602', () => {
      assert.equal(missingResource.body.error.code, -32602);
    });

    const prompts = await jsonPost(port, 5, 'prompts/list');
    check('prompts/list exposes create/review/debug prompts', () => {
      assert.deepEqual(prompts.body.result.prompts.map((item) => item.name), [
        'cvs-create-video', 'cvs-review-video', 'cvs-debug-build',
      ]);
    });

    const prompt = await jsonPost(port, 6, 'prompts/get', {
      name: 'cvs-create-video', arguments: { goal: '30 秒产品发布片', style: 'flat' },
    });
    check('prompts/get interpolates arguments into user content', () => {
      assert.equal(prompt.response.status, 200);
      assert.match(prompt.body.result.messages[0].content.text, /30 秒产品发布片/);
      assert.match(prompt.body.result.messages[0].content.text, /flat/);
      assert.doesNotMatch(prompt.body.result.messages[0].content.text, /\{\{goal\}\}/);
    });

    const tools = await jsonPost(port, 7, 'tools/list');
    check('tools/list remains available over HTTP', () => {
      assert.equal(tools.body.result.tools.length, 23);
      assert.ok(tools.body.result.tools.every((tool) => tool.inputSchema?.properties));
    });

    const suggest = await jsonPost(port, 8, 'tools/call', {
      name: 'cvs_suggest', arguments: { specPath: 'fixtures/mini-41s/spec.json' },
    });
    check('in-process tools execute over HTTP', () => {
      assert.equal(suggest.response.status, 200);
      assert.equal(suggest.body.result.isError, false);
      assert.match(suggest.body.result.content[0].text, /cuts:/);
    });

    const malformed = await post(port, '{not-json', { raw: true });
    const malformedBody = await malformed.json();
    check('malformed JSON returns a parse error envelope', () => {
      assert.equal(malformed.status, 400);
      assert.equal(malformedBody.error.code, -32700);
    });

    const nullRequest = await rawPost(port, null);
    check('JSON null returns Invalid Request instead of crashing', () => {
      assert.equal(nullRequest.status, 400);
      assert.equal(JSON.parse(nullRequest.text).error.code, -32600);
    });

    const arrayRequest = await rawPost(port, []);
    check('JSON array returns Invalid Request', () => {
      assert.equal(arrayRequest.status, 400);
      assert.equal(JSON.parse(arrayRequest.text).error.code, -32600);
    });

    const wrongVersion = await rawPost(port, { jsonrpc: '1.0', id: 16, method: 'ping' });
    check('wrong JSON-RPC version is rejected', () => {
      assert.equal(wrongVersion.status, 400);
      assert.equal(JSON.parse(wrongVersion.text).error.code, -32600);
    });

    const nullParams = await post(port, { jsonrpc: '2.0', id: 17, method: 'ping', params: null });
    const nullParamsBody = await nullParams.json();
    check('null params return Invalid Params with the request id', () => {
      assert.equal(nullParamsBody.id, 17);
      assert.equal(nullParamsBody.error.code, -32602);
    });

    const badArguments = await jsonPost(port, 20, 'tools/call', { name: 'cvs_suggest', arguments: 1 });
    check('non-object tool arguments return Invalid Params', () => {
      assert.equal(badArguments.body.id, 20);
      assert.equal(badArguments.body.error.code, -32602);
    });
    const recoveredArguments = await jsonPost(port, 20, 'tools/call', {
      name: 'cvs_suggest', arguments: { specPath: 'fixtures/mini-41s/spec.json' },
    });
    check('the same HTTP request id remains usable after invalid arguments', () => {
      assert.equal(recoveredArguments.body.id, 20);
      assert.equal(recoveredArguments.body.result.isError, false);
    });

    const clientResponse = await post(port, { jsonrpc: '2.0', id: 18, result: {} });
    check('client response objects are acknowledged without a server response', () => assert.equal(clientResponse.status, 202));

    const pingNotification = await post(port, { jsonrpc: '2.0', method: 'ping' });
    check('HTTP notifications return 202 with no JSON-RPC response', () => assert.equal(pingNotification.status, 202));

    const unsupportedProtocol = await jsonPost(port, 19, 'ping', {}, { 'MCP-Protocol-Version': '9999-01-01' });
    check('unsupported MCP protocol version header is rejected', () => assert.equal(unsupportedProtocol.response.status, 400));

    const slowLint = post(port, {
      jsonrpc: '2.0', id: 42, method: 'tools/call',
      params: { name: 'cvs_lint', arguments: { specPath: 'fixtures/mini-41s/spec.json' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await post(port, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42 } });
    const slowLintResponse = await slowLint;
    const slowLintBody = await slowLintResponse.json();
    check('one HTTP client cannot cancel another client request', () => {
      assert.equal(slowLintResponse.status, 200);
      assert.equal(slowLintBody.id, 42);
      assert.equal(slowLintBody.result.isError, false);
    });

    const wrongMethod = await fetch(`http://127.0.0.1:${port}/mcp`);
    check('GET is rejected by the stateless POST transport', () => assert.equal(wrongMethod.status, 405));

    const wrongPath = await fetch(`http://127.0.0.1:${port}/other`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    check('unknown path is rejected', () => assert.equal(wrongPath.status, 405));

    const deleted = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'DELETE' });
    check('DELETE is accepted for stateless session termination', () => assert.equal(deleted.status, 200));

    const badHost = await rawPost(port, { jsonrpc: '2.0', id: 9, method: 'ping' }, { Host: 'evil.example' });
    check('DNS-rebinding Host is rejected', () => assert.equal(badHost.status, 403));

    const badOrigin = await jsonPost(port, 10, 'ping', {}, { Origin: 'https://evil.example' });
    check('cross-origin browser request is rejected', () => assert.equal(badOrigin.response.status, 403));

    const textPlain = await post(port, JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }), {
      raw: true, headers: { 'Content-Type': 'text/plain' },
    });
    check('simple cross-site text/plain POST is rejected', () => assert.equal(textPlain.status, 415));

    const oversized = await post(port, 'x'.repeat(2 * 1024 * 1024 + 1), { raw: true });
    check('request body above 2 MiB is rejected', () => assert.equal(oversized.status, 413));

    const tokenServer = startServer(['--token', 'test-secret']);
    try {
      const tokenPort = await tokenServer.ready;
      const unauthorized = await jsonPost(tokenPort, 12, 'ping');
      check('token-protected HTTP rejects missing credentials', () => assert.equal(unauthorized.response.status, 401));

      const wrongToken = await jsonPost(tokenPort, 13, 'ping', {}, { Authorization: 'Bearer wrong' });
      check('token-protected HTTP rejects wrong credentials', () => assert.equal(wrongToken.response.status, 401));

      const authorized = await jsonPost(tokenPort, 14, 'ping', {}, { Authorization: 'Bearer test-secret' });
      check('token-protected HTTP accepts the configured token', () => {
        assert.equal(authorized.response.status, 200);
        assert.deepEqual(authorized.body.result, {});
      });

      const tokenBadOrigin = await jsonPost(tokenPort, 15, 'ping', {}, {
        Authorization: 'Bearer test-secret', Origin: 'https://evil.example',
      });
      check('token does not bypass origin validation', () => assert.equal(tokenBadOrigin.response.status, 403));
    } finally {
      await stopServer(tokenServer.child);
    }
  } finally {
    await stopServer(server.child);
  }

  const unsafe = spawn(BIN, ['mcp/server.mjs', '--http', '--port', '0', '--host', '0.0.0.0'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let unsafeStderr = '';
  unsafe.stderr.on('data', (chunk) => { unsafeStderr += chunk.toString('utf8'); });
  const unsafeCode = await new Promise((resolve) => unsafe.once('close', resolve));
  check('non-loopback bind without token fails closed', () => {
    assert.notEqual(unsafeCode, 0);
    assert.match(unsafeStderr, /non-loopback MCP HTTP requires --token/);
  });

  console.log(`\n${passed} checks passed`);
})().catch((error) => {
  console.error('\n[mcp-http-test fatal]', error && error.stack || error);
  process.exit(1);
});
