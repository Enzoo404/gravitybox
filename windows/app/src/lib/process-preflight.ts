import { backendRequest, getAntigravityRunning } from './tauri';
import type { SwitchPreflightReply } from './types';

export interface AntigravityProcessState {
  preflight: SwitchPreflightReply | null;
  insidersRunning: boolean;
  uiRunning: boolean;
  detachedCount: number;
  detachedKinds: string[];
  detachedPids: number[];
  needClose: boolean;
  detachedOnly: boolean;
}

export interface InspectProcessStateOptions {
  accountId?: string;
  allowPreflightFailure?: boolean;
  fallbackRunning?: boolean;
}

export async function inspectAntigravityProcessState(
  options: InspectProcessStateOptions = {},
): Promise<AntigravityProcessState> {
  const { accountId, allowPreflightFailure = false, fallbackRunning = false } = options;
  let preflight: SwitchPreflightReply | null = null;
  try {
    preflight = await backendRequest<SwitchPreflightReply>({
      command: 'account_switch_preflight',
      ...(accountId ? { id: accountId } : {}),
    });
  } catch (err) {
    if (!allowPreflightFailure) {
      throw err;
    }
    preflight = null;
  }

  let uiRunning = Boolean(preflight?.uiRunning ?? preflight?.stableRunning ?? preflight?.appRunning);
  const detachedCount = Number(preflight?.detachedDaemonCount ?? 0);
  const detachedKinds = preflight?.detachedDaemonKinds ?? [];
  const detachedPids = preflight?.detachedDaemonPids ?? [];

  if (!preflight) {
    uiRunning = (await getAntigravityRunning().catch(() => false)) || fallbackRunning;
  } else if (!uiRunning && detachedCount === 0) {
    if (await getAntigravityRunning().catch(() => false)) {
      uiRunning = true;
    }
  }

  return {
    preflight,
    insidersRunning: Boolean(preflight?.insidersRunning),
    uiRunning,
    detachedCount,
    detachedKinds,
    detachedPids,
    needClose: uiRunning || detachedCount > 0,
    detachedOnly: !uiRunning && detachedCount > 0,
  };
}

export type CloseAntigravityContext = 'switch' | 'rollback' | 'clean' | 'restore';

export interface CloseAntigravityFailureNotice {
  message: string;
  isError: boolean;
}

const CLOSE_FAILURE_KEYS: Record<
  CloseAntigravityContext,
  { visible: string; uipi: string; detached: string; quitFirst: string }
> = {
  switch: {
    visible: 'assistant.win_close.visible_switch',
    uipi: 'assistant.win_close.uipi_switch',
    detached: 'assistant_account.detached_daemons_remaining',
    quitFirst: 'assistant_account.quit_first',
  },
  rollback: {
    visible: 'assistant.win_close.visible_rollback',
    uipi: 'assistant.win_close.uipi_rollback',
    detached: 'assistant_account.detached_daemons_remaining',
    quitFirst: 'assistant_account.quit_first',
  },
  clean: {
    visible: 'assistant.win_close.visible_clean',
    uipi: 'assistant.win_close.uipi_clean',
    detached: 'maintenance.error.detached_daemons_remaining',
    quitFirst: 'maintenance.error.quit_first_clear',
  },
  restore: {
    visible: 'assistant.win_close.visible_restore',
    uipi: 'assistant.win_close.uipi_restore',
    detached: 'maintenance.error.detached_daemons_remaining',
    quitFirst: 'maintenance.restore.quit_body',
  },
};

export function classifyCloseAntigravityFailure(params: {
  reason?: string;
  context: CloseAntigravityContext;
  detachedOnly: boolean;
  kindsLabel: string;
  detachedPids: ReadonlyArray<number>;
  t: (key: string, vars?: Record<string, string | number>) => string;
}): CloseAntigravityFailureNotice {
  const { reason, context, detachedOnly, kindsLabel, detachedPids, t } = params;
  if (reason === 'user_cancelled') {
    return {
      message: t('assistant.win_close.cancelled_toast'),
      isError: false,
    };
  }
  const keys = CLOSE_FAILURE_KEYS[context];
  if (reason === 'visible_window_open') {
    return { message: t(keys.visible), isError: true };
  }
  if (reason === 'uipi_access_denied') {
    return { message: t(keys.uipi), isError: true };
  }
  if (detachedOnly) {
    return {
      message: t(keys.detached, {
        kinds: kindsLabel,
        pids: detachedPids.join(', ') || '-',
      }),
      isError: true,
    };
  }
  return { message: t(keys.quitFirst), isError: true };
}
