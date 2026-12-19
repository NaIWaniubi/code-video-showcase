# CVS — Verifiable Video Compiler

**用代码做视频，并把“可复现”变成别人可以离线复核的证据。**

CVS 把 `spec.json` 编译成 MP4：HTML/Canvas/SVG/Three.js 逐帧渲染，Python 合成配乐，FFmpeg 编码与质检；同时提供 Studio 工作台、开放素材库、生图/视频 Provider、12 套滤镜、27 种画风、17 套主题、Agent Skill、MCP 接口，以及带命名 Profile、登录态、历史与 Bot 编排的浏览器驾驶舱。

[![MIT License](https://img.shields.io/badge/license-MIT-d97757?style=flat-square)](LICENSE)
[![CI](https://github.com/NaIWaniubi/cvs-verifiable-video/actions/workflows/compiler.yml/badge.svg)](https://github.com/NaIWaniubi/cvs-verifiable-video/actions/workflows/compiler.yml)
[![Cross-machine proof](https://github.com/NaIWaniubi/cvs-verifiable-video/actions/workflows/cross-machine-proof.yml/badge.svg)](https://github.com/NaIWaniubi/cvs-verifiable-video/actions/workflows/cross-machine-proof.yml)
[![Node 22+](https://img.shields.io/badge/node-%E2%89%A5%2022-3c873a?style=flat-square)](https://nodejs.org/)
[![FFmpeg](https://img.shields.io/badge/ffmpeg-libx264%20%2B%20AAC-007808?style=flat-square)](https://ffmpeg.org/)

## 项目事实

- **27 种风格配方**，与 **17 套主题** 组成 **17×27 主题×画风矩阵**；完整清单见 [docs/COVERAGE.md](docs/COVERAGE.md)。
- **golden 位级基线：4 projects × 3 frames**，覆盖卡片、赛博、混合与骨骼演示。
- 旗舰 demo：[showcase-360.mp4](assets/demos/showcase-360.mp4)（**19 段 / 1230 帧**），plan 绑定与 [attestation](assets/demos/showcase-360.attestation.json) 随包分发。
- 27 种画风的代表帧目录：[assets/catalog.html](assets/catalog.html)。

> 当前分发方式：源码安装 / Agent Skill / MCP。npm 包尚未发布，因此暂时没有 `npx cvs`。

## 5 分钟上手

### 1. 安装

```bash
git clone https://github.com/NaIWaniubi/cvs-verifiable-video.git
cd cvs-verifiable-video
npm ci

# Windows 也可用：powershell -ExecutionPolicy Bypass -File install.ps1
node bin/cvs.mjs doctor --preflight-only   # 只检查磁盘/内存，不启动浏览器
node bin/cvs.mjs doctor                    # 完整环境体检
```

依赖：Node 22+、Chrome/Edge、FFmpeg + ffprobe、Python 3.10+（numpy/scipy）。字体由 `npm ci` 安装的 OFL `@fontsource` 包本地生成，渲染不访问 CDN。

### 2. 一句话生成 spec

```bash
node bin/cvs.mjs new "做一条 20 秒国风品牌片" --out project.spec.json
node bin/cvs.mjs lint project.spec.json --root .
```

`new` 是确定性规则引擎，不调用模型；未识别的维度会写进 `meta.notes` / `meta.defaults`，不会静默冒充理解结果。

### 3. 编译成片

```bash
node bin/cvs.mjs build project.spec.json --platform douyin --strict
```

产物：

```text
out/master.mp4                      # spec 原生画幅母版
out/douyin.mp4                      # 平台派生件（按需）
out/delivery.json                   # 交付清单与 sha256
out/master.srt / out/master.vtt     # 字幕
out/qa/qa-video.json                # 视频质检
out/qa/qa-audio.json                # 音频质检
```

构建前会执行磁盘/内存预检；资源不足时在渲染前退出，并给出 `cvs gc`、关闭占用进程或降低 `--concurrency` 的具体下一步。

### 4. 生成可验证证书

```bash
node bin/cvs.mjs attest out/master.mp4
node bin/cvs.mjs attest out/master.mp4 --verify out/master.attestation.json
```

证书分四层：容器 sha256、解码帧 framemd5、工具链指纹、时间轴段哈希。帧同容器异 → `pass-with-note`；帧异 → `FAIL` 并指认首个漂移帧。复核不需要账号或网络。

## Studio 工作台

```bash
node bin/cvs.mjs ui
# 打开 http://127.0.0.1:5180/app/
```

主界面采用 Codex 式持久工作台：左侧工具导航、中央创作舞台、右侧项目检查器、底部一句话创作与状态栏；旧产品概览移至 `/app/overview/`。Studio 以嵌入模式保留五个工具标签，不重复显示自身页面外壳。

五个创作面板共享同一个 `project.spec.json`：

- **素材库**：Openverse / Wikimedia / Picsum / 本地素材，保留许可元数据。
- **图像实验室**：Pollinations 无 key 可用；OpenAI-compatible / Replicate / ComfyUI 通过环境变量启用。
- **调色台**：12 套原创预设 + 可组合滤镜栈 + LUT 导入与许可记录。
- **视频实验室**：FFmpeg 静帧转运动；可选 Replicate / ComfyUI 视频 Provider。
- **流程编排**：brief → 分镜 → 提示词 → 素材查询 → 合法 spec → workflow DAG。

## Agent 浏览器 / Bot 驾驶舱

```bash
node bin/cvs.mjs ui
# 打开 http://127.0.0.1:5180/app/browser/
```

- **命名 Profile**：每个 Profile 独立 Chrome 用户目录，可创建、打开、关闭与忘记登录态；Profile 是工作区级全局身份，跨项目复用登录态，同一 Profile 同时只允许一个活跃会话。
- **有头 / 无头**：Bot 执行默认无头；交互式登录请在 UI 切换为有头，或 CLI 使用 `--headful`。未指定浏览器路径时自动探测系统 Chrome/Edge/Chromium，也可用 `CVS_BROWSER_EXECUTABLE`、`CHROME_EXE` 显式覆盖。
- **登录态持久化**：`storageState` 只保存在本机 `.cvs/browser/profiles/<name>/`，权限 0600，不进入 history、日志、MCP 输出或发布包。
- **慢盘治理**：Chrome 的 user-data-dir 是「大量小文件 + 频繁重写」的目录，放在慢盘（网络盘/虚拟盘/同步盘）上启动一次要 10–25 秒，本地盘只要约 1 秒。设 `CVS_BROWSER_PROFILE_CACHE=<本地快盘目录>` 后，Profile 身份（锁、登录态、历史）仍留在项目里，只有 Chrome 的 user-data-dir 按「项目路径 + Profile 名」哈希分桶搬到快盘。实测同一台机器：冷启动 launch 14.5s / 首次导航 19.0s → 1.4s / 0.05s。
  - `cvs browser profile cache` 查看当前缓存位置与每个桶的大小；`--cache <dir> --apply` 落盘设置；`--gc [--stale-days N] [--apply]` 回收孤儿桶（项目已删 / Profile 已删 / 长期未用），默认 dry-run。每个桶带 `bucket.json` 标记（root + Profile 名 + 最近使用时间），没有标记的旧桶只按时间回收，绝不动新桶。
  - `cvs doctor` 会实测项目卷的小文件写入延迟并分级（fast/moderate/slow），slow 时直接给出缓存设置命令。
- **路径别名判定**：项目目录经 subst 盘符、junction 或符号链接访问时（实测 `E:\myzcode\...` 与 `I:\myzcode\...` 指向同一目录），路径闸门按真实路径判定，项目内的绝对路径不再被误判成越界；真实路径仍在根目录外的依旧拒绝。
- **历史时间线**：默认只记 URL、标题、动作、状态与耗时；`type.text`、`extract.value`、cookie/token 不记录。历史是**追加式日志 + 后台落盘**：动作不再等磁盘（慢盘上单次从 1.3s 降到 ~0.09s），读取前自动 flush，写失败只告警不拖垮动作。
- **Bot 动作 DSL**：`navigate/click/type/extract/screenshot/wait/back/forward/assert/inspect/select/press`，支持 dry-run、apply、超时、取消、单步重试与全任务截止时间。
- **智能定位**：`selector` 可传 CSS 字符串或 `role/label/placeholder/testId/title/alt/text/css` 对象，并用 `fallbackSelectors` 按优先级回退；复杂页面不再只靠脆弱 CSS。
- **页面断言**：`assert` 支持 visible/hidden、text/value/html/attribute/title/url/count，失败返回 `E_BROWSER_ASSERTION` 且不回显实际值。
- **诊断证据**：`inspect` 返回有界网络、控制台与 pageerror 元数据；不采集 header/body/cookie，URL 与秘密文本自动脱敏。
- **运行编排**：持久 journal、resume、retry、cancel、项目隔离、逐次 attempt 事件与事件流；resume 只拒绝“剩余步骤”中的副作用动作。
- **安全凭据**：`type.text` 可写 `{env:"CVS_PASSWORD"}`，值只在执行时解析，不进入 task、journal、history、result 或 MCP；env 引用任务可安全 retry/resume。

```bash
node bin/cvs.mjs browser profile list
node bin/cvs.mjs bot run fixtures/browser-bot.json --dry-run
node bin/cvs.mjs bot run fixtures/browser-bot.json --apply
node bin/cvs.mjs bot-server --port 5191
```

智能定位与自证示例：

```json
{
  "id": "save",
  "action": "click",
  "params": {
    "selector": { "role": "button", "name": "Save" },
    "fallbackSelectors": ["#save", "#submit"]
  }
}
```

```json
{ "id": "saved", "action": "assert", "params": { "selector": { "role": "status" }, "mode": "text", "contains": "Saved" } }
{ "id": "diagnose", "action": "inspect", "params": { "networkLimit": 50, "consoleLimit": 50 } }
```

生产任务示例（凭据不落盘）：

```json
{ "id": "password", "action": "type", "params": { "selector": { "label": "Password" }, "text": { "env": "CVS_PASSWORD" } } }
{ "id": "plan", "action": "select", "params": { "selector": { "label": "Plan" }, "label": "Pro" } }
{ "id": "submit", "action": "press", "params": { "selector": { "role": "button", "name": "Save" }, "key": "Enter" } }
```

安全默认：仅允许 `http/https/about:blank`；默认阻断私网/回环/链路本地地址；Bot/MCP 执行类写操作需要显式 `apply:true`、`dryRun:false` 或 CLI `--apply`，`cvs_browser_save_state` 显式调用即写；Browser CLI 的删除/清空使用 `--yes` 确认；`bot-server` 仅允许 loopback 绑定，本地 API 启用 Host/Origin 防 DNS rebinding。

## 核心概念

| 概念 | 作用 |
|---|---|
| `spec.json` | 唯一真相：题材、画风、主题、时长、轮次、文案、音频、渲染参数 |
| `plan.json` | spec → 分段计划，每段带内容哈希与页面 URL |
| 段缓存 | `<outDir>/.cache/<hash>.mp4`，只重渲脏段 |
| `renderFrame(t)` | 页面暴露的纯函数；渲染器驱动时间，页面不自播 |
| QA | 视频 / 音频 / 像素文本 / 审美 / 确定性多层闸门 |
| attestation | 容器 / 帧 / 工具链 / 段哈希四层证据，可跨机离线复核 |

确定性约束：禁止 CSS 动画、页面 `requestAnimationFrame`、`Date.now()`、`performance.now()`、`Math.random()`；随机一律用种子化函数。WebGL 固定走 SwiftShader，字体本地同源加载。

## v7：更快上手、可审计 Agent、一页证明

```bash
node bin/cvs.mjs setup                         # 极轻环境体检 + 可复制修复；--yes 安全自动修复（npm ci / 字体）
node bin/cvs.mjs make "15 秒赛博朋克新品发布，抖音竖屏" --out project.spec.json --json
node bin/cvs.mjs override set "rounds[id=r01].style.copy.title" "新标题"   # 人工覆盖层（不改 spec，Agent 重写后仍生效）
node bin/cvs.mjs proof --spec project.spec.json           # out/proof.html：自包含一页证明，可离线拖入视频重算 sha256
node bin/cvs.mjs bench repro project.spec.json --runs 3   # 可复现基准：N 次 plan 逐字节一致率 + 首漂移路径
node bin/cvs.mjs share project.spec.json --out review-bundle/   # 静态评审包：播放 + 时间码评论 + Proof + sha256 清单
node bin/cvs.mjs make --list-cases            # 24 领域已验证 starter 案例；--from-case <id> 一键起步
node bin/cvs.mjs blocks list --json             # 50 积木 registry（21 分类）+ 自包含画廊 assets/blocks.html
node bin/cvs.mjs add <block-id> --spec project.spec.json --round r01 --out project.block.spec.json
node bin/cvs.mjs theme import tokens.json --spec project.spec.json --apply   # DTCG/平铺 design tokens → accent override patch
node bin/cvs.mjs batch data.csv --template project.spec.json --out out/batch # CSV → 每行一份 spec + manifest + failures
node bin/cvs.mjs import otio timeline.otio --spec project.spec.json --out patch.json   # OTIO 导入/结构 patch
node bin/cvs.mjs diff a.json b.json --out diff.html   # spec/plan 版本差异报告（自包含 HTML）
node bin/cvs.mjs metrics out/master.mp4 --json        # pHash 重复帧 + 闪变筛查（advisory）
```

- **Studio AI 助手（BYO-LLM，默认关闭零外连）**：`/api/studio/agent` 只产出 typed spec ops（`set`/`merge`/`delete`，白名单根字段），先显示 before→after diff，再应用到项目（走自动保存 + 撤销栈），不直接写文件。配置 `CVS_LLM_BASE_URL`、`CVS_LLM_MODEL`（`CVS_LLM_API_KEY`；`CVS_LLM_PROVIDER=anthropic|ollama` 可选）后重启 `cvs ui` 生效。
- **Override 层**：`overrides.json` 与 spec 同目录独立存在，`plan`/`build` 自动读取（`--no-overrides` 忽略、`--overrides <file>` 指定），`plan.overrides.digest` 进入计划；无 override 时旧 plan 字节不变。
- **Skills 2.0**：`skills/cvs-{create,edit,review,attest,reverse,import,studio,deliver}/SKILL.md` 八个可安装子技能，根 `SKILL.md` 保留路由。
- **live 验收脚本**：`npm run test:agent:live`（真实模型 API 全链路）与 `npm run test:agent:live:ui`（真 Chrome + 真模型 Studio 面板 e2e）；未配置 `CVS_LLM_*` 时自动 SKIP。

## Agent Skill

整个仓库是一个自包含技能目录。把文件夹复制到对应技能目录，agent 读取 `SKILL.md` 后即可按路由调用：

```bash
# Claude Code
cp -r cvs-verifiable-video ~/.claude/skills/code-video-showcase

# DeepSeek Harness
cp -r cvs-verifiable-video ~/.dsh/skills/code-video-showcase

# 通用 SKILL.md agent
cp -r cvs-verifiable-video .agents/skills/code-video-showcase
```

`SKILL.md` 是 6KB 路由主文，长章节按需加载 `references/skill-*.md`，避免一次性灌入整个上下文。

## MCP（默认 23 个工具 / 4 个资源 / 3 个提示词；Browser/Bot  opt-in 后 31 个工具）

```json
{
  "mcpServers": {
    "code-video-showcase": {
      "command": "node",
      "args": ["E:/path/to/cvs-verifiable-video/mcp/server.mjs"]
    }
  }
}
```

覆盖：`new`、`suggest`、`lint`、`plan`、`build`、`edit`、`qa`、`diff`、`ship`、`demo`、`image`、`taste`、`caption`、`attest`、`health`、`ref`、`ref video`、`deliver`、`flow`、`ingest`、`score`、`variant`、`gc`。

资源包括 spec Schema、v6 路线图、Agent Skill 与错误码契约；提示词模板覆盖创建、审片与构建排障。需要网络接入时可启用 `node mcp/server.mjs --http --host 127.0.0.1 --port 8765`；非 loopback 必须提供 bearer token。

Browser/Bot 工具默认关闭，保持旧客户端契约；设置 `CVS_ENABLE_BROWSER_TOOLS=1` 后追加 Profile、会话、历史、动作与 Bot 运行工具。v7 新增 opt-in 组 `CVS_ENABLE_V7_TOOLS=1`：追加 `cvs_make`、`cvs_proof`、`cvs_share`、`cvs_bench_repro`、`cvs_override` 五项（与 Browser 同开共 36 项，默认 23 项逐字段不变）。`cvs_browser_act` / `cvs_bot_run` 默认 dry-run，只有 `dryRun:false` 才执行；`cvs_browser_save_state` 显式调用即写 0600 state。

### Agent 接入（Browser/Bot 最短路径）

在 MCP 服务配置中加入环境变量：

```json
{
  "mcpServers": {
    "code-video-showcase": {
      "command": "node",
      "args": ["E:/path/to/code-video-showcase/mcp/server.mjs"],
      "env": { "CVS_ENABLE_BROWSER_TOOLS": "1" }
    }
  }
}
```

启用后追加这 8 个浏览器/Bot 工具（默认 23 个工具不变，opt-in 后共 31 个）：`cvs_browser_profiles`、`cvs_browser_session_open`、`cvs_browser_session_close`、`cvs_browser_act`、`cvs_browser_save_state`、`cvs_browser_history`、`cvs_bot_plan`、`cvs_bot_run`。推荐先 `cvs_bot_plan` 校验，再 `cvs_bot_run`（默认 dry-run，确认后 `dryRun:false`）。

普通 `extract` 动作可调用；MCP 输出按元数据边界脱敏：`value/text/html/innerText` 等字段替换为 `[redacted]`，URL 移除 query/fragment，cookie/token/form text 不返回。失败时检查 `isError:true`，读取 `structuredContent.code`、`error`（`E_BOT_TASK` 时含 `errors[]`）和 `nextAction`，按下一步修复后重试，不要把错误响应当成功。

写盘工具默认 dry-run；所有输出路径经过项目根目录的语法与 realpath 双重封闭检查。完整参数见 [mcp/README.md](mcp/README.md)。

## ZCode 插件（4.2.0）

仓库自带 `.zcode-plugin/plugin.json` 与 `.claude-plugin/marketplace.json`，可作为本地 ZCode 插件源安装：

- `/cvs-build`：lint → build --strict → qa → attest → verify，失败即停。
- `/cvs-review`：QA、审美、证书与交付清单审查。
- `/cvs-attest`：生成并离线复核四层证书。
- `/cvs-studio`：启动本机 Studio 并返回地址。
- 插件 Skill 指向完整 `SKILL.md` 路由；MCP 自动启用 31 项工具（默认 23 + opt-in 8）。
- `PreToolUse` 拒绝缺少新鲜 QA/attestation 的 `ship/deliver`；`PostToolUse` 记录构建，`Stop` 在构建后缺少 QA 或证书复核时阻止结束。

插件不会安装 Node、Chrome、FFmpeg 或 Python；先运行 `node bin/cvs.mjs doctor`。共享 MCP 进程需要在 ZCode 4.2.0 设置中开启，CVS 插件本身不改变宿主进程模型。

## 常用命令

```bash
node bin/cvs.mjs demo skeleton                 # 一键导演演示片
node bin/cvs.mjs flow plan --brief "30 秒赛博产品发布片" --duration 30
node bin/cvs.mjs ref video reference.mp4 --emit-spec inspired.spec.json
node bin/cvs.mjs edit project.spec.json --split-at=10 --drop=r03   # 默认 dry-run
node bin/cvs.mjs ship project.spec.json --check
node bin/cvs.mjs gc --dry-run                  # 只看可回收空间，不删除
node bin/cvs.mjs browser profile list         # 命名浏览器 Profile
node bin/cvs.mjs bot run fixtures/browser-bot.json --dry-run
node bin/cvs.mjs health
```

完整动词与退出码：`node bin/cvs.mjs --help`。

## 文档

- [当前路线图 v7（竞品汲取与超越规划）](docs/ROADMAP-v7.md)
- [English README](README.en.md) · [English Quickstart](docs/en/QUICKSTART.md)
- [路线图 v6](docs/ROADMAP-v6.md)
- [可验证交付设计](docs/WHY-VERIFIABLE.md)
- [离线安装](docs/OFFLINE.md)
- [容器镜像](docs/CONTAINER.md)
- [浏览器证书复核](app/verify/index.html)（需先启动 `cvs ui`）
- [发布流程](docs/PUBLISH.md)
- [发布证据模板](docs/RELEASE-EVIDENCE.md)
- [性能基线](docs/PERFORMANCE.md)
- [Known-red 登记](docs/KNOWN-RED.md)
- [错误码](docs/ERRORS.md)
- [覆盖矩阵](docs/COVERAGE.md)
- [完整历史 README（v4.18）](docs/README-v4.18.md)
- [历史文档索引](docs/history/README.md)

## 许可与致谢

MIT License，见 [LICENSE](LICENSE)。

本项目起源于创作者 **Mixx.ftr** 的提示词，在其基础上完成了模板、主题、预览工具、渲染管线、质检与可验证交付的工程化扩展。画面在运行时绘制，配乐由本地合成；字体为 OFL 字体，未随仓库提交二进制。
