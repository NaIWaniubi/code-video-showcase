/**
 * app/script/app.js — C2-06 剧本表格编辑器（浏览器端）。
 *
 * 单一数据源：state.spec。表格、校验、JSON 预览、总时长/帧数/段数全部从它派生；
 * 编辑只走 applyRowEdit()，不直接改 DOM 状态。
 */
import {
  specToRows,
  applyRowEdit,
  validateRows,
  specHash,
  specTotals,
  resolveStructure,
  COPY_LIMITS,
} from './model.mjs';
import { loadProject, loadProjectUrl, saveProject } from '/app/shared/project.mjs';
import { specToTimelineRows, applyTimelineEdit, timelineDirtySegments, describeTimelineEdit, unsupportedEdits } from '../timeline/model.mjs';
import { TRANSITIONS, isTransitionOff } from '../../templates/transitions.mjs';

const FIXTURE_URL = '/fixtures/mini-41s/spec.json';
const PROJECT_URL = '/api/project';

const state = {
  spec: null,
  original: null,
  source: '',
  dirty: new Set(),
  /** @type {Array<{rowId:string|null, field:string|null, code:string, message:string, level:string}>} */
  issues: [],
  projectId: null,
  selectedRow: null,
  saving: false,
};

const $ = (id) => document.getElementById(id);
const els = {
  tbody: $('tbody'),
  stats: $('stats'),
  formula: $('formula'),
  status: $('status'),
  issues: $('issues'),
  issueCount: $('issue-count'),
  json: $('json'),
  hash: $('hash'),
  empty: $('empty'),
  toast: $('toast'),
  timeline: $('timeline'),
  timelineSummary: $('timeline-summary'),
  dirtySummary: $('dirty-summary'),
  timelineError: $('timeline-error'),
  durationTarget: $('duration-target'),
  durationValue: $('duration-value'),
  transition: $('transition'),
  roundSelect: $('round-select'),
};

const COLUMNS = [
  { label: '#', cls: 'col-idx', value: (r) => String(r.index + 1), muted: true },
  { label: 'ID', cls: 'col-id mono tech', value: (r) => r.id },
  { label: '角色', value: (r) => r.role, badge: true },
  { label: '名称', field: 'name', value: (r) => r.name, text: true },
  { label: '起始秒', cls: 'col-num', value: (r) => r.start.toFixed(3), muted: true },
  { label: '时长', cls: 'col-num', value: (r) => r.duration.toFixed(3), muted: true },
  { label: 'first', field: 'first', value: (r) => r.first },
  { label: 'keyword', field: 'keyword', value: (r) => r.keyword },
  { label: 'recipe', field: 'recipe', cls: 'tech', value: (r) => r.recipe },
  { label: 't0', field: 't0', cls: 'col-num tech', value: (r) => r.t0 },
  { label: 'speed', field: 'speed', cls: 'col-num tech', value: (r) => r.speed },
];

const ROLE_LABEL = {
  opening: '开场', card: '卡片', scene: '画面', more: '更多', flash: '闪卡', ending: '结尾',
};

const editStack = window.CVSUI?.editStack;
const autosaver = window.CVSUI?.createAutosaver({
  save: (spec) => saveProject(spec, { projectId: state.projectId }),
  delay: 900,
  onStatus: (status) => {
    state.saving = status === 'saving';
    if (status === 'saving') setStatus('正在自动保存…');
    if (status === 'saved') setStatus(`已自动保存 · hash ${specHash(state.spec)}`, 'ok');
    if (status === 'error') setStatus('自动保存失败，请检查服务后点「保存到项目」', 'error');
  },
});

function commitEdit(next, label, record = true) {
  state.spec = next;
  if (record) editStack?.update(label, next);
  window.dispatchEvent(new CustomEvent('cvs:edit', { detail: { spec: next, label, source: 'script' } }));
  if (state.source === PROJECT_URL) autosaver?.schedule(next);
  $('btn-undo').disabled = !editStack?.canUndo();
  $('btn-redo').disabled = !editStack?.canRedo();
  render();
}

let toastTimer = null;
function toast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, 4200);
}

function setStatus(text, kind = '') {
  els.status.textContent = text;
  els.status.dataset.kind = kind;
}

function issueKey(rowId, field) {
  return `${rowId || '*'}:${field || '*'}`;
}

function renderTimeline() {
  const rows = specToTimelineRows(state.spec);
  const dirty = timelineDirtySegments(state.original, state.spec);
  const dirtySet = new Set(dirty.dirty);
  els.timeline.textContent = '';
  for (const row of rows) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `timeline-segment role-${row.role}${dirtySet.has(row.id) ? ' dirty' : ''}${state.selectedRow === row.id ? ' selected' : ''}`;
    button.dataset.segmentId = row.id;
    button.dataset.roundId = row.roundId || '';
    button.draggable = Boolean(row.roundId);
    button.setAttribute('role', 'listitem');
    button.style.flex = String(Math.max(row.frames, 1));
    button.title = `${row.name} · ${row.duration.toFixed(3)} 秒 · ${dirtySet.has(row.id) ? '将重渲' : '缓存可命中'}`;
    button.textContent = `${row.name} ${row.duration.toFixed(2)}s`;
    button.addEventListener('click', () => { state.selectedRow = row.id; renderTimeline(); });
    button.addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', row.roundId || ''));
    button.addEventListener('dragover', (event) => { if (row.roundId) event.preventDefault(); });
    button.addEventListener('drop', (event) => {
      event.preventDefault();
      const roundId = event.dataTransfer.getData('text/plain');
      const target = state.spec.rounds.findIndex((round) => String(round.id) === String(row.roundId));
      if (!roundId || target < 0 || roundId === row.roundId) return;
      applyEdit({ type: 'moveRound', roundId, toIndex: target }, '调整轮次顺序');
    });
    els.timeline.appendChild(button);
  }
  els.timelineSummary.textContent = `${rows.length} 段 · 总时长 ${specTotals(state.spec).duration.toFixed(3)} 秒`;
  els.dirtySummary.textContent = dirty.dirty.length || dirty.removed.length
    ? `预计重渲 ${dirty.dirty.length} 段${dirty.removed.length ? ` · 移除 ${dirty.removed.length} 段` : ''} · ${dirty.cached.length} 段沿用缓存`
    : '未修改 · 已构建母版可完整复用';
  const transition = isTransitionOff(state.spec.render?.transition) ? 'none' : state.spec.render.transition;
  if (document.activeElement !== els.transition) els.transition.value = transition;
  const previousRound = els.roundSelect.value;
  els.roundSelect.textContent = '';
  state.spec.rounds.forEach((round, index) => {
    const option = document.createElement('option');
    option.value = round.id;
    option.textContent = `${index + 1}. ${round.name || round.id}`;
    els.roundSelect.appendChild(option);
  });
  if ([...els.roundSelect.options].some((option) => option.value === previousRound)) els.roundSelect.value = previousRound;
}

function applyEdit(edit, label = describeTimelineEdit(edit)) {
  els.timelineError.hidden = true;
  try {
    commitEdit(applyTimelineEdit(state.spec, edit), label);
    setStatus(`${label} · 已自动保存`, 'ok');
  } catch (error) {
    els.timelineError.textContent = error.message;
    els.timelineError.hidden = false;
  }
}

function render() {
  if (!state.spec) return;
  const rows = specToRows(state.spec);
  state.issues = validateRows(state.spec);
  const totals = specTotals(state.spec);
  const st = resolveStructure(state.spec);
  const hash = specHash(state.spec);

  // 顶部统计（公式与 templates/spec.mjs specDuration 一致）
  els.stats.textContent =
    `总时长 ${totals.duration.toFixed(3)}s · ${totals.frames} 帧 · ${rows.length} 段 · ${totals.fps}fps · hash ${hash}`;
  const roundCount = Array.isArray(state.spec.rounds) ? state.spec.rounds.length : 0;
  els.formula.textContent =
    `D = ${st.opening} + ${roundCount}×${st.round} + ${st.moreCard} + ${st.flash.count}×${st.flash.each} + ${st.ending} = ${totals.nominal}s`;
  els.hash.textContent = hash;

  // 行级 issue 索引
  const byRow = new Map();
  const byCell = new Map();
  for (const issue of state.issues) {
    if (issue.rowId) byRow.set(issue.rowId, (byRow.get(issue.rowId) || 0) + 1);
    if (issue.rowId && issue.field) byCell.set(issueKey(issue.rowId, issue.field), issue);
  }

  els.tbody.textContent = '';
  for (const row of rows) {
    const tr = document.createElement('tr');
    tr.dataset.rowId = row.id;
    tr.dataset.role = row.role;
    if (byRow.has(row.id)) tr.classList.add('row-bad');

    for (const col of COLUMNS) {
      const td = document.createElement('td');
      if (col.cls) td.className = col.cls;

      const editable = col.field && row.editable.includes(col.field);
      if (editable) {
        td.classList.add('editable');
        td.dataset.field = col.field;
        td.tabIndex = 0; // 键盘可达：Tab 聚焦，Enter/F2 编辑
        td.title = `双击或 Enter 编辑 ${col.field}（${row.role} 行）`;
      }

      const raw = col.value(row);
      if (raw === null || raw === undefined || raw === '') {
        td.textContent = '—';
        td.classList.add('muted');
      } else {
        td.textContent = String(raw);
      }

      if (col.badge) {
        const span = document.createElement('span');
        span.className = `role role-${row.role}`;
        span.textContent = ROLE_LABEL[row.role] || String(raw);
        td.textContent = '';
        td.appendChild(span);
      }

      if (editable && state.dirty.has(`${row.id}:${col.field}`)) td.classList.add('dirty');
      if ((col.field === 'first' || col.field === 'keyword') && raw != null && [...String(raw)].length > COPY_LIMITS[col.field]) {
        td.classList.add('overflow');
        td.title = `文案溢出：${[...String(raw)].length} 字，建议不超过 ${COPY_LIMITS[col.field]} 字`;
      }

      const cellIssue = col.field ? byCell.get(issueKey(row.id, col.field)) : null;
      if (cellIssue) {
        td.classList.add('cell-bad');
        td.title = `[${cellIssue.code}] ${cellIssue.message}`;
      }
      tr.appendChild(td);
    }
    els.tbody.appendChild(tr);
  }

  // 校验面板
  els.issueCount.textContent = String(state.issues.length);
  els.issueCount.className = `badge ${state.issues.some((i) => i.level === 'error') ? 'bad' : state.issues.length ? 'warn' : 'ok'}`;
  els.issues.textContent = '';
  if (!state.issues.length) {
    const li = document.createElement('li');
    li.className = 'issue ok';
    li.textContent = '✓ 没有发现问题';
    els.issues.appendChild(li);
  } else {
    for (const issue of state.issues) {
      const li = document.createElement('li');
      li.className = `issue ${issue.level}`;
      if (issue.rowId) {
        li.dataset.rowId = issue.rowId;
        li.tabIndex = 0;
        li.title = '点击定位到该行';
      }
      const code = document.createElement('code');
      code.textContent = issue.code;
      const text = document.createElement('span');
      text.textContent = ` ${issue.rowId ? `${issue.rowId}${issue.field ? '.' + issue.field : ''} — ` : ''}${issue.message}`;
      li.append(code, text);
      els.issues.appendChild(li);
    }
  }

  els.json.textContent = JSON.stringify(state.spec, null, 2);
  els.empty.hidden = true;
  renderTimeline();
}

function beginEdit(td) {
  if (!td || td.querySelector('input')) return;
  const tr = td.closest('tr');
  const rowId = tr?.dataset.rowId;
  const field = td.dataset.field;
  if (!rowId || !field) return;
  const row = specToRows(state.spec).find((r) => r.id === rowId);
  if (!row) return;

  const input = document.createElement('input');
  input.className = 'cell-input';
  input.type = 'text';
  const raw = row[field];
  input.value = raw === null || raw === undefined ? '' : String(raw);
  if (field === 't0' || field === 'speed') input.inputMode = 'decimal';
  td.textContent = '';
  td.classList.add('editing');
  td.appendChild(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    if (!commit) {
      render();
      return;
    }
    try {
      commitEdit(applyRowEdit(state.spec, rowId, field, input.value), `修改 ${rowId}.${field}`);
      state.dirty.add(`${rowId}:${field}`);
      setStatus(`已修改 ${rowId}.${field} · 自动保存`, 'ok');
    } catch (err) {
      toast(String(err.message || err));
      render();
    }
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

async function copyJson() {
  const text = JSON.stringify(state.spec, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    toast('JSON 已复制到剪贴板');
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand && document.execCommand('copy');
    area.remove();
    toast(ok ? 'JSON 已复制到剪贴板' : '复制失败：浏览器拒绝了剪贴板权限');
  }
}

function downloadJson() {
  // R3-审计（RT-01）：当前表格若仍是示例片，直接下载等于拿示例覆盖自己编辑过的
  // project.spec.json —— 这是本界面唯一的编辑出口，必须二次确认。
  if (state.source === FIXTURE_URL && typeof window.confirm === 'function' &&
      !window.confirm('当前载入的是示例片（fixtures/mini-41s）。下载会把这份示例覆盖成仓库根的 project.spec.json，确定继续？')) {
    toast('已取消下载。想接着改自己的片，先点「载入仓库根的 project.spec.json」。');
    return;
  }
  const blob = new Blob([JSON.stringify(state.spec, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'project.spec.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`已下载 project.spec.json · hash ${specHash(state.spec)}`);
}

/** 载入统一项目会话；没有项目时回退到示例片。 */
async function loadProjectSpec() {
  try {
    const project = await loadProject({ fallback: FIXTURE_URL });
    state.spec = project.spec;
    state.original = JSON.parse(JSON.stringify(project.spec));
    state.source = project.source;
    state.projectId = project.projectId || null;
    if (state.projectId) window.CVSUI?.projectScope.set(state.projectId);
    editStack?.setInitial(state.spec);
    state.dirty.clear();
    render();
    setStatus(project.source === PROJECT_URL
      ? `已加载统一项目 · ${project.updatedAt || ''}`.trim()
      : `已加载示例片 ${project.source}`);
  } catch (err) {
    els.stats.textContent = '加载失败';
    els.empty.hidden = false;
    els.empty.textContent = `无法载入项目：${err.message}。可以先在示例上改，或去向导生成后保存。`;
    toast(`加载失败：${err.message}`);
  }
}

async function load(source = FIXTURE_URL) {
  try {
    const project = await loadProjectUrl(source);
    state.spec = project.spec;
    state.original = JSON.parse(JSON.stringify(project.spec));
    state.source = project.source;
    editStack?.setInitial(state.spec);
    state.dirty.clear();
    setStatus(`已加载 ${source}`);
    render();
  } catch (err) {
    els.stats.textContent = '加载失败';
    els.empty.hidden = false;
    els.empty.textContent = `无法加载 ${source}：${err.message}。请确认用 node app/ui/serve.mjs 启动，并从仓库根访问。`;
    toast(`加载失败：${err.message}`);
  }
}

async function saveCurrent() {
  if (!state.spec) return;
  try {
    const project = await saveProject(state.spec);
    state.spec = project.spec;
    state.original = JSON.parse(JSON.stringify(project.spec));
    state.source = PROJECT_URL;
    state.dirty.clear();
    render();
    setStatus(`已保存统一项目 · hash ${specHash(state.spec)}`);
    toast('已保存，其他工作台会读取同一份 project.spec.json');
  } catch (err) {
    toast(`保存失败：${err.message}`);
  }
}

// ── 事件 ────────────────────────────────────────────────────────────────────
els.tbody.addEventListener('dblclick', (e) => {
  const td = e.target.closest('td[data-field]');
  if (td) beginEdit(td);
});
// 键盘编辑：聚焦的单元格按 Enter/F2 进入编辑（与双击等价）。
els.tbody.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== 'F2') return;
  const td = e.target.closest('td[data-field]');
  if (td) { e.preventDefault(); beginEdit(td); }
});

function jumpToRow(li) {
  const tr = els.tbody.querySelector(`tr[data-row-id="${CSS.escape(li.dataset.rowId)}"]`);
  if (!tr) return;
  tr.scrollIntoView({ block: 'center', behavior: 'smooth' });
  tr.classList.add('flash');
  setTimeout(() => tr.classList.remove('flash'), 900);
}
els.issues.addEventListener('click', (e) => {
  const li = e.target.closest('li[data-row-id]');
  if (li) jumpToRow(li);
});
els.issues.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const li = e.target.closest('li[data-row-id]');
  if (li) { e.preventDefault(); jumpToRow(li); }
});

$('btn-load-spec').addEventListener('click', loadProjectSpec);
$('btn-save').addEventListener('click', saveCurrent);
$('btn-download').addEventListener('click', downloadJson);
$('btn-copy').addEventListener('click', copyJson);
$('btn-reset').addEventListener('click', () => commitEdit(JSON.parse(JSON.stringify(state.original)), '恢复原始'));
$('btn-undo').addEventListener('click', () => {
  const spec = editStack?.undo();
  if (spec) commitEdit(spec, '撤销', false);
});
$('btn-redo').addEventListener('click', () => {
  const spec = editStack?.redo();
  if (spec) commitEdit(spec, '重做', false);
});
$('btn-details').addEventListener('click', () => {
  const show = document.body.classList.toggle('show-tech');
  $('btn-details').setAttribute('aria-pressed', String(show));
});
$('apply-duration').addEventListener('click', () => applyEdit({ type: 'setDuration', target: els.durationTarget.value, duration: Number(els.durationValue.value) }));
els.durationTarget.addEventListener('change', () => {
  const values = { opening: state.spec.structure?.opening, round: state.spec.structure?.round, card: state.spec.structure?.card, more: state.spec.structure?.moreCard, flash: state.spec.structure?.flash?.each, ending: state.spec.structure?.ending };
  els.durationValue.value = String(values[els.durationTarget.value] ?? '');
});
els.transition.addEventListener('change', () => applyEdit({ type: 'setTransition', transition: els.transition.value }));
$('move-round').addEventListener('click', () => applyEdit({ type: 'moveRound', roundId: els.roundSelect.value, toIndex: 0 }));
$('delete-round').addEventListener('click', () => applyEdit({ type: 'deleteRound', roundId: els.roundSelect.value }));
for (const [id, label] of Object.entries(TRANSITIONS)) {
  const option = document.createElement('option');
  option.value = id;
  option.textContent = label.label;
  els.transition.appendChild(option);
}
const cut = document.createElement('option');
cut.value = 'none';
cut.textContent = '硬切（关闭）';
els.transition.appendChild(cut);

// 提示文案里带上限，避免用户猜
els.issues.title = `first ≤ ${COPY_LIMITS.first} 字，keyword ≤ ${COPY_LIMITS.keyword} 字`;

loadProjectSpec();
