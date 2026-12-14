#!/usr/bin/env node
/**
 * preflight.mjs — point-in-time disk/memory safety gate for rendering.
 *
 * Pure evaluators are exported for tests and other callers. collectPreflight()
 * only reads filesystem/memory counters; it never creates, removes, or follows a
 * path for writing. The output path may not exist yet, so statfs is applied to
 * the nearest existing ancestor on the same volume.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GiB = 1024 ** 3;
const DEFAULT_THRESHOLDS = Object.freeze({
  diskMinBytes: 2 * GiB,
  diskMinPercent: 5,
  memoryMinBytes: GiB,
});

const DEFAULTS = DEFAULT_THRESHOLDS;

function invalid(label, value) {
  return new TypeError(`invalid ${label}: ${String(value)}`);
}

function nonNegativeNumber(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw invalid(label, value);
  return n;
}

/** Parse byte counts. GB/MB/TB are binary (1024-based), matching docs/OPERATIONS.md. */
export function parseByteSize(value, label = 'byte size') {
  if (typeof value === 'number') {
    const n = nonNegativeNumber(value, label);
    if (!Number.isSafeInteger(Math.ceil(n))) throw invalid(label, value);
    return Math.ceil(n);
  }
  if (typeof value !== 'string') throw invalid(label, value);
  const text = value.trim();
  if (!text) throw invalid(label, value);
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)?$/i.exec(text);
  if (!match) throw invalid(label, value);
  const amount = Number(match[1]);
  const unit = (match[2] || 'b').toLowerCase();
  const multipliers = {
    b: 1,
    kb: 1024, kib: 1024,
    mb: 1024 ** 2, mib: 1024 ** 2,
    gb: 1024 ** 3, gib: 1024 ** 3,
    tb: 1024 ** 4, tib: 1024 ** 4,
  };
  const bytes = Math.ceil(amount * multipliers[unit]);
  if (!Number.isSafeInteger(bytes)) throw invalid(label, value);
  return bytes;
}

function parsePercent(value, label) {
  const n = nonNegativeNumber(value, label);
  if (n > 100) throw new RangeError(`invalid ${label}: ${String(value)} (expected 0..100)`);
  return n;
}

/** Resolve CVS_PREFLIGHT_* overrides. Empty values behave as unset. */
export function resolveThresholds(env = process.env) {
  const read = (name, fallback) => {
    const value = env?.[name];
    return value === undefined || value === null || String(value).trim() === '' ? fallback : value;
  };
  return Object.freeze({
    diskMinBytes: parseByteSize(read('CVS_PREFLIGHT_DISK_MIN_BYTES', DEFAULTS.diskMinBytes), 'CVS_PREFLIGHT_DISK_MIN_BYTES'),
    diskMinPercent: parsePercent(read('CVS_PREFLIGHT_DISK_MIN_PERCENT', DEFAULTS.diskMinPercent), 'CVS_PREFLIGHT_DISK_MIN_PERCENT'),
    memoryMinBytes: parseByteSize(read('CVS_PREFLIGHT_MEM_MIN_BYTES', DEFAULTS.memoryMinBytes), 'CVS_PREFLIGHT_MEM_MIN_BYTES'),
  });
}

function normalizeThresholds(input) {
  if (!input) return resolveThresholds({});
  return Object.freeze({
    diskMinBytes: parseByteSize(input.diskMinBytes ?? DEFAULTS.diskMinBytes, 'diskMinBytes'),
    diskMinPercent: parsePercent(input.diskMinPercent ?? DEFAULTS.diskMinPercent, 'diskMinPercent'),
    memoryMinBytes: parseByteSize(input.memoryMinBytes ?? DEFAULTS.memoryMinBytes, 'memoryMinBytes'),
  });
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'unknown';
  let value = bytes;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function roundedPercent(freeBytes, totalBytes) {
  if (!Number.isFinite(freeBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  return Number((freeBytes / totalBytes * 100).toFixed(4));
}

/** Pure disk evaluator. The effective requirement is max(bytes, percent of total). */
export function evaluateDisk({ freeBytes, totalBytes, requiredBytes, requiredPercent, path: outputPath = null }) {
  const free = nonNegativeNumber(freeBytes, 'freeBytes');
  const total = nonNegativeNumber(totalBytes, 'totalBytes');
  const minBytes = parseByteSize(requiredBytes, 'requiredBytes');
  const minPercent = parsePercent(requiredPercent, 'requiredPercent');
  const effectiveRequired = Math.max(minBytes, Math.ceil(total * minPercent / 100));
  const freePercent = roundedPercent(free, total);
  const ok = free >= effectiveRequired;
  const message = ok
    ? `disk ok: ${formatBytes(free)} free of ${formatBytes(total)} (${freePercent.toFixed(1)}%); requires at least ${formatBytes(effectiveRequired)} (${minPercent}% or ${formatBytes(minBytes)})`
    : `disk insufficient: ${formatBytes(free)} free of ${formatBytes(total)} (${freePercent.toFixed(1)}%); requires at least ${formatBytes(effectiveRequired)} (${minPercent}% or ${formatBytes(minBytes)})`;
  return Object.freeze({
    kind: 'disk',
    path: outputPath,
    freeBytes: free,
    totalBytes: total,
    freePercent,
    requiredBytes: effectiveRequired,
    requiredPercent: minPercent,
    ok,
    message,
  });
}

/** Pure memory evaluator. */
export function evaluateMemory({ freeBytes, totalBytes, requiredBytes }) {
  const free = nonNegativeNumber(freeBytes, 'freeBytes');
  const total = nonNegativeNumber(totalBytes, 'totalBytes');
  const minBytes = parseByteSize(requiredBytes, 'requiredBytes');
  const freePercent = roundedPercent(free, total);
  const ok = free >= minBytes;
  const message = ok
    ? `memory ok: ${formatBytes(free)} available of ${formatBytes(total)} (${freePercent.toFixed(1)}%); requires at least ${formatBytes(minBytes)}`
    : `memory insufficient: ${formatBytes(free)} available of ${formatBytes(total)} (${freePercent.toFixed(1)}%); requires at least ${formatBytes(minBytes)}`;
  return Object.freeze({
    kind: 'memory',
    path: null,
    freeBytes: free,
    totalBytes: total,
    freePercent,
    requiredBytes: minBytes,
    requiredPercent: 0,
    ok,
    message,
  });
}

function failedCheck(kind, outputPath, message) {
  return Object.freeze({
    kind,
    path: kind === 'disk' ? outputPath : null,
    freeBytes: null,
    totalBytes: null,
    freePercent: null,
    requiredBytes: null,
    requiredPercent: kind === 'disk' ? null : 0,
    ok: false,
    message,
  });
}

function nearestExistingPath(outputPath) {
  let candidate = path.resolve(outputPath);
  while (!fs.existsSync(candidate)) {
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return candidate;
}

/**
 * Collect one point-in-time preflight result. Injection points keep tests light
 * and make platform behavior explicit. Errors become failed checks (fail closed).
 */
export function collectPreflight({
  outputPath,
  env = process.env,
  thresholds,
  statfs = fs.statfsSync,
  memory = { freemem: os.freemem, totalmem: os.totalmem },
} = {}) {
  if (typeof outputPath !== 'string' || outputPath.trim() === '') {
    throw new TypeError('invalid outputPath: expected a non-empty path string');
  }
  if (/[\x00-\x1f\x7f]/.test(outputPath)) {
    throw new TypeError('invalid outputPath: control characters are not allowed');
  }
  const resolvedOutputPath = path.resolve(outputPath);
  const limits = thresholds ? normalizeThresholds(thresholds) : resolveThresholds(env);
  const checks = [];
  let probePath = resolvedOutputPath;

  try {
    if (typeof statfs !== 'function') throw new TypeError('fs.statfs is unavailable');
    probePath = nearestExistingPath(resolvedOutputPath);
    const st = statfs(probePath);
    const bsize = Number(st?.bsize);
    const blocks = Number(st?.blocks);
    const bavail = Number(st?.bavail);
    if (![bsize, blocks, bavail].every((n) => Number.isFinite(n) && n >= 0) || bsize <= 0) {
      throw new TypeError('fs.statfs returned invalid counters');
    }
    checks.push(evaluateDisk({
      freeBytes: Math.floor(bavail * bsize),
      totalBytes: Math.floor(blocks * bsize),
      requiredBytes: limits.diskMinBytes,
      requiredPercent: limits.diskMinPercent,
      path: resolvedOutputPath,
    }));
  } catch (error) {
    checks.push(failedCheck('disk', resolvedOutputPath,
      `disk preflight unavailable for ${probePath}: ${error?.message || error}`));
  }

  try {
    if (typeof memory?.freemem !== 'function' || typeof memory?.totalmem !== 'function') {
      throw new TypeError('memory counters are unavailable');
    }
    checks.push(evaluateMemory({
      freeBytes: Number(memory.freemem()),
      totalBytes: Number(memory.totalmem()),
      requiredBytes: limits.memoryMinBytes,
    }));
  } catch (error) {
    checks.push(failedCheck('memory', null,
      `memory preflight unavailable: ${error?.message || error}`));
  }

  const ok = checks.every((check) => check.ok);
  const summary = ok
    ? `preflight ok: ${checks.length}/${checks.length} checks passed`
    : `preflight failed: ${checks.filter((check) => !check.ok).map((check) => check.kind).join(', ')}`;
  return Object.freeze({
    ok,
    checks: Object.freeze(checks),
    summary,
  });
}

/** Collect and merge preflight results for every output volume used by a build. */
export function collectPreflightMany(outputPaths, options = {}) {
  const paths = [...new Set(outputPaths.map((p) => path.resolve(p)))];
  const results = paths.map((outputPath) => collectPreflight({ ...options, outputPath }));
  const checks = results.flatMap((r) => r.checks);
  const ok = checks.every((check) => check.ok);
  const summary = ok
    ? `preflight ok: ${checks.length}/${checks.length} checks passed across ${paths.length} path(s)`
    : `preflight failed: ${checks.filter((check) => !check.ok).map((check) => check.kind).join(', ')}`;
  return Object.freeze({ ok, checks: Object.freeze(checks), summary });
}

/** Actionable compile/doctor text. Disk advice always names `cvs gc`. */
export function formatPreflightFailure(result) {
  const failed = (result?.checks || []).filter((check) => !check.ok);
  if (!failed.length) return result?.summary || 'preflight ok';
  const parts = [`${result.summary}; render not started.`];
  for (const check of failed) parts.push(`- ${check.message}`);
  if (failed.some((check) => check.kind === 'disk')) {
    parts.push('Free disk space: run `cvs gc --dry-run`, then `cvs gc --dir out --older-than 7` (or prune the build output cache), and close Chrome/FFmpeg or other processes holding large files.');
  }
  if (failed.some((check) => check.kind === 'memory')) {
    parts.push('Free memory: close Chrome/FFmpeg and other memory-heavy processes, reduce `--concurrency`, then retry.');
  }
  return parts.join(' ');
}

export { DEFAULT_THRESHOLDS, DEFAULTS as PREFLIGHT_DEFAULTS };
