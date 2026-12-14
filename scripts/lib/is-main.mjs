import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Realpath-aware main-module check for Windows drive aliases and junctions. */
export function isMainModule(importMetaUrl) {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const current = path.resolve(fileURLToPath(importMetaUrl));
  try { return fs.realpathSync(entry) === fs.realpathSync(current); }
  catch { return entry === current; }
}
