import type { Dispatch, SetStateAction } from 'react';
import { Info } from 'lucide-react';
import { formatBytes } from '../../lib/format';
import type { MaintenanceScanReply } from '../../lib/types';
import type { MaintenanceDetailTab } from './MaintenanceScopeAndFooter';
import { canRunMaintenanceClean, resolveMaintenanceHeroView } from './scan-state';

export interface MaintenanceHeroCardProps {
  reachable: boolean;
  busy: boolean;
  scan: MaintenanceScanReply | null;
  scanError: string | null;
  retentionDays: number;
  selectedBytes: number;
  selectedScopesCount: number;
  runtimeBytes: number;
  historyBytes: number;
  protectedBytes: number;
  rtPct: number;
  hiPct: number;
  prPct: number;
  detailTab: MaintenanceDetailTab;
  setDetailTab: Dispatch<SetStateAction<MaintenanceDetailTab>>;
  handleCleanNow: () => void;
  maskText: (raw: string | undefined | null) => string;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function MaintenanceHeroCard({
  reachable,
  busy,
  scan,
  scanError,
  retentionDays,
  selectedBytes,
  selectedScopesCount,
  runtimeBytes,
  historyBytes,
  protectedBytes,
  rtPct,
  hiPct,
  prPct,
  detailTab,
  setDetailTab,
  handleCleanNow,
  maskText,
  t,
}: MaintenanceHeroCardProps) {
  const heroView = resolveMaintenanceHeroView({
    reachable,
    scan,
    scanError,
    selectedBytes,
    formatBytes,
    maskText,
    t,
  });
  const canClean = canRunMaintenanceClean({
    busy,
    reachable,
    scan,
    scanError,
    retentionDays,
    selectedBytes,
    selectedScopesCount,
  });

  return (
    <div className="gb-card" style={{ padding: 15, display: 'flex', flexDirection: 'column', gap: 11 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14 }}>
        <div>
          <div style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text-secondary)' }}>
            {t('maintenance.simple.hero_title')}
          </div>
          <div className="tabular" style={{ fontSize: 30, fontWeight: 700, lineHeight: 1.15, marginTop: 2 }}>
            {heroView.primaryText}
          </div>
          <div
            style={{
              fontSize: 11.5,
              color: heroView.subtitleTone === 'warning' ? 'var(--warning)' : 'var(--text-secondary)',
              marginTop: 3,
            }}
          >
            {heroView.subtitleText}
          </div>
        </div>
        <button
          type="button"
          className="gb-btn gb-btn-primary"
          style={{ height: 34, padding: '0 18px', fontSize: 13, fontWeight: 600 }}
          disabled={!canClean}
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
  );
}
