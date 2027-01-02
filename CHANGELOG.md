# 更新日志 (Changelog)

本项目的所有重要变更均记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本 (Semantic Versioning)](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [1.4.6] - 2027-01-02

### Added
- **关于页官网与赞助入口整合及交互式官网重建（PR `#252`、`#255`）**：双端「关于」页新增官网与赞助快捷入口并统一 2×2 卡片排布；重建交互式双语多主题项目官网，并强化弱网与降级容错表现。

### Changed
- **SQLite v3 账本、洞察与年度回顾大幅提速（PR `#249`、`#256`、`#262`、`#263`、`#267`、`#268`）**：
  - 新增账本部分索引、会话 `GROUP BY` SQL 下推与游标分页直达，统一三处 SQL 定价探针与预分类水位线；在冷账本或未定价写入后自动通过轻量数组扫描修复缺失 `rate_locks`，持续保留 SQL 下推快车道，避免退化为全量 JS 扫描。
  - 洞察与年度回顾改用批量 `json_each` 预窗口探针（≤90,000 行延后至流后复用扫描）、单次求值会话排序键与按模式收窄 SQL 投影列，同时消除年报/洞察累加器每事件重复解析与热循环缓存抖动，显著降低大账本查询与 GC 耗时。
- **测试可靠性与工程护栏升级（PR `#250`、`#251`、`#264`、`#265`、`#266`、`#269`）**：核心覆盖率棘轮扩展至 30 个域 / 104 个模块，补齐 Windows 回归与 macOS `--darwin` 门禁清单，消除 2027 年日期边界与异步清理竞态，并清理三端退役代码与死导出。

### Fixed
- **macOS 与 Windows 双端离线、重连与异常恢复全面加固（PR `#248`、`#257`、`#258`、`#260`、`#261`、`#270`、`#271`）**：
  - **macOS 原生端**：账号页、定价同步、用量明细、额度估算、洞察页与菜单栏全面同步后端连接态；离线时禁用依赖后端的操作并优先展示离线状态与重连引导，重连后自动恢复或重试；修复后台静默检查更新误关已打开的更新弹窗、关于页过期限流文案未刷新、年度回顾二阶段失败回滚与纯 SSH 场景隐私开关同步问题。
  - **Windows 桌面端**：定价同步、额度估算、用量明细、账号页、托盘账号页与缓存维护弹窗全面补齐离线禁用、内联重连引导与重连自动恢复（保留本地打开目录与「在资源管理器中显示」离线可用），断连时保留已加载表格与已同步状态头；对齐托盘与总览页配额告警去重（支持结转抑制与 Argon/Carbon 前缀剥离去重），修复应用内更新空闲复位、语言切换回滚与错误态恢复问题。
- **安全、SSH 远端、切号与 Windows 原生助手加固（PR `#253`、`#254`、`#255`、`#256`、`#259`）**：切号预检固定目标账号身份防并发错切，远端来源复核强制校验预期 Origin 并修复远端 HUD 时钟漂移与 inode 变更缓存失效；Windows `win-helper` 强化 Medium-IL 完整性与句柄路径校验、防 PID 复用与输出上限保护，隔离 PNG 批量清理并强化内联 URL 脱敏。

## [1.4.5] - 2026-12-25

### Added
- **Antigravity `2.43.1` 原生中文 HUD 适配与双端交互完善（PR `#220`、`#226`、`#228`、`#237`）**：完整适配 Antigravity `2.43.1` 原生中文界面下的对话状态栏 HUD 识别与稳定固定弹窗提示，并补充 Windows Tauri Rust 壳层全量中英双语本地化。
- **双端用量日志按对话分组与下钻（PR `#207`、`#208`、`#210`、`#216`）**：macOS 与 Windows 用量日志弹窗新增按对话聚合分组视图、单对话明细下钻与一键返回胶囊；接入对话分组缓存与按模型映射/远端注册表/界面语言自动失效机制，确保筛选与跨语言切换时结果一致。

### Changed
- **退役第三方界面汉化、词典与热同步并刷新官网（PR `#225`、`#235`、`#237`、`#239`）**：随着 Antigravity 官方已全量稳定支持原生中文，彻底移除第三方界面汉化、词典与热同步模块及过时文案，全量去工程术语润色双语文案，并基于最新界面重建官网全套截图与零遥测安全响应头策略。
- **SQLite v3 账本、CDP 与原生渲染性能优化（PR `#205`、`#210`、`#215`、`#222`、`#226`、`#229`）**：引入标准 4/5 周期 SQL 下推、无过滤大账本 `NOT INDEXED` 守卫、流式 `created_seq` 投影与批量化写锁首事件查询；并行化 CDP 目标同步并减少 HUD DOM 重排；macOS 洞察详情图表 `CVDisplayLink` 改为按需门控并缓存活动日历与热力图，消除悬停 120Hz 冗余重绘。
- **跨平台交互、无障碍与发版供应链加固（PR `#201`–`#204`、`#206`、`#208`、`#212`、`#213`、`#215`、`#216`、`#227`、`#231`、`#239`）**：Windows 端将 Modal 与 Toast 挂载至 `document.body` 并启用 `#root` `inert` 锁定及按页滚动隔离；双端统一紧凑配额摘要、键盘焦点环/无障碍导航与更新弹窗状态；发版与门禁链强化至 22 个核心覆盖率棘轮域、固定 SHA-256 NSIS 3.11、严格外部安全审计及 Homebrew/Scoop `main` 守卫与 SLSA 证明验签。

### Fixed
- **三端安全、代理、账本迁移与缓存恢复稳定性修复（PR `#208`、`#209`、`#211`、`#214`、`#216`、`#221`、`#223`、`#224`、`#232`、`#234`、`#239`）**：
  - **缓存恢复与 SQLite `v2 → v3` 迁移**：大缓存目录（超过 4 MiB 或 5,000 条）改用流式全量目录清单摘要以支持一键完整校验与恢复，并加固 Schema v2 恢复与切号回滚路径白名单；修复历史 `v2` 账本缺失 `total_tokens`、无 `AUTOINCREMENT` 序列及非法数值导致的迁移阻塞与 0 字节 WAL 占位误失效问题。
  - **SSH 远端防伪、IPC 隔离与网络防护**：强制所有远端 SSH 窗口执行隔离世界 `/main.js` SHA-256 防伪核验与进程启动时间窗校验；为轻量只读 `status`/`account_list` 预留独立 IPC 快车道并收敛信号退出超时；阻断重定向 HTTPS→HTTP 协议降级与 OAuth 重定向；消除海报昵称正则二次方回溯并统一剥离重复 `@` 署名。
  - **macOS 与 Windows 端交互与契约修复**：修复 macOS 重命名弹窗失焦/点取消误提交、活跃维护清理期间 `Cmd+Q` 提前关闭进度弹窗、下载/安装失败隐藏重试入口、主线程同步算 DMG 哈希与年度回顾 3:4 海报左偏；修复 Windows Named Pipe 吞掉 `ok: false` 结构化 `errorCode`/限流冷却/快照过期自动恢复、切换系统代理状态假绿与 NSIS 静默升级早期失败缺回执；统一三端代理凭据脱敏、等级/别名识别与远端配额融合。

## [1.4.4] - 2026-12-20

### Added
- **模型目录与定价自动识别升级（PR `#123`、`#125`、`#127`、`#186`）**：补齐 `gemini-helium`（含 `gemini-4-helium` / `M556` 别名）计价与无版本号 Gemini 代号自动预发布识别；`tools/pricing-watch/` 新增 `detectDisplayNameDrift` 改名漂移检测与唯一无版本号代号反查，并修复运行时观测展示名的新鲜度时间戳裁决。
- **Antigravity `2.42.0` 词条与 `manifest` 补全（PR `#121`）**：补齐 `2.42.0` 新增词条、同步 `assets/ui-extraction-manifest.json` 摘要并恢复发布自动同步链路。

### Changed
- **全端模型展示名与官方保持一致（PR `#122`、`#186`、`#189`）**：更新目录与定价 Feed 中的去版本号 Gemini 官方展示名；用量页、菜单栏/托盘用量列表、总览主力模型与请求明细卡片（macOS + Windows）主视觉统一显示官方 `displayName`，同时保留底层原始 `model_id`（账本主键、复制按钮、无障碍/`title`、CSV `model_id` 与白名单实验变体原样保留）；泛化 HUD 与模型短标签以适配无版本号与未来新模型。
- **跨栈性能优化与模块化重构（PR `#149`–`#151`、`#155`、`#157`–`#163`、`#165`–`#172`、`#177`–`#185`、`#188`、`#190`–`#196`）**：
  - **后端与运行时**：优化内存账本索引、无变更分页 `v3` 列式索引复用、批量事件探针与无变更远端空闲指标复用；优化 IPC 换行流式扫描、限定 DOM 移除对账作用域并线性化插件目录扫描；统一错误脱敏与摘要哈希分批计算，拆分近上限模块并清理死代码及 161 个未用 i18n 键。
  - **macOS 与 Windows**：抽取 `UsageFilterSupport`、`ScopeDropdownMenu`、`ui-config-defaults`、`AppContext` 选择器与 `useUsageScopedReport`，统一品牌推断、SSH 胶囊与 semver 解析。
  - **CI 与门禁**：加固发布预检与 provenance 校验、覆盖率棘轮（非法/非数值阈值 fail-closed 及新增 `ipc-and-ssh-rpc` 域）并补充直接单测套件。

### Fixed
- **安全性、代理、CSV 与跨端稳定性修复（PR `#156`、`#174`、`#179`、`#196`、`#198`、`#199` 等）**：
  - 规范化代理回环与绕过主机校验的尾部 DNS 点，加固 `stream-download` 独占创建所有权与中止清理竞态，修复 Windows CSV 双重脱敏与 SSH 别名漂移、SSH RPC 分页偏移，以及 Helium/OpenAI 品牌推断与洞察详情非有限值格式化。
  - **macOS 首帧洞察缓存与切号隔离（PR `#198`、`#199`）**：保留闲置主窗回收与普通保存时的默认洞察缓存；切号清盘失败时通过按状态目录隔离的跨进程失效代次与独立 `accounts.json` 四态核验阻止重启后恢复旧账号洞察卡片。
  - **v1.4.4 发布前安全与一致性加固（PR `#199`）**：强化 SQLite `v2 → v3` 迁移全列业务摘要校验与非标准表/未知列前置拒迁；统一未验证 SSH 会话按 `remoteKey` 隔离并隔离重连待核验窗口期的配额融合与展示状态；修复查询失败时的快照引用回退；收紧人工验收结构化通过结论与严格依赖审计完整性（含 CI 静态作业接入锁定安全 CLI）。

## [1.4.3] - 2026-12-18
### Added
- **Antigravity `2.42.0` 完整适配**：登记并验证 `2.42.0` 官方界面包指纹与冻结快照（内置覆盖 `2.23.0`～`2.42.0`），补齐 `2.42.0` 界面与设置页中文词条，确保用户个人词典优先级高于 `2.41.1+` 官中叠层，同步扩展对话状态栏 HUD 对 `2.42` 附件胶囊与待批准状态的识别，并完善代码块与多行按钮排版保护。
- **SQLite `user_version = 3` 单表统一账本与无损原子迁移**：取消 `event_index` 双份冗余、升级为强类型单表 `events`，冻结 `v2` 只读兼容以保障旧版安全回退，并在首次写入时自动执行异地原子迁移 `v2 → v3`（含忙碌 WAL 检查点保护、`fsync` 落盘屏障与业务指纹核验）。

### Changed
- **后台资源减负与 macOS DMG 瘦身约 25%**：降低后台实时 CPU 与 V8 内存占用（复用无变更 HUD 轮询指标、收紧 SQLite 读缓存与内存映射），支持 macOS 长时间闲置自动回收空闲主窗与离屏 `WKWebView`；macOS DMG 改用 ULMO (LZMA) 压缩并剥离原生符号。
- **更流畅的启动连接与用量加载**：将 `status`/`account_list` 等轻量只读 IPC 与重型用量/洞察查询分通道隔离、放宽冷启动连接窗口并补齐连接中态守卫与重连自动刷新，同时引入主线程磁盘指纹校验，在无新对话写入时零唤醒 Worker 直接复用用量摘要缓存。
- **可验证构建与统一门禁**：双端全部 8 个发布附件签发 **SLSA Build Provenance** 构建证明；落地声明式统一门禁引擎（`tools/gate.mjs`）与跨栈架构、隐私及双语对称校验。

### Fixed
- **双端安全与稳定性修复**：
  - **后端与运行时**：修复 `src/bundle.ts` 指数级正则回溯与超长文本处理卡顿，收紧 macOS/Windows `inspectPageService` 进程属主与同用户 SID 校验，加固 `createProxyFetch` 全跳重定向/SSRF 拦截与缓存维护历史路径校验，优化 CDP `-32000` 诊断透传。
  - **macOS 客户端**：新增内嵌 Node 后端 `stdin` 生命线管道防异常退出孤儿驻留，退出时保护进行中的切号与恢复任务，修复导出路径符号链接环/悬空父目录与 `/private` 前缀校验，并修复用量日志弹窗按 `Esc` 无法关闭的问题。
  - **Windows 客户端**：应用内更新执行安装器前改为单句柄持锁复算 SHA-256，强化代理凭据脱敏与内联 SVG 命名空间净化，并为 NSIS 卸载流程补充重解析点校验。

## [1.4.2] - 2026-12-16

### Changed
- **Orbit 年度回顾第 2 章与全景长卷视觉、口径统一（PR `#86`）**：移除月度波形下方 `01..12` 月份数字坐标轴，将曲线峰值星标对齐至月用量峰值（标注为「月峰值 / Peak month」），并将第 2 章与长卷第 2 段底部结语统一聚焦于年度主力模型累计量级（Token 与调用次数）；统一主力模型短标签为 `主力模型` / `Leading model`，修正第 4 章「心流时刻」与第 6 章「高频冲刺手」的「场对话 vs 次调用」口径混用，并加固极端非有限/零值边界防护。

### Fixed
- **双端年度回顾批量导出防覆盖与原子提交（PR `#86`）**：
  - **macOS**：批量导出 6 张海报改为先写入同目录隐藏 staging 目录，全部写完后经 Darwin `renamex_np(..., RENAME_EXCL)` 原子提交至不冲突独立子目录（`GravityBox-Replay-<period>` / `-2`），中途失败自动清理零残留；同步快照导出年份与章节 ID 避免途中切年串目录，并解除 `Cmd+H` 隐藏窗口对导出收尾与 `exporting` 状态复位的误阻断。
  - **Windows**：新增独立会话模块 `windows/app/src-tauri/src/commands/png_batch.rs`（`png_batch_open` / `write` / `commit` / `abort` 及退出兜底清理），改为逐张流式写入紧凑 staging 目录后经 `MoveFileExW(..., 0)` 退避重试原子提交至不冲突子目录，同步支持盘符根目录导出（`D:\`）、拒绝 Windows DOS 保留设备名并抵御杀软/OneDrive 瞬时句柄锁。
- **macOS 年度回顾切年旧预览竞态与 HUD 文件监听解耦降级（PR `#86`）**：`fetchAnnualReport()` 同步递增 `previewRequestSeq` 并清理旧 `reportSnapshotId`、补充窗口关闭/过期重试上限与部分失败舞台保护，防止切年时旧年份在途预览回填；`HudFsWatchController` 拆离目录与单文件 watcher 生命周期，目录监听失败或报错时保留 `.db`/`.db-wal` 单文件监听并补充旧回调守卫、失败退避与精确 `isActive()` 语义。

## [1.4.1] - 2026-12-15

### Added
- **Antigravity `2.41.1` `chrome.i18n` 与实时官方 `zh-CN` 叠层（PR `#81`）**：验证 `2.41.1` 指纹与 `i18n-catalog-v1` 快照（内置覆盖 `2.23.0`～`2.41.1`），支持 `chrome.i18n.getUILanguage()` 官中探测及运行时直读同源官方语言包叠层（官方优先、自研兜底），同步更新提取器与覆盖率门禁。
- **双端「年度回顾」正式入口与 Orbit 海报引擎（PR `#63`）**：开放洞察页年度回顾入口与邀请横幅，上线 Orbit 独立 3:4 纵向年度回顾画廊（macOS 独立窗口 / Windows `#annual` 窗口，含 6 章画廊、6 幕全景长卷与批量 PNG 导出）。
- **零负债架构棘轮与现代化开发发布流水线（PR `#61`、`#64`、`#74`、`#79`、`#82`、`#83`）**：
  - 静态与架构护栏：`tools/check-arch.mjs`（`<= 800` 行、`0` 循环依赖、`0` 显式 `any`、`runtime/` `checkJs`）、`biome.json` 全仓静态 Lint（接入 `pre-commit`）、`check-privacy` 多线程哈希缓存、Windows CI `cargo clippy` 与状态目录保留策略（`src/state-dir-retention.ts`）。
  - 本地提速与并行测试：`tools/swift-incremental.mjs` 共享 `GravityBoxCore` 增量编译、`npm run dev:mac` 默认沙盒增量开发包、`tools/change-scope.mjs` 依赖图精准 `npm run test:changed`、LPT 并行单测、4 路并行浏览器回归（`test/browser/*.mjs`）、6 路并行原生 UI 套件（`test/native-ui/*.swift`，`GRAVITYBOX_UI_SUITE` 单套秒验）与断言/截图解耦（`npm run screenshots`）。
  - CI 与发布自动化：`ci.yml` 平台无关作业迁至 `ubuntu-latest`（配 `linux64` Chrome SHA-256 锁定）、Swift 缓存前置与分级 `-O`、Windows CI 双作业并行与分仓 Cargo 缓存、`npm run release:bump` 一键双端升版、推 tag 自动并行构建并汇聚 8 附件草稿与公开后自动同步 Homebrew/Scoop，新增 `benchmark-startup`/`release-prepare`/`clean:artifacts`。

### Changed
- **移除 PDF 导出并统一「分享」菜单与排版精修（PR `#80`）**：双端洞察详情与年度回顾移除 PDF 导出，统一收敛为极简「分享」菜单（离线单卡/批量/长卷 PNG 与剪贴板复制），同步打磨详情图表与海报排版。
- **全栈零负债模块化重构与性能优化（PR `#65`–`#77`）**：清零 4 个循环依赖 SCC 与显式 `any`，拆分 `src/`、`native/`、`runtime/`、`windows/win-helper/src/process/` 及测试套件（`test/helpers/` 整合历史审计测试），落地海报懒加载、SQLite 账本自动压缩与大账本启动优化。
- **主干开发工作流收口（PR `#58`、`#59`、`#62`）**：Push CI 收敛至 `main`/`release/**`，移除 `pre-push` 旧版本号分支匹配，`pricing-watch` 自动 PR 接入 `CI Gate`。

### Fixed
- **Antigravity `2.40.0+` Unified / Legacy 双槽位切号（PR `#76`）**：兼容 `2.40` Unified 凭据读写、切号与跨槽位完整原子回滚。
- **SSH 别名合账与多轮体检修复（PR `#78`、`#79`）**：加固 SSH 别名合账、更新说明截断、`poster-void-audit` 边界、macOS 导出防 `stateDir` 逃逸（含 `/tmp` 与 `/private/tmp`）、SQLite 连接池空闲清理及双端 UI 边界（含 Windows `ErrorBoundary`）。

## [1.4.0] - 2026-12-12

### Added
- **Antigravity `2.40.0` 官方双协议、指纹与完整词典适配**：兼容 Antigravity `2.40.0` 桌面端页面由自签名 `https://127.0.0.1:<port>` 切换为 `http://127.0.0.1:<port>` 的本地及 SSH 远端窗口连接（仍强制经进程属主/三联验真拦截非官方回环服务），登记并验证 `2.40.0` 官方界面包指纹与冻结快照（`ui-strings/2.40.0.json`，内置覆盖 `2.23.0`～`2.40.0`），补齐 262 条新增界面词条、3 条 JSX 内联组整句及 `Workspaces` / 新设置屏防误译保护，实现 100% 覆盖。
- **双端「洞察（Insights）」页面**：在主控制台新增第 6 导航页「洞察」（`navigationVersion` 5→6 平滑迁移既有 `lastPage`），提供三层 Bento 洞察卡片、深度详情弹窗（含离线单卡 PNG / PDF 导出与剪贴板复制）以及单轮任务耗时洞察（`src/turn-task.ts`），macOS AppKit 与 Windows Tauri/React 双端同步。
- **双端选择性账号备份导出（PR `#56`，致谢 `@huaxu0098`）**：支持在账号导出弹窗按勾选子集或全量导出 `0600` 本地备份 JSON，保持 `stateDir` 逃逸防护与零 IPC 凭据返回契约。

### Changed
- **年度总结入口暂隐收口**：为持续打磨排版与交互体验，本版本暂隐藏所有用户侧年度总结入口（洞察页顶栏按钮、季节性邀请横幅及菜单栏提示圆点），相关底层海报渲染与空洞审计门禁（`tools/poster-void-audit.mjs`、`test/poster-layout.test.mjs`）保留供后续版本优化后重新开启。
- **双端 Apple HIG 更新弹窗与关于页交互重构（macOS / Windows）**：主动点击「检查更新」查到新版时直接弹出更新内容卡片，后台静默检查保持零打扰；macOS 后台自动预下载期间保留更新要点视图并内嵌轻量进度条，彻底移除双端更新弹窗内的 Star 引导；补齐流动不确定进度条、SHA-256/DMG 校验阶段提示、进度态显式「查看更新内容 / 后台继续 / 稍后再说」按钮、失败态「重试更新」文案、标准 `Return` / `Esc` 快捷键与全键盘焦点环；macOS 与 Windows「关于」页收敛为无冗余副标题的极简结构并修正 Windows 安全存储描述与 `SECURITY.md` 对齐。
- **账本性能、凭据隔离与 Stage Manager 适配**：将账本预窗口会话查询从 `O(N²)` 优化至 `O(N)` 集合求交；将 macOS 手动代理账密迁入系统 Keychain 隔离存储；为离屏海报导出宿主面板补充防 Stage Manager / 窗口切换捕获保护。

### Fixed
- **发版前全量体检深度收口（macOS / Windows / Node / Rust `win-helper`）**：
  - **洞察口径与海报底座**：修复 `usage-insights` 同比/模型名二次清洗、`allocateClosedCents` 负差额提前退出、小账本同日 `5h` `snapshot_id` 碰撞与环境筛选串户问题，以及年度贡献热力图按真实 UTC 日历周分桶、作息画像枚举对齐等底层统计口径。
  - **后端安全、事务与跨平台契约**：统一兼容 Windows `language_server_windows_<arch>.exe` 命名与 `16 MiB` 自有账号备份重导入上限；提前 `backend.lock` 进程锁至幂等缓存与恢复任务之前；修复并发读取消锁死 `IdempotencyStore`、代理 Token-in-Username / 无 Scheme URL 脱敏绕过（含 Windows `lib/ssh.ts` 副本）、无代理下载器超时与 `.exe` 防杀软锁原子重命名、维护停机后补跑挂起恢复、`account_upsert` 剥离协议字段与校验、`recoveryInfo` 补查文件凭据、OAuth 锁内取消守卫，以及 `win-helper` 祖先重解析点校验、`127.0.0.1` 独占端口过滤与 `Antigravity.exe` 运行 `sidecar_sdk` 角色分类。
  - **CDP / SSH / 官中避让**：修复 `native_upstream` 每轮 `sync()` 重拉 `/main.js`、暂停/切英文状态卡死、重开 HUD 丢独立守卫与水合竞态；修复 SSH `duplicate_page` 每 45s 翻倍重复记账、无 `main.log` 佐证远端窗口增补 `/main.js` 指纹核验、端口缓存 PID 验活与已钉 `https` 禁降级、多窗口预检 fail-open、SSH `-32000` 仅手动模式重试与运行时模板正则 ReDoS 同步。
  - **双端交互与隐私脱敏**：修复 `presentRetainedSheet` 统一重绑无边框 `\r`、`WKWebView` 离线 CSP 与导航拦截、状态栏图标移出屏外压扁浮窗、`ModelIcons` 锁保护，以及双端洞察详情/更新报错动态隐私遮挡、Windows 平衡 `<details>` 剥离、`SafeInlinePosterSvg` 纵深净化与空态 Toast 挂载。

## [1.3.2] - 2026-12-07

### Added
- **双端本地第三方工具账号自动扫描导入与 Apple 风格「管理账号」弹窗重设计（PR `#51`，致谢 `@wjf2016` 贡献初始实现并经主线扩展至 macOS / Windows 双端）**：支持自动探测本机常见第三方 Antigravity 凭据目录（如 `~/.antigravity_cockpit`、`~/.antigravity_tools`），经单句柄无跟随、属主与大小校验安全读取并在导入前提供预览筛选与标准化邮箱去重；同步以 Apple Inset-Grouped 卡片与下拉导入菜单（导入 JSON 文件… / 自动扫描导入…）重设计 macOS 与 Windows「管理账号 / Manage Accounts」弹窗并统一操作列对齐（`src/account-backup.ts`、`src/ipc/handlers/write-accounts.ts`、`native/AddAccountSheet.swift`、`windows/app/src/sheets/AddAccountModal.tsx`、`assets/i18n/`）。
- **同源 `agy` CLI 本地用量统计接入（PR `#49`，致谢 `@CodingOX` 贡献实现）**：拆分桌面端目标白名单（`ALLOWED_DATA_DIRECTORY_NAMES`）与本地用量目录白名单（`USAGE_DATA_DIRECTORY_NAMES = ['antigravity', 'antigravity-cli']`），默认将 `~/.gemini/antigravity-cli/conversations/*.db` 中的同源 `agy` CLI 用量纳入本地统计并保留单目录隔离过滤；优化 `normalizeArchivedDbKey` 选取最靠近文件名的合法目录段以确保归档键准确落至 `antigravity-cli/<file>`，同时保持桌面端 `language_server` 进程校验、切号前 `.pb` 探针以及 Insiders / 备份 / 旧 IDE / 符号链接排除边界不变（`src/application-target.ts`、`src/usage-scanner.ts`、`src/usage.ts`、`test/application-channel.test.mjs`）。
- **静默周期配额快照账本（`quota_cycle_snapshots`）**：新增 `src/quota-cycle-snapshots.ts` 及 SQLite 兼容账本表与增量观测钩子（`onLiveQuotaObserved`），在本机与 SSH 实时配额刷新时静默按账号、环境、配额池与周期窗口（`5h` / `weekly` / `daily`）记录周期消耗快照，零额外网络请求且不阻塞主路径（`src/quota-cycle-snapshots.ts`、`src/accounts.ts`、`src/remote-env-coordinator.ts`、`src/usage-ledger-worker.ts`、`src/usage-ledger.ts`、`src/usage.ts`、`test/quota-cycle-snapshots.test.mjs`）。
- **第三方主力配额池动态品牌识别**：`src/account-quota.ts` 新增 `resolveThirdPartyCoreIdentity`，按当前账号活跃模型与分组描述自动识别并展示 `Claude`、`GPT` 或 `Claude/GPT`，同步联动双端配额条、等效估算弹窗与智能切号监测策略文案（`src/account-quota.ts`、`native/QuotaPresentation.swift`、`windows/app/src/lib/quota.ts`、`assets/i18n/`）。

### Changed
- **双端应用内更新弹窗极简化与双语注释块解析（macOS / Windows）**：更新弹窗改为无分组小标题、克制中性次色灰小圆点的极简一句话短句列表（最多 12 条，随显示语言实时刷新）；解析器优先按当前语言提取 GitHub Release 文末不可见单注释块（`<!-- app-update-en ... -->` / `<!-- app-update-zh ... -->`，英文界面绝不回退读中文），无注释块时自动剥离 `<table>`/`<picture>`/`<details>` HTML、引用行及安装校验子章节，并将后端日志截取上限扩展至 32 KiB（`native/AppUpdateManager.swift`、`native/UpdateSheetController.swift`、`src/release-update-checker.ts`、`windows/app/src/lib/starPrompt.ts`、`windows/app/src/windows/MainWindow.tsx`、`test/update-notes-parser.test.mjs`）。
- **双端视觉体系、设置分组与配额估算弹窗精修（macOS / Windows）**：重组设置页为「通用 / Antigravity 增强 / 刷新与同步」三段结构并完善「显示语言」与独立「界面汉化」开关及副标题语义；提取 macOS 原生基础控件层（`native/DesignControls.swift`）并升级 Windows `tokens.css` / `global.css` 语义令牌与交互层次；重构双端「官方额度估算」弹窗布局与交互体验，对齐总览、账号、用量、设置、关于页及菜单栏/托盘浮窗的排版节奏（`native/`、`windows/app/`、`assets/i18n/`）。
- **长期共存闭环、零词典冷启动与双端五维 UI/UX 精修（macOS / Windows）**：
  - **独立「Antigravity 界面汉化」开关与官中避让 UI 闭环**：`LocalizationState` 独立拆出 `native_upstream` 态，双端总览/侧边栏在检测到官方原生中文时展示正向绿态「已连接 · 官方中文」，设置页自动提示避让并静默休眠 `DictionarySyncScheduler`；macOS 与 Windows 统一提供与显示语言解耦的独立「Antigravity 界面汉化」开关并持久化至 `config.json`，关闭后自动折叠词典同步行与快捷入口进入极简无汉化模式，同时解除双端 HUD 与语言控件对 `unsupported` 汉化版本状态的连带禁用（`src/controller.ts`、`src/main.ts`、`src/dictionary.ts`、`src/background-schedulers.ts`、`native/Preferences.swift`、`native/LiveStatus.swift`、`windows/app/`）。
  - **冷启动零词典惰性加载与启动内存减负**：无汉化/英文模式冷启动改走 `DictionaryStore.startDeferred()`（零词典读盘与 `fs.watch`，按需热加载），默认汉化模式为 150 ms 首次补检增加目录 `.json` 指纹守卫避免无变更二次全量解析；Windows 前端落地窗口/页面级 `React.lazy` 代码分片与 5 个正交领域 React Context 消费隔离，消除大体积单体 JS 包并降低跨领域重渲染。
  - **剩余核心大文件纯结构模块化**：将 `runtime/engine.js` 拆分为防误译选择器防腐清单 `runtime/engine-protection-rules.js`、纯函数动态模板库 `runtime/engine-template-rules.js` 与精简扫描核心；将 macOS `Usage.swift`、`Assistant.swift`、`MenuPanelController.swift` 按职责拆分为多个聚焦 extension 文件。
  - **双端与 HUD 细节精修**：对齐双端配额条百分比右对齐固定等宽基准线与重置时间/总览 KPI 等宽数字字体；修复 macOS 菜单栏趋势图同值赋值误清悬停态；补全 Windows 按钮/导航/分段控件按压微触感反馈、表单 `:focus-visible` 焦点环及 HUD 胶囊按压微反馈（均遵守 `prefers-reduced-motion`）。
- **双端客户端 UI 轮询与重绘定向减负（macOS / Windows）**：
  - **macOS 原生端**：为总览页配额刷新横幅增加变更指纹守卫，消除每 3 s 无变更整页 `renderSummary` 重排；修复 `QuotaBarView.update` 传入相同 `icon` 时穿透早退守卫及趋势柱状图/环图同值重绘与悬停清除问题；将 120 Hz `CADisplayLink` 呼吸动画切换为 GPU 合成 `CABasicAnimation`；主窗不可见时跳过隐藏页控件刷新、菜单浮窗关闭时跳过总览定时同步，完全后台健康刷新间隔放宽至 60 s（含 15 s 容差）；停止 0 账号场景 15 s `account_list` 空转；`watchState()` 校验 `status.json` `mtime+size` 过滤目录自触发；`Backend.readReply()` 换行扫描降为 O(N)（`native/Pages.swift`、`native/Charts.swift`、`native/Assistant.swift`、`native/AssistantAccountUsage.swift`、`native/Backend.swift`）。
  - **Windows 端**：`AppContext` 对比 `status` 指纹前剥离 `updatedAt`/`rssMB` 消除整棵状态树高频重渲染；状态轮询携带 `environmentsSince`/`environmentsInstanceIdSince` 与按可见性控制的 `includeAccounts`；隐藏窗口时暂停后台周期轮询与 `backend-data-changed` 立即拉取（聚焦恢复时统一补刷），移除 20 s 周期 `fetchProxy` 子进程派生及冷启动/开托盘重复拉取；`OverviewPage` 改为按数据版本与用量摘要稳定标记驱动作用域总览请求，消除每 20 s 重复 `dashboard_summary`（`windows/app/src/context/AppContext.tsx`、`windows/app/src/pages/OverviewPage.tsx`）。
- **纯 HUD 轻量独立运行时拆分与四态按需注入**：将浏览器侧运行时拆分为独立的 `dist/engine.js`（仅翻译引擎与深扫）与 `dist/hud-runtime.js`（新增 `runtime/hud-bootstrap.js` 自带独立 origin/路由准入、焦点上报与 SPA 路由守卫），控制器按 `observeOnly` / `hudOnly` / `translationOnly` / `full` 四态精确按需加载。纯 HUD 模式下不再注入汉化引擎与整本词典，跳过官包指纹校验与后台扫词，并在 `pause` / `resume` / `configureHud` 热切换中通过 `setStandalone` 原地复用活跃 HUD 实例，零闪烁且无重复焦点监听（`runtime/hud-bootstrap.js`、`runtime/hud-manager.js`、`tools/copy-runtime.mjs`、`tools/release-integrity.mjs`）。
- **核心控制器 `src/controller.ts` 单向模块化拆分与无引擎草稿预检**：按严格单向依赖将 `src/controller.ts` 拆分为 `src/controller/cdp-session-manager.ts`（CDP 连接/窗口生命周期/Isolated World 底座）、`src/controller/remote-session-registry.ts`（SSH 远端会话表与单飞探测）、`src/controller/hud-coordinator.ts`（HUD 运行时与 Bridge 编排）、`src/controller/localization-coordinator.ts`（词典、官包校验、后台扫词、覆盖率与深扫）及 `src/controller/preflight-probe.ts`（运行态与维护预检），并保留 `src/controller.ts` 向后兼容门面。`PreflightProbe` 新增独立只读 DOM 草稿探针，在纯 HUD / 观察模式下无汉化引擎时仍可拦截未发送草稿。
- **后端入口 `src/main.ts` 与 IPC 处理器按领域解耦**：将原 `src/main.ts` 内的 GitHub 更新检查、总览聚合、`.pb` 写入探针、IPC 客户端与全部读写命令处理器拆分为 `src/release-update-checker.ts`、`src/ipc/{utils,client,dashboard-aggregate,pb-activity,context,router}.ts` 及按领域隔离的 `src/ipc/handlers/{read-system,read-accounts,read-usage,write-system,write-accounts,write-usage,write-localization}.ts`，同时原样保留 `src/main.ts` 全部外部导出符号及既有同步快路径 / 并发只读 / 串行写队列语义，账号与用量处理器与汉化模块保持零导入隔离。
- **HUD 运行时模块化与官方 DOM 防腐契约层解耦**：将 `runtime/hud-instance.js`（4,045 → 2,334 行）与 `runtime/hud-manager.js`（1,705 → 833 行）拆分为严格单向依赖的 6 个独立子模块——官方前端 DOM 选择器与可见性守卫防腐层（`runtime/hud-dom-selectors.js`）、DOM 面板/模型/子智能体/活动阶段探测适配器（`runtime/hud-dom-probe.js`）、色彩解析与原生主题同步（`runtime/hud-color-theme.js`）、指标格式化与默认指标工厂（`runtime/hud-format.js`）、单调时钟与 Post-Idle 防倒退状态机（`runtime/hud-clock.js`）及 Shadow DOM 模板与阶段条渲染器（`runtime/hud-templates.js`），原样保留全部对外导出并接入 `tools/copy-runtime.mjs` 统一打包，显著降低上游 Antigravity DOM 改版适配成本。
- **后端官方 Antigravity RPC 协议防腐层与远端观测存储解耦**：新增 `src/upstream/` 防腐层统一收口官方 Language Server 协议契约（`src/upstream/ls-protocol.ts`）、Connect JSON 编解码与 Cortex 枚举归一化（`src/upstream/connect-codec.ts`）、`GetUserStatus`/`RetrieveUserQuotaSummary` 用户与套餐解码器（`src/upstream/user-status-decoder.ts`）以及远端轨迹到 HUD 指标输入映射器（`src/upstream/trajectory-mapper.ts`），同时将 SSH 远端账号观测时间线持久化独立为 `src/remote-observation-store.ts`。`src/account-probe.ts`（746 → 546 行）、`src/ssh-remote-rpc.ts`（1,729 → 795 行）与 `src/remote-usage-sync.ts`（2,011 → 1,491 行）彻底消除交叉反向依赖与重复枚举解析，并原样保留全部对外导出符号。
- **账号与用量核心业务文件定向瘦身**：将 `src/accounts.ts`（2,887 → 2,191 行）中的本机多源会话凭据采集与择优合并拆分为 `src/account-session-reader.ts`，将批量 JSON 导入与 `0600` 安全备份导出事务拆分为 `src/account-backup.ts`；将 `src/usage.ts`（3,307 → 3,214 行）中的内存明细过滤、HMAC-SHA256 游标签名校验、内部字段脱敏投影及事件摘要独立为 `src/usage-events-query.ts`，保持严格单向依赖与全部外部接口兼容。
- **官方 `state.vscdb` 存储防腐层与预检 DOM 选择器清单对齐**：新增 `src/upstream/state-vscdb-schema.ts` 集中收口 Antigravity `state.vscdb` 的 `ItemTable` 键名、Topic Sentinel 与 Protobuf 编解码逻辑（`src/account-state.ts` 保留兼容转发），消除 `src/account-switch.ts`、`src/account-session-reader.ts` 与 `src/accounts.ts` 中的键名与字段编号散落硬编码；同时将 `src/controller/preflight-probe.ts` 中的官方运行态与输入框选择器收口为 `PREFLIGHT_ANTIGRAVITY_DOM_SELECTORS`，并建立与 `runtime/hud-dom-selectors.js` 的双向防漂移契约测试。
- **后端守护调度器与 SSH 远端环境协调器解耦**：从 `src/main.ts`（1,559 → 1,015 行）的巨型 `run()` 闭包中拆出独立的 `src/background-schedulers.ts`（含 `QuotaRefreshScheduler`、`PricingSyncScheduler` 与可独立卸载的 `DictionarySyncScheduler`，集中收口 `0` 仅手动零定时器守卫、`config.json` 监听与 `autoQuotaRefreshEpoch` 即时取消机制）及 `src/remote-env-coordinator.ts`（收口统一环境快照、按需远端用量同步与过期 SSH 配额巡检），原样保留全部外部导出并补齐独立行为单测。
- **跨端状态模型正交解耦与官方语言探测位预留**：在保持 `status.mode` 100% 向后兼容的基础上，`AssistantStatus` 新增正交的 `connectionState`、`localizationState`、`hudState` 与只读 `upstreamLocale`（轻量采集宿主 `<html lang>` 并经白名单校验，为未来官方中文自动避让预留信号槽位）；macOS（`native/LiveStatus.swift`）与 Windows（`windows/app/src/windows/MainWindow.tsx`、`OverviewPage.tsx`）同步支持「已连接 · 仅 HUD」（`status.connected_hud_only`）正向蓝态展示，不再将关闭汉化仅开 HUD 误呈为灰色「汉化已暂停」。
- **长期并存架构收口（D10）与渲染引擎 / 后台调度减负**：
  - **HUD/汉化故障硬隔离与官中零开关自动避让**：`src/controller.ts` 为 `localization.bootstrapSession()` 建立独立错误边界，上游改版导致汉化引导失败时自动降级挂载独立纯 HUD 通道；当探测到宿主 Antigravity `<html lang>` 为中文（`zh-*`）时，零新增开关自动退让为纯 HUD 零词典模式（跳过 `/main.js` 提取与 DOM 翻译），宿主切回英文时自动无感恢复；`src/ssh-context.ts` 为 macOS 补齐 `parseSshTunnelProcesses(..., { includeDescendants: true })` 与 Windows 对齐。
  - **渲染引擎与 CDP 减负**：`runtime/engine.js` 为 `translation()` 增加无英文字母 O(1) 早退与防含数字双重全扫、`TEMPLATE_RULES` 建立严格保序首词/数字分桶索引、`blocked()`/`eligible()` 缓存查表前置与设置侧栏 `h2` 按 scan 缓存、`MutationObserver` 批次内 `staticProtectedMemo` 复用与流式大批量合批、`routeTimer` 降频至 2 s 且后台隐藏跳过；`CdpSessionManager` 过滤非 page / 仅标题变更的 `Target.targetInfoChanged` 并跳过同 origin SPA 路径切换时的脚本重传，`LocalizationCoordinator` 归一化非 `/fixture` 的 `bootEngine` path 缓存键。
  - **后台探测与调度止转**：`debug-port-missing` 改指数退避（`observeOnly` 退避 60 s）、`inspectBundle` 4 项 stat 未变缓存延至 30 分钟、`detectInstalledChannels` 补 30 s 缓存、`QuotaRefreshScheduler` 无到期账号按最早到期/60 s 节流、`RemoteSessionRegistry` 仅在身份或配额实质变化时递增 `remoteObservedVersion`、`dashboard_summary` 移除冗余 `buildRemoteSessionsPayload` 调用并提升 `refreshResetDescription` 正则至模块常量。
- **用量统计、账本与计费全链路降耗提速**：修复 `loadRawPricingTable()` 每次查价先清空再重注册远端模型元数据导致 `modelMappingEpoch += 2` 进而击穿 30 s 汇总与扫盘缓存的问题，并为其补齐基于 `lstat` 指纹的内存缓存与预计算 `pricingDigest`（消除重复读盘及多次 `JSON.stringify`）；收窄 `usage-aggregate.ts` 的 `cache_write_tokens > 0` 守卫条件，恢复 Claude 等带 prompt cache write 场景的 SQL 下推聚合，并将 15 分钟日期桶缓存升级为滑动淘汰与模型查询缓存；`pricing.ts` 增加时序区间 `WeakMap` 解析缓存与零数组分配估算；`usage-report.ts` 与 `usage.ts` 改为已锁事件惰性查价、作用域模型名/日期桶缓存、ASCII 比较排序、增量 `dirtyRateLockKeys` 点查落锁、`save` 直返增量 `writtenLocks` 与水位、以及 `getSyncReceipts()` 内存缓存命中；同步优化 `usage-events-query.ts` 单遍过滤反向切片、`sqlite-worker.ts` `!mayNeedSteps` 短路与零拷贝传递，以及 `remote-observation-store.ts` 纯心跳 60 s 写盘节流。
- **HUD 实时数据刷新提速与全链路降耗（双层事件驱动 + WalIndexHdr 短路 + `-shm` 自触发止环 + 前端/远端减负）**：在不改动任何统计公式与权威 SQLite 口径的前提下，`CdpHudBridge` 针对活跃本机会话启用双层按需 `fs.watch`（目录监听过滤 `.db-shm` 防只读打开自唤醒 + macOS/Linux 单文件 `.db`/`.db-wal` 监听，配合 60 ms 合并防抖、`inFlight` 补刷与空闲兜底放宽至 4 s）；`ConversationMetricsEngine` 扫描后重采 `-shm` 元数据并在 `walSize === 0` 或 48 字节 `WalIndexHdr` 未变时直接命中缓存（根治 WAL 只读打开触发 `-shm` 自失效死循环），同步补齐 3 s 定价 stat TTL、终结会话指标快照缓存与历史终态子库 `lstat` 节流，`metrics-builder.ts` 补齐循环定价记忆化与空活跃区间短路；前端将 `stroke-dashoffset` 唤醒收敛至单栏局部 composer 监听并走非强推去重（`softWake`），`URGENT_CHILD_MUTATION_SELECTOR` 剔除裸 `button` 防流式退化 20 ms，`routeTimer` 降频至 2 s 断链守卫、主题探测合并为 3 次 `getComputedStyle`、多栏时钟收口至共享单定时器、Popover 滚动改为 `rAF` 合帧并跳过无变更阶段列表重建；远端 SSH 空闲轮询放宽至 8 s、同窗口多分栏共享单次 `GetAllCascadeTrajectories` 且摘要未变时跳过全量步骤 RPC。
- **双端验证范围**：macOS 端已完成全量 Node 自动化与回归测试、Swift `-O` 编译与原生 UI 离屏布局/截图重生、无头浏览器回归、隐私与文档一致性门禁及本机打包替换实机核验；Windows x64 端已通过云端 Windows CI 全步骤验收（TypeScript 构建、Win32 Helper Rust 单测与 MSVC release 静态编译、前端构建与模拟 IPC 冒烟、Tauri Rust 测试及 Windows NTFS 全量单元/集成测试），成品安装升级待草稿发版后实机核验。

### Fixed
- **Windows 窗口透明材质与深浅色 DWM 主题适配（PR `#50`，致谢 `@wjf2016` 贡献修复并经主线打磨）**：修复 Windows 11 关闭系统透明效果或切换深浅色主题时 DWM 材质与窗口底色未联动的问题，补齐启动首屏 DWM 主题同步与非透明态纯色回退，同时保留正常 Mica / Acrylic 语义令牌层次（`windows/app/src-tauri/src/`、`windows/app/src/styles/tokens.css`）。
- **发版前三轮全量安全、事务与跨平台深度加固（macOS / Windows / Node / NSIS）**：
  - **Windows 安装器与 Win32 助手安全边界**：NSIS 新增 `IsSafeGravityBoxInstallDir` 与哨兵校验（`System::Call '...?e'` 原子获取 `GetLastError`，强制本地盘符绝对路径并拒绝根目录、UNC/设备路径、重解析点与非空陌生目录，删除 `resources` 前强检 GravityBox 载荷哨兵）；`win-helper` 新增 `fs_owner.rs`（`read-safe-file` 逐层检查祖先非重解析点 + 叶节点无跟随打开 + `FILE_TYPE_DISK` + 支持普通用户 `TokenUser` 与提权会话 `TokenOwner` SID 校验 + 同句柄限长读取与 `Drop` 清零），新增 `pipe-request` 单句柄管道验证并发送 `authToken`（外层转义预算提至 `8 MiB + 4 KiB` 并按帧内精确限长 `4,000,000` 字节），并将命令行脱敏重构为 UTF-8 字节安全匹配、兼容 `\"` 转义引号、防止缺值代理吞敏感 flag 及 RAII `ZeroizingString` 清零（`tools/gravitybox-win.nsi`、`windows/win-helper/src/{fs_owner,pipe,process,network,util,main}.rs`、`src/platform/win32-helper.ts`、`src/ipc/client.ts`）。
  - **事务一致性、三端配置锁与后台同步防饥饿**：`commitFileSet` 进入逆向补偿前持久化 `phase: 'rolling-back'`（持久化失败即中止反向写并保留一致 `committing` 待恢复状态），`recoverFileSet` 按持久方向幂等收敛并校验 schema 与路径唯一性；切号与回滚先收敛 `agy` CLI 同步/恢复再落终态，恢复校验剥离受控 CLI 元数据防止回滚日志自锁；Refresh Token 取消中止与落盘门禁；`IdempotencyStore` 分离客户端等待超时与在途所有权；Node / Swift / Rust 三端统一 `config.json.lock` `{ pid, nonce }` 协议与活进程 PID 存活保护，Swift `ConfigurationStore.save()` 升级为字段级 diff patch 合并并显式区分 `ENOENT` 与读盘失败；SSH 远程用量在 `incomplete` 时优先推进主游标 `cursor_offset` 并引入独立回补时钟防持续活跃会话饥饿（保持 SQLite `user_version = 2`）；`recordQuotaCycleObservation` 分离已提交基线防止连续或交错写失败误去重（`src/files.ts`、`src/account-backup.ts`、`src/account-switch.ts`、`src/accounts.ts`、`src/ipc-idempotency.ts`、`src/remote-usage-sync.ts`、`src/usage-ledger-worker.ts`、`src/usage.ts`、`native/Configuration.swift`、`windows/app/src-tauri/src/config.rs`）。
  - **更新源校验、轮询单飞、输入框重影与隔离细节**：修复 macOS 全部自定义输入框（设置页手动代理框、账号重命名框、用量明细搜索/页码框与切号策略百分比框）聚焦空/编辑态下占位符与 Field Editor 叠绘导致的双层文字重影与错位偏移；macOS 更新器分离 API（`api.github.com`）与下载/CDN 主机白名单、拒绝非 443 显式端口、初始 URL 精确绑定 `tagName`/`assetName` 并在缓存复用与安装捷径强制核验内存远端哈希记录；Windows `AppContext` 落地轮询单飞、隐藏态跳过尾随 `refreshAll` 与 `reachabilityEpochRef` 单调可达性守卫；缓存清理 sidecar 收窄为 `sub.isUsageDb` 与既有单根契约且强检同根同父目录；显式 `--app`/`--profile` 在启动、`onStatus`、`status` 与 `set_application_channel` 全链路跳过默认宿主探测；Release 检查统一 `512 KiB` 流式字节上限；并发读路由未命中补兜底错误回复；SQLite 跨平台测试清理改为 LIFO 关闭句柄防 Windows `EBUSY`（`native/DesignControls.swift`、`native/UsageLog.swift`、`native/AccountPolicySheet.swift`、`native/AppUpdateManager.swift`、`windows/app/src/context/AppContext.tsx`、`src/maintenance.ts`、`src/main.ts`、`src/ipc/handlers/read-system.ts`、`src/release-update-checker.ts`、`test/v132-pre-release-audit-fixes.test.mjs`）。
- **超大对话记录「未读取」与缓存锁死修复**：将 `USAGE_PROJECTION_VERSION` 升至 `5`（升级后自动失效 `v1.3.1` 存量 `skippedLargeRecords` 缓存并重扫自愈），放宽 `USAGE_PROTO_LIMITS`（`24 MiB` 读预算 / `200,000` 字段 / `12 s` 限时）；为 `createSqlBlobChunkReader` 补充离线用量扫描 `256 MiB` 单行临时物化上限与 `executeUsageScan` 显式只读事务快照，根除 `> 64 MiB` 对话行反复触发 SQLite `substr` 整列拷贝导致的 4 秒超时，并在手动强刷时对含未读取记录的库定向绕过 `fileCache` 重扫（`src/protobuf-projection.ts`、`src/sqlite-worker.ts`、`src/usage.ts`、`test/usage-ledger-fixes.test.mjs`）。
- **发版前全量深度审核收口加固（P0/P1/P2 全模块修复）**：
  - **后端核心与账本**：修复官方原生中文（`native_upstream`）退让调用不存在的 `.stop()` 导致僵尸翻译引擎残留，改为按 HUD 开关精确 `dispose` 并同步更新/移除文档注册；修复零词典 `startDeferred()` 冷启动在连上 CDP 时被 `selectVersion()` 击穿并丢失热同步远端层；修复英文界面下重新开启汉化未持久化 `translationEnabled: true` 导致重启回弹关闭；收紧 `usage-aggregate.ts` 对含 `contextTiers` 且带 `cache_write_tokens > 0` 事件的 SQL 下推守卫；修复 `applyIncrementalWrittenLocks` 漏递增 `rateLocksRevision` 与全局脏标记误跳过非脏键、`getSyncReceipts()` 首次加载竞态、SSH 匹配本地账号双重写入 `quota_cycle_snapshots` 以及独立池 `excluded_subfamilies` 按键长误排同级池（`src/controller.ts`、`src/controller/cdp-session-manager.ts`、`src/dictionary.ts`、`src/main.ts`、`src/ipc/handlers/write-localization.ts`、`src/usage-aggregate.ts`、`src/usage.ts`、`src/remote-env-coordinator.ts`、`src/quota-cycle-snapshots.ts`）。
  - **运行时与 HUD 引擎**：将 `WalIndexHdr` 升级为 96 字节双份头部一致校验并消除扫描后无条件覆盖 `-shm` 头的 TOCTOU 竞态；为 `builtMetricsCache` 补全语言环境与 `WalIndexHdr`/`lastScannedAtMs` 签名并在切语时失效；为 `hud-manager.js` `dispose()` 补齐引用身份守卫防止热重注误删新 `__GRAVITYBOX_ATTACH_HUD__`，解耦外部白名单与内部黑名单路由排除态，并为内层 `data-theme` 变更触发即时主题同步；修复 macOS/Linux 文件级 `fs.watch` 在新建/WAL 重建后丢失补挂、单分栏流式写入重置全局 `lastLocalPollStartedAt` 饿死其他分栏，以及多 SSH 共享拉取异常捕获与对象形态 `lastModifiedTime` 值比较（`src/hud/metrics-engine.ts`、`src/hud/hud-bridge.ts`、`runtime/hud-manager.js`）。
  - **macOS 与 Windows 双端客户端**：修复 macOS 主窗口从遮挡恢复可见时不刷新 UI、菜单栏「对话状态栏」在 `unsupported` 下误禁用、更新弹窗切语不刷新、实时切「降低透明度」深层卡片未递归重绘、`setGlobalLanguage` 失败未回滚 `translationEnabled`/`mode`、兜底构建号滞后（`10301 -> 10302`）以及更新日志空 body 跨语污染与嵌套 `<details>` 提前闭合；修复双端设置页英文界面反向露出「自动同步汉化词典」行及 macOS `native_upstream` 异步回包误解锁；修复 Windows `UiConfig.translation_enabled` 非可选破坏 `v1.3.1` 关汉化偏好迁移、隐藏轮询 `includeAccounts: false` 抹空账号字段、乐观切开关失败卡死与未回滚、`tray-opened` 未重启轮询定时器、英文未连接误显 `"Translation Paused"`、快捷汉化按钮关后消失与原生托盘右键英文态误切、`prefers-reduced-transparency` 选择器特异性不足、`monitoredModelDisplayName('claude', ...)` 遇无配额账号短路及 `dictSyncStatusSummary` 漏 `maskText` 依赖（`native/`、`windows/app/`、`test/v132-audit-fixes.test.mjs`）。
- **上下文窗口浮层词条误译**：`dict/base.json` 将 `Free`（未占用的上下文空间）误译为「免费」，现改为「空闲」；该词条属于纯数据词典，经热同步即可生效，无需升级应用。
- **上下文窗口浮层「用量」面板未汉化**：该面板位于 `data-testid="model-quota-panel"` 容器内，原先被「含 `model` 的容器受保护」规则整体拦截。运行时汉化引擎现仅对其中的固定标签（`Usage`、分组名、`Weekly limit`、`5h limit`、`% left`、`Resets in …`）放行，模型名、正文与显式保护节点仍保持原样，并补充浏览器回归用例；该修复位于运行时引擎，随下一个应用版本发布后生效。
- **Pricing Watch 误报已过期促销价（#48）**：官方价格页在促销结束后仍保留旧促销价与截止日脚注时，脚本此前会把它当作当前官方价并每日报告「价格漂移 / 促销截止日变动」。现在若促销截止日与过渡宽限期均已过、本地已有以该日结束的历史区间且官方报价恰等于该区间价格，则忽略该过期报价，仅与 LiteLLM 及本地当前区间比对；促销未到期或出现真实价差时仍照常告警。Gemini 抽取提示词同步加入当天日期，要求已过期促销优先提取页面声明的标准价。
- **Sync Scoop Bucket 在未配置令牌时发布即失败**：未设置 `SCOOP_BUCKET_TOKEN` 时，公开 Release 自动触发的同步会因缺少 Secret 而失败并发送失败通知。现在自动触发仅输出警告并跳过，手动派发（`workflow_dispatch`）缺少令牌仍明确失败，避免误以为已同步。
- **Windows 端 `cookie` 传递依赖安全升级（RUSTSEC-2026-0594）**：将 `windows/app/src-tauri/Cargo.lock` 中由 `tauri` / `wry` 传递引入的 `cookie` 从 `0.18.2` 升级至 `0.18.3`，经 `cargo audit` 验证零漏洞。

## [1.3.1] - 2026-12-04

### Added
- **Antigravity `2.38.0` 官方词典、指纹与防误译保护适配**：登记并验证 `2.38.0` 官方包指纹与 AST 提取快照（`ui-strings/2.38.0.json`，覆盖 `2.23.0`～`2.38.0`），在 `dict/base.json` 补齐 Workspace Trust、Banked Resets、Gemini API Key、Live Browser、Computer Use、Chrome Cookie 导入、语音反馈、远程技能与节日点缀等 215 条静态词条与 10 条 JSX 内联组整句模板；`runtime/engine.js` 新增 27 条动态模板规则及 5 处防误译内容保护选择器（`workspace-trust-folder`、`session-live-thinking-body`、`live-browser-tab-address`、`automation-command-text`、`dynamic-oauth-callback-uri`），并在 `src/bundle.ts` 过滤 `Content-Type` HTTP 协议头噪声。
- **双端官方配额周期筛选、配额满额等效估算与自定义毛玻璃日期弹窗（macOS / Windows 同步对齐）**：
  - 用量页顶部升级为自适应单/双行混合顶栏与「自定义 ▾」毛玻璃日期弹窗，内置 **本轮 5 小时 / 本轮一周** 官方配额周期快捷选项（支持精确时间戳左闭右开查询与跨午夜按小时分桶）以及 **本周 / 上周 / 本月 / 上月 / 今年** 自然日历快捷预设（含显式 `presetId` 高亮与 8 组 LRU 缓存）（`native/Usage.swift`、`native/UsageQuotaCycles.swift`、`windows/app/src/pages/UsagePage.tsx`、`windows/app/src/components/UsageCustomRangePopover.tsx`、`windows/app/src/lib/usage-cycles.ts`、`windows/app/src/lib/date.ts`）。
  - 新增 **配额满额等效估算弹窗**（macOS `QuotaEquivalenceSheetController` / Windows `QuotaEquivalenceModal`）：按各官方配额池（独立分池，尊重后端共享池归属并排除 Orchestrator）结合本机与已同步 SSH 账本线性反推 100% 满额等效 API 价值与 Token，内置低样本（`< 5%`）、粗略估算（`< 15%`）、未启动、快照过期、部分计价/已计价零金额、缓存命中率（含缓存写入分母）及离线读取失败状态守卫，并支持一键定向刷新配额或跳转至用量页查看该时段完整用量（`native/QuotaEquivalenceSheetController.swift`、`windows/app/src/sheets/QuotaEquivalenceModal.tsx`、`assets/i18n/`）。
- **双端用量分析 CSV 导出（macOS / Windows 同步对齐）**：
  - 用量页与请求明细弹窗的「导出…」统一升级为双格式菜单（**导出为 JSON… / 导出为 CSV…**）；CSV 输出带 UTF-8 BOM 与 CRLF 换行，完整覆盖当前视图模式（按模型折叠或按思考档拆分）、环境/账号筛选、区间加权 `tok/s`、缓存命中率、估算费用与汇总行，内置 RFC 4180 转义、表格公式注入防护（转义 `=+-@\t\r` 前导符）并与账号隐私遮挡保持一致；Windows Tauri 侧新增受 `state_dir` 边界守卫与原子替换保护的 `save_csv_file` 命令（`native/Usage.swift`、`native/UsageLog.swift`、`windows/app/src/lib/csv.ts`、`windows/app/src-tauri/src/commands.rs`）。
- **Windows Scoop Bucket 自动同步模板与文档完善**：新增 `tools/scoop/README.md` 与 `tools/scoop/sync-scoop-bucket.yml.example`（对称于 Homebrew Tap 自动同步并严格纳入 `WINDOWS_ONLY_PATHS` 隔离）；在双语 README、`CONTRIBUTING.md` 与 `tools/install-win.ps1` 补齐 Windows 未签名产物 SmartScreen 放行指引以及 Intel (`x86_64`) Mac 源码构建前置浏览器说明。

### Changed
- **账本流式聚合、可续跑分批列存索引与 IPC/HUD 轻量化**：
  - 移除账本 Worker 侧全量 `IndexedLedgerRow[]` 内存对象缓存，改为 SQLite 单遍流式聚合与按日期范围索引下推（在默认 256 MiB Worker 堆内存上限下通过百万级合成账本聚合与流式费用重估测试，10 万条账本冷启动不再阻塞重建索引，10 万条账本索引就绪后的单周热筛选基准为 5–15 ms）；`event_index` 补建与完工校验拆分为按游标可中断、受 25 ms 时间预算约束的三阶段无锁校验后台任务（`fill -> verify_missing -> verify_extra`），并在前景持续插入时防饿死续排（就绪前自动走兼容查询，索引表约带来 20%–35% 的额外本地 SQLite 磁盘空间开销）（`src/usage-aggregate.ts`、`src/usage-ledger-worker.ts`、`src/usage-ledger.ts`、`src/usage-revalue.ts`）。
  - 请求明细 `usage_events` 新增含 `HMAC-SHA256` 完整性校验与全过滤作用域绑定（覆盖快照版本/ID、实际匹配邮箱与复用 `total`）的不透明 keyset 游标分页（完全向后兼容 `offset`），在正常追加写入期间支持列存游标无缝降级回 `event_revisions`；双端明细导出升级为首屏锁定总数与快照身份、按游标分批流式写入临时文件、校验完整行数后原子提交，并在界面关闭/取消/写错或 Rust 流超时与超额时清理全部临时产物（macOS 导出中止与写入/提交统一串行化至 `exportWriteQueue`）（`src/usage-aggregate.ts`、`native/UsageLog.swift`、`windows/app/src/lib/usage-log-export.ts`、`windows/app/src/sheets/UsageLogModal.tsx`、`windows/app/src-tauri/src/commands.rs`）。
  - 合并 `status` 周期轮询中的重复环境快照投影、剥离配额模型中冗余 `supported_mime_types` 映射并按需增量下发环境节点（`src/main.ts`、`src/ipc-projections.ts`、`src/quota.ts`、`native/Assistant.swift`）。
- **关于页极简化、统一升级前更新弹窗与防打扰 Star 策略（macOS / Windows 同步对齐）**：
  - 精简关于页结构，开源项目卡片仅保留 `Issues` 与 `Star` 两个外链按钮；侧边栏「发现新版本」升级提示统一采用无版本号后缀的清爽蓝色胶囊（浅/深色自适应）；发现新版本时统一通过升级前更新弹窗（macOS 毛玻璃 `UpdateSheetController` / Windows `Modal`）展示精炼更新日志并提供「点亮 Star 支持开源」入口（遵循「点过即停 + 最多跨 3 个版本」本地防打扰策略，存储异常时自动静默隐藏）（`native/About.swift`、`native/UpdateSheetController.swift`、`native/SidebarComponents.swift`、`windows/app/src/pages/AboutPage.tsx`、`windows/app/src/windows/MainWindow.tsx`、`windows/app/src/lib/starPrompt.ts`、`assets/i18n/`）。
- **单模型上下文 HUD 卡片视觉统一与核心指标升级**：将单模型状态下的上下文 HUD 卡片升级为与多模型状态齐平的两段式结构，新增 `Step Cache Reuse / 本步缓存复用` 与独立 `Context Compactions / 上下文压缩` 行，并修复窄分栏中上下文卡片二次定位溢出问题（`runtime/hud-instance.js`、`runtime/hud-popover.js`、`runtime/hud-styles.js`、`runtime/hud-i18n.js`、`assets/i18n/`）。
- **HUD `metrics-engine` 纯结构模块化拆分**：将 5,200+ 行单文件 `src/hud/metrics-engine.ts` 按严格单向依赖拆分为 `src/hud/step-parser.ts`（Protobuf/元数据与子代理引用解析）、`src/hud/context-stages.ts`（多模型与 Orchestrator 上下文阶段分类）、`src/hud/metrics-builder.ts`（指标聚合计算）与瘦身门面 `src/hud/metrics-engine.ts`（完整保留原对外导出签名，零行为变化）。
- **Windows 运行时代理状态探测与双端分协议核验**：Windows Tauri / Win32 Helper 新增运行中 Antigravity 主进程与 `language_server` 代理环境变量及 Chromium `--proxy-server` 探测与状态提示（`matched` / `mismatch` / `overridden` / `missing` / `unknown`），双端均按 HTTP / HTTPS 协议分别核对，缺失证据时保守回报 `unknown` 不报假绿（`windows/win-helper/src/process.rs`、`windows/app/src-tauri/src/antigravity.rs`、`windows/app/src/pages/SettingsPage.tsx`、`native/SystemProxy.swift`）。
- **双端验证范围**：macOS 端已完成全量 Node 自动化与回归测试、百万级与 10 万级账本压测、Swift `-O` 编译与 UI 测试类型检查、无头浏览器回归及 `2.23.0`～`2.38.0` 全版本词典门禁；Windows x64 端已完成 React/TypeScript 生产构建、前端模拟 IPC 冒烟与导出/缓存契约单测，Rust/Tauri 编译测试与安装器冒烟交由云端 Windows CI 验收，成品安装升级待草稿发版后实机核验。

### Fixed
- **发版前全模块安全、隔离与事务一致性收口加固**：
  - **切号提交回执防分裂与 IPC 幂等所有权隔离**：macOS 切号 `COMMIT` 已落盘但回执丢失时，重开连接核对 SQLite 提交前后摘要而非盲目回滚索引与钥匙串，摘要不明时保留 `pending` 与恢复材料；`IdempotencyStore` 引入独立所有权令牌（`reserveWithToken`），防止超时后迟到的旧请求覆写新重试条目结果；陈旧进程锁删除失败纳入统一截止时间与退避，杜绝无限循环（`src/account-switch.ts`、`src/ipc-idempotency.ts`、`src/main.ts`、`src/process-lock.ts`）。
  - **CDP 隔离世界硬守卫、词典与缓存维护事务加固**：对 `CDP.evaluate` 双参及 `evaluateIsolated` 强制正安全整数 `contextId`，并在 `Controller` 跨异步启动与仅 HUD 切换中绑定 `navigationGeneration` 与固定局部 `contextId`，彻底杜绝页面导航期间脚本落入 Main World；词典同步改为先原子落盘缓存再应用运行时词典（失败同步回滚），并对 `remote-feed` 实施目录非链接与归属校验；维护历史查询的日志恢复纳入维护互斥锁，跨盘部分删除失败时按内容指纹拒标 `rolled-back` 并保留 `recovery-required` 与副本（`src/cdp.ts`、`src/controller.ts`、`src/dictionary-feed.ts`、`src/maintenance.ts`、`src/maintenance-journal.ts`）。
  - **「仅手动」零配额 RPC、SSH 分页续传与定价/重估校验**：刷新间隔为 `0`（仅手动）时，双端定时状态与总览轮询切换为 `identityOnly` 身份探测，零触发 `RetrieveUserQuotaSummary`；SQLite `sync_receipts` 兼容扩展 `incomplete` 列（保持 `user_version = 2`）完整往返 SSH 分页未完状态；官方定价源拒绝无日期版本覆盖与非白名单跨域跳转；历史费用重估 `apply`/`restore` 校验候选/备份库 `rate_locks` 摘要一致（`src/account-probe.ts`、`src/accounts.ts`、`src/usage-ledger-worker.ts`、`src/usage-pricing.ts`、`src/usage-revalue.ts`）。
  - **双端更新器、Windows 进程隔离与发版分发门禁加固**：macOS 更新器每次启动轮换独立尝试令牌并清除旧 `ready` 防止旧回执误确认，交换前失败且旧版完好时自动重启旧版，通用收起流程与菜单入口尊重 `.installing` 锁定态；Windows 关停候选筛选与终止复核接入角色分类，严格隔离脱离主进程树的 `language_server` / `sidecar`；NSIS 升级改为同卷暂存展开与哨兵校验后原子切换并在失败时回滚旧目录；Windows 更新检查核验平台 x64 资产与校验文件；公开发布门禁绑定同提交双端 CI 绿灯、Windows 安装器冒烟通过标记与 tag 干净源码树双端摘要重算比对，Homebrew / Scoop 同步收口单并发组并防降级与强制校验包摘要，隐私门禁消除暂存对象读取的 `maxBuffer` 限制并对不可读文件显式报错（`native/UpdateInstaller.swift`、`native/AssistantProcessLifecycle.swift`、`windows/win-helper/src/process.rs`、`tools/gravitybox-win.nsi`、`tools/release-control.mjs`、`tools/update-homebrew-cask.mjs`、`tools/update-scoop-manifest.mjs`、`tools/check-privacy.mjs`、`.github/workflows/`）。
- **账本完整性、快照一致性与双端导出防截断加固**：
  - 将本机 `.db` 源文件物理指纹与入账确认原子写入 SQLite `local_source_receipts` 表，扫描取消在入账提交前强制生效（零确认残余），引入持久化的 `ledger_instance_id`、递增水位 (`maxSeq`/`eventsCount`) 检测、常驻 Worker 回收以及直接以当前库持久导入戳为单一权威源的导入核对，彻底修复重启后或进程存活期同 inode 原地覆盖恢复旧账本后的磁盘会话漏计、旧 JSON 遗留文件跳过重导与内存幽灵残留问题（`src/usage.ts`、`src/usage-scanner.ts`、`src/usage-ledger.ts`、`src/usage-ledger-worker.ts`）。
  - 为 `event_aliases` 记录生效修订 `created_seq`，历史快照分页与 `prune` 清理严格遵守快照 `seq` 可见性边界，修复别名归并或清理交错执行导致固定快照缺行的问题；同时确保遗留基线导入、别名对账与分叉清理自动重置 `event_index` 状态，防止补建完成后索引缺行（`src/usage-aggregate.ts`、`src/usage-ledger-worker.ts`）。
  - 将 SQL 下推时间桶收细至 15 分钟边界并要求全库费率对账标记 (`rates_reconciled_rev`) 就绪后才启用快路径，修复半小时时区 / 30 分钟夏令时跨日分桶偏差及导入 `usage-rate-locks.json` 后热/冷/明细金额不一致；流式重写百万条 `revalue` 预览与确认，确认阶段统一遵循 50,000 行有界 JSON 镜像策略并在同一 SQLite 事务内写入 `revalue_journal` 支持异常后恢复撤销与幂等续写，同步在预览异常或 Worker 硬中断后清理 `ledger-reviews` 孤立临时文件（`src/usage-aggregate.ts`、`src/usage-ledger-worker.ts`、`src/usage-revalue.ts`）。
  - 移除 Windows 导出 200 页 / 100,000 条硬上限静默截断，双端在提前空页、非尾页短页、总数变化、快照变更、取消或写入失败时立即中止并清理临时文件，拒绝保存残缺导出；Rust 导出流补全原子槽位限流、TTL 驱逐与提交前目标路径二次校验（`native/UsageLog.swift`、`windows/app/src/lib/usage-log-export.ts`、`windows/app/src/sheets/UsageLogModal.tsx`、`windows/app/src-tauri/src/commands.rs`）。
- **慢 SSH 隔离、环境版本签名与 Windows 用量缓存竞态修复**：
  - 将 `CdpHudBridge` 按需调度拆分为本机与各远端目标独立推进，保留无活跃分栏零定时唤醒的同时确保慢 SSH 远端绝不拖慢本机 HUD 轮询节奏（`src/hud/hud-bridge.ts`）。
  - 补全 `EnvironmentRegistry` 版本签名覆盖的稳定配额字段（含独立配额池、单模型余量、分组、警告与绝对重置时间，排除易变倒计时文本），修复独立池或单模型变化时 `environmentsRevision` 未递增导致客户端跳过刷新的问题（`src/ipc-projections.ts`）。
  - 为 Windows `AppContext` 用量查询引入请求代次、全局强刷代次与按固定周期键独立代次校验、按周期在途计数及批量写入后同步裁剪的 `latestSeqByKey` 有界淘汰机制，修复跨周期普通请求乱序覆盖新快照与加载态提前结束的问题（`windows/app/src/context/AppContext.tsx`、`windows/app/src/lib/usage-cache-state.ts`）。
- **纯数据词典热同步退让清理与代理联动**：当应用内置词典升版并淘汰本地旧热同步缓存时，启动水合自动清理磁盘残留 `dictionary-cache.json`、重置过时 ETag/SHA-256 并同步落盘干净状态；更新代理配置（`proxy_set`）后自动清除失败冷却，仅在已启用自动同步时按需重调度（未开启时保持零外联）（`src/dictionary-feed.ts`、`src/main.ts`）。
- **自适应主题 HUD 现代色域对比度守卫与上下文卡片两档自适应宽度**：为 `.hud-theme-probe` 补齐 `--secondary-foreground` 与 `--muted-foreground` 探针采样，确保宿主使用 `hsl(...)` / `oklch(...)` / `color-mix(...)` 等现代 CSS 色值定义低对比度辅助文字时仍能准确触发对比度守卫并回退内置安全色；同时将上下文展开 HUD 卡片由固定 `344px` 优化为按状态两档自适应（常规单模型模式收窄至 `296px` 与会话统计 / Token 用量卡片保持一致节奏，启用 Orchestrator 或多模型阶段列表时自动扩展至 `344px` 并实时重算定位）（`runtime/hud-styles.js`、`runtime/hud-instance.js`）。
- **无头测试浏览器缺失前置兜底**：`test/browser.mjs` 在派生无头浏览器前增加 `existsSync` 校验，未安装 Chrome 且未执行 `node tools/setup-test-browser.mjs` 时直接输出清晰可执行指引而非原始 `ENOENT`。
- **发版前全量收口与定价同步加固**：同步 `2026-12-01` 官方定价目录并加固价格巡检（过渡宽限期防回滚、未合入告警兜底与规范化去重）；修复 `purge-forked-clones` 旧别名清理与 `deleteSelfAlias` 索引补写、`ensureEventIndexSynced` 空库/整批次边界、大账本缓存复用键及 `UsageLedger` 后台补建关闭竞态；补全 `EnvironmentRegistry` 稳定签名（`quotaGroups` / `familyModelQuota`）、HUD 次要前景 `fail-closed` 对比度、`hsl()` 解析及仅估算上下文步 `stepCacheRatio` 置空显示 `—`；完善双端隐私导出对历史无邮箱账号与公式注入的脱敏拦截、游标降级 `event_revisions` 账号 `TRIM` 对齐、历史重估未收口恢复日志防覆盖、Windows `UsageCacheCoordinator.invalidate()` 推进代次并清理在途请求、`0`（仅手动）按配置动态停用配额后台定时器与异步复核、双端代理脱敏剥离 URL 后缀、NSIS 半升级中断重试补移旧件保护、Star 提示损坏/写入失败保守隐藏、Windows 维护弹窗快照与导出流限流/锁分离、Win32 助手敏感结构体零 `Debug` + `Drop` 清零，以及 Homebrew / Scoop 同步工作流正式版与清单交叉校验守卫。
- **跨端全模块细节收口与 UX 对齐**：
  - **并发与后台任务竞态防线**：隔离自动刷新取消信号与并发手动刷新，`detectCurrentAntigravityEmail` 与启动身份探测统一走只读 `identityOnly` 路径；动态对齐过期配额补刷周期（`autoQuotaRefreshEpoch`）与 SSH 缓存 TTL；为 `Controller` 远端探测去重加入完成态守卫、`hudOnly` 切换按 `session.updateChain` 严格串行化，以及 `UsageLedger.close()` 排空后终态拒绝防复活。
  - **半小时时区、重估持久化与 Fork/Protobuf 边界修复**：修复精确时间戳小时桶跨半小时时区 900 秒步进、`ledgerEventPage` 分支目标邮箱口径统一、`revalue_journal` 写入回执后持久 `settled` 防历史误锁，以及 `isStrictSubagentSummary` 排除对话分支（Fork）与 SSH Worker Protobuf 投影上限一致。
  - **Adaptive HUD 色彩解析与轻量上下文契约**：移除浅色 `.hud-theme-probe` 硬编码 `#FFFFFF` 回退并基于主机探针单一真值评估对比度，支持无单位 `hsl()` 与 CSS `none` 通道关键词；`dictionary-feed` 启动缓存水合增加容量与非符号链接安全校验。
  - **双端用量配额满额估算与更新安装加固**：为 macOS 配额满额估算弹窗接入可垂直滚动池列表、多账号空目标防误算、千位以上紧凑 USD 展示、查看本轮自动切回「全部环境」并在退出周期还原，以及更新退出通道（`quitForUpdate`）强制收起 `.installing` 弹层与 CSV POSIX 小数点；对齐 Windows 配额刷新透传错误、精确周期下明细刷新保留时间戳、`UsagePage` 报错横幅重试恢复与局部筛选状态同步。
  - **Windows 安全退出隔离与安装器稳定性**：Win32 助手将常规重启与确认清理后台进程隔离至显式 `--include-detached-daemons` 标志；修复 NSIS 升级文件复制后还原 `$INSTDIR`、残留半成品清理与无备份回滚路径弹窗中止；加固 Tauri 并发同路径导出流互斥锁。
- **发版前全量深度审核终验收口加固**：将 `Controller` `hudOnly` 过渡中的 `detach` 移出 `session.updateChain` 消除自等待死锁并重检并发升级探针；将 macOS `QuotaEquivalenceSheetController` 等 6 类弹窗及关联控制器统一改用 `weak var app`、`isClosed` 关闭守卫与关闭/退订提前清理，杜绝宿主释放后通知触发的 `SIGABRT` 闪退，并收敛未上报独立配额池；禁止 `pricing_sync_check` 外部任意 URL 传参、锁定官方定价源白名单/每跳重定向与基线防篡改，补全 `AccountsManager` 非取消并发方取消传递及 `acquireProcessLease` 递归深度上限；修复双端未保存 SSH / 本机实时账号（`liveAccountEmail`）周期下钻上下文丢失、小账本半小时时区 900 秒步进偏差与 Windows 托盘 `observedAt`/未知采样时间兜底，并完成 macOS 自更新交换前清理备份、Win32 代理规则列表 fail-closed、Tauri 导出并发提交锁守卫、`ci-windows.yml` 主干必检与 `check-privacy.mjs` 词边界门禁收口（`src/controller.ts`、`src/main.ts`、`src/usage-pricing.ts`、`src/usage-report.ts`、`src/accounts.ts`、`src/process-lock.ts`、`native/QuotaEquivalenceSheetController.swift`、`native/Usage.swift`、`native/UpdateInstaller.swift`、`windows/win-helper/src/process.rs`、`windows/app/src/pages/UsagePage.tsx`、`windows/app/src-tauri/src/commands.rs`、`tools/check-privacy.mjs`、`.github/workflows/ci-windows.yml`）。

## [1.3.0] - 2026-11-30

### Added
- **用量分析深度增强（Issue `#35`，致谢 `@Agonie0v0` 提议并贡献后端参考实现，macOS / Windows 双端同步上线）**：
  - **区间加权输出速率（`tok/s`）**：基于所选时间区间内全部有效流式样本（`output_tokens >= 10` 且 `streaming_duration_seconds >= 0.1s`）计算 `总输出 Token / 总流式耗时` 加权吞吐（保留 1 位小数，历史无耗时样本时优雅显示 `--`；高量级请求/样本/环图中心金额支持紧凑单位展示，悬停与辅助功能保留精确值），随时间范围动态更新并在模型列表与请求明细中附带速率标注（`src/usage-speed.ts`）。
  - **「按模型｜按思考档」吸顶切换与环图联动**：总览、菜单栏与托盘保持按基座模型折叠；用量页吸顶上下文栏新增「按模型｜按思考档」分段切换（当前周期无思考档变体时自动隐藏），同步重绘「API 费用估算」环图与「模型用量」列表，思考档位原样保留英文徽章（`Minimal` / `Extra Low` / `Low` / `Medium` / `High` / `XHigh` / `Max` / `Thinking`），思考强度后缀正则统一收敛至 `src/model-identity.ts` 单一事实源。
  - **自定义日期区间与长周期自适应分桶**：新增「自定义」时间范围与双端 Apple 风格日历选择器（macOS `DesignDatePicker` / Windows `DatePicker`，默认预填最近 7 天，非法逆序区间内联拦截，上限 3660 天，带 8 组 LRU 缓存）；打开请求明细弹窗时自动以只读徽章继承外层自定义日期区间；趋势图按跨度自适应分桶（单日 24h、2–60 天按日、61–270 天按 ISO 周、>270 天按月）。
- **纯数据词典与版本指纹热同步（默认关闭）**：新增 `src/dictionary-feed.ts` 与设置页「刷新与同步」分组下「自动同步汉化词典」开关，仅从官方仓公开只读路径（`raw.githubusercontent.com` / `cdn.jsdelivr.net` / `api.github.com`）拉取纯数据词典与清单，严禁下发可执行代码，内置 `ETag`、体积/条数/保留率/脚本与 Bidi 字符安全校验及 `dictionary-cdn-purge.yml` 缓存自动刷新。
- **自适应主题 Telemetry HUD**：HUD 卡片动态跟随 Antigravity 原生浅色/深色主题 Token；浅色卡片采用 `90% --background + 10% --onyx-raised` 混合以保留 Solarized / Everforest / Gruvbox / Catppuccin 等原生浅色画布色相，防范深浅切换瞬态污染。
- **Antigravity `2.35.2` / `2.36.0` 官方词典适配与扩展缓存**：登记并验证 `2.35.2`、`2.36.0` 官方指纹与词典（覆盖 `2.23.0`～`2.36.0`），新增 `/feeds` 路由与动态模板、`2.36.0` 浮动输入宿主（`aux-pane-floating-composer`）隔离及 Issue `#38` 全局实体/用户内容防误译保护；无损缓存清理白名单新增 `GPUPersistentCache`。
- **跨平台便捷安装与分发模板**：新增 macOS Apple Silicon Homebrew Cask 模板、自动更新校验脚本与同步工作流草案（`tools/homebrew/`、`tools/update-homebrew-cask.mjs`），以及 Windows x64 强制校验官方来源与 `.sha256` 的 PowerShell 一键安全安装命令/脚本（`tools/install-win.ps1`）与 Scoop manifest 模板/生成器（`tools/scoop/`、`tools/update-scoop-manifest.mjs`，严格隔离于 macOS `sourceDigest` 之外）。

### Changed
- **彻底退役云端直连配额接口与「仅手动」零后台刷新**：移除 `src/account-cloud.ts` 对 `cloudcode-pa.googleapis.com` / `v1internal:*` 的直连配额调用与备用账号临期补刷，配额完全收敛为仅从运行中的本机或 SSH 官方 `language_server` 进程实时读取；保留 6 档刷新间隔（仅手动 / 5 / 10 / 15 / 30 / 60 分钟），选择「仅手动」时后端定时器、SSH 重探测及双端过期待刷钩子全部静音，实现真正零后台定时刷新。
- **CI 分域路由、打包后实运行冒烟与门禁加固**：优化 `.github/workflows/ci.yml` 按变更范围路由并缓存 Swift `-O` 产物，补齐 `ci-windows.yml` 路径隔离；在 `release.yml` 与 `package-windows.yml` 接入打包后实运行冒烟测试（`tools/smoke-test-mac-package.mjs` / `tools/smoke-test-win-package.mjs`）并在 `package.json` 暴露 `smoke:mac` / `smoke:win`；扩展 `tools/check-docs.mjs` 同步校验 `AGENTS.md` 版本上限与 Windows 5 处清单版本一致性。
- **双端验证范围**：macOS 端已完成全量自动化、离屏 UI 与打包冒烟验证；Windows x64 桌面端已完成 TypeScript/Vite 构建、云端 CI 契约与冒烟测试集成，待云端打包与社区真机验收。

### Fixed
- **后端生命周期、隐私与双端一致性加固**：加固后端优雅退出、SQLite 池/账本清理、UTF-8 CLI 解码、`.rel-*` 锁清理、付费订阅等级防瞬态降级 `FREE` 及跨端 `assets/i18n/` 键引用门禁；修复 macOS 单行模型折叠、图标匹配、同步/代理副标题隐私脱敏与自定义导出文件名，以及 Windows 自动刷新静音模式、在线 SSH 配额融合、日历跨月步进与 Win32 原生语言探测。
- **运行时与 HUD 深度加固（`HR-01`–`HR-14`）**：强化实体名嵌套节点与用户内容链接保护、开放 ShadowRoot 穿透限宽、捕获阶段宿主滚动重定位、`performance.now()` 单调计时、隐藏子标签隔离、`swarm_wait` 排除、部分远端 RPC 失败/截断子轨迹防缓存投毒与 `metricsSequence` 单调提交。

## [1.2.2] - 2026-11-25

### Added
- **账号信息隐私遮挡（PR `#34`，致谢 `@Agonie0v0` 发起并贡献 Windows 实现，macOS / Windows 双端统一）**：在总览页、账号页与菜单栏/托盘浮窗的身份或标题旁提供统一纯图标小眼睛一键切换与轻盈眨眼/淡入动效（遵守系统减少动态效果设置），并支持全局快捷键（macOS `⇧⌘M` 与「显示」菜单项，Windows `Ctrl+Shift+M`）；同步脱敏账号昵称（`首字 + •••`）与邮箱（保留区分尾字符便于多账号辨识），全面覆盖账号卡片、推荐横幅、SSH 伴随行、用量筛选下拉框、请求明细、切号/删号确认弹窗、辅助功能标签、弹窗内联错误栏及全局错误/Toast 提示；总览页右键复制邮箱仍保留完整原始邮箱，重命名输入框保留原昵称防误覆写。
- **macOS Intel (`x86_64`) 宿主架构构建与更新保护（Issue `#29`、PR `#31`，致谢 `@lvyandev` 提议并贡献实现）**：原生构建与打包脚本按宿主架构自动选择 `arm64` / `x86_64` 目标并校验内置 Node 与主程序 Mach-O 架构一致；支持按架构拉取固定版本无头测试浏览器；应用内更新仅接受当前编译架构安装包防止跨架构误装，关于页右键复制的版本与环境信息自动附带当前编译架构（Intel `x86_64` 为社区按宿主本地构建支持，官方自动 Release 仅分发 Apple Silicon `arm64` 成品）。

### Changed
- **删号时静默清理关联恢复快照**：删除账号时在后台自动清空 `account-switch-journal-stable.json` 中命中该账号的切号凭据与文件快照（覆盖索引引用、macOS `go-keyring-base64:` 钥匙串载荷及 `state.vscdb` 双层 Base64 Protobuf `userStatus` 行，处于中断待恢复态的切号事务自动跳过保护），同时不再向 `accounts-removed/` 写入删号留档并顺手清理该账号的历史旧留档；用量总账与缓存清理快照保持隔离不动，交互上零新增弹窗或选项。

### Fixed
- **Windows 安全关闭确认、跨分区文件重试与 CI 分支触发加固**：为全部 4 处 `closeAntigravitySafely` 调用透传 `detachedOnly` 避免重复二次确认，补齐 `user_cancelled` 中性提示与 `uipi_access_denied` 提权提示优先级；为 Windows `EXDEV` 跨卷回退补齐 `rmSync` 重试参数；将 `ci-windows.yml` 触发范围扩展至特性与版本分支，并消除 `UsageLog.swift` 未使用变量编译警告。

## [1.2.1] - 2026-11-24

### Added
- **Windows x64 社区共建跨平台支持（响应 Issue `#17` 致谢 `@dysonkai`；PR `#27`、`#30`、`#32` 致谢 `@Agonie0v0` 贡献实现）**：引入同仓隔离的跨平台后端抽象（`src/platform/`）、原生 Rust Win32 助手（`windows/win-helper`，提供 Credential Manager 凭据存取、Named Pipe 同用户 SID / 完整性校验、非破坏性回收站迁移、严格优雅退出边界与进程/端口检查）、Tauri 2 Windows 桌面客户端与系统托盘浮窗（`windows/app`），以及独立非阻塞 `windows-latest` CI 与自包含 ZIP / NSIS 安装包构建流（`tools/package-win.mjs` / `tools/gravitybox-win.nsi`）。macOS 原生主线持续由作者主导并完成实机验证，Windows 预构建自包含安装/便携包已由 `@Agonie0v0` 完成真机验收，随 `v1.2.1` 同步分发（普通用户无需自行构建）。

### Fixed
- **进程隔离与安全边界（`#28`，致谢 `@lvyandev`）**：在账号切换、回滚与存储维护期间隔离 `chrome_crashpad_handler` 与已脱离主进程树的后台守护进程（`language_server` / `sidecar`），修复非英语区域 `ps` 数值解析、孤立子进程清理以及 Windows UIPI 越权关闭提示。
- **双语热适配与视图保护（`#33`，致谢 `@MongoRolls`）**：细化本地权限四档翻译与默认徽章隔离，新增代码查看、Diff、CSV 视口、LSP 引用与 Notebook 代码/输出区域防误译保护。
- **HUD 与多环境用量准确性**：修复 `executor_metadata` 增量扫描在对话回退/截断场景下的历史编排器角色保留；对齐 Windows 凭据 2560 字节容量裁剪、Named Pipe 服务端完整性校验、NTFS 文件锁退避重试及请求明细全量分页导出。

## [1.2.0] - 2026-11-23

### Added
- **SSH 远程窗口零外部 `ssh` 适配**：通过本机 CDP 通道适配 Antigravity `2.33.0+` SSH 远程窗口（不拉起外部 `ssh` 进程），提供完整双语热适配、实时 HUD（含降级状态）、与本机隔离的 `本机 / SSH: <host>` 只读配额查看及活跃 SSH 保护提醒（`src/ssh-context.ts` / `src/ssh-remote-rpc.ts`）。
- **本机 + SSH 统一多环境用量账本**：保持 `PRAGMA user_version = 2` 兼容，新增 `sync_receipts` 原子提交与同源 RPC 增量同步（按 `trajectoryId` 去重并基于时间线判定账号归属），上线合并总览、`本机 % · SSH %` 占比与 `environmentId × accountId` 筛选（`src/remote-usage-sync.ts` / `src/usage-ledger.ts`）。
- **HTTP / HTTPS 网络代理支持**：支持关闭、跟随 macOS 系统代理或手动配置 `http(s)://` 代理，为 Antigravity 注入环境变量并检测运行中进程的代理生效与 Shell 覆盖状态（`src/proxy.ts` / `native/SystemProxy.swift`）。
- **Antigravity `2.34.0` 收录、BTW 分栏与目录更新**：收录 `2.34.0` 官方指纹与词典（`ui-strings/2.34.0.json`），支持 BTW 侧边提问分栏 HUD 观测与克隆前缀去重计费；为 `gemini-2.5-pro` 补全 `> 200K` 上下文阶梯定价、移除 `gpt-oss-120b`，并放宽未来模型前缀识别与过滤非商业订阅等级标签（`src/pricing.ts` / `assets/model-catalog.json`）。

### Changed
- **启动方式重构为「启动时自动打开 Antigravity」**：因新版 Antigravity 官方应用默认不再开启调试端口（且本工具坚持不修改官方安装包），原「跟随 Antigravity 启停」已替换为 **「启动时自动打开 Antigravity」**（打开 GravityBox 时自动驻留菜单栏并拉起带调试端口的 Antigravity），同时将安全重启等待放宽至 15 秒并防止重复触发（`native/Configuration.swift` / `native/AssistantProcessLifecycle.swift` / `native/Preferences.swift`）。
- **SSH 多主机 UI 与用量展示统一**：总览页新增伴生 SSH 主机列表与下钻顶栏、菜单栏支持可展开范围切换胶囊、用量页内嵌环境占比条、账号页新增远端只读卡片，并统一主界面与菜单栏的「部分计价 / 未计价」及「缓存命中率」展示口径（`native/Presentation.swift`）。

### Fixed
- **`sqlite-worker` 稳定性修复（`#26`，致谢 `@Agonie0v0`）**：修复无活跃事务关闭连接时的句柄泄漏，并优化中等 BLOB 的单次切片读取（`src/sqlite-worker.ts`）。
- **原生交互与本地化/安全加固**：完善 `firstMouse` 首次点击响应、`NSMenu` 弹窗锚定与收起行为；隔离 IDE 内联/非内联翻译模板并新增组合式回退，同时加固切号回滚与维护进程守卫（进程探测为 `unknown` 时拒绝清理）。

## [1.1.3] - 2026-11-21

### Added
- **JSON Account Import & `0600` Backup Export（`#20`，致谢 `@Allenbayern`）**：由账号页头部统一「管理账号…」入口唤起三卡式 `AddAccountSheet`（「保存当前账号 + 导入账号 + 导出账号」）；后端 `importAccountsFromJson` / `exportAccountsBackup` 支持单文件、多文件与目录批量导入（单锁批量事务、按标准化邮箱去重以隔离外部 ID 碰撞），导出需经二次交互确认并由后端直接以 `0600` 权限原子落盘（IPC 零凭据返回，且禁止覆写内部状态目录文件）。

### Changed
- **Antigravity `2.34.0` Runtime Auto-Adaptation & Orchestrator Plan & Execute HUD**：支持运行期自动感知新版本宿主模型元数据与动态容量（含 `-tiered` 分级变体统一归一）、自适应高覆盖率全量翻译（含词典重载保活）及 Orchestrator + Executor 双阶段对话上下文与模型简称精准呈现（`src/hud/` / `src/model-catalog.ts` / `src/controller.ts` / `runtime/hud-*.js`）。
- **Upstream `QuotaSummaryGroup` SSOT & Future Pool Presentation**：以官方 `RetrieveUserQuotaSummary.groups[]` 为配额分组单一事实源，准确投影独立多窗口配额池并彻底隔离 `Orchestrator` 编排器元模型（`src/quota.ts` / `src/account-quota.ts` / `native/QuotaPresentation.swift` / `native/ModelIcons.swift`）。
- **Authoritative Remote Pricing Catalog & Official Host Watch**：`assets/pricing-feed.json`（保留 `schema: 1`）支持随包冷启动水合与完整生效快照接管，远端同步可直接热更新公开模型清单、别名、容量与中英定价依据（`ETag` / `304` + SHA-256 去重 + `pricingRevision` 实时联动界面与 HUD）；GitHub Actions 价格巡检改以 Antigravity 官方模型文档为权威真值源做原文精确核对与宿主过滤（忽略非宿主模型），核验通过后自动合入公开费率。
- **Thinking-Variant Usage Summary Folding**：原生主窗口用量页、总览热门模型卡片及常驻菜单栏面板（`ModelUsageFold`）自动将同一基础模型的思考程度变体（`-low`、`-medium`、`-high`、`-xhigh`、`-extra-high`、`-extra-low`、`-thinking`、`-max`、`-tiered`）合并汇总按消耗降序展示 Token、请求数与费用并同步折叠后待定价模型计数，同时保留请求明细流水原始模型标识。
- **Same-Origin `agy` CLI Credential Sync & Compliant Switching（`#19`，致谢 `@Allenbayern`）**：切号与回滚时按非侵入原则同步已存在的同源 CLI 凭据文件（`~/.gemini/antigravity-cli/antigravity-oauth-token` 与 `~/.gemini/jetski-standalone-oauth-token`，不主动新建且完全隔离 `@google/gemini-cli` 凭据）；无 `.env` 凭据配置时允许持有有效 `refresh_token` 但 `access_token` 已过期的账号正常切号，并将 CLI 同步隔离于桌面端 7 天回滚文件摘要锁之外，确保 CLI 外部续期后仍可完整对称回滚。
- **Three-Tier Periodic Quota Refresh & Dynamic Stale Threshold Alignment**：建立「后端过期待刷巡检（启动 5 秒 + 30 秒周期，按配置间隔冷却防离线/报错重试风暴）+ 原生 `Assistant` 定时刷新与唤醒补刷 + 手动按需刷新」三层配额刷新机制；前后端统一将配额过期阈值动态对齐所选刷新间隔（`resolveQuotaStaleSeconds` / `quotaStaleThresholdSeconds`，默认 15 分钟，间隔大于 15 分钟时自动放宽为 `interval + 2m`），覆盖后端配额概览、Argon/Carbon 独立池、主窗口账号卡片与常驻菜单栏面板并在切换刷新周期后即时生效。
- **Menu Bar Floating Panel & Keyboard Polish (`MenuFloatingPanel`)**：将菜单栏展开面板由 `NSPopover` 重构为非激活可聚焦浮窗 `MenuFloatingPanel`（顶边锚定自适应平滑伸缩，保持 `.statusBar` 窗口层级，支持全屏、跨空间与台前调度可达），并新增主窗口与菜单面板 `⌘1/2/3` 快捷键、分段控件左右键切换与焦点环重绘、状态栏微点提示、15 秒用量缓存自动刷新及过期定价页脚提醒（`Assistant` / `MenuPanelController` / `MenuPanelComponents` / `DesignControls`）。
- **Safe Relaunch Banner & Closed-Loop Trigger（`#21`，致谢 `@willingning-coder`）**：优化未开启调试端口提示横幅的紧凑排版，将「安全重启以连接」精简为点击后直接优雅退出重连（移除冗余二次确认弹窗）；修复 Antigravity 无调试端口运行时点击「打开 Antigravity」仅激活原窗口却忽略 `--remote-debugging-port=0` 的问题（自动转入安全重启流程）、避免外部独立/残留 `language_server` 进程导致 10 秒退出等待误超时，并在重启完成后主动校验 `DevToolsActivePort` 监听与调试参数是否真正生效（`AssistantProcessLifecycle` / `MenuPanelController` / `Pages`）。
- **Antigravity IDE Runtime Localization & Future Model Compatibility**：补充 Orchestrator / Input Box 等新增交互界面词典、上下文动态模板规则与模型名保护白名单，保留 `Orchestrator` / `Executor` 英文术语、推理档位标签（`Low` / `Medium` / `High` / `Extra` / `Max`）及 `Enter` / `Cmd+Enter` 发送快捷键，放行系统设置内 `Orchestrator/Executor Model` 设置行，并支持动态识别 Ultra Gemini 共享池模型与未来世代模型（Claude Mythos / Fable、GPT-6+ 等）归类排序（`dict/base.json` / `runtime/engine.js` / `src/bundle.ts` / `src/coverage.ts` / `PricingSyncSheetController` / `QuotaPresentation`）。
- **Standby Account Quota Tracking, Pre-Expiry Refresh & Recommendations**：针对 Antigravity `2.34.0` 环境变量本地通信与单一 macOS 钥匙串活跃会话限制下未激活备用账号访问令牌约 1 小时后无法后台续期的边界，新增备用账号自动跳过过期云端刷新、临近过期自动补采末班车快照、切入/切出时顺手同步最新登录态、已过重置时间标示「预计已重置」（底层保留原始快照不虚构满额数值），以及三层智能切号推荐与通俗易懂的双语提示（`account-quota.ts` / `accounts.ts` / `account-switch.ts` / `ipc-projections.ts` / `main.ts` / `native/` / `assets/i18n/`）。
- **Unified HUD Prior Model Context & Neutral Role Badges**：取消「Orchestrator 上下文」独立特例标题，将多模型与编排器阶段收敛为单一平铺「曾用模型上下文 / Prior Model Context」列表（仅展示非当前模型）；上下文卡片顶部微调至 `344px` 保持单行不折行，并以统一的原生磨砂中性灰胶囊标记「规划 / Plan」与「执行 / Exec」角色（`runtime/hud-instance.js` / `runtime/hud-styles.js` / `runtime/hud-i18n.js` / `assets/i18n/`）。

### Fixed
- **HUD Streaming, Subagent Attribution & Projection Accuracy**：修正独立子代理分栏 `backendIsStreaming` 门控与退出复位、`findLastSubstantiveStep` 跳过尾部透明交接步（`101`/`98`）、`isSubagentTrajectory` 排除 `trajectory_metadata_blob` 自身 UUID 引用防误判、`step_type 85/127/132` 双大字段超 64KB 时保留 `render_info` Protobuf 投影、`hasValidStartedAtField4` 未来时间戳上界校验、`resolveEffectivePricingTable` 历史账本回退 `billingPrices` 与远端清空复位，以及多子代理跨并发波次两阶段防抖保活与严格隔离父会话的同子库模型回退（`hud-instance.js` / `metrics-engine.ts` / `sqlite-worker.ts`）。
- **Account Readiness, Enterprise Boundary, Recovery & Pricing Integrity**：补齐 `quota_refresh_error_code` 四端投影并收敛非鉴权错误误报；抽取 `resolveUnsavedLiveSubscriptionTier` 防止未保存 `enterprise_vertex` 账号误判 `FREE`；补齐中断回滚恢复路径对同源 `agy` CLI 凭据的对称还原、`autoHealUnpricedHistory` 仅统计实际有效新落锁数量、`importAccountsFromJson` 非字符串字段类型清洗与换新 `refresh_token` 时重置过期 `access_token`、`MenuFloatingPanel` 淡入与异步缩放顶边锚定竞态、菜单栏单账号卡片 `QuotaPresentation.warningSummary` 渲染、`PricingSyncSheetController` 空格型 `Orchestrator <Model>` 折叠、对齐 Claude API / Gemini Developer API 最新官方定价来源与生效区间，并消除 `AppUpdateManager` Swift 6 Sendable 编译警告（`account-quota.ts` / `accounts.ts` / `account-switch.ts` / `usage.ts` / `pricing.ts` / `main.ts` / `Assistant.swift` / `AppUpdateManager.swift` / `model-catalog.json` / `pricing-feed.json`）。
- **Antigravity `2.34.0` Live Quota Probe & Current Account Save（`#24`，致谢 `@YangFuting`）**：兼容 Antigravity `2.34.0` 将本地 `language_server` CSRF 令牌从命令行参数迁移至环境变量 `ANTIGRAVITY_SERVER_CSRF_TOKEN` 的变更（通过 `ps eww` 读取同 UID 进程环境并结合扩展端口与端口探测兜底，规避误退化到云端 `missing_oauth_client` 报错）；修复「保存当前账号」合并桌面 `state.vscdb` / 钥匙串凭据时保留最新 `access_token` 与过期时间，并在实时配额刷新失败时不落盘过期/空配额缓存，同时补齐未配置 `.env` 场景下禁用/过期错误码提示文案（`account-probe.ts` / `accounts.ts` / `account-quota.ts` / `assets/i18n/`）。

## [1.1.2] - 2026-11-19

### Added
- **Antigravity `2.33.0` Support & Debug-Port Safe Relaunch**：登记并验证 Google Antigravity `2.33.0` 官方包指纹与 AST 提取快照（`ui-strings/2.33.0.json`），补全 `2.33.0` 新增词条至 `dict/base.json` 及 `23` 条动态/内联 `TEMPLATE_RULES`（覆盖 `2.23.0` ~ `2.33.0`）；在 `AssistantProcessLifecycle` 全部拉起/重开路径统一传入 `--remote-debugging-port=0`，并在检测到 Antigravity 已运行但未开调试端口时通过 `debug-port-missing` 状态引导用户确认后优雅退出重连（严禁后台强杀）。
- **Gemini 4 Neon, Legacy Flash-Lite Pricing & Pricing Watch Staging**：新增 `gemini-4-neon` 正式基准费率以及 `gemini-2.5-flash-lite`、`gemini-3.5-flash-lite` 历史基准费率（`model-catalog.json` / `pricing-feed.json`），支持已定价历史 Flash-Lite 模型的目录展示与折叠归档，同时保留对 `gemini-4-hydrogen-sonar` 等未定价活跃模型的识别（`src/pricing.ts`）；远端价格巡检（`tools/auto-update-pricing.mjs` / `.github/workflows/pricing-watch.yml`）支持自动暂存已发现官方费率的新模型候选（`staged_new_count`）。

### Changed
- **Decoupled Partial Cost Badges & Family-Folded Pricing Sheet**：将主窗口总览/用量页与菜单栏面板中的「部分计价 / 部分」从金额主数值前缀解耦为独立语义徽章，并在模型明细精确标注「待定价 / 部分计价」（菜单栏简写「部分 / 待定价」）；`PricingSyncSheetController` 将未定价活跃模型按基座模型家族自动折叠归并、展示涵盖变体与统一提示横幅，并移除触发横幅时的冗余头部副标题（`Pages.swift` / `Usage.swift` / `MenuPanelController.swift` / `MenuPanelComponents.swift` / `PricingSyncSheetController.swift`）。
- **Add-Account Sheet & Account Card Layout**：移除了「添加账号」弹窗中开发遗留的「Google 授权登录…」界面入口，精简为单卡确认布局（直接展示当前账号与「保存当前账号」导入入口，后台仍保留基于 `.env` 凭据的备用账号静默续期刷新配额能力），并优化账号卡片标题与徽章的水平挤压与省略表现（`Accounts.swift` / `AddAccountSheet.swift` / `account-quota.ts`）。
- **Usage Protobuf Projection**：优化用量历史数据库解析与分块投影限制（`USAGE_PROJECTION_VERSION = 2`、`USAGE_PROTO_LIMITS`），降低超大会话记录读取开销（`protobuf-projection.ts` / `usage-scanner.ts`）。

### Fixed
- **Main App & Menu Bar Backup Account Quota Sync**：修复在主窗口刷新已过期的备用账号配额后，菜单栏面板仍残留「已过期 / 数据已过期」状态的问题；为 `fetchAccountList` 增加 `accountListPendingRefetch` 排队重拉与 `accountsRevision` 匹配校验，单账号刷新后立即就地更新 `cachedAccounts` 并同步刷新菜单栏面板，`MenuPanelController` 在打开/切入配额与账号页签时校验 15 秒新鲜度，并统一主窗口折叠摘要与菜单栏对分窗口部分过期的展示口径（`Assistant.swift` / `AssistantAccountUsage.swift` / `MenuPanelController.swift` / `MenuPanelComponents.swift` / `Accounts.swift` / `src/main.ts`）。
- **HUD Subagent Running vs. Waiting/Standing-by Accuracy**：将子智能体运行态步状态（`1=PENDING`、`2=RUNNING`、`8=GENERATING`）与轮次耗时活跃状态分离，排除 `WAITING(9)`、`swarm_wait` 待命步与兄弟并发防抖拖活，并在前端 `hud-manager.js` 排除 `waiting` / `standing_by` / `blocked` / `needs_attention` 等非运行圆点与横幅混杂数字，修复 Swarm 场景下 HUD 子智能体数量虚高的问题。
- **IDE Bilingual Inline & SVG Icon Localization**：扩展 `engine.js` `INLINE_TAGS` 以支持 `<svg>` 图标占位及 `svg + span + button + span` 提示行整句映射，补齐“项目已存在”多片段弹窗、“创建项目”重复文件夹提示与“对话已归档”含图标通知等界面汉化。

## [1.1.1] - 2026-11-18

### Added
- **Full App Localization (`简体中文` / `English`)**：新增 GravityBox 自身原生 Swift AppKit 界面（`native/L10n.swift`）、Node 后端（`src/i18n.ts`）与 IDE 会话状态栏（`runtime/hud-i18n.js`）完整中英双语支持，基于外置语言包 `assets/i18n/en.json` 与 `assets/i18n/zh-Hans.json` 实现零重启实时切换。
- **System Language Following & Packaging**：设置页新增「显示语言 / Display Language」选择器（支持「跟随系统 / Follow System」「简体中文」「English」）；`tools/package-mac.mjs` 依据语言包自动写入 `Info.plist` `CFBundleLocalizations` 并随包同步双端语言资产；新增 `test/i18n-foundation.test.mjs` 与 `test/native-i18n.test.mjs`。
- **Antigravity `2.32.2` Support**：登记并验证 Google Antigravity `2.32.2` 官方包指纹与界面串提取快照（`ui-strings/2.32.2.json`），现已覆盖 `2.23.0` ~ `2.32.2` 全系列受支持正式版。

### Changed
- **Unified Language Lifecycle**：融合 Antigravity 界面汉化开关与全局语言偏好，语言切换实时联动原生窗口、菜单栏面板、后端状态消息与嵌入式 Telemetry HUD，并同步更新版本标识、截图脚本与发布文档至 `1.1.1`。
- **Modular Refactor & Bundle Hygiene**：将超大源码拆分为职责内聚的子模块（`DesignControls`、`SidebarComponents`、`LiveStatus`、`Badges`、`Charts`、`MaintenanceComponents`、`MaintenancePopover`、`MaintenanceSheetController` 与 `pricing-catalog-runtime`），精简 `package.json` 重复版本脚本并清理未引用遗留脚本与双份打包资源副本。
- **CI & Release Hardening**：收窄 `.github/workflows/ci.yml` 变更豁免清单以覆盖 `assets/i18n/`、`model-catalog.json`、`pricing-feed.json`、`ui-extraction-manifest.json` 门禁，并将 `test/pricing-catalog-sync.test.mjs` 纳入 `pricing-watch.yml`；强化 `tools/check-docs.mjs`、`tools/release-integrity.mjs` 与 `tools/package-mac.mjs` 的校验规则与打包产物洁净度。

### Fixed
- **macOS 15.1 Motion Crash（`#15`，致谢 `@Rentrer`）**：修复 `DesignMotion.cancel()` 在 `CADisplayLink.invalidate()` 后冗余调用 `remove(from:forMode:)` 导致 macOS 15.1 主线程 `EXC_BAD_ACCESS` (`SIGSEGV`) 闪退的问题，并为 `CADisplayLink` 引入弱引用 Target 代理与生命周期回归测试。
- **Cross-End Bilingual & UI Lifecycle**：修复 `controller.ts` `backend.*` 键名前缀双写、`resume`/`reapply` 从英文切回中文未持久写回、英文 HUD 流式测速误显 `0 tok/s`、收起状态菜单栏面板滞留旧语言、活动模态 Sheet（含 `AccountPolicySheet`、`AddAccountSheet`、`UsageLogController`、`PricingSyncSheetController`、`MaintenancePopover`）实时语言同步与 OAuth 取消回收、`DesignButton` 无拷贝矢量图标着色、`SidebarLaunchButton` 英文宽度约束冲突及全应用零 Tooltip 约束。
- **HUD Telemetry & Dictionary Accuracy**：修复后端重启后 HUD `metricsSequence` 归零卡死、多模型切换 `gen_metadata` 串借、子代理缓存驱逐与 `render_info > 64KB` 截断丢失、中止会话 `status=6/7` 计时器空转、上下文基线步序错位及紧凑断点对齐问题；清理 `dict/base.json` 6 个全局虚词与半句漏译，解耦设置页上下文识别，统一「侧边提问」与「对战模式」术语。
- **Usage, Pricing, Quota & Security Boundaries**：修复 `resolveDatabaseModelFullName` 别名优先级与无锚点前缀匹配、`loadRateLocksOnce`/`UsageLedger` 瞬时错误保护、Worker 线程同步 `remote_pricing.json` 元数据、防降级/防跳转/流式限流远端价格同步、缺失 `cacheWrite` 锁自愈/重估守卫与跨 inode 事件归并；修正 `mergeGroupSets` 多端点优先级、`paidTier`/`AI Premium` 解析与重授权状态复位；补强 `BackendBridge` `NSLock` 并发安全与 `main.ts` 优雅退出等待及 Socket/状态目录前置校验。

## [1.1.0] - 2026-11-14

### Added
- **In-IDE Telemetry HUD**：上线 Antigravity 输入框下方三联遥测胶囊（会话概览 / Token 消耗 / 上下文水位）及独立悬浮弹层；支持实时区分模型思考（实心蓝）与工具执行（呼吸蓝）状态、TTFT / 真实 TPS / 本轮用时与模型及工具耗时拆分、高对比度进度条及一键中英文双语独立开关。
- **HUD Popover Redesign**：会话统计卡片引入虚线分隔总平均与本轮实时数据，新增「最近一步 TTFT」与「最近一步 TPS」并统一「本轮用时」等字段为固定占位格式。
- **Storage & Maintenance v2**：新增存储与维护 v2（三分类缓存扫描、废纸篓软删除、7 天恢复点管理及账本数据维护），默认隔离核心 `state.vscdb` 与凭据。
- **Pricing / Usage**：新增模型定价同步明细弹窗（`PricingSyncSheetController`），支持查看各官方模型时序定价、执行公开定价表（GitHub Raw / jsDelivr）同步与历史用量账本重估预览/应用。
- **i18n / Dictionary**：新增对 Google Antigravity `2.31.0`、`2.31.2` 与 `2.32.1` 官方版本的指纹登记、文案抽取与分层词典适配（现已覆盖 `2.23.0` ~ `2.32.1` 全系列受支持版本）。
- **Packaging / Compliance**：DMG 安装包内补充随附项目根 `LICENSE` 副本并纳入构建完整性校验清单。

### Changed
- **About & Updater UI**：移除独立更新弹窗（`UpdateSheetController`），将自动更新开关、检查更新、安装提示与版本信息内联整合至「关于 (`⌘5`)」侧栏页面；主窗口侧栏统一精简为 5 页交互结构并同步深浅色实机截图资产。
- **Usage / Model Normalization**：统一用量看板、账本聚合与账本重估（`revalueLedger`）对 `MODEL_PLACEHOLDER_M667/668/669`、推理强度后缀（`high` / `medium` / `low`）及双阶段 Orchestrator / Worker 模型的原始机器学习模型名解析。

### Fixed
- **HUD / Duration & Clocks**：使用物理时间区间并集去重并发工具与并行子智能体的耗时统计，隔离历史轮次未闭合步与 `status=6/7` 终止态步对 `inFlight` 时长与活跃计数的污染，并将前端走表速率严格封顶为 1x 物理时间，解决并发工具/子智能体期间计时倍速快进的问题；保留真实活跃长耗时工具的占位 `end` 兼容。
- **HUD / State Recovery**：修复 HUD 在 `unavailable` / `loading` 状态恢复为 `ready` 后 `#val-tps-latest` 残留 `hidden` 导致永久不可见的缺陷，确保固定占位值正确重置为 `—`。
- **Accounts / Switch & Quota**：修复切号时 LaunchServices 退出等待与 Antigravity 重启核验重试逻辑；隔离菜单栏配额警告展示状态；将 Node 后端最大老生代内存限制提升至 256MB 以避免超大历史账本分析发生 OOM。

## [1.0.5] - 2026-11-09

### Added
- **i18n / Dictionary**：为 Antigravity 2.30.0 设置面板新增的“界面布局 (Interface Layout)”模块提供标准化汉化支持，收录“界面布局”、“知识工作”、“软件工程”及对应精简/完整界面的说明文案。

### Fixed
- **Maintenance / Cleanup**：修复在 Antigravity 运行时点击“清理选中缓存… -> 退出并清理”因应用退出刷盘改变缓存指纹而报错“缓存内容或路径已变化，请重新扫描”的问题，在应用退出静止后自动重新获取最新扫描令牌再执行清理，并引入互斥锁防止并发扫描与清理/恢复交错。
- **Updater / Lifecycle**：修复后台静默检查更新遇到非 200 响应（如 GitHub API 403 限流）时未复位状态、导致更新弹窗长期停留在 `.checking` 状态的问题；修复静默预下载进行中点击“立即更新 / 安装更新”被忽略的问题，支持预下载完成后自动衔接安装。
- **Updater / Storage**：将 `UpdateInstaller.acknowledge` 移入后台队列并与 `isConfirmed` 确认等待衔接，消除主线程全量哈希计算开销；扩展 `cleanupObsoleteUpdateArtifacts` 扫描 `updates/transactions/` 目录，清理中断的 `install-*` 目录及已确认事务中残留的暂存 `GravityBox.app` 与 `installer` 副本，保留 `install-receipt.json` 恢复凭证。
- **Accounts / State Sync**：修复 `watchState()` 提前更新 `statusValue.accountsRevision` 与 `liveAccountEmail` 导致后续 `refresh()` 漏判账号变更的问题；修复运行未保存账号时清空已配置 `activeId` 导致主窗口与菜单栏状态分裂的问题；统一 `dashboard_summary`、`status` 与 `account_list` 对本机实时配额与已保存套餐/分组的合并逻辑。
- **Accounts / Quota**：仅在存在未验证配额数据时归档 `quota-rejected` 快照并限制保留最近 20 份记录，避免定时的重复 403 错误导致目录无限堆积；在 `account_switch_preflight` 中同步检查 `Antigravity - Insiders.app` 运行态，与切号守卫保持一致。
- **i18n / Controller**：修复后台界面包探测（`inspectBundleInBackground`）在用户暂停汉化后完成时把状态误覆写回 `connected` / `adaptive` 的竞态；为窗口本地服务尚未就绪的场景增加有界延迟重同步，并消除初次注入失败时的重复错误追加；为原生 `setTranslationEnabled` 增加请求代数保护，防止快速连续拨动开关时旧回调覆写新状态。
- **i18n / Engine**：移除 `injectMicroPatch` 对 `[data-gravitybox-loc="1"], [data-gravitybox-ui]` 注入的硬编码 `font-family` 与 `-webkit-font-smoothing: antialiased` 覆盖规则，使所有汉化节点自然继承宿主的 `--font-family` 与 `--editor-font-family` 设置，并消除查看用量弹窗异步刷新前后因 GPU 合成图层切换导致的字体先粗后细跳变。
- **SQLite / IPC**：为 `SqliteReadSnapshot` 空闲 Worker 池增加 `exit` 与 `error` 守护监听，并在 `close()` 时清理在途挂起请求与定时器，防止复用已退出 Worker 导致 8 秒超时或未捕获异常；完善 `IdempotencyStore` 超时回收与容量淘汰策略，补齐 `main.ts` 早期信号锁释放与 `dashboard_summary` 的 `skippedLargeRecords` 字段透传。
- **UI / Layout**：修复菜单栏配额卡片将未标明周期的 Gemini 4 Argon 默认显示为“每周”的问题；统一主窗口账号页与菜单栏账号页中“已选记录”徽章为 `Design.inactivePill`；修复菜单栏配额空态按钮“前往账号页添加…”跳往总览页的问题；优化 880pt 最小窗口宽度下 `QuotaBarView` 间距与重置倒计时布局、弹窗头部副标题换行抗压缩及多级 Sheet 关闭顺序。

## [1.0.4] - 2026-11-08

### Added
- **i18n**：正式适配 Antigravity `2.29.0` 与 `2.29.1` 官方版本，登记新版本 `main.js` SHA-256 指纹，补齐 2.29.x 新增的语音音色专有名词（`Arlo`、`Cleo`、`Finn`、`Fola`、`Gero`、`Lora`、`Neno`、`Olin`、`Tari`）、`Google Chat` 及配额/环境限制提示词条，覆盖 2.23.0 ～ 2.29.1 官方受支持版本词典词条。
- **Updater**：更新缓存仅在新版身份校验、后台就绪及成功确认后清理；安装事务与旧版本恢复副本单独保留，避免自动清理影响失败回退。
- **Updater**：新增成功确认后的自动清理流程（`AppUpdateManager.cleanupObsoleteUpdateArtifacts`）。应用仅启动、版本变化或带有更新重启标记均不触发清理；新版确认成功后才清理 `updates/` 下版本不高于当前运行版本的历史缓存目录、中断的 `.dmg.part` 临时文件与 `install-*` 暂存目录；并在更新重启或升级完成运行验证后，自动卸载残留的 `/Volumes/GravityBox*` 磁盘映像卷；不扫描或访问用户的 `~/Downloads` 目录，杜绝系统权限弹窗与隐私越界。
- **Configuration**：配置模型新增 `lastCleanedVersion` 字段，支持跨版本手动拖拽升级成功验证后记录历史安装包清理状态。

### Fixed
- **Updater / Cleanup**：DMG 与校验文件统一延后至安装成功确认后清理；等待后台、安装失败或恢复受阻时保留安装包，移除失败路径中的提前删除。手动拖拽升级也在运行包签名验证与后台就绪后才清理。
- **Updater / Integrity**：SHA-256 校验文件缺失、无法读取、格式错误、文件名不匹配或哈希不符时停止升级；复用缓存和安装前重新核对哈希，当前 App 可继续使用。
- **Updater / Recovery**：在目标磁盘暂存并验证新 App，通过原子交换保留旧版本；新版本后台就绪后才确认安装，启动失败则恢复旧版，并保留中断恢复记录。
- **Accounts / Recovery**：撤销切号新增持久恢复事务，数据库、账号文件与钥匙串按实际提交结果对账；中途失败补偿，补偿受阻时保留材料并支持重试，避免混合账号状态。
- **i18n / UI**：连接异常（`mode == "error"`）时汉化开关显示为“关”并提示“连接异常，点击重试”，一键开启即发送 `resume` 触发重连，无需先关再开；开关命令在途期间，陈旧状态快照不再把开关短暂弹回旧状态（`pendingTranslationTarget`）。
- **Backend**：将 `processArguments` 迁入 `BackendBridge`，使 `Backend.swift` 可脱离 `Assistant.swift` 独立编译，修复 `native-repair` 测试编译失败。
- **Backend / Gatekeeper**：修复部分用户通过 Finder 右键首次打开应用时，macOS 仅解除主二进制隔离而保留 `Contents/Resources/runtime/node` 的 `com.apple.quarantine` 属性，导致内嵌 Node 后端被静默拦截、`translationSwitch` 长期灰置不可点击的问题；启动子进程前自动清理内嵌运行时与资源目录的 Quarantine 扩展属性。
- **Backend / Process Lifecycle**：启动后端前自动检测并清理遗留的旧 `backend.lock` 孤儿进程与失效 `control.sock`，重置重连计数并在用户手动拨动汉化开关时按需拉起后端；修复 `watchState` 因 `ownedPID` 时序差丢弃状态快照的问题。
- **i18n / UI**：重构原生偏好设置（`PreferencesController`）、菜单栏（`Assistant`）与后端 `Controller` 的汉化开关状态同步机制（新增 `translationEnabled` 字段与乐观状态更新），并将 `DevToolsActivePort` 陈旧端口探测降级为等待态（`waiting`）而非错误态（`error`），解决开关在 `starting` / `error` 状态下反发 `pause` 或点击后立刻弹回关闭的问题。
- **Updater**：修复预下载缓存 `.dmg` 被系统或外部清理后，更新弹窗仍残留 `readyToInstall` 状态的问题，新增 `hasDownloadedUpdateReady` 与 `validateCachedDMGState()` 实时核对磁盘文件存在性。
- **UI / Design**：统一主窗口总览页（`DashboardPage`）与状态栏快捷面板（`MenuStatusCard` / `MenuPanelController`）中 `FREE` 套餐徽标及“已选记录”中性状态胶囊为 `Design.inactivePill`，消除残留系统默认浅灰背景导致的视觉割裂。
- **UI / Design**：修复点击“检查更新”或“管理缓存”时，处于禁用/扫描态的主操作按钮（`DesignButton`，如“检查中…”与“清理选中缓存…”）因 `path.fill()` 未预设填充色而在半透明蓝色渐变底层铺满纯黑（`#000000`），导致按钮瞬间变为深藏蓝色的问题。
- **Updater / UI**：精简并重构检查更新弹窗（`UpdateSheetController`）卡片布局：移除头部“构建 1000x…”胶囊与“正在连接 GitHub Releases…”副标题，将 `GravityBox` 标题及版本号胶囊下移并与右侧 `GitHub ↗` 按钮保持水平居中对齐；移除“版本说明”右侧状态胶囊与“关闭”按钮左侧独立转圈指示器，改为在“检查中…”、“下载中…”、“正在安装…”主胶囊按钮内部内嵌白色旋转指示器。
- **Updater / Sidebar**：开启“自动更新”后后台仅检测并预下载新版本而不自动覆盖安装；检测到可用更新时，在主界面侧边栏底部“打开 Antigravity”胶囊上方动态展示视觉风格统一的“安装更新”提示胶囊，点击即可一键触发更新安装。
- **UI / Accessibility**：统一总览页（`DashboardPage`）与请求明细页（`UsageLogController`）在浅色/深色模式下的异常与预警文字颜色为高对比度语义色（`accessibleWarningColor()` / `accessibleDangerColor()`），提升浅色白底卡片上的可读性。

## [1.0.3] - 2026-11-08

### Added
- **Accounts**：原生账号中心（AccountsPage）新增配额折叠卡片特性，支持顶部全局“收起配额/展开配额”按钮与单卡独立展开/折叠控制。
- **Accounts**：卡片折叠后自动收缩高度（降低超 100pt），并以自适应胶囊徽标展示紧凑摘要（如 `Gemini 91%`、`Claude/GPT 0%`），提升多账号列表浏览效率。
- **Configuration**：原生配置数据模型新增 `accountsCollapsed` 偏好项并支持本地持久化存储，启动与切页自动保持用户视图选择。
- **UI / Design**：优化中性灰胶囊徽标（Inactive Pill Badge）与数据看板（DashboardPage）空态徽标在 macOS 亮色与暗色模式下的视觉表现。
- **Test**：新增原生 Swift Headless 界面自动化测试，完整覆盖账号卡片收起/展开、状态切换及配置持久化断言。

### Fixed
- **i18n**：全面修复 Antigravity 2.29 版本汉化失效缺陷。
- **i18n**：放宽 CDP 与运行时路由白名单正则，适配 2.29 新增的 `/chatski-connect`、`/c`、`/c/_new` 等路径，防止新会话窗口被误拦截过滤。
- **i18n**：重构 DOM Ready 页面就绪契约检测，支持大小写不敏感侧边栏选择器（`[aria-label*="Sidebar" i]`）、新版输入框（`[data-testid="agent-input-box"]`）与新版设置对话框。
- **i18n**：在页面注入链路中引入 10 次状态轮询确认与重试机制，彻底消除“新版页面结构尚未识别”报错与注入超时。
- **CI**：对齐多版本词典门禁范围，增强云端虚拟机慢速环境下的异步切号事件循环等待，根除偶发时钟抖动。

## [1.0.2] - 2026-11-07

### Fixed
- **Updater**：修复应用内点击“立即更新”时因模态 Sheet 挂载及后台串行队列阻塞导致的死锁卡顿，增加超时强杀与内核硬退出双重保底。
- **Updater**：更新脚本脱离父进程组独立运行，并增加 5 秒等待上限与 kill -9 强杀兜底，防止进程被系统连带终止。
- **Updater**：修复开机跟随启动守护进程（`--lifecycle-agent`）被误判为主程序导致更新后不自动重启的问题。
- **Lifecycle**：移除后台常驻守护进程向 AppKit 窗口系统注册交互策略的代码，修复主程序退出后因常驻实例被 LaunchServices 锁死导致 Finder 提示“已不能再打开”（错误码 -600）。
- **Updater**：格式化更新日志展示，自动剥离 Markdown 反引号代码块与标题标记；修复更新弹窗关闭按钮锁死及损坏 DMG 重复使用的问题。
- **Core**：退出前立即落盘待保存的防抖配置；修复账号列表并发拉取时偶现漏刷新视图；消除请求明细 Sheet 窗口释放相关的内存安全隐患。

## [1.0.1] - 2026-11-07

### Added
- **i18n**：补全用量统计、模型配额与多语言切换界面的汉化词条，官方支持的 2.23.0 ~ 2.28.0 各版本覆盖率均达到 100%。

### Changed
- **Channel**：仅支持 Antigravity 正式版，移除对 Insiders 通道的联动与状态跟随（PR #12）。
- **Channel**：新版启动时自动备份并迁移旧 Insiders 通道配置到正式版，保留其它设置、账号与历史数据；Insiders 历史配额不再用于正式版展示。
- **Quota**：正式版使用独立配额服务缓存与切号恢复记录；保留旧共享文件，但不自动应用来源不明的历史恢复点。
- **Target**：显式 Insiders 通道及路径请求返回不支持；切号仍保留对共享凭据应用运行状态的保护检查。

### Fixed
- **Usage**：等待用量持久化缓存写入完成；测试目录默认不触发远程价格同步。
- **Version**：价格同步请求的 User-Agent 随实际构建版本更新；打包的后端元数据保留版本号，测试缓存与日常数据隔离。
- **CI / Browser**：固定测试浏览器版本及 SHA-256，等待页面导航完成，补齐测试重启隔离与临时目录清理。
- **CI / Test**：放宽 CI 环境下 Swift 原生编译测试超时阈值并完善错误诊断输出（`e8dbd1c`）
- **CI / Test**：修复 UTC 时区环境下的单元测试差异与测试夹具清理逻辑（`b9733f2`）
- **Browser / i18n**：优化浏览器回归测试耗时预算并补充时长模板回退处理（`e4be614`）

### Maintenance
- **Tools**：优化 UI 字符串自动提取逻辑，完善覆盖率报告生成工具。
- **Test**：新增多界面本地化补充测试套件与安全防注入检查。
- **Release**：标签只构建草稿 Release，验收后手动公开原包；拒绝版本不一致、哈希不符和覆盖已有附件。
- **CI**：CI 保留验证报告，限制 TypeScript 与 Node 类型声明的自动主版本升级。

### Documentation
- 重写并完善 `README.md`、`THIRD_PARTY_NOTICES.md`，补充完整功能说明、架构图、隐私说明与使用条款提示
- 新增 `CODE_OF_CONDUCT.md`、`CHANGELOG.md` 与 GitHub PR / Issue 引导模板

---

## [1.0.0] - 2026-11-05

### Added
- **双界面原生应用**：提供基于 Swift / AppKit 构建的 macOS 主窗口工作台（总览、账号、用量、设置）与菜单栏常驻快捷面板（用量、配额、账号三标签页），原生适配浅色与深色模式。
- **非侵入式界面汉化**：通过本地回环 CDP 在 Isolated World 中实时替换 Antigravity 界面文案，不修改 `app.asar`、不破坏签名；支持即时开关还原，内置代码/终端/草稿内容保护与分层外置词典（覆盖 `2.23.0`～`2.28.0`）。
- **多维度配额监控**：支持 PRO / ULTRA 与 FREE 账号的 Gemini（5 小时 + 每周）、Claude / GPT（5 小时 + 每周）及 Gemini 4 Argon（每周）额度进度与重置倒计时展示，支持本机实时读取与云端定时同步。
- **多账号管理与智能切换**：支持一键保存本机当前登录账号或通过 Google OAuth 添加备用账号；凭据安全隔离于 macOS Keychain；提供带活跃任务检测、自动启停与 7 天恢复点回滚的原子切号流程，以及低额度智能切换推荐。
- **Token 用量统计与 API 费用估算**：只读快照解析本地 SQLite 会话数据库，支持按时间范围（今日 / 7 天 / 30 天 / 全部）统计四类 Token 与缓存命中率，内置支持时间区间的模型价格表与逐条请求明细检索导出。
- **安全缓存维护与系统联动**：按“运行加速缓存”“会话状态与应用授权”“已保护核心数据”三类扫描存储空间，清理统一移入系统废纸篓并支持一键原位恢复；支持开机自启、跟随 Antigravity 启停、正式版与 Insiders 双通道切换及在线更新校验。

### Fixed
- **Native UI**：保持菜单栏状态图标在不同翻译开关状态下的不透明度一致（`b9921e8`，已包含于 1.0.0）。

[Unreleased]: https://github.com/Enzoo404/gravitybox/compare/v1.4.6...HEAD
[1.4.6]: https://github.com/Enzoo404/gravitybox/compare/v1.4.5...v1.4.6
[1.4.5]: https://github.com/Enzoo404/gravitybox/compare/v1.4.4...v1.4.5
[1.4.4]: https://github.com/Enzoo404/gravitybox/compare/v1.4.3...v1.4.4
[1.4.3]: https://github.com/Enzoo404/gravitybox/compare/v1.4.2...v1.4.3
[1.4.2]: https://github.com/Enzoo404/gravitybox/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/Enzoo404/gravitybox/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/Enzoo404/gravitybox/compare/v1.3.2...v1.4.0
[1.3.2]: https://github.com/Enzoo404/gravitybox/compare/v1.3.1...v1.3.2
[1.3.1]: https://github.com/Enzoo404/gravitybox/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/Enzoo404/gravitybox/compare/v1.2.2...v1.3.0
[1.2.2]: https://github.com/Enzoo404/gravitybox/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/Enzoo404/gravitybox/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/Enzoo404/gravitybox/compare/v1.1.3...v1.2.0
[1.1.3]: https://github.com/Enzoo404/gravitybox/compare/v1.1.2...v1.1.3
[1.1.2]: https://github.com/Enzoo404/gravitybox/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/Enzoo404/gravitybox/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/Enzoo404/gravitybox/compare/v1.0.5...v1.1.0
[1.0.5]: https://github.com/Enzoo404/gravitybox/compare/v1.0.4...v1.0.5
[1.0.4]: https://github.com/Enzoo404/gravitybox/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/Enzoo404/gravitybox/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/Enzoo404/gravitybox/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/Enzoo404/gravitybox/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Enzoo404/gravitybox/releases/tag/v1.0.0
