# Release evidence

CVS 的发布证据由本地命令生成，不执行 commit、push、tag 或 Release。

```bash
node scripts/release-evidence.mjs \
  --out out/release-evidence \
  --tests out/test-all.json \
  --image cvs:4.18.1 \
  --attestation assets/demos/showcase-360.attestation.json
```

产物：

- `release-evidence.json`：git HEAD/分支/脏状态、Node/FFmpeg/Chrome/Python 版本、镜像引用、测试摘要、证书摘要。
- `RELEASE-EVIDENCE.md`：可直接贴进 Release 的人类可读摘要。

## 发布前清单

- [ ] 工作树干净，或明确记录 dirty 状态原因。
- [ ] `npm run test:all` 与 `npm run test:browser` 的 JSON 报告已保存。
- [ ] `npm run gate`、strict e2e、attest→verify 已通过。
- [ ] 容器镜像已按 digest 固定，并记录 image digest。
- [ ] 对外门面仓标签与本地版本一致。
- [ ] 发布内容已由操作者审核。

本命令只收集证据；不签名、不发布、不上传。
