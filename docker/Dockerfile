# code-video-showcase — reproducible render image
#
# The image pins the runtime stack used by the renderer: Node major, Chromium,
# FFmpeg, Python/numpy/scipy and the locked @fontsource font bytes. For a truly
# immutable deployment, pin `NODE_IMAGE` to a digest and record the built image
# digest alongside the attestation.
#
#   docker build -f docker/Dockerfile -t cvs:4.18.1 .
#   docker run --rm -v "$PWD/out:/app/out" cvs:4.18.1 \
#     node bin/cvs.mjs build fixtures/mini-41s/spec.json --root . --no-audio
#
# The mounted output directory must be writable by UID/GID 1000 (the `cvs` user).
ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg \
      chromium \
      python3 \
      python3-numpy \
      python3-scipy \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV CHROME_EXE=/usr/bin/chromium
# Explicit container switch; never enabled on the host by default.
ENV CVS_NO_SANDBOX=1
ENV PYTHON=python3
ENV FFMPEG=ffmpeg
ENV FFPROBE=ffprobe
# Use the same locked @fontsource bytes as the host build, not system CJK fonts.
ENV CVS_ALLOW_SYSTEM_FONTS=0
ENV NODE_ENV=production

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN node scripts/build-fonts.mjs \
    && node scripts/doctor.mjs --preflight-only --json > /tmp/cvs-preflight.json \
    && node bin/cvs.mjs --version > /tmp/cvs-version.txt \
    && chromium --version > /tmp/cvs-chromium.txt \
    && ffmpeg -version > /tmp/cvs-ffmpeg.txt \
    && python3 --version > /tmp/cvs-python.txt \
    && mkdir -p /app/out \
    && chown -R node:node /app

USER node
CMD ["node", "bin/cvs.mjs", "--help"]
