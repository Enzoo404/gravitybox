import { bt } from '../i18n.js';
import {
  DEFAULT_API_PRICES,
  getIntervalBoundsMs,
  isTemporalPricingEntry,
  lookupPricingEntry,
  resolveContextTierPricing,
  resolvePricingForTimestamp,
  calculateEstimatedUsd,
  type ApiPricingEntry,
} from '../pricing.js';
import { resolveDatabaseModelFullName } from '../usage-types.js';
import type { ComputeHudMetricsInput } from './types.js';
import { isStepCompleted, validSeconds } from './step-parser.js';

type HudInputStep = ComputeHudMetricsInput['steps'][number];

export interface HudCostStepItem {
  step: HudInputStep;
  rawInput: number;
  cached: number;
  written: number;
  output: number;
  isChildStep: boolean;
}

export interface ComputeHudStepsCostInput {
  usageStepsForCost: HudCostStepItem[];
  pricingTable?: Record<string, ApiPricingEntry>;
  isStreaming: boolean;
  latestUsageStep?: HudInputStep;
  defaultFallbackModel: string;
  defaultPriceTsSeconds: number;
}

export interface HudStepsCostResult {
  estimatedCostUsd: number;
  cacheSavedUsd: number;
  pricedUsageSteps: number;
  unpricedUsageSteps: number;
}

function hasTemporalBoundaryWithinDay(entry: ApiPricingEntry, dayStartSec: number): boolean {
  const dayStartMs = dayStartSec * 1000;
  // 包含 1000ms 区间接缝桥接窗口（见 temporal-pricing.ts findAdjacentGapIntervalIndex）
  const dayEndMs = (dayStartSec + 86_400) * 1000 + 1000;
  const intervals = Array.isArray(entry)
    ? entry
    : Array.isArray(entry.intervals) && entry.intervals.length > 0
      ? entry.intervals
      : null;
  if (intervals) {
    for (const iv of intervals) {
      const { fromMs, untilMs } = getIntervalBoundsMs(iv);
      if (Number.isFinite(fromMs) && fromMs >= dayStartMs && fromMs <= dayEndMs) return true;
      if (Number.isFinite(untilMs) && untilMs >= dayStartMs && untilMs <= dayEndMs) return true;
    }
    return false;
  }
  if (!Array.isArray(entry) && entry.provenance) {
    const fromMs = entry.provenance.validFrom ? Date.parse(entry.provenance.validFrom) : Number.NEGATIVE_INFINITY;
    const untilMs = entry.provenance.validUntil ? Date.parse(entry.provenance.validUntil) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(fromMs) && fromMs >= dayStartMs && fromMs <= dayEndMs) return true;
    if (Number.isFinite(untilMs) && untilMs >= dayStartMs && untilMs <= dayEndMs) return true;
  }
  return false;
}

export function computeHudStepsCost({
  usageStepsForCost,
  pricingTable = DEFAULT_API_PRICES,
  isStreaming,
  latestUsageStep,
  defaultFallbackModel,
  defaultPriceTsSeconds,
}: ComputeHudStepsCostInput): HudStepsCostResult {
  let estimatedCostUsd = 0;
  let cacheSavedUsd = 0;
  let pricedUsageSteps = 0;
  let unpricedUsageSteps = 0;

  const resolveExplicitStepModel = (step: HudInputStep): string => {
    const resolvedStepGenModel =
      step.generation &&
      (step.generation.responseModel || step.generation.modelDisplayName || step.generation.modelEnum)
        ? resolveDatabaseModelFullName(
            step.generation.responseModel,
            step.generation.modelDisplayName,
            step.generation.modelEnum ?? null,
          )
        : '';
    return (
      (resolvedStepGenModel &&
      resolvedStepGenModel !== '未知模型' &&
      resolvedStepGenModel !== 'Unknown Model' &&
      resolvedStepGenModel !== bt('usage.unknown_model')
        ? resolvedStepGenModel
        : '') ||
      step.generation?.plannerModelName ||
      step.modelName ||
      ''
    );
  };

  let firstExplicitMainStepModel = '';
  for (const candidate of usageStepsForCost) {
    if (candidate.isChildStep) continue;
    const explicit = resolveExplicitStepModel(candidate.step);
    if (explicit) {
      firstExplicitMainStepModel = explicit;
      break;
    }
  }

  let lastExplicitMainStepModel = '';
  const pricingLookupMemo = new Map<string, ReturnType<typeof lookupPricingEntry>>();
  const resolvedPriceMemo = new Map<string, ReturnType<typeof resolvePricingForTimestamp>>();
  // 时序定价按 UTC 天桶缓存：仅当当天起止 [dayStart, dayEnd] 定价完全一致时复用整天，跨界日精确按秒求解。
  const temporalDayPriceMemo = new Map<
    string,
    { uniform: boolean; price: ReturnType<typeof resolvePricingForTimestamp> }
  >();

  for (const item of usageStepsForCost) {
    const step = item.step;
    const explicitStepModel = resolveExplicitStepModel(step);
    if (!item.isChildStep && explicitStepModel) {
      lastExplicitMainStepModel = explicitStepModel;
    }
    const isLiveLatestStep = Boolean(
      isStreaming && latestUsageStep && step === latestUsageStep && !isStepCompleted(step),
    );
    const contextualMainFallback = isLiveLatestStep
      ? defaultFallbackModel
      : lastExplicitMainStepModel || firstExplicitMainStepModel || defaultFallbackModel;
    const stepModel = explicitStepModel || (item.isChildStep ? '' : contextualMainFallback);
    const stepTs =
      validSeconds(step.t_start) && step.t_start > 0
        ? step.t_start
        : validSeconds(step.startTimeSeconds) && step.startTimeSeconds > 0
          ? step.startTimeSeconds
          : validSeconds(step.createdAtSeconds) && step.createdAtSeconds > 0
            ? step.createdAtSeconds
            : validSeconds(step.t_end) && step.t_end > 0
              ? step.t_end
              : validSeconds(step.endTimeSeconds) && step.endTimeSeconds > 0
                ? step.endTimeSeconds
                : validSeconds(step.completedAtSeconds) && step.completedAtSeconds > 0
                  ? step.completedAtSeconds
                  : undefined;

    let rawPricingEntry: ReturnType<typeof lookupPricingEntry> = null;
    if (stepModel) {
      if (pricingLookupMemo.has(stepModel)) {
        rawPricingEntry = pricingLookupMemo.get(stepModel) ?? null;
      } else {
        rawPricingEntry = lookupPricingEntry(pricingTable, stepModel);
        pricingLookupMemo.set(stepModel, rawPricingEntry);
      }
    }

    let price: ReturnType<typeof resolvePricingForTimestamp> = null;
    if (stepModel && rawPricingEntry) {
      const isTemporal = isTemporalPricingEntry(rawPricingEntry.entry);
      if (stepTs || !isTemporal) {
        const effectiveTs = stepTs ?? defaultPriceTsSeconds;
        if (!isTemporal) {
          const staticKey = rawPricingEntry.key;
          if (resolvedPriceMemo.has(staticKey)) {
            price = resolvedPriceMemo.get(staticKey) ?? null;
          } else {
            price = resolvePricingForTimestamp(rawPricingEntry.entry, effectiveTs, rawPricingEntry.key);
            resolvedPriceMemo.set(staticKey, price);
          }
        } else {
          const dayBucket = Math.floor(effectiveTs / 86_400);
          const dayKey = `${rawPricingEntry.key}@${dayBucket}`;
          let dayEntry = temporalDayPriceMemo.get(dayKey);
          if (!dayEntry) {
            const dayStart = dayBucket * 86_400;
            const uniform = !hasTemporalBoundaryWithinDay(rawPricingEntry.entry, dayStart);
            // Unix Epoch 第 0 天（如单测使用小时间戳 100s）dayStart === 0 会触发 <= 0 保护，用 Math.max(1, dayStart) 探测。
            const probeTs = dayStart > 0 ? dayStart : effectiveTs;
            dayEntry = {
              uniform,
              price: uniform ? resolvePricingForTimestamp(rawPricingEntry.entry, probeTs, rawPricingEntry.key) : null,
            };
            temporalDayPriceMemo.set(dayKey, dayEntry);
          }
          if (dayEntry.uniform) {
            price = dayEntry.price;
          } else {
            const exactKey = `${dayKey}:${effectiveTs}`;
            if (resolvedPriceMemo.has(exactKey)) {
              price = resolvedPriceMemo.get(exactKey) ?? null;
            } else {
              price = resolvePricingForTimestamp(rawPricingEntry.entry, effectiveTs, rawPricingEntry.key);
              resolvedPriceMemo.set(exactKey, price);
            }
          }
        }
      }
    }

    const effectivePrice = price ? resolveContextTierPricing(price, item.rawInput + item.cached + item.written) : null;
    if (!effectivePrice || (item.written > 0 && !Number.isFinite(effectivePrice.cacheWrite))) {
      if (item.rawInput + item.cached + item.written + item.output > 0) {
        unpricedUsageSteps++;
      }
      continue;
    }
    try {
      estimatedCostUsd += calculateEstimatedUsd(item.rawInput, item.output, item.cached, effectivePrice, item.written);
      const unitSaved = Math.max(0, effectivePrice.input - effectivePrice.cached);
      if (item.cached > 0 && unitSaved > 0) {
        cacheSavedUsd += (item.cached * unitSaved) / 1_000_000;
      }
      pricedUsageSteps++;
    } catch {
      unpricedUsageSteps++;
    }
  }

  return {
    estimatedCostUsd: Math.round(estimatedCostUsd * 1e8) / 1e8,
    cacheSavedUsd: Math.round(cacheSavedUsd * 1e8) / 1e8,
    pricedUsageSteps,
    unpricedUsageSteps,
  };
}
