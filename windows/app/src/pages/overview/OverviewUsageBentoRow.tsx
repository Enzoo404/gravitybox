import { ChevronRight } from 'lucide-react';
import { BrandIcons } from '../../components/ModelIcon';
import { TrendChart } from '../../components/TrendChart';
import {
  formatCompactTokens,
  formatInteger,
  formatUsd,
  modelRowDisplayLabel,
  type FoldedModelUsage,
} from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import type { PageKey, TrendBarPoint } from '../../lib/types';

export interface OverviewUsageBentoRowProps {
  locale: ResolvedLocale;
  isDark: boolean;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  setActivePage: (page: PageKey) => void;
  todayTokens: number;
  totalTokens: number;
  todayCost: number;
  totalCost: number;
  todayReqs: number;
  totalReqs: number;
  hourlyPoints: TrendBarPoint[];
  peakPoint: TrendBarPoint | null;
  activeTrendPoint: TrendBarPoint | null;
  setHoveredPt: (pt: TrendBarPoint | null) => void;
  activeModels: FoldedModelUsage[];
  totalModelTokens: number;
}

export function OverviewUsageBentoRow({
  locale,
  isDark,
  t,
  setActivePage,
  todayTokens,
  totalTokens,
  todayCost,
  totalCost,
  todayReqs,
  totalReqs,
  hourlyPoints,
  peakPoint,
  activeTrendPoint,
  setHoveredPt,
  activeModels,
  totalModelTokens,
}: OverviewUsageBentoRowProps) {
  return (
    <>
      {/* 3 KPI Metric Cards */}
      <div className="gb-overview-kpi-grid">
        <div
          className="gb-card gb-card-interactive"
          style={{ padding: '14px 16px', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 6 }}
          onClick={() => setActivePage('usage')}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)', flex: 1, minWidth: 0 }} className="gb-ellipsis-text">
              {t('overview.metric.today_tokens')}
            </span>
            <ChevronRight size={13} style={{ color: 'var(--text-tertiary)', opacity: 0.65, flexShrink: 0 }} />
          </div>
          <div className="gb-display-num" style={{ fontSize: 26, fontWeight: 700, lineHeight: 1.15 }}>
            {formatCompactTokens(todayTokens, locale, true)}
          </div>
          <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
            {totalTokens > 0
              ? t('overview.metric.total_tokens', { tokens: formatCompactTokens(totalTokens, locale) })
              : t('overview.metric.total_tokens_placeholder')}
          </div>
        </div>

        <div
          className="gb-card gb-card-interactive"
          style={{ padding: '14px 16px', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 6 }}
          onClick={() => setActivePage('usage')}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)', flex: 1, minWidth: 0 }} className="gb-ellipsis-text">
              {t('overview.metric.today_cost')}
            </span>
            <ChevronRight size={13} style={{ color: 'var(--text-tertiary)', opacity: 0.65, flexShrink: 0 }} />
          </div>
          <div className="gb-display-num" style={{ fontSize: 26, fontWeight: 700, lineHeight: 1.15 }}>
            {formatUsd(todayCost)}
          </div>
          <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
            {totalCost > 0
              ? t('overview.metric.total_cost', { cost: formatUsd(totalCost) })
              : t('overview.metric.total_cost_placeholder')}
          </div>
        </div>

        <div
          className="gb-card gb-card-interactive"
          style={{ padding: '14px 16px', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 6 }}
          onClick={() => setActivePage('usage')}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)', flex: 1, minWidth: 0 }} className="gb-ellipsis-text">
              {t('overview.metric.today_requests')}
            </span>
            <ChevronRight size={13} style={{ color: 'var(--text-tertiary)', opacity: 0.65, flexShrink: 0 }} />
          </div>
          <div className="gb-display-num" style={{ fontSize: 26, fontWeight: 700, lineHeight: 1.15 }}>
            {formatInteger(todayReqs, locale)}
          </div>
          <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
            {totalReqs > 0
              ? t('overview.metric.total_requests', { count: formatInteger(totalReqs, locale) })
              : t('overview.metric.total_requests_placeholder')}
          </div>
        </div>
      </div>

      {/* 2-Column Bento Row: Hourly Trend + Active Models */}
      <div className="gb-overview-bento-grid">
        {/* Left: Today's Hourly Usage */}
        <div className="gb-card" style={{ padding: 15, display: 'flex', flexDirection: 'column', gap: 9 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t('overview.trend.title')}</span>
            <span className="tabular" style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text-secondary)' }}>
              {peakPoint
                ? t('overview.trend.peak_badge', {
                    label: peakPoint.label,
                    peak: formatCompactTokens(peakPoint.value, locale),
                  })
                : t('overview.trend.24h_badge')}
            </span>
          </div>

          <div className="gb-divider" />

          {peakPoint && peakPoint.value > 0 && (
            <div className="tabular" style={{ fontSize: 11.5, color: 'var(--text-secondary)', minHeight: 16 }}>
              {activeTrendPoint
                ? activeTrendPoint.isFuture
                  ? t('menu_panel.hover.future', { label: activeTrendPoint.tooltipLabel })
                  : t('menu_panel.hover.tokens', {
                      label: activeTrendPoint.tooltipLabel,
                      tokens: formatCompactTokens(activeTrendPoint.value, locale, true),
                    })
                : ''}
            </div>
          )}

          <TrendChart
            points={hourlyPoints}
            metric="tokens"
            locale={locale}
            height={118}
            onHover={setHoveredPt}
          />
        </div>

        {/* Right: Today's Active Models */}
        <div className="gb-card" style={{ padding: 15, display: 'flex', flexDirection: 'column', gap: 9 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t('overview.bento.active_models')}</span>
            <span className="tabular" style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text-secondary)' }}>
              {activeModels.length === 0
                ? t('overview.bento.no_calls_badge')
                : activeModels.length > 2
                ? t('overview.bento.top2_of_n', { count: activeModels.length })
                : t('overview.bento.n_models', { count: activeModels.length })}
            </span>
          </div>

          <div className="gb-divider" />

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              flex: 1,
              justifyContent: activeModels.length === 0 ? 'center' : 'flex-start',
            }}
          >
            {activeModels.length === 0 ? (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  textAlign: 'center',
                  gap: 4,
                  padding: '14px 12px',
                  minHeight: 112,
                }}
              >
                <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--text-secondary)' }}>
                  {t('overview.bento.empty_title')}
                </span>
                <span style={{ fontSize: 11, color: 'var(--text-secondary)', opacity: 0.85 }}>
                  {t('overview.bento.empty_sub')}
                </span>
              </div>
            ) : (
              activeModels.slice(0, 2).map((item, idx) => {
                const share = totalModelTokens > 0 ? item.totalTokens / totalModelTokens : 1;
                const sharePct = Math.round(share * 100);
                const costStr = item.estimatedUsd > 0 ? ` · ${formatUsd(item.estimatedUsd)}` : '';
                return (
                  <div key={item.model}>
                    {idx > 0 && <div className="gb-divider" />}
                    <div
                      className="gb-bento-row-hover"
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                        cursor: 'pointer',
                      }}
                      onClick={() => setActivePage('usage')}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <BrandIcons modelId={item.modelId} fallbackName={modelRowDisplayLabel(item, locale)} size={14} isDark={isDark} />
                          <span
                            style={{
                              fontSize: 12.5,
                              fontWeight: 600,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={item.modelId || item.model}
                          >
                            {modelRowDisplayLabel(item, locale)}
                          </span>
                        </div>
                        <span className="tabular" style={{ fontSize: 11.5, fontWeight: 600, flexShrink: 0 }}>
                          {t('overview.bento.tokens_trailing', {
                            tokens: formatCompactTokens(item.totalTokens, locale),
                          })}
                        </span>
                      </div>
                      <div style={{ height: 4.5, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                        <div
                          style={{
                            width: `${Math.max(4, Math.min(100, share * 100))}%`,
                            height: '100%',
                            borderRadius: 999,
                            background: 'linear-gradient(90deg, var(--bar-grad-top) 0%, var(--bar-grad-bottom) 100%)',
                          }}
                        />
                      </div>
                      <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        {activeModels.length === 1
                          ? t('overview.bento.model_sub_single', {
                              reqs: formatInteger(item.requestCount, locale),
                              cost: costStr,
                            })
                          : t('overview.bento.model_sub_multi', {
                              reqs: formatInteger(item.requestCount, locale),
                              share: sharePct > 0 ? t('overview.bento.share_pct', { pct: sharePct }) : '',
                              cost: costStr,
                            })}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </>
  );
}
