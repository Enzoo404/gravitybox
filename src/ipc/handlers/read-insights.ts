import type { IpcHandlerContext, IpcReplyFn } from '../context.js';
import { normalizeLocale } from '../../i18n.js';
import { INSIGHT_CARD_ORDER, type InsightCardId, type InsightsRangePreset } from '../../usage-insights.js';
import { ANNUAL_SLIDE_ORDER, type AnnualReportPeriod, type AnnualSlideId } from '../../annual-report.js';
import {
  renderAnnualLongPosterSvg,
  renderAnnualPdfPageSvgs,
  renderAnnualSlidePosterSvg,
  renderAnnualSummaryPosterSvg,
  renderInsightCardPosterSvg,
  type PosterAspect,
  type PosterKind,
  type PosterRenderOptions,
  type PosterTheme,
} from '../../insights-poster.js';

const VALID_INSIGHTS_RANGES = new Set<InsightsRangePreset>(['30d', '90d', '365d', 'all']);
const VALID_CARD_IDS = new Set<InsightCardId>(INSIGHT_CARD_ORDER);
const VALID_ANNUAL_SLIDE_IDS = new Set<AnnualSlideId>(ANNUAL_SLIDE_ORDER);
const VALID_POSTER_KINDS = new Set<PosterKind>(['card', 'annual_slide', 'annual_summary', 'annual_long', 'annual_pdf_pages']);
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

function parseInsightsRange(raw: unknown): InsightsRangePreset {
  const s = String(raw ?? '').trim();
  return VALID_INSIGHTS_RANGES.has(s as InsightsRangePreset) ? (s as InsightsRangePreset) : '90d';
}

function parseAnnualPeriod(raw: unknown): AnnualReportPeriod | undefined {
  if (raw === 'rolling_365') return 'rolling_365';
  if (raw === 'all_time') return 'all_time';
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (Number.isInteger(n) && n >= 2020 && n <= 2100) return n;
  return undefined;
}

function sanitizeFilterId(raw: unknown): string {
  if (typeof raw !== 'string') return 'all';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || CONTROL_CHAR_RE.test(trimmed)) return 'all';
  return trimmed;
}

function parseOptionalLocale(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  return normalizeLocale(raw.trim()) ?? undefined;
}

function parsePosterAspect(raw: unknown): PosterAspect | undefined {
  if (raw === '9:16') return '9:16';
  if (raw === '4:5') return '4:5';
  if (raw === '3:4') return '3:4';
  return undefined;
}

export async function handleInsightsReadCommand(
  command: string,
  parsed: any,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext,
): Promise<boolean> {
  if (command === 'insights_summary') {
    const force = Boolean(parsed?.force);
    const range = parseInsightsRange(parsed?.range);
    const targetAccountId = sanitizeFilterId(parsed?.accountId);
    const targetEnvironmentId = sanitizeFilterId(parsed?.environmentId);
    const locale = parseOptionalLocale(parsed?.locale);

    if (force || ctx.getAccountSyncedAt() === 0) {
      await ctx.syncActiveAccountToUsageManager().catch(() => {});
    } else {
      void ctx.syncActiveAccountToUsageManager().catch(() => {});
    }
    if (force) {
      await ctx.runBoundedRemoteSyncForDemand(12_000);
    } else {
      ctx.syncRemoteTargetStateAndMaybeTriggerSync();
    }

    const report = await ctx.usageManager.getInsightsSummary({
      range,
      accountId: targetAccountId,
      environmentId: targetEnvironmentId,
      ...(locale ? { locale } : {}),
      force,
    });
    reply({ ok: true, report });
    return true;
  }

  if (command === 'annual_report') {
    const force = Boolean(parsed?.force);
    const year = parseAnnualPeriod(parsed?.year);
    const targetAccountId = sanitizeFilterId(parsed?.accountId);
    const targetEnvironmentId = sanitizeFilterId(parsed?.environmentId);
    const locale = parseOptionalLocale(parsed?.locale);

    if (force || ctx.getAccountSyncedAt() === 0) {
      await ctx.syncActiveAccountToUsageManager().catch(() => {});
    } else {
      void ctx.syncActiveAccountToUsageManager().catch(() => {});
    }
    if (force) {
      await ctx.runBoundedRemoteSyncForDemand(12_000);
    } else {
      ctx.syncRemoteTargetStateAndMaybeTriggerSync();
    }

    const report = await ctx.usageManager.getAnnualReport({
      year,
      accountId: targetAccountId,
      environmentId: targetEnvironmentId,
      ...(locale ? { locale } : {}),
      force,
    });
    reply({ ok: true, report });
    return true;
  }

  if (command === 'insights_poster_svg') {
    const rawKind = String(parsed?.kind ?? '').trim() as PosterKind;
    const kind: PosterKind = VALID_POSTER_KINDS.has(rawKind) ? rawKind : 'card';
    const theme: PosterTheme = parsed?.theme === 'light' ? 'light' : 'dark';
    const showQrCode = parsed?.showQrCode !== false;
    const qrOnAllPages = typeof parsed?.qrOnAllPages === 'boolean' ? parsed.qrOnAllPages : undefined;
    const nickname = typeof parsed?.nickname === 'string' ? parsed.nickname : '';
    const targetAccountId = sanitizeFilterId(parsed?.accountId);
    const targetEnvironmentId = sanitizeFilterId(parsed?.environmentId);
    const locale = parseOptionalLocale(parsed?.locale);
    // Annual report posters now lock to canonical 3:4 aspect; still validate optional aspect input gracefully.
    const requestedAspect = parsePosterAspect(parsed?.aspect);

    if (kind === 'card') {
      const rawCardId = String(parsed?.cardId ?? '').trim() as InsightCardId;
      const cardId: InsightCardId = VALID_CARD_IDS.has(rawCardId) ? rawCardId : 'dev_profile';
      const range = parseInsightsRange(parsed?.range);
      const subMode = typeof parsed?.subMode === 'number' && Number.isFinite(parsed.subMode)
        ? Math.max(0, Math.min(64, Math.trunc(parsed.subMode)))
        : 0;
      const seriesId = typeof parsed?.seriesId === 'string' && parsed.seriesId.trim().length > 0
        ? parsed.seriesId.trim().slice(0, 128)
        : undefined;
      const report = await ctx.usageManager.getInsightsSummary({
        range,
        accountId: targetAccountId,
        environmentId: targetEnvironmentId,
        ...(locale ? { locale } : {}),
        force: false,
      });
      const poster = renderInsightCardPosterSvg(report, cardId, {
        theme,
        showQrCode,
        nickname,
        subMode,
        ...(seriesId ? { seriesId } : {}),
      });
      reply({ ok: true, ...poster });
      return true;
    }

    const year = parseAnnualPeriod(parsed?.year);
    const annual = await ctx.usageManager.getAnnualReport({
      year,
      accountId: targetAccountId,
      environmentId: targetEnvironmentId,
      ...(locale ? { locale } : {}),
      force: false,
    });
    if (kind === 'annual_slide') {
      const rawSlideId = String(parsed?.slideId ?? '').trim() as AnnualSlideId;
      const slideId: AnnualSlideId = VALID_ANNUAL_SLIDE_IDS.has(rawSlideId) ? rawSlideId : 'cover';
      const poster = renderAnnualSlidePosterSvg(annual, slideId, {
        theme,
        showQrCode: true,
        nickname,
        aspect: requestedAspect ?? '3:4',
      });
      reply({ ok: true, ...poster });
      return true;
    }
    const baseAnnualOptions = {
      theme,
      showQrCode: true,
      nickname,
      aspect: (kind === 'annual_summary' ? (requestedAspect ?? '9:16') : '3:4') as PosterAspect,
      ...(qrOnAllPages !== undefined ? { qrOnAllPages } : {}),
    } as PosterRenderOptions;
    const poster = kind === 'annual_long'
      ? renderAnnualLongPosterSvg(annual, baseAnnualOptions)
      : kind === 'annual_pdf_pages'
        ? renderAnnualPdfPageSvgs(annual, baseAnnualOptions)
        : renderAnnualSummaryPosterSvg(annual, baseAnnualOptions);
    reply({ ok: true, ...poster });
    return true;
  }

  return false;
}
