import { MaintenanceScopeAndFooter } from './maintenance/MaintenanceScopeAndFooter';
import {
  applyManualRuntimeCacheToggle,
  reconcileRuntimeCacheToggle,
  resetRuntimeCacheToggle,
} from './maintenance/runtime-toggle';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Info,
  RotateCw,
} from 'lucide-react';
import { Modal } from '../components/Modal';
import { useApp } from '../context/AppContext';
import { formatBytes, formatDetachedDaemonKinds, formatInteger, } from '../lib/format';
import {
  classifyCloseAntigravityFailure,
  inspectAntigravityProcessState,
} from '../lib/process-preflight';
import {
  backendRequest,
  launchAntigravity,
  openFolder,
  openRecycleBin,
  revealInExplorer,
} from '../lib/tauri';
import type { MaintenanceEntry, MaintenanceScanReply } from '../lib/types';

type DetailTab = 'runtime' | 'history' | 'protected' | 'snapshot' | null;

const STATEFUL_NAMES = new Set([
  'AgentTaskStepLogs',
  'AgentVerboseTranscripts',
  'AgentSubagentDatabases',
]);

function isStateful(e: MaintenanceEntry): boolean {
  const key = e.name || e.id || '';
  return e.category === 'stateful' || STATEFUL_NAMES.has(key);
}

export function MaintenanceModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const {
    t,
    locale,
    reachable,
    maintenanceScan,
    sshWindowsCount,
    fetchMaintenanceScan,
    fetchDashboard,
    fetchUsage,
    closeAntigravitySafely,
    showToast,
    askConfirm,
    maskText,
  } = useApp();

  const [scan, setScan] = useState<MaintenanceScanReply | null>(maintenanceScan);
  const [retentionDays, setRetentionDays] = useState<number>(7);
  const [runtimeEnabled, setRuntimeEnabled] = useState<boolean>(true);
  const [historyEnabled, setHistoryEnabled] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>(null);
  const runtimeAutoDisabledRef = useRef<boolean>(false);
  const runtimeEnabledRef = useRef<boolean>(runtimeEnabled);
  runtimeEnabledRef.current = runtimeEnabled;
  const mountedRef = useRef<boolean>(true);
  const relaunchTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (relaunchTimerRef.current !== null) {
        window.clearTimeout(relaunchTimerRef.current);
        relaunchTimerRef.current = null;
        void launchAntigravity().catch(() => {});
      }
    };
  }, []);

  const scheduleAntigravityRelaunch = useCallback(() => {
    if (!mountedRef.current) {
      void launchAntigravity().catch(() => {});
      return;
    }
    if (relaunchTimerRef.current !== null) {
      window.clearTimeout(relaunchTimerRef.current);
    }
    relaunchTimerRef.current = window.setTimeout(() => {
      relaunchTimerRef.current = null;
      void launchAntigravity().catch(() => {});
    }, 500);
  }, []);

  const handleToggleRuntimeEnabled = useCallback((next: boolean) => {
    const resolved = applyManualRuntimeCacheToggle(next);
    runtimeAutoDisabledRef.current = resolved.autoDisabled;
    runtimeEnabledRef.current = resolved.enabled;
    setRuntimeEnabled(resolved.enabled);
  }, []);

  const runScan = useCallback(
    async (days: number, preserveFeedback = false) => {
      if (!reachable) return;
      setBusy(true);
      if (!preserveFeedback) setFeedback(null);
      try {
        const res = await fetchMaintenanceScan(days, true);
        if (res) {
          setScan(res);
          const rtBytes = res.buckets?.runtimeCache?.clearableBytes ?? res.safeBytes ?? 0;
          const hiBytes = res.buckets?.historyLogs?.clearableBytes ?? res.statefulBytes ?? 0;
          const nextRuntime = reconcileRuntimeCacheToggle(
            {
              enabled: runtimeEnabledRef.current,
              autoDisabled: runtimeAutoDisabledRef.current,
            },
            rtBytes,
          );
          runtimeAutoDisabledRef.current = nextRuntime.autoDisabled;
          if (nextRuntime.enabled !== runtimeEnabledRef.current) {
            runtimeEnabledRef.current = nextRuntime.enabled;
            setRuntimeEnabled(nextRuntime.enabled);
          }
          if (hiBytes <= 0) setHistoryEnabled(false);
        }
      } catch (err) {
        setFeedback({ text: err instanceof Error ? err.message : String(err), error: true });
      } finally {
        setBusy(false);
      }
    },
    [fetchMaintenanceScan, reachable],
  );

  useEffect(() => {
    if (open) {
      if (maintenanceScan) setScan(maintenanceScan);
      void runScan(retentionDays);
    } else {
      setDetailTab(null);
      setFeedback(null);
      const reset = resetRuntimeCacheToggle();
      runtimeAutoDisabledRef.current = reset.autoDisabled;
      runtimeEnabledRef.current = reset.enabled;
      setRuntimeEnabled(reset.enabled);
      setHistoryEnabled(false);
    }
  }, [open, retentionDays, runScan]);

  const entries = scan?.entries ?? [];
  const protectedEntries = scan?.protectedEntries ?? [];
  const snapshots = scan?.snapshots ?? [];

  const runtimeEntries = useMemo(
    () => entries.filter((e) => !isStateful(e) && e.clearable !== false && e.bytes > 0),
    [entries],
  );
  const historyEntries = useMemo(
    () => entries.filter((e) => isStateful(e) && e.clearable !== false && e.bytes > 0),
    [entries],
  );

  const runtimeBytes =
    scan?.buckets?.runtimeCache?.clearableBytes ??
    scan?.safeBytes ??
    runtimeEntries.reduce((s, e) => s + e.bytes, 0);
  const historyBytes =
    scan?.buckets?.historyLogs?.clearableBytes ??
    scan?.statefulBytes ??
    historyEntries.reduce((s, e) => s + e.bytes, 0);
  const protectedBytes =
    scan?.protectedBytes ?? protectedEntries.reduce((s, e) => s + e.bytes, 0);

  const runtimeFiles =
    scan?.buckets?.runtimeCache?.fileCount ??
    runtimeEntries.reduce((s, e) => s + (e.fileCount ?? 0), 0);
  const historyFiles =
    scan?.buckets?.historyLogs?.fileCount ??
    historyEntries.reduce((s, e) => s + (e.fileCount ?? 0), 0);

  const selectedScopes: string[] = [];
  if (runtimeEnabled && runtimeBytes > 0) selectedScopes.push('runtime_cache');
  if (historyEnabled && historyBytes > 0) selectedScopes.push('history_logs');

  const selectedBytes =
    (runtimeEnabled && runtimeBytes > 0 ? runtimeBytes : 0) +
    (historyEnabled && historyBytes > 0 ? historyBytes : 0);

  const totalBarBytes = Math.max(1, runtimeBytes + historyBytes + protectedBytes);
  const rtPct = runtimeBytes > 0 ? Math.max(2, (runtimeBytes / totalBarBytes) * 100) : 0;
  const hiPct = historyBytes > 0 ? Math.max(2, (historyBytes / totalBarBytes) * 100) : 0;
  const prPct = protectedBytes > 0 ? Math.max(2, 100 - rtPct - hiPct) : 0;

  const latestRestorable =
    scan?.latestRestorableSnapshot ??
    snapshots.find((s) => s.restorable === true && s.id) ??
    null;

  const inspectProcessState = () =>
    inspectAntigravityProcessState({
      allowPreflightFailure: true,
      fallbackRunning: scan?.running === true,
    });

  const executeClean = async (scopes: string[], restartAfter: boolean) => {
    setBusy(true);
    setFeedback({
      text: restartAfter ? t('maintenance.simple.status_restarting_clean') : t('maintenance.simple.status_cleaning'),
    });
    try {
      const res = await backendRequest<{ clearedBytes?: number; message?: string }>({
        command: 'maintenance_smart_clear',
        scopes,
        retentionDays,
        keepLocalSnapshots: 1,
      });
      const cleared = res.clearedBytes ?? 0;
      const msg =
        res.message ||
        (cleared > 0
          ? t('maintenance.simple.success_cleaned', { size: formatBytes(cleared) })
          : t('maintenance.simple.success_nothing'));
      if (mountedRef.current) setFeedback({ text: msg });
      showToast(msg);
      await runScan(retentionDays, true);
      void fetchDashboard(true);
      void fetchUsage('today', true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (mountedRef.current) setFeedback({ text: msg, error: true });
      showToast(msg, true);
    } finally {
      if (mountedRef.current) setBusy(false);
      if (restartAfter) {
        scheduleAntigravityRelaunch();
      }
    }
  };

  const handleCleanNow = async () => {
    if (busy || selectedScopes.length === 0 || selectedBytes <= 0) return;
    setBusy(true);
    let procState;
    try {
      procState = await inspectProcessState();
    } catch {
      setBusy(false);
      return;
    }
    const { uiRunning, detachedCount, detachedKinds, detachedPids } = procState;
    const detachedOnly = !uiRunning && detachedCount > 0;
    const kindsLabel = formatDetachedDaemonKinds(detachedKinds, t, locale);

    if (uiRunning || detachedOnly) {
      try {
        await backendRequest({ command: 'maintenance_preflight' });
      } catch (err) {
        setBusy(false);
        const msg = err instanceof Error ? err.message : String(err);
        setFeedback({ text: msg, error: true });
        showToast(msg, true);
        return;
      }

      const itemCount =
        (runtimeEnabled && runtimeBytes > 0 ? Math.max(1, runtimeEntries.length) : 0) +
        (historyEnabled && historyBytes > 0 ? Math.max(1, historyEntries.length) : 0);
      const fileCount =
        (runtimeEnabled && runtimeBytes > 0 ? runtimeFiles : 0) +
        (historyEnabled && historyBytes > 0 ? historyFiles : 0);

      const body = detachedOnly
        ? t('maintenance.detached.confirm_clear_body', { count: detachedCount, kinds: kindsLabel })
        : itemCount > 0 && fileCount > 0
        ? t('maintenance.simple.confirm_running_detail', {
            items: itemCount,
            files: formatInteger(fileCount, locale),
            size: formatBytes(selectedBytes),
          })
        : t('maintenance.simple.confirm_running_body');

      const confirmed = await askConfirm({
        title: detachedOnly
          ? t('maintenance.detached.confirm_clear_title', { size: formatBytes(selectedBytes) })
          : t('maintenance.simple.confirm_running_title', { size: formatBytes(selectedBytes) }),
        body,
        confirmLabel: detachedOnly
          ? t('maintenance.detached.confirm_action')
          : t('maintenance.simple.confirm_restart_and_clean'),
        danger: true,
      });
      if (!confirmed) {
        setBusy(false);
        return;
      }

      setFeedback({
        text: detachedOnly ? t('maintenance.simple.status_cleaning') : t('maintenance.simple.status_restarting_clean'),
      });
      const closeOutcome = await closeAntigravitySafely(15_000, 'maintenance', detachedOnly).catch(() => ({
        closed: false,
        reason: 'error',
      }));
      if (!closeOutcome.closed) {
        setBusy(false);
        const notice = classifyCloseAntigravityFailure({
          reason: closeOutcome.reason,
          context: 'clean',
          detachedOnly,
          kindsLabel,
          detachedPids,
          t,
        });
        setFeedback({ text: notice.message, error: notice.isError });
        showToast(notice.message, notice.isError);
        return;
      }
      await executeClean(selectedScopes, uiRunning);
      return;
    }

    await executeClean(selectedScopes, false);
  };

  const handleRestoreLatest = async () => {
    if (busy || !latestRestorable?.id) return;
    setBusy(true);
    let procState;
    try {
      procState = await inspectProcessState();
    } catch {
      setBusy(false);
      return;
    }
    const { uiRunning, detachedCount, detachedKinds, detachedPids } = procState;
    const detachedOnly = !uiRunning && detachedCount > 0;
    const kindsLabel = formatDetachedDaemonKinds(detachedKinds, t, locale);
    let restartAfter = false;

    if (uiRunning || detachedOnly) {
      try {
        await backendRequest({ command: 'maintenance_preflight' });
      } catch (err) {
        setBusy(false);
        const msg = err instanceof Error ? err.message : String(err);
        setFeedback({ text: msg, error: true });
        showToast(msg, true);
        return;
      }

      const confirmed = await askConfirm({
        title: detachedOnly
          ? t('maintenance.detached.confirm_restore_title')
          : t('maintenance.simple.undo_running_title'),
        body: detachedOnly
          ? t('maintenance.detached.confirm_restore_body', { count: detachedCount, kinds: kindsLabel })
          : t('maintenance.simple.undo_running_body'),
        confirmLabel: detachedOnly
          ? t('maintenance.detached.confirm_action')
          : t('maintenance.simple.confirm_restart_and_undo'),
        danger: true,
      });
      if (!confirmed) {
        setBusy(false);
        return;
      }

      setFeedback({
        text: detachedOnly ? t('maintenance.simple.status_undoing') : t('maintenance.simple.status_restarting_undo'),
      });
      const closeOutcome = await closeAntigravitySafely(15_000, 'maintenance', detachedOnly).catch(() => ({
        closed: false,
        reason: 'error',
      }));
      if (!closeOutcome.closed) {
        setBusy(false);
        const notice = classifyCloseAntigravityFailure({
          reason: closeOutcome.reason,
          context: 'restore',
          detachedOnly,
          kindsLabel,
          detachedPids,
          t,
        });
        setFeedback({ text: notice.message, error: notice.isError });
        showToast(notice.message, notice.isError);
        return;
      }
      restartAfter = uiRunning;
    }

    setBusy(true);
    setFeedback({ text: t('maintenance.simple.status_undoing') });
    try {
      const res = await backendRequest<{ message?: string }>({
        command: 'maintenance_restore',
        snapshotId: latestRestorable.id,
      });
      const msg = res.message || t('maintenance.simple.success_undone');
      if (mountedRef.current) setFeedback({ text: msg });
      showToast(msg);
      await runScan(retentionDays, true);
      void fetchDashboard(true);
      void fetchUsage('today', true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (mountedRef.current) setFeedback({ text: msg, error: true });
      showToast(msg, true);
    } finally {
      if (mountedRef.current) setBusy(false);
      if (restartAfter) {
        scheduleAntigravityRelaunch();
      }
    }
  };

  const handleShowInExplorer = async () => {
    const snapPath = latestRestorable?.snapshotPath || snapshots[0]?.snapshotPath;
    if (snapPath) {
      await revealInExplorer(snapPath).catch((e) => showToast(String(e), true));
      return;
    }
    if (scan?.trashDir === 'Recycle Bin') {
      await openRecycleBin().catch((e) => showToast(String(e), true));
      return;
    }
    if (scan?.trashDir) {
      await openFolder(scan.trashDir).catch((e) => showToast(String(e), true));
    }
  };

  const historySubtitle =
    historyBytes > 0
      ? retentionDays > 0
        ? t('maintenance.simple.scope_history_sub', { days: retentionDays })
        : t('maintenance.simple.scope_history_sub_inactive')
      : retentionDays > 0
      ? t('maintenance.simple.scope_history_empty', { days: retentionDays })
      : t('maintenance.simple.scope_history_empty_inactive');

  const snapshotTarget = useMemo(() => {
    const base = latestRestorable ?? snapshots[0] ?? null;
    if (!base) return null;
    return snapshots.find((item) => item.id === base.id) ?? base;
  }, [latestRestorable, snapshots]);
  const snapshotDetailItems = useMemo<MaintenanceEntry[]>(() => {
    if (!snapshotTarget) return [];
    const rawItems = Array.isArray(snapshotTarget.items) ? snapshotTarget.items : [];
    const itemTitles = Array.isArray(snapshotTarget.itemTitles) ? snapshotTarget.itemTitles : [];
    if (rawItems.length > 0) {
      const visible = rawItems.slice(0, 6).map((item, idx) => {
        if (typeof item === 'string') {
          const title = (itemTitles[idx] && itemTitles[idx].trim()) ? itemTitles[idx].trim() : item;
          return {
            id: `${snapshotTarget.id}-${idx}-${item}`,
            name: item,
            title,
            subtitle: undefined,
            bytes: -1,
          };
        }
        const title = (itemTitles[idx] && itemTitles[idx].trim()) ? itemTitles[idx].trim() : item.name;
        return {
          id: `${snapshotTarget.id}-${idx}-${item.name}`,
          name: item.name,
          title,
          subtitle:
            typeof item.fileCount === 'number' && item.fileCount > 0
              ? t('maintenance.popover.files_count', { count: formatInteger(item.fileCount, locale) })
              : undefined,
          bytes: typeof item.bytes === 'number' && Number.isFinite(item.bytes) ? item.bytes : -1,
        };
      });
      if (rawItems.length > 6) {
        const rest = rawItems.slice(6);
        const hasAnyByteSize = rest.some((x) => typeof x !== 'string' && typeof x?.bytes === 'number');
        const restBytes = hasAnyByteSize
          ? rest.reduce((s, x) => s + (typeof x === 'string' ? 0 : Number(x?.bytes ?? 0)), 0)
          : -1;
        visible.push({
          id: `${snapshotTarget.id}-more`,
          name: '__more__',
          title: t('maintenance.popover.more_items', { count: rest.length }),
          subtitle: undefined,
          bytes: restBytes,
        });
      }
      return visible;
    }
    return [
      {
        id: snapshotTarget.id,
        name: snapshotTarget.id,
        title: t('maintenance.recovery.items_count', {
          count: Math.max(1, snapshotTarget.fileCount ?? 1),
        }),
        bytes: snapshotTarget.totalBytes,
      },
    ];
  }, [snapshotTarget, t, locale]);

  const retentionWindowLabel =
    retentionDays === 7
      ? t('maintenance.simple.retention_7d')
      : retentionDays === 30
      ? t('maintenance.simple.retention_30d')
      : t('maintenance.simple.retention_0d');

  const detailItems: MaintenanceEntry[] =
    detailTab === 'runtime'
      ? runtimeEntries
      : detailTab === 'history'
      ? historyEntries
      : detailTab === 'protected'
      ? protectedEntries
      : detailTab === 'snapshot'
      ? snapshotDetailItems
      : [];

  return (
    <Modal open={open} onClose={() => !busy && onClose()} maxWidth={630} ariaLabelledBy="gb-maintenance-title">
      <div style={{ display: 'flex', flexDirection: 'column', maxHeight: 'calc(100vh - 36px)', minHeight: 0 }}>
        {/* Header */}
        <div style={{ padding: '18px 22px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
          <h3 id="gb-maintenance-title" style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>{t('maintenance.title')}</h3>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={busy || !reachable}
            onClick={() => void runScan(retentionDays)}
          >
            <RotateCw size={12} className={busy ? 'gb-spin' : undefined} />
            <span>{t('common.refresh')}</span>
          </button>
        </div>

        {/* Scrollable Content Body */}
        <div style={{ padding: '2px 22px 12px', display: 'flex', flexDirection: 'column', gap: 11, overflowY: 'auto', flex: 1, minHeight: 0 }}>

        {/* SSH Remote active windows safety notice */}
        {sshWindowsCount > 0 && (
          <div
            className="gb-subcard"
            style={{
              padding: '9px 12px',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 11.5,
              color: 'var(--text-secondary)',
            }}
          >
            <Info size={13} style={{ color: 'var(--blue)', flexShrink: 0 }} />
            <span>{t('ssh.maintenance.active_windows_note', { count: sshWindowsCount })}</span>
          </div>
        )}

        {/* Card 1: Hero Reclaimable Space + Tri-color composition bar */}
        <div className="gb-card" style={{ padding: 15, display: 'flex', flexDirection: 'column', gap: 11 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14 }}>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text-secondary)' }}>
                {t('maintenance.simple.hero_title')}
              </div>
              <div className="tabular" style={{ fontSize: 30, fontWeight: 700, lineHeight: 1.15, marginTop: 2 }}>
                {scan ? formatBytes(selectedBytes) : t('maintenance.hero.scanning')}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 3 }}>
                {t('maintenance.simple.hero_subtitle')}
              </div>
            </div>
            <button
              type="button"
              className="gb-btn gb-btn-primary"
              style={{ height: 34, padding: '0 18px', fontSize: 13, fontWeight: 600 }}
              disabled={busy || !scan || selectedBytes <= 0 || selectedScopes.length === 0}
              onClick={handleCleanNow}
            >
              {!scan || selectedBytes > 0
                ? t('maintenance.simple.btn_clean_now')
                : t('maintenance.simple.btn_nothing_to_clean')}
            </button>
          </div>

          {/* 3-segment composition bar */}
          <div
            style={{
              height: 8,
              borderRadius: 999,
              background: 'var(--track)',
              overflow: 'hidden',
              display: 'flex',
              gap: 2,
            }}
          >
            {rtPct > 0 && (
              <div
                style={{
                  width: `${rtPct}%`,
                  height: '100%',
                  background: 'var(--blue-bright)',
                  borderRadius: 999,
                  transition: 'width 240ms ease',
                }}
              />
            )}
            {hiPct > 0 && (
              <div
                style={{
                  width: `${hiPct}%`,
                  height: '100%',
                  background: '#d97706',
                  borderRadius: 999,
                  transition: 'width 240ms ease',
                }}
              />
            )}
            {prPct > 0 && (
              <div
                style={{
                  width: `${prPct}%`,
                  height: '100%',
                  background: '#9ca3af',
                  borderRadius: 999,
                  transition: 'width 240ms ease',
                }}
              />
            )}
          </div>

          {/* Interactive Legend */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', fontSize: 11.5 }}>
            <button
              type="button"
              className="gb-btn-ghost"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                border: 'none',
                padding: '2px 4px',
                borderRadius: 5,
                cursor: 'pointer',
                color: detailTab === 'runtime' ? 'var(--blue)' : 'var(--text-secondary)',
                fontSize: 11.5,
              }}
              onClick={() => setDetailTab((cur) => (cur === 'runtime' ? null : 'runtime'))}
            >
              <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--blue-bright)' }} />
              <span className="tabular">{t('maintenance.simple.legend_runtime', { size: formatBytes(runtimeBytes) })}</span>
            </button>

            <button
              type="button"
              className="gb-btn-ghost"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                border: 'none',
                padding: '2px 4px',
                borderRadius: 5,
                cursor: 'pointer',
                color: detailTab === 'history' ? 'var(--warning)' : 'var(--text-secondary)',
                fontSize: 11.5,
              }}
              onClick={() => setDetailTab((cur) => (cur === 'history' ? null : 'history'))}
            >
              <span style={{ width: 7, height: 7, borderRadius: '50%', background: '#d97706' }} />
              <span className="tabular">{t('maintenance.simple.legend_history', { size: formatBytes(historyBytes) })}</span>
            </button>

            <button
              type="button"
              className="gb-btn-ghost"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                border: 'none',
                padding: '2px 4px',
                borderRadius: 5,
                cursor: 'pointer',
                color: detailTab === 'protected' ? 'var(--text)' : 'var(--text-secondary)',
                fontSize: 11.5,
              }}
              onClick={() => setDetailTab((cur) => (cur === 'protected' ? null : 'protected'))}
            >
              <span style={{ width: 7, height: 7, borderRadius: '50%', background: '#9ca3af' }} />
              <span className="tabular">
                {protectedBytes > 0
                  ? t('maintenance.simple.legend_protected', { size: formatBytes(protectedBytes) })
                  : t('maintenance.simple.legend_protected_empty')}
              </span>
              <Info size={12} style={{ opacity: 0.7 }} />
            </button>
          </div>
        </div>

        <MaintenanceScopeAndFooter
          locale={locale}
          t={t}
          maskText={maskText}
          busy={busy}
          detailTab={detailTab}
          setDetailTab={setDetailTab}
          detailItems={detailItems}
          retentionWindowLabel={retentionWindowLabel}
          retentionDays={retentionDays}
          setRetentionDays={setRetentionDays}
          runtimeEnabled={runtimeEnabled}
          setRuntimeEnabled={handleToggleRuntimeEnabled}
          runtimeBytes={runtimeBytes}
          historyEnabled={historyEnabled}
          setHistoryEnabled={setHistoryEnabled}
          historyBytes={historyBytes}
          historySubtitle={historySubtitle}
          snapshotTarget={snapshotTarget}
          latestRestorable={latestRestorable}
          scan={scan}
          feedback={feedback}
          handleRestoreLatest={handleRestoreLatest}
          handleShowInExplorer={handleShowInExplorer}
        />
        </div>

        {/* Sticky Footer */}
        <div
          style={{
            padding: '10px 22px 14px',
            borderTop: '1px solid var(--divider)',
            display: 'flex',
            justifyContent: 'flex-end',
            flexShrink: 0,
          }}
        >
          <button type="button" className="gb-btn" disabled={busy} onClick={onClose}>
            {t('maintenance.btn.done')}
          </button>
        </div>
      </div>
    </Modal>
  );
}
