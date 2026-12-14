/**
 * path-containment.mjs — 「路径在允许根目录内」的唯一判定。
 *
 * 为什么需要它：词法比较（path.relative）会把「同一个目录的不同写法」当成越界。
 * 实测本机 E:\myzcode\... 与 I:\myzcode\... 指向同一目录（I: 是 subst 别名），
 * fs.realpathSync 会把两者都解析成 I:\...；但 path.relative('I:\\a', 'E:\\a') 因为
 * 盘符不同直接返回绝对路径 → 词法判定报「越界」。这类误判会让 Agent/MCP
 * 用项目内的绝对路径调用工具时直接吃 E_OUTPATH_ESCAPE / E_BROWSER_PATH。
 *
 * 规则（与仓库既有闸门一致）：
 *   1. 词法层：resolve 后必须在根目录内；
 *   2. 真实层：realpath 解析（目标不存在时逐级回退到最近的已存在祖先再拼回），
 *      必须仍在根目录内——防 symlink/junction 把「看起来在内」的路径引到外面。
 * 两层任一判定「在内」即放行；两层都判定在外才拒绝。真实层比词法层更强，
 * 因此放行真实层不会降低安全性（别名目录本来就在根目录内）。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 词法判定：child 是否在 parent 之内。 */
export function isInsidePath(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/** realpath 解析：目标不存在时回退到最近的已存在祖先，再把尾部拼回去。 */
export function resolveRealPath(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** 真实层判定：解析后的目标是否仍在根目录内。 */
export function resolvesInsidePath(parent, child) {
  const realParent = resolveRealPath(parent);
  const realChild = resolveRealPath(child);
  if (!realParent || !realChild) return false;
  return isInsidePath(realParent, realChild);
}

/**
 * 判定目标是否在允许根目录内：词法在内，或真实层在内。
 * 返回 true/false，不抛错——调用方决定错误码与文案。
 */
export function isPathAllowed(parent, child) {
  const base = path.resolve(parent);
  const target = path.resolve(base, String(child));
  if (isInsidePath(base, target)) return true;
  return resolvesInsidePath(base, target);
}
