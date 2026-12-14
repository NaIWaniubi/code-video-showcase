#!/usr/bin/env node
/**
 * test-cli-quality.mjs — v4.17 可信度回归。
 * 这些用例只依赖 Node 内置模块与临时目录，不跑真实渲染。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-cli-quality-'));
let fails = 0;
const ok = (name, cond, note = '') => {
  if (cond) console.log(`  ok  ${name}${note ? ` — ${note}` : ''}`);
  else { fails++; console.error(`  FAIL ${name}${note ? ` — ${note}` : ''}`); }
};
const run = (args, cwd = ROOT, env = {}) => spawnSync(process.execPath, args, {
  cwd, encoding: 'utf8', timeout: 120000, env: { ...process.env, ...env },
});
const writeJson = (p, value) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(value, null, 2));
};

try {
  // 1) cvs qa 默认把 out/master.mp4 + out/plan.json 交给 qa.mjs。
  {
    const h = path.join(tmp, 'cli');
    fs.mkdirSync(path.join(h, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(h, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(h, 'out'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'bin', 'cvs.mjs'), path.join(h, 'bin', 'cvs.mjs'));
    writeJson(path.join(h, 'package.json'), { name: 'cvs-cli-stub', version: '0.0.0', type: 'module' });
    fs.writeFileSync(path.join(h, 'scripts', 'qa.mjs'),
      'import fs from "node:fs";if(process.argv.includes("--help")){console.log("help");process.exit(0);}fs.writeFileSync(process.env.STUB_LOG,JSON.stringify(process.argv.slice(2)));\n');
    fs.writeFileSync(path.join(h, 'out', 'master.mp4'), 'x');
    writeJson(path.join(h, 'out', 'plan.json'), { segments: [] });
    const log = path.join(h, 'argv.json');
    const r = run([path.join(h, 'bin', 'cvs.mjs'), 'qa', '--json'], h, { STUB_LOG: log });
    let argv = [];
    try { argv = JSON.parse(fs.readFileSync(log, 'utf8')); } catch { /* fail below */ }
    ok('cvs qa defaults to out/master.mp4', argv.includes('out/master.mp4'), JSON.stringify(argv));
    ok('cvs qa defaults to out/plan.json', argv.includes('--plan') && argv.includes('out/plan.json'));
    ok('cvs qa preserves --json', argv.includes('--json') && r.status === 0, `exit=${r.status}`);

    const helpLog = path.join(h, 'help-argv.json');
    const help = run([path.join(h, 'bin', 'cvs.mjs'), 'qa', '--help'], h, { STUB_LOG: helpLog });
    ok('cvs qa --help stays successful', help.status === 0, `exit=${help.status}`);
    ok('cvs qa --help does not execute QA', !fs.existsSync(helpLog));
  }

  // 2) 无产物时必须非零退出，不能把 help 当成功。
  {
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty, { recursive: true });
    const r = run([path.join(ROOT, 'bin', 'cvs.mjs'), 'qa', '--json'], empty);
    ok('cvs qa without master fails closed', r.status !== 0, `exit=${r.status}`);
    ok('cvs qa without master names E_QA_VIDEO', `${r.stdout}${r.stderr}`.includes('E_QA_VIDEO'));
  }

  // 3) compile --dry-run 不得覆盖既有 plan/segments 或删除 error.json。
  {
    const out = path.join(tmp, 'dry-out');
    fs.mkdirSync(out, { recursive: true });
    const sentinels = {
      'plan.json': '{"sentinel":"plan"}\n',
      'segments.txt': 'sentinel-segments\n',
      'error.json': '{"sentinel":"error"}\n',
    };
    for (const [name, text] of Object.entries(sentinels)) fs.writeFileSync(path.join(out, name), text);
    const r = run([
      path.join(ROOT, 'scripts', 'compile.mjs'),
      '--spec', path.join(ROOT, 'fixtures', 'mini-41s', 'spec.json'),
      '--root', ROOT, '--outdir', out, '--dry-run', '--json',
    ]);
    let unchanged = r.status === 0;
    for (const [name, text] of Object.entries(sentinels)) {
      let now = null;
      try { now = fs.readFileSync(path.join(out, name), 'utf8'); } catch { /* fail below */ }
      if (now !== text) unchanged = false;
    }
    ok('compile dry-run leaves output directory untouched', unchanged, `exit=${r.status}`);
  }

  // 4) render-batch 非法并发必须拒绝，不能 NaN 空跑成功。
  {
    const dir = path.join(tmp, 'batch');
    fs.mkdirSync(dir, { recursive: true });
    const plan = {
      meta: { root: dir, outDir: path.join(dir, 'out'), fps: 30, width: 64, height: 64 },
      segments: [{ id: 's1', kind: 'style', page: 'missing.html', frames: 1, renderArgs: ['--out', 's1.mp4'] }],
    };
    writeJson(path.join(dir, 'plan.json'), plan);
    const r = run([path.join(ROOT, 'templates', 'render-batch.mjs'), '--plan', path.join(dir, 'plan.json'), '--concurrency', 'abc']);
    ok('render-batch rejects non-numeric concurrency', r.status !== 0, `exit=${r.status}`);
    ok('render-batch error is actionable', `${r.stdout}${r.stderr}`.includes('concurrency'));
  }

  // 5) ship --check --force 仍执行 QA，失败后强出并如实记录。
  {
    const dir = path.join(tmp, 'ship');
    const out = path.join(dir, 'out');
    fs.mkdirSync(out, { recursive: true });
    const spec = { specVersion: 1, meta: { name: 'ship-case', title: 'Ship Case' }, render: { outDir: out } };
    const specPath = path.join(dir, 'project.spec.json');
    writeJson(specPath, spec);
    fs.writeFileSync(path.join(out, 'master.mp4'), 'not-a-real-mp4');
    const r = run([path.join(ROOT, 'scripts', 'ship.mjs'), specPath, '--check', '--force', '--out', 'dir', '--json'], dir);
    const text = `${r.stdout}${r.stderr}`;
    let result = null;
    try { result = JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1)); } catch { /* fail below */ }
    ok('ship force still runs pre-package QA', text.includes('pre-package QA'), `exit=${r.status}`);
    ok('ship force records qaChecked=true', result?.qaChecked === true, JSON.stringify(result));
    ok('ship force records failed QA honestly', result?.qaPass === false, JSON.stringify(result));
    ok('ship force marks package unvalidated', result?.unvalidated === true, JSON.stringify(result));
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fails) { console.error(`[test-cli-quality] ${fails} FAIL`); process.exit(1); }
console.log('[test-cli-quality] all green');
