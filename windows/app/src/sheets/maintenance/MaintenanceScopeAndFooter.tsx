import type { Dispatch, SetStateAction } from 'react';
import { Clock, FolderOpen, Info, RotateCcw, ShieldCheck, Sparkles } from 'lucide-react';
import { ToggleSwitch } from '../../components/ToggleSwitch';
import { formatBytes, formatInteger, formatShortDateTime } from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import type { MaintenanceEntry, MaintenanceScanReply, MaintenanceSnapshot } from '../../lib/types';
import { canRunMaintenanceRestore, canToggleMaintenanceScope } from './scan-state';

export type MaintenanceDetailTab = 'runtime' | 'history' | 'protected' | 'snapshot' | null;

export interface MaintenanceScopeAndFooterProps {
  locale: ResolvedLocale;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  maskText: (raw: string | undefined | null) => string;
  busy: boolean;
  reachable?: boolean;
  detailTab: MaintenanceDetailTab;
  setDetailTab: Dispatch<SetStateAction<MaintenanceDetailTab>>;
  detailItems: MaintenanceEntry[];
  retentionWindowLabel: string;
  retentionDays: number;
  setRetentionDays: (days: number) => void;
  runtimeEnabled: boolean;
  setRuntimeEnabled: (v: boolean) => void;
  runtimeBytes: number;
  historyEnabled: boolean;
  setHistoryEnabled: (v: boolean) => void;
  historyBytes: number;
  historySubtitle: string;
  snapshotTarget: MaintenanceSnapshot | null;
  latestRestorable: MaintenanceSnapshot | null;
  scan: MaintenanceScanReply | null;
  feedback: { text: string; error?: boolean } | null;
  handleRestoreLatest: () => void;
  handleShowInExplorer: () => void;
}

export function MaintenanceScopeAndFooter({
  locale,
  t,
  maskText,
  busy,
  reachable = true,
  detailTab,
  setDetailTab,
  detailItems,
  retentionWindowLabel,
  retentionDays,
  setRetentionDays,
  runtimeEnabled,
  setRuntimeEnabled,
  runtimeBytes,
  historyEnabled,
  setHistoryEnabled,
  historyBytes,
  historySubtitle,
  snapshotTarget,
  latestRestorable,
  scan,
  feedback,
  handleRestoreLatest,
  handleShowInExplorer,
}: MaintenanceScopeAndFooterProps) {
  return (
    <>
      {/* Optional expandable detail drawer when clicking legend/info */}
      {detailTab && (
        <div className="gb-subcard gb-fade-in" style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: 12, fontWeight: 600 }}>
              {detailTab === 'runtime'
                ? t('maintenance.popover.runtime.title')
                : detailTab === 'history'
                ? t('maintenance.popover.history.title', { window: retentionWindowLabel })
                : detailTab === 'protected'
                ? t('maintenance.popover.protected.title')
                : t('maintenance.popover.snapshot.title')}
            </span>
            <button
              type="button"
              className="gb-btn gb-btn-ghost gb-btn-sm"
              onClick={() => setDetailTab(null)}
            >
              {t('common.ok')}
            </button>
          </div>
          {detailTab === 'snapshot' && snapshotTarget && (
            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              {t('maintenance.popover.snapshot.subtitle', {
                time: snapshotTarget.timestamp
                  ? formatShortDateTime(snapshotTarget.timestamp)
                  : t('maintenance.recovery.recent'),
                files: formatInteger(
                  snapshotTarget.fileCount ??
                    snapshotTarget.items?.reduce((s, x) => s + (typeof x === 'string' ? 0 : (x.fileCount ?? 0)), 0) ??
                    0,
                  locale,
                ),
                size: formatBytes(snapshotTarget.totalBytes),
              })}
            </div>
          )}
          {detailItems.length === 0 ? (
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              {detailTab === 'runtime'
                ? t('maintenance.popover.runtime.empty')
                : detailTab === 'history'
                ? t('maintenance.popover.history.empty', { window: retentionWindowLabel })
                : detailTab === 'protected'
                ? t('maintenance.popover.protected.footer')
                : t('maintenance.popover.snapshot.empty')}
            </div>
          ) : (
            <div style={{ maxHeight: 130, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
              {detailItems.slice(0, 12).map((item, idx) => {
                const itemLabel = item.title ?? item.name ?? item.id ?? '';
                return (
                  <div
                    key={item.id ?? item.name ?? idx}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      fontSize: 11.5,
                      padding: '2px 0',
                      gap: 10,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {itemLabel}
                      </div>
                      {item.subtitle && (
                        <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {item.subtitle}
                        </div>
                      )}
                    </div>
                    {item.bytes >= 0 && (
                      <span className="tabular" style={{ color: 'var(--text-secondary)', flexShrink: 0 }}>
                        {formatBytes(item.bytes)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Card 2: Two Scope Toggles */}
      <div className="gb-card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {/* Runtime Cache Row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
          <div
            className="gb-icon-badge"
            style={{ background: 'var(--blue-soft)', border: '0.5px solid var(--blue-border)', color: 'var(--blue)' }}
          >
            <Sparkles size={14} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>{t('maintenance.simple.scope_runtime_title')}</span>
              <button
                type="button"
                className="gb-btn-ghost"
                style={{ border: 'none', padding: 2, cursor: 'pointer', display: 'inline-flex', color: 'var(--text-secondary)' }}
                aria-label={t('maintenance.popover.runtime_a11y')}
                onClick={() => setDetailTab((c) => (c === 'runtime' ? null : 'runtime'))}
              >
                <Info size={12} />
              </button>
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
              {t('maintenance.simple.scope_runtime_sub')}
            </div>
          </div>
          <span
            className="tabular"
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: runtimeEnabled && runtimeBytes > 0 ? 'var(--text)' : 'var(--text-secondary)',
            }}
          >
            {formatBytes(runtimeBytes)}
          </span>
          <ToggleSwitch
            checked={runtimeEnabled && runtimeBytes > 0}
            disabled={!canToggleMaintenanceScope({ busy, reachable, bytes: runtimeBytes })}
            onChange={setRuntimeEnabled}
            ariaLabel={t('maintenance.simple.scope_runtime_a11y')}
          />
        </div>

        <div className="gb-divider" />

        {/* Background Task Logs Row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
          <div
            className="gb-icon-badge"
            style={{ background: 'var(--warning-soft)', border: '0.5px solid var(--warning-border)', color: 'var(--warning)' }}
          >
            <Clock size={14} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>{t('maintenance.simple.scope_history_title')}</span>
              <select
                className="gb-select"
                style={{ height: 24, fontSize: 11, padding: '0 8px' }}
                aria-label={t('maintenance.retention_a11y')}
                disabled={busy || !reachable}
                value={retentionDays}
                onChange={(e) => {
                  const days = Number(e.target.value);
                  setRetentionDays(days);
                }}
              >
                <option value={7}>{t('maintenance.simple.retention_7d')}</option>
                <option value={30}>{t('maintenance.simple.retention_30d')}</option>
                <option value={0}>{t('maintenance.simple.retention_0d')}</option>
              </select>
              <button
                type="button"
                className="gb-btn-ghost"
                style={{ border: 'none', padding: 2, cursor: 'pointer', display: 'inline-flex', color: 'var(--text-secondary)' }}
                aria-label={t('maintenance.popover.history_a11y')}
                onClick={() => setDetailTab((c) => (c === 'history' ? null : 'history'))}
              >
                <Info size={12} />
              </button>
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
              {historySubtitle}
            </div>
          </div>
          <span
            className="tabular"
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: historyEnabled && historyBytes > 0 ? 'var(--text)' : 'var(--text-secondary)',
            }}
          >
            {formatBytes(historyBytes)}
          </span>
          <ToggleSwitch
            checked={historyEnabled && historyBytes > 0}
            disabled={!canToggleMaintenanceScope({ busy, reachable, bytes: historyBytes })}
            onChange={setHistoryEnabled}
            ariaLabel={t('maintenance.simple.scope_history_a11y')}
          />
        </div>
      </div>

      {/* Card 3: Safety & One-Click Undo Footer Card */}
      <div className="gb-card" style={{ padding: 13, display: 'flex', alignItems: 'center', gap: 11 }}>
        <div
          className="gb-icon-badge"
          style={
            latestRestorable
              ? { background: 'var(--blue-soft)', border: '0.5px solid var(--blue-border)', color: 'var(--blue)' }
              : { background: 'var(--success-soft)', border: '0.5px solid var(--success-border)', color: 'var(--success)' }
          }
        >
          {latestRestorable ? <RotateCcw size={14} /> : <ShieldCheck size={14} />}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>
              {latestRestorable
                ? t('maintenance.simple.undo_ready_title', {
                    size: formatBytes(latestRestorable.totalBytes),
                    time: latestRestorable.timestamp
                      ? formatShortDateTime(latestRestorable.timestamp)
                      : t('maintenance.recovery.recent'),
                  })
                : t('maintenance.simple.safety_idle_title')}
            </span>
            {snapshotTarget && (
              <button
                type="button"
                className="gb-btn-ghost"
                style={{
                  border: 'none',
                  padding: 2,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  color: detailTab === 'snapshot' ? 'var(--blue)' : 'var(--text-secondary)',
                }}
                aria-label={t('maintenance.popover.snapshot_a11y')}
                onClick={() => setDetailTab((c) => (c === 'snapshot' ? null : 'snapshot'))}
              >
                <Info size={12} />
              </button>
            )}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
            {latestRestorable
              ? t('maintenance.simple.undo_ready_sub')
              : t('maintenance.simple.safety_idle_sub')}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 7, flexShrink: 0 }}>
          {latestRestorable && (
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={!canRunMaintenanceRestore({ busy, reachable, hasRestorableSnapshot: Boolean(latestRestorable?.id) })}
              onClick={handleRestoreLatest}
            >
              {t('maintenance.simple.btn_undo')}
            </button>
          )}
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={!latestRestorable?.snapshotPath && !scan?.trashDir}
            onClick={handleShowInExplorer}
          >
            <FolderOpen size={12} />
            <span>{t('maintenance.simple.btn_show_finder.win')}</span>
          </button>
        </div>
      </div>

      {feedback && (
        <div style={{ fontSize: 11.5, color: feedback.error ? 'var(--warning)' : 'var(--text-secondary)' }}>
          {maskText(feedback.text)}
        </div>
      )}
    </>
  );
}
