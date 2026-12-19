# CVS MCP 接口（任意 agent 一行接入）

`npm run mcp`（= `node mcp/server.mjs`）启动一个 **MCP stdio 服务**：把 `cvs`
全链路的语义级能力暴露为默认 23 个工具、4 个资源与 3 个提示词模板（含参考图/片反推、交付、工作流、素材摄入、评分、变体、缓存回收、taste 审美闸、caption 词级字幕、attest 可验证证书、diff 复刻对拍），任意支持 MCP 的 agent（Claude Desktop、
Cursor、Claude Code、ZCode…）零端口、零 token、零常驻地直调。设置 `CVS_ENABLE_BROWSER_TOOLS=1` 可额外启用 8 个 Browser/Bot 工具（总数 31）；设置 `CVS_ENABLE_V7_TOOLS=1` 可额外启用 5 个 v7 工作流工具（总数 28）；两者同时开启共 36 个工具。

## 接入配置（一行 command，无需网络）

**Claude Desktop**（`claude_desktop_config.json`）：

```json
{
  "mcpServers": {
    "code-video-showcase": {
      "command": "node",
      "args": ["E:/path/to/code-video-showcase/mcp/server.mjs"]
    }
  }
}
```

**Cursor**（`.cursor/mcp.json`）、**Claude Code**（`claude mcp add`）、**ZCode**
同理：`command: node`，`args: [<仓库路径>/mcp/server.mjs]`。

## 资源与提示词

- `cvs://schema/project.spec`：权威 `project.spec.json` Schema。
- `cvs://roadmap/v6`：v6 路线图与验收断言。
- `cvs://skill`：Agent 路由、命令与证据纪律。
- `cvs://errors`：结构化错误码契约。
- `cvs-create-video` / `cvs-review-video` / `cvs-debug-build`：可直接交给 Agent 的任务模板。

## 可选：无状态 Streamable HTTP

需要远程 Agent 或自定义客户端时，可启动 HTTP transport：

```bash
node mcp/server.mjs --http --host 127.0.0.1 --port 8765
# 非 loopback 必须显式提供 token：
node mcp/server.mjs --http --host 0.0.0.0 --port 8765 --token "$CVS_MCP_TOKEN"
```

端点为 `POST /mcp`，请求/响应均为 JSON-RPC 2.0；通知返回 `202`。客户端必须发送
`Content-Type: application/json`。loopback 模式校验 Host 与 Origin，拒绝 DNS rebinding 和
跨站简单请求；非 loopback 模式还要求 `Authorization: Bearer <token>`。每个请求独立处理，
不保存会话；`DELETE /mcp` 返回 `200` 供客户端结束会话。JSON-RPC 信封、参数类型、协议版本头与
提示词必填参数均做严格校验；HTTP 请求使用独立作用域，禁止跨客户端取消。

## 工具集

| 工具 | 语义 | 安全默认 |
|---|---|---|
| `cvs_new` | 自然语言 → spec（确定性规则，无模型调用） | 不落盘（除非给 outPath） |
| `cvs_suggest` | 结构 → 建议切点（与 HTTP 端点同口径） | 只读瞬时 |
| `cvs_lint` | spec 门禁 lint | 只读 |
| `cvs_plan` | spec → plan 摘要 | 只读 |
| `cvs_build` | lint→plan→渲染→concat→QA 全链 | **默认 dry-run**，显式 apply 才落盘 |
| `cvs_edit` | 结构四件套 split/drop/move/trim（D 公式闭合） | 默认 dry-run；apply 自动 `.bak` |
| `cvs_qa` | 双闸质检（视频+音频） | 只读 |
| `cvs_diff` | 参考片 vs 复刻片：切点/节奏/色板/帧级度量 | 只读分析 |
| `cvs_ship` | 交付打包 zip（--check 先过双闸） | 写包；check 只预检 |
| `cvs_demo` | 导演演示集一键出片 | 写 out/ |
| `cvs_image` | 出图集（封面/海报/卡片/故事图，艺术静帧） | 写 out/ |
| `cvs_taste` | 确定性审美闸（规则表·error 硬拦/warning 扣分/advisory 只列） | 写 out/qa/taste.json |
| `cvs_caption` | 本地词级字幕（faster-whisper·同输入缓存复用·--into 注入 spec.vo） | 缓存写 out/captions/，注入自动 `.bak` |
| `cvs_attest` | 产物哈希证书 / 跨机重放验证（四层 verdict） | 只读；显式 outPath 才写证书 |
| `cvs_health` | 一键全身体检 | 只读 |
| `cvs_ref` | 参考图 → 主题/强调色/密度 | 只读；显式 out 才写 spec |
| `cvs_ref_video` | 参考片 → 结构/BPM/主题 patch 或新 spec | 只读；显式 emitSpec/applySpec 才写 |
| `cvs_deliver` | delivery.json + SRT/VTT + 封面归属 | 写交付清单与字幕 |
| `cvs_flow` | brief → 工作流/spec，或校验 workflow DAG | plan 只读；显式 outPath 才写 |
| `cvs_ingest` | 实拍素材 → EDL + spec 草稿 | 写 outDir；ASR 可关闭 |
| `cvs_score` | 视频五维质量评分与 A–D 等级 | 写 outDir/score.json |
| `cvs_variant` | axes.json → 笛卡尔变体 | **默认 dry-run**，dryRun:false 才写 |
| `cvs_gc` | 回收段缓存或白名单临时目录 | 默认只报告；显式 keep/olderThan 才删 |

### Browser / Bot（opt-in）

设置 `CVS_ENABLE_BROWSER_TOOLS=1` 后追加以下 8 个工具；默认不改变旧 23 工具契约：

| 工具 | 语义 | 安全默认 |
|---|---|---|
| `cvs_browser_profiles` | 列出命名浏览器 Profile 与登录态摘要 | 只读 |
| `cvs_browser_session_open` | 打开/恢复有头或无头浏览器会话 | 显式调用才启动 Chrome |
| `cvs_browser_session_close` | 关闭会话并释放 Profile 锁 | 幂等 |
| `cvs_browser_act` | 执行动作批次或一次性 Bot 任务 | 默认 dry-run；`dryRun:false` 才执行 |
| `cvs_browser_save_state` | 保存 cookie/localStorage/sessionStorage | 显式调用即写 0600 state |
| `cvs_browser_history` | 读取脱敏浏览器历史 | 只读；不返回 DOM/表单值 |
| `cvs_bot_plan` | 校验 BrowserBotTask 与动作 DSL | 只读；不启动浏览器 |
| `cvs_bot_run` | 执行完整 Bot 任务 | 默认 dry-run；`dryRun:false` 才执行 |

所有 Browser/Bot 输出永不返回 cookie/token/form text；Profile 是工作区级全局身份，跨项目复用登录态，同一 Profile 同时只允许一个活跃会话。默认 headless；交互式登录需显式有头。未指定浏览器路径时自动探测系统 Chrome/Edge/Chromium，也可用 `CVS_BROWSER_EXECUTABLE` 或 `CHROME_EXE` 覆盖。Profile 与运行态位于 `.cvs/browser/`、`.cvs/bot/`，不进入发布包。

普通 `extract` 动作可调用；普通 `value/text` 会返回给 Agent，敏感 selector 或 secret-like value 脱敏为 `[redacted]`，URL 移除 query/fragment。`selector` 支持 CSS 或 role/label/placeholder/testId/title/alt/text 对象与 `fallbackSelectors`；`assert` 可自证 visible/text/value/attribute/url/count 等结果；`inspect` 返回有界网络、控制台与 pageerror 元数据，不采 header/body/cookie；`select`/`press` 覆盖下拉与键盘交互。`type.text` 可用 `{env:"CVS_PASSWORD"}`，值只在执行时解析且永不返回；env 引用任务可 retry，resume 仅拒绝剩余副作用步骤。失败响应带 `isError:true`，并给出 `structuredContent.code`、`error` 与 `nextAction`；`E_BOT_TASK` 的 `error.errors[]` 用于逐项修正任务，`E_BROWSER_ASSERTION` 表示页面断言未通过。

所有写路径参数（`out`、`outPath`、`outDir`、`emitSpec`、`manifestPath`、`cache`、`dir` 等）在子进程启动前经过项目根目录的语法与 realpath 双重封闭检查；越界返回 `E_OUTPATH_ESCAPE`，不会写到仓库外。v7 工具的 `root`、`overridesPath`、`againstPath` 与缺省输出推导同样受该闸约束。

### v7 工作流（opt-in）

设置 `CVS_ENABLE_V7_TOOLS=1` 后追加以下 5 个 v7 工具；默认不改变旧 23 工具契约，工具名/顺序/描述/schema 与默认关闭时逐字段一致。每个工具都是对应 v7 CLI 的薄封装（`--json` 解析进 `structuredContent.result`），参数严格校验（未知参数即 `E_USAGE`），返回结构与 Browser 工具一致：`isError`、已知时带 `code`、`content[0].text`，以及 `structuredContent/payload`（错误含 `ok:false`、`error`、`nextAction`；成功含 `ok:true`、`tool`、`exitCode`、`result` 与输出路径）。

| 工具 | 对应 CLI | 语义 | 安全默认 |
|---|---|---|---|
| `cvs_make` | `cvs make "<brief>" --json` | 一句话 brief → 可构建 spec（确定性规则，无模型）+ Plan 摘要；可 `fromCase`/`listCases` | `outPath` 必填且必须在仓库内；已存在拒绝覆盖（`E_EXISTS`），`force:true` 才覆盖；`build` 默认 `false` |
| `cvs_proof` | `cvs proof --json` | 一页式自包含证明（QA/taste/score/attest/工具链 + 离线哈希校验） | 需 `specPath` 或 `videoPath`；写 `outPath`（缺省 `<outDir>/proof.html`）；篡改 → `verdict:"FAIL"` 且 `isError:true`（exit 1） |
| `cvs_share` | `cvs share --json` | 静态自包含评审包（index/preview/proof/comments/bundle.json） | 需 `specPath` 或 `videoPath`；写 `outDir`（缺省 `<outDir>/share-bundle`）；`noProof:true` 可跳过 proof |
| `cvs_bench_repro` | `cvs bench repro --json` | plan 级可复现性基准（N 次独立 plan 的 SHA-256 / 段哈希 / 漂移路径，schema `cvs.repro/1`） | 只读；仅显式 `outPath` 才写报告 JSON；漂移 → `isError:true`（exit 1） |
| `cvs_override` | `cvs override <sub> --json` | 人工覆盖层 `overrides.json` 编辑（`list/validate/apply/set/remove/clear`），不改写 spec | `list/validate/apply` 只读（`apply` 无 `outPath` 只打 stdout）；`set/remove/clear` 默认 **dry-run**（返回 `wouldRun`，不写盘），显式 `dryRun:false` 才落盘；`apply` 仅显式 `outPath` 才写合并副本 |

参数速查：`cvs_make` 支持 `brief/listCases/fromCase/outPath/force/duration/platform/aspect/kind/style/theme/mood/brand/name/motion/root/build/strict/noProof/concurrency/timeoutSeconds`；`cvs_proof` 支持 `specPath/videoPath/attestationPath/outPath/root/verify/timeoutSeconds`；`cvs_share` 支持 `specPath/videoPath/attestationPath/outDir/title/root/noProof/timeoutSeconds`；`cvs_bench_repro` 支持 `specPath/runs/root/outPath/againstPath/noOverrides/timeoutSeconds`；`cvs_override` 支持 `action/specPath/overridesPath/path/value/op/raw/outPath/by/reason/id/dryRun/timeoutSeconds`。全部 schema 设 `additionalProperties:false` 并带 `annotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`）。

v7 工具不新增错误码：直接透传对应 CLI 的既有 `code`（`E_USAGE`、`E_UNKNOWN_FLAG`、`E_OUTPATH_ESCAPE`、`E_EXISTS`、`E_READ`、`E_JSON`、`E_SPEC_MISSING`、`E_OVERRIDE_PATH`、`E_OVERRIDES_INVALID`、`E_CASE_NOT_FOUND`、`E_MAKE`、`E_PLAN`、`E_BUILD` 等）；proof 的 FAIL 判定通过 `structuredContent.result.verdict === "FAIL"` 与 `exitCode:1` 表达并给出 `nextAction`。

## agent 使用范式（示例）

```
1) cvs_new   text="做一条 30 秒赛博竖屏国风宣传片" outPath: "project.spec.json"
2) cvs_lint  specPath: "project.spec.json"
3) cvs_build specPath: "project.spec.json"          # dry-run 验证（D 公式闭合、lint 过）
4) cvs_build specPath: "project.spec.json" apply: true, timeoutSeconds: 900   # 真出片
5) cvs_qa     videoPath: "out/<片名>/master.mp4" strict: true
6) cvs_ship   specPath: "project.spec.json" check: true
```

改结构走 `cvs_edit`（splitAt/drop/move/trim），拿不准切点先 `cvs_suggest`。

## 为什么默认 stdio

- 既有 `server/api.mjs` 是给网页面的 job 队列（202 + 轮询）；agent 场景下每次
  都是一次性短会话——stdio 天然匹配：起进程 → 调工具 → EOF 退出；
- 默认不监听任何网卡、不需要 token/CORS，暴露面为零；
- 需要网络接入时才启用上面的 HTTP transport，并强制 loopback 同源校验或 bearer token；
- 官方 SDK 兼容的手写最小协议（newline JSON-RPC 2.0：`initialize` /
  `tools/list` / `tools/call` / `resources/*` / `prompts/*`），无新增依赖。

## 回归

`npm run test:mcp` —— 真实子进程 + 真线协议：握手、23 工具 schema、资源/提示词、
既有工具实调、新增工具参数/CLI 错误路径、根目录逃逸、未知工具/方法错误码、取消/并发闸、
EOF 干净退出，以及 HTTP transport 的鉴权、同源、Content-Type 与 2 MiB 请求上限。

`CVS_ENABLE_BROWSER_TOOLS=1 npm run test:mcp-browser` —— opt-in 31 工具、annotations、
structuredContent、dry-run/apply 门禁与敏感信息脱敏。

`node scripts/test-mcp-v7.mjs` —— v7 opt-in 契约：默认关闭仍 23 工具且 v7 工具不可见
（`tools/call` 返回 `-32602`）；`CVS_ENABLE_V7_TOOLS=1` 后 28 工具（旧 23 逐字段不变）+
5 个新工具 schema 与真实调用（临时产物写入 gitignored 的 `out/` 并清理）、`E_USAGE`/
`E_OUTPATH_ESCAPE`/`E_EXISTS`/`E_OVERRIDE_PATH` 与 proof FAIL 路径；
`CVS_ENABLE_BROWSER_TOOLS=1 CVS_ENABLE_V7_TOOLS=1` 组合 36 工具无重名；HTTP transport
同样暴露 28 工具并通过真实调用。

`node scripts/test-mcp-sdk.mjs` —— 使用官方 MCP SDK 的 stdio 客户端做互操作测试，
验证握手、`tools/list` 与 `tools/call` 能被标准 SDK 正常消费。
