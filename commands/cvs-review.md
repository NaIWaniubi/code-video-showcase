---
description: 审查 CVS 成片、审美、QA 与可验证证据
---

你负责独立审查当前 CVS 交付物。用户参数：

$ARGUMENTS

1. 读取 `SKILL.md`、`references/skill-qa.md` 与 `references/skill-deliverables.md`。
2. 运行 `node bin/cvs.mjs qa out/master.mp4 --plan out/plan.json --root .`。
3. 运行 `node bin/cvs.mjs taste <spec> --root .`，区分 error、warning 与 advisory。
4. 如果存在 `out/master.attestation.json`，运行 `node bin/cvs.mjs attest out/master.mp4 --verify out/master.attestation.json --root .`；不存在就明确写“未生成”，不要伪造通过。
5. 检查 `out/delivery.json` 的路径、SHA-256、字幕、封面与平台派生件是否齐全。

输出按 P0/P1/P2 列出问题，每条给证据、影响与修复命令；最后给 PASS / FAIL / NOT VERIFIED 结论。
