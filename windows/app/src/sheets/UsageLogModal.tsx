import { UsageLogConversationList } from './usage-log/UsageLogConversationList';
import { UsageLogEventList } from './usage-log/UsageLogEventList';
import { UsageLogToolbar } from './usage-log/UsageLogToolbar';
import {
  buildUsageLogInitialState,
  buildUsageLogRequestPayload,
  resolveUsageLogOpenTransition,
  shouldPreserveUsageLogRowsOnError,
  shouldReloadUsageLogOnReconnect,
} from './usage-log-init';
import { useCallback, useEffect, useRef, useState, } from 'react';
import { createUsageExportMask } from '../lib/csv';
import { Modal } from '../components/Modal';
import { useApp } from '../context/AppContext';
import { formatInteger } from '../lib/format';
import {
  abortExportStream,
  backendRequest,
  commitExportStream,
  listenEvent,
  openExportStream,
  pickSaveCsvPath,
  pickSaveJsonPath,
  writeExportStream,
} from '../lib/tauri';
import { USAGE_EXPORT_PAGE_SIZE, exportUsageEventsStream } from '../lib/usage-log-export';
import { normalizeSshEnvironment } from '../lib/ssh';
import type {
  AvailableAccountUsageOption,
  FixedUsagePeriodKey,
  UsageConversationRow,
  UsageConversationSortBy,
  UsageConversationsReply,
  UsageEventRow,
  UsageEventsReply,
  UsagePeriodKey,
} from '../lib/types';

const EVENT_PAGE_SIZE = 200;
const CONV_PAGE_SIZE = 100;
const EXPORT_PAGE_SIZE = USAGE_EXPORT_PAGE_SIZE;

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
  const { t, locale, isDark, config, reachable, sshEnvironments, accounts, showToast, maskText } = useApp();
  const reachableRef = useRef(reachable);
  reachableRef.current = reachable;
  const prevReachableRef = useRef(reachable);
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
  const [viewMode, setViewMode] = useState<'events' | 'conversations'>('events');
  const [sortBy, setSortBy] = useState<UsageConversationSortBy>('cost');
  const [drillConversation, setDrillConversation] = useState<{
    id: string;
    code: string;
    title?: string;
    workspaceName?: string;
  } | null>(null);
  const savedConvOffsetRef = useRef<number>(0);
  const savedConvQueryRef = useRef<string>('');
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<UsageEventRow[]>([]);
  const [convRows, setConvRows] = useState<UsageConversationRow[]>([]);
  const [total, setTotal] = useState(0);
  const [scope, setScope] = useState('');
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [error, setError] = useState('');
  const [pageInput, setPageInput] = useState('1');
  const rowsCountRef = useRef(0);
  rowsCountRef.current = rows.length;
  const convRowsCountRef = useRef(0);
  convRowsCountRef.current = convRows.length;
  const errorRef = useRef('');
  errorRef.current = error;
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
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        setExportMenuOpen(false);
        const trigger = exportMenuRef.current?.querySelector<HTMLButtonElement>('button');
        trigger?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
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

  const cancelPendingDebounce = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  }, []);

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
    const unlisten = listenEvent('main-window-hidden', () => {
      if (active) exportAbortRef.current?.abort();
    }).catch(() => undefined);
    return () => {
      active = false;
      void unlisten.then(remove => remove?.());
    };
  }, []);

  useEffect(() => {
    return () => {
      cancelPendingDebounce();
      exportAbortRef.current?.abort();
      releaseSnapshot();
    };
  }, [cancelPendingDebounce, releaseSnapshot]);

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
      mode?: 'events' | 'conversations';
      sortBy?: UsageConversationSortBy;
      conversationId?: string;
      force?: boolean;
    }) => {
      cancelPendingDebounce();
      const seq = ++reqSeqRef.current;
      const mode = opts.mode ?? 'events';
      const pageSize = mode === 'conversations' ? CONV_PAGE_SIZE : EVENT_PAGE_SIZE;
      if (!reachableRef.current) {
        setLoading(false);
        setError(tRef.current('backend.error.not_connected'));
        return;
      }
      setLoading(true);
      setError('');
      try {
        const payload = buildUsageLogRequestPayload({
          ...opts,
          mode,
          pageSize,
          snapshotId: snapshotIdRef.current,
        });
        if (mode === 'conversations') {
          const res = await backendRequest<UsageConversationsReply>(payload);
          if (!openRef.current || reqSeqRef.current !== seq) {
            if (res.snapshot_id && res.snapshot_id !== snapshotIdRef.current) {
              void backendRequest({ command: 'usage_snapshot_release', snapshotId: res.snapshot_id }).catch(() => {});
            }
            return;
          }
          if (res.snapshot_id) snapshotIdRef.current = res.snapshot_id;
          setConvRows(res.rows ?? []);
          setTotal(res.total ?? 0);
          setScope(res.scope || tRef.current('usage_log.scope.default'));
          setPageInput(String(Math.floor(opts.offset / pageSize) + 1));
        } else {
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
          setScope(res.scope || tRef.current('usage_log.scope.default'));
          setPageInput(String(Math.floor(opts.offset / pageSize) + 1));
        }
      } catch (err) {
        if (!openRef.current || reqSeqRef.current !== seq) return;
        const existingCount = mode === 'conversations' ? convRowsCountRef.current : rowsCountRef.current;
        if (!shouldPreserveUsageLogRowsOnError({ reachable: reachableRef.current, existingRowsCount: existingCount })) {
          if (mode === 'conversations') setConvRows([]);
          else setRows([]);
        }
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (openRef.current && reqSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [cancelPendingDebounce],
  );

  const tRef = useRef(t);
  tRef.current = t;
  const wasOpenRef = useRef(false);
  const initialPropsRef = useRef({
    initialPeriod,
    initialCustomStartDate,
    initialCustomEndDate,
    initialCustomStartSec,
    initialCustomEndExclusiveSec,
    initialCustomRangeLabel,
    initialEnvironmentId,
    safeInitialAccountId,
  });
  initialPropsRef.current = {
    initialPeriod,
    initialCustomStartDate,
    initialCustomEndDate,
    initialCustomStartSec,
    initialCustomEndExclusiveSec,
    initialCustomRangeLabel,
    initialEnvironmentId,
    safeInitialAccountId,
  };

  useEffect(() => {
    const transition = resolveUsageLogOpenTransition(wasOpenRef.current, open);
    wasOpenRef.current = open;
    if (transition === 'open') {
      const init = buildUsageLogInitialState(initialPropsRef.current);
      setUsingCustomRange(init.hasCustom);
      setCustomRange(init.customRange);
      setPeriod(init.periodState);
      setEnvironmentId(init.environmentId);
      setAccountId(init.accountId);
      setQuery('');
      setViewMode('events');
      setSortBy('cost');
      setDrillConversation(null);
      setOffset(0);
      void fetchRows({
        period: init.requestPeriod,
        startDate: init.hasCustom ? init.startDate : undefined,
        endDate: init.hasCustom ? init.endDate : undefined,
        startSec: init.hasExact ? init.customRange?.startSec : undefined,
        endExclusiveSec: init.hasExact ? init.customRange?.endExclusiveSec : undefined,
        environmentId: init.environmentId,
        accountId: init.accountId,
        query: '',
        offset: 0,
        mode: 'events',
        force: false,
      });
    } else if (transition === 'close') {
      cancelPendingDebounce();
      reqSeqRef.current += 1;
      releaseSnapshot();
    }
  }, [open, cancelPendingDebounce, fetchRows, releaseSnapshot]);

  const activeCustomRange = usingCustomRange && customRange ? customRange : null;
  const activeRequestPeriod: UsagePeriodKey = activeCustomRange ? 'custom' : period;
  const buildActiveRangeParams = () => ({
    period: activeRequestPeriod,
    startDate: activeCustomRange?.startDate,
    endDate: activeCustomRange?.endDate,
    startSec: activeCustomRange?.startSec,
    endExclusiveSec: activeCustomRange?.endExclusiveSec,
  });
  const isConversationList = viewMode === 'conversations' && drillConversation === null;
  const activePageSize = isConversationList ? CONV_PAGE_SIZE : EVENT_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(total / activePageSize));
  const currentPage = Math.floor(offset / activePageSize) + 1;
  const hasSearchQuery = Boolean(query.trim());
  const hasEnvOrAccountFilter = environmentId !== 'all' || accountId !== 'all';
  const hasScopeFilter = hasEnvOrAccountFilter || (drillConversation !== null && !hasSearchQuery);
  const hasActiveFilters = hasSearchQuery || hasScopeFilter;
  const modeParams = {
    mode: (isConversationList ? 'conversations' : 'events') as 'events' | 'conversations',
    sortBy,
    conversationId: !isConversationList ? drillConversation?.id : undefined,
  };
  const reconnectParamsRef = useRef({
    buildActiveRangeParams,
    environmentId,
    accountId,
    query,
    offset,
    modeParams,
    isConversationList,
  });
  reconnectParamsRef.current = {
    buildActiveRangeParams,
    environmentId,
    accountId,
    query,
    offset,
    modeParams,
    isConversationList,
  };

  useEffect(() => {
    const prev = prevReachableRef.current;
    prevReachableRef.current = reachable;
    if (!reachable) {
      setExportMenuOpen(false);
    }
    const snap = reconnectParamsRef.current;
    const activeRowsCount = snap.isConversationList ? convRowsCountRef.current : rowsCountRef.current;
    if (
      shouldReloadUsageLogOnReconnect({
        open,
        prevReachable: prev,
        reachable,
        hasError: Boolean(errorRef.current),
        hasRows: activeRowsCount > 0,
      })
    ) {
      void fetchRows({
        ...snap.buildActiveRangeParams(),
        environmentId: snap.environmentId,
        accountId: snap.accountId,
        query: snap.query,
        offset: snap.offset,
        ...snap.modeParams,
        force: false,
      });
    }
  }, [open, reachable, fetchRows]);

  const handleClearDrilldown = () => {
    if (exporting || !reachable) return;
    cancelPendingDebounce();
    const prevOffset = savedConvOffsetRef.current;
    const prevQuery = savedConvQueryRef.current;
    savedConvOffsetRef.current = 0;
    savedConvQueryRef.current = '';
    setDrillConversation(null);
    setQuery(prevQuery);
    setViewMode('conversations');
    setOffset(prevOffset);
    void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query: prevQuery, offset: prevOffset, mode: 'conversations', sortBy });
  };
  const handleViewModeChange = (nextMode: 'events' | 'conversations') => {
    if (exporting || !reachable) return;
    if (nextMode === 'conversations' && viewMode === 'conversations' && drillConversation !== null) {
      handleClearDrilldown();
      return;
    }
    if (nextMode === viewMode && drillConversation === null) return;
    cancelPendingDebounce();
    setDrillConversation(null);
    savedConvOffsetRef.current = 0;
    savedConvQueryRef.current = '';
    setViewMode(nextMode);
    setOffset(0);
    void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query, offset: 0, mode: nextMode, sortBy });
  };
  const handleSortByChange = (nextSort: UsageConversationSortBy) => {
    if (!reachable) return;
    cancelPendingDebounce();
    setSortBy(nextSort);
    setOffset(0);
    if (isConversationList) {
      void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query, offset: 0, mode: 'conversations', sortBy: nextSort });
    }
  };
  const handleSelectConversation = (convId: string, code: string, title?: string, workspaceName?: string) => {
    if (exporting || !reachable) return;
    cancelPendingDebounce();
    savedConvOffsetRef.current = offset;
    savedConvQueryRef.current = query;
    setQuery('');
    setDrillConversation({
      id: convId,
      code,
      ...(title ? { title } : {}),
      ...(workspaceName ? { workspaceName } : {}),
    });
    setViewMode('conversations');
    setOffset(0);
    void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query: '', offset: 0, mode: 'events', conversationId: convId });
  };

  const handleQueryChange = (val: string) => {
    if (!reachable) return;
    setQuery(val);
    cancelPendingDebounce();
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      setOffset(0);
      void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query: val, offset: 0, ...modeParams });
    }, 180);
  };

  const handlePeriodChange = (next: FixedUsagePeriodKey) => {
    if (!reachable) return;
    cancelPendingDebounce();
    releaseSnapshot();
    if (usingCustomRange) setUsingCustomRange(false);
    setPeriod(next);
    setOffset(0);
    void fetchRows({ period: next, environmentId, accountId, query, offset: 0, ...modeParams });
  };

  const handleReturnToCustomRange = () => {
    if (!reachable || !customRange || usingCustomRange) return;
    cancelPendingDebounce();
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
      ...modeParams,
    });
  };

  const handleEnvironmentChange = (nextEnv: string) => {
    if (!reachable) return;
    cancelPendingDebounce();
    releaseSnapshot();
    setEnvironmentId(nextEnv);
    setOffset(0);
    void fetchRows({ ...buildActiveRangeParams(), environmentId: nextEnv, accountId, query, offset: 0, ...modeParams, force: false });
  };

  const handleAccountChange = (nextAcc: string) => {
    if (!reachable) return;
    cancelPendingDebounce();
    releaseSnapshot();
    const safeAcc = nextAcc === 'unattributed' ? 'all' : nextAcc;
    setAccountId(safeAcc);
    setOffset(0);
    void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId: safeAcc, query, offset: 0, ...modeParams, force: false });
  };

  const handleClearSearchOnly = () => {
    if (!reachable) return;
    cancelPendingDebounce();
    setQuery('');
    setOffset(0);
    void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query: '', offset: 0, ...modeParams, force: false });
  };

  const handleClearAllFilters = () => {
    if (!reachable) return;
    cancelPendingDebounce();
    if (environmentId !== 'all' || accountId !== 'all') releaseSnapshot();
    savedConvOffsetRef.current = 0;
    savedConvQueryRef.current = '';
    setQuery('');
    setEnvironmentId('all');
    setAccountId('all');
    setDrillConversation(null);
    setOffset(0);
    void fetchRows({ ...buildActiveRangeParams(), environmentId: 'all', accountId: 'all', query: '', offset: 0, mode: viewMode, sortBy, force: false });
  };

  const handleCopyModelId = async (rawModelId: string) => {
    const trimmed = rawModelId.trim();
    if (!trimmed) return;
    try {
      await navigator.clipboard.writeText(trimmed);
      showToast(t('overview.copy_model_id'));
    } catch {
      showToast(t('usage_log.copy_model_id_failed'), true);
    }
  };

  const handleJumpPage = () => {
    cancelPendingDebounce();
    if (!reachable) {
      setPageInput(String(currentPage));
      return;
    }
    const n = Number.parseInt(pageInput.trim(), 10);
    if (!Number.isInteger(n) || n < 1 || n > totalPages) {
      setPageInput(String(currentPage));
      return;
    }
    const nextOffset = (n - 1) * activePageSize;
    if (nextOffset === offset) {
      setPageInput(String(n));
      return;
    }
    setOffset(nextOffset);
    void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query, offset: nextOffset, ...modeParams });
  };

  const handleCancelExport = () => {
    exportAbortRef.current?.abort();
  };

  const handleExport = async (format: 'json' | 'csv') => {
    setExportMenuOpen(false);
    if (exporting || !reachable) return;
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
        conversationId: drillConversation?.id,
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
        <UsageLogToolbar
          t={t}
          viewMode={viewMode}
          sortBy={sortBy}
          drillConversation={drillConversation}
          period={period}
          usingCustomRange={usingCustomRange}
          customRange={customRange}
          environmentId={environmentId}
          accountId={accountId}
          query={query}
          loading={loading}
          exporting={exporting}
          reachable={reachable}
          onCancelExport={handleCancelExport}
          hasEventRows={rows.length > 0}
          exportMenuOpen={exportMenuOpen}
          exportMenuRef={exportMenuRef}
          normalizedSshHosts={normalizedSshHosts}
          accountOptions={accountOptions}
          privacyMaskAccounts={Boolean(config.privacyMaskAccounts)}
          onViewModeChange={handleViewModeChange}
          onSortByChange={handleSortByChange}
          onClearDrilldown={handleClearDrilldown}
          onRefresh={() => {
            if (!reachable) return;
            cancelPendingDebounce();
            releaseSnapshot();
            setOffset(0);
            void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query, offset: 0, ...modeParams, force: true });
          }}
          onToggleExportMenu={() => {
            if (!reachable) return;
            setExportMenuOpen((prev) => !prev);
          }}
          onExport={(fmt) => { void handleExport(fmt); }}
          onQueryChange={handleQueryChange}
          onEnvironmentChange={handleEnvironmentChange}
          onAccountChange={handleAccountChange}
          onPeriodChange={handlePeriodChange}
          onReturnToCustomRange={handleReturnToCustomRange}
        />

        {isConversationList ? (
          <UsageLogConversationList
            rows={convRows}
            total={total}
            offset={offset}
            pageSize={CONV_PAGE_SIZE}
            totalPages={totalPages}
            pageInput={pageInput}
            setPageInput={setPageInput}
            scope={scope}
            query={query}
            loading={loading}
            exporting={exporting}
            reachable={reachable}
            error={error}
            hasActiveFilters={hasActiveFilters}
            hasSearchQuery={hasSearchQuery}
            hasScopeFilter={hasScopeFilter}
            masked={masked}
            locale={locale}
            t={t}
            maskText={maskText}
            handleClearSearchOnly={handleClearSearchOnly}
            handleClearAllFilters={handleClearAllFilters}
            handleSelectConversation={handleSelectConversation}
            handlePageStep={(next) => {
              if (!reachable) return;
              cancelPendingDebounce();
              setOffset(next);
              void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query, offset: next, mode: 'conversations', sortBy });
            }}
            handleJumpPage={handleJumpPage}
            onRetry={() => {
              if (!reachable) return;
              cancelPendingDebounce();
              void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query, offset, mode: 'conversations', sortBy, force: true });
            }}
            onClose={onClose}
          />
        ) : (
          <UsageLogEventList
            rows={rows}
            total={total}
            offset={offset}
            pageSize={EVENT_PAGE_SIZE}
            totalPages={totalPages}
            pageInput={pageInput}
            setPageInput={setPageInput}
            scope={scope}
            query={query}
            loading={loading}
            exporting={exporting}
            reachable={reachable}
            error={error}
            hasActiveFilters={hasActiveFilters}
            hasSearchQuery={hasSearchQuery}
            hasScopeFilter={hasScopeFilter}
            masked={masked}
            privacyMaskAccounts={Boolean(config.privacyMaskAccounts)}
            locale={locale}
            isDark={isDark}
            normalizedSshHostsCount={normalizedSshHosts.length}
            accountOptionsCount={accountOptions.length}
            t={t}
            maskText={maskText}
            handleClearSearchOnly={handleClearSearchOnly}
            handleClearAllFilters={handleClearAllFilters}
            handleCopyModelId={(rawModelId) => { void handleCopyModelId(rawModelId); }}
            handlePageStep={(next) => {
              if (!reachable) return;
              cancelPendingDebounce();
              setOffset(next);
              void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query, offset: next, ...modeParams });
            }}
            handleJumpPage={handleJumpPage}
            onRetry={() => {
              if (!reachable) return;
              cancelPendingDebounce();
              void fetchRows({ ...buildActiveRangeParams(), environmentId, accountId, query, offset, ...modeParams, force: true });
            }}
            onClose={onClose}
          />
        )}
      </div>
    </Modal>
  );
}
