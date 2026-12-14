# ROADMAP v4.18 — 全栈创作平台

> 制定：2026-11-27。输入：v4.17.0 已验收，但用户需要生图、滤镜、视频、规划、素材库与工作流的一体化顶级体验。
> 策略：先冻结接口与文件域，再以 6 个专业切片并行实施，主线程负责集成与全量验收。

## 1. 北极星与边界

- 一个 Studio 工作台完成：素材 → 生图 → 滤镜 → 分镜 → 视频 → 编译 → QA。
- 开放素材默认可用；生成式 provider 无 key 时使用本地/开放路径，有 key 时增强。
- `spec.json` 仍是唯一真相；timeline v1 与 v4.17 CLI 行为保持兼容。
- 不新增运行时依赖；使用 Node 22 内置模块、浏览器 Canvas、FFmpeg 与现有 Playwright。
- 不 commit、不 push、不打 tag、不创建 Release。

## 2. 兼容矩阵

| 面 | v4.17 | v4.18 | 策略 |
|---|---|---|---|
| 素材 | 本地 image/audio/logo | 本地 + Openverse/Wikimedia/Picsum + provider 生成 | 旧 `assets[]` 不变，新增 `source/provider/meta` |
| 生图 | 无 | Pollinations / OpenAI-compatible / Replicate / ComfyUI | 统一 `generateImage()`，无 key 也有 motion/开放素材路径 |
| 滤镜 | 无 | 12 套专业预设 + 可组合 filter stack + LUT 导入 | `look.filters` 默认空，旧片逐字节语义不变 |
| 视频资产 | `kind:"video"` 被拒 | 帧序列缓存 + 画布纹理/叠层消费 | 移除 `E_VIDEO_UNCONSUMED`，新增视频帧契约 |
| 生视频 | 无 | 图像转运动（FFmpeg zoompan）+ Replicate/ComfyUI 适配 | 无 key 可生成确定性 motion clip |
| 规划 | 向导模板 | brief→shot→prompt→asset→spec 工作流 | 旧向导保留，新增 `cvs flow` |
| UI | 六个 surface | Studio 五面板 + 六 surface 同源整合 | 不引框架，统一设计系统 |
| Provider | 无 | registry + HTTP adapter + 安全边界 | 私网仅显式 localhost，禁止云元数据地址 |

## 3. 冻结接口

### 3.1 Provider

```js
generateImage({ provider = 'pollinations', prompt, negative = '', width = 1024, height = 1024, seed = null, model = null, signal })
  -> Promise<{ bytes: Uint8Array, mime: 'image/png', provider, meta }>

generateVideo({ provider = 'motion', prompt = '', image = null, duration = 4, fps = 30, width = 1280, height = 720, seed = null, signal })
  -> Promise<{ bytes: Uint8Array, mime: 'video/mp4', provider, meta }>

searchAssets({ provider = 'openverse', query, page = 1, pageSize = 12, signal })
  -> Promise<{ items: [{ id, title, url, thumbnail, license, source, width, height }], page, hasMore }>

importAsset(url, { root, signal }) -> Promise<{ path, sha256, mime, bytes }>
```

Provider registry 从环境变量读取配置：`CVS_IMAGE_PROVIDER`、`CVS_VIDEO_PROVIDER`、`CVS_OPENAI_BASE_URL`、`CVS_OPENAI_API_KEY`、`CVS_REPLICATE_API_TOKEN`、`CVS_COMFYUI_URL`。

### 3.2 滤镜

```js
normalizeFilterStack(input) -> [{ type, amount, ... }]
validateFilterStack(input) -> { ok, issues }
applyFilterStack(ctx, stack, { width, height, time }) -> void
ffmpegFilterGraph(stack) -> string
FILTER_PRESETS -> [{ id, name, description, stack }]
```

基础类型：`exposure`、`contrast`、`saturation`、`temperature`、`tint`、`vignette`、`grain`、`halation`、`chromatic`、`sharpen`、`fade`、`lut`。

### 3.3 视频资产

```js
probeVideo(file) -> { width, height, fps, duration, frames, codec }
prepareVideoFrames({ file, root, fps, width, height, signal })
  -> { dir, pattern, frames, width, height, fps, sha256 }
generateMotionClip({ image, out, duration, fps, width, height, zoom, signal })
  -> { path, sha256, frames }
```

渲染契约：plan 段新增 `video: { assetId, sha256, dir, pattern, fps, start, speed, fit, opacity, blend }`；页面通过 `window.__cvsVideo` 读取当前帧并绘制。

### 3.4 工作流

```js
planWorkflow({ brief, duration = 30, platform = 'douyin', style = null, audience = null, cta = null })
  -> { title, logline, shots[], prompts[], assetQueries[], spec, workflow }
validateWorkflow(workflow) -> { ok, issues }
topoSort(workflow) -> string[]
```

节点类型：`brief`、`script`、`image`、`filter`、`video`、`compile`、`qa`。

## 4. 专业切片与文件域

| 切片 | 负责域 | 禁止修改 |
|---|---|---|
| A Provider/素材库 | `lib/providers/**`、`server/studio-api.mjs`、`app/shared/studio-api.mjs`、`scripts/test-providers.mjs` | 现有入口/spec/render |
| B 滤镜引擎 | `lib/filters/**`、`app/shared/filters.mjs`、`templates/filters.js`、`scripts/test-filters.mjs` | 现有入口/spec/render |
| C 视频资产 | `lib/video/**`、`scripts/test-video-assets.mjs` | 现有入口/spec/render |
| D 规划工作流 | `lib/workflow/**`、`scripts/workflow.mjs`、`app/shared/workflow.mjs`、`scripts/test-workflow.mjs` | 现有入口/spec/render |
| E Studio UI | `app/studio/**` | 其他所有文件 |
| F 集成/发布 | 主线程修改 `bin/cvs.mjs`、`templates/*`、`app/ui/serve.mjs`、`app/index.html`、测试注册、文档、版本、demo | 无 |

## 5. 审美与体验标准

- 统一深色创作系统：炭黑底、暖白字、朱砂强调、专业密度。
- Studio 五面板：素材库、图像实验室、调色台、视频实验室、流程编排。
- 所有生成任务有队列、进度、取消、失败原因与重试。
- 滤镜实时预览；参数变更可撤销；预设可保存为项目滤镜。
- 工作流节点可拖拽排序（至少键盘可操作），每一步显示输入/输出/状态。
- 移动端可用，焦点可见，对比度达 APCA 45+。

## 6. 验收断言

1. 无 key 可搜索开放素材、生成 Pollinations 图像、用 FFmpeg 生成 motion clip。
2. provider 适配有 mock HTTP 合约测试，超时/限流/非 JSON/体积超限均 fail closed。
3. 12 套滤镜预设 round-trip；Canvas 预览与 FFmpeg graph 同源；空栈不改变旧输出。
4. `kind:"video"` 真进画面；视频字节变化使段哈希失效；帧数守恒。
5. `cvs flow plan` 从 brief 产出合法 spec 与工作流；非法 DAG 被拒。
6. Studio 真实浏览器完成素材搜索→生图→滤镜→流程规划→保存项目，console error=0。
7. `npm run test:all`、`npm run test:browser`、`npm run gate` 全绿。
8. 41 秒 strict e2e、attest→verify、npm pack 复跑通过。

## 7. KNOWN_RED

| ID | 状态 | 内容 | 退出条件 |
|---|---|---|---|
| V418-KR1 | open | 商业生视频 API 需要 key/额度 | provider 合约与 mock 已验；真实额度由操作者配置 |
| V418-KR2 | open | LUT 精确预览依赖 WebGL/FFmpeg | 先交付 FFmpeg 精确输出 + Canvas 近似预览，并明确标注 |
| V418-KR3 | open | 对外发布未执行 | 本地全绿后单独批准 |

## 8. 本版实测（2026-11-28）

- 全量单元回归：**61 套 / 732 断言 / 0 失败**。
- 完整浏览器套件：**78 套 / 1465 断言 / 0 失败**（含 recipes 95/95、readability 23/23、scale-adapt 191/191、golden 6/6、frames 79/79）。
- Studio 真实浏览器：console error=0；本地素材搜索/导入、滤镜写入项目、工作流 DAG 规划均通过。
- 视频真实渲染：motion clip 生成成功；视频纹理 + 滤镜栈 1 秒片段成功，10 帧 @10fps，样本可解码。
- `test-ui` 43/43；`test-filters` 8/8；`test-providers` 6/6；`test-video-assets` 6/6；`test-workflow` 5/5；`test-seam` 18/18。
- 错误码注册表：219 码，扫描覆盖 100%。
- 发布边界：未 commit、未 push、未打 tag、未创建 Release。

## 9. 独立审查收口（2026-11-28）

独立 critic 提出 11 条 finding，已逐条修复并补回归：

- Provider SSRF：完整解析 IPv4-mapped IPv6，DNS 结果在自定义 lookup 中复核并固定连接地址，重定向逐跳复验。
- 素材边界：拒绝 Windows 单反斜杠绝对路径；视频资产必须有 path；plan 读取素材前做 realpath containment。
- Studio XSS：Provider 的 source/license 改用 textContent 渲染。
- scaffold/外部根：`lib/` 纳入 scaffold；UI 的 `/app`、`/lib` 从包目录提供，templates 项目优先、包内兜底。
- 滤镜：Canvas 按栈顺序逐项应用；最终视频在 FFmpeg 中按同一栈处理，LUT 精确生效；红/蓝 LUT 实测输出 `[254,0,0]` vs `[0,0,254]`。
- 视频：相对路径按 root 解析；FFmpeg 改异步 spawn 并支持 AbortSignal；帧缓存校验完整帧清单与逐帧摘要。
- ComfyUI：轮询 history 直到 outputs 就绪，支持超时与取消。
- Studio 状态：滤镜预览变化立即写回暂存 spec 并标记 dirty。
- HTTP 语义：视频输入/路径/几何错误映射 400，不再冒充上游 502。

## 10. LUT 许可与资产化（v4.18.1）

- 本机可导入任意 `.cube` 3D LUT；解析 `LUT_3D_SIZE`、domain、数据条目与值域。
- 每个 LUT 保存 `name / author / sourceUrl / license / licenseUrl / allowRedistribution / sha256`，UI 显示来源与许可。
- 导入文件内容寻址存储到 `assets/luts/imported/`，默认仅本机使用，不自动进入默认预设库。
- 只有明确开放许可才能标记 `allowRedistribution=true`；未知或保留所有权利会被拒绝。
- 内置 12 套滤镜全部为 CVS 原创、MIT、允许再分发；不内置莱卡、影石或第三方创作者 LUT。
