# Container render image

`docker/Dockerfile` builds a reproducible CVS render environment with the same locked `@fontsource` font bytes as the host path. It does **not** substitute system CJK fonts.

## Build

```bash
docker build -f docker/Dockerfile -t cvs:4.19.0 .
```

For immutable deployment, pin the base image by digest:

```bash
docker build \
  --build-arg NODE_IMAGE=node:22-bookworm-slim@sha256:<digest> \
  -f docker/Dockerfile -t cvs:4.19.0 .
```

Record the resulting image digest next to the attestation. The image contains Node 22, Chromium, FFmpeg, Python/numpy/scipy and the locked font set.

## Run

```bash
mkdir -p out
docker run --rm \
  -v "$PWD/out:/app/out" \
  cvs:4.19.0 \
  node bin/cvs.mjs build fixtures/mini-41s/spec.json --root . --no-audio
```

The container runs as the official Node image's existing non-root `node` user (UID/GID 1000). On Linux, if the mounted directory is owned by another UID, grant write access explicitly:

```bash
sudo chown -R 1000:1000 out
```

## Determinism boundary

- Same image digest + same spec + same mounted asset bytes → the toolchain and font stack are fixed.
- `cvs attest` still reports container/frame/toolchain/plan layers separately; a different image digest is visible rather than hidden.
- The image build self-check uses `doctor --preflight-only`; it validates resources without launching Chromium during the build.

## Static regression

```bash
node scripts/test-docker.mjs
```

The static test guards `.dockerignore`, same-font-stack, non-root execution and the lightweight self-check. A real `docker build` remains a release gate on an idle machine.
