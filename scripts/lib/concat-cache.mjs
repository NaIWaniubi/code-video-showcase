import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCHEMA = 'cvs-concat-cache/v1';
const READ_BUFFER = 1024 * 1024;

/** Streaming SHA-256; segment/master files can be hundreds of MB. */
export function sha256File(file) {
  const fd = fs.openSync(file, 'r');
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(READ_BUFFER);
  try {
    while (true) {
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytes === 0) break;
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function relativePath(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

/**
 * Bind the concat result to every byte/option that can change it. Output paths
 * are deliberately included, so moving --master or changing --platform misses.
 */
export function buildConcatCacheKey({
  root,
  cliVersion,
  spec,
  plan,
  audioPath = null,
  platform = null,
  master,
  scriptPath,
  implementationPath,
  ffmpegVersion,
}) {
  const identity = {
    schema: SCHEMA,
    cliVersion: String(cliVersion || ''),
    spec,
    plan,
    audio: audioPath ? { path: relativePath(root, audioPath), sha256: sha256File(audioPath) } : null,
    segments: (plan.segments || []).map((segment) => {
      const file = path.resolve(root, segment.out);
      return { id: segment.id, path: relativePath(root, file), sha256: sha256File(file) };
    }),
    platform: platform || null,
    master: relativePath(root, master),
    scriptSha256: sha256File(scriptPath),
    implementationSha256: implementationPath ? sha256File(implementationPath) : null,
    ffmpegVersion: String(ffmpegVersion || ''),
  };
  return {
    schema: SCHEMA,
    key: crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    identity,
  };
}

/** A hit requires both the input key and every output hash to match. */
export function concatCacheMatches(cachePath, key, outputs) {
  try {
    const doc = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (doc.schema !== SCHEMA || doc.key !== key) return false;
    if (!Array.isArray(doc.outputs) || doc.outputs.length !== outputs.length) return false;
    const records = new Map(doc.outputs.map((entry) => [entry.path, entry.sha256]));
    for (const output of outputs) {
      const file = path.resolve(output);
      const expected = records.get(file);
      if (!expected || expected !== sha256File(file)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function writeConcatCache(cachePath, key, outputs) {
  const doc = {
    schema: SCHEMA,
    key,
    outputs: outputs.map((output) => ({ path: path.resolve(output), sha256: sha256File(output) })),
    createdAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const temporary = `${cachePath}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify(doc, null, 2) + '\n');
  fs.rmSync(cachePath, { force: true });
  fs.renameSync(temporary, cachePath);
}
