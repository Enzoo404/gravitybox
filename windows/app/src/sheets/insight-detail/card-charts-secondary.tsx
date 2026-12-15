import type { ReactNode } from 'react';
import {
  HEATMAP_OPACITIES,
  MONDAY_FIRST_INDICES,
  RADAR_PALETTE,
  arr,
  computeQuantileLevel,
  fmtTokens,
  formatBucketLabel,
  num,
  optNum,
  str,
  type ChartDrawBase,
} from './chart-helpers';
import type { CartesianPrimitives } from './chart-primitives-cartesian';
import type { SpecializedPrimitives } from './chart-primitives-specialized';
import type { AdvancedPrimitives } from './chart-primitives-advanced';

export function renderSecondaryCardChart(
  ctx: ChartDrawBase,
  prims: CartesianPrimitives & SpecializedPrimitives & AdvancedPrimitives,
): ReactNode {
  const {
    W,
    H,
    card,
    detail,
    subMode,
    subTabId,
    emptyLabel,
    t,
    hoverIdx,
    setHoverIdx,
    hoverCell,
    setHoverCell,
    onHoverChange,
    renderEmpty,
  } = ctx;
  const {
    renderLine,
    renderBars,
    renderDistributionBars,
    renderHorizontalBars,
    renderDumbbellRange,
    renderVelocityScatter,
    renderRadarProfile,
  } = prims;

    if (card.id === 'coding_rhythm') {
      const matrix = Array.isArray(detail.heatmap_requests) ? (detail.heatmap_requests as number[][]) : null;
      if (subTabId === 'heatmap' && matrix && matrix.length === 7) {
        const weekdayLabels = [
          t('insights.ui.chart.weekday_mon'),
          t('insights.ui.chart.weekday_tue'),
          t('insights.ui.chart.weekday_wed'),
          t('insights.ui.chart.weekday_thu'),
          t('insights.ui.chart.weekday_fri'),
          t('insights.ui.chart.weekday_sat'),
          t('insights.ui.chart.weekday_sun'),
        ];
        const positives = matrix
          .flat()
          .map((n) => num(n))
          .filter((n) => n > 0)
          .sort((a, b) => a - b);
        const hourTicks = [0, 4, 8, 12, 16, 20, 23];

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '2px 2px' }}>
            {MONDAY_FIRST_INDICES.map((rawDayIdx, displayIdx) => {
              const row = matrix[rawDayIdx] ?? [];
              const dayName = weekdayLabels[displayIdx];
              return (
                <div key={rawDayIdx} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <span style={{ width: 32, fontSize: 10, color: 'var(--text-tertiary)', flexShrink: 0 }}>{dayName}</span>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(24, 1fr)', gap: 2.5, flex: 1 }}>
                    {Array.from({ length: 24 }, (_, h) => {
                      const count = num(row[h]);
                      const lvl = computeQuantileLevel(count, positives);
                      const cellKey = `${rawDayIdx}-${h}`;
                      const isHov = hoverCell === cellKey;
                      return (
                        <div
                          key={h}
                          onMouseEnter={() => {
                            setHoverCell(cellKey);
                            onHoverChange({
                              primaryValue: String(count),
                              secondaryPill: t('insights.ui.chart.calls_unit', { count }),
                              contextLine: `${dayName} ${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00`,
                            });
                          }}
                          onMouseLeave={() => {
                            setHoverCell(null);
                            onHoverChange(null);
                          }}
                          style={{
                            height: 17,
                            borderRadius: 3.5,
                            background: lvl > 0 ? 'var(--icon-blue)' : 'var(--track)',
                            opacity: hoverCell !== null && !isHov ? HEATMAP_OPACITIES[lvl] * 0.56 : HEATMAP_OPACITIES[lvl],
                            position: isHov ? 'relative' : undefined,
                            zIndex: isHov ? 4 : undefined,
                            transform: isHov ? 'scale(1.12)' : undefined,
                            boxShadow: isHov
                              ? '0 0 0 1px var(--card), 0 0 0 2.6px color-mix(in srgb, var(--icon-blue) 78%, transparent), 0 3px 8px color-mix(in srgb, var(--icon-blue) 30%, transparent)'
                              : 'none',
                            cursor: 'pointer',
                            transition: 'transform 120ms ease, box-shadow 120ms ease, opacity 120ms ease',
                          }}
                        />
                      );
                    })}
                  </div>
                </div>
              );
            })}
            {/* Bottom Hour Ticks */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginTop: 2 }}>
              <span style={{ width: 32, flexShrink: 0 }} />
              <div style={{ position: 'relative', flex: 1, height: 13 }}>
                {hourTicks.map((hr) => (
                  <span
                    key={hr}
                    className="tabular"
                    style={{
                      position: 'absolute',
                      left: `${((hr + 0.5) / 24) * 100}%`,
                      transform: hr === 0 ? 'none' : hr === 23 ? 'translateX(-100%)' : 'translateX(-50%)',
                      fontSize: 9.5,
                      color: 'var(--text-tertiary)',
                    }}
                  >
                    {String(hr).padStart(2, '0')}
                  </span>
                ))}
              </div>
            </div>
          </div>
        );
      }

      if (subTabId === 'activity_calendar') {
        const daily = arr(detail.daily);
        if (daily.length === 0) return renderEmpty();
        const byDate = new Map<string, { requests: number; tokens: number }>();
        const positives: number[] = [];
        const dates: Date[] = [];
        for (const item of daily) {
          const d = str(item.date);
          const reqs = num(item.requests);
          if (d) {
            byDate.set(d, { requests: reqs, tokens: num(item.tokens) });
            if (reqs > 0) positives.push(reqs);
            const dt = new Date(`${d}T00:00:00`);
            if (!Number.isNaN(dt.getTime())) dates.push(dt);
          }
        }
        if (dates.length === 0) return renderEmpty();
        positives.sort((a, b) => a - b);
        dates.sort((a, b) => a.getTime() - b.getTime());
        const minDate = dates[0];
        const endDate = dates[dates.length - 1];
        const spanDays = Math.max(1, Math.round((endDate.getTime() - minDate.getTime()) / 86_400_000));

        const weekdayLabels = [
          t('insights.ui.chart.weekday_mon'),
          t('insights.ui.chart.weekday_tue'),
          t('insights.ui.chart.weekday_wed'),
          t('insights.ui.chart.weekday_thu'),
          t('insights.ui.chart.weekday_fri'),
          t('insights.ui.chart.weekday_sat'),
          t('insights.ui.chart.weekday_sun'),
        ];

        const formatIso = (d: Date) =>
          `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

        if (spanDays <= 35) {
          // Short-range Apple Calendar spacious 7-column Mon..Sun tile grid filling full canvas
          const minDowMon = (minDate.getDay() + 6) % 7;
          const maxDowMon = (endDate.getDay() + 6) % 7;
          const gridStart = new Date(minDate);
          gridStart.setDate(minDate.getDate() - minDowMon);
          const gridEnd = new Date(endDate);
          gridEnd.setDate(endDate.getDate() + (6 - maxDowMon));
          const totalGridDays = Math.max(7, Math.round((gridEnd.getTime() - gridStart.getTime()) / 86_400_000) + 1);
          const weekRows = Math.max(1, Math.min(6, Math.ceil(totalGridDays / 7)));
          const tileH = Math.min(34, Math.max(22, Math.floor((164 - (weekRows - 1) * 5) / weekRows)));
          let seenFirst = false;

          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, padding: '2px 2px', minHeight: 192, justifyContent: 'center' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 5 }}>
                {weekdayLabels.map((lbl, idx) => (
                  <span key={idx} style={{ textAlign: 'center', fontSize: 10.5, fontWeight: 500, color: 'var(--text-tertiary)' }}>
                    {lbl}
                  </span>
                ))}
              </div>
              {Array.from({ length: weekRows }, (_, r) => (
                <div key={r} style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 5 }}>
                  {Array.from({ length: 7 }, (_, c) => {
                    const d = new Date(gridStart);
                    d.setDate(gridStart.getDate() + r * 7 + c);
                    const inRange = d.getTime() >= minDate.getTime() && d.getTime() <= endDate.getTime();
                    if (!inRange) {
                      return <div key={c} style={{ height: tileH }} />;
                    }
                    const iso = formatIso(d);
                    const rec = byDate.get(iso);
                    const reqs = rec?.requests ?? 0;
                    const toks = rec?.tokens ?? 0;
                    const lvl = computeQuantileLevel(reqs, positives);
                    const isHov = hoverCell === iso;
                    const dayNum = d.getDate();
                    const dateLabel = !seenFirst || dayNum === 1 ? `${d.getMonth() + 1}/${dayNum}` : String(dayNum);
                    seenFirst = true;
                    const isDeep = lvl >= 3;
                    return (
                      <div
                        key={iso}
                        className="tabular"
                        onMouseEnter={() => {
                          setHoverCell(iso);
                          onHoverChange({
                            primaryValue: String(reqs),
                            secondaryPill: t('insights.ui.chart.calls_unit', { count: reqs }),
                            contextLine: `${iso}${toks > 0 ? ` · ${fmtTokens(toks)} Tokens` : ''}`,
                          });
                        }}
                        onMouseLeave={() => {
                          setHoverCell(null);
                          onHoverChange(null);
                        }}
                        style={{
                          height: tileH,
                          borderRadius: 6.5,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: tileH >= 28 ? 11.5 : 10,
                          fontWeight: isHov ? 700 : reqs > 0 ? 600 : 400,
                          background: lvl > 0 ? `color-mix(in srgb, var(--icon-blue) ${Math.round(HEATMAP_OPACITIES[lvl] * 100)}%, transparent)` : 'var(--track)',
                          color: isDeep ? '#ffffff' : reqs > 0 ? 'var(--text)' : 'var(--text-tertiary)',
                          opacity: hoverCell !== null && !isHov ? 0.56 : 1,
                          position: isHov ? 'relative' : undefined,
                          zIndex: isHov ? 4 : undefined,
                          transform: isHov ? 'scale(1.045)' : undefined,
                          boxShadow: isHov
                            ? '0 0 0 1.2px var(--card), 0 0 0 3px color-mix(in srgb, var(--icon-blue) 78%, transparent), 0 4px 10px color-mix(in srgb, var(--icon-blue) 28%, transparent)'
                            : 'none',
                          cursor: 'pointer',
                          transition: 'transform 120ms ease, box-shadow 120ms ease, opacity 120ms ease',
                        }}
                      >
                        {dateLabel}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          );
        }

        // Long-range (>35 days): full-bleed GitHub contribution wall covering actual span (no dead gray padding weeks)
        const minDowMon = (minDate.getDay() + 6) % 7;
        const endDowMon = (endDate.getDay() + 6) % 7;
        const minMonday = new Date(minDate);
        minMonday.setDate(minDate.getDate() - minDowMon);
        const endMonday = new Date(endDate);
        endMonday.setDate(endDate.getDate() - endDowMon);
        const actualWeeks = Math.max(6, Math.min(26, Math.round((endMonday.getTime() - minMonday.getTime()) / (7 * 86_400_000)) + 1));
        const gridStart = new Date(endMonday);
        gridStart.setDate(endMonday.getDate() - (actualWeeks - 1) * 7);

        const cellsByRow: Array<Array<{ iso: string; requests: number; tokens: number; future: boolean }>> =
          Array.from({ length: 7 }, () => []);
        for (let w = 0; w < actualWeeks; w++) {
          for (let r = 0; r < 7; r++) {
            const d = new Date(gridStart);
            d.setDate(gridStart.getDate() + w * 7 + r);
            const iso = formatIso(d);
            const rec = byDate.get(iso);
            cellsByRow[r].push({
              iso,
              requests: rec?.requests ?? 0,
              tokens: rec?.tokens ?? 0,
              future: d.getTime() > endDate.getTime(),
            });
          }
        }

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '4px 2px' }}>
            {cellsByRow.map((row, rIdx) => (
              <div key={rIdx} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <span style={{ width: 32, fontSize: 10, color: 'var(--text-tertiary)', flexShrink: 0 }}>
                  {rIdx % 2 === 0 ? weekdayLabels[rIdx] : ''}
                </span>
                <div style={{ display: 'grid', gridTemplateColumns: `repeat(${actualWeeks}, 1fr)`, gap: 3, flex: 1 }}>
                  {row.map((cell) => {
                    const lvl = cell.future ? 0 : computeQuantileLevel(cell.requests, positives);
                    const isHov = hoverCell === cell.iso;
                    return (
                      <div
                        key={cell.iso}
                        onMouseEnter={() => {
                          if (cell.future) return;
                          setHoverCell(cell.iso);
                          onHoverChange({
                            primaryValue: String(cell.requests),
                            secondaryPill: t('insights.ui.chart.calls_unit', { count: cell.requests }),
                            contextLine: `${cell.iso}${cell.tokens > 0 ? ` · ${fmtTokens(cell.tokens)} Tokens` : ''}`,
                          });
                        }}
                        onMouseLeave={() => {
                          setHoverCell(null);
                          onHoverChange(null);
                        }}
                        style={{
                          height: 19,
                          borderRadius: 3.5,
                          background: cell.future ? 'transparent' : lvl > 0 ? 'var(--icon-blue)' : 'var(--track)',
                          opacity: cell.future
                            ? 0
                            : hoverCell !== null && !isHov
                              ? HEATMAP_OPACITIES[lvl] * 0.56
                              : HEATMAP_OPACITIES[lvl],
                          position: isHov ? 'relative' : undefined,
                          zIndex: isHov ? 4 : undefined,
                          transform: isHov ? 'scale(1.12)' : undefined,
                          boxShadow: isHov
                            ? '0 0 0 1px var(--card), 0 0 0 2.6px color-mix(in srgb, var(--icon-blue) 78%, transparent), 0 3px 8px color-mix(in srgb, var(--icon-blue) 30%, transparent)'
                            : 'none',
                          cursor: cell.future ? 'default' : 'pointer',
                          transition: 'transform 120ms ease, box-shadow 120ms ease, opacity 120ms ease',
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        );
      }

      const hourly = Array.isArray(detail.hourly_requests) ? (detail.hourly_requests as number[]) : [];
      const peakHr = optNum(detail.peak_hour);
      const peakSet = new Set<number>();
      if (peakHr !== null && peakHr >= 0) {
        hourly.forEach((v, hr) => {
          if (num(v) > 0) {
            const dist = Math.min(Math.abs(hr - peakHr), 24 - Math.abs(hr - peakHr));
            if (dist <= 1) peakSet.add(hr);
          }
        });
      }
      return renderBars(
        hourly.map((v, hr) => {
          const count = Math.round(num(v));
          return {
            label: String(hr).padStart(2, '0'),
            value: num(v),
            hover: {
              primaryValue: String(count),
              secondaryPill: t('insights.ui.chart.calls_unit', { count }),
              contextLine: `${String(hr).padStart(2, '0')}:00–${String((hr + 1) % 24).padStart(2, '0')}:00`,
            },
          };
        }),
        'var(--icon-blue)',
        (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v))),
        peakSet,
      );
    }

    // ─── Card 6: token_velocity ───
    if (card.id === 'token_velocity') {
      const customEmpty = card.summary_line || emptyLabel;
      if (subTabId === 'model_speed') {
        const models = arr(detail.by_model).slice(0, 8);
        const scatterPalette = [
          'var(--icon-blue)',
          'var(--icon-indigo)',
          'var(--icon-emerald)',
          '#12A594',
          'var(--icon-amber)',
          'var(--icon-purple)',
          '#D95B7A',
          'var(--icon-slate)',
        ];
        const scatterPts = models
          .map((m, idx) => {
            const tps = optNum(m.avg_tps);
            const ttft = optNum(m.median_ttft_sec);
            if (tps === null || ttft === null || tps <= 0 || ttft <= 0) return null;
            const fullName = str(m.display_name || m.model);
            const shortName = str(m.short_name) || fullName;
            const p90 = optNum(m.p90_ttft_sec);
            const samples = Math.max(1, num(m.sample_count, 1));
            return {
              shortLabel: shortName,
              ttftSec: ttft,
              tps,
              samples,
              color: scatterPalette[idx % scatterPalette.length],
              hover: {
                primaryValue: tps.toFixed(1),
                secondaryPill: 'tok/s',
                contextLine: [
                  fullName,
                  `${t('insights.ui.chart.ttft_median')} ${ttft.toFixed(2)}s`,
                  p90 !== null ? `${t('insights.ui.chart.ttft_p90')} ${p90.toFixed(2)}s` : '',
                  t('insights.ui.chart.calls_unit', { count: samples }),
                ]
                  .filter(Boolean)
                  .join(' · '),
              },
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);

        if (scatterPts.length >= 2) {
          return renderVelocityScatter(scatterPts, t('insights.ui.chart.fast_zone'));
        }
        const barModels = models.filter((m) => optNum(m.avg_tps) !== null && num(m.avg_tps) > 0).slice(0, 5);
        if (barModels.length === 0) return renderEmpty(customEmpty);
        return renderBars(
          barModels.map((m) => {
            const fullName = str(m.display_name || m.model);
            const shortName = str(m.short_name) || fullName;
            const tps = num(m.avg_tps);
            const ttft = optNum(m.median_ttft_sec);
            return {
              label: shortName,
              value: tps,
              hover: {
                primaryValue: tps.toFixed(1),
                secondaryPill: 'tok/s',
                contextLine: [fullName, ttft !== null ? `${t('insights.ui.chart.ttft_median')} ${ttft.toFixed(2)}s` : ''].filter(Boolean).join(' · '),
              },
            };
          }),
          'var(--icon-amber)',
          (v) => String(Math.round(v)),
        );
      }

      const isTtft = subTabId === 'ttft_trend';
      const buckets = arr(detail.buckets);
      const pts = buckets
        .map((b) => ({
          rawLabel: str(b.label),
          val: optNum(b[isTtft ? 'median_ttft_sec' : 'avg_tps']),
          p90: optNum(b.p90_ttft_sec),
        }))
        .filter((item): item is { rawLabel: string; val: number; p90: number | null } => item.val !== null)
        .map((item) => ({
          label: formatBucketLabel(item.rawLabel),
          value: item.val,
          hover: {
            primaryValue: isTtft ? `${item.val.toFixed(2)}s` : item.val.toFixed(1),
            secondaryPill: isTtft ? t('insights.ui.chart.ttft_median') : 'tok/s',
            contextLine: isTtft
              ? `${item.rawLabel} · ${t('insights.ui.chart.ttft_median')} ${item.val.toFixed(2)}s${item.p90 !== null ? ` · ${t('insights.ui.chart.ttft_p90')} ${item.p90.toFixed(2)}s` : ''}`
              : `${item.rawLabel} · ${t('insights.ui.chart.throughput_tps')}`,
          },
        }));
      return renderLine(
        pts,
        isTtft ? 'var(--icon-amber)' : 'var(--icon-blue)',
        (v) => (isTtft ? `${v.toFixed(1)}s` : `${Math.round(v)}`),
        undefined,
        undefined,
        false,
        0,
        customEmpty,
      );
    }

    // ─── Card 7: session_depth ───
    if (card.id === 'session_depth') {
      if (subTabId === 'longest_tasks') {
        const formatTaskDur = (sec: number): string => {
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
        const tasks = arr(detail.top_tasks).slice(0, 5);
        if (tasks.length === 0) return renderEmpty();
        const maxDur = Math.max(1, ...tasks.map((task) => num(task.duration_sec)));
        const opacities = [96, 78, 62, 52, 44];
        return renderHorizontalBars(
          tasks.map((task, idx) => {
            const dur = num(task.duration_sec);
            const durStr = formatTaskDur(dur);
            const steps = num(task.llm_steps);
            const tools = num(task.tool_calls);
            const tokens = num(task.tokens);
            const dateRaw = str(task.date);
            const shortDate = dateRaw.length >= 10 ? dateRaw.slice(5) : dateRaw;
            const model = str(task.top_model);
            const label = shortDate ? (model ? `${shortDate} · ${model}` : shortDate) : model || '—';
            const stepsText = t('insights.ui.chart.steps_unit', { count: steps });
            const ctxParts = [
              dateRaw,
              model,
              stepsText,
              tools > 0 ? t('insights.ui.chart.tools_unit', { count: tools }) : '',
              tokens > 0 ? fmtTokens(tokens) : '',
            ].filter(Boolean);
            return {
              label,
              sharePct: (dur / maxDur) * 100,
              rightText: `${durStr} · ${stepsText}`,
              tint: `color-mix(in srgb, var(--icon-purple) ${opacities[idx % opacities.length]}%, transparent)`,
              hover: {
                primaryValue: durStr,
                secondaryPill: stepsText,
                contextLine: ctxParts.join(' · '),
              },
            };
          }),
        );
      }
      if (subTabId === 'depth_by_model') {
        const models = arr(detail.by_model).slice(0, 5);
        if (models.length === 0) return renderEmpty();
        const maxP90 = Math.max(1, ...models.map((m) => Math.max(num(m.p90_turns), num(m.median_turns), num(m.avg_turns))));
        const stepSuffix = t('insights.ui.chart.steps_unit', { count: 0 }).includes('step') ? '' : '步';
        return renderDumbbellRange(
          models.map((m) => {
            const name = str(m.display_name || m.model);
            const med = num(m.median_turns, num(m.avg_turns));
            const p90 = Math.max(med, num(m.p90_turns));
            const sess = num(m.sessions);
            const rightText =
              p90 > med + 0.4
                ? `P50 ${Math.round(med)} · P90 ${Math.round(p90)}`
                : t('insights.ui.chart.steps_unit', { count: med });
            return {
              label: name,
              p50: med,
              p90,
              rightText,
              tint: 'var(--icon-purple)',
              hover: {
                primaryValue: t('insights.ui.chart.steps_unit', { count: med }),
                secondaryPill: t('insights.ui.chart.sessions_unit', { count: sess }),
                contextLine: `${name} · P50 ${Math.round(med)} · P90 ${t('insights.ui.chart.steps_unit', { count: Math.round(p90) })}`,
              },
            };
          }),
          maxP90,
          stepSuffix,
        );
      }

      const dist = arr(detail.distribution);
      if (dist.length === 0) return renderEmpty();
      const ramp = [32, 54, 76, 96];
      const env = (detail.environment_share as Record<string, unknown> | undefined) ?? {};
      const localPct = num(env.local_share_pct, 100);
      const sshPct = num(env.ssh_share_pct, 0);
      const activeSsh = Boolean(env.has_ssh) && sshPct > 0.05;
      return renderDistributionBars(
        dist.map((d, idx) => {
          const label = str(d.label) || str(d.id);
          const rangeLbl = str(d.range_label);
          const title = rangeLbl && !label.includes(rangeLbl) ? `${label} (${rangeLbl})` : label;
          const share = num(d.share_pct);
          const count = num(d.sessions);
          const pct = ramp[Math.min(idx, ramp.length - 1)];
          return {
            label: title,
            valuePct: share,
            topText: `${share.toFixed(1)}%`,
            tint: `color-mix(in srgb, var(--icon-purple) ${pct}%, transparent)`,
            hover: {
              primaryValue: `${share.toFixed(1)}%`,
              secondaryPill: t('insights.ui.chart.sessions_unit', { count }),
              contextLine: title,
            },
          };
        }),
        activeSsh
          ? {
              leftLabel: `${t('insights.ui.micro.local')} ${Math.round(localPct)}%`,
              rightLabel: `${t('insights.ui.micro.ssh_remote')} ${Math.round(sshPct)}%`,
              leftPct: localPct,
              rightColor: 'var(--icon-purple)',
            }
          : undefined,
      );
    }

    // ─── Card 8: dev_profile (5-axis orthogonal radar) ───
    const dims = arr(detail.dimensions).slice(0, 5);
    return renderRadarProfile(
      dims.map((d, idx) => {
        const label = str(d.label);
        const shortLabel = str(d.axis_short_label) || label;
        const score = num(d.score_pct);
        const valLbl = str(d.value_label);
        const detailTxt = str(d.detail);
        return {
          label,
          shortLabel,
          scorePct: score,
          valueText: valLbl,
          detail: detailTxt,
          tint: RADAR_PALETTE[idx % RADAR_PALETTE.length],
          hover: {
            primaryValue: valLbl || `${Math.round(score)}%`,
            secondaryPill: label,
            contextLine: detailTxt,
          },
        };
      }),
    );
}
