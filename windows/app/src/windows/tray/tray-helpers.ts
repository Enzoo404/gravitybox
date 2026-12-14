import { toEpochMs } from '../../lib/ssh';
import type { FixedUsagePeriodKey } from '../../lib/types';

export const PERIODS: FixedUsagePeriodKey[] = ['today', '7d', '30d', 'all'];

export function resolveQuotaUpdatedTs(
  source: Record<string, unknown> | null | undefined,
  ...fallbacks: unknown[]
): number {
  const quotaObj =
    source?.quota && typeof source.quota === 'object'
      ? (source.quota as Record<string, unknown>)
      : null;
  const directTs = toEpochMs(
    quotaObj?.last_updated ??
      quotaObj?.lastUpdated ??
      source?.quota_last_updated ??
      source?.quotaLastUpdated ??
      source?.lastQuotaObservedAt ??
      source?.last_quota_observed_at ??
      source?.observedAt ??
      source?.observed_at ??
      quotaObj?.observedAt ??
      quotaObj?.observed_at,
  );
  if (directTs > 0) return directTs;

  let latestObserved = 0;
  const bump = (candidate: unknown) => {
    const ms = toEpochMs(candidate);
    if (ms > latestObserved) latestObserved = ms;
  };

  const groupLists = [
    source?.quotaGroups,
    source?.quota_groups,
    quotaObj?.quotaGroups,
    quotaObj?.quota_groups,
    quotaObj?.groups,
    source?.groups,
  ];
  for (const list of groupLists) {
    if (!Array.isArray(list)) continue;
    for (const group of list) {
      if (!group || typeof group !== 'object') continue;
      const gRec = group as Record<string, unknown>;
      bump(gRec.observedAt ?? gRec.observed_at ?? gRec.last_updated ?? gRec.lastUpdated);
      if (Array.isArray(gRec.windows)) {
        for (const win of gRec.windows) {
          if (!win || typeof win !== 'object') continue;
          const wRec = win as Record<string, unknown>;
          bump(wRec.observedAt ?? wRec.observed_at);
        }
      }
    }
  }

  const modelLists = [
    source?.standaloneModels,
    source?.standalone_models,
    quotaObj?.standaloneModels,
    quotaObj?.standalone_models,
    quotaObj?.models,
    source?.models,
  ];
  for (const list of modelLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const mRec = item as Record<string, unknown>;
      bump(mRec.observedAt ?? mRec.observed_at ?? mRec.own_observed_at ?? mRec.last_updated);
    }
  }

  if (latestObserved > 0) return latestObserved;
  for (const fb of fallbacks) {
    const ms = toEpochMs(fb);
    if (ms > 0) return ms;
  }
  return 0;
}
