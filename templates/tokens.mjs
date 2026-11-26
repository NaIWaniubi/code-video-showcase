/**
 * tokens.mjs — 排版 token（v2.4 / P1-06）。
 *
 * 一个片子里的 13 个配方页以前各写各的字阶和页边距：`H*0.09`、`H*0.13`、
 * `min(W*0.13,H*0.115)`……连起来看「像 11 个人拼的」。这里把两件事变成唯一真值：
 *
 *   1. 4 级字阶（按画布短边归一）：display / title / body / caption
 *   2. 单一安全区 safe(W,H)：左右相等，横竖屏同一套比例
 *
 * 页面只 import 这两个函数；具体字号仍可 fitTextSize 收缩，但**上限**来自 token。
 * 设计意图：允许为长标题降级，不允许每个页面自己定义「标题应该多大」。
 */

/** 字阶：相对画布短边（min(W,H)）的比例。 */
export const TYPE_SCALE = {
  display: 0.19,    // 封面级大字 / 主视觉数字
  title: 0.135,     // 页面主标题（13 个配方页共用）
  body: 0.034,      // 正文 / 副标题
  caption: 0.019,   // 注释 / HUD / 角标
};

/** 安全区：横竖屏用同一组比例；左右必须相等。 */
export const SAFE_RATIO = {
  x: 0.075,       // 左右页边距（与旧 safePad 0.075 对齐，升级不改版式）
  top: 0.06,
  bottom: 0.07,
};

const clampInt = (n, min, max) => Math.max(min, Math.min(max, Math.round(n)));

/** 设计面（这两页的常量是按它写死的：1824 / 96 / 116 / 160 …）。 */
export const DESIGN_W = 1920;
export const DESIGN_H = 1080;

/**
 * G12：统一画幅缩放常量。
 *
 *   K = min(W/1920, H/1080)          —— 设计面 1920×1080 上的等比缩放因子
 *   design = (K === 1 且画幅就是 1920×1080)
 *
 * 关键语义：`design === true` 时页面必须走**设计值直通**分支（像素零变化），
 * 只有非设计画幅才按 K 缩放。这不是性能优化，是验收契约——1080p 母带是交付
 * 基线，golden/attest/determinism 三层都在它上面钉死；缩放一旦渗进默认画幅，
 * 整条证明链同时失效（G12 纪律：宁可加条件分支，也不许动 1080p 像素）。
 *
 * 尺寸的另一半（字号下限）不在这里：调用方按元素角色取 typeSize(role, W, H)
 * 当下限，避免「等比缩到不可读」。
 * @param {number} W
 * @param {number} H
 * @returns {{K:number, design:boolean}}
 */
export function scaleK(W, H) {
  const w = Number(W) || DESIGN_W;
  const h = Number(H) || DESIGN_H;
  const K = Math.min(w / DESIGN_W, h / DESIGN_H);
  return { K, design: w === DESIGN_W && h === DESIGN_H };
}

/**
 * 设计字号 → 当前画幅字号：按 K 缩放，但不低于 typeSize(role) 的 token 下限。
 * design 画幅原值返回（1080p 逐值不变）。
 * @param {number} px 设计面字号
 * @param {'display'|'title'|'body'|'caption'} role 该文本的字阶角色（下限来源）
 * @param {number} W
 * @param {number} H
 * @param {{K:number, design:boolean}} [k] scaleK 的结果（省一次计算）
 */
export function scaleFont(px, role, W, H, k) {
  const s = k || scaleK(W, H);
  if (s.design) return px;
  return Math.max(typeSize(role, W, H), Math.round(px * s.K));
}

/**
 * 设计像素 → 当前画幅像素（坐标 / 线宽 / 半径）。design 画幅原值返回。
 * @param {number} px
 * @param {{K:number, design:boolean}} k
 */
export function scalePx(px, k) {
  const s = k || scaleK(DESIGN_W, DESIGN_H);
  if (s.design) return px;
  return Math.max(1, Math.round(px * s.K));
}

/**
 * 取某一级字号。按短边归一，竖屏不会因为画布变高而字变大。
 * @param {'display'|'title'|'body'|'caption'} role
 * @param {number} W
 * @param {number} H
 */
export function typeSize(role, W, H) {
  const key = Object.prototype.hasOwnProperty.call(TYPE_SCALE, role) ? role : 'body';
  const short = Math.max(1, Math.min(Number(W) || 1920, Number(H) || 1080));
  const min = key === 'caption' ? 12 : key === 'body' ? 14 : key === 'title' ? 32 : 40;
  const max = key === 'caption' ? 72 : key === 'body' ? 160 : key === 'title' ? 320 : 480;
  return clampInt(short * TYPE_SCALE[key], min, max);
}

/**
 * 单一安全区。返回数值像素；left === right（验收断言）。
 * v4.13（S1-4/G7-3）追加 subtitle 字幕带：画面底部预留给平台字幕 / 交付 SRT/VTT 的横带，
 * 可读性闸用它判「正文压字幕」。纯增量字段——既有消费方（probe/页边距）零感知。
 * 带高 = max(安全底边距, 10% 画高)，钳到 [24px, 30% 画高]；横向贴左右安全边。
 * @param {number} W
 * @param {number} H
 */
export function safe(W, H) {
  const w = Number(W) || 1920;
  const h = Number(H) || 1080;
  const x = clampInt(Math.min(w, h) * SAFE_RATIO.x, 18, 240);
  const top = clampInt(h * SAFE_RATIO.top, 18, 320);
  const bottom = clampInt(h * SAFE_RATIO.bottom, 18, 360);
  const bandH = clampInt(Math.max(bottom, h * 0.10), 24, Math.round(h * 0.30));
  return {
    x,
    left: x,
    right: x,
    top,
    bottom,
    subtitle: { x0: x, y0: h - bandH, x1: w - x, y1: h, height: bandH },
  };
}

/** 页面自报的排版探针：测试用它比较「实际 title 像素高」。 */
export function probe(role, px, area) {
  const metrics = { role, titlePx: Math.round(px), safe: area || null, token: 'v1' };
  if (typeof window !== 'undefined') window.__typeProbe = metrics;
  return metrics;
}
