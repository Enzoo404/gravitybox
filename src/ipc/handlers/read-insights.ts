import type { IpcHandlerContext, IpcReplyFn } from '../context.js';
import type { IpcCommandPayload } from '../protocol.js';
import { bt, normalizeLocale } from '../../i18n.js';
import { INSIGHT_CARD_ORDER } from '../../insights/constants.js';
import type { InsightCardId, InsightsRangePreset } from '../../insights/types.js';
import { ANNUAL_SLIDE_ORDER, type AnnualReportPeriod, type AnnualSlideId } from '../../insights/annual-types.js';
import type {
  PosterAspect,
  PosterKind,
  PosterRenderOptions,
  PosterTheme,
} from '../../insights-poster.js';

const VALID_INSIGHTS_RANGES = new Set<InsightsRangePreset>(['30d', '90d', '365d', 'all']);
const VALID_CARD_IDS = new Set<InsightCardId>(INSIGHT_CARD_ORDER);
const VALID_ANNUAL_SLIDE_IDS = new Set<AnnualSlideId>(ANNUAL_SLIDE_ORDER);
const VALID_POSTER_KINDS = new Set<PosterKind>(['card', 'annual_slide', 'annual_summary', 'annual_long', 'annual_pdf_pages']);
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const STRICT_YEAR_STRING_RE = /^\d{4}$/;

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function parseStrictForce(raw: unknown): ParseResult<boolean> {
  if (raw === undefined) return { ok: true, value: false };
  if (typeof raw !== 'boolean') {
    return { ok: false, error: 'INVALID_FORCE_FLAG: force must be a boolean' };
  }
  return { ok: true, value: raw };
}

function parseInsightsRange(raw: unknown): ParseResult<InsightsRangePreset> {
  if (raw === undefined) return { ok: true, value: '90d' };
  if (typeof raw !== 'string') {
    return { ok: false, error: 'INVALID_INSIGHTS_RANGE: range must be one of 30d, 90d, 365d, all' };
  }
  const s = raw.trim();
  if (!VALID_INSIGHTS_RANGES.has(s as InsightsRangePreset)) {
    return { ok: false, error: 'INVALID_INSIGHTS_RANGE: range must be one of 30d, 90d, 365d, all' };
  }
  return { ok: true, value: s as InsightsRangePreset };
}

function parseAnnualPeriod(raw: unknown): ParseResult<AnnualReportPeriod | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === 'rolling_365') return { ok: true, value: 'rolling_365' };
  if (raw === 'all_time') return { ok: true, value: 'all_time' };
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw >= 2020 && raw <= 2100) {
      return { ok: true, value: raw };
    }
    return { ok: false, error: 'INVALID_ANNUAL_PERIOD: year must be 2020..2100, rolling_365, or all_time' };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === 'rolling_365') return { ok: true, value: 'rolling_365' };
    if (trimmed === 'all_time') return { ok: true, value: 'all_time' };
    if (STRICT_YEAR_STRING_RE.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && n >= 2020 && n <= 2100) {
        return { ok: true, value: n };
      }
    }
  }
  return { ok: false, error: 'INVALID_ANNUAL_PERIOD: year must be 2020..2100, rolling_365, or all_time' };
}

function parseStrictFilterId(raw: unknown, field: 'accountId' | 'environmentId'): ParseResult<string> {
  if (raw === undefined) return { ok: true, value: 'all' };
  if (typeof raw !== 'string') {
    return { ok: false, error: `INVALID_${field.toUpperCase()}: ${field} must be a non-empty string` };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: `INVALID_${field.toUpperCase()}: ${field} is empty, too long, or contains control characters` };
  }
  return { ok: true, value: trimmed };
}

function parseOptionalSeriesId(raw: unknown): ParseResult<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: 'INVALID_SERIES_ID: seriesId must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: 'INVALID_SERIES_ID: seriesId is empty, too long, or contains control characters' };
  }
  return { ok: true, value: trimmed };
}

function parseOptionalSnapshotId(raw: unknown): ParseResult<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: 'INVALID_SNAPSHOT_ID: snapshotId must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: 'INVALID_SNAPSHOT_ID: snapshotId is invalid' };
  }
  return { ok: true, value: trimmed };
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
  parsed: IpcCommandPayload,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext,
): Promise<boolean> {
  if (command === 'insights_summary') {
    const forceRes = parseStrictForce(parsed?.force);
    if (!forceRes.ok) { reply({ ok: false, error: forceRes.error }); return true; }
    const rangeRes = parseInsightsRange(parsed?.range);
    if (!rangeRes.ok) { reply({ ok: false, error: rangeRes.error }); return true; }
    const accRes = parseStrictFilterId(parsed?.accountId, 'accountId');
    if (!accRes.ok) { reply({ ok: false, error: accRes.error }); return true; }
    const envRes = parseStrictFilterId(parsed?.environmentId, 'environmentId');
    if (!envRes.ok) { reply({ ok: false, error: envRes.error }); return true; }

    const force = forceRes.value;
    const range = rangeRes.value;
    const targetAccountId = accRes.value;
    const targetEnvironmentId = envRes.value;
    const locale = parseOptionalLocale(parsed?.locale);

    if (force || ctx.getAccountSyncedAt() === 0) {
      await ctx.syncActiveAccountToUsageManager().catch(() => {});
    } else {
      void ctx.syncActiveAccountToUsageManager().catch(() => {});
    }
    if (force) {
      await ctx.runBoundedRemoteSyncForDemand(12_000, ctx.signal);
    } else {
      ctx.syncRemoteTargetStateAndMaybeTriggerSync();
    }
    if (ctx.signal?.aborted) { reply({ ok: false, error: 'aborted' }); return true; }

    const report = await ctx.usageManager.getInsightsSummary({
      range,
      accountId: targetAccountId,
      environmentId: targetEnvironmentId,
      ...(locale ? { locale } : {}),
      force,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    reply({ ok: true, report });
    return true;
  }

  if (command === 'annual_report') {
    const forceRes = parseStrictForce(parsed?.force);
    if (!forceRes.ok) { reply({ ok: false, error: forceRes.error }); return true; }
    const yearRes = parseAnnualPeriod(parsed?.year);
    if (!yearRes.ok) { reply({ ok: false, error: yearRes.error }); return true; }
    const accRes = parseStrictFilterId(parsed?.accountId, 'accountId');
    if (!accRes.ok) { reply({ ok: false, error: accRes.error }); return true; }
    const envRes = parseStrictFilterId(parsed?.environmentId, 'environmentId');
    if (!envRes.ok) { reply({ ok: false, error: envRes.error }); return true; }

    const force = forceRes.value;
    const year = yearRes.value;
    const targetAccountId = accRes.value;
    const targetEnvironmentId = envRes.value;
    const locale = parseOptionalLocale(parsed?.locale);

    if (force || ctx.getAccountSyncedAt() === 0) {
      await ctx.syncActiveAccountToUsageManager().catch(() => {});
    } else {
      void ctx.syncActiveAccountToUsageManager().catch(() => {});
    }
    if (force) {
      await ctx.runBoundedRemoteSyncForDemand(12_000, ctx.signal);
    } else {
      ctx.syncRemoteTargetStateAndMaybeTriggerSync();
    }
    if (ctx.signal?.aborted) { reply({ ok: false, error: 'aborted' }); return true; }

    const report = await ctx.usageManager.getAnnualReport({
      year,
      accountId: targetAccountId,
      environmentId: targetEnvironmentId,
      ...(locale ? { locale } : {}),
      force,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    reply({ ok: true, report });
    return true;
  }

  if (command === 'insights_poster_svg') {
    const accRes = parseStrictFilterId(parsed?.accountId, 'accountId');
    if (!accRes.ok) { reply({ ok: false, error: accRes.error }); return true; }
    const envRes = parseStrictFilterId(parsed?.environmentId, 'environmentId');
    if (!envRes.ok) { reply({ ok: false, error: envRes.error }); return true; }
    const snapRes = parseOptionalSnapshotId(parsed?.snapshotId);
    if (!snapRes.ok) { reply({ ok: false, error: snapRes.error }); return true; }

    let kind: PosterKind = 'card';
    if (parsed?.kind !== undefined) {
      if (typeof parsed.kind !== 'string' || !VALID_POSTER_KINDS.has(parsed.kind.trim() as PosterKind)) {
        reply({ ok: false, error: 'INVALID_POSTER_KIND: unsupported poster kind' });
        return true;
      }
      kind = parsed.kind.trim() as PosterKind;
    }

    const theme: PosterTheme = parsed?.theme === 'light' ? 'light' : 'dark';
    const showQrCode = parsed?.showQrCode !== false;
    const qrOnAllPages = typeof parsed?.qrOnAllPages === 'boolean' ? parsed.qrOnAllPages : undefined;
    const hideProgressDots = parsed?.hideProgressDots === true;
    if (parsed?.hideEquivalentCost !== undefined && typeof parsed.hideEquivalentCost !== 'boolean') {
      reply({ ok: false, error: 'INVALID_HIDE_EQUIVALENT_COST: hideEquivalentCost must be a boolean' });
      return true;
    }
    const hideEquivalentCost = parsed?.hideEquivalentCost === true;
    if (parsed?.forPdf !== undefined && typeof parsed.forPdf !== 'boolean') {
      reply({ ok: false, error: 'INVALID_FOR_PDF: forPdf must be a boolean' });
      return true;
    }
    const forPdf = parsed?.forPdf === true;
    if (parsed?.nickname !== undefined && parsed?.nickname !== null && typeof parsed.nickname !== 'string') {
      reply({ ok: false, error: 'INVALID_NICKNAME: nickname must be a string' });
      return true;
    }
    const nickname = typeof parsed?.nickname === 'string' ? parsed.nickname : '';
    if (nickname.length > 128) {
      reply({ ok: false, error: 'INVALID_NICKNAME: nickname must not exceed 128 characters' });
      return true;
    }
    const targetAccountId = accRes.value;
    const targetEnvironmentId = envRes.value;
    const snapshotId = snapRes.value;
    const locale = parseOptionalLocale(parsed?.locale);
    const requestedAspect = parsePosterAspect(parsed?.aspect);

    if (kind === 'card') {
      let cardId: InsightCardId = 'dev_profile';
      if (parsed?.cardId !== undefined) {
        if (typeof parsed.cardId !== 'string' || !VALID_CARD_IDS.has(parsed.cardId.trim() as InsightCardId)) {
          reply({ ok: false, error: 'INVALID_CARD_ID: unsupported insight card id' });
          return true;
        }
        cardId = parsed.cardId.trim() as InsightCardId;
      }
      const rangeRes = parseInsightsRange(parsed?.range);
      if (!rangeRes.ok) { reply({ ok: false, error: rangeRes.error }); return true; }
      const seriesRes = parseOptionalSeriesId(parsed?.seriesId);
      if (!seriesRes.ok) { reply({ ok: false, error: seriesRes.error }); return true; }

      const range = rangeRes.value;
      const hasExplicitSubMode = parsed?.subMode !== undefined && parsed?.subMode !== null;
      let subMode = 0;
      if (hasExplicitSubMode) {
        if (typeof parsed.subMode !== 'number' || !Number.isSafeInteger(parsed.subMode) || parsed.subMode < 0) {
          reply({ ok: false, error: 'INVALID_SUB_MODE: subMode must be a non-negative integer' });
          return true;
        }
        subMode = parsed.subMode;
      }
      const seriesId = seriesRes.value;

      let report;
      if (snapshotId) {
        const resolved = ctx.usageManager.resolveInsightsSnapshot?.(snapshotId, {
          range,
          accountId: targetAccountId,
          environmentId: targetEnvironmentId,
          ...(locale ? { locale } : {}),
        }) ?? null;
        if (!resolved) {
          reply({
            ok: false,
            errorCode: 'snapshot_expired',
            error: bt('insights.export.snapshot_expired'),
          });
          return true;
        }
        report = resolved;
      } else {
        if (ctx.signal?.aborted) { reply({ ok: false, error: 'aborted' }); return true; }
        report = await ctx.usageManager.getInsightsSummary({
          range,
          accountId: targetAccountId,
          environmentId: targetEnvironmentId,
          ...(locale ? { locale } : {}),
          force: false,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        if (ctx.signal?.aborted) { reply({ ok: false, error: 'aborted' }); return true; }
      }

      if (cardId === 'quota_value') {
        const quotaSeries = report.cards.quota_value?.data?.series;
        if (seriesId !== undefined) {
          const matched = Array.isArray(quotaSeries) && quotaSeries.some((s: { series_id?: string }) => s.series_id === seriesId);
          if (!matched) {
            reply({ ok: false, error: 'INVALID_SERIES_ID: requested quota series no longer exists in report; please refresh' });
            return true;
          }
        } else if (hasExplicitSubMode && Array.isArray(quotaSeries) && quotaSeries.length > 0 && subMode >= quotaSeries.length) {
          // D24: Validate explicit quota_value subMode against actual series length instead of silently clamping at 64
          reply({ ok: false, error: `INVALID_SUB_MODE: subMode ${subMode} exceeds available quota series count (${quotaSeries.length})` });
          return true;
        }
      }

      const { renderInsightCardPosterSvg } = await import('../../insights-poster.js');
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

    const yearRes = parseAnnualPeriod(parsed?.year);
    if (!yearRes.ok) { reply({ ok: false, error: yearRes.error }); return true; }
    const year = yearRes.value;

    let annual;
    if (snapshotId) {
      const resolved = ctx.usageManager.resolveAnnualSnapshot?.(snapshotId, {
        year,
        accountId: targetAccountId,
        environmentId: targetEnvironmentId,
        ...(locale ? { locale } : {}),
      }) ?? null;
      if (!resolved) {
        reply({
          ok: false,
          errorCode: 'snapshot_expired',
          error: bt('insights.export.snapshot_expired'),
        });
        return true;
      }
      annual = resolved;
    } else {
      if (ctx.signal?.aborted) { reply({ ok: false, error: 'aborted' }); return true; }
      annual = await ctx.usageManager.getAnnualReport({
        year,
        accountId: targetAccountId,
        environmentId: targetEnvironmentId,
        ...(locale ? { locale } : {}),
        force: false,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      if (ctx.signal?.aborted) { reply({ ok: false, error: 'aborted' }); return true; }
    }

    if (kind === 'annual_slide') {
      let slideId: AnnualSlideId = 'cover';
      if (parsed?.slideId !== undefined) {
        if (typeof parsed.slideId !== 'string' || !VALID_ANNUAL_SLIDE_IDS.has(parsed.slideId.trim() as AnnualSlideId)) {
          reply({ ok: false, error: 'INVALID_SLIDE_ID: unsupported annual slide id' });
          return true;
        }
        slideId = parsed.slideId.trim() as AnnualSlideId;
      }
      const { renderAnnualSlidePosterSvg } = await import('../../insights-poster.js');
      const poster = renderAnnualSlidePosterSvg(annual, slideId, {
        annualStyle: 'orbit',
        theme,
        showQrCode,
        nickname,
        aspect: requestedAspect ?? '3:4',
        ...(qrOnAllPages !== undefined ? { qrOnAllPages } : {}),
        ...(hideProgressDots ? { hideProgressDots: true } : {}),
        ...(hideEquivalentCost ? { hideEquivalentCost: true } : {}),
        ...(forPdf ? { forPdf: true } : {}),
      });
      reply({ ok: true, ...poster });
      return true;
    }
    const baseAnnualOptions: PosterRenderOptions = {
      annualStyle: 'orbit',
      theme,
      showQrCode,
      nickname,
      aspect: requestedAspect ?? '3:4',
      ...(qrOnAllPages !== undefined ? { qrOnAllPages } : {}),
      ...(hideProgressDots ? { hideProgressDots: true } : {}),
      ...(hideEquivalentCost ? { hideEquivalentCost: true } : {}),
      ...(forPdf ? { forPdf: true } : {}),
    };
    const {
      renderAnnualLongPosterSvg,
      renderAnnualPdfPageSvgs,
      renderAnnualSummaryPosterSvg,
    } = await import('../../insights-poster.js');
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
