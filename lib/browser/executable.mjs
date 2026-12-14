import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function isFile(filePath) {
  if (!filePath) return false;
  try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

function resolveOnPath(command) {
  if (!command) return null;
  if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return isFile(command) ? command : null;
  }
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function envValue(name) {
  const hit = Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase());
  return hit ? process.env[hit] : undefined;
}

/** Ordered, existing Chrome/Edge/Chromium executables for the current host. */
export function browserCandidates() {
  const out = [];
  const add = (candidate) => {
    const resolved = candidate && !isFile(candidate) ? resolveOnPath(candidate) : candidate;
    if (resolved && isFile(resolved) && !out.includes(resolved)) out.push(resolved);
  };
  add(process.env.CVS_BROWSER_EXECUTABLE);
  add(process.env.CHROME_EXE);
  add(process.env.PUPPETEER_EXECUTABLE_PATH);
  if (process.platform === 'win32') {
    const roots = [envValue('PROGRAMFILES'), envValue('PROGRAMFILES(X86)'), envValue('LOCALAPPDATA')].filter(Boolean);
    for (const root of roots) {
      add(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      add(path.join(root, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'));
      add(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      add(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    add('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    add('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    add('/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    add(path.join(os.homedir(), '.local', 'opt', 'chrome-for-testing', 'chrome-linux64', 'chrome'));
    for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']) add(candidate);
  }
  return out;
}

/** Resolve an explicit browser path or auto-detect a system browser. */
export function resolveBrowserExecutable(executablePath = null) {
  if (executablePath) {
    const resolved = path.resolve(String(executablePath));
    if (!isFile(resolved)) {
      const error = new Error(`browser executable does not exist: ${resolved}`);
      error.code = 'E_BROWSER_UNAVAILABLE';
      throw error;
    }
    return resolved;
  }
  return browserCandidates()[0] || null;
}
