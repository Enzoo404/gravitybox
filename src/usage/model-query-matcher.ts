import { getUsageModelDisplayName } from '../model-catalog.js';
import {
  extractThinkingEffort,
  normalizeModelId,
  normalizeThinkingEffort,
  THINKING_EFFORT_OR_LATEST_SUFFIX_RE,
  type ThinkingEffortLevel,
} from '../model-identity.js';
import { resolveHydratedModelInfo } from './model-hydration-cache.js';

export function parseModelQueryEffort(rawQuery: string): {
  qLower: string;
  qNorm: string;
  qCleanNorm: string;
  standaloneEffort?: ThinkingEffortLevel;
  explicitEffort?: ThinkingEffortLevel;
} {
  const qTrim = rawQuery.trim();
  const qLower = qTrim.toLowerCase();
  const qNorm = qLower ? normalizeModelId(rawQuery) : '';
  const qCleanNorm = qNorm.replace(THINKING_EFFORT_OR_LATEST_SUFFIX_RE, '');
  const standaloneEffort = qTrim ? normalizeThinkingEffort(qTrim) : undefined;
  const explicitEffort = !standaloneEffort && qTrim ? extractThinkingEffort(qTrim) : undefined;
  return { qLower, qNorm, qCleanNorm, standaloneEffort, explicitEffort };
}

export function createModelQueryMatcher(
  rawQuery: string,
): (candidate: string, candidateEffort?: string | null) => boolean {
  const { qLower, qNorm, qCleanNorm, standaloneEffort, explicitEffort } = parseModelQueryEffort(rawQuery);
  if (!qLower) return () => true;
  const matchCache = new Map<string, boolean>();
  return (candidate: string, candidateEffort?: string | null): boolean => {
    const cacheKey = `${candidate}\0${candidateEffort ?? ''}`;
    const hit = matchCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const candLower = candidate.toLowerCase();
    const candHydrated = resolveHydratedModelInfo(candidate, candidateEffort);
    const resolvedLower = candHydrated.resolved.toLowerCase();
    const displayLower = getUsageModelDisplayName(candidate).toLowerCase();
    const resolvedDisplayLower = getUsageModelDisplayName(resolvedLower).toLowerCase();
    const candNorm = normalizeModelId(candidate);
    const resolvedNorm = normalizeModelId(resolvedLower);
    const candEffort = candHydrated.effort;

    let matched = false;
    if (standaloneEffort) {
      matched =
        candEffort === standaloneEffort ||
        candLower.includes(qLower) ||
        resolvedLower.includes(qLower) ||
        displayLower.includes(qLower) ||
        resolvedDisplayLower.includes(qLower);
    } else if (explicitEffort) {
      if (candEffort === explicitEffort) {
        const candBaseNorm = candNorm.replace(THINKING_EFFORT_OR_LATEST_SUFFIX_RE, '');
        const resolvedBaseNorm = resolvedNorm.replace(THINKING_EFFORT_OR_LATEST_SUFFIX_RE, '');
        const baseTarget = qCleanNorm || qNorm;
        matched =
          !baseTarget ||
          candBaseNorm.includes(baseTarget) ||
          resolvedBaseNorm.includes(baseTarget) ||
          displayLower.includes(baseTarget) ||
          resolvedDisplayLower.includes(baseTarget) ||
          candNorm.includes(qNorm) ||
          resolvedNorm.includes(qNorm);
      }
    } else {
      matched =
        candLower.includes(qLower) ||
        resolvedLower.includes(qLower) ||
        displayLower.includes(qLower) ||
        resolvedDisplayLower.includes(qLower) ||
        Boolean(qNorm && (candNorm.includes(qNorm) || resolvedNorm.includes(qNorm))) ||
        Boolean(qCleanNorm && (candNorm.includes(qCleanNorm) || resolvedNorm.includes(qCleanNorm)));
    }
    if (matchCache.size < 2048) {
      matchCache.set(cacheKey, matched);
    }
    return matched;
  };
}
