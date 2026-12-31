export interface HudToggleGuardState {
  seq: number;
  rollbackHudEnabled: boolean | null;
}

export function createHudToggleGuardState(): HudToggleGuardState {
  return { seq: 0, rollbackHudEnabled: null };
}

export function beginHudToggle(
  state: HudToggleGuardState,
  currentHudEnabled: boolean,
): { seq: number; next: HudToggleGuardState } {
  const seq = state.seq + 1;
  const rollbackHudEnabled = state.rollbackHudEnabled !== null ? state.rollbackHudEnabled : Boolean(currentHudEnabled);
  return {
    seq,
    next: { seq, rollbackHudEnabled },
  };
}

export function settleHudToggleSuccess(
  state: HudToggleGuardState,
  seq: number,
): { stale: boolean; next: HudToggleGuardState } {
  if (seq !== state.seq) {
    return { stale: true, next: state };
  }
  return {
    stale: false,
    next: { seq: state.seq, rollbackHudEnabled: null },
  };
}

export function settleHudToggleFailure(
  state: HudToggleGuardState,
  seq: number,
): { stale: boolean; rollbackTo: boolean | null; next: HudToggleGuardState } {
  if (seq !== state.seq) {
    return { stale: true, rollbackTo: null, next: state };
  }
  const rollbackTo = state.rollbackHudEnabled;
  return {
    stale: false,
    rollbackTo,
    next: { seq: state.seq, rollbackHudEnabled: null },
  };
}
