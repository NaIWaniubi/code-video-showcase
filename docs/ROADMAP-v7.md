# ROADMAP v7 — 竞品汲取与超越规划（2026-12）

> 制定：2026-12-18。基线：CVS v4.19.0（HEAD `ba50323`；Rust S1b 已落，S2–S6 见 `docs/RUST-REWRITE.md`）。
> 前序：`ROADMAP-OVERTAKE.md`（2026-11-21，22 项目矩阵）、`ROADMAP-GAPS-2026-11.md`、`ROADMAP-v6.md`（2026-12-07）、R6 竞品对标报告（2026-12-07）。
> 本轮重新取证：**2026-12-18**（GitHub 仓库页 / Releases 页、官方文档页；GitHub REST API 匿名限额本轮已耗尽，星数取仓库页四舍五入值，标注“页显”）。
> 纪律：不 commit / push / tag / release；旧 spec 默认语义与 golden 不变；新能力只走可选字段 / 新 profile / 新命令；不放宽任何已有 FAIL 阈值；新错误码统一登记 `schema/errors.json` 并生成 `docs/ERRORS.md`。

> **实现进度（2026-12-18 第一批，工作树）**：已落地 `cvs setup`（D1 轻量版）、`cvs make`（E4 基础版）、Override 层 `overrides.json` + `cvs override`（A3）、`cvs proof`（V1）、`cvs bench repro`（V4 plan 级）、`cvs share` 静态评审包（R1 基础版）、Studio BYO-LLM Agent（A2，typed ops + diff + 应用/撤销 + 真模型 live API/浏览器 e2e 12/12）、Skills 2.0 八个子技能 + 10 brief 脚本化评测（A1）、英文 README/Quickstart（D3）、GitHub Action 骨架（R2）、create-cvs 脚手架（D2 前置）、24 领域 starter 案例 `content/cases/index.json` + `cvs make --from-case/--list-cases`（C2-lite）。**集群第二批（2026-12-19）**：50 积木 registry + 画廊（C1，golden still 未做）、DTCG 主题 token 导入 + CSV 批产（C3/E3 轻量版）、OTIO 导入 + spec/plan 版本 diff（R3/R4 轻量版）、pHash 重复帧/闪变 `qa-metrics`（V2 轻量版）、MCP v7 opt-in 工具（A5）。仍待做：npm 发布（外部动作）、Rust S2–S6 与 D4 单二进制、时间轴 2.0/字幕工作台（E1/E2）、locale 翻译轴、OTIO/Gap/Transition 完整映射、签名/C2PA 与 VMAF 校准、旗舰 1080p demo。


---

## 0. 结论速览

1. **格局在 11 天内又变了**：HyperFrames 96.7k → **109.9k★**（v0.10.17 → **v0.10.46**，12-15），OpenFilm 9.0k → **10.9k★**（R6 记 v0.4.1 → **v0.5.7**，12-14），Remotion **80.2k★**（**v4.0.550**，12-14）。三家 12 月都在推“Agent / 编辑器 / 协作”，不是小步快跑，是赛道定义在迁移。
2. **“deterministic” 已经不再是独占卖点**：HyperFrames 说 “the same input produces the same video”，OpenFilm 说 `frame(t)` 跨机确定，Remotion 也说确定性渲染。**只有 CVS 把“可复现”做成了可离线复核的四层证据**（container sha / framemd5 逐帧 / 工具链指纹 / 段哈希 + golden + 跨机 CI + 浏览器 verify 页）。叙事必须从「确定性编译器」升级为「**可验证的 Agent 视频工厂**」。
3. **第一短板是分发与首次体验**：CVS = git clone + npm ci + Node 22 + Chrome + FFmpeg + Python 3.10 + numpy/scipy + 构建字体；对手 = `npx hyperframes`、桌面 Studio（Win/Mac/Linux）、`npx create-video`、`npx skills add openfilm/openfilm`、pip/Docker/Colab/桌面版。Rust S6 单二进制 + npm 包 + `cvs setup` 自举 + Action 是把能力变成用户的前提。
4. **第二短板是 Agent 原生体验**：CVS 只有 1 个 `SKILL.md` 路由 + 23 个 MCP 工具，Studio 内**没有**内嵌 Agent、没有 point-and-ask、没有“用户覆盖层在 Agent 重写后仍保留”；对手有 10–14 个可安装 skills、内置 Agent、用户与 Agent 同屏共编。CVS 的 `spec` 是唯一真相 + 内容哈希，天然适合做**受控、可审计、可撤销**的 Agent——这是最高 ROI 的追赶线。
5. **第三短板是内容生态**：HyperFrames 约 **450 个**可安装 blocks（转场/标题/字幕/图表/地图/3D/运镜…）+ registry；Remotion 有 Elements / effects / LUT / templates；OpenFilm 有共享素材库 + Community。CVS 有 27 画风 × 17 主题 × 24 领域，但**没有可组合积木库、没有可复刻案例画廊、没有英文门面**。
6. **第四短板是协作交付链路**：HyperFrames 有 `share` 评审链接（访问控制/版本/管理页）；OpenFilm 有社区帖/评论/翻译；CVS 评审页只在本机。用「**静态自包含评审包 + 可选自托管 + GitHub Action PR 预览**」可以超越云链接（无需账号、可离线验证）。
7. **不跟打多轨 NLE 和云渲染重资产**：坚持 `spec` 原生 + 逐段增量渲染。对手改一个字重渲整片；CVS 已有段哈希缓存（`again` / `.cache/<hash>.mp4`），把它做成**一等公民卖点**：改一字 → 只重渲 1/19 段 → 秒级 → 证据页显示“本次 1 渲 18 命中”。
8. **把“标准”当超越武器**：公开 **Reproducibility Benchmark**（同机重跑字节一致率 / 跨机 toolchain-aware / 首漂移帧 / 暖冷耗时 / 脏段命中）+ **一页式 Proof** + 可选签名 / C2PA sidecar，让全行业在同一把尺子上量“可复现”。这是竞品最难跟的叙事物。
9. **第一波（P0–P2）验收目标**：新机 ≤3 条命令 / ≤10 分钟出第一条片；Agent ≤10 次调用出片；**24 条可验证案例** + **50 个可验证积木**；英文 README / 入门 / 画廊上线。
10. **v6 未清尾项并入 v7**：Rust S2–S6、1080p 旗舰 demo、10-bit/ProRes/AV1/HDR、Fountain/Markdown/Storyboarder 导入、PR 预览 Action、C2PA/Sigstore、pHash/闪变等 QA 指标全量接线。**v7 新增**：Skills 2.0、Studio BYO-LLM Agent、Override 层、Point-and-ask、Blocks 库、已验证案例库、静态评审包、Repro Benchmark、locale 轴、`cvs make` 一键车道。

---

## 1. 竞品快照（取证 2026-12-18）

### 1.1 12 月动向（相对 2026-12-07 R6 报告）

| 产品 | 2026-12-18 快照 | 12 月新增 / 变化 | 他们让人“哇”的点 |
|---|---|---|---|
| **HyperFrames**（HeyGen） | v0.10.46（12-15）；**109.9k★ 页显**；Apache-2.0 | 12-07 后连发 ~29 版：v0.10.42 本地渲染就绪 `doctor --json`、大模糊加速、多 worker WebM；v0.10.43 中韩字体映射 + `init` 解释并确认 skills 安装；v0.10.44 预览副本对齐 playhead、分享链接修复、社区 skills 按需装；v0.10.45 **timeline-import 格式/解析器/schema**、Studio 预览移出请求线程、MOV/WebM 输出；v0.10.46 解码器释放、ffprobe 并发限制、GSAP 回退、硬链接回退、波形缓存异步写 | ① 10 个已发布 skills（core / CLI / registry / media-use / reverse-any-video / style-sampling + figma / slideshow / remotion-to-hyperframes / agent-wrapped）② 约 450 blocks + `hyperframes add` ③ 浏览器 + **桌面 Studio（Mac/Win/Linux）+ 内置 Agent**、点选编辑 ④ 云渲染 + AWS Lambda SDK ⑤ `share` 评审链接（访问控制 / 更新版本 / 管理）⑥ Claude/ChatGPT/Grok 连接器 Beta ⑦ **Frame.md**（设计系统→视频）⑧ Player Web Component、shader transitions、GSAP/CSS/Lottie/Three/Anime/WAAPI 适配器 |
| **Remotion** | v4.0.550（12-14）；**80.2k★ 页显**；Remotion License（源码可见、公司需授权） | v4.0.546 任意元素 effects、本地 Whisper 转写命令；v4.0.547 Elements 库 CLI、WebGPU 精度；v4.0.548 **effects library**、`cancelSignal`、Inspector 编辑 `linearTiming`；v4.0.549 `repeatingLinearGradient()`、`audioContextMode`、`vlt`；v4.0.550 **timeline markers**、**调色 LUT 库**、**WebVTT 导出**、MiniMax Code/Grok Build Agent 支持 | ① 14 个 Agent Skills + **Skills over MCP**（`remotion.dev/mcp`，实验）② Editor Starter 模板（时间轴 / tracks / items / undo / crop / snapping / 持久化 / captions / Lambda）③ Elements + effects + transitions + LUT 生态 ④ Player / Studio / Timeline / Mediabunny / WebCodecs / Lambda / Cloud Run / Vercel ⑤ OTIO 时间线导出 ⑥ `create-video` 脚手架 |
| **OpenFilm** | v0.5.7（12-14）；**10.9k★ 页显**；MIT | 0.5.3 多时间线、音量关键帧、字符级文本样式、片段倒放；0.5.4 **用户/Agent 同时编辑**、Blender/DaVinci 等 23+ 连接器、Cut 关键帧 / 变速 / OTIO 与剪辑工程导出、社区 posts；0.5.5/0.5.6 隔离与安装修复；0.5.7 分选段 MP4/WAV 导出、**项目级 agent skills**、可恢复导出、更多硬件编码器、Community Featured | ① **“开源 AI 视频 Agent”**：film 文件夹 = `film.html` + 每镜头 `frame(t)` 页 ② **overrides 层：用户手改不丢，Agent 重写镜头后仍生效** ③ 4 个编辑器（Screening / Edit / Canvas / Color）④ point-and-ask（指片段/帧区域/字幕问 Agent）⑤ 时间轴编辑（剪辑/音频/字幕/旁白；裁剪/拆分/排序/变速/音量/淡入淡出/裁剪/调色/去背景）⑥ 同时用户/Agent 共编 ⑦ OTIO / Final Cut / Premiere / DaVinci 导出 ⑧ 桌面 App（Mac/Win）+ 内置 Agent + 插件/skills/assets 开放标准 + 社区 |
| **MoneyPrinterTurbo** | **~149.6k★ 页显**；MIT | R6 时 148.0k；功能未见根本变化（本轮页面未取到最新 release） | ① 主题/关键词 → 脚本 → 素材 → 配音 → 字幕 → 音乐 → 成片 ② 4 个入口：AI Agent / WebUI / API / CLI ③ 多家 LLM / TTS / 素材源 ④ 批量、任务历史、进度 ⑤ 跨平台发布 TikTok / Instagram / YouTube Shorts ⑥ pip 包 `mpt` / Docker / Colab / 桌面构建 |
| **Motion Canvas** | 21.3k★ 页显；MIT；R6 观测 2026-07 后低活跃 | 无新 release 信号 | 生成器 TS 动画 + 实时编辑器 + 旁白同步；插件化 |
| **Manim** | 43.6k★（R6 数据；本轮未复核） | R6 观测 v0.22.1 稳定维护 | 数学/技术动画场景 DSL + 3D/图表 + 插件 |
| **CapCut / Descript / Premiere / DaVinci / Opus Clip** | 闭源；R6 已取证基础功能 | 12 月更新未取得可复核公告（不猜） | 自动字幕 / 智能抠像 / 语音增强 / 文本即剪辑 / Studio Sound / 去口头禅 / 自动重构图 / 场景检测 / 长转短视频 |

### 1.2 汲取-超越矩阵（核心）

| # | 竞品能力（出处） | CVS 现状（证据） | 吸收动作 | 怎么超越 | 优先级 |
|---|---|---|---|---|---|
| 1 | **零摩擦分发**：`npx hyperframes` / 桌面 Studio；`npx create-video`；`npx skills add openfilm/openfilm`；pip/Docker/Colab（HyperFrames / Remotion / OpenFilm / MPT，12-18） | 仅源码安装：`git clone` + `npm ci` + Chrome/FFmpeg/Python；npm 未发布，无 `npx cvs`（`README.md:20`） | npm 发布 + `npx cvs` + `create-cvs`；Rust S6 后预编译单二进制（Win/Linux/macOS）+ `cvs setup` 自举；GitHub Action 包 | **单二进制 + 无账号 + 全离线可跑**：不强制登录/积分，Runner 与桌面同一条 `cvs` 命令；`doctor` 给出每项缺失的一键修复（需显式 `--yes`） | P0 |
| 2 | **Skills 生态**：HyperFrames 10 skills；Remotion 14 skills + Skills over MCP（`remotion.dev/docs/ai/skills`） | 1 个 `SKILL.md`（6KB 路由）+ 30 篇 `references/` + ZCode 插件 4 命令 + MCP 23 工具（`SKILL.md`、`mcp/README.md`） | Skills 2.0：拆成 8–10 个可安装 skills（create/make/edit/review/attest/reverse-video/import/studio/slideshow…），兼容 `npx skills add` 布局；每个 skill 带 ≤10 次调用的真 agent 评测 | **每个 skill 的产物都带证据**（QA/attestation/nextAction）；错误码契约让 agent 自助纠错；`test-skill-eval` 把“首片 ≤10 次调用”变成 CI 断言 | P1 |
| 3 | **内置 Studio Agent + point-and-ask + 共编**：HyperFrames Studio 内置 Agent / 点选编辑；OpenFilm 4 编辑器、指片段/帧区域问 Agent、用户/Agent 同时编辑（12-18） | Studio 五面板 + 构建中心 + 多项目会话 + 时间轴模型（`app/studio/`、`app/timeline/model.mjs`）；`new`/`flow` 是确定性规则引擎，无 LLM；无内嵌 Agent、无 point-and-ask | Studio BYO-LLM Agent（OpenAI-compatible / Anthropic / Ollama，默认关闭、零网络）；**只允许输出 typed spec ops**（带 diff 预览 / 批准 / 撤销 / 审计日志）；point-and-ask：选中时间范围 / 文案元素 / 帧区域 → 结构化上下文（截图 + 元素 id + 时间码） | **可审计的 Agent**：每次改动 = spec patch + 渲染哈希前后 + 脏段清单；撤销恢复逐字节哈希；Agent 永远不能静默改像素；**Override 层**（吸收 OpenFilm）让人工改动在 Agent 重写后仍保留 | P1 |
| 4 | **可安装积木库**：HyperFrames ~450 blocks + registry；Remotion Elements / effects / LUT 库；OpenFilm 共享素材库 | 27 风格页 + 17 主题 + 24 领域 + 35 转场 + 26 效果 + 12 滤镜预设 + 16 组推荐；无“可安装积木”（`docs/COVERAGE.md`、`content/presets.json`） | Block registry：50 个确定性积木（标题 / 角标 / 数据卡 / 图表 / 步骤 / 引用 / 代码 / 终端 / 社交证明 / CTA / 进度 / 对比 / 二维码…），`cvs add <block>` 装入 spec | **每个积木带 golden still + 内容哈希 + 许可元数据**，进 CI 确定性门禁；积木不是“能看”而是“可被证明”：同 spec 同帧 | P2 |
| 5 | **可复刻案例 / 社区**：HyperFrames catalog / template；OpenFilm Community（posts / 评论 / 翻译）；Remotion templates / prompts | 导演 demo 集 + `assets/catalog.html` 27 画风代表帧；**无可复刻完整案例画廊**（`content/` 仅 6 个文件） | **已验证案例画廊**：24 个领域各 1 条，含 spec、成片、封面、QA、attestation、许可、「基于此创作」；`cvs new --from-case <id>` | **每条案例都能 1 条命令复现并验证**（`attest --verify`）；案例卡显示 Repro 徽章（同机 2/2、跨机 toolchain-aware）——社区是“可验证的”，不是“投稿即上架” | P2 |
| 6 | **评审分享**：HyperFrames `share` 链接（访问控制/版本/管理页）；OpenFilm 社区帖 | 本机 `app/review/` + 服务端评论锁；无跨设备/链接（`app/review/README.md`） | 静态自包含评审包（HTML + 预览视频/帧 + 评论 JSON + Proof）；`cvs share --to <GitHub Pages/Netlify/自托管>`（token 来自 env）；可选 `cvs review-server` LAN 链接 | **离线可验、无账号**：评审包打开即看 + 可验哈希；评论/审批可导出；别人托管在任意静态站即可，不被平台锁定 | P4 |
| 7 | **CI / PR 预览**：HyperFrames `pr-captures.yml`、catalog previews；Remotion Actions | `.github/workflows/` 只有 compiler / cross-machine-proof / render-smoke / sync-releases / nightly；无 PR 预览 Action（`ls .github/workflows`） | `NaIWaniubi/cvs-action`：lint → plan → 短预览渲染 → QA → attest → artifact 上传 → PR 评论（帧/时长/证据链接/失败定位） | 评论里附 **Proof 摘要 + 首漂移帧**（若回归）；fork 只读安全；Action 本身用 CVS 自举，dogfood | P4 |
| 8 | **编辑器深度**：OpenFilm 时间轴/关键帧/变速/音量关键帧/字符级样式/多时间线；Remotion Editor Starter（时间轴 / tracks / undo / crop / snapping / 持久化）+ timeline markers | 单轨段模型（`app/timeline/model.mjs`）+ `cvs edit` 结构编辑（split/drop/move/trim/EDL/OTIO 导出）+ 字幕词级时间戳 + 120ms 硬闸；**无拖拽时间轴 UI、无速度、无 override 层**（`bin/cvs.mjs --help`、`scripts/edit.mjs`） | Timeline 2.0：拖拽排序 / 裁剪 / 拆分 / 变速 / 转场参数 / 撤销重做 + 脏段徽章；字幕工作台（改词 / 微调时间 / 高亮 / 字符强调）；Override 层；OTIO 导入 | **编辑一处只重渲一段**（对手重渲整片）：UI 显示“1 渲 18 命中 / 2.4s”；编辑操作全部进 plan manifest 哈希，改完仍可 `attest`——速度 + 可信双杀 | P3 |
| 9 | **文本即剪辑 / 智能修复**：Descript 文本剪辑 / Studio Sound / 去口头禅；CapCut 自动字幕 / 智能抠像 / 语音增强（R6 取证） | 剧本表格 + 词级 caption + SRT/VTT/ASS + 烧录；无静音/口头禅移除、无降噪、无按字幕编辑时间轴（`app/script/`、`scripts/caption.mjs`） | `cvs polish`：基于 ASR 词级时间戳的静音段 / 口头禅裁剪建议（dry-run）+ FFmpeg `afftdn` / loudnorm / 去呼吸音；字幕编辑即时间轴（改词 → 对应段脏） | 确定性、离线、可回滚：每条修复建议 = spec patch + 前后时长/响度证据；不引入模型进主链 | P3 |
| 10 | **一键短视频车道**：MoneyPrinterTurbo（~149.6k★）topic→成片、4 入口、批量、发布 | `new`（确定性规则）+ `flow plan`（brief→DAG）+ 素材库 / 生图 / 生视频 Provider + `voice.mjs` / `synth_voice.py` / caption（`bin/cvs.mjs --help`） | `cvs make "<一句话>"` + Studio「Make it」：brief → 3 版脚本（规则 + 可选 LLM）→ 风格/主题推荐 → 素材 → 配音/配乐/字幕 → 预览 → 构建 → Proof；默认离线确定性，可选项全显式 | 输出质量 + 品牌一致性 + 证据：一键不等于“能看就行”；`make` 出的每条片自带 QA/Proof，可 `again --set` 精修，可批量 + 多语言 | P3 |
| 11 | **互通格式**：OpenFilm 导出 FCP / Premiere / DaVinci / OTIO；Remotion OTIO 导出；HyperFrames timeline-import | `cvs edit --otio` 仅导出（`scripts/edit.mjs:115`）；`cvs film` 导出 OpenFilm-IR（`film.html + pages/`）；无 OTIO 导入 | OTIO / FCPXML 往返：`cvs edit --otio` 导出保持；新增 `cvs import otio`；文档写清 DaVinci / Premiere / FCP / OpenFilm 互转 | **双向桥**：专业 NLE 做“手感”，回 CVS 做确定性重渲 + 证据；“Any NLE → CVS 编译”是竞品都没有的闭环 | P4 |
| 12 | **帧级质量与证明**：Remotion LUT 库 / WebVTT / timeline markers；CapCut/Descript 主观“质感” | `qa-video.mjs` 已有可选 `--ref --min-vmaf` / SSIM；`qa-audio.py` 有 R128/LRA/True Peak；`attest` 四层；`taste/score` 存在；**无 pHash/闪变/签名**（`scripts/qa-video.mjs:35`、`scripts/attest.mjs`） | `cvs proof` 一页式证明（QA/taste/score/attest/工具链/命令/首漂移帧）；`cvs qa --ref` 阈值校准；pHash 去重 + 闪变筛查；`attest --sign`（minisign/sigstore/GitHub OIDC）+ 可选 C2PA sidecar | **公开 Repro Benchmark + 徽章**：字节一致率、首漂移帧、冷/暖/脏段耗时；竞品只能“声称”，CVS 给数字与可复跑的 CI 证据 | P5 |
| 13 | **设计系统→视频**：HyperFrames Frame.md；品牌模板 | 17 主题 + `brandKit`（logo 绑定 v4.19 已上画）+ brand apply/check/list + LUT 许可 | DTCG / W3C design tokens 导入（`cvs theme import tokens.json`）；品牌 token 全量校验（对比度 / 禁用词 / 安全区）；blocks 与 cases 统一消费 brandKit | 主题 token 变更 → 所有积木/案例重渲 + golden/attestation 随之更新；品牌一致性是可证明的 | P2 |
| 14 | **本地化**：社区翻译 / 多语言 UI；MPT 多语言 | spec 有 `locale` 字段（schema 命中 1 处），variants 无 locale 轴；README 仅中文 | locale 轴：翻译（可选 Provider）→ TTS 换语种 → 字幕重排 → 溢出 lint → 每 locale 独立 Proof；英文 README / docs / 画廊 | 一条 spec × N locale 批量，失败隔离可续跑；字幕换行与安全区按语言真重排，不是机翻硬叠 | P3 |
| 15 | **Agent 工具协议**：Remotion Skills over MCP；HyperFrames CLI JSON / 恢复 | MCP 23 工具 / 4 资源 / 3 提示词；Streamable HTTP；23+8 opt-in（`mcp/README.md`） | `cvs_make`、blocks/cases 资源、job 事件流/进度订阅；`--json` 全动词统一 | 所有错误带 `code / nextAction`，agent 可编程恢复；MCP 输出保持脱敏与默认只读 | P1 |

---

## 2. 战略判断（为什么这样排）

1. **赛道定义已迁移**：从“代码做视频的工具”变成“Agent 做视频、人做审美的协作环境”。CVS 若只做“更好的编译器”，会被 450 blocks + 桌面 Studio + 内置 Agent 的产品体验淹没；若丢掉“编译器 + 证据”，则变成又一个套壳 Agent。**v7 的站位是两者的交集：唯一能证明交付物可复现的 Agent 视频工厂。**
2. **分发 > 功能**：HyperFrames 的一周 29 个版本说明领先者在用发行速度换心智。CVS 功能密度已经很高（47 动词、184 个 scripts、72 套 unit），但一个新用户 30 分钟内走不完安装。**先把门槛打穿，再谈新能力。**
3. **Agent 是放大器，不是作者**：模型只产文本 / spec ops / 素材引用；冻结进 spec 后编译仍确定性。这样既拿到 Agent 体验，又保住护城河——而且“Agent 改完可验证”是竞品给不出的。
4. **积木与案例是“可验证”的载体**：空讲 `attest` 没人听；一条能 remix、能 1 命令验证的案例，比 10 页设计文档更能说服人。内容建设是 CVS 当前最低成本的高感知投入。
5. **增量编译是隐藏王牌**：对手的编辑 → 重渲整条片；CVS 的 plan 段哈希 + 缓存已经就绪，只差把它做成显式体验（UI 进度“缓存命中 18/19”、Proof 里写“本次只重渲 1 段”）与 benchmark 数字。
6. **本地优先是反向差异化**：HyperFrames 要账号 / credits / 云；Remotion 有公司许可门槛；OpenFilm 做桌面但社区在云端。CVS 的「无账号 + 离线 + 可自托管 + 可离线验真」对品牌方、教育、政企、隐私敏感创作是天然卖点。
7. **GB 级差距在生态不在代码**：CVS 的代码质量/测试密度很强；真正输的是“可被发现、可被安装、可被分享、可被复刻”。v7 的一半工程量在文档、案例、Action、安装器、英文门面——这些才是增长面。

---

## 3. 兼容矩阵

| 面 | v4.19.0 现状 | v7 目标 | 兼容策略 |
|---|---|---|---|
| 安装 / 分发 | git clone + npm ci；npm 未发布；Rust S1b 在仓 | `npx cvs`；`cvs setup` 自举；Rust 单二进制（S6 后）；Action | 旧源码安装保留；新入口只包一层；二进制与 Node 同 CLI/退出码 |
| CLI | 47 动词、退出码 0/2/10–15 | 新增 `make` / `add` / `blocks` / `share` / `proof` / `polish` / `bench repro` / `import` | 旧动词与 stdout 契约不变；新增动词独立测试，全部进 `schema/errors.json` |
| spec / plan | `spec.json` 唯一真相、段哈希、`patches` | **`overrides.json` 独立覆盖层**、`locale`、`audio.beats`/voice 资产、blocks 引用 | 旧 spec 字节语义不变；override 缺省空 = 旧行为；plan 哈希把 override 计入 |
| 渲染 | SwiftShader + raw 主链 + CDP 回退 + 段缓存 | 编辑后脏段单渲可视化；冷/暖不劣化；Rust S2/S3 并行链 | 默认链像素不变；新 profile/新能力独立 golden |
| QA | 视频 / 音频 / 文本 / 审美 / 评分 / 证书；VMAF/SSIM 可选 | pHash / 闪变 / 阈值校准 / `cvs qa --ref` 报告进 Proof | 只增报告与分层闸门；不放宽现有阈值 |
| MCP | 23 工具 / 4 资源 / 3 提示词（opt-in 后 31） | 增 `cvs_make` / blocks / cases / job 进度；资源可读 | 默认 23 工具 schema 不变；新工具走独立 opt-in 组 |
| Skill | 1 个 6KB 路由 + 30 references | **Skills 2.0**：8–10 个可安装 skills + `test-skill-eval` | 旧路由保留为总入口；references 不删，只补指针 |
| Studio | 五面板 + 多项目 / 自动保存 / 构建中心 / 时间轴模型 / 帧评审 | BYO-LLM Agent、point-and-ask、拖拽时间轴、字幕工作台、Make it | 多页原生 ESM 架构不变，不引 SPA/打包器；无配置时 Agent 隐藏 |
| 评审 / 协作 | 本机 review server + 评论锁 | 静态评审包 + `cvs share` + PR Action | 旧本机评审保留；静态包是新增导出格式 |
| 内容 | 27 风格 / 17 主题 / 24 领域 / 12 滤镜 / 16 推荐 | 50 blocks + 24 verified cases + DTCG token import | 现有 style/theme/domain 枚举与 URL 不变；blocks/cases 只增不改 |
| 本地化 | 中文文档；`locale` 字段仅 schema | EN README / docs / 画廊；locale 轴 + 字幕重排 + 多语 TTS | 中文主文档保留；英文为并列入口 |
| Rust | S0/S1a/S1b 完成；S2–S6 待做 | S2–S6 按 `docs/RUST-REWRITE.md`；单二进制分发 | Node 链在等价断言全绿前保持唯一发布形态；S6 后留一个版本周期兜底 |
| 发布 | v4.19.0 已发；npm 未发 | npm + Action + 二进制三路发布就绪 | 发版动作仍需操作者单独批准；本路线不执行 |

---

## 4. 阶段切片（每片独立可验收、可回滚）

> 命名：**D**=分发 / **A**=Agent / **C**=内容 / **E**=编辑闭环 / **R**=评审与 CI / **V**=证据 / **X**=Rust 与性能。每片自带独占文件域与验收断言；重负载（Chrome/FFmpeg 真渲）串行执行。

### P0 — 分发与首次体验（D）〔最高优先〕

**D1 `cvs setup` 自举与 `doctor` 可执行修复**
- 交付：`cvs setup [--yes] [--offline] [--mirror <url>]`：探测 Node/Chrome/FFmpeg/Python/字体；缺失项给一条可复制的修复命令；`--yes` 才执行安装/下载到用户缓存（managed toolchain）；`doctor --json` 机器可读；离线模式不访问网络；不静默修改系统。
- 验收：干净 Windows（仅 Node）→ 酒精式 `node bin/cvs.mjs setup --yes` 后 `doctor` 全绿；无网络时明确列出缺失项与离线包路径；`test-doctor` 覆盖新增字段；不引入新运行时依赖。
- 文件域：`bin/cvs.mjs`（仅挂动词）、新 `scripts/setup.mjs`、`scripts/doctor.mjs`、`scripts/lib/preflight.mjs`、`docs/OFFLINE.md`；禁改 `templates/`、`app/`。

**D2 npm 发布就绪 + `npx cvs` + 脚手架 + GitHub Action**
- 交付：`package.json` files/engines 复核；`npm pack` 自包含（含 fonts 预构建）；`npx cvs doctor` 在干净容器可用；`create-cvs` 模板目录（空项目/案例起步）；`.github/actions/cvs/action.yml`（composite：setup → lint → plan → build `--preview` → qa → attest → upload artifact）。
- 验收：`npm pack --dry-run` + 安装包测试（tarball 解压后 `bin/cvs.mjs --help` 通过）；Action 在示例 PR 上跑通并产出 artifact；`test-package`、`test-version-sync` 全绿；不改动旧 CLI 契约。
- 文件域：`package.json`（集成者）、`bin/`、新 `packages/create-cvs/`、`.github/actions/cvs/`、`.github/workflows/`、`docs/PUBLISH.md`。

**D3 英文门面 + 5 分钟上手（与 C4 合并实施）**
- 交付：`README.en.md`、`docs/en/QUICKSTART.md`、`docs/en/CLI.md`、中英互链；官网式静态页（可放 GitHub Pages，不引框架）；徽章：CI / cross-machine / Repro 徽章位。
- 验收：`test-doc-numbers` 对英文版同样生效（数字锚定同一真值）；所有 `node <file>.mjs` / `cvs <sub>` 引用存在；链接检查通过。

**D4 Rust 单二进制分发（依赖 X1；S6 后解锁）**
- 交付：`cvs-rs` 预编译产物 win-x64 / linux-x64 / macos-arm64；`install.sh` / `install.ps1`（校验 sha256）；`cvs --version` 与 Node 同值；README 安装段加二进制路径。
- 验收：`tools/parity` 在二进制上跑 7 fixtures plan 逐字节一致；`cvs attest --verify` 对历史证书通过；无 Node 环境可跑 plan/attest。

### P1 — Agent 原生化（A）

**A1 Skills 2.0 + 可安装布局 + Skill 评测**
- 交付：`SKILL.md` 保持总路由（≤6KB）；拆出 `skills/` 或 `plugin-skills/` 下 8–10 个 skill：`cvs-create`、`cvs-make`、`cvs-edit`、`cvs-review`、`cvs-attest`、`cvs-reverse`（参考片/参考图反推）、`cvs-import`（Remotion/HyperFrames/OTIO 入口说明）、`cvs-studio`、`cvs-slideshow`；目录布局兼容 `npx skills add`（`SKILL.md` frontmatter + 引用文件）；每个 skill ≤6KB。
- 评测：新 `scripts/test-skill-eval.mjs`：mock/真 agent 跑 20 条 brief。断言：①≤10 次工具调用达到合法 spec；②20/20 过 lint/plan；③失败路径下一轮能根据 `nextAction` 自纠；④不触网、不改 golden。
- 验收：`test-skill-eval` 全绿；skills 清单进 `SKILL.md` 与 README；`npx skills add` 兼容性手工验证一次并记录在 `docs/release-evidence` 式文档。
- 文件域：`SKILL.md`、`plugin-skills/**`、新 `skills/**`、`commands/`、`scripts/test-skill-eval.mjs`、`mcp/README.md`。

**A2 Studio BYO-LLM Agent（默认关闭、零网络）**
- 交付：`lib/llm/` 统一接口（OpenAI-compatible / Anthropic / Ollama 通过 env：`CVS_LLM_BASE_URL` / `CVS_LLM_API_KEY` / `CVS_LLM_MODEL`）；Studio 侧栏「Agent」：输入需求 → 返回 **typed spec ops**（`set` / `insertSegment` / `patchElement` / `regenerateCopy` / `bindAsset` 等白名单）；先 diff 预览，再「应用 / 丢弃」；undo 恢复上一 spec 哈希；审计日志只记 op 类型、目标路径、前后哈希，不记密钥。
- 硬约束：Agent **不能**直接写文件、不能运行 shell、不能改 `schema/`；所有 op 过 `spec-lint`；不配置 env 时 UI 隐藏且服务端 404 式不可用；离线模式有测试保证零外连。
- 验收：空白项目用自然语言一步生成合法 spec（diff 可见）；非法 op 被拒且给 `code/nextAction`；撤销后 `sha256(spec)` 与改前一致；`test-studio-agent`（fake LLM）覆盖全部 op 与拒绝路径。
- 文件域：新 `lib/llm/**`、`app/shared/agent.*`、`app/studio/*`、`server/studio-api.mjs`、`schema/errors.json`（集成者）、`scripts/test-studio-agent.mjs`。

**A3 Override 层（吸收 OpenFilm；不依赖 LLM，先落地）**
- 交付：`<project>/overrides.json`（或 spec 内 `overrides` 顶层，二选一，默认独立文件避免 spec 被手改污染）；结构：`{ segmentId | elementKey: { text?, style?, transform?, timing?, asset? } }`，带 `createdBy: "user" | "agent"` 与时间戳（不进渲染哈希）；`plan.mjs` 合并 spec+overrides 计算 `renderHash`/manifest hash；`cvs edit` 与 Studio 时间轴写 override；`cvs build` 显示 override 生效清单。
- 验收：改 spec 段内容（模拟 Agent 重写）→ 手动 override 仍生效；override 增删 → `renderHash` 仅在像素相关字段变化时变；旧 spec 无 override 时 `plan.json` 与 v4.19 逐字节一致（golden 不动）；`test-overrides` 覆盖冲突（spec 与 override 同键）/非法键/清除。
- 文件域：新 `lib/overrides.mjs`、`templates/plan.mjs`、`templates/timeline-core.mjs`、`scripts/compile.mjs`、`app/timeline/*`、`scripts/test-overrides.mjs`；schema 由集成者合并。

**A4 Point-and-ask（Studio + frames）**
- 交付：在画布/帧预览/时间轴选中文本元素、时段或帧区域 → 生成结构化上下文 `{segmentId, elementKey?, timeRange, rect?, framePng?, text?}`；请求 Agent → 只生成针对该目标的 spec ops / override 建议；预览高亮范围；「应用」走 A3。
- 验收：三类目标（元素 / 时间范围 / 帧区域）在真浏览器里各 1 条用例；未配置 LLM 时按钮不出现；选区域截图不落盘（内存/临时目录，退出清理）。
- 文件域：`app/frames/*`、`app/canvas/*`、`app/timeline/*`、`app/shared/agent.*`。

**A5 MCP 3.0（向后兼容）**
- 交付：`cvs_make`、blocks/cases 查询资源、job 事件（`cvs_jobs` / 进度订阅或轮询工具）、`cvs_proof`；默认 23 工具 schema 不变，新工具用 env 开关分组（如 `CVS_ENABLE_CONTENT_TOOLS=1`、`CVS_ENABLE_JOB_TOOLS=1`）。
- 验收：`test-mcp-server` / `test-mcp-http` 旧契约全绿；新工具单测；工具列表文档自动生成校验（`test-doc-numbers` 扩展）。

### P2 — 内容生态（C）

**C1 Block Registry（50 个可验证积木）**
- 交付：`content/blocks/<id>/block.json`（元数据：id / name / category / spec 片段 / 可绑定字段 / 许可 / 版本 / hash）+ `block.html`（或参数化页）+ golden still + `README`；`cvs blocks list [--category] [--json]`、`cvs blocks show <id>`、`cvs add <block-id> --segment <id> [--at t]`。
- 品类（50）：标题 8（大字标题/渐变标题/描边/逐字/遮罩揭示/打字机/卡片标题/分屏标题）、字幕与角标 6、数据与图表 8（数字滚动/柱形/折线/环形/进度/指标卡/对比/百分比）、步骤与列表 6、引用与证言 6、代码与终端 6（代码高亮/终端/文件树/diff/命令卡/API 卡）、CTA 与社证 5、其他 5（二维码/倒计时/时间线/价格表/评级）。
- 验收：50/50 过 `test-blocks`：lint、plan、静态 golden 帧逐字节（CJK 相位按 G13 口径）、`cvs add` 后 spec 合法、许可字段齐全；新增 blocks 不改旧 spec 行为。
- 文件域：新 `content/blocks/**`、`templates/blocks/**`、`scripts/blocks.mjs`、`scripts/test-blocks.mjs`、`assets/blocks/**`（预览）。

**C2 已验证案例画廊（24 条）**
- 交付：24 个领域各 1 条完整案例：`content/cases/<domain>/spec.json` + `cover.jpg` + `film`（720p 或低码率）+ `attestation.json` + `proof.html` + `LICENSE/attribution`；`content/cases/index.json`；静态画廊 `assets/cases.html`（可放 Pages）；`cvs new --from-case <domain>` 生成可改稿。
- 验收：CI quick 模式 24/24 构建 + `attest --verify` 通过；`--from-case` 产出的 spec 过 lint 且只改一处能增量重渲；画廊每条带「一键验证」命令与 Repro 摘要；不新增 profile/不碰旧 golden。
- 文件域：`content/cases/**`、`assets/cases/**`、`scripts/new-project.mjs`（只加 case 入口）、`scripts/test-cases.mjs`。

**C3 预设 2.0 + 设计 token 导入**
- 交付：24 领域 × 3 套 look（16 组推荐扩到 24 领域主推 + 变体）；`cvs theme import tokens.json`（W3C DTCG / 平铺 token 映射到 theme/brandKit）；品牌合规检查覆盖 blocks/cases。
- 验收：24×3 全过 lint/plan；DTCG 样例导入后生成主题可渲染；对比度/禁用词检查有测试。

**C4 英文门面（见 D3）** — 与 D3 同片实施，不重复。

### P3 — 创作闭环深度（E）

**E1 Timeline 2.0（spec-native，单轨）**
- 交付：Studio 时间轴拖拽排序 / 裁剪 / 拆分 / 变速（0.5–2×）/ 转场选择与参数；撤销重做；每段显示脏/缓存状态；「只重渲脏段」构建按钮；与 `cvs edit` 共用同一 `app/timeline/model.mjs`；操作写 override/spec（A3）。
- 明确不做：多轨、关键帧曲线、自由图层。
- 验收：真浏览器：改一段时长 → 仅该段重渲（构建报告 `rendered:1/cached:N`）；总时长 / 字幕 cue 正确；撤销恢复 spec 哈希；`test-timeline` 与 UI 套件全绿。

**E2 字幕工作台 + 字符级样式**
- 交付：词级字幕编辑器（改词、微调时间 ±、高亮词、字号/颜色/背景/描边/安全区、CPS 预警）；SRT/VTT/ASS 导入导出往返；Canvas 字幕与 SRT 同源断言保持 120ms 硬闸；`cvs polish`：静音/口头禅/去呼吸音建议（dry-run → apply 写 override，调用 ASR 词级时间戳 + FFmpeg `afftdn`/`loudnorm`）。
- 验收：改一个词 → 仅所在段脏；字幕样式切换 golden 受影响面最小；`test-voice-captions` 51+ 现有全绿 + 新用例；polish 不改原音频（写新资产，原资产哈希不变）。

**E3 locale 轴 + 批量 CSV**
- 交付：`spec.locale`（BCP-47）+ `variants --axes "locale:en,ja"`；翻译走可选 Provider（env），无 Provider 时只做字幕/locale 重排不机翻；每 locale 独立 TTS/字幕/安全区溢出检查/Proof；`cvs batch data.csv --template spec.json`（行级失败隔离 + `resume`）。
- 验收：1 spec × 3 locale 全过 lint/build（短样片）；100 行 CSV 中注入坏行 → 其余成功、坏行进清单、resume 只补坏行；旧无 locale spec 行为不变。

**E4 `cvs make` / Studio「Make it」一键车道**
- 交付：`cvs make "<brief>" [--seconds 15] [--platform douyin] [--out dir] [--json] [--no-build]`：确定性规则生成 3 选题/脚本骨架 → 推荐主题/风格 → 拉取/选择素材（本地优先；网络素材需显式 `--online`）→ 配音/配乐/字幕 → spec → 预览 → 构建 → Proof；Studio 同流程向导；可选 LLM 仅生成文本候选，冻结后走 spec。
- 验收：离线默认：`cvs make "15 秒赛博朋克新品发布"` ≤ 3 条命令内出合法 spec + 可构建；`--no-build` 秒级返回；同一 brief 两次运行 spec 哈希相同（无 LLM 时）；非技术用户路径在真浏览器 1 条用例通关（无终端）。
- 文件域：新 `scripts/make.mjs`、`scripts/nl2spec.mjs`（仅加钩子）、`app/wizard/*`、`app/studio/*`、`bin/cvs.mjs`。

**E5 品牌上画 2.0**
- 交付：logo 水印（位置九宫格 / 缩放 / 透明度 / 安全区 / 入场退场）；brandKit 的色/字/禁用词/logo 全链路（blocks、cases、make）；`cvs brand check` 输出逐条通过/违反与证据帧。
- 验收：logo 在像素 golden 可见；四角安全区对齐；brand check 与 lint 联动；错配禁用词被拒并给定位。

### P4 — 评审、协作与 CI（R）

**R1 静态评审包 + `cvs share`**
- 交付：`cvs share <spec> --out review-bundle/`：单文件夹自包含（`index.html` + 预览视频/帧 + 评论 JSON + Proof + 哈希清单）；`cvs share --serve` 起本机/LAN 评论服务；`cvs share --to github-pages|netlify`（token 从 env，显式 `--yes`）；评论带时间码/帧坐标；审批状态；`cvs share --import` 把评论导回项目。
- 验收：断网打开 bundle 可播放、可看 Proof、可 `attest --verify`；篡改视频字节 → 页面标红 FAIL；`--serve` 多端评论并导出 JSON；不引入新运行时依赖。

**R2 GitHub Action + PR 预览**
- 交付：`.github/actions/cvs/action.yml` 完整版：输入 spec/平台/时长上限；输出 `preview.mp4`、海报帧、QA 摘要、attestation、comment body；workflow 示例 `examples/pr-preview.yml`；在 PR 上评论/更新（幂等更新同一条评论）；fork 只读兼容。
- 验收：样例 PR 评论包含：预览链接/嵌入、时长、QA PASS/WARN、Proof 摘要、重渲段数；失败时评论给出首个错误 `code + nextAction`；Action 自身有测试夹具（本地 act/脚本模拟）。

**R3 OTIO 往返**
- 交付：`cvs edit --otio` 导出保持；新增 `cvs import otio <file.otio> --out spec.json`（支持 tracks/clips/时长/转场映射，未知字段写 `meta.notes` 不静默丢）；FCPXML/Premiere 说明文档；`cvs film` 导出保持。
- 验收：导出→导入往返 fixture 时长/段数/顺序一致；DaVinci/Premiere 手工打开记录一次（文档附截图/版本）；坏文件报 `E_*` 不落盘。

**R4 版本视觉 diff**
- 交付：`cvs diff v1 v2 --visual`：帧网格差分（首/中/尾）、QA delta、attestation 差异、变更摘要（文案/时长/主题）；输出 HTML/JSON；Studio 版本页接入。
- 验收：同版本 diff 为空；改一段后只该段帧差异非零；证据不重算已有哈希。

### P5 — 证据护城河 2.0（V）

**V1 一页式 Proof**
- 交付：`cvs proof <out.mp4|spec> [--out proof.html]`：自包含静态页（摘要 + 四层证据 + QA/taste/score + 工具链 + 哈希命令 + 首漂移帧 + 缓存/重渲段数）；可嵌入 `share-bundle`；replace/upgrade `app/verify/` 保持兼容；可选 PDF 导出（用浏览器打印，不引库）。
- 验收：离线打开可验；篡改任一输入 → FAIL 且指出层；`test-proof` 覆盖 PASS/pass-with-note/FAIL 三态；旧 `attest --verify` 语义不变。

**V2 客观质量指标接线**
- 交付：`cvs qa <mp4> --ref <ref.mp4> --min-vmaf 95 --min-ssim 0.98`（已有 VMAF/SSIM 入口完善）、pHash 去重（段/帧重复）、闪变筛查（WCAG 亮度差）、音频 R128/LRA/True Peak/立体声相关度报告；结果写入 proof。
- 验收：金样校准（同源 vs 压缩件 VMAF/SSIM 值在断言区间）；不产生假绿；旧 QA 报告字段不删只增。

**V3 签名与来源（可选）**
- 交付：`cvs attest --sign minisign|github-oidc|sigstore`；`cvs attest --verify` 支持验签；CI release 用 GitHub OIDC 签名；可选 C2PA sidecar（`--c2pa`，默认不启用，依赖可选，不装则明确报缺失）。
- 验收：签名后验签通过；改 1 字节 framemd5/容器失败；无密钥环境保持旧行为。

**V4 Reproducibility Benchmark（公开标准）**
- 交付：`cvs bench repro <spec> [--runs 3] [--json]`：输出 schema `repro-report/1`——同机字节一致率、跨机（toolchain-aware 同链严格 / 异链 note）、首次漂移帧、冷/暖耗时、缓存命中、脏段重渲耗时；`BENCHMARKS.md` 用可复跑命令生成；Nightly 发布 artifact；README 徽章。
- 验收：当前旗舰/41s 夹具的基线报告入库；CI 每次 nightly 更新；阈值回归（warm 变慢 >20%）报警；报告可被第三方按文档复跑。

**V5 增量性能与可见性**
- 交付：构建事件补充 `renderedSegments/cachedSegments/bytes`；CLI `--json` 与 Studio 进度显示「缓存命中 18/19」；性能目标：41s 夹具 warm ≤50s（基线 34–63s），单段脏重渲 ≤10s（1080p 短段）；`docs/PERFORMANCE.md` 更新。
- 验收：`test-render-perf --quick` 达标；缓存命中率断言在未改动段=100%。

### P6 — Rust 收口与性能（X）

**X1 Rust S2–S6**（按 `docs/RUST-REWRITE.md` 原计划，不重复展开）
- S2 CDP still → S3 视频 + QA → S4 证书双向兼容 → S5 Bot/MCP → S6 CLI 切换（Node 兜底保留一个版本周期）。
- 验收：沿用 `tools/parity/*` 严格模式；每一步叠加对应 parity 门禁；任一步不达标的停在该阶段。
- 文件域：`crates/**`、`tools/parity/**`、`Cargo.toml`、CI rust-parity job。

**X2 渲染性能（Node 链与 Rust 链共用目标）**
- 交付：浏览器池复用、并发调度改进（不改像素）；`docs/PERFORMANCE.md` 记录 41s 冷/暖与脏段实测；冷启动优化（字体预热批量化已做，继续合并段预热）。
- 验收：golden 逐字节不变；warm 比 v4.19 基线不劣化且目标 ≤50s；`test-render-perf` 门槛纳入 nightly（已有 `--quick`）。

---

## 5. 验收断言总表

### 5.1 分发与上手
- 干净机器（仅 Node 或单二进制）：`cvs setup` → `cvs doctor` → `cvs make` → 成片 ≤ 10 分钟，≤ 3 条命令。
- `npm pack` 包自包含；`npx cvs --help` 可用；GitHub Action 在示例 PR 产出预览 + 证据。
- Rust 二进制与 Node 在 7 fixtures 上 `plan.json` 逐字节同 sha256；`attest --verify` 历史证书兼容。

### 5.2 Agent 与编辑
- 20 条 brief 的 `test-skill-eval`：≤10 次工具调用达到合法 spec，20/20。
- Studio Agent：离线零外连；所有改动 = spec ops + diff；撤销恢复 spec 哈希；非法 op 有 `code/nextAction`。
- Override：Agent 重写后人工改动保留；无 override 时旧 plan 字节不变。
- 时间轴/字幕：编辑一段 → `rendered:1`、其余缓存命中 100%；总时长与 cue 正确。

### 5.3 内容与证据
- 50/50 blocks、24/24 cases 过 CI 确定性/验证门禁；`cvs new --from-case` 可用。
- `cvs proof` 离线可验、三态正确；`cvs bench repro` 报告可被第三方按文档复跑。
- 不放宽任何旧阈值；旧 golden 不变（新 profile 独立 golden）。

### 5.4 工程纪律
- `test:unit`、`test:integration`、`test-all --layer all` 全绿；新套件注册进 `scripts/test-all.mjs`。
- 版本六方同步（pkg / lock / SKILL / 两插件 / Cargo）；`test-doc-numbers` 中英文同真值；`schema/errors.json` 与 `docs/ERRORS.md` 同步。
- 每片必须有：独占文件域、禁止修改文件域、验收命令、确定性影响说明；共享文件（`package.json`、`schema/`、`templates/themes.js`、`README`、`CHANGELOG`、`assets/demos`）由集成者串行合并。

---

## 6. 明确不做（更新 anti-scope）

1. **多轨 NLE、关键帧曲线、自由图层**——不做；只做 spec-native 单轨 + override 层 + 文字级编辑 + 变速/转场参数。
2. 逐帧 inpainting / 逐帧重绘；换脸、声音克隆、真人数字人——不做。
3. 自研文生视频/文生图/LLM 模型；生成模型与模型调用不进默认构建主链（Provider 只在显式启用时产素材/文本）。
4. 自建云渲染 / AWS Lambda 托管服务——不做；用自有 CI 矩阵（Action/nightly）与用户自带算力/第三方部署。
5. 在线素材/模板**交易**市场——不做；做内置 blocks/cases + PR 贡献 + 自托管画廊。
6. 实时多人协同（CRDT/presence）——不做；做异步评审包 + 评论 + 审批。
7. 重型 Electron 桌面客户端——不做；Rust 单二进制 + 可选薄壳（Tauri/WebView 托盘，后置）。
8. 移动原生 App——不做。
9. 搬运 GPL/AGPL 代码进发行链——不做；只作子进程/协议隔离或情报。
10. 为追竞品“逐帧对齐”复制他人页面/组件——不做；只借概念与交互模式，全部自研并记录来源。

---

## 7. 执行顺序、并行与文件域

1. **P0（D1 + D2 + D3）与 A1 并行**：分发与英文门面先打开获客漏斗；Skills 2.0 与分发天然同车。
2. **A2/A3 与 C1/C2 并行**：Agent（`lib/llm`、`app/studio`、`app/timeline`）不写 `content/`；内容车道（`content/blocks`、`content/cases`）不写 `templates/plan.mjs`。
3. **E1/E2 与 R1/R2 并行**：编辑闭环改 `app/*`；评审/Action 改 `.github/`、`app/review`、新 `scripts/share.mjs`。
4. **E3/E4/E5 与 V1/V2 并行**：locale/make/brand 改 `scripts/*` + `schema/`（集成者合并）；Proof/QA 改 `scripts/qa-*`、`scripts/attest.mjs`。
5. **V3/V4/V5 与 X1/X2 并行**：证据链与 Rust/性能互不共享文件（除 `package.json`/CI）。
6. **R3/R4 + C3 + D4 收尾**：互操作、预设、二进制分发。
7. **全量 critic + verifier + scribe**：独立挑刺（带 path:line）、真机冒烟、README/CHANGELOG/证据收尾。

**文件域冻结（摘要）**

| 车道 | 独占文件域 | 禁止修改 |
|---|---|---|
| D 分发 | `package.json`（集成者）、`bin/`、`scripts/setup.mjs`、`scripts/doctor.mjs`、`packages/create-cvs/**`、`.github/actions/**`、`.github/workflows/**` | `templates/`、`app/` |
| A Agent | `SKILL.md`、`skills/**`、`plugin-skills/**`、`commands/**`、`lib/llm/**`、`app/shared/agent.*`、`app/studio/*`、`mcp/server.mjs`（A5 串行） | `templates/plan.mjs`（A3 阶段允许）、`schema/`（集成者） |
| C 内容 | `content/blocks/**`、`content/cases/**`、`templates/blocks/**`、`assets/blocks/**`、`assets/cases/**`、`scripts/blocks.mjs`、`scripts/test-blocks.mjs`、`scripts/test-cases.mjs` | `templates/plan.mjs`、`schema/` |
| E 编辑 | `app/timeline/**`、`app/frames/**`、`app/canvas/**`、`app/wizard/**`、`app/script/**`、`lib/overrides.mjs`、`scripts/make.mjs`、`scripts/polish.mjs`、`scripts/variants.mjs` | `app/shared/tokens.css`（只消费） |
| R 评审 | `app/review/**`、`scripts/share.mjs`、`scripts/import-otio.mjs`、`scripts/diff-visual.mjs` | `.github/actions/**`（D2 先落骨架） |
| V 证据 | `scripts/qa-video.mjs`、`scripts/attest.mjs`、`scripts/proof.mjs`、`scripts/bench-repro.mjs`、`scripts/caption.mjs`、`scripts/voice.mjs` | `templates/`、`app/` |
| X Rust | `crates/**`、`tools/parity/**`、`Cargo.toml` | `bin/cvs.mjs`（S6 由集成者切换） |

共享文件冻结：`package.json`、`schema/project.spec.schema.json`、`templates/themes.js`、`README.md`、`README.en.md`、`CHANGELOG.md`、`assets/demos/*`——仅集成者/scribe 在里程碑合并；同一时刻最多 2 条重车道并行，真渲/浏览器套件串行。

---

## 8. 投入产出排序（Top 12，按感知/工程比）

| 排名 | 切片 | 用户感知 | 工程 | 说明 |
|---:|---|---|---|---|
| 1 | D1 + D2 分发（npm/`cvs setup`/Action） | 极高 | M | 把“装不上”变成“3 条命令”；增长瓶颈 |
| 2 | C2 已验证案例 24 条 | 极高 | M | 直接回答“能做出什么”，每条可 1 命令验证 |
| 3 | C1 Blocks 50 | 高 | M | 让“丰富”可见、可装、可组合 |
| 4 | A1 Skills 2.0 | 高 | M | 对 agent 用户/评测/传播都是入口 |
| 5 | E4 `cvs make` 一键车道 | 高 | M | 对标 MPT 的核心体验，离线默认 + Proof |
| 6 | A3 Override 层 | 高 | S–M | 让“改稿”与“Agent 重写”不互相覆盖 |
| 7 | A2 + A4 Studio Agent / point-and-ask | 高 | L | 体验断层：受控、可审计、可撤销 |
| 8 | V1 Proof + V4 Repro Benchmark | 高 | M | 把护城河翻译成用户语言与行业尺子 |
| 9 | R1 + R2 评审包 + PR Action | 高 | M | 团队交付与开发者传播 |
| 10 | E1 + E2 时间轴 + 字幕工作台 | 高 | L | 编辑闭环的“手感” |
| 11 | E3 locale 轴 + CSV 批量 | 中–高 | M | 出海/电商刚需 |
| 12 | R3 OTIO 往返 + V2 质量指标 | 中 | S–M | 专业工作流互通与客观质感 |

---

## 9. 与 v6 / RUST-REWRITE 的关系

- **v6 已完成/已随 v4.19.0 落地**：Studio 多项目/自动保存/构建中心/评审/验证页；时间轴编译器；Premium 真实性；27 画风配乐 + 母带 + BGM ducking；用户 VO + 词级字幕 + 120ms 硬闸；MCP 23 工具/资源/提示词/Streamable HTTP；浏览器/Bot 驾驶舱 + 真浏览器门禁 16 项；持久历史/缓存治理；Rust S0/S1a/S1b。
- **v6 未清尾 → v7 接管**：1080p 旗舰 demo（V5 → 归入 C2 案例之外的 `assets/demos` 重建，scribe 统一做）；10-bit / ProRes / AV1 / HDR（未动）；Fountain / Markdown / Storyboarder 导入（未动，归 R3 邻域）；PR 预览 Action（→ R2）；C2PA / Sigstore（→ V3）；VMAF/SSIM 已有可选入口，pHash/闪变/阈值校准（→ V2）。
- **RUST-REWRITE**：本路线不改变其阶段与验收；D4（单二进制分发）与 X2（性能）依赖其 S6；Rust parity 仍为硬门禁，Node 兜底保留一个版本周期。

---

## 10. 证据、来源与未核实项

### 10.1 本轮取证（2026-12-18）

- HyperFrames 仓库页：<https://github.com/heygen-com/hyperframes>（109.9k★ 页显；10 skills；约 450 blocks；browser/desktop Studio；cloud/Lambda；share；Frame.md；连接器）
- HyperFrames Releases：<https://github.com/heygen-com/hyperframes/releases>（v0.10.46 2026-12-15；v0.10.45 12-15 timeline-import；v0.10.44/43/42 12-13/12-12）
- Remotion 仓库页：<https://github.com/remotion-dev/remotion>（80.2k★ 页显；Remotion License；Elements/effects/transitions/LUT/Player/Editor Starter/Mediabunny）
- Remotion Releases：<https://github.com/remotion-dev/remotion/releases>（v4.0.550 2026-12-14 timeline markers/LUT/WebVTT/agent support；v4.0.548 effects library）
- Remotion Agent Skills：<https://www.remotion.dev/docs/ai/skills>（14 skills；Skills over MCP 实验）
- Remotion Editor Starter：<https://www.remotion.dev/docs/editor-starter>
- OpenFilm 仓库页：<https://github.com/openfilm/openfilm>（10.9k★ 页显；MIT；film.html + frame(t)；overrides；4 editors；OTIO/FCP/Premiere/DaVinci；desktop Mac/Win）
- OpenFilm Releases：<https://github.com/openfilm/openfilm/releases>（v0.5.7 2026-12-14；v0.5.4 12-08 同时编辑/连接器/Cut 关键帧；v0.5.3 12-03 多时间线/音量关键帧/字符样式）
- MoneyPrinterTurbo 仓库页：<https://github.com/harry0703/MoneyPrinterTurbo>（~149.6k★ 页显；MIT；4 入口；批量；发布；pip/Docker/Colab/desktop）
- Motion Canvas 仓库页：<https://github.com/motion-canvas/motion-canvas>（21.3k★ 页显；MIT）
- CVS 本地：`README.md`、`CHANGELOG.md`、`bin/cvs.mjs --help`、`docs/RUST-REWRITE.md`、`docs/ROADMAP-v6.md`、`docs/CLUSTER-PLAN.md §9`、`scripts/qa-video.mjs`、`scripts/edit.mjs`、`app/*`、`mcp/README.md`。

### 10.2 未核实项（如实）

| 项 | 状态 | 影响 |
|---|---|---|
| GitHub REST API 星数/许可证/pushed_at | 匿名限额耗尽；星数取仓库页四舍五入值 | 精确值与日期以 API 复跑为准：`gh api repos/<owner>/<repo> --jq '[.stargazers_count,.license.spdx_id,.pushed_at]'` |
| HyperFrames / Remotion / OpenFilm 各功能的真实“手感”与稳定性 | 仅页面/文档取证，未实际安装运行 | 竞争结论以公开材料为准；后续若做对标实验以本机实测替代 |
| MoneyPrinterTurbo 12 月最新 release | 仓库页未给 release 日期；API 限额 | 只引用其 README 能力面，不断言 12 月新功能 |
| CapCut / Descript / Premiere / DaVinci / Opus Clip 的 12 月更新 | 闭源，未取得可复核公告 | 只沿用 R6 已取证能力，不做“最新”断言 |
| Remotion 许可证全文与价格分档 | 页面只显示“公司需 Company License” | 商务/法务引用需查 `LICENSE.md`；不影响本路线吸收级 |
| OpenFilm 的 LICENSE 具体文本 | 仓库页标 MIT；README 链接 LICENSE 未展开 | 仅借概念/交互，不搬代码 |
| `npx skills add` 的跨客户端兼容范围 | 依据 Remotion 文档与 OpenFilm README | 上线前做一次真安装验证并记录 |
| 107 个新增功能里“用户最买账”的排序 | 基于 R6 报告 + 本轮页面信号推断 | 上线后以 Gallery/Install 数据再校准 |
