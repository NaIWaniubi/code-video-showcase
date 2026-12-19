---
name: cvs-deliver
description: Deliver, package, version, and share a finished video — delivery manifest, ship bundle, snapshots, rollback, static review bundle.
version: 4.20.0
license: MIT
---

# cvs-deliver — 交付、版本与评审包

**适用**：成片已过 QA，要交付/打包/回滚/发评审。

## 交付

- 交付清单 + 字幕 + 封面：`cvs deliver --spec project.spec.json [--cover out/cover.jpg]` → `out/delivery.json`、`master.srt/.vtt`。
- 整个项目打包：`cvs ship project.spec.json --check`（前置检查不过会拦；`--force` 也会记录 `unvalidated.json`）。
- 多平台派生：`cvs build project.spec.json --platform douyin --strict`（按需 `--burn-subtitles`）。
- 批量变体：`cvs variant project.spec.json --axes axes.json --out out/variants`。

## 版本

- `cvs snapshot --label v1` → `cvs history` → `cvs verify <version>` → `cvs rollback <version>`（回滚先校验再写盘）。
- 每次交付前记一次快照；回滚失败不写盘。

## 评审

- 静态自包含评审包（无网络请求、可离线打开）：
  - `cvs share project.spec.json --out review-bundle/ --title "发布片 v3"`
  - 产物：`index.html`（播放 + 时间码评论 + 导入导出 JSON）、`preview.mp4`、`proof.html`、`comments.json`、`bundle.json`（sha256 清单）。
  - 可放任意静态托管/U 盘/网盘；不需要账号。

## 纪律

- 交付结论只认 `cvs qa` + `cvs proof` 的真实结果；未跑的检查不写成通过。
- 发布动作（push/tag/release/上传）需操作者显式批准。
