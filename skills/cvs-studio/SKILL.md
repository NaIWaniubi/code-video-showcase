---
name: cvs-studio
description: Start the local Studio, configure environment and the BYO-LLM agent, and keep the workspace healthy.
version: 4.20.0
license: MIT
---

# cvs-studio — 本地工作台与环境

**适用**：用户想打开图形界面、排障、配置 AI 助手。

## 启动

- 环境体检/修复：`cvs setup` → 缺项按提示复制命令；安全自动修复用 `cvs setup --yes`（npm ci / build-fonts）；完整探针 `cvs doctor`。
- 打开统一工作台：`cvs ui` → `http://127.0.0.1:5180/app/`（素材库 / 图像实验室 / 调色台 / 视频实验室 / 流程编排 / AI 助手）。
- 单独界面：`cvs wizard | canvas | script | versions | review | frames [--port n]`；`cvs studio` 直接开 Studio。
- 构建中心在 Studio 顶栏「构建」：阶段/百分比/取消/重试/产物播放，复用同一 `/jobs/*`。

## AI 助手（BYO-LLM，默认关闭，零外连）

环境变量（重启 `cvs ui` 生效，密钥不进入响应/日志）：

```bash
CVS_LLM_BASE_URL=https://api.example.com/v1   # OpenAI-compatible 或本地网关
CVS_LLM_MODEL=<model-id>
CVS_LLM_API_KEY=<key>                         # provider=ollama 时可免
# 可选：CVS_LLM_PROVIDER=anthropic|ollama
```

助手只产出 typed spec ops（`set`/`merge`/`delete` + 白名单根字段），先显示 before→after diff，点「应用」才走正常自动保存与撤销栈；不直接写文件、不执行 shell。

## 纪律

- 未配置模型时不要声称 AI 可用；面板会显示「未配置（默认关闭）」。
- 不修改 `schema/`、`templates/` 来绕过校验；错误看 `code` + `nextAction`。
