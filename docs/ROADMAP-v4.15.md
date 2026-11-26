# ROADMAP v4.15 — 专业化收口（2026-11-26）

> 输入：v4.14.0 交付后仍留的四类「非假绿但不够专业」问题。
> 原则与 v4.13/v4.14 一致：**先让闸可信，再让实物对齐，最后才是性能与体验**。
> 本文件是实施前的冻结规格；每片完成后回填实测数字。

## 0. 本波目标（可验收的六件事）

| # | 目标 | 验收断言（机器可判） |
|---|---|---|
| A | G13 光栅抖动根治 | 双实例并发下 `test-recipes` 0 failed；datarace PNG sha 10/10 同；inkwash maxDelta ≤4；golden 12 静帧不漂 |
| B | G12 任意画幅排版 | 320×180 / 640×360 / 1280×720 / 1080×1920 / 1920×1080 五档：出画=0、正文重叠<30%、越带=0 |
| C | 离屏缓存页契约清零 | `test-readability` KNOWN_GAPS 降至 0（或每剩余条目写明技术边界）；qa-text coverage 27/27 页可见 |
| D | 文档数字自动校验 | 新闸从单一真值推导画风数/MCP 工具数/golden 规模/demo 帧段数；文档每条命令存在性校验 |
| E | 磁盘与性能可见 | `out/` 回收后 <8GB；perf 冷/热墙钟写入发布检查单（带日期与负载说明） |
| F | 契约版本进段哈希 | `CONTRACT_VERSION`（`__textsAt` 输出 schema 版本）进 segmentHash；改契约必失效缓存 |

## 1. 冲突热区与串行纪律

```
templates/cdp.mjs + render-segment.mjs(启动参数)   ← A 独占
templates/segment.html + big-card.html + tokens.mjs ← B 独占
templates/recipe-*.html + test-readability 账本     ← C 独占
scripts/gc.mjs + test-doc-numbers.mjs + docs 数字   ← D 独占
scripts/plan.mjs + spec.mjs(CONTRACT_VERSION)       ← 主线（本人）
```

规则：**不在别人的热区写文件**；四条线各自跑自己领域的测试，主线做最终串行全绿。

## 2. 逐片规格

### A. G13 光栅抖动（P0）
- **归因已修正（2026-11-26 实测）**：v4.13 记的「负载相关」不成立——机器完全空闲时
  `test-recipes` 仍 2 红（94/2），两条都在原处。
- **决定性探针**（`out/_g13/probe.mjs`，不提交）：同进程 `renderFrame(0.3) → 0.3 → 1.77 → 0.3`，
  在**无 theme/impact 参数**的裸页上三次同 t 完全同 sha（`sameT_repeat=true`、`afterOtherT=true`）。
  说明帧函数本身是纯的；差异只在**带 theme 的真实 plan**（`applyImpact2D` 施加非整数
  scale/translate）下出现。59 px / maxDelta=17 的分布与「字形边缘 AA 在非整数相位上的
  光栅缓存历史依赖」一致。
- **当前裁定**：这是 Skia 光栅化层的物理边界，不是页面逻辑 bug；在**不改像素**的前提下无法根除。
  两条断言**保持红着报警**（不许放宽/白名单/skip），G13 由「待修 bug」改记为「已知物理边界 + 观测位」。
- **若要根治的候选路线**（下个版本，需人审像素影响）：把 `applyImpact2D` 的 scale 量化到
  整数分母（例如 1/64）并把 translate 取整，使同一 t 永远落在同一子像素相位；代价是
  impact 动画手感略变，**必须重录 golden**。


### B. G12 任意画幅（P1）
- 统一 `K = min(W/1920, H/1080)`；字号设下限（≥ `typeSize('body')`）；坐标夹 safe()。
- 1080p 输出必须逐字节不变（golden 是硬约束），因此缩放只在 `K != 1` 时启用。
- 新增 `test-scale-adapt.mjs`（BROWSER 组）做画幅矩阵回归。

### C. 离屏缓存契约（P1）
- 逐页补 `canvas.__textInfos`（glitch 已有先例）。
- 每修一页从 KNOWN_GAPS 删一条；删完跑 `test-readability` 必须仍绿。
- 无法设的（WebGL/Path2D 无单一坐标）保留并写明边界。

### D. 文档数字闸（P1）
- 单一真值：`style-pages.mjs` / `mcp/server.mjs` / `fixtures/golden/manifest.json` / `ffprobe(demo)`。
- 断言格式：文档必须出现真值，或标注「历史值/范围」。
- 附带：README/docs 里每条 `node x.mjs` 与 `cvs subcmd` 做存在性校验（此前 `node render-segment.mjs` 错路径存活了很久）。

### E. 磁盘与性能（P2）
- gc 增 `--dir <path>` 显式白名单（只删已知可再生模式）。
- perf 数字写进 `docs/PUBLISH.md` §7 检查单，标注机器与日期。

### F. 契约版本进哈希（P2，主线）
- `spec.mjs` 加 `CONTRACT_VERSION`（与 `__textsAt` 字段集同源）。
- `plan.mjs` 的 segmentHash payload 加 `contract: CONTRACT_VERSION`。
- 回归：改 CONTRACT_VERSION → 全段哈希变。

## 3. 验收顺序

1. 四条线各自 0 红。
2. 主线串行：`test-all`（52+ 套）、`test-recipes`、`golden --selfcheck`、`theme-audit --strict`、`errors --check`、`test-doc-numbers`。
3. 出片终验：mini-41s 1230 帧 + demo 360p，`attest --verify` 四层（跨工具链允许 pass-with-note）。
4. 版本 v4.15.0，四端版本同步（package/SKILL×2/CHANGELOG）。

## 4. 风险

| 风险 | 缓解 |
|---|---|
| 光栅旗标改变 1080p 像素 → golden 全漂 | 旗标只在确认 golden 逐字节不变时保留；否则改判据路线（A-③） |
| 画幅缩放改动默认 1080p | 严格条件分支：`K===1` 时走原路径 |
| 批量补 `__textInfos` 引入像素变化 | 只设元数据数组，不调用任何绘制 API；每页改完跑同页 still sha 对比 |
| 文档闸过严导致 CI 常红 | 断言只覆盖「已声明数字」，缺失即提示补写，不猜 |
