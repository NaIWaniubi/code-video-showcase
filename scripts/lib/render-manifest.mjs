/** Pure merge for render-farm worker manifests. */
const SUCCESS = new Set(['done', 'cached', 'skipped']);

/**
 * Merge one batch worker's manifest into the farm manifest.
 * A worker's non-zero exit invalidates every segment it did not explicitly report
 * as successful in its own part manifest. Old farm entries must never mask a
 * failure from the current run.
 */
export function mergeWorkerManifest(existing, worker) {
  const merged = structuredClone(existing || { version: 1, segments: {} });
  merged.version = 1;
  merged.updated = worker.now || new Date().toISOString();
  merged.segments ||= {};

  const part = worker.manifest && typeof worker.manifest === 'object' ? worker.manifest : null;
  if (part) Object.assign(merged.segments, part.segments || {});

  if (worker.code !== 0) {
    for (const segment of worker.segments || []) {
      const current = part?.segments?.[segment.id];
      if (current && SUCCESS.has(current.status)) continue;
      merged.segments[segment.id] = {
        status: 'failed',
        ...(segment.hash ? { hash: segment.hash } : {}),
        ...(segment.out ? { out: segment.out } : {}),
        error: current?.error || `render-batch worker exited ${worker.code}`,
      };
    }
  }
  return merged;
}
