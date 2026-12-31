import { Globe, Moon, MoreHorizontal, Power, RotateCw, Settings, Sun } from 'lucide-react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { BrandMark } from '../../components/BrandMark';
import type { NormalizedSshEnv } from '../../lib/ssh';
import { quitApp, showMainWindow } from '../../lib/tauri';
import type { LanguageSetting, ThemeMode } from '../../lib/types';

export interface TrayHeaderProps {
  onlineSshHosts: NormalizedSshEnv[];
  reachable: boolean;
  isRefreshing: boolean;
  moreOpen: boolean;
  setMoreOpen: Dispatch<SetStateAction<boolean>>;
  moreRef: RefObject<HTMLDivElement | null>;
  moreBtnRef: RefObject<HTMLButtonElement | null>;
  languageSetting: LanguageSetting;
  isDark: boolean;
  tab: number;
  selectTab: (idx: number) => void;
  setQuotaEnvId: Dispatch<SetStateAction<string>>;
  handleRefresh: () => void;
  cycleLanguage: () => void;
  setThemeMode: (mode: ThemeMode) => Promise<void>;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function TrayHeader({
  onlineSshHosts,
  reachable,
  isRefreshing,
  moreOpen,
  setMoreOpen,
  moreRef,
  moreBtnRef,
  languageSetting,
  isDark,
  tab,
  selectTab,
  setQuotaEnvId,
  handleRefresh,
  cycleLanguage,
  setThemeMode,
  t,
}: TrayHeaderProps) {
  return (
    <header className="gb-tray-header">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <BrandMark size={18} />
          <span style={{ fontSize: 15, fontWeight: 700, letterSpacing: '-0.01em' }}>GravityBox</span>
          {onlineSshHosts.length > 0 && (
            <button
              type="button"
              className="gb-pill gb-pill-success gb-focusable"
              style={{
                fontSize: 10,
                padding: '1px 6px',
                maxWidth: 108,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                cursor: 'pointer',
              }}
              title={t('menu_panel.ssh.scope_picker_a11y')}
              onClick={() => {
                selectTab(1);
                setQuotaEnvId((cur) => (cur === 'local' ? (onlineSshHosts[0]?.id ?? 'local') : 'local'));
              }}
            >
              <span className="gb-ellipsis-text">
                {onlineSshHosts.length === 1
                  ? t('menu_panel.ssh.header_badge_one', { host: onlineSshHosts[0].hostLabel })
                  : t('menu_panel.ssh.header_badge_many', { count: onlineSshHosts.length })}
              </span>
            </button>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, position: 'relative' }} ref={moreRef}>
          <button
            type="button"
            className="gb-btn gb-btn-sm gb-btn-pill"
            style={{ minWidth: 74 }}
            disabled={!reachable || isRefreshing}
            onClick={handleRefresh}
          >
            <RotateCw size={11} className={isRefreshing ? 'gb-spin' : undefined} aria-hidden="true" />
            <span>{t('common.refresh')}</span>
          </button>
          <button
            ref={moreBtnRef}
            type="button"
            className="gb-btn gb-btn-sm gb-btn-pill"
            style={{ width: 30, padding: 0 }}
            aria-label={t('menu.more_actions')}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((v) => !v)}
          >
            <MoreHorizontal size={14} />
          </button>

          {moreOpen && (
            <div className="gb-dropdown" style={{ minWidth: 186 }}>
              <button
                type="button"
                className="gb-dropdown-item"
                onClick={() => {
                  setMoreOpen(false);
                  cycleLanguage();
                }}
              >
                <Globe size={13} />
                <span>
                  {t('menu.language')}:{' '}
                  {languageSetting === 'system' ? t('language.system') : languageSetting === 'en' ? 'EN' : '中文'}
                </span>
              </button>
              <button
                type="button"
                className="gb-dropdown-item"
                onClick={() => {
                  setMoreOpen(false);
                  void setThemeMode(isDark ? 'light' : 'dark');
                }}
              >
                {isDark ? <Sun size={13} /> : <Moon size={13} />}
                <span>{isDark ? t('settings.theme.switch_light') : t('settings.theme.switch_dark')}</span>
              </button>
              <div className="gb-dropdown-sep" />
              <button
                type="button"
                className="gb-dropdown-item"
                onClick={() => {
                  setMoreOpen(false);
                  void showMainWindow('settings');
                }}
              >
                <Settings size={13} />
                <span>{t('menu.settings')}</span>
              </button>
              <div className="gb-dropdown-sep" />
              <button
                type="button"
                className="gb-dropdown-item danger"
                onClick={() => {
                  setMoreOpen(false);
                  void quitApp();
                }}
              >
                <Power size={13} />
                <span>{t('menu.quit')}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 3 Primary Tabs */}
      <div
        className="gb-tray-primary-tabs"
        role="tablist"
        aria-label={t('nav.accessibility')}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
          e.preventDefault();
          const nextIdx =
            e.key === 'Home' ? 0 : e.key === 'End' ? 2 : e.key === 'ArrowRight' ? (tab + 1) % 3 : (tab + 2) % 3;
          selectTab(nextIdx);
          const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
          buttons[nextIdx]?.focus();
        }}
      >
        {[t('menu_panel.tab.usage'), t('menu_panel.tab.quota'), t('menu_panel.tab.accounts')].map((label, idx) => (
          <button
            key={label}
            type="button"
            role="tab"
            aria-selected={tab === idx}
            tabIndex={tab === idx ? 0 : -1}
            className={`gb-segmented-btn ${tab === idx ? 'active' : ''}`}
            onClick={() => selectTab(idx)}
          >
            {label}
          </button>
        ))}
      </div>
    </header>
  );
}
