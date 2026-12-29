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

export function resolvePricingModalHeaderState(params: {
  payload: PricingHeaderPayloadLike | null;
  checking: boolean;
  loadError: string | null;
}): PricingModalHeaderState {
  const { payload, checking, loadError } = params;
  const isInitialLoading = payload === null && checking;
  const trimmedLoadError = (loadError ?? '').trim();
  const trimmedPayloadError = (payload?.error ?? '').trim();
  const payloadSynced =
    payload === null
      ? false
      : payload.synced !== undefined
        ? Boolean(payload.synced)
        : Boolean(payload.status?.lastSyncSuccess ?? payload.status?.lastCheckSuccess ?? false);

  return {
    isInitialLoading,
    effectiveSynced: !trimmedLoadError && payloadSynced,
    activeError: trimmedLoadError || trimmedPayloadError,
  };
}
