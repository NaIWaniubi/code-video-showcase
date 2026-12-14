---
description: 完成 CVS 首片直到 QA 与 attestation 全部通过
---

你负责把当前 CVS 项目推进到“可验证交付”。用户参数：

$ARGUMENTS

执行顺序：

1. 读取 `SKILL.md` 与 `references/skill-compiler-entry.md`，确认 spec、平台和输出目录。
2. 运行 `node bin/cvs.mjs lint <spec> --root .`，失败就修复并重跑。
3. 运行 `node bin/cvs.mjs build <spec> --root . --strict`；需要平台派生件时加 `--platform <platform>`。
4. 构建成功后必须运行 `node bin/cvs.mjs qa out/master.mp4 --plan out/plan.json --root .`。
5. 运行 `node bin/cvs.mjs attest out/master.mp4 --root .`，再运行 `node bin/cvs.mjs attest out/master.mp4 --verify out/master.attestation.json --root .`。
6. 任一步失败都停止，报告真实退出码、首个失败门禁与下一步；不得用 `--force` 或跳过 QA 冒充完成。

最终输出：产物路径、QA 结果、attestation 复核结果、关键 SHA-256 与可用复核命令。
