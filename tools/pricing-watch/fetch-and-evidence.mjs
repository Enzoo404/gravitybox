import {
  MAX_PAGE_CHARS,
  VALID_HOST_MODEL_KEY_RE,
  canonicalCatalogKeyForNewModel,
  expandCanonicalVariants,
  normalizeUpstreamModelKey,
} from './constants.mjs';

export * from './evidence-and-intervals.mjs';

const HTML_NAMED_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  '#36': '$',
};

export function decodeHtmlEntities(text) {
  return text.replace(/&(?:(nbsp|amp|lt|gt|quot|apos|#39|#36)|#(\d+));/gi, (_, named, dec) => {
    if (named) return HTML_NAMED_ENTITIES[named.toLowerCase()] ?? ' ';
    const code = Number.parseInt(dec, 10);
    return Number.isFinite(code) && code >= 32 && code < 127 ? String.fromCharCode(code) : ' ';
  });
}

/**
 * 将官方 HTML 定价页转换为保留表格边界的结构化纯文本，并在超长时优先保留含价格锚点的窗口。
 */
export function extractCleanPricingText(html, maxChars = MAX_PAGE_CHARS) {
  if (!html || typeof html !== 'string') return '';
  let stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' | ')
    .replace(/<\/(?:tr|li|p|div|section|article|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  stripped = decodeHtmlEntities(stripped);
  const lines = stripped
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/[ \t\f\v]+/g, ' ')
        .replace(/\s*\|\s*/g, ' | ')
        .trim(),
    )
    .filter((line) => line.length > 0);

  const fullText = lines.join('\n');
  if (fullText.length <= maxChars) return fullText;

  // 超长页面按价格锚点行保留上下文窗口，避免尾部模型表被一刀截断
  const anchorRe =
    /\$|\b(?:mtok|per\s+1m|1m\s+tokens|million\s+tokens|input|output|cached|cache|context|200k|gemini|claude|gpt)\b/i;
  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    if (anchorRe.test(lines[i])) {
      const start = Math.max(0, i - 2);
      const end = Math.min(lines.length - 1, i + 4);
      for (let j = start; j <= end; j++) {
        // 上下文补全行过长时不纳入，避免单行大段落挤占或阻断后续真实价格行
        if (j !== i && lines[j].length > 500) continue;
        keep[j] = 1;
      }
    }
  }

  const chunks = [];
  let total = 0;
  let inGap = false;
  for (let i = 0; i < lines.length; i++) {
    if (!keep[i]) {
      inGap = true;
      continue;
    }
    const remaining = maxChars - total;
    if (remaining <= 32) break;
    let next = lines[i];
    if (next.length + 1 > remaining) {
      if (anchorRe.test(next)) {
        next = next.slice(0, remaining - 1);
      } else {
        inGap = true;
        continue;
      }
    }
    if (inGap && chunks.length > 0 && remaining > 5) {
      chunks.push('...');
      total += 4;
    }
    inGap = false;
    chunks.push(next);
    total += next.length + 1;
  }
  return chunks.join('\n');
}

export function detectBlockedOrEmptyPage(html, cleanText, rule) {
  if (/Just a moment|cf-browser-verification|Enable JavaScript and cookies to continue/i.test(html)) {
    return 'anti_bot_challenge';
  }
  if (cleanText.length < 250) {
    return 'empty_or_csr_shell';
  }
  if (rule && !rule.anchor.test(cleanText)) {
    return 'anchor_missing';
  }
  return null;
}

/**
 * 为 CSR 空壳文档页生成同路径 `.md` 回退地址（例如 aistudio.google.com/docs/pricing -> pricing.md）。
 */
export function buildMarkdownFallbackUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname.endsWith('.md')) return null;
    const basePath = parsed.pathname.replace(/\/+$/, '');
    if (!basePath) return null;
    parsed.pathname = `${basePath}.md`;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

export function stripMarkdownTableCell(rawCell) {
  return String(rawCell ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\\([*_`~])/g, '$1')
    .replace(/[*†‡]+/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function fetchWithRetry(
  fetchImpl,
  url,
  init = {},
  { retries = 2, baseDelayMs = 250, timeoutMs = 20_000 } = {},
) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const attemptInit = timeoutMs > 0 && !init?.signal ? { ...init, signal: AbortSignal.timeout(timeoutMs) } : init;
      const res = await fetchImpl(url, attemptInit);
      const retryableStatus = res.status === 408 || res.status === 429 || res.status >= 500;
      if (!retryableStatus || attempt === retries) {
        return res;
      }
      if (baseDelayMs > 0) {
        await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
      }
    } catch (err) {
      lastError = err;
      if (attempt === retries) throw err;
      if (baseDelayMs > 0) {
        await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
      }
    }
  }
  throw lastError ?? new Error(`Fetch failed for ${url}`);
}

export function parseAntigravityHostModels(modelsMd, enterpriseMd = '') {
  const hostModels = new Map();
  const keys = new Set();
  const consumerKeys = new Set();
  const malformedKeys = [];

  const registerKeyVariants = (rawId, isConsumer) => {
    const norm = normalizeUpstreamModelKey(rawId);
    if (!norm || /^orchestrator\b/i.test(norm)) return null;
    const canonical = canonicalCatalogKeyForNewModel(norm);
    if (!VALID_HOST_MODEL_KEY_RE.test(canonical)) {
      if (!malformedKeys.includes(canonical)) malformedKeys.push(canonical);
      return null;
    }
    for (const variant of [norm, canonical, ...expandCanonicalVariants(norm), ...expandCanonicalVariants(canonical)]) {
      if (variant) keys.add(variant);
    }
    if (isConsumer) {
      consumerKeys.add(canonical);
    }
    return canonical;
  };

  const parseMarkdownSectionTable = (mdText, sectionHeaderRe) => {
    const text = String(mdText ?? '');
    if (!text) return { headers: [], rows: [] };
    const lines = text.split(/\r?\n/);
    let inSection = false;
    let headers = [];
    const rows = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^#{1,2}\s+/.test(trimmed)) {
        if (sectionHeaderRe.test(trimmed)) {
          inSection = true;
          continue;
        }
        if (inSection) break;
      }
      if (!inSection || !trimmed.startsWith('|')) continue;
      const cells = trimmed
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => c.trim());
      if (cells.length < 2) continue;
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      if (headers.length === 0 && /^model$/i.test(stripMarkdownTableCell(cells[0]))) {
        headers = cells.map((c) => stripMarkdownTableCell(c));
        continue;
      }
      rows.push(cells);
    }
    return { headers, rows };
  };

  const modelsTable = parseMarkdownSectionTable(modelsMd, /^##\s+Reasoning\s+model\b/i);
  const modelsEnterpriseIdx =
    modelsTable.headers.length >= 2 ? modelsTable.headers.findIndex((h) => /\benterprise\b/i.test(h)) : 4;
  const modelsConsumerIndices =
    modelsTable.headers.length >= 2
      ? modelsTable.headers
          .map((h, idx) => ({ h, idx }))
          .filter(
            ({ h, idx }) =>
              idx >= 1 &&
              idx !== modelsEnterpriseIdx &&
              !/\b(?:note|notes|context|window|identifier|cli|api)\b/i.test(h),
          )
          .map(({ idx }) => idx)
      : [1, 2, 3];

  for (const cells of modelsTable.rows) {
    const label = stripMarkdownTableCell(cells[0]);
    if (!label || /^orchestrator\b/i.test(label)) continue;
    const tierCols = modelsConsumerIndices.map((idx) => cells[idx] ?? '');
    const enterpriseCol = modelsEnterpriseIdx >= 0 ? (cells[modelsEnterpriseIdx] ?? '') : '';
    const consumerActive = tierCols.some((c) => c.includes('✅'));
    const enterpriseActive = enterpriseCol.includes('✅');
    if (!consumerActive && !enterpriseActive) continue;
    const canonical = registerKeyVariants(label, consumerActive);
    if (!canonical) continue;
    hostModels.set(canonical, {
      key: canonical,
      displayName: label,
      consumerActive,
      enterpriseActive,
      source: 'models.md',
    });
  }

  const enterpriseTable = parseMarkdownSectionTable(enterpriseMd, /^##\s+Supported\s+models\b/i);
  const entIdIdx =
    enterpriseTable.headers.length >= 2
      ? (() => {
          const hit = enterpriseTable.headers.findIndex((h) => /\b(?:identifier|cli|api)\b/i.test(h));
          return hit >= 1 ? hit : 1;
        })()
      : 1;
  const entFlagIdx =
    enterpriseTable.headers.length >= 2
      ? (() => {
          const hit = enterpriseTable.headers.findIndex((h) => /\benterprise\b/i.test(h));
          return hit >= 1 ? hit : enterpriseTable.headers.length - 1;
        })()
      : 2;

  for (const cells of enterpriseTable.rows) {
    const label = stripMarkdownTableCell(cells[0]);
    if (!label || /^orchestrator\b/i.test(label)) continue;
    const enterpriseCol = cells[entFlagIdx] ?? '';
    const enterpriseActive = enterpriseCol.includes('✅');
    const idRaw = String(cells[entIdIdx] ?? '').replace(/\\([*_`])/g, '$1');
    const idMatch = idRaw.match(/`([^`]+)`/);
    let cleanedId = idMatch?.[1] ?? '';
    if (cleanedId) {
      const trailingEffortSuffixRe =
        /-(?:<level>|tiered|extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|max|thinking)$/i;
      while (trailingEffortSuffixRe.test(cleanedId)) {
        cleanedId = cleanedId.replace(trailingEffortSuffixRe, '');
      }
      cleanedId = cleanedId.replace(/-preview$/i, '').trim();
    }
    const existing =
      hostModels.get(canonicalCatalogKeyForNewModel(normalizeUpstreamModelKey(label))) ??
      (cleanedId ? hostModels.get(canonicalCatalogKeyForNewModel(normalizeUpstreamModelKey(cleanedId))) : undefined);
    const isConsumer = Boolean(existing?.consumerActive);
    if (!enterpriseActive && !isConsumer) continue;
    const canonical = registerKeyVariants(label, isConsumer);
    if (cleanedId) {
      registerKeyVariants(cleanedId, isConsumer);
      if (idMatch[1].trim() !== cleanedId) {
        registerKeyVariants(idMatch[1].replace(/-(?:<level>)$/i, '').trim(), isConsumer);
      }
    }
    if (canonical && !hostModels.has(canonical)) {
      hostModels.set(canonical, {
        key: canonical,
        displayName: label,
        consumerActive: isConsumer,
        enterpriseActive,
        source: 'enterprise.md',
      });
    }
  }

  return { models: hostModels, keys, consumerKeys, malformedKeys };
}

/**
 * 将本地脱敏的 live-ide-models.json 快照并入 Antigravity 宿主清单，仅读取模型 id/display_name/disabled。
 */
export function mergeLiveHostSnapshot(antigravityHost, snapshot) {
  const base = antigravityHost ?? {
    models: new Map(),
    keys: new Set(),
    consumerKeys: new Set(),
    malformedKeys: [],
  };
  const rawModels = Array.isArray(snapshot?.models)
    ? snapshot.models
    : Array.isArray(snapshot)
      ? snapshot
      : [];
  const trailingEffortSuffixRe =
    /-(?:<level>|tiered|extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|max|thinking)$/i;

  for (const item of rawModels) {
    if (!item || typeof item !== 'object' || item.disabled === true) continue;
    const rawId = String(item.id ?? item.model_id ?? item.modelId ?? '').trim();
    if (!rawId || /^MODEL_PLACEHOLDER_/i.test(rawId) || /^orchestrator\b/i.test(rawId)) continue;
    let cleaned = rawId;
    while (trailingEffortSuffixRe.test(cleaned)) {
      cleaned = cleaned.replace(trailingEffortSuffixRe, '');
    }
    cleaned = cleaned.replace(/-preview$/i, '').trim();
    const norm = normalizeUpstreamModelKey(cleaned);
    if (!norm || /^orchestrator\b/i.test(norm) || /^gemini-pro-orchestrator\b/i.test(norm)) continue;
    const canonical = canonicalCatalogKeyForNewModel(norm);
    if (!VALID_HOST_MODEL_KEY_RE.test(canonical)) continue;
    for (const variant of [norm, canonical, ...expandCanonicalVariants(norm), ...expandCanonicalVariants(canonical)]) {
      if (variant) base.keys.add(variant);
    }
    base.consumerKeys.add(canonical);
    const cleanDisp = String(item.display_name ?? item.displayName ?? '')
      .replace(/\s*\([^)]*\)\s*$/, '')
      .trim();
    if (!base.models.has(canonical)) {
      base.models.set(canonical, {
        key: canonical,
        displayName: cleanDisp || canonical,
        consumerActive: true,
        enterpriseActive: false,
        source: 'live-snapshot',
      });
    } else if (cleanDisp && cleanDisp.toLowerCase() !== canonical.toLowerCase()) {
      const existing = base.models.get(canonical);
      if (existing && existing.displayName !== cleanDisp) {
        base.models.set(canonical, { ...existing, displayName: cleanDisp, source: 'live-snapshot' });
      }
    }
  }
  return base;
}
