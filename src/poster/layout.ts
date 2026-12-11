/**
 * Content-first vertical layout for 1080×1920 annual slides.
 *
 * Rule: a container is as tall as its content (natural height). Spare page height is never
 * dumped into a single box (the old `footerY - y` pattern); it is shared proportionally across
 * elastic items and gaps up to their capacity, and any remainder is spread evenly across all
 * gaps plus the two outer margins, so no single empty band can form.
 */

export interface FlexItem {
  /** Natural (minimum, content-hugging) height in px. */
  h: number;
  /** Extra px this item can absorb meaningfully (bigger medals, taller cells, inner padding). */
  cap?: number;
}

export interface FlexGap {
  /** Base gap in px. */
  base: number;
  /** Extra px this gap may grow before residual distribution. */
  cap?: number;
}

export interface FlexColumnResult {
  /** Top y of each item. */
  y: number[];
  /** Final height of each item (natural + fill × cap). */
  h: number[];
  /** Final gaps between consecutive items. */
  gaps: number[];
  /** Shared fill fraction 0..1 applied to every item/gap capacity. Items render with this. */
  fill: number;
  /** Space left after all capacities were exhausted (spread across gaps and margins). */
  residual: number;
  /** Positive when content does not fit even with gaps compressed to 50%. */
  overflow: number;
  /** Final top margin above the first item. */
  topMargin: number;
  /** Final bottom margin below the last item. */
  bottomMargin: number;
}

export function layoutFlexColumn(
  top: number,
  bottom: number,
  items: readonly FlexItem[],
  gaps: readonly FlexGap[],
): FlexColumnResult {
  if (gaps.length !== Math.max(0, items.length - 1)) {
    throw new Error(`layoutFlexColumn: expected ${Math.max(0, items.length - 1)} gaps, got ${gaps.length}`);
  }
  const avail = Math.max(0, bottom - top);
  const naturalItems = items.reduce((s, it) => s + Math.max(0, it.h), 0);
  const naturalGaps = gaps.reduce((s, g) => s + Math.max(0, g.base), 0);
  const slack = avail - naturalItems - naturalGaps;

  let fill = 0;
  let residual = 0;
  let overflow = 0;
  let finalGaps = gaps.map(g => Math.max(0, g.base));

  if (slack < 0) {
    // Compress gaps proportionally down to 50% of base before reporting overflow.
    const compressible = naturalGaps * 0.5;
    const need = -slack;
    const ratio = compressible > 0 ? Math.min(1, need / compressible) : 0;
    finalGaps = gaps.map(g => Math.max(0, g.base) * (1 - 0.5 * ratio));
    overflow = Math.max(0, need - compressible);
  } else {
    const totalCap =
      items.reduce((s, it) => s + Math.max(0, it.cap ?? 0), 0) +
      gaps.reduce((s, g) => s + Math.max(0, g.cap ?? 0), 0);
    fill = totalCap > 0 ? Math.min(1, slack / totalCap) : 0;
    residual = Math.max(0, slack - totalCap * fill);
    finalGaps = gaps.map(g => Math.max(0, g.base) + Math.max(0, g.cap ?? 0) * fill);
  }

  const heights = items.map(it => Math.max(0, it.h) + Math.max(0, it.cap ?? 0) * fill);
  // Residual: every inner gap gets 1 share, each outer margin 0.5 share.
  const shares = finalGaps.length + 1;
  const unit = shares > 0 ? residual / shares : 0;
  const topMargin = unit * 0.5;
  const bottomMargin = unit * 0.5;
  finalGaps = finalGaps.map(g => g + unit);

  const ys: number[] = [];
  let cur = top + topMargin;
  for (let i = 0; i < heights.length; i++) {
    ys.push(cur);
    cur += heights[i]! + (finalGaps[i] ?? 0);
  }

  return {
    y: ys.map(v => Math.round(v * 10) / 10),
    h: heights.map(v => Math.round(v * 10) / 10),
    gaps: finalGaps.map(v => Math.round(v * 10) / 10),
    fill,
    residual: Math.round(residual * 10) / 10,
    overflow: Math.round(overflow * 10) / 10,
    topMargin: Math.round(topMargin * 10) / 10,
    bottomMargin: Math.round(bottomMargin * 10) / 10,
  };
}

/** Linear interpolation helper for elastic internal spacing: base + fill × extra. */
export function flex(base: number, extra: number, fill: number): number {
  return base + extra * Math.max(0, Math.min(1, fill));
}
