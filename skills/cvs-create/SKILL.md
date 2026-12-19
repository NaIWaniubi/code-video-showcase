---
name: cvs-create
description: Create a new verifiable code video from a one-line brief — deterministic spec, lint, build, proof.
version: 4.20.0
license: MIT
---

# cvs-create — 一句话到可构建 spec

**适用**：用户想从零开始做一条视频（宣传片 / 知识科普 / 电商带货 / 发布片 / 教程等 24 个领域）。
**目标**：≤10 次工具调用产出合法 spec、成片与一页式 Proof。

## 步骤

1. 生成 spec（确定性规则，不调模型；同 brief 同字节）：
   - `cvs make "<brief>" --out project.spec.json --json`
   - 平台：`--platform douyin|xiaohongshu|bilibili|youtube|wechat|square`（自动定画幅）
   - 指定：`--duration 15 --style cyber-pixel --theme cyber-neon --kind launch --brand "品牌"`
   - 已存在同名文件会 `E_EXISTS`：换 `--out` 或显式 `--force`。
2. 读 `meta.notes` / `meta.defaults`——未识别的维度宁可显式补参数，不要假装理解。
3. 校验：`cvs lint project.spec.json --root .`（页面/主题/APCA/占位词/标题闸）。
4. 构建：`cvs build project.spec.json --root . --strict`（增量渲染；`--dry-run` 只校验+plan）。
5. 证明：`cvs proof --spec project.spec.json` → `<outDir>/proof.html`。

## 不要做

- 不要手写 `plan.json` / 缓存 / 哈希——由 `cvs plan`/`build` 生成。
- 不要引入外链字体、CDN、`Math.random()`、`Date.now()`、CSS 动画或页面自播 rAF（破坏逐帧确定性）。
- 不要用模型生成进默认构建主链；需要 LLM 只让它产出文本/spec ops。

## 失败恢复

- 退出码：0 ok · 2 用法 · 10 spec · 11 render · 12 concat · 13 qa · 14 env。
- 看 stderr 的 `[error] [E_...]`；错误码契约见 `docs/ERRORS.md`，`cvs errors --check` 自检。
- 环境缺项先 `cvs setup --yes`（或 `cvs doctor` 看逐项 fix）。
