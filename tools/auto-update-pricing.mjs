import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { buildPricingFeed, RAW_RESPONSE_MODEL_VARIANTS } from './sync-pricing-feed.mjs';
import {
  ANTIGRAVITY_ENTERPRISE_MD_URL,
  ANTIGRAVITY_MODELS_MD_URL,
  CATALOG_TO_UPSTREAM_ALIASES,
  DEFAULT_CATALOG_PATH,
  DEFAULT_FEED_PATH,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_REPORT_PATH,
  IGNORED_RADAR_SUFFIX_RE,
  LITELLM_URL,
  MODERN_RADAR_MODEL_RE,
  OPENROUTER_URL,
  VENDOR_CONTENT_ANCHORS,
  canonicalCatalogKeyForNewModel,
  expandCanonicalVariants,
  normalizeUpstreamModelKey,
  ratesClose,
} from './pricing-watch/constants.mjs';
import {
  buildMarkdownFallbackUrl,
  detectBlockedOrEmptyPage,
  extractCleanPricingText,
  fetchWithRetry,
  hasPendingFutureInterval,
  isAccountedByFutureInterval,
  isStaleExpiredPromoQuote,
  isTrackedCanonicalModel,
  mergeLiveHostSnapshot,
  parseAntigravityHostModels,
  resolveCurrentRate,
  verifyOfficialEvidence,
  verifyOfficialPromoEvidence,
  verifyOfficialTierEvidence,
} from './pricing-watch/fetch-and-evidence.mjs';
import {
  evaluateModelConsensus,
  evaluateVerifiedContextTier,
  extractPricesWithGemini,
  lookupUpstreamByNormalizedId,
  lookupUpstreamForCatalogKey,
  parseLiteLlmRates,
  parseOpenRouterRates,
} from './pricing-watch/upstream-and-consensus.mjs';
import {
  applyDisplayNameDrifts, applyStagedNewModels,
  applyVerifiedPriceUpdate,
  buildAutoStagedAliases,
  bumpCatalogVersion,
  detectDisplayNameDrift, evaluateNewModelStagingCandidate,
  evaluateVerifiedPromoSchedule,
  formatCanonicalModelDisplayName,
  formatThresholdTag,
  hasSemanticCatalogChanges,
  syncActiveModelsWithHostCatalog,
} from './pricing-watch/catalog-mutations.mjs';
import {
  buildExtractionCacheKey,
  buildPricingWatchSummary,
  collectExpiringIntervals,
  isExtractionCacheEntryReusable,
  loadExtractionCache,
  saveExtractionCache,
  stripVolatileSummaryLines,
} from './pricing-watch/cache-and-report.mjs';

export {
  canonicalCatalogKeyForNewModel,
  normalizeUpstreamModelKey,
  ratesClose,
  buildMarkdownFallbackUrl,
  detectBlockedOrEmptyPage,
  extractCleanPricingText,
  hasPendingFutureInterval,
  isAccountedByFutureInterval,
  isStaleExpiredPromoQuote,
  isTrackedCanonicalModel,
  mergeLiveHostSnapshot,
  parseAntigravityHostModels,
  resolveCurrentRate,
  verifyOfficialEvidence,
  verifyOfficialPromoEvidence,
  verifyOfficialTierEvidence,
  evaluateModelConsensus,
  evaluateVerifiedContextTier,
  extractPricesWithGemini,
  parseLiteLlmRates,
  parseOpenRouterRates,
  applyDisplayNameDrifts, applyStagedNewModels,
  applyVerifiedPriceUpdate,
  buildAutoStagedAliases,
  bumpCatalogVersion,
  detectDisplayNameDrift, evaluateNewModelStagingCandidate,
  evaluateVerifiedPromoSchedule,
  formatCanonicalModelDisplayName,
  hasSemanticCatalogChanges,
  syncActiveModelsWithHostCatalog,
  buildExtractionCacheKey,
  stripVolatileSummaryLines,
};


export async function runAutoUpdatePricing(options = {}) {
  const writeMode = Boolean(options.write);
  const nowMs = options.nowMs ?? Date.now();
  const catalogPath = options.catalogPath ?? DEFAULT_CATALOG_PATH;
  const feedPath = options.feedPath ?? DEFAULT_FEED_PATH;
  const reportPath = options.reportPath ?? DEFAULT_REPORT_PATH;
  const fetchImpl = options.fetchImpl ?? fetch;
  const geminiApiKey = options.geminiApiKey ?? process.env.GEMINI_API_KEY ?? '';
  const geminiModel = options.geminiModel ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL;
  const filterByAntigravityHost = Boolean(options.filterByAntigravityHost);
  const antigravityModelsUrl = options.antigravityModelsUrl ?? ANTIGRAVITY_MODELS_MD_URL;
  const antigravityEnterpriseUrl = options.antigravityEnterpriseUrl ?? ANTIGRAVITY_ENTERPRISE_MD_URL;
  const hostSnapshotPath = options.hostSnapshotPath ?? '';
  const autoStageGoogleWithoutHost = options.autoStageGoogleWithoutHost !== false;
  const cachePath = options.cachePath ?? process.env.PRICING_EXTRACT_CACHE_PATH ?? '';
  const bypassCache = Boolean(options.bypassCache);
  const fetchRetries = Number.isInteger(options.fetchRetries) ? options.fetchRetries : 1;
  const fetchRetryDelayMs = Number.isFinite(options.fetchRetryDelayMs) ? options.fetchRetryDelayMs : 250;

  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  const trackedKeys = Object.keys(catalog.prices ?? {}).filter((k) => isTrackedCanonicalModel(k, catalog));
  const extractionCache = cachePath ? await loadExtractionCache(cachePath) : null;
  let extractionCacheDirty = false;

  const probeRows = [];
  const pageAlerts = [];
  const advisoryAlerts = [];

  // 1. 收集去重官方 sourceUrl 及对应需要追踪的模型
  const sourceTargets = new Map();
  const trackedOwnerUrlByKey = new Map();
  for (const key of trackedKeys) {
    const current = resolveCurrentRate(catalog.prices[key], nowMs);
    const url = current?.provenance?.sourceUrl ?? catalog.prices[key]?.provenance?.sourceUrl;
    if (typeof url !== 'string' || !url.startsWith('https://')) continue;
    if (!sourceTargets.has(url)) sourceTargets.set(url, []);
    sourceTargets.get(url).push({ key, displayName: catalog.names?.[key] ?? key });
    trackedOwnerUrlByKey.set(key, url);
  }

  const sanitizeSingleLine = (raw, maxLen = 64) =>
    String(raw ?? '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim().slice(0, maxLen);

  // 2. 并行拉取 Antigravity 宿主目录、官网定价页、LiteLLM 与 OpenRouter（Gemini 推理后续串行，避免并发大输入触发 503 限流）
  const hostTask = (async () => {
    const hostProbeRows = [];
    const hostPageAlerts = [];
    let parsedHostOut = null;
    if (!filterByAntigravityHost) {
      return { antigravityHost: null, probeRows: hostProbeRows, pageAlerts: hostPageAlerts };
    }
    try {
      const [modelsResult, enterpriseResult] = await Promise.allSettled([
        fetchWithRetry(
          fetchImpl,
          antigravityModelsUrl,
          {
            headers: { 'User-Agent': 'GravityBox-PricingWatch/1.4 (+https://github.com/Enzoo404/gravitybox)' },
          },
          { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 15_000 }
        ),
        fetchWithRetry(
          fetchImpl,
          antigravityEnterpriseUrl,
          {
            headers: { 'User-Agent': 'GravityBox-PricingWatch/1.4 (+https://github.com/Enzoo404/gravitybox)' },
          },
          { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 15_000 }
        ),
      ]);

      let modelsMd = '';
      let modelsOk = false;
      let modelsStatus = 200;
      if (modelsResult.status === 'rejected') {
        const reason = modelsResult.reason?.message ?? String(modelsResult.reason);
        hostPageAlerts.push(`[Antigravity Docs] ${reason}: ${antigravityModelsUrl}`);
        hostProbeRows.push(`| Antigravity | \`ERR\` | ${reason.slice(0, 48)} | ${antigravityModelsUrl} |`);
      } else {
        const modelsRes = modelsResult.value;
        modelsStatus = modelsRes.status;
        if (!modelsRes.ok) {
          hostPageAlerts.push(`[Antigravity Docs] http_${modelsRes.status}: ${antigravityModelsUrl}`);
          hostProbeRows.push(`| Antigravity | \`${modelsRes.status}\` | http_${modelsRes.status} | ${antigravityModelsUrl} |`);
        } else {
          modelsMd = await modelsRes.text();
          modelsOk = true;
        }
      }

      let enterpriseMd = '';
      if (enterpriseResult.status === 'rejected') {
        const reason = enterpriseResult.reason?.message ?? String(enterpriseResult.reason);
        hostPageAlerts.push(`[Antigravity Enterprise Docs] ${reason}: ${antigravityEnterpriseUrl}`);
        hostProbeRows.push(`| Antigravity Enterprise | \`ERR\` | ${reason.slice(0, 48)} | ${antigravityEnterpriseUrl} |`);
      } else {
        const enterpriseRes = enterpriseResult.value;
        if (!enterpriseRes.ok) {
          hostPageAlerts.push(`[Antigravity Enterprise Docs] http_${enterpriseRes.status}: ${antigravityEnterpriseUrl}`);
          hostProbeRows.push(`| Antigravity Enterprise | \`${enterpriseRes.status}\` | http_${enterpriseRes.status} | ${antigravityEnterpriseUrl} |`);
        } else {
          enterpriseMd = await enterpriseRes.text();
          hostProbeRows.push(`| Antigravity Enterprise | \`${enterpriseRes.status}\` | Loaded | ${antigravityEnterpriseUrl} |`);
        }
      }

      if (modelsOk) {
        const parsedHost = parseAntigravityHostModels(modelsMd, enterpriseMd);
        if (!parsedHost || parsedHost.models.size === 0) {
          hostPageAlerts.push(`[Antigravity Docs] host_table_empty: ${antigravityModelsUrl}`);
          hostProbeRows.push(`| Antigravity | \`${modelsStatus}\` | host_table_empty | ${antigravityModelsUrl} |`);
        } else if (parsedHost.malformedKeys.length > 0) {
          hostPageAlerts.push(
            `[Antigravity Docs] host_table_malformed_keys (${parsedHost.malformedKeys.slice(0, 3).join(', ')}): ${antigravityModelsUrl}`
          );
          hostProbeRows.push(
            `| Antigravity | \`${modelsStatus}\` | host_table_malformed (${parsedHost.malformedKeys.length}) | ${antigravityModelsUrl} |`
          );
        } else {
          parsedHostOut = parsedHost;
          hostProbeRows.push(`| Antigravity | \`${modelsStatus}\` | Host Catalog (${parsedHost.models.size} models) | ${antigravityModelsUrl} |`);
        }
      }
    } catch (err) {
      const reason = err?.message ?? String(err);
      hostPageAlerts.push(`[Antigravity Docs] ${reason}: ${antigravityModelsUrl}`);
      hostProbeRows.push(`| Antigravity | \`ERR\` | ${reason.slice(0, 48)} | ${antigravityModelsUrl} |`);
    }
    return { antigravityHost: parsedHostOut, probeRows: hostProbeRows, pageAlerts: hostPageAlerts };
  })();

  const vendorTasks = Promise.all(
    [...sourceTargets.entries()].map(async ([url, targetModels]) => {
      const rule = VENDOR_CONTENT_ANCHORS.find((r) => r.match.test(url));
      const vendor = rule?.vendor ?? 'Upstream';
      try {
        let fetchUrl = url;
        let res = await fetchWithRetry(
          fetchImpl,
          fetchUrl,
          {
            method: 'GET',
            redirect: 'follow',
            headers: {
              'User-Agent': 'GravityBox-PricingWatch/1.4 (+https://github.com/Enzoo404/gravitybox)',
              Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
            },
          },
          { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 20_000 }
        );
        let html = res.ok ? await res.text() : '';
        let cleanText = res.ok ? extractCleanPricingText(html) : '';
        let blockReason = res.ok ? detectBlockedOrEmptyPage(html, cleanText, rule) : `http_${res.status}`;

        if (blockReason === 'empty_or_csr_shell' || blockReason === 'anchor_missing') {
          const mdUrl = buildMarkdownFallbackUrl(res.url || url);
          if (mdUrl) {
            try {
              const mdRes = await fetchWithRetry(
                fetchImpl,
                mdUrl,
                {
                  method: 'GET',
                  redirect: 'follow',
                  headers: {
                    'User-Agent': 'GravityBox-PricingWatch/1.4 (+https://github.com/Enzoo404/gravitybox)',
                    Accept: 'text/markdown,text/plain;q=0.9,*/*;q=0.8',
                  },
                },
                { retries: Math.min(1, fetchRetries), baseDelayMs: fetchRetryDelayMs, timeoutMs: 20_000 }
              );
              if (mdRes.ok) {
                const mdText = await mdRes.text();
                const mdCleanText = extractCleanPricingText(mdText);
                const mdBlockReason = detectBlockedOrEmptyPage(mdText, mdCleanText, rule);
                if (!mdBlockReason) {
                  fetchUrl = mdUrl;
                  res = mdRes;
                  html = mdText;
                  cleanText = mdCleanText;
                  blockReason = null;
                }
              }
            } catch {
              // Markdown 回退失败时保留原始 blockReason 告警，不掩盖上游页面状态
            }
          }
        }

        if (blockReason) {
          return {
            url,
            vendor,
            targetModels,
            alert: `[${vendor}] ${blockReason}: ${fetchUrl}`,
            probeRow: `| ${vendor} | \`${res.status}\` | ${blockReason} | ${fetchUrl} |`,
          };
        }

        if (!geminiApiKey) {
          return {
            url,
            vendor,
            targetModels,
            probeRow: `| ${vendor} | \`${res.status}\` | Anchored (No Gemini Key) | ${fetchUrl} |`,
          };
        }

        const cacheKey = extractionCache
          ? buildExtractionCacheKey({ url: fetchUrl, model: geminiModel, targetModels, cleanText })
          : '';
        const cachedEntry = cacheKey && !bypassCache ? extractionCache.entries[cacheKey] : null;
        if (cachedEntry && isExtractionCacheEntryReusable(cachedEntry, { catalog, targetModels, nowMs })) {
          return {
            url,
            fetchUrl,
            vendor,
            targetModels,
            cleanText,
            extracted: cachedEntry.extracted,
            cacheHit: true,
            probeRow: `| ${vendor} | \`${res.status}\` | Parsed (${cachedEntry.extracted.models.length} models, cached) | ${fetchUrl} |`,
          };
        }

        return {
          url,
          fetchUrl,
          status: res.status,
          vendor,
          targetModels,
          cleanText,
          cacheKey,
          needsGemini: true,
        };
      } catch (err) {
        const reason = sanitizeSingleLine(err?.message ?? String(err), 160);
        return {
          url,
          vendor,
          targetModels,
          alert: `[${vendor}] ${reason}: ${url}`,
          probeRow: `| ${vendor} | \`ERR\` | ${sanitizeSingleLine(reason, 64)} | ${url} |`,
        };
      }
    })
  );

  const litellmTask = (async () => {
    try {
      const res = await fetchWithRetry(
        fetchImpl,
        LITELLM_URL,
        {},
        { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 12_000 }
      );
      if (res.ok) return { map: parseLiteLlmRates(await res.json()), alert: null };
      return { map: new Map(), alert: `[LiteLLM] http_${res.status}: ${LITELLM_URL}` };
    } catch (err) {
      return { map: new Map(), alert: `[LiteLLM] unreachable: ${err?.message ?? err}` };
    }
  })();

  const openrouterTask = (async () => {
    try {
      const res = await fetchWithRetry(
        fetchImpl,
        OPENROUTER_URL,
        {},
        { retries: Math.min(1, fetchRetries), baseDelayMs: fetchRetryDelayMs, timeoutMs: 12_000 }
      );
      if (res.ok) return { map: parseOpenRouterRates(await res.json()), alert: null };
      return { map: new Map(), alert: `[OpenRouter] http_${res.status}: ${OPENROUTER_URL}` };
    } catch (err) {
      return { map: new Map(), alert: `[OpenRouter] unreachable: ${err?.message ?? err}` };
    }
  })();

  const [hostOut, fetchedVendorResults, litellmOut, openrouterOut] = await Promise.all([
    hostTask,
    vendorTasks,
    litellmTask,
    openrouterTask,
  ]);

  // 仅对未命中缓存的官网页串行调用 Gemini 提取，避开突发并发大输入触发 503 限流
  const vendorResults = [];
  for (const item of fetchedVendorResults) {
    if (!item.needsGemini) {
      vendorResults.push(item);
      continue;
    }
    try {
      const extracted = await extractPricesWithGemini({
        url: item.fetchUrl,
        vendor: item.vendor,
        cleanText: item.cleanText,
        targetModels: item.targetModels,
        apiKey: geminiApiKey,
        model: geminiModel,
        fetchImpl,
        nowMs,
        retryBaseDelayMs: fetchRetryDelayMs === 0 ? 0 : 2000,
      });

      if (!extracted.pageParsedOk) {
        vendorResults.push({
          ...item,
          usageMetadata: extracted.__usageMetadata ?? null,
          calledGemini: true,
          alert: `[${item.vendor}] gemini_parse_unconfirmed: ${item.fetchUrl}`,
          probeRow: `| ${item.vendor} | \`${item.status}\` | Parse Low Confidence | ${item.fetchUrl} |`,
        });
        continue;
      }

      if (extractionCache && item.cacheKey) {
        extractionCache.entries[item.cacheKey] = {
          url: item.fetchUrl,
          model: geminiModel,
          cachedAtMs: nowMs,
          extracted: { pageParsedOk: true, notes: extracted.notes ?? '', models: extracted.models },
        };
        extractionCacheDirty = true;
      }

      vendorResults.push({
        ...item,
        extracted,
        usageMetadata: extracted.__usageMetadata ?? null,
        calledGemini: true,
        probeRow: `| ${item.vendor} | \`${item.status}\` | Parsed (${extracted.models.length} models) | ${item.fetchUrl} |`,
      });
    } catch (err) {
      const reason = sanitizeSingleLine(err?.message ?? String(err), 160);
      vendorResults.push({
        ...item,
        alert: `[${item.vendor}] ${reason}: ${item.fetchUrl}`,
        probeRow: `| ${item.vendor} | \`ERR\` | ${sanitizeSingleLine(reason, 64)} | ${item.fetchUrl} |`,
      });
    }
  }

  let antigravityHost = hostOut.antigravityHost;
  if (hostSnapshotPath) {
    antigravityHost = mergeLiveHostSnapshot(antigravityHost, JSON.parse(await readFile(hostSnapshotPath, 'utf8')));
  }
  probeRows.push(...hostOut.probeRows);
  pageAlerts.push(...hostOut.pageAlerts);

  const officialByKey = new Map();
  const officialOwnedKeys = new Set();
  const discoveredOfficialNewModels = [];
  const filteredNonHostModels = [];
  const seenNewModels = new Set();
  const geminiUsage = {
    model: geminiModel, calls: 0, cacheHits: 0, hasUsage: false,
    promptTokens: 0, thoughtsTokens: 0, outputTokens: 0, totalTokens: 0,
  };
  const knownAliasSet = new Set(
    [
      ...Object.keys(catalog.prices ?? {}).map((k) => normalizeUpstreamModelKey(k)),
      ...Object.keys(catalog.aliases ?? {}).map((k) => normalizeUpstreamModelKey(k)),
      ...Object.values(catalog.names ?? {}).map((v) => normalizeUpstreamModelKey(v)),
      ...Object.keys(catalog.prices ?? {}).flatMap((k) =>
        (CATALOG_TO_UPSTREAM_ALIASES[k] ?? []).map((alias) => normalizeUpstreamModelKey(alias))
      ),
    ].filter(Boolean)
  );
  for (const existing of [...knownAliasSet]) {
    for (const v of expandCanonicalVariants(existing)) {
      knownAliasSet.add(v);
    }
  }

  for (const vr of vendorResults) {
    if (vr.probeRow) probeRows.push(vr.probeRow);
    if (vr.alert) pageAlerts.push(vr.alert);
    if (vr.cacheHit) geminiUsage.cacheHits++;
    if (vr.calledGemini) {
      geminiUsage.calls++;
      if (vr.usageMetadata) {
        if (vr.usageMetadata.model) geminiUsage.model = vr.usageMetadata.model;
        if (vr.usageMetadata.hasTokens !== false) {
          geminiUsage.hasUsage = true;
          geminiUsage.promptTokens += vr.usageMetadata.promptTokenCount;
          geminiUsage.thoughtsTokens += vr.usageMetadata.thoughtsTokenCount;
          geminiUsage.outputTokens += vr.usageMetadata.candidatesTokenCount;
          geminiUsage.totalTokens += vr.usageMetadata.totalTokenCount;
        }
      }
    }
    if (!vr.extracted || !Array.isArray(vr.extracted.models)) continue;

    const targetKeySet = new Set(vr.targetModels.map((m) => m.key));
    for (const item of vr.extracted.models) {
      const enrichedItem = {
        ...item,
        evidenceVerified: verifyOfficialEvidence(vr.cleanText, item),
        ...(item.hasContextTiers ? { tierEvidenceVerified: verifyOfficialTierEvidence(vr.cleanText, item) } : {}),
        ...(item.promoValidUntil ? { promoEvidenceVerified: verifyOfficialPromoEvidence(vr.cleanText, item) } : {}),
      };
      const normName = normalizeUpstreamModelKey(enrichedItem.officialModelName);
      const normVariants = new Set(expandCanonicalVariants(normName));
      const ownedKey =
        (enrichedItem.catalogKey && targetKeySet.has(enrichedItem.catalogKey) ? enrichedItem.catalogKey : null) ??
        vr.targetModels.find((m) => {
          const candidateKeys = [m.key, m.displayName, ...(CATALOG_TO_UPSTREAM_ALIASES[m.key] ?? [])];
          return candidateKeys.some((cand) => {
            const candNorm = normalizeUpstreamModelKey(cand);
            return Boolean(candNorm) && normVariants.has(candNorm);
          });
        })?.key ??
        null;
      const fallbackCatalogKey =
        !ownedKey && enrichedItem.catalogKey && catalog.prices?.[enrichedItem.catalogKey]
          ? enrichedItem.catalogKey
          : null;
      const _matchedKey = ownedKey ?? fallbackCatalogKey;

      const canonicalNewKey = canonicalCatalogKeyForNewModel(normName) || normName;
      if (ownedKey) {
        if (!officialByKey.has(ownedKey) || !officialOwnedKeys.has(ownedKey) || enrichedItem.catalogKey === ownedKey) {
          officialByKey.set(ownedKey, enrichedItem);
          officialOwnedKeys.add(ownedKey);
        }
      } else if (fallbackCatalogKey) {
        // 严禁非归属页覆盖已有归属页提取的报价，仅当目标模型无明确归属页且尚未命中时兜底
        if (!officialByKey.has(fallbackCatalogKey) && !trackedOwnerUrlByKey.has(fallbackCatalogKey)) {
          officialByKey.set(fallbackCatalogKey, enrichedItem);
        }
      } else if (
        normName &&
        MODERN_RADAR_MODEL_RE.test(normName) &&
        !IGNORED_RADAR_SUFFIX_RE.test(normName) &&
        ![...normVariants].some((v) => knownAliasSet.has(v)) &&
        !seenNewModels.has(canonicalNewKey)
      ) {
        seenNewModels.add(canonicalNewKey);
        if (filterByAntigravityHost) {
          if (!antigravityHost) continue;
          const inHost = [...normVariants].some((v) => antigravityHost.keys.has(v));
          if (!inHost) {
            const allowAggressiveGoogle =
              autoStageGoogleWithoutHost && vr.vendor === 'Google' && /^gemini-/i.test(canonicalNewKey);
            if (!allowAggressiveGoogle) {
              filteredNonHostModels.push(normName);
              continue;
            }
            discoveredOfficialNewModels.push({ vendor: vr.vendor, url: vr.url, item: enrichedItem, hostListed: false });
            continue;
          }
        }
        discoveredOfficialNewModels.push({ vendor: vr.vendor, url: vr.url, item: enrichedItem, hostListed: true });
      }
    }
  }

  if (extractionCache && extractionCacheDirty) {
    await saveExtractionCache(cachePath, extractionCache, nowMs).catch(() => {});
  }

  const litellmMap = litellmOut.map;
  if (litellmOut.alert) pageAlerts.push(litellmOut.alert);

  // OpenRouter 仅作四源对比矩阵展示参考，不参与共识门禁；不可达时降级为非阻塞提示
  const openrouterMap = openrouterOut.map;
  if (openrouterOut.alert) advisoryAlerts.push(openrouterOut.alert);

  // 4. 共识门禁逐一评估
  const greenUpdates = [];
  const yellowItems = [];
  for (const key of trackedKeys) {
    const evaluation = evaluateModelConsensus({
      key,
      localEntry: catalog.prices[key],
      official: officialByKey.get(key) ?? null,
      litellm: lookupUpstreamForCatalogKey(key, litellmMap),
      openrouter: lookupUpstreamForCatalogKey(key, openrouterMap),
      nowMs,
    });
    if (evaluation.status === 'green') greenUpdates.push(evaluation);
    else if (evaluation.status === 'yellow') yellowItems.push(evaluation);
  }

  // 新模型雷达（启用宿主白名单过滤时仅追踪 Antigravity 官方文档已接入的现代模型，忽略纯外部模型）
  const newModelsRadar = [];
  const stagedNewModels = [];
  for (const entry of discoveredOfficialNewModels) {
    const id = normalizeUpstreamModelKey(entry.item.officialModelName);
    const litellm = lookupUpstreamByNormalizedId(id, litellmMap);
    const openrouter = lookupUpstreamByNormalizedId(id, openrouterMap);
    const staging = evaluateNewModelStagingCandidate({
      id,
      vendor: entry.vendor,
      url: entry.url,
      official: entry.item,
      litellm,
      openrouter,
      nowMs,
    });
    if (staging.stageable) {
      stagedNewModels.push(staging);
    } else if (filterByAntigravityHost && entry.hostListed === false) {
      filteredNonHostModels.push(id);
      continue;
    }
    if (filterByAntigravityHost && staging.stageable) {
      continue;
    }
    newModelsRadar.push({
      model: id,
      vendor: entry.vendor,
      url: entry.url,
      official: entry.item,
      litellm,
      openrouter,
      consensusReady: staging.stageable,
      stagedCatalogKey: staging.catalogKey,
      note: staging.stageable
        ? `双源共识通过：已自动预入库 \`${staging.catalogKey}\`（含衍生别名）供 PR 审阅合入；请确认是否纳入 activeModels`
        : `官网发现未入库现代模型（${staging.reasons.join('；')}）`,
    });
  }

  // Antigravity 消费级宿主模型反向对账：若官网 models.md 已上线但厂商定价页未提取到，主动推送黄灯告警
  if (filterByAntigravityHost && antigravityHost) {
    const discoveredKeySet = new Set();
    for (const entry of discoveredOfficialNewModels) {
      const norm = normalizeUpstreamModelKey(entry.item.officialModelName);
      if (!norm) continue;
      const canonical = canonicalCatalogKeyForNewModel(norm);
      for (const variant of [norm, canonical, ...expandCanonicalVariants(norm), ...expandCanonicalVariants(canonical)]) {
        if (variant) discoveredKeySet.add(variant);
      }
    }
    for (const hostInfo of antigravityHost.models.values()) {
      if (hostInfo.consumerActive !== true) continue;
      const hostVariants = [hostInfo.key, ...expandCanonicalVariants(hostInfo.key)];
      const alreadyTracked = hostVariants.some((v) => knownAliasSet.has(v));
      const alreadyDiscovered = hostVariants.some((v) => discoveredKeySet.has(v));
      if (!alreadyTracked && !alreadyDiscovered) {
        newModelsRadar.push({
          model: hostInfo.key,
          vendor: 'Antigravity',
          url: antigravityModelsUrl,
          official: null,
          litellm: lookupUpstreamByNormalizedId(hostInfo.key, litellmMap),
          openrouter: lookupUpstreamByNormalizedId(hostInfo.key, openrouterMap),
          consensusReady: false,
          stagedCatalogKey: hostInfo.key,
          note: `Antigravity 官网 models.md 已上线消费级模型 ${hostInfo.displayName}，但厂商定价页未提取到对应报价，需人工补充定价`,
        });
      }
    }
  }

  const expiring = collectExpiringIntervals(catalog, nowMs);
  const displayNameDrifts = antigravityHost
    ? detectDisplayNameDrift(catalog, antigravityHost, { rawVariants: RAW_RESPONSE_MODEL_VARIANTS })
    : [];

  const canSyncHostActiveModels = Boolean(
    filterByAntigravityHost && antigravityHost && pageAlerts.length === 0
  );
  const previewActiveList = Array.isArray(catalog.activeModels) ? [...catalog.activeModels] : [];
  if (canSyncHostActiveModels && stagedNewModels.length > 0) {
    for (const candidate of stagedNewModels) {
      if (antigravityHost.consumerKeys.has(candidate.catalogKey) && !previewActiveList.includes(candidate.catalogKey)) {
        previewActiveList.push(candidate.catalogKey);
      }
    }
  }
  const activeModelsSync = canSyncHostActiveModels
    ? syncActiveModelsWithHostCatalog(
        { ...catalog, activeModels: previewActiveList },
        antigravityHost,
        { mutate: false, nowMs }
      )
    : { changed: false, added: [], removed: [] };

  let filesModified = false;
  if (writeMode && (greenUpdates.length > 0 || stagedNewModels.length > 0 || activeModelsSync.changed || displayNameDrifts.length > 0)) {
    const todayDate = new Date(nowMs).toISOString().slice(0, 10);
    for (const item of greenUpdates) applyVerifiedPriceUpdate(catalog, item.key, item.proposed, nowMs, { bumpVersion: false });
    if (stagedNewModels.length > 0) {
      applyStagedNewModels(catalog, stagedNewModels, nowMs, {
        bumpVersion: false,
        promoteActiveKeys: filterByAntigravityHost && antigravityHost ? antigravityHost.consumerKeys : null,
      });
    }
    if (displayNameDrifts.length > 0) applyDisplayNameDrifts(catalog, displayNameDrifts);
    if (canSyncHostActiveModels) syncActiveModelsWithHostCatalog(catalog, antigravityHost, { mutate: true, nowMs });
    catalog.pricingVersion = bumpCatalogVersion(catalog.pricingVersion, todayDate);
    catalog.pricingUpdatedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
    await writeFile(catalogPath, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
    const feed = buildPricingFeed(catalog);
    await writeFile(feedPath, JSON.stringify(feed, null, 2) + '\n', 'utf8');
    filesModified = true;
  }

  // 6. 决策分流：no_change / green_auto_merge / yellow_needs_review / fetch_failed
  let decision = 'no_change';
  const unapprovedNewModels = filterByAntigravityHost ? newModelsRadar.length > 0 : (newModelsRadar.length > 0 || stagedNewModels.length > 0);
  if (yellowItems.length > 0 || expiring.length > 0 || unapprovedNewModels || displayNameDrifts.length > 0) {
    decision = 'yellow_needs_review';
  } else if (greenUpdates.length > 0 || (filterByAntigravityHost && (stagedNewModels.length > 0 || activeModelsSync.changed))) {
    decision = 'green_auto_merge';
  } else if (pageAlerts.length > 0) {
    decision = 'fetch_failed';
  }

  const summaryLines = buildPricingWatchSummary({
    decision,
    geminiApiKey,
    geminiUsage,
    greenUpdates,
    stagedNewModels,
    activeModelsSync, displayNameDrifts,
    filterByAntigravityHost,
    filteredNonHostModels,
    yellowItems,
    newModelsRadar,
    expiring,
    probeRows,
    pageAlerts,
    advisoryAlerts,
    formatThresholdTag,
  });

  const report = {
    decision, filesModified, geminiEnabled: Boolean(geminiApiKey), geminiUsage,
    filterByAntigravityHost, filteredNonHostModels, greenUpdates, stagedNewModels,
    activeModelsSync, displayNameDrifts, yellowItems, newModelsRadar, expiring, pageAlerts, advisoryAlerts,
    summaryMarkdown: summaryLines.join('\n'),
  };

  if (reportPath) {
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  return report;
}


async function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const filterByAntigravityHost = !args.includes('--no-host-filter');
  const bypassCache = args.includes('--bypass-cache');
  const cachePathIdx = args.indexOf('--cache-path');
  const cachePath = cachePathIdx >= 0 ? (args[cachePathIdx + 1] ?? '') : undefined;
  const hostSnapIdx = args.indexOf('--host-snapshot');
  const hostSnapshotPath = hostSnapIdx >= 0 ? (args[hostSnapIdx + 1] ?? '') : '';
  const report = await runAutoUpdatePricing({
    write,
    filterByAntigravityHost,
    ...(cachePath ? { cachePath } : {}),
    ...(hostSnapshotPath ? { hostSnapshotPath } : {}),
    bypassCache,
  });
  console.log(report.summaryMarkdown);
  if (process.env.GITHUB_OUTPUT) {
    const { appendFile } = await import('node:fs/promises');
    const lines = [
      `decision=${report.decision}`,
      `files_modified=${report.filesModified ? 'true' : 'false'}`,
      `has_alert=${report.decision === 'yellow_needs_review' || report.decision === 'fetch_failed' ? 'true' : 'false'}`,
      `green_count=${report.greenUpdates.length}`,
      `staged_new_count=${report.stagedNewModels.length}`,
      `yellow_count=${report.yellowItems.length + report.newModelsRadar.length}`,
    ];
    await appendFile(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n', 'utf8');
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, report.summaryMarkdown + '\n', 'utf8');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err?.stack ?? err?.message ?? String(err));
    process.exitCode = 1;
  });
}
