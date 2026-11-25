/**
 * font-identity.mjs — one content identity for the actual font bytes on disk.
 *
 * fonts.css is only an index.  The old cache trusted fonts.lock.json without
 * ever reading the woff2 files, so replacing/removing a font at the same path
 * silently reused glyphs rendered from the previous bytes.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FONT_RE = /\.(woff2?|ttf|otf)$/i;
let memo = new Map();

export function clearFontIdentityCache() { memo = new Map(); }

function statSignature(fontDir, names) {
  const rows = [];
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(fontDir, name));
      rows.push(`${name}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
    } catch { rows.push(`${name}:missing`); }
  }
  return rows.join('|');
}

/**
 * Returns {ok, hash, count, totalBytes, expected, actual, missing, system}.
 * When system fonts are explicitly allowed and no bundle exists, the identity
 * is marked system:<platform>:<locale>; it is comparable but not byte-proof.
 */
export function fontSetIdentity(root, { allowSystemFonts = false } = {}) {
  const absRoot = path.resolve(root);
  const fontDir = path.join(absRoot, 'shared', 'fonts');
  const lockPath = path.join(absRoot, 'shared', 'fonts.lock.json');
  let lock = null;
  try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { /* missing/broken */ }
  const hasDir = fs.existsSync(fontDir);
  const names = Array.isArray(lock?.files)
    ? lock.files.map((f) => String(f.name || '')).filter((n) => n && FONT_RE.test(n)).sort()
    : (hasDir ? fs.readdirSync(fontDir).filter((n) => FONT_RE.test(n)).sort() : []);

  if (!lock || !names.length) {
    if (allowSystemFonts) {
      return {
        ok: true, system: true, count: 0, totalBytes: 0,
        hash: `system:${process.platform}:${process.arch}:${process.env.LANG || process.env.LC_ALL || ''}`,
      };
    }
    return { ok: false, system: false, count: 0, totalBytes: 0, hash: 'missing-font-lock', expected: null, actual: 0, missing: names.length };
  }

  const lockRaw = fs.readFileSync(lockPath);
  const sig = statSignature(fontDir, names);
  const key = `${absRoot}|${crypto.createHash('sha256').update(lockRaw).digest('hex')}|${sig}`;
  if (memo.has(key)) return memo.get(key);

  const rows = [];
  const missing = [];
  for (const name of names) {
    const file = path.join(fontDir, name);
    try {
      const buf = fs.readFileSync(file);
      rows.push({ name, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
    } catch { missing.push(name); }
  }
  const setSha256 = crypto.createHash('sha256')
    .update(rows.map((r) => `${r.name}\t${r.bytes}\t${r.sha256}`).join('\n'))
    .digest('hex');
  const totalBytes = rows.reduce((n, r) => n + r.bytes, 0);
  const expected = String(lock.setSha256 || '');
  const ok = !missing.length && rows.length === Number(lock.count || names.length) && (!expected || expected === setSha256);
  const result = {
    ok, system: false, count: rows.length, totalBytes,
    hash: ok ? setSha256 : `invalid:${setSha256}:missing=${missing.length}`,
    expected: expected || null, actual: setSha256, missing,
  };
  memo.set(key, result);
  return result;
}

/** Recompute and write the small lock file from the actual font bytes. */
export function writeFontLock(root) {
  const fontDir = path.join(path.resolve(root), 'shared', 'fonts');
  const files = fs.readdirSync(fontDir).filter((f) => FONT_RE.test(f)).sort();
  const rows = files.map((name) => {
    const buf = fs.readFileSync(path.join(fontDir, name));
    return { name, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  });
  const setSha256 = crypto.createHash('sha256')
    .update(rows.map((r) => `${r.name}\t${r.bytes}\t${r.sha256}`).join('\n'))
    .digest('hex');
  const lock = {
    schema: 'cvs.fonts.lock/v1',
    generatedBy: 'scripts/build-fonts.mjs',
    count: rows.length,
    totalBytes: rows.reduce((n, r) => n + r.bytes, 0),
    setSha256,
    files: rows.map(({ name, bytes }) => ({ name, bytes })),
  };
  fs.writeFileSync(path.join(path.resolve(root), 'shared', 'fonts.lock.json'), JSON.stringify(lock, null, 2) + '\n', 'utf8');
  clearFontIdentityCache();
  return lock;
}
