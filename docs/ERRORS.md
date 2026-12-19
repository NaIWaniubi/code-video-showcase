# 错误码与退出码

> 由 `node scripts/errors.mjs --write` 从 `schema/errors.json` 生成。
> 修改错误码请改注册表，不要手改本文件。

## 退出码

| 退出码 | 阶段 | 用法 |
|---|---|---|
| 0 | ok | ok |
| 1 | taste | taste gate verdict blocking（cvs taste；G3-9 对齐 0/1/2 承诺。13 仍归 qa 族） |
| 2 | usage | usage / unknown command |
| 10 | spec | spec (spec.json / lint / plan) |
| 11 | render | render (segment render) |
| 12 | concat | concat (ffmpeg concat / encode) |
| 13 | qa | qa (qa-video / qa-audio) |
| 14 | env | env (missing binary / python / audio synthesis) |

脚本可以用退出码做粗分流，用 `--json` / `error.json` 的 `code` 做精确重试。

## 已注册错误码（382）

| 错误码 | 阶段 | 退出码 | 含义 | 唯一动作 |
|---|---|---|---|---|
| `E_COMMAND` | usage | 2 | 未知子命令 | cvs --help |
| `E_DEMO_ONLY` | usage | 2 | --only 里的演示风格名不在导演演示集六件内 | 用 wireframe|skeleton|fractal|firework|terrain|network 之一 |
| `E_PLAN_INCOMPLETE` | usage | 2 | qa-audio 的 --plan 是合法 JSON 但缺 audio.bpm/cues（旧行为直接 KeyError 崩溃，脚本无法路由） | 重新跑 `cvs plan` 生成完整 plan；残缺 plan 下 cue/tempo/HF 门禁无法执行 |
| `E_PLAN_MISSING` | usage | 2 | qa-audio 的 --plan 指向不存在的文件（旧行为静默丢掉 cue/HF 门禁假绿） | 先跑 `cvs plan` 生成 plan.json，或修正 --plan 路径 |
| `E_SET_UNSAFE_PATH` | usage | 2 | G5-5：`cvs again --set` 的路径含危险段（__proto__/constructor/prototype 原型污染）或数组索引超上限 65535（无界内存 DoS） | 只用 spec 声明过的字段路径（meta/look/format/rounds.… 等）；索引给真实段号 |
| `E_UNKNOWN_COMMAND` | usage | 2 | 未知子命令 | 运行 `cvs --help` |
| `E_UNKNOWN_FLAG` | usage | 2 | 未知命令行 flag（拼错的 --strict 等不再被静默忽略） | 按报错里的 did-you-mean 修正；`cvs <cmd> --help` 看全表 |
| `E_UNKNOWN_STYLE` | usage | 2 | demo 命令的风格 id 不在 STYLE_IDS 词表内 | 用 cvs --help 列出的风格 id，或 cvs motion list 看目录 |
| `E_UNKNOWN_SUBCOMMAND` | usage | 2 | 子命令不存在 | 看 --help |
| `E_USAGE` | usage | 2 | 命令行参数错误 | 查看 `cvs <cmd> --help` |
| `E_VOICE_ARG` | usage | 2 | voice 命令缺少必需参数，或 timeout、lines/text、out、root/audio 等参数非法 | 按 cvs voice --help 补齐参数；timeout 必须为正整数毫秒 |
| `E_VOICE_COMMAND` | usage | 2 | voice 子命令不是 synth、import 或 probe | 运行 cvs voice --help 查看可用子命令 |
| `E_VOICE_WORDS_REQUIRED` | usage | 2 | voice import 缺少 --words，或 words 文件不是非空数组 | 先运行 cvs caption 生成词级时间戳，再用 --words 传入非空 JSON 数组 |
| `E_WORKFLOW` | usage | 2 | 工作流命令或规划失败：缺 brief、非法 DAG、环、未知节点类型或生成 spec 不合法 | 运行 cvs flow --help；用 cvs flow validate 定位具体节点/边错误 |
| `E_ACCENT` | spec | 10 | accentOverride 非法 | #rgb/#rrggbb 或 {accent,accentInk,accentSoft} |
| `E_APCA` | spec | 10 | 主题对比度不足 | 换主题或设置 look.accentOverride |
| `E_ARG` | spec | 10 | E_ARG：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_BATCH_READ` | spec | 10 | batch 读/解析 CSV 或模板失败 | 检查 CSV 引号与表头、模板路径；坏行明细见 failures.json |
| `E_BATCH_TEMPLATE` | spec | 10 | batch 模板 spec 未通过 normalizeSpec + validateSpec | 先用 cvs lint / plan 修好模板 spec 再批产 |
| `E_BPM` | spec | 10 | bpm ≤ 0 | 改成 > 0 |
| `E_BRAND_CHECK` | spec | 10 | 品牌检查有 error（禁用词/logo/对比度） | 按提示改文案或 brand kit；brand apply 也会返回 1 |
| `E_BRAND_MISSING` | spec | 10 | meta.brand 为空 | 填品牌名 |
| `E_BRAND_PLACEHOLDER` | spec | 10 | 品牌还是 {{BRAND}} 占位符 | 填 meta.brand 或跑 `cvs brand apply` |
| `E_CARD_GE_ROUND` | spec | 10 | card 时长 ≥ round | card 必须小于 round |
| `E_CONCURRENCY` | spec | 10 | 并发数非法 | 1..16 |
| `E_COPY` | spec | 10 | style.copy 结构错误 | 只写 title/subtitle/caption 字符串 |
| `E_DESCRIPTION` | spec | 10 | description 不是字符串 | 改成字符串 |
| `E_DURATION` | spec | 10 | format.duration 与结构公式不一致 | 删掉 duration 让工具算，或改 structure |
| `E_DURATION_MAX` | spec | 10 | 总帧数超过 18000 | 缩短时长或降低 fps |
| `E_EMIT_SPEC` | spec | 13 | 参考片结构拟合失败，无法 --emit-spec 展开成可编译新片 | 换一个更长的参考片（≥6s）或人工校 structure 后重试 |
| `E_EXCEPTION` | spec | 10 | E_EXCEPTION：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_FILTER` | spec | 10 | look.filters 滤镜栈非法：未知类型、数值越界、缺 LUT 路径或形状错误 | 按 lib/filters 的类型与范围修正；可用 Studio 调色台生成合法滤镜栈 |
| `E_FLASH` | spec | 10 | flash 参数非法 | count ≥ 0 且 each > 0 |
| `E_FLASH_DURATIONS` | spec | 10 | flash.durations 不是数组、数量与 structure.flash.count 不一致，或单项时长非法/不足一帧 | 提供与 flash.count 等长的数组，每项取 (0,600] 秒且至少覆盖一帧 |
| `E_FLASH_MAX` | spec | 10 | flash.count 超过 256 | 减少闪帧 |
| `E_FLASH_WORDS` | spec | 10 | flash.words 非法：不是字符串数组，或某项为空/纯空白（经 query() 会被丢弃 → 页面回落内建「想做」，S9 病根），或码点 >8（超出 big-card 单屏容量），或项数 >MAX_FLASH_COUNT | 每个词 trim 后非空、≤8 码点（[...s].length，不劈代理对）；总数 ≤ structure.flash.count 上限；删掉空串或补上真实快闪文案 |
| `E_FPS` | spec | 10 | fps 非法 | 1..120 的整数 |
| `E_JSON` | spec | 10 | JSON 解析失败 | 检查 JSON 语法或改用 --json 获取机器可读错误 |
| `E_JSON_PARSE` | spec | 10 | spec JSON 语法错误 | 修正 JSON |
| `E_MOOD` | spec | 10 | mood 非法 | electronic|restrained|epic|upbeat|guofeng |
| `E_MOTION` | spec | 10 | motion 档位非法 | calm|standard|dynamic|maximal |
| `E_MOTION_BLUR` | spec | 10 | render.motionBlur 非法值：只认 weak|normal|strong|false（权重表单一真值 templates/plan.mjs BLUR_WEIGHTS） | 写 weak|normal|strong，或删除该字段保持关 |
| `E_NO_AAC` | spec | 10 | E_NO_AAC：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_BASH` | spec | 10 | E_NO_BASH：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_CHROME` | spec | 10 | E_NO_CHROME：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_FONTS` | spec | 10 | E_NO_FONTS：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_FONTS_CSS` | spec | 10 | E_NO_FONTS_CSS：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_LOUDNORM` | spec | 10 | E_NO_LOUDNORM：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_NUMPY` | spec | 10 | E_NO_NUMPY：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_PYTHON` | spec | 10 | E_NO_PYTHON：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_QA_FILTERS` | spec | 10 | E_NO_QA_FILTERS：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_WEBSOCKET` | spec | 10 | E_NO_WEBSOCKET：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_X264` | spec | 10 | E_NO_X264：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NODE` | spec | 10 | E_NODE：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NORMALIZE` | spec | 10 | E_NORMALIZE：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NOT_DIR` | spec | 10 | E_NOT_DIR：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NOT_FILE` | spec | 10 | E_NOT_FILE：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NOT_FOUND` | spec | 10 | E_NOT_FOUND：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_OTIO_FORMAT` | spec | 10 | OTIO 结构缺失或不合法（tracks/clips/source_range/轮次/时长/帧率/>24 轮/patch 自检） | 用标准 OTIO 工具或 cvs edit --otio 重新导出 |
| `E_OTIO_READ` | spec | 10 | OTIO 文件读不到或不是合法 JSON | 检查路径/JSON 语法或重新 cvs edit --otio 导出 |
| `E_OUTDIR` | spec | 10 | render.outDir 越出项目根 | 改为不带 .. 的相对路径 |
| `E_PAGE_ABS` | spec | 10 | 页面用了绝对路径 | 改成相对项目根的路径 |
| `E_PAGE_EXT` | spec | 10 | 页面不是 .html/.htm 文件，渲染器无法打开 | page 必须指向 HTML 文档；模板/依赖文件不要填进 page |
| `E_PAGE_MISSING` | spec | 10 | 页面文件不存在 | 检查 --root 与 page 路径；报错回显解析用的 root 绝对路径 |
| `E_PAGE_REMOTE` | spec | 10 | 远程页面被禁止（SSRF） | 改用本地页面；只有 CLI 显式放行才允许远程 |
| `E_PAGE_TRAVERSAL` | spec | 10 | 页面路径含 .. 段，越出项目根（文件存在性 oracle / 越界读） | 改成不含 .. 的项目根内相对路径 |
| `E_PREMIUM_CONFIG` | spec | 10 | Premium 配置非法：pm 不是 JSON 对象，或字段、关键帧、缓动、弹簧、轨道及后处理参数校验失败 | 按 issues[].path 修正 params.premium；运行时同时检查 page URL 的 pm 是否为合法 JSON 对象 |
| `E_PREMIUM_PAGE` | spec | 10 | premium profile 选中了未接入共享 Premium hook 的页面 | 为该页面接入共享 premium hook，或把 render.profile 改为 legacy |
| `E_PRESET` | spec | 10 | render.preset 非法 | bilibili|douyin|youtube|wechat|weixin|xiaohongshu|master|square |
| `E_PROFILE` | spec | 10 | render.profile 不是受支持的 legacy 或 premium | 将 render.profile 设为 legacy 或 premium |
| `E_READ` | spec | 10 | spec 文件读不到 | 检查 --spec 路径 |
| `E_REF_PATCH` | spec | 10 | 参考片反推 patch 不可读、缺 specPatch 或结构冲突 | 用 `cvs ref video <片> --apply <spec>` 生成合规补丁；结构不一致会被 E_DURATION 如实拦下 |
| `E_RENDERER` | spec | 10 | E_RENDERER：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ROUND_COUNT` | spec | 10 | E_ROUND_COUNT：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ROUND_ID` | spec | 10 | round.id 非法/重复 | 只用字母数字-_，≤64 字符 |
| `E_ROUND_NAME` | spec | 10 | E_ROUND_NAME：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ROUND_TOTAL` | spec | 10 | E_ROUND_TOTAL：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ROUNDS` | spec | 10 | rounds[] 为空 | 至少写一轮 |
| `E_ROUNDS_MAX` | spec | 10 | rounds 超过 24 | 拆成两条片 |
| `E_SEGMENT_DURATION` | spec | 10 | 单段 duration 不是有限 (0,600] 秒，或按当前 fps 量化后不足一帧 | 把 duration 调整到 (0,600] 秒且至少 1/fps 秒 |
| `E_SEGMENT_PATCH` | spec | 10 | 帧工作台导出的段表 patch 不可读、格式不对或索引越界 | 确认 patch 是 cvs.segment-patch/v1 结构（patch 数组带合法 index），重新导出 |
| `E_SHOT` | spec | 10 | E_SHOT：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_SIZE` | spec | 10 | 宽高非法 | 使用偶数正数 |
| `E_SPEC` | spec | 10 | spec 结构不合法 | 按 issues[] 修正 |
| `E_SPEED` | spec | 10 | speed ≤ 0 | 改成 > 0 |
| `E_STRUCTURE` | spec | 10 | structure 字段 ≤ 0 | 所有时长必须 > 0 |
| `E_STRUCTURE_MAX` | spec | 10 | 单段超过 600s | 缩短该段 |
| `E_STYLE_PAGE` | spec | 10 | style 缺 page/recipe | 补 style.page 或 style.recipe |
| `E_THEME` | spec | 10 | 缺 look.theme | 填主题 id |
| `E_THEME_APPLY` | spec | 10 | theme patch 应用产生 override warning 或引入 validateSpec error | 先修 spec 自身 normalizeSpec/validateSpec 错误 |
| `E_THEME_READ` | spec | 10 | theme import 读/解析 tokens 或 --spec 文件失败 | 确认 tokens.json 与 --spec 路径存在且是合法 JSON |
| `E_THEME_TOKEN` | spec | 10 | tokens 无识别 accent 或 accent 不是 #rgb/#rrggbb | 提供 DTCG color.accent.$value 或平铺 {"accent":"#hex"} |
| `E_THEME_UNKNOWN` | spec | 10 | 主题 id 不存在 | 从报错列出的主题 id 中选（当前 17 个） |
| `E_TITLE_MISSING` | spec | 10 | 片名为空/untitled | 填 meta.title |
| `E_TRANSITION` | spec | 10 | render.transition / --transition 名字非法 | 见 templates/transitions.mjs TRANSITIONS（fade/dissolve/wipeleft/slideleft/circleopen/zoomin…），或 none 关闭 |
| `E_TRANSITION_DURATION` | spec | 10 | 转场时长非法 | render.transitionDuration / --transition-duration 取 (0,2] 秒 |
| `E_TRANSITION_OUT` | spec | 10 | 段落 transitionOut 形状/字段非法，或 ending 段不允许配置 outgoing 转场 | 使用仅含 name/duration 的对象；ending 删除 transitionOut，其余段使用已注册转场与 (0,2] 秒时长 |
| `E_UNKNOWN_FIELD` | spec | 10 | style/copy 出现未知字段 | 删除拼错的字段；自定义参数放 style.params |
| `E_UNSUPPORTED` | spec | 10 | E_UNSUPPORTED：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_VALIDATOR` | spec | 10 | E_VALIDATOR：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_VERSION` | spec | 10 | specVersion 不受支持 | 使用 specVersion=1，或先迁移 timeline v1 |
| `E_VIDEO_ASSET` | spec | 10 | style.video.assetId 不存在，或引用的资产不是 kind=video | 先把视频加入 assets 并设 kind=video，再让 style.video.assetId 指向该 id |
| `E_VIDEO_CONFIG` | spec | 10 | style.video 配置非法：缺 assetId、start/speed/opacity 越界或 fit/blend 未知 | 按 schema 修正 video 配置；opacity 取 0..1，fit=cover|contain|stretch |
| `E_VO_CONFLICT` | spec | 10 | cvs caption --into：spec.audio.vo 已有内容，拒绝静默覆盖 | 确认替换旁白行请加 --replace-vo（旧行会随 .bak 保留） |
| `E_VO_ENTRY` | spec | 10 | audio.vo[i] 条目不合法（缺 text / start 为负 / duration 非正） | 按报错 path 修对应字段；duration 省略则按字数估速 |
| `E_VO_TYPE` | spec | 10 | spec.audio.vo 不是 {text,start,duration} 条目数组 | 改成数组；每条含非空 text（start/duration 可缺省） |
| `E_VO_WORDS` | spec | 10 | audio.vo[].words 形状不合法：每个词须 {w:string, t0<=t1 finite} | 用 cvs caption 产词级时间戳，或按秒（三位小数）手工对齐 |
| `W_COPY_CAPTION_UNCONSUMED` | spec | 0 | style.copy.caption 有内容但全仓无页面消费 ?caption=（死文案，历史上静默丢值）；plan 已停发该参数 | 改用 style.copy.subtitle（各 recipe 页已接通 ?sub=）或 opening.capsule；确要保留 caption 字段则忽略此警告 |
| `W_FLASH_DEAD` | spec | 0 | structure.flash.count=0 但提供了 flash.words：没有任何快闪段消费这些词（死配置） | 把 count 提到 ≥1，或删除 flash.words |
| `W_FLASH_WORDS_REUSE` | spec | 0 | flash.words 数量 < structure.flash.count：取词会从头循环复用（w[i % len]），同一片子里有重复快闪词 | 补齐到 count 个不重复词，或把 count 降到 words 数量（确认是刻意的可忽略） |
| `W_FLASH_WORDS_UNUSED` | spec | 0 | flash.words 数量 > structure.flash.count：多出的词没有对应段，被静默截断 | 提高 count 或删除多余 words（确认是刻意的可忽略） |
| `W_SEAM_DIRECTION` | spec | 0 | G10/S3-3 seam gate：plan 生成时发现相邻段的入场运动向量不一致——一侧是 whip（dynamic，从侧向甩入，有横向位移）一侧是无方向入场（slam/fade/glitch）。默认只 WARN 不拦（`cvs plan` 的 [warn] 行）；`cvs plan --strict` 升级为拦截 exit 10 | 统一全片 look.motion，或给接缝两侧段写相同的 style.motion 覆盖；刻意保留方向反差（甩入接砸入做重音）就去掉 --strict 接受它 |
| `E_ASR_ENV` | render | 14 | 词级 ASR 环境缺失：python 无 faster-whisper 或模型不可得（在线首拉失败/离线无 HF_HOME 缓存） | pip install faster-whisper；离线机预置 huggingface 缓存（Systran/faster-whisper-large-v3）后用 --model 指本地目录 |
| `E_ASR_MEDIA` | render | 2 | ASR Python 适配器收到的媒体路径不存在或不是文件 | 传入存在的音频/视频文件路径，并确认运行用户有读取权限 |
| `E_ASR_RUN` | render | 13 | 词级 ASR 运行失败（设备/解码/超时） | 看 stderr python 侧原因；CPU 慢可 --device cpu 显式避免探测超时 |
| `E_BLUR` | render | 11 | cvs build --motion-blur：tmix 后置 pass 失败（ffmpeg 非零 / 权重串非法 / 权重数不足 2） | 确认 ffmpeg 带 tmix（7.x 自带）；spec 里只填三档名 |
| `E_EASE` | render | 11 | Premium 缓动 bezier 参数非法：数组/对象形状错误、控制点非有限数或 x1/x2 越出 [0,1] | 使用合法缓动名，或提供 2/4 个有限数的 bezier 数组、含有限 x1/y1/x2/y2 的对象 |
| `E_PLAN_MANIFEST_MISMATCH` | render | 11 | render-manifest.json 与本次 plan 的段哈希不同源（多个构建共用同一 outDir 时互相覆写 plan.json） | 为每个 spec/构建使用独立的 render.outDir；或用 --no-resume 重渲该目录 |
| `E_PLAN_STALE` | render | 10 | plan 生成后页面/字体字节已变化；继续渲染会把新像素写进旧段哈希，污染缓存与证书 | 重新运行 cvs plan/build 生成新 plan；不要手工复用旧 plan.json |
| `E_POST_PARAM` | render | 11 | Premium 后处理参数越界：尺寸、bloom/chromatic/vignette/grain、grainTile、seed 或 radius 非法 | 按 effects.mjs 的边界修正 post 参数：W/H 2–8192、bloom/vignette/grain 0–1、chromatic 0–64、grainTile 64–4096、radius 1–64 |
| `E_PREMIUM_HOOK` | render | 11 | Premium 页面安装 hook 前未暴露 window.renderFrame/canvas，或 canvas 没有 2D context | 在调用 installPremiumHook() 前初始化 renderFrame 与可用的 2D canvas |
| `E_RENDER` | render | 11 | 段渲染失败 | 看 failedSegments + render-manifest.json，修该段后重跑 |
| `E_RENDER_SSRF` | render | 2 | 渲染页面尝试导航或加载到私网、回环、链路本地地址，或使用了不安全的 URL 协议，请求被阻止 | 仅渲染本地页面或显式允许的可信公网页面；检查重定向目标与页面子资源 |
| `E_CONCAT` | concat | 12 | 拼接/转码失败 | 看 segments.txt 与 ffmpeg 输出 |
| `E_ASR_BACKUP` | qa | 2 | cvs caption --apply 写回 spec 前找不到空闲备份名，.bak.1 至 .bak.999 均已存在 | 清理或重命名旧备份，释放一个备份槽位后重试 |
| `E_ASR_CANCELLED` | qa | 130 | 词级 ASR 被信号取消；SIGINT 退出 130，SIGTERM 退出 143 | 确认取消是预期行为后重新运行 cvs caption；需要更长执行时间时避免外部超时杀进程 |
| `E_ASR_PARSE` | qa | 2 | captions JSON 不可读/缺 segments[]（--apply 注入侧同样触发） | caption JSON 必须由 cvs caption 产出；手改保持 {segments:[{start,end,text,words[]}]} 结构 |
| `E_ASR_TIMEOUT` | qa | 124 | 词级 ASR 超过 --timeout/--timeout-ms 墙钟预算，子进程被终止 | 增大 --timeout/--timeout-ms，或缩短媒体、改用更小模型/CPU 设备后重试 |
| `E_BURN_SUBTITLES` | qa | 13 | 字幕烧录失败 | 检查 ffmpeg 是否带 libass/subtitles 滤镜 |
| `E_CAPTION_MEDIA` | qa | 2 | cvs caption：输入媒体文件不存在 | 传音频/视频路径（mp3/wav/m4a/mp4 均可，whisper 自己抽轨） |
| `E_CAPTION_STYLE` | qa | 2 | cvs caption --from-vo 的 --style 文件不可读或不是合法 JSON | 修正样式文件路径与 JSON 语法后重试 |
| `E_CAPTION_VO` | qa | 12 | cvs caption --from-vo 的 spec 没有非空 audio.vo 文稿，拒绝把 plan 文案当旁白 | 先在 spec.audio.vo 写入真实文稿，或使用媒体 ASR 路径生成字幕 |
| `E_COVER` | qa | 13 | 封面渲染失败 | 看 image 日志；用 --no-cover 或修 card 页 |
| `E_DELIVER` | qa | 13 | delivery.json 生成失败 | 检查 outDir 写权限与 master.mp4 |
| `E_ENV_MISMATCH` | qa | 13 | 渲染环境（Chrome/字体）与 committed golden 不一致 | 用 --selfcheck 在本机重建基线，或换同一镜像 |
| `E_NO_MASTER` | qa | 13 | 快照要求 master.mp4 存在 | 先跑 cvs build |
| `E_NO_OUTPUT` | qa | 13 | deliver 找不到成片 | 先 `cvs build` |
| `E_QA_AUDIO` | qa | 13 | 音频质检失败 | 看 out/qa/qa-audio.json 的 cue alignment |
| `E_QA_METRICS` | qa | 14 | cvs qa-metrics 输入/ffmpeg 不可用，无法采样灰度帧 | 检查视频路径与 ffmpeg/FFMPEG_EXE |
| `E_QA_METRICS_FFMPEG` | qa | 14 | ffmpeg 采样失败（视频损坏或缩放滤镜不可用） | 先用 ffprobe 验证视频可解码，再重试 |
| `E_QA_VIDEO` | qa | 13 | 视频质检失败 | 看 out/qa/qa-video.json 的 FAIL 项 |
| `E_ROLLBACK_HASH` | qa | 13 | 回滚后 master 哈希与记录不一致 | 检查磁盘写入；不要手工改 versions/ |
| `E_SCORE` | qa | 13 | cvs score：评分报告写出失败（磁盘/权限/路径）。plan 缺失不再触发本码——相应维度标 skipped 照常出分 | 换 --out 目录或检查磁盘；其余维度证据看 stderr 各行 |
| `E_SNAPSHOT_TAMPERED` | qa | 13 | 快照文件与记录的 sha256 不符，拒绝回滚 | cvs verify <v> 定位文件；从备份恢复 |
| `E_SUBTITLES_MISSING` | qa | 13 | 要烧字幕但 master.srt 不存在 | 去掉 --no-deliver，或去掉 --burn-subtitles |
| `E_TASTE_ASSERT` | qa | 2 | cvs taste：规则目录某条缺 assert 或 assert 非法（缺失/类型错/regex 不可编译/id 重复/severity 非法）。判决阈值唯一真值破损时启动即错，绝不静默回退硬编码（G3-6） | 补全该条 assert 的必需字段后重跑；各条目形状见 schema/taste-rules.json 与 scripts/taste.mjs ASSERT_OK |
| `E_TASTE_FAIL` | qa | 1 | cvs taste 审美闸判决阻断（G3-9 退出码 0/1/2：1=error/broken/expired-waiver/strict-warning 任一存在）。逐条判决见 out/qa/taste.json（evidence 带实测值）；帧级规则 input=frames 显式 skip 并计数，不参与判决 | 按 findings 修 spec/主题 token；确属误判走 .cvs/waivers.json 豁免（rule+reason+date，date=有效期止），**绝不为过闸改规则阈值**（阈值唯一真值在 schema/taste-rules.json 的 assert） |
| `E_TASTE_READ` | qa | 2 | cvs taste：spec.json 或规则目录不可读/非法 JSON | 确认路径存在且为 JSON；规则目录缺省 schema/taste-rules.json（--rules 可指） |
| `E_TASTE_WAIVER` | qa | 2 | cvs taste：.cvs/waivers.json 结构非法（既不是数组也不是 {waivers:[...]}，或条目不是对象） | 按 {waivers:[{rule,reason,date}]} 形状修文件 |
| `E_TASTE_WAIVER_DATE` | qa | 2 | cvs taste：豁免条目 date 不是 YYYY-MM-DD（无法判过期即启动错，不许拿『永不过期』兜底） | 改成 YYYY-MM-DD；该值是豁免有效期止 |
| `E_TASTE_WAIVER_EXPIRED` | qa | 1 | cvs taste：豁免已过有效期（date < 今天；时钟可 --today 注入）——该条 fail 不再被豁免并计入 blocking（G3-7） | 重新评审：修 spec、续期（换新 date 并留新 reason）或删条目 |
| `E_TASTE_WAIVER_REASON` | qa | 2 | cvs taste：豁免条目缺 reason 或 reason 为空白——豁免是留痕承诺不是过闸开关（G3-7） | 写明为什么这条审美判定对本片不适用 |
| `E_TASTE_WAIVER_RULE` | qa | 2 | cvs taste：豁免条目的 rule 不在规则目录（拼错或已删除的规则不许静默放行，G3-7） | 对照 schema/taste-rules.json 修 rule id，或删掉该豁免 |
| `E_TASTE_WAIVER_UNUSED` | qa | 1 | cvs taste：--report-unused-waivers 下存在从未命中的豁免——失效豁免留在仓库里是债务（G3-7） | 删掉不再触发的豁免条目，或去掉该旗标退回只列示 |
| `E_TASTE_WRITE` | qa | 0 | cvs taste：--sarif 报告写盘失败（warn 级，不掩判决） | 检查 --out 目录权限 |
| `E_TEXTS_BAND_INVASION` | qa | 1 | G7：交付含烧字幕/侧挂 SRT 时正文文本越入 safe() 字幕带（tokens.mjs subtitle 区） | 上移正文或改排版；字幕带语义见 references/skill-qa.md |
| `E_TEXTS_COPY_NOT_RENDERED` | qa | 1 | G7 像素文本闸：plan/spec 声明的 copy/title/sub 在抽样帧的 __textsAt 输出里找不到——「QA 全绿但画面是内建标题」类（v2.9.0/v4.10.1 病根）的像素级抗体 | 检查该页是否消费对应 URL 参数（?title/?sub/?first）；改页后用 cvs qa 复跑 |
| `E_TEXTS_OVERLAP` | qa | 1 | G7：同一帧两条正文级文本包围盒硬重叠（相交面积 >30% 小盒且 >400px²）——可读性破坏 | 调整文案长度/布局/出现时间；layout 冲突见 assets/catalog.html 代表帧定位 |
| `E_TEXTS_PLACEHOLDER` | qa | 1 | G7：抽样帧出现了内建占位/兜底文案（表见 scripts/qa-text.mjs PLACEHOLDER 名单），说明页面在某参数路径下回落到开发者文案 | 给页面对应参数补消费（params.get 优先、内建压轴），或修正 plan 下发 |
| `E_VERSION_UNKNOWN` | qa | 13 | 指定的版本快照不存在 | cvs history 查看可用版本 |
| `E_VOICE_QA_THRESHOLD` | qa | 2 | voice/caption QA 的 thresholdMs 不是有限 (0,120] 数值 | 将 --threshold-ms 设为大于 0 且不超过 120 的有限数 |
| `W_TEXTS_COVERAGE_UNVERIFIED` | qa | 0 | 部分段 0 采样（页面导航超时等），相关文案的「是否上屏」无法判定；缺样本不等于未上屏 | 重跑该段或降低并发；--strict 下该 WARN 会拦 |
| `W_TEXTS_DWELL` | qa | 0 | G7：文本停留 <max(1.8s, 语速+0.6s)。默认 WARN（存量 0.8s opening 类会全片红，不宜 error）；--strict 拦 | 加长段时长或拆短文案；flash/≤8码点短词已豁免 |
| `W_TEXTS_GATE_SKIPPED` | qa | 0 | G7：qa-text 因无浏览器/降级链失败被跳过（exit 3 转译）——WARN 明示，绝不装绿 | 补 CHROME_EXE 后复跑 qa |
| `W_TEXTS_NO_CONTRACT` | qa | 0 | G7：段页未暴露 window.__textsAt 契约——像素文本闸对该页盲（31 页续账中的未接页） | 页面 import common.js 管线即自动获得；自定义页按 references/skill-canvas-contract.md 接 __textsAt |
| `E_AUDIO_DUCK_EXPLICIT` | env | 14 | 同时指定 --audio、audio.vo 与 audio.duck，外部音轨无法保证合成器拥有的 VO 闪避包络 | 省略 --audio 使用合成音轨，或先对外部混音完成闪避再传入 |
| `E_AUDIO_MASTER` | env | 14 | 统一音频母带处理失败，或 master.wav/master.json 未按预期生成 | 查看 out/audio/master.json 与 ffmpeg 输出，检查 loudnorm 可用性和 audio.master 配置 |
| `E_AUDIO_MASTER_REQUIRED` | env | 14 | spec 配置了 audio.master，但当前没有可母带处理的音轨 | 移除 --no-audio 以提供音轨，或删除 audio.master 配置 |
| `E_AUDIO_NOT_FOUND` | env | 14 | --audio 文件不存在 | 检查路径 |
| `E_AUDIO_REQUIRED` | env | 14 | 没有音轨且未显式豁免 | 装 Python numpy/scipy 自动合成，或传 --audio，或 --no-audio |
| `E_DEMO_FAILED` | env | 14 | 演示片编译链失败（compile 返回非 0） | 看下方 compile 的 [error] 明细；python/ffmpeg 缺失会先报环境码 |
| `E_ENV` | env | 14 | 运行环境预检失败：输出卷剩余空间或可用内存低于保守阈值，或 CVS_PREFLIGHT_* 配置非法 | 运行 `cvs gc --dry-run` 查看可回收空间；关闭 Chrome/FFmpeg 等占用进程、降低 --concurrency，或按 docs/OPERATIONS.md 调整阈值后重试 |
| `E_JOB` | env | 14 | job 失败但没有 error.json（旧 job 或非编译失败） | 看 build.log 与 job.error |
| `E_NO_FONT_LOCK` | env | 14 | 缺少 shared/fonts.lock.json 或与磁盘不一致 | node scripts/bundle-fonts.mjs --lock-only |
| `E_SPAWN` | env | 127 | 子进程启动失败 | 检查脚本路径与权限 |
| `E_VO_FAILED` | env | 14 | 旁白合成失败（synth_voice 退出非 0 或产物缺失） | 检查 spec.audio.vo 文案与行 JSON；或删除该字段退回纯音乐 |
| `E_VOICE_BACKEND` | env | 2 | voice backend 不受支持、未配置可用 executable/model，或没有对应外部适配器 | 选择 auto|synth|piper|kokoro|sherpa，并为神经后端配置本地可执行文件与模型 |
| `E_VOICE_CANCELLED` | env | 130 | voice 合成或混音被信号取消；SIGINT 退出 130，SIGTERM 退出 143 | 确认取消是预期行为后重新运行；异步路径不会发布半成品 WAV/timing/manifest |
| `E_VOICE_MEDIA` | env | 2 | voice import 的音频路径不存在或不是文件 | 传入存在的音频文件路径，并确认运行用户有读取权限 |
| `E_VOICE_MODEL` | env | 2 | 所选神经 voice 后端缺少 --model 或对应 CVS_*_MODEL 配置 | 配置本地模型路径，或改用 auto/synth 后端 |
| `E_VOICE_RUN` | env | 2 | voice 合成、外部后端或 ffmpeg 混音失败，或未产生预期 WAV/timing 文件 | 查看 stderr 的后端退出码，检查 Python/ffmpeg、模型与输出目录权限 |
| `E_VOICE_TIMEOUT` | env | 124 | voice 合成或混音超过 --timeout/--timeout-ms 墙钟预算 | 增大超时时间，或减少文本/改用更快的本地后端后重试 |
| `E_VOICE_WAV` | env | 2 | VO WAV 不是合法 RIFF/WAVE，或 fmt/data 块、字节率与 blockAlign 不一致 | 重新导出完整 PCM/float WAV，修复容器头与音频帧数据 |
| `E_ASSET_COLLISION` | api | 409 | 内容寻址资产路径已存在，但现有文件大小或 SHA-256 与上传内容不一致 | 停止复用该损坏路径，检查并清理冲突资产后重新导入 |
| `E_ASSET_EMPTY` | api | 400 | 上传的资产文件字节数为 0 | 重新选择有实际内容的素材文件后再上传 |
| `E_ASSET_KIND` | api | 400 | 资产 kind 不是 image、video、audio 或 logo | 从 image|video|audio|logo 中选择与素材一致的 kind |
| `E_ASSET_LICENSE` | api | 400 | CC BY 资产缺少 creator/sourceUrl，或 sourceUrl 不是合法 http(s) URL | 补充作者与完整 http(s) 来源链接，或选择不要求 CC BY 归属的许可 |
| `E_ASSET_SIGNATURE` | api | 400 | 上传文件的内容签名与扩展名所声明的容器格式不匹配 | 重新导出真正的目标格式文件，不要仅修改扩展名 |
| `E_ASSET_SIZE` | api | 400 | 本地导入素材为空或超过 64MiB 上限 | 裁剪/压缩素材后再导入 |
| `E_ASSET_TYPE` | api | 400 | 上传文件的扩展名不在所选资产 kind 的接受清单内 | 按 kind 支持的类型重新导出素材，或选择正确的 kind |
| `E_ASSET_WRITE` | api | 500 | 上传资产写入临时文件时底层写入失败 | 检查磁盘剩余空间、目录权限与文件系统错误后重试 |
| `E_AUTH` | api | 401 | 缺 Bearer token | 带 Authorization: Bearer <token> |
| `E_BODY_TOO_LARGE` | api | 400 | E_BODY_TOO_LARGE：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_CANCEL_TIMEOUT` | api | 500 | 取消构建后等待子进程树退出的时间耗尽，进程仍可能存活 | 检查任务进程树是否已退出，清理残留进程后重新查询或取消任务 |
| `E_COMMENT_ID` | api | 400 | 删除评审评论时 URL 中的 comment id 不合法 | 使用 1–128 位字母、数字或连字符的评论 id |
| `E_COMMENT_IMPORT` | api | 400 | 旧评论导入请求不是 1–1000 行合法评论，或存在重复 id/非法字段 | 按 cvs.review/v1 评论行结构提供 1–1000 条不重复且字段合法的评论 |
| `E_COMMENT_TEXT` | api | 400 | 评论正文不是 1–2000 个非空白字符 | 将评论裁剪到 1–2000 个字符后重新提交 |
| `E_COMMENT_TIME` | api | 400 | 评论时间 t 不是有限非负数 | 传入大于等于 0 的有限秒数 |
| `E_CONTENT_TYPE` | api | 415 | POST 不是 application/json | 设置 Content-Type: application/json |
| `E_EVIDENCE_READ` | api | 500 | 任务证据文件不可读，或内容不是合法 JSON 对象 | 检查证据文件权限与 JSON 内容，损坏时从可信备份恢复 |
| `E_HOST` | api | 403 | Host 不是回环 | 用 127.0.0.1/localhost 访问 |
| `E_HTTP` | api | 400 | E_HTTP：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_INTERNAL` | api | 400 | E_INTERNAL：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_JOB_ACTIVE` | api | 409 | 请求重试的任务仍处于 queued 或 running 状态 | 等待当前任务结束后再重试，不要重复启动活跃任务 |
| `E_JOB_DUPLICATE` | api | 409 | 同一项目内 job id 已存在，或磁盘加载时发现重复 job key | 使用新的 job id，或检查并清理重复的任务目录/记录 |
| `E_JOB_ID` | api | 400 | job id 非法 | 使用服务返回的 id |
| `E_JOB_METADATA` | api | 500 | job.json 中的 projectId 与任务目录所属项目不一致 | 恢复正确的 projectId，或把任务目录移回其所属项目目录 |
| `E_JOB_READ` | api | 500 | 服务启动加载持久化任务时发生未分类读取错误 | 查看 /jobs/health 的 loadErrors，检查对应 job.json 与目录权限 |
| `E_LUT_DATA` | api | 400 | LUT 数据行、数量、值域或 domain 不合法 | 重新导出完整 .cube；数据条目数必须等于 LUT_3D_SIZE 的立方 |
| `E_LUT_INVALID` | api | 400 | LUT 文件为空、不是受支持的 .cube 3D LUT，或格式非法 | 导出一个 LUT_3D_SIZE 的 .cube 文件后重试 |
| `E_LUT_LICENSE` | api | 400 | LUT 标记为可再分发，但许可仍为未知或保留所有权利 | 选择明确允许再分发的许可，或取消“允许再分发”仅本机使用 |
| `E_LUT_METADATA` | api | 400 | LUT 元数据非法：来源或许可链接不是 http(s) URL | 填写完整的 http(s) 来源/许可链接，或留空 |
| `E_LUT_SIZE` | api | 400 | LUT 文件超过 2 MiB，或 LUT_3D_SIZE 超出 2..128 | 压缩或转换 LUT；保持 3D LUT 尺寸在支持范围内 |
| `E_METHOD` | api | 405 | HTTP 方法不允许 | 查 server/api.mjs 路由表 |
| `E_ORIGIN` | api | 403 | 跨源写请求被拒 | 用同源页面，或启动时 --cors <origin> |
| `E_PROVIDER` | api | 502 | Studio Provider 调用失败：网络、超时、非 JSON、响应体积超限或未分类上游错误 | 查看 /api/studio 响应与 Provider 配置；网络类问题重试，体积/格式问题换素材或 Provider |
| `E_PROVIDER_KEY` | api | 400 | 生成式 Provider 缺少 API key、模型名或本地 workflow 配置 | 配置 CVS_OPENAI_API_KEY、CVS_REPLICATE_API_TOKEN 或 CVS_COMFYUI_WORKFLOW；无 key 可用 pollinations/motion |
| `E_PROVIDER_PROMPT` | api | 400 | 生图/生视频请求缺少非空 prompt | 在 Studio 填写 Prompt 后重试 |
| `E_PROVIDER_REDIRECT` | api | 502 | Provider 重定向次数超过上限，或跨源 307/308 尝试重放敏感请求体，请求被中止 | 检查 Provider 地址是否配置错误、陷入重定向循环或跨源重定向；跨源请求应直接配置最终 endpoint |
| `E_PROVIDER_UNKNOWN` | api | 400 | 请求了未注册的 Provider id | 从 /api/studio/providers 选择可用 Provider |
| `E_PROVIDER_WORKFLOW_INPUT` | api | 400 | ComfyUI workflow 中找不到可映射的 prompt/negative/尺寸/seed 输入节点，无法把用户参数写入 workflow | 使用包含 CLIPTextEncode、KSampler、EmptyLatentImage 的标准 workflow，或显式关闭该 Provider 的 prompt 参数 |
| `E_QUEUE_FULL` | api | 429 | 队列已满（32） | 稍后重试或提高并发 |
| `E_REVIEW_EXISTS` | api | 409 | 任务已有服务端 review.json，旧评论导入被拒绝以避免静默合并 | 保留现有评审，或先导出备份再人工合并旧评论 |
| `E_REVIEW_LOCK` | api | 503 | 评审锁获取失败（立即错误 500）或等待 5 秒仍超时（503），当前评审写操作未执行 | 等待锁释放后重试；若立即失败，检查 review.lock 权限与文件系统状态 |
| `E_REVIEW_LOCK_STALE` | api | 503 | review.lock 超过 30 秒未更新，被判定为陈旧锁 | 确认没有评审写进程后删除 review.lock，再重试操作 |
| `E_REVIEW_READ` | api | 500 | review.json 不可读、JSON 非法、schema/job 不匹配或评论 id 重复 | 修复评论文件为 cvs.review/v1 且 job 匹配、id 唯一的合法 JSON |
| `E_REVIEW_WRITE` | api | 500 | 评审评论原子写入失败 | 检查任务目录写权限、磁盘空间与文件系统错误后重试 |
| `E_URL` | api | 400 | URL 非法 | 检查路径编码 |
| `E_ACTIVE_PROJECT` | ui | 500 | .cvs/active-project.json 不可读、缺非空 id，或指向的项目目录不存在 | 修复 active-project.json 的 JSON 与 id，或重新选择/创建项目后写入活动项目记录 |
| `E_AGENT_DISABLED` | agent | 14 | Studio AI 助手未配置（无 CVS_LLM_BASE_URL / CVS_LLM_MODEL，非 ollama 缺 key）；默认关闭，零外连 | 设置 CVS_LLM_BASE_URL + CVS_LLM_MODEL（+CVS_LLM_API_KEY）后重启 cvs ui |
| `E_AGENT_INPUT` | agent | 2 | AI 助手请求输入非法：message 为空或超过 4000 字符，或没有可用 spec | 写清一句修改需求并确保项目已载入 |
| `E_AGENT_NETWORK` | agent | 14 | LLM 请求网络失败（DNS/连接被拒/传输错误） | 检查 CVS_LLM_BASE_URL 与网络连通性 |
| `E_AGENT_OP` | agent | 10 | 模型给出的 spec op 不合法：根字段不在白名单、路径越界/含 proto、op 非 set|merge|delete 或 op 数量超限 | 把需求说得更具体；只允许 meta/format/look/structure/rounds/opening/moreCard/flash/ending/render/audio |
| `E_AGENT_PARSE` | agent | 10 | 模型响应不是合法 JSON 对象或缺少 message content | 重试；换用支持 JSON 输出的模型 |
| `E_AGENT_TIMEOUT` | agent | 14 | LLM 请求超时（CVS_LLM_TIMEOUT_MS，默认 45s） | 检查网络/网关或调大 CVS_LLM_TIMEOUT_MS |
| `E_AGENT_UPSTREAM` | agent | 14 | LLM Provider 返回非 2xx | 看错误详情：检查 key/模型名/配额后重试 |
| `E_AGENT_VALIDATE` | agent | 10 | 应用 ops 后的候选 spec 未通过 normalizeSpec/validateSpec | 查看 issues 里的 code/path，调整需求重试；不应用未通过校验的候选 |
| `E_API_UNREACHABLE` | preview | 502 | 评审页 /jobs 反代到编译 API 失败（不可达或 8s 超时） | 确认 `cvs api` 已启动；目标地址可经 REVIEW_API/--api-target 覆盖 |
| `E_ASR_BAD_JSON` | ingest | 15 | E_ASR_BAD_JSON：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ASR_FAILED` | ingest | 15 | E_ASR_FAILED：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ASR_NO_OUTPUT` | ingest | 15 | E_ASR_NO_OUTPUT：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ASSET` | asset | 10 | E_ASSET：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ASSET_ENTRY` | asset | 10 | E_ASSET_ENTRY：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ASSET_HASH` | asset | 10 | E_ASSET_HASH：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ASSET_MISSING` | asset | 10 | E_ASSET_MISSING：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ASSET_PATH` | asset | 10 | E_ASSET_PATH：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ASSET_REMOTE` | asset | 10 | E_ASSET_REMOTE：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ASSETS_TYPE` | asset | 10 | E_ASSETS_TYPE：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_ATTEST_DRIFT` | attest | 13 | G9 分层复核判红：帧层像素漂移/帧数不一致，或 plan 段哈希绑定不一致，或 attestation 自摘要校验失败（证书被篡改）。容器层不同而帧层同是 mux 抖动，不属本码 | 看 verdict JSON 的 layers 指认：frames→渲染/编码器漂移（对比 toolchain 层）；plan→manifest/plan 与产物对不上；selfDigestOk=false→证书文件被改过，重新 attest |
| `E_ATTEST_FRAMES` | attest | 14 | G9 帧层取证失败：ffmpeg 不可用（FFMPEG_EXE 未设且 PATH 无 ffmpeg）或成片无视频流/容器损坏，framemd5 提取不到任何解码帧 | 装 ffmpeg 或设 FFMPEG_EXE；确认 mp4 可被 ffmpeg 解码（ffprobe 看一眼） |
| `E_ATTEST_INPUT` | attest | 2 | G9 证书入口用法/输入错误：缺成片路径、mp4 不可读、--verify/--manifest/--plan 指向的文件不存在或不可解析、attestation schema 不识别 | 按提示补路径；`cvs attest --help` 看四层语义 |
| `E_BACKUP` | edit | 13 | --apply 写回前备份原 spec 失败（磁盘只读/权限等）——已中止写回，原文件未动 | 修复磁盘/权限后重试；dry-run 验证不涉及备份 |
| `E_BAD_REQUEST` | preview | 0 | 帧 API 请求参数缺失/非法 | 补齐 id/n 查询参数 |
| `E_BLOCK` | blocks | 10 | blocks 命令未预期失败（兜底） | 运行 cvs blocks list --json 复现并上报 stderr |
| `E_BLOCK_INDEX` | blocks | 10 | index.json / block.json 缺失、损坏、schema 不识别或内容 hash 漂移 | 恢复 block 文件或重算 index hash（重跑 gallery 会复核全部 block） |
| `E_BLOCK_NOT_FOUND` | blocks | 10 | cvs blocks show/add 指定的积木 id 不在 content/blocks/index.json | 运行 cvs blocks list 查看 50 个积木 id |
| `E_BLOCK_OUT` | blocks | 10 | --out 指向输入 spec 却未带 --apply，或写盘失败 | 用 --apply 原地回写，或 --out 换目标文件 |
| `E_BLOCK_PATCH` | blocks | 10 | patch 形状非法或路径失效/0 op/scope 与 {{round}} 不一致 | cvs blocks show <id> 核对路径与 params |
| `E_BLOCK_ROUND` | blocks | 10 | --round 非法（不符 SAFE_ID_RE）或 rounds[id=<round>] 不在 spec | 省略 --round 用默认 r01，或传 spec 中存在的轮次 id |
| `E_BLOCK_SPEC` | blocks | 10 | --spec 文件不是合法 JSON 或不是 spec 对象 | 确认 --spec 指向可解析的 project.spec.json |
| `E_BLOCK_VALIDATE` | blocks | 10 | 套用后的 spec 过不了 normalizeSpec/validateSpec | 按 issue path 修目标 spec 基础错误后重试；失败时不写盘 |
| `E_BOT_CANCELLED` | bot | 130 | Bot 运行被用户或关闭流程取消 | 使用 resume 或 retry 继续任务 |
| `E_BOT_EVENT_WRITE` | bot | 14 | Bot 事件日志无法写入 | 检查 .cvs/bot 目录权限与磁盘空间 |
| `E_BOT_INTERRUPTED` | bot | 130 | Bot 运行因进程中断而未完成 | 查看 journal，使用 resume 或 retry 恢复 |
| `E_BOT_JOURNAL_WRITE` | bot | 14 | Bot journal 无法写入或原子替换 | 检查目录权限、磁盘空间与文件占用 |
| `E_BOT_OPTIONS` | bot | 2 | Bot API 运行参数不合法 | 按接口文档修正 task、projectId 与 apply 参数 |
| `E_BOT_PATH` | bot | 2 | Bot 运行路径逃逸项目根 | 把 projectId/runId/taskPath 改到允许目录内 |
| `E_BOT_RUN` | bot | 2 | Bot 运行不存在、状态冲突或 journal 损坏 | 列出 runs 检查状态；损坏 journal 先备份再恢复 |
| `E_BOT_RUN_FAILED` | bot | 13 | Bot 运行执行失败 | 查看 steps 与 journal，修正失败步骤后 retry |
| `E_BOT_RUN_NOT_FOUND` | bot | 2 | 指定的 Bot 运行不存在 | 先列出 runs，确认 runId 与 projectId |
| `E_BOT_RUN_STATE` | bot | 2 | Bot 运行当前状态不允许该操作 | 等待运行结束，或改用 retry/resume |
| `E_BOT_SHUTDOWN` | bot | 130 | Bot 服务正在关闭，未接受新的运行 | 服务恢复后重新提交 |
| `E_BOT_TASK` | bot | 2 | Bot 任务 JSON 或动作 DSL 不合法 | 按 validation errors 修正 task 后重试 |
| `E_BOT_TASK_INVALID` | bot | 2 | Bot 任务结构或动作 DSL 不合法 | 按 validation errors 修正 task JSON |
| `E_BOT_TASK_MISSING` | bot | 2 | Bot 请求缺少 task | 提供合法的 BrowserBotTask JSON |
| `E_BOT_TASK_PATH` | bot | 2 | Bot 任务文件路径无效或逃逸项目根 | 使用项目根内的 task文件 |
| `E_BOT_UNAVAILABLE` | bot | 14 | Bot 运行时或浏览器适配器不可用 | 检查 Node、Chrome/Edge 与 lib/browser 模块 |
| `E_BRAND` | brand | 10 | E_BRAND：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_BRAND_ACCENT_APCA` | brand | 10 | E_BRAND_ACCENT_APCA：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_BRAND_SCHEMA` | brand | 10 | E_BRAND_SCHEMA：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_BROWSER_ABORTED` | browser | 130 | 浏览器请求被 AbortSignal 取消 | 重新发起请求或使用 resume |
| `E_BROWSER_ACTION` | browser | 13 | 浏览器动作执行失败 | 检查 selector、页面状态与参数后重试 |
| `E_BROWSER_ACTION_FAILED` | browser | 13 | 浏览器动作执行失败 | 检查 selector、页面状态与参数后重试 |
| `E_BROWSER_ACTIONS` | browser | 2 | 浏览器动作批次为空或格式不合法 | 提供至少一个合法 BrowserAction |
| `E_BROWSER_API_UNAVAILABLE` | browser | 14 | 浏览器 API 服务未启动或不可达 | 启动 cvs bot-server 或 cvs studio 后重试 |
| `E_BROWSER_APPLY_REQUIRED` | browser | 2 | 浏览器写操作需要显式执行许可 | 设置 apply:true 或 CLI --apply |
| `E_BROWSER_ASSERTION` | browser | 13 | 页面断言失败：定位缺失、可见状态不符或文本/值/属性/URL/数量与预期不一致；错误不回显实际值 | 用 inspect 查看脱敏诊断，修正 selector、fallbackSelectors 或 expected/contains 后重试 |
| `E_BROWSER_BAD_RESPONSE` | browser | 14 | 浏览器 API 返回了无法解析的响应 | 检查服务日志与版本是否匹配 |
| `E_BROWSER_CANCELLED` | browser | 130 | 浏览器 Bot 运行被取消 | 使用 resume 或 retry 继续任务 |
| `E_BROWSER_CLI_INTERNAL` | browser | 14 | 浏览器 CLI 发生未分类内部错误 | 查看 stderr 与 .cvs/browser 运行态 |
| `E_BROWSER_CLI_USAGE` | browser | 2 | 浏览器 CLI 参数错误 | 运行 cvs browser --help 或 cvs bot --help |
| `E_BROWSER_ERROR` | browser | 13 | 浏览器操作发生未分类错误 | 查看会话历史、Chrome 进程与目标页面 |
| `E_BROWSER_HISTORY` | browser | 14 | 浏览器历史记录无法读取或写入 | 检查文件权限、磁盘空间，或备份后清理损坏历史 |
| `E_BROWSER_LOCK` | browser | 14 | 浏览器 Profile 被其他会话锁定 | 关闭占用进程或等待过期锁自动恢复 |
| `E_BROWSER_NETWORK` | browser | 14 | 浏览器 API 网络请求失败 | 检查本地服务、端口与 Host/Origin 配置 |
| `E_BROWSER_NOT_FOUND` | browser | 2 | 浏览器资源或会话不存在 | 刷新 Profile/会话列表后重试 |
| `E_BROWSER_OPTIONS` | browser | 2 | 浏览器 API 参数不合法 | 按接口文档修正 profileName/headless/apply 等参数 |
| `E_BROWSER_PATH` | browser | 2 | 浏览器路径逃逸项目根或 Profile 边界 | 把路径改到 root/profile 允许目录内 |
| `E_BROWSER_PRIVATE_NETWORK` | browser | 2 | 浏览器目标位于默认阻断的私网、回环或链路本地地址 | 确认目标可信后显式设置 allowPrivateNetwork=true |
| `E_BROWSER_PROFILE` | browser | 2 | 浏览器 Profile 名称非法或不存在 | 使用合法 profileName，或先执行 cvs browser profile create |
| `E_BROWSER_PROFILE_ACTIVE` | browser | 2 | 浏览器 Profile 仍有活跃会话，不能删除 | 先关闭该 Profile 的会话，再执行删除 |
| `E_BROWSER_PROFILE_NAME` | browser | 2 | 浏览器 Profile 名称不合法 | 使用小写字母、数字和连字符，长度不超过 64 |
| `E_BROWSER_REQUEST` | browser | 2 | 浏览器 API 请求体不是合法 JSON 或缺少字段 | 修正请求 JSON 后重试 |
| `E_BROWSER_SERVER` | browser | 14 | 浏览器服务内部错误 | 查看服务日志与 .cvs/bot journal |
| `E_BROWSER_SESSION` | browser | 2 | 浏览器会话不存在、已关闭或已失效 | 重新打开或恢复会话后重试 |
| `E_BROWSER_SESSION_NOT_FOUND` | browser | 2 | 浏览器会话不存在或已关闭 | 重新打开会话后重试 |
| `E_BROWSER_STATE` | browser | 2 | 浏览器登录态文件无效、损坏或版本不兼容 | 恢复有效 storage state，或重新交互式登录并保存 |
| `E_BROWSER_TASK_INVALID` | browser | 2 | 浏览器 Bot 任务不合法 | 按 validation errors 修正 task JSON |
| `E_BROWSER_TASK_READ` | browser | 2 | 浏览器 Bot 任务文件无法读取或解析 | 检查 task 路径、JSON 语法与文件权限 |
| `E_BROWSER_TIMEOUT` | browser | 124 | 浏览器动作或会话操作超时 | 增大 timeoutMs，或检查页面与浏览器进程 |
| `E_BROWSER_UNAVAILABLE` | browser | 14 | 浏览器运行时不可用 | 检查 Chrome/Edge 可执行文件与 Playwright 安装 |
| `E_BROWSER_UNSUPPORTED` | browser | 2 | 浏览器 API 不支持该操作或协议 | 使用支持的 http/https 页面与动作类型 |
| `E_BROWSER_URL` | browser | 2 | 浏览器 URL 协议不受支持或包含危险内容 | 仅使用 http/https/about:blank |
| `E_BROWSER_VALIDATION` | browser | 2 | 浏览器 API 客户端参数校验失败 | 检查传入参数与接口签名 |
| `E_BUILD` | build | 11 | cvs make --build 触发的构建失败（透传 compile 的退出码与错误） | 按 build 的 stderr/error.json 修复 |
| `E_CASE_NOT_FOUND` | make | 10 | cvs make --from-case 指定的案例 id 不在 content/cases/index.json 中 | 运行 cvs make --list-cases 查看 24 个可用案例 id |
| `E_COPY_LEN` | ui | 2 | E_COPY_LEN：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_DUP_ID` | ui | 2 | E_DUP_ID：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_DUP_ROW` | ui | 2 | E_DUP_ROW：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_EDIT` | edit | 13 | edit 结构异常（reflow 无法闭合 D 公式等） | 检查 structure 字段与 flash/count 是否自洽；dry-run 会先过 lint 再落盘 |
| `E_EDIT_USAGE` | edit | 2 | edit 参数类错误（轮 id 不存在/时刻越界/目标时长过短/move 写法） | 改参数重试：--split-at 秒须落在轮区间；--drop/--move 用 rounds[].id；--trim ≥0.6s |
| `E_EMPTY_EDL` | ingest | 15 | E_EMPTY_EDL：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_EMPTY_UPLOAD` | preview | 0 | 上传的参考片为空 | 换一个有实际内容的文件 |
| `E_EXISTS` | make | 10 | --out 目标 spec 已存在（默认不覆盖） | 换 --out 路径或显式 --force |
| `E_FFMPEG` | ingest | 15 | E_FFMPEG：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_FFPROBE` | ingest | 15 | E_FFPROBE：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_FFPROBE_JSON` | ingest | 15 | E_FFPROBE_JSON：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_FILM` | film | 10 | cvs film：spec 读取/解析失败或 OpenFilm IR 导出异常（含 --overrides 文件坏 JSON） | 确认 <spec.json> 可读且过 lint；overrides 文件须是 [{clipId, overrides}] 或其 {overrides:[…]} 包装 |
| `E_FONT_SET_MISMATCH` | plan | 10 | shared/fonts 的实际 woff2 字节集合与 fonts.lock.json 不一致（同路径换字、缺字、陈旧文件都会失配） | 运行 npm ci && node scripts/build-fonts.mjs，或恢复与 lock 匹配的字体包 |
| `E_FORBIDDEN_WORD` | brand | 10 | E_FORBIDDEN_WORD：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_FRAME` | preview | 0 | 帧请求非法（越界/非整数） | 帧号取 0..frames-1 的整数 |
| `E_HOST_REJECTED` | browser | 403 | 请求 Host 不在允许列表内 | 使用 localhost/127.0.0.1，或配置 CVS_ALLOWED_HOSTS |
| `E_INGEST` | ingest | 15 | E_INGEST：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_LOGO_MISSING` | brand | 10 | E_LOGO_MISSING：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_MAKE` | make | 10 | cvs make 生成/规划失败 | 看 brief 与参数；改用 cvs new 显式指定 style/theme |
| `E_MCP_BUSY` | mcp | 429 | MCP 工具并发已达到 CVS_MCP_MAX_CONCURRENT_TOOL_CALLS 上限，当前调用未执行 | 等待活跃工具调用结束后重试；需要串行时可把上限设为 1 |
| `E_MCP_DUPLICATE_ID` | mcp | 2 | 同一 MCP 请求作用域内已有相同 JSON-RPC id 的活跃工具调用，重复请求未执行 | 为并发请求使用不同 id，或等待前一个同 id 请求完成 |
| `E_NO_BOUNDARY` | preview | 0 | multipart 请求没有 boundary | 确认 Content-Type 为 multipart/form-data |
| `E_NO_FFMPEG` | ingest | 15 | E_NO_FFMPEG：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_FFPROBE` | ingest | 15 | E_NO_FFPROBE：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_NO_FILE_PART` | preview | 0 | multipart 里没有带 filename 的文件分段 | 用 fetch FormData 附加 File |
| `E_ORIGIN_REJECTED` | browser | 403 | 跨 Origin 写请求被拒绝 | 从同源页面发起请求，或显式配置允许的 Origin |
| `E_OUTPATH_ESCAPE` | mcp | 2 | G5-2：cvs_new 的 outPath 逃逸项目根（../ 穿越、绝对路径或 symlink 解析后落在 ROOT 之外），写盘被拒 | 把 outPath 指到仓库内路径（相对项目根或仓库内绝对路径）；需要写仓库外请显式换用文件系统工具 |
| `E_OVERRIDE` | override | 10 | cvs override 命令执行失败（读取 spec/覆盖文件出错） | 查看具体 error 行；确认 --spec 指向存在且合法的 spec |
| `E_OVERRIDE_PATH` | override | 10 | override 路径语法非法或指向不存在的字段/round | 用 rounds[id=r01].style.copy.title 形态；cvs override validate 检查 |
| `E_OVERRIDES_INVALID` | override | 10 | overrides 文件结构非法（版本不支持、items 非数组、条目缺 path） | 使用 version:1 + items:[{op,path,value}] |
| `E_OVERRIDES_READ` | override | 10 | overrides.json 文件不存在或 JSON 解析失败 | 检查路径/JSON 语法；--no-overrides 可显式忽略 |
| `E_PAGE_BARE` | plan | 10 | 页面（或其递归依赖）import 了 bare 模块说明符（node_modules/CDN 包名）。它不进 segmentHash：库一升级缓存就命中旧画面且 build 报成功——正是 plan.mjs 注释点名要防的假绿。CVS 是零依赖产品，第三方渲染库必须自实现或走页面内联脚本 | 把该 import 换成仓内相对路径（./、templates/、shared/、assets/、content/）或内联实现；确需外部库时写进 docs/DECISIONS.md 并经 --allow-remote-pages 之外的显式评审 |
| `E_PAGE_DEPTH` | plan | 10 | 页面本地依赖链超过 64 层；继续静默截断会让深层依赖变化不进入缓存键 | 拆分页面依赖图或减少嵌套 import；不要用动态加载绕过内容寻址 |
| `E_PATH` | preview | 0 | 预览路径非法（穿越/隐藏目录） | 路径必须落在仓库根内 |
| `E_PAYLOAD_TOO_LARGE` | preview | 413 | 反代请求体超过 1MB 上限（源头掐断，不向上游灌数据） | 缩小提交体：拆小 spec 或分次评论 |
| `E_PLAN` | make | 10 | cvs make 的 plan 摘要失败（页面/主题不可用） | 确认 --root 指向 CVS 仓库根（含 templates/） |
| `E_PROJECT` | ui | 500 | 统一项目会话出现未分类异常（/api/project 处理器自身拒绝或抛错） | 查看服务端 stderr 与浏览器 Network 响应；确认 app/ui/serve.mjs 正在运行 |
| `E_PROJECT_ID` | ui | 400 | 项目 id 不符合 ^[a-z0-9][a-z0-9-]{0,63}$ | 使用 1–64 位小写字母、数字或连字符，且首字符为字母或数字 |
| `E_PROJECT_MISSING` | ui | 404 | GET /api/project 时 project.spec.json 尚不存在，表示还没有保存过项目 | 先在向导生成并“保存到项目”，或通过 PUT /api/project 写入合法 spec |
| `E_PROJECT_PATH` | ui | 400 | 项目根路径不存在，或项目路径经 symlink/junction 解析后逃逸工作区根 | 使用存在且位于工作区内的项目路径，移除越界链接 |
| `E_PROJECT_READ` | ui | 500 | project.spec.json 已存在但无法读取或不是合法 JSON | 修复文件 JSON 语法与读取权限；需要时从剧本/画布重新保存一份 spec |
| `E_PROJECT_SCOPE` | ui | 400 | PUT /api/project 写请求没有显式 projectId，拒绝跨项目隐式写入 | 在请求中带上目标 project 查询参数后再保存 |
| `E_PROJECT_WRITE` | ui | 500 | PUT /api/project 未提供更具体错误码：请求 JSON 解析失败或项目文件原子写入失败 | 请求体改为合法 JSON；若为磁盘错误，检查项目根写权限与剩余空间 |
| `E_QUERY` | browser | 2 | 浏览器 API 查询参数不合法 | 检查 profileName、limit、offset 与 projectId |
| `E_READ_ERROR` | preview | 0 | 读取上传数据出错（连接中断或超限已断） | 重试；大文件建议先裁剪 |
| `E_REF_BUSY` | preview | 429 | G5-4：wizard 的 /api/analyze-ref 并发已满（每路上传都要吃 400MB 预算 + 一路 ffmpeg 反推链） | 等当前参考片分析完成后重试；向导页收到 429 会提示稍后再传 |
| `E_REF_VIDEO_FAILED` | ingest | 15 | 参考片反推失败（CLI 退出非 0：读不了/解码错/python 或 ffmpeg 不可用） | 检查文件与编码；FFMPEG/PYTHON 可用环境变量覆盖 |
| `E_REF_VIDEO_TYPE` | preview | 0 | 参考片扩展名不在接受清单（mp4/webm/mov/mkv） | 转成 mp4/webm 再传 |
| `E_REF_VIDEO_UNPARSEABLE` | preview | 0 | 反推脚本输出不是合法 JSON | 重试或换短一点的参考片 |
| `E_REF_VIDEO_UNREADABLE` | ingest | 15 | 参考片反推无法读取（路径不存在或 ffmpeg 不可用） | 检查文件路径；FFMPEG/FFPROBE/PYTHON 可用环境变量覆盖 |
| `E_ROUTE` | preview | 0 | 未知帧 API 路由 | 见 app/frames/README.md 的 API 表 |
| `E_SCRIPT_COVER` | ui | 2 | E_SCRIPT_COVER：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_SCRIPT_GAP` | ui | 2 | E_SCRIPT_GAP：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_SCRIPT_T` | ui | 2 | E_SCRIPT_T：该模块的校验/运行错误（自动登记） | 按报错位置修正；无法判断时运行 `cvs doctor` 并附 out/error.json |
| `E_SOURCE` | preview | 0 | 帧源打开失败（路径越界/文件缺失/校验失败） | 按报错指引检查路径；视频先 cvs build |
| `E_SPEC_MISSING` | override | 10 | cvs override 找不到目标 spec 文件 | 传 --spec <project.spec.json> 或在项目目录运行 |
| `E_VERSION_CONFLICT` | ui | 409 | 保存项目时的 expectedVersion 与磁盘当前版本不一致，拒绝覆盖并发修改 | 重新加载最新项目版本，确认差异后再保存 |
| `E_VIDEO_UNCONSUMED` | asset | 10 | G10/S6 诚实账：assets[].kind="video" 被拒绝——渲染链没有任何 video 消费者（全仓消费点=0），这种资产能过 lint、进 plan，却永不进画面。显性拒绝替代「半成品不留」的暗雷（S0-6 欠账）。schema assets.kind enum 仍保留 video，S6 落地时只摘本闸 | 静帧用 kind="image"；实拍素材走 `cvs ingest` 产 EDL/spec draft。消费契约（drawImage+frame(t)）见 docs/ROADMAP-GAPS-2026-11.md 的 S6/G10 计划，落地后此码退役 |
| `E_VOICE_ASSET` | asset | 2 | VO 资产绑定、路径或文件无效；caption --apply 也用它表示找不到唯一且哈希一致的 audio 资产（voice import 退出 2，synth_voice.py 资产直跑退出 4） | 导入/修复 audio 资产，确保路径在项目内、文件存在且哈希匹配；caption --apply 传 --asset-id 消除歧义 |
| `E_VOICE_ASSET_ID` | asset | 2 | voice 资产 id 不符合安全标识规则 | 使用 1–80 位字母、数字、下划线或连字符，且首字符为字母或数字 |
| `E_VOICE_BACKUP` | edit | 2 | voice import 写回 spec 前找不到空闲备份名，.bak.1 至 .bak.999 均已存在 | 清理或重命名旧备份，释放一个备份槽位后重试 |
| `E_VOICE_HASH` | asset | 2 | VO 资产文件的实际 SHA-256 与 source/asset 声明不一致 | 重新导入资产并更新 hash，或恢复与声明哈希匹配的文件 |
| `E_VOICE_SOURCE` | asset | 2 | VO 行未绑定 asset source，或资产行与合成行混用 | 为每行配置 source.kind=asset；同一批次不要混合资产与合成 VO 行 |
| `E_VOICE_TEXT` | asset | 2 | VO 资产导入缺少非空 transcript 文本 | 提供与音频内容一致的非空 --text |
| `E_VOICE_TIMING` | asset | 2 | VO 行 start 为负或 duration 非正/非有限数 | 设置 start >= 0 且 duration > 0 的有限秒数 |
| `E_VOICE_WORDS` | asset | 2 | VO words 为空数组，或词文本/时间戳非法、越界或顺序重叠 | 提供非空 words，每项含非空 w 与 cue 内有限、有序且不重叠的 t0/t1 |

## 覆盖情况

- 代码中出现的 `E_*`：328
- 已注册且被使用：328
- 未注册：0

- 已注册但当前未使用：54（E_AGENT_NETWORK, E_AGENT_OP, E_AGENT_PARSE, E_AGENT_TIMEOUT, E_AGENT_UPSTREAM, E_AGENT_VALIDATE, E_BOT_CANCELLED, E_BOT_EVENT_WRITE, E_BOT_INTERRUPTED, E_BOT_JOURNAL_WRITE, E_BOT_OPTIONS, E_BOT_PATH, E_BOT_RUN_FAILED, E_BOT_RUN_NOT_FOUND, E_BOT_RUN_STATE, E_BOT_SHUTDOWN, E_BOT_TASK_INVALID, E_BOT_TASK_MISSING, E_BOT_TASK_PATH, E_BOT_UNAVAILABLE, E_BROWSER_ACTIONS, E_BROWSER_ACTION_FAILED, E_BROWSER_ASSERTION, E_BROWSER_CLI_INTERNAL, E_BROWSER_CLI_USAGE, E_BROWSER_ERROR, E_BROWSER_HISTORY, E_BROWSER_LOCK, E_BROWSER_PRIVATE_NETWORK, E_BROWSER_PROFILE_NAME, E_BROWSER_SESSION_NOT_FOUND, E_BROWSER_STATE, E_BROWSER_TASK_INVALID, E_BROWSER_TASK_READ, E_BROWSER_UNAVAILABLE, E_BROWSER_UNSUPPORTED, E_LUT_DATA, E_LUT_METADATA, E_MCP_BUSY, E_MCP_DUPLICATE_ID, E_OUTPATH_ESCAPE, E_OVERRIDES_READ, E_PAYLOAD_TOO_LARGE, E_PROVIDER_REDIRECT, E_PROVIDER_WORKFLOW_INPUT, W_COPY_CAPTION_UNCONSUMED, W_FLASH_DEAD, W_FLASH_WORDS_REUSE, W_FLASH_WORDS_UNUSED, W_SEAM_DIRECTION, W_TEXTS_COVERAGE_UNVERIFIED, W_TEXTS_DWELL, W_TEXTS_GATE_SKIPPED, W_TEXTS_NO_CONTRACT）
