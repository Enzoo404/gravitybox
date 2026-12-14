import { computeAnnualMonthlyComputeSeries } from './annual-metrics.js';
import {
  annualRound1,
  formatAnnualCompactTokens,
  formatAnnualDurationHuman,
  formatAnnualUsd,
  formatHumanMonth,
  translateAnnual,
} from './annual-format.js';
import type {
  AnnualDailyActivityCell,
  AnnualMilestone,
  AnnualModelBond,
  AnnualModelEraArchetype,
  AnnualModelTransitionMoment,
  AnnualMonthlyTopModel,
  AnnualPeakDayStory,
  AnnualReportBounds,
  AnnualReportSlide,
  AnnualWeeklyRhythm,
  AnnualYoYComparison,
  MonthlyAccumulatorRow,
} from './annual-types.js';
import type {
  CacheHitCardData,
  CodingMomentRecord,
  CodingRhythmCardData,
  ComputeValueCardData,
  DevProfileCardData,
  InsightsLocale,
  InsightsReportMeta,
  ModelMixCardData,
  ModelMixEntry,
  SessionDepthCardData,
  StreakDateRange,
  TokenVelocityCardData,
} from './types.js';

export interface AnnualSlidesBuildContext {
  locale: InsightsLocale;
  bounds: AnnualReportBounds;
  hasData: boolean;
  meta: InsightsReportMeta;
  compute: ComputeValueCardData;
  models: ModelMixCardData;
  cache: CacheHitCardData;
  rhythm: CodingRhythmCardData;
  velocity: TokenVelocityCardData;
  sessions: SessionDepthCardData;
  profile: DevProfileCardData;
  monthsSorted: MonthlyAccumulatorRow[];
  monthlyTopModels: AnnualMonthlyTopModel[];
  modelSwitchCount: number;
  primaryTransition: AnnualModelTransitionMoment | null;
  eraArchetype: AnnualModelEraArchetype;
  eraArchetypeLabel: string;
  topMonths: MonthlyAccumulatorRow[];
  peakMonthlyModel: AnnualMonthlyTopModel | null;
  latestMonthlyModel: AnnualMonthlyTopModel | null;
  bestCacheMonth: MonthlyAccumulatorRow | null;
  actualStart: string | null;
  actualEnd: string | null;
  firstSeenDate: string | null;
  expectedStart: string | null;
  sinceFormatted: string;
  endMonthFormatted: string;
  showInProgressCoverTone: boolean;
  isYearEndReviewSeason: boolean;
  isPartialCoverage: boolean;
  periodTitle: string;
  dailyAvgTokens: number;
  dailyAvgOutputTokens: number;
  peakDayMultiplier: number | null;
  cacheCompressionRatio: number | null;
  peakDayStory: AnnualPeakDayStory | null;
  nightMoment: CodingMomentRecord | null;
  earlyBirdMoment: CodingMomentRecord | null;
  longestStreakRange: StreakDateRange | null;
  topModel: ModelMixEntry | null;
  topModelCallsPerTen: number;
  modelBond: AnnualModelBond;
  milestones: AnnualMilestone[];
  hasSsh: boolean;
  passportSerial: string;
  closingNote: string;
  dailyActivity: AnnualDailyActivityCell[];
  yoyComparison: AnnualYoYComparison | null;
  weeklyRhythm: AnnualWeeklyRhythm;
  longestSessionCurve: number[];
}

export function buildAnnualReportSlides(ctx: AnnualSlidesBuildContext): AnnualReportSlide[] {
  const {
    locale,
    bounds,
    hasData,
    meta,
    compute,
    models,
    cache,
    rhythm,
    velocity,
    sessions,
    profile,
    monthsSorted,
    monthlyTopModels,
    modelSwitchCount,
    primaryTransition,
    eraArchetype,
    eraArchetypeLabel,
    topMonths,
    peakMonthlyModel,
    latestMonthlyModel,
    bestCacheMonth,
    actualStart,
    actualEnd,
    firstSeenDate,
    expectedStart,
    sinceFormatted,
    endMonthFormatted,
    showInProgressCoverTone,
    isYearEndReviewSeason,
    isPartialCoverage,
    periodTitle,
    dailyAvgTokens,
    dailyAvgOutputTokens,
    peakDayMultiplier,
    cacheCompressionRatio,
    peakDayStory,
    nightMoment,
    earlyBirdMoment,
    longestStreakRange,
    topModel,
    topModelCallsPerTen,
    modelBond,
    milestones,
    hasSsh,
    passportSerial,
    closingNote,
    dailyActivity,
    yoyComparison,
    weeklyRhythm,
    longestSessionCurve,
  } = ctx;

  const t = (key: string, params?: Record<string, string | number>, fallback = '') =>
    translateAnnual(locale, key, params, fallback);

  // Slide 1 Cover caption & dynamic punchy title (clean origin narrative; zero duplicate ledger counts)
  const startMonthHuman = formatHumanMonth(actualStart, locale);
  const coverCaption = !hasData
    ? t('annual_report.empty_caption')
    : bounds.isAllTime
      ? t('annual_report.slide.cover.narrative_all_time')
      : bounds.isRolling365
        ? t('annual_report.slide.cover.narrative_rolling_365')
        : isPartialCoverage && actualStart
          ? t('annual_report.slide.cover.narrative_partial_start', {
              startMonth: startMonthHuman,
            })
          : showInProgressCoverTone
            ? t('annual_report.slide.cover.narrative_in_progress', {
                endMonth: endMonthFormatted,
              })
            : t('annual_report.slide.cover.narrative_full');

  const coverEyebrow = showInProgressCoverTone
    ? t('annual_report.slide.cover.eyebrow_in_progress', { period: periodTitle })
    : t('annual_report.slide.cover.eyebrow', { period: periodTitle });

  const coverTitle = hasData
    ? t('annual_report.slide.cover.title_tokens', { tokens: formatAnnualCompactTokens(meta.total_tokens) })
    : (bounds.isAllTime
        ? t('annual_report.slide.cover.title_all_time')
        : bounds.isRolling365
          ? t('annual_report.slide.cover.title_rolling_365')
          : t('annual_report.slide.cover.title', { period: periodTitle }));

  // Slide 2 Model Mix bullets (dedicated annual copy, zero "本区间" leak)
  const modelBullets: string[] = [];
  if (topModel) {
    modelBullets.push(
      t('annual_report.slide.model_mix.bullet_bond', {
        perTen: topModelCallsPerTen,
        model: topModel.display_name,
        share: topModel.share_pct,
      }),
    );
    if (models.deep_thinking_share_pct !== null && models.deep_thinking_share_pct >= 15) {
      modelBullets.push(
        t('annual_report.slide.model_mix.bullet_thinking', {
          share: models.deep_thinking_share_pct,
        }),
      );
    } else if (models.top_models.length >= 2) {
      modelBullets.push(
        t('annual_report.slide.model_mix.bullet_runner_up', {
          count: models.top_models.length,
          second: models.top_models[1]!.display_name,
          share: models.top_models[1]!.share_pct,
        }),
      );
    }
  }

  // Slide 3 Monthly Models dynamic headline & crisp 1-line caption (P1-08: aligned with rendered last-12 active months)
  const includeYearInMonth = bounds.isAllTime || bounds.isRolling365;
  const displayedMonthlyTopModels = monthlyTopModels.slice(-12);
  const isMonthlyWindowTruncated = monthlyTopModels.length > displayedMonthlyTopModels.length;
  const slidePeakMonthlyModel = isMonthlyWindowTruncated
    ? ([...displayedMonthlyTopModels].sort((a, b) => (b.month_tokens - a.month_tokens) || a.month.localeCompare(b.month))[0] ?? null)
    : peakMonthlyModel;
  let slideSwitchCount = modelSwitchCount;
  let slideTransition = primaryTransition;
  if (isMonthlyWindowTruncated) {
    slideSwitchCount = 0;
    const displayedSet = new Set(displayedMonthlyTopModels.map(m => m.month));
    let bestShift: { month: string; from_model: string; to_model: string; from_display_name: string; to_display_name: string; tokens: number } | null = null;
    for (let i = 1; i < displayedMonthlyTopModels.length; i++) {
      const prevM = displayedMonthlyTopModels[i - 1]!;
      const currM = displayedMonthlyTopModels[i]!;
      if (prevM.model !== currM.model) {
        slideSwitchCount += 1;
        if (!bestShift || currM.month_tokens > bestShift.tokens) {
          bestShift = {
            month: currM.month,
            from_model: prevM.model,
            to_model: currM.model,
            from_display_name: prevM.display_name,
            to_display_name: currM.display_name,
            tokens: currM.month_tokens,
          };
        }
      }
    }
    const origInWindow = Boolean(
      primaryTransition &&
      displayedSet.has(primaryTransition.month) &&
      (() => {
        const idx = displayedMonthlyTopModels.findIndex(m => m.month === primaryTransition.month);
        return idx > 0 && displayedMonthlyTopModels[idx - 1]!.model !== displayedMonthlyTopModels[idx]!.model;
      })()
    );
    slideTransition = origInWindow
      ? primaryTransition
      : (bestShift
          ? {
              month: bestShift.month,
              from_model: bestShift.from_model,
              to_model: bestShift.to_model,
              from_model_id: bestShift.from_model,
              to_model_id: bestShift.to_model,
              from_display_name: bestShift.from_display_name,
              to_display_name: bestShift.to_display_name,
            }
          : null);
  }
  const peakMonthLabel = slidePeakMonthlyModel ? formatHumanMonth(slidePeakMonthlyModel.month, locale, includeYearInMonth) : '—';
  const peakMonthTokensLabel = slidePeakMonthlyModel ? formatAnnualCompactTokens(slidePeakMonthlyModel.month_tokens) : '—';
  const transitionMonthHuman = slideTransition ? formatHumanMonth(slideTransition.month, locale, includeYearInMonth) : '—';
  const monthlyTitle = displayedMonthlyTopModels.length === 0
    ? t('annual_report.slide.monthly_models.title')
    : slideTransition
      ? t('annual_report.slide.monthly_models.title_shift', {
          month: transitionMonthHuman,
          to: slideTransition.to_display_name,
        })
      : slideSwitchCount === 0 && displayedMonthlyTopModels.length >= 2
        ? t('annual_report.slide.monthly_models.title_devoted', {
            months: displayedMonthlyTopModels.length,
          })
        : t('annual_report.slide.monthly_models.title');

  const monthlyCaption = displayedMonthlyTopModels.length === 0
    ? t('annual_report.empty_caption')
    : slideTransition
      ? t('annual_report.slide.monthly_models.caption_transition', {
          month: transitionMonthHuman,
          from: slideTransition.from_display_name,
          to: slideTransition.to_display_name,
          peakMonth: peakMonthLabel,
          peakTokens: peakMonthTokensLabel,
        })
      : slideSwitchCount === 0 && latestMonthlyModel
        ? t('annual_report.slide.monthly_models.caption_devoted', {
            months: displayedMonthlyTopModels.length,
            peakMonth: peakMonthLabel,
            peakTokens: peakMonthTokensLabel,
          })
        : t('annual_report.slide.monthly_models.caption', {
            months: displayedMonthlyTopModels.length,
            peakMonth: peakMonthLabel,
            peakTokens: peakMonthTokensLabel,
          });

  // Slide 4 Compute Value dynamic headline & crisp 1-line caption
  const computeTitle = !hasData || compute.pricing_coverage === 'unpriced'
    ? t('annual_report.slide.compute_value.title')
    : compute.total_cache_saved_usd > 0
      ? t('annual_report.slide.compute_value.title_saved', { saved: formatAnnualUsd(compute.total_cache_saved_usd) })
      : t('annual_report.slide.compute_value.title_net', { usd: formatAnnualUsd(compute.total_usd) });

  const computeCaption = !hasData
    ? t('annual_report.empty_caption')
    : compute.pricing_coverage === 'unpriced'
      ? t('insights.compute_value.summary_unpriced', { count: compute.unpriced_model_count })
      : compute.total_cache_saved_usd > 0
        ? (cacheCompressionRatio && cacheCompressionRatio >= 1.2
            ? t('annual_report.slide.compute_value.caption_saved_ratio', {
                hitRate: cache.overall_hit_rate_pct,
                gross: formatAnnualUsd(compute.total_gross_usd),
                net: formatAnnualUsd(compute.total_usd),
                ratio: cacheCompressionRatio,
              })
            : t('annual_report.slide.compute_value.caption_saved', {
                hitRate: cache.overall_hit_rate_pct,
                gross: formatAnnualUsd(compute.total_gross_usd),
                net: formatAnnualUsd(compute.total_usd),
                pct: Math.round(compute.cache_save_pct),
              }))
        : t('annual_report.slide.compute_value.caption_plain', {
            hitRate: cache.overall_hit_rate_pct,
          });

  const { computeMonthly, peakComputeMonth } = computeAnnualMonthlyComputeSeries(monthsSorted, compute);

  const computeBullets: string[] = [];
  if (hasData && peakComputeMonth && compute.pricing_coverage !== 'unpriced') {
    computeBullets.push(t('annual_report.slide.compute_value.bullet_peak_month', {
      month: peakComputeMonth.month,
      usd: formatAnnualUsd(peakComputeMonth.usd),
      gross: formatAnnualUsd(compute.total_gross_usd),
    }));
  }
  if (velocity.avg_tps !== null) {
    computeBullets.push(t('annual_report.slide.compute_value.bullet_speed', {
      tps: velocity.avg_tps,
      ttft: velocity.median_ttft_sec !== null ? `${velocity.median_ttft_sec}s` : '—',
      duration: formatAnnualDurationHuman(locale, velocity.total_streaming_seconds),
    }));
  }
  if (bestCacheMonth) {
    computeBullets.push(t('annual_report.slide.compute_value.bullet_best_cache', {
      month: bestCacheMonth.month,
      rate: annualRound1((bestCacheMonth.cached / bestCacheMonth.prompt) * 100),
    }));
  }

  // Slide 5 Coding Rhythm bullets (dedicated annual memory copy — zero "本区间" leak!)
  const rhythmBullets: string[] = [];
  if (hasData) {
    if (longestStreakRange && longestStreakRange.days >= 2) {
      rhythmBullets.push(
        t('annual_report.slide.coding_rhythm.bullet_streak_range', {
          start: longestStreakRange.start,
          end: longestStreakRange.end,
          days: longestStreakRange.days,
        }),
      );
    } else {
      rhythmBullets.push(
        t('annual_report.slide.coding_rhythm.bullet_activity', {
          requests: meta.total_requests,
          days: rhythm.active_days,
          streak: rhythm.longest_streak_days,
        }),
      );
    }
    if (nightMoment) {
      rhythmBullets.push(
        t('annual_report.slide.coding_rhythm.bullet_night_moment', {
          date: nightMoment.date,
          time: nightMoment.time,
          model: nightMoment.model,
        }),
      );
    } else if (earlyBirdMoment) {
      rhythmBullets.push(
        t('annual_report.slide.coding_rhythm.bullet_early_bird', {
          date: earlyBirdMoment.date,
          time: earlyBirdMoment.time,
          model: earlyBirdMoment.model,
        }),
      );
    } else {
      rhythmBullets.push(t('annual_report.slide.coding_rhythm.bullet_balanced'));
    }
  }

  const rhythmTitle = hasData && rhythm.peak_hour_window && rhythm.peak_hour_window !== '—'
    ? t('annual_report.slide.coding_rhythm.title_peak', { window: rhythm.peak_hour_window })
    : t('annual_report.slide.coding_rhythm.title');

  const rhythmCaption = !hasData || !peakDayStory
    ? t('annual_report.empty_caption')
    : peakDayStory.multiplier && peakDayStory.multiplier >= 1.5
      ? t('annual_report.slide.coding_rhythm.caption_mult', {
          streak: rhythm.longest_streak_days,
          peakTokens: formatAnnualCompactTokens(peakDayStory.tokens),
          mult: peakDayStory.multiplier,
        })
      : t('annual_report.slide.coding_rhythm.caption', {
          streak: rhythm.longest_streak_days,
          peakDate: peakDayStory.date.slice(5),
          peakTokens: formatAnnualCompactTokens(peakDayStory.tokens),
        });

  // Slide 6 Session Depth bullets (dedicated annual copy, clean local vs SSH)
  const sessionBullets: string[] = [];
  if (hasData && sessions.longest_session) {
    sessionBullets.push(
      t('annual_report.slide.session_depth.bullet_marathon', {
        date: sessions.longest_session.date,
        model: sessions.longest_session.top_model || (topModel?.display_name ?? 'AI'),
        turns: sessions.longest_session.turns,
        tokens: formatAnnualCompactTokens(sessions.longest_session.tokens),
      }),
    );
    if (hasSsh) {
      sessionBullets.push(
        t('insights.session_depth.narrative_ssh', {
          sshPct: sessions.environment_share.ssh_share_pct,
          hosts: Math.max(1, sessions.environment_share.ssh_host_count),
        }),
      );
    } else if (topMonths.length > 0) {
      sessionBullets.push(
        t('annual_report.slide.session_depth.bullet_top_months', {
          months: topMonths.map(m => m.month).join(' / '),
        }),
      );
    }
  }

  return [
    // Slide 01: Opening Monograph (Cover)
    {
      id: 'cover',
      index: 0,
      eyebrow: coverEyebrow,
      title: coverTitle,
      headline_value: hasData ? formatAnnualCompactTokens(meta.total_tokens) : '—',
      headline_unit: hasData ? 'Tokens' : '',
      caption: coverCaption,
      bullets: hasData
        ? [
            ...(actualStart && actualEnd
              ? [t('annual_report.slide.cover.coverage', {
                  start: actualStart,
                  end: actualEnd,
                  days: meta.covered_days,
                })]
              : []),
            t('annual_report.slide.cover.bullet_requests', {
              requests: meta.total_requests.toLocaleString('en-US'),
              activeDays: meta.active_days,
            }),
            t(
              hasSsh ? 'annual_report.slide.cover.bullet_output' : 'annual_report.slide.cover.bullet_output_local',
              {
                output: formatAnnualCompactTokens(meta.total_output_tokens),
                daily: formatAnnualCompactTokens(dailyAvgOutputTokens),
              },
            ),
          ]
        : [],
      data: {
        total_tokens: meta.total_tokens,
        total_output_tokens: meta.total_output_tokens,
        total_streaming_seconds: velocity.total_streaming_seconds,
        total_sessions: sessions.total_sessions,
        estimated_code_lines: profile.estimated_code_lines,
        daily_avg_tokens: dailyAvgTokens,
        total_requests: meta.total_requests,
        active_days: meta.active_days,
        covered_days: meta.covered_days,
        start_date: actualStart,
        end_date: actualEnd,
        first_seen_date: firstSeenDate,
        period_start_date: expectedStart,
        since_label: sinceFormatted,
        is_all_time: bounds.isAllTime,
        is_year_in_progress: showInProgressCoverTone,
        is_year_end_review_season: isYearEndReviewSeason,
        is_partial_coverage: isPartialCoverage,
        daily_activity: dailyActivity,
        yoy_comparison: yoyComparison,
      },
    },

    // Slide 02: Primary Engine & Era Evolution (Merged Model Mix + Monthly Evolution)
    {
      id: 'model_journey',
      index: 1,
      eyebrow: t('annual_report.slide.model_journey.eyebrow'),
      title: hasData && models.top_models.length === 1
        ? t('annual_report.slide.model_journey.title_solo')
        : t('annual_report.slide.model_journey.title'),
      headline_value: hasData && topModel ? topModel.display_name : '—',
      headline_unit: hasData && topModel ? `${topModel.share_pct}%` : '',
      caption: hasData && topModel
        ? (models.top_models.length === 1
            ? t('annual_report.slide.model_journey.caption_single')
            : t('annual_report.slide.model_journey.caption', {
                share: topModel.share_pct,
                model: topModel.display_name,
              }))
        : t('annual_report.empty_caption'),
      bullets: [
        ...modelBullets,
        ...(peakMonthlyModel
          ? [t('annual_report.slide.monthly_models.bullet_peak', {
              month: peakMonthlyModel.month,
              tokens: formatAnnualCompactTokens(peakMonthlyModel.month_tokens),
              model: peakMonthlyModel.display_name,
            })]
          : []),
      ].slice(0, 3),
      data: {
        top_models: models.top_models.slice(0, 5),
        model_count: models.top_models.length,
        top_model_avg_tps: topModel
          ? (velocity.by_model.find(v => v.model === topModel.model)?.avg_tps ?? null)
          : null,
        top_model_request_share_pct: topModel && meta.total_requests > 0
          ? annualRound1((topModel.requests / meta.total_requests) * 100)
          : null,
        effort_breakdown: models.effort_breakdown,
        effort_summary: models.effort_summary,
        deep_thinking_share_pct: models.deep_thinking_share_pct,
        tagged_effort_request_pct: models.tagged_effort_request_pct,
        model_bond: modelBond,
        months: monthlyTopModels.slice(-12),
        switch_count: modelSwitchCount,
        era_archetype_id: eraArchetype,
        era_archetype: eraArchetypeLabel,
        transition_moment: primaryTransition,
        peak_month: peakMonthlyModel,
        latest_month: latestMonthlyModel,
        monthly_caption: monthlyCaption,
        monthly_title: monthlyTitle,
        months_unit: hasData && monthlyTopModels.length > 0
          ? t('annual_report.slide.monthly_models.months_unit', { months: monthlyTopModels.length })
          : '',
      },
    },

    // Slide 03: Compute Alchemy (Cache Compound Power + Anti-Distortion Monthly Skyline)
    {
      id: 'compute_alchemy',
      index: 2,
      eyebrow: t('annual_report.slide.compute_alchemy.eyebrow'),
      title: computeTitle,
      headline_value: !hasData
        ? '—'
        : compute.pricing_coverage === 'unpriced'
          ? t('insights.compute_value.unpriced')
          : formatAnnualUsd(compute.total_cache_saved_usd > 0 ? compute.total_cache_saved_usd : compute.total_usd),
      headline_unit: hasData ? `${cache.overall_hit_rate_pct}%` : '',
      caption: computeCaption,
      bullets: computeBullets,
      data: {
        total_usd: compute.total_usd,
        total_cache_saved_usd: compute.total_cache_saved_usd,
        total_gross_usd: compute.total_gross_usd,
        cache_save_pct: compute.cache_save_pct,
        cache_compression_ratio: cacheCompressionRatio,
        overall_hit_rate_pct: cache.overall_hit_rate_pct,
        total_cached_tokens: cache.total_cached_tokens,
        priced_token_pct: compute.priced_token_pct,
        pricing_coverage: compute.pricing_coverage,
        cost_breakdown: compute.cost_breakdown,
        avg_tps: velocity.avg_tps,
        median_ttft_sec: velocity.median_ttft_sec,
        p90_ttft_sec: velocity.p90_ttft_sec,
        total_streaming_seconds: velocity.total_streaming_seconds,
        total_ttft_seconds: velocity.total_ttft_seconds,
        total_wait_seconds: velocity.total_wait_seconds,
        best_cache_month: bestCacheMonth
          ? { month: bestCacheMonth.month, rate_pct: annualRound1((bestCacheMonth.cached / bestCacheMonth.prompt) * 100) }
          : null,
        monthly: computeMonthly,
      },
    },

    // Slide 04: 24h Coding Clock & Deepest Marathon Thread (Merged Rhythm + Session Depth)
    {
      id: 'rhythm_and_depth',
      index: 3,
      eyebrow: t('annual_report.slide.rhythm_and_depth.eyebrow'),
      title: t('annual_report.slide.rhythm_and_depth.title'),
      headline_value: hasData ? rhythm.peak_hour_window : '—',
      headline_unit: hasData && sessions.longest_session && sessions.longest_session.turns > 0
        ? `${sessions.longest_session.turns} ${t('insights.session_depth.turns_unit')}`
        : (hasData ? t('annual_report.slide.coding_rhythm.streak_unit', { days: rhythm.longest_streak_days }) : ''),
      caption: !hasData
        ? t('annual_report.empty_caption')
        : sessions.longest_session && sessions.longest_session.turns > 0
          ? t('annual_report.slide.rhythm_and_depth.caption', {
              window: rhythm.peak_hour_window,
              turns: sessions.longest_session.turns.toLocaleString('en-US'),
            })
          : t('annual_report.slide.rhythm_and_depth.caption_basic', {
              window: rhythm.peak_hour_window,
              streak: rhythm.longest_streak_days,
            }),
      bullets: [...rhythmBullets.slice(0, 1), ...sessionBullets.slice(0, 2)],
      data: {
        hourly_requests: rhythm.hourly_requests,
        peak_hour: rhythm.peak_hour,
        peak_hour_window: rhythm.peak_hour_window,
        peak_flow_window: rhythm.peak_flow_window,
        peak_day: rhythm.peak_day,
        peak_day_multiplier: peakDayMultiplier,
        peak_day_story: peakDayStory,
        longest_streak_days: rhythm.longest_streak_days,
        longest_streak_range: longestStreakRange,
        latest_night_time: rhythm.latest_night_time,
        night_moment: nightMoment,
        early_bird_moment: earlyBirdMoment,
        chronotype_id: rhythm.chronotype_id,
        weekly_rhythm: weeklyRhythm,
        total_sessions: sessions.total_sessions,
        avg_turns_per_session: sessions.avg_turns_per_session,
        median_turns: sessions.median_turns,
        p90_turns: sessions.p90_turns,
        longest_session: sessions.longest_session,
        longest_session_curve: longestSessionCurve,
        longest_task: sessions.longest_task ?? null,
        top_tasks: sessions.top_tasks ?? [],
        distribution: sessions.distribution,
        environment_share: sessions.environment_share,
        top_months: topMonths.map(m => ({ month: m.month, tokens: m.tokens, requests: m.requests })),
        rhythm_title: rhythmTitle,
        rhythm_caption: rhythmCaption,
      },
    },

    // Slide 05: Memorable Moments (Dedicated Cinematic Emotional Climax Chapter)
    {
      id: 'memorable_moments',
      index: 4,
      eyebrow: t('annual_report.slide.memorable_moments.eyebrow'),
      title: t('annual_report.slide.memorable_moments.title'),
      headline_value: hasData && peakDayStory ? peakDayStory.date : '—',
      headline_unit: hasData && peakDayStory ? formatAnnualCompactTokens(peakDayStory.tokens) : '',
      caption: hasData ? t('annual_report.slide.memorable_moments.caption') : t('annual_report.empty_caption'),
      bullets: rhythmBullets,
      data: {
        night_moment: nightMoment,
        early_bird_moment: earlyBirdMoment,
        peak_day_story: peakDayStory,
        longest_streak_days: rhythm.longest_streak_days,
        longest_streak_range: longestStreakRange,
        daily_avg_tokens: dailyAvgTokens,
        peak_hour_window: rhythm.peak_hour_window,
        peak_hour: rhythm.peak_hour,
        chronotype_id: rhythm.chronotype_id,
      },
    },

    // Slide 06: Finale Developer Passport (Generative Totem + 2x2 + Sculpted Micro-Medals + Sole Heatmap)
    {
      id: 'dev_profile',
      index: 5,
      eyebrow: t('annual_report.slide.dev_profile.eyebrow', { period: periodTitle }),
      title: t('annual_report.slide.dev_profile.title'),
      headline_value: hasData ? profile.archetype_title : '—',
      headline_unit: hasData ? periodTitle : '',
      caption: hasData ? profile.archetype_tagline : t('annual_report.empty_caption'),
      bullets: hasData
        ? [
            t('annual_report.slide.dev_profile.narrative_output', {
              output: formatAnnualCompactTokens(meta.total_output_tokens),
              days: rhythm.active_days,
            }),
            ...profile.traits.slice(0, 3),
          ]
        : [],
      data: {
        status: profile.status,
        archetype_id: profile.archetype_id,
        archetype_title: profile.archetype_title,
        archetype_tagline: profile.archetype_tagline,
        secondary_archetype_id: profile.secondary_archetype_id,
        modifiers: profile.modifiers,
        match_reasons: profile.match_reasons,
        traits: profile.traits,
        dimensions: profile.dimensions,
        estimated_code_lines: profile.estimated_code_lines,
        highlights: profile.highlights,
        milestones_count: milestones.length,
        milestones,
        featured_milestones: milestones.slice(0, 6),
        top_model_name: topModel?.display_name ?? null,
        top_model_share_pct: topModel?.share_pct ?? null,
        overall_hit_rate_pct: cache.overall_hit_rate_pct,
        avg_tps: velocity.avg_tps,
        peak_hour: rhythm.peak_hour,
        peak_hour_window: rhythm.peak_hour_window,
        hourly_requests: rhythm.hourly_requests,
        longest_streak_days: rhythm.longest_streak_days,
        longest_session_turns: sessions.longest_session?.turns ?? 0,
        longest_task_duration_sec: sessions.longest_task?.duration_sec ?? 0,
        night_moment: nightMoment,
        environment_share: sessions.environment_share,
        yoy_comparison: yoyComparison,
        daily_activity: dailyActivity,
        passport_serial: passportSerial,
        closing_note: closingNote,
      },
    },
  ];
}
