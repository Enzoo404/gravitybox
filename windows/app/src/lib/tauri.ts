import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open as dialogOpen, save as dialogSave } from '@tauri-apps/plugin-dialog';
import type {
  AppInfo,
  GracefulCloseOutcome,
  PostUpdateNotice,
  SafeRelaunchResult,
  UiConfig,
} from './types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export class BackendRequestError extends Error {
  readonly errorCode?: string;
  readonly payload?: Record<string, unknown>;

  constructor(
    message: string,
    options?: { errorCode?: string; payload?: Record<string, unknown> },
  ) {
    super(message);
    this.name = 'BackendRequestError';
    this.errorCode = options?.errorCode;
    this.payload = options?.payload;
  }
}

export function isBackendRequestError(err: unknown): err is BackendRequestError {
  return err instanceof BackendRequestError;
}

export async function backendRequestRaw<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
): Promise<T> {
  if (!isTauriRuntime()) {
    throw new Error('Not running inside GravityBox desktop runtime');
  }
  return invoke<T>('backend_request', { payload });
}

export async function backendRequest<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
): Promise<T> {
  const res = await backendRequestRaw<T>(payload);
  if (!res || typeof res !== 'object' || Array.isArray(res)) {
    throw new BackendRequestError('Invalid backend response');
  }
  const rec = res as Record<string, unknown>;
  if (rec.ok !== true) {
    const message =
      (typeof rec.error === 'string' && rec.error.trim()) ||
      (typeof rec.message === 'string' && rec.message.trim()) ||
      'Backend request failed';
    const errorCode =
      typeof rec.errorCode === 'string' && rec.errorCode.trim()
        ? rec.errorCode.trim()
        : undefined;
    throw new BackendRequestError(message, { errorCode, payload: rec });
  }
  return res;
}

export async function restartBackend(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('restart_backend');
}

export async function consumePostUpdateNotice(): Promise<PostUpdateNotice | null> {
  if (!isTauriRuntime()) return null;
  return invoke<PostUpdateNotice | null>('consume_post_update_notice');
}

export async function installWindowsUpdate(version: string, expectedSha256?: string | null): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error('Not running inside GravityBox desktop runtime');
  }
  await invoke('install_windows_update', {
    version,
    expectedSha256: expectedSha256 ?? null,
  });
}

export async function getAppInfo(): Promise<AppInfo> {
  if (!isTauriRuntime()) {
    return {
      version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '1.4.0',
      stateDir: 'C:\\Users\\demo\\AppData\\Roaming\\GravityBox',
      pipeName: '\\\\.\\pipe\\gravitybox-dev',
      osLabel: 'Windows x86_64',
      installMode: 'portable',
      installDir: null,
      antigravity: {
        installDir: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity',
        exePath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe',
        installed: true,
        version: '2.34.0',
        running: false,
        debugPortReady: false,
      },
    };
  }
  return invoke<AppInfo>('get_app_info');
}

export async function launchAntigravity(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('launch_antigravity_cmd');
}

export async function safeRelaunchAntigravity(confirmBackgroundExit = false): Promise<SafeRelaunchResult> {
  if (!isTauriRuntime()) {
    return {
      ok: true,
      debugPortReady: true,
      needsBackgroundExitConfirmation: false,
      reason: 'ready',
      message: 'Preview mode',
    };
  }
  return invoke<SafeRelaunchResult>('safe_relaunch_antigravity_cmd', { confirmBackgroundExit });
}

export async function quitAntigravityAndWait(
  timeoutMs = 18_000,
  confirmBackgroundExit = false,
  includeDetachedDaemons = false,
): Promise<GracefulCloseOutcome> {
  if (!isTauriRuntime()) return { closed: true, reason: 'clean_exit' };
  return invoke<GracefulCloseOutcome>('quit_antigravity_and_wait_cmd', {
    timeoutMs,
    confirmBackgroundExit,
    includeDetachedDaemons,
  });
}

export async function getAntigravityRunning(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>('get_antigravity_running');
}

const ALLOWED_EXTERNAL_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'cdn.jsdelivr.net',
  'accounts.google.com',
  'aistudio.google.com',
  'cloud.google.com',
  'platform.claude.com',
  'developers.openai.com',
]);

export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid external URL');
  }
  if (
    parsed.protocol !== 'https:' ||
    Boolean(parsed.username) ||
    Boolean(parsed.password) ||
    Boolean(parsed.port) ||
    !ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw new Error('Only allowlisted https:// URLs are allowed');
  }
  if (!isTauriRuntime()) {
    window.open(trimmed, '_blank', 'noopener,noreferrer');
    return;
  }
  await invoke('open_external_url', { url: trimmed });
}

export async function openFolder(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('open_folder', { path });
}

export async function revealInExplorer(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('reveal_in_explorer', { path });
}

export async function openRecycleBin(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('open_recycle_bin');
}

export async function setTrayAutohideSuppressed(
  suppressed: boolean,
  ensureVisible = false,
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('set_tray_autohide_suppressed', { suppressed, ensureVisible });
}

export async function getAutostart(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>('get_autostart');
}

export async function setAutostart(enabled: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('set_autostart', { enabled });
}

export async function loadUiConfig(): Promise<UiConfig> {
  if (!isTauriRuntime()) {
    return {
      schema: 2,
      lastPage: 0,
      lastPageKey: 'overview',
      navigationVersion: 6,
      quotaRefreshMinutes: 0,
      hudEnabled: true,
      autoPricingSyncEnabled: false,
      autoDictionarySyncEnabled: false,
      launchAntigravityOnStart: false,
      syncAntigravityLifecycle: false,
      autoUpdateEnabled: false,
      accountsCollapsed: false,
      menuSelectedTab: 0,
      menuUsagePeriod: 0,
      menuUsageEnvironmentId: 'all',
      menuTrendMetric: 'tokens',
      applicationChannel: 'stable',
      appLanguage: 'system',
      themeMode: 'system',
      antigravityProxyMode: 'off',
      antigravityProxyManualUrl: '',
      privacyMaskAccounts: false,
    };
  }
  return invoke<UiConfig>('load_ui_config');
}

export async function saveUiConfig(config: Partial<UiConfig>): Promise<UiConfig | null> {
  if (!isTauriRuntime()) return null;
  const res = await invoke<UiConfig | null | undefined>('save_ui_config', { config });
  return res && typeof res === 'object' ? res : null;
}

export async function broadcastPrivacyMask(masked: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('broadcast_privacy_mask', { masked }).catch(() => {});
}

export async function showMainWindow(page?: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('show_main_window', { page: page ?? null });
}

export async function hideTrayWindow(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('hide_tray_window_cmd');
}

export async function openAnnualReportWindow(options: {
  year?: number;
  availableYears?: number[];
  accountId: string;
  environmentId: string;
  scopeLabel?: string;
  isDark: boolean;
}): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const res = await invoke<boolean | undefined>('open_annual_report_window', {
    year: options.year ?? null,
    availableYears: options.availableYears ?? [],
    accountId: options.accountId,
    environmentId: options.environmentId,
    scopeLabel: options.scopeLabel ?? null,
    isDark: options.isDark,
  });
  return res === true;
}

export async function closeAnnualReportWindow(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('close_annual_report_window');
}

export async function syncTrayLanguage(isEnglish: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('sync_tray_language', { isEnglish });
}

export async function setWindowDarkMode(isDark: boolean): Promise<string> {
  if (!isTauriRuntime()) return 'none';
  const res = await invoke<string | undefined>('set_window_dark_mode', { isDark });
  return typeof res === 'string' && res ? res : 'none';
}

export async function saveJsonFile(path: string, content: unknown): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('save_json_file', { path, content });
}

export async function saveCsvFile(path: string, content: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('save_csv_file', { path, content });
}

export async function saveBinaryFile(path: string, bytes: Uint8Array, format: 'png'): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('save_binary_file', { path, bytes: Array.from(bytes), format });
}

export async function pngBatchOpen(parentDir: string, folderBaseName: string): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('Not running inside GravityBox desktop runtime');
  }
  return invoke<string>('png_batch_open', { parentDir, folderBaseName });
}

export async function pngBatchWrite(sessionId: string, fileName: string, bytes: Uint8Array): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('png_batch_write', { sessionId, fileName, bytes: Array.from(bytes) });
}

export async function pngBatchCommit(sessionId: string): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('Not running inside GravityBox desktop runtime');
  }
  return invoke<string>('png_batch_commit', { sessionId });
}

export async function pngBatchAbort(sessionId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('png_batch_abort', { sessionId });
  } catch {
    // Best-effort cleanup
  }
}

export async function openExportStream(path: string, format: 'json' | 'csv'): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('Not running inside GravityBox desktop runtime');
  }
  return invoke<string>('export_stream_open', { path, format });
}

export async function writeExportStream(sessionId: string, chunk: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('export_stream_write', { sessionId, chunk });
}

export async function commitExportStream(sessionId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('export_stream_commit', { sessionId });
}

export async function abortExportStream(sessionId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('export_stream_abort', { sessionId });
}

export async function quitApp(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('quit_app');
}

export async function pickImportJsonFiles(title: string, directory = false): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  const selected = await dialogOpen({
    title,
    multiple: !directory,
    directory,
    filters: directory ? undefined : [{ name: 'JSON', extensions: ['json'] }],
  });
  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}

export async function pickSaveJsonPath(title: string, defaultPath: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const result = await dialogSave({
    title,
    defaultPath,
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  return result ?? null;
}

export async function pickSaveCsvPath(title: string, defaultPath: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const result = await dialogSave({
    title,
    defaultPath,
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  return result ?? null;
}

export async function pickSavePngPath(title: string, defaultPath: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const result = await dialogSave({
    title,
    defaultPath,
    filters: [{ name: 'PNG', extensions: ['png'] }],
  });
  return result ?? null;
}

export async function pickSaveFolderPath(title: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await dialogOpen({
    title,
    directory: true,
    multiple: false,
  });
  if (!selected) return null;
  return Array.isArray(selected) ? (selected[0] ?? null) : selected;
}

export async function listenEvent<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<T>(event, (e) => handler(e.payload));
}
