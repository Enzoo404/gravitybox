<div align="center">
  <a href="https://github.com/Enzoo404/gravitybox">
    <img src="assets/master-1024.png" alt="GravityBox Logo" width="64" height="64" />
  </a>

  <h1>GravityBox — Google Antigravity 2.0 伴侣工具箱</h1>

  <p>
    <strong>面向 Google Antigravity 的零侵入伴侣工具箱（macOS 原生主线 · Windows x64 Preview）</strong><br />
    对话框 HUD · 零改包双语热汉化 · 双周期配额与成本分析 · 多账号安全切换 · 免 TUN 代理转发
  </p>

  <p>
    <a href="./README.md">English</a> &nbsp;|&nbsp; <b>简体中文</b>
  </p>

  <p>
    <a href="https://github.com/Enzoo404/gravitybox/releases/latest"><img src="https://img.shields.io/github/v/release/Enzoo404/gravitybox?style=flat-square&color=2563EB" alt="Latest Release"></a>
    <a href="https://github.com/Enzoo404/gravitybox/releases"><img src="https://img.shields.io/github/downloads/Enzoo404/gravitybox/total?style=flat-square&color=0EA5E9&label=Downloads" alt="Total Downloads"></a>
    <a href="#安装与平台"><img src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Windows-111827?style=flat-square" alt="macOS and Windows"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-10B981?style=flat-square" alt="MIT License"></a>
  </p>

  <p>
    <a href="#核心功能">核心功能</a> ·
    <a href="#对话状态栏-hud">对话状态栏 HUD</a> ·
    <a href="#界面预览">界面预览</a> ·
    <a href="#安装与平台">安装与平台</a> ·
    <a href="#安全与隐私">安全与隐私</a> ·
    <a href="#架构与源码构建">源码构建</a>
  </p>
</div>

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/hero-dark.png" />
    <img src="assets/screenshots/macos/hero.png" alt="GravityBox 主控制台与常驻菜单栏浮窗" width="100%" />
  </picture>
  <sub><em>macOS 原生六页主控制台与菜单栏浮窗（Swift 6 / AppKit，跟随深浅色模式）— Windows x64（Preview）提供覆盖共享核心能力的 Tauri 2 / React 控制台与系统托盘浮窗（配置 OAuth 客户端后另支持浏览器授权登录）</em><br /><a href="#安装与平台">安装方式：Homebrew · Scoop · Releases ↓</a></sub>
</div>

---

## 核心功能

> **100% 本地运行 · 不做 API 反代 · 不篡改 `app.asar` · 不劫持 OAuth · 零遥测**

**GravityBox** 是一款专为 **Google Antigravity** 官方正式版打造的轻量级、零侵入伴侣工具箱。通过 **对话框 HUD**、**菜单栏 / 系统托盘浮窗**（`⌘1/2/3`）与 **六页桌面主控制台**（总览、账号、用量、洞察、设置、关于）三端协同，在不修改官方应用包的前提下，为你提供实时遥测、零改包双语热汉化、配额监控、等效费用核算、安全切号与免 TUN 代理转发（官方登录态仅在你主动确认切号时按事务写入）。

### 为什么选择零侵入方案

<table>
  <thead>
    <tr>
      <th align="left" width="13%">维度</th>
      <th align="left" width="42%">传统做法</th>
      <th align="left" width="45%">GravityBox</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><b>应用包</b></td>
      <td>解包或改写 <code>app.asar</code>（官方每次升级即失效或需重签）</td>
      <td><b>本机回环 CDP 隔离世界</b> — 官方应用包零修改</td>
    </tr>
    <tr>
      <td><b>配额风控</b></td>
      <td>云端接口轮询或协议反代存在账号风控隐患</td>
      <td><b>仅读本机/SSH 官方 <code>language_server</code></b> +「仅手动」零后台刷新</td>
    </tr>
    <tr>
      <td><b>集成形态</b></td>
      <td>汉化补丁、切号器、配额面板、代理脚本与 HUD 分散维护</td>
      <td><b>单个原生应用</b>（macOS Swift 6 / Windows Tauri 2）一站覆盖五大场景</td>
    </tr>
  </tbody>
</table>

<table>
  <thead>
    <tr>
      <th align="left" width="16%">核心功能</th>
      <th align="left" width="84%">能为你解决什么</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><b>对话 HUD</b></td>
      <td>在每个聊天输入框下方嵌入随浅/深色主题自适应的三联遥测条（兼容 BTW 侧边提问分栏），实时展示轮次耗时、吐字速率（<code>tok/s</code>）、Token 总量、KV 缓存命中率、自动压缩次数与上下文水位。</td>
    </tr>
    <tr>
      <td><b>零改包汉化</b></td>
      <td>独立 <b>「Antigravity 界面汉化」</b> 开关与显示语言解耦，运行时零重启切换（内置 <code>2.23.0</code>–<code>2.41.1</code> 已验证词典，<code>2.41.1+</code> 兼容官方 <code>chrome.i18n</code> 目录并支持运行时直读官方 <code>zh-CN</code> 叠层，可选纯数据词典热同步），不改写 <code>app.asar</code>；关闭后自动进入零词典纯 HUD 轻量模式，检测到官方原生中文时亦自动避让，对话正文、提示词、代码块、Diff 与终端全程受保护。</td>
    </tr>
    <tr>
      <td><b>双周期配额</b></td>
      <td>仅从运行中的本机或 SSH 官方 <code>language_server</code> 读取配额（无云端轮询），将 <b>5 小时</b> 滚动限额、<b>每周</b> 限额与独立高阶池拆分展示，支持 <b>「仅手动」零后台刷新</b> 与低配额智能推荐。</td>
    </tr>
    <tr>
      <td><b>切号与脱敏</b></td>
      <td>支持一键保存当前会话、JSON 批量导入导出、自动扫描导入本机第三方工具账号凭据（<code>#51</code>；Windows 端配置 OAuth 客户端后另支持浏览器授权登录）、同源 <code>agy</code> CLI 凭据同步、<code>⇧⌘M</code> / <code>Ctrl+Shift+M</code> 一键界面脱敏（覆盖卡片/SSH 环境标签/弹窗/报错/Toast/辅助功能与明细导出），以及四阶段原子切号（含删号恢复快照清理与失败重试）和保护可见窗口的安全重启。</td>
    </tr>
    <tr>
      <td><b>费用与速率</b></td>
      <td>对官方源库只读投影并写入 GravityBox 自有 SQLite 账本（覆盖桌面端与同源 <code>agy</code> CLI 会话，<code>#49</code>），核算等效 API 费用（可选同步公开定价表），支持区间加权输出速率（<code>tok/s</code>）、<b>「按模型｜按思考档」</b> 模型明细切换、官方 <b>5h / 本周配额周期</b> 筛选与 <b>100% 满额等效估算</b>、自然日历预设及 JSON/CSV 请求明细导出（<code>#35</code>）。</td>
    </tr>
    <tr>
      <td><b>本地洞察与年度回顾</b></td>
      <td>主控制台独立第 6 页「洞察」，提供 8 张 Bento 卡片（<b>开发画像</b>、<b>模型偏好</b>、<b>算力账单</b>、<b>缓存效率</b>、<b>额度价值</b>、<b>编码节律</b>、<b>会话深度与单轮耗时</b>、<b>生成速度</b>）、交互详情弹窗与统一「分享」菜单（离线 PNG 导出与剪贴板复制），以及基于本地 Orbit 海报引擎的 <b>年度回顾</b> 3:4 纵向画廊与 6 幕全景长卷（全程本地 Zero-PII 核算）。</td>
    </tr>
    <tr>
      <td><b>免 TUN 代理</b></td>
      <td>支持关闭、跟随系统或手动配置 <code>http(s)://</code> 代理（含 Shell 覆盖冲突检测）；按白名单清理无状态缓存至 macOS 废纸篓或 Windows 回收站（按系统回收站还原；Windows 回收站不可用时回退至应用内 <code>maintenance-trash</code> 并支持应用内一键还原）。</td>
    </tr>
    <tr>
      <td><b>SSH 远程</b></td>
      <td>经本机 CDP 直接适配 Antigravity <code>2.33.0+</code> SSH 远程窗口（不调用外部 <code>ssh</code>），提供双语界面、实时 HUD、<code>本机 / SSH: &lt;host&gt;</code> 隔离配额及增量合账分析。</td>
    </tr>
  </tbody>
</table>

---

## 对话状态栏 (HUD)

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hud/hud-dark.png" />
    <img src="assets/screenshots/hud/hud.png" alt="IDE 对话状态栏与向上展开卡片" width="94%" />
  </picture>
</div>

<br />

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hud/hud-capsules-dark.png" />
    <img src="assets/screenshots/hud/hud-capsules.png" alt="IDE 输入框下方三枚常驻 HUD 胶囊特写" width="82%" />
  </picture>
</div>

| 位置 | 示例读数 | 说明 |
| :--- | :--- | :--- |
| **1. 对话与速度** | 灰 / 实心蓝 / 呼吸蓝圆点 + `3 轮 · 本轮 18s · 90 tok/s · 2` | 状态灯指示当前前台活动（**灰** 空闲/仅后台运行，**实心蓝** 思考/输出，**呼吸蓝** 工具调用），右侧展示轮次、当前轮耗时、吐字速度及并行子智能体数。 |
| **2. Token 与缓存** | `58.6M tok · 缓存命中 97%` | 当前会话（含关联子智能体）累计 Token 消耗与输入缓存复用比例。 |
| **3. 上下文水位** | 压缩徽章 (`1` / `2` / `3+`) + `Hydrogen` + 进度条 (`66%`) | 发生自动压缩后显现徽章；右侧显示当前模型简称与上下文水位（未返回精确容量时带 `~` 按参考上限估算）。 |

悬停或点击任意胶囊可向上展开明细卡片（`Esc` 或点击空白处收起）：

<table>
  <tr>
    <td width="33.3%" align="center">
      <b>对话统计</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hud/hud-card-session-dark.png" />
        <img src="assets/screenshots/hud/hud-card-session.png" alt="对话统计明细卡片" width="100%" />
      </picture>
    </td>
    <td width="33.3%" align="center">
      <b>Token 用量</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hud/hud-card-tokens-dark.png" />
        <img src="assets/screenshots/hud/hud-card-tokens.png" alt="Token 用量明细卡片" width="100%" />
      </picture>
    </td>
    <td width="33.3%" align="center">
      <b>当前上下文</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hud/hud-card-context-dark.png" />
        <img src="assets/screenshots/hud/hud-card-context.png" alt="当前上下文与曾用模型上下文卡片" width="100%" />
      </picture>
    </td>
  </tr>
</table>

<details>
<summary>卡片指标补充与编排器上下文追踪</summary>

- **对话统计**：拆分模型与工具累计耗时（合并并行工具重叠时间），展示全局平均与最近一步 TTFT / TPS 及子智能体运行步数。
- **Token 用量**：细分为未缓存输入、缓存读取、缓存写入与输出（支持时拆分 `思维链 / 回复`），按当时费率折算等效 API 费用（含未定价模型显示 `≥ $X`）与缓存节省。
- **当前上下文**：单行标题融合当前模型名与角色徽章（`规划` / `执行`），展示双色进度条（缓存复用 vs. 新增输入）、本步缓存复用、上下文压缩次数、本步输出、模型历史峰值及统一 **曾用模型上下文** 列表（在截断/回退场景下保留历史编排器角色）。

</details>

---

## 界面预览

> *以下截图摄于已实机验收的 macOS 原生端（Swift 6 / AppKit）。Windows x64 (Preview) 提供覆盖共享核心能力的六页控制台（总览 · 账号 · 用量 · 洞察 · 设置 · 关于）与系统托盘面板（各版本验收状态见 [`CHANGELOG.md`](./CHANGELOG.md)）。*

<table>
  <tr>
    <td width="50%" align="center">
      <b>总览</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-overview.png" />
        <img src="assets/screenshots/macos/overview.png" alt="GravityBox 总览看板" width="100%" />
      </picture>
    </td>
    <td width="50%" align="center">
      <b>账号</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-accounts.png" />
        <img src="assets/screenshots/macos/accounts.png" alt="GravityBox 账号管理" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <b>用量与费用</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-usage.png" />
        <img src="assets/screenshots/macos/usage.png" alt="GravityBox 用量明细" width="100%" />
      </picture>
    </td>
    <td width="50%" align="center">
      <b>洞察</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-insights.png" />
        <img src="assets/screenshots/macos/insights.png" alt="GravityBox 洞察" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <b>设置</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-settings.png" />
        <img src="assets/screenshots/macos/settings.png" alt="GravityBox 偏好设置" width="100%" />
      </picture>
    </td>
    <td width="50%" align="center">
      <b>关于与更新</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-about.png" />
        <img src="assets/screenshots/macos/about.png" alt="关于与更新" width="100%" />
      </picture>
    </td>
  </tr>
</table>

<details>
<summary>展开更多截图：常驻菜单栏浮窗、存储与维护、关于页面</summary>
<br />
<table>
  <tr>
    <td width="33.3%" align="center">
      <b>菜单栏 · 用量</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-menubar.png" />
        <img src="assets/screenshots/macos/menubar.png" alt="菜单栏用量浮窗" width="100%" />
      </picture>
    </td>
    <td width="33.3%" align="center">
      <b>菜单栏 · 配额</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-menubar-quota.png" />
        <img src="assets/screenshots/macos/menubar-quota.png" alt="菜单栏配额浮窗" width="100%" />
      </picture>
    </td>
    <td width="33.3%" align="center">
      <b>菜单栏 · 账号</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-menubar-accounts.png" />
        <img src="assets/screenshots/macos/menubar-accounts.png" alt="菜单栏账号浮窗" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <b>存储与维护（废纸篓清理与原位还原）</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-maintenance.png" />
        <img src="assets/screenshots/macos/maintenance.png" alt="存储与维护弹窗" width="90%" />
      </picture>
    </td>
    <td align="center">
      <b>关于与更新</b><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/macos/dark-about.png" />
        <img src="assets/screenshots/macos/about.png" alt="关于与更新" width="100%" />
      </picture>
    </td>
  </tr>
</table>
</details>

---

## 安装与平台

需配合官方正式版 **Antigravity** 使用（已验证 `2.23.0`–`2.41.1`，更高版本自动自适应兼容；各版本 Windows 验收状态见 [`CHANGELOG.md`](./CHANGELOG.md)）。

**macOS 14+ (Apple Silicon)** — Homebrew Cask（或从 [Releases](https://github.com/Enzoo404/gravitybox/releases/latest) 下载 `arm64.dmg`；开源版采用本地签名，首次运行前执行一次 `xattr -cr` 放行 Gatekeeper）：
```bash
brew install --cask enzoo404/tap/gravitybox
xattr -cr /Applications/GravityBox.app
```

**Windows 10/11 (x64 · Preview)** — Scoop 便携包（或从 [Releases](https://github.com/Enzoo404/gravitybox/releases/latest) 下载 `-setup.exe` / `.zip`；需系统 WebView2 运行时）：
```powershell
scoop bucket add enzoo404 https://github.com/Enzoo404/scoop-bucket
scoop install gravitybox
```

<details>
<summary>备选方式：PowerShell 安装脚本与 SmartScreen 放行说明</summary>

如需先审阅再执行，可先下载 [`tools/install-win.ps1`](https://github.com/Enzoo404/gravitybox/blob/main/tools/install-win.ps1) 查看内容，或直接从 [Releases](https://github.com/Enzoo404/gravitybox/releases/latest) 获取附带 `.sha256` 校验的 `.zip` / `-setup.exe`。直接运行脚本命令如下：

```powershell
irm https://raw.githubusercontent.com/Enzoo404/gravitybox/main/tools/install-win.ps1 | iex
```

开源版未做商业代码签名，首次弹出 Windows Defender SmartScreen（“Windows 已保护你的电脑”）时点击 **更多信息 → 仍要运行** 即可。

</details>

- **macOS (Intel `x86_64`)**：仅支持本机源码构建 — 需 Node 22 与 Xcode CLT（未装 Chrome 时先运行 `node tools/setup-test-browser.mjs`），再执行 `npm ci && npm run package:mac`。
- **连接、升级与卸载**：从 **GravityBox** 内打开 Antigravity（若已从外部启动且未开调试端口，点击 **「安全重启以连接」** 即可优雅重连）。升级保留本地数据（macOS 位于 `~/Library/Application Support/GravityBox`，Windows 位于 `%APPDATA%\GravityBox`）；卸载不会影响官方 Antigravity 文件。

---

## 安全与隐私

<table>
  <thead>
    <tr>
      <th align="left" width="16%">安全原则</th>
      <th align="left" width="84%">工程实现</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><b>零遥测外联</b></td>
      <td>无第三方统计、云端配额直连或协议桥接；<b>模型定价同步</b>与<b>纯数据词典热同步</b>默认关闭且仅拉取纯数据（绝不下发可执行代码）；<b>更新检查</b>默认关闭且仅拉取 Release 元数据，仅在用户主动触发或启用自动下载时才下载经 SHA-256 校验的 <code>.dmg</code> / <code>-setup.exe</code> 安装包；配额设为「仅手动」时零后台轮询。</td>
    </tr>
    <tr>
      <td><b>不改官方包</b></td>
      <td>仅通过本机回环（<code>127.0.0.1</code>）CDP 隔离世界运行，绝不解包、篡改或重签名 Antigravity；用量分析对官方源库只读投影，仅在用户主动确认切号时按事务写入官方 <code>state.vscdb</code> 登录行与系统凭据。</td>
    </tr>
    <tr>
      <td><b>隔离与保护</b></td>
      <td>输入框、对话正文、代码块、Diff、CSV 视口、LSP 引用、Notebook 与终端输出受保护；双端本地账号池（<code>accounts/&lt;id&gt;.json</code>）均保存在用户数据目录下（macOS <code>0600</code>，Windows 当前用户目录权限；文件系统权限不等于加密），官方登录态分别由 macOS Keychain 与 Windows 凭据管理器（2560B 守卫与清零）读写；Windows IPC 由客户端助手（<code>win-helper</code>）单句柄核验服务端 PID/SID/完整性后发送 256-bit <code>authToken</code>，Node 后端校验该 Token，并配合严格 Tauri CSP。</td>
    </tr>
    <tr>
      <td><b>脱敏与清理</b></td>
      <td>一键脱敏界面昵称、邮箱、SSH 环境标签、弹窗提示、辅助功能标签与请求明细 JSON/CSV 导出（<code>⇧⌘M</code> / <code>Ctrl+Shift+M</code>）；删号清理已完成的关联恢复快照，若因中断事务或写入异常暂未完成则持久化待清理队列并在界面明确提示、后续自动重试；缓存清理默认移入系统废纸篓 / 回收站（<code>IFileOperation</code>，系统侧还原），Windows 回收站不可用时回退至应用内 <code>maintenance-trash</code> 支持应用内还原。详见 <a href="./SECURITY.md"><code>SECURITY.md</code></a>。</td>
    </tr>
  </tbody>
</table>

---

## 架构与源码构建

<details>
<summary>查看系统架构图</summary>

```mermaid
flowchart LR
  UI["桌面前端<br/>macOS: Swift 6 / AppKit · Win: Tauri 2 / React"] <-->|"macOS: UDS · Win: 客户端 SID 核验 Named Pipe + authToken"| Core["核心引擎 (Node 22 / TypeScript)<br/>四阶段切号 · SQLite 账本 · 配额融合"]
  Core -->|"本机回环 CDP (零改包)"| IDE["官方正式版 Antigravity<br/>界面热汉化 · 对话状态栏 HUD"]
  Core -->|"只读分析 · 确认切号写入 · 废纸篓/回收站"| Local["本机数据与凭据<br/>macOS App Support / Keychain · Win %APPDATA% / 凭据管理器"]
```

</details>

<details>
<summary>从源码构建与仓库目录结构（macOS / Windows）</summary>

<p>
  <a href="https://github.com/Enzoo404/gravitybox/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Enzoo404/gravitybox/ci.yml?branch=main&style=flat-square&logo=github&label=macOS%20CI" alt="macOS CI Status"></a>
  <a href="https://github.com/Enzoo404/gravitybox/actions/workflows/ci-windows.yml"><img src="https://img.shields.io/github/actions/workflow/status/Enzoo404/gravitybox/ci-windows.yml?branch=main&style=flat-square&logo=github&label=Windows%20CI" alt="Windows CI Status"></a>
</p>

依赖 **Node.js `>=22.15.0 <23`**，macOS 需 **Xcode Command Line Tools**（运行 `verify` / `package:mac` 浏览器回归另需已安装 **Google Chrome** 或先执行 `node tools/setup-test-browser.mjs`），Windows 需 **Rust + MSVC + WebView2**（构建 `.exe` 安装包另需 NSIS）。完整研发与发布规范见 [`CONTRIBUTING.md`](./CONTRIBUTING.md) 与 [`PROJECT.md`](./PROJECT.md)。

```bash
git clone https://github.com/Enzoo404/gravitybox.git && cd gravitybox && npm ci
npm test                # 编译 TS、校验价格资产并运行单元/集成测试
npm run check:arch      # 架构棘轮门禁（0 循环依赖、0 显式 any、单文件 <=800 行、runtime checkJs）
npm run verify          # 全量发布门禁（隐私 + 架构 + TS + 单测 + 无头浏览器 E2E + Swift -O + 词典门禁）
npm run package:mac     # 按本机 macOS 架构（arm64 / x86_64）构建 .app 与 .dmg
npm run test:win        # 运行后端快测 + Win32 助手与 Tauri Rust 测试（Windows）
npm run package:win     # 构建 Windows 自包含 .zip（附加 --installer 生成 NSIS .exe）
```

```text
gravitybox/
├── native/       # Swift 6 / AppKit 六页主控制台、MenuFloatingPanel、年度回顾、双语运行时与更新器（macOS）
├── src/          # 模块化 Node 22 / TypeScript 核心引擎（accounts/、controller/、hud/、insights/、ipc/、poster/、usage/、platform/、upstream/）
├── windows/      # 同仓隔离的 Windows x64 客户端（win-helper Rust Win32 助手 + Tauri 2 / React 桌面端）
├── runtime/      # CDP 注入脚本（DOM 增量翻译、保护守卫与双语 Telemetry HUD，受 checkJs 约束）
├── dict/         # 分层词典与本地覆盖配置
├── ui-strings/   # 各受支持正式版官方界面文案快照（2.23.0 – 2.41.1）
├── assets/       # 图标、i18n 语言包、模型目录、时序价格表与 Retina 实机截图
├── test/         # 按领域整合的单元/集成、无头 Chromium 回归、跨平台隔离及原生 Swift UI 测试套件
└── tools/        # 完整性、架构/隐私/文档/海报审计门禁、打包冒烟与发版准备脚本
```

</details>

---

## 常见问题

<details>
<summary><b>为什么切号前需要先退出 Antigravity？</b></summary>

Antigravity 运行时会持续持有 `state.vscdb` 与认证文件锁。GravityBox 默认先确认优雅退出并保护可见窗口（绝不在后台静默强杀；Windows 端仅在用户显式确认且复核无可见顶层窗口后，才允许终止残留的无窗口后台进程），再通过四阶段快照事务写入官方 `state.vscdb` 登录行、系统凭据与同源 `agy` 配置。提交前明确失败会自动原位回滚；若提交结果不确定或外部状态已被改动，会暂停覆盖并保留恢复日志，供你在「账号」页核对与恢复。

</details>

<details>
<summary><b>只想开启输入框 HUD，不汉化 Antigravity 可以吗？</b></summary>

可以。**显示语言**与**界面汉化**已独立解耦：前往 **设置 → Antigravity 增强** 直接关闭 **Antigravity 界面汉化** 即可，无需把 GravityBox 切成英文；关闭后进入零词典冷启动的纯 HUD 轻量模式，且当 Antigravity 自身已启用官方原生中文时也会自动避让为纯 HUD 模式。

</details>

<details>
<summary><b>Antigravity 2.0 升级后，零改包汉化为什么不用重打 <code>app.asar</code> 补丁？</b></summary>

GravityBox 仅通过本机回环（`127.0.0.1`）CDP 隔离世界在运行期完成界面翻译，官方应用包与 `app.asar` 零修改。内置已验证词典覆盖 `2.23.0`–`2.41.1`，遇到新版会自动进入自适应兼容模式；开启 **设置 → 刷新与同步 → 自动同步汉化词典**（默认关闭）后，还可在不升级客户端的情况下热同步纯数据词典。

</details>

<details>
<summary><b>Antigravity <code>2.33.0+</code> 提示「未开启调试端口」（<code>--remote-debugging-port=0</code>）怎么办？</b></summary>

新版 Antigravity 从外部直接启动时默认不再开启本地调试端口。建议点击 GravityBox 左下角 **「打开 Antigravity」**（或开启 **设置 → 启动时自动打开 Antigravity**）；若已从外部启动，直接点击总览页横幅的 **「安全重启以连接」** 即可优雅重启重连（绝不后台静默强杀可见窗口；Windows 端结束残留无窗口后台进程需经你显式确认）。

</details>

<details>
<summary><b>如何不开 TUN 模式，单独给 Antigravity 配置 HTTP/HTTPS 代理？</b></summary>

前往 **设置 → 代理转发（免 TUN）**，选择 **跟随系统代理** 或 **手动配置**（`http(s)://主机:端口`）。GravityBox 会直接为 Antigravity 注入代理环境变量并检测 Shell 覆盖冲突，无需开启全局 TUN 模式。

</details>

<details>
<summary><b>多账号切换支持同步 <code>agy</code> CLI 凭据吗？配额监控会触发云端风控吗？</b></summary>

支持非侵入同步已存在的同源 `agy` CLI 凭据（并与 `@google/gemini-cli` 严格隔离）。同时 GravityBox 已彻底移除 `cloudcode-pa` 云端配额直连，所有配额均只从运行中的本机或 SSH 官方 `language_server` 进程读取，并支持真正的 **「仅手动」零后台刷新**。

</details>

<details>
<summary><b>首次打开遇到 macOS Gatekeeper 拦截或 Windows SmartScreen 提示怎么处理？</b></summary>

开源发行版未做商业公证或商业代码签名：macOS 安装或更新后执行一次 `xattr -cr /Applications/GravityBox.app` 即可放行；Windows 首次运行若弹出 SmartScreen 提示，点击 **更多信息 → 仍要运行** 即可。所有正式包均附带 `.sha256` 校验文件。

</details>

---

## 参与贡献、致谢与开源协议

请阅读 [`CONTRIBUTING.md`](./CONTRIBUTING.md)、[`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)、[`SECURITY.md`](./SECURITY.md) 与 [`CHANGELOG.md`](./CHANGELOG.md)，欢迎在 [GitHub Issues](https://github.com/Enzoo404/gravitybox/issues) 提交讨论。

**致谢**：贡献者 `@Agonie0v0`、`@lvyandev`、`@dysonkai`、`@Allenbayern`、`@willingning-coder`、`@YangFuting`、`@MongoRolls`、`@CodingOX`、`@wjf2016`、`@huaxu0098` 及 [`CHANGELOG.md`](./CHANGELOG.md) 中所有参与共建的开发者 · 感谢 [LINUX DO](https://linux.do/) 社区提供技术交流与开源分享平台。

<p align="center">
  <sub>基于 <a href="./LICENSE">MIT License</a> 开源 · 第三方许可见 <a href="./THIRD_PARTY_NOTICES.md">THIRD_PARTY_NOTICES.md</a> · 与 Google、Apple 或 Microsoft 官方无从属或背书关系。</sub>
</p>
