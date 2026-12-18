import { compactBarNumber, compactDecimal, compactNumber, compactPercent, compactRate, durationText } from './hud-metric-format.js';

/**
 * HUD 数值/Token/速率/时长格式化工具与默认空指标工厂。
 */

export function isRawNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function finiteNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function finiteInt(value) {
  return Math.floor(finiteNonNeg(value));
}

/**
 * HR-11: 单调时钟毫秒值，隔离系统墙钟 NTP 校时或手动回拨/前跳对前端走表增量的干扰。
 */
export function monotonicNowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function trimFallbackTrailingZeros(text) {
  return String(text).replace(/(\d+)\.(\d*[1-9])?0+(?=[KMBkmb]?$)/g, (_m, intPart, frac) =>
    frac ? `${intPart}.${frac}` : intPart
  );
}

/**
 * 紧凑数字表示法：全端统一 3 位有效数字，并始终去除尾零。
 */
export function formatDetailCompactNumber(value, sig = 3) {
  return compactNumber(value, sig);
}

export function formatBarCompactCount(value, fallback = '0') {
  if (isRawNumber(value)) {
    return compactBarNumber(value);
  }
  if (!fallback) return '0';
  if (fallback === '—') return '—';
  const cleanedText = String(fallback).replace(/[,~\s]|tok$/gi, '');
  const parsedValue = Number(cleanedText);
  if (Number.isFinite(parsedValue) && parsedValue >= 0) {
    return compactBarNumber(parsedValue);
  }
  return trimFallbackTrailingZeros(cleanedText || fallback);
}

export function formatBarTokenCount(value, fallback) {
  if (isRawNumber(value)) {
    return `${compactBarNumber(value)} tok`;
  }
  if (!fallback) return '0 tok';
  if (fallback === '—') return '—';
  const cleanedText = String(fallback).replace(/[,~\s]|tok$/gi, '');
  const parsedValue = Number(cleanedText);
  if (Number.isFinite(parsedValue) && parsedValue >= 0) {
    return `${compactBarNumber(parsedValue)} tok`;
  }
  const normalized = trimFallbackTrailingZeros(cleanedText);
  return normalized.endsWith('tok') ? normalized : `${normalized} tok`;
}

export function formatTokenCount(value, fallback) {
  if (isRawNumber(value)) {
    return `${formatDetailCompactNumber(value)} tok`;
  }
  if (!fallback) return '0 tok';
  if (fallback === '—') return '—';
  const cleanedText = String(fallback).replace(/[,~\s]|tok$/gi, '');
  const parsedValue = Number(cleanedText);
  if (Number.isFinite(parsedValue) && parsedValue >= 0) {
    return `${formatDetailCompactNumber(parsedValue)} tok`;
  }
  const normalized = trimFallbackTrailingZeros(cleanedText);
  return normalized.endsWith('tok') ? normalized : `${normalized} tok`;
}

export function formatMetric(value, formatted, digits, suffix) {
  if (formatted === '—' || !isRawNumber(value)) return '—';
  return `${digits === 0 ? Math.round(value) : compactDecimal(value, digits)}${suffix}`;
}

export function formatRateMetric(value, formatted, suffix) {
  if (formatted === '—' || !isRawNumber(value)) return '—';
  return `${compactRate(value)}${suffix}`;
}

/** 弹窗百分比：国际简明格式（>=99.95% 取整，>=1% 最多 1 位小数，<1% 最多 2 位小数并去尾零）。 */
export function formatPopoverPercent(value, formatted) {
  if (formatted === '—' || !isRawNumber(value)) return '—';
  return compactPercent(value);
}

export function formatConciseStageModelName(rawName) {
  let text = String(rawName || '').trim();
  if (!text) return '—';
  // 兼容 2.34.0 "Orchestrator <Model>" 与历史 "Orchestrator (<Model>)" / "<Model> (Orchestrator)" 包装
  text = text
    .replace(/^Orchestrator\s*[（(]\s*([^）)]+?)\s*[）)]$/i, '$1')
    .replace(/^Orchestrator(?:\s*[:·•/-]\s*|\s+)/i, '')
    .replace(/\s*[（(]\s*Orchestrator\s*[）)]$/i, '')
    .trim();
  if (!text) return '—';
  const gNextMatch = text.match(/^Gemini\s+[4-9](?:\.\d+)?\s+(.+)$/i);
  if (gNextMatch) return gNextMatch[1];
  const gVerMatch = text.match(/^Gemini\s+(\d+(?:\.\d+)?\s+.+)$/i);
  if (gVerMatch) return gVerMatch[1];
  const gNamedMatch = text.match(/^Gemini\s+([A-Za-z].+)$/i);
  if (gNamedMatch) return gNamedMatch[1];
  const claudeMatch = text.match(/^Claude\s+(.+)$/i);
  if (claudeMatch) return claudeMatch[1];
  const vendorMatch = text.match(/^(?:OpenAI|Anthropic|Google|Meta|xAI|Mistral)\s+(.+)$/i);
  if (vendorMatch && vendorMatch[1]) return vendorMatch[1].trim();
  return text;
}

export function escapeHudHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatPercent(value, formatted, digits) {
  return formatMetric(isRawNumber(value) ? value * 100 : NaN, formatted, digits, '%');
}

export function formatDuration(value, formatted, locale) {
  if (formatted === '—' || !isRawNumber(value)) return '—';
  return durationText(value, locale === true ? 'en' : locale === false ? 'zh-Hans' : (locale || 'zh-Hans'));
}

export function formatBareCompactDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0s';
  const rounded = Math.max(0, Math.round(sec));
  if (rounded < 60) return `${rounded}s`;
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  if (hours > 0) return `${hours}h${minutes > 0 ? `${minutes}m` : ''}`;
  return `${minutes}m`;
}

export function createDefaultMetrics(conversationId = 'default', sessionRevision = 1) {
  return {
    conversationId,
    sessionRevision,
    updatedAt: Date.now(),
    availability: 'loading', observedAt: null,
    isStreaming: false,
    activityPhase: 'idle',
    isSubagentRunning: false,
    runningSubagentCount: 0,
    session: {
      turns: 0,
      steps: 0,
      modelSteps: 0,
      toolSteps: 0,
      compactionCount: 0,
      subagentCount: 0,
      runningSubagentCount: 0,
      subagentSteps: 0,
      hasSubagentInTurn: false,
      modelDurationSeconds: 0,
      modelDurationFormatted: '0秒',
      modelDurationFormattedEn: '0s',
      toolDurationSeconds: 0,
      toolDurationFormatted: '0秒',
      toolDurationFormattedEn: '0s',
      averageTtftSeconds: 0,
      averageTtftFormatted: '—',
      averageTtftFormattedEn: '—',
      outputTps: 0,
      outputTpsFormatted: '—',
      latestStepOutputTps: 0,
      latestStepOutputTpsFormatted: '—',
      latestStepTtftSeconds: 0,
      latestStepTtftFormatted: '—',
      latestStepTtftFormattedEn: '—',
      currentTurnOutputTps: 0,
      currentTurnOutputTpsFormatted: '—',
      currentTurnTimedSamples: 0,
      currentTurnDurationSeconds: 0,
      currentTurnDurationFormatted: '0秒',
      currentTurnDurationFormattedEn: '0s',
      currentTurnDurationCompactZh: '本轮 0s',
      currentTurnDurationCompactEn: 'Turn 0s',
      currentTurnModelDurationSeconds: 0,
      currentTurnToolDurationSeconds: 0,
      inFlightModelDurationSeconds: 0,
      activeModelStepCount: 0,
      inFlightToolDurationSeconds: 0,
      activeToolStepCount: 0,
    },
    tokens: {
      totalTokens: 0,
      totalTokensCompact: '0 tok',
      totalTokensFormatted: '0 tok',
      cacheHitRate: 0,
      cacheHitRateFormatted: '0%',
      uncachedInputTokens: 0,
      uncachedInputFormatted: '0 tok',
      cachedReadTokens: 0,
      cachedReadFormatted: '0 tok',
      outputTokens: 0,
      outputFormatted: '0 tok',
      estimatedCostUsd: undefined,
      estimatedCostFormatted: '—',
      cacheSavedUsd: undefined,
      cacheSavedFormatted: '—',
    },
    context: {
      hasUsageData: false,
      modelId: '',
      modelDisplayName: '—',
      usedTokens: 0,
      usedTokensCompact: '0',
      usedTokensFormatted: '0 tok',
      peakContextTokens: 0,
      peakContextCompact: '0',
      peakContextFormatted: '0 tok',
      capacityTokens: 0,
      capacityTokensCompact: '—',
      usedRatio: 0,
      usedRatioFormatted: '0%',
      stepCacheRatio: null,
      stepCacheRatioFormatted: '',
      breakdown: {
        cachedContextTokens: 0,
        cachedContextFormatted: '0 tok',
        cachedContextRatio: 0,
        uncachedContextTokens: 0,
        uncachedContextFormatted: '0 tok',
        uncachedContextRatio: 0,
        latestOutputTokens: 0,
        latestOutputFormatted: '0 tok',
        systemTokens: 0,
        systemTokensCompact: '0 tok',
        systemRatio: 0,
        toolTokens: 0,
        toolTokensCompact: '0 tok',
        toolRatio: 0,
        messageTokens: 0,
        messageTokensCompact: '0 tok',
        messageRatio: 0,
      },
    },
  };
}
