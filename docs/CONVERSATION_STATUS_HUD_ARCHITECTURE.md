# Conversation Status HUD 指标与展示合同

适用版本：`v1.4.5` 发布标签；开发版见 `main`（兼容 `1.2.0+`，受支持官方正式版 `2.23.0`–`2.43.1`）。更新日期：2026-12-25。

## 1. 统计范围与请求关联

- **主/子会话归属**：会话轮次、当前上下文、上下文历史峰值与压缩次数仅取主会话；累计执行步数、耗时与 Token 纳入关联子智能体与嵌套子智能体。子会话须由显式子智能体调用引用；具备 `trajectory_metadata_blob` 时按顶层 `field 5 / field 6` 精确 UUID 核对父/根会话（普通正文提及不构成归属）。递归用已访问集合去重防环，不依赖 UI 展开态；无父元数据的旧库仅认显式工具引用，不认单独 DOM 提示。
- **请求关联与防重**：`gen_metadata.idx` 是生成序号而非 `steps.idx`。读 `CortexStepGeneratorMetadata.field 2`（packed/unpacked `step_indices`），核对 `field 4` 执行标识与 `steps.metadata.field 12`、`ChatModelMetadata.field 4` 与 `steps.metadata.field 9`（执行标识可多步共用，禁单凭其去重）。Token 仅从步骤用量累计一次，生成记录仅配对计时/上下文元数据，不补造未记录重试；字段缺失、未完成与零值分别处理。
- **已完成与归档口径**：已完成历史请求含 `DONE` 及带生成/完成计时证据的 `CLEARED`（归档不抹去耗时与速度样本）。

## 2. 胶囊与明细计算合同

| 项目 | 计算规则 |
| :--- | :--- |
| 对话轮次 | 主会话 `step_type=14`（`USER_INPUT`），不以 `step_type=101` 代替；与洞察单轮任务耗时（`src/turn-task.ts`）同源 |
| 执行步数 | 主会话与去重后关联子会话全部步骤数 |
| 模型用时 | 已完成请求原始 `timeToFirstToken + streamingDuration`；缺完整计时对时回退有效模型步起止时间 |
| 工具调用用时 | 已结束工具步有效起止时间（起点优先 `started_at`，并集去重并发重叠）；排除活跃、缺失、逆序区间及 `swarm_wait` 非运行步，跨轮次活跃子步按轮次起点夹紧 |
| 首 token 平均（TTFT） | 已完成请求宿主原始 `timeToFirstToken` 均值，缺失回退有效 `viewable_at - created_at`（非推算思维链首 token） |
| 输出速度（TPS） | 同时具用量与正耗时的已完成请求：`sum(outputTokens) / sum(durationSeconds)`（含等待与思考）；禁经验系数（如 `0.88`/`0.82`）与硬上限（如 `500 tok/s`）；无有效请求显“—”，尚无可核验速度显“计算中…” |
| 子智能体状态 | DOM 与 DB 联合；经 `src/hud/cortex-status.ts` 单一真源归一化 `CortexStepStatus`（含 `11=QUEUED`、`12=INTERRUPTED`），仅计运行/生成/排队态（`1=PENDING`/`2=RUNNING`/`8=GENERATING`/`11=QUEUED`），排除 `WAITING(9)`、`swarm_wait`、防抖拖活及 `waiting`/`standing_by`/`blocked`/`needs_attention`；未知枚举显式降级 `0=UNSPECIFIED`（不伪装 `DONE(3)`），陈旧或已完工记录不作运行证据 |
| 累计 Token / 缓存命中 | `未缓存输入 + 缓存读取 + 缓存写入 + 输出`；命中率 = `缓存读取 / (未缓存输入 + 缓存读取 + 缓存写入)` |
| 思维链 / 回复 | 仅展示记录已有拆分，不推算思维链时长、不将 reasoning 重复加到总输出 |
| 当前上下文 / 容量 / 比例 | 最新有实际用量的主会话请求输入之和（不与 `estimated_tokens_used` 取 max）；明确返回容量优先，否则用带 `~` 的参考容量（不猜 `256K`），参考容量的比例亦带 `~`；文本可 `>100%`，进度条夹紧；缓存复用 `cache_read_tokens`、新增输入 `input_tokens + cache_write_tokens`、输出 `output_tokens` 独立列示不入输入进度条 |
| 历史峰值 / 压缩 / 当前模型 | 主会话实际输入峰值 / 已完成 `CHECKPOINT` 步数；当前模型优先取当前统计所属请求，不被新选模型覆盖 |

## 3. 数值精度、布局与多模型/Orchestrator 列表 (Option A)

- **数值格式**：共享模块先舍入后进位；胶囊与展开详情所有计数/Token 统一紧凑记法（`K`/`M`/`B`，固定 3 位有效数字去尾零，`<1,000` 整数无千分位，如 `103.9M→104M`、`92.10K→92.1K`）；胶囊速度与百分比取整，详情模型/工具用时取整秒（`>1h` 按小时显），TTFT/TPS 最多 2 位小数去尾零；详情百分比循 `src/metric-format.ts`（`>=99.95%` 取整、`>=1%` 最多 1 位小数去尾零、`(0,1)%` 最多 2 位小数或 2 位有效数字去尾零），底层计算不先舍入。详情支持复制真实整数、展示来源状态、观测时间（消息发出时间不冒充观测时间）与计时样本数。
- **尺寸与防遮挡**：常驻栏高 `24px`，上下文胶囊常规最小宽 `124px`（窄屏分级收敛单行），左侧 Zenith Blue 压缩微徽章 `0` 次隐藏、`>=1` 显紧凑数；展开卡 `session`/`tokens` 宽 `296px`，`context` 单模型 `296px`、Orchestrator/多模型自动扩至 `344px` 并受视口约束；保持向上展开、Top Layer 防遮挡、键盘/焦点保护与双语。
- **Orchestrator 统一列表**：
  - 顶部标题（`#pop-ctx-prefix`）呈现 `当前上下文 · {model}` / `Current Context · {model}`，担任 `planner`/`executor` 且有短名时右侧跟 `#pop-ctx-role` 微胶囊（`规划`/`执行`、`Plan`/`Exec`），单行不折行。
  - 底部 `#hud-ctx-stages-list` 仅列非活跃模型（`!stage.isActive`），取消独立分组与二次 `history` 标题；全无实测用量时 `#lbl-ctx-stages` 显“待切换模型 / Pending Model”，否则统一“曾用模型上下文 / Prior Model Context”。
  - 按物理 `modelId` 1:1 去重（待介入槽位吸收同 `modelId` 历史并保留角色），历史参与模型右侧渲染 `.hud-role-badge`（无具名占位保留“规划阶段 / 执行阶段”）；通过 `executor_metadata` 增量扫描，在回退/截断/切回普通模型后仍保留历史编排器角色。

## 4. 只读数据读取与 Worker 边界

- 只读 SQLite：双层按需 `fs.watch` + 96B 双份 `WalIndexHdr` 一致校验（防 `-shm` 自触发环）、同库单飞、有界 LRU 与 BLOB 投影（`USAGE_PROJECTION_VERSION = 7`；`USAGE_PROTO_LIMITS` `24 MiB`/200,000 字段/`12s`/`16 KiB` 分块；`HUD_GEN_PROTO_LIMITS` `24 MiB`/150,000 字段/`4s`；步级元数据经 `HUD_STEP_METADATA_PROJECTION` 隔离）。
- 签名不变复用投影，变化后在有时限 Worker 中重建（不再凭长度与头部和放行原地等长修改）；Worker 每次只读单语句自动提交并 `finally` 关闭，无连接级长 `BEGIN`；数据库替换、步骤缩减与父关联补写须失效缓存。超预算保留上次观测时间标 `cached`，子库不全标 `partial`，无库标 `unavailable`（均区别于精确实测）。跨库非原子快照；合成 SQLite 回归不替代实机验收。

## 5. 多栏隔离、BTW 与 SSH 远端合同

- **分栏与 BTW（`2.34.0+`）**：`HudPaneKind = 'main' | 'subagent' | 'btw'`（`session.isBtwTrajectory`），以物理 DOM 槽位为键，携带 `paneSlotId`、会话代数与单调 `metricsSequence`（拒旧代/乱序包；无可靠多栏身份停绑，不借主 URL）；BTW 账本自动去重克隆前缀记录。
- **SSH 远端（`2.33.0+`）**：仅经本机 CDP + 同源 RPC 获取指标（`sourceKind: 'remote'`、脱敏 `remoteHostLabel`），**严禁拉起外部 `ssh` 进程**；按连接唯一身份隔离同名远端会话（不按裸主机名互相代探测/回写，重连待核验窗口排除旧配额参与在线融合）；`HudDataAvailability` 显式区分 `remote_unbridged` 与 `remote_stale`，不用本机冒充远端。防部分远端失败/截断子轨迹污染缓存，采用令牌化轮询锁与会话切换解阻塞。
- **纯 HUD 独立挂载**：第三方界面汉化已退役；CDP 隔离世界（`GRAVITYBOX-hud-v1`，并自动清理残留旧世界 `GRAVITYBOX-localization-v1`）仅注入 `runtime/hud-*.js`（`standalone: true`），关闭 HUD 开关时进入纯观察/休眠态并清理页面挂载。

## 6. 自适应主题、HR-01～HR-14 加固与 `2.36.0`～`2.43.1` 兼容

- **原生主题与极性保护**：动态采样宿主 Token（`body[style]` 入签名，过滤 `alpha <= 0.05`），输出 `data-theme="light"` 配合 `:host([data-theme=light])`；浅色弹层表面用 `90% --background + 10% --onyx-raised`（经 `.hud-theme-probe` 与 `evaluateNativeThemeSync` 校极性），保 Solarized/Everforest/Gruvbox/Catppuccin 色相并防切换瞬态暗色污染。
- **HR-01～HR-14 加固**：穿透最多 6 层开放 `ShadowRoot.host` 算分栏边界，窄/短视口扣 `2px` 边框并捕获滚动重定位；挂载清陈旧弹层；走表统一用单调时钟 `performance.now()`；隔离隐藏子标签、保留 BTW 兄弟输入框探测与有界 `MutationObserver`。
- **版本演进适配**：
  - `2.36.0`：`runtime/hud-manager.js` 显式排除 `[data-testid="aux-pane-floating-composer"]` 与 `[data-testid="aux-pane-floating-composer-host"]`，将 `[data-testid="subagent-tab-content"]` 纳入子分栏识别。
  - `2.40.0`：本机与 SSH 远端 CDP 兼容 `http://127.0.0.1:<port>` 与 `https://127.0.0.1:<port>`，已钉 `https` 禁降级，仍强制进程属主与三联验真。
  - `2.41.1`～`2.43.1`：运行时拆分为 `runtime/hud-bootstrap.js`、`hud-manager*.js`、`hud-instance*.js`、`hud-dom-*.js`、`hud-styles*.js` 等并纳入 `tsconfig.runtime.json` `checkJs`；适配 `2.43.1` 官方原生中文界面，优先读 `[data-testid="model-selector-trigger-label"]`、截断流式期 `aria-label` 尾句并支持无括号中文思考档位与目录展示名反向归一。
