import type {
  AssistantStatus,
  ConnectionState,
  HudState,
  PageSession,
  TranslateFn,
} from './types.js';

export function deriveOrthogonalStatusStates(input: {
  mode: string;
  windows: number;
  hudEnabled: boolean;
}): {
  connectionState: ConnectionState;
  hudState: HudState;
} {
  const { mode, windows, hudEnabled } = input;
  let connectionState: ConnectionState;
  if (mode === 'stopped') connectionState = 'stopped';
  else if (mode === 'error') connectionState = 'error';
  else if (mode === 'debug-port-missing') connectionState = 'debug_port_missing';
  else if (windows > 0) connectionState = 'connected';
  else if (mode === 'waiting-window') connectionState = 'waiting_window';
  else if (mode === 'starting') connectionState = 'starting';
  else connectionState = 'waiting_app';

  const hudState: HudState = !hudEnabled
    ? 'disabled'
    : connectionState === 'connected'
      ? 'active'
      : 'idle';

  return { connectionState, hudState };
}

export function createInitialAssistantStatus(params: {
  hudEnabled: boolean;
  locale: string;
  configuredLanguage: string;
  startingMessage: string;
}): AssistantStatus {
  const initialOrthogonal = deriveOrthogonalStatusStates({
    mode: 'starting',
    windows: 0,
    hudEnabled: params.hudEnabled,
  });
  return {
    schema: 1,
    mode: 'starting',
    connectionState: initialOrthogonal.connectionState,
    hudState: initialOrthogonal.hudState,
    message: params.startingMessage,
    windows: 0,
    sshWindows: 0,
    sshWindowsCount: 0,
    activeSshHosts: [],
    focusedContextKey: 'local',
    remoteObservedVersion: 0,
    errors: [],
    rssMB: 0,
    updatedAt: '',
    pid: process.pid,
    hudEnabled: params.hudEnabled,
    locale: params.locale,
    configuredLanguage: params.configuredLanguage,
  };
}

export function refreshStatusForPublish(params: {
  status: AssistantStatus;
  mode?: string;
  message?: string;
  effectiveLocale: string;
  configuredLanguage: string;
  hudEnabled: boolean;
  pages: PageSession[];
  sshSummary: { count: number; hosts: string[] };
  focusedContextKey: string;
  remoteObservedVersion: number;
}): AssistantStatus {
  const { status, mode, message, pages, sshSummary, hudEnabled } = params;
  if (mode) status.mode = mode;
  if (message) status.message = message;
  const windowCount = pages.length;
  const orthogonal = deriveOrthogonalStatusStates({
    mode: status.mode,
    windows: windowCount,
    hudEnabled,
  });
  status.connectionState = orthogonal.connectionState;
  status.hudState = orthogonal.hudState;
  status.hudEnabled = hudEnabled;
  status.locale = params.effectiveLocale;
  status.configuredLanguage = params.configuredLanguage;
  status.windows = windowCount;
  status.sshWindows = sshSummary.count;
  status.sshWindowsCount = sshSummary.count;
  status.activeSshHosts = sshSummary.hosts;
  status.focusedContextKey = params.focusedContextKey;
  status.remoteObservedVersion = params.remoteObservedVersion;
  status.rssMB = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
  status.updatedAt = new Date().toISOString();
  return { ...status };
}

export function resolveSyncCompletedDisplay(params: {
  hudEnabled: boolean;
  pageCount: number;
  t: TranslateFn;
}): { mode: string; message: string } {
  const { hudEnabled, pageCount, t } = params;
  if (pageCount > 0) {
    return {
      mode: 'connected',
      message: hudEnabled ? t('status.connected_watch') : t('status.connected_hud_disabled'),
    };
  }
  return {
    mode: 'waiting-window',
    message: t('status.waiting_supported_window'),
  };
}
