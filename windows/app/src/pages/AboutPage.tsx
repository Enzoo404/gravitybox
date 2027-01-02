import { memo, useEffect, useState } from 'react';
import { CheckCircle2, Compass, Copy, Cpu, Folder, Heart, RotateCw, ShieldCheck, Star } from 'lucide-react';
import { BrandMark } from '../components/BrandMark';
import { ToggleSwitch } from '../components/ToggleSwitch';
import { useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import { openExternalUrl, openFolder } from '../lib/tauri';

const WEBSITE_ZH_URL = 'https://gravitybox.zanenx.com/?lang=zh-CN';
const WEBSITE_EN_URL = 'https://gravitybox.zanenx.com/?lang=en';
const SPONSOR_URL = 'https://gravitybox.zanenx.com/?lang=zh-CN#support';
const REPO_URL = 'https://github.com/Enzoo404/gravitybox';
const ISSUES_URL = 'https://github.com/Enzoo404/gravitybox/issues';
const LATEST_RELEASE_URL = 'https://github.com/Enzoo404/gravitybox/releases/latest';

export const AboutPage = memo(function AboutPage() {
  const {
    t,
    locale,
    config,
    appInfo,
    updateCheck,
    maskText,
  } = useAppShell();
  const { reachable, status } = useLiveStatus();
  const {
    updateConfig,
    checkForUpdates,
    openUpdateModal,
    markStarClicked,
    showToast,
  } = useAppActions();

  const version = appInfo?.version ?? (typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '1.4.6');
  const agVersion = appInfo?.antigravity?.version || (status.appVersion && status.appVersion !== 'fixture' ? status.appVersion : '');
  const targetAppDisplay = agVersion ? `Antigravity ${agVersion}` : t('about.antigravity_stable');
  const stateDir = appInfo?.stateDir ?? '';
  const displayStateDir = config.privacyMaskAccounts
    ? stateDir
        .replace(/([A-Za-z]:\\Users\\)([^\\]+)/i, '$1***')
        .replace(/(\/(?:Users|home)\/)([^/]+)/, '$1***')
    : stateDir;
  const checkingUpdate = updateCheck.status === 'checking';
  const latestTag = updateCheck.latestVersion
    ? updateCheck.latestVersion.startsWith('v')
      ? updateCheck.latestVersion
      : `v${updateCheck.latestVersion}`
    : '';
  const hasActiveUpdateFlow =
    updateCheck.status === 'available' ||
    updateCheck.status === 'downloading' ||
    updateCheck.status === 'verifying' ||
    updateCheck.status === 'readyToInstall' ||
    updateCheck.status === 'installing';
  const downloadPct =
    typeof updateCheck.downloadProgressPercent === 'number' &&
    Number.isFinite(updateCheck.downloadProgressPercent) &&
    updateCheck.downloadProgressPercent > 0
      ? Math.round(updateCheck.downloadProgressPercent)
      : null;

  // GitHub 限流解除前以「前往下载页」替代「重试」，到点后自动恢复重试。
  const [nowMs, setNowMs] = useState(() => Date.now());
  const retryAt = updateCheck.status === 'failed' && typeof updateCheck.retryAt === 'number' ? updateCheck.retryAt : null;
  useEffect(() => {
    if (retryAt === null) return;
    const delay = retryAt - Date.now();
    if (delay <= 0) {
      setNowMs(Date.now());
      return;
    }
    const timer = window.setTimeout(() => setNowMs(Date.now()), Math.min(delay + 500, 2_147_000_000));
    return () => window.clearTimeout(timer);
  }, [retryAt]);
  const rateLimited = updateCheck.status === 'failed' && updateCheck.errorCode === 'rate_limited';
  const rateLimitActive = rateLimited && (retryAt === null || retryAt > nowMs);
  const failedMessage = (() => {
    if (updateCheck.status !== 'failed') return '';
    if (rateLimited) {
      if (retryAt !== null && retryAt > nowMs) {
        const time = new Date(retryAt).toLocaleTimeString(locale === 'en' ? 'en-US' : 'zh-CN', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
        return t('about.status.rate_limited', { time });
      }
      return t('about.status.rate_limited_later');
    }
    if (updateCheck.errorCode === 'access_denied') return t('about.status.access_denied');
    return t('about.status.failed', { message: maskText(updateCheck.error || '') });
  })();

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(t('common.copied_clipboard'));
    } catch {
      // Ignore clipboard error
    }
  };

  const handleOpenStarRepo = () => {
    markStarClicked();
    void openExternalUrl(REPO_URL).catch((e) => showToast(String(e), true));
  };

  return (
    <div className="gb-page-inner gb-fade-in">
      <div className="gb-page-header">
        <h1 className="gb-page-title">{t('about.title')}</h1>
      </div>

      {/* Hero Card */}
      <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <div
              style={{
                width: 48,
                height: 48,
                borderRadius: 12,
                background: 'var(--pill-neutral-bg)',
                border: '0.75px solid var(--pill-neutral-border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <BrandMark size={30} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 18, fontWeight: 700 }}>GravityBox</span>
                <span className="gb-pill gb-pill-blue">v{version}</span>
              </div>
            </div>
          </div>
          {/* Hero 右侧全状态仅保留 1 个操作按钮（对齐 macOS Apple HIG） */}
          {!hasActiveUpdateFlow ? (
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={!reachable || checkingUpdate}
              onClick={() => void checkForUpdates({ silent: false })}
            >
              <RotateCw size={11.5} className={checkingUpdate ? 'gb-spin' : undefined} />
              <span>{t('about.check_update')}</span>
            </button>
          ) : updateCheck.status === 'installing' ? (
            <button type="button" className="gb-btn gb-btn-primary gb-btn-sm" disabled>
              <span>{t('about.installing_btn')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="gb-btn gb-btn-primary gb-btn-sm"
              onClick={openUpdateModal}
            >
              <span>
                {(updateCheck.status === 'downloading' || updateCheck.status === 'verifying') &&
                !updateCheck.downloadSilent
                  ? t('about.view_progress')
                  : t('about.view_update')}
              </span>
            </button>
          )}
        </div>

        {/* Controlled Release Update Check Status Row (VC-P1-29) */}
        {updateCheck.status !== 'idle' && (
          <div
            className="gb-subcard"
            style={{
              padding: '9px 12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              fontSize: 11.5,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
              {updateCheck.status === 'checking' && (
                <>
                  <RotateCw size={12} className="gb-spin" style={{ color: 'var(--blue)', flexShrink: 0 }} />
                  <span style={{ color: 'var(--text-secondary)' }}>{t('about.status.checking')}</span>
                </>
              )}
              {updateCheck.status === 'upToDate' && (
                <>
                  <CheckCircle2 size={13} style={{ color: 'var(--success)', flexShrink: 0 }} />
                  <span style={{ color: 'var(--success)', fontWeight: 500 }}>{t('about.status.up_to_date')}</span>
                </>
              )}
              {updateCheck.status === 'available' && (
                <span style={{ color: 'var(--blue-text)', fontWeight: 600 }}>
                  {t('about.status.available', { tag: latestTag })}
                </span>
              )}
              {updateCheck.status === 'downloading' && (
                <>
                  <RotateCw size={12} className="gb-spin" style={{ color: 'var(--blue)', flexShrink: 0 }} />
                  <span style={{ color: 'var(--text)', fontWeight: 500 }}>
                    {t('about.status.downloading', { tag: latestTag })}
                  </span>
                </>
              )}
              {updateCheck.status === 'verifying' && (
                <>
                  <RotateCw size={12} className="gb-spin" style={{ color: 'var(--blue)', flexShrink: 0 }} />
                  <span style={{ color: 'var(--text)', fontWeight: 500 }}>
                    {t('about.status.verifying', { tag: latestTag })}
                  </span>
                </>
              )}
              {updateCheck.status === 'readyToInstall' && (
                <>
                  <CheckCircle2 size={13} style={{ color: 'var(--success)', flexShrink: 0 }} />
                  <span style={{ color: 'var(--text)', fontWeight: 600 }}>
                    {t('about.status.ready', { tag: latestTag })}
                  </span>
                </>
              )}
              {updateCheck.status === 'installing' && (
                <>
                  <RotateCw size={12} className="gb-spin" style={{ color: 'var(--blue)', flexShrink: 0 }} />
                  <span style={{ color: 'var(--text)', fontWeight: 500 }}>
                    {t('about.status.installing', { tag: latestTag })}
                  </span>
                </>
              )}
              {updateCheck.status === 'failed' && (
                <span style={{ color: 'var(--warning)' }}>
                  {failedMessage}
                </span>
              )}
            </div>

            {updateCheck.status === 'downloading' && (
              <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }}>
                {downloadPct !== null
                  ? t('about.status.downloading_progress', { pct: downloadPct })
                  : t('about.status.downloading_meta')}
              </span>
            )}
            {updateCheck.status === 'installing' && (
              <span style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }}>
                {t('about.status.installing_meta')}
              </span>
            )}
            {updateCheck.status === 'failed' && rateLimitActive && (
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                onClick={() => void openExternalUrl(LATEST_RELEASE_URL).catch((e) => showToast(String(e), true))}
              >
                {t('about.open_download_page')}
              </button>
            )}
            {updateCheck.status === 'failed' && !rateLimitActive && (
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={!reachable || checkingUpdate}
                onClick={() =>
                  updateCheck.latestVersion && appInfo?.installMode === 'nsis'
                    ? openUpdateModal()
                    : void checkForUpdates({ silent: false })
                }
              >
                {t('about.status.retry_meta')}
              </button>
            )}
          </div>
        )}

        <div className="gb-divider" />

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>{t('about.auto_update')}</span>
          <ToggleSwitch
            checked={config.autoUpdateEnabled}
            onChange={(next) => void updateConfig({ autoUpdateEnabled: next })}
            ariaLabel={t('about.auto_update')}
          />
        </div>
      </div>

      {/* Runtime Info Card */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', paddingLeft: 2 }}>
          {t('about.section.runtime')}
        </div>
        <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
              <div className="gb-icon-badge gb-icon-well gb-icon-well--indigo">
                <Cpu size={14} />
              </div>
              <span style={{ fontSize: 13, fontWeight: 600 }}>{t('about.target_app')}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="tabular selectable" style={{ fontSize: 12.5, fontWeight: 500 }}>
                {targetAppDisplay}
              </span>
              <button
                type="button"
                className="gb-btn gb-btn-ghost gb-icon-btn"
                title={t('about.copy_version_info')}
                aria-label={t('about.copy_version_info')}
                onClick={() =>
                  void copyText(
                    `GravityBox v${version} · ${targetAppDisplay} · ${appInfo?.osLabel ?? 'Windows'}`,
                  )
                }
              >
                <Copy size={12} />
              </button>
            </div>
          </div>

          <div className="gb-divider" />

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 11, flexShrink: 0 }}>
              <div className="gb-icon-badge gb-icon-well gb-icon-well--teal">
                <Folder size={14} />
              </div>
              <span style={{ fontSize: 13, fontWeight: 600 }}>{t('about.data_dir')}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <span
                className="selectable"
                style={{
                  fontSize: 12,
                  color: 'var(--text-secondary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={displayStateDir}
              >
                {displayStateDir}
              </span>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={!stateDir}
                onClick={() => stateDir && void openFolder(stateDir).catch((e) => showToast(String(e), true))}
              >
                {t('about.reveal_data')}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Open Source & Support Card */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', paddingLeft: 2 }}>
          {t('about.section.open_source')}
        </div>
        <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0, flex: '1 1 240px' }}>
              <div className="gb-icon-badge gb-icon-well gb-icon-well--amber">
                <Star size={14} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{t('about.project.title')}</div>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                  {t('about.project.subtitle')}
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                style={{ minWidth: 68, justifyContent: 'center' }}
                onClick={() => void openExternalUrl(ISSUES_URL).catch((e) => showToast(String(e), true))}
              >
                <span>Issues</span>
              </button>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                style={{ minWidth: 74, justifyContent: 'center' }}
                aria-label={t('about.project.star_a11y')}
                onClick={handleOpenStarRepo}
              >
                <Star size={11.5} fill="currentColor" style={{ color: 'var(--warning)' }} />
                <span>Star</span>
              </button>
            </div>
          </div>

          <div className="gb-divider" />

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0, flex: '1 1 240px' }}>
              <div className="gb-icon-badge gb-icon-well gb-icon-well--blue">
                <Compass size={14} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{t('about.website.title')}</div>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                  {t('about.website.subtitle')}
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                style={{ minWidth: locale === 'en' ? 74 : 68, justifyContent: 'center' }}
                aria-label={t('about.website.open_a11y')}
                onClick={() =>
                  void openExternalUrl(locale === 'en' ? WEBSITE_EN_URL : WEBSITE_ZH_URL).catch((e) =>
                    showToast(String(e), true),
                  )
                }
              >
                <span>{t('about.website.open')}</span>
              </button>
              {locale !== 'en' && (
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  style={{ minWidth: 74, justifyContent: 'center' }}
                  aria-label={t('about.website.sponsor_a11y')}
                  onClick={() => void openExternalUrl(SPONSOR_URL).catch((e) => showToast(String(e), true))}
                >
                  <Heart size={11.5} fill="currentColor" style={{ color: 'var(--sponsor-heart)' }} />
                  <span>{t('about.website.sponsor')}</span>
                </button>
              )}
            </div>
          </div>

          <div className="gb-divider" />

          <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--emerald">
              <ShieldCheck size={14} />
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
              {t('about.security.local_notice')}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
