# CVS → Rust 重写计划（RUST-REWRITE）

> 制定：2026-12-15；基线更新 2026-12-17：CVS v4.19.0（代码终态 `3a21eaa` + 文档/证据收尾；tag v4.19.0 / 门面 `cvs-verifiable-video` 同指最终 HEAD，CI 全绿）。
> 纪律：不重启现网 Node 链；Rust 链以「并行第二实现 + 字节级等价断言」增量落地，任一阶段不达标即停在该阶段。
> 用户常设要求：重大改造先落盘兼容矩阵 / 阶段切片 / 验收断言（本文件即该产物）。

## 0. 目标与非目标

**目标**：用 Rust 重写 CVS 的**确定性编译器核心**（spec 校验、plan 编译、确定性渲染调度、QA/证据链、CLI/MCP 门面），最终以单一 `cvs` 二进制替代 Node CLI 的生产路径；浏览器驱动保留 Chrome（CDP），但由 Rust 进程直接编排。

**非目标（本计划不做）**：
- 不重写模板页（HTML/Canvas 页面保留原样，Chrome 渲染仍是唯一像素来源）。
- 不重写 Studio 前端（web 资产原样、由 Rust 静态服务托管）。
- 不追求一次切换；Node 链在等价断言全绿前保持唯一发布形态。

## 1. 兼容矩阵（必须逐项等价）

| # | 领域 | Node 现状（真值） | Rust 等价要求 | 验收断言 |
|---|---|---|---|---|
| C1 | spec 结构 | `templates/plan.mjs` + `schema/` 校验，错误码表 47+ | 逐字段同语义；错误码**同名同码**，`errors.json` 为唯一注册表 | `spec-lint` 对 19 个 fixture 的输出 JSON 字节级相同 |
| C2 | plan 编译 | `templates/plan.mjs --check`，确定性 plan.json | 同输入 plan.json 逐字节相同（键序、数值格式 `round3`） | 双实现 plan.json sha256 相同 × 全部 fixtures |
| C3 | 渲染调度 | `templates/render-segment.mjs`：warmUp 150 帧、rAF 收敛、字体 ready 两段等待 | Rust 通过 CDP 编排同一时序（含 R2-11 预热与 fonts 收敛） | 同机双跑 framemd5 全同；跨机同 toolchain 全同（toolchain-aware） |
| C4 | QA/证据 | `qa-audio.py`、readability、seam、texts gates | Rust 调同一 Python/ffmpeg，不重写音频分析 | QA 报告字段与阈值同值 |
| C5 | attest/verify | 哈希证书四层（frames/container/plan/manifest）+ 验证 CLI | 证书字节格式不变（向后兼容旧证书） | `attest --verify` 对 v4.13–v4.19 历史证书全部通过 |
| C6 | CLI | `bin/cvs.mjs` 动词表（build/lint/plan/still/attest/gc/doctor…） | 同名动词、同 exit code、同 stdout 契约（脚本可迁移） | 动词矩阵烟测：退出码 + 关键输出行 |
| C7 | MCP | `mcp/server.mjs` 23 工具 + opt-in 31 | JSON-RPC 2.0 同 envelope；工具名/schema 不变 | `test-mcp-server` / `test-mcp-http` 对 Rust 服务器同套通过 |
| C8 | 浏览器 Bot | `lib/browser/**`（Profile/History/Bot/API/UI） | CDP 直连（chromiumoxide 或手写 ws），保留 lock/历史/脱敏语义 | `test-browser-*` 全 26+40+… 套件对 Rust 后端通过 |
| C9 | 版本六方同步 | pkg/lock/SKILL/两插件/CHANGELOG | Rust crate 版本 + 同一 CHANGELOG 锚 | `test-version-sync` 扩展到 Cargo.toml |

**已知不可等价项（显式豁免）**：Node 的 `fs` 原子写语义在 Windows 上的时序差异；`structuredClone` 边界；任一出现即登记 KNOWN-RED 并写明理由。

## 2. 阶段切片（每片独立可验证、可回滚）

### S0 — 骨架与等价闸（1–2 天）
- `crates/cvs-core`（spec/plan/errors）、`crates/cvs-cli`、`crates/cvs-cdp`、`crates/cvs-mcp` 四个 crate 空实现 + 共享 workspace。
- 落地**差分测试台** `tools/parity/`：跑 Node 与 Rust 同一输入，比对 plan.json 字节、错误码、exit code。
- 验收：差分台能对 19 fixtures 跑通（Rust 侧返回 `unimplemented` 也计为可运行），CI job `rust-parity` 加入 compiler.yml（advisory 起步）。
- 回滚：删 `crates/` 与 job，零影响。

### S1 — spec/plan/errors 三等价（3–5 天）
- Rust 实现 C1/C2：serde 严格模式 + 自定义 `round3` 数值格式（`ryu` 输出需与 JS `Number.prototype.toFixed` 对齐，单独裁决）。
- 验收：全部 fixtures plan.json sha256 相同；错误码矩阵 100% 通过。
- 回滚：S1 代码不进生产路径。
- **状态：已完成（S1b）**：`cvs-rs plan` 对 7 个 fixture 的 plan.json 逐字节同 sha256（`cargo test -p cvs-cli --test plan_parity` + `tools/parity/parity.mjs` 严格模式 7/7 matched）；`tools/parity/errors.mjs` 16 个破坏用例退出码/错误码/失败不落盘 16/16 一致；`rust-parity` CI 已去 advisory 变硬门禁（Linux 已实测通过）。JS 兼容序列化 `jsjson`（含 `float_roundtrip` 解析与 JS Number 格式）、`concatList` 与 `--print` 同步落地。

### S2 — 静态帧渲染调度（CDP 编排）（1 周）
- Rust 实现 C3 的 still 路径：启动 Chrome（`--remote-debugging-port`）、Target.attach、Runtime.evaluate renderFrame、Page.captureScreenshot、warmUp 150 帧时序、fonts 两段等待。
- 验收：与 Node 同一页面同 t 的 PNG sha256 逐字节相同（G13 同族用 known-red 纪律）；自检双跑一致。
- 回滚：CLI 不接 Rust still。

### S3 — 视频渲染 + framemd5 + QA 接线（1–2 周）
- 帧序列驱动、RFC 原始帧管道、ffmpeg 编排、qa-audio/readability/seam 接线。
- 验收：mini-41s 全链 double-run framemd5 全同；视频档 determinism 三连跑全同；QA 报告与 Node 同值。
- 回滚：CLI `build` 仍走 Node。

### S4 — attest/verify 证书链（3–5 天）
- 证书生成/验证 Rust 化，兼容历史证书。
- 验收：v4.13.0–v4.19.0 历史 attestation 全部 `--verify` 通过；新证书 Node 也能验（双向兼容）。
- 回滚：证书代码双实现并存，写侧开关控制。

### S5 — 浏览器 Bot / Profile / MCP 面（2 周）
- C7/C8：CDP 直连 + Bot DSL + Profile lock/历史/脱敏 + MCP 同 envelope。
- 验收：`test-browser-*`、`test-bot-api`、`test-mcp-*` 全对 Rust 后端跑通。
- 回滚：MCP 默认仍由 Node 起。

### S6 — CLI 切换与发布（1 周）
- `cvs` 二进制替换生产入口；Node 保留为 `cvs-node` 兜底一个版本周期。
- 验收：PUBLISH 检查单全绿（CI 双 job、真 Chrome 16 门禁、nightly）。
- 回滚：`cvs` 指回 Node 包。

**总预算**：约 5–7 周（与现有比赛/课程并行，按可用工时顺延）。

## 3. 验收断言（全局，任何阶段成立）

1. **字节等价优先**：同输入 → plan.json / PNG / framemd5 / 证书 sha256 相同；不同则必须逐字节给出 diff 帧与 bbox。
2. **错误码同名**：Rust 新代码不得发明新错误码；新增须过 `errors.json` 注册表与世界闸。
3. **不许放宽**：等价断言出红时修实现或登记 known-red（带到期日），不得改阈值。
4. **双实现并存**：Node 链在 S6 完成前保持唯一发布形态；Rust 链所有产物进 `out/rust-*`，不污染正式产物目录。
5. **每阶段一个 commit 面**：切片分支 → 差分台绿 → 合入；失败切片整体回退，不留半成品。

## 4. 风险与裁决点

| 风险 | 影响 | 裁决 |
|---|---|---|
| JS 数值格式（toFixed/round3）在 Rust 的逐字节复刻 | C2 断言可能失败 | 先做 `tools/parity/numfmt` 微基准，裁决 `ryu` vs 自实现 |
| Chrome CDP 时序（warmUp 150 帧 + rAF）在 Rust 下的确定性 | C3 | S2 先只做 still；video 时序在 S3 单独验证 |
| SwiftShader 光栅相位噪声（G13 族） | 跨实现比对噪声 | 沿用 known-red 纪律 + W_RASTER_PHASE 重渲复核（v4.19.0 已落） |
| MCP 生态兼容（第三方 agent 依赖 envelope 细节） | C7 | 以现有 `test-mcp-server/http` 为契约测试，不新增字段 |
| 8–10 周内无法完成全量 | 发布风险 | 分片交付：S1+S2 独立可用（编译核心 Rust 化）即为第一个里程碑 |

## 5. 状态与立即下一步

- [x] 收尾 v4.19.0 CI 全绿（3a21eaa 的 compiler `49948393594`、nightly `49948766530` 均 success；最终 HEAD 同 workflow 再验证）。
- [x] `tools/parity/` 差分台 + S0 骨架 + `rust-parity` advisory job（7 fixtures：Node 真值全成功，Rust 7/7 `unimplemented`）。
- [x] S1a：`cvs_core::numfmt`（`js_round` / `round3` / `fixed3`）对齐 JS 数值格式，15 个 Node 实测样本锁定。
- [x] **S1b**：Rust 实现 C1/C2 —— spec 归一化/校验 + plan 编译 + 依赖哈希/工具链指纹 + 逐字节 plan.json 序列化；7 fixtures plan.json sha256 全同、错误码矩阵 16/16、CI rust-parity 硬门禁 Linux 通过；`--concat`/`--print` 与 Node 一致。
- [ ] **S2（下一阶段）**：CDP still 路径 —— 启动 Chrome + Target.attach + renderFrame warmUp 150 帧/fonts 两段收敛 + PNG 捕获，与 Node 同页同 t PNG sha256 逐字节相同（G13 族容忍重渲复核）；→ S3 视频+QA → S4 证书双向 → S5 Bot/MCP → S6 CLI 切换（Node 兜底一版）。
