import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const appRoot = join(scriptDir, '..');
const repoRoot = join(appRoot, '../..');

async function loadTsModule(absPath, rewrite = (code) => code) {
  const source = await readFile(absPath, 'utf8');
  const js = ts.transpileModule(source, {
    fileName: absPath,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      ...(absPath.endsWith('.tsx') ? { jsx: ts.JsxEmit.React } : {}),
    },
  }).outputText;
  const rewritten = rewrite(js);
  return import(`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`);
}

test('U1: UsageLogModal cancels pending search debounce on immediate actions and inside fetchRows', async () => {
  const src = await readFile(join(appRoot, 'src/sheets/UsageLogModal.tsx'), 'utf8');
  assert.match(src, /const cancelPendingDebounce = useCallback\(/);
  assert.match(src, /debounceRef\.current = window\.setTimeout\(\(\) => \{\s*debounceRef\.current = null;/);
  assert.match(
    src,
    /const fetchRows = useCallback\([\s\S]*?\) => \{\s*cancelPendingDebounce\(\);\s*const seq = \+\+reqSeqRef\.current;/,
  );
  for (const handlerName of [
    'handleClearDrilldown',
    'handleViewModeChange',
    'handleSortByChange',
    'handleSelectConversation',
    'handleQueryChange',
    'handlePeriodChange',
    'handleReturnToCustomRange',
    'handleEnvironmentChange',
    'handleAccountChange',
    'handleClearSearchOnly',
    'handleClearAllFilters',
    'handleJumpPage',
  ]) {
    const idx = src.indexOf(`const ${handlerName} =`);
    assert.ok(idx >= 0, `expected ${handlerName} in UsageLogModal.tsx`);
    const slice = src.slice(idx, idx + 420);
    assert.match(slice, /cancelPendingDebounce\(\)/, `${handlerName} must cancel pending debounce`);
  }
});

test('U2: resolveProxyStatusView isolates manual draft from stale system proxy state', async () => {
  const proxyUrlSource = await readFile(join(appRoot, 'src/lib/proxy-url.ts'), 'utf8');
  const proxyUrlJs = ts.transpileModule(proxyUrlSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const proxyUrlDataUrl = `data:text/javascript;base64,${Buffer.from(proxyUrlJs, 'utf8').toString('base64')}`;

  const { redactProxyUrl } = await import(proxyUrlDataUrl);
  const { resolveProxyStatusView } = await loadTsModule(join(appRoot, 'src/pages/settings/proxy-helpers.ts'), (code) =>
    code.replace(/from ['"]\.\.\/\.\.\/lib\/proxy-url['"]/g, `from '${proxyUrlDataUrl}'`),
  );

  const t = (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key);

  // Switching from active/mismatching system proxy to empty manual draft must not leak system status or relaunch CTA
  const manualDraftFromSystem = resolveProxyStatusView({
    proxyError: '',
    proxyModeDraft: 'manual',
    proxyInfo: {
      mode: 'system',
      source: 'system',
      effectiveUrl: 'http://127.0.0.1:7890',
      runningState: 'mismatch',
      runningActualUrl: 'http://127.0.0.1:8080',
    },
    proxyManualInput: '',
    proxyDirtyRelaunch: true,
    antigravityRunning: true,
    maskText: (raw) => String(raw ?? ''),
    redactUrl: redactProxyUrl,
    t,
  });
  assert.deepEqual(manualDraftFromSystem, {
    text: 'settings.proxy.status.manual_prompt',
    tone: 'muted',
    showRelaunch: false,
  });

  // Switching from unsupported system PAC state to manual draft must also show manual_prompt instead of PAC warning
  const manualDraftFromPac = resolveProxyStatusView({
    proxyError: '',
    proxyModeDraft: 'manual',
    proxyInfo: {
      mode: 'system',
      source: 'system_pac_unsupported',
    },
    proxyManualInput: 'http://127.0.0.1:9000',
    proxyDirtyRelaunch: false,
    antigravityRunning: true,
    maskText: (raw) => String(raw ?? ''),
    redactUrl: redactProxyUrl,
    t,
  });
  assert.deepEqual(manualDraftFromPac, {
    text: 'settings.proxy.status.manual_prompt',
    tone: 'muted',
    showRelaunch: false,
  });

  // Validation errors still surface while in manual draft mode
  const manualDraftError = resolveProxyStatusView({
    proxyError: 'Invalid manual proxy',
    proxyModeDraft: 'manual',
    proxyInfo: { mode: 'system', source: 'system', effectiveUrl: 'http://127.0.0.1:7890' },
    proxyManualInput: 'bad://url',
    proxyDirtyRelaunch: false,
    antigravityRunning: true,
    maskText: (raw) => `masked:${raw}`,
    redactUrl: redactProxyUrl,
    t,
  });
  assert.deepEqual(manualDraftError, {
    text: 'masked:Invalid manual proxy',
    tone: 'warning',
    showRelaunch: false,
  });

  // Saved manual mode reports active matched state normally
  const savedManualMatched = resolveProxyStatusView({
    proxyError: '',
    proxyModeDraft: 'manual',
    proxyInfo: {
      mode: 'manual',
      source: 'manual',
      effectiveUrl: 'http://127.0.0.1:7890',
      runningState: 'matched',
      runningActualUrl: 'http://127.0.0.1:7890',
    },
    proxyManualInput: 'http://127.0.0.1:7890',
    proxyDirtyRelaunch: false,
    antigravityRunning: true,
    maskText: (raw) => String(raw ?? ''),
    redactUrl: redactProxyUrl,
    t,
  });
  assert.equal(savedManualMatched.tone, 'active');
  assert.equal(savedManualMatched.showRelaunch, false);
  assert.match(savedManualMatched.text, /^settings\.proxy\.status\.matched:/);
});

test('U3: reconcileRuntimeCacheToggle restores auto-disabled runtime toggle after undo while respecting manual disable', async () => {
  const { applyManualRuntimeCacheToggle, reconcileRuntimeCacheToggle, resetRuntimeCacheToggle } = await loadTsModule(
    join(appRoot, 'src/sheets/maintenance/runtime-toggle.ts'),
  );

  // 1. Clean drains runtime bytes to 0 -> auto-disabled; undo restores bytes > 0 -> auto re-enabled
  let state = resetRuntimeCacheToggle();
  assert.deepEqual(state, { enabled: true, autoDisabled: false });

  state = reconcileRuntimeCacheToggle(state, 0);
  assert.deepEqual(state, { enabled: false, autoDisabled: true });

  state = reconcileRuntimeCacheToggle(state, 2048);
  assert.deepEqual(state, { enabled: true, autoDisabled: false });

  // 2. Manual disable must NOT be re-enabled by subsequent scans (even after passing through 0 bytes)
  state = applyManualRuntimeCacheToggle(false);
  assert.deepEqual(state, { enabled: false, autoDisabled: false });

  state = reconcileRuntimeCacheToggle(state, 0);
  assert.deepEqual(state, { enabled: false, autoDisabled: false });

  state = reconcileRuntimeCacheToggle(state, 4096);
  assert.deepEqual(state, { enabled: false, autoDisabled: false });

  // 3. Re-enabling manually then draining to 0 sets autoDisabled again
  state = applyManualRuntimeCacheToggle(true);
  state = reconcileRuntimeCacheToggle(state, 0);
  assert.deepEqual(state, { enabled: false, autoDisabled: true });

  // 4. Closing modal resets both flags
  state = resetRuntimeCacheToggle();
  assert.deepEqual(state, { enabled: true, autoDisabled: false });
});

test('C6: normalizeEffortModelRows preserves distinct avgOutputTps and medianOutputTps', async () => {
  const catalogJson = await readFile(join(repoRoot, 'assets/model-catalog.json'), 'utf8');
  const catalogDataUrl = `data:text/javascript;base64,${Buffer.from(`export default ${catalogJson};`, 'utf8').toString('base64')}`;
  const i18nStubUrl = `data:text/javascript;base64,${Buffer.from(
    'export function translate(_locale, key) { return key; }\n',
    'utf8',
  ).toString('base64')}`;

  const { normalizeEffortModelRows } = await loadTsModule(join(appRoot, 'src/lib/format-models.ts'), (code) =>
    code
      .replace(/from ['"]@root-assets\/model-catalog\.json['"]/g, `from '${catalogDataUrl}'`)
      .replace(/from ['"]\.\/i18n['"]/g, `from '${i18nStubUrl}'`),
  );

  const rows = normalizeEffortModelRows([
    {
      model: 'gemini-4-neon',
      modelId: 'gemini-4-neon',
      thinkingEffort: 'high',
      totalTokens: 5000,
      avgOutputTps: 68.4,
      medianOutputTps: 49.2,
    },
    {
      model: 'claude-sonnet-4-6',
      model_id: 'claude-sonnet-4-6',
      thinking_effort: 'medium',
      total_tokens: 4000,
      avg_output_tps: 55.1,
      median_output_tps: 41.3,
    },
    {
      model: 'gpt-5',
      modelId: 'gpt-5',
      totalTokens: 3000,
      avgOutputTps: 52.0,
    },
    {
      model: 'gemini-4-carbon',
      modelId: 'gemini-4-carbon',
      totalTokens: 2000,
      medianOutputTps: 37.5,
    },
    {
      model: 'gemini-3-flash',
      modelId: 'gemini-3-flash',
      totalTokens: 1000,
      avgOutputTps: 44.0,
      medianOutputTps: 0,
    },
  ]);

  assert.equal(rows[0].avgOutputTps, 68.4);
  assert.equal(rows[0].medianOutputTps, 49.2);

  assert.equal(rows[1].avgOutputTps, 55.1);
  assert.equal(rows[1].medianOutputTps, 41.3);

  assert.equal(rows[2].avgOutputTps, 52.0);
  assert.equal(rows[2].medianOutputTps, 52.0);

  assert.equal(rows[3].avgOutputTps, 37.5);
  assert.equal(rows[3].medianOutputTps, 37.5);

  assert.equal(rows[4].avgOutputTps, 44.0);
  assert.equal(rows[4].medianOutputTps, 44.0);
});

test('W1 & W5: formatQuotaWarningSummary strips prefixes, filters Argon/Carbon, deduplicates, and TrayQuotaTab surfaces local alerts', async () => {
  const i18nStubUrl = `data:text/javascript;base64,${Buffer.from(
    `export function translate(locale, key, params = {}) {
      if (key === 'quota.warning.more_suffix') return locale === 'en' ? '; +' + params.count + ' more' : '；另有 ' + params.count + ' 项';
      if (key === 'quota.warning.partial_refresh') return locale === 'en' ? 'Partial refresh' : '本轮配额刷新部分完成';
      return key;
    }\n`,
    'utf8',
  ).toString('base64')}`;
  const formatStubUrl = `data:text/javascript;base64,${Buffer.from(
    'export function inferredBrands() { return ["gemini"]; }\nexport function localizeCountdown(s) { return s; }\nexport function modelDisplayName(s) { return s; }\n',
    'utf8',
  ).toString('base64')}`;

  const contractSrc = await readFile(join(appRoot, 'src/lib/quota-contract.ts'), 'utf8');
  const contractJs = ts
    .transpileModule(contractSrc, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
    .outputText.replace(/from ['"]\.\/i18n['"]/g, `from '${i18nStubUrl}'`)
    .replace(/from ['"]\.\/format['"]/g, `from '${formatStubUrl}'`);
  const contractUrl = `data:text/javascript;base64,${Buffer.from(contractJs, 'utf8').toString('base64')}`;

  const quotaMod = await loadTsModule(join(appRoot, 'src/lib/quota.ts'), (code) =>
    code
      .replace(/from ['"]\.\/i18n['"]/g, `from '${i18nStubUrl}'`)
      .replace(/from ['"]\.\/format['"]/g, `from '${formatStubUrl}'`)
      .replace(/from ['"]\.\/quota-contract['"]/g, `from '${contractUrl}'`),
  );

  const { formatQuotaWarningSummary } = quotaMod;
  const summaryEn = formatQuotaWarningSummary(
    {
      hasContract: true,
      displayGroups: [],
      coreGroups: [],
      standaloneGroups: [],
      quotaWarnings: [
        'ARGON_DISABLED: Argon unavailable',
        'CARBON_UNSUPPORTED: Carbon note',
        'FALLBACK_ENDPOINT: Using backup endpoint for alice@example.invalid',
        'FALLBACK_ENDPOINT: Using backup endpoint for alice@example.invalid',
        'MISSING_WINDOW:gemini:5h: 5h window missing',
        'EXTRA_CODE: Third warning detail',
      ],
      refreshComplete: false,
      refreshMessage: '',
      standbyMode: null,
      argonMessage: 'Argon unavailable',
      carbonMessage: 'Carbon note',
    },
    'en',
    ['Using backup endpoint for alice@example.invalid'],
  );
  assert.equal(summaryEn, '5h window missing; Third warning detail');

  const overflowZh = formatQuotaWarningSummary(
    {
      hasContract: true,
      displayGroups: [],
      coreGroups: [],
      standaloneGroups: [],
      quotaWarnings: ['CODE_A: 第一条', 'CODE_B: 第二条', 'CODE_C: 第三条'],
      refreshComplete: true,
      refreshMessage: '',
      standbyMode: null,
    },
    'zh-Hans',
  );
  assert.equal(overflowZh, '第一条；第二条；另有 1 项');

  const partialFallback = formatQuotaWarningSummary(
    {
      hasContract: true,
      displayGroups: [],
      coreGroups: [],
      standaloneGroups: [],
      quotaWarnings: [],
      refreshComplete: false,
      refreshMessage: '',
      standbyMode: null,
    },
    'en',
  );
  assert.equal(partialFallback, 'Partial refresh');

  const quotaUrl = `data:text/javascript;base64,${Buffer.from(
    ts
      .transpileModule(await readFile(join(appRoot, 'src/lib/quota.ts'), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      })
      .outputText.replace(/from ['"]\.\/i18n['"]/g, `from '${i18nStubUrl}'`)
      .replace(/from ['"]\.\/format['"]/g, `from '${formatStubUrl}'`)
      .replace(/from ['"]\.\/quota-contract['"]/g, `from '${contractUrl}'`),
    'utf8',
  ).toString('base64')}`;
  const sshStubUrl = `data:text/javascript;base64,${Buffer.from('export function toEpochMs(v) { return Number(v) || 0; }\n', 'utf8').toString('base64')}`;
  const trayHelpers = await loadTsModule(join(appRoot, 'src/windows/tray/tray-helpers.ts'), (code) =>
    code
      .replace(/from ['"]\.\.\/\.\.\/lib\/quota['"]/g, `from '${quotaUrl}'`)
      .replace(/from ['"]\.\.\/\.\.\/lib\/ssh['"]/g, `from '${sshStubUrl}'`),
  );

  const localAlerts = trayHelpers.collectTrayQuotaAlerts({
    selectedQuotaSshHost: null,
    effectiveActiveAccount: {
      credentialReadiness: { state: 'needs_authorization' },
      quota_refresh_error: 'timeout for alice@example.invalid',
      stale_groups: [{ name: 'Gemini' }, { name: 'Claude' }],
    },
    dashboard: null,
    quotaContract: {
      hasContract: true,
      displayGroups: [],
      coreGroups: [],
      standaloneGroups: [],
      quotaWarnings: ['CARRIED_GROUPS:2: duplicate carried', 'FALLBACK_ENDPOINT: Using backup endpoint'],
      refreshComplete: true,
      refreshMessage: '',
      standbyMode: null,
    },
    locale: 'en',
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    maskText: (raw) => String(raw ?? '').replace('alice@example.invalid', 'al•••@example.invalid'),
  });
  assert.deepEqual(
    localAlerts.map((a) => a.key),
    ['reauth', 'local-error', 'stale-groups', 'local-warnings'],
  );
  assert.equal(localAlerts[1].text, 'timeout for al•••@example.invalid');
  assert.equal(localAlerts[3].text, 'Using backup endpoint');

  // W2: Cold-start tray environment pruning must be blocked until backend delivers authoritative environments
  assert.equal(
    trayHelpers.hasAuthoritativeTrayEnvironments({ reachable: false, status: { mode: 'starting' }, dashboard: null }),
    false,
  );
  assert.equal(
    trayHelpers.shouldResetTrayUsageEnvironment({
      environmentId: 'ssh:box.example.test',
      normalizedSshHostIds: [],
      hasAuthoritativeEnvironments: false,
    }),
    false,
  );
  assert.equal(
    trayHelpers.hasAuthoritativeTrayEnvironments({
      reachable: true,
      status: { mode: 'ready', environments: [] },
      dashboard: null,
    }),
    true,
  );
  assert.equal(
    trayHelpers.shouldResetTrayUsageEnvironment({
      environmentId: 'ssh:box.example.test',
      normalizedSshHostIds: [],
      hasAuthoritativeEnvironments: true,
    }),
    true,
  );
  assert.equal(
    trayHelpers.shouldResetTrayUsageEnvironment({
      environmentId: 'local',
      normalizedSshHostIds: ['ssh:box.example.test'],
      hasAuthoritativeEnvironments: true,
    }),
    false,
  );
});

test('W3: reduceDownloadStatusSnapshot unsticks active Windows updater on backend idle reset while guarding startup race', async () => {
  const { reduceCancelledDownloadState, reduceDownloadStatusSnapshot } = await loadTsModule(
    join(appRoot, 'src/context/release-updater-reducer.ts'),
  );

  const downloadingForeground = {
    status: 'downloading',
    latestVersion: '1.4.6',
    tagName: 'v1.4.6',
    downloadedBytes: 512,
    totalBytes: 2048,
    downloadProgressPercent: 25,
    downloadSilent: false,
  };
  const idleSnap = { phase: 'idle', downloadedBytes: 0, totalBytes: null, percent: null };

  // During startup IPC in flight, transient idle snapshot must be ignored
  const raceIgnored = reduceDownloadStatusSnapshot(downloadingForeground, idleSnap, {
    demotedVersion: null,
    startInFlight: true,
    fallbackError: 'download reset',
  });
  assert.equal(raceIgnored.next.status, 'downloading');

  // After backend sidecar restarts to idle while foreground download/verifying active -> transition to failed with retryable state
  const fgReset = reduceDownloadStatusSnapshot(downloadingForeground, idleSnap, {
    demotedVersion: null,
    startInFlight: false,
    fallbackError: 'download reset',
  });
  assert.equal(fgReset.next.status, 'failed');
  assert.equal(fgReset.next.errorCode, 'backend_reset');
  assert.equal(fgReset.next.error, 'download reset');
  assert.equal(fgReset.nextReadyExpectedSha, null);

  // Silent/demoted background download hitting backend idle resets quietly back to available
  const bgReset = reduceDownloadStatusSnapshot(
    { ...downloadingForeground, status: 'verifying', downloadSilent: true },
    idleSnap,
    { demotedVersion: '1.4.6', startInFlight: false, fallbackError: 'download reset' },
  );
  assert.equal(bgReset.next.status, 'available');
  assert.equal(bgReset.nextDemotedVersion, null);

  // Unified cancel cleanup always resets to available/idle
  const cancelled = reduceCancelledDownloadState(downloadingForeground);
  assert.equal(cancelled.status, 'available');
  assert.equal(cancelled.downloadedBytes, 0);
  assert.equal(cancelled.downloadProgressPercent, null);
});

test('W4, W6, W7 & W8: pricing header error priority, language switch rollback guard, maintenance scan gating, and annual report committed deck helpers', async () => {
  // W4: PricingSyncModal header switches to warning when loadError is present despite cached synced payload
  const { resolvePricingModalHeaderState } = await loadTsModule(join(appRoot, 'src/sheets/pricing-modal-helpers.ts'));
  const recheckFailed = resolvePricingModalHeaderState({
    payload: { synced: true, error: 'stale warning', status: { lastSyncSuccess: true } },
    checking: false,
    loadError: 'network timeout',
  });
  assert.equal(recheckFailed.effectiveSynced, false);
  assert.equal(recheckFailed.activeError, 'network timeout');

  const healthySynced = resolvePricingModalHeaderState({
    payload: { synced: true, status: { lastSyncSuccess: true } },
    checking: false,
    loadError: null,
  });
  assert.equal(healthySynced.effectiveSynced, true);
  assert.equal(healthySynced.activeError, '');

  // W6: Language switch guard drops stale out-of-order replies and restores pre-batch baseline on latest failure
  const langGuard = await loadTsModule(join(appRoot, 'src/context/language-switch-guard.ts'));
  let g = langGuard.createLanguageSwitchGuardState();
  const r1 = langGuard.beginLanguageSwitch(g, 'zh-Hans');
  g = r1.next;
  const r2 = langGuard.beginLanguageSwitch(g, 'en');
  g = r2.next;
  // Stale first reply failing must be ignored without clearing baseline
  const s1Fail = langGuard.settleLanguageSwitchFailure(g, r1.seq);
  assert.equal(s1Fail.stale, true);
  g = s1Fail.next;
  // Latest reply failing must restore initial pre-batch baseline ('zh-Hans'), not intermediate 'en'
  const s2Fail = langGuard.settleLanguageSwitchFailure(g, r2.seq);
  assert.equal(s2Fail.stale, false);
  assert.equal(s2Fail.rollbackTo, 'zh-Hans');
  g = s2Fail.next;
  assert.equal(g.rollbackLanguage, null);

  // W7: MaintenanceModal hero & Clean Now gate
  const scanState = await loadTsModule(join(appRoot, 'src/sheets/maintenance/scan-state.ts'));
  const t = (k) => k;
  const offlineHero = scanState.resolveMaintenanceHeroView({
    reachable: false,
    scan: null,
    scanError: null,
    selectedBytes: 0,
    formatBytes: (n) => `${n}B`,
    maskText: (s) => String(s ?? ''),
    t,
  });
  assert.equal(offlineHero.primaryText, '—');
  assert.equal(offlineHero.subtitleText, 'maintenance.hero.waiting_service');

  const failedHero = scanState.resolveMaintenanceHeroView({
    reachable: true,
    scan: null,
    scanError: 'scan failed for alice@example.invalid',
    selectedBytes: 0,
    formatBytes: (n) => `${n}B`,
    maskText: (s) => `masked:${s}`,
    t,
  });
  assert.equal(failedHero.primaryText, 'maintenance.hero.scan_failed');
  assert.equal(failedHero.subtitleText, 'masked:scan failed for alice@example.invalid');
  assert.equal(failedHero.subtitleTone, 'warning');

  assert.equal(
    scanState.canRunMaintenanceClean({
      busy: false,
      reachable: true,
      scan: { retentionDays: 7 },
      scanError: null,
      retentionDays: 0,
      selectedBytes: 1024,
      selectedScopesCount: 1,
    }),
    false,
    'mismatched retentionDays must block Clean Now',
  );
  assert.equal(
    scanState.canRunMaintenanceClean({
      busy: false,
      reachable: true,
      scan: { retentionDays: 7 },
      scanError: 'scan failed',
      retentionDays: 7,
      selectedBytes: 1024,
      selectedScopesCount: 1,
    }),
    false,
    'active scanError must block Clean Now',
  );

  // W8: AnnualReport committed deck helpers & rollback fetch skip
  const reactStubUrl = `data:text/javascript;base64,${Buffer.from('export function useEffect() {}\nexport function useRef(v) { return { current: v }; }\n', 'utf8').toString('base64')}`;
  const posterHelpers = await loadTsModule(join(appRoot, 'src/sheets/annual-report/poster-helpers.tsx'), (code) =>
    code.replace(/from ['"]react['"]/g, `from '${reactStubUrl}'`),
  );
  const fullDeck = [
    { width: 1080, height: 1440, svg: '<svg>1</svg>' },
    { width: 1080, height: 2400, svg: '<svg>2</svg>' },
  ];
  assert.equal(posterHelpers.canCommitAnnualDeck(fullDeck, 2), true);
  assert.equal(
    posterHelpers.canCommitAnnualDeck([{ width: 1080, height: 1440, svg: '<svg>1</svg>' }, { width: 1080, height: 1440, svg: '' }], 2),
    false,
  );
  const committed = {
    selectedYear: '2026',
    posterLocale: 'zh-Hans',
    posterTheme: 'dark',
    appliedNickname: '',
    slideIdx: 1,
    scopeBaseSignature: '2026|all|all',
    report: { has_data: true, slides: [{ id: 'cover' }] },
    reportReadyKey: '2026|all|all|zh-Hans',
    previewPages: fullDeck,
    previewReadyKey: '2026|all|all|zh-Hans|3:4|dark||snap-1',
  };
  assert.equal(posterHelpers.hasCommittedAnnualDeck(committed), true);
  assert.equal(
    posterHelpers.shouldSkipAnnualPreviewFetch({
      committed,
      previewReadyKey: committed.previewReadyKey,
      expectedPreviewKey: committed.previewReadyKey,
      previewFailed: false,
    }),
    true,
  );

  // CH-4: Stage-2 partial preview failure must roll back when committed deck exists,
  // or preserve fixed expected slots on first open without marking ready
  const partialSlideOnly = posterHelpers.resolveAnnualStage2Deck({
    pagesReply: { ok: true, pages: [{ width: 1080, height: 1440, svg: '<svg>slide1</svg>' }] },
    longReply: { ok: false, error: 'long render failed' },
    totalExpected: 2,
    targetIdx: 0,
    firstFrameSvg: '<svg>slide1</svg>',
    hasCommittedDeck: true,
    fallbackError: 'render err',
  });
  assert.equal(partialSlideOnly.kind, 'rollback');
  assert.equal(partialSlideOnly.error, 'long render failed');

  const partialFirstOpen = posterHelpers.resolveAnnualStage2Deck({
    pagesReply: { ok: true, pages: [{ width: 1080, height: 1440, svg: '<svg>slide1</svg>' }] },
    longReply: { ok: true, svg: '   ' },
    totalExpected: 3,
    targetIdx: 0,
    firstFrameSvg: '<svg>slide1</svg>',
    hasCommittedDeck: false,
    fallbackError: 'render err',
  });
  assert.equal(partialFirstOpen.kind, 'partial_first_open');
  assert.equal(partialFirstOpen.pages.length, 3);
  assert.equal(partialFirstOpen.pages[0].svg, '<svg>slide1</svg>');
  assert.equal(partialFirstOpen.pages[1].svg, '');
  assert.equal(partialFirstOpen.pages[2].svg, '');
  assert.equal(partialFirstOpen.error, 'render err');

  const emptyFirstOpen = posterHelpers.resolveAnnualStage2Deck({
    pagesReply: { ok: false, error: 'pages err' },
    longReply: { ok: false, error: 'long err' },
    totalExpected: 2,
    targetIdx: 0,
    firstFrameSvg: '',
    hasCommittedDeck: false,
    fallbackError: 'render err',
  });
  assert.equal(emptyFirstOpen.kind, 'failed_empty');
  assert.equal(emptyFirstOpen.error, 'pages err');

  const fullStage2 = posterHelpers.resolveAnnualStage2Deck({
    pagesReply: { ok: true, pages: [{ width: 1080, height: 1440, svg: '<svg>slide1</svg>' }] },
    longReply: { ok: true, width: 1080, height: 2400, svg: '<svg>long</svg>' },
    totalExpected: 2,
    targetIdx: 0,
    firstFrameSvg: '<svg>slide1</svg>',
    hasCommittedDeck: true,
    fallbackError: 'render err',
  });
  assert.equal(fullStage2.kind, 'commit');
  assert.equal(fullStage2.pages.length, 2);

  // W9 (UX-9): HUD toggle sequence guard preserves initial baseline & handles out-of-order failure
  const hudGuard = await loadTsModule(join(appRoot, 'src/context/hud-toggle-guard.ts'));
  let hState = hudGuard.createHudToggleGuardState();
  const h1 = hudGuard.beginHudToggle(hState, true);
  hState = h1.next;
  assert.equal(hState.rollbackHudEnabled, true);
  const h2 = hudGuard.beginHudToggle(hState, false);
  hState = h2.next;
  // Rapid second toggle must keep the first true baseline
  assert.equal(hState.rollbackHudEnabled, true);
  const staleFail = hudGuard.settleHudToggleFailure(hState, h1.seq);
  assert.equal(staleFail.stale, true);
  assert.equal(staleFail.rollbackTo, null);
  const latestFail = hudGuard.settleHudToggleFailure(hState, h2.seq);
  hState = latestFail.next;
  assert.equal(latestFail.stale, false);
  assert.equal(latestFail.rollbackTo, true);
  assert.equal(hState.rollbackHudEnabled, null);
  const h3 = hudGuard.beginHudToggle(hState, true);
  hState = h3.next;
  const okSettle = hudGuard.settleHudToggleSuccess(hState, h3.seq);
  assert.equal(okSettle.stale, false);
  assert.equal(okSettle.next.rollbackHudEnabled, null);

  // W10 (UX-7): Overview usage metric hiding covers offline, unavailable, error, and initial loading
  const overviewState = await loadTsModule(join(appRoot, 'src/pages/overview/overview-state.ts'));
  assert.deepEqual(
    overviewState.resolveOverviewUsageDisplayState({
      reachable: false,
      selectedEnvId: 'all',
      hasEffectiveDashboard: false,
      hasUsageData: false,
      hasTodayReport: false,
      usageAvailability: null,
      hasUsageError: false,
      scopedLoading: false,
      scopedError: false,
    }),
    { hideMetrics: true, loadingMetrics: false },
    'global offline without cached data must hide metrics',
  );
  assert.deepEqual(
    overviewState.resolveOverviewUsageDisplayState({
      reachable: false,
      selectedEnvId: 'local',
      hasEffectiveDashboard: false,
      hasUsageData: false,
      hasTodayReport: false,
      usageAvailability: null,
      hasUsageError: false,
      scopedLoading: false,
      scopedError: false,
    }),
    { hideMetrics: true, loadingMetrics: false },
    'scoped offline without cached data must hide metrics',
  );
  assert.deepEqual(
    overviewState.resolveOverviewUsageDisplayState({
      reachable: true,
      selectedEnvId: 'all',
      hasEffectiveDashboard: true,
      hasUsageData: true,
      hasTodayReport: false,
      usageAvailability: 'unavailable',
      hasUsageError: false,
      scopedLoading: false,
      scopedError: false,
    }),
    { hideMetrics: true, loadingMetrics: false },
    'unavailable usage must hide metrics',
  );
  assert.deepEqual(
    overviewState.resolveOverviewUsageDisplayState({
      reachable: true,
      selectedEnvId: 'all',
      hasEffectiveDashboard: true,
      hasUsageData: true,
      hasTodayReport: true,
      usageAvailability: 'complete',
      hasUsageError: false,
      scopedLoading: false,
      scopedError: false,
    }),
    { hideMetrics: false, loadingMetrics: false },
    'online valid usage must render metrics',
  );

  // W11 (UX-2): Windows Usage offline availability helper
  const usageOffline = await loadTsModule(join(appRoot, 'src/pages/usage/usage-offline-helpers.ts'));
  const offlineNoCache = usageOffline.resolveUsageOfflineState({
    reachable: false,
    hasReport: false,
    hasReadError: false,
    loading: false,
    availability: null,
  });
  assert.equal(offlineNoCache.isUnavailable, true);
  assert.equal(offlineNoCache.offlineBannerKind, 'offline_no_data');
  const offlineWithCache = usageOffline.resolveUsageOfflineState({
    reachable: false,
    hasReport: true,
    hasReadError: false,
    loading: false,
    availability: 'complete',
  });
  assert.equal(offlineWithCache.isUnavailable, false);
  assert.equal(offlineWithCache.offlineBannerKind, 'offline_cached');

  // W12 (UX-3): Windows tray Quota tab offline mode helper
  const quotaStubUrl = `data:text/javascript;base64,${Buffer.from('export function formatQuotaWarningSummary() { return ""; }', 'utf8').toString('base64')}`;
  const sshStubUrlW12 = `data:text/javascript;base64,${Buffer.from('export function toEpochMs(v) { return Number(v) || 0; }', 'utf8').toString('base64')}`;
  const trayHelpersExtra = await loadTsModule(join(appRoot, 'src/windows/tray/tray-helpers.ts'), (code) =>
    code
      .replace(/from ['"]\.\.\/\.\.\/lib\/quota['"]/g, `from '${quotaStubUrl}'`)
      .replace(/from ['"]\.\.\/\.\.\/lib\/ssh['"]/g, `from '${sshStubUrlW12}'`),
  );
  assert.equal(
    trayHelpersExtra.resolveTrayQuotaOfflineMode({ reachable: false, hasAccountView: false }),
    'offline_empty',
  );
  assert.equal(
    trayHelpersExtra.resolveTrayQuotaOfflineMode({ reachable: false, hasAccountView: true }),
    'offline_cached',
  );
  assert.equal(
    trayHelpersExtra.resolveTrayQuotaOfflineMode({ reachable: true, hasAccountView: false }),
    'none',
  );

  // W13 (UX-1): UsageLogModal only resets on closed->open edge, not while staying open
  const usageLogInit = await loadTsModule(join(appRoot, 'src/sheets/usage-log-init.ts'));
  assert.equal(usageLogInit.resolveUsageLogOpenTransition(false, true), 'open');
  assert.equal(usageLogInit.resolveUsageLogOpenTransition(true, true), 'noop');
  assert.equal(usageLogInit.resolveUsageLogOpenTransition(true, false), 'close');
  assert.equal(usageLogInit.resolveUsageLogOpenTransition(false, false), 'noop');

  // W14 (CH-3 & UX-12): Windows Insights stale-scope, offline banner, missing-report fallback & cache-hit error clear
  const insightsHelpers = await loadTsModule(join(appRoot, 'src/pages/insights/insights-helpers.ts'));
  assert.equal(
    insightsHelpers.isCommittedInsightsScopeStale(
      { range: '90d', accountId: 'all', environmentId: 'all' },
      { range: '30d', accountId: 'all', environmentId: 'all' },
    ),
    true,
    'range change must mark committed scope stale',
  );
  assert.equal(
    insightsHelpers.isCommittedInsightsScopeStale(
      { range: '90d', accountId: 'all', environmentId: 'all' },
      { range: '90d', accountId: 'all', environmentId: 'all' },
    ),
    false,
  );
  assert.deepEqual(
    insightsHelpers.resolveInsightsReplyOutcome({ ok: true }, 'Action incomplete'),
    { kind: 'error', error: 'Action incomplete' },
    'ok:true without report must surface fallback error instead of silent drop',
  );
  assert.deepEqual(
    insightsHelpers.resolveInsightsReplyOutcome({ ok: false }, 'Action incomplete'),
    { kind: 'error', error: 'Action incomplete' },
  );
  const offlineStaleErr = insightsHelpers.resolveInsightsOfflineError({
    reachable: false,
    hasCommittedReport: true,
    isStaleScope: true,
    force: false,
    existingError: null,
    offlineErrorText: 'Local service not connected',
  });
  assert.equal(offlineStaleErr, 'Local service not connected');
  const staleBanner = insightsHelpers.resolveInsightsBannerState({
    reachable: false,
    hasCommittedReport: true,
    isStaleScope: true,
    fetchError: 'alice@example.invalid failed',
    dataAvailability: 'complete',
    committedScopeLabel: 'Last 90d',
    maskText: (s) => String(s ?? '').replace('alice@example.invalid', 'a***@example.invalid'),
    t: (key, vars) => `${key}:${JSON.stringify(vars ?? {})}`,
  });
  assert.equal(staleBanner.kind, 'error');
  assert.equal(staleBanner.actionKind, 'reconnect');
  assert.equal(staleBanner.isStaleScope, true);
  assert.ok(staleBanner.message.includes('insights.ui.error_banner_stale_scope'));
  assert.ok(staleBanner.message.includes('Last 90d'));
  assert.ok(!staleBanner.message.includes('alice@example.invalid'));

  const insightsPageSrc = await readFile(join(appRoot, 'src/pages/InsightsPage.tsx'), 'utf8');
  assert.match(
    insightsPageSrc,
    /cached\.key === queryKey[\s\S]{0,160}setFetchError\(null\)/,
    'InsightsPage cache-hit restoration must clear stale fetchError',
  );
  assert.equal(
    'formatCommittedInsightsScopeLabel' in insightsHelpers,
    false,
    'CH-5: unused formatCommittedInsightsScopeLabel export must be removed',
  );

  // W15 (UI-1): PricingSyncModal offline gating, cached synced header preservation, and reconnect reload
  const pricingHelpers = await loadTsModule(join(appRoot, 'src/sheets/pricing-modal-helpers.ts'));
  assert.equal(pricingHelpers.canRecheckPricing({ reachable: false, checking: false }), false);
  assert.equal(pricingHelpers.canRecheckPricing({ reachable: true, checking: false }), true);
  assert.equal(pricingHelpers.canRecheckPricing({ reachable: true, checking: true }), false);
  assert.equal(
    pricingHelpers.shouldLoadPricingOnModalState({
      open: true,
      reachable: false,
      hasPayload: false,
      hasLoadError: false,
      hasInitialPayload: false,
      reconnected: false,
    }),
    false,
  );
  assert.equal(
    pricingHelpers.shouldLoadPricingOnModalState({
      open: true,
      reachable: true,
      hasPayload: false,
      hasLoadError: true,
      hasInitialPayload: false,
      reconnected: true,
    }),
    true,
  );
  const offlineCachedPricing = pricingHelpers.resolvePricingModalHeaderState({
    payload: { synced: true },
    checking: false,
    loadError: 'network disconnected',
    reachable: false,
  });
  assert.equal(offlineCachedPricing.effectiveSynced, true, 'UI-1: disconnect must not degrade cached synced pricing header');
  const usageMetricsSrc = await readFile(join(appRoot, 'src/pages/usage/UsageMetricsAndModels.tsx'), 'utf8');
  assert.match(usageMetricsSrc, /win-usage-pricing-btn[\s\S]{0,180}disabled=\{!reachable\}/);
  assert.match(usageMetricsSrc, /win-usage-quota-est-btn[\s\S]{0,220}disabled=\{!reachable\}/);

  // W16 (UI-2): UsageLogModal & QuotaEquivalenceModal offline gating, row preservation, and reconnect reload
  assert.equal(
    usageLogInit.shouldPreserveUsageLogRowsOnError({ reachable: false, existingRowsCount: 12 }),
    true,
  );
  assert.equal(
    usageLogInit.shouldPreserveUsageLogRowsOnError({ reachable: true, existingRowsCount: 12 }),
    false,
  );
  assert.equal(
    usageLogInit.shouldReloadUsageLogOnReconnect({
      open: true,
      prevReachable: false,
      reachable: true,
      hasError: true,
      hasRows: true,
    }),
    true,
  );
  assert.equal(
    usageLogInit.shouldReloadUsageLogOnReconnect({
      open: true,
      prevReachable: false,
      reachable: true,
      hasError: false,
      hasRows: false,
    }),
    true,
  );
  const quotaEstModalSrc = await readFile(join(appRoot, 'src/sheets/QuotaEquivalenceModal.tsx'), 'utf8');
  assert.match(quotaEstModalSrc, /win-quota-est-retry-[\s\S]{0,120}disabled=\{!reachable\}/);
  const usageLogToolbarSrc = await readFile(join(appRoot, 'src/sheets/usage-log/UsageLogToolbar.tsx'), 'utf8');
  assert.match(usageLogToolbarSrc, /const controlsDisabled = exporting \|\| !reachable;/);

  // W17 (UI-7): Windows Accounts & Tray Accounts offline gating + reconnect + open_config_btn offline exception
  const accOfflineHelpers = await loadTsModule(join(appRoot, 'src/pages/accounts/accounts-offline-helpers.ts'));
  assert.equal(accOfflineHelpers.resolveAccountsOfflineMode({ reachable: true, accountCount: 0 }), 'none');
  assert.equal(accOfflineHelpers.resolveAccountsOfflineMode({ reachable: false, accountCount: 0 }), 'offline_empty');
  assert.equal(accOfflineHelpers.resolveAccountsOfflineMode({ reachable: false, accountCount: 2 }), 'offline_cached');
  assert.equal(
    accOfflineHelpers.canOpenConfigDirOffline({ reachable: false, busy: false, hasStateDir: true }),
    true,
    'UI-7: open_config_btn must remain enabled offline when stateDir exists',
  );
  assert.equal(
    accOfflineHelpers.canOpenConfigDirOffline({ reachable: false, busy: false, hasStateDir: false }),
    false,
  );
  const accountsPageSrc = await readFile(join(appRoot, 'src/pages/AccountsPage.tsx'), 'utf8');
  assert.match(accountsPageSrc, /win-accounts-offline-banner/);
  assert.match(accountsPageSrc, /win-accounts-reconnect-btn/);
  const trayAccountsSrc = await readFile(join(appRoot, 'src/windows/tray/TrayAccountsTab.tsx'), 'utf8');
  assert.match(trayAccountsSrc, /win-tray-accounts-offline-banner/);
  assert.match(trayAccountsSrc, /win-tray-accounts-reconnect-btn/);
  const accountsListSrc = await readFile(join(appRoot, 'src/pages/accounts/AccountsListSection.tsx'), 'utf8');
  assert.match(accountsListSrc, /draggable=\{!isActive && reachable\}/);

  // W18 (UI-8): Windows Maintenance offline scope toggles & Undo gating (Show in Explorer remains local/enabled)
  const scanStateMod = await loadTsModule(join(appRoot, 'src/sheets/maintenance/scan-state.ts'));
  assert.equal(scanStateMod.canToggleMaintenanceScope({ busy: false, reachable: false, bytes: 1024 }), false);
  assert.equal(scanStateMod.canToggleMaintenanceScope({ busy: false, reachable: true, bytes: 1024 }), true);
  assert.equal(
    scanStateMod.canRunMaintenanceRestore({ busy: false, reachable: false, hasRestorableSnapshot: true }),
    false,
  );
  assert.equal(
    scanStateMod.canRunMaintenanceRestore({ busy: false, reachable: true, hasRestorableSnapshot: true }),
    true,
  );
  const maintFooterSrc = await readFile(
    join(appRoot, 'src/sheets/maintenance/MaintenanceScopeAndFooter.tsx'),
    'utf8',
  );
  assert.match(maintFooterSrc, /canToggleMaintenanceScope/);
  assert.match(maintFooterSrc, /canRunMaintenanceRestore/);
  assert.match(maintFooterSrc, /disabled=\{!latestRestorable\?\.snapshotPath && !scan\?\.trashDir\}/);

  // W19 (CH-1): Windows formatQuotaWarningSummary carried-group suppression & Argon/Carbon prefix-stripped dedup
  const i18nStubUrl = `data:text/javascript;base64,${Buffer.from('export function translate(_l, key) { return key; }', 'utf8').toString('base64')}`;
  const formatStubUrl = `data:text/javascript;base64,${Buffer.from('export function inferredBrands() { return []; } export function modelDisplayName(k) { return k; }', 'utf8').toString('base64')}`;
  const quotaContractStubUrl = `data:text/javascript;base64,${Buffer.from(
    [
      'export const asObj = () => null;',
      'export const inferThirdPartyIdentity = () => null;',
      'export const isOrchestratorMetaModel = () => false;',
      'export const parseQuotaGroup = () => null;',
      'export const synthCoreWindow = () => null;',
      'export const synthStandaloneGroup = () => null;',
      'export const formatLocalCountdown = () => "";',
      'export const localizedWindowLabel = () => "";',
      'export const parseResetDate = () => null;',
    ].join(' '),
    'utf8',
  ).toString('base64')}`;
  const quotaMod = await loadTsModule(join(appRoot, 'src/lib/quota.ts'), (code) =>
    code
      .replace(/from ['"]\.\/i18n['"]/g, `from '${i18nStubUrl}'`)
      .replace(/from ['"]\.\/format['"]/g, `from '${formatStubUrl}'`)
      .replace(/from ['"]\.\/quota-contract['"]/g, `from '${quotaContractStubUrl}'`),
  );
  const carriedContract = {
    quotaWarnings: ['CARRIED_GROUPS: Gemini carried over'],
    refreshComplete: false,
    argonMessage: 'ARGON_STATE: Argon cooling down',
    carbonMessage: 'CARBON_STATE: Carbon temporarily unavailable',
  };
  assert.equal(
    quotaMod.formatQuotaWarningSummary(carriedContract, 'en', [], { suppressCarriedGroups: true }),
    '',
    'CH-1: suppressCarriedGroups must suppress CARRIED_GROUPS and fallback partial_refresh alert',
  );
  assert.equal(
    quotaMod.formatQuotaWarningSummary(
      {
        quotaWarnings: ['MISC_WARN: Argon cooling down', 'OTHER_CODE: Carbon temporarily unavailable'],
        refreshComplete: true,
        argonMessage: 'ARGON_STATE: Argon cooling down',
        carbonMessage: 'CARBON_STATE: Carbon temporarily unavailable',
      },
      'en',
    ),
    '',
    'CH-1: prefix-stripped Argon and Carbon warnings must be deduplicated',
  );
  const overviewSrcCh1 = await readFile(join(appRoot, 'src/pages/OverviewPage.tsx'), 'utf8');
  assert.match(overviewSrcCh1, /suppressCarriedGroups:\s*heroStaleGroups\.length > 0/);

  // W20 (CH-6 Windows slice): buildUsageEventsCsv removed from windows/app/src/lib/csv.ts
  const csvSrcCh6 = await readFile(join(appRoot, 'src/lib/csv.ts'), 'utf8');
  assert.equal(/export\s+function\s+buildUsageEventsCsv\b/.test(csvSrcCh6), false);
});
