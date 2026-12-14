# Build benchmark

`scripts/bench-build.mjs` 把冷/热构建与阶段计时变成可重复的机器证据。

```bash
node scripts/bench-build.mjs --concurrency 1,2,4
node scripts/bench-build.mjs --spec fixtures/mini-41s/spec.json --out out/bench --json
```

每个并发档位使用独立 `out/bench/c<N>`，因此 cold 跑不会命中别的档位缓存；warm 跑复用同一目录。cold 不使用 `--no-cache`，因为该旗标同时禁用缓存写入，会让 warm 无法命中；fresh outDir 本身已保证冷启动，并允许 cold 填充段缓存与 concat 缓存。默认跳过 QA，聚焦 plan/audio/render/concat/delivery 的构造成本；需要全链成本时把 `--no-qa` 从 `buildBenchCommand` 去掉后再跑。每次调用还会创建新的 `run-<timestamp>` 子目录，避免复用固定 `--out` 时把热缓存误标成 cold。

产物：

- `benchmark.json`：每次运行的退出码、墙钟、fps、帧数、段数、`timings`、`concatCache`、缓存日志路径。
- `BENCHMARK.md`：可直接贴进报告/Release 的汇总表。

解释纪律：

- 绝对墙钟受机器负载影响，只能和同机同批次比较；跨机器比较看阶段占比与 correctness。
- `fps` 由 plan 帧数 / 墙钟计算，不代表浏览器内部 renderFrame 速度。
- cold/warm 必须分开读；warm 主要验证缓存命中与拼接成本。
- 任何吞吐优化都必须先通过 framemd5/attest 对拍，不能为速度改像素。

## 2026-12-05 最终基线

Windows 11 / Node 24.22.1 / 16 逻辑核，`fixtures/mini-41s/spec.json`（41s / 1230 帧 / 19 段），`--no-qa`：

| concurrency | cold wall | warm wall | cold fps | warm fps | warm concat |
|---:|---:|---:|---:|---:|---:|
| 1 | 1231.3s | 38.4s | 0.999 | 32.060 | 0.251s |
| 2 | 1173.2s | 62.9s | 1.048 | 19.554 | 0.458s |
| 4 | 1053.1s | 34.2s | 1.168 | 35.919 | 0.287s |

六次构建全部 exit 0；warm 均为 19/19 段缓存命中、`concatCache=hit`。c4 冷启稳定性修复包括 2.5s worker 错峰、页面级导航预算、raw POST 10s 上限与 `DevToolsActivePort` EBUSY 重试。

带完整 QA 的 41 秒 strict e2e：cold 1139.6s → warm 176.5s，concat 236.8s → 0.203s，两轮 QA 均 0 fail。

## Concat 缓存

warm 构建在段缓存全部命中后，还会对 concat 结果做字节级缓存。缓存文件为 `<outDir>/.cvs/concat-cache.json`；只有以下条件全部满足才跳过拼接：

- spec、plan、每个段文件、音频文件、平台与 master 路径均未变化；
- CLI 版本、`scripts/compile.mjs` 与 `templates/concat-and-encode.sh` 的 SHA-256、ffmpeg 版本均未变化；
- master 与平台产物的 SHA-256 与上次成功拼接时一致。

缓存命中不会改变编码参数或像素，只是避免重复执行同一段确定性重编码。`--no-cache` 与 `--no-resume` 会显式绕过；产物被篡改、输入变化、工具链升级或缓存文件损坏都会自动 miss。构建 JSON 与 `.cvs/runs.jsonl` 中的 `concatCache` 字段为 `hit` / `miss` / `bypassed`，性能基线应优先看 warm 的 `timings.concat` 是否接近哈希校验成本。
