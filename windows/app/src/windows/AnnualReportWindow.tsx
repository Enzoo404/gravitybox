import { useCallback, useEffect, useState } from 'react';
import { normalizeLanguageSetting, resolveLocale, translate, type ResolvedLocale } from '../lib/i18n';
import { closeAnnualReportWindow, listenEvent, loadUiConfig, setWindowDarkMode } from '../lib/tauri';
import { AnnualReportGallery } from '../sheets/AnnualReportModal';

interface AnnualWindowParams {
  year?: number;
  availableYears: number[];
  accountId: string;
  environmentId: string;
  scopeLabel?: string;
}

function parseInitialParamsFromUrl(): AnnualWindowParams {
  const search = typeof window !== 'undefined' ? window.location.search : '';
  const qs = new URLSearchParams(search);
  const rawYear = qs.get('year');
  const parsedYear = rawYear && /^\d{4}$/.test(rawYear) ? Number(rawYear) : undefined;
  const rawYears = qs.get('years') || '';
  const availableYears = rawYears
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 2020 && n <= 2100);
  const accountId = (qs.get('accountId') || 'all').trim() || 'all';
  const environmentId = (qs.get('environmentId') || 'all').trim() || 'all';
  const scopeLabel = (qs.get('scope') || '').trim() || undefined;
  return {
    year: parsedYear,
    availableYears,
    accountId,
    environmentId,
    scopeLabel,
  };
}

export function AnnualReportWindow() {
  const [params, setParams] = useState<AnnualWindowParams>(() => parseInitialParamsFromUrl());
  const [locale, setLocale] = useState<ResolvedLocale>(() => resolveLocale('system'));
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof document !== 'undefined') {
      return document.documentElement.dataset.theme === 'dark';
    }
    return false;
  });

  const applyThemeFromConfig = useCallback((themeMode: string | undefined) => {
    const prefersDark =
      typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    const dark = themeMode === 'dark' || (themeMode !== 'light' && Boolean(prefersDark));
    setIsDark(dark);
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    }
    void setWindowDarkMode(dark);
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const cfg = await loadUiConfig();
        if (!alive) return;
        const lang = normalizeLanguageSetting(cfg.appLanguage);
        setLocale(resolveLocale(lang));
        applyThemeFromConfig(cfg.themeMode);
      } catch {
        // Keep system defaults
      }
    })();

    const unlistenParamsPromise = listenEvent<Partial<AnnualWindowParams>>(
      'gb:annual-report-params',
      (payload) => {
        if (!alive || !payload) return;
        setParams((prev) => ({
          year: typeof payload.year === 'number' ? payload.year : prev.year,
          availableYears: Array.isArray(payload.availableYears) ? payload.availableYears : prev.availableYears,
          accountId: typeof payload.accountId === 'string' && payload.accountId ? payload.accountId : prev.accountId,
          environmentId:
            typeof payload.environmentId === 'string' && payload.environmentId
              ? payload.environmentId
              : prev.environmentId,
          scopeLabel: typeof payload.scopeLabel === 'string' && payload.scopeLabel ? payload.scopeLabel : undefined,
        }));
      },
    );

    return () => {
      alive = false;
      void unlistenParamsPromise.then((fn) => fn());
    };
  }, [applyThemeFromConfig]);

  const t = useCallback(
    (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars),
    [locale],
  );

  const handleClose = useCallback(() => {
    void closeAnnualReportWindow();
  }, []);

  return (
    <div style={{ width: '100vw', height: '100vh', overflow: 'hidden' }}>
      <AnnualReportGallery
        active
        initialYear={params.year}
        availableYears={params.availableYears}
        accountId={params.accountId}
        environmentId={params.environmentId}
        scopeLabel={params.scopeLabel}
        locale={locale}
        isDark={isDark}
        t={t}
        standalone
        onClose={handleClose}
      />
    </div>
  );
}
