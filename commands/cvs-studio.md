---
description: 启动 CVS Studio 并返回本机工作台地址
---

你负责启动 CVS Studio。用户参数：

$ARGUMENTS

1. 在 CVS 仓库根运行 `node bin/cvs.mjs doctor --preflight-only`。
2. 运行 `node bin/cvs.mjs ui`；如果 5180 已占用，改用 `node bin/cvs.mjs ui --port 5199`。
3. 等待服务就绪，访问 `http://127.0.0.1:<port>/app/` 确认 HTTP 200。
4. 告诉用户主界面包含左侧工具导航、中央创作舞台、右侧项目检查器和底部一句话创作入口；产品概览在 `/app/overview/`。

只启动本机服务，不要部署到外部平台。
