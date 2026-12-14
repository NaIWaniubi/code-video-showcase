# Known-red register

`fixtures/known-red.json` is the single machine-readable register for assertions that are known to fail on supported CI renderers but cannot be removed without changing the product contract.

## Rules

- Matching is **exact** on suite path, assertion name and an observed drift digest. Partial names, other suites and unobserved digests never match.
- Every entry requires `owner`, `reason`, `evidence`, `exitCondition`, an ISO `expires` date and `allowedDriftDigests`.
- An empty `allowedDriftDigests` means the entry is inactive: the assertion remains a hard failure until the exact CI drift is recorded.
- An expired entry becomes a hard failure automatically.
- Unknown failures remain hard failures; there is no suite-level skip or `continue-on-error`.
- `KNOWN_RED` lines are counted separately in `test-all` JSON/TAP/text reports.

## Current entries

| ID | Suite | Assertion | Expires | Waiver |
|---|---|---|---|---|
| `G13-D7-BIGCARD` | `scripts/test-reflow-pages.mjs` | `16:9 big-card@0.5 像素摘要 === D7` | 2027-01-31 | inactive |
| `G13-D7-SEGMENT` | `scripts/test-reflow-pages.mjs` | `16:9 segment@1.2 像素摘要 === D7` | 2027-01-31 | inactive |
| `G13-D7-BIGCARD-CONTENT` | `scripts/test-reflow-pages.mjs` | `16:9 big-card(带内容) 像素摘要 === D7` | 2027-01-31 | inactive |
| `G13-IMG-COVER-DETERMINISM` | `scripts/test-image.mjs` | `同参两次逐字节相同（确定性）` | 2027-01-31 | inactive |

## Why these exist

The D7 frozen gray-pixel digests were produced on a specific Chrome/SwiftShader raster stack. GitHub's Ubuntu runner updates Chrome independently, and CJK glyph anti-aliasing can change at integer translation boundaries even when page logic and decoded frame semantics are unchanged. The 2026-12-04 nightly report (`47266491656`) showed exactly these three failures in `test-reflow-pages` (53/56), matching the documented G13 boundary.

## Exit path

Pin a renderer image digest and reproduce the frozen digest on Ubuntu and Windows, or replace the hash with a documented cross-renderer equivalence contract. Until an exact drift digest is observed and recorded, these assertions remain hard failures rather than being silently skipped. The local Windows run currently passes 56/56; the CI signature is still pending.

`test-image` carries the same family: the A/B determinism check compares two `cvs image` processes, and on 2026-12-15 the local triple-run produced 2 red / 1 green while the pixel diff of the failing pair showed **exactly two isolated pixels** at the CJK title edges (y=521/664, #ff2bd6-family glyph boundary). The PNG byte stream realigns massively behind a sub-pixel glyph rasterization phase difference. Same class as G13-D7; registered without a waiver so the alarm stays visible and no green is bought with a threshold.
