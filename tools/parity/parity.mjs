#!/usr/bin/env node
/**
 * tools/parity/parity.mjs — Node ↔ Rust 差分台（docs/RUST-REWRITE.md C1/C2 裁决者）。
 *
 * 用法：
 *   node tools/parity/parity.mjs            # 全部 fixtures，人类可读报告
 *   node tools/parity/parity.mjs --json     # 单行 JSON（CI 用）
 *   node tools/parity/parity.mjs --filter mini-41s
 *
 * 判定（S1b 起为硬门禁，unimplemented 不再允许过关）：
 *   - Node 侧必须成功（它是真值；Node 失败即 fixture 回归，报告出来）。
 *   - Rust 侧必须成功且产物与 Node 逐字节相同 → matched；否则 mismatched，退出码 1。
 *   - Rust 侧仍返回 E_RUST_UNIMPLEMENTED → 计 unimplemented 并判失败。
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const FIXTURES = path.join(ROOT, 'fixtures');
const JSON_OUT = process.argv.includes('--json');
const FILTER = (() => {
  const i = process.argv.indexOf('--filter');
  return i >= 0 ? process.argv[i + 1] : null;
})();
const RUST_BIN = (() => {
  const base = process.env.CVS_RS || path.join(ROOT, 'target', 'debug', 'cvs-rs');
  if (fs.existsSync(base)) return base;
  if (process.platform === 'win32' && fs.existsSync(`${base}.exe`)) return `${base}.exe`;
  return base;
})();

function listSpecs(dir = FIXTURES) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSpecs(p));
    else if (entry.name === 'spec.json' && p.split(path.sep).includes('fixtures')) {
      const rel = path.relative(ROOT, p).replace(/\\/g, '/');
      if (!FILTER || rel.includes(FILTER)) out.push(p);
    }
  }
  return out.sort();
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function runPlanNode(spec, outDir) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'templates', 'plan.mjs'), '--spec', spec, '--out', path.join(outDir, 'plan.json')], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true,
  });
  return r;
}

function runPlanRust(spec, outDir) {
  if (!fs.existsSync(RUST_BIN)) return { missing: true };
  const r = spawnSync(RUST_BIN, ['plan', '--spec', spec, '--out', path.join(outDir, 'plan.json')], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true,
  });
  return r;
}

const specs = listSpecs();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-parity-'));
const report = { ok: true, total: specs.length, matched: 0, mismatched: 0, unimplemented: 0, nodeFailed: 0, results: [] };

for (const spec of specs) {
  const rel = path.relative(ROOT, spec).replace(/\\/g, '/');
  const nodeDir = path.join(tmp, `node-${report.results.length}`);
  const rustDir = path.join(tmp, `rust-${report.results.length}`);
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.mkdirSync(rustDir, { recursive: true });

  const node = runPlanNode(spec, nodeDir);
  const nodePlan = path.join(nodeDir, 'plan.json');
  const nodeOk = node.status === 0 && fs.existsSync(nodePlan);
  const nodeHash = nodeOk ? sha256(fs.readFileSync(nodePlan)) : null;

  const rust = runPlanRust(spec, rustDir);
  const rustPlan = path.join(rustDir, 'plan.json');
  let status;
  let rustHash = null;
  let detail = '';
  if (rust.missing) {
    status = 'unimplemented';
    detail = 'rust binary not built (cargo build -p cvs-cli)';
  } else if (rust.status === 0 && fs.existsSync(rustPlan)) {
    rustHash = sha256(fs.readFileSync(rustPlan));
    if (nodeOk && rustHash === nodeHash) status = 'matched';
    else { status = 'mismatched'; detail = `node=${nodeHash} rust=${rustHash}`; }
  } else if (rust.status === 2 && /E_RUST_UNIMPLEMENTED/.test(`${rust.stderr || ''}${rust.stdout || ''}`)) {
    status = 'unimplemented';
    detail = 'rust path returns E_RUST_UNIMPLEMENTED (expected at S0)';
  } else {
    status = 'mismatched';
    detail = `rust exit=${rust.status} ${(rust.stderr || rust.stdout || '').trim().split(/\r?\n/).pop() || ''}`;
  }

  if (!nodeOk) {
    report.nodeFailed += 1;
    report.ok = false;
    const why = `${node.stderr || node.stdout || ''}`.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
    report.results.push({ suite: rel, status: 'node-failed', nodeHash, rustHash, detail: `node plan exit=${node.status} ${why}` });
    continue;
  }
  if (status === 'matched') report.matched += 1;
  else if (status === 'unimplemented') { report.unimplemented += 1; report.ok = false; }
  else { report.mismatched += 1; report.ok = false; }

  report.results.push({ suite: rel, status, nodeHash, rustHash, detail });
}

fs.rmSync(tmp, { recursive: true, force: true });

if (JSON_OUT) {
  console.log(JSON.stringify(report));
} else {
  for (const r of report.results) {
    console.log(`${r.status.padEnd(13)} ${r.suite}${r.detail ? `  (${r.detail})` : ''}`);
  }
  console.log(`\n${report.ok ? 'PASS' : 'FAIL'} · ${report.total} specs · matched=${report.matched} mismatched=${report.mismatched} unimplemented=${report.unimplemented} node-failed=${report.nodeFailed}`);
}
process.exit(report.ok ? 0 : 1);
