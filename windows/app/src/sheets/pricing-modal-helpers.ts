export interface PricingHeaderPayloadLike {
  synced?: boolean;
  error?: string;
  status?: {
    lastSyncSuccess?: boolean;
    lastCheckSuccess?: boolean;
  };
}

export interface PricingModalHeaderState {
  isInitialLoading: boolean;
  effectiveSynced: boolean;
  activeError: string;
}

export function canRecheckPricing(params: { reachable: boolean; checking: boolean }): boolean {
  return params.reachable && !params.checking;
}

export function shouldLoadPricingOnModalState(params: {
  open: boolean;
  reachable: boolean;
  hasPayload: boolean;
  hasLoadError: boolean;
  hasInitialPayload: boolean;
  reconnected: boolean;
}): boolean {
  const { open, reachable, hasPayload, hasLoadError, hasInitialPayload, reconnected } = params;
  if (!open || !reachable) return false;
  if (reconnected) return !hasPayload || hasLoadError;
  if (hasInitialPayload) return false;
  return !hasPayload || hasLoadError;
}

export function resolvePricingModalHeaderState(params: {
  payload: PricingHeaderPayloadLike | null;
  checking: boolean;
  loadError: string | null;
  reachable?: boolean;
}): PricingModalHeaderState {
  const { payload, checking, loadError, reachable = true } = params;
  const isInitialLoading = payload === null && checking;
  const trimmedLoadError = (loadError ?? '').trim();
  const trimmedPayloadError = (payload?.error ?? '').trim();
  const effectiveLoadError = !reachable && payload !== null ? '' : trimmedLoadError;
  const payloadSynced =
    payload === null
      ? false
      : payload.synced !== undefined
        ? Boolean(payload.synced)
        : Boolean(payload.status?.lastSyncSuccess ?? payload.status?.lastCheckSuccess ?? false);

  return {
    isInitialLoading,
    effectiveSynced: !effectiveLoadError && payloadSynced,
    activeError: effectiveLoadError || trimmedPayloadError,
  };
}
