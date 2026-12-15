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
4. 正式 Release 附挂 `GravityBox-<ver>-win-x64.zip.sha256` 后，可同步校验并更新 `bucket/gravitybox.json`。默认 `GITHUB_TOKEN` 发布产生的 `release: published` 事件不会触发下游工作流。请从 `main` 手动运行 **Sync Scoop Bucket**（`workflow_dispatch`）并填写标签，或为公开 Release 的工作流配置可触发工作流、具备最小所需权限的自定义 PAT。
