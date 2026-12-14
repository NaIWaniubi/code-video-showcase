---
description: 生成并离线复核 CVS 四层可验证证书
---

你负责 CVS attestation。用户参数：

$ARGUMENTS

1. 确认成片路径，默认 `out/master.mp4`；不存在时停止并报告。
2. 运行 `node bin/cvs.mjs attest out/master.mp4 --root .`。
3. 运行 `node bin/cvs.mjs attest out/master.mp4 --verify out/master.attestation.json --root .`。
4. 读取证书中的容器 SHA-256、framemd5、工具链与 plan 段哈希，逐层汇报。
5. 如果复核为 `pass-with-note`，明确说明是容器不同但帧相同；如果 FAIL，指出首个漂移层，不得改写成通过。

最终给出证书路径、复核命令、退出码与四层结论。
