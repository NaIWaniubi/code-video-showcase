/**
 * playwright-adapter.mjs — 唯一的真实浏览器适配器（生产与测试共用）。
 *
 * 为什么合并：此前生产链路用的是 session.mjs 里内联的 createPlaywrightAdapter，
 * 测试里另有一份 lib/browser/adapters/cdp-adapter.mjs。两份实现已经开始漂移：
 * 生产那份没有设置默认超时（evaluate 可能无限等）、没有按 signal 取消、
 * extract 的 timeout 参数其实被当成 evaluate 的实参传了进去；
 * 测试那份用 playwright 的 proxy 选项而生产用 --proxy-server 参数，
 * 截图目录规则还不一样。测试再全也测不到生产的实现。
 *
 * 现在合成一份，取两边的长处：
 *   - 生产语义：--proxy-server/--proxy-bypass-list 参数、context.route 的 URL 策略、
 *     storageState 恢复、截图路径由上层（Bot/MCP）约束；
 *   - 补齐：默认超时、按 signal 取消并关页、extract 走 locator 以便真正受超时约束。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createPinnedNetworkGuard } from '../network-guard.mjs';
import { resolveBrowserExecutable } from '../executable.mjs';
import { resolveActionLocator } from '../locator.mjs';
import { runPageAssertion } from '../assertion.mjs';
import { createBrowserObservability } from '../observability.mjs';
import { validateBrowserUrl } from '../url-policy.mjs';

function playwrightRestoreScript() {
  return ({ origins, sessionStorage }) => {
    try {
      const origin = location.origin;
      const local = origins.find((entry) => entry.origin === origin)?.localStorage ?? [];
      for (const { name, value } of local) localStorage.setItem(name, value);
      const session = sessionStorage.find((entry) => entry.origin === origin)?.items ?? [];
      for (const { name, value } of session) sessionStorage.setItem(name, value);
    } catch {
      // Storage can be unavailable on about:blank or restricted origins.
    }
  };
}

async function collectSessionStorage(page) {
  try {
    const origin = new URL(page.url()).origin;
    if (origin === 'null') return [];
    const items = await page.evaluate(() => Object.entries(sessionStorage).map(([name, value]) => ({ name, value })));
    return [{ origin, items }];
  } catch {
    return [];
  }
}

/** 取消信号：中断动作并关掉页面（否则页面会继续跑完，后台动作变成副作用）。 */
function runPageOperation(page, operation, signal) {
  if (!signal) return operation();
  if (signal.aborted) {
    const error = new Error('browser action cancelled');
    error.code = 'E_BROWSER_CANCELLED';
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      Promise.resolve(page.close()).catch(() => {});
      const error = new Error('browser action cancelled');
      error.code = 'E_BROWSER_CANCELLED';
      reject(error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    let promise;
    try {
      promise = operation();
    } catch (error) {
      finish(reject, error);
      return;
    }
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

export async function createPlaywrightAdapter(options = {}) {
  let chromiumModule = options.chromium;
  if (!chromiumModule) {
    try {
      ({ chromium: chromiumModule } = await import('playwright-core'));
    } catch (error) {
      const failure = new Error('playwright-core is not installed; inject an adapter instead');
      failure.code = 'E_BROWSER_ACTION';
      throw failure;
    }
  }
  const networkGuardFactory = typeof options.networkGuardFactory === 'function'
    ? options.networkGuardFactory
    : createPinnedNetworkGuard;
  const allowPrivateNetwork = options.allowPrivateNetwork === true;
  let browser = null;
  let context = null;
  let page = null;
  let networkGuard = null;
  let observability = null;
  const attached = Boolean(options.endpoint);
  const defaultTimeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30000;
  try {
    if (attached) {
      browser = await chromiumModule.connectOverCDP(options.endpoint, { timeout: defaultTimeoutMs });
      context = await browser.newContext();
      page = await context.newPage();
    } else {
      networkGuard = await networkGuardFactory({ allowPrivateNetwork });
      const proxyBypass = allowPrivateNetwork ? '127.0.0.1;localhost;::1' : '<-loopback>';
      const launchExecutable = resolveBrowserExecutable(options.executablePath);
      context = await chromiumModule.launchPersistentContext(options.userDataDir, {
        headless: options.headless,
        executablePath: launchExecutable ?? undefined,
        timeout: defaultTimeoutMs,
        args: [`--proxy-server=${networkGuard.proxyServer}`, `--proxy-bypass-list=${proxyBypass}`],
      });
      browser = context.browser();
      page = context.pages()[0] ?? await context.newPage();
    }
    if (options.storageState) {
      if (options.storageState.cookies.length) await context.addCookies(options.storageState.cookies);
      await context.addInitScript(playwrightRestoreScript(), {
        origins: options.storageState.origins,
        sessionStorage: options.storageState.sessionStorage,
      });
    }
    await context.route('**/*', async (route) => {
      try {
        await validateBrowserUrl(route.request().url(), { allowPrivateNetwork });
        await route.continue();
      } catch {
        await route.abort('blockedbyclient');
      }
    });
    // 默认超时：没有它，evaluate 这类不受显式 timeout 约束的调用会一直挂着。
    // 默认超时：没有它，evaluate 这类不受显式 timeout 约束的调用会一直挂着。
    // 注入的假页面可能没实现这两个方法，缺省跳过即可（行为不变）。
    if (typeof page.setDefaultTimeout === 'function') page.setDefaultTimeout(defaultTimeoutMs);
    if (typeof page.setDefaultNavigationTimeout === 'function') page.setDefaultNavigationTimeout(defaultTimeoutMs);
    observability = createBrowserObservability(page);
  } catch (error) {
    try { observability?.close(); } catch { /* ignore */ }
    try { await browser?.close(); } catch { /* ignore */ }
    if (networkGuard) await networkGuard.close();
    throw error;
  }
  const current = () => page.url();
  return {
    adapter: {
      async navigate({ url, timeoutMs, waitUntil, signal = null }) {
        return runPageOperation(page, async () => {
          await validateBrowserUrl(url, { allowPrivateNetwork });
          const fromUrl = current();
          const response = await page.goto(url, { timeout: timeoutMs, waitUntil });
          return { fromUrl, url: current(), title: await page.title(), status: response ? response.status() : 'ok' };
        }, signal);
      },
      async click({ selector, fallbackSelectors = [], timeoutMs, button, clickCount, signal = null }) {
        return runPageOperation(page, async () => {
          const fromUrl = current();
          const resolved = await resolveActionLocator(page, selector, fallbackSelectors, { timeoutMs, state: 'visible' });
          await resolved.locator.click({ timeout: timeoutMs, button, clickCount });
          return { fromUrl, url: current(), selector: resolved.selector };
        }, signal);
      },
      async type({ selector, fallbackSelectors = [], text, timeoutMs, clear, delayMs, signal = null }) {
        return runPageOperation(page, async () => {
          const fromUrl = current();
          const resolved = await resolveActionLocator(page, selector, fallbackSelectors, { timeoutMs, state: 'visible' });
          if (clear) await resolved.locator.fill(text, { timeout: timeoutMs });
          else await resolved.locator.pressSequentially(text, { timeout: timeoutMs, delay: delayMs });
          return { selector: resolved.selector, length: text.length, fromUrl, url: current() };
        }, signal);
      },
      async extract({ selector = null, fallbackSelectors = [], mode, timeoutMs, signal = null }) {
        return runPageOperation(page, async () => {
          let value;
          if (selector == null) {
            // 走 locator 才能真正受 timeout 约束；evaluate 的第二个参数是实参，不是选项。
            value = mode === 'html'
              ? await page.content()
              : mode === 'value'
                ? await page.title()
                : await page.locator('body').innerText({ timeout: timeoutMs });
          } else {
            const resolved = await resolveActionLocator(page, selector, fallbackSelectors, { timeoutMs, state: 'attached' });
            if (mode === 'html') value = await resolved.locator.innerHTML({ timeout: timeoutMs });
            else if (mode === 'value') value = await resolved.locator.inputValue({ timeout: timeoutMs });
            else value = await resolved.locator.textContent({ timeout: timeoutMs });
            selector = resolved.selector;
          }
          return { mode, selector, value };
        }, signal);
      },
      async screenshot({ outPath, fullPage, timeoutMs, signal = null }) {
        return runPageOperation(page, async () => {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          await page.screenshot({ path: outPath, fullPage, timeout: timeoutMs });
          const bytes = fs.readFileSync(outPath);
          return { path: outPath, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, mime: 'image/png' };
        }, signal);
      },
      async wait({ selector = null, fallbackSelectors = [], state, timeoutMs, urlPattern, signal = null }) {
        return runPageOperation(page, async () => {
          if (selector != null) {
            const resolved = await resolveActionLocator(page, selector, fallbackSelectors, { timeoutMs, state });
            await resolved.locator.waitFor({ state, timeout: timeoutMs });
          }
          if (urlPattern) await page.waitForURL(urlPattern, { timeout: timeoutMs });
          return { matched: true, url: current() };
        }, signal);
      },
      async assert(args, signal = null) {
        return runPageOperation(page, () => runPageAssertion(page, args), signal);
      },
      async inspect(args = {}, signal = null) {
        return runPageOperation(page, () => observability.inspect(args), signal);
      },
      async select({ selector, fallbackSelectors = [], value, label, index, timeoutMs, signal = null }) {
        return runPageOperation(page, async () => {
          const resolved = await resolveActionLocator(page, selector, fallbackSelectors, { timeoutMs, state: 'visible' });
          const selection = value !== undefined ? value : label !== undefined ? { label } : { index };
          await resolved.locator.selectOption(selection, { timeout: timeoutMs });
          return { selector: resolved.selector, values: value ?? label ?? index };
        }, signal);
      },
      async press({ selector = null, fallbackSelectors = [], key, timeoutMs, signal = null }) {
        return runPageOperation(page, async () => {
          if (selector != null) {
            const resolved = await resolveActionLocator(page, selector, fallbackSelectors, { timeoutMs, state: 'visible' });
            await resolved.locator.press(key, { timeout: timeoutMs });
            return { selector: resolved.selector, key };
          }
          await page.keyboard.press(key, { timeout: timeoutMs });
          return { selector: null, key };
        }, signal);
      },
      async back({ timeoutMs, signal = null }) {
        return runPageOperation(page, async () => {
          const fromUrl = current();
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
          return { fromUrl, url: current() };
        }, signal);
      },
      async forward({ timeoutMs, signal = null }) {
        return runPageOperation(page, async () => {
          const fromUrl = current();
          await page.goForward({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
          return { fromUrl, url: current() };
        }, signal);
      },
      async close() {
        try {
          observability?.close();
          if (attached) {
            try { await context?.close(); } catch { /* disconnect even if the owned context is already gone */ }
            try { await browser?.close(); } catch { /* best effort disconnect */ }
          } else if (browser) await browser.close();
          else if (context) await context.close();
        } finally {
          if (networkGuard) await networkGuard.close();
        }
      },
    },
    async saveState() {
      const native = await context.storageState();
      return { cookies: native.cookies, origins: native.origins, sessionStorage: await collectSessionStorage(page) };
    },
  };
}

export const openPlaywrightAdapter = createPlaywrightAdapter;
