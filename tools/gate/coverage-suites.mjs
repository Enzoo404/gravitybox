/**
 * 高风控核心域覆盖率测试矩阵（零外部依赖，直接基于 Node 22 原生 --experimental-test-coverage）。
 * 注意：原 3 域下限与容差保持不动，新增分项约束覆盖账本压缩/保存/迁移与流式下载。
 */
export const CORE_COVERAGE_SUITES = [
  {
    id: 'release-integrity',
    label: '发布与范围完整性',
    include: ['tools/release-integrity.mjs', 'tools/release-scope.mjs', 'tools/release-publish-checks.mjs'],
    tests: [
      'test/release-contracts.test.mjs',
      'test/release-gate-regressions.test.mjs',
      'test/release-acceptance.test.mjs',
      'test/release-consistency.test.mjs',
      'test/release-publish-checks.test.mjs',
    ],
  },
  {
    id: 'gate-security',
    label: '领域安全红线与门禁内核',
    include: [
      'tools/gate/invariants.mjs',
      'tools/gate/workflow-audit.mjs',
      'tools/gate/dep-audit.mjs',
      'tools/check-arch.mjs',
    ],
    tests: [
      'test/gate-meta.test.mjs',
      'test/gate-hardening.test.mjs',
      'test/gate-supply-chain.test.mjs',
      'test/arch-gate.test.mjs',
    ],
  },
  {
    id: 'usage-ledger',
    label: 'SQLite 统一账本协议与调度',
    include: ['dist/usage-ledger.js', 'dist/usage-ledger-protocol.js'],
    tests: ['test/persistence-migration.test.mjs', 'test/usage-ledger-core-regressions.test.mjs'],
  },
  {
    id: 'usage-persistence-caches',
    label: '账本持久化与状态缓存管理',
    include: ['dist/usage/manager-ledger-persistence.js', 'dist/usage/manager-state-caches.js'],
    tests: ['test/usage-manager-persistence-caches.test.mjs'],
  },
  {
    id: 'ledger-v3-migration',
    label: '账本 v2→v3 原子迁移、指纹核验与恢复',
    include: [
      'dist/usage/ledger-migrate-v3.js',
      'dist/usage/ledger-migrate-v3-copy.js',
      'dist/usage/ledger-migrate-v3-verify.js',
      'dist/usage/ledger-schema-v3.js',
    ],
    tests: ['test/ledger-v3-migration.test.mjs', 'test/persistence-migration.test.mjs'],
  },
  {
    id: 'ledger-compaction-save',
    label: '账本压缩、一致性备份、保存与旧库迁移',
    include: [
      'dist/usage/ledger-compact.js',
      'dist/usage/ledger-compact-backup.js',
      'dist/usage/worker-ops-save.js',
      'dist/usage/worker-legacy-migration.js',
    ],
    tests: [
      'test/usage-ledger-compaction-recovery.test.mjs',
      'test/usage-ledger-compaction.test.mjs',
      'test/usage-ledger-core-regressions.test.mjs',
      'test/persistence-migration.test.mjs',
    ],
  },
  {
    id: 'proxy-stream-download',
    label: '代理配置决策、URL 校验与流式更新下载',
    include: ['dist/proxy/stream-download.js', 'dist/proxy/config.js', 'dist/proxy/url.js'],
    tests: [
      'test/proxy-stream-download.test.mjs',
      'test/release-update-downloader.test.mjs',
      'test/proxy.test.mjs',
      'test/proxy-url-branches.test.mjs',
    ],
  },
  {
    id: 'ipc-and-ssh-rpc',
    label: 'IPC 客户端传输与 SSH 远端 RPC',
    include: ['dist/ipc/client.js', 'dist/ssh-remote-rpc-normalizers.js', 'dist/ssh-remote-rpc.js'],
    tests: ['test/ipc-client.test.mjs', 'test/ssh-remote-rpc.test.mjs'],
  },
  {
    id: 'ipc-local-transport',
    label: '本地 IPC 端点传输、会话鉴权与服务端生命周期',
    include: ['dist/platform/ipc.js', 'dist/bootstrap/ipc-server.js'],
    tests: ['test/ipc-server.test.mjs', 'test/platform-ipc.test.mjs', 'test/ipc-hardening.test.mjs'],
  },
  {
    id: 'ipc-router',
    label: 'IPC 路由分发、权限通道与并发控制',
    include: ['dist/ipc/router.js'],
    tests: [
      'test/ipc-hardening.test.mjs',
      'test/ipc-contracts.test.mjs',
      'test/ipc-handlers-unit.test.mjs',
      'test/ipc-server.test.mjs',
    ],
  },
  {
    id: 'ipc-command-handlers',
    label: 'IPC 命令分发处理与安全守卫',
    include: [
      'dist/ipc/handlers/read-accounts.js',
      'dist/ipc/handlers/read-insights.js',
      'dist/ipc/handlers/read-system.js',
      'dist/ipc/handlers/read-usage.js',
      'dist/ipc/handlers/write-accounts.js',
      'dist/ipc/handlers/write-system.js',
      'dist/ipc/handlers/write-usage.js',
    ],
    tests: ['test/ipc-handlers-unit.test.mjs', 'test/ipc-handlers-accounts-insights-system.test.mjs'],
  },
  {
    id: 'usage-conversations',
    label: '用量按对话聚合、元数据与下钻查询',
    include: [
      'dist/usage/aggregate-conversations-page.js',
      'dist/usage/conversation-aggregator.js',
      'dist/usage/conversation-id.js',
      'dist/usage/conversation-metadata.js',
    ],
    tests: [
      'test/usage-conversations.test.mjs',
      'test/usage-conversations-branches.test.mjs',
      'test/usage-ledger-perf-and-drilldown.test.mjs',
    ],
  },
  {
    id: 'remote-usage-sync',
    label: 'SSH 远端用量采集协调与增量去重',
    include: [
      'dist/remote-usage-sync.js',
      'dist/remote-usage-sync-coordinator.js',
      'dist/remote-usage-sync-helpers.js',
      'dist/remote-usage-sync-session.js',
      'dist/remote-usage-sync-trajectory.js',
    ],
    tests: ['test/remote-usage-sync.test.mjs', 'test/remote-usage-sync-branches.test.mjs'],
  },
  {
    id: 'controller-orchestration',
    label: 'Controller HUD、远端防伪与生命周期编排',
    include: [
      'dist/controller/cdp-remote-verify.js',
      'dist/controller/hud-coordinator.js',
      'dist/controller/lifecycle-actions.js',
      'dist/controller/remote-bundle-verify.js',
    ],
    tests: [
      'test/controller-contracts.test.mjs',
      'test/controller-orchestration-branches.test.mjs',
      'test/cdp-remote-verify.test.mjs',
    ],
  },
  {
    id: 'platform-and-bootstrap',
    label: 'Windows 助手桥接与启动配置边界',
    include: ['dist/platform/win32-helper.js', 'dist/bootstrap/cli-config.js'],
    tests: [
      'test/win32-helper-bridge.test.mjs',
      'test/bootstrap-cli-config.test.mjs',
      'test/platform-core-regressions.test.mjs',
    ],
  },
  {
    id: 'account-switch-core',
    label: '切号服务、SQLite 切号状态与凭据钥匙串核心域',
    include: [
      'dist/account-switch.js',
      'dist/accounts/switch-service.js',
      'dist/accounts/switch-db.js',
      'dist/account-keychain.js',
    ],
    tests: [
      'test/account-switch-security.test.mjs',
      'test/account-switch-recovery-units.test.mjs',
      'test/accounts-reconcile.test.mjs',
      'test/accounts-race.test.mjs',
      'test/rollback-recovery.test.mjs',
    ],
  },
  {
    id: 'account-switch-recovery',
    label: '切号双槽位、日志脱敏与回滚恢复',
    include: [
      'dist/accounts/switch-slots.js',
      'dist/accounts/switch-journal.js',
      'dist/accounts/switch-cli-and-reconcile.js',
    ],
    tests: ['test/account-switch-recovery-units.test.mjs'],
  },
  {
    id: 'usage-revalue',
    label: '账本历史重估收尾日志结算与费率锁镜像校验',
    include: ['dist/usage/revalue-apply.js', 'dist/usage/revalue-mirror.js'],
    tests: ['test/usage-revalue-branches.test.mjs'],
  },
  {
    id: 'release-updater',
    label: 'Release 更新探测、SSRF/重定向与安装包校验守卫',
    include: ['dist/release-update-checker.js', 'dist/release-update-downloader.js'],
    tests: [
      'test/release-update-downloader.test.mjs',
      'test/release-update-web-probe.test.mjs',
      'test/release-updater-branches.test.mjs',
    ],
  },
  {
    id: 'maintenance-integrity',
    label: '本地缓存清理、保险库备份校验与崩溃恢复',
    include: [
      'dist/maintenance-integrity.js',
      'dist/maintenance-journal.js',
      'dist/maintenance-safety.js',
      'dist/maintenance-vault.js',
    ],
    tests: [
      'test/maintenance-contracts.test.mjs',
      'test/maintenance-journal.test.mjs',
      'test/maintenance-storage-governance.test.mjs',
      'test/maintenance-integrity-branches.test.mjs',
    ],
  },
  {
    id: 'account-backup',
    label: '账号导出备份脱敏、导入校验与去重',
    include: ['dist/account-backup.js'],
    tests: [
      'test/cockpit-import.test.mjs',
      'test/accounts-contracts.test.mjs',
      'test/accounts-regressions.test.mjs',
      'test/accounts-backup.test.mjs',
    ],
  },
  {
    id: 'pricing',
    label: '模型定价匹配、校验、时序区间与目录快照',
    include: [
      'dist/pricing.js',
      'dist/pricing/matcher.js',
      'dist/pricing/validation.js',
      'dist/pricing/temporal-pricing.js',
      'dist/pricing/catalog-snapshot.js',
      'dist/pricing/provenance-i18n.js',
    ],
    tests: ['test/pricing-contracts.test.mjs', 'test/pricing-intervals.test.mjs', 'test/pricing-catalog-sync.test.mjs'],
  },
  {
    id: 'ipc-projections',
    label: '跨端 IPC 账号与套餐投影归一化',
    include: ['dist/ipc-projections.js'],
    tests: ['test/ipc-contracts.test.mjs', 'test/quota-grouping-tiers.test.mjs', 'test/quota-contracts.test.mjs'],
  },
  {
    id: 'sqlite-read-pool',
    label: 'SQLite 只读 Worker 线程池、并发排队与异常恢复',
    include: ['dist/sqlite-read.js'],
    tests: ['test/sqlite-read-pool.test.mjs', 'test/perf-idle-reclaim.test.mjs', 'test/state-dir-retention.test.mjs'],
  },
];
