import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createUsageExportMask } from '../lib/csv';
import { Copy, Download, Info, RotateCw, Search } from 'lucide-react';
import { Modal } from '../components/Modal';
import { BrandIcons } from '../components/ModelIcon';
import { useApp } from '../context/AppContext';
import {
  formatAccountOptionLabel,
  formatCompactTokens,
  formatFullDateTime,
  formatInteger,
  formatOutputTps,
  formatUsd,
  localizedModelLabel,
  maskEmail,
  thinkingEffortDisplayLabel,
} from '../lib/format';
import {
  abortExportStream,
  backendRequest,
  commitExportStream,
  openExportStream,
  pickSaveCsvPath,
  pickSaveJsonPath,
  writeExportStream,
} from '../lib/tauri';
import { USAGE_EXPORT_PAGE_SIZE, exportUsageEventsStream } from '../lib/usage-log-export';
import { displaySshHostLabel, normalizeSshEnvironment } from '../lib/ssh';
import type {
  AvailableAccountUsageOption,
  FixedUsagePeriodKey,
  UsageEventRow,
  UsageEventsReply,
  UsagePeriodKey,
} from '../lib/types';

const PERIODS: FixedUsagePeriodKey[] = ['today', '7d', '30d', 'all'];
const PAGE_SIZE = 200;
const EXPORT_PAGE_SIZE = USAGE_EXPORT_PAGE_SIZE;

function renderHighlightedText(text: string, query: string): ReactNode {
  const needle = query.trim();
  if (!needle) return text;
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let matchIndex = lowerText.indexOf(lowerNeedle, cursor);
  let keyIdx = 0;
  while (matchIndex !== -1) {
    if (matchIndex > cursor) {
      parts.push(text.slice(cursor, matchIndex));
    }
    parts.push(
      <mark
        key={`hl-${keyIdx++}`}
        style={{
          background: 'var(--blue-soft)',
          color: 'var(--text)',
          borderRadius: 3,
          padding: '0 2px',
        }}
      >
        {text.slice(matchIndex, matchIndex + needle.length)}
      </mark>,
    );
    cursor = matchIndex + needle.length;
    matchIndex = lowerText.indexOf(lowerNeedle, cursor);
  }
  if (parts.length === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

export function UsageLogModal({
  open,
  initialPeriod,
  initialCustomStartDate,
  initialCustomEndDate,
  initialCustomStartSec,
  initialCustomEndExclusiveSec,
  initialCustomRangeLabel,
  initialEnvironmentId = 'all',
  initialAccountId = 'all',
  availableAccounts = [],
  onClose,
}: {
  open: boolean;
  initialPeriod: UsagePeriodKey;
  initialCustomStartDate?: string;
  initialCustomEndDate?: string;
  initialCustomStartSec?: number;
  initialCustomEndExclusiveSec?: number;
  initialCustomRangeLabel?: string;
  initialEnvironmentId?: string;
  initialAccountId?: string;
  availableAccounts?: AvailableAccountUsageOption[];
  onClose: () => void;
}) {
  const { t, locale, isDark, config, sshEnvironments, accounts, showToast, maskText } = useApp();
  const safeInitialAccountId = initialAccountId === 'unattributed' ? 'all' : initialAccountId;
  const [period, setPeriod] = useState<FixedUsagePeriodKey>(
    initialPeriod === 'custom' ? 'today' : initialPeriod,
  );
  const [usingCustomRange, setUsingCustomRange] = useState<boolean>(false);
  const [customRange, setCustomRange] = useState<{
    startDate: string;
    endDate: string;
    startSec?: number;
    endExclusiveSec?: number;
    label?: string;
  } | null>(null);
  const [environmentId, setEnvironmentId] = useState<string>(initialEnvironmentId);
  const [accountId, setAccountId] = useState<string>(safeInitialAccountId);
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<UsageEventRow[]>([]);
  const [total, setTotal] = useState(0);
  const [scope, setScope] = useState('');
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [error, setError] = useState('');
  const [pageInput, setPageInput] = useState('1');
  const snapshotIdRef = useRef<string | null>(null);
  const debounceRef = useRef<number | null>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef<number>(0);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(ev.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setExportMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [exportMenuOpen]);
  const openRef = useRef<boolean>(open);
  openRef.current = open;

  const masked = Boolean(config.privacyMaskAccounts);
  const normalizedSshHosts = sshEnvironments.map((env) =>
    normalizeSshEnvironment(env, t('ssh.remote_fallback'), { masked, locale }),
  );
  const accountOptions = availableAccounts.filter(
    (opt) => opt.id && opt.id !== 'all' && opt.id !== 'unattributed',
  );

  const releaseSnapshot = useCallback(() => {
    const id = snapshotIdRef.current;
    snapshotIdRef.current = null;
    if (id) {
      void backendRequest({ command: 'usage_snapshot_release', snapshotId: id }).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!open) {
      exportAbortRef.current?.abort();
    }
  }, [open]);

  useEffect(() => {
    let active = true;
    const unlisten = listen('main-window-hidden', () => {
      if (active) exportAbortRef.current?.abort();
    }).catch(() => undefined);
    return () => {
      active = false;
      void unlisten.then(remove => remove?.());
    };
  }, []);

  useEffect(() => {
    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
      exportAbortRef.current?.abort();
      releaseSnapshot();
    };
  }, [releaseSnapshot]);

  const fetchRows = useCallback(
    async (opts: {
      period: UsagePeriodKey;
      startDate?: string;
      endDate?: string;
      startSec?: number;
      endExclusiveSec?: number;
      environmentId: string;
      accountId: string;
      query: string;
      offset: number;
      force?: boolean;
    }) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError('');
      try {
        const payload: Record<string, unknown> = {
          command: 'usage_events',
          period: opts.period,
          query: opts.query,
          offset: opts.offset,
          limit: PAGE_SIZE,
        };
        if (opts.period === 'custom') {
          if (
            typeof opts.startSec === 'number' &&
            typeof opts.endExclusiveSec === 'number' &&
            opts.endExclusiveSec > opts.startSec
          ) {
            payload.startSec = opts.startSec;
            payload.endExclusiveSec = opts.endExclusiveSec;
          } else if (opts.startDate && opts.endDate) {
            payload.startDate = opts.startDate;
            payload.endDate = opts.endDate;
          }
        }
        if (opts.environmentId && opts.environmentId !== 'all') {
          payload.environmentId = opts.environmentId;
        }
        if (opts.accountId && opts.accountId !== 'all' && opts.accountId !== 'unattributed') {
          payload.accountId = opts.accountId;
        }
        if (opts.force) {
          payload.force = true;
          payload.pinSnapshot = true;
        } else if (snapshotIdRef.current) {
          payload.snapshotId = snapshotIdRef.current;
        } else {
          payload.pinSnapshot = true;
        }
        const res = await backendRequest<UsageEventsReply>(payload);
        if (!openRef.current || reqSeqRef.current !== seq) {
          if (res.snapshot_id && res.snapshot_id !== snapshotIdRef.current) {
            void backendRequest({ command: 'usage_snapshot_release', snapshotId: res.snapshot_id }).catch(() => {});
          }
          return;
        }
        if (res.snapshot_id) snapshotIdRef.current = res.snapshot_id;
        setRows(res.rows ?? []);
        setTotal(res.total ?? 0);
        setScope(res.scope || t('usage_log.scope.default'));
        setPageInput(String(Math.floor(opts.offset / PAGE_SIZE) + 1));
      } catch (err) {
        if (!openRef.current || reqSeqRef.current !== seq) return;
        setRows([]);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (openRef.current && reqSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [t],
  );

  useEffect(() => {
    if (open) {
      const start = (initialCustomStartDate ?? '').trim();
      const end = (initialCustomEndDate ?? '').trim();
      const hasExact =
        initialPeriod === 'custom' &&
        typeof initialCustomStartSec === 'number' &&
        typeof initialCustomEndExclusiveSec === 'number' &&
        initialCustomEndExclusiveSec > initialCustomStartSec;
      const hasCustom = hasExact || (initialPeriod === 'custom' && Boolean(start) && Boolean(end));
      setUsingCustomRange(hasCustom);
      setCustomRange(
        hasCustom
          ? {
              startDate: start,
              endDate: end,
              ...(hasExact
                ? {
                    startSec: initialCustomStartSec,
                    endExclusiveSec: initialCustomEndExclusiveSec,
                    label: initialCustomRangeLabel,
                  }
                : {}),
            }
          : null,
      );
      setPeriod(initialPeriod === 'custom' ? 'today' : initialPeriod);
      setEnvironmentId(initialEnvironmentId);
      setAccountId(safeInitialAccountId);
      setQuery('');
      setOffset(0);
      void fetchRows({
        period: hasCustom ? 'custom' : initialPeriod === 'custom' ? 'today' : initialPeriod,
        startDate: hasCustom ? start : undefined,
        endDate: hasCustom ? end : undefined,
        startSec: hasExact ? initialCustomStartSec : undefined,
        endExclusiveSec: hasExact ? initialCustomEndExclusiveSec : undefined,
        environmentId: initialEnvironmentId,
        accountId: safeInitialAccountId,
        query: '',
        offset: 0,
        force: false,
      });
    } else {
      reqSeqRef.current += 1;
      releaseSnapshot();
    }
    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
    };
  }, [
    open,
    initialPeriod,
    initialCustomStartDate,
    initialCustomEndDate,
    initialCustomStartSec,
    initialCustomEndExclusiveSec,
    initialCustomRangeLabel,
    initialEnvironmentId,
    safeInitialAccountId,
    fetchRows,
    releaseSnapshot,
  ]);

  const activeCustomRange = usingCustomRange && customRange ? customRange : null;
  const activeRequestPeriod: UsagePeriodKey = activeCustomRange ? 'custom' : period;
  const buildActiveRangeParams = () => ({
    period: activeRequestPeriod,
    startDate: activeCustomRange?.startDate,
    endDate: activeCustomRange?.endDate,
    startSec: activeCustomRange?.startSec,
    endExclusiveSec: activeCustomRange?.endExclusiveSec,
  });
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const hasSearchQuery = Boolean(query.trim());
  const hasScopeFilter = environmentId !== 'all' || accountId !== 'all';
  const hasActiveFilters = hasSearchQuery || hasScopeFilter;

  const handleQueryChange = (val: string) => {
    setQuery(val);
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      setOffset(0);
      void fetchRows({
        ...buildActiveRangeParams(),
        environmentId,
        accountId,
        query: val,
        offset: 0,
      });
    }, 180);
  };

  const handlePeriodChange = (next: FixedUsagePeriodKey) => {
    releaseSnapshot();
    if (usingCustomRange) {
      setUsingCustomRange(false);
    }
    setPeriod(next);
    setOffset(0);
    void fetchRows({ period: next, environmentId, accountId, query, offset: 0 });
  };

  const handleReturnToCustomRange = () => {
    if (!customRange || usingCustomRange) return;
    releaseSnapshot();
    setUsingCustomRange(true);
    setOffset(0);
    void fetchRows({
      period: 'custom',
      startDate: customRange.startDate,
      endDate: customRange.endDate,
      startSec: customRange.startSec,
      endExclusiveSec: customRange.endExclusiveSec,
      environmentId,
      accountId,
      query,
      offset: 0,
    });
  };

  const handleEnvironmentChange = (nextEnv: string) => {
    releaseSnapshot();
    setEnvironmentId(nextEnv);
    setOffset(0);
    void fetchRows({
      ...buildActiveRangeParams(),
      environmentId: nextEnv,
      accountId,
      query,
      offset: 0,
      force: false,
    });
  };

  const handleAccountChange = (nextAcc: string) => {
    releaseSnapshot();
    const safeAcc = nextAcc === 'unattributed' ? 'all' : nextAcc;
    setAccountId(safeAcc);
    setOffset(0);
    void fetchRows({
      ...buildActiveRangeParams(),
      environmentId,
      accountId: safeAcc,
      query,
      offset: 0,
      force: false,
    });
  };

  const handleClearSearchOnly = () => {
    if (debounceRef.current) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    setQuery('');
    setOffset(0);
    void fetchRows({
      ...buildActiveRangeParams(),
      environmentId,
      accountId,
      query: '',
      offset: 0,
      force: false,
    });
  };

  const handleClearAllFilters = () => {
    if (debounceRef.current) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (environmentId !== 'all' || accountId !== 'all') {
      releaseSnapshot();
    }
    setQuery('');
    setEnvironmentId('all');
    setAccountId('all');
    setOffset(0);
    void fetchRows({
      ...buildActiveRangeParams(),
      environmentId: 'all',
      accountId: 'all',
      query: '',
      offset: 0,
      force: false,
    });
  };

  const handleCopyModelId = async (rawModelId: string) => {
    const trimmed = rawModelId.trim();
    if (!trimmed) return;
    try {
      await navigator.clipboard.writeText(trimmed);
      showToast(t('overview.copy_model_id'));
    } catch {
      showToast(locale === 'en' ? 'Failed to copy model ID' : '复制模型 ID 失败', true);
    }
  };

  const handleJumpPage = () => {
    const n = Number.parseInt(pageInput.trim(), 10);
    if (!Number.isInteger(n) || n < 1 || n > totalPages) {
      setPageInput(String(currentPage));
      return;
    }
    const nextOffset = (n - 1) * PAGE_SIZE;
    setOffset(nextOffset);
    void fetchRows({
      ...buildActiveRangeParams(),
      environmentId,
      accountId,
      query,
      offset: nextOffset,
    });
  };

  const handleExport = async (format: 'json' | 'csv') => {
    setExportMenuOpen(false);
    if (exporting) return;
    const chosenPeriod = activeRequestPeriod;
      const periodSlug =
      chosenPeriod === 'custom' && activeCustomRange?.startDate && activeCustomRange?.endDate
        ? `custom-${activeCustomRange.startDate}-to-${activeCustomRange.endDate}`
        : chosenPeriod;
    if (exportAbortRef.current) return;
    const ac = new AbortController();
    exportAbortRef.current = ac;
    setExporting(true);
    try {
      const targetPath =
        format === 'csv'
          ? await pickSaveCsvPath(t('usage_log.title'), t('usage_log.export.csv_filename', { period: periodSlug }))
          : await pickSaveJsonPath(t('usage_log.title'), t('usage_log.export.filename', { period: periodSlug }));
      if (!targetPath || ac.signal.aborted || !openRef.current) return;
      const result = await exportUsageEventsStream({
        format,
        targetPath,
        period: chosenPeriod,
        customRange: activeCustomRange,
        environmentId,
        accountId,
        query,
        initialSnapshotId: snapshotIdRef.current,
        defaultScope: scope || t('usage_log.scope.default'),
        maskAccountText: config.privacyMaskAccounts
          ? createUsageExportMask([...availableAccounts, ...accounts, ...sshEnvironments], accountId) : undefined,
        pageSize: EXPORT_PAGE_SIZE,
        signal: ac.signal,
        fetchPage: (payload) => backendRequest<UsageEventsReply>(payload),
        stream: {
          open: openExportStream,
          write: writeExportStream,
          commit: commitExportStream,
          abort: abortExportStream,
        },
        messages: {
          snapshotChanged: t('usage_log.export.snapshot_changed'),
          incomplete: (loaded, expected) =>
            t('usage_log.export.incomplete', {
              loaded: formatInteger(loaded, locale),
              total: formatInteger(expected, locale),
            }),
        },
        onSnapshotId: (nextId) => {
          snapshotIdRef.current = nextId;
        },
      });
      showToast(t('usage_log.export.saved', { count: formatInteger(result.count, locale), scope: result.scope }));
    } catch (err) {
      if (!ac.signal.aborted) {
        showToast(t('usage_log.export.failed', { error: err instanceof Error ? err.message : String(err) }), true);
      }
    } finally {
      if (exportAbortRef.current === ac) {
        exportAbortRef.current = null;
      }
      setExporting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!exporting) onClose();
      }}
      maxWidth={720}
      ariaLabelledBy="gb-usage-log-title"
    >
      <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12, height: '82vh', maxHeight: 620 }}>
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <h3 id="gb-usage-log-title" style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>
            {t('usage_log.title')}
          </h3>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={loading || exporting}
              onClick={() => {
                releaseSnapshot();
                setOffset(0);
                void fetchRows({
                  ...buildActiveRangeParams(),
                  environmentId,
                  accountId,
                  query,
                  offset: 0,
                  force: true,
                });
              }}
            >
              <RotateCw size={12} className={loading ? 'gb-spin' : undefined} />
              <span>{t('common.refresh')}</span>
            </button>
            <div ref={exportMenuRef} style={{ position: 'relative' }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={loading || exporting || rows.length === 0}
                aria-haspopup="menu"
                aria-expanded={exportMenuOpen}
                onClick={() => setExportMenuOpen((prev) => !prev)}
              >
                <Download size={12} />
                <span>{exporting ? t('usage_log.loading') : t('usage.export_btn')}</span>
              </button>
              {exportMenuOpen && !loading && !exporting && rows.length > 0 && (
                <div
                  role="menu"
                  className="gb-dropdown"
                  data-testid="win-usage-log-export-menu"
                  style={{ minWidth: 152 }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-dropdown-item"
                    onClick={() => void handleExport('json')}
                  >
                    {t('usage.export.json')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-dropdown-item"
                    onClick={() => void handleExport('csv')}
                  >
                    {t('usage.export.csv')}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Search + Environment + Account + Period filter */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ position: 'relative', flex: 1, minWidth: 160 }}>
            <Search
              size={13}
              style={{
                position: 'absolute',
                left: 10,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-secondary)',
                pointerEvents: 'none',
              }}
            />
            <input
              type="text"
              className="gb-input"
              style={{ width: '100%', paddingLeft: 30 }}
              aria-label={t('usage_log.search_a11y')}
              placeholder={t('usage_log.search_placeholder')}
              value={query}
              disabled={exporting}
              onChange={(e) => handleQueryChange(e.target.value)}
            />
          </div>
          {normalizedSshHosts.length > 0 && (
            <select
              className="gb-select"
              style={{ height: 30, fontSize: 12, maxWidth: 160 }}
              aria-label={t('usage_log.env.a11y')}
              value={environmentId}
              disabled={exporting}
              onChange={(e) => handleEnvironmentChange(e.target.value)}
            >
              <option value="all">{t('usage_log.env.all')}</option>
              <option value="local">{t('usage_log.env.local_label')}</option>
              {normalizedSshHosts.map((host) => (
                <option key={host.id || host.hostLabel} value={host.id}>
                  {t('usage_log.env.ssh_label', { host: host.hostLabel })}
                </option>
              ))}
            </select>
          )}
          {accountOptions.length > 0 && (
            <select
              className="gb-select"
              style={{ height: 30, fontSize: 12, maxWidth: 170 }}
              aria-label={t('usage_log.account.a11y')}
              value={accountId}
              disabled={exporting}
              onChange={(e) => handleAccountChange(e.target.value)}
            >
              <option value="all">{t('usage_log.account.all')}</option>
              {accountOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {formatAccountOptionLabel(opt, Boolean(config.privacyMaskAccounts))}
                </option>
              ))}
            </select>
          )}
          {usingCustomRange && customRange && (
            <span
              className="gb-pill gb-pill-blue tabular"
              style={{ height: 24, fontSize: 11, padding: '0 8px', flexShrink: 0 }}
            >
              {customRange.label || `${customRange.startDate} – ${customRange.endDate}`}
            </span>
          )}
          <div className="gb-segmented">
            {PERIODS.map((p) => (
              <button
                key={p}
                type="button"
                className={`gb-segmented-btn ${!usingCustomRange && period === p ? 'active' : ''}`}
                disabled={exporting}
                onClick={() => handlePeriodChange(p)}
              >
                {t(`usage.period.${p}`)}
              </button>
            ))}
            {customRange && (
              <button
                type="button"
                data-testid="win-usage-log-custom-period"
                className={`gb-segmented-btn ${usingCustomRange ? 'active' : ''}`}
                disabled={exporting}
                onClick={handleReturnToCustomRange}
              >
                {t('usage.period.custom')}
              </button>
            )}
          </div>
        </div>

        {/* Event List */}
        <div
          style={{
            flex: 1,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            paddingRight: 2,
          }}
        >
          {error ? (
            <div style={{ textAlign: 'center', color: 'var(--danger)', padding: 40 }}>
              {t('usage_log.status.read_failed', { error: maskText(error) })}
            </div>
          ) : loading && rows.length === 0 ? (
            <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: 40 }}>
              {t('usage_log.loading_rows')}
            </div>
          ) : rows.length === 0 ? (
            <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: 40 }}>
              <div>{hasActiveFilters ? t('usage_log.status.no_match') : t('usage_log.empty.none')}</div>
              {hasActiveFilters && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
                  {hasSearchQuery && (
                    <button
                      type="button"
                      className="gb-btn gb-btn-sm"
                      data-testid="win-usage-log-clear-search"
                      onClick={handleClearSearchOnly}
                    >
                      {t('usage_log.clear_search')}
                    </button>
                  )}
                  {hasScopeFilter && (
                    <button
                      type="button"
                      className="gb-btn gb-btn-sm"
                      data-testid="win-usage-log-clear-all"
                      onClick={handleClearAllFilters}
                    >
                      {t('usage_log.clear_all_filters')}
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            rows.map((row, idx) => {
              const model = localizedModelLabel(row.model, locale);
              const rawModelId = (row.modelId || row.model || '').trim();
              const inp = Number(row.inputTokens ?? row.input_tokens ?? 0);
              const out = Number(row.outputTokens ?? row.output_tokens ?? 0);
              const cached = Number(row.cachedTokens ?? row.cached_tokens ?? 0);
              const cacheWrite = Number(row.cacheWriteTokens ?? row.cache_write_tokens ?? 0);
              const totalTok = Number(row.totalTokens ?? row.total_tokens ?? inp + out + cached + cacheWrite);
              const usd = Number(row.estimatedUsd ?? row.estimated_usd ?? 0);
              const rawTs =
                typeof row.timestamp_seconds === 'number' &&
                Number.isFinite(row.timestamp_seconds) &&
                row.timestamp_seconds > 0
                  ? row.timestamp_seconds * 1000
                  : row.timestamp;
              const ts = rawTs
                ? typeof rawTs === 'number'
                  ? formatFullDateTime(rawTs < 1e12 ? rawTs * 1000 : rawTs)
                  : formatFullDateTime(new Date(rawTs))
                : t('usage_event.time_unknown');

              const effortLabel = thinkingEffortDisplayLabel(row.thinkingEffort ?? row.thinking_effort);
              const tpsText = formatOutputTps(row.outputTps ?? row.output_tps);

              const rowEnvId = row.environmentId || row.environment_id || '';
              const rowEnvKind = row.environmentKind || row.environment_kind || '';
              const isRemote = (rowEnvId && rowEnvId !== 'local') || rowEnvKind === 'ssh';
              const remoteHostLabel = isRemote
                ? displaySshHostLabel(
                    row.hostLabel ||
                      row.host_label ||
                      row.environmentLabel ||
                      row.environment_label ||
                      rowEnvId,
                    rowEnvId,
                    masked,
                    locale,
                    t('ssh.remote_fallback'),
                  )
                : '';

              const rawAccountEmail = (row.accountEmail ?? row.account_email ?? '').trim();
              const accountBadgeText = rawAccountEmail
                ? config.privacyMaskAccounts
                  ? maskEmail(rawAccountEmail)
                  : rawAccountEmail
                : t('usage_event.env.unattributed_account');
              const accountConfidence = (row.accountConfidence ?? row.account_confidence ?? '').trim().toLowerCase();
              const isInferredAccount = accountConfidence === 'inferred';

              return (
                <div
                  key={row.id ?? `${idx}-${ts}`}
                  className="gb-card"
                  style={{
                    padding: '10px 13px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                      <BrandIcons modelId={rawModelId} fallbackName={model} size={14} isDark={isDark} />
                      <span
                        style={{
                          fontSize: 12.5,
                          fontWeight: 600,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          maxWidth: 260,
                        }}
                        title={rawModelId || model}
                      >
                        {renderHighlightedText(model, query)}
                      </span>
                      {rawModelId && (
                        <button
                          type="button"
                          className="gb-btn-ghost"
                          style={{
                            border: 'none',
                            padding: 2,
                            borderRadius: 4,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            color: 'var(--text-secondary)',
                            flexShrink: 0,
                          }}
                          title={t('overview.copy_model_id')}
                          aria-label={t('overview.copy_model_id')}
                          onClick={() => void handleCopyModelId(rawModelId)}
                        >
                          <Copy size={11} />
                        </button>
                      )}
                      {effortLabel && (
                        <span
                          className="gb-pill gb-pill-blue"
                          style={{ height: 17, fontSize: 10, padding: '0 6px', flexShrink: 0 }}
                        >
                          {effortLabel}
                        </span>
                      )}
                      {isRemote ? (
                        <span
                          className="gb-pill gb-pill-neutral"
                          style={{ flexShrink: 0 }}
                          title={masked ? remoteHostLabel : t('usage_log.env.ssh_label', { host: remoteHostLabel })}
                          aria-label={masked ? remoteHostLabel : t('usage_log.env.ssh_label', { host: remoteHostLabel })}
                        >
                          {masked ? remoteHostLabel : t('usage_log.env.ssh_label', { host: remoteHostLabel })}
                        </span>
                      ) : normalizedSshHosts.length > 0 ? (
                        <span className="gb-pill gb-pill-neutral" style={{ flexShrink: 0 }}>
                          {t('usage_event.env.local')}
                        </span>
                      ) : null}
                      {(rawAccountEmail || accountOptions.length > 0) && (
                        <span
                          className="gb-pill gb-pill-neutral gb-pill-truncate"
                          style={{
                            maxWidth: 175,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            flexShrink: 0,
                          }}
                          title={
                            isInferredAccount
                              ? `${accountBadgeText} · ${t('usage_event.env.inferred_account_tooltip')}`
                              : accountBadgeText
                          }
                        >
                          <span className="gb-ellipsis-text">{accountBadgeText}</span>
                          {isInferredAccount && (
                            <Info
                              size={10}
                              style={{ color: 'var(--warning)', flexShrink: 0 }}
                              aria-label={t('usage_event.env.inferred_account_tooltip')}
                            />
                          )}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                      <span className="tabular" style={{ fontSize: 12, fontWeight: 600 }}>
                        {formatCompactTokens(totalTok, locale, true)} Token
                      </span>
                      <span className="tabular" style={{ fontSize: 12, fontWeight: 600, color: 'var(--blue)' }}>
                        {row.priced === false && usd === 0 ? t('menu_panel.usage.unpriced') : formatUsd(usd)}
                      </span>
                    </div>
                  </div>
                  <div
                    className="tabular"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      fontSize: 11,
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <span>
                      {t('usage_event.input')} {formatCompactTokens(inp, locale, true)} ·{' '}
                      {t('usage_event.cache_read')} {formatCompactTokens(cached, locale, true)}
                      {cacheWrite > 0
                        ? ` · ${t('usage_event.cache_write')} ${formatCompactTokens(cacheWrite, locale, true)}`
                        : ''}{' '}
                      · {t('usage_event.output')} {formatCompactTokens(out, locale, true)}
                      {tpsText ? ` · ${tpsText}` : ''}
                    </span>
                    <span style={{ flexShrink: 0 }}>{ts}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Status line */}
        <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
          {rows.length > 0
            ? t('usage_log.status.page', {
                scope,
                total: formatInteger(total, locale),
                start: formatInteger(offset + 1, locale),
                end: formatInteger(offset + rows.length, locale),
              })
            : t('usage_log.status.empty')}
        </div>

        {/* Pagination Footer */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={loading || exporting || offset <= 0}
              onClick={() => {
                const next = Math.max(0, offset - PAGE_SIZE);
                setOffset(next);
                void fetchRows({
                  ...buildActiveRangeParams(),
                  environmentId,
                  accountId,
                  query,
                  offset: next,
                });
              }}
            >
              {t('usage_log.prev_page')}
            </button>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={loading || exporting || offset + rows.length >= total}
              onClick={() => {
                const next = offset + PAGE_SIZE;
                setOffset(next);
                void fetchRows({
                  ...buildActiveRangeParams(),
                  environmentId,
                  accountId,
                  query,
                  offset: next,
                });
              }}
            >
              {t('usage_log.next_page')}
            </button>
            <input
              type="text"
              className="gb-input tabular"
              style={{ width: 46, height: 26, textAlign: 'center' }}
              aria-label={t('usage_log.page_a11y')}
              value={pageInput}
              disabled={loading || exporting || total === 0}
              onChange={(e) => setPageInput(e.target.value)}
              onBlur={handleJumpPage}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleJumpPage();
              }}
            />
            <span className="tabular" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              {t('usage_log.page_count', { pages: formatInteger(totalPages, locale) })}
            </span>
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-primary"
            disabled={exporting}
            onClick={onClose}
          >
            {t('usage_log.done')}
          </button>
        </div>
      </div>
    </Modal>
  );
}
