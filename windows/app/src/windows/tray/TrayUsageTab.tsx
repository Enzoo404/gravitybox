import type { Dispatch, SetStateAction } from 'react';
import { AlertTriangle, Server } from 'lucide-react';
import { BrandIcons } from '../../components/ModelIcon';
import { TrendChart, type TrendBarPoint } from '../../components/TrendChart';
import {
  formatCompactTokens,
  formatInteger,
  formatShortTime,
  formatUsd,
  modelRowDisplayLabel,
  type FoldedModelUsage,
} from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import type { NormalizedSshEnv } from '../../lib/ssh';
import type { FixedUsagePeriodKey } from '../../lib/types';
import { PERIODS } from './tray-helpers';

export interface TrayUsageTabProps {
  period: FixedUsagePeriodKey;
  periodIdx: number;
  selectPeriod: (idx: number) => void;
  environmentId: string;
  selectEnvironment: (id: string) => void;
  normalizedSshHosts: NormalizedSshEnv[];
  usageUnavailable: boolean;
  usageHideMetrics: boolean;
  usageInitialLoading: boolean;
  usageReadError?: string;
  hasUsageReport: boolean;
  isRefreshing: boolean;
  reachable: boolean;
  reconnecting?: boolean;
  onReconnect?: () => void;
  onRetry: () => void;
  maskText: (raw: string | undefined | null) => string;
  totalTokens: number;
  reqCount: number;
  estUsd: number;
  isAllUnpriced: boolean;
  cacheHit: number;
  metric: 'tokens' | 'requests';
  selectMetric: (m: 'tokens' | 'requests') => void;
  trendPoints: TrendBarPoint[];
  hoveredPt: TrendBarPoint | null;
  setHoveredPt: (pt: TrendBarPoint | null) => void;
  modelRows: FoldedModelUsage[];
  visibleModels: FoldedModelUsage[];
  maxModelTokens: number;
  showAllModels: boolean;
  setShowAllModels: Dispatch<SetStateAction<boolean>>;
  lastScannedAt: number;
  locale: ResolvedLocale;
  isDark: boolean;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function TrayUsageTab({
  period,
  periodIdx,
  selectPeriod,
  environmentId,
  selectEnvironment,
  normalizedSshHosts,
  usageUnavailable,
  usageHideMetrics,
  usageInitialLoading,
  usageReadError,
  hasUsageReport,
  isRefreshing,
  reachable,
  reconnecting,
  onReconnect,
  onRetry,
  maskText,
  totalTokens,
  reqCount,
  estUsd,
  isAllUnpriced,
  cacheHit,
  metric,
  selectMetric,
  trendPoints,
  hoveredPt,
  setHoveredPt,
  modelRows,
  visibleModels,
  maxModelTokens,
  showAllModels,
  setShowAllModels,
  lastScannedAt,
  locale,
  isDark,
  t,
}: TrayUsageTabProps) {
  const trendTitle =
    period === 'today'
      ? t('menu_panel.trend.today')
      : period === 'all'
      ? t('menu_panel.trend.all')
      : t('menu_panel.trend.period', { period: t(`menu_panel.period.${period}`) });
  const trendChartAriaTitle = `${trendTitle} · ${t(
    metric === 'requests' ? 'menu_panel.dim.requests' : 'menu_panel.dim.tokens',
  )}`;
  const trendEmptyOverride =
    !hasUsageReport && usageReadError ? t('component.chart.read_failed') : undefined;
  return (
          <div className="gb-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            {/* Period Selector — Frameless Liquid Glass Filter Chips */}
            <div className="gb-tray-period-chips" role="group" aria-label={t('usage.period_a11y')}>
              {PERIODS.map((p, idx) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={periodIdx === idx}
                  className={`gb-tray-period-chip gb-focusable ${periodIdx === idx ? 'active' : ''}`}
                  onClick={() => selectPeriod(idx)}
                >
                  {t(`menu_panel.period.${p}`)}
                </button>
              ))}
            </div>

            {/* Optional SSH Environment Filter (C06 + C16: consistent aria-pressed & secondary highlight tier) */}
            {normalizedSshHosts.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                <Server size={11} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
                <div className="gb-tray-env-chips" role="group" aria-label={t('menu_panel.env.a11y')} style={{ minWidth: 0, overflow: 'hidden' }}>
                  <button
                    type="button"
                    aria-pressed={environmentId === 'all'}
                    className={`gb-tray-env-chip gb-focusable ${environmentId === 'all' ? 'active' : ''}`}
                    onClick={() => selectEnvironment('all')}
                  >
                    {t('menu_panel.env.all')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={environmentId === 'local'}
                    className={`gb-tray-env-chip gb-focusable ${environmentId === 'local' ? 'active' : ''}`}
                    onClick={() => selectEnvironment('local')}
                  >
                    {t('menu_panel.ssh.scope_local')}
                  </button>
                  {normalizedSshHosts.slice(0, 2).map((host) => (
                    <button
                      key={host.id}
                      type="button"
                      aria-pressed={environmentId === host.id}
                      title={host.hostLabel}
                      className={`gb-tray-env-chip gb-focusable ${environmentId === host.id ? 'active' : ''}`}
                      style={{ maxWidth: 94, minWidth: 0 }}
                      onClick={() => selectEnvironment(host.id)}
                    >
                      <span className="gb-ellipsis-text">{host.hostLabel}</span>
                    </button>
                  ))}
                </div>
                {normalizedSshHosts.length > 2 && (
                  <select
                    className="gb-select"
                    style={{ height: 21, fontSize: 10.5, padding: '0 5px', maxWidth: 82 }}
                    aria-label={t('usage.env.more_hosts_a11y', { count: normalizedSshHosts.length - 2 })}
                    value={normalizedSshHosts.slice(2).some((h) => h.id === environmentId) ? environmentId : ''}
                    onChange={(e) => {
                      if (e.target.value) selectEnvironment(e.target.value);
                    }}
                  >
                    <option value="">+{normalizedSshHosts.length - 2}</option>
                    {normalizedSshHosts.slice(2).map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.hostLabel}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}

            {!reachable && (
              <div
                data-testid="win-tray-usage-offline-banner"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '7px 10px',
                  borderRadius: 9,
                  fontSize: 11,
                  fontWeight: 500,
                  color: 'var(--warning)',
                  background: 'color-mix(in srgb, var(--warning) 10%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--warning) 28%, transparent)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                  <span style={{ lineHeight: 1.35 }}>
                    {hasUsageReport
                      ? `${t('menu_panel.usage.service_offline')} · ${t('usage.status.cached_record')}`
                      : t('menu_panel.usage.service_offline')}
                  </span>
                </div>
                {onReconnect && (
                  <button
                    type="button"
                    className="gb-btn gb-btn-sm"
                    data-testid="win-tray-usage-reconnect-btn"
                    style={{ flexShrink: 0 }}
                    disabled={Boolean(reconnecting)}
                    onClick={onReconnect}
                  >
                    {t('common.reconnect')}
                  </button>
                )}
              </div>
            )}

            {usageReadError && (
              <div
                data-testid="win-tray-usage-error-banner"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '7px 10px',
                  borderRadius: 9,
                  fontSize: 11,
                  fontWeight: 500,
                  color: 'var(--warning)',
                  background: 'color-mix(in srgb, var(--warning) 10%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--warning) 28%, transparent)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                  <span style={{ lineHeight: 1.35 }}>
                    {!hasUsageReport
                      ? t('menu_panel.usage.read_failed', { error: maskText(usageReadError) })
                      : lastScannedAt > 0
                      ? t('usage.error.read_keep_cached_time', {
                          period: t(`menu_panel.period.${period}`),
                          time: formatShortTime(lastScannedAt),
                          error: maskText(usageReadError),
                        })
                      : t('usage.error.read_keep_cached', {
                          period: t(`menu_panel.period.${period}`),
                          error: maskText(usageReadError),
                        })}
                  </span>
                </div>
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  data-testid="win-tray-usage-retry-btn"
                  style={{ flexShrink: 0 }}
                  disabled={!reachable || isRefreshing}
                  onClick={onRetry}
                >
                  {t('usage.error.retry')}
                </button>
              </div>
            )}

            {/* 4 Metric Tiles (2x2) — Text-first Apple Widget typography matching Overview KPIs */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 7 }}>
              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.tokens')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageHideMetrics ? '—' : formatCompactTokens(totalTokens, locale, true)}
                </div>
              </div>

              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.requests')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageHideMetrics ? '—' : formatInteger(reqCount, locale)}
                </div>
              </div>

              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.cost')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageHideMetrics ? '—' : isAllUnpriced ? t('menu_panel.usage.unpriced') : formatUsd(estUsd)}
                </div>
              </div>

              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.cache')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageHideMetrics ? '—' : `${cacheHit.toFixed(1)}%`}
                </div>
              </div>
            </div>

            {usageUnavailable && (
              <div style={{ fontSize: 11, color: 'var(--warning)', padding: '0 2px' }}>
                {t('menu_panel.usage.db_unavailable')}
              </div>
            )}

            {/* Trend Card */}
            <div className="gb-tray-card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                    {trendTitle}
                  </div>
                  {hoveredPt && (
                    <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
                      {hoveredPt.isFuture
                        ? t('menu_panel.hover.future', { label: hoveredPt.tooltipLabel })
                        : metric === 'tokens'
                        ? t('menu_panel.hover.tokens', {
                            label: hoveredPt.tooltipLabel,
                            tokens: formatCompactTokens(hoveredPt.value, locale, true),
                          })
                        : t('menu_panel.hover.requests', {
                            label: hoveredPt.tooltipLabel,
                            count: formatInteger(hoveredPt.value, locale),
                          })}
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 2 }} role="group" aria-label={trendTitle}>
                  <button
                    type="button"
                    aria-pressed={metric === 'tokens'}
                    className={`gb-tray-metric-chip gb-focusable ${metric === 'tokens' ? 'active' : ''}`}
                    onClick={() => selectMetric('tokens')}
                  >
                    {t('menu_panel.dim.tokens')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={metric === 'requests'}
                    className={`gb-tray-metric-chip gb-focusable ${metric === 'requests' ? 'active' : ''}`}
                    onClick={() => selectMetric('requests')}
                  >
                    {t('menu_panel.dim.requests')}
                  </button>
                </div>
              </div>

              {usageInitialLoading ? (
                <div style={{ height: 102, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  {t('usage_log.loading')}
                </div>
              ) : (
                <TrendChart
                  points={trendPoints}
                  metric={metric}
                  locale={locale}
                  height={84}
                  ariaTitle={trendChartAriaTitle}
                  emptyTextOverride={trendEmptyOverride}
                  onHover={setHoveredPt}
                />
              )}
            </div>

            {/* Model Usage List Card */}
            <div className="gb-tray-card" style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>{t('menu_panel.models_header')}</span>
                <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  {usageHideMetrics
                    ? '—'
                    : modelRows.length > 0
                    ? t('menu_panel.models_count', { count: modelRows.length })
                    : t('menu_panel.models_none')}
                </span>
              </div>

              <div className="gb-divider" />

              {modelRows.length === 0 ? (
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', padding: '6px 0' }}>
                  {usageInitialLoading
                    ? t('usage_log.loading')
                    : !reachable && !hasUsageReport
                    ? t('menu_panel.usage.service_offline')
                    : usageReadError && !hasUsageReport
                    ? t('menu_panel.usage.read_failed', { error: maskText(usageReadError) })
                    : usageUnavailable
                    ? t('menu_panel.usage.db_unavailable')
                    : t('menu_panel.models_empty')}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {visibleModels.map((item) => {
                    const ratio = maxModelTokens > 0 ? Math.max(4, (item.totalTokens / maxModelTokens) * 100) : 0;
                    const name = modelRowDisplayLabel(item, locale);
                    return (
                      <div key={item.model} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <BrandIcons modelId={item.modelId} fallbackName={name} size={14} isDark={isDark} />
                            <span
                              style={{
                                fontSize: 12,
                                fontWeight: 600,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                              title={item.modelId || item.model}
                            >
                              {name}
                            </span>
                          </div>
                          <span className="tabular" style={{ fontSize: 12, fontWeight: 600, flexShrink: 0 }}>
                            {formatCompactTokens(item.totalTokens, locale)}
                          </span>
                        </div>
                        <div style={{ height: 4.5, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                          <div
                            style={{
                              width: `${ratio}%`,
                              height: '100%',
                              borderRadius: 999,
                              background: 'var(--blue-bright)',
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}

                  {modelRows.length > 3 && (
                    <button
                      type="button"
                      className="gb-btn gb-btn-sm"
                      style={{ alignSelf: 'flex-start', marginTop: 2 }}
                      onClick={() => setShowAllModels((v) => !v)}
                    >
                      {showAllModels
                        ? t('menu_panel.collapse_other_models')
                        : t('menu_panel.expand_n_models', { count: modelRows.length - 3 })}
                    </button>
                  )}
                </div>
              )}
            </div>

            {lastScannedAt > 0 && (
              <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)', textAlign: 'right' }}>
                {t('common.updated_at', { time: formatShortTime(lastScannedAt) })}
              </div>
            )}
          </div>
  );
}
