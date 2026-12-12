import type { AnnualReport } from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import { MONO_FONT, SANS_FONT, SERIF_FONT } from '../tokens.js';
import { escapeXml, fitFontSize, wrapEditorialLines } from '../text-layout.js';
import { renderArchMark } from '../primitives.js';
import { layoutFlexColumn, type FlexColumnResult } from '../layout.js';

export interface EmptyGuideLayoutPlan {
  stack: FlexColumnResult;
}

export function planEmptyGuideLayout(ctx: Pick<AnnualSlideRenderContext, 'footerY'>): EmptyGuideLayoutPlan {
  const top = 176;
  const bottom = ctx.footerY - 36;
  const stack = layoutFlexColumn(
    top,
    bottom,
    [
      { h: 256, cap: 16 }, // Emblem Seal
      { h: 210, cap: 20 }, // Eyebrow + Title + Subtitle
      { h: 420, cap: 32 }, // Quiet Table of Contents (3 hairline rows)
      { h: 48, cap: 16 },  // Pure local ledger footnote
    ],
    [
      { base: 32, cap: 18 },
      { base: 34, cap: 18 },
      { base: 34, cap: 16 },
    ],
  );
  return { stack };
}

export function renderEmptyGuideBody(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, atm } = ctx;
  const isUnavailable = annual.data_availability === 'unavailable';
  const periodWord = annual.year
    ? String(annual.year)
    : annual.is_rolling_365
      ? (isEn ? '365-DAY' : '近 365 天')
      : (isEn ? 'ALL-TIME' : '全历史');

  const eyebrow = isUnavailable
    ? (isEn ? 'LIVE SCAN UNAVAILABLE' : '实时扫描暂不可用')
    : (isEn ? `${periodWord} CHRONICLE` : `${periodWord} 年度纪事`);
  const title = isUnavailable
    ? (isEn ? 'No readable local ledger yet.' : '当前暂无可读取的本地记录。')
    : (isEn ? 'Your story begins here.' : '你的年度故事，即将落笔。');
  const subtitle = isUnavailable
    ? (isEn
        ? 'Live scan could not complete and no historical ledger matches this filter.'
        : '本次实时扫描暂未完成，且当前筛选周期下暂无已持久化历史账本。')
    : (isEn
        ? 'Complete your first session in Antigravity to illuminate your chronicle.'
        : '在 Antigravity 完成首次协作，本地账本将为你点亮全部年度记忆。');

  const chapters: Array<[string, string]> = isEn
    ? [
        ['OPENING', 'Your compute cadence & primary companion'],
        ['RESONANCE', 'Context memory resonance & 24-hour coding clock'],
        ['KEEPSAKES', 'Memorable late-night frames & developer passport'],
      ]
    : [
        ['序幕 · 同行', '全年算力刻度，以及陪你换挡的主力引擎'],
        ['默契 · 节律', '无需重说的上下文默契，与 24 小时心流节律'],
        ['瞬间 · 护照', '值得留念的深夜切片，与开发者算力护照'],
      ];

  const plan = planEmptyGuideLayout(ctx);
  const { stack } = plan;
  const sealCy = stack.y[0]! + 124;
  const titleTop = stack.y[1]!;
  const tocTop = stack.y[2]!;
  const tocH = stack.h[2]!;
  const footY = stack.y[3]! + 26;
  const subLines = wrapEditorialLines(subtitle, isEn ? 58 : 48, isEn, 2);
  const tocRowStep = Math.round(tocH / chapters.length);

  return [
    `<g transform="translate(${width / 2}, ${sealCy})" class="gb-anim-fade">`,
    `<circle r="118" fill="none" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    `<circle r="98" fill="none" stroke="${atm.accent}" stroke-width="1.4" stroke-dasharray="3 7" opacity="0.58" />`,
    renderArchMark(-38, -38, 76, atm.accent, 0.92),
    `</g>`,

    `<g class="gb-anim-rise" style="--i:1">`,
    `<text x="${width / 2}" y="${titleTop + 26}" text-anchor="middle" font-family="${MONO_FONT}" font-size="18" font-weight="700" fill="${atm.accent}" letter-spacing="3.0">${escapeXml(eyebrow)}</text>`,
    `<text x="${width / 2}" y="${titleTop + 114}" text-anchor="middle" font-family="${SERIF_FONT}" font-size="${fitFontSize(title, innerW, isEn ? 64 : 70, 42, 700)}" font-weight="700" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    ...subLines.map((ln, idx) =>
      `<text x="${width / 2}" y="${titleTop + 178 + idx * 40}" text-anchor="middle" font-family="${SERIF_FONT}" font-size="${isEn ? 26 : 28}" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    `</g>`,

    `<g class="gb-anim-rise" style="--i:2">`,
    `<line x1="${padX}" y1="${tocTop}" x2="${width - padX}" y2="${tocTop}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    ...chapters.map(([label, desc], i) => {
      const rowBottom = tocTop + (i + 1) * tocRowStep;
      const y = rowBottom - Math.round(tocRowStep * 0.42);
      const descFs = fitFontSize(desc, innerW - 196, 26, 18, 500, false);
      return [
        `<text x="${padX}" y="${y}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 18 : 22}" font-weight="700" fill="${atm.accent}" letter-spacing="${isEn ? '1.8' : '1.0'}">${escapeXml(label)}</text>`,
        `<text x="${padX + 190}" y="${y}" font-family="${SANS_FONT}" font-size="${descFs}" font-weight="500" fill="${atm.textPrimary}">${escapeXml(desc)}</text>`,
        `<line x1="${padX}" y1="${rowBottom}" x2="${width - padX}" y2="${rowBottom}" stroke="${atm.border}" stroke-width="1" />`,
      ].join('');
    }),
    `</g>`,

    `<text x="${width / 2}" y="${footY}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16" fill="${atm.textMuted}" letter-spacing="2.2">${isEn ? '100% LOCAL SQLITE LEDGER  ·  ZERO TELEMETRY' : '纯本地 SQLite 账本  ·  零上传 · 零遥测'}</text>`,
  ].join('');
}
