export interface RuntimeCacheToggleState {
  enabled: boolean;
  autoDisabled: boolean;
}

export function reconcileRuntimeCacheToggle(
  state: RuntimeCacheToggleState,
  clearableBytes: number,
): RuntimeCacheToggleState {
  if (clearableBytes <= 0) {
    if (state.enabled) {
      return { enabled: false, autoDisabled: true };
    }
    return state;
  }
  if (state.autoDisabled) {
    return { enabled: true, autoDisabled: false };
  }
  return state;
}

export function applyManualRuntimeCacheToggle(nextEnabled: boolean): RuntimeCacheToggleState {
  return { enabled: nextEnabled, autoDisabled: false };
}

export function resetRuntimeCacheToggle(): RuntimeCacheToggleState {
  return { enabled: true, autoDisabled: false };
}
