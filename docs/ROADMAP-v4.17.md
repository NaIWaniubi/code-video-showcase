# ROADMAP v4.17 — 可信度与主流程收口

> 2026-11-27 制定。输入：v4.16.0 全项目客观评审。
> 目标：停止功能面继续扩张，先把“绿灯可信、主流程可用、发布证据一致”三件事做完。
> 本文是实施规格；每片完成后回填实测结果，不把计划数字当成验收数字。

## 0. 冻结约束

1. `spec.json` 是唯一真相；`templates/plan.mjs` 是唯一 spec→plan 编译点。
2. 继续兼容 timeline v1；现有 CLI 参数与退出码保持兼容，显式 `--help` 行为不变。
3. 默认 1080p 像素不主动改变。确定性修复若必须改像素，先留对照证据，再递增 `ENGINE_VERSION` 并重录 golden。
4. 不新增运行时依赖；使用 Node 22 内置模块与仓库已有工具。
5. 本次只改本地代码、测试、文档和 demo；不 push、不打 tag、不创建 Release。

## 1. 兼容矩阵

| 面 | 旧行为 | v4.17 行为 | 兼容策略 |
|---|---|---|---|
| `cvs qa` | 无位置参数时打印帮助并退 0 | 默认检查 `out/master.mp4 + out/plan.json` | 显式 `--help` 仍退 0；无产物给非零可操作错误 |
| QA 状态 | `--no-qa` 也记 `qaPass:true` | `qaPass: true/false/null` + `qaStatus` | JSON 新增字段，旧字段保留但语义修正 |
| `build --strict` | 未执行 taste | 执行 taste，error/strict warning 拦截 | 非 strict 行为不变；报告新增 taste |
| render-farm | 旧 done 可掩盖本轮失败 | 本轮失败必须覆盖旧状态 | 缓存命中逻辑不变 |
| render-batch | `NaN` 并发可零 worker 成功 | 仅接受有限正整数 | 合法参数行为不变 |
| `ship --force` | 完全跳过检查 | 执行检查但允许失败后打包 | 包内明确 `unvalidated` |
| MCP dry-run | 会写 plan/segments、删 error | 只验证，不修改输出目录 | 显式 apply 才落盘 |
| 网页工作台 | 六个独立页面 | 同源共享项目会话 | 静态页面与单独 surface 仍可用 |
| 画布编辑 | 导出无法直接编译的 patches | 导出标准 patch/spec 交接 | 保留现有 patches 导出格式 |
| 版本元数据 | package-lock 2.5.2 | 与 package/SKILL/CLI/CHANGELOG 同步 | 版本测试新增 lock/engines 断言 |
| 公开发布 | 本地领先远端 | 本地完成发布前验收 | 对外动作仍需单独批准 |

## 2. 切片与文件域

### S0 — 规格与基线

- 本文件。
- 记录当前已知失败：`test-readability` 22/23、`test-recipes` 93/96、scale-adapt 漏注册、package-lock 漂移、公开仓落后。

### S1 — 质量闸可信度

文件：`bin/cvs.mjs`、`scripts/compile.mjs`、`scripts/qa.mjs`、`scripts/ship.mjs`、`templates/render-farm.mjs`、`templates/render-batch.mjs`、`mcp/server.mjs`、`scripts/test-all.mjs`。

验收：

- `cvs qa --json` 有产物时真实执行；无产物非零；`--help` 为 0。
- `--no-qa` 记 `qaPass:null`，API/构建报告不再假绿。
- strict 对 taste error/warning 有正反例。
- farm 旧成功状态不掩盖本轮失败。
- batch 非法并发拒绝，不出现零 worker 成功。
- force 不跳过检查，未通过时包内明确标记。
- MCP dry-run 不覆盖 plan/segments、不删除 error.json。

### S2 — 网页主流程

文件：`app/shared/`、`app/ui/serve.mjs`、`app/script/app.js`、`app/canvas/app.js`、`app/wizard/app.js`、`app/review/app.js`、`app/index.html`、`templates/edit-bridge.mjs`、`scripts/edit.mjs`。

验收：

- UI 服务提供固定工作区文件的 `GET/PUT /api/project`，写前 spec 校验、原子写、路径封闭。
- 六页读取同一项目；剧本页不再引用未定义 `PROJECT_URL`。
- 画布修改可保存并由 build 消费。
- 向导 flash 有真实 words/first/keyword。
- 参考素材入口 DOM 绑定正确。
- 评审页可直接播放最近 master。
- 统一导航、版本、加载/空/错误状态与键盘焦点。

### S3 — 浏览器质检与确定性

文件：`scripts/test-all.mjs`、`package.json`、`scripts/test-readability.mjs`、`fixtures/readability-cases/overlap.html`、`scripts/qa-text.mjs`、`templates/motion.js`、`scripts/test-recipes.mjs`、`scripts/golden.mjs`、`.github/workflows/`。

验收：

- scale-adapt 注册进 BROWSER 组与 npm scripts。
- readability 23/23；overlap 负例稳定触发。
- recipes 0 failed；data-race/ink-wash 确定性回归通过。
- golden 在指纹匹配时真正比较提交基线；环境不匹配明确 skip。
- 完整 41 秒 strict e2e 进入 nightly/独立 workflow。
- 未根治项保留 KNOWN_RED，不用软失败冒充发布证据。

### S4 — 版本与发布证据

文件：`package.json`、`package-lock.json`、`SKILL.md`、`CHANGELOG.md`、`README.md`、`docs/PUBLISH.md`、`docs/WHY-VERIFIABLE.md`、`scripts/test-version-sync.mjs`、`scripts/ship-demo.mjs`、`assets/demos/`。

验收：

- v4.17.0 五处版本与 Node 要求一致。
- 文档数字、命令、页脚版本与实物一致。
- 新 demo 含音轨，plan/manifest/attestation 对应 v4.17.0。
- fresh clone 可离线 verify；交付 ZIP 跨平台路径正确。
- `npm pack --dry-run` 与 `ship --check` 通过。

## 3. 总验收命令

```bash
npm run test:all
npm run test:browser
npm run gate
npm run test:scale-adapt
node scripts/test-readability.mjs
npm run test:recipes
npm run fixture:e2e
node bin/cvs.mjs attest out/master.mp4 --verify out/master.attestation.json
npm pack --dry-run
```

网页 E2E：生成 spec → 剧本编辑 → 画布修改 → 保存 → 4 秒构建 → 评审页播放。

## 4. KNOWN_RED 台账

| ID | 状态 | 内容 | 退出条件 |
|---|---|---|---|
| KR-01 | closed | readability overlap 负例失败 | 真实 Chrome 稳定判红且不放宽阈值；23/23 |
| KR-02 | closed | data-race 静帧/像素漂移 | 相位量化 + 解码像素哈希口径；recipes 0 failed |
| KR-03 | closed | ink-wash 同 t 重绘漂移 | 日轮/光晕预烘焙；recipes 0 failed |
| KR-04 | closed | scale-adapt 未注册 | 已进入 BROWSER 组与 npm scripts；191/191 |
| KR-05 | closed | package-lock 版本漂移 | version-sync 已覆盖 lock/engines；4/4 |
| KR-06 | open | 公开仓/Release 落后 | 本地验收完成后单独批准发布 |

## 5. 本版实测（2026-11-27）

- `test-readability`：23/23。
- `test-recipes`：92/92。
- `test-scale-adapt`：191/191。
- `determinism-check --video --duration 1 --runs 3`：通过，解码帧幂等。
- `golden.mjs --check`：4 specs × 3 stills（共 12 帧）全匹配。
- 完整单元测试：57 套 / 688 断言 / 0 失败。
- 发布前检查：`npm pack --dry-run` 通过（4.17.0，421 files，15.4MB；包含 demo、plan、manifest、attestation 与本文档，不含代理台账/构建缓存）。
- 网页真实浏览器主流程：向导保存 → 剧本加载/保存 → 画布 patch 保存 → 评审 master，console error=0。
- 旗舰 demo：640×360 / 1230 帧 / AAC 48kHz 双声道 / 1.15MB；attest→verify 四层 `pass`。
- canonical 41 秒 strict e2e：1230 帧 / 19 段；视频 QA 22 PASS/0 FAIL，音频 QA 8 PASS/0 FAIL，taste 100/100；attest→verify `pass`。
