import type { IpcHandlerContext, IpcReplyFn } from '../context.js';
import { INSIGHT_CARD_ORDER, type InsightCardId, type InsightsRangePreset } from '../../usage-insights.js';
import type { AnnualReportPeriod } from '../../annual-report.js';
import {
  renderAnnualLongPosterSvg,
  renderAnnualPdfPageSvgs,
  renderAnnualSummaryPosterSvg,
  renderInsightCardPosterSvg,
  type PosterKind,
  type PosterTheme,
} from '../../insights-poster.js';

const VALID_INSIGHTS_RANGES = new Set<InsightsRangePreset>(['30d', '90d', '365d', 'all']);
const VALID_CARD_IDS = new Set<InsightCardId>(INSIGHT_CARD_ORDER);
const VALID_POSTER_KINDS = new Set<PosterKind>(['card', 'annual_summary', 'annual_long', 'annual_pdf_pages']);

function parseInsightsRange(raw: unknown): InsightsRangePreset {
  const s = String(raw ?? '').trim();
  return VALID_INSIGHTS_RANGES.has(s as InsightsRangePreset) ? (s as InsightsRangePreset) : '90d';
}

function parseAnnualPeriod(raw: unknown): AnnualReportPeriod | undefined {
  if (raw === 'rolling_365') return 'rolling_365';
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (Number.isInteger(n) && n >= 2020 && n <= 2100) return n;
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
    const targetAccountId = typeof parsed?.accountId === 'string' && parsed.accountId.trim()
      ? parsed.accountId.trim()
      : 'all';
    const targetEnvironmentId = typeof parsed?.environmentId === 'string' && parsed.environmentId.trim()
      ? parsed.environmentId.trim()
      : 'all';

    if (force || ctx.getAccountSyncedAt() === 0) {
      await ctx.syncActiveAccountToUsageManager().catch(() => {});
    } else {
      void ctx.syncActiveAccountToUsageManager().catch(() => {});
    }
    if (force) {
      await ctx.runBoundedRemoteSyncForDemand(6_000);
    } else {
      ctx.syncRemoteTargetStateAndMaybeTriggerSync();
    }

    const report = await ctx.usageManager.getInsightsSummary({
      range,
      accountId: targetAccountId,
      environmentId: targetEnvironmentId,
      force,
    });
    reply({ ok: true, report });
    return true;
  }

  if (command === 'annual_report') {
    const force = Boolean(parsed?.force);
    const year = parseAnnualPeriod(parsed?.year);
    const targetAccountId = typeof parsed?.accountId === 'string' && parsed.accountId.trim()
      ? parsed.accountId.trim()
      : 'all';
    const targetEnvironmentId = typeof parsed?.environmentId === 'string' && parsed.environmentId.trim()
      ? parsed.environmentId.trim()
      : 'all';

    if (force || ctx.getAccountSyncedAt() === 0) {
      await ctx.syncActiveAccountToUsageManager().catch(() => {});
    } else {
      void ctx.syncActiveAccountToUsageManager().catch(() => {});
    }
    if (force) {
      await ctx.runBoundedRemoteSyncForDemand(6_000);
    } else {
      ctx.syncRemoteTargetStateAndMaybeTriggerSync();
    }

    const report = await ctx.usageManager.getAnnualReport({
      year,
      accountId: targetAccountId,
      environmentId: targetEnvironmentId,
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
    const nickname = typeof parsed?.nickname === 'string' ? parsed.nickname : '';
    const targetAccountId = typeof parsed?.accountId === 'string' && parsed.accountId.trim()
      ? parsed.accountId.trim()
      : 'all';
    const targetEnvironmentId = typeof parsed?.environmentId === 'string' && parsed.environmentId.trim()
      ? parsed.environmentId.trim()
      : 'all';

    if (kind === 'card') {
      const rawCardId = String(parsed?.cardId ?? '').trim() as InsightCardId;
      const cardId: InsightCardId = VALID_CARD_IDS.has(rawCardId) ? rawCardId : 'dev_profile';
      const range = parseInsightsRange(parsed?.range);
      const report = await ctx.usageManager.getInsightsSummary({
        range,
        accountId: targetAccountId,
        environmentId: targetEnvironmentId,
        force: false,
      });
      const poster = renderInsightCardPosterSvg(report, cardId, { theme, showQrCode, nickname });
      reply({ ok: true, ...poster });
      return true;
    }

    const year = parseAnnualPeriod(parsed?.year);
    const annual = await ctx.usageManager.getAnnualReport({
      year,
      accountId: targetAccountId,
      environmentId: targetEnvironmentId,
      force: false,
    });
    const poster = kind === 'annual_long'
      ? renderAnnualLongPosterSvg(annual, { theme, showQrCode, nickname })
      : kind === 'annual_pdf_pages'
        ? renderAnnualPdfPageSvgs(annual, { theme, showQrCode, nickname })
        : renderAnnualSummaryPosterSvg(annual, { theme, showQrCode, nickname });
    reply({ ok: true, ...poster });
    return true;
  }

  return false;
}
