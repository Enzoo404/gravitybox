# GravityBox 工程架构总览

## 核心定位
GravityBox (`1.4.0`) 是面向 macOS 14+ (Apple Silicon `arm64`) 的轻量级 Google Antigravity 正式版伴侣工具箱，提供**原生 AppKit / Node 后端 / HUD 全链路中英双语界面（跟随系统 / 简体中文 / English）**、零侵入式 IDE 双语热适配与可选纯数据词典热同步（默认关闭，含独立界面汉化开关与官方原生中文自动避让）、自适应原生主题的输入框实时会话遥测 HUD（含 `2.34.0+` BTW 侧边提问分栏、`2.36.0` 浮动输入宿主隔离及单模型上下文缓存复用/压缩行）、SSH 远程窗口零外部 `ssh` 适配、纯本地/SSH 进程实时读取的双周期/多池配额监控（已彻底退役云端直连配额接口并支持「仅手动」零后台刷新、动态识别第三方主力配额池品牌与静默周期快照账本）、一键账号信息隐私遮挡（`#34` 致谢 `@Agonie0v0`）、多账号四阶段原子切换（仅用户确认时事务写入官方 `state.vscdb` 登录行与系统凭据，含删号关联恢复快照清理与失败重试队列、双端本地第三方工具账号自动扫描导入 `#51` 致谢 `@wjf2016`）与同源 `agy` CLI 凭据同步及本地用量统计（`#49` 致谢 `@CodingOX`）、本机 + SSH 源库只读投影写入自有 SQLite 列存索引账本的用量分析（支持区间加权 `tok/s` 速率、「按模型｜按思考档」吸顶切换、官方 5h/本周配额周期筛选与配额满额等效估算、双端日历自定义区间含自然预设、JSON/CSV 导出与周/月自适应趋势，`#35` 致谢 `@Agonie0v0`）与时序计费核算、统一升级前更新弹窗、HTTP/HTTPS 网络代理管理及非破坏性缓存维护；并从 `1.2.1` 起通过 `src/platform/` 与 `windows/` 同仓隔离提供社区共建的 Windows x64 支持（响应 `#17` 致谢 `@dysonkai`；`#27`、`#30`、`#32` 致谢 `@Agonie0v0`、`#50` 致谢 `@wjf2016` 贡献实现，各版本由社区跟进真机验收并由独立 `package-windows.yml` 产出预构建自包含 `.zip` 与 `-setup.exe` 随 Release 附挂，终端用户无需自行构建）。

macOS 官方预构建包目前面向 Apple Silicon（`arm64`）；Intel（`x86_64`）支持按宿主架构从源码在本机完成验证与打包及更新架构保护（`#29`、`#31`，致谢 `@lvyandev`），不进入官方发布工作流。

## 目录与模块分工
- `native/`：macOS 原生 AppKit 前端（常驻菜单栏浮窗 `MenuFloatingPanel`、6 页主控制台 `Overview / Accounts / Usage / Insights / Settings / About`、日历选择器 `DesignDatePicker`、多主机视图 `SshEnvironment.swift`、代理配置与状态探测 `SystemProxy.swift`、`L10n.swift` 本地化运行时、进程守护与自更新校验）
- `src/`：Node 22 / TypeScript 核心后端（CDP 注入控制、应用级双语引擎 `i18n.ts`、纯数据词典热同步 `dictionary-feed.ts`、四阶段切号与同源 `agy` CLI 同步、双周期/多池本地实时配额聚合、`sqlite-worker` 只读投影、区间加权吞吐 `usage-speed.ts`、思考档身份归一 `model-identity.ts`、时序计费与重估、SSH 远程适配 `ssh-context.ts` / `ssh-remote-rpc.ts`、多环境账本增量同步 `remote-usage-sync.ts`、代理注入与覆盖检测 `proxy.ts`、`src/hud/` HUD 引擎与 `cortex-status.ts` 枚举真源、`src/platform/` 跨平台底座与 IPC 服务）
- `windows/`：同仓隔离的 Windows x64 社区共建端，包含原生 Rust Win32 助手（`win-helper/`，提供官方登录态 Credential Manager 读写、PEB 脱敏探测、同句柄无跟随安全文件读取 `fs_owner.rs`、客户端单句柄核验服务端 PID/SID/完整性的 Named Pipe 请求 `pipe.rs`、保护可见窗口的优雅关闭与回收站 `IFileOperation`）与 Tauri 2 / React 19 桌面客户端及托盘面板（`app/`），不计入 macOS 发布指纹
- `runtime/`：注入 Isolated World 的零侵入 DOM 观察引擎（`engine.js`）与双语自适应主题会话遥测 HUD 实例（`hud-manager.js` / `hud-i18n.js` / `hud-instance.js` / `hud-popover.js` / `hud-styles.js`）
- `dict/` & `ui-strings/`：分层词典与基于官方正式版 SHA-256 指纹提取的界面文案基准（覆盖 `2.23.0` ~ `2.38.0`，更高版本提供自适应兼容回退并支持纯数据热同步追新）
- `assets/`：图标、应用级双语语言包（`i18n/en.json` / `i18n/zh-Hans.json`）、实机截图、公开模型目录与时序定价基准（`model-catalog.json` / `pricing-feed.json`）、官方词典提取指纹清单（`ui-extraction-manifest.json`）
- `tools/`：构建（`clean-dist` / `copy-runtime`）、目标架构解析（`native-target.mjs`）、价格同步（`sync-pricing-feed`）、隐私与文档门禁（`check-privacy` / `check-docs` / `release-integrity`）、全量门禁（`verify`）、macOS DMG 打包/冒烟与 Homebrew Cask 生成（`package-mac` / `smoke-test-mac-package` / `homebrew/` / `update-homebrew-cask.mjs`）及独立 Windows 打包、冒烟、一键安装与 Scoop 清单脚本（`package-win.mjs` / `gravitybox-win.nsi` / `smoke-test-win-package.mjs` / `install-win.ps1` / `scoop/` / `update-scoop-manifest.mjs`）
- `test/`：Node 单元与集成测试、中英双语基础/原生测试（`i18n-foundation` / `native-i18n`）、架构构建校验（`release-arch`）、跨平台隔离测试（`windows-platform`）、无头 Chromium 浏览器回归（`test/browser.mjs`）及原生 Swift AppKit 布局断言（`test/native-ui.swift`）

## 双端架构与发布指纹解耦
- **macOS 原生主线（作者主导并实机验收）**：通过 `native/`（Swift 6 / AppKit）与内置 Node 22 通信（Unix Domain Socket IPC），官方预构建面向 `arm64`，同时通过 `tools/native-target.mjs` 支持宿主架构 `x86_64` 本地源码构建与更新架构保护；由 `tools/release-integrity.mjs` 的 `sourceDigest` 严格守卫，Windows 端代码（`windows/` 与 `tools/*win*` 等）**不计入** `sourceDigest`。
- **Windows x64 社区共建端（`@Agonie0v0` 贡献，社区跟进各版本真机验收）**：通过 `src/platform/` 统一收口平台路径/文件系统/Named Pipe IPC（客户端 `win-helper` 核验服务端 PID/SID/完整性，Node 后端校验 `authToken`）/Win32 助手调用，结合 `windows/win-helper` 与 `windows/app` 运行；使用独立 `windowsSourceDigest`、独立 `.github/workflows/ci-windows.yml` 及手动 `package-windows.yml`（生成自包含 `.zip` 与用户级 NSIS `-setup.exe`）——不阻塞日常 macOS PR/CI 与草稿 DMG 构建，正式公开双端 Release 前须由 `release-control.mjs` 核验同提交双端必跑作业全部真实执行、Windows 安装器冒烟通过并绑定附件哈希，真机验收结果随 Release Notes 如实记录。
