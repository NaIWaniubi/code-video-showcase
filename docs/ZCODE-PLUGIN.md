# ZCode 4.2.0 插件接入

CVS 仓库自带 ZCode 插件层，不需要复制整个仓库到技能目录。

## 安装

把本仓库作为本地插件源添加到 ZCode 的插件市场/目录中，然后启用 `cvs-verifiable-video`。仓库内已包含：

- `.zcode-plugin/plugin.json`：插件清单。
- `.claude-plugin/marketplace.json`：本地 marketplace 条目。
- `commands/`：4 个斜杠命令。
- `plugin-skills/code-video-showcase/SKILL.md`：指向完整 CVS Skill 路由。
- `.mcp.json`：31 工具 MCP，自动启用 Browser/Bot。
- `hooks/hooks.json`：交付硬闸。

首次使用前运行：

```bash
node bin/cvs.mjs doctor
```

插件不会隐藏或自动安装系统依赖。

## 命令

| 命令 | 作用 |
|---|---|
| `/cvs-build` | lint → build --strict → qa → attest → verify |
| `/cvs-review` | QA、taste、attestation 与 delivery 审查 |
| `/cvs-attest` | 生成并离线复核四层证书 |
| `/cvs-studio` | 启动本机 Studio 并返回地址 |

## Hooks 契约

### PreToolUse

匹配 `Bash`。检测到 `cvs ship` 或 `cvs deliver` 时：

- `--check` / `--dry-run` 放行。
- 否则要求 `out/master.mp4`、`out/qa/qa-video.json`、`out/qa/qa-audio.json`、`out/master.attestation.json` 存在且不早于成片。
- QA 的任一 `checks[].status` 为 `FAIL`，或 attestation 复核失败，返回 `permissionDecision:"deny"`。
- 显式设置 `CVS_ALLOW_UNVERIFIED=1` 可绕过，但结果仍属于未验证交付。

### PostToolUse

记录本次会话的 build、qa、attest 时间到 `.cvs/hooks/<session>.json`。构建成功后注入提醒：必须运行 QA 与 attest verify。

### Stop

如果当前会话在 build 之后没有新的 QA 和 attest verify，返回 `{decision:"block",reason}`，阻止 Agent 冒充完成。

## 共享 MCP 进程

ZCode 4.2.0 的“同项目会话共享 MCP 进程”是宿主设置。开启后，同一项目的多个会话可复用 CVS MCP 进程与 Browser Session。CVS 插件不自行改变宿主进程模型。

## 自测

```bash
node hooks/cvs-guard.mjs --self-test
node scripts/test-zcode-plugin.mjs
```
