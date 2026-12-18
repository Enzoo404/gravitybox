# GravityBox Windows Scoop Bucket 分发说明

维护 Windows x64 便携版 Scoop Manifest 模板与自动同步（独立于 macOS `sourceDigest`）。

## 1. 本地生成与校验

```bash
node tools/update-scoop-manifest.mjs --version <ver> --sidecar 成品/GravityBox-<ver>-win-x64.zip.sha256 --out build/scoop/gravitybox.json
node tools/update-scoop-manifest.mjs --version <ver> --sidecar 成品/GravityBox-<ver>-win-x64.zip.sha256 --out build/scoop/gravitybox.json --check
```

## 2. 发布后自动同步

1. 创建公开仓库 `Enzoo404/scoop-bucket`（含 `bucket/`）。
2. 主仓配置 Fine-grained PAT Secret `SCOOP_BUCKET_TOKEN`（仅 `Enzoo404/scoop-bucket` 的 `Contents: Read and write`）。
3. 启用 [`.github/workflows/sync-scoop-bucket.yml`](../../.github/workflows/sync-scoop-bucket.yml)（源自 [sync-scoop-bucket.yml.example](./sync-scoop-bucket.yml.example)）。
4. 在 GitHub Releases 页面直接点 **Publish release**（`release: published`）或通过 `publish-release.yml` 公开附带 `GravityBox-<ver>-win-x64.zip.sha256` 的正式版（因 `GITHUB_TOKEN` 发布事件不触发下游，由 `publish-release.yml` 经 `workflow_call` 衔接）时，均会自动触发 **Sync Scoop Bucket**（缺 Secret 告警跳过），校验摘要并更新 `bucket/gravitybox.json`；补跑可从 `main` 手动触发 `workflow_dispatch` 传入标签。
