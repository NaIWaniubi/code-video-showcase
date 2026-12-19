# CVS — Verifiable Video Compiler

**Write code. Render video. Prove it is reproducible — offline.**

CVS compiles `spec.json` into MP4: HTML/Canvas/SVG/Three.js frame-by-frame rendering, local synthesized soundtrack, FFmpeg encode + QA. It also ships a local Studio workspace, an open asset library, image/video providers, 12 filters, 27 styles, 17 themes, an Agent Skill + MCP interface, and a browser cockpit (named profiles, login state, history, Bot DSL).

> Distribution today: source install / Agent Skill / MCP. The npm package is not published yet.

## 5-minute quickstart

```bash
git clone https://github.com/NaIWaniubi/cvs-verifiable-video.git
cd cvs-verifiable-video
npm ci
node bin/cvs.mjs setup --yes        # check + safe fixes (deps / fonts); prints exact fixes for Chrome/FFmpeg/Python
node bin/cvs.mjs make "15s cyberpunk product launch, vertical" --out project.spec.json
node bin/cvs.mjs build project.spec.json --root . --strict
node bin/cvs.mjs proof --spec project.spec.json     # out/proof.html — one-page, self-contained, offline-verifiable
```

Requirements: Node 22+, Chrome/Edge, FFmpeg + ffprobe, Python 3.10+ (numpy/scipy). Fonts are generated locally from OFL `@fontsource` packages (`npm ci`); rendering never touches a CDN.

### What you get

```text
out/master.mp4               # native-aspect master
out/<platform>.mp4           # optional platform cut (douyin / bilibili / youtube / square / ...)
out/plan.json                # per-segment content hashes
out/delivery.json            # delivery manifest + sha256
out/master.srt / .vtt        # subtitles
out/qa/qa-video.json         # video QA
out/qa/qa-audio.json         # audio QA
out/proof.html               # one-page proof (QA + taste + score + attestation + offline hash check)
```

## New in v7

| Command | What it does |
|---|---|
| `cvs setup [--yes] [--json]` | One-command environment check with safe auto-fixes (`npm ci`, font build) and copyable fixes for system tools |
| `cvs make "<brief>" [--build] [--platform douyin] [--json]` | Brief → deterministic spec → plan summary; `--build` renders and generates `proof.html` |
| `cvs override set|list|remove|clear|validate|apply` | **User override layer** (`overrides.json`): manual edits survive agent/spec rewrites; merged at plan time with its own digest |
| `cvs proof [video\|spec] [--verify]` | One-page self-contained HTML proof; drop the video into the page to re-compute its SHA-256 offline |
| `cvs bench repro <spec> --runs N` | Reproducibility benchmark: N independent plan passes, sha256 identity, first-drift path, timings |
| `cvs share [spec] --out review-bundle/` | Static self-contained review bundle: player + time-coded comments (import/export JSON) + proof + sha256 manifest |
| `cvs blocks` / `cvs add` / `cvs theme import` / `cvs batch` / `cvs import otio` / `cvs diff` / `cvs qa-metrics` | 50-block registry + gallery, DTCG token import, CSV batch production, OTIO import, spec/plan diff report, pHash/flicker screening |
| Studio → **AI 助手** | BYO-LLM agent (OpenAI-compatible / Anthropic / Ollama): emits typed spec ops only, shows before→after diff, applies through the undo/autosave stack, never writes files directly |

Set an LLM provider to enable the Studio agent (default off, zero network):

```bash
CVS_LLM_BASE_URL=https://api.example.com/v1  CVS_LLM_MODEL=<model>  CVS_LLM_API_KEY=<key>  cvs ui
```

## Core concepts

| Concept | Meaning |
|---|---|
| `spec.json` | Single source of truth: kind, style, theme, duration, rounds, copy, audio, render options |
| `overrides.json` | Optional user override layer (set/merge/delete by dot path + `[id=xxx]` selectors) |
| `plan.json` | spec → segment plan; each segment carries a content hash (cache / incremental re-render identity) |
| segment cache | `<outDir>/.cache/<hash>.mp4` — only dirty segments re-render |
| `renderFrame(t)` | Pure function exposed by pages; the renderer drives time, pages never self-play |
| QA | video / audio / pixel-text / taste / score / determinism gates |
| attestation | 4 layers: container sha256, per-frame framemd5, toolchain fingerprint, segment hashes — verifiable offline |

Determinism rules: no CSS animations, page `requestAnimationFrame`, `Date.now()`, `performance.now()`, or `Math.random()`; randomness is seeded; WebGL uses SwiftShader; fonts load locally.

## Studio

```bash
node bin/cvs.mjs ui
# http://127.0.0.1:5180/app/
```

Panels: assets / image lab / grading / video lab / flow / **AI assistant**. Studio shares one `project.spec.json` per project with autosave, multi-project sessions, build center, frame review, and a verification page at `/app/verify/`.

## Agent Skills · MCP

- Root `SKILL.md` is the routing entry; `skills/<name>/SKILL.md` are installable sub-skills: `cvs-create`, `cvs-edit`, `cvs-review`, `cvs-attest`, `cvs-reverse`, `cvs-import`, `cvs-studio`, `cvs-deliver`.
- MCP: 23 default tools + 8 opt-in browser/bot tools (`CVS_ENABLE_BROWSER_TOOLS=1`), 4 resources, 3 prompts; Streamable HTTP via `node mcp/server.mjs --http --port 8765`.
- ZCode plugin: `/cvs-build`, `/cvs-review`, `/cvs-attest`, `/cvs-studio` with PreToolUse/PostToolUse/Stop hooks.

## Verify a video offline

```bash
node bin/cvs.mjs attest out/master.mp4 --out out/master.attestation.json
node bin/cvs.mjs attest out/master.mp4 --verify out/master.attestation.json
```

Four layers; same frames + different container → `pass-with-note`; any frame drift → `FAIL` with the first drifted frame. No account or network needed.

## More

- [Roadmap v7 (Chinese)](docs/ROADMAP-v7.md)
- [Quickstart (EN)](docs/en/QUICKSTART.md)
- [Full README (中文)](README.md)
- Determinism: docs/WHY-VERIFIABLE.md · Coverage: docs/COVERAGE.md · Errors: docs/ERRORS.md

## License

MIT. See [LICENSE](LICENSE).
