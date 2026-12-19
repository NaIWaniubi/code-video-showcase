---
name: cvs-review
description: Review a finished video — video/audio QA, deterministic taste gate, quality score, and one-page proof.
version: 4.20.0
license: MIT
---

# cvs-review — 审片与质量门禁

**适用**：成片出来了，要回答“能不能交付 / 哪里有问题 / 为什么可信”。

## 顺序

1. 视频 + 音频双闸：`cvs qa out/master.mp4 --plan out/plan.json`
   - 退出码 13 = 有 FAIL；`--strict` 时 WARN 也拦；ADVISORY 永不拦。
   - 阈值与失败动作见 `references/skill-qa.md`、`references/qa.md`；不要为转绿放宽阈值。
2. 审美闸：`cvs taste project.spec.json`（14 条确定性规则；error 硬拦 / warning 扣分 / advisory 只列示；豁免 `.cvs/waivers.json`，error 不可豁免）。
3. 质量评分：`cvs score out/master.mp4 --plan out/plan.json --qa-audio out/qa/qa-audio.json`
4. 一页式证明：`cvs proof --spec project.spec.json` → `out/proof.html`（离线打开、可拖视频重算 sha256）。
5. 有 attestation 时复核：`cvs proof --verify` 或 `cvs attest out/master.mp4 --verify out/master.attestation.json`。

## 常见失败怎么修

- 点击/文本/可读性：按 `qa-video.json` 的 `checks[].detail` 定位，回到 spec/主题修，不要改 QA 阈值。
- 音频：`qa-audio.json` 看 loudness / true peak / 频段 / BPM；用 `cvs master` / `cvs beat` 显式重做。
- 确定性漂移：`cvs bench repro project.spec.json --runs 3` 看首个差异；`cvs golden --selfcheck`。

## 边界

- `qa` 只读产物、不改产物；`proof` 只读证据、不改视频。
- 未跑过的检查不能写成 PASS；缺文件就报缺失，不猜。
