# Conversation Status HUD 指标与展示合同

适用分支：main / 1.4.0（兼容 1.2.0+，受支持官方正式版 `2.23.0`–`2.41.1`）。更新日期：2026-12-15。

## 统计范围

保留现有三枚胶囊及展开后的所有项目。会话轮次、当前上下文、上下文历史峰值和压缩次数仅取主会话；累计执行步数、耗时及 Token 纳入已关联的子智能体与嵌套子智能体。

子会话必须由明确的子智能体调用引用；具备 trajectory_metadata_blob 时，按其顶层 field 5 / field 6 的精确 UUID 核对父会话或根会话。普通正文提及 UUID 不构成归属。递归用已访问集合消除重复与环，不依赖当前是否展开子会话面板。没有父元数据的旧格式库仅接受显式工具引用，不接受单独的 DOM 提示。

## 请求关联

gen_metadata.idx 是生成记录序号，不是 steps.idx。读取 CortexStepGeneratorMetadata.field 2 的 packed/unpacked step_indices，并核对 field 4 执行标识与 steps.metadata.field 12，以及 ChatModelMetadata.field 4 用量与 steps.metadata.field 9 用量。执行标识可被多个步骤共用，不能仅按它去重。

Token 账本仅从步骤用量累计一次。生成记录用于匹配计时和上下文元数据，不重复加用量。字段缺失、未完成请求与零值分别处理。完整账本无法证明未记录尝试的消耗，不补造额外重试用量。

## 三个胶囊的计算

| 项目 | 计算规则 |
| --- | --- |
| 对话轮次 | 主会话 step_type=14 的用户输入，不以系统回执 step_type=101 代替 |
| 执行步数 | 主会话与去重后的关联子会话全部步骤数 |
| 模型用时 | 已完成请求的原始 timeToFirstToken + streamingDuration；缺少完整计时对时，回退有效的模型步骤起止时间 |
| 工具调用用时 | 已结束工具步骤的有效起止时间，起点优先 started_at；不把活跃、缺失或逆序区间算成已完成耗时 |
| 首 token 平均（TTFT） | 已完成请求的宿主原始 timeToFirstToken 平均值，缺失时回退有效 viewable_at - created_at；不是推算的思维链首 Token 延迟 |
| 输出速度（TPS） | 同一批已完成且同时具备用量和完整正耗时的请求：sum(outputTokens) / sum(durationSeconds)，包含等待与思考 |
| 子智能体状态 | DOM 与数据库明确状态联合展示；仅统计真正处于运行/生成/排队中的步状态（`1=PENDING`、`2=RUNNING`、`8=GENERATING`、`11=QUEUED`，统一由 `src/hud/cortex-status.ts` 的 `CortexStepStatus` 单一真源维护），排除 `WAITING(9)`、`swarm_wait` 待命步、兄弟并发防抖拖活及前端 `waiting` / `standing_by` / `blocked` / `needs_attention` 等非运行状态；未知枚举降级为 `0=UNSPECIFIED`，陈旧或有完成时间的残留记录不能单凭活跃枚举当作运行证据 |
| 累计 Token | 未缓存输入 + 缓存读取 + 缓存写入 + 输出 |
| 缓存命中率 | 缓存读取 /（未缓存输入 + 缓存读取 + 缓存写入） |
| 思维链 / 回复 | 展示记录中已有拆分，不推算思维链时长、不将 reasoning 再加到总输出 |
| 当前上下文 | 最新有实际用量的主会话请求：未缓存输入 + 缓存读取 + 缓存写入；不与 estimated_tokens_used 取最大值 |
| 当前容量 | 对应请求明确返回的容量优先；否则使用带 ~ 标识的参考容量，不根据观测峰值猜测 256K |
| 上下文比例 | 实际输入 / 容量；文本允许超过 100%，图形夹紧到可绘制范围 |
| 缓存复用上下文 | 当前请求的 cache_read_tokens |
| 本步新增输入 | 当前请求 input_tokens + cache_write_tokens |
| 本步生成输出 | 当前请求 output_tokens；独立列示，不加入输入上下文进度条 |
| 历史峰值 / 压缩次数 | 主会话实际输入峰值 / 已完成的 CHECKPOINT 步骤数 |
| 当前模型 | 优先标识当前统计所属请求的模型，避免用新选择的模型名覆盖旧请求统计 |

输出速度不使用 0.88、0.82 等经验系数，也不设置所谓 500 tok/s 物理上限。无有效请求时显示“—”，有任务但尚无可核验速度时显示“计算中…”。

## 数值精度与布局

- 胶囊：所有计数（轮次、步数、子智能体数量、上下文压缩次数、Token 总量）统一采用紧凑数字表示法（`K` / `M` / `B`，3 位有效数字并去尾零，如 `1.5K`、`15.5K`、`61.2M`；小于 1,000 显示无千分位整数）；速度与百分比显示整数；实际底层计算不先舍入。
- 上下文压缩徽章：不改变常驻状态栏尺寸（高 24px，上下文胶囊常规最小宽度 124px），在上下文常驻胶囊左侧展示 Zenith Blue 圆标微徽章；当压缩次数为 0 时隐藏，达到 1 次及以上时显示紧凑数字读数。
- 展开详情：模型用时与工具调用用时按整数秒显示，首 token 平均（TTFT）与输出速度（TPS）最多保留两位小数并去除尾零（度量值，如 `15.50` 显示为 `15.5`、`0.00` 显示为 `0`）。
- 展开详情中的各类计数与 Token 数值统一采用紧凑数字表示法：固定 3 位有效数字并始终去除尾零（达 1B 显示 `B`，达 1M 显示 `M`，不足 1M 且达 1K 显示 `K`，不足 1K 显示整数；如 `103.9M` 显示为 `104M`、`92.10K` 显示为 `92.1K`、`2.66K` 保持不变）。各类百分比遵循 `src/metric-format.ts` 的国际简明规则（`>=99.95%` 取整、`>=1%` 最多保留 1 位小数去尾零、`(0, 1)%` 最多保留 2 位小数或 2 位有效数字去尾零；如 `42.00%` 显示为 `42%`、`94.15%` 显示为 `94.2%`、`0.25%` 保持不变），此约定优先于「百分比保留两位小数」。
- 当前上下文胶囊展开前常规最小宽度 124px（配合横向进度条与自适应压缩徽章充分利用输入框底部空间，窄屏分级收敛保单行）；三张展开详情卡片采用统一协调宽度：`session` 与 `tokens` 固定 `296px`，`context` 按状态两档自适应（常规单模型模式 `296px` 与前两张卡片严格对齐；启用 Orchestrator 或存在多模型阶段列表时自动扩展至 `344px` 保障顶部单行不折行），并均受视口边界约束。
- 保留向上展开、Top Layer 防遮挡、键盘与焦点保护及中英文展示；没有增加或删除统计行。

## 数据读取与验证边界

只读 SQLite，使用 DB/WAL 变化检查（含双层按需 `fs.watch` 与 96 字节双份 `WalIndexHdr` 一致校验防 `-shm` 自触发环）、并发同库单飞、有界 LRU 和超大 BLOB 字段投影（`USAGE_PROJECTION_VERSION = 7`，`USAGE_PROTO_LIMITS` 支持 `24 MiB` 读取预算 / `200,000` 字段 / `12s` 限时与 `16 KiB` 分块投影，`HUD_GEN_PROTO_LIMITS` 支持 `24 MiB` / `150,000` 字段 / `4s` 限时，HUD 步级元数据通过 `HUD_STEP_METADATA_PROJECTION` 隔离提取）。每条数据库语句结束后释放读取状态；不持有长期快照。跨库统计不是全库同一时刻的原子快照。数据库替换、步骤缩减和父关联补写须使相应缓存失效。

回归包括真实列名的合成 SQLite、请求关联与计时配对、嵌套归属及循环、缺失与零值、缓存更新、整数/两位展示和窄屏布局。合成测试不代替实机验收。


## 2026-11-11 接管整改合同

- 已完成历史请求包括 DONE，以及具备生成/完成计时证据的 CLEARED；归档不抹去已记录的模型时长和速度样本。
- 未改变的 DB/WAL 签名复用投影；签名改变后在有时间预算的 Worker 中重建小字段投影。仅靠记录长度和加权头部和不能证明原地同长度修改未发生，不再用它放行增量结果。
- Worker 每次读取使用只读连接及单语句自动提交，finally 关闭连接；没有连接级长 BEGIN。单库超预算回退时保留上次观测时间并标 cached；子库不完整标 partial，无库标 unavailable。
- 分栏以物理 DOM 槽位为实例键，独立于会话 UUID；包携带 paneSlotId、会话代数和单调序号，旧代/乱序包被拒绝。没有可靠多栏身份时停止绑定，不借主 URL。
- 汉化与 HUD 可分别开关。HUD-only 隔离世界不注册翻译器或项目名标记，保持英文 HUD；两者均关闭时断开页面连接。
- 数字紧凑格式由共享模块先舍入后进位，全端计数统一保留 3 位有效数字并去尾零；超过一小时按小时显示。详情提供真实整数统计复制、来源状态、观测时间与计时样本数。
- 模型容量参考值的比例也带 ~；所有 unknown/partial/cached 与精确实测容量有区别。消息包发出时间不冒充数据库观测时间。

## 多模型与 Orchestrator 统一列表合同 (Option A)

- **顶部激活模型呈现**：展开“当前上下文”卡片时，当前活跃模型仅在卡片顶部标题呈现（`#pop-ctx-prefix` 展示 `当前上下文 · {model}` / `Current Context · {model}`）；当活跃阶段在 Orchestrator 中担任 `planner` 或 `executor` 且具备有效模型短名时，紧随 `#pop-ctx-prefix` 右侧通过微型角色胶囊 `#pop-ctx-role` 展示 `规划` / `执行`（英文 `Plan` / `Exec`），避免双中点拼接并保证单行防折行。
- **底部统一非活跃列表**：底部列表（`#hud-ctx-stages-list`）严格仅展示非活跃模型（`!stage.isActive`），不再重复列出当前活跃模型；取消独立 `Orchestrator 上下文` 分组标题与列表内二次 `history` 分隔标题，全部非活跃模型按平铺统一列表展示。
- **分区标题收敛**：当全部可见非活跃阶段均尚无实测用量（`hasUsageData !== true`）时，分区标题（`#lbl-ctx-stages`）展示为“待切换模型 / Pending Model”；只要存在至少一个具备实测用量的非活跃模型，统一展示为“曾用模型上下文 / Prior Model Context”。
- **物理模型去重与角色保留**：按物理 `modelId` 做 1:1 去重（待介入的 Orchestrator 阶段槽位直接吸收同 `modelId` 历史步骤并保留 `planner`/`executor` 角色），列表中每个曾经在 Orchestrator 中担任 `planner` / `executor` 的具名模型在模型名右侧渲染 `.hud-role-badge` 角色胶囊（无具名模型的待介入占位保留“规划阶段 / 执行阶段”）。

## v1.2.0 / v1.2.1 BTW 分栏、SSH 远程窗口与历史角色合同

- **BTW 侧边提问分栏（`2.34.0+`）**：分栏类型扩展为 `HudPaneKind = 'main' | 'subagent' | 'btw'`（`session.isBtwTrajectory`），BTW 侧边提问拥有独立物理 DOM 槽位与 HUD 实例，并在用量核算中自动去重克隆前缀生成记录，避免重复计入主会话账本。
- **SSH 远程窗口观测与降级态**：面向 Antigravity `2.33.0+` SSH 远程窗口，全程经本机 CDP 通道与同源 RPC 获取远端指标（`sourceKind: 'remote'` 与脱敏 `remoteHostLabel`），严禁拉起外部 `ssh` 进程；`HudDataAvailability` 显式区分 `remote_unbridged`（未建立远端桥接）与 `remote_stale`（远端快照陈旧），不以本机数据冒充远端会话。
- **统一 `CortexStepStatus` 枚举真源**：前后端及本机/远端路径统一经 `src/hud/cortex-status.ts` 归一化 `CortexStepStatus`（含 `11=QUEUED`、`12=INTERRUPTED`），未知枚举值显式降级为 `UNSPECIFIED(0)`，绝不静默伪装为 `DONE(3)` 或活跃态。
- **`executor_metadata` 增量扫描与历史编排器角色保留（`v1.2.1`）**：当长对话触发回退、步骤截断或切换回普通模型时，通过增量扫描 `executor_metadata` 保留历史上曾参与 Orchestrator 的模型及其 `planner` / `executor` 角色标识，防止重扫或上下文裁剪后丢失历史角色胶囊。

## v1.3.0 自适应主题、HR-01~HR-14 加固与 2.36.0 浮动宿主隔离合同

- **自适应宿主浅/深色主题表面与极性保护**：HUD 弹层与胶囊动态采样 Antigravity 原生主题 Token（将 `body[style]` 纳入主题签名并过滤 `alpha <= 0.05` 透明色），显式输出 `data-theme="light"` 配合标准 `:host([data-theme=light])` 覆写；浅色主题弹层表面采用 `90% --background + 10% --onyx-raised` 混合（由 `.hud-theme-probe` 与 `evaluateNativeThemeSync` 校验浅色极性），确保 Solarized / Everforest / Gruvbox / Catppuccin 等原生浅色画布色相不被洗白，同时防范深浅切换期间瞬态暗色 `--background` 污染。
- **HR-01～HR-14 运行时与多栏硬加固**：
  - 开放 ShadowRoot 最多穿透 6 层 `ShadowRoot.host` 计算分栏水平边界，超窄/超短视口按 `2px` 边框扣减夹紧并监听捕获阶段宿主滚动重定位；挂载时清除陈旧弹层状态，HUD 走表统一切换至单调时钟 `performance.now()`（避免系统校时跳变）。
  - 并发工具耗时严格排除 `swarm_wait` 非活跃等待步，跨轮次活跃子步按轮次起点夹紧；严防部分远端 RPC 失败或截断子轨迹污染缓存，采用令牌化远端轮询锁、会话切换解除分栏阻塞，并对 `metricsSequence` 实施单调提交守卫。
  - `buildSig` 纳入 `runtimeId`，开启汉化时平滑替换 HUD-only 占位引擎；隔离隐藏子标签页并保持 BTW 兄弟输入框探测与有界 MutationObserver 扫描。
- **Antigravity `2.36.0` 浮动输入宿主与子代理面板隔离**：`runtime/hud-manager.js` 显式排除 `[data-testid="aux-pane-floating-composer"]` 与 `[data-testid="aux-pane-floating-composer-host"]` 浮动输入宿主，并将 `[data-testid="subagent-tab-content"]` 纳入子分栏识别与嵌套选择器，避免主对话 HUD 误挂到辅助浮动输入层。

## v1.4.0+ 双协议回环兼容、单轮任务耗时对齐与 2.41.1 适配

- **Antigravity `2.40.0` `http/https` 回环双协议**：本机与 SSH 远端 CDP 探测同步兼容 `http://127.0.0.1:<port>` 与 `https://127.0.0.1:<port>`，对已钉 `https` 窗口禁止盲目降级并仍强制经进程属主与三联验真拦截非官方回环服务。
- **单轮任务耗时口径对齐（`src/turn-task.ts`）**：洞察页「会话深度与单轮任务耗时」复用与 HUD 同口径的 `USER_INPUT`（`step_type=14`）轮次边界与模型/工具并集活跃耗时（排除人工等待与 `swarm_wait` 非运行步）。
- **模块化运行时与 `2.41.1` 官中探测对齐**：浏览器侧 HUD 运行时按职责拆分为 `runtime/hud-bootstrap.js`、`hud-manager*.js`、`hud-instance*.js`、`hud-dom-*.js`、`hud-styles*.js` 等独立模块并整体纳入 `tsconfig.runtime.json` 的 `checkJs` 类型门禁；在 Antigravity `2.41.1+` 场景下，官中避让优先读取主世界 `chrome.i18n.getUILanguage()` 并在触发 `native_upstream` 时保持独立纯 HUD 通道运行。
