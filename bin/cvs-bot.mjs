#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBrowserBot, validateBrowserTask } from '../lib/browser/bot.mjs';
import { validateBrowserEndpoint } from '../lib/browser/actions.mjs';

const USAGE = `Usage:
  node bin/cvs-bot.mjs run <task.json> [--dry-run | --apply] [options]

Examples:
  node bin/cvs-bot.mjs run task.json --dry-run
  node bin/cvs-bot.mjs run task.json --apply
  node bin/cvs-bot.mjs run task.json --dry-run --json

Options:
  --dry-run             Validate and print the plan without starting a browser (default)
  --apply               Execute the browser actions
  --root <dir>          Project root (default: current directory)
  --executable <path>   Chrome/Edge/Chromium executable
  --endpoint <ws-url>   Attach to a loopback Chrome DevTools websocket
  --allow-private-network
                       Allow private, loopback and link-local navigation targets
  --json                Print the full BrowserBotResult as JSON
  -h, --help            Show this help

Task JSON:
  Required: version:1, name, profileName, steps[]
  Optional: apply (CLI flag wins), headless=true, saveState=true,
            storageStatePath=null, allowPrivateNetwork=false,
            timeoutMs=30000, retries=0 (0..3)
  steps[]: { id, action, params }
  actions: navigate/click/type/extract/screenshot/wait/back/forward/assert/inspect/select/press
  selector: CSS string or {role|label|placeholder|testId|title|alt|text|css,name?,exact?}
  fallbackSelectors: optional ordered locator array (max 8)
  params:  navigate{url,timeoutMs?,waitUntil?}; click{selector,fallbackSelectors?,...};
           type{selector,text|{env:"CVS_SECRET_NAME"},fallbackSelectors?,...};
           extract{selector?,mode?,timeoutMs?}; screenshot{outPath,fullPage?,timeoutMs?};
           wait{selector?,state?,timeoutMs?,urlPattern?}; back/forward{timeoutMs?};
           assert{selector?,mode,attribute?,expected?,contains?,...};
           inspect{networkLimit?,consoleLimit?,urlPattern?,method?,status?,resourceType?,clear?};
           select{selector,value|label|index,fallbackSelectors?,...}; press{selector?,key,...}

CLI --dry-run is the default and overrides task.apply; --apply executes.
`;

function fail(message, code = 'E_BOT_TASK', details = null) {
  console.error(JSON.stringify({ ok: false, code, error: message, ...(details ? { details } : {}) }, null, 2));
  process.exitCode = 2;
}

function parseArgs(argv) {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) return { help: true };
  const [command, ...rest] = argv;
  if (command !== 'run') return { error: 'only the run command is supported' };
  const options = {
    taskPath: null,
    apply: false,
    dryRun: false,
    root: process.cwd(),
    executablePath: null,
    endpoint: null,
    allowPrivateNetwork: false,
    json: false,
  };
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === '--apply') options.apply = true;
    else if (token === '--dry-run') options.dryRun = true;
    else if (token === '--json') options.json = true;
    else if (token === '--allow-private-network') options.allowPrivateNetwork = true;
    else if (token === '--root' || token === '--executable' || token === '--endpoint') {
      const value = rest[++index];
      if (!value || value.startsWith('--')) return { error: `${token} requires a value` };
      if (token === '--root') options.root = value;
      if (token === '--executable') options.executablePath = value;
      if (token === '--endpoint') options.endpoint = value;
    } else if (!options.taskPath && !token.startsWith('-')) options.taskPath = token;
    else return { error: `unknown argument: ${token}` };
  }
  if (!options.taskPath) return { error: 'a task JSON file is required' };
  if (options.apply && options.dryRun) return { error: '--apply and --dry-run are mutually exclusive' };
  return options;
}

export function formatBotResult(result, { json = false, planned = false } = {}) {
  if (json) return JSON.stringify(result, null, 2);
  const lines = [
    `${planned ? 'Planned' : 'Browser bot'} ${result.taskName}: ${result.status}`,
    `runId: ${result.runId}`,
    `profile: ${result.profileName}`,
  ];
  for (const step of result.steps) {
    const detail = step.status === 'done' && step.output?.url ? ` -> ${step.output.url}` : '';
    const error = step.errorCode ? ` (${step.errorCode}: ${step.errorMessage})` : '';
    lines.push(`[${step.status}] ${step.id} ${step.action} attempts=${step.attempts}${detail}${error}`);
  }
  if (result.artifacts.length) {
    lines.push('artifacts:');
    for (const artifact of result.artifacts) lines.push(`  ${artifact.path} ${artifact.bytes} bytes ${artifact.sha256}`);
  }
  return lines.join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.error) {
    fail(options.error);
    return;
  }
  let input;
  try {
    input = JSON.parse(fs.readFileSync(path.resolve(options.taskPath), 'utf8'));
  } catch (error) {
    fail(`could not read task JSON: ${error.message}`, 'E_BOT_TASK');
    return;
  }
  const allowPrivateNetwork = Boolean(input?.allowPrivateNetwork || options.allowPrivateNetwork);
  const candidate = input && typeof input === 'object' ? { ...input, allowPrivateNetwork } : input;
  const validated = validateBrowserTask(candidate);
  if (!validated.ok) {
    fail('browser bot task validation failed', 'E_BOT_TASK', validated.errors);
    return;
  }
  const checkedEndpoint = validateBrowserEndpoint(options.endpoint);
  if (!checkedEndpoint.ok) {
    fail(checkedEndpoint.message, checkedEndpoint.code);
    return;
  }
  const apply = options.apply;
  const task = { ...validated.value, apply };
  const result = await runBrowserBot({
    root: path.resolve(options.root),
    task,
    executablePath: options.executablePath,
    endpoint: checkedEndpoint.value,
    allowPrivateNetwork,
  });
  console.log(formatBotResult(result, { json: options.json, planned: !apply }));
  process.exitCode = result.ok ? 0 : 1;
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    fail(error instanceof Error ? error.message : String(error), 'E_BOT_RUN');
  });
}
