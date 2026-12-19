---
name: cvs-edit
description: Edit an existing video spec safely — structural edits, timeline-safe overrides, and user override layer that survives agent rewrites.
version: 4.20.0
license: MIT
---

# cvs-edit — 改稿、结构编辑、人工覆盖层

**适用**：用户要改已有视频（改标题、换主题、改时长、删/挪/切段、调转场），或 Agent 重写 spec 后人工修改不能丢。

## 两条互不覆盖的通道

1. **结构编辑（写 spec，dry-run 默认）**
   - `cvs edit project.spec.json --split-at=10 --drop=r03 --move=r02:1 --trim=2`（先看输出，加 `--apply` 落盘）
   - 导出交换格式：`cvs edit project.spec.json --edl out.edl --otio out.otio`
2. **人工覆盖层（不改 spec，独立 `overrides.json`，Agent 重写 spec 后仍生效）**
   - `cvs override set "rounds[id=r02].style.copy.title" "新标题"`
   - `cvs override set "render.transitionDuration" 0.5`
   - `cvs override list` / `cvs override validate` / `cvs override remove <path>` / `cvs override clear`
   - `cvs override apply --out applied.spec.json`（只读预览合并结果）
   - `plan` / `build` 自动读取同级 `overrides.json`；`--no-overrides` 忽略；`--overrides <file>` 显式指定。

## 路径语法

- 点分路径 + 数组选择器：`rounds[id=r01].style.copy.title`、`rounds[0].card.keyword`、`meta.title`、`look.theme`、`format.duration`。
- 支持 `op=set|merge|delete`；过期路径只产生 `W_OVERRIDE_SKIPPED` 警告，不会炸掉整次构建。
- 只有 `{op, path, value}` 进入渲染身份（`plan.overrides.digest`）；`by/reason` 不入哈希。

## 改完验证

- 改完只重渲脏段（plan 段哈希驱动缓存）；`cvs build` 报告会标明；不要手动删 `.cache`（用 `cvs gc`）。
- 字幕/时间变化后跑 `cvs qa out/master.mp4 --plan out/plan.json` 与 `cvs proof`。

## 不要做

- 不要直接手改 `plan.json` 或 `render-manifest.json`——下一次 plan 会覆盖。
- 不要删掉 `overrides.json` 之外的“备注文件”冒充覆盖层。
