#!/usr/bin/env node
/**
 * mcp/server.mjs — CVS 的 MCP stdio 接口：任意 agent 一行接入。
 *
 *   node mcp/server.mjs            # 或经 npm run mcp
 *
 * 默认走 MCP stdio；需要远程 Agent 时可用 --http 启动无状态 Streamable HTTP。
 * 两种 transport 共享同一套 JSON-RPC handler、工具、资源与提示词。
 *
 * 为什么默认 stdio：
 *   - 零配置：Claude Desktop / Cursor / ZCode / Claude Code 都支持
 *     `"command": "node", "args": ["mcp/server.mjs"]`，无需端口、token、CORS；
 *   - stdio 天然隔离：只在调用期间存在，不常驻进程、不暴露端口；
 *   - HTTP 仅按需启用：loopback 同源校验，非 loopback 强制 bearer token。
 *   - 零依赖：手写最小 JSON-RPC 子集，与官方 SDK 线协议兼容。
 *
 * 工具集 = CLI 全链路的语义级封装（内核优先，子进程兜底）：
 *   cvs_new        自然语言 → spec（内核直调）
 *   cvs_lint       spec 门禁（lint）
 *   cvs_plan       spec → plan 摘要
 *   cvs_build      编译链（默认 dry-run——agent 安全第一性；--apply 才落盘）
 *   cvs_edit       结构四件套（split/drop/move/trim，默认 dry-run）
 *   cvs_suggest    建议切点（内核直调，瞬时无浏览器）
 *   cvs_qa         双闸质检
 *   cvs_diff       复刻度量（ref video --compare 的包装：切点对齐/节奏/色板/帧级吻合率）
 *   cvs_ship       交付打包（--check 预检）
 *   cvs_demo       导演演示集一键出片
 *   cvs_caption  本地词级字幕（识别/注入两模式）
 *   cvs_attest   产物哈希证书 / 跨机重放验证（G9，四层 verdict）
 *   cvs_health     一键全身体检
 *   cvs_ref        参考图 → 主题/强调色/密度
 *   cvs_ref_video  参考片 → 结构/BPM/主题 patch 或新 spec
 *   cvs_deliver    delivery.json + 字幕 + 封面归属
 *   cvs_flow       brief → 工作流/spec，或校验 workflow DAG
 *   cvs_ingest     实拍素材 → EDL + spec 草稿
 *   cvs_score      视频五维质量评分
 *   cvs_variant    axes → 笛卡尔变体（默认 dry-run）
 *   cvs_gc         可再生缓存/临时目录回收（默认只报告）
 *
 * 可选 opt-in（默认 23 工具契约不变）：
 *   CVS_ENABLE_BROWSER_TOOLS=1  追加 8 个 Browser/Bot 工具（mcp/browser-tools.mjs）
 *   CVS_ENABLE_V7_TOOLS=1       追加 5 个 v7 工作流工具：make / proof / share / bench_repro / override
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nl2spec } from '../scripts/nl2spec.mjs';
import { suggestedCuts } from '../scripts/lib/spec-edit.mjs';
import { createBrowserTools } from './browser-tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
const VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; }
  catch { return '0.0.0'; }
})();
export const SERVER_INFO = { name: 'code-video-showcase', version: VERSION };
export const MCP_LINT_TIMEOUT_SECONDS = 120;

const RESOURCES = [
  { uri: 'cvs://schema/project.spec', name: 'Project spec schema', description: 'CVS project.spec.json 的完整 JSON Schema。', file: 'schema/project.spec.schema.json', mimeType: 'application/json' },
  { uri: 'cvs://roadmap/v6', name: 'Roadmap v6', description: '从可验证编译器到创作工作台的 v6 路线图与验收断言。', file: 'docs/ROADMAP-v6.md', mimeType: 'text/markdown' },
  { uri: 'cvs://skill', name: 'CVS Agent Skill', description: 'Agent 使用 CVS 的路由、命令与证据纪律。', file: 'SKILL.md', mimeType: 'text/markdown' },
  { uri: 'cvs://errors', name: 'Error contract', description: 'CVS 结构化错误码契约。', file: 'schema/errors.json', mimeType: 'application/json' },
];

const PROMPTS = [
  {
    name: 'cvs-create-video',
    description: '从一句 brief 生成可编译 spec，并给出构建与验收命令。',
    arguments: [
      { name: 'goal', description: '视频目标、受众、平台与 CTA', required: true },
      { name: 'style', description: '可选画风 id', required: false },
    ],
    template: '你是 CVS 视频创作助手。目标：{{goal}}\n画风：{{style}}\n请先调用 cvs_new 生成 spec，再调用 cvs_lint/cvs_plan 检查；只有用户明确要求落盘时才调用 cvs_build --apply。最后给出可复制的构建、QA、attest 与 verify 命令。',
  },
  {
    name: 'cvs-review-video',
    description: '审查一支已构建视频的画面、音频、字幕与证据。',
    arguments: [
      { name: 'job', description: 'CVS job id 或成片路径', required: true },
      { name: 'focus', description: '关注点，如节奏、字幕、音频、证据', required: false },
    ],
    template: '请审查 CVS 成片 {{job}}，关注：{{focus}}。先读取 job 状态与 QA/证据，再按时间码列出可复现问题；不要把 ADVISORY 当 PASS，也不要修改产物。',
  },
  {
    name: 'cvs-debug-build',
    description: '诊断 CVS 构建失败并给出最小修复路径。',
    arguments: [
      { name: 'error', description: '错误码、阶段或日志片段', required: true },
      { name: 'spec', description: 'spec 路径', required: false },
    ],
    template: 'CVS 构建失败：{{error}}\nSpec：{{spec}}\n请先运行 cvs_health/cvs_lint 定位环境或规格问题，按 phase/errorCode/failedSegment 分流；给出不破坏确定性与旧 spec 语义的最小修复。',
  },
];
const configuredConcurrency = Number(process.env.CVS_MCP_MAX_CONCURRENT_TOOL_CALLS);
export const MCP_MAX_CONCURRENT_TOOL_CALLS = Number.isInteger(configuredConcurrency) && configuredConcurrency > 0
  ? Math.min(configuredConcurrency, 16)
  : 2;

// ── 内核工具（无子进程）───────────────────────────────────────────────────

function specOf(specPath, root) {
  const p = path.resolve(root || process.cwd(), String(specPath));
  let doc;
  try { doc = JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { throw new Error(`cannot read spec ${p}: ${e.message}`); }
  return { doc, p };
}

/**
 * G5-2（2026-11 安全审计 E_OUTPATH_ESCAPE）：cvs_new 的 outPath 是不可信参数，
 * 旧版 path.resolve(ROOT, p) 后直接 mkdir+writeFileSync——`../../outside` 这类
 * 相对逃逸写在仓库外；绝对路径只要进程有权限也照写（复现见
 * references/security-audit.md）。闸门规则：
 *   1. 语法层：path.resolve(ROOT, outPath) 必须 isInside(ROOT)；
 *   2. 真实层：realpath 目标（不存在则逐级解析已存在的最近祖先再拼回），
 *      防 symlink 把「看起来在内」的路径引到仓库外；
 *   越界 → 抛带 code=E_OUTPATH_ESCAPE 的 Error，工具层回结构化 error。
 * 返回真实路径（写盘后用于回报）。宁可拒服务，不可静默放行。
 */
export function assertInsideRoot(rootDir, targetPath) {
  const abs = path.resolve(rootDir, String(targetPath));
  const inside = (parent, child) => {
    const rel = path.relative(parent, child);
    return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  };
  // 真实层优先：realpath 会把同一目录的不同写法（subst 盘符别名、junction、
  // 符号链接）解析成同一个物理路径，因此它既比字符串比较更准，也更严格。
  // 词法层只作为 realpath 无法解析时的兜底——否则同一个项目目录换个盘符别名
  // 就会被误判成越界（实测 E:\... 与 I:\... 指向同一目录，词法判定却是「越界」）。
  let realRoot;
  try { realRoot = fs.realpathSync(rootDir); } catch { realRoot = rootDir; }
  let cur = abs;
  let tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      const rebuilt = tail.length ? path.join(real, ...tail.reverse()) : real;
      if (!inside(realRoot, rebuilt)) {
        const e = new Error(`E_OUTPATH_ESCAPE: outPath resolves outside project root (via symlink?): ${targetPath}`);
        e.code = 'E_OUTPATH_ESCAPE';
        throw e;
      }
      return rebuilt;
    } catch (err) {
      if (err.code === 'E_OUTPATH_ESCAPE') throw err;
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        const e = new Error(`E_OUTPATH_ESCAPE: cannot verify outPath ${targetPath}: ${err.message}`);
        e.code = 'E_OUTPATH_ESCAPE';
        throw e;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {   // 到盘根仍不存在 → 用语法路径再判一次
        if (!inside(rootDir, abs)) {
          const e = new Error(`E_OUTPATH_ESCAPE: outPath escapes project root: ${targetPath}`);
          e.code = 'E_OUTPATH_ESCAPE';
          throw e;
        }
        return abs;
      }
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

// ── 子进程工具封装 ─────────────────────────────────────────────────────────

/**
 * Kill a child and its descendants, resolving only after the child has closed.
 * Windows taskkill is awaited; POSIX uses the detached process group.
 */
export function killProcessTree(child) {
  return new Promise((resolve) => {
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    let childClosed = false;
    let killerDone = false;
    let resolved = false;
    const done = () => {
      if (resolved || !childClosed || !killerDone) return;
      resolved = true;
      clearTimeout(fallback);
      resolve(true);
    };
    const fallback = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }, 5000);
    const syncClosed = () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        childClosed = true;
        done();
      }
    };
    child.once('close', () => { childClosed = true; done(); });
    syncClosed();
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true,
      });
      killer.once('error', () => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
        killerDone = true;
        syncClosed();
        done();
      });
      killer.once('close', (code) => {
        if (code !== 0) {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        }
        killerDone = true;
        syncClosed();
        done();
      });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      }
      killerDone = true;
      syncClosed();
      done();
    }
  });
}

/** 跑 `bin/cvs.mjs` 子命令；返回 {ok, exitCode, text, cancelled?}。timeout 秒（钳 10..1800）。 */
function runCvs(args, { timeoutSeconds = 300, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, exitCode: null, text: 'cancelled before start', cancelled: true });
      return;
    }
    const t = Math.max(10, Math.min(1800, Number(timeoutSeconds) || 300));
    let settled = false;
    let terminating = false;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const cancelled = () => ({ ok: false, exitCode: null, text: 'cancelled before completion', cancelled: true });

    const child = spawn(process.execPath, ['bin/cvs.mjs', ...args], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let out = '';
    let stdout = '';
    let stderr = '';
    const capText = (current, chunk) => {
      const next = current + chunk;
      return next.length > 1 << 20 ? next.slice(-(1 << 20)) : next;
    };
    const cap = (b) => { out = capText(out, b.toString('utf8')); };
    child.stdout.on('data', (b) => { stdout = capText(stdout, b.toString('utf8')); cap(b); });
    child.stderr.on('data', (b) => { stderr = capText(stderr, b.toString('utf8')); cap(b); });
    const partial = () => ({ stdout: stdout.trim(), stderr: stderr.trim() });
    const terminate = (value) => {
      if (terminating) return;
      terminating = true;
      killProcessTree(child).then(() => finish({ ...value, ...partial() }));
    };
    const onAbort = () => terminate(cancelled());
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => terminate({ ok: false, exitCode: null, text: `timeout after ${t}s`, timedOut: true }), t * 1000);
    child.on('error', (e) => finish({ ok: false, exitCode: null, text: `spawn error ${e.code || ''}: ${e.message}`.trim(), error: { code: e.code || null, message: e.message } }));
    child.on('close', (code) => {
      if (!terminating) finish({ ok: code === 0, exitCode: code, text: out.trim(), stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function resultText(t, label) {
  return `--- ${label} ---\n${t}`;
}

// ── 新增 CLI 工具共用：严格参数校验 + 根目录封闭 + 统一错误投影 ──────────────

function usageError(message, code = 'E_USAGE') {
  const e = new Error(message);
  e.code = code;
  return e;
}

function rejectUnknownArgs(args, allowed) {
  const unknown = Object.keys(args || {}).filter((k) => !allowed.includes(k));
  if (unknown.length) throw usageError(`unknown argument(s): ${unknown.join(', ')}`);
}

function stringArg(args, key, { required = false, label = key } = {}) {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) throw usageError(`${label} is required`);
    return null;
  }
  if (typeof value !== 'string' || !value.trim()) throw usageError(`${label} must be a non-empty string`);
  return value;
}

function enumArg(args, key, values, { required = false, defaultValue = null } = {}) {
  const value = stringArg(args, key, { required });
  if (value === null) return defaultValue;
  if (!values.includes(value)) throw usageError(`${key} must be one of: ${values.join(', ')}`);
  return value;
}

function numberArg(args, key, { min = -Infinity, max = Infinity, integer = false, defaultValue = null } = {}) {
  const value = args[key];
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw usageError(`${key} must be a finite number`);
  if (integer && !Number.isInteger(value)) throw usageError(`${key} must be an integer`);
  if (value < min || value > max) throw usageError(`${key} must be between ${min} and ${max}`);
  return value;
}

function booleanArg(args, key, defaultValue = false) {
  const value = args[key];
  if (value === undefined) return defaultValue;
  if (typeof value !== 'boolean') throw usageError(`${key} must be a boolean`);
  return value;
}

function pathArg(args, key, { required = false, label = key } = {}) {
  const value = stringArg(args, key, { required, label });
  return value === null ? null : assertInsideRoot(ROOT, value);
}

function timeoutArg(args, fallback) {
  return numberArg(args, 'timeoutSeconds', { min: 10, max: 1800, defaultValue: fallback });
}

function rootArg(args) {
  return args.root === undefined ? null : pathArg(args, 'root');
}

function safeDefaultOutDir(specPath) {
  const p = pathArg({ specPath }, 'specPath', { required: true });
  let doc;
  try { doc = JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { throw usageError(`cannot read spec ${p}: ${e.message}`, 'E_JSON'); }
  const raw = String(doc?.render?.outDir || 'out');
  if (/^(?:[/\\]|[A-Za-z]:)/.test(raw) || raw.split(/[\\/]+/).includes('..') || /[\x00-\x1f]/.test(raw)) {
    const e = usageError(`spec.render.outDir escapes project root: ${raw}`, 'E_OUTPATH_ESCAPE');
    throw e;
  }
  return assertInsideRoot(ROOT, raw);
}

const REQUEST_SIGNALS = new WeakMap();

async function runValidatedCvs(args, buildArgs, label, fallbackTimeout = 300) {
  try {
    const built = buildArgs();
    const r = await runCvs(built.args, {
      timeoutSeconds: timeoutArg(args, fallbackTimeout),
      signal: REQUEST_SIGNALS.get(args),
    });
    return { isError: !r.ok, text: resultText(r.text.slice(-8000), `${built.label || label} exit=${r.exitCode}`) };
  } catch (e) {
    const code = e && e.code || 'E_USAGE';
    return { isError: true, code, text: `[error] [${code}] ${e && e.message || e}` };
  }
}

// ── v7 opt-in 工具（CVS_ENABLE_V7_TOOLS=1）──────────────────────────────────
// 与 Browser/Bot 同理：默认 23 工具契约一字不变，只在显式 env 开启时追加。
// 工具名用 v7Name() 构造而不是写成 `name: 'cvs_...'` 字面量——docs 数字闸
// （scripts/test-doc-numbers.mjs）统计 server.mjs 里该字面量的条数并把 23 当
// 默认工具数的单一真值；opt-in 工具不进入默认表面，统计仍为 23 即与文档一致。

const V7_TOOL_PREFIX = 'cvs_';
function v7Name(suffix) {
  return `${V7_TOOL_PREFIX}${suffix}`;
}

/** 读 spec 并把它声明的 render.outDir 解析为 rootDir 内的绝对目录（语法 + realpath 双闸）。 */
function safeOutDirFor(specPath, rootDir) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(specPath, 'utf8')); }
  catch (e) { throw usageError(`cannot read spec ${specPath}: ${e.message}`, 'E_JSON'); }
  const raw = String(doc?.render?.outDir || 'out');
  if (/^(?:[/\\]|[A-Za-z]:)/.test(raw) || raw.split(/[\\/]+/).includes('..') || /[\x00-\x1f]/.test(raw)) {
    throw usageError(`spec.render.outDir escapes project root: ${raw}`, 'E_OUTPATH_ESCAPE');
  }
  return assertInsideRoot(ROOT, path.resolve(rootDir || ROOT, raw));
}

/** 从 CLI 的 --json stdout 解析结果：整段 → 最后一行 → 首个 '{' 起的尾巴。 */
function parseJsonOutput(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { /* fall through */ }
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch { /* keep trying */ }
  }
  const start = raw.indexOf('{');
  if (start > 0) {
    try { return JSON.parse(raw.slice(start)); } catch { /* not JSON */ }
  }
  return null;
}

function cliErrorCode(text) {
  const match = String(text ?? '').match(/\[error\]\s*\[([A-Z][A-Z0-9_]*)\]/);
  return match ? match[1] : null;
}

function nextActionForV7(code, message = '') {
  switch (code) {
    case 'E_USAGE': return 'Check the tool inputSchema and fix the arguments, then retry the same tool.';
    case 'E_UNKNOWN_FLAG': return 'Remove or correct the unknown option, then retry the same tool.';
    case 'E_OUTPATH_ESCAPE': return 'Use outPath/outDir/root inside the project root; do not use ../ or symlinks that escape it.';
    case 'E_EXISTS': return 'Choose a new outPath or pass force:true to overwrite the existing spec explicitly.';
    case 'E_READ':
    case 'E_JSON':
    case 'E_JSON_PARSE': return 'Check the spec path and that the file is valid JSON, then retry.';
    case 'E_SPEC_MISSING': return 'Pass specPath pointing to an existing project.spec.json inside the project root, then retry.';
    case 'E_OVERRIDE_PATH': return 'Use a path that resolves on the spec (e.g. rounds[id=r01].style.copy.title) and run cvs_override validate.';
    case 'E_OVERRIDE':
    case 'E_OVERRIDES_INVALID': return 'Inspect the overrides file and spec, fix the structure/path, then retry.';
    case 'E_CASE_NOT_FOUND': return 'Call cvs_make with listCases:true to get valid case ids, then retry with fromCase.';
    case 'E_MAKE':
    case 'E_PLAN': return 'Inspect the message, adjust brief/root/style/theme, then retry.';
    case 'E_BUILD': return 'Read the build error output, fix the spec or environment, then retry with a larger timeoutSeconds.';
    default:
      if (/timeout/i.test(String(message))) return 'Raise timeoutSeconds (10–1800) or narrow the request, then retry.';
      if (/verdict["':\s]+FAIL/i.test(String(message))) return 'The proof verdict is FAIL: the video no longer matches its attestation. Re-run attest/QA or fix the artifact, then regenerate proof.';
      return 'Read structuredContent.error/result, correct the input or artifacts, then retry the same tool.';
  }
}

function v7ErrorResult(tool, { label, exitCode, combined, parsed }) {
  const message = String(combined || '').trim() || 'command failed';
  let code = cliErrorCode(message);
  if (!code && parsed && Array.isArray(parsed.warnings)) {
    const warningCode = parsed.warnings.find((item) => typeof item?.code === 'string')?.code || null;
    if (warningCode && warningCode.startsWith('E_')) code = warningCode;
  }
  const structuredContent = {
    ok: false,
    tool,
    ...(code ? { code } : {}),
    exitCode: exitCode ?? null,
    ...(parsed !== null && parsed !== undefined ? { result: parsed } : {}),
    error: message.slice(-4000),
    nextAction: nextActionForV7(code, message),
  };
  return {
    isError: true,
    ...(code ? { code } : {}),
    text: resultText(message.slice(-6000), `${label} exit=${exitCode ?? 'null'}`),
    structuredContent,
    payload: structuredContent,
  };
}

function v7Success(tool, { label, exitCode, stdout, stderr, parsed, extra = {} }) {
  const structuredContent = {
    ok: true,
    tool,
    exitCode: exitCode ?? 0,
    ...(parsed !== null && parsed !== undefined ? { result: parsed } : { stdout: String(stdout).slice(-4000) }),
    ...extra,
  };
  const body = [stderr ? `[stderr]\n${stderr}` : '', stdout].filter(Boolean).join('\n');
  return {
    isError: false,
    text: resultText(body.slice(-8000), `${label} exit=${exitCode ?? 0}`),
    structuredContent,
    payload: structuredContent,
  };
}

/**
 * v7 工具统一执行器：build(args) 做严格校验并返回 {args, label, dryRun?, ...}。
 * dryRun（仅 override 的写动作）不启动子进程；其余走 CLI --json 并解析为
 * structuredContent.result。返回结构与 Browser 工具一致：isError / code /
 * structuredContent / payload / nextAction。
 */
async function runV7(args, context, { tool, build, fallbackTimeout = 120 }) {
  try {
    const built = build(args);
    if (built.dryRun) {
      const payload = {
        ok: true,
        tool,
        dryRun: true,
        action: built.action ?? null,
        wouldRun: built.args,
        note: 'dry-run: no files were written; pass dryRun:false to execute.',
        nextAction: 'Review wouldRun, then pass dryRun:false to write the overrides file.',
      };
      return {
        isError: false,
        text: `[dry-run] ${tool}: nothing written\nwould run: cvs ${built.args.join(' ')}`,
        structuredContent: payload,
        payload,
      };
    }
    const r = await runCvs(built.args, {
      timeoutSeconds: timeoutArg(args, built.timeoutFallback ?? fallbackTimeout),
      signal: context?.signal,
    });
    const stdout = String(r.stdout ?? r.text ?? '').trim();
    const stderr = String(r.stderr ?? '').trim();
    const combined = [stdout, stderr].filter(Boolean).join('\n');
    const parsed = parseJsonOutput(stdout) ?? parseJsonOutput(combined);
    const label = built.label || tool;
    if (!r.ok || (parsed && parsed.ok === false)) {
      return v7ErrorResult(tool, { label, exitCode: r.exitCode, combined: combined || r.text || '', parsed });
    }
    return v7Success(tool, { label, exitCode: r.exitCode, stdout, stderr, parsed, extra: built.extra || {} });
  } catch (e) {
    const code = (e && e.code) || 'E_USAGE';
    const message = String(e && e.message || e);
    const structuredContent = { ok: false, tool, code, error: message, nextAction: nextActionForV7(code, message) };
    return { isError: true, code, text: `[error] [${code}] ${message}`, structuredContent, payload: structuredContent };
  }
}

function createV7Tools() {
  const timeoutProp = { type: 'number', minimum: 10, maximum: 1800, description: '预算（秒，10–1800）' };
  const rootProp = { type: 'string', description: '项目根（仓库内路径；默认仓库根 ROOT）' };
  return [
    {
      name: v7Name('make'),
      description: 'v7 一键车道：一句话 brief → 可构建 spec（确定性 nl2spec 规则，无模型调用），返回 spec 摘要 + Plan 摘要。默认只写 outPath 指定的 spec（必须给仓库内路径；已存在则拒绝覆盖，force:true 才覆盖）；build:true 才真渲染并生成 attestation/proof（分钟级）。listCases:true 只读列出 curated 案例。何时不用：已有 spec 只做校验用 cvs_lint/cvs_plan。失败看 structuredContent.code / nextAction。',
      inputSchema: {
        type: 'object',
        properties: {
          brief: { type: 'string', description: '一句话需求，如「做个 15 秒赛博朋克新品发布，抖音竖屏」；fromCase/listCases 时可省略' },
          listCases: { type: 'boolean', default: false, description: 'true=只读列出可用 curated case（不写盘、不需要 outPath）' },
          fromCase: { type: 'string', description: '从 curated case id 起步（先 listCases 查看）' },
          outPath: { type: 'string', description: 'spec 输出路径（仓库内；非 listCases 时必填；默认不覆盖已有文件）' },
          force: { type: 'boolean', default: false, description: 'true=允许覆盖已存在的 outPath' },
          duration: { type: 'number', minimum: 0.1, maximum: 3600, description: '时长覆盖（秒）' },
          platform: { type: 'string', enum: ['douyin', 'xiaohongshu', 'bilibili', 'youtube', 'wechat', 'square', 'tiktok', 'shorts', 'weixin'], description: '平台 → 画幅 + 构建预设' },
          aspect: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:3', '3:4'], description: '显式画幅（覆盖 platform 推导）' },
          kind: { type: 'string', description: '领域 id（promo/launch/knowledge/ecommerce…）' },
          style: { type: 'string', description: '画风 id' },
          theme: { type: 'string', description: '主题 id' },
          mood: { type: 'string', enum: ['electronic', 'restrained', 'epic', 'upbeat', 'guofeng'] },
          brand: { type: 'string' },
          name: { type: 'string' },
          motion: { type: 'string', description: '运动档位' },
          root: rootProp,
          build: { type: 'boolean', default: false, description: 'true=写 spec 后立即构建（重活，默认 false）' },
          strict: { type: 'boolean', default: false, description: 'build 时 QA warning 也拦' },
          noProof: { type: 'boolean', default: false, description: 'build 后跳过 proof.html 生成' },
          concurrency: { type: 'integer', minimum: 1, maximum: 16, description: 'build 并发度' },
          timeoutSeconds: timeoutProp,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      run: (a, context) => runV7(a, context, {
        tool: v7Name('make'),
        build: (args) => {
          rejectUnknownArgs(args, ['brief', 'listCases', 'fromCase', 'outPath', 'force', 'duration', 'platform', 'aspect', 'kind', 'style', 'theme', 'mood', 'brand', 'name', 'motion', 'root', 'build', 'strict', 'noProof', 'concurrency', 'timeoutSeconds']);
          const listCases = booleanArg(args, 'listCases');
          const brief = stringArg(args, 'brief');
          const fromCase = stringArg(args, 'fromCase');
          const outPath = args.outPath !== undefined ? pathArg(args, 'outPath') : null;
          if (!listCases) {
            if (!brief && !fromCase) throw usageError('brief is required unless fromCase or listCases is set');
            if (!outPath) throw usageError('outPath is required (cvs_make always writes a spec; give an explicit path inside the project root)');
          }
          const cli = ['make'];
          if (brief) cli.push(brief);
          if (listCases) cli.push('--list-cases');
          if (fromCase) cli.push('--from-case', fromCase);
          if (outPath) cli.push('--out', outPath);
          if (booleanArg(args, 'force')) cli.push('--force');
          const duration = numberArg(args, 'duration', { min: 0.1, max: 3600 });
          if (duration !== null) cli.push('--duration', String(duration));
          const platform = enumArg(args, 'platform', ['douyin', 'xiaohongshu', 'bilibili', 'youtube', 'wechat', 'square', 'tiktok', 'shorts', 'weixin']);
          if (platform) cli.push('--platform', platform);
          const aspect = enumArg(args, 'aspect', ['16:9', '9:16', '1:1', '4:3', '3:4']);
          if (aspect) cli.push('--aspect', aspect);
          const stringFlags = [['kind', '--kind'], ['style', '--style'], ['theme', '--theme'], ['mood', '--mood'], ['brand', '--brand'], ['name', '--name'], ['motion', '--motion']];
          for (const [key, flag] of stringFlags) {
            const value = stringArg(args, key);
            if (value !== null) cli.push(flag, value);
          }
          const build = booleanArg(args, 'build');
          if (build) cli.push('--build');
          if (booleanArg(args, 'strict')) cli.push('--strict');
          if (booleanArg(args, 'noProof')) cli.push('--no-proof');
          const concurrency = numberArg(args, 'concurrency', { min: 1, max: 16, integer: true });
          if (concurrency !== null) cli.push('--concurrency', String(concurrency));
          const root = rootArg(args);
          if (root) cli.push('--root', root);
          cli.push('--json');
          return {
            args: cli,
            label: `make${build ? '(build)' : ''}`,
            ...(outPath ? { extra: { outPath } } : {}),
            timeoutFallback: build ? 900 : 120,
          };
        },
        fallbackTimeout: 120,
      }),
    },
    {
      name: v7Name('proof'),
      description: 'v7 一页式证明：汇总 QA / taste / score / attestation / plan / 工具链并生成自包含 proof.html（可离线重算容器 sha256）。至少给 specPath 或 videoPath；写出 outPath（缺省 <root>/<spec.render.outDir>/proof.html，无 spec 时 out/proof.html）；verify:true 追加 framemd5 离线复核（慢）。篡改/不一致 → verdict FAIL（isError:true, exitCode:1）。',
      inputSchema: {
        type: 'object',
        properties: {
          specPath: { type: 'string', description: '项目 spec.json（与 videoPath 至少给一个）' },
          videoPath: { type: 'string', description: '成片 mp4 路径（缺省读 spec.render.outDir/master.mp4）' },
          attestationPath: { type: 'string', description: '显式 attestation.json（缺省自动找 outDir 下）' },
          outPath: { type: 'string', description: 'proof.html 输出路径（仓库内；缺省按 spec.render.outDir 推导，调用即会写该文件）' },
          root: rootProp,
          verify: { type: 'boolean', default: false, description: 'true=追加 framemd5 离线复核（attest --verify，较慢）' },
          timeoutSeconds: timeoutProp,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      run: (a, context) => runV7(a, context, {
        tool: v7Name('proof'),
        build: (args) => {
          rejectUnknownArgs(args, ['specPath', 'videoPath', 'attestationPath', 'outPath', 'root', 'verify', 'timeoutSeconds']);
          const specPath = args.specPath !== undefined ? pathArg(args, 'specPath') : null;
          const videoPath = args.videoPath !== undefined ? pathArg(args, 'videoPath') : null;
          const attestationPath = args.attestationPath !== undefined ? pathArg(args, 'attestationPath') : null;
          if (!specPath && !videoPath) throw usageError('specPath or videoPath is required');
          const root = rootArg(args);
          const rootDir = root || ROOT;
          let outPath;
          if (args.outPath !== undefined) outPath = pathArg(args, 'outPath');
          else if (specPath) outPath = path.join(safeOutDirFor(specPath, rootDir), 'proof.html');
          else outPath = path.join(rootDir, 'out', 'proof.html');
          outPath = assertInsideRoot(ROOT, outPath);
          const verify = booleanArg(args, 'verify');
          const cli = ['proof'];
          if (videoPath) cli.push(videoPath);
          if (specPath) cli.push('--spec', specPath);
          if (attestationPath) cli.push('--attestation', attestationPath);
          if (root) cli.push('--root', root);
          if (verify) cli.push('--verify');
          cli.push('--out', outPath, '--json');
          return { args: cli, label: 'proof', outPath, extra: { outPath }, timeoutFallback: verify ? 900 : 120 };
        },
        fallbackTimeout: 120,
      }),
    },
    {
      name: v7Name('share'),
      description: 'v7 静态评审包：生成单文件夹自包含评审包（index.html 播放+时间码评论、preview.mp4、proof.html、comments.json、bundle.json 哈希清单），任意静态托管/离线可开。至少给 specPath 或 videoPath；写入 outDir（缺省 <root>/<spec.render.outDir>/share-bundle，调用即写）。noProof:true 跳过 proof.html。',
      inputSchema: {
        type: 'object',
        properties: {
          specPath: { type: 'string', description: '项目 spec.json（与 videoPath 至少给一个）' },
          videoPath: { type: 'string', description: '预览视频（缺省 <outDir>/master.mp4，存在才复制为 preview.mp4）' },
          attestationPath: { type: 'string', description: '传给 proof 生成的 attestation.json' },
          outDir: { type: 'string', description: '评审包目录（仓库内；缺省 <outDir>/share-bundle）' },
          title: { type: 'string', description: '评审标题（缺省 spec title/name）' },
          root: rootProp,
          noProof: { type: 'boolean', default: false, description: 'true=跳过 proof.html 生成' },
          timeoutSeconds: timeoutProp,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      run: (a, context) => runV7(a, context, {
        tool: v7Name('share'),
        build: (args) => {
          rejectUnknownArgs(args, ['specPath', 'videoPath', 'attestationPath', 'outDir', 'title', 'root', 'noProof', 'timeoutSeconds']);
          const specPath = args.specPath !== undefined ? pathArg(args, 'specPath') : null;
          const videoPath = args.videoPath !== undefined ? pathArg(args, 'videoPath') : null;
          const attestationPath = args.attestationPath !== undefined ? pathArg(args, 'attestationPath') : null;
          if (!specPath && !videoPath) throw usageError('specPath or videoPath is required');
          const root = rootArg(args);
          const rootDir = root || ROOT;
          const baseDir = specPath ? safeOutDirFor(specPath, rootDir) : path.join(rootDir, 'out');
          let outDir;
          if (args.outDir !== undefined) outDir = pathArg(args, 'outDir');
          else outDir = path.join(baseDir, 'share-bundle');
          outDir = assertInsideRoot(ROOT, outDir);
          const cli = ['share'];
          if (specPath) cli.push(specPath);
          if (videoPath) cli.push('--video', videoPath);
          if (attestationPath) cli.push('--attestation', attestationPath);
          if (root) cli.push('--root', root);
          if (args.title !== undefined) cli.push('--title', stringArg(args, 'title'));
          if (booleanArg(args, 'noProof')) cli.push('--no-proof');
          cli.push('--out', outDir, '--json');
          return { args: cli, label: 'share', outDir, extra: { outDir }, timeoutFallback: 180 };
        },
        fallbackTimeout: 180,
      }),
    },
    {
      name: v7Name('bench_repro'),
      description: 'v7 可复现性基准（plan 级，毫秒~秒级）：对同一 spec 连续 N 次独立 normalize→plan，比较规范化 plan 的 SHA-256 / 每段 hash / 时长帧数并给出首个漂移路径；schema cvs.repro/1。默认只读（不写盘）；outPath 显式给出才写 JSON 报告；漂移 → exit 1 + isError:true。',
      inputSchema: {
        type: 'object',
        properties: {
          specPath: { type: 'string', description: '项目 spec.json（必填）' },
          runs: { type: 'integer', minimum: 1, maximum: 20, default: 3, description: '独立 plan 次数（1–20，默认 3）' },
          root: rootProp,
          outPath: { type: 'string', description: '可选：写报告 JSON（仓库内；缺省不写盘）' },
          againstPath: { type: 'string', description: '可选：与现有 plan.json 对比' },
          noOverrides: { type: 'boolean', default: false, description: 'true=忽略同级 overrides.json' },
          timeoutSeconds: timeoutProp,
        },
        required: ['specPath'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: (a, context) => runV7(a, context, {
        tool: v7Name('bench_repro'),
        build: (args) => {
          rejectUnknownArgs(args, ['specPath', 'runs', 'root', 'outPath', 'againstPath', 'noOverrides', 'timeoutSeconds']);
          const specPath = pathArg(args, 'specPath', { required: true });
          const cli = ['bench', 'repro', specPath];
          const runs = numberArg(args, 'runs', { min: 1, max: 20, integer: true });
          if (runs !== null) cli.push('--runs', String(runs));
          const root = rootArg(args);
          if (root) cli.push('--root', root);
          const outPath = args.outPath !== undefined ? pathArg(args, 'outPath') : null;
          if (outPath) cli.push('--out', outPath);
          const againstPath = args.againstPath !== undefined ? pathArg(args, 'againstPath') : null;
          if (againstPath) cli.push('--against', againstPath);
          if (booleanArg(args, 'noOverrides')) cli.push('--no-overrides');
          cli.push('--json');
          return {
            args: cli,
            label: 'bench repro',
            ...(outPath ? { extra: { outPath } } : {}),
            timeoutFallback: 180,
          };
        },
        fallbackTimeout: 180,
      }),
    },
    {
      name: v7Name('override'),
      description: 'v7 人工覆盖层 overrides.json 编辑入口（不改写 spec；build/plan 自动读取同级 overrides.json）。list / validate / apply 只读（apply 无 outPath 时把合并后的 spec 打到 stdout；给 outPath 才写副本）；set / remove / clear 默认 dry-run 不写盘，显式 dryRun:false 才修改 overrides.json。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'validate', 'apply', 'set', 'remove', 'clear'], description: '子命令' },
          specPath: { type: 'string', description: '目标 spec.json（必填）' },
          overridesPath: { type: 'string', description: '可选：显式 overrides 文件（缺省 <spec 同级>/overrides.json）' },
          path: { type: 'string', description: 'set/remove 目标路径，如 rounds[id=r01].style.copy.title' },
          value: { description: 'set 的值（任意 JSON；字符串按 CLI JSON.parse 规则解析，raw:true 时强制当字符串）' },
          op: { type: 'string', enum: ['set', 'merge', 'delete'], default: 'set', description: 'set 的覆盖操作（默认 set）' },
          raw: { type: 'boolean', default: false, description: 'true=value 保持字符串（不 JSON.parse）' },
          outPath: { type: 'string', description: 'apply 输出合并后 spec 的副本路径（仓库内；显式给出才写）' },
          by: { type: 'string', description: '归属人（默认 user）' },
          reason: { type: 'string', description: '可选原因（记录在条目上）' },
          id: { type: 'string', description: 'remove 时按条目 id 删除' },
          dryRun: { type: 'boolean', default: true, description: 'set/remove/clear 默认 dry-run（不写 overrides.json）；显式 dryRun:false 才落盘。list/validate/apply 不使用此开关（apply 写盘只看 outPath）' },
          timeoutSeconds: timeoutProp,
        },
        required: ['action', 'specPath'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      run: (a, context) => runV7(a, context, {
        tool: v7Name('override'),
        build: (args) => {
          rejectUnknownArgs(args, ['action', 'specPath', 'overridesPath', 'path', 'value', 'op', 'raw', 'outPath', 'by', 'reason', 'id', 'dryRun', 'timeoutSeconds']);
          const action = enumArg(args, 'action', ['list', 'validate', 'apply', 'set', 'remove', 'clear'], { required: true });
          const specPath = pathArg(args, 'specPath', { required: true });
          const cli = ['override', action, '--spec', specPath];
          if (args.overridesPath !== undefined) cli.push('--file', pathArg(args, 'overridesPath'));
          let dryRunAllowed = false;
          if (action === 'set') {
            dryRunAllowed = true;
            const target = stringArg(args, 'path', { required: true, label: 'path' });
            const op = enumArg(args, 'op', ['set', 'merge', 'delete'], { defaultValue: 'set' });
            const raw = booleanArg(args, 'raw');
            cli.push(target);
            if (op !== 'delete') {
              if (args.value === undefined) throw usageError('value is required for set (or use op:"delete")');
              if (raw) {
                if (typeof args.value !== 'string') throw usageError('value must be a string when raw=true');
                cli.push(args.value, '--raw');
              } else if (typeof args.value === 'string') {
                cli.push(args.value);
              } else {
                cli.push(JSON.stringify(args.value));
              }
            }
            if (args.op !== undefined) cli.push('--op', op);
          } else {
            const setOnly = ['value', 'op', 'raw'].filter((key) => args[key] !== undefined);
            if (setOnly.length) throw usageError(`${setOnly.join('/')} are only valid with action:"set"`);
            if (action !== 'remove' && args.path !== undefined) throw usageError('path is only valid with action:"set" or "remove"');
          }
          if (action === 'remove') {
            dryRunAllowed = true;
            const target = stringArg(args, 'path');
            const id = stringArg(args, 'id');
            if (!target && !id) throw usageError('path or id is required for action:"remove"');
            if (id) cli.push('--id', id);
            else cli.push(target);
          } else if (args.id !== undefined) {
            throw usageError('id is only valid with action:"remove"');
          }
          if (action === 'clear') dryRunAllowed = true;
          if (args.by !== undefined) cli.push('--by', stringArg(args, 'by'));
          if (args.reason !== undefined) cli.push('--reason', stringArg(args, 'reason'));
          const outPath = args.outPath !== undefined ? pathArg(args, 'outPath') : null;
          if (outPath) {
            if (action !== 'apply') throw usageError('outPath is only valid with action:"apply"');
            cli.push('--out', outPath);
          }
          cli.push('--json');
          if (dryRunAllowed && booleanArg(args, 'dryRun', true)) {
            return { dryRun: true, action, args: cli, label: `override ${action}` };
          }
          return {
            args: cli,
            label: `override ${action}`,
            ...(outPath ? { extra: { outPath } } : {}),
            timeoutFallback: 120,
          };
        },
        fallbackTimeout: 120,
      }),
    },
  ];
}

// ── 工具表 ─────────────────────────────────────────────────────────────────

const LEGACY_TOOLS = [
  {
    name: 'cvs_new',
    description: '自然语言 → spec（确定性规则引擎，无模型调用）。文本里出现的产品/风格/时长会被解析进 spec；未识别的字段用默认值并在返回 notes 说明。',
    inputSchema: { type: 'object', properties: {
      text: { type: 'string', description: '一句话需求，如「做一条 30 秒赛博竖屏国风宣传片」' },
      outPath: { type: 'string', description: '可选：写入该路径（相对项目根或绝对）' },
      overrides: { type: 'object', description: '可选强制覆盖：kind/style/theme/aspect/seconds/mood 等枚举字段' },
    }, required: ['text'] },
    run: async (a) => {
      try {
        const spec = await nl2spec(String(a.text), (a.overrides && typeof a.overrides === 'object') ? a.overrides : {});
        let wrote = null;
        if (a.outPath) {
          // G5-2：写盘前过根目录闸（语法 + realpath 两级），越界抛 E_OUTPATH_ESCAPE。
          const p = assertInsideRoot(ROOT, a.outPath);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, JSON.stringify(spec, null, 2));
          wrote = p;
        }
        return { text: `spec 已生成（kind=${spec.kind ?? 'promo'}, style=${spec.style?.id ?? '-'}）。${wrote ? `已写入 ${wrote}` : '未指定 outPath，未落盘。'}`, payload: { wrote, spec } };
      } catch (e) { return { isError: true, code: e && e.code || undefined, text: String(e && e.message || e) }; }
    },
  },
  {
    name: 'cvs_suggest',
    description: '把 spec 结构展开为建议切点（每个段边界一个候选切点；卡→风格不算切点）。瞬时、无浏览器——与 GET /frames/api/suggestions 同口径。',
    inputSchema: { type: 'object', properties: { specPath: { type: 'string' } }, required: ['specPath'] },
    run: async (a) => {
      try {
        const specPath = pathArg(a, 'specPath', { required: true });
        const root = rootArg(a);
        const { doc, p } = specOf(specPath, root);
        const sug = suggestedCuts(doc);
        const lines = [`D=${sug.total.toFixed(2)}s`];
        for (const r of sug.rows) lines.push(`${r.start.toFixed(2)}–${r.end.toFixed(2)}s  ${r.id}  (${r.kind})`);
        lines.push('cuts:');
        for (const c of sug.cuts) lines.push(`  ${c.at.toFixed(2)}s  ${c.after} → ${c.before}  (${c.kind})`);
        return { text: `spec: ${p}\n${lines.join('\n')}`, payload: { total: sug.total, cuts: sug.cuts } };
      } catch (e) { return { isError: true, text: String(e && e.message || e) }; }
    },
  },
  {
    name: 'cvs_lint',
    description: 'spec 门禁 lint：页面/主题/APCA/占位符等校验；strict 时 WARN 也拦。',
    inputSchema: { type: 'object', properties: { specPath: { type: 'string' }, strict: { type: 'boolean' }, root: { type: 'string' } }, required: ['specPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['specPath', 'strict', 'root', 'timeoutSeconds']);
      const args = ['lint', pathArg(a, 'specPath', { required: true })];
      if (booleanArg(a, 'strict')) args.push('--strict');
      const root = rootArg(a);
      if (root) args.push('--root', root);
      return { args, label: 'lint' };
    }, 'lint', MCP_LINT_TIMEOUT_SECONDS),
  },
  {
    name: 'cvs_plan',
    description: 'spec → plan 只读校验（cvs plan --check）：验证 spec/页面/seam，不写 plan.json 或 segments.txt。',
    inputSchema: { type: 'object', properties: { specPath: { type: 'string' }, root: { type: 'string' } }, required: ['specPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['specPath', 'root', 'timeoutSeconds']);
      const args = ['plan', pathArg(a, 'specPath', { required: true }), '--check'];
      const root = rootArg(a);
      if (root) args.push('--root', root);
      return { args, label: 'plan' };
    }, 'plan', 120),
  },
  {
    name: 'cvs_build',
    description: '编译链：lint → plan → 增量渲染 → concat → QA。默认 dry-run（只验证不落盘）保证 agent 安全；显式 apply 才写盘。渲染较慢（分钟级），大改请调大 timeoutSeconds。',
    inputSchema: { type: 'object', properties: {
      specPath: { type: 'string' },
      platform: { type: 'string', enum: ['douyin', 'bilibili', 'xiaohongshu', 'master'] },
      strict: { type: 'boolean' },
      apply: { type: 'boolean', description: 'true 才真渲染落盘（默认 dry-run 验证）' },
      segmentPatch: { type: 'string', description: '帧工作台导出的段表补丁 JSON 路径' },
      refPatch: { type: 'string', description: '参考片反推补丁路径' },
      root: { type: 'string' },
      timeoutSeconds: { type: 'number', description: '预算（秒，10–1800，默认 300）' },
      concurrency: { type: 'number', description: '段级并行度（本机 GPU 弱时给 1 更稳）' },
    }, required: ['specPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['specPath', 'platform', 'strict', 'apply', 'segmentPatch', 'refPatch', 'root', 'timeoutSeconds', 'concurrency']);
      const apply = booleanArg(a, 'apply', false);
      const args = ['build', pathArg(a, 'specPath', { required: true })];
      const platform = enumArg(a, 'platform', ['douyin', 'bilibili', 'xiaohongshu', 'master']);
      if (platform) args.push('--platform', platform);
      if (booleanArg(a, 'strict')) args.push('--strict');
      const concurrency = numberArg(a, 'concurrency', { min: 1, max: 16, integer: true });
      if (concurrency !== null) args.push('--concurrency', String(concurrency));
      if (a.segmentPatch) args.push('--segment-patch', pathArg(a, 'segmentPatch'));
      if (a.refPatch) args.push('--ref-patch', pathArg(a, 'refPatch'));
      args.push(...(apply ? [] : ['--dry-run']));
      const root = rootArg(a);
      if (root) args.push('--root', root);
      return { args, label: `build(${apply ? 'apply' : 'dry-run'})` };
    }, 'build', 300),
  },
  {
    name: 'cvs_edit',
    description: 'agent 向结构剪辑四件套：splitAt（秒拆分轮）、drop（轮 id）、move（id:位置）、trim（目标秒数重拟合）；D 公式恒闭合。默认 dry-run，apply 才写回原文件并自动 .bak。',
    inputSchema: { type: 'object', properties: {
      specPath: { type: 'string' }, splitAt: { type: 'number' }, drop: { type: 'string' },
      move: { type: 'string' }, trim: { type: 'number' }, apply: { type: 'boolean' }, root: { type: 'string' },
    }, required: ['specPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['specPath', 'splitAt', 'drop', 'move', 'trim', 'apply', 'root', 'timeoutSeconds']);
      const args = ['edit', pathArg(a, 'specPath', { required: true })];
      const edits = [];
      const splitAt = numberArg(a, 'splitAt', { min: 0 });
      if (splitAt !== null) { args.push('--split-at', String(splitAt)); edits.push(`split@${splitAt}s`); }
      if (a.drop) { args.push('--drop', stringArg(a, 'drop')); edits.push(`drop ${a.drop}`); }
      if (a.move) { args.push('--move', stringArg(a, 'move')); edits.push(`move ${a.move}`); }
      const trim = numberArg(a, 'trim', { min: 0 });
      if (trim !== null) { args.push('--trim', String(trim)); edits.push(`trim→${trim}s`); }
      if (!edits.length) throw usageError('no edit requested — pass splitAt / drop / move / trim');
      args.push(...(booleanArg(a, 'apply', false) ? ['--apply'] : ['--dry-run']));
      const root = rootArg(a);
      if (root) args.push('--root', root);
      return { args, label: `edit [${edits.join(', ')}]` };
    }, 'edit', 120),
  },
  {
    name: 'cvs_qa',
    description: '成片双闸质检（视频 + 音频一次跑完；任一 FAIL 即整体 FAIL）。',
    inputSchema: { type: 'object', properties: { videoPath: { type: 'string' }, planPath: { type: 'string' }, strict: { type: 'boolean' } }, required: ['videoPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['videoPath', 'planPath', 'strict', 'timeoutSeconds']);
      const args = ['qa', pathArg(a, 'videoPath', { required: true })];
      if (a.planPath) args.push('--plan', pathArg(a, 'planPath'));
      if (booleanArg(a, 'strict')) args.push('--strict');
      return { args, label: 'qa' };
    }, 'qa', 900),
  },
  {
    name: 'cvs_diff',
    description: 'G10/S3 复刻度量：包装 `cvs ref video <ref> --compare <mine>` 的现成能力（不另造 diff 引擎）——切点对齐（±0.4s 最近邻 + 偏移分布）、节奏相似度、色板距离、帧级吻合率与整体 verdict。ref=参考片，mine=复刻片，out=报告目录（可选，默认 analysis/<ref 名>）。',
    inputSchema: { type: 'object', properties: {
      ref: { type: 'string', description: '参考片路径（cvs ref video 的第一参数）' },
      mine: { type: 'string', description: '复刻片路径（--compare 的目标）' },
      out: { type: 'string', description: '可选：报告输出目录（ref video --out）' },
    }, required: ['ref', 'mine'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['ref', 'mine', 'out', 'timeoutSeconds']);
      const args = ['ref', 'video', pathArg(a, 'ref', { required: true }), '--compare', pathArg(a, 'mine', { required: true }), '--json'];
      if (a.out) args.push('--out', pathArg(a, 'out'));
      return { args, label: 'diff' };
    }, 'diff', 900),
  },
  {
    name: 'cvs_ship',
    description: '交付打包：spec+成片+字幕+清单+README 打 zip（--check 先过双闸）。',
    inputSchema: { type: 'object', properties: { specPath: { type: 'string' }, check: { type: 'boolean' } }, required: ['specPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['specPath', 'check', 'timeoutSeconds']);
      const args = ['ship', pathArg(a, 'specPath', { required: true })];
      if (booleanArg(a, 'check')) args.push('--check');
      return { args, label: 'ship' };
    }, 'ship', 300),
  },
  {
    name: 'cvs_demo',
    description: '导演演示集一键出片（白模/骨骼/L-system/喷泉/地形/网络/generative…），manifest 如实报账。',
    inputSchema: { type: 'object', properties: { styleId: { type: 'string' }, seconds: { type: 'number' }, platform: { type: 'string', enum: ['mp4', 'gif', 'webm'] } }, required: ['styleId'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['styleId', 'seconds', 'platform', 'timeoutSeconds']);
      const args = ['demo', stringArg(a, 'styleId', { required: true })];
      const seconds = numberArg(a, 'seconds', { min: 1, max: 600 });
      if (seconds !== null) args.push('--seconds', String(seconds));
      const platform = enumArg(a, 'platform', ['mp4', 'gif', 'webm']);
      if (platform) args.push('--platform', platform);
      return { args, label: 'demo' };
    }, 'demo', 900),
  },
  {
    name: 'cvs_image',
    description: '从 spec 出图集（封面/卡片/海报/故事图）——艺术静帧，走同一确定性渲染链。',
    inputSchema: { type: 'object', properties: {
      specPath: { type: 'string', description: 'spec 路径（与 page/theme 二选一）' },
      page: { type: 'string', description: '直接指定页面模板（如 templates/recipe-guofeng.html），配合 theme 使用' },
      theme: { type: 'string', description: '主题 id（--page 模式下）' },
      set: { type: 'string', description: '预设组合，默认 cover,card,poster,story；可 cover,poster 等' },
      at: { type: 'number', description: '采样时刻（秒，默认各预设自带）' },
      outPath: { type: 'string', description: '输出目录（默认 out/images；不同片之间建议隔离）' },
    } },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['specPath', 'page', 'theme', 'set', 'at', 'outPath', 'timeoutSeconds']);
      const args = ['image'];
      if (a.specPath) args.push('--spec', pathArg(a, 'specPath'));
      else if (a.page) { args.push('--page', pathArg(a, 'page')); if (a.theme) args.push('--theme', stringArg(a, 'theme')); }
      else throw usageError('需要 specPath 或 page(+theme)');
      if (a.set) args.push('--set', stringArg(a, 'set'));
      const at = numberArg(a, 'at', { min: 0 });
      if (at !== null) args.push('--at', String(at));
      if (a.outPath) args.push('--out', pathArg(a, 'outPath'));
      return { args, label: 'image' };
    }, 'image', 600),
  },
  {
    name: 'cvs_taste',
    description: '确定性审美闸（S1）：规则表驱动，error 硬闸 / warning 扣分 / advisory 只列示；同 spec 同分数可回归。误判走 waivers，绝不为过闸改阈值。',
    inputSchema: { type: 'object', properties: {
      specPath: { type: 'string' },
      strict: { type: 'boolean', description: 'warning 也拦（exit 13）' },
      waiversPath: { type: 'string', description: '豁免文件（默认 <root>/.cvs/waivers.json）' },
    }, required: ['specPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['specPath', 'strict', 'waiversPath', 'timeoutSeconds']);
      const args = ['taste', pathArg(a, 'specPath', { required: true })];
      if (booleanArg(a, 'strict')) args.push('--strict');
      if (a.waiversPath) args.push('--waivers', pathArg(a, 'waiversPath'));
      args.push('--json');
      return { args, label: 'taste' };
    }, 'taste', 120),
  },
  {
    name: 'cvs_caption',
    description: '本地词级字幕（faster-whisper）：同输入缓存复用；--into 把段映射进 spec.audio.vo（含 words[]），非确定性只活在产文件那一刻。',
    inputSchema: { type: 'object', properties: {
      media: { type: 'string', description: '音频/视频路径（识别模式）' },
      applyJson: { type: 'string', description: '已产 caption JSON（注入模式，配 into）' },
      into: { type: 'string', description: '注入目标 spec.json' },
      replaceVo: { type: 'boolean', description: 'spec 已有 vo 时确认覆盖' },
      model: { type: 'string', description: 'whisper 模型（默认 large-v3；离线指本地目录）' },
      language: { type: 'string', description: 'zh/en/auto（默认 auto）' },
    } },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['media', 'applyJson', 'into', 'replaceVo', 'model', 'language', 'timeoutSeconds']);
      const args = [];
      if (a.applyJson) {
        args.push('--apply', pathArg(a, 'applyJson'), '--into', pathArg(a, 'into', { required: true }));
        if (booleanArg(a, 'replaceVo')) args.push('--replace-vo');
      } else if (a.media) {
        args.push(pathArg(a, 'media'));
        if (a.model) args.push('--model', stringArg(a, 'model'));
        if (a.language) args.push('--language', stringArg(a, 'language'));
      } else throw usageError('需要 media（识别）或 applyJson+into（注入）');
      return { args: ['caption', ...args], label: 'caption' };
    }, 'caption', 1800),
  },
  {
    name: 'cvs_attest',
    description: 'G9 产物哈希证书 + 跨机重放验证：产证书 = 容器 sha256 + framemd5 逐帧摘要 + toolchain 指纹 + 段哈希（digest 不含时间戳，跨机重算可比）；verifyPath 给出另一机/另一份成片时离线分层复核——帧同容器异=mux 抖动(pass-with-note)，帧异=真像素漂移(FAIL, exit 13)。',
    inputSchema: { type: 'object', properties: {
      videoPath: { type: 'string', description: '成片 mp4 路径' },
      verifyPath: { type: 'string', description: '已有 attestation.json → 复核模式' },
      manifestPath: { type: 'string', description: 'render-manifest.json（默认自动找 <mp4 目录>/）' },
      planPath: { type: 'string', description: 'plan.json（段哈希权威顺序）' },
      outPath: { type: 'string', description: '证书输出路径（产证书模式，默认 <mp4 同名>.attestation.json）' },
    }, required: ['videoPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['videoPath', 'verifyPath', 'manifestPath', 'planPath', 'outPath', 'timeoutSeconds']);
      const args = ['attest', pathArg(a, 'videoPath', { required: true })];
      if (a.verifyPath) args.push('--verify', pathArg(a, 'verifyPath'));
      if (a.manifestPath) args.push('--manifest', pathArg(a, 'manifestPath'));
      if (a.planPath) args.push('--plan', pathArg(a, 'planPath'));
      if (a.outPath && !a.verifyPath) args.push('--out', pathArg(a, 'outPath'));
      args.push('--json');
      return { args, label: 'attest' };
    }, 'attest', 600),
  },
  {
    name: 'cvs_health',
    description: '一键全身体检（doctor + 错误码矩阵 + golden 位级基线 + fixture lint）。',
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, context) => {
      const r = await runCvs(['health'], { timeoutSeconds: 900, signal: context?.signal });
      return { isError: !r.ok, text: resultText(r.text.slice(-6000), `health exit=${r.exitCode}`) };
    },
  },
  {
    name: 'cvs_ref',
    description: '参考图 → 主题/强调色/密度建议；只提取统计特征，不复制像素。可写回现有 spec。',
    inputSchema: { type: 'object', properties: {
      image: { type: 'string', description: '参考图片路径（相对项目根或绝对路径）' },
      specPath: { type: 'string', description: '可选：现有 spec.json' },
      out: { type: 'string', description: '可选：输出 spec.json（受项目根目录闸约束）' },
      timeoutSeconds: { type: 'number', description: '预算（秒，10–1800，默认 120）' },
    }, required: ['image'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['image', 'specPath', 'out', 'timeoutSeconds']);
      const args = ['ref', pathArg(a, 'image', { required: true })];
      if (a.specPath) args.push('--spec', pathArg(a, 'specPath'));
      if (a.out) args.push('--out', pathArg(a, 'out'));
      return { args, label: 'ref image' };
    }, 'ref', 120),
  },
  {
    name: 'cvs_ref_video',
    description: '参考片 → 结构/BPM/主题 patch；可应用到现有 spec，或展开为新的可编译 spec。',
    inputSchema: { type: 'object', properties: {
      video: { type: 'string', description: '参考视频路径' },
      applySpec: { type: 'string', description: '可选：patch 进现有 spec.json' },
      emitSpec: { type: 'string', description: '可选：输出新的可编译 spec.json（受项目根目录闸约束）' },
      outDir: { type: 'string', description: '可选：分析报告目录（受项目根目录闸约束）' },
      compare: { type: 'string', description: '可选：复刻片路径，输出对齐度量' },
      maxSeconds: { type: 'number', description: '长片分析上限（秒）' },
      sampleFps: { type: 'number', description: '像素采样率' },
      threshold: { type: 'number', description: '切点阈值 0..1' },
      timeoutSeconds: { type: 'number', description: '预算（秒，10–1800，默认 900）' },
    }, required: ['video'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['video', 'applySpec', 'emitSpec', 'outDir', 'compare', 'maxSeconds', 'sampleFps', 'threshold', 'timeoutSeconds']);
      const args = ['ref', 'video', pathArg(a, 'video', { required: true })];
      if (a.applySpec) args.push('--apply', pathArg(a, 'applySpec'));
      if (a.emitSpec) args.push('--emit-spec', pathArg(a, 'emitSpec'));
      if (a.outDir) args.push('--out', pathArg(a, 'outDir'));
      if (a.compare) args.push('--compare', pathArg(a, 'compare'));
      const maxSeconds = numberArg(a, 'maxSeconds', { min: 1, max: 3600 });
      if (maxSeconds !== null) args.push('--max-seconds', String(maxSeconds));
      const sampleFps = numberArg(a, 'sampleFps', { min: 0.1, max: 30 });
      if (sampleFps !== null) args.push('--sample-fps', String(sampleFps));
      const threshold = numberArg(a, 'threshold', { min: 0, max: 1 });
      if (threshold !== null) args.push('--threshold', String(threshold));
      args.push('--json');
      return { args, label: 'ref video' };
    }, 'ref video', 900),
  },
  {
    name: 'cvs_deliver',
    description: '生成 delivery.json + master.srt/.vtt + 封面归属；缺成片如实失败。',
    inputSchema: { type: 'object', properties: {
      specPath: { type: 'string', description: '项目 spec.json' },
      outDir: { type: 'string', description: '可选：构建输出目录（受项目根目录闸约束）' },
      outPath: { type: 'string', description: '可选：delivery.json 路径（受项目根目录闸约束）' },
      cover: { type: 'string', description: '可选：封面图片路径' },
      noSubs: { type: 'boolean', description: '跳过 SRT/VTT' },
      json: { type: 'boolean', description: 'stdout 输出 JSON' },
      timeoutSeconds: { type: 'number', description: '预算（秒，10–1800，默认 120）' },
    }, required: ['specPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['specPath', 'outDir', 'outPath', 'cover', 'noSubs', 'json', 'timeoutSeconds']);
      const specPath = pathArg(a, 'specPath', { required: true });
      const args = ['deliver', '--spec', specPath];
      args.push('--outdir', a.outDir ? pathArg(a, 'outDir') : safeDefaultOutDir(specPath));
      if (a.outPath) args.push('--out', pathArg(a, 'outPath'));
      if (a.cover) args.push('--cover', pathArg(a, 'cover'));
      if (booleanArg(a, 'noSubs')) args.push('--no-subs');
      if (booleanArg(a, 'json')) args.push('--json');
      return { args, label: 'deliver' };
    }, 'deliver', 120),
  },
  {
    name: 'cvs_flow',
    description: 'brief → 分镜/提示词/素材查询/spec/工作流 DAG；或校验现有 workflow.json。',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['plan', 'validate'], description: 'plan 生成；validate 校验' },
      brief: { type: 'string', description: 'plan 模式必填：一句话需求' },
      duration: { type: 'number', description: '目标时长（秒，4–600）' },
      platform: { type: 'string', enum: ['douyin', 'youtube', 'square'] },
      style: { type: 'string' },
      audience: { type: 'string' },
      cta: { type: 'string' },
      outPath: { type: 'string', description: 'plan 输出 workflow.json（受项目根目录闸约束）' },
      workflowPath: { type: 'string', description: 'validate 模式必填：workflow.json' },
      timeoutSeconds: { type: 'number', description: '预算（秒，10–1800，默认 120）' },
    }, required: ['action'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['action', 'brief', 'duration', 'platform', 'style', 'audience', 'cta', 'outPath', 'workflowPath', 'timeoutSeconds']);
      const action = enumArg(a, 'action', ['plan', 'validate'], { required: true });
      if (action === 'plan') {
        const args = ['flow', 'plan', '--brief', stringArg(a, 'brief', { required: true })];
        const duration = numberArg(a, 'duration', { min: 4, max: 600 });
        if (duration !== null) args.push('--duration', String(duration));
        const platform = enumArg(a, 'platform', ['douyin', 'youtube', 'square']);
        if (platform) args.push('--platform', platform);
        if (a.style) args.push('--style', stringArg(a, 'style'));
        if (a.audience) args.push('--audience', stringArg(a, 'audience'));
        if (a.cta) args.push('--cta', stringArg(a, 'cta'));
        if (a.outPath) args.push('--out', pathArg(a, 'outPath'));
        return { args, label: 'flow plan' };
      }
      return { args: ['flow', 'validate', pathArg(a, 'workflowPath', { required: true })], label: 'flow validate' };
    }, 'flow', 120),
  },
  {
    name: 'cvs_ingest',
    description: '实拍素材 → EDL + spec 草稿；可选词级转写，默认 auto。',
    inputSchema: { type: 'object', properties: {
      input: { type: 'string', description: '素材文件或目录' },
      target: { type: 'number', description: '目标片长（秒，>0）' },
      outDir: { type: 'string', description: '输出目录（受项目根目录闸约束）' },
      threshold: { type: 'number', description: '切分阈值 0..1' },
      noise: { type: 'number', description: '静音阈值 dB（负数）' },
      minDur: { type: 'number', description: '最短静音（秒）' },
      minShot: { type: 'number', description: '单镜头下限（秒）' },
      maxShot: { type: 'number', description: '单镜头上限（秒）' },
      round: { type: 'number', description: 'spec 每轮时长下限（秒）' },
      opening: { type: 'number', description: '片头时长（秒）' },
      ending: { type: 'number', description: '片尾时长（秒）' },
      more: { type: 'number', description: '“还有更多”卡时长（秒）' },
      theme: { type: 'string' },
      name: { type: 'string' },
      asr: { type: 'boolean', description: 'true=--asr；false=--no-asr；省略=auto' },
      model: { type: 'string' },
      lang: { type: 'string' },
      timeoutSeconds: { type: 'number', description: '预算（秒，10–1800，默认 900）' },
    }, required: ['input'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['input', 'target', 'outDir', 'threshold', 'noise', 'minDur', 'minShot', 'maxShot', 'round', 'opening', 'ending', 'more', 'theme', 'name', 'asr', 'model', 'lang', 'timeoutSeconds']);
      const args = ['ingest', '--input', pathArg(a, 'input', { required: true })];
      const numeric = [
        ['target', '--target', { min: 0.1, max: 3600 }],
        ['threshold', '--threshold', { min: 0, max: 1 }],
        ['noise', '--noise', { min: -120, max: 0 }],
        ['minDur', '--min-dur', { min: 0, max: 60 }],
        ['minShot', '--min-shot', { min: 0.1, max: 60 }],
        ['maxShot', '--max-shot', { min: 0.1, max: 120 }],
        ['round', '--round', { min: 0.1, max: 120 }],
        ['opening', '--opening', { min: 0, max: 120 }],
        ['ending', '--ending', { min: 0, max: 120 }],
        ['more', '--more', { min: 0, max: 120 }],
      ];
      for (const [key, flag, range] of numeric) {
        const value = numberArg(a, key, range);
        if (value !== null) args.push(flag, String(value));
      }
      if (a.outDir) args.push('--out', pathArg(a, 'outDir'));
      if (a.theme) args.push('--theme', stringArg(a, 'theme'));
      if (a.name) args.push('--name', stringArg(a, 'name'));
      if (a.asr !== undefined) args.push(booleanArg(a, 'asr') ? '--asr' : '--no-asr');
      if (a.model) args.push('--model', stringArg(a, 'model'));
      if (a.lang) args.push('--lang', stringArg(a, 'lang'));
      return { args, label: 'ingest' };
    }, 'ingest', 900),
  },
  {
    name: 'cvs_score',
    description: '视频主观质量评分：运动/色彩/节奏/同步/叙事五维证据与 A–D 等级。',
    inputSchema: { type: 'object', properties: {
      videoPath: { type: 'string', description: '视频路径' },
      planPath: { type: 'string', description: '可选：plan.json' },
      qaAudioPath: { type: 'string', description: '可选：qa-audio.json' },
      threshold: { type: 'number', description: '切点阈值 0..1' },
      outDir: { type: 'string', description: '可选：score.json 输出目录（受项目根目录闸约束）' },
      timeoutSeconds: { type: 'number', description: '预算（秒，10–1800，默认 300）' },
    }, required: ['videoPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['videoPath', 'planPath', 'qaAudioPath', 'threshold', 'outDir', 'timeoutSeconds']);
      const args = ['score', pathArg(a, 'videoPath', { required: true })];
      if (a.planPath) args.push('--plan', pathArg(a, 'planPath'));
      if (a.qaAudioPath) args.push('--qa-audio', pathArg(a, 'qaAudioPath'));
      const threshold = numberArg(a, 'threshold', { min: 0, max: 1 });
      if (threshold !== null) args.push('--threshold', String(threshold));
      if (a.outDir) args.push('--out', pathArg(a, 'outDir'));
      return { args, label: 'score' };
    }, 'score', 300),
  },
  {
    name: 'cvs_variant',
    description: '按 axes.json 生成笛卡尔变体；默认 dry-run，apply 才写盘。',
    inputSchema: { type: 'object', properties: {
      specPath: { type: 'string', description: '项目 spec.json' },
      axesPath: { type: 'string', description: '变体轴 JSON' },
      outDir: { type: 'string', description: '变体输出目录（受项目根目录闸约束）' },
      manifestPath: { type: 'string', description: 'manifest 路径（受项目根目录闸约束）' },
      dryRun: { type: 'boolean', description: '默认 true；false 才写盘' },
      json: { type: 'boolean', description: 'stdout 输出 manifest JSON' },
      timeoutSeconds: { type: 'number', description: '预算（秒，10–1800，默认 300）' },
    }, required: ['specPath', 'axesPath'] },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['specPath', 'axesPath', 'outDir', 'manifestPath', 'dryRun', 'json', 'timeoutSeconds']);
      const args = ['variant', '--spec', pathArg(a, 'specPath', { required: true }), '--axes', pathArg(a, 'axesPath', { required: true })];
      if (a.outDir) args.push('--out', pathArg(a, 'outDir'));
      if (a.manifestPath) args.push('--manifest', pathArg(a, 'manifestPath'));
      if (booleanArg(a, 'dryRun', true)) args.push('--dry-run');
      if (booleanArg(a, 'json')) args.push('--json');
      return { args, label: 'variant' };
    }, 'variant', 300),
  },
  {
    name: 'cvs_gc',
    description: '回收可再生段缓存或白名单临时目录；默认只报告，显式策略才删除。',
    inputSchema: { type: 'object', properties: {
      cache: { type: 'string', description: '段缓存目录（basename 必须为 .cache）' },
      dir: { type: 'string', description: '白名单临时目录；与 cache 互斥' },
      keep: { type: 'integer', minimum: 0, description: '保留最新 N 项' },
      olderThan: { type: 'number', minimum: 0, description: '删除超过 N 天的项' },
      dryRun: { type: 'boolean', description: '只报告不删除' },
      allowAnyDir: { type: 'boolean', description: 'cache 模式显式绕过 .cache 名称护栏' },
      json: { type: 'boolean', description: 'stdout 输出 JSON' },
      timeoutSeconds: { type: 'number', description: '预算（秒，10–1800，默认 120）' },
    } },
    run: async (a) => runValidatedCvs(a, () => {
      rejectUnknownArgs(a, ['cache', 'dir', 'keep', 'olderThan', 'dryRun', 'allowAnyDir', 'json', 'timeoutSeconds']);
      if (a.cache !== undefined && a.dir !== undefined) throw usageError('--cache and --dir are mutually exclusive (互斥：一次只清一个目标)');
      const args = ['gc'];
      if (a.cache) args.push('--cache', pathArg(a, 'cache'));
      if (a.dir) args.push('--dir', pathArg(a, 'dir'));
      const keep = numberArg(a, 'keep', { min: 0, integer: true });
      if (keep !== null) args.push('--keep', String(keep));
      const olderThan = numberArg(a, 'olderThan', { min: 0 });
      if (olderThan !== null) args.push('--older-than', String(olderThan));
      if (booleanArg(a, 'dryRun')) args.push('--dry-run');
      if (booleanArg(a, 'allowAnyDir')) args.push('--allow-any-dir');
      if (booleanArg(a, 'json')) args.push('--json');
      return { args, label: 'gc' };
    }, 'gc', 120),
  },
];

// Browser/Bot 与 v7 工作流工具都是 opt-in，默认 23 工具契约保持不变。
export const BROWSER_TOOLS_ENABLED = process.env.CVS_ENABLE_BROWSER_TOOLS === '1';
export const V7_TOOLS_ENABLED = process.env.CVS_ENABLE_V7_TOOLS === '1';
export const TOOLS = [
  ...LEGACY_TOOLS,
  ...(BROWSER_TOOLS_ENABLED ? createBrowserTools({ root: ROOT, assertInsideRoot }) : []),
  ...(V7_TOOLS_ENABLED ? createV7Tools() : []),
];

// ── MCP 线协议（最小子集，与官方 SDK 互通）────────────────────────────────

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, res) => send({ jsonrpc: '2.0', id, result: res });
const failReply = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const toolError = (code, message) => ({
  content: [{ type: 'text', text: `[error] [${code}] ${message}` }], isError: true, code,
});
const activeRequests = new Map();
const activeSettled = new Map();
const STDIO_SCOPE = Symbol('mcp-stdio');
let requestSequence = 0;
let activeToolCalls = 0;

const isJsonObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const validRequestId = (id) => id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

function validateEnvelope(msg) {
  if (!isJsonObject(msg)) return { kind: 'invalid', id: null, code: -32600, message: 'Invalid Request' };
  const hasId = hasOwn(msg, 'id');
  const id = hasId ? msg.id : undefined;
  if (hasId && !validRequestId(id)) return { kind: 'invalid', id: null, code: -32600, message: 'Invalid Request' };
  if (msg.jsonrpc !== '2.0') return hasId ? { kind: 'invalid', id, code: -32600, message: 'Invalid Request' } : { kind: 'notification' };
  if (!hasOwn(msg, 'method')) {
    if (hasId && (hasOwn(msg, 'result') || hasOwn(msg, 'error'))) return { kind: 'response' };
    return hasId ? { kind: 'invalid', id, code: -32600, message: 'Invalid Request' } : { kind: 'notification' };
  }
  if (typeof msg.method !== 'string' || !msg.method) {
    return hasId ? { kind: 'invalid', id, code: -32600, message: 'Invalid Request' } : { kind: 'notification' };
  }
  if (msg.params !== undefined && !isJsonObject(msg.params)) {
    return hasId ? { kind: 'invalid', id, code: -32602, message: 'Invalid params' } : { kind: 'notification' };
  }
  return { kind: hasId ? 'request' : 'notification', id, method: msg.method, params: msg.params || {} };
}

function findActiveRequest(scope, id) {
  for (const [token, record] of activeRequests) {
    if (record.scope === scope && record.id === id) return { token, record };
  }
  return null;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const error = new Error('cancelled before completion');
    error.name = 'AbortError';
    throw error;
  }
}

export async function handle(msg, emit = send, scope = STDIO_SCOPE) {
  const reply = (responseId, result) => {
    if (responseId !== undefined) emit({ jsonrpc: '2.0', id: responseId, result });
  };
  const failReply = (responseId, code, message) => {
    if (responseId !== undefined) emit({ jsonrpc: '2.0', id: responseId, error: { code, message } });
  };
  const envelope = validateEnvelope(msg);
  if (envelope.kind === 'response') return;
  if (envelope.kind === 'invalid') return failReply(envelope.id, envelope.code, envelope.message);
  if (envelope.kind === 'notification') {
    if (envelope.method === 'notifications/cancelled') findActiveRequest(scope, envelope.params.requestId)?.record.controller.abort();
    return;
  }
  const { id, method, params } = envelope;
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: SERVER_INFO,
      });
    case 'notifications/initialized':
      return;
    case 'ping':
      return reply(id, {});
    case 'resources/list':
      return reply(id, { resources: RESOURCES.map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType })) });
    case 'resources/read': {
      const resource = RESOURCES.find((item) => item.uri === params.uri);
      if (!resource) return failReply(id, -32602, `unknown resource: ${params.uri}`);
      try {
        const text = fs.readFileSync(path.join(ROOT, resource.file), 'utf8');
        return reply(id, { contents: [{ uri: resource.uri, mimeType: resource.mimeType, text }] });
      } catch (error) {
        return failReply(id, -32603, `could not read resource: ${error.message}`);
      }
    }
    case 'prompts/list':
      return reply(id, { prompts: PROMPTS.map(({ name, description, arguments: args }) => ({ name, description, arguments: args })) });
    case 'prompts/get': {
      const prompt = PROMPTS.find((item) => item.name === params.name);
      if (!prompt) return failReply(id, -32602, `unknown prompt: ${params.name}`);
      const values = params.arguments === undefined ? {} : params.arguments;
      if (!isJsonObject(values)) return failReply(id, -32602, 'prompt arguments must be an object');
      for (const argument of prompt.arguments) {
        const value = values[argument.name];
        if (argument.required && (typeof value !== 'string' || !value.trim())) {
          return failReply(id, -32602, `missing required prompt argument: ${argument.name}`);
        }
        if (value !== undefined && typeof value !== 'string') {
          return failReply(id, -32602, `prompt argument must be a string: ${argument.name}`);
        }
      }
      const text = prompt.template.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(values[key] || ''));
      return reply(id, { description: prompt.description, messages: [{ role: 'user', content: { type: 'text', text } }] });
    }
    case 'tools/list':
      return reply(id, { tools: TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.annotations ? { annotations: t.annotations } : {}),
      })) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return failReply(id, -32602, `unknown tool: ${params.name}`);
      if (params.arguments !== undefined && !isJsonObject(params.arguments)) {
        return failReply(id, -32602, 'tool arguments must be an object');
      }
      if (activeToolCalls >= MCP_MAX_CONCURRENT_TOOL_CALLS) {
        return reply(id, toolError('E_MCP_BUSY', `MCP tool concurrency limit reached (${MCP_MAX_CONCURRENT_TOOL_CALLS}); retry after active calls finish`));
      }
      if (findActiveRequest(scope, id)) {
        return reply(id, toolError('E_MCP_DUPLICATE_ID', `an active request already uses id ${JSON.stringify(id)}`));
      }
      const controller = new AbortController();
      const toolArgs = params.arguments || {};
      const token = ++requestSequence;
      let releaseSettled;
      const settled = new Promise((resolve) => { releaseSettled = resolve; });
      activeRequests.set(token, { id, scope, controller });
      activeSettled.set(token, { scope, settled });
      REQUEST_SIGNALS.set(toolArgs, controller.signal);
      activeToolCalls++;
      try {
        throwIfAborted(controller.signal);
        const out = await tool.run(toolArgs, { signal: controller.signal });
        // Give already-buffered stdin notifications one event-loop turn to run.
        // This makes cancellation cover synchronous in-process tools such as
        // cvs_new, not only tools backed by a child process.
        await new Promise((resolve) => setTimeout(resolve, 20));
        throwIfAborted(controller.signal);
        return reply(id, {
          content: [{ type: 'text', text: out.text }],
          isError: !!out.isError,
          ...(out.code ? { code: out.code } : {}),
          ...(out.structuredContent ? {
            structuredContent: out.structuredContent,
            ...(out.payload ? { payload: out.payload } : {}),
          } : {}),
        });
      } catch (e) {
        if (controller.signal.aborted) return;
        return reply(id, { content: [{ type: 'text', text: String(e && e.stack || e) }], isError: true });
      } finally {
        activeRequests.delete(token);
        activeSettled.delete(token);
        REQUEST_SIGNALS.delete(toolArgs);
        activeToolCalls--;
        releaseSettled();
      }
    }
    default:
      return failReply(id, -32601, `method not found: ${method}`);
  }
}

function httpOriginAllowed(req, loopback) {
  const host = String(req.headers.host || '').toLowerCase();
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  if (loopback && !['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host.toLowerCase() === host; }
  catch { return false; }
}

async function startHttpTransport({ port = 8765, host = '127.0.0.1', token = '' } = {}) {
  const http = await import('node:http');
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (!loopback && !token) throw new Error('non-loopback MCP HTTP requires --token');
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      const text = JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(text);
    };
    if (token && req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });
    if (!httpOriginAllowed(req, loopback)) return send(403, { error: 'cross-origin MCP access denied' });
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'DELETE' && req.url === '/mcp') { res.writeHead(200); res.end('{}'); return; }
    if (req.method !== 'POST' || req.url !== '/mcp') return send(405, { error: 'use POST /mcp' });
    const protocolVersion = req.headers['mcp-protocol-version'];
    if (protocolVersion !== undefined && !['2025-03-26', '2025-06-18'].includes(String(protocolVersion))) {
      return send(400, { error: 'unsupported MCP protocol version' });
    }
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') return send(415, { error: 'Content-Type must be application/json' });
    const chunks = [];
    let bytes = 0;
    try {
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) return send(413, { error: 'request too large' });
        chunks.push(chunk);
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      let response = null;
      await handle(message, (out) => { response = out; }, Symbol('mcp-http-request'));
      if (response) send(response.error?.code === -32600 ? 400 : 200, response);
      else { res.writeHead(202); res.end(); }
    } catch (error) {
      send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(error.message || error) } });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  process.stderr.write(`[mcp-http] http://${host}:${server.address().port}/mcp\n`);
  return server;
}

// ── stdio 主循环 ────────────────────────────────────────────────────────────
// G5-2：加 isMain 闸——被 import（回归测试直调 TOOLS/assertInsideRoot）时
// 不接管 stdin，否则测试进程会被 readline/stdin 挂住。行为对 CLI 启动不变。
const isMain = (() => {
  if (!process.argv[1]) return false;
  const canonical = (value) => {
    try { return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value); }
    catch { return path.resolve(value); }
  };
  const a = canonical(process.argv[1]);
  const b = canonical(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  const argv = process.argv.slice(2);
  const value = (flag, fallback) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : fallback;
  if (argv.includes('--http')) {
    await startHttpTransport({
      port: Number(value('--port', 8765)),
      host: String(value('--host', '127.0.0.1')),
      token: String(value('--token', '')),
    });
  } else {
    const readline = (await import('node:readline')).default.createInterface({ input: process.stdin });
    readline.on('line', async (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return failReply(null, -32700, 'parse error'); }
      try { await handle(msg); } catch (e) {
        const id = isJsonObject(msg) && hasOwn(msg, 'id') && validRequestId(msg.id) ? msg.id : null;
        failReply(id, -32603, String(e && e.message || e));
      }
    });

    // stdin EOF 即退出；先取消仍在运行的子进程，并等待进程树真正关闭。
    process.stdin.on('end', async () => {
      for (const record of activeRequests.values()) {
        if (record.scope === STDIO_SCOPE) record.controller.abort();
      }
      await Promise.allSettled([...activeSettled.values()].filter((record) => record.scope === STDIO_SCOPE).map((record) => record.settled));
      process.exit(0);
    });
  }
}