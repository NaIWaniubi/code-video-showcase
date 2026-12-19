---
name: code-video-showcase
version: 4.20.0   # 与 package.json 同值（test-version-sync 钉死）
description: |
  纯代码视频编译与浏览器 Bot：HTML/Canvas/SVG/Three.js 逐帧渲染、Python 配乐、FFmpeg 合成、Studio 与 MCP。
  适用：风格展示/卡点/宣传片、素材与 Provider、调色、工作流、浏览器自动化、登录态与无头 Bot。
  触发：卡点/纯代码/逐帧/Canvas 视频、生图/滤镜/图生视频/素材库/工作流、浏览器自动化/登录态/无头浏览器/Bot。
license: MIT
metadata:
  domain: video-production
  version: 4.20.0
  reference: Opus 5.5 / DeepSeek V4.1-Flash 61s style showcase
compatibility: Node 22+ (raw CDP needs global WebSocket) / Chrome or Edge (Playwright optional) / FFmpeg (libx264+AAC, libvmaf optional) / Python 3.10+ (numpy, scipy; matplotlib optional) / bash. Windows (Git Bash) and WSL/Linux. Deterministic core needs no generative model; optional image/video providers are configured through environment variables.
allowed-tools: Bash, Read, Write, Edit, Glob, Grep
---

# 纯代码卡点视频导演技能

> 目标：代码逐帧渲染 + 本地配乐 + FFmpeg 合成；素材落回 spec。
> 入口 `project.spec.json` → `cvs lint` → `cvs build`；产物 `<outDir>/master.mp4`。完成定义与退出码见 `references/skill-compiler-entry.md`。

## 动词路由表（全量见 `cvs --help`）

| 动词 | 做什么（一行） | → |
|---|---|---|
| `new` | 自然语言 → spec（确定性规则） | E |
| `ref` | 参考图 → 主题/强调色/密度；`ref video <mp4>` → 反推结构/BPM/主题 patch | E |
| `lint` | 页面/主题/APCA/占位品牌/标题 闸 | E |
| `plan` | spec → plan.json（每段哈希） | E |
| `build` | 校验→plan→增量渲染→concat(xfade)→qa | E |
| `again` | 改上次 spec、只重编译 dirty 段 | D |
| `deliver` | 产出 delivery.json + master.srt/.vtt + 封面 | D |
| `ship` | 交付物打包（spec+成片+字幕+清单+README，可 `--check` 预过双闸） | D |
| `snapshot`/`history`/`verify`/`rollback` | 版本闭环（回滚先校验再写盘） | E |
| `variant` | 笛卡尔批量变体 + manifest | E |
| `ingest` | 实拍素材 → EDL + spec 草稿（需人工审） | E |
| `brand` | 品牌套件 apply/check/list（门禁 error 级） | E |
| `motion` | 动效档位 list/show/derive/matrix | E |
| `image` | spec → 图集（cover/card/poster/story，带 image-manifest.json） | E |
| `flow` | brief → 分镜/提示词/素材查询/spec/工作流 DAG；`validate` 验 DAG | E |
| `studio` | 打开全栈 Studio：素材/生图/滤镜/视频/流程 | M |
| `browser`/`bot` | 命名 Profile、登录态、历史、无头浏览器与 Bot 编排 | B |
| `demo` | 一键排演示片（六导演演示集 + `all` 批量 + manifest） | E |
| `edit` | agent 级结构剪辑（split/drop/move/trim，D 闭合，默认 dry-run） | E |
| `film` | 导出 OpenFilm-IR 时间线（overrides 非破坏层） | E |
| `api`/`ui`/`studio`/`wizard`/`canvas`/`script`/`versions`/`review`/`frames`/`verify` | HTTP 服务与创作界面 | M |
| `golden` | 静帧位级回归基线（`--selfcheck`/`--update`） | Q |
| `health` | 一键全身体检：doctor + 错误码矩阵 + combos + golden + fixture-lint | Q |
| `score` | 五维主观质量评分（A-D 档） | Q |
| `taste` | 确定性审美闸（规则表，error/warning/advisory） | Q |
| `attest` | 产物哈希证书 + 跨机重放验证器 | Q |
| `qa` | 视频+音频双闸 | Q |
| `gc` | 回收内容寻址段缓存（只删 `.cache` 下 mp4+json 对，护栏） | M |
| `doctor` | 环境体检（含编码器能力探测；`--preflight-only` 只查磁盘/内存） | M |
| `errors` | 错误码注册表 / docs/ERRORS.md（`--check` 覆盖率） | M |
| `test` | 跑全部套件（`--browser` 加浏览器套件；known-red 单独计数） | M |

运维：`npm run release:evidence`、`npm run bench:build`；known-red 见 `docs/KNOWN-RED.md`。

指针映射：E=`references/skill-compiler-entry.md`·D=`references/skill-deliverables.md`·Q=`references/skill-qa.md`·M=`references/skill-filemap-legacy.md`·B=`references/skill-browser.md`

## Agent 接入（Browser/Bot）

MCP 配置加 `env:{"CVS_ENABLE_BROWSER_TOOLS":"1"}`，启用：`cvs_browser_profiles`、`cvs_browser_session_open`、`cvs_browser_session_close`、`cvs_browser_act`、`cvs_browser_save_state`、`cvs_browser_history`、`cvs_bot_plan`、`cvs_bot_run`。普通 `extract` 可调用；MCP 对 `value/text/html` 等敏感字段脱敏，URL 去 query/fragment。新动作、secret env 与安全 resume 见 `references/skill-browser.md`。失败看 `isError:true` 与 `structuredContent.{code,error,nextAction}`，按 `nextAction` 修复后重试。

## 机器闸三件套（交付前全绿）

- **`cvs qa <master.mp4> --plan out/plan.json`** — 视频+音频一次跑完，任一 FAIL 即整体 exit 13；三档：FAIL 拦 / WARN `--strict` 拦 / ADVISORY 永不拦。阈值与「常见失败→动作」见 `references/skill-qa.md`、`references/qa.md`。
- **`cvs taste <spec>`** — 14 条确定性审美规则：error 硬拦 / warning 扣分（100−Σw）/ advisory 永不拦；数据 `schema/taste-rules.json` × 实现 `scripts/taste.mjs`；豁免 `.cvs/waivers.json`（error 不可豁免）。`build --strict` 语境下是 ship 前置闸。
- **`cvs attest <out.mp4> [--verify]`** — 四层哈希证书（容器 / 帧 / 工具链 / 段哈希），`--verify` 离线分层复核；帧同容器异 = mux 抖动，帧异 = FAIL。浏览器快速入口 `cvs ui` → `/app/verify/`，帧层仍须 CLI 重算。

## v7 新增动词

`cvs setup` · `cvs make` · `cvs override` · `cvs proof` · `cvs bench repro` · `cvs share` · `cvs blocks list|show|add|gallery` · `cvs add <id>` · `cvs theme import` · `cvs batch` · `cvs import otio` · `cvs diff` · `cvs metrics`。

## Skills 2.0（子技能包，按需加载）

| Skill | 何时用 |
|---|---|
| `skills/cvs-create/SKILL.md` | 从一句 brief 新建：`cvs make` → `cvs lint` → `cvs build` → `cvs proof` |
| `skills/cvs-edit/SKILL.md` | 改稿：`cvs edit` 结构编辑 + `cvs override` 人工覆盖层（Agent 重写后仍保留） |
| `skills/cvs-review/SKILL.md` | 审片：`cvs qa` / `cvs taste` / `cvs score` / `cvs proof` |
| `skills/cvs-attest/SKILL.md` | 证据：`cvs attest` 四层证书、`cvs bench repro`、离线 `--verify` |
| `skills/cvs-reverse/SKILL.md` | 反推：`cvs ref` 参考图/参考片、`cvs ingest` 实拍素材 |
| `skills/cvs-import/SKILL.md` | 互通：`cvs edit --otio` / `cvs film` 导出，外部 NLE 往返 |
| `skills/cvs-studio/SKILL.md` | 工作台：`cvs setup` / `cvs ui` / BYO-LLM Agent 配置 |
| `skills/cvs-deliver/SKILL.md` | 交付：`cvs deliver` / `cvs ship` / `cvs share` 静态评审包 / 版本回滚 |

## 章节去向（原 §0.0–§12 逐字节迁移，正文只留指针）

§0.0+§0.5 → `skill-compiler-entry.md` · §0+§1 → `skill-deliverables.md` · §2 → `skill-workflow.md` · §3 → `skill-timing.md` · §4 → `skill-canvas-contract.md` · §5 → `skill-themes.md` · §6 → `skill-big-card.md` · §7 → `skill-style-recipes.md` · §8 → `skill-audio.md` · §9 → `skill-pipeline.md` · §10 → `skill-qa.md` · §11+§12 → `skill-filemap-legacy.md`。
