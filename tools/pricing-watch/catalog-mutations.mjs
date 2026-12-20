import {
  HOST_LAG_GRACE_MS,
  MAX_PROMO_POST_MULTIPLIER,
  MAX_SAFE_USD_PER_M,
  UNVERSIONED_GEMINI_CODENAME_RE,
  canonicalCatalogKeyForNewModel,
  nextDayStartIso,
  normalizeIsoDateOnly,
  ratesClose,
  roundRate,
} from './constants.mjs';
import { findActiveIntervalWithGapTolerance, resolveCurrentRate } from './fetch-and-evidence.mjs';
import { evaluateVerifiedContextTier } from './upstream-and-consensus.mjs';

export function bumpCatalogVersion(currentVersion, todayDate) {
  const ver = String(currentVersion ?? '').trim();
  if (!ver || ver < todayDate) return todayDate;
  if (ver === todayDate) return `${todayDate}-r2`;
  const m = ver.match(new RegExp(`^${todayDate}-r(\\d+)$`));
  if (m) return `${todayDate}-r${Number.parseInt(m[1], 10) + 1}`;
  if (ver.startsWith(todayDate)) return `${todayDate}-r2`;
  return todayDate;
}

export function stripVolatileProvenanceFields(prov) {
  if (!prov || typeof prov !== 'object' || Array.isArray(prov)) return prov;
  const { checkedAt: _checkedAt, conditions: _conditions, conditionsEn: _conditionsEn, ...rest } = prov;
  return rest;
}

export function normalizePriceEntryForSemanticDiff(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  if (Array.isArray(entry)) {
    return entry.map((iv) => normalizePriceEntryForSemanticDiff(iv));
  }
  const normalized = { ...entry };
  if (normalized.provenance) {
    normalized.provenance = stripVolatileProvenanceFields(normalized.provenance);
  }
  if (Array.isArray(normalized.intervals)) {
    normalized.intervals = normalized.intervals.map((iv) => normalizePriceEntryForSemanticDiff(iv));
  }
  return normalized;
}

export function normalizeCatalogForSemanticDiff(catalog) {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return null;
  const { pricingVersion: _ver, pricingUpdatedAt: _updatedAt, prices, ...rest } = catalog;
  const normalizedPrices = {};
  if (prices && typeof prices === 'object' && !Array.isArray(prices)) {
    for (const [k, v] of Object.entries(prices)) {
      normalizedPrices[k] = normalizePriceEntryForSemanticDiff(v);
    }
  }
  return { ...rest, prices: normalizedPrices };
}

export function stableJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((item) => (item === undefined ? 'null' : stableJson(item))).join(',')}]`;
  const keys = Object.keys(val)
    .filter((k) => val[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(val[k])}`).join(',')}}`;
}

export function hasSemanticCatalogChanges(prevCatalog, nextCatalog) {
  const prevNorm = normalizeCatalogForSemanticDiff(prevCatalog);
  const nextNorm = normalizeCatalogForSemanticDiff(nextCatalog);
  if (!prevNorm || !nextNorm) return true;
  return stableJson(prevNorm) !== stableJson(nextNorm);
}

export function buildAutoStagedAliases(modelId) {
  const clean = String(modelId ?? '')
    .trim()
    .toLowerCase();
  const match =
    clean.match(/^gemini-(?:[4-9]|[1-9]\d+)(?:\.\d+)?-([a-z][a-z0-9]*)$/) ??
    clean.match(UNVERSIONED_GEMINI_CODENAME_RE);
  if (!match) return {};
  const codename = match[1];
  const cap = codename.charAt(0).toUpperCase() + codename.slice(1);
  return {
    [`gemini-pro-orchestrator-${codename}`]: clean,
    [`orchestrator (${codename})`]: clean,
    [`Orchestrator (${cap})`]: clean,
    [`${clean}-tiered`]: clean,
    [`${clean}-tiered-low`]: clean,
    [`${clean}-tiered-medium`]: clean,
    [`${clean}-tiered-high`]: clean,
    [`${clean}-tiered-xhigh`]: clean,
    [`${clean}-tiered-extra`]: clean,
    [`${clean}-tiered-extra-high`]: clean,
  };
}

export function formatCanonicalModelDisplayName(modelId, officialModelName) {
  const cleaned = String(officialModelName ?? '')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/[*†‡]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (cleaned) return cleaned;
  return String(modelId ?? '')
    .split('-')
    .map((p) => (p ? p.charAt(0).toUpperCase() + p.slice(1) : p))
    .join(' ');
}

export function inferPlatformLabels(vendor, url) {
  if (vendor === 'Google' || /cloud\.google\.com|ai\.google\.dev/i.test(String(url))) {
    return { platform: 'Google Cloud 标准 Global API', platformEn: 'Google Cloud Standard Global API' };
  }
  if (vendor === 'Anthropic' || /anthropic\.com|claude\.com/i.test(String(url))) {
    return { platform: 'Anthropic 标准 API', platformEn: 'Anthropic Standard API' };
  }
  if (vendor === 'OpenAI' || /openai\.com/i.test(String(url))) {
    return { platform: 'OpenAI 标准 API', platformEn: 'OpenAI Standard API' };
  }
  return { platform: `${vendor} 标准 API`, platformEn: `${vendor} Standard API` };
}

export function evaluateVerifiedPromoSchedule({ baseInput, baseOutput, baseCacheWrite, official, nowMs = Date.now() }) {
  const promoDate = normalizeIsoDateOnly(official?.promoValidUntil);
  if (!promoDate) {
    return { ok: false, reasons: [`含格式无效的促销截止日(${official?.promoValidUntil})需人工复核`] };
  }
  const validUntilIso = `${promoDate}T23:59:59Z`;
  if (Date.parse(validUntilIso) <= nowMs) {
    return { ok: false, reasons: [`促销截止日(${promoDate})已过期需人工复核`] };
  }
  if (official?.confidence !== 'high' || official?.promoEvidenceVerified !== true) {
    return { ok: false, reasons: [`含推广截止日(${promoDate})但缺少到期恢复标准价的原文核验`] };
  }
  const postIn = official.postPromoInputPer1M;
  const postOut = official.postPromoOutputPer1M;
  if (!Number.isFinite(postIn) || postIn <= 0 || !Number.isFinite(postOut) || postOut <= 0) {
    return { ok: false, reasons: [`含推广截止日(${promoDate})但缺少到期恢复标准价`] };
  }
  if (postIn > MAX_SAFE_USD_PER_M || postOut > MAX_SAFE_USD_PER_M) {
    return { ok: false, reasons: [`促销到期恢复单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`] };
  }
  if (
    Number.isFinite(baseInput) &&
    baseInput > 0 &&
    Number.isFinite(baseOutput) &&
    baseOutput > 0 &&
    (postIn < baseInput ||
      postOut < baseOutput ||
      postIn / baseInput > MAX_PROMO_POST_MULTIPLIER ||
      postOut / baseOutput > MAX_PROMO_POST_MULTIPLIER)
  ) {
    return { ok: false, reasons: ['促销到期恢复价与促销价比例不合理，需人工复核'] };
  }
  const postCached = official.postPromoCachedPer1M;
  if (!Number.isFinite(postCached) || postCached < 0 || postCached > MAX_SAFE_USD_PER_M) {
    return { ok: false, reasons: ['促销到期恢复价缺少有效 cached 读缓存单价'] };
  }
  const postCwRaw = official.postPromoCacheWritePer1M;
  const hasPostCw = Number.isFinite(postCwRaw) && postCwRaw >= 0;
  if (baseCacheWrite !== undefined && baseCacheWrite > 0 && !hasPostCw) {
    return { ok: false, reasons: ['促销期已配置 cacheWrite 但到期恢复价缺少对应 cacheWrite'] };
  }
  if (hasPostCw && postCwRaw > MAX_SAFE_USD_PER_M) {
    return { ok: false, reasons: [`促销到期恢复 cacheWrite 单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`] };
  }
  const anyRateHigher = postIn > baseInput || postOut > baseOutput || (hasPostCw && postCwRaw > (baseCacheWrite ?? 0));
  if (!anyRateHigher) {
    return { ok: false, reasons: ['促销到期恢复价未高于促销期价格，需人工复核'] };
  }

  const postFromIso = nextDayStartIso(promoDate);
  const resolvedPostCw = hasPostCw
    ? postCwRaw > 0
      ? roundRate(postCwRaw)
      : baseCacheWrite !== undefined
        ? 0
        : undefined
    : undefined;

  return {
    ok: true,
    promo: {
      validUntilDate: promoDate,
      validUntilIso,
      postValidFromDate: postFromIso.slice(0, 10),
      postValidFromIso: postFromIso,
      postRates: {
        input: roundRate(postIn),
        output: roundRate(postOut),
        cached: roundRate(postCached),
        ...(resolvedPostCw !== undefined ? { cacheWrite: resolvedPostCw } : {}),
      },
    },
  };
}

export function evaluateNewModelStagingCandidate({
  id,
  vendor = 'Upstream',
  url = '',
  official,
  litellm,
  openrouter = null,
  nowMs = Date.now(),
}) {
  const catalogKey = canonicalCatalogKeyForNewModel(id);
  const reasons = [];
  if (!official || official.confidence !== 'high') {
    reasons.push('官网未取得 high 置信度标准报价');
  }
  const baseRatesValid = Boolean(
    official &&
      Number.isFinite(official.inputPer1M) &&
      official.inputPer1M > 0 &&
      Number.isFinite(official.outputPer1M) &&
      official.outputPer1M > 0,
  );
  if (!baseRatesValid) {
    reasons.push('官网缺少有效 input/output 单价');
  } else if (
    official.inputPer1M > MAX_SAFE_USD_PER_M ||
    official.outputPer1M > MAX_SAFE_USD_PER_M ||
    (Number.isFinite(official.cachedPer1M) && official.cachedPer1M > MAX_SAFE_USD_PER_M)
  ) {
    reasons.push(`提取单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`);
  }
  const officialSelfVerified = Boolean(official?.confidence === 'high' && official?.evidenceVerified === true);
  if (!litellm && !officialSelfVerified) {
    reasons.push('LiteLLM 尚无对应通道报价（且官网证据未通过原文核验）');
  } else if (
    litellm &&
    baseRatesValid &&
    (!ratesClose(official.inputPer1M, litellm.input) || !ratesClose(official.outputPer1M, litellm.output))
  ) {
    reasons.push(
      `官网($${official.inputPer1M}/$${official.outputPer1M})与LiteLLM($${litellm.input}/$${litellm.output})偏差>1%`,
    );
  }

  const offCached =
    official && Number.isFinite(official.cachedPer1M) && official.cachedPer1M >= 0 ? official.cachedPer1M : null;
  const ltCached = litellm && Number.isFinite(litellm.cached) && litellm.cached >= 0 ? litellm.cached : null;
  if (offCached !== null && ltCached !== null && !ratesClose(offCached, ltCached)) {
    reasons.push(`官网cached($${offCached})与LiteLLM($${ltCached})偏差>1%`);
  } else if (offCached === null && ltCached === null) {
    reasons.push('官网与 LiteLLM 均缺少 cached 读缓存报价，拒绝静默置零');
  }

  const offCw =
    official && Number.isFinite(official.cacheWritePer1M) && official.cacheWritePer1M >= 0
      ? official.cacheWritePer1M
      : null;
  const ltCw = litellm && Number.isFinite(litellm.cacheWrite) && litellm.cacheWrite >= 0 ? litellm.cacheWrite : null;
  if (offCw !== null) {
    if (offCw > MAX_SAFE_USD_PER_M) {
      reasons.push(`提取 cacheWrite 单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`);
    } else if (offCw > 0 && ((ltCw !== null && !ratesClose(offCw, ltCw)) || (ltCw === null && !officialSelfVerified))) {
      reasons.push('官网含未经 LiteLLM 一致确认的 cacheWrite（或延迟生效条款）');
    } else if (offCw === 0 && ltCw !== null && ltCw > 0) {
      reasons.push(`官网cacheWrite($0)与LiteLLM($${ltCw})偏差>1%`);
    }
  } else if (ltCw !== null && ltCw > 0) {
    reasons.push(`LiteLLM 含 cacheWrite($${ltCw}) 但官网未提取到对应报价，需人工复核`);
  }

  const baseIn = baseRatesValid ? roundRate(official.inputPer1M) : NaN;
  const baseOut = baseRatesValid ? roundRate(official.outputPer1M) : NaN;
  const cacheWriteVal = offCw !== null ? roundRate(offCw) : undefined;

  let verifiedContextTiers = null;
  let verifiedPromoSchedule = null;
  const hasTierFlag = Boolean(official?.hasContextTiers);
  const hasPromoFlag = Boolean(official?.promoValidUntil);
  if (hasTierFlag && hasPromoFlag) {
    reasons.push('同时含长上下文阶梯价与限时促销条款，需人工复核');
  } else if (hasTierFlag) {
    const tierRes = evaluateVerifiedContextTier({
      baseInput: baseIn,
      baseOutput: baseOut,
      baseCacheWrite: cacheWriteVal,
      official,
      litellm,
    });
    if (!tierRes.ok) {
      reasons.push(...tierRes.reasons);
    } else {
      verifiedContextTiers = [tierRes.tier];
    }
  } else if (hasPromoFlag) {
    const promoRes = evaluateVerifiedPromoSchedule({
      baseInput: baseIn,
      baseOutput: baseOut,
      baseCacheWrite: cacheWriteVal,
      official,
      nowMs,
    });
    if (!promoRes.ok) {
      reasons.push(...promoRes.reasons);
    } else {
      verifiedPromoSchedule = promoRes.promo;
    }
  }

  if (reasons.length > 0) {
    return { stageable: false, catalogKey, reasons };
  }

  const cachedVal = roundRate(offCached !== null ? offCached : ltCached);
  const rawCtx = official?.contextWindow ?? litellm?.contextWindow ?? openrouter?.contextWindow;
  const contextWindow =
    Number.isSafeInteger(Number(rawCtx)) && Number(rawCtx) >= 4_096 && Number(rawCtx) <= 10_000_000
      ? Number(rawCtx)
      : undefined;
  return {
    stageable: true,
    catalogKey,
    displayName: formatCanonicalModelDisplayName(catalogKey, official.officialModelName),
    vendor,
    url,
    aliases: buildAutoStagedAliases(catalogKey),
    ...(contextWindow ? { contextWindow } : {}),
    proposed: {
      input: baseIn,
      output: baseOut,
      cached: cachedVal,
      ...(cacheWriteVal !== undefined ? { cacheWrite: cacheWriteVal } : {}),
      ...(verifiedContextTiers ? { contextTiers: verifiedContextTiers } : {}),
      ...(verifiedPromoSchedule ? { promoSchedule: verifiedPromoSchedule } : {}),
    },
  };
}

export function formatThresholdTag(thresholdTokens) {
  if (!Number.isSafeInteger(thresholdTokens) || thresholdTokens <= 0) return '';
  return thresholdTokens % 1000 === 0 ? `${thresholdTokens / 1000}k` : String(thresholdTokens);
}

export function applyStagedNewModels(catalog, stagedModels, nowMs = Date.now(), options = {}) {
  const { bumpVersion = true, promoteActiveKeys = null } = options;
  if (!Array.isArray(stagedModels) || stagedModels.length === 0) return false;
  const todayDate = new Date(nowMs).toISOString().slice(0, 10);
  catalog.names ??= {};
  catalog.capacities ??= {};
  catalog.prices ??= {};
  catalog.aliases ??= {};
  catalog.feedModels ??= [];

  let changed = false;
  for (const candidate of stagedModels) {
    const key = candidate.catalogKey;
    if (!key || Object.hasOwn(catalog.prices, key)) continue;
    const { platform, platformEn } = inferPlatformLabels(candidate.vendor, candidate.url);
    catalog.names[key] = candidate.displayName;
    if (!Object.hasOwn(catalog.capacities, key)) {
      // Strictly cap third-party 1M/2M API contextWindow values to the Antigravity host ceiling
      // (GPT/o-series: 128K; Gemini/Claude/other models: 200K) so auto-staged models never
      // inflate HUD context capacity beyond the IDE's real runtime threshold.
      const hostCeiling = /^(?:gpt-|o(?:[1-9]|[1-9]\d+)(?:$|[-_]))/i.test(key) ? 128_000 : 200_000;
      const candidateCtx = Number(candidate.contextWindow ?? candidate.proposed?.contextWindow);
      catalog.capacities[key] =
        Number.isSafeInteger(candidateCtx) && candidateCtx >= 4_096 && candidateCtx <= hostCeiling
          ? candidateCtx
          : hostCeiling;
    }

    const promo = candidate.proposed.promoSchedule;
    const contextTiers =
      Array.isArray(candidate.proposed.contextTiers) && candidate.proposed.contextTiers.length > 0
        ? candidate.proposed.contextTiers
        : null;

    if (promo) {
      const promoProv = {
        ...(candidate.url ? { sourceUrl: candidate.url } : {}),
        platform,
        platformEn,
        conditions: `推广期标准定价（优惠截至${promo.validUntilDate}）`,
        conditionsEn: `Promotional standard pricing (promotional through ${promo.validUntilDate})`,
        checkedAt: todayDate,
        validFrom: null,
        validUntil: promo.validUntilIso,
        verification: 'confirmed',
      };
      const postProv = {
        ...(candidate.url ? { sourceUrl: candidate.url } : {}),
        platform,
        platformEn,
        conditions: `标准全量定价（${promo.postValidFromDate}生效）`,
        conditionsEn: `Standard list pricing (effective ${promo.postValidFromDate})`,
        checkedAt: todayDate,
        validFrom: promo.postValidFromIso,
        validUntil: null,
        verification: 'confirmed',
      };
      catalog.prices[key] = {
        model: key,
        input: candidate.proposed.input,
        output: candidate.proposed.output,
        cached: candidate.proposed.cached,
        ...(candidate.proposed.cacheWrite !== undefined ? { cacheWrite: candidate.proposed.cacheWrite } : {}),
        provenance: promoProv,
        intervals: [
          {
            model: key,
            validFrom: null,
            validUntil: promo.validUntilIso,
            input: candidate.proposed.input,
            output: candidate.proposed.output,
            cached: candidate.proposed.cached,
            ...(candidate.proposed.cacheWrite !== undefined ? { cacheWrite: candidate.proposed.cacheWrite } : {}),
            provenance: { ...promoProv },
          },
          {
            model: key,
            validFrom: promo.postValidFromIso,
            validUntil: null,
            input: promo.postRates.input,
            output: promo.postRates.output,
            cached: promo.postRates.cached,
            ...(promo.postRates.cacheWrite !== undefined ? { cacheWrite: promo.postRates.cacheWrite } : {}),
            provenance: postProv,
          },
        ],
      };
    } else {
      const tierTag = contextTiers ? formatThresholdTag(contextTiers[0].thresholdTokens) : '';
      catalog.prices[key] = {
        model: key,
        input: candidate.proposed.input,
        output: candidate.proposed.output,
        cached: candidate.proposed.cached,
        ...(candidate.proposed.cacheWrite !== undefined ? { cacheWrite: candidate.proposed.cacheWrite } : {}),
        ...(contextTiers ? { contextTiers } : {}),
        provenance: {
          ...(candidate.url ? { sourceUrl: candidate.url } : {}),
          platform,
          platformEn,
          conditions: tierTag
            ? `标准全量定价（${todayDate}生效；含 >${tierTag} 长上下文阶梯价）`
            : `标准全量定价（${todayDate}生效）`,
          conditionsEn: tierTag
            ? `Standard list pricing (effective ${todayDate}; includes >${tierTag} context tier)`
            : `Standard list pricing (effective ${todayDate})`,
          checkedAt: todayDate,
          validFrom: null,
          validUntil: null,
          verification: 'confirmed',
        },
      };
    }
    for (const [aliasKey, target] of Object.entries(candidate.aliases ?? {})) {
      if (!Object.hasOwn(catalog.aliases, aliasKey)) {
        catalog.aliases[aliasKey] = target;
      }
    }
    if (!catalog.feedModels.includes(key)) {
      catalog.feedModels.push(key);
    }
    if (promoteActiveKeys?.has(key) && Array.isArray(catalog.activeModels) && !catalog.activeModels.includes(key)) {
      catalog.activeModels.push(key);
    }
    changed = true;
  }

  if (changed && bumpVersion) {
    catalog.pricingVersion = bumpCatalogVersion(catalog.pricingVersion, todayDate);
    catalog.pricingUpdatedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  return changed;
}

/**
 * 依据 Antigravity 官方 models.md 消费级在售表（Free/Pro/Ultra 任一列为 ✅）同步 catalog.activeModels：
 * - 移出已下架或转入仅 Enterprise 的旧模型（绝不删除 catalog.prices / feedModels，保障历史账本核算）；
 * - 提升已在 feedModels 中有官方定价且恢复消费级在售的模型。
 * 为防官网表格解析异常误清空 activeModels，要求 consumerKeys 不少于 2 项且同步后列表不少于 2 项。
 */
export function syncActiveModelsWithHostCatalog(catalog, antigravityHost, options = {}) {
  const { mutate = true, nowMs = Date.now(), hostLagGraceMs = HOST_LAG_GRACE_MS } = options;
  if (
    !catalog ||
    !Array.isArray(catalog.activeModels) ||
    !catalog.prices ||
    typeof catalog.prices !== 'object' ||
    !antigravityHost ||
    !(antigravityHost.consumerKeys instanceof Set) ||
    antigravityHost.consumerKeys.size < 2
  ) {
    return { changed: false, added: [], removed: [] };
  }

  const consumerKeys = antigravityHost.consumerKeys;
  const feedSet = new Set(Array.isArray(catalog.feedModels) ? catalog.feedModels : []);
  const currentActive = catalog.activeModels;
  const retained = [];
  const removed = [];
  const isRecentlyCheckedUnlisted = (key) => {
    if (antigravityHost.models instanceof Map && antigravityHost.models.has(key)) return false;
    const entry = catalog.prices[key];
    const current = resolveCurrentRate(entry, nowMs);
    const checkedRaw = current?.provenance?.checkedAt ?? entry?.provenance?.checkedAt ?? '';
    const checkedMs = typeof checkedRaw === 'string' && checkedRaw ? Date.parse(checkedRaw) : NaN;
    if (!Number.isFinite(checkedMs)) return false;
    const ageMs = nowMs - checkedMs;
    return ageMs >= -86_400_000 && ageMs <= hostLagGraceMs;
  };
  for (const key of currentActive) {
    if (consumerKeys.has(key) || isRecentlyCheckedUnlisted(key)) {
      retained.push(key);
    } else {
      removed.push(key);
    }
  }

  const retainedSet = new Set(retained);
  const added = [];
  for (const key of consumerKeys) {
    if (retainedSet.has(key)) continue;
    if (!Object.hasOwn(catalog.prices, key)) continue;
    if (feedSet.size > 0 && !feedSet.has(key)) continue;
    retained.push(key);
    retainedSet.add(key);
    added.push(key);
  }

  if ((added.length === 0 && removed.length === 0) || retained.length < 2) {
    return { changed: false, added: [], removed: [] };
  }

  if (mutate) {
    catalog.activeModels = retained;
  }
  return { changed: true, added, removed };
}

/**
 * 以不篡改历史的方式安全增量更新 catalog.prices[key] 与顶层版本元数据。
 */
export function applyVerifiedPriceUpdate(catalog, key, proposed, nowMs = Date.now(), options = {}) {
  const { bumpVersion = true } = options;
  const entry = catalog.prices?.[key];
  if (!entry || Array.isArray(entry)) {
    throw new Error(`无法更新非标准对象条目: ${key}`);
  }

  const todayDate = new Date(nowMs).toISOString().slice(0, 10);
  const todayStartIso = `${todayDate}T00:00:00Z`;
  const yesterdayEndIso = new Date(Date.parse(todayStartIso) - 1000).toISOString().replace('.000Z', 'Z');
  const currentActive = resolveCurrentRate(entry, nowMs);
  const baseProv = currentActive?.provenance ?? entry.provenance ?? {};

  const tierTag =
    Array.isArray(proposed.contextTiers) && proposed.contextTiers.length > 0
      ? formatThresholdTag(proposed.contextTiers[0].thresholdTokens)
      : null;
  const cwTag = Number.isFinite(proposed.cacheWrite) && proposed.cacheWrite > 0 ? `$${proposed.cacheWrite}` : null;
  const extraPartsZh = [
    ...(tierTag ? [`含 >${tierTag} 长上下文阶梯价`] : []),
    ...(cwTag ? [`含缓存写入 ${cwTag}`] : []),
  ];
  const extraPartsEn = [
    ...(tierTag ? [`includes >${tierTag} context tier`] : []),
    ...(cwTag ? [`includes cache write ${cwTag}`] : []),
  ];
  const newProv = {
    ...(baseProv.sourceUrl ? { sourceUrl: baseProv.sourceUrl } : {}),
    ...(baseProv.platform ? { platform: baseProv.platform } : {}),
    ...(baseProv.platformEn ? { platformEn: baseProv.platformEn } : {}),
    conditions:
      extraPartsZh.length > 0
        ? `标准全量定价（${todayDate}生效；${extraPartsZh.join('；')}）`
        : `标准全量定价（${todayDate}生效）`,
    conditionsEn:
      extraPartsEn.length > 0
        ? `Standard list pricing (effective ${todayDate}; ${extraPartsEn.join('; ')})`
        : `Standard list pricing (effective ${todayDate})`,
    checkedAt: todayDate,
    validFrom: todayStartIso,
    validUntil: null,
    verification: 'confirmed',
  };

  const todayStartMs = Date.parse(todayStartIso);
  if (!Array.isArray(entry.intervals) || entry.intervals.length === 0) {
    const baseFromMs = baseProv.validFrom ? Date.parse(baseProv.validFrom) : NaN;
    const isSameDayOrLaterBase =
      Number.isFinite(baseFromMs) && Number.isFinite(todayStartMs) && baseFromMs >= todayStartMs;
    if (isSameDayOrLaterBase) {
      entry.intervals = [
        {
          model: key,
          validFrom: baseProv.validFrom,
          validUntil: null,
          input: proposed.input,
          output: proposed.output,
          cached: proposed.cached,
          ...(proposed.cacheWrite !== undefined ? { cacheWrite: proposed.cacheWrite } : {}),
          ...(Array.isArray(proposed.contextTiers) ? { contextTiers: proposed.contextTiers } : {}),
          provenance: { ...newProv, validFrom: baseProv.validFrom },
        },
      ];
    } else {
      const oldProv = {
        ...baseProv,
        validUntil: yesterdayEndIso,
      };
      entry.intervals = [
        {
          model: key,
          validFrom: baseProv.validFrom ?? null,
          validUntil: yesterdayEndIso,
          input: entry.input,
          output: entry.output,
          cached: entry.cached,
          ...(entry.cacheWrite !== undefined ? { cacheWrite: entry.cacheWrite } : {}),
          ...(Array.isArray(entry.contextTiers) ? { contextTiers: entry.contextTiers } : {}),
          provenance: oldProv,
        },
        {
          model: key,
          validFrom: todayStartIso,
          validUntil: null,
          input: proposed.input,
          output: proposed.output,
          cached: proposed.cached,
          ...(proposed.cacheWrite !== undefined ? { cacheWrite: proposed.cacheWrite } : {}),
          ...(Array.isArray(proposed.contextTiers) ? { contextTiers: proposed.contextTiers } : {}),
          provenance: { ...newProv },
        },
      ];
    }
  } else {
    const matchedIv = findActiveIntervalWithGapTolerance(entry.intervals, nowMs);
    const activeIdx = matchedIv ? entry.intervals.indexOf(matchedIv) : -1;
    const targetIdx = activeIdx >= 0 ? activeIdx : entry.intervals.length - 1;
    const activeIv = entry.intervals[targetIdx];
    const activeFromMs = activeIv?.validFrom ? Date.parse(activeIv.validFrom) : NaN;
    const isSameDayOrLaterActive =
      Number.isFinite(activeFromMs) && Number.isFinite(todayStartMs) && activeFromMs >= todayStartMs;

    if (isSameDayOrLaterActive) {
      activeIv.input = proposed.input;
      activeIv.output = proposed.output;
      activeIv.cached = proposed.cached;
      activeIv.validUntil = null;
      if (proposed.cacheWrite !== undefined) activeIv.cacheWrite = proposed.cacheWrite;
      if (Array.isArray(proposed.contextTiers)) activeIv.contextTiers = proposed.contextTiers;
      activeIv.provenance = { ...newProv, validFrom: activeIv.validFrom, validUntil: null };
    } else {
      activeIv.validUntil = yesterdayEndIso;
      activeIv.provenance = { ...(activeIv.provenance ?? baseProv), validUntil: yesterdayEndIso };
      entry.intervals.push({
        model: key,
        validFrom: todayStartIso,
        validUntil: null,
        input: proposed.input,
        output: proposed.output,
        cached: proposed.cached,
        ...(proposed.cacheWrite !== undefined ? { cacheWrite: proposed.cacheWrite } : {}),
        ...(Array.isArray(proposed.contextTiers) ? { contextTiers: proposed.contextTiers } : {}),
        provenance: { ...newProv },
      });
    }
  }

  // 同步顶层当前有效基准字段（供直接读取 DEFAULT_API_PRICES[key] 顶层属性的模块与测试使用）
  entry.input = proposed.input;
  entry.output = proposed.output;
  entry.cached = proposed.cached;
  if (proposed.cacheWrite !== undefined) entry.cacheWrite = proposed.cacheWrite;
  if (Array.isArray(proposed.contextTiers)) entry.contextTiers = proposed.contextTiers;
  entry.provenance = { ...newProv };

  if (bumpVersion) {
    catalog.pricingVersion = bumpCatalogVersion(catalog.pricingVersion, todayDate);
    catalog.pricingUpdatedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
}

const DISPLAY_NAME_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._+:-]{1,63}$/;
const DISPLAY_NAME_EFFORT_PAREN_RE =
  /\s*[（(]\s*(?:extra[\s_-]*high|extra[\s_-]*low|x[\s_-]*high|x[\s_-]*low|extra|high|medium|low|minimal|max|thinking)\s*[）)]\s*$/i;

export function normalizeObservedDisplayName(raw) {
  let text = String(raw ?? '')
    .replace(/[*†‡]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(DISPLAY_NAME_EFFORT_PAREN_RE, '').trim();
    if (!next || next === text) break;
    text = next;
  }
  return text;
}

function resolveHostModelForCatalogKey(key, names, hostModels) {
  const direct = hostModels.get(key);
  if (direct) return direct;
  const geminiMatch = key.match(/^gemini-\d+(?:\.\d+)?-([a-z][a-z0-9]*)$/i);
  if (!geminiMatch) return undefined;
  const codename = geminiMatch[1].toLowerCase();
  const unversionedKey = `gemini-${codename}`;
  if (!UNVERSIONED_GEMINI_CODENAME_RE.test(unversionedKey) || Object.hasOwn(names, unversionedKey)) return undefined;
  const unversionedHost = hostModels.get(unversionedKey);
  if (!unversionedHost) return undefined;
  const siblingRe = new RegExp(`^gemini-\\d+(?:\\.\\d+)?-${codename}$`, 'i');
  const matchingCatalogKeys = Object.keys(names).filter((k) => siblingRe.test(k));
  return matchingCatalogKeys.length === 1 ? unversionedHost : undefined;
}

/**
 * 检测已收录模型在 Antigravity 宿主侧的展示名漂移（如 `Gemini 4 Neon` → `Gemini Neon`）。
 * 支持 `models.md` 去版本号（如 `gemini-neon` 唯一匹配 `gemini-4-neon`）与 `live-snapshot` 直连键匹配。
 * 严禁修改 RAW_RESPONSE_MODEL_VARIANTS 白名单变体、原始 ID 或含不安全字符的值。
 */
export function detectDisplayNameDrift(catalog, antigravityHost, options = {}) {
  const names = catalog?.names;
  const hostModels = antigravityHost?.models;
  if (!names || typeof names !== 'object' || !(hostModels instanceof Map)) return [];
  const rawVariants = options.rawVariants instanceof Set ? options.rawVariants : new Set();
  const activeSet = new Set(Array.isArray(catalog?.activeModels) ? catalog.activeModels : []);
  const drifts = [];

  for (const [key, currentRaw] of Object.entries(names)) {
    if (rawVariants.has(key) || typeof currentRaw !== 'string') continue;
    const hostInfo = resolveHostModelForCatalogKey(key, names, hostModels);
    if (!hostInfo) continue;
    if (!hostInfo.consumerActive && !hostInfo.enterpriseActive && !activeSet.has(key)) continue;
    const observedName = normalizeObservedDisplayName(hostInfo.displayName);
    if (!observedName || !DISPLAY_NAME_SAFE_RE.test(observedName)) continue;
    if (/^MODEL_PLACEHOLDER_/i.test(observedName) || /^orchestrator\b/i.test(observedName)) continue;
    if (observedName.toLowerCase() === key.toLowerCase()) continue;
    const currentName = currentRaw.trim();
    if (!currentName || observedName === currentName) continue;
    drifts.push({
      key,
      oldName: currentName,
      newName: observedName,
      source: hostInfo.source ?? 'antigravity-host',
    });
  }
  return drifts.sort((a, b) => a.key.localeCompare(b.key));
}

export function applyDisplayNameDrifts(catalog, drifts) {
  if (!catalog?.names || !Array.isArray(drifts) || drifts.length === 0) return false;
  let changed = false;
  for (const item of drifts) {
    if (!item?.key || !item?.newName || !Object.hasOwn(catalog.names, item.key)) continue;
    if (catalog.names[item.key] !== item.newName) {
      catalog.names[item.key] = item.newName;
      changed = true;
    }
  }
  return changed;
}
