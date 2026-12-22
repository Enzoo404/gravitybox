import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));

async function loadWindowsUsageCycleModules(t) {
  const tempDir = await mkdtemp(join(tmpdir(), 'gb-win-usage-cycles-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  const moduleNames = ['i18n', 'format-models', 'format', 'quota-contract', 'quota', 'proxy-url', 'ssh', 'usage-quota-equivalence', 'usage-cycles'];
  for (const name of moduleNames) {
    const src = await readFile(join(rootDir, `windows/app/src/lib/${name}.ts`), 'utf8');
    let js = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;

    js = js
      .replace(/from\s+['"]@root-assets\/([^'"]+\.json)['"]/g, (_m, rel) => {
        const fileUrl = pathToFileURL(join(rootDir, 'assets', rel)).href;
        return `from '${fileUrl}' with { type: 'json' }`;
      })
      .replace(/from\s+['"]\.\/(i18n|format-models|format|quota-contract|quota|proxy-url|ssh|usage-quota-equivalence)['"]/g, "from './$1.mjs'");

    await writeFile(join(tempDir, `${name}.mjs`), js, 'utf8');
  }

  const quota = await import(pathToFileURL(join(tempDir, 'quota.mjs')).href);
  const ssh = await import(pathToFileURL(join(tempDir, 'ssh.mjs')).href);
  const usageCycles = await import(pathToFileURL(join(tempDir, 'usage-cycles.mjs')).href);
  return { quota, ssh, usageCycles };
}

function makeContract(resetTime, { percentage = 75, period = '5h' } = {}) {
  return {
    hasContract: true,
    displayGroups: [
      {
        key: 'claude',
        displayName: 'Claude',
        summaryLabel: 'Claude',
        brands: ['claude'],
        isStandalone: false,
        availability: 'available',
        quotaState: 'ok',
        message: '',
        primaryPercentage: percentage,
        windows: [
          {
            id: period,
            period,
            label: period === '5h' ? '5 Hours' : 'Weekly',
            percentage,
            known: true,
            stale: false,
            resetCountdown: '',
            resetTime,
            resetText: '',
            placeholder: '',
            unknownReason: '',
          },
        ],
      },
    ],
    coreGroups: [],
    standaloneGroups: [],
    quotaWarnings: [],
    refreshComplete: true,
    refreshMessage: '',
    standbyMode: null,
  };
}

test('Windows usage-cycles static contract: reuses parseResetDate and formatLocalCountdown from quota.ts', async () => {
  const src = await readFile(join(rootDir, 'windows/app/src/lib/usage-cycles.ts'), 'utf8');
  assert.doesNotMatch(src, /\bfunction\s+parseResetMs\b/);
  assert.doesNotMatch(src, /\bfunction\s+formatCountdown\b/);
  assert.match(
    src,
    /import\s*\{[^}]*\bformatLocalCountdown\b[^}]*\bparseResetDate\b[^}]*\}\s*from\s*'\.\/quota'|import\s*\{[^}]*\bparseResetDate\b[^}]*\bformatLocalCountdown\b[^}]*\}\s*from\s*'\.\/quota'/,
  );
});

test('parseResetDate handles ISO-8601, 10-digit epoch seconds, 13-digit epoch milliseconds, and invalid inputs', async (t) => {
  const { quota } = await loadWindowsUsageCycleModules(t);
  const targetMs = Date.UTC(2026, 5, 15, 12, 30, 0);
  const targetSec = Math.floor(targetMs / 1000);

  assert.equal(quota.parseResetDate(new Date(targetMs).toISOString())?.getTime(), targetMs);
  assert.equal(quota.parseResetDate(String(targetSec))?.getTime(), targetMs);
  assert.equal(quota.parseResetDate(`  ${targetSec}  `)?.getTime(), targetMs);
  assert.equal(quota.parseResetDate(String(targetMs))?.getTime(), targetMs);
  assert.equal(quota.parseResetDate(null), null);
  assert.equal(quota.parseResetDate('   '), null);
  assert.equal(quota.parseResetDate('not-a-timestamp'), null);
});

test('formatLocalCountdown matches localized en and zh-Hans output at overdue, 60s, minute, hour, and day boundaries', async (t) => {
  const { quota } = await loadWindowsUsageCycleModules(t);
  const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);

  // Overdue (diffSec <= 0)
  assert.equal(quota.formatLocalCountdown(new Date(nowMs - 5_000), nowMs, 'en'), 'Reset overdue');
  assert.equal(quota.formatLocalCountdown(new Date(nowMs - 5_000), nowMs, 'zh-Hans'), '重置时间已过');
  assert.equal(quota.formatLocalCountdown(new Date(nowMs), nowMs, 'en'), 'Reset overdue');
  assert.equal(quota.formatLocalCountdown(new Date(nowMs), nowMs, 'zh-Hans'), '重置时间已过');

  // 60-second boundary (diffSec <= 60)
  assert.equal(quota.formatLocalCountdown(new Date(nowMs + 60_000), nowMs, 'en'), 'Resetting soon');
  assert.equal(quota.formatLocalCountdown(new Date(nowMs + 60_000), nowMs, 'zh-Hans'), '即将重置');

  // Minute boundary (diffSec > 60)
  assert.equal(quota.formatLocalCountdown(new Date(nowMs + 61_000), nowMs, 'en'), 'Resets in 1m');
  assert.equal(quota.formatLocalCountdown(new Date(nowMs + 61_000), nowMs, 'zh-Hans'), '1分钟后重置');

  // Hour + minute boundary
  const twoHoursFifteenMs = (2 * 60 + 15) * 60_000;
  assert.equal(quota.formatLocalCountdown(new Date(nowMs + twoHoursFifteenMs), nowMs, 'en'), 'Resets in 2h 15m');
  assert.equal(quota.formatLocalCountdown(new Date(nowMs + twoHoursFifteenMs), nowMs, 'zh-Hans'), '2小时 15分后重置');

  // Day + hour boundary
  const twoDaysThreeHoursMs = (2 * 24 + 3) * 3600_000;
  assert.equal(quota.formatLocalCountdown(new Date(nowMs + twoDaysThreeHoursMs), nowMs, 'en'), 'Resets in 2d 3h');
  assert.equal(quota.formatLocalCountdown(new Date(nowMs + twoDaysThreeHoursMs), nowMs, 'zh-Hans'), '2天 3小时后重置');
});

test('buildQuotaCycleOptions accepts ISO-8601, 10-digit epoch seconds, and 13-digit epoch milliseconds', async (t) => {
  const { usageCycles } = await loadWindowsUsageCycleModules(t);
  const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);
  const resetMs = nowMs + 2 * 3600_000 + 15 * 60_000;
  const resetSec = Math.floor(resetMs / 1000);

  for (const rawReset of [new Date(resetMs).toISOString(), String(resetSec), String(resetMs)]) {
    const options = usageCycles.buildQuotaCycleOptions(makeContract(rawReset), 'acc-1', 'en', nowMs);
    const fiveHour = options.find((opt) => opt.window === '5h');
    assert.ok(fiveHour, `expected 5h option for resetTime=${rawReset}`);
    assert.equal(fiveHour.isAvailable, true);
    assert.equal(fiveHour.isExpired, false);
    assert.equal(fiveHour.endExclusiveSec, resetSec);
    assert.equal(fiveHour.countdownText, 'Resets in 2h 15m');
    assert.equal(fiveHour.subtitle, '75% left · Resets in 2h 15m');
  }
});

test('buildQuotaCycleOptions formats 60-second boundary with localized quota.countdown.soon in merged and separateFamilies modes', async (t) => {
  const { usageCycles } = await loadWindowsUsageCycleModules(t);
  const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);
  const resetMs = nowMs + 60_000;
  const contract = makeContract(String(Math.floor(resetMs / 1000)), { percentage: 75 });

  for (const separateFamilies of [false, true]) {
    const enFiveHour = usageCycles
      .buildQuotaCycleOptions(contract, 'acc-1', 'en', nowMs, { separateFamilies })
      .find((opt) => opt.window === '5h');
    assert.ok(enFiveHour);
    assert.equal(enFiveHour.isAvailable, true);
    assert.equal(enFiveHour.countdownText, 'Resetting soon');
    assert.equal(enFiveHour.subtitle, '75% left · Resetting soon');

    const zhFiveHour = usageCycles
      .buildQuotaCycleOptions(contract, 'acc-1', 'zh-Hans', nowMs, { separateFamilies })
      .find((opt) => opt.window === '5h');
    assert.ok(zhFiveHour);
    assert.equal(zhFiveHour.isAvailable, true);
    assert.equal(zhFiveHour.countdownText, '即将重置');
    assert.equal(zhFiveHour.subtitle, '剩余 75% · 即将重置');
  }
});

test('buildQuotaCycleOptions marks overdue numeric epoch resetTime as expired rather than available', async (t) => {
  const { usageCycles } = await loadWindowsUsageCycleModules(t);
  const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);
  const overdueResetSec = Math.floor((nowMs - 30_000) / 1000);
  const options = usageCycles.buildQuotaCycleOptions(makeContract(String(overdueResetSec)), 'acc-1', 'en', nowMs);
  const fiveHour = options.find((opt) => opt.window === '5h');
  assert.ok(fiveHour);
  assert.equal(fiveHour.isAvailable, false);
  assert.equal(fiveHour.isExpired, true);
});

test('Windows SSH host label cleaning and quota fusion match macOS contract', async (t) => {
  const { quota, ssh } = await loadWindowsUsageCycleModules(t);
  const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);

  // cleanSshHostLabel parity with macOS & Node
  assert.equal(ssh.cleanSshHostLabel('SSH - prod-01 (Offline)', 'Remote'), 'prod-01');
  assert.equal(ssh.cleanSshHostLabel('host: gpu-02（离线）', 'Remote'), 'gpu-02');
  assert.equal(ssh.cleanSshHostLabel('SSH: host: dev-03 (offline)', 'Remote'), 'dev-03');
  assert.equal(ssh.cleanSshHostLabel('ssh', 'Remote'), 'Remote');
  assert.equal(ssh.cleanSshHostLabel('SSH: (Offline)', 'Remote'), 'Remote');
  assert.equal(ssh.cleanSshHostLabel('ssh-demo', 'Remote'), 'ssh-demo');

  // parseQuotaContract suppresses standbyMode when remote source is active
  const remoteStandbyContract = quota.parseQuotaContract(
    {
      standbyRefreshStatus: { mode: 'snapshot_cooling' },
      activeRemoteEnvIds: ['ssh:prod-01'],
      quotaGroups: [
        {
          key: 'gemini',
          displayName: 'Gemini',
          windows: [
            {
              id: '5h',
              period: '5h',
              known: true,
              remaining: 0.8,
              stale: false,
              resetTime: new Date(nowMs - 60_000).toISOString(),
            },
          ],
        },
      ],
    },
    'en',
    { nowMs },
  );
  assert.equal(remoteStandbyContract.standbyMode, null, 'remote active env must suppress standbyMode');
  assert.equal(remoteStandbyContract.displayGroups[0].windows[0].stale, true, 'overdue reset must mark stale when standby suppressed');

  // parseQuotaContract synthesizes legacy standaloneModels / argonStatus / carbonStatus when quotaGroups absent
  const legacyStandaloneContract = quota.parseQuotaContract(
    {
      familyWindows: {
        gemini: { fiveHour: { known: true, remaining: 0.7 } },
      },
      argonStatus: {
        availability: 'available',
        quotaState: 'known',
        period: 'weekly',
        remaining: 0.45,
        mode: 'standalone',
      },
      carbonStatus: {
        availability: 'available',
        quotaState: 'known',
        period: 'weekly',
        remaining: 0.9,
        mode: 'unified',
        pooledInFamily: 'gemini',
      },
    },
    'en',
    { nowMs },
  );
  assert.equal(legacyStandaloneContract.standaloneGroups.length, 1);
  assert.equal(legacyStandaloneContract.standaloneGroups[0].key, 'argon');
  assert.equal(legacyStandaloneContract.standaloneGroups[0].primaryPercentage, 45);
  assert.equal(legacyStandaloneContract.carbonPooledInFamily, 'gemini');

  // fuseAccountWithSshHosts merges activeRemoteEnvIds and propagates quotaFreshness
  const host = ssh.normalizeSshEnvironment(
    {
      environmentId: 'ssh:prod-01',
      hostLabel: 'SSH: prod-01',
      lifecycleState: 'online',
      quotaLastUpdated: nowMs,
      quotaFreshness: 'stale',
      quotaGroups: [
        {
          key: 'gemini',
          displayName: 'Gemini',
          windows: [{ id: '5h', period: '5h', known: true, remaining: 0.6 }],
        },
      ],
    },
    'Remote',
  );
  const { fused, quotaFromHost, hasOnlineHost } = ssh.fuseAccountWithSshHosts(
    {
      id: 'acc-1',
      email: 'dev@example.invalid',
      quota_last_updated: nowMs - 60_000,
      standbyRefreshStatus: { mode: 'snapshot_cooling' },
    },
    [host],
    'en',
  );
  assert.equal(hasOnlineHost, true);
  assert.equal(quotaFromHost, 'prod-01');
  assert.deepEqual(fused.activeRemoteEnvIds, ['ssh:prod-01']);
  assert.equal(fused.quotaFreshness, 'stale');
  assert.equal(fused.standbyRefreshStatus, undefined);
});

test('Windows normalizeMonitoredAlias matches Node & macOS legacy aliases (gpt and localized gemini_all)', async (t) => {
  const { quota } = await loadWindowsUsageCycleModules(t);
  assert.equal(quota.normalizeMonitoredAlias('gpt'), 'claude');
  assert.equal(quota.normalizeMonitoredAlias('GPT'), 'claude');
  assert.equal(quota.normalizeMonitoredAlias('Gemini 全系模型'), 'gemini_all');
  assert.equal(quota.normalizeMonitoredAlias('All Gemini Models'), 'gemini_all');
  assert.equal(quota.normalizeMonitoredAlias('Gemini 全系（含 Argon）'), 'gemini_all');
  assert.equal(quota.normalizeMonitoredAlias('All Gemini (incl. Argon)'), 'gemini_all');
  assert.equal(quota.normalizeMonitoredAlias('全部可用模型'), 'all');
  assert.equal(quota.normalizeMonitoredAlias('All Core Models'), 'all');
  assert.equal(quota.normalizeMonitoredAlias('Gemini（基础池）'), 'gemini');
  assert.equal(quota.normalizeMonitoredAlias('Gemini (Base Pool)'), 'gemini');
});
