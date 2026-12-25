import assert from 'node:assert/strict';
import test from 'node:test';

test('Task A (#13): subscription-tier 单一事实源正确支持 MAX、词边界防误判并统一 6 处后端语义', async () => {
  const tierMod = await import('../dist/accounts/subscription-tier.js');
  const ipcMod = await import('../dist/ipc/projections/account-quota.js');
  const decoderMod = await import('../dist/upstream/user-status-decoder.js');
  const pricingMod = await import('../dist/pricing.js');
  const insightsFmt = await import('../dist/insights/helpers-format.js');
  const remainingMod = await import('../dist/accounts/quota-remaining.js');
  const overviewMod = await import('../dist/accounts/quota-overview.js');

  const {
    CATALOG_TIER_ORDER,
    classifySubscriptionTierCandidate,
    compareCatalogTiers,
    isFreeSubscriptionTier,
    isPaidSubscriptionTier,
    normalizeCatalogTierLabel,
    normalizeSubscriptionTier,
    subscriptionTierRank,
  } = tierMod;

  // 1. 跨模块共享同一实现引用
  assert.equal(ipcMod.normalizeSubscriptionTier, normalizeSubscriptionTier);
  assert.equal(decoderMod.classifySubscriptionTierCandidate, classifySubscriptionTierCandidate);
  assert.equal(decoderMod.isFreeSubscriptionTier, isFreeSubscriptionTier);
  assert.equal(decoderMod.isPaidSubscriptionTier, isPaidSubscriptionTier);
  assert.equal(pricingMod.normalizeCatalogTierLabel, normalizeCatalogTierLabel);
  assert.equal(pricingMod.compareCatalogTiers, compareCatalogTiers);
  assert.equal(remainingMod.subscriptionTierRank, subscriptionTierRank);

  // 2. 词边界分类与 MAX 全链路支持
  assert.equal(classifySubscriptionTierCandidate('g1-ultra-tier'), 'ULTRA');
  assert.equal(classifySubscriptionTierCandidate('g1-max-tier'), 'MAX');
  assert.equal(classifySubscriptionTierCandidate('Google AI Max'), 'MAX');
  assert.equal(classifySubscriptionTierCandidate('MAX'), 'MAX');
  assert.equal(classifySubscriptionTierCandidate('enterprise_vertex'), 'ENTERPRISE');
  assert.equal(classifySubscriptionTierCandidate('workspace_business'), 'TEAM');
  assert.equal(classifySubscriptionTierCandidate('Google One AI Plus'), 'PLUS');
  assert.equal(classifySubscriptionTierCandidate('g1_pro_tier'), 'PRO');
  assert.equal(classifySubscriptionTierCandidate('AI Premium'), 'PRO');
  assert.equal(classifySubscriptionTierCandidate('free_tier'), 'FREE');

  // 修复子串误判与高阶 trial 优先级
  assert.equal(classifySubscriptionTierCandidate('FREEDOM'), '');
  assert.equal(classifySubscriptionTierCandidate('PROFILE'), '');
  assert.equal(classifySubscriptionTierCandidate('profile-starter'), 'FREE');
  assert.equal(classifySubscriptionTierCandidate('pro-trial'), 'PRO');
  assert.equal(classifySubscriptionTierCandidate('max-trial'), 'MAX');

  // 修复 isPaidSubscriptionTier('MAX') === true
  assert.equal(isPaidSubscriptionTier('MAX'), true);
  assert.equal(isPaidSubscriptionTier('g1-max-tier'), true);
  assert.equal(isPaidSubscriptionTier('ULTRA'), true);
  assert.equal(isPaidSubscriptionTier('PRO'), true);
  assert.equal(isPaidSubscriptionTier('FREE'), false);
  assert.equal(isPaidSubscriptionTier('FREEDOM'), false);
  assert.equal(isFreeSubscriptionTier('profile-starter'), true);
  assert.equal(isFreeSubscriptionTier('FREEDOM'), false);
  assert.equal(isFreeSubscriptionTier('max-trial'), false);

  // 3. CATALOG_TIER_ORDER 与 compareCatalogTiers 纳入 MAX
  assert.ok(CATALOG_TIER_ORDER.ULTRA < CATALOG_TIER_ORDER.MAX);
  assert.ok(CATALOG_TIER_ORDER.MAX < CATALOG_TIER_ORDER.PRO);
  assert.ok(CATALOG_TIER_ORDER.MAX < CATALOG_TIER_ORDER.PLUS);
  assert.ok(CATALOG_TIER_ORDER.MAX < CATALOG_TIER_ORDER.FREE);
  assert.deepEqual(['FREE', 'PLUS', 'PRO', 'TEAM', 'ENTERPRISE', 'MAX', 'ULTRA', 'CUSTOM'].sort(compareCatalogTiers), [
    'ULTRA',
    'MAX',
    'ENTERPRISE',
    'TEAM',
    'PRO',
    'PLUS',
    'FREE',
    'CUSTOM',
  ]);
  assert.equal(normalizeCatalogTierLabel('FREEDOM'), 'FREEDOM');
  assert.equal(normalizeCatalogTierLabel('profile-starter'), 'FREE');

  // 4. subscriptionTierRank：MAX 高于 PRO/PLUS，FREEDOM 不被降级为 FREE (1)
  const rankOf = (tier) => subscriptionTierRank({ quota: { subscription_tier: tier } });
  assert.ok(rankOf('MAX') > rankOf('PRO'));
  assert.ok(rankOf('MAX') > rankOf('PLUS'));
  assert.ok(rankOf('ULTRA') >= rankOf('MAX'));
  assert.equal(rankOf('FREEDOM'), 2);
  assert.equal(rankOf('profile-starter'), 1);
  assert.equal(subscriptionTierRank(null), 0);

  // 5. insights normalizeSubscriptionTierLabel：支持 TEAM/PLUS/MAX、词边界防误判、保留 Zero-PII
  assert.equal(insightsFmt.normalizeSubscriptionTierLabel('Google AI Max'), 'MAX');
  assert.equal(insightsFmt.normalizeSubscriptionTierLabel('Workspace Team'), 'TEAM');
  assert.equal(insightsFmt.normalizeSubscriptionTierLabel('Google One AI Plus'), 'PLUS');
  assert.equal(insightsFmt.normalizeSubscriptionTierLabel('FREEDOM'), 'FREEDOM');
  assert.equal(insightsFmt.normalizeSubscriptionTierLabel('profile-starter'), 'FREE');
  assert.equal(insightsFmt.normalizeSubscriptionTierLabel('member@example.invalid'), 'CUSTOM');
  assert.equal(insightsFmt.normalizeSubscriptionTierLabel(''), 'UNKNOWN');

  // 6. quota-overview：max-trial 与 FREEDOM 不误降级为 FREE，profile-starter 归为 FREE
  const makeAccount = (tier) => ({
    quota: {
      models: [],
      quota_groups: [],
      is_forbidden: false,
      subscription_tier: tier,
      last_updated: Math.floor(Date.now() / 1000),
      model_forwarding_rules: {},
    },
  });
  assert.equal(overviewMod.buildAccountQuotaOverview(makeAccount('max-trial')).subscriptionTier, 'max-trial');
  assert.equal(overviewMod.buildAccountQuotaOverview(makeAccount('FREEDOM')).subscriptionTier, 'FREEDOM');
  assert.equal(overviewMod.buildAccountQuotaOverview(makeAccount('profile-starter')).subscriptionTier, 'FREE');
});

test('Task B (#19): 统一 monitored model 目标解析、补齐 gpt 别名、gemini_all 纳管动态 standalone 池并修复 standby /100 Bug', async () => {
  const monitoredMod = await import('../dist/accounts/quota-monitored.js');
  const remainingMod = await import('../dist/accounts/quota-remaining.js');
  const standbyMod = await import('../dist/accounts/quota-standby.js');

  const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const futureIso = new Date(nowMs + 3 * 3600_000).toISOString();
  const expiredIso = new Date(nowMs - 600_000).toISOString();

  // 1. parseMonitoredModelTarget 与 resolveEffectiveMonitoredModel 覆盖 gpt 别名
  assert.deepEqual(monitoredMod.parseMonitoredModelTarget('gpt'), { kind: 'claude' });
  assert.deepEqual(monitoredMod.parseMonitoredModelTarget('3p'), { kind: 'claude' });
  assert.deepEqual(monitoredMod.parseMonitoredModelTarget('Gemini 全系模型'), { kind: 'gemini_all' });

  const baseAccount = {
    id: 'acc-gpt-alias',
    email: 'gpt-alias@example.invalid',
    token: {
      access_token: 'tok-placeholder',
      refresh_token: 'ref-placeholder',
      expires_in: 3600,
      expiry_timestamp: nowSec + 3600,
      token_type: 'Bearer',
      is_gcp_tos: false,
    },
    quota: {
      source: 'live',
      subscription_tier: 'PRO',
      last_updated: nowSec,
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [
        {
          name: 'claude-sonnet-4-6',
          model_id: 'claude-sonnet-4-6',
          display_name: 'Claude Sonnet 4.6',
          family: 'claude',
          percentage: 80,
          percentage_known: true,
          own_percentage: 80,
          own_percentage_known: true,
          reset_time: futureIso,
          own_reset_time: futureIso,
        },
      ],
      quota_groups: [
        {
          display_name: 'Claude Models',
          family: 'claude',
          buckets: [
            {
              bucket_id: 'claude-5h',
              window: '5h',
              remaining_fraction: 0.8,
              remaining_fraction_known: true,
              reset_time: futureIso,
            },
          ],
        },
      ],
    },
  };
  assert.equal(remainingMod.resolveEffectiveMonitoredModel(baseAccount, 'gpt'), 'gpt');

  // 2. 修复 standby 对无 windows 的 matchedStandalone.remaining 误除以 100 的 Bug：
  // 构造一个无 windows 的 standalone 池（remaining = 0.75，resetTime 未过期）与一个已过期 resetTime 的同模型 own 窗口，
  // 若误除以 100 会得到 0.0075 (1% < minPercentage=50) 而被误判返回 null；修复后应作为可用候选通过！
  const accWithNoWindowStandalone = {
    id: 'acc-standalone-no-win',
    email: 'standalone-nowin@example.invalid',
    token: baseAccount.token,
    quota: {
      source: 'live',
      subscription_tier: 'PRO',
      last_updated: nowSec - 7200,
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [
        {
          name: 'acme-nova-1',
          model_id: 'acme-nova-1',
          display_name: 'Acme Nova 1',
          family: 'other',
          quota_bucket_name: 'Nova Dedicated',
          percentage: 75,
          percentage_known: true,
          own_percentage: 75,
          own_percentage_known: true,
          own_observed_at: nowSec - 7200,
          reset_time: expiredIso,
          own_reset_time: expiredIso,
        },
      ],
      quota_groups: [],
    },
  };
  const customOverviewWithNoWinStandalone = {
    fiveHourRemaining: null,
    weeklyRemaining: null,
    geminiFiveHourRemaining: null,
    geminiWeeklyRemaining: null,
    geminiFiveHourResetCountdown: '',
    geminiWeeklyResetCountdown: '',
    geminiResetCountdown: '',
    claudeFiveHourRemaining: null,
    claudeWeeklyRemaining: null,
    claudeFiveHourResetCountdown: '',
    claudeWeeklyResetCountdown: '',
    claudeResetCountdown: '',
    argonWeeklyRemaining: null,
    argonWeeklyResetCountdown: '',
    argonResetCountdown: '',
    carbonWeeklyRemaining: null,
    carbonWeeklyResetCountdown: '',
    carbonResetCountdown: '',
    resetTime: null,
    resetCountdown: '',
    subscriptionTier: 'PRO',
    quotaGroups: [],
    staleGroups: [],
    unknownBuckets: [],
    models: [
      {
        name: 'acme-nova-1',
        model_id: 'acme-nova-1',
        display_name: 'Acme Nova 1',
        family: 'other',
        percentage: 75,
        percentage_known: true,
        own_percentage: 75,
        own_percentage_known: true,
        own_observed_at: nowSec - 7200,
        reset_time: expiredIso,
        own_reset_time: expiredIso,
      },
    ],
    lastUpdated: nowSec - 7200,
    isStale: true,
    staleHours: 2,
    argonStatus: {
      availability: 'unknown',
      quotaState: 'not_reported',
      period: null,
      remaining: null,
      resetCountdown: '',
      message: '',
      observedAt: null,
      mode: 'unknown',
      pooledInFamily: null,
    },
    carbonStatus: {
      availability: 'unknown',
      quotaState: 'not_reported',
      period: null,
      remaining: null,
      resetCountdown: '',
      message: '',
      observedAt: null,
      mode: 'unknown',
      pooledInFamily: null,
    },
    standaloneModels: [
      {
        key: 'gemini-5-acme',
        displayName: 'Gemini 5 Acme',
        availability: 'available',
        quotaState: 'known',
        period: 'weekly',
        remaining: 0.75,
        resetCountdown: '3h',
        resetTime: futureIso,
        message: '',
        observedAt: nowSec - 7200,
        mode: 'standalone',
        pooledInFamily: null,
      },
    ],
    projectedQuotaGroups: [],
    familyWindows: {
      gemini: {
        fiveHour: {
          known: true,
          stale: true,
          remaining: 0,
          resetTime: expiredIso,
          resetCountdown: '',
          observedAt: nowSec - 7200,
        },
        weekly: null,
      },
      claude: { fiveHour: null, weekly: null },
      argon: { fiveHour: null, weekly: null },
      carbon: { fiveHour: null, weekly: null },
    },
    familyModelQuota: { gemini: null, claude: null },
    nextResets: { fiveHour: null, weekly: null },
    refreshState: {
      complete: true,
      endpointsAttempted: [],
      endpointsSucceeded: [],
      missingFamilies: [],
      missingWindows: [],
      carriedGroups: 0,
      refreshedAt: nowSec - 7200,
    },
    quotaWarnings: [],
    quotaWarningCodes: [],
  };
  const evalOk = standbyMod.evaluateStandbyCandidate(accWithNoWindowStandalone, 'gemini_all', {
    nowMs,
    minPercentage: 50,
    overview: customOverviewWithNoWinStandalone,
  });
  assert.ok(evalOk, 'remaining=0.75 不应被误除以 100 导致 1% < minPercentage(50) 被淘汰');
  assert.equal(evalOk.tier, 'cooldown_elapsed');

  const evalTooHighMin = standbyMod.evaluateStandbyCandidate(accWithNoWindowStandalone, 'gemini_all', {
    nowMs,
    minPercentage: 80,
    overview: customOverviewWithNoWinStandalone,
  });
  assert.equal(evalTooHighMin, null, 'remaining=0.75 (75%) 应低于 minPercentage=80 而被拒绝');

  // 3. gemini_all 在 standby 评估中纳入动态 Gemini standalone 池（例如 gemini-5-nova 耗尽为 0% 且未过期，
  // 即使 core gemini 5h 已过重置时间，也不应误放行为 cooldown_elapsed！）
  const accGeminiAllWithDepletedDynamic = {
    id: 'acc-gemini-all-dyn',
    email: 'gemini-all-dyn@example.invalid',
    token: baseAccount.token,
    quota: {
      source: 'live',
      subscription_tier: 'PRO',
      last_updated: nowSec - 7200,
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [
        {
          name: 'gemini-3.1-pro',
          model_id: 'gemini-3.1-pro',
          display_name: 'Gemini 3.1 Pro',
          family: 'gemini',
          percentage: 0,
          percentage_known: true,
          own_percentage: 0,
          own_percentage_known: true,
          reset_time: expiredIso,
          own_reset_time: expiredIso,
        },
        {
          name: 'gemini-5-nova',
          model_id: 'gemini-5-nova',
          display_name: 'Gemini 5 Nova',
          family: 'other',
          quota_bucket_name: 'Gemini 5 Nova',
          percentage: 0,
          percentage_known: true,
          own_percentage: 0,
          own_percentage_known: true,
          reset_time: futureIso,
          own_reset_time: futureIso,
        },
      ],
      quota_groups: [
        {
          display_name: 'Gemini Models',
          family: 'gemini',
          buckets: [
            {
              bucket_id: 'gemini-5h',
              window: '5h',
              remaining_fraction: 0,
              remaining_fraction_known: true,
              reset_time: expiredIso,
            },
          ],
        },
        {
          display_name: 'Gemini 5 Nova',
          family: 'other',
          buckets: [
            {
              bucket_id: 'nova-weekly',
              window: 'weekly',
              remaining_fraction: 0,
              remaining_fraction_known: true,
              reset_time: futureIso,
            },
          ],
        },
      ],
    },
  };
  assert.equal(
    standbyMod.evaluateStandbyCandidate(accGeminiAllWithDepletedDynamic, 'gemini_all', { nowMs, minPercentage: 10 }),
    null,
    'gemini_all 下未过期且已耗尽的动态 Gemini standalone 池必须拦截 standby 候选放行',
  );
});

test('Task C (#16): 统一 Orchestrator 平衡括号/全角/前缀/尾缀识别与 stripDisplayEffortSuffix', async () => {
  const identityMod = await import('../dist/model-identity.js');
  const quotaNormMod = await import('../dist/accounts/quota-normalize.js');
  const usageTypesMod = await import('../dist/usage-types.js');
  const hudCatalogMod = await import('../dist/hud/model-catalog.js');
  const hudClassifierMod = await import('../dist/hud/context-stage-classifier.js');

  const {
    isOrchestratorDisplayName,
    isOrchestratorModelId,
    isOrchestratorModelIdentity,
    parseOrchestratorWrapper,
    stripDisplayEffortSuffix,
    unwrapBalancedOrchestratorParens,
  } = identityMod;

  // 1. 平衡括号解包（半角 / 全角 / 嵌套括号）
  assert.equal(unwrapBalancedOrchestratorParens('Orchestrator (Neon)'), 'Neon');
  assert.equal(unwrapBalancedOrchestratorParens('Orchestrator（Neon）'), 'Neon');
  assert.equal(unwrapBalancedOrchestratorParens('Orchestrator (Gemini 4 Neon (High))'), 'Gemini 4 Neon (High)');
  assert.equal(unwrapBalancedOrchestratorParens('Orchestrator（Gemini 4 Neon（高））'), 'Gemini 4 Neon（高）');
  assert.equal(unwrapBalancedOrchestratorParens('编排器（Gemini Neon 高）'), 'Gemini Neon 高');
  assert.equal(unwrapBalancedOrchestratorParens('Orchestrator (Neon) trailing'), null);

  // 2. parseOrchestratorWrapper & HUD stripOrchestratorWrapper 一致性
  const nestedParsed = parseOrchestratorWrapper('Orchestrator (Gemini 4 Neon (High))');
  assert.deepEqual(nestedParsed, {
    isOrchestrator: true,
    inner: 'Gemini 4 Neon (High)',
    isParenForm: true,
    isTrailingSuffix: false,
  });
  assert.deepEqual(hudCatalogMod.stripOrchestratorWrapper('+ Orchestrator (Gemini 4 Neon (High)) ^'), nestedParsed);
  assert.deepEqual(parseOrchestratorWrapper('Gemini 4 Neon（Orchestrator）'), {
    isOrchestrator: true,
    inner: 'Gemini 4 Neon',
    isParenForm: true,
    isTrailingSuffix: true,
  });
  assert.deepEqual(parseOrchestratorWrapper('Orchestrator Gemini 4 Neon'), {
    isOrchestrator: true,
    inner: 'Gemini 4 Neon',
    isParenForm: false,
    isTrailingSuffix: false,
  });

  // 3. isOrchestratorModelId / isOrchestratorModelIdentity / isOrchestratorMetaModel
  assert.equal(isOrchestratorModelId('models/gemini-pro-orchestrator-neon'), true);
  assert.equal(isOrchestratorModelId('publishers/google/models/gemini-pro-coordinator'), true);
  assert.equal(isOrchestratorModelId('gemini-pro-orchestrator-disabled'), true);
  assert.equal(isOrchestratorModelId('gemini-4-neon'), false);
  assert.equal(isOrchestratorDisplayName('Orchestrator（Neon）'), true);
  assert.equal(isOrchestratorDisplayName('Orchestrator Gemini 4 Neon'), true);
  assert.equal(isOrchestratorDisplayName('Gemini 4 Neon (Orchestrator)'), true);
  assert.equal(isOrchestratorDisplayName('Gemini 4 Neon'), false);

  assert.equal(quotaNormMod.isOrchestratorMetaModel('models/gemini-pro-orchestrator-neon'), true);
  assert.equal(quotaNormMod.isOrchestratorMetaModel('publishers/google/models/gemini-pro-coordinator'), true);
  assert.equal(quotaNormMod.isOrchestratorMetaModel('any-id', 'Orchestrator (Gemini 4 Neon (High))'), true);
  assert.equal(quotaNormMod.isOrchestratorMetaModel('any-id', 'Orchestrator（Neon）'), true);
  assert.equal(quotaNormMod.isOrchestratorMetaModel('any-id', 'Gemini 4 Neon（Orchestrator）'), true);
  assert.equal(quotaNormMod.isOrchestratorMetaModel('gemini-4-neon', 'Gemini 4 Neon'), false);
  assert.equal(isOrchestratorModelIdentity('gemini-4-neon', 'Gemini 4 Neon'), false);

  // 4. stripDisplayEffortSuffix（英文多层 + 可选中文 effort，含无括号/紧贴尾部形态）
  assert.equal(stripDisplayEffortSuffix('Gemini 4 Neon (Thinking) (High)'), 'Gemini 4 Neon');
  assert.equal(stripDisplayEffortSuffix('Gemini 4 Neon（Extra High）'), 'Gemini 4 Neon');
  assert.equal(stripDisplayEffortSuffix('Gemini 4 Neon（高）'), 'Gemini 4 Neon（高）');
  assert.equal(stripDisplayEffortSuffix('Gemini Neon 高'), 'Gemini Neon 高');
  assert.equal(stripDisplayEffortSuffix('Gemini 4 Neon（高）', { includeCjkEffort: true }), 'Gemini 4 Neon');
  assert.equal(stripDisplayEffortSuffix('Gemini 4 Neon (思考)', { includeCjkEffort: true }), 'Gemini 4 Neon');
  assert.equal(stripDisplayEffortSuffix('Gemini Neon 高', { includeCjkEffort: true }), 'Gemini Neon');
  assert.equal(stripDisplayEffortSuffix('Gemini Neon高', { includeCjkEffort: true }), 'Gemini Neon');
  assert.equal(stripDisplayEffortSuffix('Gemini Neon 极高', { includeCjkEffort: true }), 'Gemini Neon');
  assert.equal(stripDisplayEffortSuffix('Gemini Neon 极高 ⌄', { includeCjkEffort: true, stripTrailingAfterSpaceEffort: true }), 'Gemini Neon');
  assert.equal(stripDisplayEffortSuffix('Gemini Neon 中文版', { includeCjkEffort: true, stripTrailingAfterSpaceEffort: true }), 'Gemini Neon 中文版');

  // 5. usage-types & HUD context-stage-classifier 对嵌套括号与全角括号的端到端兼容
  assert.equal(
    usageTypesMod.resolveDynamicOrchestratorModel('', 'Orchestrator (Gemini 4 Neon (High))', ['gemini-4-neon']),
    'gemini-4-neon',
  );
  assert.equal(
    usageTypesMod.resolveDynamicOrchestratorModel('', 'Orchestrator（Quasar）', ['gemini-5-quasar']),
    'gemini-5-quasar',
  );
  assert.deepEqual(hudClassifierMod.buildCompactModelLabel('unknown', 'Orchestrator (Gemini 4 Borealis (高))'), {
    shortLabel: 'Borealis',
    compactLabel: 'B',
  });
});
