#!/usr/bin/env node
/**
 * tools/parity/errors.mjs — Node ↔ Rust 错误码/退出码差分（S1 验收 C1）。
 *
 * 以 fixtures/mini-41s/spec.json 为基线做单点破坏，逐个比较：
 *   - exit code 相同（spec 错误一律 10）；
 *   - stderr 中出现的错误码集合（[E_*] / [W_*]）相同；
 *   - 失败时不落 plan.json（两侧都不产生成功产物）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const BASE = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/mini-41s/spec.json'), 'utf8'));
const RUST_BIN = (() => {
  const base = process.env.CVS_RS || path.join(ROOT, 'target', 'debug', 'cvs-rs');
  if (fs.existsSync(base)) return base;
  if (process.platform === 'win32' && fs.existsSync(`${base}.exe`)) return `${base}.exe`;
  return base;
})();

const CASES = {
  unknown_theme: (s) => { s.look.theme = 'no-such-theme'; },
  round_id_escape: (s) => { s.rounds[0].id = '../../etc/passwd'; },
  round_id_dup: (s) => { s.rounds[1].id = s.rounds[0].id; },
  page_remote: (s) => { s.opening.page = 'https://evil.example/x.html'; },
  page_abs: (s) => { s.opening.page = '/etc/passwd'; },
  page_missing: (s) => { s.opening.page = 'templates/nope.html'; },
  flash_max: (s) => { s.structure.flash.count = 1000; },
  round_too_big: (s) => { s.structure.round = 601; },
  duration_max: (s) => { s.format.duration = 100000; },
  card_ge_round: (s) => { s.structure.card = 5; s.structure.round = 4; },
  bad_hex: (s) => { s.look.accentOverride = 'red'; },
  missing_rounds: (s) => { delete s.rounds; },
  asset_path_escape: (s) => { s.assets = [{ id: 'a', kind: 'image', path: '../secret.png', hash: 'a'.repeat(16) }]; },
  bad_fps: (s) => { s.format.fps = 0; },
  bad_width: (s) => { s.format.width = 0; },
  bad_transition: (s) => { s.render.transition = 'bogus'; },
};

const codesOf = (text) => [...new Set([...String(text || '').matchAll(/\[(E_[A-Z0-9_]+|W_[A-Z0-9_]+)\]/g)].map((m) => m[1]))].sort().join(',');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-parity-errors-'));
let same = 0;
let diff = 0;
try {
  if (!fs.existsSync(RUST_BIN)) {
    console.error(`missing rust binary: ${RUST_BIN} (cargo build -p cvs-cli)`);
    process.exit(1);
  }
  for (const [name, mutate] of Object.entries(CASES)) {
    const spec = structuredClone(BASE);
    mutate(spec);
    const specPath = path.join(tmp, `${name}.spec.json`);
    fs.writeFileSync(specPath, JSON.stringify(spec, null, 2));
    const nodeOut = path.join(tmp, `${name}.node.plan.json`);
    const rustOut = path.join(tmp, `${name}.rust.plan.json`);
    const node = spawnSync(process.execPath, [path.join(ROOT, 'templates/plan.mjs'), '--spec', specPath, '--out', nodeOut], { cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true });
    const rust = spawnSync(RUST_BIN, ['plan', '--spec', specPath, '--out', rustOut], { cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true });
    const nc = codesOf(node.stderr);
    const rc = codesOf(rust.stderr);
    const wrote = fs.existsSync(rustOut); // 失败用例不应写产物
    const ok = node.status === rust.status && nc === rc && (node.status === 0 || !wrote);
    if (ok) same += 1;
    else {
      diff += 1;
      console.log(`DIFF ${name}: node exit=${node.status} codes=${nc || '-'} · rust exit=${rust.status} codes=${rc || '-'} wrote=${wrote}`);
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${diff === 0 ? 'PASS' : 'FAIL'} · error parity: ${same}/${same + diff} cases identical`);
process.exit(diff === 0 ? 0 : 1);
