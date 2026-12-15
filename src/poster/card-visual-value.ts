import type {
  CacheHitCardData,
  ComputeValueCardData,
  InsightsReport,
  ModelMixCardData,
  QuotaValueCardData,
} from '../usage-insights.js';
import {
  escapeXml,
  formatCompactTokens,
  pt,
  sanitizePosterPublicLabel,
  sanitizePosterPublicModelLabel,
  truncateVisual,
} from './text-layout.js';
import {
  computeNiceAxisMax,
  formatPosterUsd,
  MONO_FONT,
  renderDonutBreakdownSvg,
  renderHandoffFlowSvg,
  renderLineChartSvg,
  SANS_FONT,
  type CardExportSpec,
  type CardVisualLayout,
} from './card-primitives.js';

export function buildComputeValueVisual(
  report: InsightsReport,
  subMode: number,
  layout: CardVisualLayout,
): CardExportSpec {
  const { x, y, w, h, p, isEn, uid, colors } = layout;
  const { blue, emerald, emeraldBar, indigo, teal, orange, pillBg } = colors;
  const card = report.cards.compute_value;
  const data: ComputeValueCardData = card.data;
  const pricingCoverage = (data as { pricing_coverage?: string }).pricing_coverage;
  if (pricingCoverage === 'unpriced' || pricingCoverage === 'empty') {
    const cx = x + w / 2;
    const cy = y + h / 2;
    const msgTitle = pricingCoverage === 'unpriced'
      ? (isEn ? 'Unpriced Model(s) — Token Volume Only' : '当前模型未配置定价 · 仅统计 Token 吞吐')
      : (isEn ? 'No Compute Cost Records Yet' : '暂无算力消费记录');
    const msgSub = pricingCoverage === 'unpriced'
      ? (isEn ? 'GravityBox never fabricates $0.00 cost when model pricing is unavailable.' : '本地账本绝不伪造 $0.00 账单，待定价表同步后自动重算。')
      : (isEn ? 'Start coding in Antigravity to populate local compute telemetry.' : '开始使用 Antigravity 后将自动在本地记录等效算力消费。');
    return {
      heroValue: card.headline_value || (isEn ? 'Unpriced' : '未计价'),
      heroPill: card.badge || card.headline_unit || '',
      heroTint: orange,
      heroPillBg: pillBg(orange),
      modeTag: isEn ? 'Unpriced' : '未计价',
      legendItems: [],
      fallbackLegendText: isEn ? 'Honest pricing guard · Zero synthetic cost' : '诚实计价保护 · 绝不伪造 $0.00 费用',
      chartSvg: [
        `<rect x="${x + 12}" y="${y + 18}" width="${w - 24}" height="${h - 36}" rx="18" fill="${p.surfaceAlt}" stroke="${p.border}" stroke-dasharray="6 6" />`,
        `<text x="${cx}" y="${cy - 14}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="19" font-weight="700" fill="${p.textPrimary}">${escapeXml(msgTitle)}</text>`,
        `<text x="${cx}" y="${cy + 20}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="14.5" fill="${p.textSecondary}">${escapeXml(msgSub)}</text>`,
      ].join(''),
    };
  }

  const buckets = data.buckets.slice(-18);
  const computeSlicedNote = data.buckets.length > 18 ? (isEn ? ' · Last 18' : ' · 近 18 期') : '';
  const isPartialPricing = pricingCoverage === 'partial';
  const pricedTokenPct = typeof data.priced_token_pct === 'number' && Number.isFinite(data.priced_token_pct)
    ? Math.round(data.priced_token_pct)
    : 0;
  const partialTag = isPartialPricing
    ? (isEn ? `${pricedTokenPct}% priced` : `已计价 ${pricedTokenPct}%`)
    : '';
  const savePct = data.cache_save_pct;
  if (subMode === 2 && data.cost_breakdown?.has_breakdown) {
    const cb = data.cost_breakdown;
    const rows = [
      { label: isEn ? 'Output' : '模型输出', usd: Math.max(0, cb.output_usd), color: indigo },
      { label: isEn ? 'Uncached Input' : '新增输入', usd: Math.max(0, cb.input_usd), color: blue },
      { label: isEn ? 'Cache Write' : '缓存写入', usd: Math.max(0, cb.cache_write_usd), color: orange },
      { label: isEn ? 'Cached Read' : '缓存命中', usd: Math.max(0, cb.cache_read_usd), color: teal },
    ];
    const totalUsd = Math.max(0.0001, rows.reduce((acc, r) => acc + r.usd, 0));
    const basePill = card.headline_unit || '';
    return {
      heroValue: card.headline_value || '—',
      heroPill: partialTag ? (basePill ? `${basePill} · ${partialTag}` : partialTag) : basePill,
      heroTint: emerald,
      heroPillBg: pillBg(emerald),
      modeTag: isEn ? 'Cost Anatomy' : '成本解剖',
      legendItems: [],
      fallbackLegendText: isPartialPricing
        ? (isEn ? `Priced portion only (${pricedTokenPct}% token coverage)` : `仅统计已计价部分（覆盖 ${pricedTokenPct}% Token）`)
        : (isEn ? 'Net spend composition across output, input & prompt cache' : '按净等效花费构成拆解 · 环形呈现四项占比'),
      chartSvg: renderDonutBreakdownSvg(
        layout,
        formatPosterUsd(totalUsd),
        isEn ? 'Net Spend' : '净花费',
        rows.map(r => {
          const pct = (r.usd / totalUsd) * 100;
          return {
            label: r.label,
            sharePct: pct,
            rightText: `${formatPosterUsd(r.usd)} · ${pct.toFixed(1)}%`,
            color: r.color,
          };
        }),
        false,
      ),
    };
  }

  if (subMode === 1) {
    const pts = buckets
      .filter(b => b.pricing_status !== 'unpriced' && b.pricing_status !== 'empty' && b.save_pct !== null)
      .map(b => {
        const gross = b.gross_usd ?? Math.max(0, b.usd + b.cache_saved_usd);
        const pct = typeof b.save_pct === 'number' ? b.save_pct : (gross > 0 ? (b.cache_saved_usd / gross) * 100 : 0);
        return { label: b.label, value: pct };
      });
    const minPct = pts.length > 0 ? Math.min(0, ...pts.map(pt => pt.value)) : 0;
    const minValOverride = minPct < 0 ? Math.floor(minPct / 20) * 20 : 0;
    const hasSavePct = data.pricing_coverage !== 'unpriced' && data.pricing_coverage !== 'empty' && pts.length > 0;
    const basePill = card.headline_unit || '';
    return {
      heroValue: hasSavePct ? `${savePct.toFixed(1)}%` : '—',
      heroPill: partialTag ? (basePill ? `${basePill} · ${partialTag}` : partialTag) : basePill,
      heroTint: emerald,
      heroPillBg: pillBg(emerald),
      modeTag: `${isEn ? 'Cost-Cut Rate' : '降本率'}${computeSlicedNote}`,
      legendItems: [
        {
          label: isPartialPricing
            ? (isEn ? `Cache Cost-Cut Rate · ${pricedTokenPct}% priced` : `每期缓存降本率 · 已计价 ${pricedTokenPct}%`)
            : (isEn ? 'Cache Cost-Cut Rate (%)' : '每期缓存降本率（%）'),
          color: emerald,
        },
      ],
      chartSvg: renderLineChartSvg({
        x, y, w, h, p,
        points: pts,
        stroke: emerald,
        areaGradId: `gb-area-emerald-${uid}`,
        valueFormatter: v => `${Math.round(v)}%`,
        referenceLine: hasSavePct ? { value: savePct, label: `${isEn ? 'Overall' : '综合'} ${savePct.toFixed(1)}%` } : undefined,
        forcePercent: true,
        minValOverride,
      }),
    };
  }

  const baseHeroPill = savePct > 0 && card.headline_unit
    ? `${card.headline_unit} · ${isEn ? `-${savePct.toFixed(1)}%` : `降本 ${savePct.toFixed(1)}%`}`
    : (card.headline_unit || '');
  const heroPill = partialTag
    ? (baseHeroPill ? `${baseHeroPill} · ${partialTag}` : partialTag)
    : baseHeroPill;
  const padL = 68;
  const padR = 20;
  const padT = 16;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const rawMax = Math.max(
    0.01,
    ...buckets.map(b => b.pricing_status === 'unpriced' ? 0 : Math.max(b.usd, b.gross_usd ?? (b.usd + Math.max(0, b.cache_saved_usd)))),
  );
  const maxVal = computeNiceAxisMax(rawMax, 2);
  const parts: string[] = [];

  for (let i = 0; i <= 2; i++) {
    const gy = y + padT + (plotH * i) / 2;
    const gv = maxVal * (1 - i / 2);
    const isBase = i === 2;
    parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
    parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(formatPosterUsd(gv, true))}</text>`);
  }

  let hasUnpricedBucket = false;
  if (buckets.length > 0) {
    const slotW = plotW / buckets.length;
    const barW = Math.max(12, Math.min(64, slotW * 0.56));
    const cr = Math.min(7, barW / 2);
    const step = Math.max(1, Math.ceil(buckets.length / 6));
    const baseBottom = y + padT + plotH;
    buckets.forEach((b, idx) => {
      const bx = x + padL + idx * slotW + (slotW - barW) / 2;
      if (b.pricing_status === 'unpriced') {
        hasUnpricedBucket = true;
        const gapH = Math.max(12, plotH * 0.16);
        parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - gapH).toFixed(1)}" width="${barW.toFixed(1)}" height="${gapH.toFixed(1)}" rx="${cr.toFixed(1)}" fill="${p.surfaceAlt}" stroke="${p.borderStrong}" stroke-width="1.2" stroke-dasharray="3 3" />`);
      } else {
        const spendH = b.usd > 0 ? Math.max(5, (b.usd / maxVal) * plotH) : 0;
        const savedH = b.cache_saved_usd > 0 ? Math.max(5, (b.cache_saved_usd / maxVal) * plotH) : 0;
        if (spendH > 0) {
          parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - spendH).toFixed(1)}" width="${barW.toFixed(1)}" height="${spendH.toFixed(1)}" rx="${cr.toFixed(1)}" fill="${blue}" />`);
        }
        if (savedH > 0) {
          const gapY = spendH > 0 ? 3 : 0;
          const topY = Math.max(y + padT, baseBottom - spendH - gapY - savedH);
          const clampedH = Math.max(0, baseBottom - spendH - gapY - topY);
          if (clampedH > 1) {
            parts.push(`<rect x="${bx.toFixed(1)}" y="${topY.toFixed(1)}" width="${barW.toFixed(1)}" height="${clampedH.toFixed(1)}" rx="${cr.toFixed(1)}" fill="${emeraldBar}" />`);
          }
        }
      }
      if (idx === 0 || idx === buckets.length - 1 || idx % step === 0) {
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(b.label)}</text>`);
      }
    });
  }

  const computeLegendItems: Array<{ label: string; color: string; hollow?: boolean }> = [
    {
      label: isPartialPricing
        ? (isEn ? `Actual Cost (${pricedTokenPct}% priced)` : `已计价花费（${pricedTokenPct}%）`)
        : (isEn ? 'Actual Cost' : '实际花费'),
      color: blue,
    },
    { label: isEn ? 'Cache Savings' : '缓存节省', color: emeraldBar },
  ];
  if (hasUnpricedBucket || isPartialPricing) {
    computeLegendItems.push({ label: isEn ? 'Unpriced Gap' : '未计价缺口', color: p.textMuted, hollow: true });
  }

  return {
    heroValue: card.headline_value || '—',
    heroPill,
    heroTint: emerald,
    heroPillBg: pillBg(emerald),
    modeTag: `${isEn ? 'Bill Comparison' : '账单对比'}${computeSlicedNote}`,
    legendItems: computeLegendItems,
    chartSvg: parts.join(''),
  };
}

export function buildModelMixVisual(
  report: InsightsReport,
  subMode: number,
  layout: CardVisualLayout,
): CardExportSpec {
  const { x, y, w, h, p, isEn, colors } = layout;
  const { emerald, indigo, teal, orange, purple, mutedGray, pillBg } = colors;
  const card = report.cards.model_mix;
  const data: ModelMixCardData = card.data;
  const palette = [indigo, emerald, purple, orange, teal, mutedGray];
  if (subMode === 0 && Array.isArray(data.trend_buckets) && data.trend_buckets.length > 0 && Array.isArray(data.trend_models) && data.trend_models.length > 0) {
    const nonEmptyBuckets = data.trend_buckets.filter(b => !(b as { is_empty?: boolean }).is_empty && (b.total_tokens ?? 0) > 0);
    const sourceBuckets = nonEmptyBuckets.length > 0 ? nonEmptyBuckets : data.trend_buckets;
    const buckets = sourceBuckets.slice(-14);
    const modelMixSlicedNote = sourceBuckets.length > 14 ? (isEn ? ' · Last 14' : ' · 近 14 期') : '';
    const keys = data.trend_models.slice(0, 3);
    const labelMap = data.trend_model_labels ?? {};
    const seriesList: Array<{ name: string; color: string; dashed?: boolean; values: number[] }> = keys.map((k, idx) => ({
      name: sanitizePosterPublicModelLabel(labelMap[k] || k, 'Custom Model'),
      color: palette[idx % palette.length]!,
      values: buckets.map(b => Math.max(0, Math.min(100, Number(b.shares[k] ?? 0)))),
    }));
    const otherValues = buckets.map(b => {
      if ((b.total_tokens ?? 0) <= 0) return 0;
      const sum = keys.reduce((acc, k) => acc + Math.max(0, Number(b.shares[k] ?? 0)), 0);
      return Math.max(0, 100 - sum);
    });
    if (Math.max(...otherValues) > 2.5) {
      seriesList.push({
        name: isEn ? 'Others' : '其他',
        color: mutedGray,
        dashed: true,
        values: otherValues,
      });
    }
    const legendItems = seriesList.map(s => ({ label: s.name, color: s.color }));

    const padL = 58;
    const padR = 20;
    const padT = 16;
    const padB = 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const peakShare = Math.max(10, ...seriesList.flatMap(s => s.values));
    const maxVal = peakShare <= 50 ? 60 : peakShare <= 75 ? 80 : 100;
    const parts: string[] = [];

    for (let i = 0; i <= 2; i++) {
      const gy = y + padT + (plotH * i) / 2;
      const gv = Math.round(maxVal * (1 - i / 2));
      const isBase = i === 2;
      parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
      parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
    }

    const stepX = buckets.length === 1 ? 0 : plotW / (buckets.length - 1);
    const buildSmooth = (pts: Array<{ px: number; py: number }>) => {
      if (pts.length === 0) return '';
      let d = `M${pts[0]!.px.toFixed(1)} ${pts[0]!.py.toFixed(1)}`;
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[Math.max(0, i - 1)]!;
        const p1 = pts[i]!;
        const p2 = pts[i + 1]!;
        const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
        const cp1x = p1.px + (p2.px - p0.px) / 6;
        const cp1y = Math.max(y + padT, Math.min(y + padT + plotH, p1.py + (p2.py - p0.py) / 6));
        const cp2x = p2.px - (p3.px - p1.px) / 6;
        const cp2y = Math.max(y + padT, Math.min(y + padT + plotH, p2.py - (p3.py - p1.py) / 6));
        d += ` C${cp1x.toFixed(1)} ${cp1y.toFixed(1)} ${cp2x.toFixed(1)} ${cp2y.toFixed(1)} ${p2.px.toFixed(1)} ${p2.py.toFixed(1)}`;
      }
      return d;
    };

    for (const s of [...seriesList].reverse()) {
      const coords = s.values.map((val, idx) => ({
        px: buckets.length === 1 ? x + padL + plotW / 2 : x + padL + idx * stepX,
        py: y + padT + plotH - (Math.min(maxVal, Math.max(0, val)) / maxVal) * plotH,
      }));
      if (coords.length >= 2) {
        parts.push(`<path d="${buildSmooth(coords)}" fill="none" stroke="${s.color}" stroke-width="${s.dashed ? 1.8 : 2.8}" stroke-linecap="round" stroke-linejoin="round"${s.dashed ? ' stroke-dasharray="5 5"' : ''} />`);
      }
      for (const pt of coords) {
        parts.push(`<circle cx="${pt.px.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="${s.dashed ? 3.2 : 4.2}" fill="${s.color}" stroke="${p.surface}" stroke-width="1.6" />`);
      }
    }

    const labelStep = Math.max(1, Math.ceil(buckets.length / 6));
    buckets.forEach((b, idx) => {
      if (idx === 0 || idx === buckets.length - 1 || idx % labelStep === 0) {
        const lx = buckets.length === 1 ? x + padL + plotW / 2 : x + padL + idx * stepX;
        parts.push(`<text x="${lx.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(b.label)}</text>`);
      }
    });

    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: indigo,
      heroPillBg: pillBg(indigo),
      modeTag: `${isEn ? 'Trend' : '趋势演变'}${modelMixSlicedNote}`,
      legendItems,
      chartSvg: parts.join(''),
    };
  }

  if (subMode === 2 && Array.isArray(data.handoff_pairs) && data.handoff_pairs.length > 0) {
    const colorByModel = new Map<string, string>();
    data.top_models.slice(0, 5).forEach((m, idx) => {
      const c = palette[idx % palette.length]!;
      colorByModel.set(m.model, c);
      colorByModel.set(m.display_name, c);
    });
    const flowRows = data.handoff_pairs.slice(0, 4).filter(h => h.count > 0).map(h => {
      const fName = sanitizePosterPublicModelLabel(h.from_display_name || h.from_model, 'Custom Model');
      const tName = sanitizePosterPublicModelLabel(h.to_display_name || h.to_model, 'Custom Model');
      return {
        fromName: fName,
        toName: tName,
        fromColor: colorByModel.get(h.from_model) ?? colorByModel.get(fName) ?? indigo,
        toColor: colorByModel.get(h.to_model) ?? colorByModel.get(tName) ?? emerald,
        count: h.count,
        sharePct: h.share_pct,
      };
    });
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: indigo,
      heroPillBg: pillBg(indigo),
      modeTag: isEn ? 'Handoffs' : '模型接力',
      legendItems: [],
      fallbackLegendText: isEn ? 'Top In-Session Model Handoffs' : '常见会话内模型接力',
      chartSvg: renderHandoffFlowSvg(layout, flowRows),
    };
  }

  const topRows = data.top_models.slice(0, 5).map((m, idx) => ({
    label: m.display_name,
    sharePct: m.share_pct,
    rightText: isEn ? `${m.share_pct.toFixed(1)}% · ${m.requests} calls` : `${m.share_pct.toFixed(1)}% · ${m.requests} 次`,
    color: palette[idx % palette.length]!,
  }));
  const topShareText = topRows.length > 0 ? `${Math.round(topRows[0]!.sharePct)}%` : '—';
  return {
    heroValue: card.headline_value || '—',
    heroPill: card.headline_unit || '',
    heroTint: indigo,
    heroPillBg: pillBg(indigo),
    modeTag: isEn ? 'Model Share' : '模型占比',
    legendItems: [],
    fallbackLegendText: isEn ? 'Ranked by token share across active models' : '按模型消耗占比排序 · 环形呈现主力分布',
    chartSvg: renderDonutBreakdownSvg(
      layout,
      topShareText,
      isEn ? 'Top Share' : '主力占比',
      topRows,
      true,
    ),
  };
}

export function buildCacheHitVisual(
  report: InsightsReport,
  subMode: number,
  layout: CardVisualLayout,
): CardExportSpec {
  const { x, y, w, h, p, isDark, isEn, uid, colors } = layout;
  const { emeraldBar, teal, pillBg } = colors;
  const card = report.cards.cache_hit;
  const data: CacheHitCardData = card.data;
  const freshMint = isDark ? '#36D3BA' : '#12A594';
  const softAmber = isDark ? '#F5B95B' : '#E59A3B';
  if (subMode === 2 && Array.isArray(data.prompt_size_buckets) && data.prompt_size_buckets.length > 0) {
    const psLabels: Record<string, string> = { le_32k: '≤32K', '32k_100k': '32–100K', '100k_200k': '100–200K', gt_200k: '>200K' };
    const psPalette = isDark
      ? ['#56CCF2', '#60A5FA', '#818CF8', '#A78BFA']
      : ['#38BDF8', '#3B82F6', '#6366F1', '#8B5CF6'];
    const psLegendTint = isDark ? '#818CF8' : '#6366F1';
    const padL = 54;
    const padR = 20;
    const padT = 26;
    const padB = 46;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const parts: string[] = [];
    for (let i = 0; i <= 2; i++) {
      const gy = y + padT + (plotH * i) / 2;
      const gv = Math.round(100 * (1 - i / 2));
      const isBase = i === 2;
      parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.1 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
      parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
    }
    const slotW = plotW / data.prompt_size_buckets.length;
    const barW = Math.min(82, slotW * 0.42);
    const baseBottom = y + padT + plotH;
    data.prompt_size_buckets.forEach((b, idx) => {
      const bx = x + padL + idx * slotW + (slotW - barW) / 2;
      const hitVal = typeof b.hit_rate_pct === 'number' ? Math.max(0, Math.min(100, b.hit_rate_pct)) : 0;
      const bh = b.requests > 0 && hitVal > 0 ? Math.max(6, (hitVal / 100) * plotH) : 0;
      const barCol = psPalette[idx % psPalette.length]!;
      parts.push(`<rect x="${bx.toFixed(1)}" y="${(y + padT).toFixed(1)}" width="${barW.toFixed(1)}" height="${plotH.toFixed(1)}" rx="10" fill="${p.grid}" fill-opacity="0.55" />`);
      if (bh > 0) {
        parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="10" fill="${barCol}" />`);
      }
      const topText = typeof b.hit_rate_pct === 'number' ? `${hitVal.toFixed(1)}%` : '—';
      const subText = b.requests > 0 ? (isEn ? `${Math.round(b.share_pct)}% calls` : `占 ${Math.round(b.share_pct)}%`) : '0%';
      parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + padT - 9).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textPrimary}">${topText}</text>`);
      parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 19).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textSecondary}">${escapeXml(psLabels[b.id] ?? b.id)}</text>`);
      parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 36).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="11.5" fill="${p.textMuted}">${escapeXml(subText)}</text>`);
    });
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: freshMint,
      heroPillBg: pillBg(freshMint),
      modeTag: isEn ? 'Context Size' : '上下文长度',
      legendItems: [{ label: isEn ? 'Cache hit rate by single-request context size' : '按单次上下文输入长度统计缓存命中率', color: psLegendTint }],
      chartSvg: parts.join(''),
    };
  }

  if (subMode === 1 && Array.isArray(data.by_model) && data.by_model.length > 0) {
    const models = data.by_model.slice(0, 5);
    const hasAnyWrite = models.some(m => (m.write_share_pct ?? 0) >= 0.5);
    const geminiPal = isDark ? ['#5AA2FF', '#38BDF8', '#22D3EE'] : ['#2F7CF6', '#0EA5E9', '#06B6D4'];
    const claudePal = isDark ? ['#EC9678', '#A78BFA', '#FBBF24'] : ['#D97757', '#8B5CF6', '#F59E0B'];
    const openaiPal = isDark ? ['#34D399', '#2DD4BF'] : ['#10B981', '#14B8A6'];
    const otherPal = isDark ? ['#818CF8', '#F472B6', freshMint] : ['#6366F1', '#EC4899', freshMint];
    const famSlot: Record<string, number> = {};
    const seenFamilies: string[] = [];
    const pickFamilyColor = (rawModel: string, displayName: string): string => {
      const k = `${rawModel} ${displayName}`.toLowerCase();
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
      if (!seenFamilies.includes(fam)) seenFamilies.push(fam);
      return pal[slot % pal.length]!;
    };

    const overallHit = typeof data.overall_hit_rate_pct === 'number' ? data.overall_hit_rate_pct : 0;
    const hasRef = overallHit > 5 && overallHit < 99.5;
    const padX = 12;
    const topReserve = hasRef ? 24 : 8;
    const barW = w - padX * 2;
    const rowH = Math.min(54, Math.max(40, (h - topReserve - 8) / Math.max(1, models.length)));
    const parts: string[] = [];

    models.forEach((m, idx) => {
      const ry = y + topReserve + idx * rowH;
      const rate = Math.max(0, Math.min(100, m.hit_rate_pct));
      const writePct = Math.max(0, Math.min(100 - rate, m.write_share_pct ?? 0));
      const famCol = pickFamilyColor(m.model, m.display_name);
      const opacity = m.low_sample ? 0.58 : 1;
      const clipId = `gb-cache-hbar-${uid}-${idx}`;
      const trackY = ry + 24;
      const trackH = 11;

      parts.push(`<circle cx="${(x + padX + 5).toFixed(1)}" cy="${(ry + 11).toFixed(1)}" r="4.5" fill="${famCol}" opacity="${opacity}" />`);
      parts.push(`<text x="${(x + padX + 17).toFixed(1)}" y="${(ry + 15.5).toFixed(1)}" font-family="${SANS_FONT}" font-size="14.5" font-weight="600" fill="${m.low_sample ? p.textSecondary : p.textPrimary}">${escapeXml(truncateVisual(m.display_name || m.model, 34))}</text>`);
      parts.push(`<text x="${(x + padX + barW).toFixed(1)}" y="${(ry + 15.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="14.5" font-weight="700" fill="${p.textPrimary}">${rate.toFixed(1)}%</text>`);

      parts.push(`<defs><clipPath id="${clipId}"><rect x="${(x + padX).toFixed(1)}" y="${trackY.toFixed(1)}" width="${barW.toFixed(1)}" height="${trackH}" rx="5.5" /></clipPath></defs>`);
      parts.push(`<rect x="${(x + padX).toFixed(1)}" y="${trackY.toFixed(1)}" width="${barW.toFixed(1)}" height="${trackH}" rx="5.5" fill="${p.grid}" fill-opacity="0.72" />`);
      const segs: string[] = [];
      let cx = x + padX;
      if (rate > 0.1) {
        const sw = Math.max(4, (rate / 100) * barW);
        segs.push(`<rect x="${cx.toFixed(1)}" y="${trackY.toFixed(1)}" width="${sw.toFixed(1)}" height="${trackH}" fill="${famCol}" opacity="${opacity}" />`);
        cx += sw;
      }
      if (writePct >= 0.5) {
        const sw = Math.max(2, (writePct / 100) * barW);
        segs.push(`<rect x="${(cx + 1.5).toFixed(1)}" y="${trackY.toFixed(1)}" width="${Math.max(1.5, sw - 1.5).toFixed(1)}" height="${trackH}" fill="${softAmber}" fill-opacity="${(0.86 * opacity).toFixed(2)}" />`);
      }
      parts.push(`<g clip-path="url(#${clipId})">${segs.join('')}</g>`);
    });

    if (hasRef) {
      const rx = x + padX + (overallHit / 100) * barW;
      const refLabel = isEn ? `Avg ${overallHit.toFixed(1)}%` : `均值 ${overallHit.toFixed(1)}%`;
      const refTop = y + topReserve - 2;
      const refBottom = y + topReserve + models.length * rowH - 6;
      const textAnchor = overallHit > 82 ? 'end' : overallHit < 18 ? 'start' : 'middle';
      const labelX = overallHit > 82 ? x + padX + barW : overallHit < 18 ? x + padX : rx;
      parts.push(`<line x1="${rx.toFixed(1)}" y1="${refTop.toFixed(1)}" x2="${rx.toFixed(1)}" y2="${refBottom.toFixed(1)}" stroke="${p.emerald}" stroke-width="1.4" stroke-dasharray="4 4" opacity="0.82" />`);
      parts.push(`<text x="${labelX.toFixed(1)}" y="${(y + 15).toFixed(1)}" text-anchor="${textAnchor}" font-family="${MONO_FONT}" font-size="12" font-weight="600" fill="${p.emerald}">${escapeXml(refLabel)}</text>`);
    }

    const legendItems: Array<{ label: string; color: string }> = [];
    for (const fam of seenFamilies) {
      if (fam === 'gemini') legendItems.push({ label: 'Gemini', color: geminiPal[0]! });
      else if (fam === 'claude') legendItems.push({ label: 'Claude', color: claudePal[0]! });
      else if (fam === 'openai') legendItems.push({ label: 'OpenAI', color: openaiPal[0]! });
      else legendItems.push({ label: isEn ? 'Cached Read' : '缓存命中', color: otherPal[0]! });
    }
    if (legendItems.length === 0) {
      legendItems.push({ label: isEn ? 'Cached Read' : '缓存命中', color: freshMint });
    }
    if (hasAnyWrite) {
      legendItems.push({ label: isEn ? 'Cache Write' : '缓存写入', color: softAmber });
    }
    legendItems.push({ label: isEn ? 'Uncached Input' : '未命中输入', color: p.grid });

    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: freshMint,
      heroPillBg: pillBg(freshMint),
      modeTag: isEn ? 'By Model' : '模型对比',
      legendItems,
      chartSvg: parts.join(''),
    };
  }
  const minRate = data.buckets.length > 0 ? Math.min(...data.buckets.map(b => b.hit_rate_pct)) : 0;
  const adaptiveMin = minRate >= 50 ? 50 : 0;
  return {
    heroValue: card.headline_value || '—',
    heroPill: card.headline_unit || '',
    heroTint: teal,
    heroPillBg: pillBg(teal),
    modeTag: isEn ? 'Stability Trend' : '稳定性趋势',
    legendItems: [
      { label: isEn ? 'Hit Rate Trend' : '命中率走势', color: teal },
      { label: isEn ? '≥75% Healthy Zone' : '≥75% 高复用区', color: emeraldBar },
    ],
    chartSvg: renderLineChartSvg({
      x, y, w, h, p,
      points: data.buckets.map(b => ({ label: b.label, value: b.hit_rate_pct })),
      stroke: teal,
      areaGradId: `gb-area-emerald-${uid}`,
      valueFormatter: v => `${Math.round(v)}%`,
      referenceLine: { value: 75, label: isEn ? '75% Target' : '75% 基线' },
      targetZoneMin: 75,
      forcePercent: true,
      minValOverride: adaptiveMin,
    }),
  };
}

export function buildQuotaValueVisual(
  report: InsightsReport,
  subMode: number,
  layout: CardVisualLayout,
): CardExportSpec {
  const { x, y, w, h, p, isEn, uid, colors } = layout;
  const { blue, orange, pillBg } = colors;
  const card = report.cards.quota_value;
  const data: QuotaValueCardData = card.data;
  const targetIdx = Math.min(Math.max(0, subMode), Math.max(0, data.series.length - 1));
  const series = data.series[targetIdx];
  const summary = Array.isArray(data.series_summaries) ? data.series_summaries[targetIdx] : undefined;
  if (data.status === 'ready' && series && series.points.length > 0) {
    // E08: Exclude null and severely partial (<50% priced) USD points; fall back to implied_full_tokens when unpriced
    const usdPts = series.points.filter(
      pt => pt.implied_full_usd !== null && (!pt.is_partial_pricing || pt.priced_token_pct >= 50),
    );
    const useUsdSeries = usdPts.length > 0;
    const tokPts = useUsdSeries ? [] : series.points.filter(pt => pt.implied_full_tokens > 0);
    const activePts = useUsdSeries ? usdPts : tokPts;
    const hasRough = activePts.some(pt => pt.is_rough || (useUsdSeries && pt.is_partial_pricing));
    const legendItems: Array<{ label: string; color: string; hollow?: boolean }> = [
      {
        label: useUsdSeries
          ? (isEn ? 'Implied Full Quota Value (USD)' : '满额等效 API 价值（USD）')
          : (isEn ? 'Implied Full Quota (Tokens)' : '满额等效容量（Tokens）'),
        color: blue,
      },
    ];
    if (hasRough) {
      legendItems.push({ label: isEn ? 'Early Sample Estimate' : '轻样本粗估', color: orange, hollow: true });
    }
    const safePoolName = sanitizePosterPublicLabel(series.pool_display_name, 'Quota Pool');
    const safeTier = series.subscription_tier ? sanitizePosterPublicLabel(series.subscription_tier, 'CUSTOM') : '';
    const modeTier = safeTier ? ` · ${safeTier}` : '';
    const seriesTag = data.series.length > 1 ? `${safePoolName} · ${series.window_kind}${modeTier}` : '';
    const allEnvTag = data.scope_ignores_env_filter
      ? pt(report.meta.locale, 'insights.quota_value.scope_all_env_badge', isEn ? 'All Environments (Account)' : '账号全环境')
      : '';
    const modeTag = [seriesTag, allEnvTag].filter(Boolean).join(' · ') || undefined;
    return {
      heroValue: summary?.headline_value
        || (series.avg_implied_full_usd !== null ? formatPosterUsd(series.avg_implied_full_usd) : (card.headline_value || '—')),
      heroPill: summary?.badge || summary?.headline_unit || card.badge || card.headline_unit || '',
      heroTint: blue,
      heroPillBg: pillBg(blue),
      modeTag,
      legendItems,
      chartSvg: renderLineChartSvg({
        x, y, w, h, p,
        points: useUsdSeries
          ? usdPts.map(pt => ({
              label: pt.date_label,
              value: pt.implied_full_usd!,
              rough: pt.is_rough || pt.is_partial_pricing,
            }))
          : tokPts.map(pt => ({
              label: pt.date_label,
              value: pt.implied_full_tokens,
              rough: pt.is_rough,
            })),
        stroke: blue,
        areaGradId: `gb-area-blue-${uid}`,
        valueFormatter: useUsdSeries ? (v => formatPosterUsd(v, true)) : (v => formatCompactTokens(v)),
        referenceLine: useUsdSeries && series.avg_implied_full_usd !== null
          ? { value: series.avg_implied_full_usd, label: `${isEn ? 'Avg' : '均值'} ${formatPosterUsd(series.avg_implied_full_usd)}` }
          : undefined,
      }),
    };
  }
  const valid = data.valid_cycle_count;
  const cx = x + w / 2;
  const trackW = Math.min(460, w - 120);
  const trackX = cx - trackW / 2;
  const trackY = y + h / 2 - 4;
  const segW = (trackW - 14) / 2;
  const progSvg = [
    `<text x="${cx}" y="${y + 62}" text-anchor="middle" font-family="${SANS_FONT}" font-size="20" font-weight="700" fill="${p.textPrimary}">${escapeXml(isEn ? 'Auto-calibrating quota value' : '自动校准周期价值中')}</text>`,
    ...[0, 1].map(idx => {
      const sx = trackX + idx * (segW + 14);
      const filled = idx < valid;
      return [
        `<rect x="${sx}" y="${trackY}" width="${segW}" height="12" rx="6" fill="${filled ? blue : p.grid}" />`,
        `<text x="${sx + segW / 2}" y="${trackY + 34}" text-anchor="middle" font-family="${MONO_FONT}" font-size="14" font-weight="600" fill="${p.textSecondary}">${escapeXml(isEn ? `Cycle ${idx + 1}` : `周期 ${idx + 1}`)}</text>`,
      ].join('');
    }),
    `<text x="${cx}" y="${y + h - 34}" text-anchor="middle" font-family="${SANS_FONT}" font-size="14" fill="${p.textSecondary}">${escapeXml(isEn ? 'Passively snapshots cycles ≥ 10% usage; unlocks curve at 2 cycles.' : '单周期配额消耗满 10% 时自动静默记录快照；满 2 个有效周期后解锁曲线。')}</text>`,
  ].join('');
  const collectingAllEnvTag = data.scope_ignores_env_filter
    ? pt(report.meta.locale, 'insights.quota_value.scope_all_env_badge', isEn ? 'All Environments (Account)' : '账号全环境')
    : undefined;
  return {
    heroValue: `${valid} / 2`,
    heroPill: isEn ? 'cycles' : '个周期',
    heroTint: blue,
    heroPillBg: pillBg(blue),
    modeTag: collectingAllEnvTag,
    legendItems: [],
    fallbackLegendText: isEn ? 'Passive local calibration · Zero extra requests' : '被动本地校准 · 零额外请求',
    chartSvg: progSvg,
  };
}
