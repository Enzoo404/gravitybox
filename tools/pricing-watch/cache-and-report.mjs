import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  EXTRACTION_CACHE_PROMO_MARGIN_MS,
  EXTRACTION_CACHE_TTL_MS,
  EXTRACTION_CACHE_VERSION,
  RETIRED_EXPIRY_CUTOFF_MS,
  WARN_HORIZON_MS,
  normalizeIsoDateOnly,
} from './constants.mjs';
import { isTrackedCanonicalModel } from './fetch-and-evidence.mjs';

export function stripVolatileSummaryLines(markdown) {
  return String(markdown ?? '')
    .replace(/^(- \*\*Gemini Flash Extraction\*\*: enabled \(`[^`]+`).*\)$/gm, '$1)')
    .replace(/(\|\s*Parsed \(\d+ models), cached(\)\s*\|)/g, '$1$2')
    .trimEnd();
}

export function buildExtractionCacheKey({ url, model, targetModels, cleanText }) {
  const payload = JSON.stringify({
    v: EXTRACTION_CACHE_VERSION,
    url: String(url ?? ''),
    model: String(model ?? ''),
    targets: (targetModels ?? []).map((m) => `${m.key}:${m.displayName}`).sort(),
    cleanText: String(cleanText ?? ''),
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function isExtractionCacheEntryReusable(entry, { catalog, targetModels, nowMs }) {
  if (!entry || typeof entry !== 'object') return false;
  if (!entry.extracted || entry.extracted.pageParsedOk !== true || !Array.isArray(entry.extracted.models)) {
    return false;
  }
  const cachedAtMs = Number(entry.cachedAtMs);
  if (!Number.isFinite(cachedAtMs) || nowMs < cachedAtMs || nowMs - cachedAtMs >= EXTRACTION_CACHE_TTL_MS) {
    return false;
  }
  for (const m of entry.extracted.models) {
    const promoDate = normalizeIsoDateOnly(m?.promoValidUntil);
    if (!promoDate) continue;
    const promoEndMs = Date.parse(`${promoDate}T23:59:59Z`);
    if (Number.isFinite(promoEndMs) && promoEndMs <= nowMs + EXTRACTION_CACHE_PROMO_MARGIN_MS) {
      return false;
    }
  }
  for (const target of targetModels ?? []) {
    const priceEntry = catalog?.prices?.[target.key];
    const intervals = Array.isArray(priceEntry)
      ? priceEntry
      : Array.isArray(priceEntry?.intervals)
        ? priceEntry.intervals
        : [];
    for (const iv of intervals) {
      const fromMs = iv?.validFrom ? Date.parse(iv.validFrom) : NaN;
      if (Number.isFinite(fromMs) && fromMs > cachedAtMs && fromMs <= nowMs + EXTRACTION_CACHE_PROMO_MARGIN_MS) {
        return false;
      }
      const untilMs = iv?.validUntil ? Date.parse(iv.validUntil) : NaN;
      if (
        Number.isFinite(untilMs) &&
        untilMs >= cachedAtMs - 86_400_000 &&
        untilMs <= nowMs + EXTRACTION_CACHE_PROMO_MARGIN_MS
      ) {
        return false;
      }
    }
  }
  return true;
}

export async function loadExtractionCache(cachePath) {
  if (!cachePath) return { schema: EXTRACTION_CACHE_VERSION, entries: {} };
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8'));
    if (parsed && parsed.schema === EXTRACTION_CACHE_VERSION && parsed.entries && typeof parsed.entries === 'object') {
      return parsed;
    }
  } catch {
    // 缓存缺失或损坏时安全回退为空缓存
  }
  return { schema: EXTRACTION_CACHE_VERSION, entries: {} };
}

export async function saveExtractionCache(cachePath, cache, nowMs) {
  if (!cachePath || !cache?.entries) return;
  const pruned = {};
  const maxAgeMs = EXTRACTION_CACHE_TTL_MS * 2;
  for (const [k, v] of Object.entries(cache.entries)) {
    const ts = Number(v?.cachedAtMs);
    if (Number.isFinite(ts) && nowMs - ts <= maxAgeMs) {
      pruned[k] = v;
    }
  }
  await mkdir(dirname(String(cachePath)), { recursive: true });
  await writeFile(
    cachePath,
    JSON.stringify({ schema: EXTRACTION_CACHE_VERSION, entries: pruned }, null, 2) + '\n',
    'utf8',
  );
}

export function collectExpiringIntervals(catalog, nowMs = Date.now()) {
  const expiring = [];
  const seen = new Set();
  const activeSet = new Set(catalog.activeModels ?? []);
  for (const [key, entry] of Object.entries(catalog.prices ?? {})) {
    const isActive = activeSet.has(key);
    if (!isActive && !isTrackedCanonicalModel(key, catalog)) continue;
    const intervals = Array.isArray(entry) ? entry : Array.isArray(entry?.intervals) ? entry.intervals : null;
    const items = Array.isArray(entry) ? entry : [entry, ...(entry.intervals ?? [])];
    for (const item of items) {
      const validUntil = item?.validUntil ?? item?.provenance?.validUntil;
      if (!validUntil) continue;
      const untilMs = Date.parse(validUntil);
      if (!Number.isFinite(untilMs)) continue;
      if (!isActive && nowMs - untilMs > RETIRED_EXPIRY_CUTOFF_MS) continue;
      const hasSuccessor =
        Array.isArray(intervals) &&
        intervals.some((iv) => {
          if (!iv || iv === item || !iv.validFrom) return false;
          const fromMs = Date.parse(iv.validFrom);
          return Number.isFinite(fromMs) && fromMs >= untilMs - 1000 && fromMs <= untilMs + 1000;
        });
      if (!hasSuccessor && untilMs - nowMs <= WARN_HORIZON_MS) {
        const dedupKey = `${key}\0${validUntil}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        expiring.push({ key, validUntil });
      }
    }
  }
  return expiring;
}

export function formatPriceTuple(rate) {
  if (!rate) return '—';
  const inVal = rate.input ?? rate.inputPer1M;
  const outVal = rate.output ?? rate.outputPer1M;
  const cachedVal = rate.cached ?? rate.cachedPer1M;
  const cwVal = rate.cacheWrite ?? rate.cacheWritePer1M;
  const parts = [`$${inVal} / $${outVal}`];
  if (Number.isFinite(cachedVal)) parts.push(`c:$${cachedVal}`);
  if (Number.isFinite(cwVal) && cwVal > 0) parts.push(`cw:$${cwVal}`);
  return parts.join(' ');
}

export function buildPricingWatchSummary({
  decision,
  geminiApiKey,
  geminiUsage,
  greenUpdates,
  stagedNewModels,
  activeModelsSync,
  displayNameDrifts = [],
  filterByAntigravityHost,
  filteredNonHostModels,
  yellowItems,
  newModelsRadar,
  expiring,
  probeRows,
  pageAlerts,
  advisoryAlerts,
  formatThresholdTag,
}) {
  const reviewRows = [
    ...yellowItems,
    ...newModelsRadar.map((n) => ({ ...n, key: n.model, local: null, reasons: [n.note] })),
  ].map((item) => {
    const quote = item.official?.evidenceQuote
      ? ` (${String(item.official.evidenceQuote).replace(/\|/g, '/').slice(0, 80)})`
      : '';
    return `| \`${item.key}\` | ${formatPriceTuple(item.local)} | ${formatPriceTuple(item.official)}${quote} | ${formatPriceTuple(item.litellm)} | ${formatPriceTuple(item.openrouter)} |`;
  });

  const geminiCacheSuffix = geminiUsage.cacheHits > 0 ? `, cacheHits: ${geminiUsage.cacheHits}` : '';
  const geminiTokenSummary = geminiUsage.hasUsage
    ? `, calls: ${geminiUsage.calls}${geminiCacheSuffix}, tokens: in=${geminiUsage.promptTokens.toLocaleString('en-US')} thoughts=${geminiUsage.thoughtsTokens.toLocaleString('en-US')} out=${geminiUsage.outputTokens.toLocaleString('en-US')} total=${geminiUsage.totalTokens.toLocaleString('en-US')}`
    : `, calls: ${geminiUsage.calls}${geminiCacheSuffix}`;

  return [
    '### Pricing Watch Auto-Audit Summary',
    '',
    `- **Decision**: \`${decision}\``,
    `- **Gemini Flash Extraction**: ${geminiApiKey ? `enabled (\`${geminiUsage.model}\`${geminiTokenSummary})` : 'skipped (GEMINI_API_KEY not set)'}`,
    `- **Verified Consensus Updates (Green)**: ${greenUpdates.length}`,
    `- **Auto-Staged Host Models**: ${stagedNewModels.length}`,
    ...(displayNameDrifts.length > 0 ? [`- **Display Name Drift Candidates**: ${displayNameDrifts.length}`] : []),
    ...(activeModelsSync.changed
      ? [
          `- **Active Models Sync**: +${activeModelsSync.added.length} / -${activeModelsSync.removed.length}` +
            ` (${[
              ...(activeModelsSync.added.length > 0
                ? [`promoted: ${activeModelsSync.added.map((k) => `\`${k}\``).join(', ')}`]
                : []),
              ...(activeModelsSync.removed.length > 0
                ? [`retired: ${activeModelsSync.removed.map((k) => `\`${k}\``).join(', ')}`]
                : []),
            ].join('; ')})`,
        ]
      : []),
    ...(filterByAntigravityHost ? [`- **Ignored Non-Antigravity Models**: ${filteredNonHostModels.length}`] : []),
    `- **Needs Review / Divergence / New Models (Yellow)**: ${yellowItems.length + newModelsRadar.length}`,
    `- **Expiring Promotional Intervals (<=14d)**: ${expiring.length}`,
    '',
    '| Vendor | HTTP | Status | Source URL |',
    '| :--- | :--- | :--- | :--- |',
    ...probeRows,
    '',
    ...(greenUpdates.length > 0
      ? [
          '#### Verified Consensus Updates Applied',
          '',
          '| Model | Old Rate | New Rate (Verified) | Evidence |',
          '| :--- | :--- | :--- | :--- |',
          ...greenUpdates.map(
            (g) =>
              `| \`${g.key}\` | ${formatPriceTuple(g.local)} | ${formatPriceTuple(g.proposed)} | ${String(
                g.official?.evidenceQuote ?? '',
              )
                .replace(/\|/g, '/')
                .slice(0, 100)} |`,
          ),
          '',
        ]
      : []),
    ...(stagedNewModels.length > 0
      ? [
          '#### Auto-Staged New Model Candidates (PR Ready for Review)',
          '',
          '| Catalog Key | Display Name | Staged Rate | Derived Aliases |',
          '| :--- | :--- | :--- | :--- |',
          ...stagedNewModels.map((s) => {
            const extraTag = s.proposed.contextTiers?.[0]
              ? ` (+>${formatThresholdTag(s.proposed.contextTiers[0].thresholdTokens)})`
              : s.proposed.promoSchedule
                ? ` (+promo<=${s.proposed.promoSchedule.validUntilDate})`
                : '';
            return `| \`${s.catalogKey}\` | ${s.displayName} | ${formatPriceTuple(s.proposed)}${extraTag} | ${Object.keys(s.aliases).length} |`;
          }),
          '',
        ]
      : []),
    ...(displayNameDrifts.length > 0
      ? [
          '#### Model Display Name Drift (PR Ready for Review)',
          '',
          '| Catalog Key | Old Name | New Name | Source |',
          '| :--- | :--- | :--- | :--- |',
          ...displayNameDrifts.map((d) => `| \`${d.key}\` | ${d.oldName} | ${d.newName} | ${d.source} |`),
          '',
        ]
      : []),
    ...(reviewRows.length > 0
      ? [
          '#### Needs-Review Comparison (4-Source Matrix)',
          '',
          '| Model | Local | Official (+Quote) | LiteLLM | OpenRouter |',
          '| :--- | :--- | :--- | :--- | :--- |',
          ...reviewRows,
          '',
          ...yellowItems.map((y) => `- **\`${y.key}\`**: ${y.reasons.join('；')}`),
          ...newModelsRadar.map((n) => `- **\`${n.model}\`** (新模型): ${n.note}`),
          '',
        ]
      : []),
    ...(expiring.length > 0
      ? [
          '#### Expiring Promotional Intervals',
          '',
          ...expiring.map((e) => `- \`${e.key}\`: validUntil \`${e.validUntil}\``),
          '',
        ]
      : []),
    ...(pageAlerts.length > 0 ? ['#### Upstream Fetch Alerts', '', ...pageAlerts.map((a) => `- ${a}`), ''] : []),
    ...(advisoryAlerts.length > 0
      ? ['#### Advisory Fetch Notices (Non-Blocking)', '', ...advisoryAlerts.map((a) => `- ${a}`), '']
      : []),
  ];
}
