import type { AnnualReport } from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import {
  MONO_FONT,
  NUM_STYLE,
  SANS_FONT,
} from '../tokens.js';
import {
  escapeXml,
  fitAndTruncate,
  fitFontSize,
  wrapVisualLines,
} from '../text-layout.js';
import { renderArchMark, renderGlassRect } from '../primitives.js';
import { layoutFlexColumn, type FlexColumnResult } from '../layout.js';

// ---- Content-first vertical budget for Empty Start-Recording Guide (P3-1 / 1A) -------------
const CONTENT_TOP = 136;
const HERO_H = 578;
const HERO_CAP = 40;
const CARD_H = 218;
const CARD_CAP = 26;
const FOOT_H = 166;
const FOOT_CAP = 18;

export interface EmptyGuideLayoutPlan {
  stack: FlexColumnResult;
}

export function planEmptyGuideLayout(
  ctx: Pick<AnnualSlideRenderContext, 'footerY'>,
): EmptyGuideLayoutPlan {
  const stack = layoutFlexColumn(
    CONTENT_TOP,
    ctx.footerY - 26,
    [
      { h: HERO_H, cap: HERO_CAP },
      { h: CARD_H, cap: CARD_CAP },
      { h: CARD_H, cap: CARD_CAP },
      { h: CARD_H, cap: CARD_CAP },
      { h: FOOT_H, cap: FOOT_CAP },
    ],
    [
      { base: 28, cap: 18 },
      { base: 20, cap: 14 },
      { base: 20, cap: 14 },
      { base: 28, cap: 18 },
    ],
  );
  return { stack };
}

/**
 * Single-page "Start Recording" onboarding poster for empty annual reports (`has_data === false`).
 * Replaces hollow 6-chapter `—` placeholders (P3-1 / Option 1A): Zero-PII, zero `$`, zero voids.
 */
export function renderEmptyGuideBody(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, atm, uid } = ctx;
  const plan = planEmptyGuideLayout(ctx);
  const { stack } = plan;

  const eyebrow = isEn ? 'ANNUAL CHRONICLE · GET STARTED' : '年度编码档案 · 准备启航';
  const eyebrowRight = isEn
    ? `${annual.period_label.toUpperCase()} · LOCAL LEDGER`
    : `${annual.period_label} · 纯本地账本`;

  const heroY = stack.y[0]!;
  const heroH = stack.h[0]!;
  const cx = width / 2;
  const emblemCy = heroY + 218;
  const ringR1 = 90;
  const ringR2 = 136;
  const ringR3 = 186;

  // Delicate orbital beacon rings around the GravityBox Arch Mark
  const ticks = Array.from({ length: 12 }, (_, i) => {
    const a = (i * Math.PI) / 6;
    const tx1 = cx + Math.cos(a) * (ringR2 - 5);
    const ty1 = emblemCy + Math.sin(a) * (ringR2 - 5);
    const tx2 = cx + Math.cos(a) * (ringR2 + 5);
    const ty2 = emblemCy + Math.sin(a) * (ringR2 + 5);
    return `<line x1="${tx1.toFixed(1)}" y1="${ty1.toFixed(1)}" x2="${tx2.toFixed(1)}" y2="${ty2.toFixed(1)}" stroke="${atm.accent}" stroke-width="${i % 3 === 0 ? 2.2 : 1.2}" stroke-linecap="round" opacity="${i % 3 === 0 ? '0.68' : '0.32'}" />`;
  }).join('');

  const mainTitle = isEn ? 'Start Your Annual Coding Story' : '开启你的年度编码档案';
  const subRaw = isEn
    ? 'Complete your first session in Antigravity to unlock your 6-chapter local annual replay.'
    : '在 Antigravity 中完成首次协作，GravityBox 将基于本地账本自动点亮 6 章年度总结。';
  const subLines = wrapVisualLines(subRaw, isEn ? 66 : 48, 2);
  const titleY = heroY + heroH - 104;

  const heroBlock = [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="${heroY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="19.5" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX + innerW}" y="${heroY}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="17" font-weight="600" fill="${atm.textMuted}">${escapeXml(eyebrowRight)}</text>`,
    `<circle cx="${cx}" cy="${emblemCy}" r="${ringR3}" fill="none" stroke="${atm.border}" stroke-width="1.2" stroke-dasharray="4 7" opacity="0.85" />`,
    `<circle cx="${cx}" cy="${emblemCy}" r="${ringR2}" fill="none" stroke="${atm.accent}" stroke-width="1.4" stroke-opacity="0.34" />`,
    `<circle cx="${cx}" cy="${emblemCy}" r="${ringR1}" fill="${atm.soft}" stroke="${atm.accent}" stroke-width="1.8" stroke-opacity="0.52" />`,
    ticks,
    renderArchMark(cx - 38, emblemCy - 38, 76, 'mono', uid, atm.accent, 0.96, atm.isDark),
    `<text x="${cx}" y="${titleY}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${fitFontSize(mainTitle, innerW, 56, 36, 900)}" font-weight="900" letter-spacing="${isEn ? '-1.2' : '-0.8'}" fill="${atm.textPrimary}">${escapeXml(mainTitle)}</text>`,
    ...subLines.map(
      (ln, idx) =>
        `<text x="${cx}" y="${(titleY + 48 + idx * 34).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${fitFontSize(ln, innerW - 32, 24, 17, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    `</g>`,
  ].join('');

  interface PreviewCardSpec {
    step: string;
    tag: string;
    title: string;
    desc: string;
    tint: string;
  }

  const cards: PreviewCardSpec[] = [
    {
      step: 'CH 01–02',
      tag: isEn ? 'VOLUME & ENGINE' : '算力与本命引擎',
      title: isEn ? 'Compute Odometer & Primary Model Evolution' : '全年总算力翻牌与本命模型演进',
      desc: isEn
        ? 'Tracks total token throughput, primary engine share ring, and your monthly era transitions.'
        : '自动核算全年 Token 吞吐、主力模型算力份额环、逐月波峰与时代换挡轨迹。',
      tint: atm.accent,
    },
    {
      step: 'CH 03–04',
      tag: isEn ? 'LEVERAGE & FLOW' : '炼金与心流节律',
      title: isEn ? 'Prompt Cache Leverage & 24h Coding Clock' : '缓存复用杠杆、24 小时星盘与深潜战役',
      desc: isEn
        ? 'Measures context cache reuse ratios, golden coding hours, and stage bursts in your deepest session.'
        : '精准统计上下文命中复用复利、黄金心流时段生物钟，以及单场最长推演的分段算力爆发。',
      tint: atm.alt,
    },
    {
      step: 'CH 05–06',
      tag: isEn ? 'MILESTONES & PASSPORT' : '坐标与算力护照',
      title: isEn ? 'Memorable Timestamps, Honors & Activity Heatmap' : '真实高光坐标、荣耀勋章与 365 天热力图',
      desc: isEn
        ? 'Anchors midnight sessions, peak surges, unbroken streaks, verified medals, and your developer passport.'
        : '定格深夜守夜、巅峰爆发日与连续不熄火坐标，自动点亮年度勋章柜与开发者算力护照。',
      tint: atm.isDark ? '#34D399' : '#047857',
    },
  ];

  const cardsSvg = cards
    .map((card, i) => {
      const cy = stack.y[i + 1]!;
      const ch = stack.h[i + 1]!;
      const padIn = 34;
      const contentX = padX + padIn;
      const contentW = innerW - padIn * 2;
      const titleFitted = fitAndTruncate(card.title, contentW, 27, 20, 800);
      const descLines = wrapVisualLines(card.desc, isEn ? 72 : 56, 2);
      const badgeY = cy + 48;
      const headingY = cy + Math.round(ch * 0.50);
      const descStartY = headingY + 40;
      return [
        `<g class="gb-anim-rise" style="--i:${i}">`,
        renderGlassRect(padX, cy, innerW, ch, 28, atm, uid, { strong: i === 0 }),
        `<rect x="${contentX}" y="${(badgeY - 16).toFixed(1)}" width="112" height="30" rx="15" fill="${atm.soft}" />`,
        `<text x="${(contentX + 56).toFixed(1)}" y="${(badgeY - 1).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="14.5" font-weight="800" fill="${card.tint}">${escapeXml(card.step)}</text>`,
        `<text x="${padX + innerW - padIn}" y="${(badgeY - 1).toFixed(1)}" text-anchor="end" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16" font-weight="700" letter-spacing="${isEn ? '1.2' : '0.6'}" fill="${atm.textMuted}">${escapeXml(card.tag)}</text>`,
        `<text x="${contentX}" y="${headingY}" font-family="${SANS_FONT}" font-size="${titleFitted.fs}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(titleFitted.text)}</text>`,
        ...descLines.map(
          (ln, li) =>
            `<text x="${contentX}" y="${(descStartY + li * 30).toFixed(1)}" font-family="${SANS_FONT}" font-size="${fitFontSize(ln, contentW, 19.5, 15.5, 500)}" font-weight="500" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
        ),
        `</g>`,
      ].join('');
    })
    .join('');

  // Bottom Zero-PII privacy assurance & action hint strip
  const footY = stack.y[4]!;
  const footH = stack.h[4]!;
  const footHeadline = isEn
    ? '100% Local SQLite Ledger · Zero Upload · Zero Telemetry'
    : '纯本地 SQLite 账本核算 · 零上传 · 零遥测';
  const footSub = isEn
    ? 'Switch to a period with activity or begin coding in Antigravity to enable PNG, Long Scroll & PDF export.'
    : '当前筛选周期尚无记录，开始编码或切换至有数据的年份后即可一键导出高清海报、长图与 PDF。';
  const footHeadlineFitted = fitAndTruncate(footHeadline, innerW - 64, 22, 16, 800);
  const footSubLines = wrapVisualLines(footSub, isEn ? 78 : 64, 2);

  const footStrip = [
    `<g class="gb-anim-fade">`,
    renderGlassRect(padX, footY, innerW, footH, 24, atm, uid, { alt: atm.isDark, shadow: false }),
    `<text x="${cx}" y="${(footY + 46).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${footHeadlineFitted.fs}" font-weight="800" fill="${atm.accent}">${escapeXml(footHeadlineFitted.text)}</text>`,
    ...footSubLines.map(
      (ln, li) =>
        `<text x="${cx}" y="${(footY + 86 + li * 28).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${fitFontSize(ln, innerW - 64, 17.5, 14.5, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    `</g>`,
  ].join('');

  return heroBlock + cardsSvg + footStrip;
}
