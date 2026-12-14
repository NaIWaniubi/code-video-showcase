# Browser / Bot Agent 路由

> 触发：用户要求浏览器自动化、网页操作、登录态保留、无头浏览器、Bot 批处理、历史记录或浏览器驾驶舱。

## 唯一入口

- UI：`cvs ui` → `http://127.0.0.1:5180/app/browser/`
- CLI：`cvs browser ...` / `cvs bot ...`
- HTTP：`cvs bot-server --port 5191`（仅 loopback）
- MCP：默认关闭；`CVS_ENABLE_BROWSER_TOOLS=1` 时启用 8 个 Browser/Bot 工具。

## 首条 Bot 任务

```bash
node bin/cvs.mjs browser profile list
node bin/cvs.mjs bot run fixtures/browser-bot.json --dry-run
node bin/cvs.mjs bot run fixtures/browser-bot.json --apply
```

`BrowserBotTask` 必填 `version:1`、`apply:false`、`name`、`profileName`、`steps`；可选 `headless`、`saveState`、`storageStatePath`、`allowPrivateNetwork`、`timeoutMs`、`retries`。

动作：`navigate/click/type/extract/screenshot/wait/back/forward/assert/inspect/select/press`。每步 `{id,action,params}`。

`selector` 支持 CSS 字符串或 `{role|label|placeholder|testId|title|alt|text|css,name?,exact?}`；`fallbackSelectors` 为最多 8 个按优先级尝试的定位。`assert` 用 `mode` + `expected|contains` 自证页面结果，失败码 `E_BROWSER_ASSERTION` 不回显实际值。`inspect` 返回有界网络/控制台/pageerror 元数据，不采 header/body/cookie。`select` 用 value/label/index 三选一，`press` 可向元素或当前焦点发送按键。全任务受 `timeoutMs × (steps+3)` 截止时间约束，重试事件带准确 `attempt`。

`type.text` 可为 `{env:"CVS_PASSWORD"}`；dry-run 不要求变量存在，apply 时缺失 `E_BOT_TASK` 且不启动浏览器。值不进入 task/journal/history/result/MCP，env 引用任务可 retry。resume 只拒绝剩余步骤中的 click/type/select/press，已完成的副作用步骤不会重放。

## Agent 接入（MCP 最短路径）

MCP 服务配置加 `env: {"CVS_ENABLE_BROWSER_TOOLS":"1"}`，启用 8 个工具：
`cvs_browser_profiles`、`cvs_browser_session_open`、`cvs_browser_session_close`、`cvs_browser_act`、`cvs_browser_save_state`、`cvs_browser_history`、`cvs_bot_plan`、`cvs_bot_run`。

推荐顺序：`cvs_bot_plan` 校验 → `cvs_bot_run` 默认 dry-run → 确认后 `dryRun:false`。普通 `extract` 的 `value/text` 会返回给 Agent；敏感 selector（password/token/cookie/authorization 等）或 secret-like value 脱敏为 `[redacted]`，URL 去 query/fragment，cookie/token/form text 不返回。

失败时检查 `isError:true`，读取 `structuredContent.code`、`error`（`E_BOT_TASK` 含 `errors[]`）与 `nextAction`；按下一步修复后重试。

## 安全默认

- 默认 headless；有头仅用于交互式登录。
- 未指定 `executablePath` 时自动探测系统 Chrome/Edge/Chromium；可用 `CVS_BROWSER_EXECUTABLE` 或 `CHROME_EXE` 覆盖。
- Profile 是工作区级全局身份，跨项目复用登录态；同一 Profile 单 active，跨项目并发会被锁拒绝。
- 仅允许 `http/https/about:blank`；默认阻断私网、回环、链路本地地址。
- Bot/MCP 执行类写操作必须 `apply:true` 或 `dryRun:false`；CLI Bot 用 `--apply`；Browser CLI 删除/清空用 `--yes`；`cvs_browser_save_state` 显式调用即写。
- 登录态只落 `.cvs/browser/profiles/<name>/storage-state.json`，0600；不进入 history、日志、MCP 输出或发布包。
- history 只记 URL/title/action/status/time；`type.text`、`extract.value`、cookie/token 不记录。
- 本地 API 校验 Host/Origin，防 DNS rebinding。

## 完成定义

1. Profile 存在且锁已释放。
2. Bot run 有终态与 journal。
3. 登录态已显式保存（若任务要求）。
4. 输出只包含脱敏元数据与 artifact hash。
5. 失败时返回结构化错误码与下一步，不冒充成功。
