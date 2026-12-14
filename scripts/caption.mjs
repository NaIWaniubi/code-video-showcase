#!/usr/bin/env node
/**
 * caption.mjs — `cvs caption`：本地词级字幕（S4-1）。
 *
 *   cvs caption <audio|video> [--model large-v3] [--device auto|cpu|cuda]
 *               [--language zh|en|auto] [--out f] [--force]
 *   cvs caption --apply <captions.json> --into <spec.json> [--replace-vo]
 *
 * 确定性纪律：ASR 每次产 caption JSON（键 = sha256(media|model|device|language)），
 * 同输入同参数直接复用缓存——非确定的识别被挡在「一次性产文件」之外；文件进
 * spec 后随 segmentHash 固化，构建依旧可复现。--into 把 segments 映射进
 * audio.vo（含词级 words[]），供旁白/字幕与 QA 词对齐消费。
 * 外部后端（Concat MCP / VoiceStudio 等）永远是子进程协议隔离，不引入依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/is-main.mjs';
import { parseStrict, rejectUnknown } from './lib/strict-flags.mjs';
import { createDeadline, createSignalScope, runProcess } from './lib/process-tree.mjs';
import { writeFileAtomic } from './lib/atomic.mjs';
import { captionSourceFromDoc, sha256File } from './lib/voice-assets.mjs';
import { normalizeSubtitleStyle, renderAss, renderSrt as renderStyledSrt, renderVtt as renderStyledVtt } from './subtitle-style.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PROG = 'node scripts/caption.mjs';
const KNOWN = new Set(['model', 'device', 'language', 'out', 'force', 'apply', 'into', 'replace-vo', 'json', 'help', 'from-vo', 'srt', 'vtt', 'ass', 'style', 'asset-id', 'provenance', 'beam', 'vad', 'timeout', 'timeout-ms']);
const VALUE_FLAGS = new Set(['model', 'device', 'language', 'out', 'apply', 'into', 'from-vo', 'srt', 'vtt', 'ass', 'style', 'asset-id', 'provenance', 'beam', 'vad', 'timeout', 'timeout-ms']);
const ASR_ADAPTER_VERSION = 'fw-word-v2';

const sha256 = (p) => sha256File(p);

/** 词级 ASR 文档 → SRT（默认保持 legacy 字节；windowsSafe 输出 BOM+CRLF）。 */
export function toSrt(doc, { windowsSafe = false } = {}) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const tc = (s) => { const ms = Math.round(s * 1000); return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`; };
  const text = (value) => String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
  const newline = windowsSafe ? '\r\n' : '\n';
  const body = (doc.segments || []).map((s, i) => `${i + 1}${newline}${tc(s.start)} --> ${tc(s.end)}${newline}${text(s.text)}${newline}`).join(newline);
  return (windowsSafe ? '\uFEFF' : '') + body + newline;
}
/** SRT → WebVTT：只改时间戳的毫秒分隔符（证伪 F7：旧版 replace(/,/g,'.') 把
 *  字幕正文里的英文逗号全改成句点——"Hello, world" 变 "Hello. world"）。 */
export function toVtt(doc) { return 'WEBVTT\n\n' + toSrt(doc).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2'); }

export function captionCacheKey(mediaSha256, { model = 'large-v3', device = 'auto', language = 'auto', beam = 5, vad = true, engineVersion = ASR_ADAPTER_VERSION } = {}) {
  return crypto.createHash('sha256').update(JSON.stringify({ mediaSha256, model, device, language, beam, vad: !!vad, engineVersion })).digest('hex').slice(0, 24);
}

export function voToCaptionDoc(spec) {
  const vo = Array.isArray(spec?.audio?.vo) ? spec.audio.vo.filter((row) => row && String(row.text || '').trim()) : [];
  if (!vo.length) throw new Error('E_CAPTION_VO: spec has no audio.vo transcript; refusing to use plan copy as narration');
  return {
    engine: 'cvs-vo',
    mediaSha256: vo.find((row) => row.source?.sha256)?.source.sha256 || null,
    segments: vo.map((row) => {
      const start = Number(row.start) || 0;
      const end = start + Math.max(0.001, Number(row.duration) || 0);
      return {
        start, end, text: String(row.text),
        words: Array.isArray(row.words) ? row.words.map((word) => ({
          w: String(word.w ?? ''), t0: Number(word.t0), t1: Number(word.t1),
          ...(word.probability != null ? { probability: Number(word.probability) } : {}),
        })).filter((word) => word.w) : [],
      };
    }),
  };
}

function boundSource(spec, doc, assetId) {
  if (!/^[a-f0-9]{64}$/i.test(String(doc.mediaSha256 || ''))) return null;
  const assets = Array.isArray(spec.assets) ? spec.assets : [];
  const matches = assets.filter((item) => item.kind === 'audio'
    && (item.hash === doc.mediaSha256 || item.meta?.sha256 === doc.mediaSha256));
  const asset = assetId ? matches.find((item) => item.id === assetId) : (matches.length === 1 ? matches[0] : null);
  if (!asset || (assetId && asset.id !== assetId)) return null;
  const assetHash = asset.hash || asset.meta?.sha256 || null;
  if (!assetHash || assetHash !== doc.mediaSha256) return null;
  return {
    kind: 'asset', assetId: asset.id, path: asset.path, sha256: assetHash,
    engine: asset.meta?.backend || asset.source || null, model: asset.meta?.model || null,
    ...(doc.engineVersion ? { asrEngineVersion: doc.engineVersion } : {}),
    license: asset.meta?.license || 'user-provided',
  };
}

function validSegment(segment) {
  const start = Number(segment?.start);
  const end = Number(segment?.end);
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start && typeof segment?.text === 'string';
}

function validWord(word, segment) {
  const t0 = Number(word?.t0);
  const t1 = Number(word?.t1);
  const start = Number(segment?.start);
  const end = Number(segment?.end);
  return String(word?.w || '').trim() && Number.isFinite(t0) && Number.isFinite(t1)
    && t0 >= start && t1 <= end && t1 >= t0;
}

function validSegmentWords(segment) {
  if (!Array.isArray(segment.words)) return true;
  let previousEnd = -Infinity;
  for (const word of segment.words) {
    if (!validWord(word, segment) || Number(word.t0) < previousEnd - 0.02) return false;
    previousEnd = Number(word.t1);
  }
  return true;
}

function validCaptionDoc(doc, mediaSha256 = null) {
  return Boolean(doc && doc.status === 'ok' && doc.available === true
    && (!mediaSha256 || doc.mediaSha256 === mediaSha256)
    && Array.isArray(doc.segments)
    && doc.segments.every((segment) => validSegment(segment) && validSegmentWords(segment)));
}

function nextBackupPath(file) {
  const base = String(file);
  if (!fs.existsSync(base)) return base;
  for (let i = 1; i < 1000; i++) {
    const candidate = `${base}.${i}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error('E_ASR_BACKUP: no free backup slot');
}

function writeVoCaptions(specPath, args) {
  let spec;
  try { spec = JSON.parse(fs.readFileSync(path.resolve(specPath), 'utf8')); }
  catch (error) { console.error(`[error] [E_ASR_PARSE] spec 不可读: ${String(error.message).slice(0, 160)}`); process.exit(2); }
  let doc;
  try { doc = voToCaptionDoc(spec); }
  catch (error) { console.error(`[error] ${error.message}`); process.exit(12); }
  let style = {};
  if (args.style) {
    try { style = JSON.parse(fs.readFileSync(path.resolve(String(args.style)), 'utf8')); }
    catch (error) { console.error(`[error] [E_CAPTION_STYLE] ${String(error.message).slice(0, 160)}`); process.exit(2); }
  }
  style = normalizeSubtitleStyle(style);
  const base = path.dirname(path.resolve(specPath));
  const srtPath = path.resolve(String(args.srt || path.join(base, 'master.srt')));
  const vttPath = path.resolve(String(args.vtt || path.join(base, 'master.vtt')));
  const assPath = args.ass ? path.resolve(String(args.ass)) : null;
  fs.mkdirSync(path.dirname(srtPath), { recursive: true });
  fs.mkdirSync(path.dirname(vttPath), { recursive: true });
  fs.writeFileSync(srtPath, renderStyledSrt(doc, style));
  fs.writeFileSync(vttPath, renderStyledVtt(doc, style));
  if (assPath) { fs.mkdirSync(path.dirname(assPath), { recursive: true }); fs.writeFileSync(assPath, renderAss(doc, style)); }
  if (args.json) process.stdout.write(JSON.stringify({ ok: true, source: 'audio.vo', srt: srtPath, vtt: vttPath, ass: assPath, segments: doc.segments.length }) + '\n');
  else console.error(`[caption] ${doc.segments.length} VO cues · srt=${srtPath} · vtt=${vttPath}${assPath ? ` · ass=${assPath}` : ''}`);
  process.exit(0);
}

async function asrRuntimeVersion(py, { signal, deadline } = {}) {
  const probe = await runProcess(py, [path.join(HERE, 'asr_whisper.py'), '--media', '__probe__', '--probe'], {
    encoding: 'utf8', signal, windowsHide: true,
    timeoutMs: Math.min(30000, deadline?.remaining() ?? 30000),
    maxBuffer: 4 * 1024 * 1024,
  });
  if (probe.status !== 0) return ASR_ADAPTER_VERSION;
  try {
    const doc = JSON.parse(String(probe.stdout || '{}'));
    return `${ASR_ADAPTER_VERSION}:${doc.engineVersion || 'unknown'}:${doc.ctranslate2Version || 'unknown'}`;
  } catch { return ASR_ADAPTER_VERSION; }
}

function parseTimeoutMs(args) {
  const raw = args['timeout-ms'] ?? args.timeout;
  if (raw == null) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.error('[error] [E_ARG] --timeout/--timeout-ms must be a positive integer in milliseconds');
    process.exit(2);
  }
  return value;
}

function cancellationExit(error, getSignalReason) {
  if (error?.code === 'ETIMEDOUT') {
    console.error(`[error] [E_ASR_TIMEOUT] ${error.message}`);
    return 124;
  }
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
    const reason = getSignalReason?.() || error?.cause?.signal || error?.cause || 'SIGINT';
    console.error(`[error] [E_ASR_CANCELLED] ${reason}`);
    return reason === 'SIGTERM' ? 143 : 130;
  }
  throw error;
}

async function main(signal, getSignalReason) {
  const argv = process.argv.slice(2);
  const { args, unknown } = parseStrict(argv, KNOWN);
  if (unknown.length) rejectUnknown(PROG, unknown, KNOWN);
  let mediaArg = '';
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      if (VALUE_FLAGS.has(token.slice(2))) i++;
      continue;
    }
    mediaArg = token;
    break;
  }

  if (args.help || (!mediaArg && !args.apply && !args['from-vo'])) {
    console.log(`Usage:
  node scripts/caption.mjs <audio|video> [--model large-v3] [--device auto] [--language auto] [--out f] [--force] [--timeout ms]
  node scripts/caption.mjs --apply <captions.json> --into <spec.json> [--replace-vo]
  node scripts/caption.mjs --from-vo <spec.json> [--srt master.srt] [--vtt master.vtt] [--ass master.ass] [--style style.json]
Cache: out/captions/<sha256(media|model|device|lang|beam|vad|adapter)>.json — 同输入复用；--force 重识别。
Long ASR runs are cancellable with Ctrl+C/SIGTERM; --timeout is a wall-clock budget in milliseconds.`);
    process.exit(args.help ? 0 : 2);
  }

  if (args['from-vo']) writeVoCaptions(String(args['from-vo']), args);

  // ── --apply：captions.json → spec.audio.vo ──
  if (args.apply) {
    if (!args.into) { console.error('[error] [E_ARG] --apply 需要 --into <spec.json>'); process.exit(2); }
    let doc, specRaw;
    try { doc = JSON.parse(fs.readFileSync(path.resolve(String(args.apply)), 'utf8')); }
    catch (e) { console.error(`[error] [E_ASR_PARSE] captions 不可读: ${String(e.message).slice(0, 160)}`); process.exit(2); }
    try { specRaw = JSON.parse(fs.readFileSync(path.resolve(String(args.into)), 'utf8')); }
    catch (e) { console.error(`[error] [E_ASR_PARSE] spec 不可读: ${String(e.message).slice(0, 160)}`); process.exit(2); }
    if (!Array.isArray(doc.segments)) { console.error('[error] [E_ASR_PARSE] captions 缺 segments[]'); process.exit(2); }
    if (!doc.segments.every((segment) => validSegment(segment) && validSegmentWords(segment))) {
      console.error('[error] [E_ASR_PARSE] captions 含非法时间戳或词级时间戳'); process.exit(2);
    }
    specRaw.audio = specRaw.audio || {};
    const source = boundSource(specRaw, doc, args['asset-id']);
    if (!source) { console.error('[error] [E_VOICE_ASSET] --apply 需要唯一且哈希一致的 audio 资产；传 --asset-id 或先导入资产'); process.exit(2); }
    const voNew = doc.segments.map((s) => ({
      text: String(s.text || ''), start: +Number(s.start).toFixed(3),
      duration: Math.max(0.01, +(Number(s.end) - Number(s.start)).toFixed(3)),
      ...(source ? { source } : {}),
      ...(Array.isArray(s.words) && s.words.length ? { words: s.words.map((w) => ({
        w: String(w.w ?? ''), t0: +Number(w.t0).toFixed(3), t1: +Number(w.t1).toFixed(3),
        ...(w.probability != null ? { probability: +Number(w.probability).toFixed(4) } : {}),
      })) } : {}),
    })).filter((v) => v.text);
    if (!voNew.length) { console.error('[error] [E_ASR_PARSE] captions.segments 全空文本'); process.exit(2); }
    if (specRaw.audio.vo && specRaw.audio.vo.length && !args['replace-vo']) {
      console.error(`[error] [E_VO_CONFLICT] spec.audio.vo 已有 ${specRaw.audio.vo.length} 行；确认覆盖请加 --replace-vo`);
      process.exit(10);
    }
    specRaw.audio.vo = voNew;
    // Hashed spec keeps only stable provenance. Wall-clock audit data lives in a
    // sidecar so re-running --apply cannot invalidate every segment cache.
    specRaw.audio.captionSource = captionSourceFromDoc(doc);
    const provenancePath = path.resolve(String(args.provenance || String(args.into) + '.caption-provenance.json'));
    fs.mkdirSync(path.dirname(provenancePath), { recursive: true });
    fs.writeFileSync(provenancePath, JSON.stringify({
      schema: 'cvs.caption-provenance/v1', appliedAt: new Date().toISOString(),
      source: specRaw.audio.captionSource, voRows: voNew.length,
    }, null, 2) + '\n');
    const bak = nextBackupPath(String(args.into) + '.bak');
    fs.copyFileSync(path.resolve(String(args.into)), bak, fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(path.resolve(String(args.into)), JSON.stringify(specRaw, null, 2) + '\n');
    console.error(`[caption] ${voNew.length} 行（含词级 ${voNew.filter((v) => v.words).length} 行）→ ${args.into}（备份 ${path.basename(bak)}）`);
    process.exit(0);
  }

  // ── 识别主路 ──
  const timeoutMs = parseTimeoutMs(args);
  const deadline = createDeadline(timeoutMs);
  const media = path.resolve(mediaArg);
  if (!fs.existsSync(media)) { console.error(`[error] [E_CAPTION_MEDIA] no such file: ${media}`); process.exit(2); }
  const model = String(args.model || 'large-v3');
  const device = String(args.device || 'auto');
  const language = String(args.language || 'auto');
  const beam = Number(args.beam || 5);
  const vad = args.vad == null ? true : String(args.vad) !== 'off';
  const cacheDir = path.join(ROOT, 'out', 'captions');
  fs.mkdirSync(cacheDir, { recursive: true });
  const py = process.env.PYTHON || 'python';
  let runtimeVersion;
  try { runtimeVersion = await asrRuntimeVersion(py, { signal, deadline }); }
  catch (error) { process.exit(cancellationExit(error, getSignalReason)); }
  const mediaSha256 = sha256(media);
  const key = captionCacheKey(mediaSha256, { model, device, language, beam, vad, engineVersion: runtimeVersion });
  const cachePath = path.join(cacheDir, `${key}.json`);
  const srtPath = path.join(cacheDir, `${key}.srt`);
  const vttPath = path.join(cacheDir, `${key}.vtt`);

  let doc = null;
  if (fs.existsSync(cachePath) && !args.force) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (validCaptionDoc(cached, mediaSha256)) {
        doc = cached;
        console.error(`[caption] 缓存命中 ${path.basename(cachePath)}（--force 重识别）`);
      } else {
        console.error(`[caption] 缓存无效，重新识别 ${path.basename(cachePath)}`);
      }
    } catch { doc = null; }
  }
  if (!doc) {
    let r;
    try {
      r = await runProcess(py, [path.join(HERE, 'asr_whisper.py'), '--media', media, '--model', model, '--device', device, '--language', language, '--beam', String(beam), '--vad', vad ? 'on' : 'off'], {
        encoding: 'utf8', signal, windowsHide: true,
        timeoutMs: deadline.remaining() ?? 3600000,
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (error) { process.exit(cancellationExit(error, getSignalReason)); }
    if (r.status === 2) { console.error('[error] [E_ASR_ENV] ASR 环境缺失（详见上方 python 侧指引）'); process.exit(14); }
    if (r.status !== 0) { console.error(`[error] [E_ASR_RUN] ASR 失败 exit=${r.status}：${String(r.stderr || '').slice(-300)}`); process.exit(13); }
    try { doc = JSON.parse(String(r.stdout || '')); } catch (e) { console.error(`[error] [E_ASR_PARSE] ${String(e.message).slice(0, 160)}`); process.exit(13); }
    if (doc && !doc.mediaSha256) doc.mediaSha256 = mediaSha256;
    if (!validCaptionDoc(doc, mediaSha256)) { console.error('[error] [E_ASR_PARSE] ASR 输出契约或媒体哈希不匹配'); process.exit(13); }
    writeFileAtomic(cachePath, JSON.stringify(doc, null, 1) + '\n');
    console.error(`[caption] 新识别 ${doc.segments?.length ?? 0} 段 → ${path.basename(cachePath)}`);
  }
  writeFileAtomic(srtPath, toSrt(doc));
  writeFileAtomic(vttPath, toVtt(doc));
  if (args.out) {
    const outPath = path.resolve(String(args.out));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileAtomic(outPath, fs.readFileSync(srtPath));
  }
  console.error(`[caption] ${doc.segments?.length ?? 0} 段 · lang=${doc.language} · srt=${srtPath}`);
  console.error(`[caption] 接入 spec：cvs caption --apply ${cachePath} --into <spec.json>`);
  if (args.json) process.stdout.write(JSON.stringify({ ok: true, json: cachePath, srt: srtPath, vtt: vttPath, segments: doc.segments?.length ?? 0 }) + '\n');
}

const ENTRY = isMainModule(import.meta.url);
if (ENTRY) {
  const scope = createSignalScope();
  main(scope.signal, () => scope.reason)
    .then((code) => { process.exitCode = code ?? 0; })
    .catch((error) => { console.error(`[error] ${error.message || error}`); process.exitCode = 2; })
    .finally(() => scope.dispose());
}
