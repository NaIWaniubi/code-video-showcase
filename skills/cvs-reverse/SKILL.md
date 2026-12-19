---
name: cvs-reverse
description: Reverse-engineer a reference image or reference video into theme, structure, BPM, and a spec patch; ingest raw footage into an EDL.
version: 4.20.0
license: MIT
---

# cvs-reverse — 参考片 / 参考图 / 实拍素材反推

**适用**：用户给一张参考图、一段参考片或一批实拍素材，想“照着这个感觉做”。

## 入口

- 参考图 → 主题/强调色/密度：
  - `cvs ref poster.jpg --spec project.spec.json --out ref-patch.json`
- 参考片 → 结构 / BPM / 主题 → spec patch：
  - `cvs ref video reference.mp4 --emit-spec inspired.spec.json`
  - 或 `cvs ref video reference.mp4 --apply project.spec.json`（按命令输出确认后再落）
- 实拍素材 → EDL + spec 草稿（需人工审）：
  - `cvs ingest <file|dir> --target 10`

## 原则

- 反推是**建议**不是真理：patch 写入前先看差异；不要静默覆盖用户已有 look/copy。
- 参考片只借结构/节奏/配色，不复制他人画面与素材；成片仍由本地确定性模板重画。
- 反推后用 `cvs lint` + `cvs plan` 验证，再接 `cvs build --strict`。
- 不做逐帧重绘 / inpainting；不做换脸、声音克隆。
