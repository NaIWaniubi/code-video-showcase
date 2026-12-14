#!/usr/bin/env node
/**
 * bench-build.mjs — repeatable cold/warm build baseline with stage timings.
 *
 *   node scripts/bench-build.mjs --concurrency 1,2,4
 *   node scripts/bench-build.mjs --spec fixtures/mini-41s/spec.json --out out/bench --json
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function parseBenchArgs(argv) {
  const out = {
    spec: 'fixtures/mini-41s/spec.json',
    concurrency: [1, 2, 4],
    out: null,
    timeoutMs: 1800000,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--json') out.json = true;
    else if (key === '--help' || key === '-h') out.help = true;
    else if (['--spec', '--concurrency', '--out', '--timeout'].includes(key)) {
      const value = argv[++i];
      if (!value) throw new Error(`${key} needs a value`);
      if (key === '--spec') out.spec = value;
      else if (key === '--out') out.out = value;
      else if (key === '--timeout') out.timeoutMs = Number(value);
      else out.concurrency = String(value).split(',').map((v) => Number(v.trim()));
    } else throw new Error(`unknown argument: ${key}`);
  }
  if (!out.concurrency.length || out.concurrency.some((n) => !Number.isInteger(n) || n < 1 || n > 16)) {
    throw new Error('--concurrency must be a comma-separated list of integers 1..16');
  }
  if (!Number.isFinite(out.timeoutMs) || out.timeoutMs < 1000) throw new Error('--timeout must be >= 1000 ms');
  return out;
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
}

export function buildBenchCommand({ spec, root, outDir, concurrency }) {
  return [
    'bin/cvs.mjs', 'build', spec,
    '--root', root,
    '--outdir', outDir,
    '--no-qa',
    '--concurrency', String(concurrency),
    '--json',
  ];
}

function runOnce({ spec, outDir, concurrency, timeoutMs, logPath, cold = false }) {
  const started = Date.now();
  const r = spawnSync(process.execPath, buildBenchCommand({ spec, root: ROOT, outDir, concurrency }), {
    cwd: ROOT, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  const wallMs = Date.now() - started;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, `${r.stdout || ''}\n${r.stderr || ''}`);
  let doc = null;
  try { doc = JSON.parse(String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).at(-1)); } catch { /* keep null */ }
  const cacheLine = String(r.stderr || '').split(/\r?\n/).find((l) => l.includes('[cache]')) || null;
  return {
    exit: r.status,
    signal: r.signal || null,
    wallMs,
    fps: doc && doc.frames && wallMs > 0 ? Number((doc.frames / (wallMs / 1000)).toFixed(3)) : null,
    frames: doc?.frames ?? null,
    segments: doc?.segments ?? null,
    duration: doc?.duration ?? null,
    concatCache: doc?.concatCache ?? null,
    timings: doc?.timings || null,
    cacheLine,
    logPath: path.relative(ROOT, logPath).split(path.sep).join('/'),
    error: r.error ? String(r.error.message || r.error) : null,
  };
}

function markdown(report) {
  const lines = [
    '# Build benchmark', '',
    `- Generated: ${report.generatedAt}`,
    `- Spec: \`${report.spec}\``,
    `- Node: ${report.runtime.node} (${report.runtime.platform}/${report.runtime.arch})`,
    `- CPUs: ${report.runtime.cpus}`, '',
    '| concurrency | mode | exit | wall (s) | fps | frames | cache | concat cache |',
    '|---:|---|---:|---:|---:|---:|---|---|',
  ];
  for (const row of report.runs) {
    lines.push(`| ${row.concurrency} | ${row.mode} | ${row.exit} | ${(row.wallMs / 1000).toFixed(2)} | ${row.fps ?? '-'} | ${row.frames ?? '-'} | ${row.cacheLine || '-'} | ${row.concatCache || '-'} |`);
  }
  lines.push('', 'Stage timings are recorded in `benchmark.json`. Cold runs use a fresh outDir per concurrency; warm runs reuse it.');
  return lines.join('\n') + '\n';
}

export function runBenchmark(args) {
  const outRoot = path.resolve(ROOT, args.out || `out/bench-${timestamp()}`);
  const runRoot = path.join(outRoot, `run-${timestamp()}`);
  fs.mkdirSync(runRoot, { recursive: true });
  const runs = [];
  for (const concurrency of args.concurrency) {
    const outDir = path.join(runRoot, `c${concurrency}`);
    runs.push({ concurrency, mode: 'cold', ...runOnce({ spec: args.spec, outDir, concurrency, timeoutMs: args.timeoutMs, logPath: path.join(runRoot, `c${concurrency}-cold.log`), cold: true }) });
    runs.push({ concurrency, mode: 'warm', ...runOnce({ spec: args.spec, outDir, concurrency, timeoutMs: args.timeoutMs, logPath: path.join(runRoot, `c${concurrency}-warm.log`), cold: false }) });
  }
  return {
    generatedAt: new Date().toISOString(),
    spec: args.spec,
    runtime: { node: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length, totalMemory: os.totalmem() },
    outDir: path.relative(ROOT, runRoot).split(path.sep).join('/'),
    runs,
  };
}

function main() {
  const args = parseBenchArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/bench-build.mjs [--spec <file>] [--concurrency 1,2,4] [--out <dir>] [--timeout <ms>] [--json]');
    return;
  }
  const report = runBenchmark(args);
  const finalOut = path.resolve(ROOT, report.outDir);
  fs.writeFileSync(path.join(finalOut, 'benchmark.json'), JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(path.join(finalOut, 'BENCHMARK.md'), markdown(report));
  if (args.json) console.log(JSON.stringify(report));
  else console.log(`benchmark -> ${report.outDir}`);
  if (report.runs.some((r) => r.exit !== 0)) process.exitCode = 1;
}

if (process.argv[1] && path.basename(process.argv[1]).toLowerCase() === 'bench-build.mjs') main();
