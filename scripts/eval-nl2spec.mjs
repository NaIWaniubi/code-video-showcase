#!/usr/bin/env node
/**
 * eval-nl2spec.mjs — semantic gold-set evaluation for deterministic nl2spec.
 *
 * Reports three independent rates:
 *   validRate         — normalize + validateSpec produced no error
 *   determinismRate   — identical input produced identical JSON bytes twice
 *   semanticPassRate  — every declared expectation matched
 *
 * A case passes only when all three are true. This prevents "it parsed" from
 * being reported as "it understood".
 *
 * Usage:
 *   node scripts/eval-nl2spec.mjs
 *   node scripts/eval-nl2spec.mjs --json
 *   node scripts/eval-nl2spec.mjs --out out/nl2spec-eval.json
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { nl2spec } from './nl2spec.mjs';
import { normalizeSpec, validateSpec } from '../templates/spec.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const GOLD = path.join(ROOT, 'fixtures', 'nl2spec-gold.json');

function parseArgs(argv) {
  const out = { json: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') out.json = true;
    else if (argv[i] === '--out') out.out = argv[++i] || null;
    else if (argv[i] === '--help') {
      console.log('Usage: node scripts/eval-nl2spec.mjs [--json] [--out <file>]');
      process.exit(0);
    }
  }
  return out;
}

function actualFields(spec) {
  return {
    kind: spec?.meta?.kind,
    style: spec?.look?.style,
    theme: spec?.look?.theme,
    duration: spec?.format?.duration,
    aspect: spec?.format?.aspect,
    mood: spec?.audio?.mood,
    brand: spec?.meta?.brand,
    cta: spec?.meta?.cta,
    accent: typeof spec?.look?.accentOverride === 'string' ? spec.look.accentOverride : null,
    defaults: spec?.meta?.defaults || [],
    notes: spec?.meta?.notes || [],
  };
}

function checkExpectations(c, spec) {
  const errors = [];
  const actual = actualFields(spec);
  for (const [key, expected] of Object.entries(c.expect || {})) {
    if (key === 'allDefaults') {
      if (expected === true) {
        if (!Array.isArray(actual.defaults) || actual.defaults.length < 5) {
          errors.push(`allDefaults: expected >=5 default dimensions, got ${JSON.stringify(actual.defaults)}`);
        }
        if (!actual.notes.some((n) => String(n).startsWith('default:'))) {
          errors.push('allDefaults: missing default: note marker');
        }
      }
      continue;
    }
    if (actual[key] !== expected) {
      errors.push(`${key}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual[key])}`);
    }
  }
  return errors;
}

export function runGoldEval({ goldPath = GOLD } = {}) {
  const doc = JSON.parse(fs.readFileSync(goldPath, 'utf8'));
  const cases = Array.isArray(doc.cases) ? doc.cases : [];
  const results = [];
  for (const c of cases) {
    const row = { id: c.id, category: c.category || 'uncategorized', valid: false, deterministic: false, semantic: false, errors: [] };
    try {
      const once = nl2spec(c.text);
      const twice = nl2spec(c.text);
      row.deterministic = JSON.stringify(once) === JSON.stringify(twice);
      if (!row.deterministic) row.errors.push('determinism: identical input produced different bytes');

      const normalized = normalizeSpec(once);
      const issues = validateSpec(normalized);
      const validationErrors = issues.filter((i) => i.level === 'error');
      row.valid = validationErrors.length === 0;
      if (!row.valid) {
        row.errors.push(`valid: ${validationErrors.map((e) => `${e.code} ${e.path}: ${e.message}`).join(' | ')}`);
      }

      const semanticErrors = checkExpectations(c, normalized);
      row.semantic = semanticErrors.length === 0;
      row.errors.push(...semanticErrors);
      row.actual = actualFields(normalized);
    } catch (error) {
      row.errors.push(`exception: ${String(error?.stack || error?.message || error)}`);
    }
    row.pass = row.valid && row.deterministic && row.semantic;
    results.push(row);
  }

  const total = results.length;
  const passed = results.filter((r) => r.pass).length;
  const valid = results.filter((r) => r.valid).length;
  const deterministic = results.filter((r) => r.deterministic).length;
  const semantic = results.filter((r) => r.semantic).length;
  const rate = (n) => (total ? Number((n / total).toFixed(4)) : 0);
  const byCategory = {};
  for (const row of results) {
    const bucket = (byCategory[row.category] ||= { total: 0, passed: 0 });
    bucket.total++;
    if (row.pass) bucket.passed++;
  }
  return {
    goldVersion: doc.version || null,
    total,
    passed,
    failed: total - passed,
    validRate: rate(valid),
    determinismRate: rate(deterministic),
    semanticPassRate: rate(semantic),
    passRate: rate(passed),
    byCategory,
    failures: results.filter((r) => !r.pass),
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = runGoldEval();
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n');
  }
  if (args.json) {
    console.log(JSON.stringify(report));
  } else {
    console.log(`nl2spec gold: ${report.passed}/${report.total} pass`);
    console.log(`valid=${(report.validRate * 100).toFixed(1)}% determinism=${(report.determinismRate * 100).toFixed(1)}% semantic=${(report.semanticPassRate * 100).toFixed(1)}%`);
    for (const row of report.failures) {
      console.log(`FAIL ${row.id} [${row.category}] ${row.errors.join(' | ')}`);
    }
  }
  process.exitCode = report.failed ? 1 : 0;
}

if (process.argv[1] && path.basename(process.argv[1]).toLowerCase() === 'eval-nl2spec.mjs') main();
