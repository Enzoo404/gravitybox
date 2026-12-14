import { useEffect, useMemo, useState } from 'react';
import type { InsightCardPayload } from '../../lib/types';
import type { ChartDrawBase, HoverPayload, TranslateFn } from './chart-helpers';
import { createCartesianPrimitives } from './chart-primitives-cartesian';
import { createSpecializedPrimitives } from './chart-primitives-specialized';
import { createAdvancedPrimitives } from './chart-primitives-advanced';
import { renderPrimaryCardChart } from './card-charts-primary';
import { renderSecondaryCardChart } from './card-charts-secondary';

export function DetailSvgChart({
  card,
  subMode,
  subTabId,
  emptyLabel,
  t,
  onHoverChange,
}: {
  card: InsightCardPayload;
  subMode: number;
  subTabId: string;
  emptyLabel: string;
  t: TranslateFn;
  onHoverChange: (payload: HoverPayload | null) => void;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoverCell, setHoverCell] = useState<string | null>(null);
  const detail = card.data ?? {};

  useEffect(() => {
    setHoverIdx(null);
    setHoverCell(null);
    onHoverChange(null);
  }, [card.id, subMode, subTabId, onHoverChange]);

  const content = useMemo(() => {
    const W = 660;
    const H = 200;
    const padL = 52;
    const padR = 14;
    const padT = 16;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const niceAxisMax = (rawMax: number, steps = 2): number => {
      if (!Number.isFinite(rawMax) || rawMax <= 0) return steps;
      const padded = rawMax * 1.06;
      const stepRough = padded / steps;
      const mag = Math.pow(10, Math.floor(Math.log10(stepRough)));
      const norm = stepRough / mag;
      let niceNorm = 1;
      if (norm <= 1) niceNorm = 1;
      else if (norm <= 1.5) niceNorm = 1.5;
      else if (norm <= 2) niceNorm = 2;
      else if (norm <= 2.5) niceNorm = 2.5;
      else if (norm <= 3) niceNorm = 3;
      else if (norm <= 4) niceNorm = 4;
      else if (norm <= 5) niceNorm = 5;
      else if (norm <= 6) niceNorm = 6;
      else if (norm <= 7.5) niceNorm = 7.5;
      else if (norm <= 8) niceNorm = 8;
      else niceNorm = 10;
      return niceNorm * mag * steps;
    };

    const renderEmpty = (msg = emptyLabel) => (
      <div style={{ padding: '48px 16px', textAlign: 'center', fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
        {msg}
      </div>
    );


    const ctx: ChartDrawBase = {
      W,
      H,
      padL,
      padR,
      padT,
      padB,
      plotW,
      plotH,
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
      niceAxisMax,
      renderEmpty,
    };

    const cartesian = createCartesianPrimitives(ctx);
    const specialized = createSpecializedPrimitives(ctx);
    const advanced = createAdvancedPrimitives(ctx);
    const prims = { ...cartesian, ...specialized, ...advanced };

    const primary = renderPrimaryCardChart(ctx, prims);
    if (primary !== null) return primary;
    return renderSecondaryCardChart(ctx, prims);
  }, [card, detail, subMode, subTabId, emptyLabel, t, hoverIdx, hoverCell, onHoverChange]);

  return <div>{content}</div>;
}
