# GravityBox Windows Scoop Bucket 分发说明

本目录维护 Windows x64 便携版的 Scoop Manifest 模板与自动同步工作流示例（严格隔离于 macOS `sourceDigest` 之外）。

## 1. 本地生成与校验 Manifest

在已构建 `成品/GravityBox-<ver>-win-x64.zip.sha256` 后，可直接渲染并校验：

```bash
node tools/update-scoop-manifest.mjs \
  --version <version> \
  --sidecar 成品/GravityBox-<version>-win-x64.zip.sha256 \
  --out build/scoop/gravitybox.json

node tools/update-scoop-manifest.mjs \
  --version <version> \
  --sidecar 成品/GravityBox-<version>-win-x64.zip.sha256 \
  --out build/scoop/gravitybox.json \
  --check
```

## 2. 启用发布后自动同步至 Scoop Bucket

1. 创建公开仓库 `Enzoo404/scoop-bucket`（包含 `bucket/` 目录）。
2. 在主仓库配置最小权限 Fine-grained PAT Secret：`SCOOP_BUCKET_TOKEN`（仅授予 `Enzoo404/scoop-bucket` 的 `Contents: Read and write`）。
3. 确认主仓 [`.github/workflows/sync-scoop-bucket.yml`](../../.github/workflows/sync-scoop-bucket.yml) 已在默认分支启用（源自 [sync-scoop-bucket.yml.example](./sync-scoop-bucket.yml.example)）。
4. 使用 `Publish Accepted Release`（`.github/workflows/publish-release.yml`）公开附挂 `GravityBox-<ver>-win-x64.zip.sha256` 的正式版后，工作流会自动通过 `workflow_call` 衔接运行 **Sync Scoop Bucket**（若未配置 `SCOOP_BUCKET_TOKEN` 会友好告警跳过而不阻断主发布），交叉校验摘要后更新 `bucket/gravitybox.json`；如需补跑或重试，亦可随时从 `main` 手动触发 **Sync Scoop Bucket**（`workflow_dispatch`）并传入正式版标签。
