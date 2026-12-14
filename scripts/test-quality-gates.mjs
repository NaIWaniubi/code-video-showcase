#!/usr/bin/env node
/** test-quality-gates.mjs — pure regressions for v4.17 quality semantics. */
import { qaPassValue, runTasteGate } from './lib/quality-gates.mjs';
import { mergeWorkerManifest } from './lib/render-manifest.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let fails = 0;
const ok = (name, cond, note = '') => {
  if (cond) console.log(`  ok  ${name}${note ? ` — ${note}` : ''}`);
  else { fails++; console.error(`  FAIL ${name}${note ? ` — ${note}` : ''}`); }
};

ok('qaPass is true only after executed pass', qaPassValue(true, true) === true);
ok('qaPass is false after executed failure', qaPassValue(true, false) === false);
ok('qaPass is null when QA was skipped', qaPassValue(false, true) === null);

{
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'compile.mjs'), 'utf8');
  ok('compile strict path is wired to taste', src.includes('runTasteGate({') && src.includes('if (strict) {'));
  ok('compile no-qa path records skipped status', src.includes("args['no-qa'] ? 'skipped' : 'running'"));
}

{
  let call = null;
  const code = runTasteGate({
    root: 'R', specPath: 'S', outDir: 'O', strict: true,
    spawnSync: (exe, args, opts) => { call = { exe, args, opts }; return { status: 0 }; },
  });
  ok('runTasteGate returns child status', code === 0);
  ok('runTasteGate targets the shared taste script', call?.args?.[0].endsWith('taste.mjs'));
  ok('runTasteGate forwards strict', call?.args?.includes('--strict') === true);
  ok('runTasteGate writes to the build QA directory', call?.args?.includes('O') === true);
}

{
  const old = { version: 1, segments: { a: { status: 'done', hash: 'old' }, b: { status: 'done' } } };
  const failed = mergeWorkerManifest(old, {
    segments: [{ id: 'a', hash: 'new', out: 'a.mp4' }], manifest: null, code: 1, now: 'T',
  });
  ok('current worker failure invalidates old done', failed.segments.a.status === 'failed');
  ok('failure carries current hash', failed.segments.a.hash === 'new');
  ok('unrelated old segment is preserved', failed.segments.b.status === 'done');
}

{
  const old = { version: 1, segments: { a: { status: 'done' }, b: { status: 'done' } } };
  const partial = mergeWorkerManifest(old, {
    segments: [{ id: 'a' }, { id: 'b' }],
    manifest: { segments: { a: { status: 'done', hash: 'current' } } },
    code: 1, now: 'T',
  });
  ok('current worker explicit success is preserved', partial.segments.a.status === 'done' && partial.segments.a.hash === 'current');
  ok('current worker missing result becomes failed', partial.segments.b.status === 'failed');
}

if (fails) { console.error(`[test-quality-gates] ${fails} FAIL`); process.exit(1); }
console.log('[test-quality-gates] all green');
