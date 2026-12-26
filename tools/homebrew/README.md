# GravityBox Homebrew Tap 维护指南 (`Enzoo404/homebrew-tap`)

面向 **Apple Silicon (`arm64`) macOS 14+**，保存 Cask 模板、生成脚本与 Actions 同步说明。

## 1. 初始化 Tap（一次性）

1. 新建公开仓库 `Enzoo404/homebrew-tap`（初始化 `README.md`）。
2. 生成首版 `Casks/gravitybox.rb` 并推送至 `main`：
   ```bash
   node tools/update-homebrew-cask.mjs \
     --manifest 成品/release-manifest.json \
     --sidecar 成品/GravityBox-<version>-arm64.dmg.sha256 \
     --out /path/to/homebrew-tap/Casks/gravitybox.rb
   cd /path/to/homebrew-tap && git add Casks/gravitybox.rb && git commit -m "feat(gravitybox): add <version> cask" && git push origin main
   ```
3. 本机验证：
   ```bash
   brew tap enzoo404/tap && brew audit --cask enzoo404/tap/gravitybox
   brew install --cask enzoo404/tap/gravitybox && xattr -cr /Applications/GravityBox.app
   ```

## 2. 自动同步工作流

1. 创建最小权限 Fine-grained PAT（仅 `Enzoo404/homebrew-tap` 的 `Contents: Read and write`），存入主仓 Actions Secret `HOMEBREW_TAP_TOKEN`。
2. 启用主仓 [`.github/workflows/sync-homebrew-tap.yml`](../../.github/workflows/sync-homebrew-tap.yml)。
3. 在 GitHub Releases 页面直接点 **Publish release**（`release: published`）或通过 `publish-release.yml` 公开正式版（`workflow_call`）时，均会自动触发 **Sync Homebrew Tap**（缺 Token 时告警跳过不阻断发布），交叉校验 `release-manifest.json` 与 `.sha256` 后更新 Cask；补跑可手动 `workflow_dispatch` 传入正式版 `tag`。

## 3. 卸载与数据保留

- `brew upgrade/uninstall --cask gravitybox`：退出 `local.gravitybox.app`、停 `local.gravitybox.lifecycle` LaunchAgent 并替换/移除 `.app`，**完整保留 `~/Library/Application Support/GravityBox`**。
- `brew uninstall --cask --zap gravitybox`：额外清除配置、缓存、LaunchAgent plist、偏好与窗口状态。
