import { useCallback, useEffect, useState } from 'react';
import { maskDisplayName, maskEmailsInText } from '../lib/format';
import { normalizeLanguageSetting, resolveLocale, translate, type ResolvedLocale } from '../lib/i18n';
import {
  backendRequest,
  broadcastPrivacyMask,
  closeAnnualReportWindow,
  listenEvent,
  loadUiConfig,
  saveUiConfig,
  setWindowDarkMode,
} from '../lib/tauri';
import type { UiConfig } from '../lib/types';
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
  const [configLoaded, setConfigLoaded] = useState(false);
  const [themeMode, setThemeMode] = useState<string>('system');
  const [locale, setLocale] = useState<ResolvedLocale>(() => resolveLocale('system'));
  const [privacyMasked, setPrivacyMasked] = useState(false);
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof document !== 'undefined') {
      return document.documentElement.dataset.theme === 'dark';
    }
    return false;
  });

  const applyThemeFromConfig = useCallback((nextThemeMode: string | undefined) => {
    const mode = nextThemeMode || 'system';
    setThemeMode(mode);
    const prefersDark =
      typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    const dark = mode === 'dark' || (mode !== 'light' && Boolean(prefersDark));
    setIsDark(dark);
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    }
    void setWindowDarkMode(dark).then((backdrop) => {
      if (typeof document !== 'undefined' && typeof backdrop === 'string' && backdrop) {
        document.documentElement.dataset.backdrop = backdrop;
      }
    });
  }, []);

  const applyUiConfig = useCallback(
    (cfg: Partial<UiConfig> | null | undefined) => {
      if (!cfg) return;
      if (cfg.appLanguage !== undefined) {
        const lang = normalizeLanguageSetting(cfg.appLanguage);
        setLocale(resolveLocale(lang));
      }
      if (cfg.themeMode !== undefined) {
        applyThemeFromConfig(cfg.themeMode);
      }
      if (typeof cfg.privacyMaskAccounts === 'boolean') {
        setPrivacyMasked(cfg.privacyMaskAccounts);
      }
    },
    [applyThemeFromConfig],
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const cfg = await loadUiConfig();
        if (!alive) return;
        applyUiConfig(cfg);
      } catch {
        // Keep system defaults
      } finally {
        if (alive) setConfigLoaded(true);
      }
    })();

    const unlistenParamsPromise = listenEvent<Partial<AnnualWindowParams>>(
      'gb:annual-report-params',
      (payload) => {
        if (!alive || !payload) return;
        setParams((prev) => {
          const nextYears = Array.isArray(payload.availableYears) ? payload.availableYears : prev.availableYears;
          const sameYears =
            nextYears.length === prev.availableYears.length &&
            nextYears.every((yr, idx) => yr === prev.availableYears[idx]);
          return {
            year: typeof payload.year === 'number' ? payload.year : prev.year,
            availableYears: sameYears ? prev.availableYears : nextYears,
            accountId: typeof payload.accountId === 'string' && payload.accountId ? payload.accountId : prev.accountId,
            environmentId:
              typeof payload.environmentId === 'string' && payload.environmentId
                ? payload.environmentId
                : prev.environmentId,
            scopeLabel:
              'scopeLabel' in payload
                ? typeof payload.scopeLabel === 'string' && payload.scopeLabel
                  ? payload.scopeLabel
                  : undefined
                : prev.scopeLabel,
          };
        });
      },
    );

    const unlistenConfigPromise = listenEvent<Partial<UiConfig>>('ui-config-changed', (payload) => {
      if (!alive || !payload) return;
      applyUiConfig(payload);
    });

    const unlistenPrivacyPromise = listenEvent<{ privacyMaskAccounts?: boolean; masked?: boolean }>(
      'ui-privacy-mask-session',
      (payload) => {
        if (!alive || !payload) return;
        const nextMasked =
          typeof payload.privacyMaskAccounts === 'boolean'
            ? payload.privacyMaskAccounts
            : typeof payload.masked === 'boolean'
              ? payload.masked
              : null;
        if (nextMasked === null) return;
        setPrivacyMasked(nextMasked);
      },
    );

    return () => {
      alive = false;
      void unlistenParamsPromise.then((fn) => fn()).catch(() => {});
      void unlistenConfigPromise.then((fn) => fn()).catch(() => {});
      void unlistenPrivacyPromise.then((fn) => fn()).catch(() => {});
    };
  }, [applyUiConfig]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (themeMode === 'system') {
        applyThemeFromConfig('system');
      }
    };
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [themeMode, applyThemeFromConfig]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTextInput = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable),
      );
      if (isTextInput) return;
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        const nextMasked = !privacyMasked;
        if (!nextMasked) {
          void saveUiConfig({ privacyMaskAccounts: false })
            .then(() => {
              setPrivacyMasked(false);
              void broadcastPrivacyMask(false);
              void backendRequest({ command: 'privacy_mask_set', enabled: false }).catch(() => {});
            })
            .catch(() => {});
        } else {
          setPrivacyMasked(true);
          void broadcastPrivacyMask(true);
          void backendRequest({ command: 'privacy_mask_set', enabled: true }).catch(() => {});
          void saveUiConfig({ privacyMaskAccounts: true }).catch(() => {});
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [privacyMasked]);

  const maskScopeSegment = useCallback((seg: string): string => {
    const clean = seg.trim();
    if (!clean) return clean;
    if (clean.includes('@')) return maskEmailsInText(clean, [], true);
    const genericSegments = new Set([
      '本机',
      'Local',
      '全部环境',
      'All Environments',
      '全部账号',
      'All Accounts',
      '未归属',
      'Unattributed',
      '30 天',
      '90 天',
      '1 年',
      '365 天',
      '全部',
      '30d',
      '90d',
      '365d',
      '30 Days',
      '90 Days',
      '1 Year',
      'All Time',
      'SSH',
    ]);
    if (genericSegments.has(clean)) return clean;
    if (/^(?:\d+\s*(?:天|日|年|d|days?|years?)|SSH(?:\s*(?:环境|Host)\s*\d+|\s*\(\d+\)|\s*·\s*\*\*\*))$/i.test(clean)) {
      return clean;
    }
    return maskDisplayName(clean);
  }, []);

  const maskText = useCallback(
    (raw: string | undefined | null): string => {
      const text = String(raw ?? '');
      if (!privacyMasked || !text) return text;
      const emailMasked = maskEmailsInText(text, [], true);
      if (emailMasked !== text) return emailMasked;
      return text;
    },
    [privacyMasked],
  );

  const displayScopeLabel = params.scopeLabel
    ? privacyMasked
      ? params.scopeLabel
          .split(' · ')
          .map((seg) => maskScopeSegment(seg))
          .join(' · ')
      : params.scopeLabel
    : undefined;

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
        active={configLoaded}
        initialYear={params.year}
        availableYears={params.availableYears}
        accountId={params.accountId}
        environmentId={params.environmentId}
        scopeLabel={displayScopeLabel}
        locale={locale}
        isDark={isDark}
        t={t}
        maskText={maskText}
        standalone
        onClose={handleClose}
      />
    </div>
  );
}
