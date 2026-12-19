#!/usr/bin/env node
/**
 * create-cvs — scaffold a project.spec.json starter.
 *
 *   npx create-cvs my-video
 *   npx create-cvs my-video --brief "15s cyberpunk launch, vertical"
 *   npx create-cvs my-video --out ../somewhere
 *
 * Writes project.spec.json (+ README.md with next commands) into the target dir.
 * The spec references CVS's built-in templates (templates/...), so run builds with
 * `--root <cvs-repo>` when the project directory is outside the CVS checkout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(HERE, '..', 'template', 'project.spec.json');
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h') || (!args.length)) {
  console.log(`Usage: create-cvs <dir> [--brief "<text>"] [--out <dir>]
  --brief   starter text (stored in meta.notes; edit project.spec.json or re-run \`cvs make\` inside the CVS repo)
  --out     target directory (default: ./<dir>)`);
  process.exit(args.includes('--help') || args.includes('-h') ? 0 : 2);
}
let dir = null; let brief = null; let out = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--brief') { brief = args[++i] || ''; continue; }
  if (a === '--out') { out = args[++i] || null; continue; }
  if (!a.startsWith('--') && !dir) dir = a;
}
const target = path.resolve(out || dir || 'cvs-project');
if (fs.existsSync(path.join(target, 'project.spec.json'))) {
  console.error(`[error] [E_EXISTS] ${path.join(target, 'project.spec.json')} already exists`);
  process.exit(10);
}
fs.mkdirSync(target, { recursive: true });
const spec = JSON.parse(fs.readFileSync(TEMPLATE, 'utf8'));
if (brief) {
  spec.meta = spec.meta || {};
  spec.meta.notes = [...(spec.meta.notes || []), `brief: ${brief}`];
}
fs.writeFileSync(path.join(target, 'project.spec.json'), JSON.stringify(spec, null, 2) + '\n');
fs.writeFileSync(path.join(target, 'README.md'), `# ${path.basename(target)}

Starter project created by create-cvs.

\`\`\`bash
# inside the CVS repo checkout:
node bin/cvs.mjs lint project.spec.json --root .
node bin/cvs.mjs build project.spec.json --root . --strict
node bin/cvs.mjs proof --spec project.spec.json
\`\`\`

Or regenerate the spec from a one-liner inside the CVS repo:

\`\`\`bash
node bin/cvs.mjs make "${brief || '15s product launch'}" --out project.spec.json --force
\`\`\`
`);
console.log(`[create-cvs] ${target}/project.spec.json`);
console.log(`[create-cvs] next: cd "${target}" && node <cvs-repo>/bin/cvs.mjs lint project.spec.json --root <cvs-repo>`);
