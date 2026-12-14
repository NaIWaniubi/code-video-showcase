# ROADMAP v6 — 从“可验证编译器”到“顶级创作工作台”

> 制定：2026-12-07。基线：CVS v4.18.1（工作树未提交成果包含 v4.17–v5）。
> 目标：站在用户视角，把 CVS 做成「功能丰富、界面一流、成片顶级、证据可信」的完整视频创作产品。
> 纪律：不 commit、不 push、不打 tag、不发 Release；所有成果保留在工作树。旧 spec 默认语义不变，新能力走可选字段或新 profile。

## 1. 证据基线

### 1.1 八路开源调研结论

| 车道 | 关键结论 |
|---|---|
| R1 动效 | 最大缺口是动效原语未接线，不是缺库；优先补 Motion 式弹簧、任意 bezier、遮罩揭示、字距收紧、center/edges/grid stagger、路径与后期链。 |
| R2 音频 | 先做段落化编曲、CC0 鼓采样/SoundFont、VO Ducking、FFmpeg 两遍响度母带；生成模型只作显式资产工厂。本机小样两遍 loudnorm 后 QA 7 PASS/0 WARN。 |
| R3 语音字幕 | 默认配音仍机械；SRT/VTT 来自画面文案而非旁白；用户自有 VO 缺资产契约；`appliedAt` 污染 spec 哈希；推荐 Kokoro/sherpa-onnx + faster-whisper + Canvas 字幕。 |
| R4 渲染编码 | raw RGBA 主链确定性基础好；41s cold 1053–1231s、warm 34–63s；新增可选 10-bit/ProRes/AV1/HDR，旧默认不变；补 VMAF/SSIM/pHash/闪变检测。 |
| R5 界面 | 9 页 9 套样式、123 token 对 151 hex、20 字号、17 圆角、0 图标、0 dialog；应做原生 CSS 变量设计系统 + 少量 ≤10KB 库，不引组件框架。 |
| R6 竞品 | CVS 视觉能力不弱，短板是一键创作闭环：段时间轴、Logo 上画、进度/取消/恢复、共享评审、多语言、案例社区；可验证交付应包装成一页式证明。 |
| R7 素材 | 字体锁 1187 文件/28.80MB，Noto CJK 占 26.92MB；Ma Shan Zheng 被引用但不在字体锁；新字体/图标必须精选、子集化、记录许可。 |
| R8 工作流 | MCP 仅 tools，应补 resources/prompts/Streamable HTTP；Fountain/Markdown/Storyboarder 导入高 ROI；OTIO 用官方 SDK；C2PA/SLSA/Sigstore 只做可选 sidecar。 |

### 1.2 自身审查基线

| 审查 | 结果 |
|---|---|
| A1 用户体验 | 综合 **6.6/10**。P0：画布没有编辑当前项目内容。P1：素材搜索无超时/取消、版本页丢项目、评审空态是 CLI 死路、向导无一句话入口、搜索失败暴露原始错误。 |
| A2 成片画质 | 27 画风 **5.3–7.7/10**。最高 vaporwave/risograph/cyber-pixel 7.7；最低 ink-wash/terrain 5.3、three-d/fractal 5.5、skeleton 5.7。 |
| A2 音频 | 三支不同画风音频字节相同；-13.8 LUFS、LRA 1.9 LU、78.5% 能量在 120Hz 以下、250–2000Hz 近乎空、立体声相关度 0.95。 |
| A3 测试 | 70 套 / 631 passed / 11 failed。根因是 300s UNIT 超时预算、MCP 客户端/服务端预算倒挂、preflight 启动链过重、pack 跳过 prepack、ref-video 提前汇总。 |
| A5 功能 | 编译/QA/证书/Agent 接口强；Studio 无构建入口、时间轴不可编辑、预览无声、无进度/取消/恢复、资产/字幕/导出/多项目/自动保存/批量/英文/分享评审未闭环。 |

## 2. 产品原则

1. **用户旅程优先于功能清单**：第一次打开 → 一句话需求 → 预览 → 改一处 → 构建 → 导出 → 分享，全程不离开工作台。
2. **画面是主角**：工作台低饱和、低噪声；预览舞台周边中性近黑；动效只用于空间连续、状态反馈、进行中。
3. **spec 是唯一真相**：所有面板只改 spec；段哈希决定重编译范围；未变段必须跳过。
4. **确定性是护城河**：`renderFrame(t)` 纯函数、种子随机、零 CDN、字体本地同源；任何新动效不得破坏 framemd5 纪律。
5. **旧 spec 保语义**：新字段、新 profile、新模板默认关闭；旧 spec 逐字节语义不变，golden 不静默重采。
6. **证据要用户看得懂**：QA/taste/score/attestation 最终汇总成一页式「这支片为什么可信」。
7. **不为转绿放宽门禁**：已知问题显式登记；新增审美/技术闸门分层 severity，误判必须带复现帧。

## 3. 兼容矩阵

| 面 | 现状 | v6 目标 | 兼容策略 |
|---|---|---|---|
| CLI | 约 40 动词 | 增加 `beat`、`voice`、`master`、`import` 等包装 | 保留全部旧动词与退出码；新命令独立测试 |
| spec / plan | `spec.json` 唯一真相 | 时间轴编辑、资产绑定、字幕样式、音频母带、premium profile | 新能力全部可选字段；旧 spec normalize 后语义不变 |
| 渲染 | SwiftShader + raw 主链 + CDP 回退 | premium 动效、真 3D、路径、后期、可选 10-bit/AV1/HDR | 默认链与旧 profile 像素不变；新 profile 单独 golden |
| QA | 视频/音频/文本/审美/证书 | VMAF/SSIM/pHash/闪变/频段/LRA/立体声/证据等级 | 只增报告与分层闸门；不放宽现有 FAIL 阈值 |
| MCP | 23 tools | resources/prompts/Streamable HTTP/Inspector 测试 | 保留旧 tool schema；新增能力独立注册 |
| Skill | 6KB 路由 + references | 首片 ≤10 次调用；错误可自助纠错 | 保留路由结构，只补指针与示例 |
| Studio | 五面板 + 七个 surface | 构建中心、时间轴、有声预览、资产/字幕/导出/变体/案例 | 保留多页架构；逐页迁移，不引 SPA/打包器 |
| 安装 | git clone + Node/Chrome/FFmpeg/Python | 更轻的 UI 字体子集；可选 managed 工具链 | 旧安装路径保留；managed 工具链只作可选增强 |
| 发布 | 门面仓 v4.13.0、npm 未发布 | 可发布状态 | 本阶段只准备，不执行发布 |

## 4. 阶段切片

### P0 — 门禁可信与分发真值（T）

**T1 测试分层与超时预算**
- 拆分 `test:unit`（纯 Node/快速）与 `test:integration`（Chrome/FFmpeg/Python 真渲）。
- MCP 客户端超时 > 服务端预算，补取消与并发闸。
- `doctor --preflight-only` 只做磁盘/内存探测，不启动完整工具链哈希。
- pack 测试执行 prepack，spawn 错误不得吞。
- `test-ref-video` 完成全部子项后再汇总。
- 验收：`npm run test:unit`、`npm run test:integration` 全绿；失败计数与退出码强一致；无 `failedUnparsed` 假红。

**T2 字体与预览真值**
- 修复 Ma Shan Zheng 字体锁缺失，或移除主题引用并明确回退。
- chrome 计数从 `STYLE_IDS/THEME_IDS` 派生，禁止 `/23`、`/13` 硬编码。
- 增加 assets freshness gate：预览图 hash/生成时间/内容与当前模板绑定。
- 验收：`theme:audit`、`test:catalog`、`test:doc-numbers`、`test:package` 全绿；17 主题/27 画风页面无陈旧计数。

### P1 — Studio 产品壳（U）

**U1 统一设计系统**
- 新增 `app/shared/tokens.css`、`base.css`、`ui.css`、`ui.js`。
- 语义 token：shadcn 命名 + Radix 色阶 + CVS `--stage/--cue`；暗色默认、亮色可选。
- 组件：按钮、输入、选择卡、标签、面板、抽屉、对话框、Toast、进度、骨架屏、空状态、表格、单轨时间轴、预览播放器、命令面板、快捷键提示。
- 图标：Lucide 按需 SVG 雪碧图；Tabler 补缺；不引图标字体。
- 字体：Inter + JetBrains Mono 拉丁子集 + Noto Sans SC 界面字表子集。
- 验收：A1 复审 ≥8.5/10；无 P0/P1；9 页 console error=0；WCAG AA 正文对比度；键盘可达；`prefers-reduced-motion` 全覆盖。

**U2 Studio 构建中心**
- Studio 内直接构建：按钮、阶段、百分比、取消、重试、失败定位、产物播放。
- 复用现有 `/jobs/*` 与编译 API，不另造执行引擎。
- 验收：用户从 Studio 完成「生成 spec → 构建 → 看进度 → 取消/重试 → 播放成片」，无需终端。

**U3 项目状态与效率**
- 多项目/最近打开、统一自动保存、未保存保护、全局撤销/重做。
- `Ctrl/⌘+K` 命令面板、全局快捷键注册表、主题切换。
- 验收：刷新不丢稿；跨面板撤销一致；项目切换无串数据；快捷键地图可发现。

### P2 — 创作闭环（E）

**E1 单项目时间轴**
- 段时长、顺序、删除、转场；写回 spec；只重渲脏段。
- 保留单轨边界，不做多轨 NLE/关键帧曲线。
- 验收：UI 改一段 → spec 更新 → 仅该段重渲；总时长与字幕 cue 正确；其余段缓存命中。

**E2 有声预览**
- 低清草稿音频 + 逐帧精看；letterbox、安全区、A/B、全屏。
- 验收：编辑预览有声；音画偏差 ≤120ms；无需完整构建即可预览。

**E3 资产 / 字幕 / 导出 / 变体**
- 导入 BGM、VO、视频、Logo；绑定到镜头/全片；保留许可元数据。
- 字幕工作台：开关、编辑、样式、安全区、词级高亮。
- 导出中心：多平台、多画幅、封面、字幕文件、命名模板。
- 变体工作台：文案 × 主题 × 画幅，批量队列。
- 验收：自有 VO 不重复合成；Logo 真上画；视频绑定生效；字幕样式可切；多平台一次导出；批量失败可定位。

**E4 案例与评审**
- 可播放案例库：看成片、复制 spec、替换品牌。
- 异步评审链接与评论服务端化；QA/证据一页式证明。
- 验收：≥12 个完整案例；分享链接可播放/评论；一页证明包含 QA、taste、score、attestation。

### P3 — Premium 视频引擎（V）

**V1 运动语法与后期**
- 接线 `spring/stagger/track/transitionParams`；补任意 cubic-bezier、按行遮罩、字距收紧、center/edges/grid stagger。
- 路径能力：d3-shape/rough.js 按需 vendored；SVG path 长度/采样/变形。
- 后期：预烘焙辉光、边缘色差、暗角、颗粒沸腾、方向模糊。
- seam ledger：相邻段方向/速度/载体连续，限制转场种类，禁止闲置 wobble。
- 验收：新 `render.profile:"premium"`；旧 spec 像素不变；premium 两跑 framemd5 一致；运动审美 QA 有可复现报告。

**V2 低分画风重做**
- `three-d`：真 WebGL2/PBR 轨道机位，或诚实改名「等距产品动画」。
- `ink-wash`：确定性湿扩散/笔触遮罩、飞白、手卷横移、朱砂印章。
- `vertical`：原生 9:16 页，纵向卡片与平台安全区。
- `fractal`：真迭代推镜；`terrain`：高程层染/抬升/剖面；`skeleton`：解剖标注/IK/时间轴。
- 拆分开场/结尾，移除通用圆环闲置运动；禁止未知画风静默回落。
- 验收：A2 复审 27 画风均分 ≥7.5，最低 ≥7.0；每个画风有独立视觉锚点与运动叙事。

**V3 音频 premium**
- `synth_audio.py` 读取 style id 与 `soundPalette`，27 画风独立配器/音色族。
- CC0 鼓采样 + SoundFont；段落化编曲；卡片 6% dropout；riser/reverse cymbal/句末静默。
- 频段重整：削 20–120Hz、补 250–2000Hz、限制 16k 以上；声像与真 stereo 宽度。
- FFmpeg 两遍 loudnorm；可选 BGM 节拍检测与 Ducking。
- 验收：不同画风音频哈希不同；LRA 6–9 LU；250–2000Hz 占比回到合理区间；-14 LUFS ±1；True Peak ≤-1 dBTP；音频 QA 0 fail。

**V4 配音与字幕**
- Kokoro/sherpa-onnx CPU 默认配音；CosyVoice 可选高质量后端。
- 用户 VO 资产契约：sha256、时长、采样率、词级时间戳进 spec。
- faster-whisper 词级 ASR；Canvas 画面内字幕；SRT/VTT/libass 外挂与烧录同源。
- 移除 `appliedAt` 对 spec 哈希的影响；补 CER/WER 与词高亮偏差硬闸。
- 验收：用户录音可直接导入；不重复合成；词级偏差 ≤120ms；字幕样式可切换；无外部后端时旧路径字节不变。

**V5 旗舰 demo**
- 重做 1080p 母版：≥19 段、覆盖 ≥12 种画风与 17 主题代表样本。
- 真实内容叙事，不用重复品牌卡凑时长；平台派生件 + 新 attestation。
- 验收：45–61s / 1080p / 30fps；QA 全过；attest→verify pass；下载/分享素材本身达到产品宣称上限。

### P4 — 证据与生态（A）

**A1 QA 与证据等级**
- VMAF/SSIM/PSNR 自动阈值、pHash 去重、WCAG 闪变快速筛查、频段/LRA/stereo correlation。
- E0–E4 证据等级；WebCodecs/硬件编码在跨机 framemd5 未对平前只声称同环境复现。
- 验收：报告可复现；阈值有金样校准；不产生假绿。

**A2 输出格式**
- 可选 10-bit x264、ProRes 422、SVT-AV1、HLG/PQ HDR；旧默认 H.264 8-bit 不变。
- 验收：格式矩阵测试通过；元数据/色彩/播放兼容性正确。

**A3 Agent 与开放格式**
- MCP resources/prompts/Streamable HTTP/Inspector；修复 `cvs_gc` 默认值冲突。
- Fountain/Markdown/Storyboarder 导入；OTIO 官方 SDK 双向交换；DTCG 设计 token。
- PR 低分辨率预览 + QA + attestation + artifact/机器人评论闭环。
- 验收：真实 agent ≤10 次调用完成首片；MCP 回归全绿；导入保真度有金样；PR 可点击看成片。

## 5. 文件域与共享文件冻结

| 车道 | 独占文件域 | 禁止修改 |
|---|---|---|
| T 门禁 | `scripts/test-*.mjs`、`scripts/test-all.mjs`、`scripts/lib/quality-gates.mjs`、`mcp/server.mjs`、`scripts/doctor.mjs`、`scripts/lib/preflight.mjs`、`package.json`、字体锁/预览真值相关文件 | `app/`、`templates/` 渲染逻辑 |
| U 产品壳 | `app/shared/tokens.css`、`base.css`、`ui.css`、`ui.js`、`app/style.css`、`app/index.html`、`app/studio/*`、`app/ui/serve.mjs`、`server/api.mjs`、`server/studio-api.mjs`、`lib/ui/*` | `templates/`、`scripts/compile.mjs` |
| E 创作闭环 | `app/canvas/*`、`app/script/*`、`app/frames/*`、`app/versions/*`、`app/review/*`、`app/verify/*`、`app/wizard/*`、`app/shared/project-store.mjs`、`scripts/variants.mjs`、新 `app/timeline/*` | `app/shared/tokens.css`（只消费） |
| V1 动效 | `templates/motion.js`、`common.js`、`effects.mjs`、`generative.mjs`、`transitions.mjs`、`big-card.html`、`segment.html`、`templates/recipes/*`、`lib/vendor/*` | `app/`、`schema/` |
| V2 画风 | 指定 `templates/recipe-*.html`、`templates/style-pages.mjs`、`content/style-doctrine.json` | 公共 `motion.js`（只提交需求给 V1） |
| V3 音频 | `templates/synth_audio.py`、`scripts/qa-audio.py`、新 `scripts/beat.mjs`/`master.mjs`、`content/style-doctrine.json` 音频段 | `schema/`（由集成者统一加字段） |
| V4 语音 | `templates/synth_voice.py`、`scripts/asr_whisper.py`、`scripts/caption.mjs`、新 `scripts/voice.mjs`、`scripts/qa-text.mjs` | `schema/`（由集成者统一加字段） |
| A 证据生态 | `scripts/qa-video.mjs`、`scripts/attest.mjs`、`scripts/ref-compare.mjs`、`ingest/*`、新导入/证据脚本 | `mcp/server.mjs`（T/A3 串行） |

共享文件冻结：
- `package.json`：只有集成者可改 scripts/deps。
- `schema/project.spec.schema.json`：同一时刻只允许一个车道修改，由集成者合并。
- `templates/themes.js`：只允许加主题/加字段，不改既有值。
- `README.md`、`SKILL.md`、`CHANGELOG.md`：里程碑时由 scribe 统一更新。
- `assets/demos/*`：只在 V5 重建，其他车道不得覆盖。

## 6. 验收断言

### 6.1 门禁与工程

- `npm run test:unit`：全绿，0 failed，0 failedUnparsed。
- `npm run test:integration`：全绿，真实渲染/FFmpeg/Chrome 用例不得被 300s 外层误杀。
- `npm run gate`、`npm run fixture:e2e`、`npm run determinism` 全绿。
- `npm pack --dry-run`：exit 0，包内只有产品与证据，无代理台账/缓存。
- 工作树既有 126 个变更路径不得被回退；本路线图新增成果可逐项追溯。

### 6.2 用户体验

- A1 复审综合 ≥8.5/10；P0/P1 = 0。
- 9 个 surface 全部 200；console error=0；无未处理失败请求。
- 从 Studio 完成首片无需终端；构建有进度、取消、重试、失败定位。
- 刷新不丢稿；跨面板撤销一致；多项目无串数据。
- WCAG AA 正文对比度；键盘可达；`prefers-reduced-motion` 全覆盖。

### 6.3 成片质量

- A2 复审 27 画风均分 ≥7.5，最低 ≥7.0。
- 旧 spec 默认路径 framemd5 与基线一致；premium profile 两跑 framemd5 一致。
- 不同画风音频哈希不同；LRA 6–9 LU；250–2000Hz 占比合理；-14 LUFS ±1；True Peak ≤-1 dBTP。
- 词级字幕偏差 ≤120ms；用户 VO 不重复合成；Logo 真上画。
- 旗舰 demo：45–61s、1080p、≥19 段、≥12 画风、QA 全过、attest pass。

### 6.4 性能与分发

- 41s 夹具 warm ≤63s（不劣于基线），cold ≤1231s；目标 warm 再降 20%。
- 编辑后未变段缓存命中率 100%。
- npm 包体积 ≤37.15MB；UI 字体子集不得增加默认包体积。
- 旧安装路径、旧 CLI 动词、旧 MCP tool schema 全部保留。

## 7. 明确不做

1. 多轨 NLE、关键帧曲线、实时多人协同。
2. 换脸、声音克隆、真人数字人。
3. 自研文生视频/文生图模型；生成模型进入默认构建主链。
4. 为「顶级」引入 CDN、bare import、网络字体或非确定性时间源。
5. 桌面原生 App、在线素材市场。
6. 本阶段 commit/push/tag/release。

## 8. 集群执行顺序

1. **T1/T2**：一个车道，先修门禁与真值。
2. **U1 + V1**：两个车道并行；UI 设计系统与动效引擎互不写同一文件。
3. **U2/U3 + E1/E2**：产品壳闭环与编辑/预览并行；共享 `app/shared` 由 U 车道所有。
4. **E3/E4 + V2/V3**：创作闭环与画风/音频并行；schema 由集成者串行合并。
5. **V4/V5 + A1/A2**：语音字幕/旗舰 demo 与证据/格式并行。
6. **A3 + 全量 critic + verifier**：生态补齐、独立挑刺、真实用户冒烟。
7. **scribe 收尾**：README/SKILL/CHANGELOG/路线图/交付证据。

每个切片必须声明：独占文件域、禁止修改文件域、验收命令、确定性影响。重负载构建/浏览器测试串行；同一时刻最多两个重车道。
