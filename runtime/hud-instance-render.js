import { compactBarNumber, compactUsd, durationText } from './hud-metric-format.js';
import { normalizeHudLocale } from './hud-i18n.js';
import { computeContextProgressColor } from './hud-color-theme.js';
import {
  isRawNumber,
  finiteNonNeg,
  finiteInt,
  monotonicNowMs,
  formatDetailCompactNumber,
  formatBarCompactCount,
  formatBarTokenCount,
  formatTokenCount,
  formatRateMetric,
  formatPopoverPercent,
  formatConciseStageModelName,
  formatPercent,
  formatDuration,
} from './hud-format.js';
import { resolveLiveClockMetrics } from './hud-clock.js';
import { renderUnavailableOrRemoteFallback } from './hud-templates.js';

/**
 * HudInstance DOM 指标渲染模块：将真实底层指标同步至三段胶囊与三张向上展开卡片。
 * 统一使用 hudInstance* 前缀，在经典 IIFE 中位于 hud-instance.js 之前加载。
 */

export function hudInstanceApplyMetricsToDom(inst, metrics) {
  if (!inst.shadow || !metrics) return;
  const locale = inst.locale || normalizeHudLocale(inst.languageMode);
  const isZh = locale === 'zh-Hans';
  const q = (sel) => inst.getShadowEl(sel);
  const setElText = (el, val) => {
    if (el && el.textContent !== val) el.textContent = val;
  };
  const setTxt = (sel, val) => {
    setElText(q(sel), val);
  };

  const capsules = inst.getShadowCapsules();
  for (const c of capsules) {
    if (c.classList) c.classList.remove('is-skeleton');
  }
  inst.syncStreamingClass();

  const s = metrics.session || {};
  const t = metrics.tokens || {};
  const c = metrics.context || {};
  const b = c.breakdown || {};
  const isRemoteUnbridged = metrics.availability === 'remote_unbridged';
  const isRemoteStale = metrics.availability === 'remote_stale';
  const unavailable = metrics.availability === 'unavailable' || metrics.availability === 'loading';
  const hasTelemetry = !unavailable && !isRemoteUnbridged;
  const hasContextUsage = hasTelemetry && c.hasUsageData !== false;

  const subagentRunning = Boolean(
    metrics.isSubagentRunning ||
      inst.isSubagentRunning ||
      finiteInt(s.runningSubagentCount) > 0 ||
      finiteInt(inst.runningSubagentCount) > 0
  );
  const activeSubagents = Math.max(
    finiteInt(metrics.runningSubagentCount),
    finiteInt(s.runningSubagentCount),
    finiteInt(inst.runningSubagentCount),
    subagentRunning ? 1 : 0
  );
  const totalSubagents = Math.max(finiteInt(s.subagentCount), activeSubagents);

  // 1. 更新分段 1 (会话统计 + 子智能体实时工作状态 - 采用紧凑数字表示法)
  const turnsEl = q('#hud-txt-session .hud-turns');
  const turnDurEl = q('#hud-txt-session .hud-turn-dur');
  const speedEl = q('#hud-txt-session .hud-speed');
  const subagentTagEl = q('#hud-txt-session .hud-subagent-tag');
  const rawTurns = isRawNumber(s.turns) ? s.turns : 0;
  const rawSteps = isRawNumber(s.steps) ? s.steps : 0;
  const turnsBarCount = formatBarCompactCount(rawTurns);
  const turnsPopCount = formatDetailCompactNumber(rawTurns);
  const stepsPopCount = formatDetailCompactNumber(rawSteps);
  const activeSubagentsBar = formatBarCompactCount(activeSubagents);
  const isWorkingNow = Boolean(inst.hasActiveWork || inst.isStreaming || inst.isSubagentRunning);
  const awaitingNewTurnFlush = isWorkingNow && inst.isAwaitingPostIdleNewTurnFlush(metrics);
  const isFrozenRemoteStale = isRemoteStale && (!inst.isStreaming || !metrics.isStreaming);
  const clockActive =
    isWorkingNow &&
    !unavailable &&
    !isFrozenRemoteStale &&
    (metrics.availability !== 'cached' || Boolean(inst.turnClockAnchor));
  inst.syncTurnClock(metrics, clockActive);
  const clockNowMs = monotonicNowMs();
  const {
    rawBackendTurnSec,
    sameTurnFloor,
    liveElapsedSec,
    liveModelSec,
    liveToolSec,
  } = resolveLiveClockMetrics(inst, metrics, {
    rawTurns,
    clockActive,
    isWorkingNow,
    awaitingNewTurnFlush,
    isRemoteUnbridged,
    clockNowMs,
  });
  const isPendingTps =
    s.outputTpsPending === true ||
    s.outputTpsFormatted === '计算中...' ||
    s.outputTpsFormatted === '计算中…' ||
    s.outputTpsFormatted === 'Calculating...' ||
    s.outputTpsFormatted === 'Measuring…' ||
    (isWorkingNow && !(Number(s.samples?.timed) > 0) && s.outputTpsFormatted === '—');
  const barSpeedText = isPendingTps
    ? inst.t('tpsMeasuring')
    : s.outputTpsFormatted === '—' || !isRawNumber(s.outputTps)
    ? '—'
    : `${compactBarNumber(Math.round(s.outputTps))} tok/s`;
  const popTpsText = isPendingTps
    ? inst.t('tpsMeasuring')
    : formatRateMetric(s.outputTps, s.outputTpsFormatted, ' tok/s');

  const isSubagentSession = Boolean(inst.paneKind === 'subagent' || s.isSubagentTrajectory === true);
  if (turnsEl) {
    turnsEl.textContent =
      isSubagentSession && rawTurns === 0 && rawSteps > 0
        ? ''
        : inst.t('turnsUnit', { count: turnsBarCount });
  }
  if (turnDurEl) {
    let compactDur;
    if (liveElapsedSec !== null && (isWorkingNow || sameTurnFloor > (rawBackendTurnSec ?? 0))) {
      compactDur = inst.formatCompactTurnDuration(liveElapsedSec, locale);
    } else {
      compactDur = isZh
        ? (s.currentTurnDurationCompactZh || (liveElapsedSec !== null ? inst.formatCompactTurnDuration(liveElapsedSec, locale) : inst.t('turnCompactDefault')))
        : (s.currentTurnDurationCompactEn || (liveElapsedSec !== null ? inst.formatCompactTurnDuration(liveElapsedSec, locale) : inst.t('turnCompactDefault')));
    }
    inst.setTurnDurationText(compactDur, Boolean(turnsEl?.textContent));
  }
  setElText(speedEl, ` · ${barSpeedText}`);
  void subagentTagEl;
  inst.syncSubagentTagElement(subagentRunning, activeSubagentsBar, activeSubagents);

  // 2. 更新分段 2 (Token 用量)
  const tokTotalEl = q('#hud-txt-tokens .hud-tok-total');
  const cachePrefixEl = q('#hud-txt-tokens .hud-cache-prefix');
  const cacheLabelEl = q('#hud-txt-tokens .hud-cache-label');
  const cacheValEl = q('#hud-txt-tokens .hud-cache-val');
  setElText(
    tokTotalEl,
    formatBarTokenCount(t.totalTokens, t.totalTokensCompact)
  );
  if (cachePrefixEl) cachePrefixEl.textContent = inst.t('cachePrefix');
  if (cacheLabelEl) cacheLabelEl.textContent = inst.t('cacheLabel');
  setElText(cacheValEl, formatPercent(t.cacheHitRate, t.cacheHitRateFormatted, 0));

  // 3. 更新分段 3 (上下文实况 + 左侧上下文压缩次数徽章)
  const ctxCapsule = q('.capsule-context');
  const compBadgeEl = q('#hud-compaction-badge');
  const modelTagEl = q('#hud-ctx-model-tag');
  const modelFullEl = q('#hud-ctx-model-full');
  const modelShortEl = q('#hud-ctx-model-short');
  const ctxTxtEl = q('#hud-txt-context');
  const meterFillEl = q('#hud-meter-fill');
  const stages = Array.isArray(c.modelStages) ? c.modelStages : [];
  const visibleStages = stages.filter((st) => st && !st.isActive);
  const conciseModelName = formatConciseStageModelName(c.modelDisplayName || '');
  const rawShortLabel = String(
    c.modelShortLabel ||
      (conciseModelName && conciseModelName !== '—' ? conciseModelName : '') ||
      (c.modelId && c.modelId !== 'pending' && c.modelId !== 'unknown' ? c.modelId : '') ||
      ''
  ).trim();
  const validShortLabel =
    rawShortLabel && rawShortLabel !== '—' && rawShortLabel !== 'pending' && rawShortLabel !== 'unknown'
      ? rawShortLabel
      : '';
  const showMultiModel = hasTelemetry && Boolean(c.isMultiModel && visibleStages.length > 0 && validShortLabel);
  const activeStageObj = stages.find((st) => st && st.isActive);
  const sessionCompCount = !hasTelemetry ? 0 : finiteInt(s.compactionCount);
  const hasPerModelCompaction =
    isRawNumber(c.activeModelCompactionCount) ||
    stages.some((st) => st && isRawNumber(st.compactionCount));
  const effectiveModelCompCount = !hasTelemetry
    ? 0
    : showMultiModel && hasPerModelCompaction
    ? finiteInt(c.activeModelCompactionCount ?? activeStageObj?.compactionCount)
    : sessionCompCount;
  const compCount = effectiveModelCompCount;
  if (compBadgeEl) {
    compBadgeEl.classList?.remove('is-compaction-low', 'is-compaction-warn', 'is-compaction-danger');
    if (compCount >= 1) {
      const compTier = compCount >= 3 ? 'danger' : compCount === 2 ? 'warn' : 'low';
      const compBarText = formatBarCompactCount(compCount);
      compBadgeEl.textContent = compBarText;
      compBadgeEl.removeAttribute('hidden');
      compBadgeEl.setAttribute('data-compaction-tier', compTier);
      compBadgeEl.classList?.add(`is-compaction-${compTier}`);
      compBadgeEl.setAttribute(
        'aria-label',
        compCount === 1
          ? inst.t('compactionAriaOnce')
          : inst.t('compactionAria', { count: compBarText })
      );
      ctxCapsule?.classList?.add('has-compaction');
    } else {
      compBadgeEl.textContent = '';
      compBadgeEl.setAttribute('hidden', '');
      compBadgeEl.removeAttribute('aria-label');
      compBadgeEl.removeAttribute('data-compaction-tier');
      ctxCapsule?.classList?.remove('has-compaction');
    }
  }
  if (modelTagEl) {
    if (showMultiModel) {
      const shortLbl = validShortLabel;
      const compactLbl = String(c.modelCompactLabel || shortLbl.charAt(0).toUpperCase() || '');
      setElText(modelFullEl, shortLbl);
      setElText(modelShortEl, compactLbl);
      modelTagEl.removeAttribute('hidden');
      ctxCapsule?.classList?.add('has-model-tag');
    } else {
      setElText(modelFullEl, '');
      setElText(modelShortEl, '');
      modelTagEl.setAttribute('hidden', '');
      ctxCapsule?.classList?.remove('has-model-tag');
    }
  }

  const ratioClamped = hasContextUsage ? Math.min(1.0, Math.max(0, Number(c.usedRatio) || 0)) : 0;
  const usedCompact = !hasContextUsage
    ? '—'
    : isRawNumber(c.usedTokens)
    ? formatDetailCompactNumber(c.usedTokens, 3)
    : String(c.usedTokensCompact || '0').replace(/\s*tok$/i, '');
  const contextRatio = hasContextUsage ? c.usedRatio : undefined;
  const ctxPctPrefix = hasContextUsage && isRawNumber(contextRatio) && c.isFallbackCapacity ? '~' : '';
  const pctText = `${ctxPctPrefix}${formatPercent(contextRatio, c.usedRatioFormatted, 0)}`;

  if (ctxTxtEl) {
    setElText(ctxTxtEl, pctText);
    ctxTxtEl.setAttribute('data-used-tokens', usedCompact);
  }

  const isDark = Boolean(inst.isDarkTheme || inst.host?.getAttribute?.('data-theme') === 'dark');
  const strokeColor = computeContextProgressColor(ratioClamped, isDark);

  if (meterFillEl) {
    const fillWidth = Number((54 * ratioClamped).toFixed(2));
    meterFillEl.setAttribute('width', String(fillWidth));
    meterFillEl.setAttribute('fill', strokeColor);
  }

  // 4. 更新 Popover 1 (会话统计 - 采用紧凑数字表示法)
  setTxt('#pop-session-title', inst.t('popSessionTitle'));
  const rawPopSessionBadge =
    isSubagentSession && rawTurns === 0 && rawSteps > 0
      ? inst.t('popSessionBadge', { turns: 0, steps: stepsPopCount }).replace(/^0\s*(?:轮|turns)\s*/i, '')
      : inst.t('popSessionBadge', { turns: turnsPopCount, steps: stepsPopCount });
  setTxt(
    '#pop-session-badge',
    isZh
      ? rawPopSessionBadge
      : rawPopSessionBadge.replace(/\b1 turns\b/g, '1 turn').replace(/\b1 steps\b/g, '1 step')
  );
  setTxt('#lbl-model-dur', inst.t('lblModelDur'));
  setTxt(
    '#val-model-dur',
    formatDuration(liveModelSec, s.modelDurationFormatted, locale)
  );
  setTxt('#lbl-tool-dur', inst.t('lblToolDur'));
  setTxt(
    '#val-tool-dur',
    formatDuration(liveToolSec, s.toolDurationFormatted, locale)
  );
  setTxt('#lbl-ttft', inst.t('lblTtft'));
  setTxt(
    '#val-ttft',
    formatRateMetric(s.averageTtftSeconds, s.averageTtftFormatted, inst.t('secSuffix'))
  );
  setTxt('#lbl-tps', inst.t('lblTps'));
  setTxt('#val-tps', popTpsText);
  setTxt('#lbl-turn-dur', inst.t('lblTurnDur'));
  const cardTurnSec = liveElapsedSec !== null && (isWorkingNow || sameTurnFloor > (rawBackendTurnSec ?? 0))
    ? liveElapsedSec
    : s.currentTurnDurationSeconds;
  const turnDurFormatted = isZh
    ? (isRawNumber(cardTurnSec) && (isWorkingNow || sameTurnFloor > (rawBackendTurnSec ?? 0) || s.currentTurnDurationFormatted !== '—')
      ? durationText(cardTurnSec, locale)
      : (s.currentTurnDurationFormatted || '—'))
    : (isRawNumber(cardTurnSec) && (isWorkingNow || sameTurnFloor > (rawBackendTurnSec ?? 0) || s.currentTurnDurationFormattedEn !== '—')
      ? durationText(cardTurnSec, locale)
      : (s.currentTurnDurationFormattedEn || '—'));
  setTxt('#val-turn-dur', turnDurFormatted);
  setTxt('#lbl-ttft-latest', inst.t('lblTtftLatest'));
  const latestStepTtftRawFormatted = isZh ? s.latestStepTtftFormatted : s.latestStepTtftFormattedEn;
  const hasLatestStepTtft =
    hasTelemetry &&
    isRawNumber(s.latestStepTtftSeconds) &&
    Boolean(latestStepTtftRawFormatted) &&
    latestStepTtftRawFormatted !== '—';
  const latestStepTtftText = hasLatestStepTtft
    ? formatRateMetric(s.latestStepTtftSeconds, latestStepTtftRawFormatted, inst.t('secSuffix'))
    : '—';
  setTxt('#val-ttft-latest', latestStepTtftText);
  setTxt('#lbl-tps-latest', inst.t('lblTpsLatest'));
  const hasLatestStepTps =
    hasTelemetry &&
    isRawNumber(s.latestStepOutputTps) &&
    Boolean(s.latestStepOutputTpsFormatted) &&
    s.latestStepOutputTpsFormatted !== '—';
  const latestStepTpsText = hasLatestStepTps
    ? formatRateMetric(s.latestStepOutputTps, s.latestStepOutputTpsFormatted, ' tok/s')
    : '—';
  setTxt('#val-tps-latest', latestStepTpsText);
  const baseModelSnap = Number(s.modelDurationSeconds || 0) + Number(s.inFlightModelDurationSeconds || 0);
  const baseToolSnap = Number(s.toolDurationSeconds || 0) + Number(s.inFlightToolDurationSeconds || 0);
  const liveTurnModel = Math.max(
    0,
    Number(s.currentTurnModelDurationSeconds || 0) +
      Math.max(0, Number(liveModelSec || 0) - baseModelSnap)
  );
  const liveTurnTool = Math.max(
    0,
    Number(s.currentTurnToolDurationSeconds || 0) +
      Math.max(0, Number(liveToolSec || 0) - baseToolSnap)
  );
  const setMetricTip = (selector, tip) => {
    const el = q(selector);
    if (!el) return;
    el.setAttribute('aria-description', tip);
    el.setAttribute('title', tip);
    const row = typeof el.closest === 'function' ? el.closest('.hud-popover-row') : null;
    if (row) {
      row.setAttribute('title', tip);
      row.classList?.add?.('has-tip');
    }
  };
  const clearMetricTip = (selector, fallbackRowSelector) => {
    const el = q(selector);
    if (el) {
      el.removeAttribute('aria-description');
      el.removeAttribute('title');
    }
    const row =
      (el && typeof el.closest === 'function' ? el.closest('.hud-popover-row') : null) ||
      (fallbackRowSelector ? q(fallbackRowSelector) : null);
    if (row) {
      row.removeAttribute('title');
      row.classList?.remove?.('has-tip');
    }
  };
  if (hasTelemetry) {
    const modelTurnSec = durationText(liveTurnModel, locale);
    const toolTurnSec = durationText(liveTurnTool, locale);
    setMetricTip('#val-turn-dur', inst.t('turnBreakdownDesc', { model: modelTurnSec, tool: toolTurnSec }));
  } else {
    clearMetricTip('#val-turn-dur', '#row-turn-dur');
  }
  const statusNoteEl = q('#hud-session-status-note');
  if (statusNoteEl) {
    if (isRemoteUnbridged) {
      statusNoteEl.textContent = inst.t('remoteUnbridgedNote');
      statusNoteEl.removeAttribute('hidden');
    } else if (
      metrics.availability === 'partial' ||
      metrics.availability === 'cached' ||
      isRemoteStale
    ) {
      const obsLocale = locale === 'en' ? 'en-US' : 'zh-CN';
      const ts = isRemoteStale
        ? (metrics.lastSuccessAt ?? metrics.observedAt)
        : metrics.observedAt;
      let obs = '';
      const hasTs =
        (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) ||
        (typeof ts === 'string' && ts.trim().length > 0);
      if (hasTs) {
        const obsDate = new Date(ts);
        if (Number.isFinite(obsDate.getTime()) && obsDate.getTime() > 0) {
          obs = obsDate.toLocaleTimeString(obsLocale, {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
          });
        }
      }
      const baseNote = isRemoteStale
        ? inst.t('remoteStaleNote')
        : metrics.availability === 'cached'
        ? inst.t('noteCached')
        : inst.t('notePartial');
      const timePart = obs ? inst.t('noteTimeParen', { time: obs }) : '';
      statusNoteEl.textContent = `${baseNote}${timePart}`;
      statusNoteEl.removeAttribute('hidden');
    } else {
      statusNoteEl.textContent = '';
      statusNoteEl.setAttribute('hidden', '');
    }
  }
  setMetricTip('#val-ttft', inst.t('descTtft'));
  setMetricTip('#val-tps', inst.t('descTps'));
  setMetricTip('#val-ttft-latest', inst.t('descTtftLatest'));
  setMetricTip('#val-tps-latest', inst.t('descTpsLatest'));

  const subagentRow = q('#row-subagent-status');
  setTxt('#lbl-subagent-status', inst.t('lblSubagentStatus'));
  const subStepsCount = finiteInt(s.subagentSteps);
  const subStepsPop = formatDetailCompactNumber(subStepsCount);
  const activeSubagentsPop = formatDetailCompactNumber(activeSubagents);
  const totalSubagentsPop = formatDetailCompactNumber(totalSubagents);
  const rawSubSuffix =
    subStepsCount > 0 ? inst.t('subStepsSuffix', { steps: subStepsPop }) : '';
  const subStepSuffix =
    inst.locale === 'en' ? rawSubSuffix.replace(/\b1 steps\b/g, '1 step') : rawSubSuffix;
  if (subagentRow) {
    if (subagentRunning || totalSubagents > 0) {
      subagentRow.removeAttribute('hidden');
      if (subagentRunning) {
        setTxt(
          '#val-subagent-status',
          inst.t('subRunning', { count: activeSubagentsPop, suffix: subStepSuffix })
        );
      } else {
        setTxt(
          '#val-subagent-status',
          inst.t('subScheduled', { count: totalSubagentsPop, suffix: subStepSuffix })
        );
      }
    } else {
      subagentRow.setAttribute('hidden', '');
      setTxt('#val-subagent-status', '—');
    }
  }

  // 5. 更新 Popover 2 (Token 用量)
  setTxt('#pop-tokens-title', inst.t('popTokensTitle'));
  setTxt('#pop-tokens-badge', formatTokenCount(t.totalTokens, t.totalTokensFormatted));
  setTxt('#lbl-cache-hit', inst.t('lblCacheHit'));
  setTxt('#val-cache-hit', formatPopoverPercent(t.cacheHitRate, t.cacheHitRateFormatted));
  setTxt('#lbl-uncached-in', inst.t('lblUncachedIn'));
  setTxt('#val-uncached-in', formatTokenCount(t.uncachedInputTokens, t.uncachedInputFormatted));
  setTxt('#lbl-cached-read', inst.t('lblCachedRead'));
  setTxt('#val-cached-read', formatTokenCount(t.cachedReadTokens, t.cachedReadFormatted));
  const cacheWriteRow = q('#row-cache-write');
  setTxt('#lbl-cache-write', inst.t('lblCacheWrite'));
  if (cacheWriteRow) {
    const cacheWriteNum = Number(t.cacheWriteTokens);
    if (Number.isFinite(cacheWriteNum) && cacheWriteNum > 0) {
      cacheWriteRow.removeAttribute('hidden');
      setTxt(
        '#val-cache-write',
        formatTokenCount(cacheWriteNum, t.cacheWriteFormatted)
      );
    } else {
      cacheWriteRow.setAttribute('hidden', '');
      setTxt('#val-cache-write', '0 tok');
    }
  }
  setTxt('#lbl-output-tok', inst.t('lblOutputTok'));
  setTxt('#val-output-tok', formatTokenCount(t.outputTokens, t.outputFormatted));

  const reasoningRow = q('#row-reasoning-tok');
  setTxt('#lbl-reasoning-tok', inst.t('lblReasoningTok'));
  if (reasoningRow) {
    const reasoningNum = Number(t.reasoningTokens);
    const candidateNum = Number(t.candidateTokens);
    if (Number.isFinite(reasoningNum) && reasoningNum > 0) {
      reasoningRow.removeAttribute('hidden');
      setTxt(
        '#val-reasoning-tok',
        `${formatDetailCompactNumber(reasoningNum)} / ${formatDetailCompactNumber(Number.isFinite(candidateNum) && candidateNum > 0 ? candidateNum : 0)} tok`
      );
    } else {
      reasoningRow.setAttribute('hidden', '');
      setTxt('#val-reasoning-tok', '0 / 0 tok');
    }
  }

  const formatUsdDisplay = (usd, formatted) => {
    if (!hasTelemetry || formatted === '—') return '—';
    if (isRawNumber(usd)) return compactUsd(usd);
    if (typeof formatted === 'string') {
      const trimmed = formatted.trim();
      if (!trimmed) return '—';
      const numericMatch = trimmed.replace(/,/g, '').match(/^~?\$\s*([0-9]+(?:\.[0-9]+)?)$/);
      if (numericMatch) {
        const parsed = Number(numericMatch[1]);
        if (Number.isFinite(parsed) && parsed >= 0) {
          return compactUsd(parsed);
        }
      }
      return trimmed;
    }
    return '—';
  };
  const rawEstCostText = formatUsdDisplay(t.estimatedCostUsd, t.estimatedCostFormatted);
  const estCostText =
    rawEstCostText !== '—' && t.hasUnpricedSteps === true && isRawNumber(t.estimatedCostUsd) && t.estimatedCostUsd > 0
      ? `≥ ${rawEstCostText.replace(/^~\s*/, '')}`
      : rawEstCostText;
  setTxt('#lbl-est-cost', inst.t('lblEstCost'));
  setTxt('#val-est-cost', estCostText);
  setTxt('#lbl-cache-saved', inst.t('lblCacheSaved'));
  setTxt('#val-cache-saved', formatUsdDisplay(t.cacheSavedUsd, t.cacheSavedFormatted));
  setMetricTip('#val-est-cost', inst.t('descEstCost'));
  setMetricTip('#val-cache-saved', inst.t('descCacheSaved'));

  // 6. 更新 Popover 3 (当前上下文实况 - 100% 真实底层数据)
  const activeRole = activeStageObj?.role;
  const hasActiveRole = activeRole === 'planner' || activeRole === 'executor';
  let popCtxPrefixText = inst.t('popCtxPrefix');
  if (hasTelemetry && (showMultiModel || hasActiveRole) && validShortLabel) {
    popCtxPrefixText = inst.t('popCtxPrefixWithModel', { model: validShortLabel });
  }
  setTxt('#pop-ctx-prefix', popCtxPrefixText);
  const popRoleEl = q('#pop-ctx-role');
  if (popRoleEl) {
    if (hasTelemetry && validShortLabel && (activeRole === 'planner' || activeRole === 'executor')) {
      popRoleEl.textContent =
        activeRole === 'planner' ? inst.t('stageRolePlannerBadge') : inst.t('stageRoleExecutorBadge');
      popRoleEl.className = `hud-role-badge is-role-${activeRole}`;
      popRoleEl.removeAttribute('hidden');
    } else {
      popRoleEl.textContent = '';
      popRoleEl.className = 'hud-role-badge';
      popRoleEl.setAttribute('hidden', '');
    }
  }
  setTxt('#pop-ctx-pct', `${ctxPctPrefix}${formatPopoverPercent(contextRatio, c.usedRatioFormatted)}`);
  const capacityText = isRawNumber(c.capacityTokens) && c.capacityTokens > 0
    ? `${c.isFallbackCapacity ? '~' : ''}${formatDetailCompactNumber(c.capacityTokens)}` : '—';
  const usedText = hasContextUsage && isRawNumber(c.usedTokens) ? formatDetailCompactNumber(c.usedTokens) : '—';
  setTxt(
    '#pop-ctx-capacity',
    `${usedText} / ${capacityText}`
  );

  const trackEl = q('#pop-ctx-track');
  if (trackEl) {
    trackEl.setAttribute('aria-valuenow', String(Math.round(ratioClamped * 100)));
    trackEl.setAttribute('aria-valuetext', formatPopoverPercent(contextRatio, c.usedRatioFormatted));
  }
  const segSysEl = q('#seg-sys');
  const segToolEl = q('#seg-tool');
  const segMsgEl = q('#seg-msg');
  const clampPct = (val) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
  };
  const wSys = hasContextUsage ? clampPct(b.cachedContextRatio ?? b.systemRatio) : 0;
  const wTool = hasContextUsage ? clampPct(b.uncachedContextRatio ?? b.toolRatio) : 0;
  if (segSysEl) segSysEl.style.width = `${wSys.toFixed(3)}%`;
  if (segToolEl) segToolEl.style.width = `${wTool.toFixed(3)}%`;
  if (segMsgEl) segMsgEl.style.width = '0%';

  setTxt('#lbl-seg-sys', inst.t('lblSegSys'));
  setTxt('#val-seg-sys', hasContextUsage ? formatTokenCount(b.cachedContextTokens ?? b.systemTokens, b.cachedContextFormatted || b.systemTokensCompact) : '—');
  setTxt('#lbl-seg-tool', inst.t('lblSegTool'));
  setTxt('#val-seg-tool', hasContextUsage ? formatTokenCount(b.uncachedContextTokens ?? b.toolTokens, b.uncachedContextFormatted || b.toolTokensCompact) : '—');
  setTxt('#lbl-seg-msg', inst.t('lblSegMsg'));
  setTxt('#val-seg-msg', hasContextUsage ? formatTokenCount(b.latestOutputTokens ?? b.messageTokens, b.latestOutputFormatted || b.messageTokensCompact) : '—');
  setTxt('#lbl-ctx-step-cache', inst.t('lblCtxStepCache'));
  if (!hasContextUsage || c.stepCacheRatio === null) {
    setTxt('#val-ctx-step-cache', '—');
  } else {
    const cachedStepTok = Number(b.cachedContextTokens ?? b.systemTokens);
    const usedStepTok = Number(c.usedTokens);
    let stepCacheRatio = isRawNumber(c.stepCacheRatio) ? Number(c.stepCacheRatio) : null;
    if (stepCacheRatio === null && Number.isFinite(cachedStepTok) && cachedStepTok >= 0 && Number.isFinite(usedStepTok) && usedStepTok > 0) {
      stepCacheRatio = Math.max(0, Math.min(1, cachedStepTok / usedStepTok));
    }
    setTxt(
      '#val-ctx-step-cache',
      stepCacheRatio !== null
        ? formatPopoverPercent(stepCacheRatio, c.stepCacheRatioFormatted)
        : (typeof c.stepCacheRatioFormatted === 'string' && c.stepCacheRatioFormatted.trim()
          ? c.stepCacheRatioFormatted.trim()
          : '—')
    );
  }

  const effectivePeakCompCount = effectiveModelCompCount;
  const peakRow = q('#row-ctx-peak');
  const compPopText = formatDetailCompactNumber(effectivePeakCompCount);
  if (peakRow) {
    setTxt('#lbl-ctx-peak', showMultiModel ? inst.t('lblCtxModelPeak') : inst.t('lblCtxPeak'));
    const hasPeakData = hasContextUsage || (isRawNumber(c.peakContextTokens) && c.peakContextTokens > 0);
    if (!hasPeakData) {
      setTxt('#val-ctx-peak', '—');
    } else {
      const peakVal = formatTokenCount(
        c.peakContextTokens ?? c.usedTokens,
        c.peakContextFormatted || c.usedTokensFormatted
      );
      // 单模型状态下由独立「上下文压缩」行展示，不再在峰值后重复拼接；多模型阶段列表开启时隐藏独立行并保留模型峰值压缩后缀
      const compSuffix =
        showMultiModel && effectivePeakCompCount > 0 ? inst.t('ctxPeakCompSuffix', { count: compPopText }) : '';
      setTxt('#val-ctx-peak', `${peakVal}${compSuffix}`);
    }
  }
  const compactionsRow = q('#row-ctx-compactions');
  if (compactionsRow) {
    setTxt('#lbl-ctx-compactions', inst.t('lblCtxCompactions'));
    if (showMultiModel) {
      compactionsRow.setAttribute('hidden', '');
    } else {
      compactionsRow.removeAttribute('hidden');
      setTxt(
        '#val-ctx-compactions',
        hasTelemetry ? inst.t('ctxCompactionsCount', { count: compPopText }) : '—'
      );
    }
  }
  const modelRow = q('#row-ctx-model');
  if (modelRow) {
    setTxt('#lbl-ctx-model', inst.t('lblCtxModel'));
    setTxt('#val-ctx-model', c.modelDisplayName || c.modelId || '—');
    if (showMultiModel) modelRow.setAttribute('hidden', '');
    else modelRow.removeAttribute('hidden');
  }
  const stagesWrapEl = q('#hud-ctx-stages-wrap');
  const stagesListEl = q('#hud-ctx-stages-list');
  if (stagesWrapEl) {
    if (showMultiModel) {
      const stagesSectionTitle = visibleStages.every((st) => st.hasUsageData !== true)
        ? inst.t('lblStageSectionPending')
        : inst.t('lblStageSectionMulti');
      setTxt('#lbl-ctx-stages', stagesSectionTitle);
      inst.renderModelStagesList(stagesListEl, visibleStages, isDark);
      stagesWrapEl.removeAttribute('hidden');
    } else {
      stagesWrapEl.setAttribute('hidden', '');
      inst.renderModelStagesList(stagesListEl, [], isDark);
    }
  }

  const nextContextWide = Boolean(
    hasTelemetry && (showMultiModel || (hasActiveRole && Boolean(validShortLabel)))
  );
  const contextWidthChanged = inst.contextPopoverNeedsWideLayout !== nextContextWide;
  inst.contextPopoverNeedsWideLayout = nextContextWide;
  const popContextForWidth = q('#hud-popover-context');
  if (popContextForWidth) {
    popContextForWidth.setAttribute('data-layout-width', nextContextWide ? 'wide' : 'compact');
  }
  const shouldForcePopoverReposition = contextWidthChanged && inst.activePopoverId === 'context';

  // 7. 同步多语言无障碍标签 (aria-label) 与可核查精确整数摘要 (data-exact-summary)
  const toolbarEl = q('.hud-container');
  if (toolbarEl) {
    toolbarEl.setAttribute('aria-label', inst.t('toolbarLabel'));
    if (metrics.availability) {
      toolbarEl.setAttribute('data-availability', String(metrics.availability));
    }
  }
  const phase =
    inst.activityPhase === 'generating' || inst.activityPhase === 'executing'
      ? inst.activityPhase
      : 'idle';
  const phaseText = phase === 'generating'
    ? inst.t('phaseGenerating')
    : phase === 'executing'
    ? inst.t('phaseExecuting')
    : inst.t('phaseIdle');

  const capSession = q('.capsule-session');
  const capTokens = q('.capsule-tokens');
  const capContext = q('.capsule-context');
  const sessionReadout = inst.buildSessionReadoutForAria(subagentRunning, activeSubagents);
  const tokensReadout = (q('#hud-txt-tokens')?.textContent || '').replace(/\s+/g, ' ').trim();
  const contextReadout = pctText;
  if (capSession) {
    capSession.setAttribute(
      'aria-label',
      inst.t('ariaSessionSummary', { phase: phaseText, readout: sessionReadout })
    );
  }
  if (capTokens) {
    capTokens.setAttribute(
      'aria-label',
      inst.t('ariaTokensSummary', { readout: tokensReadout })
    );
  }
  if (capContext) {
    const modelNote = showMultiModel
      ? inst.t('ariaContextModelNote', { model: validShortLabel })
      : '';
    let compNote = '';
    if (compCount >= 1) {
      compNote =
        compCount === 1
          ? inst.t('ariaContextCompNoteOnce')
          : inst.t('ariaContextCompNote', { count: formatBarCompactCount(compCount) });
    }
    capContext.setAttribute(
      'aria-label',
      inst.t('ariaContextSummary', { readout: contextReadout, note: `${modelNote}${compNote}` })
    );
  }

  const popSession = q('#hud-popover-session');
  const popTokens = q('#hud-popover-tokens');
  const popContext = q('#hud-popover-context');
  if (popSession) {
    popSession.setAttribute('aria-label', inst.t('popoverSessionAria'));
    popSession.setAttribute(
      'data-exact-summary',
      `turns=${finiteInt(rawTurns)}; steps=${finiteInt(rawSteps)}; modelSec=${finiteNonNeg(liveModelSec).toFixed(2)}; toolSec=${finiteNonNeg(liveToolSec).toFixed(2)}; ttftSec=${finiteNonNeg(s.averageTtftSeconds).toFixed(2)}; tps=${finiteNonNeg(s.outputTps).toFixed(2)}; compactions=${finiteInt(sessionCompCount)}`
    );
  }
  if (popTokens) {
    popTokens.setAttribute('aria-label', inst.t('popoverTokensAria'));
    popTokens.setAttribute(
      'data-exact-summary',
      `total=${finiteInt(t.totalTokens)}; uncachedInput=${finiteInt(t.uncachedInputTokens)}; cachedRead=${finiteInt(t.cachedReadTokens)}; cacheWrite=${finiteInt(t.cacheWriteTokens)}; output=${finiteInt(t.outputTokens)}; reasoning=${finiteInt(t.reasoningTokens)}; reply=${finiteInt(t.candidateTokens)}`
    );
  }
  if (popContext) {
    popContext.setAttribute('aria-label', inst.t('popoverContextAria'));
    popContext.setAttribute(
      'data-exact-summary',
      `used=${finiteInt(c.usedTokens)}; capacity=${finiteInt(c.capacityTokens)}; peak=${finiteInt(c.peakContextTokens ?? c.usedTokens)}; compactions=${finiteInt(sessionCompCount)}; modelCompactions=${finiteInt(effectivePeakCompCount)}; model=${c.modelDisplayName || c.modelId || ''}`
    );
  }

  if (unavailable || isRemoteUnbridged) {
    renderUnavailableOrRemoteFallback({
      inst,
      metrics,
      locale,
      unavailable,
      isRemoteUnbridged,
      isWorkingNow,
      liveElapsedSec,
      isDark,
      q,
      setElText,
      setTxt,
      ctxCapsule,
      modelTagEl,
      modelFullEl,
      modelShortEl,
      stagesWrapEl,
      stagesListEl,
      modelRow,
      compactionsRow,
      capSession,
      capTokens,
      capContext,
      popContext,
    });
  }
  if (inst.activePopoverId) inst.repositionActivePopover(shouldForcePopoverReposition);
}
