#!/usr/bin/env node
/**
 * proof.mjs — cvs proof：把 QA / 审美 / 评分 / 证书 / 工具链汇总成一页自包含、可离线验证的证明。
 *
 *   cvs proof                         # 自动读 ./project.spec.json 的 outDir（默认 out/）
 *   cvs proof out/master.mp4 --spec project.spec.json
 *   cvs proof --spec project.spec.json --out out/proof.html --json
 *
 * 产物：单个 HTML（内联样式与脚本，无外部资源）；把成片拖进去即可在浏览器内
 * 重算 container sha256 并对照记录值；帧级 framemd5 需 CLI `cvs attest --verify`。
 * 退出码：0 生成成功（verdict PASS/NOTE/UNVERIFIED）· 1 篡改/不一致（FAIL）· 2 用法 · 10 读取失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const args = parse(process.argv.slice(2));

function parse(argv) {
  const flags = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const k = a.slice(2);
    if (['json', 'help', 'verify'].includes(k)) { flags[k] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[k] = true;
    else { flags[k] = next; i++; }
  }
  return { flags, words };
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const sha256File = (p) => { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } };

function firstExisting(paths) { return paths.find((p) => p && fs.existsSync(p)) || null; }

function main() {
  if (args.flags.help) {
    console.log(`Usage: cvs proof [target.mp4|spec.json] [options]
  --spec <file>       spec path (default ./project.spec.json when present)
  --root <dir>        project root (default cwd)
  --out <file>        proof html (default <outDir>/proof.html)
  --attestation <f>   explicit attestation json (default <outDir>/master.attestation.json)
  --json              machine-readable summary on stdout
  --verify            also run framemd5 offline verification when attestation + video exist`);
    return;
  }
  const root = path.resolve(String(args.flags.root || process.cwd()));
  let specPath = null;
  const target = args.words[0] ? path.resolve(args.words[0]) : null;
  if (args.flags.spec && args.flags.spec !== true) specPath = path.resolve(String(args.flags.spec));
  else if (target && target.endsWith('.json')) specPath = target;
  else if (fs.existsSync(path.join(root, 'project.spec.json'))) specPath = path.join(root, 'project.spec.json');

  let spec = null;
  if (specPath && fs.existsSync(specPath)) spec = readJson(specPath);
  const outDirName = (spec && spec.render && spec.render.outDir) ? String(spec.render.outDir) : 'out';
  const outDir = path.resolve(root, outDirName);
  const videoPath = (target && /\.(mp4|mov|webm)$/i.test(target)) ? target : path.join(outDir, 'master.mp4');
  const planPath = path.join(outDir, 'plan.json');
  const explicitVideoTarget = !!(target && /.(mp4|mov|webm)$/i.test(target));
  const attCandidates = explicitVideoTarget
    ? [target.replace(/.(mp4|mov|webm)$/i, '.attestation.json'), path.join(path.dirname(target), 'attestation.json')]
    : [path.join(outDir, 'master.attestation.json'), path.join(outDir, 'attestation.json'), path.join(outDir, 'master.attest.json')];
  const attestationPath = (args.flags.attestation && args.flags.attestation !== true)
    ? path.resolve(String(args.flags.attestation))
    : firstExisting(attCandidates);
  const qaVideoPath = path.join(outDir, 'qa', 'qa-video.json');
  const qaAudioPath = path.join(outDir, 'qa', 'qa-audio.json');
  const tastePath = path.join(outDir, 'qa', 'taste.json');
  const scorePath = path.join(outDir, 'qa', 'score.json');
  const deliveryPath = path.join(outDir, 'delivery.json');

  const statMs = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
  const buildRefMs = statMs(planPath) || statMs(videoPath) || 0;
  const staleArtifacts = [];
  const freshJson = (file, name) => {
    if (!fs.existsSync(file)) return null;
    if (buildRefMs && statMs(file) + 2000 < buildRefMs) { staleArtifacts.push(name); return null; }
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  };
  const plan = readJson(planPath);
  const attestation = attestationPath ? readJson(attestationPath) : null;
  const qaVideo = freshJson(qaVideoPath, 'qa-video.json');
  const qaAudio = freshJson(qaAudioPath, 'qa-audio.json');
  const taste = freshJson(tastePath, 'taste.json');
  const score = freshJson(scorePath, 'score.json');
  const delivery = freshJson(deliveryPath, 'delivery.json');

  const videoExists = fs.existsSync(videoPath);
  const videoSha = videoExists ? sha256File(videoPath) : null;
  const videoBytes = videoExists ? fs.statSync(videoPath).size : null;
  const attestedSha = attestation?.layers?.container?.sha256 || null;
  const containerMatch = !!(videoSha && attestedSha && videoSha === attestedSha);

  let verdict = 'UNVERIFIED';
  let verdictDetail = 'no attestation found — run `cvs attest <video>` to create one';
  if (attestation && videoExists) {
    if (containerMatch) {
      verdict = 'PASS';
      verdictDetail = 'container sha256 matches attestation';
      if (attestation.digest == null) { verdict = 'NOTE'; verdictDetail = 'container matches; attestation has no digest'; }
    } else {
      verdict = 'FAIL';
      verdictDetail = 'container sha256 does NOT match attestation (video changed after attestation)';
    }
  } else if (attestation && !videoExists) {
    verdict = 'UNVERIFIED';
    verdictDetail = 'attestation present but video file is missing';
  }

  let deepVerify = null;
  if (args.flags.verify && attestationPath && videoExists) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/attest.mjs'), videoPath, '--verify', attestationPath], { cwd: root, encoding: 'utf8', timeout: 10 * 60 * 1000 });
    deepVerify = { exit: r.status, tail: String(r.stdout || r.stderr || '').trim().split(/\r?\n/).slice(-6) };
    if (r.status !== 0) { verdict = 'FAIL'; verdictDetail = `attest --verify exited ${r.status}`; }
  }

  const generatedAt = new Date().toISOString();
  const rel = (p) => { try { return path.relative(root, p).replace(/\\/g, '/'); } catch { return p; } };
  const qaSummary = { video: qaVideo?.summary || null, audio: qaAudio?.summary || null };
  const qaOk = (s) => !s || (Number(s.fail) === 0);
  const tasteSummary = taste ? { score: taste.score, blocking: taste.blocking, counts: taste.counts } : null;
  const scoreSummary = score ? { total: score.total?.total ?? score.total, grade: score.total?.grade ?? score.grade } : null;
  const planSummary = plan ? { segments: plan.stats?.segments ?? (plan.segments || []).length, frames: plan.stats?.frames ?? null, duration: plan.stats?.duration ?? null, style: plan.spec?.look?.style || null, theme: plan.spec?.look?.theme || null, overrides: plan.overrides || null } : null;
  const deliverySummary = delivery ? { rows: (delivery.rows || []).map((r) => ({ platform: r.platform, file: r.file, bytes: r.bytes, sha256: r.sha256 })), subtitles: delivery.subtitles || null } : null;

  const layers = {
    container: attestation ? {
      present: true,
      recorded: attestedSha,
      actual: videoSha,
      match: containerMatch,
      bytes: attestation.layers?.container?.bytes ?? videoBytes,
    } : { present: false, actual: videoSha, bytes: videoBytes },
    frames: attestation ? {
      present: true,
      algorithm: attestation.layers?.frames?.algorithm || null,
      count: attestation.layers?.frames?.count ?? null,
      digest: attestation.layers?.frames?.digest || null,
    } : { present: false },
    toolchain: attestation ? { present: true, value: attestation.layers?.toolchain || attestation.meta?.toolchain || null } : { present: false },
    plan: plan ? {
      present: true,
      segments: planSummary.segments,
      frames: planSummary.frames,
      duration: planSummary.duration,
      segmentsDigest: crypto.createHash('sha256').update(JSON.stringify((plan.segments || []).map((s) => [s.id, s.hash]))).digest('hex').slice(0, 16),
    } : { present: false },
  };

  const data = {
    schema: 'cvs-proof/v1', generatedAt, cliVersion: (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '0.0.0'; } })(),
    verdict, verdictDetail, deepVerify,
    spec: spec ? { name: spec.meta?.name || null, brand: spec.meta?.brand || null, title: spec.meta?.title || null, path: specPath ? rel(specPath) : null } : null,
    video: { path: rel(videoPath), exists: videoExists, sha256: videoSha, bytes: videoBytes },
    attestation: attestationPath ? { path: rel(attestationPath), digest: attestation?.digest || null, schema: attestation?.schema || null } : null,
    layers, qa: qaSummary, taste: tasteSummary, score: scoreSummary, plan: planSummary, delivery: deliverySummary, staleArtifacts,
    verifyCommands: {
      container: `node bin/cvs.mjs attest ${rel(videoPath)} --verify ${attestationPath ? rel(attestationPath) : '<attestation.json>'}`,
      qa: `node bin/cvs.mjs qa ${rel(videoPath)} --plan ${rel(planPath)}`,
    },
  };

  const html = renderHtml(data);
  const outPath = args.flags.out && args.flags.out !== true ? path.resolve(String(args.flags.out)) : path.join(outDir, 'proof.html');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html);

  if (args.flags.json) {
    console.log(JSON.stringify({ ok: verdict !== 'FAIL', proof: outPath, ...data }, null, 2));
  } else {
    const badge = verdict === 'PASS' ? '✓ PASS' : verdict === 'NOTE' ? '◐ NOTE' : verdict === 'FAIL' ? '✗ FAIL' : '? UNVERIFIED';
    console.log(`[proof] ${badge} — ${verdictDetail}`);
    console.log(`[proof] ${outPath}`);
    if (qaSummary.video || qaSummary.audio) console.log(`[qa] video ${qaSummary.video ? `${qaSummary.video.pass}P/${qaSummary.video.warn}W/${qaSummary.video.fail}F` : '—'} · audio ${qaSummary.audio ? `${qaSummary.audio.pass}P/${qaSummary.audio.warn}W/${qaSummary.audio.fail}F` : '—'}`);
    if (taste) console.log(`[taste] score ${taste.score} · blocking=${!!taste.blocking}`);
    if (score) console.log(`[score] ${score.total ?? '—'} (${score.grade ?? '—'})`);
  }
  process.exitCode = verdict === 'FAIL' ? 1 : 0;
}

function toolchainText(tc) {
  if (!tc) return 'missing';
  const fp = typeof tc === 'string' ? tc : (tc.fingerprint || JSON.stringify(tc));
  const parts = [];
  const node = String(fp).match(/node([\d.]+)/); if (node) parts.push('Node ' + node[1]);
  const py = String(fp).match(/@Python ([\d.]+)/); if (py) parts.push('Python ' + py[1]);
  const num = String(fp).match(/numerics=([^|;]+)/); if (num) parts.push('numpy/scipy ' + num[1].trim());
  if (/ffmpeg/i.test(fp)) parts.push('ffmpeg');
  if (/chrome.exe/i.test(fp)) parts.push('Chrome');
  return parts.length ? parts.join(' · ') : String(fp).slice(0, 140);
}

function renderHtml(d) {
  const badgeClass = d.verdict === 'PASS' ? 'pass' : d.verdict === 'FAIL' ? 'fail' : d.verdict === 'NOTE' ? 'note' : 'unverified';
  const layerRow = (label, ok, detail) => `<div class="row"><span class="dot ${ok ? 'ok' : 'miss'}"></span><div><strong>${esc(label)}</strong><div class="muted">${esc(detail)}</div></div></div>`;
  const layersHtml = [
    layerRow('Container SHA-256', d.layers.container.match === true, d.layers.container.present ? (d.layers.container.match ? `${d.layers.container.recorded} · ${d.layers.container.bytes} bytes` : `recorded ${d.layers.container.recorded || '—'} / actual ${d.layers.container.actual || '—'}`) : 'no attestation'),
    layerRow('Decoded frames (framemd5)', !!d.layers.frames.present, d.layers.frames.present ? `${d.layers.frames.count ?? '?'} frames · digest ${d.layers.frames.digest || '—'}` : 'run cvs attest'),
    layerRow('Toolchain fingerprint', !!d.layers.toolchain.present, d.layers.toolchain.present ? toolchainText(d.layers.toolchain.value) : 'missing'),
    layerRow('Plan / segment hashes', !!d.layers.plan.present, d.layers.plan.present ? `${d.layers.plan.segments} segments · ${d.layers.plan.frames} frames · ${d.layers.plan.duration}s · ${d.layers.plan.segmentsDigest}` : 'no plan.json'),
  ].join('');
  const qaHtml = (label, q) => q ? `<div class="stat"><div class="stat-label">${esc(label)}</div><div class="stat-value">${q.pass} <small>pass</small></div><div class="muted">${q.warn} warn · ${q.fail} fail · ${q.advisory} advisory</div></div>` : '';
  const stats = [
    qaHtml('Video QA', d.qa.video),
    qaHtml('Audio QA', d.qa.audio),
    d.taste ? `<div class="stat"><div class="stat-label">Taste gate</div><div class="stat-value">${esc(d.taste.score)}<small>/100</small></div><div class="muted">${d.taste.blocking ? 'blocking' : 'non-blocking'}</div></div>` : '',
    d.score ? `<div class="stat"><div class="stat-label">Quality score</div><div class="stat-value">${esc(d.score.total)}<small>${esc(d.score.grade || '')}</small></div></div>` : '',
  ].join('');
  const specName = d.spec ? (d.spec.title || d.spec.name || 'untitled') : 'untitled';
  const jsonSafe = JSON.stringify(d).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Proof · ${esc(specName)}</title>
<style>
:root{color-scheme:dark;--bg:#0e0e10;--card:#17171a;--line:#2a2a30;--text:#ececef;--muted:#9a9aa5;--accent:#d97757;--ok:#4ec9a0;--fail:#ef5f5f;--note:#e0b54a}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1200px 500px at 20% -10%,#1d1d22,#0e0e10 60%);color:var(--text);font:15px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;padding:40px 20px}
main{max-width:920px;margin:0 auto}header{display:flex;justify-content:space-between;gap:20px;align-items:flex-start;margin-bottom:24px}
h1{font-size:26px;letter-spacing:-.02em;margin:0 0 6px}.muted{color:var(--muted);font-size:13px}
.badge{padding:8px 14px;border-radius:999px;font-weight:700;letter-spacing:.04em;border:1px solid}
.badge.pass{color:var(--ok);border-color:rgba(78,201,160,.4);background:rgba(78,201,160,.1)}
.badge.fail{color:var(--fail);border-color:rgba(239,95,95,.5);background:rgba(239,95,95,.12)}
.badge.note{color:var(--note);border-color:rgba(224,181,74,.4);background:rgba(224,181,74,.1)}
.badge.unverified{color:var(--muted);border-color:var(--line);background:#151518}
.card{background:linear-gradient(180deg,#19191d,#141417);border:1px solid var(--line);border-radius:16px;padding:20px;margin:14px 0}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.12em;color:var(--muted);margin:0 0 14px;font-weight:600}
.row{display:flex;gap:12px;align-items:flex-start;padding:9px 0;border-bottom:1px dashed var(--line)}.row:last-child{border-bottom:0}
.dot{width:9px;height:9px;border-radius:50%;margin-top:7px;flex:none}.dot.ok{background:var(--ok);box-shadow:0 0 10px rgba(78,201,160,.7)}.dot.miss{background:#4a4a52}
code,pre{font-family:ui-monospace,"JetBrains Mono",Consolas,monospace;font-size:12.5px}
pre{background:#0c0c0e;border:1px solid var(--line);border-radius:10px;padding:12px;overflow:auto;margin:8px 0 0}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.stat{border:1px solid var(--line);border-radius:12px;padding:12px;background:#131316}
.stat-label{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}.stat-value{font-size:26px;font-weight:700;margin:2px 0}.stat-value small{font-size:12px;color:var(--muted);font-weight:500;margin-left:4px}
.drop{border:1.5px dashed #3a3a44;border-radius:12px;padding:18px;text-align:center;cursor:pointer;transition:.15s}.drop:hover{border-color:var(--accent)}
#dropResult{font-weight:600;margin-top:8px}.ok{color:var(--ok)}.fail{color:var(--fail)}
a{color:var(--accent)}footer{margin-top:22px;font-size:12px;color:var(--muted)}
@media print{body{background:#fff;color:#111}.card{border-color:#ddd;background:#fff}pre{background:#f6f6f6;border-color:#ddd}}
</style></head><body><main>
<header><div><h1>${esc(specName)} · Proof</h1><div class="muted">CVS v${esc(d.cliVersion)} · generated ${esc(d.generatedAt)}</div></div><div class="badge ${badgeClass}">${esc(d.verdict)} — ${esc(d.verdictDetail)}</div></header>

<div class="card"><h2>Evidence layers</h2>${layersHtml}</div>
${stats ? `<div class="card"><h2>Quality</h2><div class="stats">${stats}</div></div>` : ''}

<div class="card"><h2>Verify it yourself — offline</h2>
<p class="muted">Drop <code>${esc(d.video.path)}</code> below: the browser re-computes its SHA-256 and compares with the recorded container hash. No network involved.</p>
<div class="drop" id="drop">Drop video here or click to choose<input id="file" type="file" accept="video/*" hidden></div>
<div id="dropResult" class="muted"></div>
<pre>${esc(d.verifyCommands.container)}
${esc(d.verifyCommands.qa)}</pre>
</div>

<div class="card"><h2>Artifacts</h2>
<div class="muted">video · ${esc(d.video.path)} · ${d.video.bytes ?? '—'} bytes<br>plan · ${d.plan ? `${d.plan.segments} segments / ${d.plan.frames} frames / ${d.plan.duration}s · ${d.plan.style || ''} / ${d.plan.theme || ''}` : 'missing'}${d.plan?.overrides ? `<br>overrides · ${d.plan.overrides.applied}/${d.plan.overrides.total} applied · digest ${d.plan.overrides.digest}` : ''}<br>attestation · ${d.attestation ? esc(d.attestation.path) : 'missing'}${d.delivery ? `<br>delivery · ${d.delivery.rows.length} rows` : ''}${d.staleArtifacts?.length ? `<br>stale (ignored) · ${esc(d.staleArtifacts.join(', '))}` : ''}</div>
</div>
<footer>CVS — Verifiable Video Compiler · schema ${esc(d.schema)} · this page is self-contained (no external requests).</footer>
</main>
<script id="proof-data" type="application/json">${jsonSafe}</script>
<script>
(function(){
  var data=JSON.parse(document.getElementById('proof-data').textContent);
  var recorded=data.layers.container.recorded||null, actual=data.layers.container.actual||null, expected=recorded||actual;
  var input=document.getElementById('file'), drop=document.getElementById('drop'), out=document.getElementById('dropResult');
  function say(msg,cls){out.className=cls||'muted';out.textContent=msg;}
  function pick(f){ if(!f) return; say('hashing '+f.name+' …');
    var r=new FileReader(); r.onload=function(){ crypto.subtle.digest('SHA-256', r.result).then(function(buf){
      var hex=[].map.call(new Uint8Array(buf),function(b){return b.toString(16).padStart(2,'0')}).join('');
      if(expected && hex===expected){ say('✓ container sha256 matches the recorded hash: '+hex,'ok'); }
      else { say('✗ sha256 mismatch — file changed after attestation. got '+hex+' expected '+(expected||'—'),'fail'); }
    }).catch(function(e){ say('hash failed: '+e,'fail'); }); };
    r.onerror=function(){ say('could not read file','fail'); }; r.readAsArrayBuffer(f);
  }
  drop.addEventListener('click',function(){input.click()});
  input.addEventListener('change',function(){pick(input.files[0])});
  drop.addEventListener('dragover',function(e){e.preventDefault();drop.style.borderColor='var(--accent)'});
  drop.addEventListener('dragleave',function(){drop.style.borderColor=''});
  drop.addEventListener('drop',function(e){e.preventDefault();drop.style.borderColor='';pick(e.dataTransfer.files[0])});
})();
</script></body></html>`;
}

try { main(); } catch (e) { console.error('[fatal]', e.stack || e.message || e); process.exitCode = 1; }
