import type { Dispatch, SetStateAction } from 'react';
import { Server } from 'lucide-react';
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
  return (
          <div className="gb-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            {/* Period Selector — Frameless Liquid Glass Filter Chips */}
            <div className="gb-tray-period-chips">
              {PERIODS.map((p, idx) => (
                <button
                  key={p}
                  type="button"
                  className={`gb-tray-period-chip gb-focusable ${periodIdx === idx ? 'active' : ''}`}
                  onClick={() => selectPeriod(idx)}
                >
                  {t(`menu_panel.period.${p}`)}
                </button>
              ))}
            </div>

            {/* Optional SSH Environment Filter (VC-P1-27: +N compact dropdown for >2 SSH hosts) */}
            {normalizedSshHosts.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                <Server size={11} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
                <div className="gb-segmented" role="tablist" aria-label={t('menu_panel.env.a11y')} style={{ minWidth: 0, overflow: 'hidden' }}>
                  <button
                    type="button"
                    className={`gb-segmented-btn ${environmentId === 'all' ? 'active' : ''}`}
                    style={{ height: 21, padding: '0 7px', fontSize: 10.5 }}
                    onClick={() => selectEnvironment('all')}
                  >
                    {t('menu_panel.env.all')}
                  </button>
                  <button
                    type="button"
                    className={`gb-segmented-btn ${environmentId === 'local' ? 'active' : ''}`}
                    style={{ height: 21, padding: '0 7px', fontSize: 10.5 }}
                    onClick={() => selectEnvironment('local')}
                  >
                    {t('menu_panel.ssh.scope_local')}
                  </button>
                  {normalizedSshHosts.slice(0, 2).map((host) => (
                    <button
                      key={host.id}
                      type="button"
                      title={host.hostLabel}
                      className={`gb-segmented-btn ${environmentId === host.id ? 'active' : ''}`}
                      style={{
                        height: 21,
                        padding: '0 7px',
                        fontSize: 10.5,
                        maxWidth: 94,
                        minWidth: 0,
                      }}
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

            {/* 4 Metric Tiles (2x2) — Text-first Apple Widget typography matching Overview KPIs */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 7 }}>
              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.tokens')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageUnavailable ? '—' : formatCompactTokens(totalTokens, locale, true)}
                </div>
              </div>

              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.requests')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageUnavailable ? '—' : formatInteger(reqCount, locale)}
                </div>
              </div>

              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.cost')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageUnavailable ? '—' : isAllUnpriced ? t('menu_panel.usage.unpriced') : formatUsd(estUsd)}
                </div>
              </div>

              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.cache')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageUnavailable ? '—' : `${cacheHit.toFixed(1)}%`}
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
                    {period === 'today'
                      ? t('menu_panel.trend.today')
                      : period === 'all'
                      ? t('menu_panel.trend.all')
                      : t('menu_panel.trend.period', { period: t(`menu_panel.period.${period}`) })}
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
                <div style={{ display: 'flex', gap: 2 }}>
                  <button
                    type="button"
                    className="gb-segmented-btn"
                    style={{
                      height: 22,
                      padding: '0 9px',
                      fontSize: 11,
                      borderRadius: 6,
                      background: metric === 'tokens' ? 'var(--blue-soft)' : 'transparent',
                      color: metric === 'tokens' ? 'var(--blue-text)' : 'var(--text-secondary)',
                      fontWeight: metric === 'tokens' ? 600 : 500,
                    }}
                    onClick={() => selectMetric('tokens')}
                  >
                    {t('menu_panel.dim.tokens')}
                  </button>
                  <button
                    type="button"
                    className="gb-segmented-btn"
                    style={{
                      height: 22,
                      padding: '0 9px',
                      fontSize: 11,
                      borderRadius: 6,
                      background: metric === 'requests' ? 'var(--blue-soft)' : 'transparent',
                      color: metric === 'requests' ? 'var(--blue-text)' : 'var(--text-secondary)',
                      fontWeight: metric === 'requests' ? 600 : 500,
                    }}
                    onClick={() => selectMetric('requests')}
                  >
                    {t('menu_panel.dim.requests')}
                  </button>
                </div>
              </div>

              <TrendChart
                points={trendPoints}
                metric={metric}
                locale={locale}
                height={84}
                onHover={setHoveredPt}
              />
            </div>

            {/* Model Usage List Card */}
            <div className="gb-tray-card" style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>{t('menu_panel.models_header')}</span>
                <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  {modelRows.length > 0
                    ? t('menu_panel.models_count', { count: modelRows.length })
                    : t('menu_panel.models_none')}
                </span>
              </div>

              <div className="gb-divider" />

              {modelRows.length === 0 ? (
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', padding: '6px 0' }}>
                  {t('menu_panel.models_empty')}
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
