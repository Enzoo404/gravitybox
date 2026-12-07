import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search } from 'lucide-react';
import {
  BarChart3,
  BookOpen,
  DollarSign,
  Globe,
  HardDrive,
  Languages,
  Network,
  PanelLeft,
  Power,
  Rocket,
  RotateCw,
  Server,
  SunMoon,
  Type,
} from 'lucide-react';
import { ToggleSwitch } from '../components/ToggleSwitch';
import { useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import { displayAccountIdentity, formatBytes, formatShortDateTime } from '../lib/format';
import {
  normalizeSshEnvironment,
  redactProxyUrl,
  sshStateI18nKey,
  sshStatePillClass,
  sshStateSortOrder,
} from '../lib/ssh';
import { backendRequest, getAutostart, listSystemFonts, setAutostart } from '../lib/tauri';
import type {
  DictionarySyncReply,
  DictionarySyncStatus,
  LanguageSetting,
  PricingPayload,
  ProxyMode,
  ThemeMode,
} from '../lib/types';
import { MaintenanceModal } from '../sheets/MaintenanceModal';
import { PricingSyncModal } from '../sheets/PricingSyncModal';

const PROSE_FONT_PRESETS = [
  { value: '', labelZh: '跟随系统默认', labelEn: 'System Default' },
  { value: '"Microsoft YaHei", "PingFang SC", system-ui, sans-serif', labelZh: '微软雅黑 / 苹方', labelEn: 'Microsoft YaHei / PingFang SC' },
  { value: '"PingFang SC", "Hiragino Sans GB", system-ui, sans-serif', labelZh: 'PingFang SC (苹方)', labelEn: 'PingFang SC' },
  { value: '"Noto Sans SC", "Source Han Sans SC", system-ui, sans-serif', labelZh: '思源黑体 (Noto Sans SC)', labelEn: 'Noto Sans SC' },
  { value: '"HarmonyOS Sans SC", "Microsoft YaHei", sans-serif', labelZh: 'HarmonyOS Sans', labelEn: 'HarmonyOS Sans' },
  { value: 'Inter, system-ui, -apple-system, sans-serif', labelZh: 'Inter', labelEn: 'Inter' },
  { value: '"LXGW WenKai", "KaiTi", "STKaiti", serif', labelZh: '霞鹜文楷 / 楷体', labelEn: 'LXGW WenKai / KaiTi' },
  { value: 'Georgia, "Noto Serif SC", "Songti SC", serif', labelZh: 'Serif (衬线阅读)', labelEn: 'Serif Reading' },
];

const CODE_FONT_PRESETS = [
  { value: '', labelZh: '原生等宽 (Google Sans Code)', labelEn: 'Native Monospace (Google Sans Code)' },
  { value: '"JetBrains Mono", Consolas, monospace', labelZh: 'JetBrains Mono', labelEn: 'JetBrains Mono' },
  { value: '"Cascadia Code", Consolas, monospace', labelZh: 'Cascadia Code', labelEn: 'Cascadia Code' },
  { value: '"Fira Code", Consolas, monospace', labelZh: 'Fira Code', labelEn: 'Fira Code' },
  { value: 'Consolas, "Courier New", monospace', labelZh: 'Consolas', labelEn: 'Consolas' },
  { value: '"SF Mono", Menlo, Monaco, monospace', labelZh: 'SF Mono / Menlo', labelEn: 'SF Mono / Menlo' },
];

interface FontOptionItem {
  value: string;
  label: string;
  previewFamily?: string;
}

interface SearchableFontPickerProps {
  label: string;
  locale: string;
  value: string;
  presets: Array<{ value: string; labelZh: string; labelEn: string }>;
  systemFonts: string[];
  onChange: (nextVal: string) => void;
}

function SearchableFontPicker({
  label,
  locale,
  value,
  presets,
  systemFonts,
  onChange,
}: SearchableFontPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [menuPos, setMenuPos] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
    listMaxHeight: number;
  }>({ top: 0, left: 0, width: 240, listMaxHeight: 240 });
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const updateMenuPosition = () => {
    const btn = buttonRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;
    const avail = Math.max(140, openUpward ? spaceAbove : spaceBelow);
    const listMaxHeight = Math.min(260, Math.max(100, avail - 62));
    setMenuPos({
      ...(openUpward ? { bottom: Math.max(8, window.innerHeight - rect.top + 4) } : { top: rect.bottom + 4 }),
      left: Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(rect.width, 240) - 8)),
      width: Math.max(rect.width, 240),
      listMaxHeight,
    });
  };

  useEffect(() => {
    if (!open) return;
    updateMenuPosition();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onResizeOrScroll = (e: Event) => {
      if (e.type === 'scroll' && menuRef.current?.contains(e.target as Node)) {
        return;
      }
      updateMenuPosition();
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      setTimeout(() => searchRef.current?.focus(), 0);
    } else {
      setQuery('');
    }
  }, [open]);

  const allOptions = useMemo<FontOptionItem[]>(() => {
    const list: FontOptionItem[] = [];
    const seenValues = new Set<string>();
    const seenNamesLower = new Set<string>();
    for (const p of presets) {
      list.push({
        value: p.value,
        label: locale === 'en' ? p.labelEn : p.labelZh,
        previewFamily: p.value || undefined,
      });
      seenValues.add(p.value);
      seenNamesLower.add((locale === 'en' ? p.labelEn : p.labelZh).toLowerCase());
    }
    for (const fontName of systemFonts) {
      const cssVal = /[\s,]/.test(fontName) && !fontName.startsWith('"') ? `"${fontName}"` : fontName;
      if (seenValues.has(cssVal) || seenValues.has(fontName) || seenNamesLower.has(fontName.toLowerCase())) {
        continue;
      }
      seenValues.add(cssVal);
      seenNamesLower.add(fontName.toLowerCase());
      list.push({
        value: cssVal,
        label: fontName,
        previewFamily: cssVal,
      });
    }
    return list;
  }, [locale, presets, systemFonts]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allOptions;
    return allOptions.filter(
      (item) => item.label.toLowerCase().includes(q) || item.value.toLowerCase().includes(q),
    );
  }, [allOptions, query]);

  const activeLabel = useMemo(() => {
    const matched = allOptions.find((opt) => opt.value === value);
    if (matched) return matched.label;
    return value || (locale === 'en' ? 'System Default' : '跟随系统默认');
  }, [allOptions, locale, value]);

  const trimmedQuery = query.trim();
  const canApplyCustomQuery =
    Boolean(trimmedQuery) &&
    !allOptions.some(
      (opt) => opt.value.toLowerCase() === trimmedQuery.toLowerCase() || opt.label.toLowerCase() === trimmedQuery.toLowerCase(),
    );

  return (
    <div ref={wrapRef} style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 5 }}>
      <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>{label}</span>
      <button
        ref={buttonRef}
        type="button"
        className="gb-select"
        aria-label={label}
        aria-expanded={open}
        onClick={() => {
          if (!open) updateMenuPosition();
          setOpen((v) => !v);
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          width: '100%',
          textAlign: 'left',
          fontFamily: value || undefined,
        }}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
          {activeLabel}
        </span>
        <ChevronDown size={13} style={{ flexShrink: 0, opacity: 0.7 }} />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            style={{
              position: 'fixed',
              ...(menuPos.top !== undefined ? { top: menuPos.top } : {}),
              ...(menuPos.bottom !== undefined ? { bottom: menuPos.bottom } : {}),
              left: menuPos.left,
              width: menuPos.width,
              zIndex: 2000,
              background: 'var(--card-elevated)',
              border: '1px solid var(--border-strong)',
              borderRadius: 10,
              boxShadow: '0 12px 32px rgba(0, 0, 0, 0.24)',
              padding: 8,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, position: 'relative' }}>
              <Search size={13} style={{ position: 'absolute', left: 9, color: 'var(--text-tertiary)', pointerEvents: 'none' }} />
              <input
                ref={searchRef}
                type="text"
                className="gb-input"
                style={{ width: '100%', paddingLeft: 28, fontSize: 12 }}
                placeholder={locale === 'en' ? `Search ${allOptions.length} fonts...` : `搜索全部字体（共 ${allOptions.length} 个）...`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>

            <div
              role="listbox"
              aria-label={label}
              style={{
                maxHeight: menuPos.listMaxHeight,
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                paddingRight: 2,
              }}
            >
              {filtered.map((item) => {
                const selected = item.value === value;
                return (
                  <button
                    key={item.value || '__default__'}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => {
                      onChange(item.value);
                      setOpen(false);
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      width: '100%',
                      padding: '6px 8px',
                      borderRadius: 7,
                      border: 'none',
                      background: selected ? 'var(--blue-soft)' : 'transparent',
                      color: selected ? 'var(--blue-text)' : 'var(--text)',
                      fontFamily: item.previewFamily,
                      fontSize: 12.5,
                      textAlign: 'left',
                      cursor: 'pointer',
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                      {item.label}
                    </span>
                    {selected && <Check size={13} style={{ flexShrink: 0 }} />}
                  </button>
                );
              })}

              {filtered.length === 0 && (
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', padding: '8px 6px', textAlign: 'center' }}>
                  {locale === 'en' ? 'No matching fonts' : '未找到匹配字体'}
                </div>
              )}
            </div>

            {canApplyCustomQuery && (
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                style={{ width: '100%', justifyContent: 'center' }}
                onClick={() => {
                  onChange(trimmedQuery);
                  setOpen(false);
                }}
              >
                {locale === 'en' ? `Use custom: "${trimmedQuery}"` : `使用自定义字体：${trimmedQuery}`}
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

const REFRESH_OPTIONS = [
  { value: 0, key: 'settings.refresh.manual' },
  { value: 5, key: 'settings.refresh.5m' },
  { value: 10, key: 'settings.refresh.10m' },
  { value: 15, key: 'settings.refresh.15m' },
  { value: 30, key: 'settings.refresh.30m' },
  { value: 60, key: 'settings.refresh.60m' },
];

function validateManualProxyInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname) return false;
    if (parsed.pathname && parsed.pathname !== '/') return false;
    if (parsed.search || parsed.hash) return false;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  } catch {
    return false;
  }
}

export function SettingsPage() {
  const {
    t,
    locale,
    config,
    languageSetting,
    themeMode,
    appInfo,
    maskText,
  } = useAppShell();
  const {
    reachable,
    status,
    maintenanceScan,
    proxyInfo,
    sshEnvironments,
    remoteSyncing,
    relaunching,
  } = useLiveStatus();
  const {
    updateConfig,
    setLanguage,
    setThemeMode,
    toggleLocalization,
    toggleHud,
    updateWorkspacePrefs,
    fetchMaintenanceScan,
    fetchProxy,
    applyProxy,
    refreshRemoteEnvironments,
    refreshAll,
    triggerSafeRelaunch,
    showToast,
  } = useAppActions();

  const [autostartOn, setAutostartOn] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [pricingBusy, setPricingBusy] = useState(false);
  const [pricingChecking, setPricingChecking] = useState(false);
  const [pricingPayload, setPricingPayload] = useState<PricingPayload | null>(null);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [dictSyncBusy, setDictSyncBusy] = useState(false);
  const [dictChecking, setDictChecking] = useState(false);
  const [dictRestoring, setDictRestoring] = useState(false);
  const [dictSyncStatus, setDictSyncStatus] = useState<DictionarySyncStatus | null>(null);
  const [dictFeedback, setDictFeedback] = useState<
    { kind: 'error'; message: string } | { kind: 'restored'; version?: string; count: number } | null
  >(null);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);

  const [proxyModeDraft, setProxyModeDraft] = useState<ProxyMode>(
    proxyInfo?.mode ?? config.antigravityProxyMode ?? 'off',
  );
  const [proxyManualInput, setProxyManualInput] = useState<string>(
    proxyInfo?.manualUrl ?? config.antigravityProxyManualUrl ?? '',
  );
  const [proxyBusy, setProxyBusy] = useState(false);
  const [proxyError, setProxyError] = useState('');
  const [proxyDirtyRelaunch, setProxyDirtyRelaunch] = useState(false);

  const threeColumnOn = config.workspaceThreeColumnEnabled ?? status.workspacePrefs?.threeColumnEnabled ?? true;
  const proseFontVal = config.workspaceProseFontFamily ?? status.workspacePrefs?.proseFontFamily ?? '';
  const codeFontVal = config.workspaceCodeFontFamily ?? status.workspacePrefs?.codeFontFamily ?? '';
  const fontSizeVal = config.workspaceFontSizePx ?? status.workspacePrefs?.fontSizePx ?? 14;
  const [systemFonts, setSystemFonts] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    void listSystemFonts()
      .then((fonts) => {
        if (!cancelled && fonts.length > 0) setSystemFonts(fonts);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void getAutostart().then(setAutostartOn).catch(() => {});
    if (reachable) {
      void fetchMaintenanceScan(7, false);
      void fetchProxy(false);
      void backendRequest<DictionarySyncReply>({ command: 'dictionary_sync_status' })
        .then((res) => {
          if (res.status) setDictSyncStatus(res.status);
        })
        .catch(() => {});
    }
  }, [fetchMaintenanceScan, fetchProxy, reachable]);

  useEffect(() => {
    const serverMode = proxyInfo?.mode ?? config.antigravityProxyMode ?? 'off';
    setProxyModeDraft(serverMode);
    if (proxyInfo?.manualUrl !== undefined) {
      setProxyManualInput(proxyInfo.manualUrl);
    } else if (config.antigravityProxyManualUrl) {
      setProxyManualInput(config.antigravityProxyManualUrl);
    }
  }, [proxyInfo?.mode, proxyInfo?.manualUrl, config.antigravityProxyMode, config.antigravityProxyManualUrl]);

  const normalizedSshHosts = useMemo(() => {
    const fallback = t('ssh.remote_fallback');
    return sshEnvironments
      .map((env) => normalizeSshEnvironment(env, fallback))
      .sort((a, b) => sshStateSortOrder(b.state) - sshStateSortOrder(a.state) || a.hostLabel.localeCompare(b.hostLabel));
  }, [sshEnvironments, t]);

  const onlineSshCount = useMemo(
    () => normalizedSshHosts.filter((h) => h.state === 'online' || h.state === 'auth_expired').length,
    [normalizedSshHosts],
  );

  const safeBytes =
    maintenanceScan?.buckets?.runtimeCache?.clearableBytes ?? maintenanceScan?.safeBytes ?? 0;
  const statefulBytes =
    maintenanceScan?.buckets?.historyLogs?.clearableBytes ?? maintenanceScan?.statefulBytes ?? 0;

  const storageBadge =
    safeBytes >= 10 * 1024 * 1024
      ? { label: t('settings.storage.reclaimable', { size: formatBytes(safeBytes) }), cls: 'gb-pill-blue' }
      : statefulBytes >= 50 * 1024 * 1024
      ? { label: t('settings.storage.slimmable', { size: formatBytes(statefulBytes) }), cls: 'gb-pill-neutral' }
      : safeBytes + statefulBytes > 0
      ? { label: t('settings.storage.healthy'), cls: 'gb-pill-neutral' }
      : null;

  const storageSubtitle =
    safeBytes > 0 && statefulBytes > 0
      ? t('settings.storage.detail_subtitle', {
          safe: formatBytes(safeBytes),
          stateful: formatBytes(statefulBytes),
        })
      : t('settings.storage.default_subtitle');

  const antigravityRunning =
    appInfo?.antigravity?.running === true ||
    status.mode === 'connected' ||
    status.mode === 'adaptive' ||
    status.mode === 'waiting-window' ||
    status.mode === 'debug-port-missing' ||
    status.mode === 'paused';

  const prevRunningRef = useRef(antigravityRunning);
  useEffect(() => {
    if (prevRunningRef.current && !antigravityRunning) {
      setProxyDirtyRelaunch(false);
    }
    prevRunningRef.current = antigravityRunning;
  }, [antigravityRunning]);

  useEffect(() => {
    if (proxyInfo?.runningState === 'matched') {
      setProxyDirtyRelaunch(false);
    }
  }, [proxyInfo?.runningState]);

  const proxyStatus = useMemo<{ text: string; tone: 'muted' | 'warning' | 'active'; showRelaunch: boolean }>(() => {
    if (proxyError) {
      return { text: maskText(proxyError), tone: 'warning', showRelaunch: false };
    }
    if (proxyModeDraft === 'off') {
      return {
        text: t('settings.proxy.status.disabled'),
        tone: 'muted',
        showRelaunch: proxyDirtyRelaunch && antigravityRunning,
      };
    }
    const source = proxyInfo?.source ?? (proxyModeDraft === 'manual' ? 'manual' : 'system');
    const redactedEffective = redactProxyUrl(proxyInfo?.effectiveUrl);

    if (proxyModeDraft === 'manual' && !proxyInfo?.effectiveUrl && !proxyManualInput.trim()) {
      return { text: t('settings.proxy.status.manual_prompt'), tone: 'muted', showRelaunch: false };
    }
    if (source === 'invalid_manual') {
      return { text: t('settings.proxy.status.invalid_manual'), tone: 'warning', showRelaunch: false };
    }
    if (source === 'system_unconfigured') {
      return { text: t('settings.proxy.status.system_not_configured'), tone: 'warning', showRelaunch: false };
    }
    if (source === 'system_pac_unsupported') {
      return { text: t('settings.proxy.status.system_pac'), tone: 'warning', showRelaunch: false };
    }
    if (source === 'system_socks_unsupported') {
      return { text: t('settings.proxy.status.system_socks_only'), tone: 'warning', showRelaunch: false };
    }
    if (redactedEffective) {
      const runtimeState = proxyInfo?.runningState;
      const redactedActual = redactProxyUrl(proxyInfo?.runningActualUrl);
      if (antigravityRunning && runtimeState !== 'not_running') {
        // VC-P1-28: Never report fake green unless host/backend explicitly confirms runningState === 'matched'
        if (!proxyDirtyRelaunch && runtimeState === 'matched') {
          return {
            text: t('settings.proxy.status.matched', { url: redactedActual || redactedEffective }),
            tone: 'active',
            showRelaunch: false,
          };
        }
        if (runtimeState === 'overridden' || runtimeState === 'overridden_by_shell') {
          return {
            text: t('settings.proxy.status.overridden_by_shell', {
              expected: redactedEffective,
              actual: redactedActual || '-',
            }),
            tone: 'warning',
            showRelaunch: false,
          };
        }
        if (runtimeState === 'mismatch') {
          return {
            text: t('settings.proxy.status.mismatch', {
              expected: redactedEffective,
              actual: redactedActual || '-',
            }),
            tone: 'warning',
            showRelaunch: true,
          };
        }
        if (!proxyDirtyRelaunch && runtimeState === 'unknown') {
          return {
            text: t('settings.proxy.status.unknown_running', { url: redactedEffective }),
            tone: 'warning',
            showRelaunch: true,
          };
        }
        const key =
          proxyModeDraft === 'manual'
            ? 'settings.proxy.status.missing_manual'
            : 'settings.proxy.status.missing_system';
        return {
          text: t(key, { url: redactedEffective }),
          tone: 'warning',
          showRelaunch: true,
        };
      }
      return {
        text: t('settings.proxy.status.not_running', { url: redactedEffective }),
        tone: 'active',
        showRelaunch: false,
      };
    }
    return {
      text: proxyModeDraft === 'manual' ? t('settings.proxy.status.manual_prompt') : t('settings.proxy.status.disabled'),
      tone: 'muted',
      showRelaunch: false,
    };
  }, [antigravityRunning, maskText, proxyDirtyRelaunch, proxyError, proxyInfo, proxyManualInput, proxyModeDraft, t]);

  const handleProxyModeChange = async (nextMode: ProxyMode) => {
    setProxyModeDraft(nextMode);
    setProxyError('');
    if (nextMode === 'manual') {
      if (!proxyManualInput.trim()) {
        // Wait for user to type URL and click Apply
        return;
      }
      if (!validateManualProxyInput(proxyManualInput)) {
        setProxyError(t('settings.proxy.status.invalid_manual'));
        return;
      }
    }
    setProxyBusy(true);
    try {
      const updated = await applyProxy(nextMode, nextMode === 'manual' ? proxyManualInput.trim() : undefined);
      setProxyDirtyRelaunch(
        nextMode === 'off' ? antigravityRunning : updated.runningState !== 'matched',
      );
    } catch (err) {
      setProxyError(err instanceof Error ? err.message : String(err));
    } finally {
      setProxyBusy(false);
    }
  };

  const handleApplyManualProxy = async () => {
    const trimmed = proxyManualInput.trim();
    if (!validateManualProxyInput(trimmed)) {
      setProxyError(t('settings.proxy.status.invalid_manual'));
      return;
    }
    setProxyError('');
    setProxyBusy(true);
    try {
      const updated = await applyProxy('manual', trimmed);
      setProxyModeDraft(updated.mode);
      setProxyManualInput(updated.manualUrl || trimmed);
      setProxyDirtyRelaunch(updated.runningState !== 'matched');
      showToast(
        locale === 'en'
          ? `Proxy applied (${redactProxyUrl(updated.effectiveUrl || trimmed)})`
          : `已应用代理（${redactProxyUrl(updated.effectiveUrl || trimmed)}）`,
      );
    } catch (err) {
      setProxyError(err instanceof Error ? err.message : String(err));
    } finally {
      setProxyBusy(false);
    }
  };

  const handleToggleAutostart = async (next: boolean) => {
    setAutostartBusy(true);
    try {
      await setAutostart(next);
      setAutostartOn(next);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setAutostartBusy(false);
    }
  };

  const handleTogglePricingSync = async (enabled: boolean) => {
    setPricingBusy(true);
    try {
      await backendRequest({ command: 'pricing_sync_set', enabled });
      await updateConfig({ autoPricingSyncEnabled: enabled });
    } catch {
      showToast(t('settings.pricing_sync.update_failed'), true);
    } finally {
      setPricingBusy(false);
    }
  };

  const handleCheckPricingNow = async () => {
    if (pricingChecking) return;
    setPricingChecking(true);
    try {
      const payload = await backendRequest<PricingPayload>({ command: 'pricing_sync_check' });
      setPricingPayload(payload);
      setPricingOpen(true);
    } catch (err) {
      showToast(
        t('settings.pricing_sync.sync_failed', { error: err instanceof Error ? err.message : String(err) }),
        true,
      );
    } finally {
      setPricingChecking(false);
    }
  };

  const dictSyncStatusSummary = useMemo<{ text: string; tone: 'muted' | 'warning' | 'active' }>(() => {
    if (dictFeedback?.kind === 'error') {
      return {
        text: t('settings.dictionary_sync.check_failed', { error: maskText(dictFeedback.message) }),
        tone: 'warning',
      };
    }
    if (dictSyncStatus?.active && dictSyncStatus.entryCount > 0 && dictSyncStatus.latestAntigravityVersion) {
      return {
        text: t('settings.dictionary_sync.active_subtitle', {
          version: dictSyncStatus.latestAntigravityVersion,
          count: dictSyncStatus.entryCount,
        }),
        tone: 'active',
      };
    }
    if (dictFeedback?.kind === 'restored') {
      if (dictFeedback.count > 0 && dictFeedback.version) {
        return {
          text: t('settings.dictionary_sync.restored_detail', {
            version: dictFeedback.version,
            count: dictFeedback.count,
          }),
          tone: 'muted',
        };
      }
      return { text: t('settings.dictionary_sync.restored'), tone: 'muted' };
    }
    if (
      dictSyncStatus &&
      !dictSyncStatus.active &&
      dictSyncStatus.lastCheckAt > 0 &&
      dictSyncStatus.lastCheckSuccess === true &&
      dictSyncStatus.builtinAntigravityVersion
    ) {
      if (dictSyncStatus.entryCount > 0) {
        return {
          text: t('settings.dictionary_sync.up_to_date_detail', {
            version: dictSyncStatus.builtinAntigravityVersion,
            count: dictSyncStatus.entryCount,
          }),
          tone: 'muted',
        };
      }
      return {
        text: t('settings.dictionary_sync.up_to_date', {
          version: dictSyncStatus.builtinAntigravityVersion,
        }),
        tone: 'muted',
      };
    }
    return { text: t('settings.dictionary_sync.subtitle'), tone: 'muted' };
  }, [dictFeedback, dictSyncStatus, t]);

  const handleToggleDictionarySync = async (enabled: boolean) => {
    setDictSyncBusy(true);
    try {
      const res = await backendRequest<DictionarySyncReply>({ command: 'dictionary_sync_set', enabled });
      if (res.status) setDictSyncStatus(res.status);
      if (enabled) setDictFeedback(null);
      await updateConfig({ autoDictionarySyncEnabled: enabled });
    } catch {
      showToast(t('settings.dictionary_sync.update_failed'), true);
    } finally {
      setDictSyncBusy(false);
    }
  };

  const handleCheckDictionaryNow = async () => {
    if (dictChecking || dictRestoring) return;
    setDictChecking(true);
    try {
      const res = await backendRequest<DictionarySyncReply>({ command: 'dictionary_sync_check' });
      const nextStatus = res.status;
      if (nextStatus) setDictSyncStatus(nextStatus);
      if (res.synced) {
        setDictFeedback(null);
        const builtinVer =
          nextStatus?.builtinAntigravityVersion || res.builtinAntigravityVersion || '...';
        const latestVer =
          nextStatus?.latestAntigravityVersion || res.latestAntigravityVersion || builtinVer;
        const count = nextStatus?.entryCount ?? res.entryCount ?? 0;
        const isActiveRemote =
          Boolean(nextStatus?.active ?? res.active) && !res.upToDateWithBuiltin && !res.builtinNewerThanRemote;
        showToast(
          isActiveRemote
            ? t('settings.dictionary_sync.synced', { count, version: latestVer })
            : t('settings.dictionary_sync.up_to_date', { version: builtinVer }),
        );
        void refreshAll(true);
      } else {
        const errMsg = res.error || nextStatus?.lastSyncError || t('settings.dictionary_sync.default_error');
        setDictFeedback({ kind: 'error', message: errMsg });
        showToast(t('settings.dictionary_sync.check_failed', { error: errMsg }), true);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setDictFeedback({ kind: 'error', message: errMsg });
      showToast(t('settings.dictionary_sync.sync_failed', { error: errMsg }), true);
    } finally {
      setDictChecking(false);
    }
  };

  const handleRestoreBuiltinDictionary = async () => {
    if (dictRestoring || dictChecking) return;
    setDictRestoring(true);
    try {
      const res = await backendRequest<DictionarySyncReply>({ command: 'dictionary_sync_clear' });
      if (res.status) setDictSyncStatus(res.status);
      setDictFeedback({
        kind: 'restored',
        version: res.status?.builtinAntigravityVersion || undefined,
        count: res.status?.entryCount ?? 0,
      });
      showToast(t('settings.dictionary_sync.restored'));
      void refreshAll(true);
    } catch (err) {
      showToast(
        t('settings.dictionary_sync.restore_failed', { error: err instanceof Error ? err.message : String(err) }),
        true,
      );
    } finally {
      setDictRestoring(false);
    }
  };

  const dictAutoSyncOn = dictSyncStatus?.autoSyncEnabled ?? config.autoDictionarySyncEnabled;

  const isNativeUpstream = status.localizationState === 'native_upstream';
  const isEnglishUI = locale === 'en' || status.locale === 'en';
  const translationOn = !isNativeUpstream && !isEnglishUI && status.translationEnabled !== false && status.mode !== 'paused';
  const hideDictionarySyncRow = !translationOn && !isNativeUpstream && !isEnglishUI;
  const hudOn = status.hudEnabled ?? config.hudEnabled;

  return (
    <div className="gb-page-inner gb-fade-in">
      <div className="gb-page-header">
        <h1 className="gb-page-title">{t('settings.title')}</h1>
      </div>

      {/* Section 1: General */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', paddingLeft: 2 }}>
          {t('settings.section.general')}
        </div>
        <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 13 }}>
          {/* Display Language */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--emerald">
              <Globe size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.language.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.language.subtitle')}
              </div>
            </div>
            <select
              className="gb-select"
              style={{ minWidth: 128 }}
              aria-label={t('settings.language.title')}
              value={languageSetting}
              onChange={(e) => void setLanguage(e.target.value as LanguageSetting)}
            >
              <option value="system">{t('language.system')}</option>
              <option value="zh-Hans">简体中文</option>
              <option value="en">English</option>
            </select>
          </div>

          <div className="gb-divider" />

          {/* Appearance Theme */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--indigo">
              <SunMoon size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>
                {locale === 'en' ? 'Appearance Theme' : '外观主题'}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {locale === 'en'
                  ? 'Follow Windows 11 system appearance or switch manually'
                  : '跟随 Windows 11 系统深浅色模式或手动切换'}
              </div>
            </div>
            <select
              className="gb-select"
              style={{ minWidth: 128 }}
              aria-label={locale === 'en' ? 'Appearance Theme' : '外观主题'}
              value={themeMode}
              onChange={(e) => void setThemeMode(e.target.value as ThemeMode)}
            >
              <option value="system">{t('language.system')}</option>
              <option value="light">{locale === 'en' ? 'Light' : '浅色'}</option>
              <option value="dark">{locale === 'en' ? 'Dark' : '深色'}</option>
            </select>
          </div>

          <div className="gb-divider" />

          {/* Launch at Windows Login */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--slate">
              <Power size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.login.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.login.subtitle')}
              </div>
            </div>
            <ToggleSwitch
              checked={autostartOn}
              disabled={autostartBusy}
              onChange={(next) => void handleToggleAutostart(next)}
              ariaLabel={t('settings.login.title')}
            />
          </div>

          <div className="gb-divider" />

          {/* Auto-Open Antigravity on Launch - v1.2.0 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--teal">
              <Rocket size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.launch_antigravity.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.launch_antigravity.subtitle')}
              </div>
            </div>
            <ToggleSwitch
              checked={config.launchAntigravityOnStart}
              onChange={(next) => void updateConfig({ launchAntigravityOnStart: next })}
              ariaLabel={t('settings.launch_antigravity.title')}
            />
          </div>

          <div className="gb-divider" />

          {/* Storage & Maintenance */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--amber">
              <HardDrive size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.storage.title')}</span>
                {storageBadge && <span className={`gb-pill ${storageBadge.cls}`}>{storageBadge.label}</span>}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {storageSubtitle}
              </div>
            </div>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={!reachable}
              onClick={() => setMaintenanceOpen(true)}
            >
              {t('settings.storage.manage_btn')}
            </button>
          </div>
        </div>
      </div>

      {/* Section 2: Antigravity Enhancements */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', paddingLeft: 2 }}>
          {t('settings.section.enhance')}
        </div>
        <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 13 }}>
          {/* Interface Localization Toggle */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--blue">
              <Languages size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.translation.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {isNativeUpstream
                  ? t('settings.translation.native_upstream', { locale: status.upstreamLocale || 'zh' })
                  : isEnglishUI
                  ? t('settings.translation.english_locale')
                  : t('settings.translation.subtitle')}
              </div>
            </div>
            <ToggleSwitch
              checked={translationOn}
              disabled={!reachable || isNativeUpstream || isEnglishUI || status.mode === 'unsupported'}
              onChange={(next) => void toggleLocalization(next)}
              ariaLabel={t('settings.translation.title')}
            />
          </div>

          <div className="gb-divider" />

          {/* Session HUD */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--indigo">
              <BarChart3 size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.hud.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.hud.subtitle')}
              </div>
            </div>
            <ToggleSwitch
              checked={hudOn}
              disabled={!reachable}
              onChange={(next) => void toggleHud(next)}
              ariaLabel={t('settings.hud.title')}
            />
          </div>

          <div className="gb-divider" />

          {/* Three-Column Workspace Layout */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--teal">
              <PanelLeft size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>
                {locale === 'en' ? 'Pure Three-Column Workspace Layout' : '纯三栏工作台布局'}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {locale === 'en'
                  ? 'Show Projects, paginated Conversations, and active Canvas side by side in Antigravity'
                  : '在客户端内展开「项目栏 + 分页会话栏 + 主对话画布」纯三栏布局，切项目自动选中进行中会话'}
              </div>
            </div>
            <ToggleSwitch
              checked={threeColumnOn}
              onChange={(next) => void updateWorkspacePrefs({ threeColumnEnabled: next })}
              ariaLabel={locale === 'en' ? 'Pure Three-Column Workspace Layout' : '纯三栏工作台布局'}
            />
          </div>

          <div className="gb-divider" />

          {/* Conversation Typography Settings */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div className="gb-icon-badge gb-icon-well gb-icon-well--slate">
                <Type size={14} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  {locale === 'en' ? 'Conversation Typography' : '会话内容字体与字号'}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                  {locale === 'en'
                    ? 'Customize prose and code font families plus font size (12px–24px) in real time'
                    : '分别调整对话正文与代码块字体及字号（12px–24px），修改后实时作用于对话画布'}
                </div>
              </div>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                onClick={() => {
                  void updateWorkspacePrefs({
                    proseFontFamily: '',
                    codeFontFamily: '',
                    fontSizePx: 14,
                  });
                }}
              >
                {locale === 'en' ? 'Reset' : '恢复默认'}
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, paddingLeft: 40 }}>
              <SearchableFontPicker
                label={locale === 'en' ? 'Prose Font' : '正文字体'}
                locale={locale}
                value={proseFontVal}
                presets={PROSE_FONT_PRESETS}
                systemFonts={systemFonts}
                onChange={(nextVal) => void updateWorkspacePrefs({ proseFontFamily: nextVal })}
              />

              <SearchableFontPicker
                label={locale === 'en' ? 'Code Font' : '代码块字体'}
                locale={locale}
                value={codeFontVal}
                presets={CODE_FONT_PRESETS}
                systemFonts={systemFonts}
                onChange={(nextVal) => void updateWorkspacePrefs({ codeFontFamily: nextVal })}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 40 }}>
              <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', minWidth: 68 }}>
                {locale === 'en' ? 'Font Size' : '会话字号'}
              </span>
              <input
                type="range"
                min={12}
                max={24}
                step={1}
                style={{ flex: 1, accentColor: 'var(--blue)', cursor: 'pointer' }}
                aria-label={locale === 'en' ? 'Font Size' : '会话字号'}
                value={fontSizeVal}
                onChange={(e) => void updateWorkspacePrefs({ fontSizePx: Number(e.target.value) })}
              />
              <span className="gb-pill" style={{ minWidth: 46, textAlign: 'center' }}>
                {fontSizeVal}px
              </span>
            </div>
          </div>

          <div className="gb-divider" />

          {/* Proxy Forwarding (No TUN) - v1.2.0 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div className="gb-icon-badge gb-icon-well gb-icon-well--blue">
                <Network size={14} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.proxy.title')}</div>
                <div
                  style={{
                    fontSize: 11,
                    color:
                      proxyStatus.tone === 'warning'
                        ? 'var(--warning)'
                        : proxyStatus.tone === 'active'
                        ? 'var(--blue)'
                        : 'var(--text-secondary)',
                    marginTop: 2,
                    lineHeight: 1.45,
                  }}
                >
                  {proxyStatus.text}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                {proxyStatus.showRelaunch && (
                  <button
                    type="button"
                    className="gb-btn gb-btn-primary gb-btn-sm"
                    disabled={relaunching || proxyBusy}
                    onClick={() => {
                      setProxyDirtyRelaunch(false);
                      void triggerSafeRelaunch();
                    }}
                  >
                    <RotateCw size={11.5} className={relaunching ? 'gb-spin' : undefined} />
                    <span>{t('settings.proxy.relaunch_btn')}</span>
                  </button>
                )}
                <select
                  className="gb-select"
                  style={{ minWidth: 128 }}
                  aria-label={t('settings.proxy.title')}
                  disabled={!reachable || proxyBusy}
                  value={proxyModeDraft}
                  onChange={(e) => void handleProxyModeChange(e.target.value as ProxyMode)}
                >
                  <option value="off">{t('settings.proxy.mode.off')}</option>
                  <option value="system">{t('settings.proxy.mode.system')}</option>
                  <option value="manual">{t('settings.proxy.mode.manual')}</option>
                </select>
              </div>
            </div>

            {proxyModeDraft === 'manual' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 40 }}>
                <input
                  type="text"
                  className="gb-input"
                  style={{ flex: 1 }}
                  aria-label={t('settings.proxy.manual_url_a11y')}
                  placeholder="http://127.0.0.1:7890"
                  disabled={!reachable || proxyBusy}
                  value={proxyManualInput}
                  onChange={(e) => {
                    setProxyManualInput(e.target.value);
                    if (proxyError) setProxyError('');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleApplyManualProxy();
                  }}
                />
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  disabled={!reachable || proxyBusy || !proxyManualInput.trim()}
                  onClick={() => void handleApplyManualProxy()}
                >
                  {t('settings.proxy.apply_btn')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Section 3: Refresh & Sync */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', paddingLeft: 2 }}>
          {t('settings.section.refresh_sync')}
        </div>
        <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 13 }}>
          {/* Quota Refresh Interval */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--blue">
              <RotateCw size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.refresh.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.refresh.subtitle')}
              </div>
            </div>
            <select
              className="gb-select"
              style={{ minWidth: 128 }}
              aria-label={t('settings.refresh.title')}
              value={[0, 5, 10, 15, 30, 60].includes(config.quotaRefreshMinutes) ? config.quotaRefreshMinutes : 0}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                const next = [0, 5, 10, 15, 30, 60].includes(parsed) ? parsed : 0;
                void updateConfig({ quotaRefreshMinutes: next }).then(() => {
                  void refreshAll(false);
                });
              }}
            >
              {REFRESH_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.key)}
                </option>
              ))}
            </select>
          </div>

          <div className="gb-divider" />

          {/* Auto-Sync Pricing Feed */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--teal">
              <DollarSign size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.pricing_sync.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.pricing_sync.subtitle')}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={!reachable || pricingChecking}
                onClick={() => void handleCheckPricingNow()}
              >
                <RotateCw size={12} className={pricingChecking ? 'gb-spin' : undefined} />
                <span>{t('settings.pricing_sync.check_now')}</span>
              </button>
              <ToggleSwitch
                checked={config.autoPricingSyncEnabled}
                disabled={!reachable || pricingBusy}
                onChange={(next) => void handleTogglePricingSync(next)}
                ariaLabel={t('settings.pricing_sync.title')}
              />
            </div>
          </div>

          {!hideDictionarySyncRow && (
            <>
              <div className="gb-divider" />

              {/* Auto-Sync Localization Dictionary */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div className="gb-icon-badge gb-icon-well gb-icon-well--emerald">
                  <BookOpen size={14} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.dictionary_sync.title')}</div>
                  <div
                    style={{
                      fontSize: 11,
                      color: isNativeUpstream
                        ? 'var(--text-secondary)'
                        : dictSyncStatusSummary.tone === 'warning'
                        ? 'var(--warning)'
                        : dictSyncStatusSummary.tone === 'active'
                        ? 'var(--blue)'
                        : 'var(--text-secondary)',
                      marginTop: 2,
                      lineHeight: 1.45,
                    }}
                  >
                    {isNativeUpstream ? t('settings.dictionary_sync.paused_native') : dictSyncStatusSummary.text}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                  {dictSyncStatus?.active && (
                    <button
                      type="button"
                      className="gb-btn gb-btn-sm"
                      aria-label={t('settings.dictionary_sync.restore_a11y')}
                      disabled={!reachable || isNativeUpstream || dictRestoring || dictChecking}
                      onClick={() => void handleRestoreBuiltinDictionary()}
                    >
                      <span>{t('settings.dictionary_sync.restore_builtin')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="gb-btn gb-btn-sm"
                    aria-label={t('settings.dictionary_sync.check_a11y')}
                    disabled={!reachable || isNativeUpstream || dictChecking || dictRestoring}
                    onClick={() => void handleCheckDictionaryNow()}
                  >
                    <RotateCw size={12} className={dictChecking ? 'gb-spin' : undefined} />
                    <span>{t('settings.dictionary_sync.check_now')}</span>
                  </button>
                  <ToggleSwitch
                    checked={dictAutoSyncOn}
                    disabled={!reachable || isNativeUpstream || dictSyncBusy}
                    onChange={(next) => void handleToggleDictionarySync(next)}
                    ariaLabel={t('settings.dictionary_sync.title')}
                  />
                </div>
              </div>
            </>
          )}

          <div className="gb-divider" />

          {/* SSH Remote Environments & Sync - v1.2.0 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div
                className={`gb-icon-badge gb-icon-well ${onlineSshCount > 0 ? 'gb-icon-well--emerald' : 'gb-icon-well--slate'}`}
              >
                <Server size={14} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>
                    {locale === 'en' ? 'SSH Remote Sync' : 'SSH 远端环境与同步'}
                  </span>
                  <span className={`gb-pill ${onlineSshCount > 0 ? 'gb-pill-success' : 'gb-pill-neutral'}`}>
                    {onlineSshCount > 0
                      ? t('ssh.context.all_online_badge', { count: onlineSshCount })
                      : t('ssh.context.local_scope_badge')}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.45 }}>
                  {normalizedSshHosts.length > 0
                    ? t('ssh.context.accounts_local_only_note')
                    : locale === 'en'
                    ? 'Automatically detects Remote-SSH Antigravity windows to aggregate remote quota & usage (read-only).'
                    : '自动发现 Antigravity 的 Remote-SSH 窗口，只读汇总远端配额与 Token 用量。'}
                </div>
              </div>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={!reachable || remoteSyncing}
                onClick={() => void refreshRemoteEnvironments()}
              >
                <RotateCw size={12} className={remoteSyncing ? 'gb-spin' : undefined} />
                <span>{locale === 'en' ? 'Sync Now' : '立即同步'}</span>
              </button>
            </div>

            {normalizedSshHosts.length > 0 && (
              <div style={{ paddingLeft: 40, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {normalizedSshHosts.map((host) => (
                  <div
                    key={host.id || host.hostLabel}
                    className="gb-subcard"
                    style={{
                      padding: '8px 11px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 12, fontWeight: 600 }}>{host.hostLabel}</span>
                        <span className={`gb-pill ${sshStatePillClass(host.state)}`}>
                          {t(sshStateI18nKey(host.state))}
                        </span>
                        {host.windowCount > 0 && (
                          <span style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
                            {t('accounts.ssh.remote_window_count', { count: host.windowCount })}
                          </span>
                        )}
                      </div>
                      <div
                        className="tabular"
                        style={{
                          fontSize: 10.5,
                          color: 'var(--text-secondary)',
                          marginTop: 2,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {[
                          host.email
                            ? displayAccountIdentity(
                                host.name,
                                host.email,
                                locale,
                                Boolean(config.privacyMaskAccounts),
                              ).email
                            : t('ssh.context.remote_readonly_badge'),
                          host.lastUsageSyncedAt > 0
                            ? t('common.updated_at', { time: formatShortDateTime(host.lastUsageSyncedAt) })
                            : host.quotaLastUpdated > 0
                            ? t('common.updated_at', { time: formatShortDateTime(host.quotaLastUpdated) })
                            : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="gb-btn gb-btn-ghost gb-btn-sm"
                      disabled={!reachable || remoteSyncing}
                      title={t('common.refresh')}
                      aria-label={`${t('common.refresh')} ${host.hostLabel}`}
                      onClick={() => void refreshRemoteEnvironments(host.id)}
                    >
                      <RotateCw size={11} className={remoteSyncing ? 'gb-spin' : undefined} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <PricingSyncModal
        open={pricingOpen}
        initialPayload={pricingPayload}
        onClose={() => setPricingOpen(false)}
      />
      <MaintenanceModal open={maintenanceOpen} onClose={() => setMaintenanceOpen(false)} />
    </div>
  );
}
