# 运行预检与磁盘清理

## 目的与边界

`scripts/lib/preflight.mjs` 在渲染启动前做一次磁盘/内存快照检查，目的是在明显缺乏资源时尽早失败，避免长时间渲染后才发现磁盘写满或内存不足。它是**保守闸门，不替代系统监控**，也不保证渲染过程中资源始终充足。

预检只读取 `fs.statfs` 与 `os.freemem()/os.totalmem()`，不创建、删除或写入构建目录。

## 默认阈值

| 检查 | 默认要求 | 说明 |
|---|---|---|
| 磁盘可用空间 | `max(2 GiB, 输出卷总空间的 5%)` | 两个条件同时满足；百分比按输出路径所在卷计算 |
| 可用内存 | `1 GiB` | 使用 `os.freemem()`，不是进程已用内存 |

文档中的 `GB/MB/TB` 环境变量后缀按 1024 进制解析，例如 `2GB = 2 GiB = 2147483648 bytes`。

## 环境变量覆盖

| 环境变量 | 示例 | 作用 |
|---|---|---|
| `CVS_PREFLIGHT_DISK_MIN_BYTES` | `3GB`、`512MiB`、`1073741824` | 覆盖磁盘最小绝对空间 |
| `CVS_PREFLIGHT_DISK_MIN_PERCENT` | `7.5` | 覆盖磁盘最小百分比，范围 `0..100` |
| `CVS_PREFLIGHT_MEM_MIN_BYTES` | `2GB`、`512MiB` | 覆盖最小可用内存 |
| `CVS_BROWSER_PROFILE_CACHE` | `C:\Users\me\AppData\Local\CVS\browser` | 把 Chrome 的 user-data-dir 放到本地快盘；Profile 身份（锁/登录态/历史）仍在项目里 |
| `CVS_BROWSER_EXECUTABLE` / `CHROME_EXE` | `C:\Program Files\Google\Chrome\Application\chrome.exe` | 显式指定浏览器可执行文件 |
| `CVS_ENABLE_BROWSER_TOOLS` | `1` | MCP 追加 8 个浏览器/Bot 工具（默认关闭，保持旧 23 工具契约） |
| `CVS_API_PROXY_TIMEOUT_MS` | `8000` | 统一工作台 `/jobs` 反代的单跳超时 |
| `CVS_API_PROXY_CANCEL_TIMEOUT_MS` | `30000` | `DELETE /jobs/<id>` 取消反代的独立超时（等服务端确认子进程树已死） |

### 慢盘上的浏览器启动

Chrome 的 user-data-dir 是「大量小文件 + 频繁重写」的目录。项目在慢盘（网络盘、
虚拟盘、同步盘）上时，一次会话打开会被拖到十几秒甚至更久：实测同一台机器，
项目盘冷启动 `launch 14.5s / 首次导航 19.0s`，本地盘 `1.2s / 0.06s`。

治理办法：把 Chrome 的 user-data-dir 放到本地快盘，Profile 身份不动。

```bash
CVS_BROWSER_PROFILE_CACHE="C:\Users\chen\AppData\Local\Temp\cvs-browser-cache" \
node bin/cvs.mjs browser profile list
```

- 缓存按「项目真实路径 + Profile 名」的 SHA-256 前 16 位分桶，不同项目/Profile 不串号。
- 每个桶带 `bucket.json` 标记（root / profileName / updatedAt）；`cvs browser profile cache --gc` 只回收
  「项目已删 / Profile 已删 / 超过 --stale-days 未用 / 空桶」的桶，默认 dry-run，加 `--apply` 才删。
  无标记的旧桶只按时间回收（默认 14 天），避免误删正在用的桶。
- 缓存目录只放 Chrome 的 user-data-dir；`storage-state.json`、`history.jsonl`、锁与
  session 记录仍在 `<项目>/.cvs/browser/profiles/<name>/`，权限不变。
- `browser profile remove` 会连同缓存桶一起删除，不留登录态残留在快盘。
- 定位路径被别名（subst 盘符、junction、符号链接）指向同一目录时，路径闸门按真实
  路径判定：项目内的绝对路径不再被误判成 `E_OUTPATH_ESCAPE`，真实路径在根目录外的
  依旧拒绝。

空值视为未设置。非法值不会静默回落：`compile` 以环境错误退出，`doctor` 显示 `preflight config` 失败。

Git Bash 示例：

```bash
CVS_PREFLIGHT_DISK_MIN_BYTES=4GB \
CVS_PREFLIGHT_DISK_MIN_PERCENT=8 \
CVS_PREFLIGHT_MEM_MIN_BYTES=2GB \
node scripts/compile.mjs --spec project.spec.json
```

## 失败语义

### `compile`

- 预检在 spec/plan 校验之后、`--dry-run` 早退之后运行。
- 真正创建输出目录、合成音频、启动渲染器之前执行；`--dry-run` 不渲染，因此跳过预检。
- 同时检查 `render.outDir` 与 `--master` 实际输出路径所在卷；两者不同卷时任一不足都会 fail closed。
- 磁盘或内存不足时 fail closed，退出码为 `14`，错误码为 `E_ENV`。
- 错误信息包含当前余量、阈值、`cvs gc` 清理步骤，以及关闭 Chrome/FFmpeg、降低 `--concurrency` 的建议。
- `--json` 模式和可写时的 `<outDir>/error.json` 会带上完整 `preflight` 结果。

### `doctor`

```bash
node bin/cvs.mjs doctor
node bin/cvs.mjs doctor --json
# 只检查磁盘/内存，不启动浏览器、FFmpeg 或 Python 探测：
node bin/cvs.mjs doctor --preflight-only --json
```

- 保留原有 runtime、FFmpeg、浏览器、Shell、Python、项目资源与旧磁盘提示。
- 新增 `preflight` 分组，分别展示磁盘与内存检查。
- `--preflight-only` 在旧探测之前早退，JSON 顶层新增 `preflightOnly: true` 与 `preflight` 对象，`rows` 只包含 preflight 行。
- 预检失败属于 required 项，因此普通 `doctor` 也会非零退出。

## 磁盘清理步骤

先查看可回收空间，不删除任何内容：

```bash
cvs gc --dry-run
```

按目录白名单清理 7 天前的可再生 job/临时目录：

```bash
cvs gc --dir out --older-than 7
```

或只清理段缓存，保留最近 200 个缓存项：

```bash
cvs gc --cache out/.cache --keep 200
```

清理后重新检查：

```bash
cvs doctor
```

`cvs gc` 只处理明确可再生的缓存/job/临时目录；母带、golden、版本快片等受保护内容不会被这些命令删除。仍不足时，关闭 Chrome、FFmpeg、预览服务或其他占用大量磁盘/内存的进程；内存紧张时降低构建并发，例如 `--concurrency 1`。

## 路径与平台行为

- Windows、Linux、macOS 均使用 Node 内置 `fs.statfsSync`；当前支持 Node 22+。
- 输出目录尚不存在时，向上查找最近的存在祖先进行 `statfs`，按同一输出卷判断。
- 路径只用于读取文件系统统计；拒绝空路径和 NUL/控制字符，不通过 shell 拼接命令。
- 磁盘可用量使用 `bavail`（当前用户可用块）而非 `bfree`。

## 已知限制

- 这是启动时快照，不能预测后续并发渲染、音频合成或外部进程造成的峰值。
- 容器/配额文件系统的 `statfs` 口径可能与宿主机监控不同，应结合平台监控。
- 可用内存充足不代表不会 OOM；大规格页面、运动模糊和高并发仍需结合 `--concurrency` 调整。
- 预检通过不构成构建成功保证；渲染、编码、QA 阶段仍有各自的失败闸门。

## 编译阶段计时

`cvs build --json` 的成功结果、`error.json` 与 `.cvs/runs.jsonl` 都包含 `timings`（毫秒）：

```json
{
  "timings": {
    "spec": 12,
    "plan": 8,
    "preflight": 3,
    "audio": 4200,
    "render": 180000,
    "concat": 15000,
    "delivery": 300,
    "qa": 20000,
    "taste": 50,
    "total": 221573
  }
}
```

未执行的阶段不会出现在计时里；`--dry-run --json` 只包含 `spec`、`plan` 与 `total`，用于无渲染的轻量基线。

## 轻量回归

```bash
node scripts/test-preflight.mjs
node scripts/test-compile-timings.mjs
node --check scripts/lib/preflight.mjs
node --check scripts/compile.mjs
node --check scripts/doctor.mjs
```

该测试不启动 Chrome/FFmpeg，也不运行仓库全量测试。
