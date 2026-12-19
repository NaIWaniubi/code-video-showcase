# CVS — 5-Minute Quickstart (English)

## 1. Install

```bash
git clone https://github.com/NaIWaniubi/cvs-verifiable-video.git
cd cvs-verifiable-video
npm ci
node bin/cvs.mjs setup          # lightweight environment check + copyable fixes
node bin/cvs.mjs setup --yes    # safe auto-fixes: npm ci if missing, build fonts
```

You need: Node.js 22+, Chrome or Edge, FFmpeg + ffprobe, Python 3.10+ with numpy/scipy.
For full probe: `node bin/cvs.mjs doctor`. For disk/memory only: `node bin/cvs.mjs doctor --preflight-only`.

## 2. Make your first video

```bash
node bin/cvs.mjs make "15s cyberpunk product launch, vertical" --out project.spec.json
node bin/cvs.mjs lint project.spec.json --root .
node bin/cvs.mjs build project.spec.json --root . --strict
node bin/cvs.mjs proof --spec project.spec.json
```

- `make` is deterministic (rule engine, no model): same brief + flags → byte-identical spec.
- Start from a curated case: `cvs make --list-cases` → `cvs make --from-case promo`.
- Unrecognized dimensions are recorded in `meta.notes` / `meta.defaults` instead of being silently invented.
- `--build` combines the last two steps and auto-generates `proof.html`.

## 3. Change something without losing manual edits

```bash
node bin/cvs.mjs override set "rounds[id=r01].style.copy.title" "Your new title"
node bin/cvs.mjs override list
node bin/cvs.mjs build project.spec.json --root . --strict   # auto-reads sibling overrides.json
```

`overrides.json` lives next to the spec. Agent/script rewrites of the spec do not touch it.
Use `--no-overrides` to ignore it, `--overrides <file>` to point elsewhere.

## 4. Verify and share

```bash
node bin/cvs.mjs attest out/master.mp4 --out out/master.attestation.json
node bin/cvs.mjs attest out/master.mp4 --verify out/master.attestation.json
node bin/cvs.mjs bench repro project.spec.json --runs 3
node bin/cvs.mjs share project.spec.json --out review-bundle/
```

`out/proof.html` and `review-bundle/index.html` are self-contained (no external requests). Drop the video into the proof page to re-hash it in the browser.

## 5. Studio + AI assistant

```bash
node bin/cvs.mjs ui        # http://127.0.0.1:5180/app/
```

Enable the optional BYO-LLM assistant (off by default, zero network until configured):

```bash
export CVS_LLM_BASE_URL=https://api.example.com/v1
export CVS_LLM_MODEL=<model-id>
export CVS_LLM_API_KEY=<key>      # omit for provider=ollama
node bin/cvs.mjs ui
```

Live checks: `npm run test:agent:live` (real model API) and `npm run test:agent:live:ui` (real Chrome + real model); both SKIP automatically when `CVS_LLM_*` is not set.

The assistant only emits typed spec ops (`set`/`merge`/`delete` on whitelisted spec roots). You see a before→after diff, then apply/discard; applying goes through autosave + undo stack.
