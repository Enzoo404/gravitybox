import type { ReactNode } from 'react';
import type { ComputeCostBreakdown, ModelHandoffPair } from '../../lib/types';
import {
  CHART_PALETTE,
  PROMPT_SIZE_LABELS,
  arr,
  fmtTokens,
  fmtUsd,
  fmtUsdAxis,
  formatBucketLabel,
  num,
  optNum,
  str,
  type ChartDrawBase,
  type HoverPayload,
} from './chart-helpers';
import type { CartesianPrimitives } from './chart-primitives-cartesian';
import type { SpecializedPrimitives } from './chart-primitives-specialized';

export type AllChartPrimitives = CartesianPrimitives & SpecializedPrimitives;

export function renderPrimaryCardChart(
  ctx: ChartDrawBase,
  prims: AllChartPrimitives,
): ReactNode | null {
  const { card, detail, subMode, subTabId, emptyLabel, t, renderEmpty } = ctx;
  const {
    renderLine,
    renderBars,
    renderStackedBars,
    renderStackedArea,
    renderDistributionBars,
    renderHorizontalBars,
    renderDonutBreakdown,
    renderHandoffFlow,
  } = prims;

    if (card.id === 'quota_value') {
      const status = str(detail.status, 'empty');
      const seriesList = arr(detail.series);
      const target = seriesList[Math.min(subMode, Math.max(0, seriesList.length - 1))] ?? {};
      const previewPoint = detail.preview_point as Record<string, unknown> | null | undefined;
      if (status !== 'ready' || arr(target.points).length === 0) {
        const valid = num(detail.valid_cycle_count, 0);
        const previewUsd = optNum(previewPoint?.implied_full_usd);
        return (
          <div style={{ padding: '20px 16px 14px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, textAlign: 'center' }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>
              {t('insights.ui.quota.calibration_title')}
            </div>
            <div style={{ width: '100%', maxWidth: 360, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              {[0, 1].map((idx) => (
                <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' }}>
                  <div style={{ width: '100%', height: 10, borderRadius: 999, background: idx < valid ? 'var(--icon-blue)' : 'var(--track)' }} />
                  <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    {t('insights.ui.quota.cycle_step', { n: String(idx + 1) })}
                  </span>
                </div>
              ))}
            </div>
            {previewPoint && previewUsd !== null && (
              <div className="gb-subcard tabular" style={{ padding: '6px 12px', fontSize: 11.5, color: 'var(--text-secondary)' }}>
                {str(previewPoint.date_label)} · <strong style={{ color: 'var(--text)' }}>{fmtUsd(previewUsd)}</strong>
                {optNum(previewPoint.max_used_pct) !== null ? ` (${Math.round(num(previewPoint.max_used_pct))}%)` : ''}
              </div>
            )}
            {Boolean(detail.scope_ignores_env_filter) && (
              <div className="gb-subcard" style={{ padding: '4px 10px', fontSize: 11, color: 'var(--text-secondary)' }}>
                {t('insights.quota_value.scope_all_env_badge')}
              </div>
            )}
            <div style={{ maxWidth: 460, fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
              {t('insights.ui.quota.calibration_subtitle')}
            </div>
          </div>
        );
      }

      // E08: Filter severely partial (<50% priced) USD points; fall back to implied_full_tokens when unpriced
      const usdPts = arr(target.points)
        .filter((p) => optNum(p.implied_full_usd) !== null && !(Boolean(p.is_partial_pricing) && num(p.priced_token_pct, 0) < 50))
        .map((p) => {
          const usd = num(p.implied_full_usd);
          const cache = optNum(p.cache_rate_pct);
          const isPartial = Boolean(p.is_partial_pricing);
          const isRough = Boolean(p.is_rough);
          const isOngoing = Boolean(p.is_ongoing);
          const usedPct = Math.round(num(p.max_used_pct));
          const dateLabel = str(p.date_label);
          const usedNote = usedPct > 0
            ? (isOngoing
                ? `${t('insights.ui.chart.cycle_used_pct', { pct: usedPct })} (${t('insights.ui.chart.cycle_ongoing_tag')})`
                : t('insights.ui.chart.cycle_used_pct', { pct: usedPct }))
            : '';
          const statusNote = isPartial
            ? t('insights.ui.chart.partial_pricing_note', { pct: Math.round(num(p.priced_token_pct, 0)) })
            : cache !== null && cache >= 80
            ? t('insights.ui.chart.high_cache_cycle')
            : isRough
            ? t('insights.ui.chart.rough_estimate')
            : '';
          return {
            label: formatBucketLabel(dateLabel),
            value: usd,
            rough: isRough || isPartial,
            hover: {
              primaryValue: fmtUsd(usd),
              secondaryPill: cache !== null ? `${t('insights.ui.chart.hit_rate')} ${Math.round(cache)}%` : undefined,
              contextLine: [dateLabel, usedNote, statusNote].filter(Boolean).join(' · '),
            },
          };
        });
      if (usdPts.length > 0) {
        return renderLine(
          usdPts,
          'var(--icon-blue)',
          fmtUsdAxis,
          undefined,
        );
      }
      const tokPts = arr(target.points)
        .filter((p) => num(p.implied_full_tokens, 0) > 0)
        .map((p) => {
          const tok = num(p.implied_full_tokens, 0);
          const cache = optNum(p.cache_rate_pct);
          const isRough = Boolean(p.is_rough);
          const isOngoing = Boolean(p.is_ongoing);
          const usedPct = Math.round(num(p.max_used_pct));
          const dateLabel = str(p.date_label);
          const usedNote = usedPct > 0
            ? (isOngoing
                ? `${t('insights.ui.chart.cycle_used_pct', { pct: usedPct })} (${t('insights.ui.chart.cycle_ongoing_tag')})`
                : t('insights.ui.chart.cycle_used_pct', { pct: usedPct }))
            : '';
          const statusNote = isRough ? t('insights.ui.chart.rough_estimate') : '';
          return {
            label: formatBucketLabel(dateLabel),
            value: tok,
            rough: isRough,
            hover: {
              primaryValue: fmtTokens(tok),
              secondaryPill: cache !== null ? `${t('insights.ui.chart.hit_rate')} ${Math.round(cache)}%` : undefined,
              contextLine: [dateLabel, usedNote, statusNote].filter(Boolean).join(' · '),
            },
          };
        });
      return renderLine(
        tokPts,
        'var(--icon-blue)',
        (v) => fmtTokens(v),
        undefined,
      );
    }

    // ─── Card 2: compute_value ───
    if (card.id === 'compute_value') {
      const pricingCoverage = str(detail.pricing_coverage);
      if (pricingCoverage === 'unpriced' || pricingCoverage === 'empty') {
        return renderEmpty(card.summary_line || emptyLabel);
      }
      const buckets = arr(detail.buckets);
      if (subTabId === 'cost_breakdown') {
        const cb = detail.cost_breakdown as ComputeCostBreakdown | undefined;
        if (!cb || !cb.has_breakdown) return renderEmpty();
        const rows = [
          { label: t('insights.ui.micro.output_tokens'), usd: num(cb.output_usd), color: 'var(--icon-indigo)' },
          { label: t('insights.ui.micro.uncached_input'), usd: num(cb.input_usd), color: 'var(--icon-blue)' },
          { label: t('insights.ui.micro.cache_write'), usd: num(cb.cache_write_usd), color: 'var(--icon-amber)' },
          { label: t('insights.ui.micro.cached_read'), usd: num(cb.cache_read_usd), color: 'var(--icon-teal)' },
        ];
        const total = Math.max(1e-6, rows.reduce((acc, r) => acc + r.usd, 0));
        return renderDonutBreakdown(
          fmtUsd(total),
          t('insights.ui.chart.donut_total_spend'),
          rows.map((r) => {
            const share = (r.usd / total) * 100;
            return {
              label: r.label,
              sharePct: share,
              rightText: `${fmtUsd(r.usd)} · ${share.toFixed(1)}%`,
              color: r.color,
              hover: {
                primaryValue: fmtUsd(r.usd),
                secondaryPill: `${share.toFixed(1)}%`,
                contextLine: `${r.label} · ${t('insights.ui.chart.net_spend')}`,
              },
            };
          }),
          false,
        );
      }
      if (subTabId === 'save_rate') {
        const pts = buckets
          .filter((b) => {
            const ps = str(b.pricing_status);
            return ps !== 'unpriced' && ps !== 'empty' && b.save_pct !== null;
          })
          .map((b) => {
            const usd = num(b.usd);
            const saved = num(b.cache_saved_usd);
            const gross = optNum(b.gross_usd) ?? Math.max(0, usd + saved);
            const pct = optNum(b.save_pct) ?? (gross > 0 ? (saved / gross) * 100 : 0);
            return {
              label: formatBucketLabel(str(b.label)),
              value: pct,
              hover: {
                primaryValue: `${pct.toFixed(1)}%`,
                secondaryPill: `${t('insights.ui.chart.cache_saved')} ${fmtUsd(saved)}`,
                contextLine: `${str(b.label)} · ${t('insights.ui.chart.net_spend')} ${fmtUsd(usd)} / ${t('insights.ui.chart.gross_value')} ${fmtUsd(gross)}`,
              },
            };
          });
        const minPct = pts.length > 0 ? Math.min(0, ...pts.map((p) => p.value)) : 0;
        const minAxis = minPct < 0 ? Math.floor(minPct / 20) * 20 : 0;
        return renderLine(
          pts,
          'var(--icon-emerald)',
          (v) => `${Math.round(v)}%`,
          undefined,
          undefined,
          true,
          minAxis,
        );
      }
      const items = buckets.map((s) => {
        const isUnpriced = str(s.pricing_status) === 'unpriced';
        if (isUnpriced) {
          return {
            label: formatBucketLabel(str(s.label)),
            primary: 0,
            secondary: 0,
            unpriced: true,
            hover: {
              primaryValue: t('insights.compute_value.unpriced'),
              secondaryPill: undefined,
              contextLine: `${str(s.label)} · ${t('insights.ui.chart.unpriced_gap')}`,
            },
          };
        }
        const usd = num(s.usd);
        const saved = num(s.cache_saved_usd);
        const gross = optNum(s.gross_usd) ?? Math.max(0, usd + saved);
        const pct = gross > 0 ? (saved / gross) * 100 : 0;
        return {
          label: formatBucketLabel(str(s.label)),
          primary: usd,
          secondary: saved,
          unpriced: false,
          hover: {
            primaryValue: fmtUsd(usd),
            secondaryPill: saved > 0 ? `${t('insights.ui.chart.cache_saved')} ${fmtUsd(saved)} (-${Math.round(pct)}%)` : undefined,
            contextLine: `${str(s.label)} · ${t('insights.ui.chart.gross_value')} ${fmtUsd(gross)}`,
          },
        };
      });
      return renderStackedBars(items, 'var(--icon-blue)', 'var(--icon-emerald)', fmtUsdAxis);
    }

    // ─── Card 3: model_mix ───
    if (card.id === 'model_mix') {
      if (subTabId === 'evolution') {
        const rawBuckets = arr(detail.trend_buckets).filter((b) => !Boolean(b.is_empty));
        const buckets = rawBuckets.slice(-16);
        const trendModels = Array.isArray(detail.trend_models) ? (detail.trend_models as string[]).slice(0, 4) : [];
        const labelMap = (detail.trend_model_labels as Record<string, string> | undefined) ?? {};
        const labels = buckets.map((b) => formatBucketLabel(str(b.label)));
        const seriesList: Array<{ name: string; color: string; values: number[] }> = trendModels.map((key, idx) => ({
          name: labelMap[key] || key,
          color: CHART_PALETTE[idx % (CHART_PALETTE.length - 1)],
          values: buckets.map((b) => {
            const shares = (b.shares as Record<string, unknown> | undefined) ?? {};
            return Math.max(0, Math.min(100, num(shares[key])));
          }),
        }));
        const otherVals = buckets.map((b) => {
          const shares = (b.shares as Record<string, unknown> | undefined) ?? {};
          const explicitOther = optNum(shares.__other__);
          if (explicitOther !== null) return Math.max(0, explicitOther);
          const sum = trendModels.reduce((acc, k) => acc + Math.max(0, num(shares[k])), 0);
          return Math.max(0, 100 - sum);
        });
        if (Boolean(detail.has_other_trend_series) || Math.max(0, ...otherVals) > 1.5) {
          seriesList.push({
            name: t('insights.ui.chart.other_models'),
            color: 'var(--icon-slate)',
            values: otherVals,
          });
        }
        const hovers: HoverPayload[] = buckets.map((b, bIdx) => {
          const ranked = seriesList
            .map((s) => ({ name: s.name, share: s.values[bIdx] ?? 0 }))
            .filter((x) => x.share > 0.4)
            .sort((a, b2) => b2.share - a.share);
          const top = ranked[0];
          const breakdown = ranked.slice(0, 3).map((r) => `${r.name} ${Math.round(r.share)}%`);
          return {
            primaryValue: top?.name || card.headline_value || '—',
            secondaryPill: top ? `${top.share.toFixed(1)}%` : undefined,
            contextLine: `${str(b.label)} · ${breakdown.join(' · ')}`,
          };
        });
        return renderStackedArea(labels, seriesList, hovers);
      }

      if (subTabId === 'model_handoff') {
        const models = arr(detail.top_models).slice(0, 5);
        const colorByModel = new Map<string, string>();
        models.forEach((m, idx) => {
          const c = CHART_PALETTE[idx % (CHART_PALETTE.length - 1)];
          const mk = str(m.model);
          const dn = str(m.display_name);
          if (mk) colorByModel.set(mk, c);
          if (dn) colorByModel.set(dn, c);
        });
        const handoffs = Array.isArray(detail.handoff_pairs) ? (detail.handoff_pairs as ModelHandoffPair[]).slice(0, 4) : [];
        return renderHandoffFlow(
          handoffs
            .filter((h) => h.count > 0)
            .map((h) => {
              const fName = h.from_display_name || h.from_model;
              const tName = h.to_display_name || h.to_model;
              const fColor = colorByModel.get(h.from_model) ?? colorByModel.get(fName) ?? 'var(--icon-indigo)';
              const tColor = colorByModel.get(h.to_model) ?? colorByModel.get(tName) ?? 'var(--icon-emerald)';
              const sharePct = num(h.share_pct);
              return {
                fromName: fName,
                toName: tName,
                fromColor: fColor,
                toColor: tColor,
                count: h.count,
                sharePct,
                hover: {
                  primaryValue: `${h.count}×`,
                  secondaryPill: sharePct > 0.5 ? t('insights.ui.chart.handoff_share', { pct: Math.round(sharePct) }) : undefined,
                  contextLine: `${fName} → ${tName} · ${t('insights.ui.chart.handoff_count', { count: h.count })}`,
                },
              };
            }),
        );
      }

      const models = arr(detail.top_models).slice(0, 5);
      const topShare = models.length > 0 ? `${Math.round(num(models[0].share_pct))}%` : '—';
      return renderDonutBreakdown(
        topShare,
        t('insights.ui.chart.donut_top_share'),
        models.map((m, idx) => {
          const name = str(m.display_name || m.model);
          const share = num(m.share_pct);
          const reqs = num(m.requests);
          const usd = num(m.usd);
          const deepPct = optNum(m.deep_thinking_share_pct);
          const role = str(m.role_label).trim();
          const ctxParts = [
            t('insights.ui.chart.calls_unit', { count: reqs }),
            deepPct !== null ? `${t('insights.ui.chart.deep_effort')} ${Math.round(deepPct)}%` : '',
            role,
            usd > 0 ? fmtUsd(usd) : '',
          ].filter(Boolean);
          return {
            label: name,
            sharePct: share,
            rightText: `${share.toFixed(1)}% · ${t('insights.ui.chart.calls_unit', { count: reqs })}`,
            color: CHART_PALETTE[idx % (CHART_PALETTE.length - 1)],
            hover: {
              primaryValue: `${share.toFixed(1)}%`,
              secondaryPill: name,
              contextLine: ctxParts.join(' · '),
            },
          };
        }),
        true,
      );
    }

    // ─── Card 4: cache_hit ───
    if (card.id === 'cache_hit') {
      if (subTabId === 'model_compare') {
        const models = arr(detail.by_model).slice(0, 5);
        const cLbl = t('insights.ui.micro.cached_read');
        const wLbl = t('insights.ui.micro.cache_write');
        const uLbl = t('insights.ui.chart.uncached_track');
        const geminiPal = ['#2F7CF6', '#0EA5E9', '#06B6D4'];
        const claudePal = ['#D97757', '#8B5CF6', '#F59E0B'];
        const openaiPal = ['#10B981', '#14B8A6'];
        const otherPal = ['#6366F1', '#EC4899', '#12A594'];
        const famSlot: Record<string, number> = {};
        const pickModelColor = (raw: string, disp: string): string => {
          const k = `${raw} ${disp}`.toLowerCase();
          let fam = 'other';
          let pal = otherPal;
          if (k.includes('claude') || k.includes('opus') || k.includes('sonnet') || k.includes('haiku')) {
            fam = 'claude';
            pal = claudePal;
          } else if (k.includes('gemini') || k.includes('neon') || k.includes('hydrogen') || k.includes('carbon')) {
            fam = 'gemini';
            pal = geminiPal;
          } else if (k.includes('gpt') || k.includes('openai') || k.includes('o1') || k.includes('o3') || k.includes('o4')) {
            fam = 'openai';
            pal = openaiPal;
          }
          const slot = famSlot[fam] ?? 0;
          famSlot[fam] = slot + 1;
          return pal[slot % pal.length];
        };
        const overallHit = num(detail.overall_hit_rate_pct);
        const isEnLocale = t('insights.ui.sub.prompt_size') === 'Context Size';
        const refLine =
          overallHit > 5 && overallHit < 99.5
            ? { pct: overallHit, label: isEnLocale ? `Avg ${overallHit.toFixed(1)}%` : `均值 ${overallHit.toFixed(1)}%` }
            : undefined;
        return renderHorizontalBars(
          models.map((m) => {
            const rawModel = str(m.model);
            const fullName = str(m.display_name || m.model);
            const rate = Math.max(0, Math.min(100, num(m.hit_rate_pct)));
            const writePct = Math.max(0, Math.min(100 - rate, num(m.write_share_pct)));
            const uncachedPct = Math.max(0, Math.min(100 - rate - writePct, num(m.uncached_share_pct)));
            const reqs = num(m.requests);
            const famColor = pickModelColor(rawModel, fullName);
            const segs: Array<{ pct: number; color: string; opacity?: number }> = [{ pct: rate, color: famColor }];
            if (writePct >= 0.5) {
              segs.push({ pct: writePct, color: '#E59A3B', opacity: 0.86 });
            }
            const reqPart = reqs > 0 ? t('insights.ui.chart.calls_unit', { count: reqs }) : '';
            const ctxParts = writePct >= 0.5
              ? [`${cLbl} ${rate.toFixed(1)}%`, `${wLbl} ${writePct.toFixed(1)}%`, `${uLbl} ${uncachedPct.toFixed(1)}%`, reqPart]
              : [`${cLbl} ${rate.toFixed(1)}%`, `${uLbl} ${uncachedPct.toFixed(1)}%`, reqPart];
            return {
              label: fullName,
              sharePct: rate,
              rightText: `${rate.toFixed(1)}%`,
              tint: famColor,
              segments: segs,
              hover: {
                primaryValue: `${rate.toFixed(1)}%`,
                secondaryPill: fullName,
                contextLine: ctxParts.filter(Boolean).join(' · '),
              },
            };
          }),
          refLine,
        );
      }

      if (subTabId === 'prompt_size') {
        const psBuckets = arr(detail.prompt_size_buckets);
        const tints = ['#38BDF8', '#3B82F6', '#6366F1', '#8B5CF6'];
        const isEnLocale = t('insights.ui.sub.prompt_size') === 'Context Size';
        return renderDistributionBars(
          psBuckets.map((b, idx) => {
            const id = str(b.id);
            const lbl = PROMPT_SIZE_LABELS[id] || id;
            const share = num(b.share_pct);
            const reqs = num(b.requests);
            const hitOpt = optNum(b.hit_rate_pct);
            const hitRate = hitOpt ?? 0;
            const topText = hitOpt !== null ? `${hitOpt.toFixed(1)}%` : '—';
            const subLabel = reqs > 0 ? (isEnLocale ? `${Math.round(share)}% calls` : `占 ${Math.round(share)}%`) : '0%';
            return {
              label: lbl,
              subLabel,
              valuePct: hitRate,
              topText,
              tint: reqs > 0 ? tints[idx % tints.length] : 'var(--track)',
              hover: {
                primaryValue: topText,
                secondaryPill: `${t('insights.ui.chart.calls_unit', { count: reqs })} · ${share.toFixed(1)}%`,
                contextLine: `${lbl}${num(b.tokens) > 0 ? ` · ${fmtTokens(num(b.tokens))} Tokens` : ''}`,
              },
            };
          }),
          undefined,
          100,
        );
      }

      const buckets = arr(detail.buckets);
      const pts = buckets.map((s) => {
        const rate = num(s.hit_rate_pct);
        const cached = num(s.cached_tokens);
        const reqs = num(s.requests);
        return {
          label: formatBucketLabel(str(s.label)),
          value: rate,
          hover: {
            primaryValue: `${rate.toFixed(1)}%`,
            secondaryPill: cached > 0 ? `${t('insights.ui.micro.cached_read')} ${fmtTokens(cached)}` : undefined,
            contextLine: [
              str(s.label),
              reqs > 0 ? t('insights.ui.chart.calls_unit', { count: reqs }) : '',
            ]
              .filter(Boolean)
              .join(' · '),
          },
        };
      });
      const minRate = pts.length > 0 ? Math.min(...pts.map((p) => p.value)) : 0;
      const adaptiveMin = minRate >= 50 ? 50 : 0;
      return renderLine(
        pts,
        'var(--icon-teal)',
        (v) => `${Math.round(v)}%`,
        undefined,
        undefined,
        true,
        adaptiveMin,
      );
    }

    // ─── Card 5: coding_rhythm ───

  return null;
}
