# app/ui — 统一工作台（一个端口八个创作界面）

```bash
cvs ui                 # http://127.0.0.1:5180/app/
cvs studio             # 直接打开 Studio 同源入口
node app/ui/serve.mjs --port 5180
```

`/app/` 是持久创作工作台：左侧导航、中央工具舞台、右侧项目检查器、底部一句话创作与状态栏。
旧产品首页保留在 `/app/overview/`。Studio 以嵌入模式运行，保留五个工具标签，但不再重复显示自身顶栏与侧栏。

## 路由

| 路径 | 去处 |
|---|---|
| `/app/` | Codex 式持久工作台（`app/index.html`） |
| `/app/overview/` | 产品概览、画风案例与证据入口 |
| `/app/studio/` | 全栈创作：素材/生图/滤镜/视频/流程 |
| `/app/browser/` | Agent 浏览器 / Bot 驾驶舱：Profile、登录态、历史、任务编排 |
| `/app/wizard/`、`/app/canvas/`、`/app/script/`、`/app/versions/`、`/app/review/`、`/app/frames/` | 六个既有界面 |
| `/api/project` | 统一项目会话 |
| `/api/studio/*` | Provider、素材与生成 API |
| `/api/browser/*`、`/api/bot/*` | Browser/Bot API（同源挂载 `server/bot-api.mjs`） |
| `/frames/api/*` | 帧 API（`app/frames/serve.mjs` 的 listener） |
| `/jobs`、`/jobs/*`、`/health` | 反代到 `REVIEW_API`（默认 `http://127.0.0.1:5190`，即 `cvs api`） |
| 其他 | 仓库根静态文件 |

## 为什么不直接用某一个 surface

七个界面原本各起一个端口，没有统一入口，帧 API 与评审反代也不在同一个 origin。
`cvs ui` 把它们挂到同一个 server 上：首页可导航、帧预览开箱即用、评审页无需
`?api=`。单独 `cvs canvas` / `cvs frames` / `cvs review` 仍然可用，行为不变。

## 边界

- 只绑 `127.0.0.1`，无鉴权；不要暴露到局域网。Host 默认仅允许 localhost/127.0.0.1/[::1]，跨 Origin 写请求返回 403；可用 `CVS_ALLOWED_HOSTS` 显式扩展。
- Browser/Bot 模块缺失时 `/api/browser/*` 返回 503，页面显示「浏览器服务未启动」；完整功能需 `server/bot-api.mjs` 与 Chrome/Edge。
- 评审依赖 5190 的 API；API 没起时 `/jobs/*` 返回 502，页面显示「API unreachable」。
- 静态缓存：HTML `no-store`；`/templates`、`/node_modules`、`/assets` 2 分钟，
  字体 10 分钟（给帧预览的 iframe 池复用）。改模板后强刷即可。
- 帧预览的 spec 模式按原生分辨率渲染，切段首次载入需要等页面 `__ready`。
