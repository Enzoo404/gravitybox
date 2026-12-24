/**
 * monitored_model 目标解析与动态 Gemini 独立池筛选共享原语。
 * 供 quota-remaining.ts 与 quota-standby.ts 共用，避免监测别名与 gemini_all 范围漂移。
 */

import { resolveStandaloneBrands } from './quota-overview.js';
import type { StandaloneModelStatus } from './quota-types.js';
import type { QuotaOverview } from './types.js';

export type MonitoredModelTarget =
  | { kind: 'all' }
  | { kind: 'gemini' }
  | { kind: 'gemini_all' }
  | { kind: 'claude' }
  | { kind: 'argon' }
  | { kind: 'carbon' }
  | { kind: 'specific'; normalized: string; raw: string };

export function parseMonitoredModelTarget(monitoredModel = 'all'): MonitoredModelTarget {
  const trimmed = monitoredModel.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed === 'all' ||
    trimmed === '全部可用模型' ||
    trimmed === 'all available models' ||
    trimmed === '全部主力模型' ||
    trimmed === 'all core models'
  ) {
    return { kind: 'all' };
  }
  if (trimmed === 'gemini' || trimmed === 'gemini（基础池）' || trimmed === 'gemini (base pool)') {
    return { kind: 'gemini' };
  }
  if (
    trimmed === 'gemini_all' ||
    trimmed === 'gemini 全系模型' ||
    trimmed === 'all gemini models' ||
    trimmed === 'gemini 全系（含 argon）' ||
    trimmed === 'all gemini (incl. argon)'
  ) {
    return { kind: 'gemini_all' };
  }
  if (trimmed === 'claude' || trimmed === '3p' || trimmed === 'claude/gpt' || trimmed === 'gpt') {
    return { kind: 'claude' };
  }
  if (
    trimmed === 'argon' ||
    trimmed === 'gemini argon' ||
    trimmed === 'gemini 4 argon' ||
    trimmed === 'gemini-4-argon'
  ) {
    return { kind: 'argon' };
  }
  if (
    trimmed === 'carbon' ||
    trimmed === 'gemini carbon' ||
    trimmed === 'gemini 4 carbon' ||
    trimmed === 'gemini-4-carbon'
  ) {
    return { kind: 'carbon' };
  }
  return { kind: 'specific', normalized: trimmed, raw: monitoredModel };
}

export function isGeminiStandaloneModel(
  item: Pick<StandaloneModelStatus, 'key' | 'displayName' | 'description'>,
): boolean {
  const keyLower = item.key.toLowerCase();
  const nameLower = item.displayName.toLowerCase();
  return (
    resolveStandaloneBrands(item.key, item.displayName, item.description).includes('gemini') ||
    keyLower.includes('gemini') ||
    nameLower.includes('gemini')
  );
}

/**
 * 列出 overview.standaloneModels 中除固定 argon/carbon 外的动态 Gemini 独立池（如 Neon / Nova 等）。
 */
export function listDynamicGeminiStandaloneModels(
  overview: Pick<QuotaOverview, 'standaloneModels'>,
): StandaloneModelStatus[] {
  return (overview.standaloneModels ?? []).filter((item) => {
    const keyLower = item.key.toLowerCase();
    if (keyLower === 'argon' || keyLower === 'carbon') return false;
    return isGeminiStandaloneModel(item);
  });
}

export function findStandaloneModelByTarget(
  overview: Pick<QuotaOverview, 'standaloneModels'>,
  normalizedTarget: string,
): StandaloneModelStatus | null {
  return (
    (overview.standaloneModels ?? []).find(
      (item) => item.key.toLowerCase() === normalizedTarget || item.displayName.toLowerCase() === normalizedTarget,
    ) ?? null
  );
}
