# Studio

`/app/studio/` 是 CVS 的全栈创作工作台，由 `cvs ui` / `cvs studio` 启动。

## 六个面板

- **素材库**：Openverse / Wikimedia Commons / Picsum / 本地 assets 搜索与导入。
- **图像实验室**：Pollinations（无 key）、OpenAI-compatible、Replicate、ComfyUI。
- **调色台**：12 套专业预设、可组合滤镜栈、Canvas 实时预览、写入 `spec.look.filters`；支持导入 `.cube` LUT，并记录作者、来源、许可与再分发标记。

## LUT 许可

导入 LUT 默认只用于当前项目，不会自动进入 CVS 默认预设库。只有勾选“允许再分发”并选择明确开放许可（MIT / CC0 / CC BY / 自定义）时，才允许把 LUT 标记为可再分发。未知许可或“保留所有权利”不能标记为可再分发。内置 12 套预设均为 CVS 原创、MIT。
- **视频实验室**：FFmpeg 静帧转 motion clip；可选 Replicate / ComfyUI。
- **流程编排**：brief → 分镜 → 提示词 → 素材查询 → spec → DAG。
- **AI 助手（BYO-LLM，默认关闭）**：只产出 typed spec ops（set/merge/delete，白名单根字段），先显示 before→after diff 再应用；应用到项目走自动保存与撤销栈，不直接写文件。配置 CVS_LLM_BASE_URL / CVS_LLM_MODEL / CVS_LLM_API_KEY（本地 Ollama 可免 key；CVS_LLM_PROVIDER=anthropic|ollama 可选）后重启生效。

## Provider 环境变量

```bash
CVS_IMAGE_PROVIDER=pollinations
CVS_VIDEO_PROVIDER=motion
CVS_OPENAI_BASE_URL=https://api.openai.com/v1
CVS_OPENAI_API_KEY=...
CVS_REPLICATE_API_TOKEN=...
CVS_REPLICATE_IMAGE_MODEL=owner/model:version
CVS_REPLICATE_VIDEO_MODEL=owner/model:version
CVS_COMFYUI_URL=http://127.0.0.1:8188
CVS_COMFYUI_WORKFLOW=path/to/workflow.json
```

默认路径不需要 key：开放素材库、Pollinations 生图、FFmpeg motion 视频均可直接使用。

## CLI

```bash
cvs studio
cvs flow plan --brief "30 秒赛博产品发布片" --duration 30 --out workflow.json
cvs flow validate workflow.json
```
