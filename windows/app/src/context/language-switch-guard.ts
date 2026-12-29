import type { LanguageSetting } from '../lib/types';

export interface LanguageSwitchGuardState {
  seq: number;
  rollbackLanguage: LanguageSetting | null;
}

export function createLanguageSwitchGuardState(): LanguageSwitchGuardState {
  return { seq: 0, rollbackLanguage: null };
}

function normalizeRollbackLanguage(raw: string | undefined | null): LanguageSetting {
  const trimmed = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (trimmed === 'en' || trimmed.startsWith('en-') || trimmed.startsWith('en_')) return 'en';
  if (trimmed === 'zh' || trimmed === 'zh-hans' || trimmed.startsWith('zh-')) return 'zh-Hans';
  return 'system';
}

export function beginLanguageSwitch(
  state: LanguageSwitchGuardState,
  currentLanguage: string | undefined | null,
): { seq: number; next: LanguageSwitchGuardState } {
  const seq = state.seq + 1;
  const rollbackLanguage =
    state.rollbackLanguage !== null ? state.rollbackLanguage : normalizeRollbackLanguage(currentLanguage);
  return {
    seq,
    next: { seq, rollbackLanguage },
  };
}

export function settleLanguageSwitchSuccess(
  state: LanguageSwitchGuardState,
  seq: number,
): { stale: boolean; next: LanguageSwitchGuardState } {
  if (seq !== state.seq) {
    return { stale: true, next: state };
  }
  return {
    stale: false,
    next: { seq: state.seq, rollbackLanguage: null },
  };
}

export function settleLanguageSwitchFailure(
  state: LanguageSwitchGuardState,
  seq: number,
): { stale: boolean; rollbackTo: LanguageSetting | null; next: LanguageSwitchGuardState } {
  if (seq !== state.seq) {
    return { stale: true, rollbackTo: null, next: state };
  }
  const rollbackTo = state.rollbackLanguage;
  return {
    stale: false,
    rollbackTo,
    next: { seq: state.seq, rollbackLanguage: null },
  };
}
