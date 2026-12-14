/**
 * summary-parse.mjs — parse historical test summaries without losing failures
 * or skips.  Every parsed result has {total, passed, failed, skipped}.
 */

/** Extract the last self-consistent summary line.  Returns null when absent. */
export function parseSummary(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const patterns = [
    { re: /(?:Ran\s+)?(\d+)\s+tests?:\s*(\d+)\s+passed(?:,\s*(\d+)\s+failed)?(?:,\s*(\d+)\s+skipped)?/i, kind: 'total' },
    { re: /(\d+)\s+checks?:\s*(\d+)\s+passed(?:,\s*(\d+)\s+failed)?(?:,\s*(\d+)\s+skipped)?/i, kind: 'total' },
    { re: /(?:Ran\s+)?(\d+)\s+tests?\s*[·•]\s*(\d+)\s+passed\s*[·•]\s*(\d+)\s+failed(?:\s*[·•]\s*(\d+)\s+skipped)?/i, kind: 'total' },
    { re: /(\d+)\s+failed,\s*(\d+)\s+passed(?:,\s*(\d+)\s+skipped)?/i, kind: 'reversed' },
    { re: /(\d+)\s+passed(?:,\s*(\d+)\s+failed)?(?:,\s*(\d+)\s+skipped)?/i, kind: 'counts' },
    { re: /(\d+)\s+tests?\s+passed(?:,\s*(\d+)\s+skipped)?/i, kind: 'all' },
    { re: /^✓?\s*(\d+)\s*\/\s*(\d+)(?:\s+passed)?$/i, kind: 'fraction' },
    { re: /^(\d+)\s+checks?\s+passed(?:,\s*(\d+)\s+skipped)?$/i, kind: 'all' },
    { re: /^(\d+)\s+passed$/i, kind: 'all' },
    { re: /^(\d+)\s+skipped$/i, kind: 'skipped' },
  ];
  for (let i = lines.length - 1; i >= 0; i--) {
    for (const { re, kind } of patterns) {
      const m = lines[i].match(re);
      if (!m) continue;
      if (kind === 'total') {
        const declared = Number(m[1]);
        const passed = Number(m[2]);
        const failed = Number(m[3] || 0);
        const skipped = Number(m[4] || 0);
        const sum = passed + failed + skipped;
        return { total: sum === declared ? declared : sum, passed, failed, skipped };
      }
      if (kind === 'counts') {
        const passed = Number(m[1]);
        const failed = Number(m[2] || 0);
        const skipped = Number(m[3] || 0);
        return { total: passed + failed + skipped, passed, failed, skipped };
      }
      if (kind === 'reversed') {
        const failed = Number(m[1]);
        const passed = Number(m[2]);
        const skipped = Number(m[3] || 0);
        return { total: passed + failed + skipped, passed, failed, skipped };
      }
      if (kind === 'fraction') {
        const passed = Number(m[1]);
        const total = Number(m[2]);
        return { total, passed, failed: Math.max(0, total - passed), skipped: 0 };
      }
      if (kind === 'skipped') {
        const skipped = Number(m[1]);
        return { total: skipped, passed: 0, failed: 0, skipped };
      }
      const passed = Number(m[1]);
      const skipped = Number(m[2] || 0);
      return { total: passed + skipped, passed, failed: 0, skipped };
    }
  }
  return null;
}

/** Converge one suite's exit code and parsed counts into an honest verdict. */
export function tallySuite({ exit, parsed }) {
  const exitOk = exit === 0;
  const skipped = parsed ? Number(parsed.skipped) || 0 : 0;
  let failed = parsed ? Number(parsed.failed) || 0 : 0;
  let failedUnparsed = false;
  const flags = {};
  if (parsed && Number(parsed.total) === 0) {
    failed = Math.max(1, failed);
    failedUnparsed = true;
    flags.zeroTests = true;
  }
  if (!exitOk && failed < 1) {
    failed = 1;
    failedUnparsed = true;
  }
  if (exitOk && skipped > 0 && Number(parsed?.passed) === 0) {
    failed = Math.max(1, failed);
    flags.allSkipped = true;
  }
  return { ok: exitOk && failed === 0, failed, failedUnparsed, skipped, ...flags };
}
