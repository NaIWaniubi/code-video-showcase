---
name: cvs-attest
description: Generate and verify the four-layer video attestation (container sha256, per-frame framemd5, toolchain fingerprint, segment hashes) offline.
version: 4.20.0
license: MIT
---

# cvs-attest — 四层证据与离线复核

**适用**：要把“这支片子可离线复核”作为交付物的一部分；或别人发来证书让你验证。

## 生成

- `cvs attest out/master.mp4 --plan out/plan.json --out out/master.attestation.json`
- 四层：容器 sha256 / 解码帧 framemd5（逐帧）/ 工具链指纹 / 时间轴段哈希；digest 不含时间戳，可跨机重算。
- 可复现性基准（plan 级、秒级）：`cvs bench repro project.spec.json --runs 3 --json --out out/repro-report.json`。

## 离线复核

- `cvs attest out/master.mp4 --verify out/master.attestation.json`
  - 帧同容器异 → `pass-with-note`（mux 抖动）；帧异 → `FAIL` 并指认首个漂移帧。
  - 跨 OS 逐字节只在工具链一致时有语义：同链硬断言，异链如实 `note`。
- 浏览器快速入口：`cvs ui` → `/app/verify/`（拖入 MP4 + attestation；容器自检；帧层仍以 CLI 重算为准）。
- 一页式人类可读证明：`cvs proof --spec project.spec.json [--verify]`，页面可拖视频重算容器 sha。

## 纪律

- 证书记录的是事实。不要改 attestation 字段、不要为了 `PASS` 重编码视频；要重出就重跑 `cvs attest`。
- 发布/交付前必须 `--verify` 通过；`--json` 便于 CI 解析。
- 关键边界：无 attestation 时 `proof` 显示 `UNVERIFIED`，不是 `PASS`。
