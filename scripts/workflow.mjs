#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { planWorkflow, validateWorkflow, topoSort, WORKFLOW_TEMPLATES } from '../lib/workflow/index.mjs';

const args = process.argv.slice(2);
const cmd = args[0];
const val = (key, fallback = null) => {
  const i = args.indexOf(`--${key}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

if (!cmd || cmd === '--help' || cmd === '-h') {
  console.log(`Usage: node scripts/workflow.mjs <plan|validate|templates> [options]

  plan --brief "<text>" [--duration 30] [--platform douyin|youtube|square]
       [--style cyber|minimal|guofeng|...] [--audience "<text>"] [--cta "<text>"]
       [--out workflow.json]
  validate <workflow.json>
  templates`);
  process.exit(0);
}

try {
  if (cmd === 'templates') {
    console.log(JSON.stringify(WORKFLOW_TEMPLATES.map(({ id, name, keywords, pace, shots }) => ({ id, name, keywords, pace, shots })), null, 2));
    process.exit(0);
  }
  if (cmd === 'plan') {
    const result = planWorkflow({
      brief: val('brief', ''),
      duration: Number(val('duration', 30)),
      platform: val('platform', 'douyin'),
      style: val('style'),
      audience: val('audience'),
      cta: val('cta'),
    });
    const out = val('out');
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
      console.log(JSON.stringify({ ok: true, out, template: result.template, shots: result.shots.length, specValid: true }, null, 2));
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
    process.exit(0);
  }
  if (cmd === 'validate') {
    const file = args[1];
    if (!file) throw new Error('validate requires <workflow.json>');
    const workflow = JSON.parse(fs.readFileSync(file, 'utf8'));
    const report = validateWorkflow(workflow.workflow || workflow);
    if (!report.ok) {
      console.error(JSON.stringify(report, null, 2));
      process.exit(10);
    }
    console.log(JSON.stringify({ ok: true, order: topoSort(workflow.workflow || workflow) }, null, 2));
    process.exit(0);
  }
  throw new Error(`unknown workflow command: ${cmd}`);
} catch (error) {
  console.error(`[error] [${error.code || 'E_WORKFLOW'}] ${error.message}`);
  if (error.issues) console.error(JSON.stringify(error.issues, null, 2));
  process.exit(2);
}
