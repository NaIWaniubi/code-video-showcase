#!/usr/bin/env node
/**
 * share.mjs — cvs share：打一个静态、自包含、可离线打开的评审包（评审 + 证据 + 评论）。
 *
 *   cvs share                         # 用 ./project.spec.json 与其 outDir
 *   cvs share project.spec.json --out review-bundle/ --title "发布片 v3"
 *   cvs share --video out/master.mp4 --attestation out/master.attestation.json --out bundle/ --json
 *
 * 产物（单文件夹，任意静态托管/网盘/U 盘都能直接打开，无网络请求）：
 *   index.html      评审页：播放预览、逐时间码评论（localStorage + 导入导出 JSON）、Proof 链接
 *   preview.mp4     成片副本（存在时）
 *   proof.html      一页式证明（存在 attestation/QA 时自动生成）
 *   comments.json   评论种子文件（评审页可导入/导出）
 *   bundle.json     文件清单 + 每个文件 sha256 + 证据状态
 *
 * 退出码：0 ok · 2 用法 · 10 输入缺失/非法。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const USAGE = `Usage: cvs share [spec.json] [options]
  --out <dir>            bundle dir (default <outDir>/share-bundle)
  --root <dir>           project root (default cwd)
  --title <text>         review title (default spec title/name)
  --video <file>         preview video (default <outDir>/master.mp4 when present)
  --attestation <file>   attestation json passed to proof generation
  --no-proof             skip proof.html generation
  --json                 machine-readable summary`;

function parse(argv) {
  const flags = {}; const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const k = a.slice(2);
    if (['json', 'help', 'no-proof'].includes(k)) { flags[k] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[k] = true;
    else { flags[k] = next; i++; }
  }
  return { flags, words };
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function main() {
  const { flags, words } = parse(process.argv.slice(2));
  if (flags.help) { console.log(USAGE); return; }
  const root = path.resolve(String(flags.root || process.cwd()));
  const specPath = path.resolve(words[0] || (flags.spec && flags.spec !== true ? flags.spec : path.join(root, 'project.spec.json')));
  let spec = null;
  if (fs.existsSync(specPath)) { try { spec = JSON.parse(fs.readFileSync(specPath, 'utf8')); } catch { /* proceed spec-less */ } }
  if (specPath !== path.resolve(root, 'project.spec.json') && !fs.existsSync(specPath) && !flags.video) {
    console.error(`[error] [E_READ] spec not found: ${specPath}`);
    process.exitCode = 10; return;
  }
  const outDirName = spec?.render?.outDir ? String(spec.render.outDir) : 'out';
  const outDir = path.resolve(root, outDirName);
  const bundle = flags.out && flags.out !== true ? path.resolve(String(flags.out)) : path.join(outDir, 'share-bundle');
  fs.mkdirSync(bundle, { recursive: true });

  const title = String(flags.title && flags.title !== true ? flags.title : (spec?.meta?.title || spec?.meta?.name || 'Video review'));
  const videoSrc = (flags.video && flags.video !== true) ? path.resolve(String(flags.video)) : path.join(outDir, 'master.mp4');
  let preview = null;
  if (fs.existsSync(videoSrc)) {
    const dest = path.join(bundle, 'preview.mp4');
    fs.copyFileSync(videoSrc, dest);
    preview = { file: 'preview.mp4', bytes: fs.statSync(dest).size, sha256: sha256(fs.readFileSync(dest)) };
  }

  let proof = null;
  if (!flags['no-proof']) {
    const proofArgs = [path.join(ROOT, 'scripts/proof.mjs'), '--root', root, '--out', path.join(bundle, 'proof.html')];
    if (fs.existsSync(specPath)) proofArgs.push('--spec', specPath);
    if (preview) proofArgs.push(path.resolve(videoSrc));
    if (flags.attestation && flags.attestation !== true) proofArgs.push('--attestation', path.resolve(String(flags.attestation)));
    const r = spawnSync(process.execPath, proofArgs, { cwd: root, encoding: 'utf8', timeout: 120000 });
    if (r.status === 0 || r.status === 1) proof = { file: 'proof.html', verdict: r.status === 0 ? 'ok' : 'fail' };
  }

  const commentsSeed = { schema: 'cvs.review-comments/1', title, comments: [] };
  fs.writeFileSync(path.join(bundle, 'comments.json'), JSON.stringify(commentsSeed, null, 2) + '\n');

  const html = renderReviewHtml({ title, preview, proof, specName: spec?.meta?.name || null });
  fs.writeFileSync(path.join(bundle, 'index.html'), html);

  const files = ['index.html', 'comments.json', ...(preview ? ['preview.mp4'] : []), ...(proof ? ['proof.html'] : [])]
    .map((name) => { const p = path.join(bundle, name); return { path: name, bytes: fs.statSync(p).size, sha256: sha256(fs.readFileSync(p)) }; });
  const manifest = {
    schema: 'cvs.share-bundle/1',
    generatedAt: new Date().toISOString(),
    title,
    spec: fs.existsSync(specPath) ? path.relative(root, specPath).replace(/\\/g, '/') : null,
    preview: preview ? { file: preview.file, bytes: preview.bytes, sha256: preview.sha256 } : null,
    proof: proof || null,
    comments: 'comments.json',
    files,
  };
  fs.writeFileSync(path.join(bundle, 'bundle.json'), JSON.stringify(manifest, null, 2) + '\n');

  if (flags.json) {
    process.stdout.write(JSON.stringify({ ok: true, bundle, title, preview, proof, files: files.length }) + '\n');
  } else {
    console.log(`[share] ${bundle}`);
    console.log(`[share] preview ${preview ? preview.file : '— (no video found)'} · proof ${proof ? proof.file : '—'} · ${files.length} files`);
    console.log(`[share] open ${path.join(bundle, 'index.html')}`);
  }
}

function renderReviewHtml({ title, preview, proof, specName }) {
  const videoTag = preview
    ? `<video id="player" src="preview.mp4" controls preload="metadata" playsinline></video>`
    : `<div class="empty">预览视频尚未生成（在项目里跑 <code>cvs build</code> 后重新 <code>cvs share</code>）</div>`;
  return `<!doctype html>
<html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Review · ${esc(title)}</title>
<style>
:root{color-scheme:dark;--bg:#0e0e10;--card:#17171a;--line:#2a2a30;--text:#ececef;--muted:#9a9aa5;--accent:#d97757;--ok:#4ec9a0}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1100px 480px at 15% -10%,#1c1c21,#0e0e10 60%);color:var(--text);font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1040px;margin:0 auto;padding:28px 18px 60px}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;margin-bottom:16px}h1{margin:0;font-size:22px;letter-spacing:-.01em}.muted{color:var(--muted);font-size:13px}
.links{display:flex;gap:10px}.links a{color:var(--accent);text-decoration:none;font-size:13px;border:1px solid var(--line);padding:6px 10px;border-radius:8px}
.grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(280px,1fr);gap:16px}@media(max-width:860px){.grid{grid-template-columns:1fr}}
.card{background:linear-gradient(180deg,#19191d,#141417);border:1px solid var(--line);border-radius:14px;padding:14px}
video{width:100%;border-radius:10px;background:#000;display:block}.empty{padding:40px 12px;text-align:center;color:var(--muted);border:1px dashed var(--line);border-radius:10px}
h2{font-size:12px;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);margin:0 0 10px;font-weight:600}
textarea,input,button{font:inherit}textarea{width:100%;min-height:70px;resize:vertical;background:#0f0f12;color:var(--text);border:1px solid var(--line);border-radius:9px;padding:9px;outline:none}textarea:focus{border-color:var(--accent)}
.row{display:flex;gap:8px;align-items:center;margin-top:8px}.row input{flex:1;background:#0f0f12;color:var(--text);border:1px solid var(--line);border-radius:8px;padding:7px 9px;outline:none}
button{background:var(--accent);color:#1a0d08;border:0;border-radius:8px;padding:8px 12px;font-weight:700;cursor:pointer}button.ghost{background:#202027;color:var(--text);border:1px solid var(--line);font-weight:500}
.comment{border:1px solid var(--line);border-radius:9px;padding:8px 10px;margin-top:8px;background:#111114}.comment .meta{display:flex;justify-content:space-between;font-size:12px;color:var(--muted)}.tc{color:var(--accent);font-family:ui-monospace,Consolas,monospace;cursor:pointer;background:none;border:0;padding:0;font-weight:600}
.toolbar{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}
.badge{font-size:12px;padding:2px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}
code{font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
footer{margin-top:18px;color:var(--muted);font-size:12px}
</style></head><body><main>
<header><div><h1>${esc(title)}</h1><div class="muted">Review bundle${specName ? ` · ${esc(specName)}` : ''} · 静态自包含，无外部请求</div></div>
<div class="links">${proof ? '<a href="proof.html">Proof ↗</a>' : ''}<a href="bundle.json">bundle.json ↗</a></div></header>
<div class="grid">
<div class="card">${videoTag}</div>
<div class="card"><h2>Comments</h2>
<textarea id="text" placeholder="写评审意见…（插入当前播放时间码）"></textarea>
<div class="row"><input id="author" placeholder="你的名字（可选）" maxlength="40"><button id="add">添加评论</button></div>
<div class="toolbar"><button class="ghost" id="export">导出 comments.json</button><button class="ghost" id="importBtn">导入评论</button><input type="file" id="importFile" accept=".json" hidden><button class="ghost" id="clear">清空本地</button><span class="badge" id="count">0</span></div>
<div id="list"></div>
</div></div>
<footer>评论保存在当前浏览器 localStorage（键：cvs-review:${esc(title)}），可导出 JSON 交给作者，或把 comments.json 放回目录后导入。时间码点击可跳转。</footer>
</main>
<script>
(function(){
  var KEY='cvs-review:'+document.title.replace(/^Review · /,'');
  var list=document.getElementById('list'), player=document.getElementById('player');
  function esc(s){return String(s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
  function fmt(t){t=Math.max(0,Number(t)||0);var m=Math.floor(t/60),s=(t%60).toFixed(1);return m+':'+(s<10?'0':'')+s}
  function load(){try{var raw=localStorage.getItem(KEY);if(raw)return JSON.parse(raw);}catch(e){}return null;}
  function save(arr){localStorage.setItem(KEY,JSON.stringify(arr));render(arr);}
  function seed(){var x=new XMLHttpRequest();x.open('GET','comments.json',true);x.onload=function(){try{var d=JSON.parse(x.responseText);var local=load();render(local||d.comments||[]);}catch(e){render([]);}};x.onerror=function(){render(load()||[])};x.send();}
  function render(arr){list.innerHTML='';document.getElementById('count').textContent=arr.length+' 条';
    arr.slice().reverse().forEach(function(c){var d=document.createElement('div');d.className='comment';
      d.innerHTML='<div class="meta"><span>'+esc(c.author||'匿名')+' · '+esc(c.createdAt||'')+'</span><button class="tc">'+fmt(c.t)+'</button></div><div>'+esc(c.text||'')+'</div>';
      d.querySelector('.tc').onclick=function(){if(player){player.currentTime=Number(c.t)||0;player.play();}};
      list.appendChild(d);});}
  document.getElementById('add').onclick=function(){var t=document.getElementById('text');var text=t.value.trim();if(!text)return;var arr=load()||[];arr.push({t:player?player.currentTime:0,text:text,author:document.getElementById('author').value.trim()||'匿名',createdAt:new Date().toISOString()});t.value='';save(arr);};
  document.getElementById('export').onclick=function(){var blob=new Blob([JSON.stringify({schema:'cvs.review-comments/1',comments:load()||[]},null,2)],{type:'application/json'});var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='comments.json';a.click();};
  document.getElementById('importBtn').onclick=function(){document.getElementById('importFile').click()};
  document.getElementById('importFile').onchange=function(e){var f=e.target.files[0];if(!f)return;var r=new FileReader();r.onload=function(){try{var d=JSON.parse(r.result);save(Array.isArray(d)?d:(d.comments||[]));}catch(err){alert('无效的 comments.json');}};r.readAsText(f);};
  document.getElementById('clear').onclick=function(){if(confirm('清空浏览器本地评论？')){localStorage.removeItem(KEY);seed();}};
  seed();
})();
</script></body></html>`;
}

try { main(); } catch (e) { console.error('[fatal]', e.stack || e.message || e); process.exitCode = 1; }
