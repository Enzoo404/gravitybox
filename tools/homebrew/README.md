# GravityBox Homebrew Tap 维护指南 (`Enzoo404/homebrew-tap`)

本目录保存 GravityBox 的 Homebrew Cask 模板、自动生成脚本与 GitHub Actions 同步工作流草案，面向 **Apple Silicon (`arm64`) macOS 14+**。

---

## 一、创建 `Enzoo404/homebrew-tap` 仓库（一次性）

1. 在 GitHub 新建公开仓库 `Enzoo404/homebrew-tap`（勾选初始化 `README.md`）。
2. 在 GravityBox 主仓发版产出 `成品/GravityBox-<ver>-arm64.dmg.sha256`（或 `成品/release-manifest.json`）后，运行脚本生成首版 Cask 文件：
   ```bash
   node tools/update-homebrew-cask.mjs \
     --manifest 成品/release-manifest.json \
     --sidecar 成品/GravityBox-<version>-arm64.dmg.sha256 \
     --out /path/to/homebrew-tap/Casks/gravitybox.rb
   ```
3. 在 `homebrew-tap` 仓库提交并推送 `Casks/gravitybox.rb`：
   ```bash
   cd /path/to/homebrew-tap
   git add Casks/gravitybox.rb
   git commit -m "feat(gravitybox): add <version> cask"
   git push origin main
   ```
4. 本机验证 Tap 语法与安装：
   ```bash
   brew tap enzoo404/tap
   brew audit --cask enzoo404/tap/gravitybox
   brew install --cask enzoo404/tap/gravitybox
   xattr -cr /Applications/GravityBox.app
   ```

---

## 二、配置工作流同步

1. 在 GitHub 创建一个 **Fine-grained Personal Access Token**：
   - **Repository access**：仅选择 `Enzoo404/homebrew-tap`（最小权限原则）。
   - **Permissions**：`Contents` → `Read and write`（其余全部保持 `No access`）。
2. 在主仓 `Enzoo404/gravitybox` 的 **Settings → Secrets and variables → Actions** 中新增 Secret：`HOMEBREW_TAP_TOKEN`。
3. 确认主仓 `.github/workflows/sync-homebrew-tap.yml` 已在默认分支启用。
4. 使用 `Publish Accepted Release`（`.github/workflows/publish-release.yml`）公开正式版后，工作流会自动通过 `workflow_call` 衔接运行 **Sync Homebrew Tap**（若未配置 `HOMEBREW_TAP_TOKEN` 会友好告警跳过而不阻断主发布）。同步过程会交叉校验 `release-manifest.json` 与 DMG `.sha256` 摘要，再更新 Tap 的 Cask；如需补跑或重试，亦可随时从主仓 Actions 手动触发 `workflow_dispatch` 传入正式版 `tag`。

---

## 三、卸载与数据保留约定

- `brew upgrade --cask gravitybox` / `brew uninstall --cask gravitybox`：退出 `local.gravitybox.app`、停止 `local.gravitybox.lifecycle` LaunchAgent 并替换/移除 `/Applications/GravityBox.app`，**完整保留 `~/Library/Application Support/GravityBox` 中的账号与用量账本**。
- `brew uninstall --cask --zap gravitybox`：额外清理配置、缓存、LaunchAgent plist、偏好与窗口状态目录。
