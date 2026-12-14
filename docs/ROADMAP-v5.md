# ROADMAP v5 — 可信交付与纵向主路径

> 制定：2026-12-05。输入：2026-12-05 主会话实测取证与已批准的 CVS 顶级优化方案。
> 目标：先把已完成的 v4.17–v4.18.1 固化为可信、可安装、可验证的产品，再提升核心吞吐与 agent 体验。
> 纪律：本阶段不 commit、不 push、不打 tag、不创建 Release；对外动作需操作者另行批准。

## 1. 当前基线与边界

- `package.json` 版本为 4.18.1，HEAD 为 `387f333`；v4.17.0、v4.18.0、v4.18.1 的成果均在工作树中未提交。
- 工作树包含既有 v4.17–v4.18.1 成果与本轮 v5 改动；任何切片不得回退或覆盖这些既有成果。
- 对外门面仓 `NaIWaniubi/cvs-verifiable-video` 当前只有 `v4.13.0`；npm 包名 `code-video-showcase` 当前 404。
- 本机实测环境：Node 24.22.1、Chrome 158、FFmpeg 7.0.2、Python 3.12；16 逻辑核 / 32GB 内存，项目盘曾只剩 26GB。
- 2026-12-05 全量门禁与性能基线未取得：后台实测随 ZCode 运行时崩溃中断。本路线图把“补齐基线”列为阶段 0 的硬门禁。

## 2. 兼容矩阵

| 面 | 现状 | v5 目标 | 兼容策略 |
|---|---|---|---|
| CLI | 约 40 个动词 | 保留全部动词与退出码 | 只新增包装与预检，不改旧命令语义 |
| spec / plan | `spec.json` 为唯一真相 | 保持 schema 与段哈希稳定 | 新能力通过可选字段；旧 spec 逐字节语义不变 |
| 渲染 | SwiftShader + rawvideo 主链 + PNG/CDP 回退 | 像素不变前提下提升吞吐 | 任何优化以 framemd5 分层对拍为前置 |
| QA | 视频/音频/文本/审美/证书 | 保持 FAIL/WARN/ADVISORY 口径 | 不为转绿放宽阈值；已知问题显式登记 |
| MCP | 15 个工具 | 覆盖核心 CLI 动词 | 新增工具，不改既有 schema |
| Skill | 6KB 路由 + references | agent 可自助出片与纠错 | 保留路由结构，只补指针与示例 |
| 安装 | git clone + Node/Chrome/FFmpeg/Python | 提供 npm/脚手架/容器入口 | 旧安装路径保留；Python 后续可移除 |
| 发布 | 门面仓 v4.13.0、npm 未发布 | 可发布状态 | 本阶段只准备，不执行发布 |

## 3. 阶段切片

### 阶段 0 — 固化与基线（P0）

- [x] S0-1 空闲机器上运行 `npm run test:all`、`npm run test:browser`、`npm run gate`、`npm run fixture:e2e`、`npm pack --dry-run`（浏览器重负载按 recipes/frames/recovery 等拆分串行复跑，避免并发 OOM）。
- [x] S0-2 冷/热构建性能基线：41 秒夹具分别以 concurrency 1/2/4 测量墙钟、fps、缓存命中与阶段耗时。
- [x] S0-3 将 v4.17–v4.18.1 的既有成果固化为可还原备份；是否 commit/push 由操作者单独批准。

验收：命令、退出码、套件数、断言数、失败原文全部落盘；工作树未被测试改写。

### 阶段 1 — 运行安全与门禁可信（P0）

- [x] S1-1 新增磁盘/内存预检：渲染前检查剩余空间与可用内存，不足时 fail closed 并给出 `cvs gc` 指引。
- [x] S1-2 `cvs doctor` 展示预检结果；保留旧环境探测行为，并新增 `--preflight-only` 轻量入口。
- [x] S1-3 统一测试入口与报告口径：失败计数不得为 null 或被聚合器吞掉；known-red 单独计数。
- [x] S1-4 nightly 已知问题显式化：D7 三条光栅边界进入“断言 + 观测漂移摘要”双匹配、带到期日的登记；当前无活跃豁免，CI 签名待采集。

验收：注入低磁盘/低内存条件时构建在渲染前退出；doctor 输出可机读；测试报告 `ok=false` 与 failed 计数强一致。

### 阶段 2 — 核心引擎（P1）

- [x] S2-1 审计内建页面的 raw/canvas/CDP 捕获路径，默认链移除非确定截图回退。
- [x] S2-2 常驻浏览器池替代“每段新起 Chrome”，保持 page/context 隔离（现有 `render-batch` 已实现，本轮审计确认）。
- [x] S2-3 motion-blur 改为首次编码前 `tmix+fps` 单次编码，删除 `.preblur.mp4` 中间片。
- [x] S2-4a 容器镜像静态硬化：同字体栈、非 root、`.dockerignore`、轻量自检；真实 `docker build` 留作发布门禁。
- [x] S2-5 concat 字节缓存：输入段/音频/spec/plan/实现/工具链与输出哈希全匹配时跳过重复拼接；`--no-cache/--no-resume` 强制绕过。
- [x] S2-6 spec 画幅下发：timeline-core 将 `--width/--height` 写入每段 renderArgs，避免非 1080p 规格段缓存几何校验失败。
- [x] S2-7 高并发冷启稳定性：`Page.navigate` 使用页面预算、raw POST 10s 上限、worker 错峰 2.5s、`DevToolsActivePort` EBUSY 重试。

验收：每项优化均做同输入 framemd5 对拍；像素不变才允许合入；吞吐目标在基线后冻结。

### 阶段 3 — 产品聚焦与 agent 体验（P1）

- [x] S3-1 README 改为 200 行以内的 5 分钟上手，长文档迁入 `docs/`。
- [x] S3-2 MCP 覆盖 `ref`、`ref video`、`deliver`、`flow`、`ingest`、`score`、`variant`、`gc` 等核心动词。
- [x] S3-3 建立 50–100 条 brief→spec 金样评测集与通过率报告。
- [x] S3-4 npm/脚手架/容器入口达到可发布状态；`npm pack --dry-run` 已验证自包含，本阶段不发布。

验收：真实 agent 从 SKILL.md 出发可在有限调用内完成首片；MCP 23 工具回归全绿；README Quickstart 与 `cvs --help` 对齐。

### 阶段 4 — 分发与护城河（P1）

- [x] S4-1 浏览器端证书复核页：拖入 MP4 + attestation 即可离线校验容器/证书自摘要/帧层结构，并明确帧层需 CLI 重算。
- [x] S4-2 跨机证明徽章与 Release 证据模板。
- [x] S4-3 文档归档：CHANGELOG 拆最近版本与历史；ROADMAP/feedback 迁入 `docs/history/`。

验收：复核页不依赖服务端；徽章指向真实 workflow；旧链接保留重定向或明确归档说明。

## 4. 集群执行约束

- 当前基线不干净，Tower 无法安全使用；采用同仓文件域隔离集群，最多 2 个 builder 并行。
- 每个切片必须声明独占文件域、禁止修改文件域、验收命令。
- 重负载构建/浏览器测试串行；启动前检查可用内存，避免再次触发 OOM。
- 网关并发失败时按序重试，不扩大并发。
- 本阶段所有成果保留在工作树，供操作者审核；commit/push/tag/release 均不执行。

## 5. 独立审查收口（2026-12-05）

| Finding | 修复 | 回归 |
|---|---|---|
| MCP 写路径/dry-run 语义 | 全工具路径过根目录闸；布尔参数严格解析；deliver 默认 outDir 复验；compile dry-run 失败不落盘 | `test-mcp-server`、`test-preflight` |
| npm 缺字体锁 | `shared/fonts.lock.json` 加入 files 白名单 | `test-package`、pack dry-run |
| known-red 假绿 | 断言 + 观测漂移摘要双匹配；空摘要不豁免；过期硬失败 | `test-known-red`、本地 D7 56/56 |
| master 卷未预检 | `collectPreflightMany([outDir, master])` | `test-preflight` 17/17 |
| 冷基线复用热缓存 | 每次新 `run-<timestamp>` + 每档新 outDir；cold 不禁用缓存写入，保证 warm 可命中 | `test-bench-build` |
| 发布证据可用旧报告 | 校验 ok/failed/suites 一致性，绑定报告 HEAD、来源路径与 SHA-256 | `test-release-evidence` |
| 路线图数字漂移 | 移除易变计数，更新 README/known-red 状态 | `test-doc-numbers` |
| data-race 字体子集竞态 | `loadingdone` 后失效标题字号缓存；启动预载实际中文用字 | `test-recipes` 95/0，最终复跑 92/0，冷/热解码像素哈希一致 |
| spec 画幅未下发 | timeline-core renderArgs 增加 `--width/--height` | `test-concat-cache` 逐段 640×360 断言 |
| warm 重复 concat | 输入/输出字节级缓存；实现与工具链变化自动失效 | `test-concat-cache` miss→hit、master 字节/mtime 不变、篡改失效 |
| c4 冷启超时/EBUSY | 导航页面预算、raw POST 10s、错峰 2.5s、端口文件 EBUSY 重试 | recovery 21/21；c4 cold 1053.1s / warm 34.2s 全绿 |

## 6. 当前进度

| 切片 | 状态 | 负责人 | 证据 |
|---|---|---|---|
| S0-3 工作树备份 | done | 主线程 | `cvs-backup-20261205`：bundle + patch + 36 项未跟踪归档 + SHA256 校验 |
| S1-1/S1-2 磁盘内存预检 | done | Builder A / 主线程收尾 | `test-preflight` 串行 17/17；低内存真实 fail closed；`doctor --preflight-only` |
| S1-3/S1-4 门禁与 known-red | done（fail-closed） | 主线程 | concat 修复后完整 UNIT 70 套 / 769 通过 / 0 失败；D7 双匹配机制完成，当前无活跃豁免，本地 56/56 |
| S2-1/S2-2 捕获链与浏览器池 | done | 主线程审计 | `render-batch` 每 shard 单浏览器、页面隔离；raw 主链与 CDP 回退边界已确认 |
| S2-3 motion-blur 单次编码 | done | 主线程 | 真机双跑字节一致、30 帧 @30fps、无 `.preblur.mp4` |
| S2-4 容器镜像 | done（静态） | 主线程 | `.dockerignore` + 同字体栈 + 非 root + 轻量自检；Docker daemon 未运行，真实 build 留发布门禁 |
| S3-1 README/归档 | done | 主线程 | README 171 行；旧 README 与 CHANGELOG 历史入 `docs/history/` |
| S3-2 MCP 23 工具 | done | Builder B / 主线程收尾 | 线协议 11 组检查全绿；新增 8 个核心动词 |
| S3-3 nl2spec 金样 | done | 主线程 | 50/50；valid/determinism/semantic 均 100%；旧 20 条回归全绿 |
| S3-4 npm 自包含 | done | 主线程 | 最终 dry-run 37.15MB / 1628 文件 / 1187 字体 / demo+证书 / 缓存模块+测试 / 0 噪声 |
| S4-1/S4-2 复核与证据 | done | 主线程 | 真实 demo pass-with-note + 篡改 fail；release-evidence 本地收集 |
| S0-2 性能基线工具 | done | 主线程 | `bench-build.mjs` 冷/热分档、阶段计时、JSON/Markdown 报告 |
| S0-1/S0-2 全量浏览器与性能基线 | done | 主线程 | recipes 最终 92/0；recovery 21/21；frames 79/0；strict e2e cold 1139.6s → warm 176.5s，QA 0 fail；attest pass；最终 1/2/4 cold/warm 全绿，warm 均 19/19 段命中 + concatCache=hit |
| S2-5 concat 字节缓存 | done | 主线程 | 小样 miss→hit；41 秒 strict warm 19/19 段命中，concat 236.8s → 0.203s，总构建 1139.6s → 176.5s |
| S2-6 spec 画幅下发 | done | 主线程 | 640×360 小样六段实测均为 640×360；段缓存正常写入 |
| S2-7 高并发冷启稳定性 | done | 主线程 | recovery 21/21；c4 cold 1053.1s / warm 34.2s，19/19 段命中，concatCache=hit |
