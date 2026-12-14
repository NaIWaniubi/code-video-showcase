#!/usr/bin/env node
/** S4 Bot Run Orchestration API regression suite. Pure Node; no Chrome. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN = path.join(ROOT, 'bin', 'cvs-bot-server.mjs');
const RECORD_KEYS = [
  'runId', 'projectId', 'taskName', 'profileName', 'status', 'createdAt',
  'startedAt', 'finishedAt', 'attempt', 'retryOf', 'taskPath', 'resultPath',
  'historyPath', 'errorCode', 'errorMessage', 'steps',
];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function makeNow() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 9, 0, 0, tick++)).toISOString();
}

function makeTask(overrides = {}) {
  return {
    version: 1,
    apply: false,
    name: 'demo-bot',
    profileName: 'default',
    headless: true,
    saveState: true,
    storageStatePath: null,
    allowPrivateNetwork: false,
    timeoutMs: 30000,
    retries: 0,
    steps: [
      { id: 'open', action: 'navigate', params: { url: 'https://example.com/' } },
      { id: 'fill', action: 'type', params: { selector: '#name', text: 'super-secret-form-text' } },
    ],
    ...overrides,
  };
}

function validateTask(input) {
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) errors.push({ path: '', message: 'task must be an object' });
  else {
    if (input.version !== 1) errors.push({ path: 'version', message: 'version must be 1' });
    if (!Array.isArray(input.steps) || input.steps.length === 0) errors.push({ path: 'steps', message: 'steps must be a non-empty array' });
  }
  return { ok: errors.length === 0, errors, value: errors.length ? null : input };
}

function resultFor(task, overrides = {}) {
  const apply = task.apply === true;
  return {
    ok: true,
    runId: 'runner-run-id',
    taskName: task.name,
    profileName: task.profileName,
    status: 'done',
    startedAt: '2026-12-09T00:00:00.000Z',
    finishedAt: '2026-12-09T00:00:01.000Z',
    steps: task.steps.map((step) => ({
      id: step.id,
      action: step.action,
      status: apply ? 'done' : 'skipped',
      attempts: apply ? 1 : 0,
      startedAt: apply ? '2026-12-09T00:00:00.000Z' : null,
      finishedAt: apply ? '2026-12-09T00:00:01.000Z' : null,
      durationMs: apply ? 10 : 0,
      output: apply ? { selector: step.params?.selector || null, length: 3 } : { planned: true },
      errorCode: null,
      errorMessage: null,
    })),
    historyPath: '.cvs/browser/profiles/default/history.jsonl',
    statePath: null,
    artifacts: [],
    ...overrides,
  };
}

function successfulRunner() {
  const calls = [];
  const runner = async (options) => {
    calls.push(options);
    return resultFor(options.task);
  };
  return { runner, calls };
}

async function request(base, route, init = {}) {
  const response = await fetch(base + route, init);
  const text = await response.text();
  let body = null;
  if (text) body = JSON.parse(text);
  return { status: response.status, body, text, response };
}

function rawRequest(base, route, init = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(base + route), {
      method: init.method || 'GET',
      headers: init.headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        if (text) body = JSON.parse(text);
        resolve({ status: res.statusCode, body, text });
      });
    });
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

function jsonRequest(method, body, headers = {}) {
  return {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

async function waitTerminal(base, runId, timeoutMs = 5000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const out = await request(base, `/api/bot/runs/${encodeURIComponent(runId)}`);
    assert.equal(out.status, 200, out.text);
    last = out.body.run;
    if (['done', 'failed', 'cancelled'].includes(last.status)) return last;
    await sleep(10);
  }
  throw new Error(`run ${runId} did not finish; last=${JSON.stringify(last)}`);
}

function journalPath(root, projectId, runId) {
  return path.join(root, '.cvs', 'bot', 'runs', projectId, `${runId}.json`);
}

function readJournal(root, projectId, runId) {
  return JSON.parse(fs.readFileSync(journalPath(root, projectId, runId), 'utf8'));
}

async function withApi(options, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-s4-api-'));
  const api = await import('../server/bot-api.mjs').then((mod) => mod.createBotApi({
    root,
    now: makeNow(),
    validateTask,
    ...options,
  }));
  const server = http.createServer(api.handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn({ root, api, server, base });
  } finally {
    await api.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('createBotApi exposes a handler and rejects hostile Host and cross-origin writes', async () => {
  const { runner } = successfulRunner();
  await withApi({ runner }, async ({ base }) => {
    const badHost = await rawRequest(base, '/api/bot/runs?projectId=default', { headers: { Host: 'evil.example' } });
    assert.equal(badHost.status, 403, badHost.text);
    assert.equal(badHost.body.code, 'E_HOST');

    const crossOrigin = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'default', task: makeTask(), apply: true,
    }, { Origin: 'https://evil.example' }));
    assert.equal(crossOrigin.status, 403, crossOrigin.text);
    assert.equal(crossOrigin.body.code, 'E_ORIGIN');
  });
});

test('CVS_ALLOWED_HOSTS extends the default Host allowlist per instance', async () => {
  const previous = process.env.CVS_ALLOWED_HOSTS;
  process.env.CVS_ALLOWED_HOSTS = 'studio.example';
  try {
    const { runner } = successfulRunner();
    await withApi({ runner }, async ({ base }) => {
      const out = await rawRequest(base, '/api/bot/runs?projectId=default', { headers: { Host: 'studio.example' } });
      assert.equal(out.status, 200, out.text);
      assert.equal(out.body.ok, true);
    });
  } finally {
    if (previous === undefined) delete process.env.CVS_ALLOWED_HOSTS;
    else process.env.CVS_ALLOWED_HOSTS = previous;
  }
});

test('legacy create defaults to dry-run and persists skipped steps without Chrome', async () => {
  const { runner, calls } = successfulRunner();
  await withApi({ runner }, async ({ root, base }) => {
    const created = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'alpha', task: makeTask(),
    }));
    assert.equal(created.status, 202, created.text);
    assert.equal(created.body.ok, true);
    const runId = created.body.run.runId;
    const done = await waitTerminal(base, runId);
    assert.equal(done.status, 'done');
    assert.ok(done.steps.every((step) => step.status === 'skipped'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].task.apply, false);
    const journal = readJournal(root, 'alpha', runId);
    assert.deepEqual(Object.keys(journal), RECORD_KEYS);
    assert.equal(journal.status, 'done');
    assert.ok(journal.steps.every((step) => step.status === 'skipped'));
  });
});

test('apply:true runs the injected runner and preserves S2 attempts/history in journal', async () => {
  const calls = [];
  const runner = async (options) => {
    calls.push(options);
    const result = resultFor(options.task);
    result.steps[0].attempts = 3;
    result.historyPath = '.cvs/browser/profiles/demo/history.jsonl';
    return result;
  };
  await withApi({ runner, executablePath: 'C:\\stub\\chrome.exe' }, async ({ root, base }) => {
    const created = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'alpha', task: makeTask({ retries: 2 }), apply: true,
      endpoint: null, allowPrivateNetwork: false,
    }));
    assert.equal(created.status, 202, created.text);
    const runId = created.body.run.runId;
    const done = await waitTerminal(base, runId);
    assert.equal(done.status, 'done');
    assert.equal(done.steps[0].attempts, 3);
    assert.equal(done.historyPath, '.cvs/browser/profiles/demo/history.jsonl');
    assert.equal(calls[0].task.retries, 2);
    assert.equal(calls[0].executablePath, 'C:\\stub\\chrome.exe');
    const journal = readJournal(root, 'alpha', runId);
    assert.equal(journal.steps[0].attempts, 3);
    assert.ok(fs.existsSync(path.join(root, '.cvs', 'bot', 'runs', 'alpha', `${runId}.result.json`)));
  });
});

test('step.attempt events set the exact journal attempt count', async () => {
  const runner = async (options) => {
    options.onEvent({ type: 'step.started', stepId: 'open', action: 'navigate', status: 'running' });
    for (const attempt of [1, 2, 3]) {
      options.onEvent({ type: 'step.attempt', stepId: 'open', action: 'navigate', status: 'running', attempt });
    }
    options.onEvent({ type: 'step.done', stepId: 'open', action: 'navigate', status: 'done', output: { status: 200 } });
    const result = resultFor(options.task);
    result.steps[0].attempts = 3;
    return result;
  };
  await withApi({ runner }, async ({ root, base }) => {
    const created = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'default', task: makeTask({ steps: [
        { id: 'open', action: 'navigate', params: { url: 'https://example.com/' } },
      ] }), apply: true,
    }));
    const runId = created.body.run.runId;
    await waitTerminal(base, runId);
    assert.equal(readJournal(root, 'default', runId).steps[0].attempts, 3);
  });
});

test('browser bot alias requires explicit apply:true while legacy alias stays dry-run by default', async () => {
  const { runner, calls } = successfulRunner();
  await withApi({ runner }, async ({ base }) => {
    const missing = await request(base, '/api/browser/bot/runs', jsonRequest('POST', {
      projectId: 'default', task: makeTask(),
    }));
    assert.equal(missing.status, 400, missing.text);
    assert.equal(missing.body.code, 'E_BROWSER_APPLY_REQUIRED');
    assert.equal(calls.length, 0);

    const accepted = await request(base, '/api/browser/bot/runs', jsonRequest('POST', {
      task: makeTask(), apply: true,
    }));
    assert.equal(accepted.status, 202, accepted.text);
    await waitTerminal(base, accepted.body.run.runId);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].task.apply, true);
  });
});

test('cancel aborts the active runner, marks cancelled, and never retries', async () => {
  let calls = 0;
  let signal;
  const runner = (options) => {
    calls++;
    signal = options.signal;
    return new Promise((resolve) => {
      options.signal.addEventListener('abort', () => resolve({
        ...resultFor(options.task, { ok: false, status: 'cancelled' }),
        steps: options.task.steps.map((step) => ({
          id: step.id, action: step.action, status: 'cancelled', attempts: 1,
          startedAt: null, finishedAt: null, durationMs: 0, output: null,
          errorCode: 'E_BOT_CANCELLED', errorMessage: 'cancelled',
        })),
      }), { once: true });
    });
  };
  await withApi({ runner }, async ({ base }) => {
    const created = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'default', task: makeTask(), apply: true,
    }));
    const runId = created.body.run.runId;
    const deadline = Date.now() + 2000;
    while (!signal && Date.now() < deadline) await sleep(5);
    assert.ok(signal, 'runner was not started');
    const cancelled = await request(base, `/api/bot/runs/${runId}/cancel`, jsonRequest('POST', {}));
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.equal(cancelled.body.run.status, 'cancelled');
    assert.equal(signal.aborted, true);
    await sleep(30);
    assert.equal(calls, 1);
  });
});

test('retry creates a new run with retryOf and increments attempt', async () => {
  let calls = 0;
  const runner = async (options) => {
    calls++;
    if (calls === 1) return resultFor(options.task, {
      ok: false, status: 'failed', errorCode: 'E_STUB_FAIL', errorMessage: 'first attempt failed',
      steps: [],
    });
    return resultFor(options.task);
  };
  await withApi({ runner }, async ({ root, base }) => {
    const created = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'alpha', task: makeTask({ steps: [
        { id: 'open', action: 'navigate', params: { url: 'https://example.com/' } },
        { id: 'read', action: 'extract', params: { selector: '#result', mode: 'text' } },
      ] }), apply: true,
    }));
    const firstId = created.body.run.runId;
    const first = await waitTerminal(base, firstId);
    assert.equal(first.status, 'failed');
    const retried = await request(base, `/api/bot/runs/${firstId}/retry`, jsonRequest('POST', { apply: true }));
    assert.equal(retried.status, 202, retried.text);
    const second = retried.body.run;
    assert.notEqual(second.runId, firstId);
    assert.equal(second.retryOf, firstId);
    assert.equal(second.attempt, 2);
    const done = await waitTerminal(base, second.runId);
    assert.equal(done.status, 'done');
    assert.equal(calls, 2);
    assert.equal(readJournal(root, 'alpha', firstId).status, 'failed');
  });
});

test('canonical resume reruns the same failed run and requires apply:true', async () => {
  let calls = 0;
  const runner = async (options) => {
    calls++;
    if (calls === 1) return resultFor(options.task, { ok: false, status: 'failed', steps: [] });
    return resultFor(options.task);
  };
  await withApi({ runner }, async ({ base }) => {
    const created = await request(base, '/api/browser/bot/runs', jsonRequest('POST', {
      projectId: 'alpha', task: makeTask({ steps: [
        { id: 'open', action: 'navigate', params: { url: 'https://example.com/' } },
        { id: 'read', action: 'extract', params: { selector: '#result', mode: 'text' } },
      ] }), apply: true,
    }));
    const runId = created.body.run.runId;
    await waitTerminal(base, runId);
    const missing = await request(base, `/api/browser/bot/runs/${runId}/resume`, jsonRequest('POST', {}));
    assert.equal(missing.status, 400, missing.text);
    assert.equal(missing.body.code, 'E_BROWSER_APPLY_REQUIRED');
    const resumed = await request(base, `/api/browser/bot/runs/${runId}/resume`, jsonRequest('POST', { apply: true }));
    assert.equal(resumed.status, 202, resumed.text);
    assert.equal(resumed.body.run.runId, runId);
    assert.equal(resumed.body.run.attempt, 2);
    assert.equal((await waitTerminal(base, runId)).status, 'done');
    assert.equal(calls, 2);
  });
});

test('resume allows completed side effects but rejects remaining side effects', async () => {
  let calls = 0;
  const runner = async (options) => {
    calls++;
    if (calls === 1) {
      return resultFor(options.task, {
        ok: false,
        status: 'failed',
        steps: [
          { id: 'click', action: 'click', status: 'done', attempts: 1, output: {}, errorCode: null, errorMessage: null },
          { id: 'type', action: 'type', status: 'done', attempts: 1, output: {}, errorCode: null, errorMessage: null },
          { id: 'read', action: 'extract', status: 'failed', attempts: 1, output: null, errorCode: 'E_STUB_FAIL', errorMessage: 'failed' },
        ],
      });
    }
    return resultFor(options.task);
  };
  await withApi({ runner }, async ({ base }) => {
    const created = await request(base, '/api/browser/bot/runs', jsonRequest('POST', {
      projectId: 'alpha', apply: true,
      task: makeTask({ steps: [
        { id: 'click', action: 'click', params: { selector: '#go' } },
        { id: 'type', action: 'type', params: { selector: '#name', text: { env: 'CVS_RESUME_PASSWORD' } } },
        { id: 'read', action: 'extract', params: { selector: '#result' } },
      ] }),
    }));
    const runId = created.body.run.runId;
    await waitTerminal(base, runId);
    const resumed = await request(base, `/api/browser/bot/runs/${runId}/resume`, jsonRequest('POST', { apply: true }));
    assert.equal(resumed.status, 202, resumed.text);
    assert.equal((await waitTerminal(base, runId)).status, 'done');
    assert.equal(calls, 2);
  });

  let rejectCalls = 0;
  const rejectingRunner = async (options) => {
    rejectCalls++;
    return resultFor(options.task, {
      ok: false,
      status: 'failed',
      steps: [
        { id: 'read', action: 'extract', status: 'done', attempts: 1, output: {}, errorCode: null, errorMessage: null },
        { id: 'click', action: 'click', status: 'failed', attempts: 1, output: null, errorCode: 'E_STUB_FAIL', errorMessage: 'failed' },
      ],
    });
  };
  await withApi({ runner: rejectingRunner }, async ({ base }) => {
    const created = await request(base, '/api/browser/bot/runs', jsonRequest('POST', {
      projectId: 'alpha', apply: true,
      task: makeTask({ steps: [
        { id: 'read', action: 'extract', params: { selector: '#result' } },
        { id: 'click', action: 'click', params: { selector: '#go' } },
      ] }),
    }));
    const runId = created.body.run.runId;
    await waitTerminal(base, runId);
    const rejected = await request(base, `/api/browser/bot/runs/${runId}/resume`, jsonRequest('POST', { apply: true }));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, 'E_BOT_TASK');
    assert.equal(rejectCalls, 1);
  });
});

test('secret reference retry persists only the reference and re-resolves at runtime', async () => {
  const previous = process.env.CVS_API_PASSWORD;
  process.env.CVS_API_PASSWORD = 'api-super-secret';
  let calls = 0;
  const runner = async (options) => {
    calls++;
    if (calls === 1) return resultFor(options.task, { ok: false, status: 'failed', errorCode: 'E_STUB_FAIL', steps: [] });
    return resultFor(options.task);
  };
  try {
    await withApi({ runner }, async ({ root, base }) => {
      const created = await request(base, '/api/bot/runs', jsonRequest('POST', {
        projectId: 'alpha', apply: true,
        task: makeTask({ steps: [
          { id: 'login', action: 'type', params: { selector: '#password', text: { env: 'CVS_API_PASSWORD' } } },
        ] }),
      }));
      const firstId = created.body.run.runId;
      await waitTerminal(base, firstId);
      const taskPath = path.join(root, '.cvs', 'bot', 'runs', 'alpha', `${firstId}.task.json`);
      const raw = fs.readFileSync(taskPath, 'utf8');
      assert.equal(raw.includes('api-super-secret'), false);
      assert.deepEqual(JSON.parse(raw).steps[0].params.text, { env: 'CVS_API_PASSWORD' });
      const retried = await request(base, `/api/bot/runs/${firstId}/retry`, jsonRequest('POST', { apply: true }));
      assert.equal(retried.status, 202, retried.text);
      const secondId = retried.body.run.runId;
      assert.equal((await waitTerminal(base, secondId)).status, 'done');
      assert.equal(calls, 2);
      assert.equal(fs.readFileSync(path.join(root, '.cvs', 'bot', 'runs', 'alpha', `${secondId}.task.json`), 'utf8').includes('api-super-secret'), false);
    });
  } finally {
    if (previous === undefined) delete process.env.CVS_API_PASSWORD;
    else process.env.CVS_API_PASSWORD = previous;
  }
});

test('restart recovery marks queued/running journals failed and preserves steps', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-s4-recovery-'));
  try {
    const dir = path.join(root, '.cvs', 'bot', 'runs', 'alpha');
    fs.mkdirSync(dir, { recursive: true });
    for (const [runId, status] of [['queued-run', 'queued'], ['running-run', 'running']]) {
      const record = {
        runId, projectId: 'alpha', taskName: 'recovered', profileName: 'default', status,
        createdAt: '2026-12-09T00:00:00.000Z', startedAt: status === 'running' ? '2026-12-09T00:00:01.000Z' : null,
        finishedAt: null, attempt: 1, retryOf: null, taskPath: `.cvs/bot/runs/alpha/${runId}.task.json`,
        resultPath: `.cvs/bot/runs/alpha/${runId}.result.json`, historyPath: null,
        errorCode: null, errorMessage: null,
        steps: [{ id: 's1', action: 'navigate', status: 'running', attempts: 2, startedAt: null, finishedAt: null, durationMs: 0, output: null, errorCode: null, errorMessage: null }],
      };
      fs.writeFileSync(journalPath(root, 'alpha', runId), JSON.stringify(record, null, 2));
    }
    const { createBotApi } = await import('../server/bot-api.mjs');
    const api = createBotApi({ root, now: makeNow(), runner: async () => resultFor(makeTask()), validateTask });
    await api.close();
    for (const runId of ['queued-run', 'running-run']) {
      const record = readJournal(root, 'alpha', runId);
      assert.equal(record.status, 'failed');
      assert.equal(record.errorCode, 'E_BOT_RUN');
      assert.equal(record.steps[0].attempts, 2);
      assert.ok(record.finishedAt);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('project ids, task paths, and run ids cannot escape their allowed roots', async () => {
  const { runner } = successfulRunner();
  await withApi({ runner }, async ({ base }) => {
    const badProject = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: '../evil', task: makeTask(), apply: true,
    }));
    assert.equal(badProject.status, 400, badProject.text);
    assert.equal(badProject.body.code, 'E_PROJECT_ID');

    const badTask = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'default', task: '../outside.json', apply: true,
    }));
    assert.equal(badTask.status, 400, badTask.text);
    assert.equal(badTask.body.code, 'E_BROWSER_PATH');

    const badRun = await request(base, '/api/bot/runs/%2e%2e%2fevil');
    assert.equal(badRun.status, 404, badRun.text);
    assert.equal(badRun.body.code, 'E_BOT_RUN');
  });
});

test('task files are private and list/journal/API never return task contents', async () => {
  const { runner } = successfulRunner();
  await withApi({ runner }, async ({ root, base }) => {
    const created = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'alpha', task: makeTask(), apply: true,
    }));
    const run = await waitTerminal(base, created.body.run.runId);
    const taskFile = path.join(root, '.cvs', 'bot', 'runs', 'alpha', `${run.runId}.task.json`);
    assert.ok(fs.existsSync(taskFile));
    if (process.platform !== 'win32') assert.equal(fs.statSync(taskFile).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(taskFile, 'utf8').includes('super-secret-form-text'));
    assert.match(fs.readFileSync(taskFile, 'utf8'), /\[REDACTED\]/);
    const list = await request(base, '/api/bot/runs?projectId=alpha');
    assert.equal(list.status, 200, list.text);
    assert.ok(!list.text.includes('super-secret-form-text'));
    assert.ok(!JSON.stringify(run).includes('super-secret-form-text'));
    assert.ok(!fs.readFileSync(journalPath(root, 'alpha', run.runId), 'utf8').includes('super-secret-form-text'));
  });
});

test('events, result, journal, and errors redact cookies/tokens/form text', async () => {
  const runner = async (options) => {
    options.onEvent({
      type: 'step', runId: 'runner-id', stepId: 'fill', action: 'type', status: 'failed',
      output: { text: 'super-secret-form-text', token: 'token-123', safe: 'visible' },
      errorCode: 'E_STUB',
    });
    return resultFor(options.task, {
      ok: false, status: 'failed', errorCode: 'E_STUB',
      errorMessage: 'token=token-123 password=password-123 super-secret-form-text',
      steps: [{
        id: 'fill', action: 'type', status: 'failed', attempts: 1,
        startedAt: null, finishedAt: null, durationMs: 1,
        output: { text: 'super-secret-form-text', value: 'password-123', length: 3 },
        errorCode: 'E_STUB', errorMessage: 'cookie=cookie-123 super-secret-form-text',
      }],
    });
  };
  await withApi({ runner }, async ({ root, base }) => {
    const created = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'alpha', task: makeTask(), apply: true,
    }));
    const runId = created.body.run.runId;
    const failedRun = await waitTerminal(base, runId);
    assert.equal(failedRun.status, 'failed');
    const events = await request(base, `/api/bot/runs/${runId}/events`);
    assert.equal(events.status, 200, events.text);
    const resultText = fs.readFileSync(path.join(root, '.cvs', 'bot', 'runs', 'alpha', `${runId}.result.json`), 'utf8');
    const journalText = fs.readFileSync(journalPath(root, 'alpha', runId), 'utf8');
    for (const text of [events.text, resultText, journalText, JSON.stringify(failedRun)]) {
      for (const secret of ['super-secret-form-text', 'token-123', 'password-123', 'cookie-123']) {
        assert.ok(!text.includes(secret), `leaked ${secret}: ${text}`);
      }
    }
    assert.equal(events.body.events[0].runId, runId);
    assert.equal(events.body.events[0].output.safe, 'visible');
  });
});

test('concurrent apply runs keep independent controllers and journals', async () => {
  const pending = [];
  const calls = [];
  const runner = (options) => {
    calls.push(options);
    const item = deferred();
    pending.push(item);
    return item.promise;
  };
  await withApi({ runner }, async ({ root, base }) => {
    const first = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'alpha', task: makeTask({ name: 'first', profileName: 'profile-a' }), apply: true,
    }));
    const second = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'alpha', task: makeTask({ name: 'second', profileName: 'profile-b' }), apply: true,
    }));
    assert.equal(first.status, 202, first.text);
    assert.equal(second.status, 202, second.text);
    assert.notEqual(first.body.run.runId, second.body.run.runId);
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].signal, calls[1].signal);
    pending[1].resolve(resultFor(calls[1].task));
    pending[0].resolve(resultFor(calls[0].task));
    assert.equal((await waitTerminal(base, first.body.run.runId)).status, 'done');
    assert.equal((await waitTerminal(base, second.body.run.runId)).status, 'done');
    assert.equal(readJournal(root, 'alpha', first.body.run.runId).taskName, 'first');
    assert.equal(readJournal(root, 'alpha', second.body.run.runId).taskName, 'second');
  });
});

function makeBrowserStub() {
  const calls = [];
  const sessions = new Map();
  const adapter = {
    navigate: async (params) => { calls.push(['navigate', params]); return { fromUrl: null, url: params.url, title: 'Example', status: 200 }; },
    type: async (params) => { calls.push(['type', params]); return { selector: params.selector, length: params.text.length, fromUrl: null, url: 'https://example.com/' }; },
    extract: async (params) => { calls.push(['extract', params]); return { mode: params.mode || 'text', selector: params.selector, value: 'extracted-top-secret' }; },
    screenshot: async (params) => { calls.push(['screenshot', params]); return { path: params.outPath, sha256: 'abc', bytes: 1, mime: 'image/png' }; },
  };
  const browser = {
    calls,
    sessions,
    listBrowserProfiles: async (args) => {
      calls.push(['listBrowserProfiles', args]);
      return { ok: true, profiles: [{
        profileName: 'default', userDataDir: '.cvs/browser/profiles/default/chrome',
        statePath: '.cvs/browser/profiles/default/storage-state.json',
        historyPath: '.cvs/browser/profiles/default/history.jsonl',
        hasProfile: true, hasState: false, lastOpenedAt: null, lastSavedAt: null,
        historyEntries: 0, active: false,
      }] };
    },
    createBrowserProfile: async (args) => {
      calls.push(['createBrowserProfile', args]);
      return { profileName: args.profileName, userDataDir: `.cvs/browser/profiles/${args.profileName}/chrome`, statePath: '.cvs/browser/profiles/x/storage-state.json', historyPath: '.cvs/browser/profiles/x/history.jsonl', hasProfile: true, hasState: false, lastOpenedAt: null, lastSavedAt: null, historyEntries: 0, active: false };
    },
    deleteBrowserProfile: async (args) => {
      calls.push(['deleteBrowserProfile', args]);
      return { ok: true, profileName: args.profileName, deleted: args.apply === true, dryRun: args.apply !== true };
    },
    openBrowserSession: async (args) => {
      calls.push(['openBrowserSession', args]);
      const session = { sessionId: 'session-1', profileName: args.profileName, headless: args.headless !== false, attached: false, userDataDir: '.cvs/browser/profiles/default/chrome', statePath: '.cvs/browser/profiles/default/storage-state.json', historyPath: '.cvs/browser/profiles/default/history.jsonl', historyManaged: false, adapter };
      sessions.set(session.sessionId, session);
      return session;
    },
    restoreBrowserSession: async (args) => {
      calls.push(['restoreBrowserSession', args]);
      const session = { sessionId: 'session-restored', profileName: args.profileName, headless: args.headless !== false, attached: true, userDataDir: '.cvs/browser/profiles/default/chrome', statePath: args.statePath || '.cvs/browser/profiles/default/storage-state.json', historyPath: '.cvs/browser/profiles/default/history.jsonl', historyManaged: false, adapter };
      sessions.set(session.sessionId, session);
      return session;
    },
    closeBrowserSession: async (args) => {
      calls.push(['closeBrowserSession', args]);
      sessions.delete(args.sessionId);
      return { ok: true, sessionId: args.sessionId, profileName: 'default', closedAt: '2026-12-09T00:00:00.000Z' };
    },
    saveBrowserSession: async (args) => {
      calls.push(['saveBrowserSession', args]);
      return { ok: true, profileName: 'default', sessionId: args.sessionId, statePath: args.outPath || '.cvs/browser/profiles/default/storage-state.json', savedAt: '2026-12-09T00:00:00.000Z', cookies: [{ name: 'sid', value: 'cookie-secret' }], origins: [{ origin: 'https://example.com', localStorage: [{ name: 'token', value: 'storage-secret' }] }], sessionStorageOrigins: 0, bytes: 10, sha256: 'abc' };
    },
    readBrowserHistory: async (args) => {
      calls.push(['readBrowserHistory', args]);
      return { ok: true, profileName: args.profileName, total: 1, corruptLines: 0, entries: [{ seq: 1, at: '2026-12-09T00:00:00.000Z', profileName: args.profileName, sessionId: 'session-1', action: 'navigate', target: 'https://example.com/?token=history-token', status: 'ok', durationMs: 1, fromUrl: null, toUrl: 'https://example.com/?token=history-token', errorCode: null, artifact: null }] };
    },
    appendBrowserHistory: async (args) => {
      calls.push(['appendBrowserHistory', args]);
      return { seq: 1, at: '2026-12-09T00:00:00.000Z', ...args };
    },
  };
  return browser;
}

test('browser profile list/create/delete routes use S1 shapes and dry-run delete by default', async () => {
  const browser = makeBrowserStub();
  const { runner } = successfulRunner();
  await withApi({ browser, runner }, async ({ root, base }) => {
    const list = await request(base, '/api/browser/profiles');
    assert.equal(list.status, 200, list.text);
    assert.equal(list.body.ok, true);
    assert.equal(list.body.profiles[0].profileName, 'default');

    const created = await request(base, '/api/browser/profiles', jsonRequest('POST', { profileName: 'demo', headless: true }));
    assert.equal(created.status, 200, created.text);
    assert.equal(created.body.profile.profileName, 'demo');
    assert.equal(browser.calls.find(([name]) => name === 'createBrowserProfile')[1].root, root);

    const dry = await request(base, '/api/browser/profiles/demo', { method: 'DELETE' });
    assert.equal(dry.status, 200, dry.text);
    assert.equal(dry.body.dryRun, true);
    assert.equal(dry.body.deleted, false);
    const applied = await request(base, '/api/browser/profiles/demo?apply=true', { method: 'DELETE' });
    assert.equal(applied.status, 200, applied.text);
    assert.equal(applied.body.deleted, true);
  });
});

test('browser session canonical routes and legacy open/restore/close aliases work', async () => {
  const browser = makeBrowserStub();
  const { runner } = successfulRunner();
  await withApi({ browser, runner }, async ({ base }) => {
    const opened = await request(base, '/api/browser/sessions', jsonRequest('POST', { profileName: 'default', headless: true }));
    assert.equal(opened.status, 200, opened.text);
    assert.equal(opened.body.session.sessionId, 'session-1');

    const alias = await request(base, '/api/browser/open', jsonRequest('POST', { profileName: 'default', headless: false }));
    assert.equal(alias.status, 200, alias.text);
    assert.equal(alias.body.session.headless, false);

    const restored = await request(base, '/api/browser/restore', jsonRequest('POST', { profileName: 'default', headless: true }));
    assert.equal(restored.status, 200, restored.text);
    assert.equal(restored.body.session.sessionId, 'session-restored');

    const closed = await request(base, '/api/browser/sessions/session-1', { method: 'DELETE' });
    assert.equal(closed.status, 200, closed.text);
    assert.equal(closed.body.sessionId, 'session-1');
    const aliasClosed = await request(base, '/api/browser/close', jsonRequest('POST', { sessionId: 'session-restored' }));
    assert.equal(aliasClosed.status, 200, aliasClosed.text);
  });
});

test('browser session actions require apply and never return extract/form values', async () => {
  const browser = makeBrowserStub();
  const { runner } = successfulRunner();
  await withApi({ browser, runner }, async ({ base }) => {
    await request(base, '/api/browser/sessions', jsonRequest('POST', { profileName: 'default', headless: true }));
    const actions = [
      { id: 'a1', action: 'type', params: { selector: '#name', text: 'action-form-secret' } },
      { id: 'a2', action: 'extract', params: { selector: '#name', mode: 'text' } },
    ];
    const missing = await request(base, '/api/browser/sessions/session-1/actions', jsonRequest('POST', { actions }));
    assert.equal(missing.status, 400, missing.text);
    assert.equal(missing.body.code, 'E_BROWSER_APPLY_REQUIRED');
    const applied = await request(base, '/api/browser/sessions/session-1/actions', jsonRequest('POST', { actions, apply: true }));
    assert.equal(applied.status, 200, applied.text);
    assert.equal(applied.body.result.status, 'done');
    assert.equal(applied.body.results.length, 2);
    assert.ok(!applied.text.includes('action-form-secret'));
    assert.ok(!applied.text.includes('extracted-top-secret'));
    const historyCalls = browser.calls.filter(([name]) => name === 'appendBrowserHistory');
    assert.equal(historyCalls.length, 2);
    assert.ok(!JSON.stringify(historyCalls).includes('action-form-secret'));
  });
});

test('browser save-state requires apply and returns counts rather than cookie/value data', async () => {
  const browser = makeBrowserStub();
  const { runner } = successfulRunner();
  await withApi({ browser, runner }, async ({ base }) => {
    await request(base, '/api/browser/sessions', jsonRequest('POST', { profileName: 'default', headless: true }));
    const missing = await request(base, '/api/browser/sessions/session-1/state', jsonRequest('POST', {}));
    assert.equal(missing.status, 400, missing.text);
    assert.equal(missing.body.code, 'E_BROWSER_APPLY_REQUIRED');
    const saved = await request(base, '/api/browser/sessions/session-1/state', jsonRequest('POST', { apply: true, outPath: '.cvs/browser/profiles/default/storage-state.json' }));
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.state.cookies, 1);
    assert.equal(saved.body.state.origins, 1);
    assert.equal(typeof saved.body.state.cookies, 'number');
    assert.equal(typeof saved.body.state.origins, 'number');
    assert.ok(!saved.text.includes('cookie-secret'));
    assert.ok(!saved.text.includes('storage-secret'));
  });
});

test('browser history forwards paging and redacts sensitive URL values', async () => {
  const browser = makeBrowserStub();
  const { runner } = successfulRunner();
  await withApi({ browser, runner }, async ({ base }) => {
    const out = await request(base, '/api/browser/history?profileName=default&limit=5&offset=2');
    assert.equal(out.status, 200, out.text);
    assert.equal(out.body.total, 1);
    assert.ok(!out.text.includes('history-token'));
    assert.match(out.text, /<redacted>/);
    const call = browser.calls.find(([name]) => name === 'readBrowserHistory')[1];
    assert.equal(call.profileName, 'default');
    assert.equal(call.limit, 5);
    assert.equal(call.offset, 2);
  });
});

test('invalid task and malformed JSON return uniform error envelopes', async () => {
  const { runner } = successfulRunner();
  await withApi({ runner }, async ({ base }) => {
    const invalid = await request(base, '/api/bot/runs', jsonRequest('POST', {
      projectId: 'default', task: makeTask({ steps: [] }), apply: true,
    }));
    assert.equal(invalid.status, 400, invalid.text);
    assert.equal(invalid.body.ok, false);
    assert.equal(invalid.body.code, 'E_BOT_TASK');

    const malformed = await request(base, '/api/bot/runs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
    });
    assert.equal(malformed.status, 400, malformed.text);
    assert.equal(malformed.body.ok, false);
    assert.equal(malformed.body.code, 'E_JSON');
  });
});

test('standalone bot server starts on an ephemeral loopback port and serves the API', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-s4-cli-'));
  const child = spawn(process.execPath, [BIN, '--root', root, '--host', '127.0.0.1', '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  try {
    const deadline = Date.now() + 8000;
    let match = null;
    while (Date.now() < deadline && !match) {
      match = stdout.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/i);
      if (!match) await sleep(20);
    }
    assert.ok(match, `server did not announce listen URL; stdout=${stdout}; stderr=${stderr}`);
    const out = await request(match[1], '/api/bot/runs?projectId=default');
    assert.equal(out.status, 200, out.text);
    assert.equal(out.body.ok, true);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), sleep(2000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok  ${name}`);
  } catch (error) {
    failed++;
    console.error(`not ok  ${name}`);
    console.error(error?.stack || error);
  }
}
console.log(`Ran ${tests.length} tests`);
console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
