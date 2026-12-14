/**
 * app.js — 评审页：轮询 job、展示成片/统计/spec、帧级评论。
 *
 * URL 参数：
 *   ?job=<id>                      必填才有内容；id 白名单 ^[a-z0-9-]+$
 *   ?project=<id>                  可选，限定多项目 job 作用域
 *   ?api=http://127.0.0.1:5190     API 基地址，默认本机 5190
 *
 * API job 评论持久化到 <job>/review.json；本地 out/master.mp4 回退到 localStorage。
 * 零外部资源。
 */

// 默认同源：评审服务器把 /jobs/* 与 /health 反代到 API（CORS 默认关闭，
// 跨源直 fetch 会被拦）。?api=http://… 仍可显式直连 API（需其开启 CORS）。
const DEFAULT_API = '';
const POLL_MS = 2000;
const TERMINAL = new Set(['done', 'failed', 'cancelled']);

const $ = (id) => document.getElementById(id);
const el = {
  empty: $('empty'),
  emptyReason: $('emptyReason'),
  jobLabel: $('jobLabel'),
  conn: $('conn'),
  video: $('video'),
  videoPlaceholder: $('videoPlaceholder'),
  videoPlaceholderText: $('videoPlaceholderText'),
  status: $('status'),
  exitCode: $('exitCode'),
  createdAt: $('createdAt'),
  startedAt: $('startedAt'),
  finishedAt: $('finishedAt'),
  statDuration: $('statDuration'),
  statFrames: $('statFrames'),
  statSegments: $('statSegments'),
  jobError: $('jobError'),
  jobErrorLinks: $('jobErrorLinks'),
  evidenceSummary: $('evidenceSummary'),
  log: $('log'),
  spec: $('spec'),
  specState: $('specState'),
  form: $('commentForm'),
  time: $('commentTime'),
  text: $('commentText'),
  formHint: $('formHint'),
  useCurrent: $('useCurrent'),
  list: $('commentList'),
  commentsEmpty: $('commentsEmpty'),
};

const params = new URLSearchParams(location.search);
const rawJob = (params.get('job') || '').trim();
let job = /^[a-z0-9-]{1,128}$/.test(rawJob) ? rawJob : '';
let project = (params.get('project') || '').trim();
const api = normalizeApi(params.get('api') || DEFAULT_API);

let comments = [];
let pollTimer = null;
let specLoaded = false;
let evidenceLoaded = false;
let commentsReady = false;
let commentsReadOnly = false;
let lastSpecPath = null;

// ── helpers ─────────────────────────────────────────────────────────────────

function normalizeApi(raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
  } catch { /* fall through */ }
  return DEFAULT_API;
}

function setConn(state, text) {
  el.conn.dataset.state = state;
  el.conn.textContent = text;
}

function statusLabel(status) {
  const map = {
    queued: '排队中',
    running: '编译中',
    done: '完成',
    failed: '失败',
    cancelled: '已取消',
    none: '—',
    unknown: '未知',
  };
  return map[status] || status || '—';
}

function setStatus(status) {
  el.status.dataset.status = status || 'none';
  el.status.textContent = statusLabel(status);
}

function formatDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatTime(t) {
  const totalMs = Math.max(0, Math.round((Number(t) || 0) * 1000));
  const m = Math.floor(totalMs / 60000);
  const s = Math.floor(totalMs / 1000) % 60;
  const ms = totalMs % 1000;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('timeout')), ms);
  return ac.signal;
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { Accept: 'application/json', ...(init.headers || {}) } });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  return { res, body, text };
}

function projectQuery() {
  return project ? `?project=${encodeURIComponent(project)}` : '';
}

async function resolveProject() {
  if (project) return;
  const { res, body } = await fetchJson('/api/projects', { cache: 'no-store', signal: timeoutSignal(8000) });
  if (!res.ok || !body?.active) throw new Error(body?.error || `项目解析失败 HTTP ${res.status}`);
  project = String(body.active);
}

// ── 评论存储 ────────────────────────────────────────────────────────────────

function commentsKey() {
  return job ? `cvs.review.${project || 'default'}.${job}` : null;
}

function commentsUrl(suffix = '') {
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return `${api}/jobs/${encodeURIComponent(job)}/comments${suffix}${query}`;
}

function parseLocalComments(raw, { forImport = false } = {}) {
  if (!raw) return [];
  const arr = JSON.parse(raw);
  if (!Array.isArray(arr)) return [];
  const valid = arr.filter((c) => c && Number.isFinite(Number(c.t)) && Number(c.t) >= 0 && typeof c.text === 'string' && c.text.trim());
  if (forImport && valid.length !== arr.length) throw new Error('legacy review contains invalid comment rows');
  const usedIds = new Set();
  return valid
    .map((c, index) => {
      let id = String(c.id || `c-${c.t}`);
      if (forImport) {
        id = id.replace(/[^a-zA-Z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 128) || `legacy-${index}`;
        while (usedIds.has(id)) id = `${id.slice(0, 120)}-${index}`;
      }
      usedIds.add(id);
      return {
        id,
        t: Number(c.t),
        text: String(c.text),
        createdAt: typeof c.createdAt === 'string' ? c.createdAt : null,
      };
    })
    .sort((a, b) => a.t - b.t);
}

function loadLocalComments() {
  const key = commentsKey();
  if (!key) return [];
  try {
    let raw = localStorage.getItem(key);
    if (!raw && job === 'master' && (project || 'default') === 'default') {
      raw = localStorage.getItem('cvs.review.master');
      if (raw) {
        try { localStorage.setItem(key, raw); } catch { /* keep legacy data readable even when quota is full */ }
      }
    }
    return parseLocalComments(raw);
  } catch {
    return [];
  }
}

function legacyJobCommentsKey() {
  return job && job !== 'master' ? `cvs.review.${job}` : null;
}

function loadLegacyJobComments() {
  const key = legacyJobCommentsKey();
  if (!key) return [];
  try { return parseLocalComments(localStorage.getItem(key), { forImport: true }); }
  catch { return []; }
}

function saveLocalComments() {
  const key = commentsKey();
  if (!key) return false;
  try {
    localStorage.setItem(key, JSON.stringify(comments));
    return true;
  } catch {
    return false;
  }
}

async function migrateLegacyJobComments(serverComments) {
  const key = legacyJobCommentsKey();
  if (!key || serverComments.length) return serverComments;
  const legacy = loadLegacyJobComments();
  if (!legacy.length) return serverComments;

  const imported = await fetchJson(commentsUrl('/import'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ comments: legacy }),
    signal: timeoutSignal(8000),
  });
  if (!imported.res.ok || !Array.isArray(imported.body?.comments) || imported.body.comments.length !== legacy.length) {
    throw new Error(imported.body?.error || `旧评论导入失败 HTTP ${imported.res.status}`);
  }
  for (const expected of legacy) {
    const actual = imported.body.comments.find((row) => row && row.id === expected.id);
    if (!actual || actual.t !== expected.t || actual.text !== expected.text) {
      throw new Error('导入响应与旧评论不一致，已保留原 localStorage 数据');
    }
  }

  // Do not trust the write response alone. Read the server projection back and
  // match every imported id/time/text before removing the user's old key.
  const verified = await fetchJson(commentsUrl(), { cache: 'no-store', signal: timeoutSignal(8000) });
  if (!verified.res.ok || !Array.isArray(verified.body?.comments)) {
    throw new Error(verified.body?.error || `旧评论校验失败 HTTP ${verified.res.status}`);
  }
  for (const expected of imported.body.comments) {
    const actual = verified.body.comments.find((row) => row && row.id === expected.id);
    if (!actual || actual.t !== expected.t || actual.text !== expected.text) {
      throw new Error('服务端未完整保存旧评论，已保留原 localStorage 数据');
    }
  }
  localStorage.removeItem(key);
  return verified.body.comments;
}

async function loadComments() {
  if (!job) return [];
  if (job === 'master') return loadLocalComments();
  const { res, body } = await fetchJson(commentsUrl(), { cache: 'no-store', signal: timeoutSignal(8000) });
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  const serverComments = Array.isArray(body?.comments) ? body.comments : [];
  try { return await migrateLegacyJobComments(serverComments); }
  catch (error) {
    const legacy = loadLegacyJobComments();
    if (!legacy.length) throw error;
    // A read-only review listener cannot accept the import POST. Keep the old
    // key and still show its comments, but disable mutations until a writable
    // API path completes and verifies the migration.
    commentsReadOnly = true;
    return legacy;
  }
}

async function createComment(comment) {
  if (commentsReadOnly) throw new Error('旧评论尚未导入服务端，当前为只读展示');
  if (job === 'master') {
    comments.push(comment);
    comments.sort((a, b) => a.t - b.t);
    if (!saveLocalComments()) {
      comments = comments.filter((row) => row.id !== comment.id);
      throw new Error('localStorage 不可用，评论未保存');
    }
    return comment;
  }
  const { res, body } = await fetchJson(commentsUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ t: comment.t, text: comment.text }),
    signal: timeoutSignal(8000),
  });
  if (!res.ok || !body?.comment) throw new Error(body?.error || `HTTP ${res.status}`);
  return body.comment;
}

async function deleteComment(id) {
  if (commentsReadOnly) throw new Error('旧评论尚未导入服务端，当前为只读展示');
  if (job === 'master') {
    const previous = comments;
    comments = comments.filter((row) => row.id !== id);
    if (!saveLocalComments()) {
      comments = previous;
      throw new Error('localStorage 不可用，删除未保存');
    }
    return;
  }
  const { res, body } = await fetchJson(commentsUrl(`/${encodeURIComponent(id)}`), {
    method: 'DELETE', signal: timeoutSignal(8000),
  });
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  comments = comments.filter((row) => row.id !== id);
}

/**
 * 导出 review.json（v2.4 / P1-13）：评论不能只活在这台浏览器的 localStorage 里，
 * 否则「审片意见」无法进入版本快照。这里只下载文件，不写服务器。
 * 把它放到 <outDir>/review.json，`cvs snapshot` 会一起收进 vNNN/。
 */
function exportReview() {
  const payload = {
    schema: 'cvs.review/v1',
    job: job || null,
    exportedAt: new Date().toISOString(),
    comments: comments.map((c) => ({ t: c.t, text: c.text, createdAt: c.createdAt })),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2) + '\n'], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'review.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  if (el.formHint) el.formHint.textContent = `已导出 ${comments.length} 条评论到 review.json；放进 <outDir>/ 后 cvs snapshot 会收进版本。`;
}

function renderComments() {
  el.list.textContent = '';
  for (const c of comments) {
    const li = document.createElement('li');
    li.className = 'comment';

    const head = document.createElement('div');
    head.className = 'commentHead';

    const timeBtn = document.createElement('button');
    timeBtn.type = 'button';
    timeBtn.className = 'timeChip';
    timeBtn.textContent = formatTime(c.t);
    timeBtn.title = '跳转到视频该时间';
    timeBtn.addEventListener('click', () => seekTo(c.t));

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'deleteBtn';
    del.textContent = '删除';
    del.setAttribute('aria-label', `删除 ${formatTime(c.t)} 处的评论`);
    del.addEventListener('click', async () => {
      del.disabled = true;
      try {
        await deleteComment(c.id);
        renderComments();
        el.formHint.textContent = '评论已删除。';
      } catch (error) {
        del.disabled = false;
        el.formHint.textContent = `删除失败：${error.message || error}`;
      }
    });

    head.append(timeBtn, del);

    const body = document.createElement('p');
    body.className = 'commentText';
    body.textContent = c.text;

    const meta = document.createElement('span');
    meta.className = 'commentMeta';
    meta.textContent = c.createdAt ? formatDate(c.createdAt) : '';

    li.append(head, body, meta);
    el.list.append(li);
  }
  el.commentsEmpty.hidden = comments.length > 0;
}

function seekTo(t) {
  const v = el.video;
  if (!v.getAttribute('src')) {
    el.formHint.textContent = '成片尚未就绪，无法跳转。';
    return;
  }
  const target = Math.max(0, Number(t) || 0);
  try {
    v.currentTime = target;
    v.play().catch(() => { /* autoplay may be blocked; keep the seek */ });
    v.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.formHint.textContent = `已跳到 ${formatTime(target)}。`;
  } catch {
    el.formHint.textContent = '跳转失败：视频尚未加载。';
  }
}

// ── job 渲染 ────────────────────────────────────────────────────────────────

function setVideo(jobId) {
  if (el.video.getAttribute('src')) return;
  el.video.src = `${api}/jobs/${encodeURIComponent(jobId)}/master.mp4${projectQuery()}`;
  el.video.load();
  el.videoPlaceholder.hidden = true;
}

el.video.addEventListener('error', () => {
  if (!el.video.getAttribute('src')) return;
  el.videoPlaceholder.hidden = false;
  el.videoPlaceholderText.textContent = '成片加载失败（master.mp4 可能尚未生成或 API 不可达）。';
});

function renderJob(info) {
  const status = info.status || 'unknown';
  setStatus(status);
  el.exitCode.textContent = info.exitCode === null || info.exitCode === undefined ? '—' : String(info.exitCode);
  el.createdAt.textContent = formatDate(info.createdAt);
  el.startedAt.textContent = formatDate(info.startedAt);
  el.finishedAt.textContent = formatDate(info.finishedAt);

  const st = info.stats || {};
  const duration = Number(st.duration);
  const frames = Number(st.frames);
  const segments = Number(st.segments);
  el.statDuration.textContent = st.duration != null && Number.isFinite(duration) ? `${duration.toFixed(3)} s` : '—';
  el.statFrames.textContent = st.frames != null && Number.isFinite(frames) ? String(frames) : '—';
  el.statSegments.textContent = st.segments != null && Number.isFinite(segments) ? String(segments) : '—';

  if (info.error || info.errorCode) {
    el.jobError.hidden = false;
    // 机器可读失败契约：错误码/阶段/失败段，比裸错误串更利于分流。
    const head = [info.errorCode, info.phase ? `phase=${info.phase}` : null].filter(Boolean).join(' · ');
    const segs = Array.isArray(info.failedSegments) && info.failedSegments.length
      ? `\n失败段：${info.failedSegments.join(', ')}` : '';
    el.jobError.textContent = `${head ? head + '\n' : ''}${info.error || ''}${segs}`;
    // 诊断产物链接（同源静态路径）：完整日志 / 阶段诊断 / error.json。
    el.jobErrorLinks.replaceChildren();
    for (const [label, p] of [['构建日志', info.logPath], ['阶段诊断', info.detailPath], ['error.json', info.errorPath]]) {
      if (!p) continue;
      const a = document.createElement('a');
      a.href = `/${p}`; a.target = '_blank'; a.rel = 'noopener';
      a.textContent = label;
      el.jobErrorLinks.append(a, ' ');
    }
  } else {
    el.jobError.hidden = true;
    el.jobError.textContent = '';
    el.jobErrorLinks.replaceChildren();
  }

  el.log.textContent = info.logTail ? info.logTail : '（暂无日志）';
  if (info.specPath) lastSpecPath = info.specPath;
  if (info.specPath && !specLoaded) loadSpec();

  if (status === 'done') {
    setVideo(info.id || job);
    if (!evidenceLoaded) loadEvidence();
  } else if (status === 'failed') {
    el.videoPlaceholder.hidden = false;
    el.videoPlaceholderText.textContent = '编译失败，见下方构建日志。';
  } else if (status === 'cancelled') {
    el.videoPlaceholder.hidden = false;
    el.videoPlaceholderText.textContent = '任务已取消。';
  } else {
    el.videoPlaceholder.hidden = false;
    el.videoPlaceholderText.textContent = status === 'running' ? '编译中，成片就绪后自动加载…' : '排队中…';
  }
}

function schedulePoll() {
  if (TERMINAL.has(el.status.dataset.status) || !job) return;
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, POLL_MS);
}

async function poll() {
  if (!job) return;
  try {
    const { res, body } = await fetchJson(`${api}/jobs/${encodeURIComponent(job)}${projectQuery()}`, {
      cache: 'no-store',
      signal: timeoutSignal(8000),
    });
    if (res.status === 404) {
      setConn('bad', 'job 不存在');
      setStatus('unknown');
      el.empty.hidden = false;
      el.emptyReason.textContent = `API 中找不到 job ${job}。确认 id 后刷新页面。`;
      return;
    }
    if (!res.ok) {
      // 服务器在但查询失败（5xx）：不能误导为「不可达」。
      setConn('bad', `API 返回 HTTP ${res.status}`);
      setStatus('unknown');
      el.empty.hidden = false;
      el.emptyReason.textContent = `API ${api} 响应 ${res.status}（服务在跑但查询出错）。看 API 终端日志排障；页面会继续重试。`;
      schedulePoll();
      return;
    }
    setConn('ok', `API ${api}`);
    renderJob(body || {});
    if (!TERMINAL.has((body && body.status) || '')) schedulePoll();
  } catch (e) {
    setConn('bad', 'API 不可达');
    setStatus('unknown');
    el.empty.hidden = false;
    // R3-审计（RT-10 F6）：失败文案只写 emptyReason，不再永久改写空态标题。
    el.emptyReason.textContent = `无法连接 ${api}：${e.message || e}。确认 \`node bin/cvs.mjs api\` 已启动；页面会自动重试。`;
    schedulePoll();
  }
}

async function loadSpec() {
  if (!job || specLoaded) return;
  specLoaded = true;
  el.specState.textContent = '加载中…';
  // 优先用 API 投影的 specPath（--outdir/--root 变体下猜路径会错）；兜底默认路径。
  const specUrl = lastSpecPath ? `/${lastSpecPath}` : (project && project !== 'default'
    ? `/projects/${encodeURIComponent(project)}/out/api/${encodeURIComponent(job)}/project.spec.json`
    : `/out/api/${encodeURIComponent(job)}/project.spec.json`);
  try {
    const res = await fetch(specUrl, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const spec = await res.json();
    el.spec.textContent = JSON.stringify(spec, null, 2);
    el.specState.textContent = lastSpecPath || `out/api/${job}/project.spec.json`;
  } catch (e) {
    el.specState.textContent = `spec 不可用：${e.message || e}`;
    el.spec.textContent = '—';
    specLoaded = false;
  }
}

async function loadEvidence() {
  if (!job || !el.evidenceSummary || evidenceLoaded) return;
  if (job === 'master') {
    el.evidenceSummary.textContent = '本地 out/master.mp4 没有 API job 证据摘要；可使用 cvs attest / verify 生成证书。';
    evidenceLoaded = true;
    return;
  }
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  try {
    const { res, body } = await fetchJson(`${api}/jobs/${encodeURIComponent(job)}/evidence${query}`, {
      cache: 'no-store', signal: timeoutSignal(8000),
    });
    if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
    const evidence = body?.evidence || {};
    const rows = [
      ['视频 QA', evidence.qaVideo],
      ['音频 QA', evidence.qaAudio],
      ['审美闸', evidence.taste],
      ['评分', evidence.score],
      ['Attestation', evidence.attestation],
    ];
    el.evidenceSummary.replaceChildren();
    for (const [label, value] of rows) {
      const item = document.createElement('div');
      item.className = `evidenceItem${value ? '' : ' evidenceItem--missing'}`;
      const name = document.createElement('strong');
      name.textContent = label;
      const detail = document.createElement('span');
      detail.textContent = value ? JSON.stringify(value).slice(0, 360) : '未生成';
      item.append(name, detail);
      el.evidenceSummary.appendChild(item);
    }
    evidenceLoaded = true;
  } catch (error) {
    el.evidenceSummary.textContent = `证据加载失败：${error.message || error}`;
  }
}

function setCommentsReady(ready) {
  commentsReady = ready;
  for (const control of el.form.querySelectorAll('input, textarea, button')) control.disabled = !ready;
}

// ── 表单 ────────────────────────────────────────────────────────────────────

el.useCurrent.addEventListener('click', () => {
  const v = el.video;
  if (!v.getAttribute('src') || !Number.isFinite(v.currentTime)) {
    el.formHint.textContent = '成片尚未就绪，先等编译完成。';
    return;
  }
  el.time.value = v.currentTime.toFixed(3);
  el.time.focus();
});

el.form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!job) {
    el.formHint.textContent = '没有 job 参数：请用 ?job=<id> 打开页面，评论才会保存。';
    el.time.focus();
    return;
  }
  if (!commentsReady) return;
  const t = Number(el.time.value);
  if (!Number.isFinite(t) || t < 0) {
    el.formHint.textContent = '时间码必须是不小于 0 的秒数。';
    el.time.focus();
    return;
  }
  const text = el.text.value.trim();
  if (!text) {
    el.formHint.textContent = '评论内容不能为空。';
    el.text.focus();
    return;
  }
  const submit = el.form.querySelector('button[type="submit"]');
  submit.disabled = true;
  el.formHint.textContent = '正在保存评论…';
  try {
    const saved = await createComment({
      id: (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : `c-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      t,
      text,
      createdAt: new Date().toISOString(),
    });
    if (!comments.some((comment) => comment.id === saved.id)) comments.push(saved);
    comments.sort((a, b) => a.t - b.t);
    renderComments();
    el.text.value = '';
    el.formHint.textContent = job === 'master'
      ? `已保存到本机浏览器（${formatTime(t)}）。`
      : `已保存到服务端 review.json（${formatTime(t)}）。`;
  } catch (error) {
    el.formHint.textContent = `保存失败：${error.message || error}`;
  } finally {
    submit.disabled = false;
  }
});

el.time.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    el.text.focus();
  }
});

const exportBtn = $('exportReview');
if (exportBtn) exportBtn.addEventListener('click', exportReview);

// ── boot ────────────────────────────────────────────────────────────────────

async function boot() {
  try {
    await resolveProject();
  } catch (error) {
    setCommentsReady(false);
    setConn('bad', '项目解析失败');
    el.empty.hidden = false;
    el.emptyReason.textContent = `无法确定当前项目，已停止加载评审数据以避免串项目：${error.message || error}`;
    return;
  }
  setCommentsReady(false);
  if (!job) {
    // 默认 build 产物可以直接评审，不要求用户理解 API job 工作流。
    try {
      const head = await fetch('/out/master.mp4', { method: 'HEAD', cache: 'no-store' });
      if (head.ok) {
        job = 'master';
        el.empty.hidden = true;
        el.jobLabel.textContent = 'master.mp4';
        el.video.src = '/out/master.mp4';
        el.video.load();
        el.videoPlaceholder.hidden = true;
        setStatus('done');
        setConn('ok', '本地 master.mp4');
        lastSpecPath = 'project.spec.json';
        comments = await loadComments();
        setCommentsReady(true);
        renderComments();
        el.formHint.textContent = '正在评审 out/master.mp4；评论保存在本机浏览器。';
        loadSpec();
        loadEvidence();
        return;
      }
    } catch { /* fall through to the job empty state */ }
    el.empty.hidden = false;
    el.emptyReason.textContent = rawJob
      ? `job 参数 "${rawJob}" 非法：只允许小写字母、数字与短横线。`
      : '当前地址没有 job 参数，也没有找到 out/master.mp4。先运行 cvs build，或通过 ?job=<id> 打开 API 任务。';
    el.jobLabel.textContent = '无 job';
    el.formHint.textContent = '未指定 job：可以试写评论，但不会保存。';
    setStatus('none');
    el.conn.dataset.state = 'idle';
    el.conn.textContent = '待连接';
    renderComments();
    return;
  }

  el.empty.hidden = true;
  el.jobLabel.textContent = `job ${job}`;
  el.videoPlaceholderText.textContent = '查询任务状态…';
  try {
    comments = await loadComments();
    setCommentsReady(!commentsReadOnly);
    el.formHint.textContent = commentsReadOnly
      ? '旧评论已只读展示；导入尚未完成，原 localStorage 数据已保留。请通过可写 API 完成迁移。'
      : '评论保存在服务端 review.json，可跨浏览器共享。';
  } catch (error) {
    comments = [];
    el.formHint.textContent = `评论加载失败：${error.message || error}`;
  }
  renderComments();
  setConn('idle', '连接中…');
  setStatus('queued');
  poll();
}

boot();
