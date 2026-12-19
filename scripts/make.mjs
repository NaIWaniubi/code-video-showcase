#!/usr/bin/env node
/**
 * make.mjs — cvs make "<一句话>"：从想法到可构建 spec 的最短路径。
 *
 *   cvs make "做个 20 秒国风品牌片" --out project.spec.json
 *   cvs make "15 秒赛博朋克新品发布" --platform douyin --build --strict
 *   cvs make "30 秒数据报告" --json --no-build
 *
 * 确定性：走 nl2spec 规则引擎（不调用模型）；同一 brief + 同一参数 → 同一字节 spec。
 * 默认只生成 spec + 打印 Plan 摘要（毫秒级，不渲染）；--build 才真渲染并默认生成 proof。
 * 退出码：0 ok · 2 usage · 10 spec · 11 build/其他（透传 compile）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const { nl2spec } = await import(pathToFileURL(path.join(ROOT, 'scripts/nl2spec.mjs')).href);
const { buildPlanFromSpec } = await import(pathToFileURL(path.join(ROOT, 'templates/plan.mjs')).href);

const exit = (code) => { process.exitCode = code; };
const usage = `Usage: cvs make "<brief>" [options]
  --out <file>          spec output (default ./project.spec.json; refuses overwrite unless --force)
  --force               overwrite existing --out spec
  --duration <sec>      override duration
  --platform <id>       douyin|xiaohongshu|bilibili|youtube|wechat|square → aspect + build preset
  --aspect <a>          16:9|9:16|1:1|4:3|3:4 (explicit; overrides platform aspect)
  --kind <id>           domain (promo/launch/knowledge/ecommerce/...; 24 domains)
  --style <id>          visual style (27)
  --theme <id>          palette theme (17)
  --mood <m>            electronic|restrained|epic|upbeat|guofeng
  --brand <name>        brand name
  --name <name>         project name
  --motion <level>      motion profile level
  --root <dir>          project root for pages/assets (default: cwd if it has templates/, else CVS repo)
  --build               build after writing spec (implies --proof unless --no-proof)
  --strict              pass --strict to build (QA warnings fail)
  --no-proof            skip proof.html generation after --build
  --concurrency <n>     build concurrency
  --from-case <id>      start from a curated case (24 domains; see --list-cases)
  --list-cases          print the curated cases
  --json                machine-readable result on stdout (progress → stderr)`;

const CASES_FILE = path.join(ROOT, 'content', 'cases', 'index.json');

function loadCases() {
  const data = JSON.parse(fs.readFileSync(CASES_FILE, 'utf8'));
  return Array.isArray(data.cases) ? data.cases : [];
}

function parse(argv) {
  const flags = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const k = a.slice(2);
    if (k === 'help') { flags.help = true; continue; }
    if (['json', 'build', 'strict', 'force', 'no-build', 'no-proof', 'list-cases'].includes(k)) { flags[k] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[k] = true;
    else { flags[k] = next; i++; }
  }
  return { flags, brief: words.join(' ').trim() };
}

const PLATFORM_ASPECT = {
  douyin: '9:16', xiaohongshu: '9:16', tiktok: '9:16', shorts: '9:16',
  bilibili: '16:9', youtube: '16:9', wechat: '16:9', weixin: '16:9',
  square: '1:1',
};
const VALID_ASPECTS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4']);
const KNOWN_FLAGS = new Set(['out', 'force', 'duration', 'platform', 'aspect', 'kind', 'style', 'theme', 'mood',
  'brand', 'name', 'motion', 'root', 'build', 'no-build', 'strict', 'proof', 'no-proof', 'concurrency', 'json', 'help',
  'from-case', 'list-cases']);

function fail(code, message) {
  console.error(`[error] [${code}] ${message}`);
  exit(code === 'E_UNKNOWN_FLAG' ? 2 : 10);
}

function main() {
  let { flags, brief } = parse(process.argv.slice(2));
  const unknown = Object.keys(flags).filter((k) => !KNOWN_FLAGS.has(k));
  if (unknown.length) {
    const k = unknown[0];
    console.error(`[error] [E_UNKNOWN_FLAG] --${k}`);
    exit(2);
    return;
  }
  if (flags['list-cases'] === true) {
    let cases = [];
    try { cases = loadCases(); } catch (e) { console.error(`[error] [E_MAKE] cannot read cases: ${e.message}`); exit(10); return; }
    if (flags.json) { process.stdout.write(JSON.stringify({ ok: true, cases }, null, 2) + '\n'); return; }
    console.log(`cases (${cases.length}) — use: cvs make --from-case <id>`);
    for (const c of cases) console.log(`  ${c.id.padEnd(12)} ${String(c.duration || '').padStart(3)}s  ${(c.platform || '').padEnd(8)} ${c.kind.padEnd(11)} ${c.title} — ${c.brief}`);
    return;
  }
  let caseEntry = null;
  if (flags['from-case'] && flags['from-case'] !== true) {
    try {
      caseEntry = loadCases().find((c) => c.id === String(flags['from-case']));
    } catch (e) { console.error(`[error] [E_MAKE] cannot read cases: ${e.message}`); exit(10); return; }
    if (!caseEntry) {
      console.error(`[error] [E_CASE_NOT_FOUND] unknown case "${flags['from-case']}"; run \`cvs make --list-cases\``);
      exit(10);
      return;
    }
    if (!brief) brief = caseEntry.brief;
  }
  if (flags.help || !brief) {
    console.log(usage);
    exit(flags.help ? 0 : 2);
    return;
  }

  const overrides = {};
  if (caseEntry) {
    if (flags.duration === undefined && caseEntry.duration) overrides.duration = Number(caseEntry.duration);
    if (flags.kind === undefined && caseEntry.kind) overrides.kind = String(caseEntry.kind);
    if (flags.platform === undefined && flags.aspect === undefined && caseEntry.platform) flags.platform = caseEntry.platform;
    if (flags.out === undefined && !caseEntry.out) flags.out = `${caseEntry.id}.spec.json`;
  }
  for (const k of ['duration', 'kind', 'style', 'theme', 'mood', 'brand', 'name', 'motion']) {
    if (flags[k] !== undefined && flags[k] !== true) overrides[k] = String(flags[k]);
  }
  if (flags.duration !== undefined) {
    const n = Number(flags.duration);
    if (!Number.isFinite(n) || n <= 0) { fail('E_USAGE', `--duration must be a positive number, got "${flags.duration}"`); return; }
    overrides.duration = n;
  }
  let aspect = flags.aspect !== undefined ? String(flags.aspect) : null;
  if (aspect && !VALID_ASPECTS.has(aspect)) { fail('E_USAGE', `unknown aspect "${aspect}"; expected ${[...VALID_ASPECTS].join('|')}`); return; }
  if (!aspect && flags.platform) {
    const p = String(flags.platform);
    aspect = PLATFORM_ASPECT[p] || null;
    if (!aspect) { fail('E_USAGE', `unknown platform "${p}"; expected ${Object.keys(PLATFORM_ASPECT).join('|')}`); return; }
  }
  if (aspect) overrides.aspect = aspect;

  const warn = (msg) => { if (flags.json) console.error(msg); else console.log(msg); };
  let spec;
  try {
    spec = nl2spec(brief, overrides);
  } catch (e) {
    console.error(`[error] [${e.code || 'E_MAKE'}] ${e.message || e}`);
    exit(10);
    return;
  }

  const outPath = path.resolve(String(flags.out && flags.out !== true ? flags.out : 'project.spec.json'));
  if (fs.existsSync(outPath) && !flags.force) {
    console.error(`[error] [E_EXISTS] ${outPath} already exists; pass --force to overwrite or choose another --out`);
    exit(10);
    return;
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(spec, null, 2) + '\n');

  const root = path.resolve(String(flags.root || (fs.existsSync(path.join(process.cwd(), 'templates', 'segment.html')) ? process.cwd() : ROOT)));
  let planSummary = null;
  let planError = null;
  try {
    const { plan } = buildPlanFromSpec(spec, { root });
    planSummary = {
      duration: plan.stats.duration,
      frames: plan.meta.frames ?? plan.stats.frames,
      segments: plan.stats.segments,
      fps: plan.meta.fps,
      theme: plan.meta.theme,
      style: plan.meta.style,
      segmentIds: plan.segments.map((s) => s.id),
    };
  } catch (e) {
    planError = { code: e.code || 'E_PLAN', message: String(e.message || e).split('\n')[0] };
  }

  const result = {
    ok: !planError,
    out: outPath,
    brief,
    spec: {
      name: spec.meta.name, kind: spec.meta.kind,
      style: spec.look.style || spec.meta.style || null, theme: spec.look.theme,
      width: spec.format.width, height: spec.format.height, fps: spec.format.fps, duration: spec.format.duration,
      rounds: spec.rounds.length, notes: spec.meta.notes || [], defaults: spec.meta.defaults || [],
    },
    plan: planSummary,
    ...(planError ? { planError } : {}),
    next: [
      `cvs lint ${path.relative(process.cwd(), outPath) || outPath} --root ${root}`,
      `cvs build ${path.relative(process.cwd(), outPath) || outPath} --root ${root} --strict`,
    ],
  };

  let built = null;
  const wantBuild = flags.build === true && !flags['no-build'];
  if (wantBuild) {
    const args = ['build', path.relative(process.cwd(), outPath) || outPath, '--root', root, '--json'];
    if (flags.strict) args.push('--strict');
    if (flags.platform) args.push('--platform', String(flags.platform));
    if (flags.concurrency) args.push('--concurrency', String(flags.concurrency));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/cvs.mjs'), ...args], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 60 * 60 * 1000, windowsHide: true,
    });
    let parsed = null;
    try { parsed = JSON.parse(String(r.stdout || '').trim().split('\n').pop()); } catch { /* keep raw tail */ }
    built = {
      exit: r.status,
      ...(parsed ? { result: parsed } : { tail: String(r.stderr || r.stdout || '').slice(-800) }),
    };
    if (r.status !== 0) {
      result.ok = false;
      result.build = built;
      if (flags.json) process.stdout.write(JSON.stringify(result) + '\n');
      else {
        console.error(`[error] [E_BUILD] build exited ${r.status}`);
        if (r.stderr) console.error(String(r.stderr).slice(-2000));
      }
      exit(r.status || 11);
      return;
    }
    if (flags['no-proof'] !== true) {
      const outDir = parsed?.outDir || 'out';
      const masterAbs = path.resolve(root, parsed?.master || path.join(outDir, 'master.mp4'));
      const attOut = path.resolve(root, outDir, 'master.attestation.json');
      const ar = spawnSync(process.execPath, [path.join(ROOT, 'bin/cvs.mjs'), 'attest', masterAbs, '--plan', path.resolve(root, outDir, 'plan.json'), '--out', attOut], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 300000, windowsHide: true,
      });
      result.attestation = { exit: ar.status, out: attOut };
      const proofOut = path.resolve(root, outDir, 'proof.html');
      const pr = spawnSync(process.execPath, [path.join(ROOT, 'scripts/proof.mjs'), '--spec', outPath, '--root', root, '--out', proofOut], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 120000, windowsHide: true,
      });
      result.proof = { exit: pr.status, out: proofOut };
    }
  }
  result.build = built;

  if (flags.json) {
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  if (!result.ok) {
    console.error(`[error] [${planError?.code || 'E_MAKE'}] ${planError?.message || 'plan failed'}`);
    exit(10);
    return;
  }
  console.log(`[make] ${spec.meta.name} · ${spec.format.width}×${spec.format.height} @${spec.format.fps}fps · ${spec.format.duration}s · ${spec.look.theme}${spec.look.style ? ' / ' + spec.look.style : ''} · kind=${spec.meta.kind}`);
  if (planSummary) console.log(`[plan] ${planSummary.segments} segments / ${planSummary.frames} frames`);
  if (spec.meta.defaults?.length) console.log(`[defaults] ${spec.meta.defaults.join(', ')} (在 spec.meta.notes 里可查)`);
  console.log(`[spec] ${outPath}`);
  if (!wantBuild) console.log(`[next] ${result.next.join('   ·   ')}`);
  else if (built) console.log(`[build] exit ${built.exit}${result.proof ? ` · proof → ${result.proof.out}` : ''}`);
}

try { main(); } catch (e) { console.error('[fatal]', e.stack || e.message || e); exit(1); }
