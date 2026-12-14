/** Exact, expiring known-red registry. Unknown failures never match. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_KNOWN_RED = path.join(ROOT, 'fixtures', 'known-red.json');

function todayString(date = new Date()) {
  if (typeof date === 'string') return date.slice(0, 10);
  return date.toISOString().slice(0, 10);
}

export function isKnownRedExpired(entry, today = todayString()) {
  return todayString(today) > String(entry.expires);
}

export function loadKnownRed({ file = DEFAULT_KNOWN_RED, today = todayString() } = {}) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (doc.version !== 1 || !Array.isArray(doc.entries)) throw new Error(`invalid known-red registry: ${file}`);
  const ids = new Set();
  for (const entry of doc.entries) {
    if (!entry.id || ids.has(entry.id)) throw new Error(`duplicate or missing known-red id: ${entry.id}`);
    ids.add(entry.id);
    if (!entry.suite || !Array.isArray(entry.assertions) || !entry.assertions.length) {
      throw new Error(`known-red ${entry.id} needs suite and assertions`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(entry.expires))) {
      throw new Error(`known-red ${entry.id} has invalid expires: ${entry.expires}`);
    }
    if (!entry.owner || !entry.reason || !entry.evidence || !entry.exitCondition) {
      throw new Error(`known-red ${entry.id} is missing owner/reason/evidence/exitCondition`);
    }
    if (!Array.isArray(entry.allowedDriftDigests)) {
      throw new Error(`known-red ${entry.id} needs allowedDriftDigests (empty = inactive)`);
    }
  }
  return Object.freeze({ ...doc, today: todayString(today), entries: Object.freeze(doc.entries.map((e) => Object.freeze(e))) });
}

export function matchKnownRed(registry, { suite, assertion, detail = '', today = registry.today }) {
  for (const entry of registry.entries) {
    if (entry.suite !== suite || !entry.assertions.includes(assertion)) continue;
    // No observed digest means no waiver. This prevents a real layout/pixel
    // regression from being hidden until the exact CI drift is recorded.
    if (!entry.allowedDriftDigests.length) return null;
    if (!entry.allowedDriftDigests.some((digest) => String(detail).includes(digest))) return null;
    return { entry, expired: isKnownRedExpired(entry, today) };
  }
  return null;
}
