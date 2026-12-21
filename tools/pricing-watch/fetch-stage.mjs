import { buildExtractionCacheKey, isExtractionCacheEntryReusable } from './cache-and-report.mjs';
import { LITELLM_URL, OPENROUTER_URL, VENDOR_CONTENT_ANCHORS } from './constants.mjs';
import {
  buildMarkdownFallbackUrl,
  detectBlockedOrEmptyPage,
  extractCleanPricingText,
  fetchWithRetry,
  parseAntigravityHostModels,
} from './fetch-and-evidence.mjs';
import { parseLiteLlmRates, parseOpenRouterRates } from './upstream-and-consensus.mjs';

export function sanitizeSingleLine(raw, maxLen = 64) {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '/')
    .trim()
    .slice(0, maxLen);
}

export async function fetchAntigravityHostCatalog({
  filterByAntigravityHost,
  fetchImpl,
  antigravityModelsUrl,
  antigravityEnterpriseUrl,
  fetchRetries,
  fetchRetryDelayMs,
}) {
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
        { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 15_000 },
      ),
      fetchWithRetry(
        fetchImpl,
        antigravityEnterpriseUrl,
        {
          headers: { 'User-Agent': 'GravityBox-PricingWatch/1.4 (+https://github.com/Enzoo404/gravitybox)' },
        },
        { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 15_000 },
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
        hostProbeRows.push(
          `| Antigravity | \`${modelsRes.status}\` | http_${modelsRes.status} | ${antigravityModelsUrl} |`,
        );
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
        hostProbeRows.push(
          `| Antigravity Enterprise | \`${enterpriseRes.status}\` | http_${enterpriseRes.status} | ${antigravityEnterpriseUrl} |`,
        );
      } else {
        enterpriseMd = await enterpriseRes.text();
        hostProbeRows.push(
          `| Antigravity Enterprise | \`${enterpriseRes.status}\` | Loaded | ${antigravityEnterpriseUrl} |`,
        );
      }
    }

    if (modelsOk) {
      const parsedHost = parseAntigravityHostModels(modelsMd, enterpriseMd);
      if (!parsedHost || parsedHost.models.size === 0) {
        hostPageAlerts.push(`[Antigravity Docs] host_table_empty: ${antigravityModelsUrl}`);
        hostProbeRows.push(`| Antigravity | \`${modelsStatus}\` | host_table_empty | ${antigravityModelsUrl} |`);
      } else if (parsedHost.malformedKeys.length > 0) {
        hostPageAlerts.push(
          `[Antigravity Docs] host_table_malformed_keys (${parsedHost.malformedKeys.slice(0, 3).join(', ')}): ${antigravityModelsUrl}`,
        );
        hostProbeRows.push(
          `| Antigravity | \`${modelsStatus}\` | host_table_malformed (${parsedHost.malformedKeys.length}) | ${antigravityModelsUrl} |`,
        );
      } else {
        parsedHostOut = parsedHost;
        hostProbeRows.push(
          `| Antigravity | \`${modelsStatus}\` | Host Catalog (${parsedHost.models.size} models) | ${antigravityModelsUrl} |`,
        );
      }
    }
  } catch (err) {
    const reason = err?.message ?? String(err);
    hostPageAlerts.push(`[Antigravity Docs] ${reason}: ${antigravityModelsUrl}`);
    hostProbeRows.push(`| Antigravity | \`ERR\` | ${reason.slice(0, 48)} | ${antigravityModelsUrl} |`);
  }
  return { antigravityHost: parsedHostOut, probeRows: hostProbeRows, pageAlerts: hostPageAlerts };
}

export async function fetchVendorPricingPages({
  sourceTargets,
  fetchImpl,
  fetchRetries,
  fetchRetryDelayMs,
  geminiApiKey,
  geminiModel,
  extractionCache,
  bypassCache,
  catalog,
  nowMs,
}) {
  return Promise.all(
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
          { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 20_000 },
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
                { retries: Math.min(1, fetchRetries), baseDelayMs: fetchRetryDelayMs, timeoutMs: 20_000 },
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
    }),
  );
}

export async function fetchLiteLlmReference({ fetchImpl, fetchRetries, fetchRetryDelayMs }) {
  try {
    const res = await fetchWithRetry(
      fetchImpl,
      LITELLM_URL,
      {},
      { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 12_000 },
    );
    if (res.ok) return { map: parseLiteLlmRates(await res.json()), alert: null };
    return { map: new Map(), alert: `[LiteLLM] http_${res.status}: ${LITELLM_URL}` };
  } catch (err) {
    return { map: new Map(), alert: `[LiteLLM] unreachable: ${err?.message ?? err}` };
  }
}

export async function fetchOpenRouterReference({ fetchImpl, fetchRetries, fetchRetryDelayMs }) {
  try {
    const res = await fetchWithRetry(
      fetchImpl,
      OPENROUTER_URL,
      {},
      { retries: Math.min(1, fetchRetries), baseDelayMs: fetchRetryDelayMs, timeoutMs: 12_000 },
    );
    if (res.ok) return { map: parseOpenRouterRates(await res.json()), alert: null };
    return { map: new Map(), alert: `[OpenRouter] http_${res.status}: ${OPENROUTER_URL}` };
  } catch (err) {
    return { map: new Map(), alert: `[OpenRouter] unreachable: ${err?.message ?? err}` };
  }
}
