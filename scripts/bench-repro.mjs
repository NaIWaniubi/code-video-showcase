#!/usr/bin/env node
/**
 * bench-repro.mjs — cvs bench repro：可复现性基准（plan 级，毫秒~秒级）。
 *
 *   cvs bench repro project.spec.json
 *   cvs bench repro project.spec.json --runs 5 --json --out out/repro-report.json
 *
 * 做什么：对同一 spec 连续 N 次独立 normalize → plan，比较 plan.json 规范序列化
 * 的 SHA-256、每段 hash 与总时长/帧数；同字节 → identical=true，否则给出首个差异路径。
 * 不做渲染（重活由 `cvs attest` / nightly 承担）；输出 schema cvs.repro/1，可入 CI artifact。
 * 退出码：0 可复现；1 漂移；2 用法；10 spec 读取/校验失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const { buildPlanFromSpec } = await import(pathToFileURL(path.join(ROOT, 'templates/plan.mjs')).href);
const { resolveOverrides, applyOverrides } = await import(pathToFileURL(path.join(ROOT, 'lib/overrides.mjs')).href);

const USAGE = `Usage: cvs bench repro <spec.json> [options]
  --runs <n>          independent plan passes (default 3, 1..20)
  --root <dir>        project root (default cwd)
  --out <file.json>   write report JSON
  --against <plan.json>  compare run 1 against an existing plan.json
  --no-overrides      ignore sibling overrides.json
  --json              print report JSON on stdout only
  --strict            non-zero exit on any drift (default)`;

function parse(argv) {
  const flags = {}; const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const k = a.slice(2);
    if (['json', 'help', 'strict', 'no-overrides'].includes(k)) { flags[k] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[k] = true;
    else { flags[k] = next; i++; }
  }
  return { flags, words };
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Find the first JSON path that differs between two structures. */
function firstDiff(a, b, at = '$') {
  if (a === b) return null;
  const ta = Array.isArray(a) ? 'array' : (a === null ? 'null' : typeof a);
  const tb = Array.isArray(b) ? 'array' : (b === null ? 'null' : typeof b);
  if (ta !== tb) return { path: at, a: JSON.stringify(a)?.slice(0, 120), b: JSON.stringify(b)?.slice(0, 120) };
  if (ta === 'object') {
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const k of keys) {
      const d = firstDiff(a?.[k], b?.[k], `${at}.${k}`);
      if (d) return d;
    }
    return null;
  }
  if (ta === 'array') {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const d = firstDiff(a[i], b[i], `${at}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  return { path: at, a: JSON.stringify(a)?.slice(0, 120), b: JSON.stringify(b)?.slice(0, 120) };
}

function main() {
  const { flags, words } = parse(process.argv.slice(2));
  if (flags.help || !words[0]) {
    console.log(USAGE);
    process.exitCode = flags.help ? 0 : 2;
    return;
  }
  const specPath = path.resolve(words[0]);
  const root = path.resolve(String(flags.root || (fs.existsSync(path.join(process.cwd(), 'templates', 'segment.html')) ? process.cwd() : ROOT)));
  const runs = Math.max(1, Math.min(20, Number(flags.runs || 3) || 3));
  if (!Number.isInteger(Number(flags.runs || 3))) { console.error('[error] [E_USAGE] --runs must be an integer 1..20'); process.exitCode = 2; return; }

  let raw;
  try { raw = JSON.parse(fs.readFileSync(specPath, 'utf8')); }
  catch (e) { console.error(`[error] [E_READ] cannot read/parse spec ${specPath}: ${e.message}`); process.exitCode = 10; return; }

  let overrideDoc = null;
  try { overrideDoc = resolveOverrides({ specPath, disabled: flags['no-overrides'] === true }); }
  catch (e) { console.error(`[error] [${e.code || 'E_OVERRIDES_INVALID'}] ${e.message}`); process.exitCode = 10; return; }
  const baseSpec = overrideDoc ? applyOverrides(raw, overrideDoc).spec : raw;

  const passResults = [];
  for (let i = 0; i < runs; i++) {
    const t0 = process.hrtime.bigint();
    let plan;
    try {
      // Deep-clone per pass so no state can leak between passes.
      ({ plan } = buildPlanFromSpec(structuredClone(baseSpec), { root }));
    } catch (e) {
      console.error(`[error] [${e.code || 'E_SPEC'}] ${e.message}`);
      process.exitCode = 10;
      return;
    }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const canonical = JSON.stringify(plan);
    const segDigest = sha(JSON.stringify((plan.segments || []).map((s) => [s.id, s.hash])));
    passResults.push({ index: i, ms: Math.round(ms * 10) / 10, planSha256: sha(canonical), segmentHashesSha256: segDigest, segments: (plan.segments || []).length, frames: plan.stats?.frames ?? null, duration: plan.stats?.duration ?? null, plan });
  }

  const first = passResults[0];
  let drift = null;
  for (const r of passResults.slice(1)) {
    if (r.planSha256 !== first.planSha256) {
      drift = { run: r.index, diff: firstDiff(first.plan, r.plan) };
      break;
    }
  }
  let against = null;
  if (flags.against && flags.against !== true) {
    const p = path.resolve(String(flags.against));
    try {
      const base = JSON.parse(fs.readFileSync(p, 'utf8'));
      const same = JSON.stringify(base) === JSON.stringify(first.plan);
      against = { file: p, identical: same, diff: same ? null : firstDiff(base, first.plan) };
    } catch (e) { against = { file: p, error: e.message }; }
  }

  const report = {
    schema: 'cvs.repro/1',
    generatedAt: new Date().toISOString(),
    spec: path.relative(process.cwd(), specPath).replace(/\\/g, '/'),
    runs,
    identical: drift === null,
    planSha256: first.planSha256,
    segmentHashesSha256: first.segmentHashesSha256,
    segments: first.segments,
    frames: first.frames,
    duration: first.duration,
    timingsMs: passResults.map((r) => r.ms),
    overrides: overrideDoc ? { digest: overrideDoc.digest || null, items: overrideDoc.items.length } : null,
    ...(drift ? { drift } : {}),
    ...(against ? { against } : {}),
  };

  if (flags.out && flags.out !== true) {
    const outPath = path.resolve(String(flags.out));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(report) + '\n');
  } else {
    const badge = report.identical ? '✓ identical' : '✗ DRIFT';
    console.log(`[repro] ${badge} · ${runs} run(s) · plan sha256 ${report.planSha256.slice(0, 16)}… · segments ${report.segments} · frames ${report.frames} · ${Math.min(...report.timingsMs)}–${Math.max(...report.timingsMs)}ms`);
    if (drift) console.log(`  first drift at run ${drift.run}: ${drift.diff?.path} (${drift.diff?.a} ≠ ${drift.diff?.b})`);
    if (against) console.log(`  against ${against.file}: ${against.identical ? 'identical' : 'DIFFERS'}`);
    if (flags.out && flags.out !== true) console.log(`[repro] → ${path.resolve(String(flags.out))}`);
  }
  process.exitCode = report.identical && (!against || against.identical !== false) ? 0 : 1;
}

try { main(); } catch (e) { console.error('[fatal]', e.stack || e.message || e); process.exitCode = 1; }
