import type {
  AssistantStatus,
  ConnectionState,
  HudState,
  LocalizationState,
  PageSession,
  TranslateFn,
} from './types.js';

const UPSTREAM_LOCALE_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

export function normalizeUpstreamLocaleTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replaceAll('_', '-');
  if (!trimmed || trimmed.length > 32) return null;
  return UPSTREAM_LOCALE_TAG_RE.test(trimmed) ? trimmed : null;
}

export function isUpstreamNativeChinese(locale: string | null | undefined): boolean {
  return typeof locale === 'string' && /^zh(?:$|[-_])/i.test(locale.trim());
}

export function deriveOrthogonalStatusStates(input: {
  mode: string;
  windows: number;
  paused: boolean;
  hudEnabled: boolean;
  locale: string;
  hasTargetDictionary: boolean;
  isVerified: boolean;
  upstreamNativeLocalized?: boolean;
}): {
  connectionState: ConnectionState;
  localizationState: LocalizationState;
  hudState: HudState;
} {
  const { mode, windows, paused, hudEnabled, locale, hasTargetDictionary, isVerified, upstreamNativeLocalized } = input;
  let connectionState: ConnectionState;
  if (mode === 'stopped') connectionState = 'stopped';
  else if (mode === 'error') connectionState = 'error';
  else if (mode === 'debug-port-missing') connectionState = 'debug_port_missing';
  else if (windows > 0) connectionState = 'connected';
  else if (mode === 'waiting-window') connectionState = 'waiting_window';
  else if (mode === 'starting') connectionState = 'starting';
  else connectionState = 'waiting_app';

  let localizationState: LocalizationState;
  if (mode === 'legacy-blocked') localizationState = 'legacy_blocked';
  else if (locale === 'en' || !hasTargetDictionary) localizationState = 'disabled_by_locale';
  else if (paused) localizationState = 'paused';
  else if (upstreamNativeLocalized) localizationState = 'native_upstream';
  else if (mode === 'unsupported') localizationState = 'unsupported';
  else if (mode === 'adaptive' || !isVerified) localizationState = 'adaptive';
  else localizationState = 'active';

  const hudState: HudState = !hudEnabled
    ? 'disabled'
    : connectionState === 'connected'
      ? 'active'
      : 'idle';

  return { connectionState, localizationState, hudState };
}

export function createInitialAssistantStatus(params: {
  paused: boolean;
  hudEnabled: boolean;
  locale: string;
  configuredLanguage: string;
  hasTargetDictionary: boolean;
  dictionaryVersion: string;
  entriesCount: number;
  startingMessage: string;
}): AssistantStatus {
  const initialOrthogonal = deriveOrthogonalStatusStates({
    mode: 'starting',
    windows: 0,
    paused: params.paused,
    hudEnabled: params.hudEnabled,
    locale: params.locale,
    hasTargetDictionary: params.hasTargetDictionary,
    isVerified: true,
  });
  return {
    schema: 1,
    mode: 'starting',
    connectionState: initialOrthogonal.connectionState,
    localizationState: initialOrthogonal.localizationState,
    hudState: initialOrthogonal.hudState,
    upstreamLocale: null,
    message: params.startingMessage,
    windows: 0,
    sshWindows: 0,
    sshWindowsCount: 0,
    activeSshHosts: [],
    focusedContextKey: 'local',
    remoteObservedVersion: 0,
    dictionaryVersion: params.dictionaryVersion,
    entries: params.entriesCount,
    errors: [],
    rssMB: 0,
    updatedAt: '',
    pid: process.pid,
    menuHooked: false,
    translationEnabled: !params.paused,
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
  locale: string;
  hasTargetDictionary: boolean;
  paused: boolean;
  hudEnabled: boolean;
  isVerified: boolean;
  pages: PageSession[];
  sshSummary: { count: number; hosts: string[] };
  focusedContextKey: string;
  remoteObservedVersion: number;
  bundleStats: { reads: number; bytes: number };
}): AssistantStatus {
  const { status, mode, message, pages, sshSummary, isVerified, paused, hudEnabled } = params;
  if (mode) status.mode = mode;
  if (message) status.message = message;
  const windowCount = pages.length;
  const localUpstreamLocale = pages.find(p => p.sourceKind !== 'remote' && p.upstreamLocale)?.upstreamLocale;
  const anyUpstreamLocale = pages.find(p => p.upstreamLocale)?.upstreamLocale;
  status.upstreamLocale = localUpstreamLocale ?? anyUpstreamLocale ?? null;
  const allUpstreamNativeLocalized =
    pages.length > 0 && pages.every(p => p.upstreamNativeLocalized === true);
  const orthogonal = deriveOrthogonalStatusStates({
    mode: status.mode,
    windows: windowCount,
    paused,
    hudEnabled,
    locale: params.locale,
    hasTargetDictionary: params.hasTargetDictionary,
    isVerified,
    upstreamNativeLocalized: allUpstreamNativeLocalized,
  });
  status.connectionState = orthogonal.connectionState;
  status.localizationState = orthogonal.localizationState;
  status.hudState = orthogonal.hudState;
  status.translationEnabled = !paused;
  status.hudEnabled = hudEnabled;
  status.locale = params.effectiveLocale;
  status.configuredLanguage = params.configuredLanguage;
  status.windows = windowCount;
  status.sshWindows = sshSummary.count;
  status.sshWindowsCount = sshSummary.count;
  status.activeSshHosts = sshSummary.hosts;
  status.focusedContextKey = params.focusedContextKey;
  status.remoteObservedVersion = params.remoteObservedVersion;
  status.unverifiedVersion = !isVerified;
  status.bundleReads = params.bundleStats.reads;
  status.bundleBytes = params.bundleStats.bytes;
  const modes = new Set(pages.map(p => p.languageMode ?? (paused ? 'en' : 'zh')));
  status.languageMode = modes.size > 1 ? 'mixed' : ([...modes][0] ?? (paused ? 'en' : 'zh'));
  status.rssMB = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
  status.updatedAt = new Date().toISOString();
  return { ...status };
}

export function resolveSyncCompletedDisplay(params: {
  paused: boolean;
  pageCount: number;
  isVerified: boolean;
  appVersion: string;
  newStringsCount?: number;
  t: TranslateFn;
}): { mode: string; message: string } {
  const { paused, pageCount, isVerified, appVersion, newStringsCount, t } = params;
  const mode = paused
    ? 'paused'
    : pageCount
      ? isVerified
        ? 'connected'
        : 'adaptive'
      : 'waiting-window';
  const message = paused
    ? t('status.paused')
    : pageCount
      ? isVerified
        ? t('status.connected_watch')
        : newStringsCount
          ? t('status.connected_adaptive_new', { version: appVersion, count: newStringsCount })
          : t('status.connected_adaptive', { version: appVersion })
      : t('status.waiting_supported_window');
  return { mode, message };
}
