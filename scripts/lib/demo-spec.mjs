/**
 * demo-spec.mjs — `cvs demo` 的演示片组合器（纯函数，可单测）。
 *
 * 把「导演演示集」的一个风格排成一段最短可播的 spec：
 *   单轮 card+style（或双轮，长片时），时长正好闭合（D 公式）。
 */
import { stylePageFor } from '../../templates/style-pages.mjs';
import { STYLE_IDS } from '../../scripts/nl2spec.mjs';

/** 中文展示名（V2 低分画风全部补全；未知 id 仍在调用前被拒绝）。 */
const LABEL_FALLBACK = {
  'three-d': '等距产品动画',
  'ink-wash': '水墨山水',
  vertical: '竖屏叙事',
  fractal: '分形深渊',
  terrain: '高程地貌',
  skeleton: '骨骼绑定',
  wireframe: '白模线框', firework: '粒子喷泉', network: '网络脉冲',
  generative: '生成式画面',
};

/** 与画风内容直接相关的副题，禁止把原始 style id 印到画面上。 */
const STYLE_SUBTITLE = {
  'three-d': '金属 · 玻璃 · 哑光 / 轨道机位与浅景深',
  'ink-wash': '墨分五色 · 湿笔晕染 · 手卷横移',
  vertical: '9:16 原生构图 · 拇指热区 · 平台安全区',
  fractal: 'Mandelbrot 迭代 · 指数推镜 · 倍率读数',
  terrain: '高程层染 · 山体抬升 · 剖面鸟瞰',
  skeleton: '全身比例 · 解剖标注 · 双骨 IK 与关键帧',
  wireframe: '透视体量 · 线框结构 · 空间推入',
  firework: '弹道升空 · 齐射编排 · 重力余烬',
  network: '节点连接 · 脉冲传播 · 拓扑叙事',
  generative: '种子化流场 · 规则涌现 · 参数显影',
};

/** 内容相关大字卡；不再所有画风都用“想 / 看片？”。 */
const STYLE_CARD_COPY = {
  'three-d': ['让材质', '自己说话'],
  'ink-wash': ['一笔', '成山水'],
  vertical: ['向上', '讲故事'],
  fractal: ['向深处', '再一步'],
  terrain: ['把数学', '抬成山'],
  skeleton: ['让关节', '驱动动作'],
  wireframe: ['先看', '结构'],
  firework: ['让夜空', '开花'],
  network: ['连接', '就是内容'],
  generative: ['规则', '长成画面'],
};

/** 默认主题：按风格选暗底主视觉（与 nl2spec 的默认主题一致）。 */
const DEFAULT_THEME = {
  wireframe: 'cyber-neon', skeleton: 'coral-noir', fractal: 'celadon-paper',
  firework: 'cyber-neon', terrain: 'blueprint-stone', network: 'blueprint-stone',
  generative: 'cyber-neon',
};

/**
 * @param {string} styleId 风格 id（必须命中 STYLE_IDS）
 * @param {{seconds?:number, theme?:string|null, brand?:string}} opts
 */
export function composeDemoSpec(styleId, { seconds = 6, theme = null, brand = 'DEMO' } = {}) {
  if (!STYLE_IDS.includes(String(styleId))) {
    throw Object.assign(new Error(`unknown style "${styleId}"`), { code: 'E_UNKNOWN_STYLE' });
  }
  const T = Math.max(4, Math.min(30, Number(seconds) || 6));
  const page = stylePageFor(styleId);
  const label = LABEL_FALLBACK[styleId] || STYLE_SUBTITLE[styleId] || String(styleId);
  const subtitle = STYLE_SUBTITLE[styleId] || `${label} · ${T}s`;
  const [first, keyword] = STYLE_CARD_COPY[styleId] || ['看见', label];
  const rounds = T >= 9 ? 2 : 1;
  // 组件：开场占 16%、卡占 15%（夹在 1–2）、余量给 style
  const open = Math.max(1, Math.min(3, Math.round(T * 0.16)));
  const card = Math.max(1, Math.min(2, Math.round(T * 0.15)));
  const more = 1;
  const ending = Math.max(1, Math.min(3, Math.round(T * 0.14)));
  const styleSec = Math.max(2, Number(((T - open - ending - more - rounds * card) / rounds).toFixed(2)));
  // 总时长由组件实算（闭合，不匹配不硬凑）
  const total = Number((open + rounds * (card + styleSec) + more + ending).toFixed(2));
  const roundsList = Array.from({ length: rounds }, (_, i) => ({
    id: `r${String(i + 1).padStart(2, '0')}`,
    name: label,
    card: { page: 'templates/big-card.html', layout: 0, first, keyword },
    style: { page, t0: 0.35, speed: 1, copy: { title: label, subtitle } },
  }));
  return {
    specVersion: 1,
    meta: { name: `demo-${styleId}`, brand, cta: '开始', locale: 'zh-CN' },
    format: { width: 1920, height: 1080, fps: 30, aspect: '16:9', duration: total },
    look: { mode: 'showcase', style: String(styleId), theme: theme || DEFAULT_THEME[styleId] || 'coral-noir' },
    audio: { mood: 'electronic', bpm: 120 },
    structure: {
      opening: open, rounds, round: Number((card + styleSec).toFixed(2)), card, moreCard: more,
      ending,
      flash: { count: 0, each: 0.5 },
    },
    opening: { page: 'templates/segment.html', name: '开场' },
    rounds: roundsList,
    moreCard: { page: 'templates/big-card.html', first: '更多', keyword: '玩法？' },
    flash: { page: 'templates/segment.html' },
    ending: { page: 'templates/segment.html', name: '收尾' },
    _meta: { engine: 'demo-spec/1', styleId, seconds: T, totalDuration: total },
  };
}