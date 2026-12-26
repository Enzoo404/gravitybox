import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { readStarPromptDismissed, writeStarPromptDismissed } from '../lib/starPrompt';
import {
  backendRequest,
  backendRequestRaw,
  installWindowsUpdate,
} from '../lib/tauri';
import type {
  AppInfo,
  ReleaseUpdateCheckReply,
  ReleaseUpdateDownloadReply,
  ReleaseUpdateDownloadStatus,
  UiConfig,
} from '../lib/types';
import type { UpdateCheckState } from './app-context-types';

export interface UseReleaseUpdaterParams {
  windowRole: 'main' | 'tray';
  configLoaded: boolean;
  config: UiConfig;
  reachable: boolean;
  appInfo: AppInfo | null;
  mountedRef: MutableRefObject<boolean>;
  t: (key: string, params?: Record<string, string | number>) => string;
  showToast: (message: string, error?: boolean) => void;
}

export function useReleaseUpdater({
  windowRole,
  configLoaded,
  config,
  reachable,
  appInfo,
  mountedRef,
  t,
}: UseReleaseUpdaterParams) {
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckState>({ status: 'idle' });
  const updateCheckRef = useRef<UpdateCheckState>(updateCheck);
  updateCheckRef.current = updateCheck;
  const appInfoRef = useRef<AppInfo | null>(appInfo);
  appInfoRef.current = appInfo;
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [starPromptDismissed, setStarPromptDismissed] = useState<boolean>(() => readStarPromptDismissed());
  const updateCheckInFlightRef = useRef(false);
  const readyExpectedShaRef = useRef<string | null>(null);
  const demotedDownloadVersionRef = useRef<string | null>(null);

  const openUpdateModal = useCallback(() => setUpdateModalOpen(true), []);
  const closeUpdateModal = useCallback(() => {
    if (updateCheckRef.current.status === 'installing') return;
    setUpdateModalOpen(false);
  }, []);
  const markStarClicked = useCallback(() => {
    writeStarPromptDismissed();
    setStarPromptDismissed(true);
  }, []);

  const applyDownloadStatusSnapshot = useCallback((dl: ReleaseUpdateDownloadStatus) => {
    setUpdateCheck((prev) => {
      if (prev.status === 'installing') return prev;
      const dlVersion = (dl.version ?? prev.latestVersion ?? '').trim().replace(/^v/i, '');
      const isLocallyDemoted =
        Boolean(demotedDownloadVersionRef.current) &&
        Boolean(dlVersion) &&
        demotedDownloadVersionRef.current === dlVersion;
      if (dl.phase === 'downloading' || dl.phase === 'verifying') {
        readyExpectedShaRef.current = null;
        return {
          ...prev,
          status: dl.phase,
          latestVersion: dl.version ?? prev.latestVersion ?? null,
          tagName: dl.tagName ?? prev.tagName ?? null,
          downloadedBytes: dl.downloadedBytes,
          totalBytes: dl.totalBytes,
          downloadProgressPercent: dl.percent,
          downloadSilent: Boolean(dl.silent) || isLocallyDemoted,
          error: undefined,
          errorCode: undefined,
        };
      }
      if (dl.phase === 'ready') {
        demotedDownloadVersionRef.current = null;
        readyExpectedShaRef.current =
          typeof dl.expectedSha256 === 'string' && /^[0-9a-f]{64}$/i.test(dl.expectedSha256.trim())
            ? dl.expectedSha256.trim().toLowerCase()
            : null;
        return {
          ...prev,
          status: 'readyToInstall',
          latestVersion: dl.version ?? prev.latestVersion ?? null,
          tagName: dl.tagName ?? prev.tagName ?? null,
          downloadedBytes: dl.downloadedBytes,
          totalBytes: dl.totalBytes,
          downloadProgressPercent: 100,
          downloadSilent: false,
          error: undefined,
          errorCode: undefined,
        };
      }
      if (dl.phase === 'cancelled') {
        demotedDownloadVersionRef.current = null;
        readyExpectedShaRef.current = null;
        return {
          ...prev,
          status: prev.latestVersion ? 'available' : 'idle',
          downloadProgressPercent: null,
          downloadedBytes: 0,
          totalBytes: null,
          downloadSilent: false,
          error: undefined,
          errorCode: undefined,
        };
      }
      if (dl.phase === 'failed') {
        demotedDownloadVersionRef.current = null;
        readyExpectedShaRef.current = null;
        // 后台静默预下载或用户已降级到后台的下载瞬时失败不打扰用户、保留可用版本状态；显式前景下载失败才展示错误与重试按钮。
        if (prev.downloadSilent || isLocallyDemoted) {
          return {
            ...prev,
            status: prev.latestVersion ? 'available' : 'idle',
            downloadProgressPercent: null,
            downloadedBytes: 0,
            totalBytes: null,
            downloadSilent: false,
          };
        }
        return {
          ...prev,
          status: 'failed',
          downloadProgressPercent: null,
          downloadSilent: false,
          error: dl.error || t('update.error.save_failed'),
          errorCode: dl.errorCode ?? undefined,
        };
      }
      return prev;
    });
  }, [t]);

  const startUpdateDownload = useCallback(
    async (opts?: { silent?: boolean; releaseOverride?: Partial<UpdateCheckState> }): Promise<void> => {
      const current = { ...updateCheckRef.current, ...(opts?.releaseOverride ?? {}) };
      const version = (current.latestVersion ?? '').trim().replace(/^v/i, '');
      if (!version) return;
      const silent = opts?.silent === true;
      demotedDownloadVersionRef.current = silent ? version : null;
      setUpdateCheck((prev) => ({
        ...prev,
        ...(opts?.releaseOverride ?? {}),
        status: 'downloading',
        downloadSilent: silent,
        downloadProgressPercent: prev.status === 'downloading' ? prev.downloadProgressPercent ?? null : null,
        downloadedBytes: prev.status === 'downloading' ? prev.downloadedBytes ?? 0 : 0,
        error: undefined,
        errorCode: undefined,
      }));
      try {
        const res = await backendRequestRaw<ReleaseUpdateDownloadReply>({
          command: 'release_update_download_start',
          version,
          tagName: current.tagName ?? `v${version}`,
          installerUrl: current.installerUrl ?? undefined,
          sha256Url: current.sha256Url ?? undefined,
          silent,
        });
        if (!mountedRef.current) return;
        if (res?.ok && res.state) {
          applyDownloadStatusSnapshot(res.state);
        } else if (!silent) {
          setUpdateCheck((prev) => ({
            ...prev,
            status: 'failed',
            downloadSilent: false,
            error: res?.error || t('update.error.save_failed'),
          }));
        } else {
          setUpdateCheck((prev) => ({
            ...prev,
            status: prev.latestVersion ? 'available' : 'idle',
            downloadSilent: false,
          }));
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (!silent) {
          setUpdateCheck((prev) => ({
            ...prev,
            status: 'failed',
            downloadSilent: false,
            error: err instanceof Error ? err.message : String(err),
          }));
        } else {
          setUpdateCheck((prev) => ({
            ...prev,
            status: prev.latestVersion ? 'available' : 'idle',
            downloadSilent: false,
          }));
        }
      }
    },
    [applyDownloadStatusSnapshot, t],
  );

  const cancelUpdateDownload = useCallback(async (): Promise<void> => {
    try {
      const res = await backendRequest<ReleaseUpdateDownloadReply>({
        command: 'release_update_download_cancel',
      });
      if (!mountedRef.current) return;
      if (res?.state) {
        applyDownloadStatusSnapshot(res.state);
        return;
      }
    } catch {
      // Fall through to local reset
    }
    if (mountedRef.current) {
      setUpdateCheck((prev) => ({
        ...prev,
        status: prev.latestVersion ? 'available' : 'idle',
        downloadProgressPercent: null,
        downloadedBytes: 0,
        totalBytes: null,
        downloadSilent: false,
      }));
    }
  }, [applyDownloadStatusSnapshot]);

  const demoteUpdateDownloadToBackground = useCallback(() => {
    const cur = updateCheckRef.current;
    if (cur.status === 'downloading' || cur.status === 'verifying') {
      const version = (cur.latestVersion ?? '').trim().replace(/^v/i, '');
      if (version) demotedDownloadVersionRef.current = version;
    }
    setUpdateCheck((prev) =>
      prev.status === 'downloading' || prev.status === 'verifying'
        ? { ...prev, downloadSilent: true }
        : prev,
    );
    setUpdateModalOpen(false);
  }, []);

  const installDownloadedUpdate = useCallback(async (): Promise<void> => {
    const version = (updateCheckRef.current.latestVersion ?? '').trim().replace(/^v/i, '');
    if (!version || updateCheckRef.current.status === 'installing') return;
    setUpdateCheck((prev) => ({ ...prev, status: 'installing', error: undefined, errorCode: undefined }));
    try {
      await installWindowsUpdate(version, readyExpectedShaRef.current);
    } catch (err) {
      if (!mountedRef.current) return;
      setUpdateCheck((prev) => ({
        ...prev,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, []);

  // 仅在下载/校验活跃期串行 300ms 轮询状态（单飞防叠加乱序），进入就绪/失败/空闲后立即停表
  useEffect(() => {
    if (updateCheck.status !== 'downloading' && updateCheck.status !== 'verifying') return;
    let active = true;
    let timer: number | null = null;
    const scheduleNext = () => {
      if (!active || !mountedRef.current) return;
      timer = window.setTimeout(() => {
        timer = null;
        void poll();
      }, 300);
    };
    const poll = async () => {
      try {
        const res = await backendRequestRaw<ReleaseUpdateDownloadReply>({
          command: 'release_update_download_status',
        });
        if (!active || !mountedRef.current || !res?.ok || !res.state) return;
        applyDownloadStatusSnapshot(res.state);
      } catch {
        // Ignore transient poll errors
      } finally {
        scheduleNext();
      }
    };
    scheduleNext();
    return () => {
      active = false;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
  }, [updateCheck.status, applyDownloadStatusSnapshot]);

  // VC-P1-29: Controlled read-only release update check via backend proxy-aware IPC
  const checkForUpdates = useCallback(
    async (opts?: { silent?: boolean }): Promise<ReleaseUpdateCheckReply | null> => {
      if (updateCheckInFlightRef.current) return null;
      const curStatus = updateCheckRef.current.status;
      if (curStatus === 'downloading' || curStatus === 'verifying' || curStatus === 'installing') {
        if (!opts?.silent && updateCheckRef.current.latestVersion) {
          setUpdateModalOpen(true);
        }
        return null;
      }
      updateCheckInFlightRef.current = true;
      const preservedReady =
        curStatus === 'readyToInstall' && updateCheckRef.current.latestVersion
          ? { ...updateCheckRef.current }
          : null;
      if (!opts?.silent && !preservedReady) {
        setUpdateCheck((prev) => ({ ...prev, status: 'checking', error: undefined }));
      }
      try {
        const res = await backendRequestRaw<ReleaseUpdateCheckReply>({
          command: 'release_update_check',
        });
        if (!mountedRef.current) return res;
        if (res && res.ok) {
          const checkedAt = Date.now();
          try {
            localStorage.setItem('gb.lastUpdateCheckAt', String(checkedAt));
            localStorage.removeItem('gb.updateCheckRetryAt');
          } catch {
            // Ignore storage unavailable
          }
          const hasApplicableWindowsUpdate = Boolean(res.hasUpdate) && res.windowsAssetAvailable !== false;
          const nextVersion = res.latestVersion ?? null;
          const nextTag = res.tagName ?? (nextVersion ? `v${nextVersion}` : null);
          const alreadyReadyForSame =
            hasApplicableWindowsUpdate &&
            preservedReady &&
            preservedReady.latestVersion === nextVersion;
          const nextState: UpdateCheckState = {
            status: hasApplicableWindowsUpdate
              ? alreadyReadyForSame
                ? 'readyToInstall'
                : 'available'
              : 'upToDate',
            currentVersion: res.currentVersion,
            latestVersion: nextVersion,
            tagName: nextTag,
            releaseUrl: res.releaseUrl ?? null,
            publishedAt: res.publishedAt ?? null,
            changelog: res.changelog ?? null,
            windowsInstallerAvailable: res.windowsInstallerAvailable,
            installerUrl: res.windowsInstallerUrl ?? null,
            sha256Url: res.windowsInstallerSha256Url ?? null,
            downloadProgressPercent: alreadyReadyForSame ? 100 : null,
            downloadedBytes: alreadyReadyForSame ? preservedReady?.downloadedBytes ?? 0 : 0,
            totalBytes: alreadyReadyForSame ? preservedReady?.totalBytes ?? null : null,
            downloadSilent: false,
            checkedAt,
          };
          setUpdateCheck(nextState);
          if (!opts?.silent && hasApplicableWindowsUpdate) {
            setUpdateModalOpen(true);
          }
          // 与 macOS 对齐：NSIS 安装版发现新版本后在后台静默预下载，绝不顶走更新要点视图。
          const canSilentPreDownload =
            hasApplicableWindowsUpdate &&
            !alreadyReadyForSame &&
            appInfoRef.current?.installMode === 'nsis' &&
            res.windowsInstallerAvailable !== false;
          if (canSilentPreDownload) {
            void startUpdateDownload({ silent: true, releaseOverride: nextState });
          }
        } else {
          const errMsg = res?.error || t('about.status.failed', { message: t('common.unknown') });
          const retryAt = typeof res?.retryAt === 'number' && Number.isFinite(res.retryAt) ? res.retryAt : null;
          if (res?.errorCode === 'rate_limited') {
            // 限流期间暂停后台自动检查，避免越查越触发限流；未知解除时间时保守顺延 1 小时。
            try {
              localStorage.setItem('gb.updateCheckRetryAt', String(retryAt ?? Date.now() + 60 * 60 * 1000));
            } catch {
              // Ignore storage unavailable
            }
          }
          if (!opts?.silent) {
            setUpdateCheck({
              status: 'failed',
              error: errMsg,
              errorCode: res?.errorCode,
              retryAt,
              checkedAt: Date.now(),
            });
          } else if (preservedReady) {
            setUpdateCheck(preservedReady);
          }
        }
        return res;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (mountedRef.current && !opts?.silent) {
          setUpdateCheck({
            status: 'failed',
            error: errMsg,
            checkedAt: Date.now(),
          });
        } else if (mountedRef.current && preservedReady) {
          setUpdateCheck(preservedReady);
        }
        return null;
      } finally {
        updateCheckInFlightRef.current = false;
      }
    },
    [startUpdateDownload, t],
  );


  const checkForUpdatesRef = useRef(checkForUpdates);
  checkForUpdatesRef.current = checkForUpdates;
  useEffect(() => {
    if (windowRole !== 'main' || !configLoaded || !config.autoUpdateEnabled || !reachable) return;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const maybeCheck = () => {
      try {
        const lastRaw = localStorage.getItem('gb.lastUpdateCheckAt');
        const last = lastRaw ? Number(lastRaw) : 0;
        if (Number.isFinite(last) && last > 0 && Date.now() - last < DAY_MS) {
          return;
        }
        const retryAtRaw = localStorage.getItem('gb.updateCheckRetryAt');
        const retryAt = retryAtRaw ? Number(retryAtRaw) : 0;
        if (Number.isFinite(retryAt) && retryAt > Date.now()) {
          return;
        }
      } catch {
        // Proceed if storage unavailable
      }
      void checkForUpdatesRef.current({ silent: true });
    };
    const bootTimer = window.setTimeout(maybeCheck, 5000);
    const hourlyTimer = window.setInterval(maybeCheck, 60 * 60 * 1000);
    return () => {
      window.clearTimeout(bootTimer);
      window.clearInterval(hourlyTimer);
    };
  }, [windowRole, configLoaded, config.autoUpdateEnabled, reachable]);


  return {
    updateCheck,
    setUpdateCheck,
    updateModalOpen,
    setUpdateModalOpen,
    starPromptDismissed,
    openUpdateModal,
    closeUpdateModal,
    markStarClicked,
    checkForUpdates,
    startUpdateDownload,
    cancelUpdateDownload,
    demoteUpdateDownloadToBackground,
    installDownloadedUpdate,
  };
}
