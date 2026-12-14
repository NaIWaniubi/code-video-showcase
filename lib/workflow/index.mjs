/** Deterministic creative planner and workflow DAG. */
import { normalizeSpec, validateSpec } from '../../templates/spec.mjs';

export const WORKFLOW_TEMPLATES = Object.freeze([
  { id: 'product-launch', name: '产品发布', keywords: ['产品', '发布', 'launch', 'product', '新品'], pace: 'fast', shots: ['痛点钩子', '产品亮相', '核心能力', '使用场景', '行动号召'] },
  { id: 'explainer', name: '知识讲解', keywords: ['知识', '讲解', '教程', 'explain', 'tutorial', '科普'], pace: 'clear', shots: ['问题引入', '概念定义', '原理解析', '案例演示', '总结回顾'] },
  { id: 'brand-film', name: '品牌短片', keywords: ['品牌', '故事', 'brand', 'film', '愿景'], pace: 'cinematic', shots: ['氛围建立', '品牌起源', '价值主张', '用户影响', '品牌落版'] },
  { id: 'social-ad', name: '社交广告', keywords: ['广告', '促销', 'social', 'ad', '转化'], pace: 'punchy', shots: ['强钩子', '利益点', '证据展示', '限时激励', '立即行动'] },
]);

const NODE_TYPES = new Set(['brief', 'script', 'image', 'filter', 'video', 'compile', 'qa']);
const STYLE_HINTS = [
  ['cyber', 'cyber-neon', 'templates/cyber-pixel.html'],
  ['赛博', 'cyber-neon', 'templates/cyber-pixel.html'],
  ['像素', 'cyber-neon', 'templates/cyber-pixel.html'],
  ['极简', 'ice-minimal', 'templates/recipe-minimal.html'],
  ['minimal', 'ice-minimal', 'templates/recipe-minimal.html'],
  ['国风', 'celadon-paper', 'templates/recipe-guofeng.html'],
  ['水墨', 'celadon-paper', 'templates/recipe-inkwash.html'],
  ['paper', 'paper-journal', 'templates/recipe-editorial.html'],
  ['杂志', 'paper-journal', 'templates/recipe-editorial.html'],
];

function pickTemplate(brief) {
  const b = String(brief || '').toLowerCase();
  return WORKFLOW_TEMPLATES.find((t) => t.keywords.some((k) => b.includes(k))) || WORKFLOW_TEMPLATES[3];
}

function pickStyle(brief) {
  const b = String(brief || '').toLowerCase();
  return STYLE_HINTS.find(([k]) => b.includes(k)) || ['showcase', 'coral-noir', 'templates/segment.html'];
}

function platformFormat(platform) {
  if (platform === 'douyin' || platform === 'xiaohongshu') return { width: 1080, height: 1920, aspect: '9:16' };
  if (platform === 'square' || platform === 'wechat') return { width: 1080, height: 1080, aspect: '1:1' };
  return { width: 1920, height: 1080, aspect: '16:9' };
}

function buildSpec({ brief, duration, platform, style, audience, cta, template }) {
  const fmt = platformFormat(platform);
  const rounds = Math.max(2, Math.min(6, Math.round(duration / 6)));
  const opening = Math.max(1.5, Math.round(duration * 0.12 * 10) / 10);
  const ending = Math.max(1.5, Math.round(duration * 0.1 * 10) / 10);
  const moreCard = Math.max(0.8, Math.round(duration * 0.05 * 10) / 10);
  const flashCount = duration >= 20 ? 4 : 0;
  const flashTotal = flashCount * 0.25;
  const round = Math.round(((duration - opening - ending - moreCard - flashTotal) / rounds) * 100) / 100;
  const card = Math.max(0.6, Math.round(round * 0.28 * 100) / 100);
  const actualDuration = Math.round((opening + rounds * round + moreCard + flashTotal + ending) * 1000) / 1000;
  const title = String(brief || '未命名创作').slice(0, 24);
  const spec = {
    specVersion: 1,
    meta: {
      name: title, title, description: String(brief || '').slice(0, 120), tags: [template.id], brand: 'Your Brand',
      cta: cta || '了解更多', locale: 'zh-CN', audience: audience || 'general', source: 'workflow',
    },
    format: { ...fmt, fps: 30, duration: actualDuration },
    look: { mode: 'showcase', style: style[0], theme: style[1], accentOverride: null, motion: template.pace === 'cinematic' ? 'calm' : template.pace === 'punchy' ? 'dynamic' : 'standard', filters: [] },
    audio: { mood: template.pace === 'cinematic' ? 'restrained' : 'electronic', bpm: template.pace === 'punchy' ? 128 : 110, vo: null },
    structure: { opening, round, card, ending, moreCard, flash: { count: flashCount, each: 0.25 } },
    opening: { page: 'templates/segment.html', copy: { title, subtitle: String(brief || '').slice(0, 40) } },
    rounds: Array.from({ length: rounds }, (_, i) => ({
      id: `r${String(i + 1).padStart(2, '0')}`,
      name: template.shots[i % template.shots.length],
      card: { page: 'templates/big-card.html', first: ['看见', '理解', '相信', '行动'][i % 4], keyword: template.shots[i % template.shots.length].slice(0, 8) },
      style: { page: style[2], recipe: null, t0: 0.3, speed: 1.2, copy: { title: template.shots[i % template.shots.length], subtitle: `${audience || '用户'}价值 ${i + 1}` } },
    })),
    moreCard: { page: 'templates/big-card.html', first: '还有', keyword: '更多？' },
    flash: { page: 'templates/big-card.html', words: ['灵感', '画面', '节奏', '成片'] },
    ending: { page: 'templates/segment.html', copy: { title: cta || '现在开始', subtitle: 'Your Brand' } },
    script: null,
    assets: [],
    patches: [],
    render: { quality: 'master', preset: platform === 'douyin' ? 'douyin' : 'master', concurrency: 4, outDir: 'out', allowRemotePages: false },
  };
  return normalizeSpec(spec);
}

export function planWorkflow({ brief, duration = 30, platform = 'douyin', style = null, audience = null, cta = null } = {}) {
  if (typeof brief !== 'string' || !brief.trim()) {
    const e = new Error('brief is required'); e.code = 'E_WORKFLOW_BRIEF'; throw e;
  }
  duration = Math.max(6, Math.min(120, Number(duration) || 30));
  const template = pickTemplate(brief);
  const styleHint = pickStyle(style || brief);
  const shots = template.shots.map((title, i) => ({
    id: `shot-${i + 1}`, title, duration: Math.round((duration / template.shots.length) * 10) / 10,
    prompt: `${title}，${brief}，${styleHint[0]} 风格，电影级构图，主体清晰，留白安全`,
    copy: { title, subtitle: brief.slice(0, 40) },
  }));
  const spec = buildSpec({ brief, duration, platform, style: styleHint, audience, cta, template });
  const issues = validateSpec(spec);
  const errors = issues.filter((x) => x.level === 'error');
  if (errors.length) {
    const e = new Error(`generated spec invalid: ${errors.map((x) => `${x.code} ${x.path}`).join(', ')}`);
    e.code = 'E_WORKFLOW_SPEC'; e.issues = errors; throw e;
  }
  const nodes = [
    { id: 'brief', type: 'brief', title: '创意简报', status: 'done', inputs: { brief, audience, cta }, outputs: { template: template.id } },
    { id: 'script', type: 'script', title: '分镜脚本', status: 'done', inputs: { template: template.id }, outputs: { shots } },
    { id: 'images', type: 'image', title: '关键帧生成', status: 'ready', inputs: { prompts: shots.map((s) => s.prompt) }, outputs: {} },
    { id: 'grade', type: 'filter', title: '统一调色', status: 'blocked', inputs: { preset: 'teal-orange' }, outputs: {} },
    { id: 'motion', type: 'video', title: '运动与转场', status: 'blocked', inputs: { duration, fps: 30 }, outputs: {} },
    { id: 'compile', type: 'compile', title: '编译成片', status: 'blocked', inputs: { platform }, outputs: {} },
    { id: 'qa', type: 'qa', title: '质量验收', status: 'blocked', inputs: { strict: true }, outputs: {} },
  ];
  return {
    title: spec.meta.title,
    logline: String(brief).slice(0, 120),
    template: template.id,
    shots,
    prompts: shots.map((s) => s.prompt),
    assetQueries: [brief, `${styleHint[0]} texture`, `${audience || 'people'} lifestyle`],
    spec,
    workflow: {
      version: 1,
      name: `${template.name} · ${spec.meta.title}`,
      nodes,
      edges: [['brief', 'script'], ['script', 'images'], ['images', 'grade'], ['grade', 'motion'], ['motion', 'compile'], ['compile', 'qa']],
    },
  };
}

export function validateWorkflow(workflow) {
  const issues = [];
  if (!workflow || typeof workflow !== 'object' || !Array.isArray(workflow.nodes) || !Array.isArray(workflow.edges)) {
    return { ok: false, issues: [{ code: 'E_WORKFLOW_SHAPE', message: 'workflow must contain nodes[] and edges[]' }] };
  }
  const ids = new Set();
  for (const [i, n] of workflow.nodes.entries()) {
    if (!n || typeof n.id !== 'string' || !n.id) issues.push({ code: 'E_WORKFLOW_NODE_ID', path: `nodes[${i}].id`, message: 'node id is required' });
    else if (ids.has(n.id)) issues.push({ code: 'E_WORKFLOW_DUP', path: `nodes[${i}].id`, message: `duplicate node id: ${n.id}` });
    else ids.add(n.id);
    if (!NODE_TYPES.has(n?.type)) issues.push({ code: 'E_WORKFLOW_NODE_TYPE', path: `nodes[${i}].type`, message: `unknown node type: ${n?.type}` });
  }
  for (const [i, edge] of workflow.edges.entries()) {
    if (!Array.isArray(edge) || edge.length !== 2) { issues.push({ code: 'E_WORKFLOW_EDGE', path: `edges[${i}]`, message: 'edge must be [from,to]' }); continue; }
    if (!ids.has(edge[0]) || !ids.has(edge[1])) issues.push({ code: 'E_WORKFLOW_EDGE_REF', path: `edges[${i}]`, message: `unknown endpoint: ${edge.join(' -> ')}` });
  }
  if (!issues.length) {
    try { topoSort(workflow); }
    catch (e) { issues.push({ code: 'E_WORKFLOW_CYCLE', message: e.message }); }
  }
  return { ok: issues.length === 0, issues };
}

export function topoSort(workflow) {
  const nodes = new Map((workflow.nodes || []).map((n) => [n.id, n]));
  const indeg = new Map([...nodes.keys()].map((id) => [id, 0]));
  const adj = new Map([...nodes.keys()].map((id) => [id, []]));
  for (const [a, b] of workflow.edges || []) {
    if (!nodes.has(a) || !nodes.has(b)) continue;
    adj.get(a).push(b); indeg.set(b, indeg.get(b) + 1);
  }
  const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id).sort();
  const out = [];
  while (queue.length) {
    const id = queue.shift(); out.push(id);
    for (const next of adj.get(id) || []) {
      indeg.set(next, indeg.get(next) - 1);
      if (indeg.get(next) === 0) { queue.push(next); queue.sort(); }
    }
  }
  if (out.length !== nodes.size) {
    const e = new Error('workflow contains a cycle'); e.code = 'E_WORKFLOW_CYCLE'; throw e;
  }
  return out;
}
