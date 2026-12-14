import assert from 'node:assert/strict';
import path from 'node:path';
import { browserCandidates, resolveBrowserExecutable } from '../lib/browser/executable.mjs';

const originalCvs = process.env.CVS_BROWSER_EXECUTABLE;
const originalChrome = process.env.CHROME_EXE;
const originalPuppeteer = process.env.PUPPETEER_EXECUTABLE_PATH;
try {
  delete process.env.CVS_BROWSER_EXECUTABLE;
  delete process.env.CHROME_EXE;
  delete process.env.PUPPETEER_EXECUTABLE_PATH;

  assert.equal(resolveBrowserExecutable(process.execPath), path.resolve(process.execPath));
  assert.throws(() => resolveBrowserExecutable(path.join(process.cwd(), 'definitely-missing-browser.exe')), (error) => error.code === 'E_BROWSER_UNAVAILABLE');

  process.env.CVS_BROWSER_EXECUTABLE = process.execPath;
  assert.equal(resolveBrowserExecutable(), path.resolve(process.execPath));
  delete process.env.CVS_BROWSER_EXECUTABLE;

  process.env.CHROME_EXE = process.execPath;
  assert.equal(resolveBrowserExecutable(), path.resolve(process.execPath));
  delete process.env.CHROME_EXE;

  const candidates = browserCandidates();
  assert.ok(Array.isArray(candidates));
  assert.ok(candidates.every((candidate) => path.isAbsolute(candidate)));
  assert.equal(new Set(candidates).size, candidates.length);
  console.log(`[test-browser-executable] ${candidates.length} system browser candidate(s); explicit/env/invalid path checks passed`);
} finally {
  if (originalCvs === undefined) delete process.env.CVS_BROWSER_EXECUTABLE; else process.env.CVS_BROWSER_EXECUTABLE = originalCvs;
  if (originalChrome === undefined) delete process.env.CHROME_EXE; else process.env.CHROME_EXE = originalChrome;
  if (originalPuppeteer === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH; else process.env.PUPPETEER_EXECUTABLE_PATH = originalPuppeteer;
}
