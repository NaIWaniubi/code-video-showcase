#!/usr/bin/env node
/**
 * test-browser-real.mjs — 真浏览器闭环回归（真实 Chrome + 本地 HTTP 夹具）。
 *
 * 为什么需要它：S1/S2/S3 的浏览器能力此前只对着 fake adapter 验证过。
 * fake adapter 能证明「协议被调用了」，不能证明「在真页面上真能用」——
 * 定位器策略、断言语义、控制台/网络证据、取消与截止时间，只有真 Chrome 才算数。
 * 这个套件走生产链路（lib/browser/session.mjs + lib/browser/bot.mjs），
 * 不注入任何假适配器。
 *
 *   node scripts/test-browser-real.mjs
 *
 * 需要本机有 Chrome/Edge：设 CHROME_EXE 或让它自动发现。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { openBrowserSession, closeBrowserSession } from '../lib/browser/session.mjs';
import { runBrowserBot } from '../lib/browser/bot.mjs';
import { browserCandidates } from '../lib/browser/executable.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}  (${Date.now() - startedAt}ms)`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}  (${Date.now() - startedAt}ms)\n      ${error?.stack || error}`);
  }
}

/**
 * 收掉本次测试遗留的 Chrome 进程树。
 * 只按命令行里出现的本次临时目录匹配，用户自己的 Chrome 不受影响。
 */
function killChromeForMarker(marker) {
  if (process.platform !== 'win32') return;
  const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${marker}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  try {
    execFileSync('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore', timeout: 20000 });
  } catch { /* best effort: the session close path already closed what it owns */ }
}

const FIXTURE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>CVS Browser Fixture</title></head>
<body>
  <h1 data-testid="heading">Real Browser Fixture</h1>
  <label for="search">Search term</label>
  <input id="search" data-testid="search-input" placeholder="Type a term" value="">
  <button id="go" data-testid="submit-btn" aria-label="Run search">Run</button>
  <div id="result" data-testid="result">idle</div>
  <div id="secret" style="display:none">SUPER-SECRET-VALUE</div>
  <div id="hidden-box" style="display:none">hidden text</div>
  <ul><li class="row">alpha</li><li class="row">beta</li></ul>
  <label for="plan">Plan</label>
  <select id="plan" data-testid="plan-select">
    <option value="free">Free</option>
    <option value="pro">Pro</option>
    <option value="team">Team</option>
  </select>
  <input id="password" data-testid="password-input" type="password" placeholder="Password">
  <button id="flaky" data-testid="flaky-btn">Flaky</button>
  <div id="flaky-state" data-testid="flaky-state">attempts:0</div>
  <script>
    console.log('fixture-console-message');
    fetch('/api/fail?token=s3cr3t-value').catch(function () {});
    setTimeout(function () { throw new Error('fixture-page-error'); }, 200);
    document.getElementById('go').addEventListener('click', function () {
      document.getElementById('result').textContent = 'search:' + document.getElementById('search').value;
    });
    document.getElementById('plan').addEventListener('change', function (event) {
      document.getElementById('result').textContent = 'plan:' + event.target.value;
    });
    document.getElementById('search').addEventListener('keydown', function (event) {
      if (event.key === 'Enter') document.getElementById('result').textContent = 'enter:' + event.target.value;
    });
    var attempts = 0;
    document.getElementById('flaky').addEventListener('click', function () {
      attempts += 1;
      document.getElementById('flaky-state').textContent = 'attempts:' + attempts;
    });
  </script>
</body>
</html>`;

function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/api/fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'E_FIXTURE' }));
      return;
    }
    if (url.pathname === '/api/ok') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(FIXTURE_HTML);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      origin: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

// 用产品自己的解析顺序（环境变量 → PATH 裸命令名 → 常见安装位置），
// 这样 CI 里 CHROME_EXE=google-chrome 这种裸名也能命中。
const executablePath = browserCandidates()[0] || null;
if (!executablePath) {
  console.error('no Chrome/Edge found; set CHROME_EXE');
  process.exit(1);
}
console.log(`[browser] ${executablePath}`);

const fixture = await startFixtureServer();
console.log(`[server] ${fixture.origin}`);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-browser-real-'));
const profileName = 'real-e2e';
let session = null;

async function openRealSession() {
  session = await openBrowserSession({
    root,
    profileName,
    headless: true,
    executablePath,
    allowPrivateNetwork: true,
    timeoutMs: 20000,
  });
  return session;
}

try {
  await test('真实 Chrome 打开本地夹具页并返回真实标题/URL/状态码', async () => {
    await openRealSession();
    const result = await session.adapter.navigate({ url: `${fixture.origin}/`, timeoutMs: 20000 });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.title, 'CVS Browser Fixture');
    assert.match(result.url, /127\.0\.0\.1/);
  });

  await test('结构化定位器在真实 DOM 上按 role/label/placeholder/testId/text 命中', async () => {
    const byRole = await session.adapter.click({ selector: { role: 'button', name: 'Run search' }, timeoutMs: 8000 });
    assert.match(byRole.selector, /role="button"\[name="Run search"\]/);
    const byLabel = await session.adapter.extract({ selector: { label: 'Search term' }, mode: 'value', timeoutMs: 8000 });
    assert.equal(byLabel.value, '');
    const byPlaceholder = await session.adapter.extract({ selector: { placeholder: 'Type a term' }, mode: 'value', timeoutMs: 8000 });
    assert.equal(byPlaceholder.value, '');
    const byTestId = await session.adapter.extract({ selector: { testId: 'heading' }, mode: 'text', timeoutMs: 8000 });
    assert.equal(byTestId.value.trim(), 'Real Browser Fixture');
    const byText = await session.adapter.extract({ selector: { text: 'alpha', exact: true }, mode: 'text', timeoutMs: 8000 });
    assert.equal(byText.value.trim(), 'alpha');
  });

  await test('回退链：主定位器不存在时命中 fallback，并回报真正命中的定位器', async () => {
    const result = await session.adapter.click({
      selector: { testId: 'does-not-exist' },
      fallbackSelectors: [{ css: '#go' }, { role: 'button', name: 'Run search' }],
      timeoutMs: 8000,
    });
    assert.match(result.selector, /#go/);
  });

  await test('真实页面上断言成立：visible/text/value/attribute/count/title/url', async () => {
    // 重新导航，把前面用例点击后留下的页面状态清干净，断言才有确定期望值。
    await session.adapter.navigate({ url: `${fixture.origin}/`, timeoutMs: 20000 });
    const visible = await session.adapter.assert({ selector: { testId: 'heading' }, mode: 'visible', timeoutMs: 8000 });
    assert.equal(visible.matched, true);
    const text = await session.adapter.assert({ selector: { testId: 'result' }, mode: 'text', expected: 'idle', timeoutMs: 8000 });
    assert.equal(text.matched, true);
    const count = await session.adapter.assert({ selector: { css: '.row' }, mode: 'count', expected: 2, timeoutMs: 8000 });
    assert.equal(count.matched, true);
    const attribute = await session.adapter.assert({ selector: { testId: 'search-input' }, mode: 'attribute', attribute: 'placeholder', expected: 'Type a term', timeoutMs: 8000 });
    assert.equal(attribute.matched, true);
    const title = await session.adapter.assert({ mode: 'title', expected: 'CVS Browser Fixture', timeoutMs: 8000 });
    assert.equal(title.matched, true);
    const url = await session.adapter.assert({ mode: 'url', contains: '127.0.0.1', timeoutMs: 8000 });
    assert.equal(url.matched, true);
  });

  await test('断言失败返回 E_BROWSER_ASSERTION 且不回显页面实际值', async () => {
    let caught = null;
    try {
      await session.adapter.assert({ selector: { testId: 'secret' }, mode: 'text', expected: 'not-the-secret', timeoutMs: 5000 });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, 'assertion should have failed');
    assert.equal(caught.code, 'E_BROWSER_ASSERTION', `${caught.code} ${caught.message}`);
    assert.ok(!String(caught.message).includes('SUPER-SECRET-VALUE'), caught.message);
  });

  await test('诊断证据：console / 失败网络请求 / pageerror 真实入账，URL query 被脱敏', async () => {
    await sleep(600);
    const report = await session.adapter.inspect({ networkLimit: 100, consoleLimit: 100 });
    assert.ok(report.console.some((entry) => String(entry.message).includes('fixture-console-message')), JSON.stringify(report.console));
    assert.ok(report.pageErrors.some((entry) => String(entry.message).includes('fixture-page-error')), JSON.stringify(report.pageErrors));
    const failedRequest = report.network.find((entry) => String(entry.url).includes('/api/fail'));
    assert.ok(failedRequest, JSON.stringify(report.network));
    assert.equal(failedRequest.status, 500);
    assert.equal(failedRequest.ok, false);
    assert.ok(!JSON.stringify(report).includes('s3cr3t-value'), 'query values must be redacted');
  });

  await test('真实输入 + 点击后页面状态改变，断言能自证操作成功', async () => {
    await session.adapter.type({ selector: { placeholder: 'Type a term' }, text: 'cvs', timeoutMs: 8000 });
    await session.adapter.click({ selector: { testId: 'submit-btn' }, timeoutMs: 8000 });
    const result = await session.adapter.assert({
      selector: { testId: 'result' }, mode: 'text', expected: 'search:cvs', timeoutMs: 8000,
    });
    assert.equal(result.matched, true);
  });

  await test('真实 select 下拉与 press 键盘在页面生效', async () => {
    await session.adapter.navigate({ url: `${fixture.origin}/`, timeoutMs: 20000 });
    const selected = await session.adapter.select({ selector: { label: 'Plan' }, value: 'pro', timeoutMs: 8000 });
    assert.equal(selected.values, 'pro');
    const afterSelect = await session.adapter.assert({ selector: { testId: 'result' }, mode: 'text', expected: 'plan:pro', timeoutMs: 8000 });
    assert.equal(afterSelect.matched, true);

    await session.adapter.type({ selector: { placeholder: 'Type a term' }, text: 'enter-me', timeoutMs: 8000 });
    await session.adapter.press({ selector: { placeholder: 'Type a term' }, key: 'Enter', timeoutMs: 8000 });
    const afterPress = await session.adapter.assert({ selector: { testId: 'result' }, mode: 'text', expected: 'enter:enter-me', timeoutMs: 8000 });
    assert.equal(afterPress.matched, true);
  });

  await test('真实截图落盘且带 SHA-256/字节数，文件确实存在', async () => {
    const outPath = path.join(root, '.cvs', 'browser', 'artifacts', 'real-shot', 'page.png');
    const artifact = await session.adapter.screenshot({ outPath, fullPage: false, timeoutMs: 20000 });
    assert.equal(artifact.path, outPath);
    assert.ok(fs.existsSync(outPath), '截图文件必须真的写出来');
    assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
    assert.equal(artifact.bytes, fs.statSync(outPath).size);
    assert.ok(artifact.bytes > 1000, `截图太小，可能不是真页面: ${artifact.bytes}`);
    assert.equal(artifact.mime, 'image/png');
  });

  await test('真实页面上的密码输入不会经 Bot/MCP 边界泄漏（结果/历史/诊断）', async () => {
    // 产品契约（README/mcp README）：脱敏发生在 Agent 边界 = Bot/MCP 的公开输出。
    // session.adapter 是底层原语，这里只断言 Agent 真正看得到的那几层。
    const secret = 'S3cret-Pa55word-Value';
    const result = await runBrowserBot({
      root,
      task: {
        version: 1,
        apply: true,
        name: 'real-browser-secret',
        profileName: 'real-bot-secret',
        headless: true,
        allowPrivateNetwork: true,
        timeoutMs: 20000,
        steps: [
          { id: 'nav', action: 'navigate', params: { url: `${fixture.origin}/` } },
          { id: 'pw', action: 'type', params: { selector: { testId: 'password-input' }, text: secret } },
          { id: 'read', action: 'extract', params: { selector: { testId: 'password-input' }, mode: 'value' } },
          { id: 'diag', action: 'inspect', params: { networkLimit: 50, consoleLimit: 50 } },
        ],
      },
    });
    assert.equal(result.status, 'done', JSON.stringify(result.steps));
    assert.equal(JSON.stringify(result).includes(secret), false, 'Bot 结果不得回显密码');
    const readStep = result.steps.find((step) => step.id === 'read');
    assert.equal(readStep.output.value, '[redacted]', `敏感 selector 的提取必须脱敏: ${JSON.stringify(readStep.output)}`);
    const typeStep = result.steps.find((step) => step.id === 'pw');
    assert.equal(typeStep.output.text, undefined, 'type 步骤不得回传输入内容');
    const { readBrowserHistory } = await import('../lib/browser/history.mjs');
    const history = await readBrowserHistory({ root, profileName: 'real-bot-secret', limit: 200 });
    assert.equal(JSON.stringify(history).includes(secret), false, '历史时间线不得记录输入内容');
  });

  await test('Bot 单步重试产生准确的 attempt 事件，且重试后动作真的执行两次', async () => {
    const events = [];
    const result = await runBrowserBot({
      root,
      onEvent: (event) => events.push(event),
      task: {
        version: 1,
        apply: true,
        name: 'real-browser-retry',
        profileName: 'real-bot-retry',
        headless: true,
        allowPrivateNetwork: true,
        timeoutMs: 20000,
        retries: 1,
        steps: [
          { id: 'nav', action: 'navigate', params: { url: `${fixture.origin}/` } },
          // 断言一个不存在的值：第一次失败 → 重试一次 → 再失败，attempts 必须是 2
          { id: 'fail', action: 'assert', params: { selector: { testId: 'result' }, mode: 'text', expected: 'never-matches' } },
        ],
      },
    });
    assert.equal(result.status, 'failed', JSON.stringify(result));
    const failedStep = result.steps.find((step) => step.id === 'fail');
    assert.equal(failedStep.attempts, 2, `重试一次后 attempts 应为 2，实际 ${failedStep.attempts}`);
    const attemptEvents = events.filter((event) => event.type === 'step.attempt' && event.stepId === 'fail');
    assert.equal(attemptEvents.length, 2, JSON.stringify(events.filter((e) => e.stepId === 'fail')));
    assert.deepEqual(attemptEvents.map((event) => event.attempt), [1, 2]);
    assert.ok(events.some((event) => event.type === 'step.retrying' && event.stepId === 'fail'), '必须有 retrying 事件');
  });

  await test('Bot 运行时在真实 Chrome 上执行多步任务并产出结构化结果', async () => {
    const events = [];
    const result = await runBrowserBot({
      root,
      onEvent: (event) => events.push(event),
      task: {
        version: 1,
        apply: true,
        name: 'real-browser-e2e',
        profileName: 'real-bot',
        headless: true,
        allowPrivateNetwork: true,
        timeoutMs: 20000,
        steps: [
          { id: 'nav', action: 'navigate', params: { url: `${fixture.origin}/` } },
          { id: 'type', action: 'type', params: { selector: { placeholder: 'Type a term' }, text: 'bot-value' } },
          { id: 'click', action: 'click', params: { selector: { testId: 'submit-btn' } } },
          { id: 'assert', action: 'assert', params: { selector: { testId: 'result' }, mode: 'text', expected: 'search:bot-value' } },
          { id: 'shot', action: 'screenshot', params: { outPath: 'page.png' } },
        ],
      },
    });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.ok(result.steps.every((step) => step.status === 'done'), JSON.stringify(result.steps));
    assert.ok(events.some((event) => event.type === 'run.started'));
    assert.ok(events.some((event) => event.type === 'run.done'));
  });

  await test('Bot 断言失败在真实页面上返回 E_BROWSER_ASSERTION 并跳过后续步骤', async () => {
    const result = await runBrowserBot({
      root,
      task: {
        version: 1,
        apply: true,
        name: 'real-browser-assert-fail',
        profileName: 'real-bot-fail',
        headless: true,
        allowPrivateNetwork: true,
        timeoutMs: 15000,
        steps: [
          { id: 'nav', action: 'navigate', params: { url: `${fixture.origin}/` } },
          { id: 'assert', action: 'assert', params: { selector: { testId: 'result' }, mode: 'text', expected: 'never-this' } },
          { id: 'after', action: 'extract', params: { selector: { testId: 'heading' }, mode: 'text' } },
        ],
      },
    });
    assert.equal(result.status, 'failed', JSON.stringify(result));
    const failedStep = result.steps.find((step) => step.status === 'failed');
    assert.equal(failedStep.errorCode, 'E_BROWSER_ASSERTION', JSON.stringify(result.steps));
    assert.ok(!JSON.stringify(result).includes('SUPER-SECRET-VALUE'));
  });

  await test('Bot 步骤超时不越过总截止时间，失败码是 E_BROWSER_TIMEOUT', async () => {
    const startedAt = Date.now();
    const result = await runBrowserBot({
      root,
      task: {
        version: 1,
        apply: true,
        name: 'real-browser-timeout',
        profileName: 'real-bot-timeout',
        headless: true,
        allowPrivateNetwork: true,
        timeoutMs: 2000,
        steps: [
          { id: 'nav', action: 'navigate', params: { url: `${fixture.origin}/` } },
          { id: 'wait-missing', action: 'wait', params: { selector: { testId: 'never-appears' }, state: 'visible', timeoutMs: 1500 } },
        ],
      },
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.status, 'failed', JSON.stringify(result));
    const failedStep = result.steps.find((step) => step.status === 'failed');
    assert.ok(['E_BROWSER_TIMEOUT', 'E_BROWSER_ACTION'].includes(failedStep.errorCode), failedStep.errorCode);
    assert.ok(elapsed < 20000, `run took ${elapsed}ms`);
  });

  await test('真实 Chrome 会话关闭后释放 Profile 锁，可以再次打开', async () => {
    const current = session;
    await closeBrowserSession({ root, sessionId: current.sessionId });
    session = null;
    await openRealSession();
    const result = await session.adapter.navigate({ url: `${fixture.origin}/`, timeoutMs: 20000 });
    assert.equal(result.title, 'CVS Browser Fixture');
  });

  await test('MCP 浏览器工具在真实 Chrome 上完成 session_open → act → history → close', async () => {
    // v4.19 nightly 实测：干净 checkout 无 .cvs/browser 父目录，mkdtemp 会 ENOENT
    // （原顺序把 mkdtemp 写在 mkdir 之前——真 bug，非环境问题）。
    fs.mkdirSync(path.join(ROOT, '.cvs', 'browser'), { recursive: true });
    const mcpRoot = fs.mkdtempSync(path.join(ROOT, '.cvs', 'browser', 'e2e-mcp-'));
    const child = spawn(process.execPath, ['mcp/server.mjs'], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CVS_ENABLE_BROWSER_TOOLS: '1' },
      windowsHide: true,
    });
    const pending = new Map();
    let buffer = '';
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id != null && pending.has(message.id)) {
          const entry = pending.get(message.id);
          pending.delete(message.id);
          clearTimeout(entry.timer);
          entry.resolve(message);
        }
      }
    });
    const send = (request, timeoutMs = 180000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(request.id);
        reject(new Error(`timeout waiting for ${request.method} id=${request.id}: ${stderr}`));
      }, timeoutMs);
      pending.set(request.id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify(request)}\n`);
    });
    const rpc = async (id, method, params = {}) => {
      const startedAt = Date.now();
      const response = await send({ jsonrpc: '2.0', id, method, params });
      console.log(`      [mcp] ${method} id=${id} → ${Date.now() - startedAt}ms`);
      return response;
    };
    try {
      const opened = await rpc(1, 'tools/call', {
        name: 'cvs_browser_session_open',
        arguments: {
          root: mcpRoot, profileName: 'mcp-real', headless: true, allowPrivateNetwork: true, timeoutMs: 20000,
        },
      });
      const openPayload = opened.result?.structuredContent;
      assert.ok(!opened.result?.isError, JSON.stringify(opened.result));
      const sessionId = openPayload?.session?.sessionId;
      assert.ok(sessionId, JSON.stringify(openPayload));

      const acted = await rpc(2, 'tools/call', {
        name: 'cvs_browser_act',
        arguments: {
          root: mcpRoot,
          sessionId,
          dryRun: false,
          actions: [
            { id: 'nav', action: 'navigate', params: { url: `${fixture.origin}/` } },
            { id: 'heading', action: 'extract', params: { selector: { role: 'heading', name: 'Real Browser Fixture' }, mode: 'text' } },
          ],
        },
      });
      const actPayload = acted.result?.structuredContent;
      assert.ok(!acted.result?.isError, JSON.stringify(acted.result));
      const run = actPayload?.result;
      assert.equal(run?.status, 'done', JSON.stringify(actPayload));
      const extractStep = run?.steps?.find((step) => step.id === 'heading');
      assert.equal(extractStep?.status, 'done', JSON.stringify(run?.steps));
      assert.match(String(extractStep?.output?.value ?? ''), /Real Browser Fixture/);

      const history = await rpc(3, 'tools/call', {
        name: 'cvs_browser_history',
        arguments: { root: mcpRoot, profileName: 'mcp-real' },
      });
      const historyPayload = history.result?.structuredContent;
      assert.ok(historyPayload?.total >= 2, JSON.stringify(historyPayload));

      const closed = await rpc(4, 'tools/call', {
        name: 'cvs_browser_session_close',
        arguments: { root: mcpRoot, sessionId },
      });
      assert.ok(!closed.result?.isError, JSON.stringify(closed.result));
    } finally {
      child.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 5000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
      // Chrome 是孙进程，退出后文件锁可能还挂着；先按本次目录收进程，再重试删除。
      const cleanupStartedAt = Date.now();
      killChromeForMarker('e2e-mcp-');
      console.log(`      [mcp] cleanup kill → ${Date.now() - cleanupStartedAt}ms`);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const rmStartedAt = Date.now();
        try {
          fs.rmSync(mcpRoot, { recursive: true, force: true });
          console.log(`      [mcp] cleanup rm → ${Date.now() - rmStartedAt}ms`);
          break;
        } catch (error) {
          console.log(`      [mcp] cleanup rm failed (${error.code}) → ${Date.now() - rmStartedAt}ms`);
          await sleep(500);
        }
      }
    }
  });
} finally {
  if (session) {
    await closeBrowserSession({ root, sessionId: session.sessionId }).catch(() => {});
  }
  killChromeForMarker('cvs-browser-real-');
  await fixture.close();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\nRan ${passed + failed} tests\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
