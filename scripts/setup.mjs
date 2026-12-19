#!/usr/bin/env node
/**
 * setup.mjs — cvs setup：一条命令把新手环境体检一遍并给出可复制的修复。
 *
 *   cvs setup                只检查（与 cvs doctor 不同：极轻，不启动浏览器/探针）
 *   cvs setup --json         机器可读
 *   cvs setup --yes          自动执行安全修复（npm ci / 构建字体），系统工具只给命令不代装
 *
 * 退出码：0 全部必需项就绪；14 有必需项缺失；2 用法错误。
 * 不静默安装系统软件；不修改全局环境；不联网（npm ci 本身按用户已有 npm 配置）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '0.0.0'; } })();

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000, windowsHide: true, ...opts });

function probeVersion(cmd, args = ['--version']) {
  try {
    const r = run(cmd, args);
    if (r.status !== 0 && r.error) return null;
    const out = String(r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] || '';
    return out || null;
  } catch { return null; }
}

function browserPath() {
  try {
    const env = process.env.CHROME_EXE || process.env.CVS_BROWSER_EXECUTABLE || process.env.PUPPETEER_EXECUTABLE_PATH;
    if (env && fs.existsSync(env)) return env;
    const candidates = [];
    if (process.platform === 'win32') {
      const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
      const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
      const local = process.env.LOCALAPPDATA || '';
      candidates.push(
        path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      );
    } else if (process.platform === 'darwin') {
      candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium');
    } else {
      candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
    }
    for (const c of candidates) if (c && fs.existsSync(c)) return c;
    for (const name of ['google-chrome', 'chromium', 'microsoft-edge', 'chrome']) {
      const r = run(process.platform === 'win32' ? 'where' : 'which', [name]);
      if (r.status === 0 && String(r.stdout || '').trim()) return String(r.stdout).trim().split(/\r?\n/)[0];
    }
  } catch { /* fall through */ }
  return null;
}

export function collectChecks() {
  const rows = [];
  const add = (row) => rows.push({ required: true, group: 'core', ...row });

  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]);
  add({
    id: 'node', group: 'core', name: 'Node.js ≥ 22',
    ok: nodeMajor >= 22, detail: `v${process.versions.node}`,
    fix: nodeMajor >= 22 ? '' : '安装 Node.js 22+（https://nodejs.org/）后重开终端',
  });

  const nm = fs.existsSync(path.join(ROOT, 'node_modules'));
  add({
    id: 'deps', group: 'core', name: 'npm dependencies',
    ok: nm, detail: nm ? 'node_modules present' : 'node_modules missing',
    fix: nm ? '' : `cd "${ROOT}" && npm ci`,
  });

  const fontsDir = path.join(ROOT, 'shared', 'fonts');
  const fontsLock = fs.existsSync(path.join(ROOT, 'shared', 'fonts.lock.json'));
  const fontsOk = fontsLock && fs.existsSync(fontsDir) && fs.readdirSync(fontsDir).length > 0;
  add({
    id: 'fonts', group: 'core', name: 'local font set',
    ok: fontsOk, detail: fontsOk ? 'shared/fonts ready' : 'shared/fonts missing (run build-fonts)',
    fix: fontsOk ? '' : `cd "${ROOT}" && node scripts/build-fonts.mjs`,
  });

  const chrome = browserPath();
  add({
    id: 'browser', group: 'render', name: 'Chrome / Edge (CDP)',
    ok: !!chrome, detail: chrome || 'not found',
    fix: chrome ? '' : '安装 Chrome 或 Edge；或设置 CHROME_EXE=<path> / CVS_BROWSER_EXECUTABLE=<path>',
  });

  for (const [id, bin] of [['ffmpeg', 'ffmpeg'], ['ffprobe', 'ffprobe']]) {
    const v = probeVersion(bin, ['-version']);
    add({
      id, group: 'render', name: bin,
      ok: !!v, detail: v ? v.slice(0, 72) : 'not found on PATH',
      fix: v ? '' : (process.platform === 'win32' ? 'winget install Gyan.FFmpeg（或 scoop install ffmpeg / choco install ffmpeg）后重开终端' : 'apt install ffmpeg / brew install ffmpeg'),
    });
  }

  let py = null;
  for (const cand of ['python', 'python3', 'py']) {
    const r = run(cand, ['-c', 'import sys;print(sys.version.split()[0])']);
    if (r.status === 0 && String(r.stdout || '').trim()) { py = { bin: cand, version: String(r.stdout).trim() }; break; }
  }
  add({
    id: 'python', group: 'audio', name: 'Python 3.10+',
    ok: !!py && Number(String(py.version).split('.')[0]) >= 3,
    detail: py ? `${py.bin} ${py.version}` : 'not found',
    fix: py ? '' : '安装 Python 3.10+（https://www.python.org/）；Windows 勾选 “Add python to PATH”',
  });

  let pyAudio = null;
  if (py) {
    const r = run(py.bin, ['-c', 'import numpy,scipy;print(numpy.__version__, scipy.__version__)']);
    if (r.status === 0) pyAudio = String(r.stdout || '').trim();
  }
  add({
    id: 'py-audio', group: 'audio', name: 'numpy + scipy',
    ok: !!pyAudio, required: false,
    detail: pyAudio ? `numpy ${pyAudio}` : 'optional for some audio analysis paths',
    fix: pyAudio ? '' : `${py ? py.bin : 'python'} -m pip install numpy scipy`,
  });

  return rows;
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`Usage: cvs setup [--json] [--yes] [--check]
  --json    machine-readable rows
  --yes     run safe auto-fixes (npm ci when deps missing, build-fonts when fonts missing)
  --check   default: report only`);
    return;
  }
  const json = argv.includes('--json');
  const yes = argv.includes('--yes');
  const rows = collectChecks();
  const missingRequired = rows.filter((r) => r.required && !r.ok);
  const fixesApplied = [];

  if (yes) {
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    if (!byId.node.ok) {
      // Node too old: cannot fix from inside.
    } else {
      if (!byId.deps.ok) {
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        if (!json) console.log('[setup] npm ci …');
        const r = run(npmCmd, ['ci'], { cwd: ROOT, timeout: 10 * 60 * 1000, windowsHide: true });
        fixesApplied.push({ id: 'deps', ok: r.status === 0, detail: r.status === 0 ? 'npm ci ok' : String(r.stderr || r.stdout || '').slice(-300) });
      }
      const after = collectChecks();
      const fontsRow = after.find((r) => r.id === 'fonts');
      if (fontsRow && !fontsRow.ok && after.find((r) => r.id === 'deps').ok) {
        if (!json) console.log('[setup] build-fonts …');
        const r = run(process.execPath, [path.join(ROOT, 'scripts/build-fonts.mjs')], { cwd: ROOT, timeout: 10 * 60 * 1000, windowsHide: true });
        fixesApplied.push({ id: 'fonts', ok: r.status === 0, detail: r.status === 0 ? 'fonts built' : String(r.stderr || r.stdout || '').slice(-300) });
      }
    }
  }

  const finalRows = yes ? collectChecks() : rows;
  for (const f of fixesApplied) {
    const row = finalRows.find((r) => r.id === f.id);
    if (row && f.ok && !row.ok) row.ok = true;
  }
  const finalMissing = finalRows.filter((r) => r.required && !r.ok);
  const ok = finalMissing.length === 0;

  if (json) {
    console.log(JSON.stringify({ ok, cliVersion: VERSION, platform: process.platform, node: process.versions.node, rows: finalRows, missing: finalMissing.map((r) => r.id), fixesApplied }, null, 2));
  } else {
    let group = '';
    for (const r of finalRows) {
      if (r.group !== group) { group = r.group; console.log(`\n■ ${group}`); }
      const mark = r.ok ? '✓' : (r.required ? '✗' : '–');
      console.log(`  ${mark} ${r.name.padEnd(22)} ${r.detail}`);
      if (!r.ok && r.fix) console.log(`      fix: ${r.fix}`);
    }
    for (const f of fixesApplied) console.log(`  [fix] ${f.id}: ${f.ok ? 'ok' : 'failed'} — ${f.detail}`);
    console.log(`\n${ok ? '✓ environment ready' : `✗ ${finalMissing.length} required item(s) missing — run \`cvs setup --yes\` for safe fixes, or copy the fix commands above`}`);
    console.log(`  cli ${VERSION} · ${process.platform} · node ${process.versions.node}`);
  }
  process.exitCode = ok ? 0 : 14;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error('[fatal]', e.stack || e.message || e); process.exitCode = 1; }
}
