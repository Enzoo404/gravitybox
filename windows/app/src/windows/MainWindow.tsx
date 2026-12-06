import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDownCircle,
  BarChart2,
  ExternalLink,
  Info,
  LayoutGrid,
  Lightbulb,
  Moon,
  Settings,
  Star,
  Sun,
  Users,
} from 'lucide-react';
import { BrandMark } from '../components/BrandMark';
import { Modal } from '../components/Modal';
import { ToastBanner } from '../components/Toast';
import { useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import { formatReleaseNoteLines, recordUpdateModalStarShown, shouldShowUpdateModalStar } from '../lib/starPrompt';
import { openExternalUrl } from '../lib/tauri';
import type { InsightsRangeId, InsightsReportPayload, PageKey } from '../lib/types';
import { OverviewPage } from '../pages/OverviewPage';

const AccountsPage = lazy(() => import('../pages/AccountsPage').then((m) => ({ default: m.AccountsPage })));
const UsagePage = lazy(() => import('../pages/UsagePage').then((m) => ({ default: m.UsagePage })));
const InsightsPage = lazy(() => import('../pages/InsightsPage').then((m) => ({ default: m.InsightsPage })));
const SettingsPage = lazy(() => import('../pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const AboutPage = lazy(() => import('../pages/AboutPage').then((m) => ({ default: m.AboutPage })));

const NAV_ITEMS: Array<{ key: PageKey; labelKey: string; Icon: typeof LayoutGrid }> = [
  { key: 'overview', labelKey: 'nav.overview', Icon: LayoutGrid },
  { key: 'accounts', labelKey: 'nav.accounts', Icon: Users },
  { key: 'usage', labelKey: 'nav.usage', Icon: BarChart2 },
  { key: 'insights', labelKey: 'nav.insights', Icon: Lightbulb },
  { key: 'settings', labelKey: 'nav.settings', Icon: Settings },
  { key: 'about', labelKey: 'nav.about', Icon: Info },
];

const REPO_URL = 'https://github.com/Enzoo404/gravitybox';
const RELEASES_URL = 'https://github.com/Enzoo404/gravitybox/releases';

export function MainWindow() {
  const {
    t,
    locale,
    isDark,
    activePage,
    updateCheck,
    updateModalOpen,
    starPromptDismissed,
    maskText,
    toast,
    confirmDialog,
  } = useAppShell();
  const { reachable, status } = useLiveStatus();
  const {
    setThemeMode,
    setActivePage,
    openUpdateModal,
    closeUpdateModal,
    markStarClicked,
    openAntigravity,
    fetchUsage,
    showToast,
    clearToast,
  } = useAppActions();

  const [insightsFilter, setInsightsFilter] = useState<{
    range: InsightsRangeId;
    accountId: string;
    environmentId: string;
  }>({ range: '90d', accountId: 'all', environmentId: 'all' });
  const [insightsSessionCache, setInsightsSessionCache] = useState<{
    key: string;
    report: InsightsReportPayload;
    fetchedAt: number;
  } | null>(null);

  const handleViewUsageFromInsights = useCallback(
    (scope: { range: InsightsRangeId; accountId: string; environmentId: string }) => {
      const targetPeriod = scope.range === '30d' ? '30d' : 'all';
      const targetEnv = scope.environmentId === 'ssh' ? 'all' : scope.environmentId;
      try {
        sessionStorage.setItem(
          'gravitybox.pendingUsageScope',
          JSON.stringify({
            period: targetPeriod,
            accountId: scope.accountId,
            environmentId: targetEnv,
          }),
        );
      } catch {
        // Ignore storage errors
      }
      void fetchUsage(targetPeriod, false, targetEnv, scope.accountId);
      setActivePage('usage');
    },
    [fetchUsage, setActivePage],
  );

  const [starWriteFailed, setStarWriteFailed] = useState(false);
  const hasAvailableUpdate = updateCheck.status === 'available' && Boolean(updateCheck.latestVersion);
  const latestTag = updateCheck.latestVersion
    ? (updateCheck.latestVersion.startsWith('v') ? updateCheck.latestVersion : `v${updateCheck.latestVersion}`)
    : '';
  const showModalStar =
    hasAvailableUpdate &&
    !starWriteFailed &&
    shouldShowUpdateModalStar(updateCheck.latestVersion, starPromptDismissed);

  useEffect(() => {
    if (updateModalOpen && showModalStar && updateCheck.latestVersion) {
      const persisted = recordUpdateModalStarShown(updateCheck.latestVersion);
      if (!persisted) {
        setStarWriteFailed(true);
      }
    }
  }, [updateModalOpen, showModalStar, updateCheck.latestVersion]);

  const openReleasePage = () => {
    const target = updateCheck.releaseUrl && updateCheck.releaseUrl.startsWith('https://github.com/')
      ? updateCheck.releaseUrl
      : RELEASES_URL;
    void openExternalUrl(target).catch((e) => showToast(String(e), true));
  };

  const openStarRepo = () => {
    markStarClicked();
    void openExternalUrl(REPO_URL).catch((e) => showToast(String(e), true));
  };

  const isConnectedByState =
    status.connectionState === 'connected' ||
    (!status.connectionState && (status.windows ?? 0) > 0);
  const isConnectedNativeZh =
    status.localizationState === 'native_upstream' && isConnectedByState;
  const isConnectedHudOnly =
    status.mode === 'paused' &&
    isConnectedByState &&
    (status.hudState === 'active' || (!status.hudState && status.hudEnabled === true));
  const isConnectedEnglish =
    status.mode === 'paused' &&
    isConnectedByState &&
    status.localizationState === 'disabled_by_locale';

  const statusDotColor = !reachable
    ? 'var(--danger)'
    : isConnectedNativeZh || status.mode === 'connected' || status.mode === 'adaptive'
    ? 'var(--success)'
    : isConnectedHudOnly || isConnectedEnglish
    ? 'var(--blue-fill)'
    : status.mode === 'debug-port-missing' || status.mode === 'unsupported'
    ? 'var(--warning)'
    : 'var(--text-tertiary)';

  const pageScrollRef = useRef<HTMLDivElement>(null);
  const syncPageScrollEdge = useCallback(() => {
    const el = pageScrollRef.current;
    if (!el) return;
    if (activePage !== 'usage' && activePage !== 'insights' && el.scrollTop > 2) {
      el.dataset.fadeTop = '1';
    } else {
      delete el.dataset.fadeTop;
    }
    if (el.scrollTop + el.clientHeight < el.scrollHeight - 2) {
      el.dataset.fadeBottom = '1';
    } else {
      delete el.dataset.fadeBottom;
    }
  }, [activePage]);

  useEffect(() => {
    syncPageScrollEdge();
  }, [activePage, syncPageScrollEdge]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((!e.ctrlKey && !e.metaKey) || e.altKey || e.shiftKey) return;
      if (document.querySelector('.gb-modal-overlay')) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const digit = Number(e.key);
      if (digit >= 1 && digit <= NAV_ITEMS.length) {
        const target = NAV_ITEMS[digit - 1];
        if (target) {
          e.preventDefault();
          setActivePage(target.key);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setActivePage]);

  return (
    <div className="gb-shell">
      {/* Left Sidebar */}
      <aside className="gb-sidebar" aria-label={t('nav.accessibility')}>
        <div className="gb-sidebar-brand">
          <BrandMark size={22} />
          <span className="gb-sidebar-brand-name">GravityBox</span>
        </div>

        <nav className="gb-nav-list">
          {NAV_ITEMS.map(({ key, labelKey, Icon }) => {
            const active = activePage === key;
            return (
              <button
                key={key}
                type="button"
                className={`gb-nav-item ${active ? 'active' : ''}`}
                onClick={() => setActivePage(key)}
              >
                <Icon size={16} strokeWidth={active ? 2.2 : 1.8} />
                <span>{t(labelKey)}</span>
              </button>
            );
          })}
        </nav>

        <div className="gb-sidebar-footer">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '2px 8px 4px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: statusDotColor,
                  flexShrink: 0,
                }}
              />
              <span
                style={{
                  fontSize: 11,
                  color: 'var(--text-secondary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {!reachable
                  ? t('sidebar.waiting_service')
                  : isConnectedNativeZh
                  ? t('status.connected_native_zh')
                  : status.mode === 'connected' || status.mode === 'adaptive'
                  ? t('status.connected')
                  : status.mode === 'debug-port-missing'
                  ? t('status.debug_port_missing')
                  : status.mode === 'unsupported'
                  ? t('status.unsupported')
                  : status.mode === 'paused'
                  ? isConnectedEnglish
                    ? t('status.connected_english')
                    : isConnectedHudOnly
                    ? t('status.connected_hud_only')
                    : t('status.paused')
                  : t('status.waiting_app')}
              </span>
            </div>
            <button
              type="button"
              className="gb-btn gb-btn-ghost gb-icon-btn"
              style={{ width: 24, height: 24 }}
              title={locale === 'en' ? 'Toggle Light/Dark Theme' : '切换浅色/深色主题'}
              aria-label={locale === 'en' ? 'Toggle Light/Dark Theme' : '切换浅色/深色主题'}
              onClick={() => void setThemeMode(isDark ? 'light' : 'dark')}
            >
              {isDark ? <Sun size={13} /> : <Moon size={13} />}
            </button>
          </div>

          {hasAvailableUpdate && (
            <button
              type="button"
              className="gb-nav-item"
              style={{
                fontSize: 12.5,
                height: 32,
                background: 'var(--blue-soft)',
                color: 'var(--blue-text)',
                fontWeight: 600,
              }}
              onClick={openUpdateModal}
            >
              <ArrowDownCircle size={14} />
              <span>{t('sidebar.install_update')}</span>
            </button>
          )}

          <button
            type="button"
            className="gb-nav-item"
            style={{ fontSize: 12.5, height: 32 }}
            onClick={() => void openAntigravity()}
          >
            <ExternalLink size={14} />
            <span>{t('sidebar.open_antigravity')}</span>
          </button>
        </div>
      </aside>

      {/* Main Scrollable Content Pane */}
      <main className="gb-main-area">
        <div ref={pageScrollRef} className="gb-page-scroll" onScroll={syncPageScrollEdge}>
          <Suspense fallback={<div className="gb-page-inner" aria-busy="true" />}>
            {activePage === 'overview' && <OverviewPage />}
            {activePage === 'accounts' && <AccountsPage />}
            {activePage === 'usage' && <UsagePage />}
            {activePage === 'insights' && (
              <InsightsPage
                range={insightsFilter.range}
                accountId={insightsFilter.accountId}
                environmentId={insightsFilter.environmentId}
                cachedSession={insightsSessionCache}
                onRangeChange={(range) => setInsightsFilter((prev) => ({ ...prev, range }))}
                onAccountChange={(accountId) => setInsightsFilter((prev) => ({ ...prev, accountId }))}
                onEnvironmentChange={(environmentId) => setInsightsFilter((prev) => ({ ...prev, environmentId }))}
                onCacheReport={setInsightsSessionCache}
                onViewUsageDetails={handleViewUsageFromInsights}
              />
            )}
            {activePage === 'settings' && <SettingsPage />}
            {activePage === 'about' && <AboutPage />}
          </Suspense>
        </div>
      </main>

      <ToastBanner toast={toast} onClose={clearToast} maskText={maskText} />

      {/* Unified Release Update Sheet */}
      <Modal
        open={updateModalOpen && hasAvailableUpdate}
        onClose={closeUpdateModal}
        maxWidth={452}
        ariaLabelledBy="gb-update-sheet-title"
      >
        {hasAvailableUpdate && (
          <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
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
                    {t('update.sheet.title_available')}
                  </h3>
                  <span className="gb-pill gb-pill-blue tabular">{latestTag}</span>
                </div>
              </div>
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
            </div>

            <div
              className="gb-subcard"
              style={{
                padding: '12px 14px',
                maxHeight: 210,
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: 7,
              }}
            >
              {formatReleaseNoteLines(updateCheck.changelog, t('update.default_changelog')).map((item, idx) =>
                item.bullet ? (
                  <div
                    key={idx}
                    style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5, lineHeight: 1.5 }}
                  >
                    <span
                      style={{
                        width: 5.5,
                        height: 5.5,
                        borderRadius: '50%',
                        background: 'var(--blue)',
                        marginTop: 7,
                        flexShrink: 0,
                      }}
                    />
                    <span>{item.text}</span>
                  </div>
                ) : (
                  <div key={idx} style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginTop: idx === 0 ? 0 : 3 }}>
                    {item.text}
                  </div>
                ),
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <div>
                {showModalStar && (
                  <button
                    type="button"
                    className="gb-btn gb-btn-sm"
                    onClick={openStarRepo}
                    style={{
                      background: 'var(--warning-soft)',
                      borderColor: 'var(--warning-border)',
                      color: 'var(--warning)',
                      fontWeight: 500,
                    }}
                  >
                    <Star size={12} fill="currentColor" />
                    <span>{t('update.sheet.star_cta')}</span>
                  </button>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <button type="button" className="gb-btn" onClick={closeUpdateModal}>
                  {t('update.sheet.later')}
                </button>
                <button
                  type="button"
                  className="gb-btn gb-btn-primary"
                  onClick={() => {
                    openReleasePage();
                    closeUpdateModal();
                  }}
                >
                  {t('update.sheet.download_on_github')}
                </button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* Global Confirmation Dialog */}
      <Modal
        open={Boolean(confirmDialog)}
        onClose={() => confirmDialog?.resolve(false)}
        maxWidth={430}
        ariaLabelledBy="gb-main-confirm-title"
      >
        {confirmDialog && (
          <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h3 id="gb-main-confirm-title" style={{ margin: 0, fontSize: 15.5, fontWeight: 700, lineHeight: 1.35 }}>
              {maskText(confirmDialog.title)}
            </h3>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.5, whiteSpace: 'pre-line' }}>
              {maskText(confirmDialog.body)}
            </div>
            <div className="gb-divider" />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="gb-btn"
                onClick={() => confirmDialog.resolve(false)}
              >
                {confirmDialog.cancelLabel || t('common.cancel')}
              </button>
              <button
                type="button"
                className={`gb-btn ${confirmDialog.danger ? 'gb-btn-danger' : 'gb-btn-primary'}`}
                onClick={() => confirmDialog.resolve(true)}
              >
                {confirmDialog.confirmLabel}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
