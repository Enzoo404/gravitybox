import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDownCircle,
  BarChart2,
  ChartLine,
  ExternalLink,
  Info,
  LayoutGrid,
  Moon,
  RotateCw,
  Settings,
  Sun,
  Users,
} from 'lucide-react';
import { BrandMark } from '../components/BrandMark';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { Modal } from '../components/Modal';
import { PageSkeleton } from '../components/PageSkeleton';
import { ToastBanner } from '../components/Toast';
import { useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import type { InsightsRangeId, InsightsReportPayload, PageKey } from '../lib/types';
import { OverviewPage } from '../pages/OverviewPage';
import { UpdateSheetModal } from '../sheets/UpdateSheetModal';

const AccountsPage = lazy(() => import('../pages/AccountsPage').then((m) => ({ default: m.AccountsPage })));
const UsagePage = lazy(() => import('../pages/UsagePage').then((m) => ({ default: m.UsagePage })));
const InsightsPage = lazy(() => import('../pages/InsightsPage').then((m) => ({ default: m.InsightsPage })));
const SettingsPage = lazy(() => import('../pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const AboutPage = lazy(() => import('../pages/AboutPage').then((m) => ({ default: m.AboutPage })));

const NAV_ITEMS: Array<{ key: PageKey; labelKey: string; Icon: typeof LayoutGrid }> = [
  { key: 'overview', labelKey: 'nav.overview', Icon: LayoutGrid },
  { key: 'accounts', labelKey: 'nav.accounts', Icon: Users },
  { key: 'usage', labelKey: 'nav.usage', Icon: BarChart2 },
  { key: 'insights', labelKey: 'nav.insights', Icon: ChartLine },
  { key: 'settings', labelKey: 'nav.settings', Icon: Settings },
  { key: 'about', labelKey: 'nav.about', Icon: Info },
];

export function MainWindow() {
  const {
    t,
    locale,
    isDark,
    activePage,
    updateCheck,
    maskText,
    toast,
    confirmDialog,
  } = useAppShell();
  const { reachable, reconnecting, status } = useLiveStatus();
  const {
    setThemeMode,
    setActivePage,
    openUpdateModal,
    openAntigravity,
    reconnectBackend,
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

  const hasAvailableUpdate = Boolean(
    updateCheck.latestVersion &&
      ['available', 'downloading', 'verifying', 'readyToInstall', 'installing'].includes(
        updateCheck.status,
      ),
  );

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
  const pageScrollPositionsRef = useRef<Record<string, number>>({});
  const prevActivePageRef = useRef<string>(activePage);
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

  const handlePageScroll = useCallback(() => {
    const el = pageScrollRef.current;
    if (!el) return;
    pageScrollPositionsRef.current[activePage] = el.scrollTop;
    syncPageScrollEdge();
  }, [activePage, syncPageScrollEdge]);

  useLayoutEffect(() => {
    const el = pageScrollRef.current;
    if (!el) return;
    if (prevActivePageRef.current !== activePage) {
      prevActivePageRef.current = activePage;
      el.scrollTop = pageScrollPositionsRef.current[activePage] ?? 0;
    }
    syncPageScrollEdge();
  }, [activePage, syncPageScrollEdge]);

  useEffect(() => {
    const el = pageScrollRef.current;
    if (!el) return;
    // C04: When navigating from an unmounted in-page trigger (e.g. Overview KPI / model row),
    // prevent focus from dropping to document.body by landing it cleanly on the new page heading.
    let focusTimer: number | undefined;
    const focusHeadingIfDropped = (attempt: number) => {
      if (document.querySelector('.gb-modal-overlay')) return;
      const activeEl = document.activeElement;
      const focusDropped = !activeEl || activeEl === document.body || !document.contains(activeEl);
      if (!focusDropped) return;
      const heading = el.querySelector<HTMLElement>('.gb-page-title');
      if (heading) {
        if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
        heading.focus({ preventScroll: true });
      } else if (attempt < 5) {
        focusTimer = window.setTimeout(() => focusHeadingIfDropped(attempt + 1), 60);
      }
    };
    focusTimer = window.setTimeout(() => focusHeadingIfDropped(0), 20);
    const raf = window.requestAnimationFrame(syncPageScrollEdge);
    const ro = new ResizeObserver(syncPageScrollEdge);
    ro.observe(el);
    return () => {
      if (focusTimer !== undefined) window.clearTimeout(focusTimer);
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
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
                onClick={() => {
                  if (active) {
                    const el = pageScrollRef.current;
                    if (el) el.scrollTop = 0;
                    pageScrollPositionsRef.current[key] = 0;
                    syncPageScrollEdge();
                  } else {
                    setActivePage(key);
                  }
                }}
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
                  ? status.localizationState === 'disabled_by_locale'
                    ? isConnectedByState
                      ? t('status.connected_english')
                      : t('status.english_mode')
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
              title={t('settings.theme.toggle_a11y')}
              aria-label={t('settings.theme.toggle_a11y')}
              onClick={() => void setThemeMode(isDark ? 'light' : 'dark')}
            >
              {isDark ? <Sun size={13} /> : <Moon size={13} />}
            </button>
          </div>

          {!reachable && (
            <button
              type="button"
              className="gb-nav-item"
              data-testid="win-sidebar-reconnect-btn"
              disabled={reconnecting}
              style={{
                fontSize: 12.5,
                height: 32,
                background: 'var(--warning-soft)',
                color: 'var(--warning)',
                fontWeight: 600,
              }}
              onClick={() => void reconnectBackend()}
            >
              <RotateCw size={13.5} className={reconnecting ? 'gb-spin' : undefined} />
              <span>{t('common.reconnect')}</span>
            </button>
          )}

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
        <div ref={pageScrollRef} className="gb-page-scroll" onScroll={handlePageScroll}>
          <ErrorBoundary key={activePage} locale={locale}>
            <Suspense fallback={<PageSkeleton />}>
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
                />
              )}
              {activePage === 'settings' && <SettingsPage />}
              {activePage === 'about' && <AboutPage />}
            </Suspense>
          </ErrorBoundary>
        </div>
      </main>

      <ToastBanner toast={toast} onClose={clearToast} maskText={maskText} />

      {/* Unified Release Update Sheet */}
      {/* Update Sheet Modal (Apple HIG Two-Phase In-App Updater) */}
      <UpdateSheetModal />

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
