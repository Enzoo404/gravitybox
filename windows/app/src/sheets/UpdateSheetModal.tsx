import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { BrandMark } from '../components/BrandMark';
import { Modal } from '../components/Modal';
import { useAppActions, useAppShell } from '../context/AppContext';
import { formatReleaseNoteLines } from '../lib/starPrompt';
import { openExternalUrl } from '../lib/tauri';

const RELEASES_URL = 'https://github.com/Enzoo404/gravitybox/releases';
const SCOOP_UPDATE_CMD = 'scoop update gravitybox';

function formatByteProgress(downloaded?: number, total?: number | null): string {
  const fmtMb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (typeof downloaded === 'number' && downloaded > 0 && typeof total === 'number' && total > 0) {
    return `${fmtMb(downloaded)} / ${fmtMb(total)}`;
  }
  if (typeof downloaded === 'number' && downloaded > 0) {
    return fmtMb(downloaded);
  }
  return '';
}

/**
 * Windows 应用内更新两段式弹窗（对齐 macOS UpdateSheetController Apple HIG）：
 * - 说明视图（notes）：单行极简头部（彻底去 Star）+ 更新要点 + 后台预下载轻提示（不顶走要点）；
 * - 进度视图（progress）：下载 / 校验 SHA-256 / 已就绪 / 正在安装（原子替换交接期间锁定关闭）；
 * - 按 installMode 分流：nsis 全自动静默升级、scoop 一键复制命令、portable 跳转 GitHub。
 */
export function UpdateSheetModal() {
  const { t, locale, appInfo, updateCheck, updateModalOpen, maskText } = useAppShell();
  const {
    closeUpdateModal,
    startUpdateDownload,
    cancelUpdateDownload,
    demoteUpdateDownloadToBackground,
    installDownloadedUpdate,
    showToast,
  } = useAppActions();

  const hasRelease = Boolean(
    updateCheck.latestVersion &&
      ['available', 'downloading', 'verifying', 'readyToInstall', 'installing', 'failed'].includes(
        updateCheck.status,
      ),
  );
  const installMode = appInfo?.installMode ?? 'portable';
  const canAutoInstall =
    installMode === 'nsis' && updateCheck.windowsInstallerAvailable !== false;

  const isDownloadingOrVerifying =
    updateCheck.status === 'downloading' || updateCheck.status === 'verifying';
  const isExplicitDownloading = isDownloadingOrVerifying && !updateCheck.downloadSilent;
  const isInstalling = updateCheck.status === 'installing';
  const isReady = updateCheck.status === 'readyToInstall';
  const isFailed = updateCheck.status === 'failed';

  const [viewMode, setViewMode] = useState<'notes' | 'progress'>('notes');
  const [cancelling, setCancelling] = useState(false);
  const prevOpenRef = useRef(false);
  const prevStatusRef = useRef(updateCheck.status);

  // 仅在弹窗新打开且处于显式下载、或刚进入 installing 时自动切换至进度视图；
  // downloading -> verifying 转换时不强制把正在查看更新日志的用户踢回进度视图。
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    const prevStatus = prevStatusRef.current;
    prevOpenRef.current = updateModalOpen;
    prevStatusRef.current = updateCheck.status;

    if (!updateModalOpen) {
      setViewMode('notes');
      setCancelling(false);
      return;
    }
    if (!isDownloadingOrVerifying) {
      setCancelling(false);
    }
    if (isInstalling) {
      setViewMode('progress');
    } else if (!wasOpen && isExplicitDownloading) {
      setViewMode('progress');
    } else if (isFailed && prevStatus !== 'failed') {
      setViewMode('notes');
    }
  }, [updateModalOpen, updateCheck.status, isDownloadingOrVerifying, isInstalling, isExplicitDownloading, isFailed]);

  const latestTag = updateCheck.latestVersion
    ? updateCheck.latestVersion.startsWith('v')
      ? updateCheck.latestVersion
      : `v${updateCheck.latestVersion}`
    : '';

  const openReleasePage = useCallback(() => {
    const target =
      updateCheck.releaseUrl && updateCheck.releaseUrl.startsWith('https://github.com/')
        ? updateCheck.releaseUrl
        : RELEASES_URL;
    void openExternalUrl(target).catch((e) => showToast(String(e), true));
  }, [updateCheck.releaseUrl, showToast]);

  const handleCopyScoopCmd = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(SCOOP_UPDATE_CMD);
      showToast(t('update.sheet.scoop_copied'));
      closeUpdateModal();
    } catch {
      showToast(SCOOP_UPDATE_CMD);
    }
  }, [showToast, t, closeUpdateModal]);

  const handlePrimaryAction = useCallback(() => {
    if (isInstalling) return;
    if (installMode === 'scoop') {
      void handleCopyScoopCmd();
      return;
    }
    if (!canAutoInstall) {
      openReleasePage();
      closeUpdateModal();
      return;
    }
    if (isReady) {
      setViewMode('progress');
      void installDownloadedUpdate();
      return;
    }
    if (isDownloadingOrVerifying) {
      setViewMode('progress');
      return;
    }
    setViewMode('progress');
    void startUpdateDownload({ silent: false });
  }, [
    isInstalling,
    installMode,
    handleCopyScoopCmd,
    canAutoInstall,
    openReleasePage,
    closeUpdateModal,
    isReady,
    isDownloadingOrVerifying,
    installDownloadedUpdate,
    startUpdateDownload,
  ]);

  const handleDismiss = () => {
    if (isInstalling) return;
    if (viewMode === 'progress' && (updateCheck.status === 'downloading' || updateCheck.status === 'verifying')) {
      demoteUpdateDownloadToBackground();
      return;
    }
    closeUpdateModal();
  };

  // Return 快捷键触发当前主操作（遵循 Apple HIG；若焦点落在非主按钮上则交由浏览器原生处理）
  useEffect(() => {
    if (!updateModalOpen || !hasRelease || isInstalling) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const active = document.activeElement as HTMLElement | null;
      if (active && active.tagName === 'BUTTON' && !active.dataset.updatePrimary) {
        return;
      }
      if (viewMode === 'progress' && (updateCheck.status === 'downloading' || updateCheck.status === 'verifying')) {
        return;
      }
      e.preventDefault();
      handlePrimaryAction();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [updateModalOpen, hasRelease, isInstalling, viewMode, updateCheck.status, handlePrimaryAction]);

  const showProgressView =
    viewMode === 'progress' &&
    (updateCheck.status === 'downloading' ||
      updateCheck.status === 'verifying' ||
      updateCheck.status === 'readyToInstall' ||
      updateCheck.status === 'installing');

  const notesTitle = isReady
    ? t('update.sheet.title_ready')
    : t('update.sheet.title_available');

  const notesPrimaryLabel = (() => {
    if (installMode === 'scoop') return t('update.sheet.scoop_copy_cmd');
    if (!canAutoInstall) return t('update.sheet.download_on_github');
    if (isFailed) return t('update.sheet.retry');
    if (isReady) return t('update.sheet.restart_install');
    if (isDownloadingOrVerifying) return t('update.sheet.view_progress');
    return t('about.install_now');
  })();

  const progressTitle = (() => {
    if (isInstalling) return t('update.sheet.title_installing', { tag: latestTag });
    if (isReady) return t('update.sheet.title_ready');
    if (updateCheck.status === 'verifying') return t('update.sheet.title_verifying', { tag: latestTag });
    return t('update.sheet.title_downloading', { tag: latestTag });
  })();

  const progressSubtitle = (() => {
    if (isInstalling) return t('update.sheet.subtitle_installing');
    if (isReady) return t('update.sheet.subtitle_ready');
    if (updateCheck.status === 'verifying') return t('update.sheet.subtitle_verifying_win');
    const bytesText = formatByteProgress(updateCheck.downloadedBytes, updateCheck.totalBytes);
    return bytesText || t('update.sheet.subtitle_downloading');
  })();

  const pct =
    typeof updateCheck.downloadProgressPercent === 'number' &&
    Number.isFinite(updateCheck.downloadProgressPercent)
      ? Math.max(0, Math.min(100, Math.round(updateCheck.downloadProgressPercent)))
      : null;
  const isIndeterminate =
    updateCheck.status === 'verifying' ||
    (updateCheck.status === 'downloading' && pct === null);
  const progressBarPct = isReady || isInstalling ? 100 : pct ?? 0;

  return (
    <Modal
      open={updateModalOpen && hasRelease}
      onClose={handleDismiss}
      dismissible={!isInstalling}
      maxWidth={452}
      ariaLabelledBy="gb-update-sheet-title"
    >
      {hasRelease && (
        <div
          data-testid="win-update-sheet"
          data-view-mode={showProgressView ? 'progress' : 'notes'}
          data-update-status={updateCheck.status}
          style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          {/* 单行极简头部（对齐 macOS，彻底去 Star） */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
              <div
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 9.5,
                  background: 'var(--pill-neutral-bg)',
                  border: '0.75px solid var(--pill-neutral-border)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <BrandMark size={21} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <h3 id="gb-update-sheet-title" style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
                  {showProgressView ? progressTitle : notesTitle}
                </h3>
                {!showProgressView && latestTag && (
                  <span className="gb-pill gb-pill-blue tabular">{latestTag}</span>
                )}
              </div>
            </div>

            {!showProgressView ? (
              <button
                type="button"
                className="gb-focusable"
                onClick={openReleasePage}
                style={{
                  border: 'none',
                  borderRadius: 4,
                  background: 'transparent',
                  color: 'var(--blue-text)',
                  fontSize: 12,
                  fontWeight: 500,
                  cursor: 'pointer',
                  padding: '2px 4px',
                  flexShrink: 0,
                }}
              >
                {t('update.sheet.full_notes')}
              </button>
            ) : !isInstalling ? (
              <button
                type="button"
                className="gb-focusable"
                disabled={cancelling}
                onClick={() => setViewMode('notes')}
                style={{
                  border: 'none',
                  borderRadius: 4,
                  background: 'transparent',
                  color: 'var(--blue-text)',
                  fontSize: 12,
                  fontWeight: 500,
                  cursor: cancelling ? 'default' : 'pointer',
                  opacity: cancelling ? 0.5 : 1,
                  padding: '2px 4px',
                  flexShrink: 0,
                }}
              >
                {t('update.sheet.view_notes')}
              </button>
            ) : null}
          </div>

          {/* 视图 1：更新说明要点 */}
          {!showProgressView && (
            <>
              <div
                className="gb-subcard"
                style={{
                  padding: '12px 14px',
                  maxHeight: 224,
                  overflowY: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                {formatReleaseNoteLines(updateCheck.changelog, t('update.default_changelog'), locale).map(
                  (item, idx) => (
                    <div
                      key={idx}
                      style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5, lineHeight: 1.5 }}
                    >
                      <span
                        style={{
                          width: 5.5,
                          height: 5.5,
                          borderRadius: '50%',
                          background: 'var(--text-tertiary)',
                          marginTop: 7,
                          flexShrink: 0,
                        }}
                      />
                      <span>{item.text}</span>
                    </div>
                  ),
                )}
              </div>

              {/* 下载/校验进行中（无论静默预下载或切回阅读日志）：不顶走更新要点，底部轻提示且主按钮切为「查看进度」 */}
              {isDownloadingOrVerifying && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    fontSize: 11.5,
                    color: 'var(--text-secondary)',
                  }}
                >
                  <span>
                    {updateCheck.status === 'verifying'
                      ? t('update.sheet.bg_verifying')
                      : pct !== null
                        ? `${t('update.sheet.bg_downloading')} ${pct}%`
                        : t('update.sheet.bg_fetching')}
                  </span>
                </div>
              )}

              {/* 失败错误提示 */}
              {isFailed && updateCheck.error && (
                <div
                  role="alert"
                  style={{
                    fontSize: 12,
                    color: 'var(--warning)',
                    lineHeight: 1.45,
                  }}
                >
                  {maskText(updateCheck.error)}
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="gb-btn" onClick={closeUpdateModal}>
                  {t('update.sheet.later')}
                </button>
                <button
                  type="button"
                  data-update-primary="true"
                  className="gb-btn gb-btn-primary"
                  onClick={handlePrimaryAction}
                >
                  {notesPrimaryLabel}
                </button>
              </div>
            </>
          )}

          {/* 视图 2：下载 / 校验 / 就绪 / 正在安装进度 */}
          {showProgressView && (
            <>
              <div
                className="gb-subcard"
                style={{
                  padding: '14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{progressSubtitle}</span>
                  {updateCheck.status === 'downloading' && pct !== null && (
                    <span className="tabular" style={{ fontSize: 12, fontWeight: 600, color: 'var(--blue-text)' }}>
                      {pct}%
                    </span>
                  )}
                  {isReady && <CheckCircle2 size={15} style={{ color: 'var(--success)', flexShrink: 0 }} />}
                </div>

                {!isReady && (
                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={isIndeterminate ? undefined : progressBarPct}
                    style={{
                      height: 6,
                      borderRadius: 999,
                      background: 'var(--pill-neutral-bg)',
                      overflow: 'hidden',
                      position: 'relative',
                    }}
                  >
                    {isIndeterminate ? (
                      <div className="gb-progress-indeterminate" />
                    ) : (
                      <div
                        style={{
                          height: '100%',
                          width: `${progressBarPct}%`,
                          borderRadius: 999,
                          background: 'var(--blue)',
                          transition: 'width 180ms ease-out',
                        }}
                      />
                    )}
                  </div>
                )}
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent:
                    updateCheck.status === 'downloading' || updateCheck.status === 'verifying'
                      ? 'space-between'
                      : 'flex-end',
                  gap: 8,
                }}
              >
                {(updateCheck.status === 'downloading' || updateCheck.status === 'verifying') && (
                  <button
                    type="button"
                    className="gb-btn gb-btn-ghost"
                    disabled={cancelling}
                    onClick={() => {
                      if (cancelling) return;
                      setCancelling(true);
                      void cancelUpdateDownload().finally(() => setCancelling(false));
                    }}
                  >
                    {cancelling
                      ? t('update.sheet.cancelling')
                      : updateCheck.status === 'verifying'
                        ? t('update.sheet.cancel_update')
                        : t('about.cancel_download')}
                  </button>
                )}

                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {(updateCheck.status === 'downloading' || updateCheck.status === 'verifying') && (
                    <button
                      type="button"
                      className="gb-btn"
                      disabled={cancelling}
                      onClick={demoteUpdateDownloadToBackground}
                    >
                      {t('update.sheet.continue_background')}
                    </button>
                  )}

                  {isReady && (
                    <>
                      <button type="button" className="gb-btn" onClick={closeUpdateModal}>
                        {t('update.sheet.later')}
                      </button>
                      <button
                        type="button"
                        data-update-primary="true"
                        className="gb-btn gb-btn-primary"
                        onClick={handlePrimaryAction}
                      >
                        {t('update.sheet.restart_install')}
                      </button>
                    </>
                  )}

                  {isInstalling && (
                    <button type="button" className="gb-btn gb-btn-primary" disabled>
                      {t('about.installing_btn')}
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
