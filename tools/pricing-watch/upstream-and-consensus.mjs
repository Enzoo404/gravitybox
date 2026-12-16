import {
  CATALOG_TO_UPSTREAM_ALIASES,
  DEFAULT_GEMINI_FALLBACK_MODEL,
  DEFAULT_GEMINI_MODEL,
  GEMINI_EXTRACTION_SCHEMA,
  IGNORED_RADAR_SUFFIX_RE,
  MAX_PRICE_RATIO,
  MAX_SAFE_USD_PER_M,
  MAX_TIER_MULTIPLIER,
  MIN_PRICE_RATIO,
  MIN_TIER_MULTIPLIER,
  expandCanonicalVariants,
  normalizeIsoDateOnly,
  normalizeUpstreamModelKey,
  ratesClose,
  roundRate,
} from './constants.mjs';
import {
  hasPendingFutureInterval,
  isAccountedByFutureInterval,
  isRecentTransitionRollback,
  isStaleExpiredPromoQuote,
  resolveCurrentRate,
} from './fetch-and-evidence.mjs';

export function parseLiteLlmRates(data) {
  const map = new Map();
  const skipProviderOrChannelRe =
    /(?:^|\/)(?:bedrock|azure|azure_ai|sagemaker|together_ai|fireworks_ai|groq|deepseek|openrouter|databricks|snowflake|cohere|replicate|perplexity|baseten|deepinfra|lambda|cloudflare|mistral|voyage|palm)\b|(?:^|[\/_-])(?:us|eu|europe|asia|ap|me|sa)-(?:central|east|west|north|south|northeast|southeast)|(?:^|[-_/:])(?:batch|flex|priority|provisioned|audio|realtime|image|video|tts|stt|embed)(?:$|[-_/:])/i;
  const directProviderPriority = (key) => {
    if (/^(?:gemini|anthropic|openai)\//i.test(key)) return 3;
    if (!key.includes('/')) return 2;
    if (/^vertex_ai\//i.test(key)) return 1;
    return 0;
  };

  for (const [rawKey, spec] of Object.entries(data ?? {})) {
    if (!spec || typeof spec !== 'object') continue;
    if (skipProviderOrChannelRe.test(rawKey)) continue;
    const priority = directProviderPriority(rawKey);
    if (priority === 0) continue;

    const inPerM = Number(spec.input_cost_per_token) * 1_000_000;
    const outPerM = Number(spec.output_cost_per_token) * 1_000_000;
    if (!Number.isFinite(inPerM) || inPerM <= 0 || !Number.isFinite(outPerM) || outPerM <= 0) continue;

    const cleanKey = normalizeUpstreamModelKey(rawKey);
    if (!cleanKey) continue;

    const cachedRaw = Number(spec.cache_read_input_token_cost);
    const cacheWriteRaw = Number(spec.cache_creation_input_token_cost);
    const tierInRaw = Number(spec.input_cost_per_token_above_200k_tokens);
    const tierOutRaw = Number(spec.output_cost_per_token_above_200k_tokens);
    const tierCachedRaw = Number(spec.cache_read_input_token_cost_above_200k_tokens);
    const tierCwRaw = Number(spec.cache_creation_input_token_cost_above_200k_tokens);
    const hasAbove200k = Number.isFinite(tierInRaw) && tierInRaw > 0;
    const contextTier =
      hasAbove200k && Number.isFinite(tierOutRaw) && tierOutRaw > 0
        ? {
            thresholdTokens: 200_000,
            input: roundRate(tierInRaw * 1_000_000),
            output: roundRate(tierOutRaw * 1_000_000),
            ...(Number.isFinite(tierCachedRaw) && tierCachedRaw >= 0
              ? { cached: roundRate(tierCachedRaw * 1_000_000) }
              : {}),
            ...(Number.isFinite(tierCwRaw) && tierCwRaw >= 0 ? { cacheWrite: roundRate(tierCwRaw * 1_000_000) } : {}),
          }
        : undefined;

    const maxInputRaw = Number(spec.max_input_tokens ?? spec.max_tokens);
    const contextWindow =
      Number.isSafeInteger(maxInputRaw) && maxInputRaw >= 4_096 && maxInputRaw <= 10_000_000 ? maxInputRaw : undefined;

    const candidate = {
      rawKey,
      cleanKey,
      priority,
      input: roundRate(inPerM),
      output: roundRate(outPerM),
      ...(Number.isFinite(cachedRaw) && cachedRaw >= 0 ? { cached: roundRate(cachedRaw * 1_000_000) } : {}),
      ...(Number.isFinite(cacheWriteRaw) && cacheWriteRaw >= 0
        ? { cacheWrite: roundRate(cacheWriteRaw * 1_000_000) }
        : {}),
      ...(contextWindow ? { contextWindow } : {}),
      hasContextTiers: hasAbove200k,
      ...(contextTier ? { contextTier } : {}),
      source: 'litellm',
    };

    const existing = map.get(cleanKey);
    if (!existing || candidate.priority > existing.priority) {
      map.set(cleanKey, candidate);
    }
  }
  return map;
}

export function parseOpenRouterRates(payload) {
  const map = new Map();
  for (const item of payload?.data ?? []) {
    const id = normalizeUpstreamModelKey(item?.id ?? '');
    if (!id || IGNORED_RADAR_SUFFIX_RE.test(id)) continue;
    const inPerM = Number(item?.pricing?.prompt) * 1_000_000;
    const outPerM = Number(item?.pricing?.completion) * 1_000_000;
    if (!Number.isFinite(inPerM) || inPerM <= 0 || !Number.isFinite(outPerM) || outPerM <= 0) continue;
    const cacheReadRaw = Number(item?.pricing?.input_cache_read);
    const cacheWriteRaw = Number(item?.pricing?.input_cache_write);
    const ctxRaw = Number(item?.context_length ?? item?.top_provider?.context_length);
    const contextWindow = Number.isSafeInteger(ctxRaw) && ctxRaw >= 4_096 && ctxRaw <= 10_000_000 ? ctxRaw : undefined;
    map.set(id, {
      cleanKey: id,
      input: roundRate(inPerM),
      output: roundRate(outPerM),
      ...(Number.isFinite(cacheReadRaw) && cacheReadRaw >= 0 ? { cached: roundRate(cacheReadRaw * 1_000_000) } : {}),
      ...(Number.isFinite(cacheWriteRaw) && cacheWriteRaw >= 0
        ? { cacheWrite: roundRate(cacheWriteRaw * 1_000_000) }
        : {}),
      ...(contextWindow ? { contextWindow } : {}),
      source: 'openrouter',
    });
  }
  return map;
}

export function lookupUpstreamByNormalizedId(normId, map) {
  for (const candidate of expandCanonicalVariants(normId)) {
    if (map.has(candidate)) return map.get(candidate);
  }
  return null;
}

export function lookupUpstreamForCatalogKey(key, map) {
  const candidates = [key, ...(CATALOG_TO_UPSTREAM_ALIASES[key] ?? [])].map((s) => normalizeUpstreamModelKey(s));
  for (const candidate of candidates) {
    const hit = lookupUpstreamByNormalizedId(candidate, map);
    if (hit) return hit;
  }
  return null;
}

export function buildGeminiGenerationConfig(model) {
  const generationConfig = {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: GEMINI_EXTRACTION_SCHEMA,
  };
  // Gemini 3.6+ / 4.x+ 非 lite 文本模型支持 thinkingLevel='low'，避免默认 medium/high 思考拉高输出计费
  if (/^gemini-(?:3\.(?:[6-9]|\d{2})|[4-9]|[1-9]\d+)/i.test(model) && !/(?:lite|tts|image|live)/i.test(model)) {
    generationConfig.thinkingConfig = { thinkingLevel: 'low' };
  }
  return generationConfig;
}

export async function extractPricesWithGemini({
  url,
  vendor,
  cleanText,
  targetModels,
  apiKey,
  model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
  fallbackModel = process.env.GEMINI_FALLBACK_MODEL ?? DEFAULT_GEMINI_FALLBACK_MODEL,
  fetchImpl = fetch,
  nowMs = Date.now(),
  retryBaseDelayMs = 2000,
}) {
  const modelListText = targetModels.map((m) => `- catalogKey: "${m.key}", displayName: "${m.displayName}"`).join('\n');

  const prompt = [
    `You are auditing official LLM API pricing from ${vendor} (${url}).`,
    'Extract ONLY standard pay-as-you-go Global/Standard API text token pricing in USD per 1M tokens.',
    'Ignore Batch API, Provisioned Throughput, regional premiums, audio/image/video modalities, and deprecated models unless listed below.',
    `Today's date is ${new Date(nowMs).toISOString().slice(0, 10)} (UTC). If a promotional rate's stated end date is before today and the page states the standard list prices, report the standard list prices as the current inputPer1M/outputPer1M/cachedPer1M and do NOT set promoValidUntil; if the page does not state them, still set promoValidUntil so the expired promo can be recognized.`,
    'If a model has single-threshold long-context tiered pricing (e.g. >100k or >200k tokens), record base rates in inputPer1M/outputPer1M/cachedPer1M/cacheWritePer1M, set hasContextTiers=true and contextThresholdTokens (integer token threshold), record high-tier rates in tierInputPer1M/tierOutputPer1M/tierCachedPer1M/tierCacheWritePer1M, and include a verbatim tierEvidenceQuote containing the threshold and $-prefixed tier prices. If there are 2 or more separate context tier breakpoints, set hasMultipleContextTiers=true.',
    'If a model has a limited-time promotional rate with an explicit end date, set promoValidUntil (YYYY-MM-DD); if the page also explicitly states the post-promotion standard list prices, populate postPromoInputPer1M/postPromoOutputPer1M/postPromoCachedPer1M/postPromoCacheWritePer1M and include a verbatim promoEvidenceQuote containing the end date and $-prefixed standard prices.',
    'Also extract any NEW flagship chat models on this page that are not in the target list below (leave catalogKey empty for genuinely new models).',
    'For each extracted model, include a short verbatim quote from the page in evidenceQuote (<= 160 chars) that contains the model name and $-prefixed base prices (input, output, and any listed cached or cache write rates). Never guess missing numbers.',
    '',
    'Target catalog models to look for on this page:',
    modelListText || '(none)',
    '',
    'Cleaned pricing page text:',
    cleanText,
  ].join('\n');

  const candidateModels = [model];
  if (fallbackModel && fallbackModel !== model) {
    candidateModels.push(fallbackModel);
  }

  let lastError = null;
  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const activeModel = candidateModels[mIdx];
    const maxAttempts = mIdx === 0 ? 2 : 2;
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(activeModel)}:generateContent`;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: buildGeminiGenerationConfig(activeModel),
          }),
          signal: AbortSignal.timeout(45_000),
        });
        if (!res.ok) {
          const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim();
          const err = new Error(`Gemini API HTTP ${res.status} (${activeModel}): ${text.slice(0, 200)}`);
          if (res.status === 408 || res.status === 429 || res.status >= 500) {
            lastError = err;
            if (attempt + 1 < maxAttempts && retryBaseDelayMs > 0) {
              await new Promise((r) => setTimeout(r, retryBaseDelayMs * (attempt + 1)));
            }
            continue;
          }
          err.nonRetryable = true;
          throw err;
        }
        const payload = await res.json();
        const rawJsonText = payload?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
        if (!rawJsonText) throw new Error('Gemini API returned empty content');
        const parsed = JSON.parse(rawJsonText);
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) {
          throw new Error('Gemini API JSON missing models array');
        }
        const um = payload?.usageMetadata;
        Object.defineProperty(parsed, '__usageMetadata', {
          value: {
            model: activeModel,
            promptTokenCount: Number(um?.promptTokenCount) || 0,
            thoughtsTokenCount: Number(um?.thoughtsTokenCount) || 0,
            candidatesTokenCount: Number(um?.candidatesTokenCount) || 0,
            totalTokenCount: Number(um?.totalTokenCount) || 0,
            hasTokens: Boolean(um && typeof um === 'object'),
          },
          enumerable: false,
          configurable: true,
        });
        return parsed;
      } catch (err) {
        lastError = err;
        if (err?.nonRetryable) throw err;
        if (attempt + 1 < maxAttempts && retryBaseDelayMs > 0) {
          await new Promise((r) => setTimeout(r, Math.max(800, Math.floor(retryBaseDelayMs / 2)) * (attempt + 1)));
        }
      }
    }
  }
  throw lastError ?? new Error('Gemini API extraction failed');
}

export function evaluateVerifiedContextTier({ baseInput, baseOutput, baseCacheWrite, official, litellm }) {
  if (official?.hasMultipleContextTiers === true) {
    return { ok: false, reasons: ['含多段长上下文阶梯价，需人工复核'] };
  }
  const thresholdTokens = official?.contextThresholdTokens;
  if (!Number.isSafeInteger(thresholdTokens) || thresholdTokens < 10_000 || thresholdTokens > 10_000_000) {
    return { ok: false, reasons: ['长上下文阶梯缺少合法 thresholdTokens（需 10k~10M 整数）'] };
  }
  const tierIn = official?.tierInputPer1M;
  const tierOut = official?.tierOutputPer1M;
  if (!Number.isFinite(tierIn) || tierIn <= 0 || !Number.isFinite(tierOut) || tierOut <= 0) {
    return { ok: false, reasons: ['长上下文阶梯缺少有效 input/output 单价'] };
  }
  if (tierIn > MAX_SAFE_USD_PER_M || tierOut > MAX_SAFE_USD_PER_M) {
    return { ok: false, reasons: [`长上下文阶梯单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`] };
  }
  if (Number.isFinite(baseInput) && baseInput > 0 && Number.isFinite(baseOutput) && baseOutput > 0) {
    const inMult = tierIn / baseInput;
    const outMult = tierOut / baseOutput;
    if (
      tierIn <= baseInput ||
      tierOut <= baseOutput ||
      inMult < MIN_TIER_MULTIPLIER ||
      inMult > MAX_TIER_MULTIPLIER ||
      outMult < MIN_TIER_MULTIPLIER ||
      outMult > MAX_TIER_MULTIPLIER
    ) {
      return {
        ok: false,
        reasons: [
          `长上下文阶梯倍率(${inMult.toFixed(2)}x / ${outMult.toFixed(2)}x)超出${MIN_TIER_MULTIPLIER}x~${MAX_TIER_MULTIPLIER}x合理范围`,
        ],
      };
    }
  }

  const ltRawTier = litellm?.contextTier ?? null;
  if (ltRawTier && ltRawTier.thresholdTokens !== thresholdTokens) {
    return {
      ok: false,
      reasons: [`长上下文阈值(${thresholdTokens})与LiteLLM(${ltRawTier.thresholdTokens})不一致`],
    };
  }
  const ltTier = ltRawTier && ltRawTier.thresholdTokens === thresholdTokens ? ltRawTier : null;
  const tierSelfVerified = Boolean(official?.confidence === 'high' && official?.tierEvidenceVerified === true);
  const reasons = [];

  if (!ltTier && !tierSelfVerified) {
    reasons.push('LiteLLM 缺少对应阶梯报价（且官网阶梯证据未通过原文核验）');
  } else if (ltTier && (!ratesClose(tierIn, ltTier.input) || !ratesClose(tierOut, ltTier.output))) {
    reasons.push(`官网阶梯($${tierIn}/$${tierOut})与LiteLLM($${ltTier.input}/$${ltTier.output})偏差>1%`);
  }

  const offTierCached =
    Number.isFinite(official?.tierCachedPer1M) && official.tierCachedPer1M >= 0 ? official.tierCachedPer1M : null;
  const ltTierCached = ltTier && Number.isFinite(ltTier.cached) && ltTier.cached >= 0 ? ltTier.cached : null;
  if (offTierCached !== null && offTierCached > MAX_SAFE_USD_PER_M) {
    reasons.push(`长上下文阶梯 cached 单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`);
  }
  if (offTierCached !== null && ltTierCached !== null && !ratesClose(offTierCached, ltTierCached)) {
    reasons.push(`官网阶梯cached($${offTierCached})与LiteLLM($${ltTierCached})偏差>1%`);
  } else if (offTierCached === null && ltTierCached === null) {
    reasons.push('官网与 LiteLLM 均缺少长上下文阶梯 cached 报价，拒绝静默置零');
  }

  const offTierCwRaw = official?.tierCacheWritePer1M;
  const offTierCw = Number.isFinite(offTierCwRaw) && offTierCwRaw > 0 ? offTierCwRaw : null;
  const ltTierCw = ltTier && Number.isFinite(ltTier.cacheWrite) && ltTier.cacheWrite >= 0 ? ltTier.cacheWrite : null;
  if (offTierCw !== null) {
    if (offTierCw > MAX_SAFE_USD_PER_M) {
      reasons.push(`长上下文阶梯 cacheWrite 单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`);
    } else if ((ltTierCw !== null && !ratesClose(offTierCw, ltTierCw)) || (ltTierCw === null && !tierSelfVerified)) {
      reasons.push('官网长上下文阶梯含未经 LiteLLM 一致确认的 cacheWrite');
    }
  } else if (ltTierCw !== null && ltTierCw > 0) {
    reasons.push(`LiteLLM 阶梯含 cacheWrite($${ltTierCw}) 但官网未提取到对应报价，需人工复核`);
  } else if (baseCacheWrite !== undefined && baseCacheWrite > 0) {
    reasons.push('基础单价已配置 cacheWrite 但长上下文阶梯缺少对应 tierCacheWrite 报价');
  }

  if (reasons.length > 0) {
    return { ok: false, reasons };
  }

  const resolvedTierCached = roundRate(offTierCached !== null ? offTierCached : ltTierCached);
  const resolvedTierCw = offTierCw !== null ? roundRate(offTierCw) : baseCacheWrite === 0 ? 0 : undefined;

  return {
    ok: true,
    tier: {
      thresholdTokens,
      input: roundRate(tierIn),
      output: roundRate(tierOut),
      cached: resolvedTierCached,
      ...(resolvedTierCw !== undefined ? { cacheWrite: resolvedTierCw } : {}),
    },
  };
}

/**
 * 对单个模型评估本地价格 vs 官网提取 vs LiteLLM 共识门禁，返回：
 * - status: 'unchanged' | 'green' | 'yellow'
 */
export function evaluateModelConsensus({ key, localEntry, official, litellm, openrouter, nowMs = Date.now() }) {
  const local = resolveCurrentRate(localEntry, nowMs);
  if (!local) return { key, status: 'unchanged' };

  const officialValidRaw =
    official &&
    official.confidence !== 'low' &&
    Number.isFinite(official.inputPer1M) &&
    official.inputPer1M > 0 &&
    Number.isFinite(official.outputPer1M) &&
    official.outputPer1M > 0;
  // 官网仍展示已过期促销价：忽略该报价，仅按 LiteLLM 与本地当前区间比对（避免每日误报黄灯）。
  const officialStalePromo = Boolean(
    officialValidRaw && isStaleExpiredPromoQuote({ entry: localEntry, official, nowMs }),
  );
  const officialValid = officialStalePromo ? false : officialValidRaw;

  const localPrimaryTier =
    Array.isArray(local.contextTiers) && local.contextTiers.length > 0 ? local.contextTiers[0] : null;
  const officialHasTierNums =
    Boolean(officialValid) &&
    Number.isFinite(official.tierInputPer1M) &&
    official.tierInputPer1M > 0 &&
    Number.isFinite(official.tierOutputPer1M) &&
    official.tierOutputPer1M > 0;
  const officialTierDiffers =
    Boolean(officialValid && localPrimaryTier && officialHasTierNums) &&
    ((Number.isSafeInteger(official.contextThresholdTokens) &&
      official.contextThresholdTokens > 0 &&
      official.contextThresholdTokens !== localPrimaryTier.thresholdTokens) ||
      !ratesClose(localPrimaryTier.input, official.tierInputPer1M) ||
      !ratesClose(localPrimaryTier.output, official.tierOutputPer1M) ||
      (Number.isFinite(official.tierCachedPer1M) && !ratesClose(localPrimaryTier.cached, official.tierCachedPer1M)) ||
      (localPrimaryTier.cacheWrite !== undefined &&
        Number.isFinite(official.tierCacheWritePer1M) &&
        !ratesClose(localPrimaryTier.cacheWrite, official.tierCacheWritePer1M)));

  const promoDateChanged = Boolean(
    officialValid &&
      official.promoValidUntil &&
      (() => {
        const existingUntil = local.validUntil ?? local.provenance?.validUntil ?? '';
        return !existingUntil || !existingUntil.startsWith(official.promoValidUntil.slice(0, 10));
      })(),
  );

  const officialHasNewCacheWrite = Boolean(
    officialValid &&
      local.cacheWrite === undefined &&
      Number.isFinite(official.cacheWritePer1M) &&
      official.cacheWritePer1M > 0,
  );
  const litellmHasNewCacheWrite = Boolean(
    litellm && local.cacheWrite === undefined && Number.isFinite(litellm.cacheWrite) && litellm.cacheWrite > 0,
  );

  const officialDiffers =
    officialValid &&
    (!ratesClose(local.input, official.inputPer1M) ||
      !ratesClose(local.output, official.outputPer1M) ||
      (Number.isFinite(official.cachedPer1M) && !ratesClose(local.cached, official.cachedPer1M)) ||
      (local.cacheWrite !== undefined &&
        Number.isFinite(official.cacheWritePer1M) &&
        !ratesClose(local.cacheWrite, official.cacheWritePer1M)) ||
      officialHasNewCacheWrite ||
      officialTierDiffers ||
      official.hasMultipleContextTiers === true ||
      promoDateChanged);

  const litellmTierDiffers =
    Boolean(
      litellm?.contextTier &&
        localPrimaryTier &&
        localPrimaryTier.thresholdTokens === litellm.contextTier.thresholdTokens,
    ) &&
    (!ratesClose(localPrimaryTier.input, litellm.contextTier.input) ||
      !ratesClose(localPrimaryTier.output, litellm.contextTier.output) ||
      (Number.isFinite(litellm.contextTier.cached) &&
        !ratesClose(localPrimaryTier.cached, litellm.contextTier.cached)) ||
      (localPrimaryTier.cacheWrite !== undefined &&
        Number.isFinite(litellm.contextTier.cacheWrite) &&
        !ratesClose(localPrimaryTier.cacheWrite, litellm.contextTier.cacheWrite)));

  const litellmDiffers =
    litellm &&
    (!ratesClose(local.input, litellm.input) ||
      !ratesClose(local.output, litellm.output) ||
      (Number.isFinite(litellm.cached) && !ratesClose(local.cached, litellm.cached)) ||
      (local.cacheWrite !== undefined &&
        Number.isFinite(litellm.cacheWrite) &&
        !ratesClose(local.cacheWrite, litellm.cacheWrite)) ||
      litellmHasNewCacheWrite ||
      litellmTierDiffers);

  if (!officialDiffers && !litellmDiffers) {
    return {
      key,
      status: 'unchanged',
      local,
      official,
      litellm,
      openrouter,
      ...(officialStalePromo ? { officialStalePromo: true } : {}),
    };
  }

  if (isAccountedByFutureInterval({ local, entry: localEntry, officialValid, official, litellm, nowMs })) {
    return { key, status: 'unchanged', local, official, litellm, openrouter };
  }

  const reasons = [];
  const recentRollback = isRecentTransitionRollback({ entry: localEntry, officialValid, official, litellm, nowMs });
  if (recentRollback) {
    reasons.push(
      `当前处于预定调价过渡宽限期（原区间刚于 ${String(recentRollback.prev.validUntil).slice(0, 10)} 结束，上游仍报旧区间价格），禁止自动回滚，需人工复核`,
    );
  }
  const officialSelfVerified = Boolean(
    officialValid && official.confidence === 'high' && official.evidenceVerified === true,
  );
  if (officialStalePromo) {
    reasons.push(
      `官网仍展示已过期促销价（截止 ${normalizeIsoDateOnly(official.promoValidUntil)}），已忽略；仅 LiteLLM 存在偏移`,
    );
  } else if (!officialValid) {
    reasons.push('官网未抓到高/中置信度有效价格（仅 LiteLLM 存在偏移）');
  }
  if (!litellm && !officialSelfVerified) reasons.push('LiteLLM 缺少对应通道报价（且官网证据未通过原文核验）');

  if (officialValid && !litellm) {
    if (local.cached > 0 && !Number.isFinite(official.cachedPer1M)) {
      reasons.push('LiteLLM 缺失且官网未提取 cached 报价，无法单源自证');
    }
    if (local.cacheWrite !== undefined && local.cacheWrite > 0 && !Number.isFinite(official.cacheWritePer1M)) {
      reasons.push('本地已配置cacheWrite且官网未提取cacheWrite报价，无法单源自证');
    }
    if (
      local.cacheWrite !== undefined &&
      Number.isFinite(official.cacheWritePer1M) &&
      !ratesClose(local.cacheWrite, official.cacheWritePer1M) &&
      !officialSelfVerified
    ) {
      reasons.push('cacheWrite变动但LiteLLM缺失且官网未通过原文核验');
    }
    if (officialHasNewCacheWrite && !officialSelfVerified) {
      reasons.push('官网新增cacheWrite报价但未通过原文核验，需人工复核');
    }
  }

  if (officialValid && litellm) {
    if (!ratesClose(official.inputPer1M, litellm.input) || !ratesClose(official.outputPer1M, litellm.output)) {
      reasons.push(
        `官网($${official.inputPer1M}/$${official.outputPer1M})与LiteLLM($${litellm.input}/$${litellm.output})偏差>1%`,
      );
    }
    const offCached = Number.isFinite(official.cachedPer1M) ? official.cachedPer1M : null;
    const ltCached = Number.isFinite(litellm.cached) ? litellm.cached : null;
    if (offCached !== null && ltCached !== null && !ratesClose(offCached, ltCached)) {
      reasons.push(`官网cached($${offCached})与LiteLLM($${ltCached})偏差>1%`);
    } else if (offCached === null && ltCached !== null && !ratesClose(local.cached, ltCached)) {
      reasons.push('官网缺少cached报价无法交叉印证');
    } else if (
      offCached !== null &&
      ltCached === null &&
      !officialSelfVerified &&
      !ratesClose(local.cached, offCached)
    ) {
      reasons.push('LiteLLM缺少cached报价无法交叉印证');
    }

    if (local.cacheWrite !== undefined || officialHasNewCacheWrite || litellmHasNewCacheWrite) {
      const offCw = Number.isFinite(official.cacheWritePer1M) ? official.cacheWritePer1M : null;
      const ltCw = Number.isFinite(litellm.cacheWrite) ? litellm.cacheWrite : null;
      if (local.cacheWrite !== undefined && local.cacheWrite > 0 && offCw === null) {
        reasons.push('本地已配置cacheWrite但双源未能一致印证');
      } else if (offCw !== null && ltCw !== null && !ratesClose(offCw, ltCw)) {
        reasons.push(`官网cacheWrite($${offCw})与LiteLLM($${ltCw})偏差>1%`);
      } else if (
        offCw !== null &&
        ltCw === null &&
        (local.cacheWrite === undefined || !ratesClose(local.cacheWrite, offCw)) &&
        !officialSelfVerified
      ) {
        reasons.push('本地已配置cacheWrite但双源未能一致印证');
      } else if (
        offCw === null &&
        ltCw !== null &&
        ltCw > 0 &&
        (local.cacheWrite === undefined || !ratesClose(local.cacheWrite, ltCw))
      ) {
        reasons.push(`LiteLLM含cacheWrite($${ltCw})但官网未提取对应报价，需人工复核`);
      }
    }
  }

  let verifiedContextTiers = Array.isArray(local.contextTiers) ? local.contextTiers : undefined;
  if (officialValid) {
    const inRatio = official.inputPer1M / Math.max(0.0001, local.input);
    const outRatio = official.outputPer1M / Math.max(0.0001, local.output);
    if (
      inRatio < MIN_PRICE_RATIO ||
      inRatio > MAX_PRICE_RATIO ||
      outRatio < MIN_PRICE_RATIO ||
      outRatio > MAX_PRICE_RATIO
    ) {
      reasons.push(`价格波动比例(${inRatio.toFixed(2)}x / ${outRatio.toFixed(2)}x)超出0.2x~3.0x安全阈值`);
    }
    if (
      official.inputPer1M > MAX_SAFE_USD_PER_M ||
      official.outputPer1M > MAX_SAFE_USD_PER_M ||
      (Number.isFinite(official.cachedPer1M) &&
        (official.cachedPer1M < 0 || official.cachedPer1M > MAX_SAFE_USD_PER_M)) ||
      (Number.isFinite(official.cacheWritePer1M) &&
        (official.cacheWritePer1M < 0 || official.cacheWritePer1M > MAX_SAFE_USD_PER_M))
    ) {
      reasons.push(`提取单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`);
    }

    const localHasTiers = Array.isArray(local.contextTiers) && local.contextTiers.length > 0;
    if (Boolean(official.hasContextTiers) !== localHasTiers) {
      reasons.push('contextTiers阶梯结构与本地不一致');
    } else if (official.hasMultipleContextTiers === true) {
      reasons.push('检测到多段长上下文阶梯价，需人工复核');
    } else if (officialTierDiffers) {
      if (local.contextTiers.length > 1) {
        reasons.push(
          `多段长上下文阶梯价变动(官网 >${official.contextThresholdTokens || localPrimaryTier.thresholdTokens}: $${official.tierInputPer1M}/$${official.tierOutputPer1M}，需人工交叉复核)`,
        );
      } else {
        const baseCwCandidate =
          local.cacheWrite !== undefined
            ? Number.isFinite(official.cacheWritePer1M)
              ? official.cacheWritePer1M
              : local.cacheWrite
            : official.cacheWritePer1M;
        const tierRes = evaluateVerifiedContextTier({
          baseInput: roundRate(official.inputPer1M),
          baseOutput: roundRate(official.outputPer1M),
          baseCacheWrite: Number.isFinite(baseCwCandidate) ? baseCwCandidate : undefined,
          official,
          litellm,
        });
        if (!tierRes.ok) {
          reasons.push(
            `长上下文阶梯价变动(官网 >${official.contextThresholdTokens || localPrimaryTier.thresholdTokens}: $${official.tierInputPer1M}/$${official.tierOutputPer1M}：${tierRes.reasons.join('、')})`,
          );
        } else {
          const tierInRatio = tierRes.tier.input / Math.max(0.0001, localPrimaryTier.input);
          const tierOutRatio = tierRes.tier.output / Math.max(0.0001, localPrimaryTier.output);
          if (
            tierInRatio < MIN_PRICE_RATIO ||
            tierInRatio > MAX_PRICE_RATIO ||
            tierOutRatio < MIN_PRICE_RATIO ||
            tierOutRatio > MAX_PRICE_RATIO
          ) {
            reasons.push(
              `长上下文阶梯价波动比例(${tierInRatio.toFixed(2)}x / ${tierOutRatio.toFixed(2)}x)超出0.2x~3.0x安全阈值`,
            );
          } else {
            verifiedContextTiers = [tierRes.tier];
          }
        }
      }
    }
    if (official.promoValidUntil) {
      const existingUntil = local.validUntil ?? local.provenance?.validUntil ?? '';
      if (!existingUntil || !existingUntil.startsWith(official.promoValidUntil.slice(0, 10))) {
        reasons.push(`检测到促销截止日(${official.promoValidUntil})变动`);
      }
    }
  }

  if (hasPendingFutureInterval(localEntry, nowMs)) {
    reasons.push('本地已配置未来生效区间，拒绝自动覆盖');
  }

  if (reasons.length > 0) {
    return {
      key,
      status: 'yellow',
      reasons,
      local,
      official: officialValid ? official : null,
      litellm,
      openrouter,
    };
  }

  const nextCached = Number.isFinite(official.cachedPer1M)
    ? roundRate(official.cachedPer1M)
    : Number.isFinite(litellm?.cached)
      ? roundRate(litellm.cached)
      : local.cached;

  const nextCacheWrite =
    local.cacheWrite !== undefined
      ? Number.isFinite(official.cacheWritePer1M)
        ? roundRate(official.cacheWritePer1M)
        : local.cacheWrite
      : Number.isFinite(official.cacheWritePer1M) &&
          ((Number.isFinite(litellm?.cacheWrite) && ratesClose(official.cacheWritePer1M, litellm.cacheWrite)) ||
            (!litellm && officialSelfVerified))
        ? roundRate(official.cacheWritePer1M)
        : undefined;

  return {
    key,
    status: 'green',
    local,
    official,
    litellm,
    openrouter,
    proposed: {
      input: roundRate(official.inputPer1M),
      output: roundRate(official.outputPer1M),
      cached: nextCached,
      ...(nextCacheWrite !== undefined ? { cacheWrite: nextCacheWrite } : {}),
      ...(Array.isArray(verifiedContextTiers) ? { contextTiers: verifiedContextTiers } : {}),
    },
  };
}
