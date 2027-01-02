import type { Dispatch, SetStateAction } from 'react';
import {
  BarChart2,
  ChevronRight,
  FileText,
  Gauge,
  Tag,
} from 'lucide-react';
import { DonutChart, type DonutSlice } from '../../components/DonutChart';
import { BrandIcons } from '../../components/ModelIcon';
import { TrendChart, type TrendBarPoint } from '../../components/TrendChart';
import {
  formatCompactCount,
  formatCompactTokens,
  formatInteger,
  formatOutputTps,
  formatUsd,
  modelRowDisplayLabel,
  thinkingEffortDisplayLabel,
  type FoldedModelUsage,
} from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import type {
  UsagePeriodKey,
  UsagePeriodSummaryData,
  UsageSummaryReply,
} from '../../lib/types';

export interface UsageMetricsAndModelsProps {
  period: UsagePeriodKey;
  report: UsageSummaryReply | null | undefined;
  readError?: string | null;
  summary: UsagePeriodSummaryData;
  isUnavailable: boolean;
  isInitialLoading: boolean;
  isCustomInvalid: boolean;
  isAllUnpriced: boolean;
  isPartialCost: boolean;
  effectiveUnpricedCount: number;
  outdatedModelsCount: number;
  totalTokens: number;
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  cacheWritePart: string;
  estimatedUsd: number;
  cacheHitRate: number;
  requestCount: number;
  requestCountText: string;
  requestFullText: string;
  requestSuffix: string;
  requestsSubcardTooltip?: string;
  avgOutputTps: number | null;
  avgOutputTpsValue: string | null;
  speedSampleCount: number;
  speedSubcardTooltip?: string;
  chartMetric: 'tokens' | 'requests';
  setChartMetric: (m: 'tokens' | 'requests') => void;
  trendHeadingText: string;
  trendRangeSubtext: string;
  trendPoints: TrendBarPoint[];
  donutSlices: DonutSlice[];
  donutPercentages: number[];
  effectiveTotalUsd: number;
  modelRows: FoldedModelUsage[];
  hasThinkingEffortVariants: boolean;
  effortSplit: boolean;
  setEffortSplit: Dispatch<SetStateAction<boolean>>;
  showEffortSplit: boolean;
  reachable: boolean;
  setCustomPopoverOpen: Dispatch<SetStateAction<boolean>>;
  setPricingOpen: Dispatch<SetStateAction<boolean>>;
  setLogOpen: Dispatch<SetStateAction<boolean>>;
  setQuotaEstOpen: Dispatch<SetStateAction<boolean>>;
  locale: ResolvedLocale;
  isDark: boolean;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function UsageMetricsAndModels({
  period,
  report,
  readError,
  isUnavailable,
  isInitialLoading,
  isCustomInvalid,
  isAllUnpriced,
  isPartialCost,
  effectiveUnpricedCount,
  outdatedModelsCount,
  totalTokens,
  promptTokens,
  cachedTokens,
  outputTokens,
  cacheWritePart,
  estimatedUsd,
  cacheHitRate,
  requestCount,
  requestCountText,
  requestFullText,
  requestSuffix,
  requestsSubcardTooltip,
  avgOutputTpsValue,
  speedSampleCount,
  speedSubcardTooltip,
  chartMetric,
  setChartMetric,
  trendHeadingText,
  trendRangeSubtext,
  trendPoints,
  donutSlices,
  donutPercentages,
  effectiveTotalUsd,
  modelRows,
  hasThinkingEffortVariants,
  effortSplit,
  setEffortSplit,
  showEffortSplit,
  reachable,
  setCustomPopoverOpen,
  setPricingOpen,
  setLogOpen,
  setQuotaEstOpen,
  locale,
  isDark,
  t,
}: UsageMetricsAndModelsProps) {
  const hideNumericValues = isUnavailable || isInitialLoading;
  const isReadFailedNoData = !report && Boolean(readError);
  return (
    <>
      {/* Full-width Token Usage & Trend Card */}
      <div className="gb-card" style={{ padding: '11px 16px', display: 'flex', flexDirection: 'column', gap: 7 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ minWidth: 0 }}>
            <div className="gb-usage-token-title-row">
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', lineHeight: 1.2 }}>
                {t('usage.section.token_usage')}
              </span>
            </div>
            <div
              className="gb-display-num"
              style={{
                fontSize: 30,
                fontWeight: 700,
                lineHeight: 1.15,
                marginTop: 3,
                opacity: isInitialLoading ? 0.45 : 1,
              }}
            >
              {hideNumericValues ? '—' : formatCompactTokens(totalTokens, locale, true)}
            </div>
            <div className="tabular" style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 4 }}>
              {isInitialLoading
                ? t('usage_log.loading')
                : isUnavailable
                ? t('usage.unavailable.tokens')
                : report
                ? t('usage.tokens.summary', {
                    input: formatCompactTokens(promptTokens, locale, true),
                    cached: formatCompactTokens(cachedTokens, locale, true),
                    cacheWrite: cacheWritePart,
                    output: formatCompactTokens(outputTokens, locale, true),
                  })
                : t('usage.tokens.placeholder')}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 5, flexShrink: 0, maxWidth: '58%' }}>
            <button
              type="button"
              data-testid="win-usage-quota-est-btn"
              className="gb-disclosure-pill gb-usage-inline-pill gb-focusable"
              title={t('usage.quota_est.entry_tooltip')}
              disabled={!reachable}
              onClick={() => {
                if (!reachable) return;
                setQuotaEstOpen(true);
              }}
            >
              <Gauge size={11.5} className="gb-disclosure-pill-icon gb-usage-inline-pill-icon" aria-hidden="true" />
              <span>{t('usage.quota_est.entry_btn')}</span>
              <ChevronRight size={11} className="gb-disclosure-pill-chevron gb-usage-inline-pill-chevron" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="gb-divider" />

        {/* C08: Independent Trend Subheader + Metric Toggle so switching to Requests never clashes with Token Usage heading */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
            {period === 'custom' ? (
              <button
                type="button"
                data-testid="win-usage-trend-heading"
                className="gb-focusable"
                onClick={() => setCustomPopoverOpen(true)}
                style={{
                  border: 'none',
                  borderRadius: 4,
                  background: 'transparent',
                  padding: 0,
                  color: 'var(--text)',
                  fontSize: 12.5,
                  fontWeight: 600,
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                {trendHeadingText}
              </button>
            ) : (
              <span
                data-testid="win-usage-trend-heading"
                style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)' }}
              >
                {trendHeadingText}
              </span>
            )}
            {trendRangeSubtext && (
              <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                {trendRangeSubtext}
              </span>
            )}
          </div>
          <div className="gb-segmented" role="group" aria-label={trendHeadingText}>
            <button
              type="button"
              aria-pressed={chartMetric === 'tokens'}
              className={`gb-segmented-btn ${chartMetric === 'tokens' ? 'active' : ''}`}
              style={{ height: 22, padding: '0 8px', fontSize: 11 }}
              onClick={() => setChartMetric('tokens')}
            >
              {t('menu_panel.dim.tokens')}
            </button>
            <button
              type="button"
              aria-pressed={chartMetric === 'requests'}
              className={`gb-segmented-btn ${chartMetric === 'requests' ? 'active' : ''}`}
              style={{ height: 22, padding: '0 8px', fontSize: 11 }}
              onClick={() => setChartMetric('requests')}
            >
              {t('menu_panel.dim.requests')}
            </button>
          </div>
        </div>

        {isInitialLoading ? (
          <div
            data-testid="win-usage-trend-loading"
            style={{
              width: '100%',
              height: 156,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--text-secondary)',
              fontSize: 12,
            }}
          >
            {t('usage_log.loading')}
          </div>
        ) : (
          <TrendChart
            points={trendPoints}
            metric={chartMetric}
            locale={locale}
            height={82}
            ariaTitle={trendHeadingText}
            emptyTextOverride={
              isReadFailedNoData
                ? t('component.chart.read_failed')
                : !isUnavailable && trendPoints.length === 0 && totalTokens > 0
                  ? t('component.chart.trend_unavailable')
                  : undefined
            }
          />
        )}
      </div>

      {/* Middle 2-Column Row: API Cost Donut + Requests & Cache */}
      <div className="gb-usage-mid-grid">
        {/* Left: API Cost Estimation */}
        <div className="gb-card" style={{ padding: '11px 15px', display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t('usage.section.cost')}</span>
              {!isUnavailable && isPartialCost && (
                <span className="gb-pill gb-pill-warning" style={{ height: 18, fontSize: 10 }}>
                  {t('usage.cost.partial_badge')}
                </span>
              )}
              <button
                type="button"
                data-testid="win-usage-pricing-btn"
                className="gb-disclosure-pill gb-usage-inline-pill gb-focusable"
                disabled={!reachable}
                onClick={() => {
                  if (!reachable) return;
                  setPricingOpen(true);
                }}
              >
                <Tag size={11.5} className="gb-disclosure-pill-icon gb-usage-inline-pill-icon" aria-hidden="true" />
                <span>{t('pricing_sheet.title')}</span>
                <ChevronRight size={11} className="gb-disclosure-pill-chevron gb-usage-inline-pill-chevron" aria-hidden="true" />
              </button>
            </div>
            <span className="gb-display-num" style={{ fontSize: 23, fontWeight: 700, opacity: isInitialLoading ? 0.45 : 1 }}>
              {hideNumericValues
                ? '—'
                : isAllUnpriced
                ? t('menu_panel.usage.unpriced')
                : formatUsd(estimatedUsd)}
            </span>
          </div>

          <div className="gb-divider" />

          {donutSlices.length > 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, flex: 1, minWidth: 0 }}>
              <DonutChart
                slices={donutSlices}
                totalUsd={effectiveTotalUsd}
                centerCaption={t('component.donut.equivalent_bill')}
                size={98}
              />
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 7 }}>
                {donutSlices.map((s, sliceIdx) => {
                  const pct = donutPercentages[sliceIdx] ?? 0;
                  const pctStr = s.usd > 0 && pct === 0 ? '<1%' : `${pct}%`;
                  return (
                    <div key={s.label} style={{ display: 'flex', alignItems: 'flex-start', gap: 7, minWidth: 0 }}>
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: s.color,
                          marginTop: 4,
                          flexShrink: 0,
                        }}
                      />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={s.label}
                        >
                          {s.label}
                        </div>
                        <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
                          {t('usage.donut.value_share', { usd: formatUsd(s.usd), pct: pctStr })}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', padding: '24px 0', textAlign: 'center' }}>
              {isInitialLoading
                ? t('usage_log.loading')
                : isUnavailable
                ? t('usage.unavailable.cost')
                : modelRows.length === 0
                ? t('usage.donut.empty_calls')
                : isAllUnpriced
                ? t('usage.donut.no_pricing')
                : t('usage.donut.zero_cost')}
            </div>
          )}

          {!isUnavailable && (effectiveUnpricedCount > 0 || outdatedModelsCount > 0) && (
            <div style={{ fontSize: 11, color: 'var(--warning)' }}>
              {[
                effectiveUnpricedCount > 0
                  ? t('usage.cost.unpriced_models_note', { count: effectiveUnpricedCount })
                  : '',
                outdatedModelsCount > 0
                  ? t('usage.cost.outdated_models', { count: outdatedModelsCount })
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          )}
        </div>

        {/* Right: Requests & Efficiency */}
        <div className="gb-card" style={{ padding: '11px 15px', display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t('usage.section.requests_cache')}</span>
            <button
              type="button"
              data-testid="win-usage-request-details-btn"
              className="gb-disclosure-pill gb-usage-inline-pill gb-focusable"
              disabled={isCustomInvalid || !reachable}
              onClick={() => {
                if (isCustomInvalid) return;
                setLogOpen(true);
              }}
            >
              <FileText size={11.5} className="gb-disclosure-pill-icon gb-usage-inline-pill-icon" aria-hidden="true" />
              <span>{t('usage.request_details_btn')}</span>
              <ChevronRight size={11} className="gb-disclosure-pill-chevron gb-usage-inline-pill-chevron" aria-hidden="true" />
            </button>
          </div>

          <div className="gb-divider" />

          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-start', gap: 9 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>{t('usage.section.cache_hit_rate')}</div>
                  <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {isInitialLoading
                      ? t('usage_log.loading')
                      : isUnavailable
                      ? t('usage.unavailable.cache')
                      : t('usage.cache.read_detail', {
                          count: formatCompactTokens(cachedTokens, locale, true),
                        })}
                  </div>
                </div>
                <div className="gb-display-num" style={{ fontSize: 22, fontWeight: 700, opacity: isInitialLoading ? 0.45 : 1 }}>
                  {hideNumericValues ? '—' : `${cacheHitRate.toFixed(1)}%`}
                </div>
              </div>

              <div style={{ height: 7, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                {!hideNumericValues && (
                  <div
                    className="gb-quota-fill"
                    style={{
                      width: `${Math.max(0, Math.min(100, cacheHitRate))}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: 'linear-gradient(90deg, var(--bar-grad-top) 0%, var(--bar-grad-bottom) 100%)',
                      boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.24)',
                      transition: 'width 260ms var(--ease-hover)',
                    }}
                  />
                )}
              </div>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                borderTop: '1px solid var(--divider)',
                paddingTop: 11,
              }}
            >
              <div
                title={requestsSubcardTooltip}
                style={{ padding: '4px 12px 2px 0', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}
              >
                <div style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {t('usage.section.total_requests')}
                </div>
                <div className="tabular" style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', opacity: isInitialLoading ? 0.45 : 1 }}>
                  {hideNumericValues ? (
                    '—'
                  ) : (
                    <>
                      <span>{requestSuffix ? requestCountText : requestFullText}</span>
                      {requestSuffix && (
                        <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text-secondary)' }}>
                          {requestSuffix}
                        </span>
                      )}
                    </>
                  )}
                </div>
                <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {isInitialLoading
                    ? t('usage_log.loading')
                    : isUnavailable
                    ? t('usage.unavailable.requests')
                    : requestCount > 0
                    ? t('usage.requests.avg_per_call', {
                        count: formatCompactTokens(Math.round(totalTokens / requestCount), locale, true),
                      })
                    : t('usage.requests.none')}
                </div>
              </div>

              <div
                title={speedSubcardTooltip}
                style={{
                  borderLeft: '1px solid var(--divider)',
                  padding: '4px 0 2px 14px',
                  minWidth: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {t('usage.section.output_speed')}
                </div>
                <div className="tabular" style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {isUnavailable || !avgOutputTpsValue ? (
                    '—'
                  ) : (
                    <>
                      <span>{avgOutputTpsValue}</span>
                      <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text-secondary)' }}> tok/s</span>
                    </>
                  )}
                </div>
                <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {!isUnavailable && avgOutputTpsValue
                    ? speedSampleCount > 0
                      ? t('usage.speed.weighted_desc', { count: formatCompactCount(speedSampleCount, locale, 10_000) })
                      : ''
                    : t('usage.speed.no_samples')}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Model Breakdown List */}
      <div
        className="gb-card"
        data-testid="win-usage-model-breakdown-card"
        style={{ padding: '11px 16px', display: 'flex', flexDirection: 'column', gap: 8 }}
      >
        <div
          data-testid="win-usage-breakdown-header"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}
        >
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t('usage.section.model_breakdown')}</span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
            <span className="tabular" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              {modelRows.length > 0
                ? showEffortSplit
                  ? modelRows.length === 1
                    ? t('usage.models.entry_single')
                    : t('usage.models.entries_count', { count: modelRows.length })
                  : t('usage.models.count', { count: modelRows.length })
                : ''}
            </span>
            {hasThinkingEffortVariants && (
              <div
                className="gb-segmented"
                data-testid="win-usage-effort-segment"
                role="group"
                aria-label={t('usage.model_view.a11y')}
              >
                <button
                  type="button"
                  aria-pressed={!effortSplit}
                  className={`gb-segmented-btn ${!effortSplit ? 'active' : ''}`}
                  style={{ height: 21, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() => setEffortSplit(false)}
                >
                  {t('usage.model_view.folded')}
                </button>
                <button
                  type="button"
                  aria-pressed={effortSplit}
                  className={`gb-segmented-btn ${effortSplit ? 'active' : ''}`}
                  style={{ height: 21, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() => setEffortSplit(true)}
                >
                  {t('usage.model_view.by_effort')}
                </button>
              </div>
            )}
          </div>
        </div>

        {modelRows.length === 0 ? (
          <div
            style={{
              padding: '28px 0',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 8,
              color: 'var(--text-secondary)',
            }}
          >
            <BarChart2 size={22} />
            <span style={{ fontSize: 13 }}>
              {isInitialLoading
                ? t('usage_log.loading')
                : isReadFailedNoData
                ? t('component.chart.read_failed')
                : t('usage.models.empty')}
            </span>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            {modelRows.map((item, idx) => {
              const name = modelRowDisplayLabel(item, locale);
              const effortLabel = showEffortSplit ? thinkingEffortDisplayLabel(item.thinkingEffort) : null;
              const speedLabel = formatOutputTps(item.avgOutputTps ?? item.medianOutputTps);
              const sharePct =
                totalTokens > 0 ? Math.min(100, Math.max(0, Math.round((item.totalTokens / totalTokens) * 100))) : 0;
              const shareText = item.totalTokens > 0 && sharePct === 0 ? '<1%' : `${sharePct}%`;
              const costLabel =
                item.priced || item.partiallyPriced
                  ? `${item.partiallyPriced ? t('usage.models.partial_prefix') : ''}${formatUsd(item.estimatedUsd)}`
                  : item.totalTokens > 0
                  ? t('menu_panel.usage.unpriced')
                  : '$0.00';

              return (
                <div key={`${item.model}::${item.thinkingEffort ?? ''}::${idx}`}>
                  {idx > 0 && <div className="gb-divider" style={{ marginBottom: 7 }} />}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                      <div
                        style={{
                          width: 22,
                          height: 22,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                        }}
                      >
                        <BrandIcons modelId={item.modelId} fallbackName={name} size={14} isDark={isDark} />
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span
                            style={{
                              fontSize: 13.5,
                              fontWeight: 600,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={item.modelId || item.model}
                          >
                            {name}
                          </span>
                          {effortLabel && (
                            <span
                              className="gb-pill gb-pill-blue"
                              style={{ height: 17, fontSize: 10, padding: '0 6px', flexShrink: 0 }}
                            >
                              {effortLabel}
                            </span>
                          )}
                        </div>
                        <div
                          className="tabular"
                          style={{
                            fontSize: 11.5,
                            color: 'var(--text-secondary)',
                            marginTop: 2,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                          }}
                        >
                          <span style={{ color: 'var(--text)', fontWeight: 600 }}>
                            {t('usage.model_row.tokens', {
                              tokens: formatCompactTokens(item.totalTokens, locale, true),
                            })}
                          </span>
                          <span style={{ color: 'var(--text-tertiary)' }}>·</span>
                          <span>
                            {t('usage.model_row.requests', { count: formatInteger(item.requestCount, locale) })}
                          </span>
                          {speedLabel && (
                            <>
                              <span style={{ color: 'var(--text-tertiary)' }}>·</span>
                              <span>{speedLabel}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div style={{ textAlign: 'right', flexShrink: 0 }}>
                      <div className="tabular" style={{ fontSize: 14, fontWeight: 700 }}>
                        {costLabel}
                      </div>
                      <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                        {t('usage.model_row.share', { share: shareText })}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

    </>
  );
}
