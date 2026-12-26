import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from '../lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_RATCHET_REL = 'tools/coverage-ratchet.json';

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

function isValidPct(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function normalizeRelPath(p) {
  return String(p ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

export function parseTapTestCounts(outputText) {
  const clean = String(outputText || '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\r\n/g, '\n');
  const readTapCount = (key) => {
    const matches = [...clean.matchAll(new RegExp(`^(?:#|ℹ)\\s*${key}\\s+(\\d+)\\s*$`, 'gm'))];
    return matches.length > 0 ? Number(matches[matches.length - 1][1]) : null;
  };
  const total = readTapCount('tests');
  const pass = readTapCount('pass');
  if (total === null || pass === null) return null;
  return {
    total,
    pass,
    fail: readTapCount('fail') ?? 0,
    skipped: readTapCount('skipped') ?? 0,
    cancelled: readTapCount('cancelled') ?? 0,
  };
}

/**
 * 解析 Node 22 `--experimental-test-coverage` 输出中的 TAP 测试计数、汇总覆盖率与逐文件覆盖率。
 */
export function parseNodeCoverageReport(outputText) {
  const clean = String(outputText || '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\r\n/g, '\n');

  const summaryMatch = /all files\s*\|\s*([^\s|]+)\s*\|\s*([^\s|]+)\s*\|\s*([^\s|]+)/i.exec(clean);
  if (!summaryMatch) return null;

  const linePct = Number(summaryMatch[1]);
  const branchPct = Number(summaryMatch[2]);
  const funcPct = Number(summaryMatch[3]);
  if (!isValidPct(linePct) || !isValidPct(branchPct) || !isValidPct(funcPct)) {
    return null;
  }

  const tests = parseTapTestCounts(clean);

  const files = {};
  const reportBlock = /# start of coverage report\n([\s\S]*?)# end of coverage report/i.exec(clean);
  if (reportBlock) {
    const lines = reportBlock[1].split('\n');
    const dirStack = [];
    for (const rawLine of lines) {
      if (!rawLine.startsWith('# ')) continue;
      const body = rawLine.slice(2);
      if (/^-+$/.test(body.trim())) continue;
      const cols = body.split('|');
      if (cols.length < 4) continue;
      const rawName = cols[0];
      const trimmedName = rawName.trim();
      if (!trimmedName || trimmedName === 'file' || trimmedName.toLowerCase() === 'all files') continue;
      const indent = rawName.length - rawName.trimStart().length;
      const lineStr = cols[1].trim();
      const branchStr = cols[2].trim();
      const funcStr = cols[3].trim();

      if (!lineStr && !branchStr && !funcStr) {
        dirStack.length = indent;
        dirStack[indent] = trimmedName;
        continue;
      }

      const fLine = Number(lineStr);
      const fBranch = Number(branchStr);
      const fFunc = Number(funcStr);
      const prefix = dirStack.slice(0, indent).filter(Boolean);
      const relPath = normalizeRelPath([...prefix, trimmedName].join('/'));
      files[relPath] = {
        linePct: fLine,
        branchPct: fBranch,
        funcPct: fFunc,
      };
    }
  }

  return {
    linePct,
    branchPct,
    funcPct,
    tests,
    files,
  };
}

export function measureCoreCoverage(rootDir = DEFAULT_ROOT, suites = CORE_COVERAGE_SUITES) {
  if (!Array.isArray(suites) || suites.length === 0) {
    throw new Error('核心域覆盖率配置为空，拒绝跳过测量');
  }
  const results = {};
  for (const suite of suites) {
    if (!suite?.id || !Array.isArray(suite.tests) || suite.tests.length === 0) {
      throw new Error(`核心域 [${suite?.id ?? '<unknown>'}] 未配置必需测试文件`);
    }
    if (!Array.isArray(suite.include) || suite.include.length === 0) {
      throw new Error(`核心域 [${suite.id}] 未配置必需目标文件`);
    }

    const missingTests = suite.tests.filter((t) => !existsSync(join(rootDir, t)));
    if (missingTests.length > 0) {
      throw new Error(`核心域 [${suite.id}] 缺少必需测试文件：${missingTests.join(', ')}`);
    }
    const missingTargets = suite.include.filter((inc) => !existsSync(join(rootDir, inc)));
    if (missingTargets.length > 0) {
      throw new Error(`核心域 [${suite.id}] 缺少必需目标文件（请先构建 dist）：${missingTargets.join(', ')}`);
    }

    const args = [
      '--test',
      '--test-reporter=tap',
      '--experimental-test-coverage',
      ...suite.include.map((inc) => `--test-coverage-include=${inc}`),
      ...suite.tests,
    ];
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    let stdout = '';
    try {
      stdout = execFileSync(process.execPath, args, {
        cwd: rootDir,
        env: childEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16e6,
      });
    } catch (err) {
      const detail = `${err?.stdout ?? ''}${err?.stderr ?? ''}`.trim();
      throw new Error(`核心域覆盖率测试失败 (${suite.id})：\n${detail.slice(-3000)}`);
    }
    const tapCounts = parseTapTestCounts(stdout);
    if (tapCounts && (tapCounts.total <= 0 || tapCounts.pass <= 0)) {
      throw new Error(
        `核心域 [${suite.id}] 未执行任何有效通过测试（total=${tapCounts.total}, pass=${tapCounts.pass}, skipped=${tapCounts.skipped}）`,
      );
    }
    const report = parseNodeCoverageReport(stdout);
    if (!report) {
      throw new Error(`无法解析 Node 22 覆盖率报告输出 (${suite.id})`);
    }
    if (!report.tests || report.tests.total <= 0 || report.tests.pass <= 0) {
      throw new Error(
        `核心域 [${suite.id}] 未执行任何有效通过测试（total=${report.tests?.total ?? 0}, pass=${report.tests?.pass ?? 0}）`,
      );
    }
    if (report.tests.fail > 0 || report.tests.cancelled > 0) {
      throw new Error(
        `核心域 [${suite.id}] 存在失败或取消测试（fail=${report.tests.fail}, cancelled=${report.tests.cancelled}）`,
      );
    }
    for (const inc of suite.include) {
      const norm = normalizeRelPath(inc);
      const fileCov = report.files[norm];
      if (!fileCov) {
        throw new Error(`核心域 [${suite.id}] 目标文件未被测试加载或无覆盖率数据：${norm}`);
      }
      if (!isValidPct(fileCov.linePct) || !isValidPct(fileCov.branchPct) || !isValidPct(fileCov.funcPct)) {
        throw new Error(`核心域 [${suite.id}] 文件 ${norm} 覆盖率数值非法：${JSON.stringify(fileCov)}`);
      }
    }

    results[suite.id] = {
      label: suite.label,
      linePct: report.linePct,
      branchPct: report.branchPct,
      funcPct: report.funcPct,
      tests: report.tests,
      files: report.files,
    };
  }
  return results;
}

export function evaluateCoverageRatchet(measured, ratchet, suites = CORE_COVERAGE_SUITES) {
  const errors = [];
  const tightenHints = [];

  if (!measured || typeof measured !== 'object' || Array.isArray(measured) || Object.keys(measured).length === 0) {
    errors.push('核心域覆盖率实测结果为空或格式无效，拒绝放行');
    return { ok: false, errors, tightenHints, measured };
  }
  if (!ratchet || typeof ratchet !== 'object' || Array.isArray(ratchet)) {
    errors.push('覆盖率棘轮基线配置缺失或格式无效');
    return { ok: false, errors, tightenHints, measured };
  }
  const domains = ratchet.domains;
  if (!domains || typeof domains !== 'object' || Array.isArray(domains) || Object.keys(domains).length === 0) {
    errors.push('覆盖率棘轮基线 domains 为空，拒绝放行');
    return { ok: false, errors, tightenHints, measured };
  }
  const rawTolerance = ratchet.tolerancePct === undefined ? 1.0 : ratchet.tolerancePct;
  if (typeof rawTolerance !== 'number' || !Number.isFinite(rawTolerance) || rawTolerance < 0 || rawTolerance > 20) {
    errors.push(`覆盖率棘轮容差 tolerancePct 非法：${String(ratchet.tolerancePct)}`);
    return { ok: false, errors, tightenHints, measured };
  }
  const tolerance = rawTolerance;

  const suiteById = new Map();
  if (Array.isArray(suites)) {
    for (const suite of suites) {
      if (suite?.id) suiteById.set(suite.id, suite);
    }
  }
  if (suiteById.size === 0) {
    errors.push('已注册核心域清单为空，无法核验完整性');
    return { ok: false, errors, tightenHints, measured };
  }

  // 三集合对齐：注册域、基线域、实测域必须完整一致
  for (const id of suiteById.keys()) {
    if (!Object.prototype.hasOwnProperty.call(domains, id)) {
      errors.push(`覆盖率棘轮基线缺少已注册核心域：[${id}]`);
    }
    if (!Object.prototype.hasOwnProperty.call(measured, id)) {
      errors.push(`核心域覆盖率实测缺少已注册域：[${id}]`);
    }
  }
  for (const id of Object.keys(domains)) {
    if (!suiteById.has(id)) {
      errors.push(`覆盖率棘轮基线包含未注册域：[${id}]`);
    }
    if (!Object.prototype.hasOwnProperty.call(measured, id)) {
      errors.push(`核心域覆盖率实测缺少基线域：[${id}]`);
    }
  }
  for (const id of Object.keys(measured)) {
    if (!suiteById.has(id)) {
      errors.push(`核心域覆盖率实测包含未注册域：[${id}]`);
    }
  }

  for (const [id, suite] of suiteById.entries()) {
    const actual = measured[id];
    const floor = domains[id];
    if (!actual || !floor) continue;

    if (
      !isValidPct(actual.linePct) ||
      !isValidPct(actual.branchPct) ||
      (actual.funcPct !== undefined && !isValidPct(actual.funcPct))
    ) {
      errors.push(
        `核心域 [${id}] 覆盖率数值无效或越界（line=${actual.linePct}, branch=${actual.branchPct}, func=${actual.funcPct}）`,
      );
      continue;
    }

    if (actual.tests !== undefined) {
      const t = actual.tests;
      if (
        !t ||
        typeof t !== 'object' ||
        !Number.isFinite(t.total) ||
        !Number.isFinite(t.pass) ||
        t.total <= 0 ||
        t.pass <= 0
      ) {
        errors.push(`核心域 [${id}] 有效通过测试数为 0（total=${t?.total}, pass=${t?.pass}, skipped=${t?.skipped}）`);
      } else if (Number(t.fail ?? 0) > 0 || Number(t.cancelled ?? 0) > 0) {
        errors.push(`核心域 [${id}] 存在失败或取消测试（fail=${t.fail}, cancelled=${t.cancelled}）`);
      } else if (Number(t.skipped ?? 0) >= t.total) {
        errors.push(`核心域 [${id}] 全部测试均被跳过（skipped=${t.skipped}/${t.total}）`);
      }
    } else {
      errors.push(`核心域 [${id}] 缺少测试执行统计，无法确认未全跳过`);
    }

    const actualFiles = actual.files;
    if (!actualFiles || typeof actualFiles !== 'object' || Array.isArray(actualFiles)) {
      errors.push(`核心域 [${id}] 缺少逐文件覆盖率明细`);
    } else {
      for (const inc of suite.include ?? []) {
        const norm = normalizeRelPath(inc);
        const f = actualFiles[norm];
        if (!f) {
          errors.push(`核心域 [${id}] 必需目标文件未加载或缺少覆盖率明细：${norm}`);
          continue;
        }
        if (!isValidPct(f.linePct) || !isValidPct(f.branchPct) || !isValidPct(f.funcPct)) {
          errors.push(`核心域 [${id}] 目标文件 ${norm} 覆盖率数值非法或越界`);
        }
      }
      const expectedIncludes = (suite.include ?? []).map((inc) => normalizeRelPath(inc));
      if (expectedIncludes.length > 0) {
        if (!floor.files || typeof floor.files !== 'object' || Array.isArray(floor.files)) {
          errors.push(`核心域 [${id}] 文件级基线配置 files 非法或缺失`);
        } else {
          const normalizedFileFloors = new Map();
          for (const [relPath, fileFloor] of Object.entries(floor.files)) {
            normalizedFileFloors.set(normalizeRelPath(relPath), fileFloor);
          }
          for (const incNorm of expectedIncludes) {
            if (!normalizedFileFloors.has(incNorm)) {
              errors.push(`核心域 [${id}] 缺少必需目标文件的文件级基线配置：${incNorm}`);
            }
          }
          for (const [norm, fileFloor] of normalizedFileFloors.entries()) {
            const f = actualFiles[norm];
            if (!f) {
              errors.push(`核心域 [${id}] 缺少文件级基线目标：${norm}`);
              continue;
            }
            if (!fileFloor || typeof fileFloor !== 'object' || Array.isArray(fileFloor)) {
              errors.push(`核心域 [${id}] 文件 ${norm} 基线配置非法`);
              continue;
            }
            if (!isValidPct(fileFloor.minLinePct)) {
              errors.push(`核心域 [${id}] 文件 ${norm} 行覆盖率下限非法或缺失：${String(fileFloor.minLinePct)}`);
            } else if (f.linePct + tolerance < fileFloor.minLinePct) {
              errors.push(
                `核心域 [${id}] 文件 ${norm} 行覆盖率退化：当前 ${f.linePct.toFixed(1)}% < 下限 ${fileFloor.minLinePct.toFixed(1)}%（容差 ${tolerance}%）`,
              );
            } else if (f.linePct >= fileFloor.minLinePct + 2) {
              tightenHints.push(
                `[${id}] 文件 ${norm} 行覆盖率已升至 ${f.linePct.toFixed(1)}%（基线 ${fileFloor.minLinePct}%），可收紧`,
              );
            }
            if (!isValidPct(fileFloor.minBranchPct)) {
              errors.push(`核心域 [${id}] 文件 ${norm} 分支覆盖率下限非法或缺失：${String(fileFloor.minBranchPct)}`);
            } else if (f.branchPct + tolerance < fileFloor.minBranchPct) {
              errors.push(
                `核心域 [${id}] 文件 ${norm} 分支覆盖率退化：当前 ${f.branchPct.toFixed(1)}% < 下限 ${fileFloor.minBranchPct.toFixed(1)}%（容差 ${tolerance}%）`,
              );
            } else if (f.branchPct >= fileFloor.minBranchPct + 2) {
              tightenHints.push(
                `[${id}] 文件 ${norm} 分支覆盖率已升至 ${f.branchPct.toFixed(1)}%（基线 ${fileFloor.minBranchPct}%），可收紧`,
              );
            }
            if (!isValidPct(fileFloor.minFuncPct)) {
              errors.push(`核心域 [${id}] 文件 ${norm} 函数覆盖率下限非法或缺失：${String(fileFloor.minFuncPct)}`);
            } else if (f.funcPct + tolerance < fileFloor.minFuncPct) {
              errors.push(
                `核心域 [${id}] 文件 ${norm} 函数覆盖率退化：当前 ${f.funcPct.toFixed(1)}% < 下限 ${fileFloor.minFuncPct.toFixed(1)}%（容差 ${tolerance}%）`,
              );
            } else if (f.funcPct >= fileFloor.minFuncPct + 2) {
              tightenHints.push(
                `[${id}] 文件 ${norm} 函数覆盖率已升至 ${f.funcPct.toFixed(1)}%（基线 ${fileFloor.minFuncPct}%），可收紧`,
              );
            }
          }
        }
      }
    }

    if (!isValidPct(floor.minLinePct) || !isValidPct(floor.minBranchPct) || !isValidPct(floor.minFuncPct)) {
      errors.push(`核心域 [${id}] 棘轮基线下限数值非法或缺失`);
      continue;
    }
    const minLine = floor.minLinePct;
    const minBranch = floor.minBranchPct;
    const minFunc = floor.minFuncPct;

    if (actual.linePct + tolerance < minLine) {
      errors.push(
        `核心域 [${id}] 行覆盖率退化：当前 ${actual.linePct.toFixed(1)}% < 棘轮下限 ${minLine.toFixed(1)}%（容差 ${tolerance}%）`,
      );
    }
    if (actual.branchPct + tolerance < minBranch) {
      errors.push(
        `核心域 [${id}] 分支覆盖率退化：当前 ${actual.branchPct.toFixed(1)}% < 棘轮下限 ${minBranch.toFixed(1)}%（容差 ${tolerance}%）`,
      );
    }
    if (!isValidPct(actual.funcPct)) {
      errors.push(`核心域 [${id}] 函数覆盖率数值非法`);
    } else if (actual.funcPct + tolerance < minFunc) {
      errors.push(
        `核心域 [${id}] 函数覆盖率退化：当前 ${actual.funcPct.toFixed(1)}% < 棘轮下限 ${minFunc.toFixed(1)}%（容差 ${tolerance}%）`,
      );
    } else if (actual.funcPct >= minFunc + 2) {
      tightenHints.push(`[${id}] 函数覆盖率已升至 ${actual.funcPct.toFixed(1)}%（基线 ${minFunc}%），可收紧`);
    }
    if (actual.linePct >= minLine + 2) {
      tightenHints.push(`[${id}] 行覆盖率已升至 ${actual.linePct.toFixed(1)}%（基线 ${floor.minLinePct}%），可收紧`);
    }
    if (actual.branchPct >= minBranch + 2) {
      tightenHints.push(
        `[${id}] 分支覆盖率已升至 ${actual.branchPct.toFixed(1)}%（基线 ${floor.minBranchPct}%），可收紧`,
      );
    }
  }

  return { ok: errors.length === 0, errors, tightenHints, measured };
}

function buildFileFloors(actualFiles, prevFiles = undefined) {
  if (!actualFiles || typeof actualFiles !== 'object' || Array.isArray(actualFiles)) return undefined;
  const files = {};
  for (const [relPath, metrics] of Object.entries(actualFiles).sort((a, b) => a[0].localeCompare(b[0]))) {
    const norm = normalizeRelPath(relPath);
    const prev = prevFiles && typeof prevFiles === 'object' ? prevFiles[norm] : undefined;
    const prevLine = isValidPct(prev?.minLinePct) ? prev.minLinePct : 0;
    const prevBranch = isValidPct(prev?.minBranchPct) ? prev.minBranchPct : 0;
    const prevFunc = isValidPct(prev?.minFuncPct) ? prev.minFuncPct : 0;
    files[norm] = {
      minLinePct: Math.max(prevLine, Math.floor(metrics.linePct)),
      minBranchPct: Math.max(prevBranch, Math.floor(metrics.branchPct)),
      minFuncPct: Math.max(prevFunc, Math.floor(metrics.funcPct)),
    };
  }
  return Object.keys(files).length > 0 ? files : undefined;
}

export function buildRatchetPayload(measured) {
  const domains = {};
  for (const [id, actual] of Object.entries(measured).sort((a, b) => a[0].localeCompare(b[0]))) {
    const entry = {
      label: actual.label,
      minLinePct: Math.floor(actual.linePct),
      minBranchPct: Math.floor(actual.branchPct),
    };
    if (isValidPct(actual.funcPct)) {
      entry.minFuncPct = Math.floor(actual.funcPct);
    }
    const files = buildFileFloors(actual.files);
    if (files) entry.files = files;
    domains[id] = entry;
  }
  return { schemaVersion: 1, tolerancePct: 1.0, domains };
}

export function tightenRatchetPayload(measured, current) {
  const next = { ...current, domains: { ...current.domains } };
  for (const [id, actual] of Object.entries(measured)) {
    const prev = current.domains?.[id];
    const prevLine = isValidPct(prev?.minLinePct) ? prev.minLinePct : 0;
    const prevBranch = isValidPct(prev?.minBranchPct) ? prev.minBranchPct : 0;
    const updated = {
      ...prev,
      label: actual.label,
      minLinePct: Math.max(prevLine, Math.floor(actual.linePct)),
      minBranchPct: Math.max(prevBranch, Math.floor(actual.branchPct)),
    };
    if (isValidPct(actual.funcPct)) {
      const prevFunc = isValidPct(prev?.minFuncPct) ? prev.minFuncPct : 0;
      updated.minFuncPct = Math.max(prevFunc, Math.floor(actual.funcPct));
    }
    const files = buildFileFloors(actual.files, prev?.files);
    if (files) updated.files = files;
    next.domains[id] = updated;
  }
  return next;
}

function main() {
  const argv = process.argv.slice(2);
  const rootDir = resolve(DEFAULT_ROOT);
  const ratchetPath = join(rootDir, DEFAULT_RATCHET_REL);
  const measured = measureCoreCoverage(rootDir);

  if (argv.includes('--print-json')) {
    process.stdout.write(`${JSON.stringify(measured, null, 2)}\n`);
    return;
  }

  if (argv.includes('--init-ratchet')) {
    const payload = buildRatchetPayload(measured);
    writeFileSync(ratchetPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    process.stdout.write(`✅ [coverage-gate] 已生成高风险核心域覆盖率棘轮 ${DEFAULT_RATCHET_REL}\n`);
    return;
  }

  if (!existsSync(ratchetPath)) {
    process.stderr.write(`❌ [coverage-gate] 缺少 ${DEFAULT_RATCHET_REL}，请先运行 --init-ratchet\n`);
    process.exitCode = 1;
    return;
  }

  const current = JSON.parse(readFileSync(ratchetPath, 'utf8'));
  if (argv.includes('--tighten-ratchet')) {
    const next = tightenRatchetPayload(measured, current);
    writeFileSync(ratchetPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    process.stdout.write(`✅ [coverage-gate] 已收紧高风险核心域覆盖率棘轮 ${DEFAULT_RATCHET_REL}\n`);
    return;
  }

  const evaluated = evaluateCoverageRatchet(measured, current);
  if (!evaluated.ok) {
    process.stderr.write('❌ [coverage-gate] 核心域覆盖率棘轮未通过：\n');
    for (const err of evaluated.errors) process.stderr.write(`  • ${err}\n`);
    process.exitCode = 1;
    return;
  }

  const summary = Object.entries(measured)
    .map(([id, m]) => `${id}=${m.linePct.toFixed(1)}%/${m.branchPct.toFixed(1)}%`)
    .join(', ');
  process.stdout.write(`✅ [coverage-gate] 核心域覆盖率棘轮通过（${summary}）\n`);
  for (const hint of evaluated.tightenHints) {
    process.stdout.write(`💡 [coverage-gate] ${hint}\n`);
  }
}

if (isDirectEntry(import.meta.url)) {
  main();
}
