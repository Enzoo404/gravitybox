import type {
  ComputeCostBreakdown,
  InsightCardPayload,
  QuotaValueSeriesSummary,
} from '../../lib/types';
import {
  CHART_PALETTE,
  arr,
  fmtUsd,
  num,
  optNum,
  str,
  type LegendItem,
  type SubTabSpec,
  type TranslateFn,
} from './chart-helpers';

export function computeSubTabs(
  card: InsightCardPayload | null,
  t: TranslateFn,
): SubTabSpec[] {
    if (!card) return [];
    const detail = card.data ?? {};
    if (card.id === 'quota_value') {
      const series = arr(detail.series);
      if (series.length > 1) {
        const distinctTiers = new Set(series.map((s) => str(s.subscription_tier).trim().toUpperCase()).filter(Boolean));
        const showTier = distinctTiers.size > 1;
        return series.map((s, idx) => {
          const tier = str(s.subscription_tier).trim();
          const pool = str(s.pool_display_name, 'Pool');
          const rawWin = str(s.window_kind).trim();
          const win = rawWin.toLowerCase() === 'weekly' ? t('common.period.weekly_short') : rawWin;
          const base = win ? `${pool} · ${win}` : pool;
          const label = showTier && tier ? `${base} ${tier}` : base;
          const id = str(s.series_id) || `${str(s.pool_key, 'pool')}-${rawWin}-${tier || 'std'}-${idx}`;
          return { id, label };
        });
      }
      return [];
    }
    if (card.id === 'compute_value') {
      const cb = detail.cost_breakdown as ComputeCostBreakdown | undefined;
      const tabs: SubTabSpec[] = [
        { id: 'bill_compare', label: t('insights.ui.sub.bill_compare') },
        { id: 'save_rate', label: t('insights.ui.sub.save_rate') },
      ];
      if (cb?.has_breakdown) {
        tabs.push({ id: 'cost_breakdown', label: t('insights.ui.sub.cost_breakdown') });
      }
      return tabs;
    }
    if (card.id === 'model_mix') {
      const tabs: SubTabSpec[] = [
        { id: 'evolution', label: t('insights.ui.sub.evolution') },
        { id: 'model_share', label: t('insights.ui.sub.model_share') },
      ];
      if (arr(detail.handoff_pairs).length > 0) {
        tabs.push({ id: 'model_handoff', label: t('insights.ui.sub.model_handoff') });
      }
      return tabs;
    }
    if (card.id === 'cache_hit') {
      const tabs: SubTabSpec[] = [
        { id: 'stability_trend', label: t('insights.ui.sub.stability_trend') },
        { id: 'model_compare', label: t('insights.ui.sub.model_compare') },
      ];
      if (arr(detail.prompt_size_buckets).length > 0) {
        tabs.push({ id: 'prompt_size', label: t('insights.ui.sub.prompt_size') });
      }
      return tabs;
    }
    if (card.id === 'coding_rhythm') {
      const tabs: SubTabSpec[] = [
        { id: 'heatmap', label: t('insights.ui.sub.heatmap') },
        { id: 'hourly', label: t('insights.ui.sub.hourly') },
      ];
      if (arr(detail.daily).length > 0) {
        tabs.push({ id: 'activity_calendar', label: t('insights.ui.sub.activity_calendar') });
      }
      return tabs;
    }
    if (card.id === 'session_depth') {
      const tabs: Array<{ id: string; label: string }> = [
        { id: 'depth_distribution', label: t('insights.ui.sub.depth_distribution') },
      ];
      if (arr(detail.by_model).length > 0) {
        tabs.push({ id: 'depth_by_model', label: t('insights.ui.sub.depth_by_model') });
      }
      if (arr(detail.top_tasks).length > 0) {
        tabs.push({ id: 'longest_tasks', label: t('insights.ui.sub.longest_tasks') });
      }
      return tabs.length >= 2 ? tabs : [];
    }
    if (card.id === 'token_velocity') {
      return [
        { id: 'model_speed', label: t('insights.ui.sub.model_speed') },
        { id: 'speed_trend', label: t('insights.ui.sub.speed_trend') },
        { id: 'ttft_trend', label: t('insights.ui.sub.ttft_trend') },
      ];
    }
    return [];
}

export interface RestingHeroView {
  primary: string;
  pill: string;
  legend: string;
  legendItems?: LegendItem[];
  isHeatmapScale?: boolean;
  contextNote?: string;
}

export function computeRestingHero(
  card: InsightCardPayload | null,
  activeSubTabId: string,
  activeQuotaSummary: QuotaValueSeriesSummary | null,
  t: TranslateFn,
): RestingHeroView {
    if (!card) return { primary: '—', pill: '', legend: '' };
    const d = card.data ?? {};

    if (card.id === 'quota_value') {
      const status = str(d.status, 'empty');
      const allEnvBadge = Boolean(d.scope_ignores_env_filter)
        ? t('insights.quota_value.scope_all_env_badge')
        : '';
      if (status !== 'ready') {
        const valid = num(d.valid_cycle_count, 0);
        return {
          primary: `${valid} / 2`,
          pill: [t('insights.ui.status.collecting'), allEnvBadge].filter(Boolean).join(' · '),
          legend: card.summary_line || t('insights.ui.quota.calibration_title'),
        };
      }
      const primaryVal = activeQuotaSummary?.headline_value || card.headline_value || '—';
      const basePillVal = activeQuotaSummary?.headline_unit || activeQuotaSummary?.badge || card.headline_unit || '';
      const pillVal = [basePillVal, allEnvBadge].filter(Boolean).join(' · ');
      return {
        primary: primaryVal,
        pill: pillVal,
        legend: '',
        legendItems: [
          { label: t('insights.ui.chart.net_spend'), color: 'var(--icon-blue)' },
          { label: t('insights.ui.chart.rough_estimate'), color: 'var(--icon-amber)', hollow: true },
        ],
      };
    }

    if (card.id === 'compute_value') {
      const savePct = num(d.cache_save_pct);
      if (activeSubTabId === 'save_rate') {
        const pricingCoverage = str(d.pricing_coverage);
        const hasSavePct =
          pricingCoverage !== 'unpriced' &&
          pricingCoverage !== 'empty' &&
          arr(d.buckets).some((b) => {
            const ps = str(b.pricing_status);
            return ps !== 'unpriced' && ps !== 'empty' && b.save_pct !== null;
          });
        return {
          primary: hasSavePct ? `${savePct.toFixed(1)}%` : '—',
          pill: card.headline_unit || '',
          legend: t('insights.ui.chart.save_rate'),
        };
      }
      if (activeSubTabId === 'cost_breakdown') {
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: t('insights.ui.chart.cost_anatomy_hint'),
        };
      }
      const pill =
        savePct > 0 && card.headline_unit
          ? `${card.headline_unit} · -${savePct.toFixed(1)}%`
          : card.headline_unit || '';
      const hasUnpriced = arr(d.buckets).some((b) => str(b.pricing_status) === 'unpriced');
      const legendItems: LegendItem[] = [
        { label: t('insights.ui.chart.net_spend'), color: 'var(--icon-blue)' },
        { label: t('insights.ui.chart.cache_saved'), color: 'var(--icon-emerald)' },
      ];
      if (hasUnpriced) {
        legendItems.push({ label: t('insights.ui.chart.unpriced_gap'), color: 'var(--text-tertiary)', hollow: true });
      }
      return {
        primary: card.headline_value || '—',
        pill,
        legend: '',
        legendItems,
      };
    }

    if (card.id === 'model_mix') {
      if (activeSubTabId === 'evolution') {
        const trendModels = Array.isArray(d.trend_models) ? (d.trend_models as string[]).slice(0, 4) : [];
        const labelMap = (d.trend_model_labels as Record<string, string> | undefined) ?? {};
        const items: LegendItem[] = trendModels.map((key, idx) => ({
          label: labelMap[key] || key,
          color: CHART_PALETTE[idx % (CHART_PALETTE.length - 1)],
        }));
        const buckets = arr(d.trend_buckets).filter((b) => !Boolean(b.is_empty));
        const hasOther =
          Boolean(d.has_other_trend_series) ||
          buckets.some((b) => {
            const shares = (b.shares as Record<string, unknown> | undefined) ?? {};
            const explicitOther = optNum(shares.__other__);
            if (explicitOther !== null) return explicitOther > 1.5;
            const sum = trendModels.reduce((acc, k) => acc + Math.max(0, num(shares[k])), 0);
            return 100 - sum > 1.5;
          });
        if (hasOther) {
          items.push({ label: t('insights.ui.chart.other_models'), color: 'var(--icon-slate)' });
        }
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: '',
          legendItems: items,
        };
      }
      if (activeSubTabId === 'model_handoff') {
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: t('insights.ui.chart.handoff_heading'),
        };
      }
      return {
        primary: card.headline_value || '—',
        pill: card.headline_unit || '',
        legend: t('insights.ui.chart.model_mix_hint'),
      };
    }

    if (card.id === 'cache_hit') {
      if (activeSubTabId === 'model_compare') {
        const hasAnyWrite = arr(d.by_model).slice(0, 5).some((m) => num(m.write_share_pct) >= 0.5);
        const legendItems: LegendItem[] = [{ label: t('insights.ui.micro.cached_read'), color: '#12A594' }];
        if (hasAnyWrite) {
          legendItems.push({ label: t('insights.ui.micro.cache_write'), color: '#E59A3B' });
        }
        legendItems.push({ label: t('insights.ui.chart.uncached_track'), color: 'var(--track)' });
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: '',
          legendItems,
        };
      }
      if (activeSubTabId === 'prompt_size') {
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: '',
          legendItems: [{ label: t('insights.ui.chart.prompt_size_hit_hint'), color: '#12A594' }],
        };
      }
      return {
        primary: card.headline_value || '—',
        pill: card.headline_unit || '',
        legend: '',
        legendItems: [
          { label: t('insights.ui.chart.hit_rate'), color: 'var(--icon-teal)' },
        ],
      };
    }

    if (card.id === 'token_velocity') {
      const medTtft = optNum(d.median_ttft_sec);
      const p90Ttft = optNum(d.p90_ttft_sec);
      if (activeSubTabId === 'ttft_trend' && medTtft !== null) {
        return {
          primary: `${medTtft.toFixed(2)}s`,
          pill: p90Ttft !== null ? `P90 ${p90Ttft.toFixed(2)}s` : t('insights.ui.chart.ttft_median'),
          legend: '',
          legendItems: [{ label: t('insights.ui.chart.ttft_median'), color: 'var(--icon-amber)' }],
        };
      }
      if (activeSubTabId === 'model_speed') {
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: t('insights.ui.chart.velocity_scatter_hint'),
        };
      }
      return {
        primary: card.headline_value || '—',
        pill: card.headline_unit || '',
        legend: '',
        legendItems: [
          {
            label: t('insights.ui.chart.throughput_tps'),
            color: activeSubTabId === 'speed_trend' ? 'var(--icon-blue)' : 'var(--icon-amber)',
          },
        ],
      };
    }

    if (card.id === 'coding_rhythm') {
      if (activeSubTabId === 'heatmap' || activeSubTabId === 'activity_calendar') {
        return {
          primary: card.headline_value || '—',
          pill: card.badge || '',
          legend: '',
          isHeatmapScale: true,
        };
      }
      return {
        primary: card.headline_value || '—',
        pill: card.badge || '',
        legend: t('insights.ui.sub.hourly'),
      };
    }

    if (card.id === 'session_depth') {
      if (activeSubTabId === 'longest_tasks') {
        const tasks = arr(d.top_tasks);
        const topSec = tasks.length > 0 ? num(tasks[0]?.duration_sec) : 0;
        const fmtDur = (sec: number): string => {
          if (!Number.isFinite(sec) || sec <= 0) return '—';
          if (sec < 1) return '<1s';
          const rounded = Math.round(sec);
          if (rounded < 60) return `${rounded}s`;
          const h = Math.floor(rounded / 3600);
          const m = Math.floor((rounded % 3600) / 60);
          const s = rounded % 60;
          if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
          return s > 0 ? `${m}m ${s}s` : `${m}m`;
        };
        return {
          primary: fmtDur(topSec),
          pill: t('insights.ui.sub.longest_tasks'),
          legend: '',
          legendItems: [
            { label: t('insights.ui.chart.task_active_legend'), color: 'var(--icon-purple)' },
          ],
        };
      }
      if (activeSubTabId === 'depth_by_model') {
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: '',
          legendItems: [
            { label: t('insights.ui.chart.deep_range_p50'), color: 'var(--icon-purple)' },
            { label: t('insights.ui.chart.deep_range_p90'), color: 'var(--icon-purple)', hollow: true },
          ],
        };
      }
      return {
        primary: card.headline_value || '—',
        pill: card.headline_unit || '',
        legend: '',
        legendItems: [
          {
            label: t('insights.ui.sub.depth_distribution'),
            color: 'var(--icon-purple)',
          },
        ],
      };
    }

    if (card.id === 'dev_profile') {
      const isCalibrating = d.status === 'calibrating';
      return {
        primary: card.headline_value || '—',
        pill: isCalibrating ? t('insights.ui.status.calibrating') : card.badge || '',
        legend: str(d.archetype_tagline) || card.summary_line || '',
      };
    }

    return {
      primary: card.headline_value || '—',
      pill: card.headline_unit || '',
      legend: card.subtitle || '',
    };
}
