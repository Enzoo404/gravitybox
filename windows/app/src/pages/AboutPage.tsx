import { memo } from 'react';
import { CheckCircle2, Copy, Cpu, Folder, RotateCw, ShieldCheck, Star } from 'lucide-react';
import { BrandMark } from '../components/BrandMark';
import { ToggleSwitch } from '../components/ToggleSwitch';
import { useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import { openExternalUrl, openFolder } from '../lib/tauri';

const REPO_URL = 'https://github.com/Enzoo404/gravitybox';
const ISSUES_URL = 'https://github.com/Enzoo404/gravitybox/issues';

export const AboutPage = memo(function AboutPage() {
  const {
    t,
    locale,
    config,
    appInfo,
    updateCheck,
    starPromptDismissed,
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

  const version = appInfo?.version ?? (typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '1.3.1');
  const agVersion = appInfo?.antigravity?.version || (status.appVersion && status.appVersion !== 'fixture' ? status.appVersion : '');
  const targetAppDisplay = agVersion ? `Antigravity ${agVersion}` : t('about.antigravity_stable');
  const stateDir = appInfo?.stateDir ?? '';
  const checkingUpdate = updateCheck.status === 'checking';

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(locale === 'en' ? 'Copied to clipboard' : '已复制到剪贴板');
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
              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 3 }}>
                {locale === 'en'
                  ? 'Native Windows Companion for Antigravity · Localization, Quota, Accounts & Usage'
                  : 'Antigravity Windows 原生伴侣 · 双语热汉化、配额监控、多账号切换与用量统计'}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={!reachable || checkingUpdate}
            onClick={() => void checkForUpdates({ silent: false })}
          >
            <RotateCw size={11.5} className={checkingUpdate ? 'gb-spin' : undefined} />
            <span>{t('about.check_update')}</span>
          </button>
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
                  {t('about.status.available', {
                    tag: updateCheck.latestVersion
                      ? (updateCheck.latestVersion.startsWith('v') ? updateCheck.latestVersion : `v${updateCheck.latestVersion}`)
                      : '',
                  })}
                </span>
              )}
              {updateCheck.status === 'failed' && (
                <span style={{ color: 'var(--warning)' }}>
                  {t('about.status.failed', { message: maskText(updateCheck.error || '') })}
                </span>
              )}
            </div>

            {updateCheck.status === 'available' && (
              <button
                type="button"
                className="gb-btn gb-btn-primary gb-btn-sm"
                onClick={openUpdateModal}
              >
                <span>{t('about.view_update')}</span>
              </button>
            )}
            {updateCheck.status === 'failed' && (
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={!reachable || checkingUpdate}
                onClick={() => void checkForUpdates({ silent: false })}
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
              <div
                className="gb-icon-badge"
                style={{ background: 'rgba(99, 102, 241, 0.13)', border: '0.5px solid rgba(99, 102, 241, 0.28)', color: '#6366f1' }}
              >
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
              <div
                className="gb-icon-badge"
                style={{ background: 'rgba(13, 148, 136, 0.12)', border: '0.5px solid rgba(13, 148, 136, 0.25)', color: '#0d9488' }}
              >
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
                title={stateDir}
              >
                {stateDir}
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
              <div
                className="gb-icon-badge"
                style={{ background: 'var(--warning-soft)', border: '0.5px solid var(--warning-border)', color: 'var(--warning)' }}
              >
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
                onClick={() => void openExternalUrl(ISSUES_URL).catch((e) => showToast(String(e), true))}
              >
                <span>Issues</span>
              </button>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                onClick={handleOpenStarRepo}
                style={
                  starPromptDismissed
                    ? undefined
                    : {
                        background: 'var(--warning-soft)',
                        borderColor: 'var(--warning-border)',
                        color: 'var(--warning)',
                        fontWeight: 600,
                      }
                }
              >
                {!starPromptDismissed && <Star size={11.5} fill="currentColor" />}
                <span>Star</span>
              </button>
            </div>
          </div>

          <div className="gb-divider" />

          <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
            <div
              className="gb-icon-badge"
              style={{ background: 'var(--success-soft)', border: '0.5px solid var(--success-border)', color: 'var(--success)' }}
            >
              <ShieldCheck size={14} />
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
              {locale === 'en'
                ? 'Zero third-party telemetry. Antigravity binaries and app.asar are never modified; credentials remain stored locally in Windows Credential Manager.'
                : '零第三方遥测外联。绝不修改官方 Antigravity.exe 与 app.asar，所有账号凭据均仅安全存储于本机 Windows Credential Manager。'}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
