import {
  formatTaskDurationCompact,
  type CodingRhythmCardData,
  type DevProfileCardData,
  type InsightsReport,
  type SessionDepthCardData,
  type TokenVelocityCardData,
} from '../usage-insights.js';
import {
  escapeXml,
  estimateTextWidthPx,
  sanitizePosterPublicModelLabel,
  truncateVisual,
} from './text-layout.js';
import {
  computeNiceAxisMax,
  MONO_FONT,
  renderHorizontalRows,
  renderLineChartSvg,
  SANS_FONT,
  type CardExportSpec,
  type CardVisualLayout,
} from './card-primitives.js';

export function buildCodingRhythmVisual(
  report: InsightsReport,
  subMode: number,
  layout: CardVisualLayout,
): CardExportSpec {
  const { x, y, w, h, p, isDark, isEn, colors } = layout;
  const { blue, pillBg } = colors;
  const card = report.cards.coding_rhythm;
  const data: CodingRhythmCardData = card.data;
  const peakHour = data.peak_hour;
  if (subMode === 2 && Array.isArray(data.daily) && data.daily.length > 0) {
    const dayLabels = isEn ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] : ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
    const byDate = new Map<string, { requests: number; tokens: number }>();
    const positives: number[] = [];
    const parsed: Date[] = [];
    for (const d of data.daily) {
      if (!d.date) continue;
      byDate.set(d.date, { requests: d.requests, tokens: d.tokens });
      if (d.requests > 0) positives.push(d.requests);
      const dt = new Date(`${d.date}T00:00:00`);
      if (!Number.isNaN(dt.getTime())) parsed.push(dt);
    }
    positives.sort((a, b) => a - b);
    parsed.sort((a, b) => a.getTime() - b.getTime());
    const q = (frac: number) => positives.length > 0 ? positives[Math.min(positives.length - 1, Math.floor((positives.length - 1) * frac))]! : 1;
    const th = [q(0.25), q(0.5), q(0.75)];
    const lvlOp = (v: number) => v <= 0 ? 0 : (v <= th[0]! ? 0.26 : v <= th[1]! ? 0.48 : v <= th[2]! ? 0.72 : 0.96);
    const fmtIso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const parts: string[] = [];
    if (parsed.length > 0) {
      const minDate = parsed[0]!;
      const maxDate = parsed[parsed.length - 1]!;
      const spanDays = Math.max(1, Math.round((maxDate.getTime() - minDate.getTime()) / 86_400_000));
      if (spanDays <= 35) {
        const minDowMon = (minDate.getDay() + 6) % 7;
        const maxDowMon = (maxDate.getDay() + 6) % 7;
        const gStart = new Date(minDate);
        gStart.setDate(minDate.getDate() - minDowMon);
        const gEnd = new Date(maxDate);
        gEnd.setDate(maxDate.getDate() + (6 - maxDowMon));
        const rows = Math.max(1, Math.min(6, Math.ceil((Math.round((gEnd.getTime() - gStart.getTime()) / 86_400_000) + 1) / 7)));
        const gap = 8;
        const headerH = 26;
        const cellW = (w - gap * 6) / 7;
        const cellH = Math.min(44, (h - headerH - gap * (rows - 1)) / rows);
        for (let c = 0; c < 7; c++) {
          const cx = x + c * (cellW + gap) + cellW / 2;
          parts.push(`<text x="${cx.toFixed(1)}" y="${(y + 16).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textMuted}">${dayLabels[c]}</text>`);
        }
        let seenFirst = false;
        for (let r = 0; r < rows; r++) {
          const cy = y + headerH + r * (cellH + gap);
          for (let c = 0; c < 7; c++) {
            const dt = new Date(gStart);
            dt.setDate(gStart.getDate() + r * 7 + c);
            if (dt.getTime() < minDate.getTime() || dt.getTime() > maxDate.getTime()) continue;
            const iso = fmtIso(dt);
            const reqs = byDate.get(iso)?.requests ?? 0;
            const op = lvlOp(reqs);
            const cx = x + c * (cellW + gap);
            parts.push(`<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="8" fill="${op > 0 ? blue : p.grid}" fill-opacity="${op > 0 ? op.toFixed(2) : '1'}" />`);
            const dn = dt.getDate();
            const lbl = (!seenFirst || dn === 1) ? `${dt.getMonth() + 1}/${dn}` : String(dn);
            seenFirst = true;
            const textFill = op >= 0.7 ? '#FFFFFF' : (reqs > 0 ? p.textPrimary : p.textMuted);
            parts.push(`<text x="${(cx + cellW / 2).toFixed(1)}" y="${(cy + cellH / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="13.5" font-weight="${reqs > 0 ? '600' : '400'}" fill="${textFill}">${lbl}</text>`);
          }
        }
      } else {
        const minDowMon = (minDate.getDay() + 6) % 7;
        const endDowMon = (maxDate.getDay() + 6) % 7;
        const minMon = new Date(minDate); minMon.setDate(minDate.getDate() - minDowMon);
        const endMon = new Date(maxDate); endMon.setDate(maxDate.getDate() - endDowMon);
        const weeks = Math.max(6, Math.min(26, Math.round((endMon.getTime() - minMon.getTime()) / (7 * 86_400_000)) + 1));
        const gStart = new Date(endMon); gStart.setDate(endMon.getDate() - (weeks - 1) * 7);
        const padL = 50;
        const gap = 5;
        const cellW = (w - padL - gap * (weeks - 1)) / weeks;
        const cellH = Math.min(28, (h - 24 - gap * 6) / 7);
        for (const r of [0, 2, 4, 6]) {
          const cy = y + 6 + r * (cellH + gap);
          parts.push(`<text x="${x + 2}" y="${(cy + cellH * 0.68).toFixed(1)}" font-family="${SANS_FONT}" font-size="12.5" fill="${p.textMuted}">${dayLabels[r]}</text>`);
        }
        for (let wk = 0; wk < weeks; wk++) {
          const cx = x + padL + wk * (cellW + gap);
          for (let r = 0; r < 7; r++) {
            const dt = new Date(gStart); dt.setDate(gStart.getDate() + wk * 7 + r);
            if (dt.getTime() > maxDate.getTime()) continue;
            const reqs = byDate.get(fmtIso(dt))?.requests ?? 0;
            const op = lvlOp(reqs);
            const cy = y + 6 + r * (cellH + gap);
            parts.push(`<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="5" fill="${op > 0 ? blue : p.grid}" fill-opacity="${op > 0 ? op.toFixed(2) : '1'}" />`);
          }
        }
      }
    }
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.badge || card.headline_unit || '',
      heroTint: blue,
      heroPillBg: pillBg(blue),
      modeTag: isEn ? 'Calendar' : '活跃日历',
      legendItems: [],
      heatmapScale: { tint: blue, lowLabel: isEn ? 'Less' : '低活跃', highLabel: isEn ? 'More' : '高活跃' },
      chartSvg: parts.join(''),
    };
  }
  if (subMode === 1) {
    const hourly = data.hourly_requests ?? [];
    const padL = 56;
    const padR = 16;
    const padT = 16;
    const padB = 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const maxVal = computeNiceAxisMax(Math.max(1, ...hourly), 2);
    const parts: string[] = [];
    for (let i = 0; i <= 2; i++) {
      const gy = y + padT + (plotH * i) / 2;
      const gv = maxVal * (1 - i / 2);
      const isBase = i === 2;
      parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
      parts.push(`<text x="${x + padL - 10}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${Math.round(gv)}</text>`);
    }
    const slotW = plotW / Math.max(1, hourly.length);
    const barW = Math.max(8, Math.min(28, slotW * 0.62));
    const baseBottom = y + padT + plotH;
    const softBlue = isDark ? 'rgba(90,169,255,0.34)' : 'rgba(37,111,224,0.30)';
    hourly.forEach((val, hr) => {
      const bx = x + padL + hr * slotW + (slotW - barW) / 2;
      const bh = val > 0 ? Math.max(4, (val / maxVal) * plotH) : 0;
      const dist = peakHour !== null ? Math.min(Math.abs(hr - peakHour), 24 - Math.abs(hr - peakHour)) : 99;
      const isPeak = val > 0 && dist <= 1;
      if (bh > 0) {
        parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="5" fill="${isPeak ? blue : softBlue}" />`);
      }
      if (hr === 0 || hr === 23 || hr % 4 === 0) {
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${String(hr).padStart(2, '0')}</text>`);
      }
    });
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.badge || card.headline_unit || '',
      heroTint: blue,
      heroPillBg: pillBg(blue),
      modeTag: isEn ? '24h Spectrum' : '24h 节律',
      legendItems: [
        { label: isEn ? 'Peak Golden Hours' : '黄金高峰时段', color: blue },
        { label: isEn ? 'Regular Hours' : '常规活跃时段', color: softBlue },
      ],
      chartSvg: parts.join(''),
    };
  }

  // Unified Monday -> Sunday row order across macOS, Windows, and Posters
  const dowOrder = [1, 2, 3, 4, 5, 6, 0];
  const dayLabels = isEn ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] : ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const padL = 52;
  const padR = 8;
  const padT = 8;
  const padB = 28;
  const cellGap = 5;
  const cellW = (w - padL - padR - cellGap * 23) / 24;
  const cellH = Math.min(26, (h - padT - padB - cellGap * 6) / 7);
  let maxCell = 1;
  for (const row of data.heatmap_requests) {
    for (const v of row) if (v > maxCell) maxCell = v;
  }
  const parts: string[] = [];
  for (let rowIdx = 0; rowIdx < 7; rowIdx++) {
    const dow = dowOrder[rowIdx]!;
    const cy = y + padT + rowIdx * (cellH + cellGap);
    parts.push(`<text x="${x + 2}" y="${(cy + cellH * 0.68).toFixed(1)}" font-family="${SANS_FONT}" font-size="13" fill="${p.textMuted}">${dayLabels[rowIdx]}</text>`);
    for (let hr = 0; hr < 24; hr++) {
      const cx = x + padL + hr * (cellW + cellGap);
      const val = data.heatmap_requests[dow]?.[hr] ?? 0;
      const ratio = val > 0 ? Math.min(1, val / maxCell) : 0;
      const fill = ratio === 0 ? p.grid : blue;
      const opacity = ratio === 0 ? 1 : (0.22 + ratio * 0.78);
      parts.push(`<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="5" fill="${fill}" fill-opacity="${opacity.toFixed(2)}" />`);
    }
  }
  for (const hr of [0, 4, 8, 12, 16, 20, 23]) {
    const cx = x + padL + hr * (cellW + cellGap) + cellW / 2;
    const ly = y + padT + 7 * (cellH + cellGap) + 16;
    parts.push(`<text x="${cx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${String(hr).padStart(2, '0')}</text>`);
  }
  return {
    heroValue: card.headline_value || '—',
    heroPill: card.badge || card.headline_unit || '',
    heroTint: blue,
    heroPillBg: pillBg(blue),
    modeTag: isEn ? 'Heatmap' : '作息热力',
    legendItems: [],
    heatmapScale: { tint: blue, lowLabel: isEn ? 'Less' : '低活跃', highLabel: isEn ? 'More' : '高活跃' },
    chartSvg: parts.join(''),
  };
}

export function buildTokenVelocityVisual(
  report: InsightsReport,
  subMode: number,
  layout: CardVisualLayout,
): CardExportSpec {
  const { x, y, w, h, p, isDark, isEn, uid, colors } = layout;
  const { blue, emerald, indigo, orange, purple, mutedGray, pillBg } = colors;
  const card = report.cards.token_velocity;
  const data: TokenVelocityCardData = card.data;
  const isTtft = subMode === 2;
  if (subMode === 0 && Array.isArray(data.by_model) && data.by_model.length > 0) {
    const freshMint = isDark ? '#36D3BA' : '#12A594';
    const rose = isDark ? '#F47B97' : '#D95B7A';
    const scatterPalette = [blue, indigo, emerald, freshMint, orange, purple, rose, mutedGray];
    const isPositiveFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
    const scatterPts = data.by_model
      .slice(0, 8)
      .filter(m => isPositiveFinite(m.avg_tps) && isPositiveFinite(m.median_ttft_sec))
      .map((m, idx) => ({
        label: m.short_name || m.display_name,
        tps: m.avg_tps as number,
        ttft: m.median_ttft_sec as number,
        samples: Math.max(1, m.sample_count || 1),
        color: scatterPalette[idx % scatterPalette.length]!,
      }));
    if (scatterPts.length >= 2) {
      const padL = 56;
      const padR = 24;
      const padT = 18;
      const padB = 34;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const maxTtft = computeNiceAxisMax(Math.max(0.6, Math.max(...scatterPts.map(pt => pt.ttft)) * 1.12), 2);
      const maxTps = computeNiceAxisMax(Math.max(10, Math.max(...scatterPts.map(pt => pt.tps)) * 1.10), 2);
      const maxSamples = Math.max(1, ...scatterPts.map(pt => pt.samples));
      const logMax = Math.log10(maxSamples + 9);
      const parts: string[] = [
        `<rect x="${x + padL}" y="${y + padT}" width="${(plotW / 2).toFixed(1)}" height="${(plotH / 2).toFixed(1)}" rx="10" fill="${emerald}" fill-opacity="0.06" />`,
        `<text x="${x + padL + 10}" y="${y + padT + 18}" font-family="${SANS_FONT}" font-size="12" font-weight="600" fill="${emerald}" fill-opacity="0.82">${escapeXml(isEn ? 'Fast & Snappy' : '快响高速')}</text>`,
      ];
      for (let i = 0; i <= 2; i++) {
        const gy = y + padT + (plotH * i) / 2;
        const gv = Math.round(maxTps * (1 - i / 2));
        const isBase = i === 2;
        parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.1 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
        parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}</text>`);
        const gx = x + padL + (plotW * i) / 2;
        if (i > 0) {
          parts.push(`<line x1="${gx.toFixed(1)}" y1="${y + padT}" x2="${gx.toFixed(1)}" y2="${y + padT + plotH}" stroke="${p.grid}" stroke-width="1" stroke-dasharray="4 5" />`);
        }
        const xLbl = i === 0 ? '0s' : `${(maxTtft * (i / 2)).toFixed(1)}s`;
        parts.push(`<text x="${gx.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="${i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${xLbl}</text>`);
      }
      const bubbles = scatterPts.map((pt, idx) => {
        const px = x + padL + Math.max(0.04, Math.min(0.96, pt.ttft / maxTtft)) * plotW;
        const py = y + padT + plotH - Math.max(0.10, Math.min(0.91, pt.tps / maxTps)) * plotH;
        const norm = logMax > 1 ? Math.max(0, Math.min(1, (Math.log10(pt.samples + 9) - 1) / (logMax - 1))) : 0.5;
        const r = 10 + 13 * norm;
        return { ...pt, idx, px, py, r };
      });
      [...bubbles].sort((a, b) => b.r - a.r).forEach(b => {
        parts.push(`<circle cx="${b.px.toFixed(1)}" cy="${b.py.toFixed(1)}" r="${b.r.toFixed(1)}" fill="${b.color}" fill-opacity="0.20" stroke="${b.color}" stroke-opacity="0.85" stroke-width="1.8" />`);
      });
      const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
      const dirs: Array<[number, number]> = [[1, 0], [-1, 0], [0, -1], [0, 1], [0.85, -0.85], [-0.85, -0.85], [0.85, 0.85], [-0.85, 0.85]];
      [...bubbles].sort((a, b) => b.samples - a.samples).forEach(b => {
        const lbl = truncateVisual(b.label, 16);
        const pillW = Math.ceil(estimateTextWidthPx(lbl, 12.5, 600) + 24);
        const pillH = 22;
        let best: { x: number; y: number; w: number; h: number } | null = null;
        let bestPen = Infinity;
        for (const [ri, dist] of [b.r + 7, b.r + 20, b.r + 34].entries()) {
          for (const [dx, dy] of dirs) {
            const ax = b.px + dx * dist;
            const ay = b.py + dy * dist;
            const rx = dx > 0.2 ? ax : dx < -0.2 ? ax - pillW : ax - pillW / 2;
            const ry = dy > 0.2 ? ay : dy < -0.2 ? ay - pillH : ay - pillH / 2;
            const cx = Math.max(x + padL + 2, Math.min(x + padL + plotW - pillW - 2, rx));
            const cy = Math.max(y + padT + 2, Math.min(y + padT + plotH - pillH - 2, ry));
            let pen = ri * 14;
            for (const prev of placed) {
              const ox = Math.min(cx + pillW, prev.x + prev.w + 3) - Math.max(cx, prev.x - 3);
              const oy = Math.min(cy + pillH, prev.y + prev.h + 3) - Math.max(cy, prev.y - 3);
              if (ox > 0 && oy > 0) pen += 2000 + ox * oy;
            }
            for (const ob of bubbles) {
              const ox = Math.min(cx + pillW, ob.px + ob.r + 2) - Math.max(cx, ob.px - ob.r - 2);
              const oy = Math.min(cy + pillH, ob.py + ob.r + 2) - Math.max(cy, ob.py - ob.r - 2);
              if (ox > 0 && oy > 0) pen += (ob.idx === b.idx ? 900 : 480) + ox * oy;
            }
            if (pen < bestPen) { bestPen = pen; best = { x: cx, y: cy, w: pillW, h: pillH }; if (pen === 0) break; }
          }
          if (bestPen === 0) break;
        }
        if (!best) return;
        placed.push(best);
        const nx = Math.max(best.x, Math.min(best.x + best.w, b.px));
        const ny = Math.max(best.y, Math.min(best.y + best.h, b.py));
        const d = Math.hypot(nx - b.px, ny - b.py);
        if (d - b.r > 5 && d > 0.01) {
          const x1 = b.px + ((nx - b.px) / d) * (b.r + 2);
          const y1 = b.py + ((ny - b.py) / d) * (b.r + 2);
          parts.push(`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" stroke="${b.color}" stroke-opacity="0.45" stroke-width="1.1" />`);
        }
        parts.push(`<rect x="${best.x.toFixed(1)}" y="${best.y.toFixed(1)}" width="${best.w}" height="${best.h}" rx="${best.h / 2}" fill="${p.surface}" fill-opacity="0.92" stroke="${p.border}" stroke-width="1" />`);
        parts.push(`<circle cx="${(best.x + 10).toFixed(1)}" cy="${(best.y + best.h / 2).toFixed(1)}" r="3.2" fill="${b.color}" />`);
        parts.push(`<text x="${(best.x + 18).toFixed(1)}" y="${(best.y + best.h / 2).toFixed(1)}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="12.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(lbl)}</text>`);
      });
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: orange,
        heroPillBg: pillBg(orange),
        modeTag: isEn ? 'By Model' : '模型测速',
        legendItems: [],
        fallbackLegendText: isEn ? 'X: Median TTFT (left is faster) · Y: Throughput (higher is faster) · Size: samples' : '横轴：首字延迟（越左越快） · 纵轴：输出速率（越高越快） · 气泡大小：样本量',
        chartSvg: parts.join(''),
      };
    }
    const validModels = data.by_model.slice(0, 5).filter(
      (m): m is typeof m & { avg_tps: number } => typeof m.avg_tps === 'number' && Number.isFinite(m.avg_tps) && m.avg_tps > 0,
    );
    const maxTps = Math.max(1, ...validModels.map(m => m.avg_tps));
    const orangeAlphas = [1.0, 0.76, 0.58, 0.44, 0.34];
    const items = validModels.map((m, idx) => {
      const a = orangeAlphas[idx] ?? 0.34;
      const barColor = isDark ? `rgba(240,169,75,${a})` : `rgba(192,115,24,${a})`;
      return {
        label: m.display_name,
        sharePct: (m.avg_tps / maxTps) * 100,
        rightText: `${m.avg_tps.toFixed(1)} tok/s`,
        color: barColor,
      };
    });
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: orange,
      heroPillBg: pillBg(orange),
      modeTag: isEn ? 'By Model' : '模型测速',
      legendItems: [{ label: isEn ? 'Output Throughput (tok/s)' : '输出速率排行（tok/s）', color: orange }],
      chartSvg: items.length > 0
        ? renderHorizontalRows(layout, items)
        : `<text x="${layout.x + layout.w / 2}" y="${layout.y + layout.h / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" fill="${p.textMuted}">—</text>`,
    };
  }
  const isPositiveMetric = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
  const pts = data.buckets
    .filter(b => isPositiveMetric(isTtft ? b.median_ttft_sec : b.avg_tps))
    .map(b => ({ label: b.label, value: (isTtft ? b.median_ttft_sec : b.avg_tps) as number }));
  const hasValidTtft = isPositiveMetric(data.median_ttft_sec);
  const hasValidTps = isPositiveMetric(data.avg_tps);
  return {
    heroValue: isTtft && hasValidTtft ? `${data.median_ttft_sec!.toFixed(2)}s` : (card.headline_value || '—'),
    heroPill: isTtft ? (isEn ? 'Median TTFT' : '中位首字延迟') : (card.headline_unit || ''),
    heroTint: orange,
    heroPillBg: pillBg(orange),
    modeTag: isTtft ? (isEn ? 'TTFT Trend' : '首字延迟') : (isEn ? 'Throughput' : '速率走势'),
    legendItems: [{
      label: isTtft
        ? (isEn ? 'Median TTFT Trend (s · Lower is faster)' : '首字延迟走势（秒 · 越低响应越快）')
        : (isEn ? 'Output Throughput Trend (tok/s)' : '加权输出速率走势（tok/s）'),
      color: isTtft ? orange : blue,
    }],
    chartSvg: renderLineChartSvg({
      x, y, w, h, p,
      points: pts,
      stroke: isTtft ? orange : blue,
      // Fix: TTFT orange curve now uses matching amber area gradient instead of blue
      areaGradId: isTtft ? `gb-area-amber-${uid}` : `gb-area-blue-${uid}`,
      valueFormatter: v => isTtft ? `${v.toFixed(1)}s` : `${Math.round(v)}`,
      referenceLine: isTtft
        ? (hasValidTtft ? { value: data.median_ttft_sec!, label: `${isEn ? 'Median' : '中位'} ${data.median_ttft_sec!.toFixed(2)}s` } : undefined)
        : (hasValidTps ? { value: data.avg_tps!, label: `${isEn ? 'Avg' : '均值'} ${data.avg_tps!.toFixed(1)}` } : undefined),
    }),
  };
}

export function buildSessionDepthVisual(
  report: InsightsReport,
  subMode: number,
  layout: CardVisualLayout,
): CardExportSpec {
  const { x, y, w, h, p, isDark, isEn, colors } = layout;
  const { blue, purple, pillBg } = colors;
  const card = report.cards.session_depth;
  const data: SessionDepthCardData = card.data;
  if (subMode === 2 && Array.isArray(data.top_tasks) && data.top_tasks.length > 0) {
    const tasks = data.top_tasks.slice(0, 5);
    const maxDur = Math.max(1, ...tasks.map(t => t.duration_sec));
    const padL = 256;
    const padR = 196;
    const padT = 16;
    const padB = 22;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const rowH = Math.min(48, Math.floor(plotH / tasks.length));
    const startY = y + padT + Math.max(0, Math.floor((plotH - rowH * tasks.length) / 2));
    const parts: string[] = [];

    tasks.forEach((task, idx) => {
      const midY = startY + idx * rowH + rowH / 2;
      const barH = 14;
      const barW = Math.max(12, Math.round((Math.max(0, task.duration_sec) / maxDur) * plotW));
      const modelLabel = sanitizePosterPublicModelLabel(task.top_model || '', 'AI');
      const shortDate = task.date && task.date.length >= 10 ? task.date.slice(5) : (task.date || '');
      const leftText = shortDate ? `${shortDate} · ${modelLabel}` : modelLabel;
      const stepsTxt = isEn
        ? `${task.llm_steps} ${task.llm_steps === 1 ? 'step' : 'steps'}`
        : `${task.llm_steps} 步`;
      const rightText = `${formatTaskDurationCompact(task.duration_sec)} · ${stepsTxt}`;
      const op = idx === 0 ? '0.96' : idx === 1 ? '0.78' : '0.58';

      parts.push(`<text x="${x + 6}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="14.5" font-weight="${idx === 0 ? 700 : 600}" fill="${idx === 0 ? p.textPrimary : p.textSecondary}">${escapeXml(truncateVisual(leftText, 28))}</text>`);
      parts.push(`<rect x="${x + padL}" y="${(midY - barH / 2).toFixed(1)}" width="${plotW}" height="${barH}" rx="7" fill="${p.grid}" fill-opacity="0.55" />`);
      parts.push(`<rect x="${x + padL}" y="${(midY - barH / 2).toFixed(1)}" width="${barW}" height="${barH}" rx="7" fill="${purple}" fill-opacity="${op}" />`);
      parts.push(`<text x="${x + w - 6}" y="${(midY + 5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="13.5" font-weight="${idx === 0 ? 800 : 600}" fill="${idx === 0 ? purple : p.textSecondary}">${escapeXml(rightText)}</text>`);
    });

    return {
      heroValue: formatTaskDurationCompact(tasks[0]!.duration_sec),
      heroPill: isEn ? 'Longest Turn' : '单轮最长执行',
      heroTint: purple,
      heroPillBg: pillBg(purple),
      modeTag: isEn ? 'Longest Tasks' : '最长任务',
      legendItems: [
        { label: isEn ? 'Active Turn Duration (Model + Tools)' : '单轮有效执行时长（模型 + 工具）', color: purple },
      ],
      chartSvg: parts.join(''),
    };
  }
  if (subMode === 1 && Array.isArray(data.by_model) && data.by_model.length > 0) {
    const models = data.by_model.slice(0, 5);
    const padL = 220;
    const padR = 148;
    const padT = 12;
    const padB = 30;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const maxP90 = computeNiceAxisMax(Math.max(1, ...models.map(m => Math.max(m.p90_turns, m.median_turns, m.avg_turns))), 2);
    const rowH = Math.min(46, Math.floor(plotH / models.length));
    const startY = y + padT + Math.max(0, Math.floor((plotH - rowH * models.length) / 2));
    const parts: string[] = [];

    for (let i = 0; i <= 2; i++) {
      const gx = x + padL + (plotW * i) / 2;
      const val = Math.round(maxP90 * (i / 2));
      parts.push(`<line x1="${gx.toFixed(1)}" y1="${y + padT}" x2="${gx.toFixed(1)}" y2="${y + padT + plotH}" stroke="${i === 0 ? p.borderStrong : p.grid}" stroke-width="${i === 0 ? 1.2 : 1}"${i === 0 ? '' : ' stroke-dasharray="4 5"'} />`);
      const suffix = i === 2 && !isEn ? '步' : '';
      parts.push(`<text x="${gx.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="${i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${val}${suffix}</text>`);
    }

    models.forEach((m, idx) => {
      const midY = startY + idx * rowH + rowH / 2;
      const p50 = m.median_turns > 0 ? m.median_turns : m.avg_turns;
      const p90 = Math.max(p50, m.p90_turns);
      const x50 = x + padL + Math.max(0, Math.min(1, p50 / maxP90)) * plotW;
      const x90 = x + padL + Math.max(0, Math.min(1, p90 / maxP90)) * plotW;
      parts.push(`<text x="${x + 6}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="14.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(m.display_name || m.model, 22))}</text>`);
      parts.push(`<rect x="${x + padL}" y="${(midY - 0.75).toFixed(1)}" width="${plotW}" height="1.5" rx="0.75" fill="${p.grid}" />`);
      if (x90 - x50 > 2) {
        parts.push(`<rect x="${x50.toFixed(1)}" y="${(midY - 4).toFixed(1)}" width="${(x90 - x50).toFixed(1)}" height="8" rx="4" fill="${p.surface}" />`);
        parts.push(`<rect x="${x50.toFixed(1)}" y="${(midY - 4).toFixed(1)}" width="${(x90 - x50).toFixed(1)}" height="8" rx="4" fill="${purple}" fill-opacity="0.36" />`);
        parts.push(`<circle cx="${x90.toFixed(1)}" cy="${midY.toFixed(1)}" r="5.5" fill="${p.surface}" stroke="${purple}" stroke-width="2.4" />`);
      }
      parts.push(`<circle cx="${x50.toFixed(1)}" cy="${midY.toFixed(1)}" r="6" fill="${purple}" stroke="${p.surface}" stroke-width="1.8" />`);
      const rightText = p90 > p50 + 0.4 ? `P50 ${Math.round(p50)} · P90 ${Math.round(p90)}` : `${Math.round(p50)}`;
      parts.push(`<text x="${x + w - 6}" y="${(midY + 5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textSecondary}">${escapeXml(rightText)}</text>`);
    });

    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: purple,
      heroPillBg: pillBg(purple),
      modeTag: isEn ? 'By Model' : '按模型深潜',
      legendItems: [
        { label: isEn ? 'Median (P50)' : '中位步数 (P50)', color: purple },
        { label: isEn ? 'Deep Ceiling (P90)' : '深潜上限 (P90)', color: purple, hollow: true },
      ],
      chartSvg: parts.join(''),
    };
  }

  const labels: Record<string, string> = isEn
    ? { short: 'Quick (1–5)', medium: 'Standard (6–20)', long: 'Deep (21–60)', deep: 'Extended (61+)' }
    : { short: '短问 1–5 步', medium: '常规 6–20 步', long: '深谈 21–60 步', deep: '深潜 61+ 步' };
  const purpleRamp = isDark
    ? ['rgba(185,131,255,0.34)', 'rgba(185,131,255,0.56)', 'rgba(185,131,255,0.78)', 'rgba(185,131,255,0.96)']
    : ['rgba(124,58,237,0.28)', 'rgba(124,58,237,0.52)', 'rgba(124,58,237,0.76)', 'rgba(124,58,237,0.95)'];
  const env = data.environment_share;
  const activeSsh = env.has_ssh && env.ssh_share_pct > 0.05;
  const padL = 54;
  const padR = 20;
  const padT = 24;
  const padB = activeSsh ? 72 : 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const maxPct = computeNiceAxisMax(Math.max(10, ...data.distribution.map(d => d.share_pct)), 2);
  const parts: string[] = [];

  for (let i = 0; i <= 2; i++) {
    const gy = y + padT + (plotH * i) / 2;
    const gv = Math.round(maxPct * (1 - i / 2));
    const isBase = i === 2;
    parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
    parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
  }

  const hasAnyDist = data.distribution.some(d => d.sessions > 0 || d.share_pct > 0);
  if (hasAnyDist) {
    const count = Math.max(1, data.distribution.length);
    const slotW = plotW / count;
    const barW = Math.min(96, slotW * 0.48);
    const baseBottom = y + padT + plotH;
    data.distribution.forEach((d, idx) => {
      const bx = x + padL + idx * slotW + (slotW - barW) / 2;
      const bh = d.share_pct > 0 ? Math.max(6, (d.share_pct / maxPct) * plotH) : 0;
      const fill = purpleRamp[idx % purpleRamp.length]!;
      if (bh > 0) {
        parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="9" fill="${fill}" />`);
      }
      const valText = `${d.share_pct.toFixed(1)}%`;
      parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom - bh - 9).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textPrimary}">${valText}</text>`);
      parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 22).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textSecondary}">${escapeXml(labels[d.id] ?? d.id)}</text>`);
    });
  } else {
    parts.push(`<text x="${x + padL + plotW / 2}" y="${y + padT + plotH / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="15" fill="${p.textMuted}">${escapeXml(isEn ? 'No session data yet' : '暂无会话深度记录')}</text>`);
  }

  if (activeSsh) {
    const fy = y + h - 36;
    const barWFull = w - padL - padR;
    const sshPct = Math.round(Math.max(0, Math.min(100, env.ssh_share_pct)) * 10) / 10;
    const localPct = Math.round(Math.max(0, 100 - sshPct) * 10) / 10;
    const lw = barWFull * (localPct / 100);
    parts.push(`<text x="${x + padL}" y="${fy + 10}" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${p.textSecondary}">${escapeXml(isEn ? `Local ${localPct.toFixed(1)}%` : `本机 Local ${localPct.toFixed(1)}%`)}</text>`);
    parts.push(`<text x="${x + padL + barWFull}" y="${fy + 10}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${purple}">${escapeXml(isEn ? `SSH Remote ${sshPct.toFixed(1)}%` : `SSH 远端 ${sshPct.toFixed(1)}%`)}</text>`);
    parts.push(`<rect x="${x + padL}" y="${fy + 18}" width="${barWFull}" height="9" rx="4.5" fill="${purple}" fill-opacity="0.28" />`);
    if (lw > 0) {
      parts.push(`<rect x="${x + padL}" y="${fy + 18}" width="${lw.toFixed(1)}" height="9" rx="4.5" fill="${blue}" />`);
    }
  }

  return {
    heroValue: card.headline_value || '—',
    heroPill: card.headline_unit || '',
    heroTint: purple,
    heroPillBg: pillBg(purple),
    legendItems: [{ label: isEn ? 'Session Depth Distribution (Shallow → Deep)' : '对话深度分布（从短问到深潜递进）', color: purple }],
    chartSvg: parts.join(''),
  };
}

export function buildDevProfileVisual(
  report: InsightsReport,
  layout: CardVisualLayout,
): CardExportSpec {
  const { x, y, w, h, p, isDark, colors } = layout;
  const { blue, emerald, indigo, teal, purple, pillBg } = colors;
  const card = report.cards.dev_profile;
  // dev_profile: 5-axis minimalist pentagon Radar Chart (left) + 5-dimension summary rows (right)
  const profile: DevProfileCardData = card.data;
  const dims = (profile.dimensions ?? []).slice(0, 5);
  const dimColors = [teal, indigo, purple, blue, emerald];
  const parts: string[] = [];
  if (dims.length >= 3) {
    const leftW = w * 0.46;
    const cx = x + leftW * 0.50;
    const cy = y + h * 0.52;
    const radius = Math.min(leftW * 0.29, h * 0.35);
    const n = dims.length;
    const angleFor = (idx: number) => -Math.PI / 2 + (idx * 2 * Math.PI) / n;

    for (const frac of [0.33, 0.66, 1.0]) {
      const pts = Array.from({ length: n }, (_, i) => {
        const a = angleFor(i);
        return `${(cx + Math.cos(a) * radius * frac).toFixed(1)},${(cy + Math.sin(a) * radius * frac).toFixed(1)}`;
      }).join(' ');
      parts.push(`<polygon points="${pts}" fill="none" stroke="${p.grid}" stroke-width="${frac === 1 ? 1.2 : 1}" />`);
    }
    dims.forEach((d, i) => {
      const a = angleFor(i);
      const ex = cx + Math.cos(a) * radius;
      const ey = cy + Math.sin(a) * radius;
      parts.push(`<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="${p.grid}" stroke-width="1" />`);
      const lx = cx + Math.cos(a) * (radius + 18);
      const ly = cy + Math.sin(a) * (radius + 17) + 4;
      const anchor = Math.abs(Math.cos(a)) < 0.2 ? 'middle' : (Math.cos(a) > 0 ? 'start' : 'end');
      const axisLabel = (d as { axis_short_label?: string }).axis_short_label || d.label;
      parts.push(`<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" font-family="${SANS_FONT}" font-size="12" font-weight="500" fill="${p.textSecondary}">${escapeXml(truncateVisual(axisLabel, 18))}</text>`);
    });
    const dataCoords = dims.map((d, i) => {
      const a = angleFor(i);
      const clampedScore = d.score_pct <= 0 ? 0 : Math.max(4, Math.min(100, d.score_pct));
      const r = radius * (clampedScore / 100);
      return { px: cx + Math.cos(a) * r, py: cy + Math.sin(a) * r, color: dimColors[i % dimColors.length]! };
    });
    const polyPts = dataCoords.map(c => `${c.px.toFixed(1)},${c.py.toFixed(1)}`).join(' ');
    parts.push(`<polygon points="${polyPts}" fill="${emerald}" fill-opacity="${isDark ? '0.20' : '0.16'}" stroke="${emerald}" stroke-width="2.4" stroke-linejoin="round" />`);
    for (const c of dataCoords) {
      parts.push(`<circle cx="${c.px.toFixed(1)}" cy="${c.py.toFixed(1)}" r="4.5" fill="${c.color}" stroke="${p.surface}" stroke-width="1.8" />`);
    }

    const rightX = x + leftW + 22;
    const rightW = w - leftW - 26;
    const rowH = Math.min(52, Math.floor((h - 8) / dims.length));
    const startY = y + Math.max(4, Math.floor((h - rowH * dims.length) / 2));
    dims.forEach((d, idx) => {
      const ry = startY + idx * rowH;
      const col = dimColors[idx % dimColors.length]!;
      if (idx > 0) {
        parts.push(`<line x1="${rightX}" y1="${ry - 2}" x2="${rightX + rightW}" y2="${ry - 2}" stroke="${p.grid}" stroke-width="1" stroke-opacity="0.65" />`);
      }
      parts.push(`<circle cx="${rightX + 5}" cy="${ry + 16}" r="4.2" fill="${col}" />`);
      parts.push(`<text x="${rightX + 18}" y="${ry + 21}" font-family="${SANS_FONT}" font-size="15" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(d.label, 22))}</text>`);
      parts.push(`<text x="${rightX + rightW}" y="${ry + 21}" text-anchor="end" font-family="${MONO_FONT}" font-size="15" font-weight="700" fill="${p.textPrimary}">${escapeXml(d.value_label)}</text>`);
      parts.push(`<text x="${rightX + 18}" y="${ry + 40}" font-family="${SANS_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(truncateVisual(d.detail, 44))}</text>`);
    });
  }
  return {
    heroValue: card.headline_value || '—',
    heroPill: card.badge || '',
    heroTint: emerald,
    heroPillBg: pillBg(emerald),
    legendItems: [],
    fallbackLegendText: profile.archetype_tagline || card.summary_line || '',
    chartSvg: parts.join(''),
  };
}
