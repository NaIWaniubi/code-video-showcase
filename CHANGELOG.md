# Changelog / 更新历史

本项目的版本更新记录。版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN)，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。
每个版本同时发布在 [GitHub Releases](https://github.com/NaIWaniubi/cvs-verifiable-video/releases)。

v4.15 及更早的完整历史已归档到 [docs/history/CHANGELOG-through-v4.15.md](docs/history/CHANGELOG-through-v4.15.md)。

## [v4.20.0] - 2026-12-18 — v7 第一批：一键起步、可审计 Agent 与一页证明

- **cvs setup**：轻量环境体检（node / deps / fonts / browser / ffmpeg / ffprobe / python / numpy+scipy），每项给可复制修复命令；`--yes` 执行安全自动修复（缺依赖 `npm ci`、缺字体 `build-fonts`，系统工具只给命令不代装）；`--json` 机器可读；exit 0/14 与 `ok` 强一致。
- **cvs make**：一句 brief → 确定性 spec + plan 摘要；`--from-case <id>` / `--list-cases` 覆盖 24 个领域 starter 案例（`content/cases/index.json`）；`--build` 渲染并自动生成 `proof.html`；拒绝覆盖已有 `--out`（`E_EXISTS`，`--force` 才覆盖）；支持 `--platform/--duration/--style/--theme/--kind/--brand/--json`。
- **Override 层**：`overrides.json` 独立人工覆盖文件（set/merge/delete；点分路径 + `[id=xxx]` / `[index]`）；`plan`/`build` 自动读取并写入 `plan.overrides.{digest,applied,total,skipped}`；`cvs override list|set|remove|clear|validate|apply`；过期路径降级 `W_OVERRIDE_SKIPPED` 不炸构建；无 override 时旧 plan 字节不变。
- **cvs proof**：一页自包含证明 `out/proof.html`（四层证据 + QA/taste/score + plan + 交付清单 + 可复制验证命令）；页面可拖入视频在浏览器内重算容器 sha256；`--verify` 可接 `attest --verify`（帧层）；篡改一字节 → FAIL exit 1；无 attestation → UNVERIFIED 不假绿。
- **cvs bench repro**：N 次独立 plan 的 sha256 一致率 + 首个差异路径 + 耗时（schema `cvs.repro/1`）；`--against <plan.json>` 对比既有基线。
- **cvs share**：静态自包含评审包（`index.html` 播放+时间码评论+导入导出 JSON、`preview.mp4`、`proof.html`、`comments.json`、`bundle.json` sha256 清单），零外链，可放任意静态托管/U 盘。
- **Studio AI 助手（BYO-LLM）**：默认关闭、零外连；`lib/llm/agent.mjs` 只允许 typed spec ops（白名单根字段，set/merge/delete，≤24 条）→ normalize/validate → before→after diff 预览 → 应用/丢弃；应用到项目走自动保存与撤销栈，不直接写文件；支持 OpenAI-compatible / Anthropic / Ollama（`CVS_LLM_BASE_URL`/`CVS_LLM_MODEL`/`CVS_LLM_API_KEY`/`CVS_LLM_PROVIDER`，key 不进入响应/日志/prompt）。
- **时长变更自动重排结构**：Agent ops 只改 `format.duration` 时，以 `fitStructure` 确定性补齐 `structure.{opening,round,card,ending,moreCard,flash}`（auto op 可重放）；真实模型 `openai-next/deepseek-v4.1-flash-1214`（magpie）live 测试 10/10：plan 3.9s 返回 10 ops（有效）、diff 正确、apply 候选一致、磁盘未改写。
- **AI 助手真浏览器 e2e（live）**：`npm run test:agent:live:ui` 用真 Chrome + 真模型走通 Studio 面板：启用态 → 输入提示 → diff 预览（标题/主题/时长）→ 应用 → 自动保存落盘（标题/主题/24s 结构总和精确匹配）→ 快捷指令 chip 再生成 15 秒预览 → 丢弃不改盘 → console error / HTTP≥400 为 0（12/12）；顺带修复固定轮数下 `fitStructure` 夹轮数导致 E_DURATION 的边界（`fitForFixedRounds`）。
- **make --build 全链路实测**：6s/1080p/5 段/180 帧真渲染 → QA（视频 21P/1W/0F、音频 7P/0W/2A）→ 自动 attest（四层容器 9e86d0ff…/180 帧）→ proof PASS；修复 proof 路径按 `--root` 解析与 build 后自动生成 attestation 的顺序。冷缓存耗时 616s（既有 150 帧预热成本；暖缓存/后续优化在 P6 性能线）。
- **体验者视角走查修复**：`proof` 质量分 `score.total.total` 渲染（不再 `[object Object]`）、证据新鲜度门禁（旧的 `taste.json`/`score.json` 标 stale 不冒充当前证据）、显式视频目标不再误用 `out/master.attestation.json`、工具链指纹人类可读摘要；AI 助手 diff 去 no-op（同值 set 不再显示为修改）、自动重排 op 标「自动重排」、长 diff 限高滚动使「应用/丢弃」始终可见；`make --build` 后自动 attest 再生成 proof（PASS）。
- **集群第二批（2026-12-19）**：`cvs blocks`/`cvs add`（50 积木/21 分类 + 内容哈希 + 自包含画廊 assets/blocks.html + `test-blocks` 19/0）；`cvs theme import`（DTCG/平铺/别名 token → accent override patch，`--apply` 合并 overrides；16/0）；`cvs batch`（纯 Node CSV 引号/BOM/坏行隔离 + manifest/failures + `set:<path>`；13/0）；`cvs import otio`（OTIO 往返/标准 Stack/Track 兼容/结构 patch；15/0）；`cvs diff`（spec/plan 字段级与段哈希差异 + 自包含 HTML；13/0）；`cvs qa-metrics`（aHash 重复帧 + 闪变筛查，advisory；5/0）；MCP opt-in v7 工具见下。新错误码 E_BLOCK_* / E_THEME_* / E_BATCH_* / E_OTIO_* / E_QA_METRICS* 统一注册。
- **MCP v7 opt-in 工具**：`CVS_ENABLE_V7_TOOLS=1` 追加 `cvs_make`/`cvs_proof`/`cvs_share`/`cvs_bench_repro`/`cvs_override`（默认 23 工具契约逐字段不变；与 Browser 组同开共 36 项）；写动作默认 dry-run/拒绝覆盖，路径走项目根 realpath 闸；`test-mcp-v7` 9/0，既有 `test-mcp-server` 22/0、`test-mcp-http` 32/0、`test-mcp-sdk` 6/0、`test-mcp-browser` 23/0。
- **Skills 2.0**：`skills/cvs-{create,edit,review,attest,reverse,import,studio,deliver}/SKILL.md` 八个可安装子技能；根 `SKILL.md` 增补路由表；`test-skills` 含 10 条 brief 脚本化评测（≤10 工具调用全过）。
- **采纳面**：`README.en.md` + `docs/en/QUICKSTART.md`；`.github/actions/cvs/action.yml` + `examples/pr-preview.yml`（lint→plan→可选 build→QA→attest→proof→artifact→PR 评论）；`packages/create-cvs` 脚手架（模板 spec 过 lint）。
- **错误码注册**：新增 `E_AGENT_*` / `E_OVERRIDE*` / `E_MAKE` / `E_EXISTS` / `E_CASE_NOT_FOUND` 等 20 个码并重生成 `docs/ERRORS.md`。
- **本版实测**：UNIT 84 套 / 987 断言 / 0 失败（另 13 套非标准计数套件全绿）；新增 test-overrides 12、test-v7-cli 9、test-studio-agent 12、test-skills 5、test-v7-adopt 5、test-cases 3、test-blocks 19、test-theme-tokens 16、test-batch 13、test-import-otio 15、test-version-diff 13、test-qa-metrics 5、test-mcp-v7 9。

## [v4.19.0] - 2026-12-15 — 真实浏览器闭环、慢盘治理与收尾加固（v6 可验证创作工作台）

- **历史时间线改为追加式日志（慢盘 1.3s → 0.09s/动作）**：原实现每条历史都「读全量 → push → 原子写全量 + fsync」，成本 O(条目数)；实测本机慢盘上 500 条时每次动作约 1.3s，浏览器每一步都被日志拖住。现在改为 append-only + 后台串行落盘：动作立即返回，读取前自动 flush（含正在进行的写入，不只是排队项），写失败只告警并在 flush 结果里如实回报，坏行在下一次追加时自愈。
- **浏览器适配器合并为单一真值**：生产用的 inline `createPlaywrightAdapter` 与测试用的 `cdp-adapter.mjs` 已开始漂移（生产缺默认超时、缺 signal 取消、`extract` 的 timeout 被当成 evaluate 实参；测试用 `proxy` 选项而生产用 `--proxy-server` 参数）。现在统一为 `lib/browser/adapters/playwright-adapter.mjs`，URL 策略独立成 `lib/browser/url-policy.mjs` 打破循环依赖。
- **收尾预算按总截止时间给**：保存登录态 + 关闭浏览器原先挤在「单步 timeoutMs」里，机器繁忙时关一个 Chrome 要十几秒 → 被砍掉后把「其实已跑完」报成 `E_BROWSER_TIMEOUT`。现在收尾按总截止时间给预算（上限 30s），宁可多花几秒也不留没释放的浏览器进程。
- **缓存桶可回收**：每个快盘缓存桶写 `bucket.json`（root / Profile / 最近使用）；新增 `cvs browser profile cache --gc [--stale-days N] [--apply]`，只回收「项目已删 / Profile 已删 / 长期未用 / 空桶」，无标记的旧桶只按时间回收。本机实测一轮测试会留下 43 个桶 / 220MB，现在可一条命令收干净。
- **doctor 实测盘速**：`cvs doctor` 新增 `profile disk` 行，实测项目卷的小文件追加与目录创建延迟并分级（fast/moderate/slow），slow 时直接给出缓存设置命令——不再靠猜盘符类型。
- **真浏览器门禁扩到 16 项**：新增 select/press 真实生效、截图落盘 + SHA-256/字节数校验、密码输入在 Bot 边界（结果/历史）不泄漏、单步重试的准确 attempt 事件（1→2）四项。

**v4.19.0 发布点 CI 首夜归因（2026-12-15，三连提交）**：

- **5 个画风页补齐字阶 token 契约**：CI `test-type-tokens` 揪出 ink-wash / three-d / skeleton / fractal / terrain 从未 import `tokens.mjs`、标题用自算比例（1080p 下 89px vs title 档 146px，超 ±15% 容差）——已按 `typeSize('title')` 统一字阶并接 `probe('title')`，同档画风标题看齐（这五家正是 A2 审美的垫底组，字阶统一顺带提升排版一致性）。
- **静态帧捕获补 R2-11 预热**：`renderStills` 此前没有 `renderVideo` 的 discard 预热护栏——golden `--selfcheck` 同机两跑出现 2 字节 PNG 光栅漂移（runner run 49368697617），warmUp 后本机两跑逐字节一致；catalog 27 图按新稳定语义整体重冻（truth.json 依赖哈希守卫自动判定全量重导）。
- **CI 前提补齐**：windows-static 补 `build-fonts`（lint 字体集合闸的前提是锁包已还原，与 ubuntu 同因）；cross-machine 的 ubuntu runner 补 ffmpeg 安装（镜像不带，spawn ENOENT）；`test-compiler-contract --only test-brand` 子串匹配被 `test-brand-visual` 命中（2≠1），改精确 token。
- **跨机证明语义订正**：framemd5 跨 OS 逐字节相等只在**工具链一致**时有语义——同链硬断言、异链标 `differ=note`（与 attestation 的 toolchain 层同语义，08e8971 实测先例），并把两侧 Chrome/ffmpeg 版本随产物上传作为证据。
- **test-image 确定性断言按 G13 族登记**：同参两跑的 CJK 标题 2 个孤立像素 AA 相位漂移（像素 bbox 实测 y=521/664），known-red 接线 + 到期条目、`allowedDriftDigests` 留空＝报警不涂绿；包体上限按 catalog 重导实测 37,362,194B 订正为 38MB（远离硬限）。

**本版实测（2026-12-17 收尾，unit 层）**：72 套 / 855 断言（0 failed；另 13 套非标准计数套件全绿）

**v4.19.0 发布点 CI 续归因（2026-12-16，两处基础设施真 bug）**：

- **`test-all --json` 管道截断**：runner 上 artifact 恰好 65536 字节——`process.exit()` 会丢弃管道 stdout 的未冲刷部分，128 套的 40+ 失败清单读不全（本轮靠修好它才定位到「只剩 1 套红」）。改 `process.exitCode`，让事件循环自然冲刷。
- **static job 归位纯 Node 契约档**：job 名声明 Pure-Node，此前因设 `CHROME_EXE` 把 128 套全跑（含浏览器层）→ 105 分钟、40 红全是像素相位/加载敏感套件（G13 族，nightly 才是其归属门禁）。显式 `--layer unit`；integration 层不丢——nightly 从 `--browser` 升级为 `--layer all`（timeout 90→240 分钟）。
- **studio-build-center 取消用例补同步**：慢 runner 上心跳孙进程（stub 编译器再 spawn 的 node）尚未启动就取消，`heartbeat.txt` 从未创建，`statSync` ENOENT 被误判成「取消逻辑坏」。改为等心跳真实落地（>0 字节）再取消，断言语义不变（本机 12/12）。

**v4.19.0 发布点 CI 续归因（2026-12-17，nightly integration 收尾）**：

- **renderStills 预热批量化（超时根因）**：R2-11 预热曾逐帧 `await page.ev(renderFrame)`（150 次 Node↔Chrome 同步/静帧），runner 上把 style-pages-render / golden / render-perf 拖进 900s 预算上限；改为单次 evaluate 内跑完 150 帧再等 rAF，捕获语义不变；catalog 依赖哈希触发重冻（3 张 PNG 更新），golden `--check` 因本机 Chrome 版本与提交基线不同跳过哈希比较、`--selfcheck` 两跑一致（4 specs / 12 stills）。
- **nightly 字体前提改 `pip --target` + brotli**：runner 的系统 site 不可写、`python -I` 又忽略 user site，test-catalog 的 fontTools probe 仍 ModuleNotFoundError；workflow 统一解释器装到 `$RUNNER_TEMP/fonttools` 经 `CVS_FONTTOOLS_PATH` 注入，测试在隔离进程里只信任该目录与 user site，`-I` 防劫持不变。nightly 49897477074 实测 TTFont 解 woff2 还需 `brotli`（ImportError: No module named brotli），安装清单补 `brotli` 并在自检里一并 import。
- **ui-design-system 三处环境/时序修复**：Chrome 路径支持 `browserCandidates` + `resolveOnPath`（Linux `google-chrome` 裸命令名）；mock provider 补 `/jobs` `/health` 并把包内 catalog 资产复制进临时项目根（消除 12 个预期外 404）；未保存保护段用路由闸住 PUT 保存（`/api/projects/default(?|$)` 正则）使 dirty 确定保持，断言补「取消重载后标记保留」。
- **像素级容差统一为占比口径（G13 族）**：test-image 确定性 / test-recipes 纯度在字节不一致时解码 PNG 做像素比对，差异像素占比 ≤0.002 打印可见 `W_RASTER_PHASE` 警告并通过（不设 maxDelta 上限——CJK 字形整块 1px 相位偏移边缘 delta 可达数百）；test-image 33/33、test-recipes lint+CDP 全绿。
- **跨平台断言与超时**：audio-premium 的 legacy WAV 精确摘要保留为主契约，异工具链要求同链可重跑逐字节一致 + 量化 PCM 摘要（float32 ULP 噪声）；路径别名用例按平台构造真实别名；voice-captions 等孙进程就绪后再终止并放宽子进程超时（慢 Windows runner）；reflow-pages 的 D7 两处像素和按 G13 观测降级（结构守卫保留）；nightly integration 批 `--concurrency 1` 防 Chrome 互相踩踏。
- **style-pages-render 关预热 + render-perf quick 缩片（runner 900s 预算）**：R2-11 的 150 帧预热在 1080p 重画风页上代价极大（three-d >170s/次，60 次渲染必超时），配方页本无状态且逐页两跑哈希直接验收确定性，故 test-style-pages-render 显式 `--no-warmup`（渲染/确定性/重排断言不变）；test-render-perf --quick 的派生 spec 从 21s/9 段/630 帧缩为 3.5s/5 段/35 帧（structure 缩为 1s 段 + fps 10，仍用 specDuration 同源公式），冷/热缓存与帧数断言保持不变。
- **test-doc-numbers 口径同步**：因 unit 层实测已全绿，把 v4.19.0 节「72 套 / 855 断言（0 failed；另 13 套非标准计数套件全绿）」按「本版实测」口径写回（该守卫要求当前版本节有 N 套 / M 断言实测行）。
- **成片色彩标签跨 ffmpeg 版本**：nightly 49897477074 的 strict 41s 构建在 ubuntu 26.04（ffmpeg 8）上 QA 报 `colour tags bt709/?/?/tv`（仅 `-color_primaries/-color_trc` 输出选项时 VUI 只留 color_space），strict 下 WARN 拦交付；concat-and-encode.sh 的 X264_PARAMS 与 compile.mjs 无音轨 xfade 分支补 `colorprim=bt709:transfer=bt709:colormatrix=bt709`（本地 ffmpeg 7 实测四标签齐）。
- **命令面板回退浮层 Esc 竞态**：dialog 不支持 showModal 的回退路径原先靠 rAF 才 `input.focus()`，慢 runner 上打开后立刻 Esc 事件落在 body、浮层关不掉（nightly 49897477074 实测）；改为回退分支同步落焦点（原生 dialog 路径不变），测试在按 Esc 前等 input 获焦。
- **G13 光栅相位容差补齐到剩余三处**：nightly 49897477074/二轮实测暴露 — golden `--selfcheck` 的 mixed/99-ending 出现期望/首遍/重渲三跑三态（2 字节 PNG 差，重渲比对仍不中），改为 selfcheck 第一遍快照 `.expected/` + 失败时解码 PNG 像素占比复核（≤0.002，仅 selfcheck 生效，锁定 `--check` 对已提交/篡改清单的逐字节契约；golden job 补 ffmpeg ensure）；test-recipes 的 canvas 回退复核在哈希不同时带 RGBA 回 Node 做占比容差 + W_RASTER_PHASE 警告；test-frames 播放推进改轮询帧号与 fps 读数（rAF 冻结竞态）、test-ui-design 的 Meta+S 保存改等「已保存」状态（300ms 固定等待在慢 runner 上偶发假红，并给失败输出补 FAILED_CHECKS 名单便于归因）。

- **真实浏览器闭环回归（第五轮）**：新增 `scripts/test-browser-real.mjs`——真实 Chrome + 本地 HTTP 夹具，走生产链路（不注入假适配器）验证智能定位与回退链、七种断言模式、诊断证据（console/失败请求/pageerror 与 query 脱敏）、Bot 多步运行与总截止时间、MCP 浏览器工具 `session_open → act → history → close`。此前这批能力只对着 fake adapter 验证过。
- **断言错误码在真实链路可达**：会话层原先把任何非 `BrowserError` 压成 `E_BROWSER_ACTION`，README 与错误表承诺的 `E_BROWSER_ASSERTION` 到不了 Agent；现在域内错误码原样透出，且断言失败只回显模式与原因、不回显页面实际值。MCP 侧补 `E_BROWSER_ASSERTION` / `E_BROWSER_TIMEOUT` 的 nextAction。
- **慢盘浏览器启动治理（实测驱动）**：Chrome 的 user-data-dir 改为可搬到本地快盘（`CVS_BROWSER_PROFILE_CACHE`），Profile 身份仍留在项目；Profile 目录解析加 5 秒 TTL 缓存（命中仍做一次 lstat）。实测同机：项目盘冷启动 `launch 14.5s / 首次导航 19.0s` → `1.4s / 0.05s`；单次会话打开的目录解析在慢盘上要 5870ms。
- **路径别名判定修复**：项目目录经 subst 盘符/junction/符号链接访问时（实测 `E:\myzcode\...` 与 `I:\myzcode\...` 指向同一目录），`assertInsideRoot` 与 Bot API 的路径闸门按真实路径判定，项目内的绝对路径不再被误判成 `E_OUTPATH_ESCAPE`；真实路径在根目录外的依旧拒绝。
- **取消反代超时预算**：`DELETE /jobs/<id>` 必须等服务端确认子进程树已死，统一工作台反代改用独立预算（默认 30s，可由 `CVS_API_PROXY_CANCEL_TIMEOUT_MS` 覆盖），不再被普通请求的 8s 预算误杀成 502；新增回归证明两条预算互不干扰。

- **Studio 创作闭环**：多项目会话、自动保存、本地资产上传与许可元数据、BGM/Logo 真实绑定、构建中心与帧级评审入口。
- **评审与证据**：服务端评论锁、项目隔离、证据 missing/corrupt/valid 三态、独立评审服务器与可访问性修复。
- **时间轴编译器**：逐段 `duration`、`flash.durations`、`transitionOut`、变量 xfade offset、相邻转场脏段、纯像素 `renderHash` 与完整 manifest hash 还原；旧 spec 字节语义保持不变。
- **Premium 真实性**：修复 plan 的 `segment.page` 与 `renderArgs --page` 不同步，确保 `profile=premium` 与实际渲染 URL 一致；premium 页 URL 进入缓存身份，旧非 premium 缓存不会混入；premium 卡片、水墨/赛博像素横排文案与文本布局进入真实像素链路。
- **音频与字幕**：27 画风配乐、premium 音频母带、BGM 节拍/ducking；用户 VO 资产直通、多文件混音、词级时间戳、120ms 漂移硬闸、SRT/VTT/ASS/Canvas 同源字幕。
- **长任务取消**：ASR/TTS/FFmpeg mix 支持超时与 SIGINT/SIGTERM，Windows 进程树清理，staging 原子发布，取消不留半成品。
- **MCP 生态**：23 个工具、4 个资源、3 个提示词模板；无状态 Streamable HTTP、loopback 同源校验、非 loopback bearer token、严格 JSON-RPC 信封与请求作用域。
- **Agent 浏览器 / Bot 驾驶舱**：新增命名 Profile、有头/无头会话、登录态保存恢复、脱敏历史时间线、8 种浏览器动作 DSL、dry-run/apply、超时/取消/单步重试、持久 journal、resume/retry/cancel 与同源 HTTP API；MCP 通过 `CVS_ENABLE_BROWSER_TOOLS=1` opt-in 追加 8 个工具，默认保持旧 23 工具契约。
- **浏览器与本地服务安全**：pinned DNS 代理阻断 DNS rebinding，路径/symlink/权限/锁心跳全量防护；统一静态服务、Job API 与 Bot API 增加 Host/Origin 闸；渲染器远程页默认关闭，逐跳校验重定向与子资源，阻止私网/元数据 SSRF。
- **Agent 可靠性第三轮**：智能 role/label/placeholder/testId 等定位与回退链、`assert` 页面自证、`inspect` 有界网络/控制台诊断、全任务截止时间、逐次 attempt journal 与缓存会话 API 统一运行时；断言失败不回显实际值，诊断不采 header/body/cookie。
- **Agent 生产级任务第四轮**：`type.text` 支持 `{env:"CVS_SECRET_NAME"}` 安全凭据引用，值不落盘且可 retry；resume 只拒绝剩余副作用步骤；新增 `select`/`press` 原生下拉与键盘交互。
- **Codex 式主工作台**：`/app/` 改为左侧导航、中央持久舞台、右侧项目检查器、底部创作入口与状态栏；旧概览保留在 `/app/overview/`，Studio 嵌入模式去除重复外壳；修复 Studio 项目载入 controller 自中止与证书复核页对比度。
- **ZCode 4.2.0 插件层**：新增插件清单、marketplace、4 个命令、插件 Skill、31 工具 MCP 配置与 PreToolUse/PostToolUse/Stop Hooks，把 QA/attest 变成可执行交付硬闸。
- **真实回归修复**：Provider 跨源重定向剥离 Bearer/Cookie 并拒绝 307/308 body 重放；ComfyUI 真正映射 prompt/negative/尺寸/seed；Studio 资产保留完整 64 位 SHA-256；MCP `cvs_plan` 改为真正只读的 `--check`。
- **工程门禁**：新增逐段 compiler/manifest、MCP HTTP、评论并发、资产上传、VO/字幕与取消回归；字体子集覆盖全部 UI 文案。

**Rust S1b 落地（2026-12-18）**：`cvs-rs plan` 对 7 个 fixture 的 plan.json 与 Node 逐字节同 sha256（`tools/parity/parity.mjs` 严格 7/7 matched、`cargo test -p cvs-cli --test plan_parity` 绿）；`tools/parity/errors.mjs` 16 个破坏用例退出码/错误码/失败不落盘 16/16 一致；JS 兼容 `jsjson`（`float_roundtrip` + JS Number 格式）、`--concat`/`--print` 对齐；`rust-parity` CI 去 advisory 硬门禁（Linux 实测通过）。
**终版记录（2026-12-17）**：代码终态 `3a21eaa` CI 全绿（compiler `49948393594`、nightly `49948766530` 含 strict 41s 构建与 video-level 确定性、cross-machine/render-smoke/Sync releases 均 success），其后文档/证据收尾提交同 workflow 再验证；门面孤儿单提交与 tag `v4.19.0` 对齐最终 HEAD，Release 正文与证据附件按最终 HEAD 重生成并含 unit 层报告。`test-version-sync` 扩到六方（Cargo workspace + cvs-* crate 版本），`release-evidence.mjs` 支持 test-all 原生报告（knownPassed/unknownPassed 归一）并更新其单测；`docs/RELEASE-v4.19.0.md` 与 `docs/RUST-REWRITE.md` 基线同步终版。

## [v4.18.1] - 2026-11-28 — LUT 资产许可与可追溯导入

- **LUT 库**：Studio 调色台支持导入本机 `.cube` 3D LUT，解析并校验 `LUT_3D_SIZE`、domain、数据条目数与值域。
- **许可元数据**：每个 LUT 记录 `name / author / sourceUrl / license / licenseUrl / allowRedistribution / sha256`；UI 展示作者、来源、许可与再分发状态。
- **分发边界**：导入 LUT 默认仅本机使用；标记“允许再分发”时必须选择明确开放许可，未知或保留所有权利会被拒绝。
- **默认预设库**：内置 12 套滤镜均为 CVS 原创、MIT、允许再分发；不内置莱卡、影石或第三方创作者 LUT。
- **技术实现**：内容寻址存储到 `assets/luts/imported/`，sidecar 保存元数据；滤镜栈保留许可信息但像素哈希只依赖像素相关字段。
- **回归**：新增 `.cube` 解析、元数据规范化、许可校验、LUT 导入/列表/非法文件回归。
- **本版实测**：UNIT **61 套 / 739 断言 / 0 失败**；LUT/滤镜 14/14；Studio UI/API 49/49。

## [v4.18.0] - 2026-11-28 — Studio 全栈创作平台

- **Studio 五面板**：新增 `/app/studio/`，统一素材库、图像实验室、调色台、视频实验室与流程编排；与向导/剧本/画布/版本/评审/帧预览共享同一项目会话。
- **开放素材库**：接入 Openverse、Wikimedia Commons、Picsum 与本地 assets；许可、作者、原图链接随导入资产保留，内容寻址存储。
- **生图 Provider**：Pollinations 无 key 可用；OpenAI-compatible、Replicate、ComfyUI 通过统一适配层接入，支持超时、限流、体积与 SSRF 边界。
- **专业滤镜引擎**：12 套预设 + 可组合 filter stack；Canvas 预览与 FFmpeg graph 同源，空栈严格 no-op，LUT 走 FFmpeg 精确输出。
- **视频资产消费**：`kind:"video"` 不再是死配置；FFmpeg 预提取确定性帧序列，画布按时间索引绘制，可做纹理/叠层并控制 fit/opacity/blend。
- **静帧转视频**：无 key 的 FFmpeg motion provider；可选 Replicate/ComfyUI 视频生成适配。
- **规划工作流**：`cvs flow plan` 从 brief 生成分镜、提示词、素材查询、合法 spec 与 DAG；`cvs flow validate` 检查节点、依赖与环。
- **真实浏览器验收**：Studio console error=0；素材搜索/导入、滤镜写入项目、工作流规划、motion 视频生成均通过；视频纹理+滤镜 1 秒真实渲染通过。
- **独立审查收口**：修复 Provider SSRF（含 IPv4-mapped IPv6/DNS 重解析）、Windows 素材路径、Studio XSS、scaffold/外部根模块加载、滤镜顺序与 LUT、视频缓存完整性、ComfyUI 异步轮询、FFmpeg 阻塞与取消、HTTP 错误语义等问题。
- **本版实测**：UNIT **61 套 / 732 断言 / 0 失败**；完整浏览器套件 **78 套 / 1465 断言 / 0 失败**；UI 46/46；filters 10/10；providers 8/8；video-assets 9/9；workflow 5/5；seam 21/21。

## [v4.17.0] - 2026-11-27 — 质量声明可信 + 网页主流程闭环

- **CLI/QA 假绿修复**：`cvs qa` 默认真正检查 `out/master.mp4 + out/plan.json`；无产物非零退出，只有显式 `--help` 才打印帮助。`--no-qa` 的 `qaPass` 改为 `null` 并记录 `qaStatus:"skipped"`，API 不再固定跳过 QA。
- **strict 审美闸接通**：`build --strict` 真实执行 `taste`；显式 `render.transition:"none"` 视为作者选择，未声明转场仍按默认全切告警。
- **渲染与打包可信度**：render-farm 当前 worker 失败不再被旧 `done` 掩盖；render-batch 拒绝非正整数并发；`ship --force` 仍执行检查并写入 `unvalidated.json`；MCP dry-run 不再改输出目录，超时终止进程树。
- **网页主流程闭环**：新增同源 `/api/project` 统一项目会话；向导、剧本、画布共享 `project.spec.json`；画布 patches 保存后进入真实 `spec.patches` 编译链；评审页直接播放 `out/master.mp4`。
- **向导修复**：快闪段自动生成真实 words/first/keyword；参考图/参考片统一入口 DOM 绑定修复；新增“保存到项目”。
- **浏览器质检**：`test-scale-adapt` 注册进 BROWSER 门禁；qa-text 页面打开失败自动重启浏览器重试；可读性套件 23/23。
- **确定性根治**：impact 缩放/位移相位量化；ink-wash 光晕与日轮预烘焙消除 Skia 历史态漂移；recipes 92/92，视频级 3 连跑 framemd5 全同。
- **CI 与发布**：golden 先比对提交基线、再做同机稳定性；nightly 增加完整 41 秒 strict e2e + attest；视频 determinism 恢复硬门禁；package-lock 版本/Node 要求纳入版本闸。
- **旗舰 demo**：重建为 640×360 / 1230 帧 / AAC 48kHz 双声道 / 1.15MB，attest→verify 四层 `pass`。
- **canonical strict e2e**：41 秒 / 1230 帧 / 19 段，视频 QA 22 PASS、音频 QA 8 PASS、taste 100/100，attest→verify `pass`。
- **文档与实物**：新增 `docs/ROADMAP-v4.17.md`；版本统一 4.17.0；清理工作台旧版本与手工搬文件说明。
- **发布包卫生**：`.zcode-fleet` 代理台账与构建缓存排除出 npm 包；新增包边界回归，421 个分发文件均属产品或验收证据。
- **本版实测**：UNIT **57 套 / 688 断言 / 0 失败**；`test-readability` 23/23；`test-recipes` 92/92；`test-scale-adapt` 191/191；golden 4 specs × 3 stills（共 12 帧）match；视频级 determinism 3 连跑通过。
