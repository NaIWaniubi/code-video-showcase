#!/usr/bin/env node
/**
 * doctor.mjs — one-command environment check for the skill.
 *
 *   node scripts/doctor.mjs            # human table
 *   node scripts/doctor.mjs --json     # machine-readable (+ cliVersion / resolved paths)
 *   node scripts/doctor.mjs --strict   # exit 1 when *anything* is missing (including optional)
 *   node scripts/doctor.mjs --preflight-only [--json]  # disk/memory only; no browser/FFmpeg/Python probes
 *
 * v2.3.5:
 *   - Node 22+ 是默认渲染路径的硬要求（raw CDP 依赖全局 WebSocket）；
 *   - 增加 renderer 能力探测（chrome + playwright/websocket），不再被「playwright 已安装」
 *     误导成「能渲染」——playwright-core 不带浏览器；
 *   - 增加 bash（带音频的 build 走 concat-and-encode.sh）；
 *   - 每行给 code / fix，--json 顶层给 cliVersion 与 resolved 绝对路径。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { collectPreflight, formatPreflightFailure } from './lib/preflight.mjs';
import { resolveBash } from './lib/shell.mjs';

const CLI_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; }
  catch { return '0.0.0'; }
})();

const args = process.argv.slice(2);
const json = args.includes('--json');
const strict = args.includes('--strict');
const preflightOnly = args.includes('--preflight-only');
const root = process.cwd();
const rows = [];
const add = (group, name, ok, detail, required = true, extra = {}) =>
  rows.push({ group, name, ok, detail, required, ...extra });

// Lightweight resource check: deliberately returns before runtime/browser/FFmpeg/Python probes.
if (preflightOnly) {
  let preflight;
  try {
    preflight = collectPreflight({ outputPath: root, env: process.env });
  } catch (error) {
    preflight = {
      ok: false,
      checks: [{
        kind: 'config', path: root, freeBytes: null, totalBytes: null, freePercent: null,
        requiredBytes: null, requiredPercent: null, ok: false,
        message: `preflight configuration error: ${error.message}`,
      }],
      summary: 'preflight failed: config',
    };
  }
  const preflightRows = preflight.checks.map((check) => ({
    group: 'preflight',
    name: check.kind === 'disk' ? 'disk preflight' : check.kind === 'memory' ? 'memory preflight' : 'preflight config',
    ok: check.ok,
    detail: check.message,
    required: true,
    code: 'E_ENV',
    fix: formatPreflightFailure(preflight),
  }));
  const failed = preflightRows.filter((r) => !r.ok).length;
  if (json) {
    console.log(JSON.stringify({
      ok: preflight.ok,
      cliVersion: CLI_VERSION,
      strict,
      preflightOnly: true,
      preflight,
      rows: preflightRows,
      failed,
      warnings: 0,
      strictFailed: failed,
    }, null, 2));
  } else {
    for (const row of preflightRows) {
      console.log(`  ${row.ok ? '✓' : '✗'} ${row.name.padEnd(22)} ${row.detail}`);
      if (!row.ok) console.log(`      ${row.code}: ${row.fix}`);
    }
    console.log(`\n${preflight.ok ? '✓ preflight ready' : `✗ ${failed} preflight check(s) failed`}`);
    console.log(`  cli ${CLI_VERSION} · ${process.platform} · node ${process.versions.node}`);
  }
  process.exit(preflight.ok ? 0 : 1);
}

function run(cmd, a = []) {
  const r = spawnSync(cmd, a, { encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim(), status: r.status, error: r.error };
}

// ── runtime ────────────────────────────────────────────────────────────────
const nodeMajor = Number(process.versions.node.split('.')[0]);
add('runtime', 'node', nodeMajor >= 22, `v${process.versions.node} (need ≥ 22)`, true, {
  code: 'E_NODE',
  fix: 'install Node 22+ (nvm use 22 / winget install OpenJS.NodeJS.LTS)',
});
add('runtime', 'os', true, `${process.platform} ${process.arch}, ${os.cpus().length} cpus`, false);

// ── ffmpeg ─────────────────────────────────────────────────────────────────
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';
const ff = run(FFMPEG, ['-version']);
const ffLine = ff.out.split('\n')[0] || 'not found';
add('ffmpeg', 'ffmpeg', ff.ok, ffLine, true, { code: 'E_NO_FFMPEG', fix: 'winget install Gyan.FFmpeg / apt install ffmpeg' });
if (ff.ok) {
  const enc = run(FFMPEG, ['-hide_banner', '-encoders']);
  add('ffmpeg', 'libx264', /libx264/.test(enc.out), 'H.264 encoder', true, { code: 'E_NO_X264', fix: 'use a full ffmpeg build (gyan.dev full)' });
  add('ffmpeg', 'aac', /\baac\b/.test(enc.out), 'AAC encoder', true, { code: 'E_NO_AAC', fix: 'use a full ffmpeg build' });
  add('ffmpeg', 'libvmaf', /libvmaf/.test(enc.out) || /vmaf/.test(enc.out), 'optional QA metric', false, {
    code: 'W_NO_VMAF', fix: 'optional: use a ffmpeg build with libvmaf',
  });
  const filt = run(FFMPEG, ['-hide_banner', '-filters']);
  add('ffmpeg', 'loudnorm', /loudnorm/.test(filt.out), 'EBU R128 filter', true, { code: 'E_NO_LOUDNORM', fix: 'use a full ffmpeg build' });
  // R10-W2：派生导出与烧字幕的编码器能力——缺哪个说哪个（--platform webm/gif/mp3、
  // --burn-subtitles 之前先让 doctor 告诉用户环境差什么）。
  add('ffmpeg', 'libvpx-vp9', /libvpx-vp9/.test(enc.out), 'VP9 encoder（--platform webm）', false,
    { code: 'W_NO_VP9', fix: 'webm 导出需要；full build 自带' });
  add('ffmpeg', 'libmp3lame', /libmp3lame/.test(enc.out), 'MP3 encoder（--platform mp3）', false,
    { code: 'W_NO_MP3LAME', fix: '--platform mp3 需要' });
  add('ffmpeg', 'libopus', /libopus/.test(enc.out), 'Opus encoder（--platform webm 音频）', false,
    { code: 'W_NO_OPUS', fix: '--platform webm 需要' });
  const subOk = /subtitles/.test(filt.out);
  add('ffmpeg', 'subtitles filter', subOk, '字幕烧录（--burn-subtitles）', false,
    { code: 'W_NO_SUBTITLES', fix: '需要 libass；compile 会以 exit 13 如实拒绝而不是静默跳过' });
  add('ffmpeg', 'blackdetect/freezedetect', /blackdetect/.test(filt.out) && /freezedetect/.test(filt.out), 'QA filters', true, {
    code: 'E_NO_QA_FILTERS', fix: 'use a full ffmpeg build',
  });
}
const fp = run(FFPROBE, ['-version']);
add('ffmpeg', 'ffprobe', fp.ok, fp.ok ? fp.out.split('\n')[0] : 'not found', true, {
  code: 'E_NO_FFPROBE', fix: 'install ffmpeg (ffprobe ships with it)',
});

// ── renderer ───────────────────────────────────────────────────────────────
// Loaded only after the preflight-only early return above.
const { browserCandidates } = await import('../templates/cdp.mjs');
const candidates = browserCandidates();
let pw = false;
try { await import('playwright'); pw = true; } catch { try { await import('playwright-core'); pw = true; } catch { /* none */ } }
const hasWs = typeof WebSocket !== 'undefined';
add('browser', 'chrome/edge', candidates.length > 0, candidates[0] || 'not found (set CHROME_EXE to an absolute path)', true, {
  code: 'E_NO_CHROME', fix: 'install Chrome/Edge or set CHROME_EXE=/absolute/path/to/chrome',
});
add('browser', 'playwright', pw, pw ? 'installed (optional)' : 'not installed; raw CDP fallback will be used', false, {
  code: 'W_NO_PLAYWRIGHT', fix: 'optional: npm i playwright-core (raw CDP works without it)',
});
add('browser', 'node WebSocket', hasWs,
  hasWs ? 'available (raw CDP)' : 'missing; Node <22 has no global WebSocket', !pw, {
    code: 'E_NO_WEBSOCKET', fix: 'use Node 22+ or install Playwright',
  });
// 真正的渲染能力：有浏览器 + (playwright 或 全局 WebSocket)。
// 只装 playwright-core 但没有浏览器时，旧的 doctor 会误报绿灯。
add('browser', 'renderer', candidates.length > 0 && (pw || hasWs),
  `chrome=${candidates[0] ? 'yes' : 'no'} playwright=${pw ? 'yes' : 'no'} websocket=${hasWs ? 'yes' : 'no'}`,
  true, {
    code: 'E_RENDERER',
    fix: 'use Node 22+ with system Chrome, or install Playwright with browsers (`npx playwright install chromium`)',
  });
// 慢盘探测：Chrome 的 user-data-dir 在慢盘上会把启动拖到十几秒。
// 实测（不猜盘符类型）：小文件追加 + 目录创建的延迟。
{
  const { probeProfileDisk } = await import('../lib/browser/profile-cache.mjs');
  const probe = await probeProfileDisk({ root }).catch((error) => ({ level: 'unknown', error: String(error?.code ?? error) }));
  const cacheRoot = process.env.CVS_BROWSER_PROFILE_CACHE || '';
  const slow = probe.level === 'slow';
  add('browser', 'profile disk', !slow || Boolean(cacheRoot),
    probe.error
      ? `probe failed: ${probe.error}`
      : `append=${probe.appendMs}ms mkdir=${probe.mkdirMs}ms level=${probe.level}${cacheRoot ? ` cache=${cacheRoot}` : ''}`,
    false, {
      code: 'W_SLOW_PROFILE_DISK',
      ...(probe.advice ? { fix: probe.advice } : {}),
    });
}

// ── shell / python ─────────────────────────────────────────────────────────
const BASH = resolveBash();
const bash = run(BASH, ['--version']);
add('shell', 'bash', bash.ok, bash.ok ? bash.out.split('\n')[0] : 'not found (needed for --audio concat)', true, {
  code: 'E_NO_BASH', fix: 'Windows: install Git for Windows (Git Bash); Linux/macOS: built-in',
});

const PYTHON = process.env.PYTHON || 'python';
const py = run(PYTHON, ['--version']);
add('python', 'python', py.ok, py.ok ? py.out : 'not found (needed for synth_audio.py + qa-audio.py)', true, {
  code: 'E_NO_PYTHON', fix: 'install Python 3.10+ and `pip install numpy scipy`',
});
if (py.ok) {
  const mods = run(PYTHON, ['-c', 'import numpy,scipy;print("numpy",numpy.__version__,"scipy",scipy.__version__)']);
  add('python', 'numpy+scipy', mods.ok, mods.ok ? mods.out : 'pip install numpy scipy', true, {
    code: 'E_NO_NUMPY', fix: `"${PYTHON}" -m pip install numpy scipy`,
  });
  const plt = run(PYTHON, ['-c', 'import matplotlib;print(matplotlib.__version__)']);
  add('python', 'matplotlib', plt.ok, plt.ok ? `v${plt.out}` : 'optional (spectrogram PNG)', false, {
    code: 'W_NO_MATPLOTLIB', fix: `"${PYTHON}" -m pip install matplotlib`,
  });
  // S4-1：词级 ASR 能力（cvs caption）。可选后端——缺失只降级字幕链，不动主编译链。
  const fw = run(PYTHON, ['-c', 'import faster_whisper;print(faster_whisper.__version__)']);
  let fwModel = '';
  if (fw.ok) {
    const hub = run(PYTHON, ['-c', 'import os,huggingface_hub as h;print(os.path.isdir(os.path.join(h.scan_cache_dir(),"Systran","faster-whisper-large-v3")) or os.path.isdir(os.path.join(h.HF_HOME,"hub","models--Systran--faster-whisper-large-v3")))']);
    fwModel = /True/.test(hub.out) ? ' · large-v3 已缓存（离线可跑）' : ' · 模型未缓存（首次运行需联网下载 ~3GB）';
  }
  add('python', 'faster-whisper', fw.ok, fw.ok ? `v${fw.out}${fwModel}` : 'optional (cvs caption 词级字幕)', false, {
    code: 'W_NO_ASR', fix: `"${PYTHON}" -m pip install faster-whisper（可选；主链路不需要）`,
  });
}

// ── project assets ─────────────────────────────────────────────────────────
// 容器镜像里可以把字体交给系统（fonts-noto-cjk）；此时 shared/fonts 缺失不算硬失败。
const allowSystemFonts = process.env.CVS_ALLOW_SYSTEM_FONTS === '1';
for (const [name, p, required, code] of [
  ['templates/common.js', 'templates/common.js', true, 'E_ASSET'],
  ['templates/motion.js', 'templates/motion.js', true, 'E_ASSET'],
  ['templates/motion-profile.mjs', 'templates/motion-profile.mjs', true, 'E_ASSET'],
  ['templates/color.js', 'templates/color.js', true, 'E_ASSET'],
  ['templates/themes.js', 'templates/themes.js', true, 'E_ASSET'],
  ['shared/fonts.css', 'shared/fonts.css', !allowSystemFonts, 'E_NO_FONTS_CSS'],
  ['shared/fonts/', 'shared/fonts', !allowSystemFonts, 'E_NO_FONTS'],
  ['timeline.json', 'timeline.json', false, 'W_NO_TIMELINE'],
]) {
  const exists = fs.existsSync(path.join(root, p));
  if (name === 'shared/fonts/') {
    const n = exists ? fs.readdirSync(path.join(root, p)).filter((f) => /\.(woff2?|ttf|otf)$/i.test(f)).length : 0;
    add('assets', name, n > 0, `${n} font files`, required, {
      code, fix: 'download the fonts bundle (`node scripts/bundle-fonts.mjs` on a machine with node_modules)',
    });
  } else {
    add('assets', name, exists, exists ? 'ok' : 'missing', required, { code, fix: `restore ${p} from the release` });
  }
}
try {
  // Verify the actual woff2 bytes, not merely the file count.  A same-path
  // replacement used to pass doctor and then hit an old glyph cache.
  const { fontSetIdentity } = await import('./lib/font-identity.mjs');
  const fonts = fontSetIdentity(root, { allowSystemFonts });
  add('assets', 'shared/fonts.lock.json', fonts.ok, fonts.system
    ? `system fonts (${fonts.hash})`
    : `${fonts.count} files, set ${String(fonts.actual || '').slice(0, 12)}${fonts.ok ? '' : ` (expected ${String(fonts.expected || '').slice(0, 12)}, missing ${fonts.missing?.length || 0})`}`,
  !allowSystemFonts, {
    code: 'E_NO_FONT_LOCK',
    fix: 'node scripts/build-fonts.mjs',
  });
} catch { /* best effort */ }
try {
  const st = fs.statfsSync ? fs.statfsSync(root) : null;
  if (st) {
    const freeGb = (Number(st.bavail) * Number(st.bsize)) / 1024 ** 3;
    add('disk', 'free space', freeGb > 2, `${freeGb.toFixed(1)} GB`, false, { code: 'W_DISK', fix: 'free at least 2 GB' });
  }
} catch { /* statfs optional */ }

// S1-2: keep the legacy probes above, but expose the same fail-closed gate used
// by compile. JSON consumers get the full preflight object as well as rows.
let preflight;
try {
  preflight = collectPreflight({ outputPath: root, env: process.env });
} catch (error) {
  preflight = {
    ok: false,
    checks: [{
      kind: 'config', path: root, freeBytes: null, totalBytes: null, freePercent: null,
      requiredBytes: null, requiredPercent: null, ok: false,
      message: `preflight configuration error: ${error.message}`,
    }],
    summary: 'preflight failed: config',
  };
}
for (const check of preflight.checks) {
  const name = check.kind === 'disk' ? 'disk preflight'
    : check.kind === 'memory' ? 'memory preflight' : 'preflight config';
  add('preflight', name, check.ok, check.message, true, {
    code: 'E_ENV',
    fix: formatPreflightFailure(preflight),
  });
}

const failed = rows.filter((r) => r.required && !r.ok);
const warnings = rows.filter((r) => !r.required && !r.ok);
const strictFailed = strict ? rows.filter((r) => !r.ok) : failed;

const resolved = {
  node: process.execPath,
  ffmpeg: ff.ok ? ffLine.replace(/^ffmpeg version\s*/i, '').split(' ')[0] : null,
  ffprobe: fp.ok ? 'ok' : null,
  chrome: candidates[0] || null,
  bash: bash.ok ? BASH : null,
  python: py.ok ? py.out : null,
  playwright: pw,
  websocket: hasWs,
};

if (json) {
  console.log(JSON.stringify({
    ok: failed.length === 0,
    cliVersion: CLI_VERSION,
    strict,
    resolved,
    preflight,
    rows,
    failed: failed.length,
    warnings: warnings.length,
    strictFailed: strictFailed.length,
  }, null, 2));
} else {
  let group = '';
  for (const r of rows) {
    if (r.group !== group) { group = r.group; console.log(`\n■ ${group}`); }
    const mark = r.ok ? '✓' : (r.required ? '✗' : '·');
    console.log(`  ${mark} ${r.name.padEnd(22)} ${r.detail}${r.ok ? '' : `\n      ${r.code}: ${r.fix}`}`);
  }
  console.log(`\n${failed.length ? `✗ ${failed.length} required item(s) missing` : '✓ environment ready'}${warnings.length ? `  (${warnings.length} optional missing)` : ''}`);
  console.log(`  cli ${CLI_VERSION} · ${process.platform} · node ${process.versions.node}`);
}
process.exit(strictFailed.length ? 1 : (failed.length ? 1 : 0));
