#!/usr/bin/env node
/** ZCode hooks: make CVS QA/attest a hard delivery gate. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function commandOf(event) {
  return String(event?.tool_input?.command || event?.tool_command || '');
}

function isCvs(command) {
  return /\bcvs\b|bin[\\/]cvs\.mjs/i.test(command);
}

function isBuild(command) {
  return isCvs(command) && /\bbuild\b/i.test(command) && !/--(?:dry-run|check)\b/i.test(command);
}

function isQa(command) {
  return isCvs(command) && /\bqa\b/i.test(command) && !/--help\b/i.test(command);
}

function isAttest(command) {
  return isCvs(command) && /\battest\b/i.test(command) && !/--help\b/i.test(command);
}

function isShipOrDeliver(command) {
  return isCvs(command) && /\b(?:ship|deliver)\b/i.test(command);
}

function isCheckOnly(command) {
  return /--(?:check|dry-run)\b/i.test(command);
}

function responseFailed(event) {
  const response = event?.tool_response;
  if (event?.is_error === true || response?.is_error === true || response?.error) return true;
  if (typeof response === 'string' && /\[fatal\]|"ok"\s*:\s*false|\bFAIL\b/i.test(response)) return true;
  return false;
}

function projectDir(event) {
  return path.resolve(event?.cwd || event?.working_directory || process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd());
}

function outDirFor(command, root) {
  const match = command.match(/(?:^|\s)--out(?:dir)?\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/i);
  const raw = match?.[1] || match?.[2] || match?.[3] || 'out';
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root, raw);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function qaPass(file) {
  const data = readJson(file);
  if (!data || !Array.isArray(data.checks) || data.checks.length === 0) return false;
  return data.checks.every((check) => String(check?.status || '').toUpperCase() !== 'FAIL');
}

function attestationPass(file) {
  const data = readJson(file);
  if (!data) return false;
  const verdict = String(data.verdict || data.status || '').toLowerCase();
  return verdict === 'pass' || verdict === 'pass-with-note' || (Array.isArray(data.layers) && data.layers.length > 0 && !data.layers.some((layer) => String(layer?.verdict || layer?.status || '').toLowerCase() === 'fail'));
}

function evidenceFor(command, root) {
  const outDir = outDirFor(command, root);
  const master = path.join(outDir, 'master.mp4');
  const qaVideo = path.join(outDir, 'qa', 'qa-video.json');
  const qaAudio = path.join(outDir, 'qa', 'qa-audio.json');
  const attestation = path.join(outDir, 'master.attestation.json');
  const files = [master, qaVideo, qaAudio, attestation];
  const missing = files.filter((file) => !fs.existsSync(file));
  if (missing.length) return { ok: false, outDir, missing };
  const masterMtime = fs.statSync(master).mtimeMs;
  const stale = files.slice(1).filter((file) => fs.statSync(file).mtimeMs + 1000 < masterMtime);
  if (stale.length) return { ok: false, outDir, stale };
  if (!qaPass(qaVideo) || !qaPass(qaAudio)) return { ok: false, outDir, invalid: [qaVideo, qaAudio] };
  if (!attestationPass(attestation)) return { ok: false, outDir, invalid: [attestation] };
  return { ok: true, outDir };
}

function sessionKey(event, root) {
  const raw = String(event?.session_id || event?.sessionId || process.env.CLAUDE_SESSION_ID || process.env.ZCODE_SESSION_ID || '');
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || crypto.createHash('sha256').update(root).digest('hex').slice(0, 16);
  return safe;
}

function stateFile(root, event) {
  return path.join(root, '.cvs', 'hooks', `${sessionKey(event, root)}.json`);
}

function readState(root, event) {
  return readJson(stateFile(root, event)) || {};
}

function writeState(root, event, state) {
  const file = stateFile(root, event);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
}

function block(reason) {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

function preToolUse(event) {
  const command = commandOf(event);
  if (!isShipOrDeliver(command) || isCheckOnly(command)) return;
  if (process.env.CVS_ALLOW_UNVERIFIED === '1') return;
  const root = projectDir(event);
  const evidence = evidenceFor(command, root);
  if (evidence.ok) return;
  const detail = evidence.missing?.length ? `缺少 ${evidence.missing.map((file) => path.relative(root, file)).join(', ')}`
    : evidence.stale?.length ? `证据早于当前成片：${evidence.stale.map((file) => path.relative(root, file)).join(', ')}`
      : `QA 或 attestation 未通过：${(evidence.invalid || []).map((file) => path.relative(root, file)).join(', ')}`;
  deny(`CVS 交付硬闸：${detail}。先运行 cvs qa 与 cvs attest --verify；仅检查用 --check。`);
}

function postToolUse(event) {
  if (responseFailed(event)) return;
  const command = commandOf(event);
  if (!isCvs(command)) return;
  const root = projectDir(event);
  const state = readState(root, event);
  const now = new Date().toISOString();
  if (isBuild(command)) state.buildAt = now;
  if (isQa(command)) state.qaAt = now;
  if (isAttest(command)) state.attestAt = now;
  if (state.buildAt || state.qaAt || state.attestAt) writeState(root, event, state);
  if (isBuild(command)) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: 'CVS 已记录本次构建。交付前必须运行 cvs qa 和 cvs attest --verify；Stop Hook 会检查。',
      },
    }));
  }
}

function stop(event) {
  const root = projectDir(event);
  const state = readState(root, event);
  if (!state.buildAt) return;
  const qaFresh = Boolean(state.qaAt && Date.parse(state.qaAt) >= Date.parse(state.buildAt));
  const attestFresh = Boolean(state.attestAt && Date.parse(state.attestAt) >= Date.parse(state.buildAt));
  if (qaFresh && attestFresh) return;
  const missing = [!qaFresh ? 'cvs qa' : null, !attestFresh ? 'cvs attest --verify' : null].filter(Boolean).join(' 与 ');
  block(`CVS Stop 硬闸：本次构建后还缺少 ${missing}。完成验证后再结束。`);
}

function selfTest() {
  const root = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'cvs-hook-selftest-'));
  try {
    const outDir = path.join(root, 'out');
    fs.mkdirSync(path.join(outDir, 'qa'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'master.mp4'), 'video');
    fs.writeFileSync(path.join(outDir, 'qa', 'qa-video.json'), JSON.stringify({ checks: [{ name: 'codec', status: 'PASS' }] }));
    fs.writeFileSync(path.join(outDir, 'qa', 'qa-audio.json'), JSON.stringify({ checks: [{ name: 'loudness', status: 'PASS' }] }));
    fs.writeFileSync(path.join(outDir, 'master.attestation.json'), JSON.stringify({ verdict: 'pass', layers: [] }));
    if (!evidenceFor('cvs ship', root).ok) throw new Error('valid evidence rejected');
    fs.writeFileSync(path.join(outDir, 'qa', 'qa-video.json'), JSON.stringify({ checks: [{ name: 'codec', status: 'FAIL' }] }));
    if (evidenceFor('cvs ship', root).ok) throw new Error('failed QA accepted');
    if (!isBuild('node bin/cvs.mjs build spec.json --strict')) throw new Error('build classification failed');
    if (isBuild('cvs build spec.json --dry-run')) throw new Error('dry-run misclassified');
    if (!isShipOrDeliver('cvs deliver')) throw new Error('deliver classification failed');
    console.log('CVS HOOK SELFTEST PASS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv.includes('--self-test')) {
  selfTest();
  process.exit(0);
}

const eventName = process.argv[2];
let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { process.exit(0); }
let event = {};
try { event = JSON.parse(raw || '{}'); } catch { process.exit(0); }
try {
  if (eventName === 'PreToolUse') preToolUse(event);
  else if (eventName === 'PostToolUse') postToolUse(event);
  else if (eventName === 'Stop') stop(event);
} catch (error) {
  const reason = `CVS Hook 执行失败，按失败关闭：${error?.message || error}`;
  if (eventName === 'Stop') block(reason);
  else if (eventName === 'PreToolUse') deny(reason);
}
process.exit(0);
