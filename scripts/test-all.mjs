#!/usr/bin/env node
/**
 * test-all.mjs — layered suite runner with one machine-readable truth.
 *
 *   node scripts/test-all.mjs --layer unit
 *   node scripts/test-all.mjs --layer integration
 *   node scripts/test-all.mjs                 # unit + integration (incl. browser)
 *   node scripts/test-all.mjs --json
 *   node scripts/test-all.mjs --list --layer integration
 *
 * UNIT is the fast Node/contract gate. INTEGRATION owns real FFmpeg/Python/
 * packaging and BROWSER owns real Chrome rendering; both integration groups use
 * a 900s per-suite budget so slow machines reach assertions instead of 300s.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseSummary, tallySuite } from './summary-parse.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/** Fast Node/contract suites. No real Chrome, FFmpeg, Python, or npm pack. */
export const UNIT_SUITES = [
  'scripts/test-core.mjs',
  'scripts/test-nl2spec.mjs',
  'scripts/test-nl2spec-gold.mjs',
  'scripts/test-script.mjs',
  'scripts/test-reflow.mjs',
  'scripts/test-ref-core.mjs',
  'scripts/test-spec-security.mjs',
  'scripts/test-summary-parse.mjs',
  'scripts/test-generative.mjs',
  'scripts/test-effects.mjs',
  'scripts/test-domains.mjs',
  'scripts/test-hardening.mjs',
  'scripts/test-strict-flags.mjs',
  'scripts/test-errors-registry.mjs',
  'scripts/test-segment-edit.mjs',
  'scripts/test-mcp-server.mjs',
  'scripts/test-mcp-http.mjs',
  'scripts/test-browser-session.mjs',
  'scripts/test-browser-locator.mjs',
  'scripts/test-browser-assertion.mjs',
  'scripts/test-browser-observability.mjs',
  'scripts/test-browser-profile-cache.mjs',
  'scripts/test-browser-secrets.mjs',
  'scripts/test-browser-interactions.mjs',
  'scripts/test-browser-executable.mjs',
  'scripts/test-browser-bot.mjs',
  'scripts/test-mcp-browser.mjs',
  'scripts/test-mcp-sdk.mjs',
  'scripts/test-bot-api.mjs',
  'scripts/test-browser-ui.mjs',
  'scripts/test-http-guard.mjs',
  'scripts/test-render-ssrf.mjs',
  'scripts/test-ref-compare.mjs',
  'scripts/test-film-export.mjs',
  'scripts/test-score-core.mjs',
  'scripts/test-quality-gates.mjs',
  'scripts/test-preflight.mjs',
  'scripts/test-docker.mjs',
  'scripts/test-verify-page.mjs',
  'scripts/test-workspace-shell.mjs',
  'scripts/test-zcode-plugin.mjs',
  'scripts/test-bench-build.mjs',
  'scripts/test-package.mjs',
  'scripts/test-build-fonts.mjs',
  'scripts/test-known-red.mjs',
  'scripts/test-ssrf-ipv6.mjs',
  'scripts/test-flash-words.mjs',
  'scripts/test-blur-cli.mjs',
  'scripts/test-theme-polarity.mjs',
  'scripts/test-version-sync.mjs',
  'scripts/test-copy-fix.mjs',
  'scripts/test-workflows.mjs',
  'scripts/test-project-session.mjs',
  'scripts/test-project-state.mjs',
  'scripts/test-studio-build-center.mjs',
  'scripts/test-studio-assets.mjs',
  'server/test-studio-assets.mjs',
  'server/test-review-comments.mjs',
  'server/test-final-critical.mjs',
  'scripts/test-audible-preview.mjs',
  'scripts/test-beat-analysis.mjs',
  'scripts/test-timeline-beats.mjs',
  'scripts/test-timeline-edit.mjs',
  'scripts/test-motion-premium.mjs',
  'scripts/test-per-segment-compiler.mjs',
  'scripts/test-per-segment-manifest.mjs',
  'scripts/test-filters.mjs',
  'scripts/test-providers.mjs',
  'scripts/test-workflow.mjs',
  'ingest/test-edl.mjs',
  'scripts/test-test-all.mjs',
  'scripts/test-ref-video-harness.mjs',
  'scripts/test-blocks.mjs',
  'scripts/test-theme-tokens.mjs',
  'scripts/test-batch.mjs',
  'scripts/test-import-otio.mjs',
  'scripts/test-version-diff.mjs',
  'scripts/test-mcp-v7.mjs',
  // v7: override layer / new CLI surface / Studio BYO-LLM agent / Skills 2.0 / adoption surface
  'scripts/test-overrides.mjs',
  'scripts/test-v7-cli.mjs',
  'scripts/test-studio-agent.mjs',
  'scripts/test-skills.mjs',
  'scripts/test-v7-adopt.mjs',
  'scripts/test-cases.mjs',
];

/** Real external-tool suites: FFmpeg/FFprobe, Python, pack, or long CLI chains. */
export const INTEGRATION_SUITES = [
  'scripts/test-assets.mjs',
  'scripts/test-from-reference.mjs',
  'scripts/test-variants.mjs',
  'scripts/test-brand.mjs',
  'scripts/test-style-pages.mjs',
  'scripts/test-accent-route.mjs',
  'scripts/test-versioning.mjs',
  'scripts/test-transitions.mjs',
  'scripts/test-zip-lib.mjs',
  'scripts/test-caption.mjs',
  'scripts/test-motion-blur.mjs',
  'scripts/test-qa-forward.mjs',
  'scripts/test-cli-quality.mjs',
  'scripts/test-compile-timings.mjs',
  'scripts/test-release-evidence.mjs',
  'scripts/test-theme-audit.mjs',
  'scripts/test-gc.mjs',
  'scripts/test-seam.mjs',
  'scripts/test-motionmd.mjs',
  'scripts/test-demo-spec.mjs',
  'scripts/test-ui.mjs',
  'scripts/test-motion-profile.mjs',
  'scripts/test-compiler-contract.mjs',
  'scripts/test-ref-video.mjs',
  'scripts/test-spec-edit.mjs',
  'scripts/test-trust-fixes.mjs',
  'scripts/test-taste.mjs',
  'scripts/test-attest.mjs',
  'scripts/test-catalog.mjs',
  'scripts/test-doc-numbers.mjs',
  'scripts/test-bypass-security.mjs',
  'scripts/test-video-assets.mjs',
  'scripts/test-cache-identity.mjs',
  'scripts/test-audio-premium.mjs',
  'scripts/test-voice-captions.mjs',
  'scripts/test-qa-metrics.mjs',
];

/** Real Chrome/render suites; part of the integration layer. */
export const BROWSER_SUITES = [
  'scripts/test-inspect.mjs',
  'scripts/test-browser-real.mjs',
  'scripts/test-wizard-ref.mjs',
  'scripts/test-reflow-pages.mjs',
  'scripts/still-cyber-pixel.mjs',
  'scripts/test-recipes.mjs',
  'scripts/test-style-pages-render.mjs',
  'scripts/test-readability.mjs',
  'scripts/test-scale-adapt.mjs',
  'scripts/test-effects-render.mjs',
  'scripts/test-image.mjs',
  'server/test-api.mjs',
  'scripts/test-brand-visual.mjs',
  'scripts/test-type-tokens.mjs',
  'scripts/test-ui-design-system.mjs',
  'scripts/test-weak-recipes.mjs',
  'scripts/test-renderer-recovery.mjs',
  'scripts/test-golden.mjs',
  'scripts/test-frames.mjs',
  'scripts/test-concat-cache.mjs',
  'scripts/test-render-perf.mjs --quick --suite-timeout 900000',
];

export const LAYER_TIMEOUTS = Object.freeze({ unit: 300000, integration: 900000 });

export const SUITE_LAYERS = new Map([
  ...UNIT_SUITES.map((suite) => [suite, 'unit']),
  ...INTEGRATION_SUITES.map((suite) => [suite, 'integration']),
  ...BROWSER_SUITES.map((suite) => [suite, 'integration']),
]);

const DISCOVERY_EXTRAS = new Set(['scripts/still-cyber-pixel.mjs']);

/** Discover every test-*.mjs plus explicitly classified non-test helpers. */
export function discoverSuites() {
  const found = [];
  for (const dir of ['scripts', 'server', 'ingest']) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const name of fs.readdirSync(abs)) {
      const rel = `${dir}/${name}`;
      if (rel === 'scripts/test-all.mjs') continue;
      if (/^test-.*\.(?:mjs|cjs|js)$/.test(name) || DISCOVERY_EXTRAS.has(rel)) found.push(rel);
    }
  }
  return found.sort();
}

/** Return manifest problems; an empty array means every discovered suite is classified. */
export function validateSuiteManifest({ registered = [...UNIT_SUITES, ...INTEGRATION_SUITES, ...BROWSER_SUITES], discovered = discoverSuites() } = {}) {
  const issues = [];
  const registeredPaths = registered.map((suite) => splitSuite(suite).suitePath);
  const registeredSet = new Set(registeredPaths);
  const discoveredSet = new Set(discovered);
  for (const suite of discovered) if (!registeredSet.has(suite)) issues.push(`unregistered suite: ${suite}`);
  for (const suite of registeredPaths) if (!discoveredSet.has(suite)) issues.push(`registered suite does not exist: ${suite}`);
  for (const suite of registeredPaths) {
    const count = registeredPaths.filter((candidate) => candidate === suite).length;
    if (count > 1) issues.push(`duplicate suite registration: ${suite}`);
  }
  return issues;
}

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) { a._.push(k); continue; }
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) a[k.slice(2)] = true;
    else { a[k.slice(2)] = next; i++; }
  }
  return a;
}

export function selectSuites({ layer, only = null, browser = false } = {}) {
  const selectedLayer = layer === undefined ? (browser ? 'unit' : 'all') : layer;
  if (!['unit', 'integration', 'all'].includes(selectedLayer)) throw new Error(`invalid --layer ${selectedLayer}`);
  const integration = [...INTEGRATION_SUITES, ...BROWSER_SUITES];
  let suites = selectedLayer === 'unit' ? [...UNIT_SUITES]
    : selectedLayer === 'integration' ? integration
      : [...UNIT_SUITES, ...integration];
  if (browser) {
    const seen = new Set(suites);
    suites = [...suites, ...BROWSER_SUITES.filter((suite) => !seen.has(suite))];
  }
  if (!only) return suites;
  const needles = String(only).split(',').map((s) => s.trim()).filter(Boolean);
  return suites.filter((suite) => needles.some((needle) => suite.includes(needle)));
}

function splitSuite(spec) {
  const [suitePath, ...args] = String(spec).split(/\s+/).filter(Boolean);
  return { suitePath, args };
}

export function effectiveTimeout(suite, { userTimeout = 0 } = {}) {
  if (Number(userTimeout) > 0) return Number(userTimeout);
  const layer = SUITE_LAYERS.get(suite) || 'unit';
  let timeout = LAYER_TIMEOUTS[layer];
  const { args } = splitSuite(suite);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--suite-timeout') {
      const value = Number(args[++i]);
      if (Number.isFinite(value) && value > 0) timeout = value;
    }
  }
  return timeout;
}

export function buildReport(rows, { startedAt, generatedAt, gitHead, browser = false }) {
  const totals = rows.reduce((acc, row) => {
    if (Number.isFinite(row.passed)) acc.knownPassed += Number(row.passed);
    else acc.unknownPassed++;
    acc.failed += Number(row.failed) || 0;
    acc.skipped += Number(row.skipped) || 0;
    acc.knownRed += Number(row.knownRed) || 0;
    acc.failedUnparsed += row.failedUnparsed ? 1 : 0;
    return acc;
  }, { knownPassed: 0, unknownPassed: 0, failed: 0, skipped: 0, knownRed: 0, failedUnparsed: 0 });
  return {
    ok: rows.every((row) => row.ok),
    generatedBy: 'scripts/test-all.mjs',
    generatedAt,
    gitHead: gitHead || null,
    durationMs: Date.now() - startedAt,
    browser: !!browser,
    suites: rows.length,
    passed: totals.unknownPassed ? null : totals.knownPassed,
    knownPassed: totals.knownPassed,
    unknownPassed: totals.unknownPassed,
    countsComplete: totals.unknownPassed === 0,
    failed: totals.failed,
    skipped: totals.skipped,
    knownRed: totals.knownRed,
    failedUnparsed: totals.failedUnparsed,
    results: rows.map((row) => ({ ...row })),
  };
}

function runSuite(spec) {
  const { suitePath, args: rawArgs } = splitSuite(spec);
  const args = [];
  for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === '--suite-timeout') { i++; continue; }
    args.push(rawArgs[i]);
  }
  const file = path.join(ROOT, suitePath);
  const layer = SUITE_LAYERS.get(spec) || 'unit';
  if (!fs.existsSync(file)) {
    return {
      suite: spec, layer, ok: false, exit: null, signal: null, passed: null, failed: 1, skipped: 0,
      failedUnparsed: true, knownRed: 0, total: null, durationMs: 0,
      summary: 'missing suite file', detail: 'missing suite file',
    };
  }

  const started = Date.now();
  const r = spawnSync(process.execPath, [file, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: effectiveTimeout(spec),
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: process.env,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const parsed = parseSummary(out);
  const tally = tallySuite({ exit: r.status, parsed });
  const knownRed = (out.match(/^KNOWN_RED\s+/gm) || []).length;
  const error = r.error ? { code: r.error.code || null, message: String(r.error.message || r.error) } : null;
  const summaryLine = out.trim().split(/\r?\n/).filter((line) => /passed|failed|RESULT|tests?/i.test(line)).slice(-2).join(' | ');
  const fallback = r.status === 0
    ? (tally.ok ? 'ok' : `self-reported ${tally.failed} failed`)
    : `exit ${r.status}${r.signal ? ` signal ${r.signal}` : ''}${error ? ` ${error.code}: ${error.message}` : ''}`;
  return {
    suite: spec,
    layer,
    ok: tally.ok,
    exit: r.status,
    signal: r.signal || null,
    passed: parsed ? parsed.passed : null,
    failed: tally.failed,
    skipped: tally.skipped,
    ...(tally.failedUnparsed ? { failedUnparsed: true } : {}),
    ...(tally.zeroTests ? { zeroTests: true } : {}),
    ...(tally.allSkipped ? { allSkipped: true } : {}),
    knownRed,
    total: parsed ? parsed.total : null,
    durationMs: Date.now() - started,
    summary: summaryLine || fallback,
    ...(error ? { error } : {}),
    ...(!tally.ok ? { detail: out.slice(-4000) || error?.message || fallback } : {}),
  };
}

const args = parseArgs(process.argv.slice(2));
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
  if (args.help) {
    console.log(`Usage: node scripts/test-all.mjs [options]
  --layer <unit|integration|all>  unit, integration, or both (default: both)
  --json                     machine-readable one-line report
  --tap                      TAP version 14 output
  --list                     print selected suites and budgets without running
  --only <a,b>               run only suites whose path contains one of the substrings
  --timeout <ms>             per-suite timeout override
  --browser                  legacy mode: unit suites plus BROWSER_SUITES only`);
    process.exit(0);
  }
  if (args.layer !== undefined && !['unit', 'integration', 'all'].includes(args.layer)) {
    console.error(`[test-all] invalid --layer ${args.layer}; expected unit, integration, or all`);
    process.exit(2);
  }
  const manifestIssues = validateSuiteManifest();
  if (manifestIssues.length) {
    console.error(`[test-all] suite manifest is incomplete:\n- ${manifestIssues.join('\n- ')}`);
    process.exit(2);
  }
  const layer = args.layer === undefined ? (args.browser ? 'unit' : 'all') : args.layer;
  const selected = selectSuites({ layer, only: typeof args.only === 'string' ? args.only : null, browser: !!args.browser });
  if (!selected.length) {
    console.error(`[test-all] no suites matched --only ${args.only}`);
    process.exit(2);
  }
  const mode = args.json ? 'json' : args.tap ? 'tap' : 'text';
  if (args.list) {
    const listing = selected.map((suite) => ({ suite, layer: SUITE_LAYERS.get(suite), timeoutMs: effectiveTimeout(suite, { userTimeout: args.timeout }) }));
    if (mode === 'json') console.log(JSON.stringify(listing));
    else for (const row of listing) console.log(`${row.layer.padEnd(11)} ${String(row.timeoutMs).padStart(7)}ms  ${row.suite}`);
    process.exit(0);
  }

  const rows = [];
  const startedAll = Date.now();
  for (const spec of selected) {
    if (mode === 'text') console.log(`\n=== ${spec} ===`);
    const row = runSuite(spec);
    rows.push(row);
    if (mode === 'text' && row.detail) process.stdout.write(`${row.detail.endsWith('\n') ? row.detail : `${row.detail}\n`}`);
  }
  const gitHead = (() => {
    try { return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', windowsHide: true }).stdout.trim(); }
    catch { return null; }
  })();
  const report = buildReport(rows, {
    startedAt: startedAll,
    generatedAt: new Date().toISOString(),
    gitHead,
    browser: selected.some((suite) => BROWSER_SUITES.includes(suite)),
  });

  if (mode === 'json') {
    process.stdout.write(JSON.stringify(report) + '\n');
  } else if (mode === 'tap') {
    console.log('TAP version 14');
    console.log(`1..${rows.length}`);
    rows.forEach((row, i) => {
      const counts = row.passed === null ? ` passed=unknown failed=${row.failed} skipped=${row.skipped} known-red=${row.knownRed}` : ` passed=${row.passed} failed=${row.failed} skipped=${row.skipped} known-red=${row.knownRed}`;
      console.log(`${row.ok ? 'ok' : 'not ok'} ${i + 1} - ${row.suite.replace(/#/g, '')}${counts} # exit=${row.exit}`);
      if (!row.ok) console.log(`  ---\n  suite: ${row.suite}\n  exit: ${row.exit}\n  signal: ${row.signal}\n  summary: ${row.summary.replace(/\r?\n/g, ' ')}\n  ...`);
    });
  } else {
    console.log('\n── summary ───────────────────────────────────────────────');
    for (const row of rows) {
      const counts = row.passed === null ? ' unknown passed' : ` ${row.passed}/${row.total ?? row.passed} passed`;
      const skipped = row.skipped ? ` · ${row.skipped} skipped` : '';
      const kr = row.knownRed ? ` · ${row.knownRed} known-red` : '';
      console.log(`${row.ok ? '✓' : '✗'} ${row.suite.padEnd(42)}${counts}${skipped}${kr}  (${(row.durationMs / 1000).toFixed(1)}s)`);
    }
    const passedText = report.passed === null
      ? `${report.knownPassed} known-passed · ${report.unknownPassed} unknown`
      : `${report.passed} passed`;
    console.log(`\n${report.ok ? 'PASS' : 'FAIL'} · ${report.suites} suites · ${passedText} · ${report.failed} failed · ${report.skipped} skipped · ${report.failedUnparsed} failed-unparsed · ${report.knownRed} known-red · ${(report.durationMs / 1000).toFixed(1)}s`);
  }
  // v4.19 CI 实测：process.exit() 会截断管道 stdout（artifact 恰好 65536B 即证据）——
  // --json 报告被吃掉后半截，40+ 失败套件清单读不出来。改 exitCode 让事件循环自然冲刷。
  process.exitCode = report.ok ? 0 : 1;
}

export { parseSummary, tallySuite };
