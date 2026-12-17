#!/usr/bin/env node
/**
 * release-evidence.mjs — collect local release evidence without publishing.
 *
 *   node scripts/release-evidence.mjs --out out/release-evidence
 *   node scripts/release-evidence.mjs --tests out/test-all.json --image cvs:4.18.1 \
 *     --attestation assets/demos/showcase-360.attestation.json
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { outDir: 'out/release-evidence', tests: null, image: null, attestation: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--json') out.json = true;
    else if (['--out', '--tests', '--image', '--attestation'].includes(key)) out[key.slice(2)] = argv[++i] || null;
    else if (key === '--help' || key === '-h') {
      console.log('Usage: node scripts/release-evidence.mjs [--out <dir>] [--tests <test-all.json>] [--image <ref>] [--attestation <json>] [--json]');
      process.exit(0);
    }
  }
  return out;
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', timeout: 15000, windowsHide: true });
  return { ok: r.status === 0, text: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

function firstLine(text) { return String(text || '').split(/\r?\n/)[0] || ''; }

function readEvidenceFile(file) {
  if (!file) return null;
  const p = path.resolve(ROOT, file);
  const bytes = fs.readFileSync(p);
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); }
  catch (e) { throw new Error(`cannot parse evidence file ${p}: ${e.message}`); }
  return { doc, path: p, bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

function validateTestsReport(tests, currentHead) {
  if (!tests) return null;
  // 兼容两种报告形态：
  //  - 旧/合成报告：passed 为数字；
  //  - test-all --json 原生报告：部分套件用 node:test/自定义输出无法计数时 passed=null，
  //    改带 knownPassed（可计数断言数）+ unknownPassed（不可计数套件数）。
  const nativeCounts = Number.isFinite(tests.knownPassed) && Number.isFinite(tests.unknownPassed);
  const passed = Number.isFinite(tests.passed) ? tests.passed : (nativeCounts ? tests.knownPassed : undefined);
  if (typeof tests.ok !== 'boolean' || !Number.isFinite(tests.failed) || tests.failed < 0 || !Number.isFinite(passed) || passed < 0) {
    throw new Error('invalid test report: ok/passed/failed are missing or inconsistent');
  }
  if (tests.ok !== (tests.failed === 0)) throw new Error('invalid test report: ok and failed contradict each other');
  if (!Number.isFinite(tests.suites) || tests.suites < 1) throw new Error('invalid test report: suites missing');
  if (Array.isArray(tests.results) && tests.results.length !== tests.suites) {
    throw new Error(`invalid test report: suites=${tests.suites} but results.length=${tests.results.length}`);
  }
  if (!currentHead) throw new Error('cannot determine current git HEAD for test report binding');
  if (!tests.gitHead) throw new Error('test report has no gitHead; regenerate it with the current test-all');
  if (tests.gitHead !== currentHead) throw new Error(`stale test report: report HEAD ${tests.gitHead} != current HEAD ${currentHead}`);
  return {
    ...tests,
    passed,
    unknownSuites: nativeCounts ? tests.unknownPassed : null,
    total: tests.total != null ? tests.total : (Number.isFinite(tests.passed) ? passed + tests.failed : passed),
  };
}
export function collectReleaseEvidence(args = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const head = run('git', ['rev-parse', 'HEAD']);
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  const status = run('git', ['status', '--porcelain=v1']);
  const ffmpeg = run(process.env.FFMPEG || 'ffmpeg', ['-version']);
  const ffprobe = run(process.env.FFPROBE || 'ffprobe', ['-version']);
  const python = run(process.env.PYTHON || 'python', ['--version']);
  const chrome = run(process.env.CHROME_EXE || 'chrome', ['--version']);
  const testsFile = readEvidenceFile(args.tests);
  const attestationFile = readEvidenceFile(args.attestation);
  const tests = validateTestsReport(testsFile?.doc, head.ok ? head.text : null);
  const attestation = attestationFile?.doc || null;
  return {
    generatedAt: new Date().toISOString(),
    cvsVersion: pkg.version,
    git: {
      head: head.ok ? head.text : null,
      branch: branch.ok ? branch.text : null,
      dirty: status.ok ? status.text.length > 0 : null,
      statusLines: status.ok ? status.text ? status.text.split(/\r?\n/).length : 0 : null,
    },
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      ffmpeg: ffmpeg.ok ? firstLine(ffmpeg.text) : null,
      ffprobe: ffprobe.ok ? firstLine(ffprobe.text) : null,
      python: python.ok ? firstLine(python.text) : null,
      chrome: chrome.ok ? firstLine(chrome.text) : null,
    },
    image: args.image ? { ref: String(args.image), digest: process.env.CVS_IMAGE_DIGEST || null } : null,
    tests: tests ? {
      ok: tests.ok,
      total: tests.total ?? (Number.isFinite(tests.passed) && Number.isFinite(tests.failed) ? tests.passed + tests.failed : null),
      passed: tests.passed,
      failed: tests.failed,
      knownRed: tests.knownRed ?? null,
      unknownSuites: tests.unknownSuites ?? null,
      suites: tests.suites,
      generatedAt: tests.generatedAt || null,
      gitHead: tests.gitHead,
      headMatch: true,
      sourcePath: path.relative(ROOT, testsFile.path).split(path.sep).join('/'),
      sourceSha256: testsFile.sha256,
    } : null,
    attestation: attestation ? {
      digest: attestation.digest || null,
      containerSha256: attestation.layers?.container?.sha256 || null,
      frames: attestation.layers?.frames?.count ?? null,
      planSegments: Array.isArray(attestation.layers?.plan?.segments) ? attestation.layers.plan.segments.length : null,
      cvsVersion: attestation.meta?.cvsVersion || null,
      sourcePath: path.relative(ROOT, attestationFile.path).split(path.sep).join('/'),
      sourceSha256: attestationFile.sha256,
    } : null,
  };
}

function markdown(evidence) {
  const e = evidence;
  return `# Release evidence\n\n` +
    `- Generated: ${e.generatedAt}\n` +
    `- CVS: ${e.cvsVersion}\n` +
    `- Git: \`${e.git.head || 'unknown'}\` on \`${e.git.branch || 'unknown'}\` (dirty=${e.git.dirty}, statusLines=${e.git.statusLines})\n` +
    `- Runtime: Node ${e.runtime.node}, ${e.runtime.platform}/${e.runtime.arch}\n` +
    `- FFmpeg: ${e.runtime.ffmpeg || 'unavailable'}\n` +
    `- Chrome: ${e.runtime.chrome || 'unavailable'}\n` +
    `- Python: ${e.runtime.python || 'unavailable'}\n` +
    (e.image ? `- Image: \`${e.image.ref}\`${e.image.digest ? ` @ \`${e.image.digest}\`` : ''}\n` : '') +
    (e.tests ? `- Tests: ok=${e.tests.ok}, passed=${e.tests.passed}, failed=${e.tests.failed}, known-red=${e.tests.knownRed}${e.tests.unknownSuites != null ? `, unknown-suites=${e.tests.unknownSuites}` : ''}, suites=${e.tests.suites}, HEAD=${e.tests.gitHead}\n  Source: \`${e.tests.sourcePath}\` sha256=\`${e.tests.sourceSha256}\`\n` : '- Tests: not supplied\n') +
    (e.attestation ? `- Attestation: \`${e.attestation.digest || 'unknown'}\` (${e.attestation.frames} frames, ${e.attestation.planSegments} segments)\n  Source: \`${e.attestation.sourcePath}\` sha256=\`${e.attestation.sourceSha256}\`\n` : '- Attestation: not supplied\n') +
    `\n> This file records evidence; it does not publish or sign a release.\n`;
}

export function writeReleaseEvidence(evidence, outDir) {
  const dir = path.resolve(ROOT, outDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'release-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'RELEASE-EVIDENCE.md'), markdown(evidence));
  return dir;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const evidence = collectReleaseEvidence(args);
  const dir = writeReleaseEvidence(evidence, args.outDir);
  if (args.json) console.log(JSON.stringify(evidence));
  else console.log(`release evidence -> ${dir}`);
}

if (process.argv[1] && path.basename(process.argv[1]).toLowerCase() === 'release-evidence.mjs') main();
