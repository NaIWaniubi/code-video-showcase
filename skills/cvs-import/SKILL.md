---
name: cvs-import
description: Move timelines between CVS and external editors — OpenTimelineIO export, EDL, OpenFilm-IR film export, and ingest.
version: 4.20.0
license: MIT
---

# cvs-import — 与外部编辑器互通

**适用**：需要把时间线交给 DaVinci Resolve / Premiere / Final Cut / OpenFilm，或从外部素材/EDL 进入 CVS。

## 出口

- 结构编辑并导出交换格式：
  - `cvs edit project.spec.json --split-at=12 --drop=r04 --apply --otio out/timeline.otio --edl out/timeline.edl`
  - 导出为行业 JSON/EDL，供外部剪辑软件打开；`--dry-run` 默认不写盘。
- OpenFilm-IR 时间线（`film.html + pages/`）：
  - `cvs film project.spec.json --out out/film/`
  - 手工改动画以 overrides 形式保存在镜头外，Agent/脚本重写镜头后仍保留。

## 入口

- 实拍素材/目录 → EDL + spec 草稿：`cvs ingest <file|dir> --target 10`（需人工审）。
- 参考片 → 结构/主题 patch：见 `skills/cvs-reverse/SKILL.md`。
- 其他 NLE 导出的 OTIO/EDL 先落盘为文件，再按 `cvs edit` 的能力映射；无法映射的字段写入 `meta.notes`，不静默丢弃。

## 纪律

- 互通导出不改变 `spec.json` 的唯一真相地位。
- 外部编辑器修改后的时间线回来，仍要走 `cvs lint` → `cvs plan` → `cvs build` → `cvs attest`。
