/** Build the browser init script that installs a faithful Tauri 2 IPC & event mock using synthetic privacy-safe data. */
export function buildTauriMockInitScript({ version = '1.4.4', initialLanguage = 'zh-Hans', initialTheme = 'light', fixtureProfile = 'default' } = {}) {
  const configJson = JSON.stringify({ version, initialLanguage, initialTheme, fixtureProfile });
  return `(() => {
    const SEED = ${configJson};
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const reset5hIso = new Date(nowMs + 2 * 3600 * 1000 + 35 * 60 * 1000).toISOString();
    const resetWeeklyIso = new Date(nowMs + 4 * 86400 * 1000 + 6 * 3600 * 1000).toISOString();
    const toIsoDay = (offsetDays) => {
      const d = new Date(nowMs + offsetDays * 86400 * 1000);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return y + '-' + m + '-' + day;
    };
    const todayIso = toIsoDay(0);

    const state = {
      tauriCalls: [],
      backendCommands: [],
      usageEventsPayloads: [],
      usageSummaryPayloads: [],
      failNextQuotaRefresh: false,
      failNextScopedUsage: false,
      autostart: false,
      darkMode: SEED.initialTheme === 'dark',
      trayEnglish: SEED.initialLanguage === 'en',
      uiConfig: {
        schema: 2,
        lastPage: 0,
        quotaRefreshMinutes: 0,
        hudEnabled: true,
        autoPricingSyncEnabled: false,
        autoDictionarySyncEnabled: false,
        launchAntigravityOnStart: false,
        syncAntigravityLifecycle: false,
        autoUpdateEnabled: false,
        accountsCollapsed: false,
        menuSelectedTab: 0,
        menuUsagePeriod: 0,
        menuUsageEnvironmentId: 'all',
        menuTrendMetric: 'tokens',
        applicationChannel: 'stable',
        appLanguage: SEED.initialLanguage,
        themeMode: SEED.initialTheme,
        antigravityProxyMode: 'off',
        antigravityProxyManualUrl: '',
        privacyMaskAccounts: false,
      },
      proxy: {
        mode: 'off',
        manualUrl: '',
        effectiveUrl: null,
        source: 'off',
        runningState: 'matched',
      },
      autoSwitchConfig: {
        enabled: true,
        strategy: 'priority',
        monitored_model: 'gemini-3-pro-high',
        reserve_percentage: 20,
        candidate_min_percentage: 50,
      },
      dictionarySync: {
        autoSyncEnabled: false,
        active: false,
        builtinAntigravityVersion: '2.42.0',
        latestAntigravityVersion: '2.42.0',
        entryCount: 1420,
        lastCheckAt: nowSec - 1800,
        lastCheckSuccess: true,
        lastSyncError: null,
      },
      pricingAutoSync: false,
    };

    const sshEnvironments = [
      {
        environmentId: 'ssh:dev-box.example.test',
        kind: 'ssh',
        hostLabel: 'dev-box.example.test',
        lifecycleState: 'online',
        online: true,
        windowCount: 1,
        accountEmail: 'alice@example.test',
        accountName: 'Alice Demo',
        subscriptionTier: 'PRO',
        matchedLocalAccountId: 'acc-alice',
        lastQuotaObservedAt: nowSec - 30,
        lastUsageSyncedAt: nowSec - 45,
        focused: false,
        quota: {
          quotaGroups: [
            {
              key: 'gemini_pro',
              displayName: 'Gemini 3.1 Pro',
              brands: ['gemini'],
              availability: 'available',
              quotaState: 'ok',
              windows: [
                { id: '5h', period: '5h', label: '5h', remaining: 0.82, resetTime: reset5hIso, known: true, stale: false },
                { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.74, resetTime: resetWeeklyIso, known: true, stale: false },
              ],
            },
          ],
        },
      },
      {
        environmentId: 'ssh:prod-gpu-inference-node-us-west-01.example.test',
        kind: 'ssh',
        hostLabel: 'prod-gpu-inference-node-us-west-01.example.test',
        lifecycleState: 'online',
        online: true,
        windowCount: 2,
        accountEmail: 'alice@example.test',
        accountName: 'Alice Demo',
        subscriptionTier: 'PRO',
        matchedLocalAccountId: 'acc-alice',
        lastQuotaObservedAt: nowSec - 60,
        lastUsageSyncedAt: nowSec - 90,
        focused: false,
        quota: {
          quotaGroups: [
            {
              key: 'gemini_pro',
              displayName: 'Gemini 3.1 Pro',
              brands: ['gemini'],
              availability: 'available',
              quotaState: 'ok',
              windows: [
                { id: '5h', period: '5h', label: '5h', remaining: 0.82, resetTime: reset5hIso, known: true, stale: false },
                { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.74, resetTime: resetWeeklyIso, known: true, stale: false },
              ],
            },
          ],
        },
      },
      {
        environmentId: 'ssh:build-node.example.test',
        kind: 'ssh',
        hostLabel: 'build-node.example.test',
        lifecycleState: 'offline_recent',
        online: false,
        windowCount: 0,
        accountEmail: 'bob@example.test',
        accountName: 'Bob Standby',
        subscriptionTier: 'ULTRA',
        matchedLocalAccountId: 'acc-bob',
        lastQuotaObservedAt: nowSec - 3600,
        lastUsageSyncedAt: nowSec - 3600,
        focused: false,
      },
      ...(SEED.fixtureProfile === 'd3_1_unsaved'
        ? [
            {
              environmentId: 'ssh:unsaved-box.example.test',
              kind: 'ssh',
              hostLabel: 'unsaved-box.example.test',
              lifecycleState: 'online',
              online: true,
              windowCount: 1,
              accountEmail: 'unsaved-ssh@example.test',
              accountName: 'Unsaved SSH',
              subscriptionTier: 'PRO',
              lastQuotaObservedAt: nowSec - 40,
              lastUsageSyncedAt: nowSec - 45,
              focused: false,
              quota: {
                quotaGroups: [
                  {
                    key: 'gemini_pro',
                    displayName: 'Gemini 3.1 Pro',
                    brands: ['gemini'],
                    availability: 'available',
                    quotaState: 'ok',
                    windows: [
                      { id: '5h', period: '5h', label: '5h', remaining: 0.72, resetTime: reset5hIso, known: true, stale: false },
                      { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.68, resetTime: resetWeeklyIso, known: true, stale: false },
                    ],
                  },
                ],
              },
            },
          ]
        : []),
    ];

    const quotaGroupsPrimary = [
      {
        key: 'gemini_pro',
        displayName: 'Gemini 3.1 Pro',
        brands: ['gemini'],
        availability: 'available',
        quotaState: 'ok',
        windows: [
          { id: '5h', period: '5h', label: '5h', remaining: 0.82, resetTime: reset5hIso, known: true, stale: false },
          { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.74, resetTime: resetWeeklyIso, known: true, stale: false },
        ],
      },
      {
        key: 'claude_sonnet',
        displayName: 'Claude Sonnet 4.6',
        brands: ['claude'],
        availability: 'available',
        quotaState: 'ok',
        windows: [
          { id: '5h', period: '5h', label: '5h', remaining: 0.64, resetTime: reset5hIso, known: true, stale: false },
          { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.58, resetTime: resetWeeklyIso, known: true, stale: false },
        ],
      },
    ];

    const quotaGroupsStandby = [
      {
        key: 'gemini_pro',
        displayName: 'Gemini 3.1 Pro',
        brands: ['gemini'],
        availability: 'available',
        quotaState: 'ok',
        windows: [
          { id: '5h', period: '5h', label: '5h', remaining: 1.0, resetTime: reset5hIso, known: true, stale: false },
          { id: 'weekly', period: 'weekly', label: 'weekly', remaining: 0.96, resetTime: resetWeeklyIso, known: true, stale: false },
        ],
      },
    ];

    const trayObsGroups = [
      {
        key: 'gemini_pro',
        displayName: 'Gemini 3.1 Pro',
        brands: ['gemini'],
        availability: 'available',
        quotaState: 'ok',
        windows: [
          {
            id: '5h',
            period: '5h',
            label: '5h',
            remaining: 0.88,
            resetTime: reset5hIso,
            known: true,
            stale: false,
            observedAt: nowSec - 120,
          },
        ],
      },
    ];

    const accounts =
      SEED.fixtureProfile === 'd3_1_local_unsaved'
        ? []
        : SEED.fixtureProfile === 'tray_observed_fallback'
        ? [
            {
              id: 'acc-obs',
              email: 'obs@example.test',
              name: 'Obs Fallback',
              subscription_tier: 'PRO',
              disabled: false,
              validation_blocked: false,
              quotaSourceEnvironmentId: 'local',
              credentialReadiness: { state: 'ready', message: 'Ready' },
              quotaGroups: trayObsGroups,
              quota: { quotaGroups: trayObsGroups },
            },
            {
              id: 'acc-unknown-time',
              email: 'unknown-time@example.test',
              name: 'Unknown Timestamp',
              subscription_tier: 'ULTRA',
              disabled: false,
              validation_blocked: false,
              quotaSourceEnvironmentId: 'local',
              credentialReadiness: { state: 'ready', message: 'Ready' },
              quotaGroups: quotaGroupsStandby,
              quota: { quotaGroups: quotaGroupsStandby },
            },
          ]
        : [
            {
              id: 'acc-alice',
              email: 'alice@example.test',
              name: 'Alice Demo',
              subscription_tier: 'PRO',
              disabled: false,
              validation_blocked: false,
              quota_last_updated: nowSec - 25,
              quotaSourceEnvironmentId: 'local',
              activeRemoteEnvIds: ['ssh:dev-box.example.test'],
              credentialReadiness: { state: 'ready', message: 'Ready' },
              quotaGroups: quotaGroupsPrimary,
              quota: { quotaGroups: quotaGroupsPrimary },
            },
            {
              id: 'acc-bob',
              email: 'bob@example.test',
              name: 'Bob Standby',
              subscription_tier: 'ULTRA',
              disabled: false,
              validation_blocked: false,
              quota_last_updated: nowSec - 300,
              quotaSourceEnvironmentId: 'local',
              credentialReadiness: { state: 'ready', message: 'Ready' },
              quotaGroups: quotaGroupsStandby,
              quota: { quotaGroups: quotaGroupsStandby },
            },
          ];

    const byModel = [
      {
        model: 'Claude Sonnet 4.6',
        modelId: 'claude-sonnet-4-6',
        promptTokens: 320000,
        candidatesTokens: 48000,
        cachedTokens: 210000,
        cacheWriteTokens: 18000,
        totalTokens: 596000,
        requestCount: 42,
        estimatedUsd: 2.34,
        priced: true,
        pricingStatus: 'current',
        avgOutputTps: 68.4,
        speedSampleCount: 38,
        speedOutputTokens: 46200,
        speedDurationSeconds: 675.4,
      },
      {
        model: 'Gemini 3.1 Pro',
        modelId: 'gemini-3.1-pro',
        promptTokens: 410000,
        candidatesTokens: 61500,
        cachedTokens: 280000,
        cacheWriteTokens: 0,
        totalTokens: 751500,
        requestCount: 55,
        estimatedUsd: 1.82,
        priced: true,
        pricingStatus: 'current',
        avgOutputTps: 94.2,
        speedSampleCount: 51,
        speedOutputTokens: 60100,
        speedDurationSeconds: 638.0,
      },
    ];

    const byModelEffort = [
      {
        model: 'Gemini 3.1 Pro',
        modelId: 'gemini-3.1-pro-high',
        thinkingEffort: 'high',
        promptTokens: 260000,
        candidatesTokens: 41500,
        cachedTokens: 180000,
        totalTokens: 481500,
        requestCount: 34,
        estimatedUsd: 1.24,
        priced: true,
        pricingStatus: 'current',
        avgOutputTps: 88.5,
        speedSampleCount: 32,
        speedOutputTokens: 40500,
        speedDurationSeconds: 457.6,
      },
      {
        model: 'Gemini 3.1 Pro',
        modelId: 'gemini-3.1-pro-low',
        thinkingEffort: 'low',
        promptTokens: 150000,
        candidatesTokens: 20000,
        cachedTokens: 100000,
        totalTokens: 270000,
        requestCount: 21,
        estimatedUsd: 0.58,
        priced: true,
        pricingStatus: 'current',
        avgOutputTps: 108.1,
        speedSampleCount: 19,
        speedOutputTokens: 19600,
        speedDurationSeconds: 181.3,
      },
      {
        model: 'Claude Sonnet 4.6',
        modelId: 'claude-sonnet-4-6-thinking',
        thinkingEffort: 'thinking',
        promptTokens: 320000,
        candidatesTokens: 48000,
        cachedTokens: 210000,
        cacheWriteTokens: 18000,
        totalTokens: 596000,
        requestCount: 42,
        estimatedUsd: 2.34,
        priced: true,
        pricingStatus: 'current',
        avgOutputTps: 68.4,
        speedSampleCount: 38,
        speedOutputTokens: 46200,
        speedDurationSeconds: 675.4,
      },
    ];

    const todayHourly = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      totalTokens: hour >= 8 && hour <= 18 ? 45000 + ((hour * 19371) % 140000) : 0,
      requestCount: hour >= 8 && hour <= 18 ? 4 + (hour % 9) : 0,
      estimatedUsd: hour >= 8 && hour <= 18 ? Number((0.18 + (hour % 5) * 0.11).toFixed(2)) : 0,
    }));

    const dailyTrends = Array.from({ length: 14 }, (_, idx) => ({
      date: toIsoDay(idx - 13),
      totalTokens: 650000 + ((idx * 173241) % 900000),
      requestCount: 48 + ((idx * 17) % 60),
      estimatedUsd: Number((2.1 + (idx % 6) * 0.65).toFixed(2)),
    }));

    const availableAccounts = [
      { id: 'acc-alice', label: 'Alice Demo (alice@example.test)', email: 'alice@example.test', name: 'Alice Demo', type: 'account', total_tokens: 1020000, request_count: 74 },
      { id: 'acc-bob', label: 'Bob Standby (bob@example.test)', email: 'bob@example.test', name: 'Bob Standby', type: 'account', total_tokens: 327500, request_count: 23 },
    ];

    const scaleUsageEntries = (rows, multiplier) =>
      rows.map((row) => ({
        ...row,
        promptTokens: Math.round((row.promptTokens || 0) * multiplier),
        candidatesTokens: Math.round((row.candidatesTokens || 0) * multiplier),
        cachedTokens: Math.round((row.cachedTokens || 0) * multiplier),
        ...(typeof row.cacheWriteTokens === 'number'
          ? { cacheWriteTokens: Math.round(row.cacheWriteTokens * multiplier) }
          : {}),
        totalTokens: Math.round((row.totalTokens || 0) * multiplier),
        requestCount: Math.round((row.requestCount || 0) * multiplier),
        estimatedUsd: Number(((row.estimatedUsd || 0) * multiplier).toFixed(2)),
        speedSampleCount: Math.round((row.speedSampleCount || 0) * multiplier),
        speedOutputTokens: Math.round((row.speedOutputTokens || 0) * multiplier),
        speedDurationSeconds: Number(((row.speedDurationSeconds || 0) * multiplier).toFixed(1)),
      }));

    const buildUsageReply = (
      period,
      startDate,
      endDate,
      environmentId = 'all',
      accountId = 'all',
      startSec = null,
      endExclusiveSec = null,
    ) => {
      const hasExactTs =
        period === 'custom' &&
        typeof startSec === 'number' &&
        typeof endExclusiveSec === 'number' &&
        endExclusiveSec > startSec;
      const durationSec = hasExactTs ? endExclusiveSec - startSec : 0;
      const multiplier =
        hasExactTs
          ? durationSec <= 6 * 3600
            ? 0.85
            : durationSec > 2 * 86400
            ? 4.2
            : 2.1
          : period === 'today'
          ? 1
          : period === '7d'
          ? 5
          : period === '30d'
          ? 14
          : period === 'all'
          ? 22
          : 3;
      const totalTokens = Math.round(1347500 * multiplier);
      const requestCount = Math.round(97 * multiplier);
      const estimatedUsd = Number((4.16 * multiplier).toFixed(2));
      const scaledByModel = scaleUsageEntries(byModel, multiplier);
      const scaledByModelEffort = scaleUsageEntries(byModelEffort, multiplier);
      const isCustom = period === 'custom';
      const resolvedStart = startDate || toIsoDay(-6);
      const resolvedEnd = endDate || todayIso;
      const parsedStart = Date.parse(resolvedStart + 'T00:00:00Z');
      const parsedEnd = Date.parse(resolvedEnd + 'T00:00:00Z');
      const dayCount = Number.isFinite(parsedStart) && Number.isFinite(parsedEnd) && parsedEnd >= parsedStart
        ? Math.floor((parsedEnd - parsedStart) / 86400000) + 1
        : 7;
      return {
        ok: true,
        period,
        snapshotId: 'snap-' + period + '-fixture',
        selectedEnvironmentId: environmentId || 'all',
        selectedAccountId: accountId || 'all',
        availableAccounts,
        availableEnvironments: sshEnvironments,
        environmentBreakdown: {
          localSharePct: 74,
          sshSharePct: 26,
          localTokens: Math.round(totalTokens * 0.74),
          sshTokens: Math.round(totalTokens * 0.26),
          localRequests: Math.round(requestCount * 0.74),
          sshRequests: Math.round(requestCount * 0.26),
          hasSshData: true,
          offlineSshHosts: [],
        },
        summary: {
          totalTokens,
          promptTokens: Math.round(730000 * multiplier),
          candidatesTokens: Math.round(109500 * multiplier),
          cachedTokens: Math.round(490000 * multiplier),
          cacheWriteTokens: Math.round(18000 * multiplier),
          requestCount,
          estimatedUsd,
          cacheHitRate: 40.2,
          avgOutputTps: 81.2,
          medianOutputTps: 79.6,
          speedSampleCount: Math.round(89 * multiplier),
          speedOutputTokens: Math.round(106300 * multiplier),
          speedDurationSeconds: Number((1313.4 * multiplier).toFixed(1)),
          hasThinkingEffortVariants: true,
          databasesScanned: 2,
          databasesDiscovered: 2,
          pricedModels: 2,
          unpricedModels: 0,
          lastScannedAt: nowSec - 15,
          availability: 'live',
        },
        byModel: scaledByModel,
        byModelEffort: scaledByModelEffort,
        hasThinkingEffortVariants: true,
        avgOutputTps: 81.2,
        speedSampleCount: Math.round(89 * multiplier),
        speedOutputTokens: Math.round(106300 * multiplier),
        speedDurationSeconds: Number((1313.4 * multiplier).toFixed(1)),
        todayHourly,
        dailyTrends,
        ...(isCustom
          ? {
              customRange: {
                startDate: resolvedStart,
                endDate: resolvedEnd,
                ...(hasExactTs
                  ? {
                      startSec,
                      endExclusiveSec,
                      isExactTimestamp: true,
                      useHourly: durationSec <= 48 * 3600,
                    }
                  : {}),
                dayCount,
                isSingleDay: resolvedStart === resolvedEnd,
              },
            }
          : {}),
      };
    };

    const buildMaintenanceScan = () => ({
      ok: true,
      retentionDays: 7,
      safeBytes: 186400000,
      statefulBytes: 42800000,
      buckets: {
        runtimeCache: { clearableBytes: 186400000, count: 2 },
        historyLogs: { clearableBytes: 42800000, count: 1 },
      },
      entries: [
        { id: 'gpu-cache', name: 'GPUPersistentCache', label: 'GPU Cache', category: 'safe', clearable: true, bytes: 124000000, path: 'C:\\\\Users\\\\demo\\\\AppData\\\\Roaming\\\\Antigravity\\\\GPUCache' },
        { id: 'code-cache', name: 'CodeCache', label: 'Code Cache', category: 'safe', clearable: true, bytes: 62400000, path: 'C:\\\\Users\\\\demo\\\\AppData\\\\Roaming\\\\Antigravity\\\\Code Cache' },
        { id: 'step-logs', name: 'AgentTaskStepLogs', label: 'Expired Task Logs', category: 'stateful', clearable: true, bytes: 42800000, path: 'C:\\Users\\demo\\.gemini\\antigravity\\logs' },
      ],
      protectedEntries: [
        { id: 'state-db', name: 'state.vscdb', label: 'Workspace & Auth State', bytes: 18200000 },
      ],
      snapshots: [],
    });

    const buildPricingPayload = () => ({
      ok: true,
      synced: false,
      prices: {
        'gemini-3.1-pro': { input: 1.25, output: 10.0, cached: 0.3125 },
        'claude-sonnet-4-6': { input: 3.0, output: 15.0, cached: 0.3, cacheWrite: 3.75 },
      },
      retiredPrices: {},
      modelCatalogState: {
        'gemini-3.1-pro': { availability: 'current', hostOrder: 1 },
        'claude-sonnet-4-6': { availability: 'current', hostOrder: 2 },
      },
      pricingStatus: {
        'gemini-3.1-pro': 'current',
        'claude-sonnet-4-6': 'current',
      },
      unpricedLiveModels: [],
      status: {
        enabled: state.pricingAutoSync,
        source: 'builtin',
        lastCheckedAt: nowSec - 600,
        lastSyncedAt: null,
        updatedAt: '2026-11-01',
      },
    });

    const handleBackendRequest = (payload = {}) => {
      const command = String(payload.command || '');
      state.backendCommands.push(command);
      switch (command) {
        case 'status':
          return {
            ok: true,
            status: {
              mode: 'connected',
              appVersion: '2.42.0',
              locale: state.uiConfig.appLanguage === 'en' ? 'en' : 'zh-Hans',
              configuredLanguage: state.uiConfig.appLanguage || 'system',
              translationEnabled: true,
              hudEnabled: Boolean(state.uiConfig.hudEnabled),
              applicationChannel: 'stable',
              activeAccountEmail: 'alice@example.test',
              activeFiveHourQuota: 82,
              activeSubscriptionTier: 'PRO',
              liveAccountEmail: 'alice@example.test',
              accountsRevision: 'rev-1',
              pricingRevision: 1,
              runningTasks: 0,
              environments: sshEnvironments,
              remoteSessions: sshEnvironments,
              sshWindowsCount: 1,
              activeSshHosts: ['dev-box.example.test'],
            },
          };
        case 'dashboard_summary': {
          const today = buildUsageReply('today', undefined, undefined, payload.environmentId || 'all', 'all');
          const dashAcc =
            SEED.fixtureProfile === 'd3_1_local_unsaved'
              ? {
                  total: 0,
                  currentAccountId: null,
                  activeEmail: 'local-live@example.test',
                  configuredEmail: 'local-live@example.test',
                  isLiveVerified: true,
                  activeName: 'Local Live Unsaved',
                  activeTier: 'PRO',
                  liveAccountEmail: 'local-live@example.test',
                  readyCount: 1,
                  autoSwitchEnabled: false,
                  quotaGroups: quotaGroupsPrimary,
                  quota: { quotaGroups: quotaGroupsPrimary },
                }
              : SEED.fixtureProfile === 'tray_observed_fallback'
              ? {
                  ...accounts[0],
                  total: accounts.length,
                  currentAccountId: 'acc-obs',
                  activeEmail: 'obs@example.test',
                  configuredEmail: 'obs@example.test',
                  isLiveVerified: true,
                  activeName: 'Obs Fallback',
                  activeTier: 'PRO',
                  liveAccountEmail: 'obs@example.test',
                  readyCount: 2,
                  autoSwitchEnabled: false,
                }
              : {
                  ...accounts[0],
                  total: accounts.length,
                  currentAccountId: 'acc-alice',
                  activeEmail: 'alice@example.test',
                  configuredEmail: 'alice@example.test',
                  isLiveVerified: true,
                  activeName: 'Alice Demo',
                  activeTier: 'PRO',
                  liveAccountEmail: 'alice@example.test',
                  readyCount: 2,
                  autoSwitchEnabled: state.autoSwitchConfig.enabled,
                };
          return {
            ok: true,
            accounts: dashAcc,
            usage: {
              todayTokens: today.summary.totalTokens,
              totalTokens: today.summary.totalTokens * 12,
              estimatedUsd: today.summary.estimatedUsd,
              allTimeEstimatedUsd: Number((today.summary.estimatedUsd * 12).toFixed(2)),
              requestCount: today.summary.requestCount,
              totalRequestCount: today.summary.requestCount * 12,
              pricingModels: 2,
              todayPricedModels: 2,
              todayHourly,
              todayByModel: today.byModel,
              byModel,
            },
            environments: sshEnvironments,
            maintenance: { safeBytes: 186400000, statefulBytes: 42800000 },
          };
        }
        case 'account_list':
          return {
            ok: true,
            activeId: SEED.fixtureProfile === 'd3_1_local_unsaved' ? null : accounts[0]?.id ?? null,
            currentAccountId: SEED.fixtureProfile === 'd3_1_local_unsaved' ? null : accounts[0]?.id ?? null,
            identityState: 'verified',
            accounts,
            pendingSwitch: false,
          };
        case 'auto_switch_get':
          return { ok: true, config: { ...state.autoSwitchConfig } };
        case 'auto_switch_set':
          state.autoSwitchConfig = { ...state.autoSwitchConfig, ...(payload.config || {}) };
          return { ok: true, config: { ...state.autoSwitchConfig } };
        case 'auto_switch_best':
          return { ok: true, currentAccount: accounts[0], bestCandidate: accounts[1], account: accounts[1], shouldSwitch: false, reason: 'Current account has healthy quota' };
        case 'usage_summary': {
          state.usageSummaryPayloads.push({
            period: payload.period,
            environmentId: payload.environmentId || 'all',
            accountId: payload.accountId || 'all',
            startSec: payload.startSec ?? null,
            endExclusiveSec: payload.endExclusiveSec ?? null,
          });
          if (state.failNextScopedUsage && ((payload.environmentId && payload.environmentId !== 'all') || (payload.accountId && payload.accountId !== 'all'))) {
            const msg = typeof state.failNextScopedUsage === 'string' ? state.failNextScopedUsage : 'Simulated scoped ledger read error';
            state.failNextScopedUsage = false;
            throw new Error(msg);
          }
          const period = payload.period || 'today';
          const base = buildUsageReply(
            period,
            payload.startDate,
            payload.endDate,
            payload.environmentId,
            payload.accountId,
            payload.startSec ?? null,
            payload.endExclusiveSec ?? null,
          );
          if (period !== 'custom' && (!payload.accountId || payload.accountId === 'all') && (!payload.environmentId || payload.environmentId === 'all')) {
            base.periods = {
              today: buildUsageReply('today'),
              '7d': buildUsageReply('7d'),
              '30d': buildUsageReply('30d'),
              all: buildUsageReply('all'),
            };
          }
          return base;
        }
        case 'usage_events':
          state.usageEventsPayloads.push({
            period: payload.period,
            startDate: payload.startDate,
            endDate: payload.endDate,
            startSec: payload.startSec,
            endExclusiveSec: payload.endExclusiveSec,
            environmentId: payload.environmentId,
            accountId: payload.accountId,
            offset: payload.offset,
            force: payload.force,
          });
          return {
            ok: true,
            snapshot_id: 'snap-events-fixture',
            total: 2,
            rows: [
              {
                id: 'evt-1',
                timestamp: nowSec - 120,
                model: 'gemini-3.1-pro-high',
                thinkingEffort: 'high',
                promptTokens: 18400,
                candidatesTokens: 2450,
                cachedTokens: 12000,
                totalTokens: 32850,
                estimatedUsd: 0.052,
                priced: true,
                outputTps: 91.4,
                environmentId: 'local',
                accountEmail: 'alice@example.test',
              },
              {
                id: 'evt-2',
                timestamp: nowSec - 480,
                model: 'claude-sonnet-4-6-thinking',
                thinkingEffort: 'thinking',
                promptTokens: 24100,
                candidatesTokens: 3120,
                cachedTokens: 16000,
                totalTokens: 43220,
                estimatedUsd: 0.124,
                priced: true,
                outputTps: 69.2,
                environmentId: 'ssh:dev-box.example.test',
                accountEmail: 'alice@example.test',
              },
            ],
          };
        case 'usage_snapshot_release':
          return { ok: true };
        case 'insights_summary': {
          const isEn = state.uiConfig?.appLanguage === 'en';
          const heatmapRow = [0, 0, 0, 0, 0, 0, 0, 1, 2, 4, 6, 5, 3, 4, 5, 6, 5, 4, 3, 4, 7, 9, 11, 5];
          return {
            ok: true,
            report: {
              schema_version: 2,
              meta: {
                range: payload.range || '90d',
                actual_start_date: '2026-09-10',
                actual_end_date: todayIso,
                covered_days: 88,
                active_days: 42,
                total_requests: 1480,
                priced_token_pct: 100,
                available_years: [2026, 2025],
              },
              filters: {
                selected_account_id: payload.accountId || 'all',
                selected_environment_id: payload.environmentId || 'all',
                has_ssh_data: true,
              },
              available_accounts: [
                { id: 'acc-1', email: 'alice@example.test', name: 'Alice', label: 'Alice' },
                { id: 'acc-2', email: 'bob@example.test', name: 'Bob', label: 'Bob' },
              ],
              available_environments: [
                { id: 'local', kind: 'local', label: isEn ? 'Local' : '本机' },
                { id: 'ssh:dev-box.example.test', kind: 'ssh', host_label: 'dev-box', label: 'dev-box', online: true },
              ],
              card_order: ['quota_value', 'compute_value', 'model_mix', 'cache_hit', 'coding_rhythm', 'token_velocity', 'session_depth', 'dev_profile'],
              card_groups: [
                {
                  id: 'spotlight',
                  title: isEn ? 'Identity & Partners' : '核心画像与搭档',
                  cards: [
                    { id: 'dev_profile', weight: 'hero' },
                    { id: 'model_mix', weight: 'wide' },
                  ],
                },
                {
                  id: 'efficiency_value',
                  title: isEn ? 'Efficiency, Value & Quota' : '效率、价值与配额',
                  cards: [
                    { id: 'compute_value', weight: 'standard' },
                    { id: 'cache_hit', weight: 'standard' },
                  ],
                },
                {
                  id: 'rhythm_experience',
                  title: isEn ? 'Rhythm, Depth & Velocity' : '节律、深潜与体感',
                  cards: [
                    { id: 'coding_rhythm', weight: 'standard' },
                    { id: 'session_depth', weight: 'standard' },
                    { id: 'token_velocity', weight: 'standard' },
                    { id: 'quota_value', weight: 'standard' },
                  ],
                },
              ],
              cards: {
                quota_value: {
                  id: 'quota_value',
                  title: isEn ? 'Quota Value' : '额度价值',
                  subtitle: isEn ? 'PRO 5h pool estimate' : 'PRO 5h 池估算',
                  headline_value: '$42.6',
                  headline_unit: '/ 5h',
                  summary_line: isEn ? '4 valid cycles' : '4 个有效周期',
                  badge: 'PRO',
                  metrics: [
                    { id: 'avg', label: isEn ? 'Cycle Avg' : '周期均值', value: '$42.2', detail: '4 cycles' },
                    { id: 'latest', label: isEn ? 'Latest' : '最近周期', value: '$42.6', detail: '12-03' },
                    { id: 'cache', label: isEn ? 'Avg Cache' : '平均缓存', value: '82%', detail: '5h' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Cycle Value Steady' : '满额等效稳定', detail: isEn ? 'Recent 4 cycles averaged $42.2 equivalent value.' : '近 4 个有效周期平均等效价值约 $42.2。' },
                  ],
                  narrative: [isEn ? 'Steady full-cycle equivalent value.' : '近 4 个有效周期平均等效价值约 $42.6。'],
                  sparkline: [36.2, 41.8, 44.5, 42.6],
                  has_data: true,
                  data: {
                    status: 'ready',
                    valid_cycle_count: 4,
                    series: [
                      {
                        series_id: 'claude-5h-pro',
                        pool_key: 'claude',
                        pool_display_name: 'Claude',
                        window_kind: '5h',
                        subscription_tier: 'PRO',
                        avg_implied_full_usd: 42.2,
                        points: [
                          { snapshot_key: 'a1b2c3d4e5f60001', date_label: '2026-11-01', implied_full_usd: 36.2, cache_rate_pct: 78, is_rough: true },
                          { snapshot_key: 'a1b2c3d4e5f60002', date_label: '2026-12-03', implied_full_usd: 42.6, cache_rate_pct: 84, is_rough: false },
                        ],
                      },
                    ],
                    series_summaries: [
                      {
                        series_id: 'claude-5h-pro',
                        pool_key: 'claude',
                        pool_display_name: 'Claude',
                        window_kind: '5h',
                        subscription_tier: 'PRO',
                        headline_value: '$42.6',
                        headline_unit: '/ 5h',
                        avg_implied_full_usd: 42.2,
                        metrics: [
                          { id: 'avg', label: isEn ? 'Cycle Avg' : '周期均值', value: '$42.2', detail: '4 cycles' },
                          { id: 'latest', label: isEn ? 'Latest' : '最近周期', value: '$42.6', detail: '12-03' },
                          { id: 'cache', label: isEn ? 'Avg Cache' : '平均缓存', value: '82%', detail: '5h' },
                        ],
                      },
                    ],
                  },
                },
                compute_value: {
                  id: 'compute_value',
                  title: isEn ? 'Compute Value' : '算力账单',
                  subtitle: isEn ? 'API equivalent' : '等效 API 价值',
                  headline_value: '$410.25',
                  headline_unit: isEn ? 'Saved $184' : '省 $184',
                  summary_line: isEn ? '128M tokens' : '1.28 亿 tokens',
                  metrics: [
                    { id: 'gross', label: isEn ? 'Pre-cache' : '缓存前', value: '$594.3', detail: '-31%' },
                    { id: 'saved', label: isEn ? 'Cache Saved' : '缓存省下', value: '$184.0', detail: '1.45×' },
                    { id: 'unit', label: isEn ? 'Effective Rate' : '折合单价', value: '$3.2/1M', detail: '100%' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Cache Cut Cost 31%' : '缓存压低 31.0% 算力成本', detail: isEn ? 'Peak landed on 12-04 ($61.0).' : '峰值出现在 12-04（$61.0）。' },
                  ],
                  narrative: [isEn ? 'Balanced daily compute usage.' : '日均算力消耗平稳。'],
                  sparkline: [24, 38, 52, 61],
                  has_data: true,
                  data: {
                    pricing_coverage: 'full',
                    total_usd: 410.25,
                    total_cache_saved_usd: 184,
                    total_gross_usd: 594.25,
                    cache_save_pct: 31,
                    cost_breakdown: { output_usd: 190, input_usd: 95, cache_write_usd: 75, cache_read_usd: 50.25, cache_read_gross_saved_usd: 205, cache_write_premium_usd: 21, net_cache_saved_usd: 184, has_breakdown: true },
                    buckets: [
                      { label: '2026-11-28', usd: 24, cache_saved_usd: 11, tokens: 9000000 },
                      { label: '2026-12-04', usd: 61, cache_saved_usd: 28, tokens: 22800000 },
                    ],
                  },
                },
                model_mix: {
                  id: 'model_mix',
                  title: isEn ? 'Model Mix' : '模型偏好',
                  subtitle: isEn ? 'Top model share' : '主力模型占比',
                  headline_value: 'Claude Opus',
                  headline_unit: '54%',
                  badge: isEn ? 'Dual Core' : '双核主力',
                  summary_line: isEn ? '4 models · 54% primary' : '4 款模型 · 主力占 54%',
                  metrics: [
                    { id: 'top', label: isEn ? 'Primary' : '主力引擎', value: '54%', detail: 'Claude Opus' },
                    { id: 'deep', label: isEn ? 'Deep Effort' : '深度思考', value: '38%', detail: 'H/XH/MAX' },
                    { id: 'handoff', label: isEn ? 'Multi-Model' : '多模接力', value: '22%', detail: '14 sessions' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Opus Leads Architecture' : 'Claude Opus 承担 54% 主力吞吐', detail: isEn ? 'Deep thinking concentrates in long sessions.' : '深度思考档集中于长会话攻坚。' },
                  ],
                  narrative: [isEn ? 'Claude Opus leads deep coding.' : 'Claude Opus 为主力编码模型。'],
                  sparkline: [54, 31, 15],
                  has_data: true,
                  data: {
                    default_sub_mode: 0,
                    deep_thinking_share_pct: 38,
                    has_other_trend_series: true,
                    top_models: [
                      { model: 'claude-opus-4-6', display_name: 'Claude Opus 4.6', short_name: 'Opus 4.6', share_pct: 54, requests: 640, tokens: 69000000, usd: 221.5 },
                      { model: 'gemini-3-pro', display_name: 'Gemini 3 Pro', short_name: '3 Pro', share_pct: 31, requests: 480, tokens: 39000000, usd: 127.2 },
                      { model: 'gemini-3-flash', display_name: 'Gemini 3 Flash', short_name: '3 Flash', share_pct: 15, requests: 360, tokens: 20000000, usd: 61.5 },
                    ],
                    trend_models: ['claude-opus-4-6', 'gemini-3-pro'],
                    trend_model_labels: { 'claude-opus-4-6': 'Claude Opus 4.6', 'gemini-3-pro': 'Gemini 3 Pro' },
                    trend_buckets: [
                      { label: '2026-10', shares: { 'claude-opus-4-6': 44, 'gemini-3-pro': 41, __other__: 15 } },
                      { label: '2026-11', shares: { 'claude-opus-4-6': 52, 'gemini-3-pro': 33, __other__: 15 } },
                      { label: '2026-12', shares: { 'claude-opus-4-6': 58, 'gemini-3-pro': 29, __other__: 13 } },
                    ],
                    handoff_pairs: [
                      { from_model: 'claude-opus-4-6', from_display_name: 'Claude Opus', to_model: 'gemini-3-flash', to_display_name: 'Gemini 3 Flash', count: 12 },
                    ],
                  },
                },
                cache_hit: {
                  id: 'cache_hit',
                  title: isEn ? 'Cache Hit' : '缓存效率',
                  subtitle: isEn ? 'Prompt cache ratio' : '提示缓存命中率',
                  headline_value: '82.4%',
                  headline_unit: isEn ? 'Hit Rate' : '命中率',
                  summary_line: isEn ? 'Saved ~$184' : '约省 $184',
                  metrics: [
                    { id: 'warm', label: isEn ? 'Warm Hit' : '热命中率', value: '86.1%', detail: '≥75%' },
                    { id: 'reuse', label: isEn ? 'Write Reuse' : '读写回报', value: '6.8×', detail: 'Cache' },
                    { id: 'gt200k', label: '>200K', value: '12%', detail: 'Prompt' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Healthy Context Reuse' : '长上下文缓存稳定高于 75% 基线', detail: isEn ? '82.4% of prompt tokens served from cache.' : '82.4% 的提示 Token 直接命中缓存。' },
                  ],
                  narrative: [isEn ? 'Strong context reuse.' : '长上下文复用良好。'],
                  sparkline: [76, 80.5, 84.2, 82.4],
                  has_data: true,
                  data: {
                    overall_hit_rate_pct: 82.4,
                    cached_share_pct: 82.4,
                    write_share_pct: 9.2,
                    uncached_share_pct: 8.4,
                    buckets: [
                      { label: '2026-11', hit_rate_pct: 76, cached_tokens: 18000000 },
                      { label: '2026-12', hit_rate_pct: 82.4, cached_tokens: 24000000 },
                    ],
                    by_model: [
                      { display_name: 'Claude Opus', hit_rate_pct: 85.1, write_share_pct: 8.4, cached_tokens: 21000000, requests: 640 },
                      { display_name: 'Gemini 3 Pro', hit_rate_pct: 78.2, write_share_pct: 10.1, cached_tokens: 14000000, requests: 480 },
                    ],
                    prompt_size_buckets: [
                      { id: 'le_32k', requests: 420, share_pct: 28.4, tokens: 8000000 },
                      { id: '32k_100k', requests: 610, share_pct: 41.2, tokens: 38000000 },
                      { id: '100k_200k', requests: 290, share_pct: 19.6, tokens: 44000000 },
                      { id: 'gt_200k', requests: 160, share_pct: 10.8, tokens: 38000000 },
                    ],
                  },
                },
                coding_rhythm: {
                  id: 'coding_rhythm',
                  title: isEn ? 'Coding Rhythm' : '编码节律',
                  subtitle: isEn ? 'Peak hour' : '高频时段',
                  headline_value: '22:00',
                  headline_unit: isEn ? 'Peak' : '峰值',
                  badge: isEn ? 'Evening Flow' : '晚间心流',
                  summary_line: isEn ? '42 active days · 14d streak' : '活跃 42 天 · 最长连击 14 天',
                  metrics: [
                    { id: 'streak', label: isEn ? 'Streak' : '最长连击', value: isEn ? '14d' : '14 天', detail: '11-18 ~ 12-01' },
                    { id: 'split', label: isEn ? 'Weekday' : '工作日', value: '74%', detail: '26%' },
                    { id: 'night', label: isEn ? 'Late Night' : '深夜时刻', value: '01:40', detail: '11-24' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Golden Flow 21:00–23:59' : '黄金心流集中在 21:00–23:59', detail: isEn ? 'Weekday intensity dominates at 74%.' : '工作日占比 74%，最长连击 14 天。' },
                  ],
                  narrative: [isEn ? 'Evening focus window.' : '晚间集中编码。'],
                  sparkline: [2, 8, 16, 38, 20],
                  has_data: true,
                  data: {
                    peak_hour: 22,
                    weekday_share_pct: 74,
                    weekend_share_pct: 26,
                    hourly_requests: [0, 0, 0, 0, 0, 0, 0, 2, 5, 12, 18, 16, 10, 14, 20, 22, 19, 15, 12, 18, 28, 34, 42, 21],
                    heatmap_requests: [heatmapRow, heatmapRow, heatmapRow, heatmapRow, heatmapRow, heatmapRow, heatmapRow],
                    daily: [
                      { date: '2026-12-01', requests: 42, tokens: 3200000 },
                      { date: '2026-12-02', requests: 28, tokens: 2100000 },
                      { date: '2026-12-04', requests: 65, tokens: 5600000 },
                    ],
                  },
                },
                token_velocity: {
                  id: 'token_velocity',
                  title: isEn ? 'Token Velocity' : '生成速度',
                  subtitle: isEn ? 'Weighted output speed' : '加权输出速率',
                  headline_value: '148.6',
                  headline_unit: 'tok/s',
                  summary_line: isEn ? 'Median TTFT 1.42s · P90 3.10s' : '中位首字 1.42s · P90 3.10s',
                  metrics: [
                    { id: 'tps', label: isEn ? 'Avg Speed' : '加权速率', value: '148.6', detail: 'tok/s' },
                    { id: 'ttft', label: isEn ? 'Median TTFT' : '中位首字', value: '1.42s', detail: 'P90 3.10s' },
                    { id: 'stream', label: isEn ? 'Streaming' : '流式时长', value: '2.4h', detail: '90d' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Responsive Streaming' : '输出速率流畅，思考延迟税 +0.8s', detail: isEn ? 'Deep thinking adds 0.8s median TTFT.' : '深度思考档中位首字仅增加 0.8 秒。' },
                  ],
                  narrative: [isEn ? 'Smooth token streaming.' : '近期输出流畅。'],
                  sparkline: [128, 142, 156, 148.6],
                  has_data: true,
                  data: {
                    avg_tps: 148.6,
                    median_ttft_sec: 1.42,
                    p90_ttft_sec: 3.1,
                    buckets: [
                      { label: '2026-11', avg_tps: 132.4, median_ttft_sec: 1.55, p90_ttft_sec: 3.4 },
                      { label: '2026-12', avg_tps: 148.6, median_ttft_sec: 1.42, p90_ttft_sec: 3.1 },
                    ],
                    by_model: [
                      { display_name: 'Gemini 3 Flash', short_name: '3 Flash', avg_tps: 214.0, median_ttft_sec: 0.92, p90_ttft_sec: 1.8 },
                      { display_name: 'Claude Opus', short_name: 'Opus 4.6', avg_tps: 118.4, median_ttft_sec: 1.85, p90_ttft_sec: 3.6 },
                    ],
                    by_effort: [
                      { group: 'standard', requests: 920, avg_tps: 162.0, median_ttft_sec: 1.15, p90_ttft_sec: 2.3 },
                      { group: 'deep', requests: 560, avg_tps: 128.5, median_ttft_sec: 1.95, p90_ttft_sec: 4.1 },
                    ],
                  },
                },
                session_depth: {
                  id: 'session_depth',
                  title: isEn ? 'Session Depth' : '会话深度',
                  subtitle: isEn ? 'Steps per session' : '单会话推理步数',
                  headline_value: '18.4',
                  headline_unit: isEn ? 'steps' : '步/会话',
                  badge: 'SSH 26%',
                  summary_line: isEn ? 'Max 96 steps · P90 42 steps' : '最长 96 步 · P90 42 步',
                  metrics: [
                    { id: 'med', label: isEn ? 'Median' : '中位步数', value: isEn ? '14 steps' : '14 步', detail: 'P90 42' },
                    { id: 'max', label: isEn ? 'Deepest' : '最长战役', value: isEn ? '96 steps' : '96 步', detail: 'Claude Opus' },
                    { id: 'ssh', label: 'SSH', value: '26%', detail: 'dev-box' },
                  ],
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Deep Multi-Step Threads' : '偏好多步长线攻坚', detail: isEn ? '36% of sessions exceed 20 reasoning steps.' : '36% 会话超过 20 步推理。' },
                  ],
                  narrative: [isEn ? 'Deep engineering sessions.' : '偏向多轮深度开发。'],
                  sparkline: [18, 46, 28, 8],
                  has_data: true,
                  data: {
                    median_turns: 14,
                    p90_turns: 42,
                    distribution: [
                      { id: 'short', label: isEn ? 'Quick' : '短问', range_label: '1–5', sessions: 18, share_pct: 18 },
                      { id: 'medium', label: isEn ? 'Standard' : '常规', range_label: '6–20', sessions: 46, share_pct: 46 },
                      { id: 'long', label: isEn ? 'Deep' : '长线', range_label: '21–60', sessions: 28, share_pct: 28 },
                      { id: 'deep', label: isEn ? 'Marathon' : '深潜', range_label: '61+', sessions: 8, share_pct: 8 },
                    ],
                    by_model: [
                      { display_name: 'Claude Opus', sessions: 42, avg_turns: 24.5, median_turns: 19, p90_turns: 48, deep_share_pct: 45 },
                      { display_name: 'Gemini 3 Pro', sessions: 31, avg_turns: 13.2, median_turns: 10, p90_turns: 28, deep_share_pct: 22 },
                    ],
                    environment_share: { has_ssh: true, local_share_pct: 74, ssh_share_pct: 26 },
                  },
                },
                dev_profile: {
                  id: 'dev_profile',
                  title: isEn ? 'Dev Profile' : '开发画像',
                  subtitle: isEn ? 'Local signature' : '本机特征画像',
                  headline_value: isEn ? 'Night Architect' : '深夜架构师',
                  headline_unit: '',
                  badge: isEn ? '42 active days' : '42 活跃日',
                  summary_line: isEn ? 'Deep focus · High cache' : '深度长会话 · 高缓存',
                  insights: [
                    { id: 'key_takeaway', kind: 'highlight', title: isEn ? 'Orthogonal Balance' : '高复用与深夜深潜双核驱动', detail: isEn ? 'Driven by 82.4% cache reuse and deep evening sessions.' : '由 82.4% 高缓存复用与晚间深度攻坚共同塑造。' },
                  ],
                  narrative: [isEn ? 'Late-evening deep dives.' : '晚间攻坚并善用缓存。'],
                  sparkline: [82, 74, 91, 68],
                  has_data: true,
                  data: {
                    status: 'ready',
                    archetype_tagline: isEn ? 'Late-night deep architecture with disciplined context reuse.' : '擅长晚间深度攻坚与高复用长上下文协作。',
                    modifiers: [
                      { id: 'night_owl', label: isEn ? 'Night Owl' : '夜航选手', detail: '22:00' },
                      { id: 'high_cache', label: isEn ? 'Cache Master' : '缓存达人', detail: '82.4%' },
                    ],
                    traits: isEn ? ['Night Owl', 'Cache Master'] : ['夜航选手', '缓存达人'],
                    dimensions: [
                      { id: 'cache_reuse', label: isEn ? 'Cache Reuse' : '上下文复用', axis_short_label: isEn ? 'Cache' : '复用', score_pct: 84, value_label: '82.4%', detail: '≥75%' },
                      { id: 'deep_thinking', label: isEn ? 'Deep Thinking' : '深度思考', axis_short_label: isEn ? 'Thinking' : '思考', score_pct: 76, value_label: '38%', detail: 'H/XH/MAX' },
                      { id: 'session_depth', label: isEn ? 'Session Depth' : '长线攻坚', axis_short_label: isEn ? 'Depth' : '深潜', score_pct: 81, value_label: '18.4', detail: 'P90 42' },
                      { id: 'model_agility', label: isEn ? 'Model Agility' : '多模广度', axis_short_label: isEn ? 'Models' : '多模', score_pct: 68, value_label: '4', detail: 'Multi-model' },
                      { id: 'cadence_stability', label: isEn ? 'Cadence' : '节律稳定', axis_short_label: isEn ? 'Cadence' : '节律', score_pct: 74, value_label: '42d', detail: '14d streak' },
                    ],
                    highlights: [
                      { id: 'streak', label: isEn ? 'Longest Streak' : '最长连击', value: isEn ? '14 days' : '14 天', detail: '2026-11-18 ~ 12-01' },
                      { id: 'peak', label: isEn ? 'Peak Day' : '单日巅峰', value: '5.6M', detail: '2026-12-04' },
                      { id: 'deepest', label: isEn ? 'Deepest Dive' : '最长深潜', value: isEn ? '96 steps' : '96 步', detail: 'Claude Opus' },
                    ],
                  },
                },
              },
            },
          };
        }
        case 'annual_report': {
          const isEn = state.uiConfig?.appLanguage === 'en';
          return {
            ok: true,
            report: {
              has_data: true,
              available_years: [2026, 2025],
              slides: [
                { id: 'cover', eyebrow: '01 / 06', title: isEn ? 'Your 2026' : '你的 2026', headline_value: '128.0M', headline_unit: 'Tokens', caption: '2026-09-10 – ' + todayIso, bullets: [isEn ? '1,480 calls' : '1,480 次调用'], data: {} },
                { id: 'model_journey', eyebrow: '02 / 06', title: isEn ? 'Your Core Engine & Stack' : '最默契的主力与演进', headline_value: 'Claude Opus', headline_unit: '54%', caption: isEn ? 'Model share & evolution' : '本命引擎与时代演变', bullets: [], data: { top_models: [{ display_name: 'Claude Opus', share_pct: 54 }, { display_name: 'Gemini Pro', share_pct: 31 }], months: [{ month: '2026-10', display_name: 'Gemini Pro', share_pct: 52, month_tokens: 40_000_000, intensity_pct: 80 }, { month: '2026-11', display_name: 'Claude Opus', share_pct: 60, month_tokens: 50_000_000, intensity_pct: 100 }] } },
                { id: 'compute_alchemy', eyebrow: '03 / 06', title: isEn ? 'The Compound Power of Cache' : '上下文复用的复利奇迹', headline_value: '$410.25', headline_unit: '82.4%', caption: isEn ? 'Monthly spend & cache savings' : '月度算力与缓存节省', bullets: [], data: { monthly: [{ month: '2026-10', usd: 120, cache_saved_usd: 220 }, { month: '2026-11', usd: 180, cache_saved_usd: 340 }, { month: '2026-12', usd: 110.25, cache_saved_usd: 195 }] } },
                { id: 'rhythm_and_depth', eyebrow: '04 / 06', title: isEn ? 'When Flow Runs Deep' : '心流节律与最深一役', headline_value: '22:00', headline_unit: isEn ? '96 steps' : '96 步', caption: isEn ? 'Hourly activity & deep threads' : '24 小时生物钟与深潜战役', bullets: [], data: { hourly_requests: [0,0,0,0,0,0,0,2,5,12,18,16,10,14,20,22,19,15,12,18,28,34,42,21] } },
                { id: 'memorable_moments', eyebrow: '05 / 06', title: isEn ? 'Timestamps Worth Keeping' : '值得铭记的时间坐标', headline_value: '2026-10-18', headline_unit: '130.3M', caption: isEn ? 'Three real moments' : '三帧真实瞬间', bullets: [], data: {} },
                { id: 'dev_profile', eyebrow: '06 / 06', title: isEn ? 'Developer Passport' : '年度开发者档案', headline_value: isEn ? 'Midnight Architect' : '午夜星轨建筑师', headline_unit: '2026', caption: 'GravityBox', bullets: [], data: { traits: isEn ? ['Night Owl', 'Cache Master'] : ['夜航选手', '缓存达人'] } },
              ],
            },
          };
        }
        case 'insights_poster_svg': {
          const isLong = payload.kind === 'annual_long';
          const isLight = payload.theme === 'light';
          const isEn = (payload.locale || state.uiConfig?.appLanguage) === 'en';
          const h = isLong ? 2400 : 1440;
          const bgTop = isLight ? '#F7F4EC' : '#0B101D';
          const bgBottom = isLight ? '#EDE7D9' : '#070B14';
          const surface = isLight ? '#FFFFFF' : '#121A2C';
          const border = isLight ? 'rgba(18,24,38,0.10)' : 'rgba(148,184,255,0.16)';
          const accent = isLight ? '#2454A6' : '#7BA8FF';
          const gold = isLight ? '#9B4216' : '#FFBF7A';
          const mint = isLight ? '#0F766E' : '#6EE7C8';
          const fg = isLight ? '#141821' : '#F4F6FB';
          const muted = isLight ? '#5E6675' : '#8FA0BD';
          const subtitle = isEn ? '42 days together · 186 conversations' : '并肩 42 天 · 共 186 场对话';
          const leadLabel = isEn ? 'LEADING MODEL' : '主力模型';
          const cacheLabel = isEn ? 'CACHE EFFICIENCY' : '上下文缓存复用';
          const rhythmLabel = isEn ? 'PEAK FLOW' : '深夜心流峰值';
          const footerLabel = isEn ? 'GravityBox · 100% Local Annual Replay' : 'GravityBox · 本地零遥测年度回顾';
          const svg =
            '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="' + h + '" viewBox="0 0 1080 ' + h + '">' +
            '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="' + bgTop + '"/><stop offset="100%" stop-color="' + bgBottom + '"/></linearGradient>' +
            '<radialGradient id="orb" cx="50%" cy="42%" r="46%"><stop offset="0%" stop-color="' + accent + '" stop-opacity="0.34"/><stop offset="55%" stop-color="' + gold + '" stop-opacity="0.14"/><stop offset="100%" stop-color="' + accent + '" stop-opacity="0"/></radialGradient></defs>' +
            '<rect width="1080" height="' + h + '" fill="url(#bg)"/>' +
            '<circle cx="540" cy="470" r="320" fill="url(#orb)"/>' +
            '<ellipse cx="540" cy="470" rx="260" ry="96" transform="rotate(-18 540 470)" fill="none" stroke="' + accent + '" stroke-opacity="0.42" stroke-width="2.5"/>' +
            '<ellipse cx="540" cy="470" rx="192" ry="68" transform="rotate(14 540 470)" fill="none" stroke="' + gold + '" stroke-opacity="0.45" stroke-width="2"/>' +
            '<circle cx="540" cy="470" r="82" fill="' + surface + '" stroke="' + accent + '" stroke-opacity="0.55" stroke-width="3"/>' +
            '<circle cx="752" cy="398" r="10" fill="' + gold + '"/><circle cx="360" cy="526" r="8" fill="' + mint + '"/>' +
            '<text x="540" y="132" text-anchor="middle" fill="' + accent + '" font-family="Segoe UI,sans-serif" font-size="24" font-weight="700" letter-spacing="4">ANTIGRAVITY REPLAY &apos;26</text>' +
            '<text x="540" y="256" text-anchor="middle" fill="' + fg + '" font-family="Segoe UI,sans-serif" font-size="118" font-weight="800">2026</text>' +
            '<text x="540" y="678" text-anchor="middle" fill="' + fg + '" font-family="Segoe UI,sans-serif" font-size="78" font-weight="800">128.0M Tokens</text>' +
            '<text x="540" y="738" text-anchor="middle" fill="' + muted + '" font-family="Segoe UI,sans-serif" font-size="30" font-weight="500">' + subtitle + '</text>' +
            '<rect x="72" y="812" width="936" height="210" rx="28" fill="' + surface + '" stroke="' + border + '" stroke-width="2"/>' +
            '<text x="112" y="868" fill="' + muted + '" font-family="Segoe UI,sans-serif" font-size="24" font-weight="600">' + leadLabel + '</text>' +
            '<text x="112" y="942" fill="' + fg + '" font-family="Segoe UI,sans-serif" font-size="52" font-weight="800">Claude Opus 4.6</text>' +
            '<text x="968" y="942" text-anchor="end" fill="' + gold + '" font-family="Consolas,monospace" font-size="56" font-weight="800">54%</text>' +
            '<path d="M112 988 C260 976, 360 956, 510 968 C670 980, 780 946, 968 954" fill="none" stroke="' + accent + '" stroke-width="4" stroke-linecap="round"/>' +
            '<rect x="72" y="1050" width="452" height="240" rx="28" fill="' + surface + '" stroke="' + border + '" stroke-width="2"/>' +
            '<text x="112" y="1108" fill="' + muted + '" font-family="Segoe UI,sans-serif" font-size="24" font-weight="600">' + cacheLabel + '</text>' +
            '<text x="112" y="1192" fill="' + mint + '" font-family="Consolas,monospace" font-size="64" font-weight="800">82.4%</text>' +
            '<text x="112" y="1246" fill="' + muted + '" font-family="Segoe UI,sans-serif" font-size="26">$410.25 · Saved $184</text>' +
            '<rect x="556" y="1050" width="452" height="240" rx="28" fill="' + surface + '" stroke="' + border + '" stroke-width="2"/>' +
            '<text x="596" y="1108" fill="' + muted + '" font-family="Segoe UI,sans-serif" font-size="24" font-weight="600">' + rhythmLabel + '</text>' +
            '<text x="596" y="1192" fill="' + accent + '" font-family="Consolas,monospace" font-size="64" font-weight="800">22:00</text>' +
            '<text x="596" y="1246" fill="' + muted + '" font-family="Segoe UI,sans-serif" font-size="26">148.6 tok/s · 96 steps</text>' +
            '<text x="540" y="' + (h - 52) + '" text-anchor="middle" fill="' + muted + '" font-family="Segoe UI,sans-serif" font-size="22" font-weight="500">' + footerLabel + '</text></svg>';
          if (isLong) {
            return { ok: true, width: 1080, height: h, svg, suggestedFilename: 'GravityBox-Replay-2026-long.png' };
          }
          const pages = Array.from({ length: 6 }, () => ({ width: 1080, height: 1440, svg }));
          return { ok: true, width: 1080, height: 1440, svg, pages, suggestedFilename: 'GravityBox-Replay-2026.png' };
        }
        case 'maintenance_scan':
          return buildMaintenanceScan();
        case 'maintenance_preflight':
        case 'account_switch_preflight':
          return { ok: true, state: 'safe', running: false, appRunning: false, uiRunning: false, stableRunning: false, insidersRunning: false, detachedDaemonCount: 0, safe: true };
        case 'proxy_get':
          return { ok: true, proxy: { ...state.proxy }, ...state.proxy };
        case 'proxy_set': {
          const nextMode = payload.mode || 'off';
          const nextManual = payload.manualUrl || '';
          const nextEffective = nextMode === 'manual' ? (nextManual || null) : null;
          const isMismatch = nextEffective === 'http://127.0.0.1:10808';
          state.proxy = {
            mode: nextMode,
            manualUrl: nextManual,
            effectiveUrl: nextEffective,
            source: nextMode,
            runningState: nextMode === 'off' ? undefined : (isMismatch ? 'mismatch' : 'matched'),
            runningActualUrl: nextMode === 'off' ? null : (isMismatch ? 'http://127.0.0.1:7890' : nextEffective),
          };
          return { ok: true, proxy: { ...state.proxy }, ...state.proxy };
        }
        case 'dictionary_sync_status':
          return { ok: true, status: { ...state.dictionarySync } };
        case 'dictionary_sync_set':
          state.dictionarySync.autoSyncEnabled = Boolean(payload.enabled);
          return { ok: true, status: { ...state.dictionarySync } };
        case 'dictionary_sync_check':
          state.dictionarySync.lastCheckAt = Math.floor(Date.now() / 1000);
          state.dictionarySync.lastCheckSuccess = true;
          state.dictionarySync.lastSyncError = null;
          return {
            ok: true,
            synced: true,
            upToDateWithBuiltin: true,
            active: Boolean(state.dictionarySync.active),
            entryCount: state.dictionarySync.entryCount,
            builtinAntigravityVersion: state.dictionarySync.builtinAntigravityVersion,
            latestAntigravityVersion: state.dictionarySync.latestAntigravityVersion,
            status: { ...state.dictionarySync },
          };
        case 'dictionary_sync_clear':
          state.dictionarySync.active = false;
          return {
            ok: true,
            restored: true,
            entryCount: state.dictionarySync.entryCount,
            builtinAntigravityVersion: state.dictionarySync.builtinAntigravityVersion,
            status: { ...state.dictionarySync },
          };
        case 'api_pricing_get':
        case 'pricing_sync_check':
          return buildPricingPayload();
        case 'pricing_sync_set':
          state.pricingAutoSync = Boolean(payload.enabled);
          return { ok: true };
        case 'release_update_check':
          if (state.releaseUpdateReply) return state.releaseUpdateReply;
          return {
            ok: true,
            currentVersion: SEED.version,
            latestVersion: SEED.version,
            hasUpdate: false,
            releaseUrl: 'https://github.com/Enzoo404/gravitybox/releases/tag/v' + SEED.version,
            publishedAt: '2026-11-28T00:00:00Z',
          };
        case 'release_update_download_start':
          state.updateDownloadState = state.nextUpdateDownloadState || {
            phase: 'downloading',
            version: payload.version || '9.9.9',
            tagName: payload.tagName || 'v9.9.9',
            downloadedBytes: 12 * 1024 * 1024,
            totalBytes: 25 * 1024 * 1024,
            percent: 48,
            silent: Boolean(payload.silent),
            cached: false,
            error: null,
            errorCode: null,
          };
          return { ok: true, state: state.updateDownloadState };
        case 'release_update_download_status':
          return {
            ok: true,
            state: state.updateDownloadState || {
              phase: 'idle',
              version: null,
              tagName: null,
              downloadedBytes: 0,
              totalBytes: null,
              percent: null,
              silent: false,
              cached: false,
              error: null,
              errorCode: null,
            },
          };
        case 'release_update_download_cancel':
          state.updateDownloadState = {
            ...(state.updateDownloadState || {}),
            phase: 'cancelled',
            silent: false,
          };
          return { ok: true, state: state.updateDownloadState };
        case 'language_set':
          state.uiConfig.appLanguage = payload.language || 'system';
          return { ok: true };
        case 'hud_set':
          state.uiConfig.hudEnabled = Boolean(payload.enabled);
          return { ok: true };
        case 'privacy_mask_set':
          state.uiConfig.privacyMaskAccounts = Boolean(payload.enabled);
          return { ok: true, privacyMaskAccounts: Boolean(payload.enabled) };
        case 'task_list':
          return { ok: true, tasks: [] };
        case 'account_save_current':
        case 'account_export_backup':
        case 'account_switch':
        case 'account_switch_rollback':
        case 'account_rename':
        case 'account_delete':
        case 'account_reorder':
        case 'auto_switch_set':
        case 'pause':
        case 'resume':
        case 'translation_set':
          if (state.backendOverrides && Object.prototype.hasOwnProperty.call(state.backendOverrides, command)) {
            const override = state.backendOverrides[command];
            delete state.backendOverrides[command];
            return typeof override === 'function' ? override(payload) : override;
          }
          return { ok: true };
        case 'account_switch_preflight':
          if (state.backendOverrides && Object.prototype.hasOwnProperty.call(state.backendOverrides, command)) {
            const override = state.backendOverrides[command];
            delete state.backendOverrides[command];
            return typeof override === 'function' ? override(payload) : override;
          }
          return {
            ok: true,
            uiRunning: false,
            insidersRunning: false,
            detachedDaemonCount: 0,
            detachedDaemonKinds: [],
            detachedDaemonPids: [],
          };
        case 'quota_refresh_start':
        case 'quota_refresh_all':
        case 'quota_refresh':
        case 'remote_quota_refresh':
          if (state.failNextQuotaRefresh) {
            const msg = typeof state.failNextQuotaRefresh === 'string' ? state.failNextQuotaRefresh : 'Simulated quota refresh error';
            state.failNextQuotaRefresh = false;
            throw new Error(msg);
          }
          return { ok: true, refreshed: true };
        default:
          throw new Error('Unregistered mock backend command: ' + String(command));
      }
    };

    let nextCbId = 1;
    const callbacks = new Map();
    const listeners = new Map();

    window.__GB_SMOKE_STATE__ = state;
    window.__GB_SMOKE_EMIT__ = (eventName, payload) => {
      const map = listeners.get(eventName);
      if (!map) return 0;
      let fired = 0;
      for (const [, handlerId] of map.entries()) {
        const entry = callbacks.get(handlerId);
        if (entry && typeof entry.callback === 'function') {
          entry.callback({ event: eventName, id: handlerId, payload });
          fired += 1;
        }
      }
      return fired;
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener(event, eventId) {
        const map = listeners.get(event);
        if (map) map.delete(eventId);
      },
    };
    window.__TAURI_INTERNALS__ = {
      transformCallback(callback, once = false) {
        const id = nextCbId++;
        callbacks.set(id, { callback, once });
        return id;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      convertFileSrc(filePath, protocol = 'asset') {
        return protocol + '://localhost/' + encodeURIComponent(String(filePath || ''));
      },
      async invoke(cmd, args = {}) {
        state.tauriCalls.push(cmd);
        switch (cmd) {
          case 'plugin:event|listen': {
            const id = nextCbId++;
            if (!listeners.has(args.event)) listeners.set(args.event, new Map());
            listeners.get(args.event).set(id, args.handler);
            return id;
          }
          case 'plugin:event|unlisten':
            return null;
          case 'backend_request':
            return handleBackendRequest(args.payload);
          case 'load_ui_config':
            return { ...state.uiConfig };
          case 'save_ui_config':
            state.uiConfig = { ...state.uiConfig, ...(args.config || {}) };
            return { ...state.uiConfig };
          case 'broadcast_privacy_mask':
            return null;
          case 'get_app_info':
            return {
              version: SEED.version,
              stateDir: 'C:\\\\Users\\\\demo\\\\AppData\\\\Roaming\\\\GravityBox',
              pipeName: '\\\\\\\\.\\\\pipe\\\\gravitybox-0123456789abcdef-fedcba9876543210',
              osLabel: 'Windows 11 x86_64 (Smoke Mock)',
              installMode: state.installMode || 'nsis',
              installDir: (state.installMode || 'nsis') === 'nsis'
                ? 'C:\\\\Users\\\\demo\\\\AppData\\\\Local\\\\Programs\\\\GravityBox'
                : null,
              antigravity: {
                installDir: 'C:\\\\Users\\\\demo\\\\AppData\\\\Local\\\\Programs\\\\Antigravity',
                exePath: 'C:\\\\Users\\\\demo\\\\AppData\\\\Local\\\\Programs\\\\Antigravity\\\\Antigravity.exe',
                installed: true,
                version: '2.42.0',
                running: true,
                debugPortReady: true,
              },
            };
          case 'consume_post_update_notice':
            return state.postUpdateNotice || null;
          case 'install_windows_update':
            state.installedUpdateVersions = state.installedUpdateVersions || [];
            state.installedUpdateVersions.push(args?.version || '');
            if (state.holdInstallPending) {
              return await new Promise((resolve, reject) => {
                state.releasePendingInstall = resolve;
                state.rejectPendingInstall = reject;
              });
            }
            return null;
          case 'get_autostart':
            return state.autostart;
          case 'set_autostart':
            state.autostart = Boolean(args.enabled);
            return null;
          case 'get_antigravity_running':
            return true;
          case 'set_window_dark_mode':
            state.darkMode = Boolean(args.isDark);
            return null;
          case 'sync_tray_language':
            state.trayEnglish = Boolean(args.isEnglish);
            return null;
          case 'set_tray_autohide_suppressed':
          case 'show_main_window':
          case 'hide_tray_window_cmd':
          case 'open_external_url':
          case 'open_folder':
          case 'reveal_in_explorer':
          case 'open_recycle_bin':
          case 'restart_backend':
          case 'launch_antigravity_cmd':
          case 'save_json_file':
          case 'save_csv_file':
          case 'save_binary_file':
          case 'png_batch_write':
          case 'png_batch_abort':
          case 'quit_app':
            return null;
          case 'png_batch_open':
            return 'mock-png-batch-1';
          case 'png_batch_commit':
            return 'GravityBox-Replay-2026';
          case 'plugin:dialog|open':
            return state.nextOpenFolderPath || null;
          case 'plugin:dialog|save':
            return state.nextSaveDialogPath || null;
          case 'safe_relaunch_antigravity_cmd':
            return { ok: true, debugPortReady: true, needsBackgroundExitConfirmation: false, reason: 'ready', message: 'Ready' };
          case 'quit_antigravity_and_wait_cmd':
            return { closed: true, reason: 'clean_exit' };
          default:
            return null;
        }
      },
    };
  })();`;
}
