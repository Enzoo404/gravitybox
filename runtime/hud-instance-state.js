import { isRawNumber, monotonicNowMs, createDefaultMetrics } from './hud-format.js';

/**
 * HudInstance 会话状态机、流式合并、Bridge 事件发送与指标包防串扰落盘模块。
 * 统一使用 hudInstance* 前缀，在经典 IIFE 中位于 hud-instance.js 之前加载。
 */

export function hudInstanceResetToEmptyState(inst) {
  inst.stopTurnClock();
  inst.turnHighWaterMark = null;
  inst.frozenClockSnapshot = null;
  inst.settledIdleTurnState = null;
  inst.streamResumeAtMs = 0;
  inst.currentConvId = null;
  inst.currentModelId = '';
  inst.currentModelCapacity = undefined;
  inst.backendIsStreaming = false;
  inst.domIsStreaming = false;
  inst.domActivityPhase = 'idle';
  inst.backendActivityPhase = null;
  inst.activityPhase = 'idle';
  inst.domIsSubagentRunning = false;
  inst.domRunningSubagentCount = 0;
  inst.backendIsSubagentRunning = false;
  inst.backendRunningSubagentCount = 0;
  inst.childConversationIds = [];
  inst.isStreaming = false;
  inst.hasActiveWork = false;
  inst.isSubagentRunning = false;
  inst.runningSubagentCount = 0;
  if (typeof inst.hideAllPopovers === 'function') {
    inst.hideAllPopovers();
  } else {
    inst.activePopoverId = null;
    inst.pinnedPopoverId = null;
  }
  inst.lastMetrics = createDefaultMetrics('default', 0);
  if (inst.shadow) {
    inst.applyMetricsToDom(inst.lastMetrics);
  }
  inst.renderSkeleton();
}

export function hudInstanceIsSubagentBackendStreaming(inst, metricsRef = null) {
  return Boolean(
    metricsRef?.session?.isSubagentTrajectory === true &&
      inst.backendIsStreaming
  );
}

export function hudInstanceComputeMergedActivityPhase(inst, metricsOverride = null) {
  const refMetrics = metricsOverride || inst.lastMetrics;
  const subpaneDbActive =
    Boolean(
      inst.isSubpane ||
        inst.paneKind === 'btw' ||
        inst.paneKind === 'subagent' ||
        refMetrics?.session?.isSubagentTrajectory
    ) &&
    ((refMetrics?.session?.activeModelStepCount || 0) > 0 ||
      (refMetrics?.session?.activeToolStepCount || 0) > 0);
  const subagentTrajectoryStreaming = inst.isSubagentBackendStreaming(refMetrics);
  // 当前分栏前台模型未处于流式轮次时（除非是独立子智能体/BTW 分栏且底层数据库实锤存在活跃步或后端判定子轨迹流式中），小圆点保持灰色 idle
  if (!inst.domIsStreaming && !subpaneDbActive && !subagentTrajectoryStreaming) return 'idle';
  const refBackendPhase = metricsOverride?.activityPhase ?? inst.backendActivityPhase;
  if (inst.domActivityPhase === 'executing' || refBackendPhase === 'executing') {
    return 'executing';
  }
  return 'generating';
}

export function hudInstanceSwitchConversation(
  inst,
  newConvId,
  modelId = null,
  isStreaming = false,
  isSubagentRunning = false,
  runningSubagentCount = 0,
  childConversationIds = null,
  activityPhase = null,
  modelCapacity = undefined
) {
  if (!newConvId) return inst.sessionRevision;
  const changed = inst.currentConvId !== newConvId;
  inst.currentConvId = newConvId;
  const validCap =
    typeof modelCapacity === 'number' && Number.isSafeInteger(modelCapacity) && modelCapacity > 0
      ? modelCapacity
      : undefined;
  if (changed) {
    inst.currentModelId = modelId || '';
    inst.currentModelCapacity = validCap;
  } else {
    if (modelId) inst.currentModelId = modelId;
    if (validCap !== undefined) inst.currentModelCapacity = validCap;
  }
  const prevDomStreaming = inst.domIsStreaming;
  inst.domIsSubagentRunning = Boolean(isSubagentRunning);
  inst.domRunningSubagentCount = Math.max(0, Number(runningSubagentCount) || 0);
  // domIsStreaming 与 domActivityPhase 仅由当前分栏前台模型/流式状态决定，不与独立子智能体混用
  inst.domIsStreaming = Boolean(isStreaming);
  inst.domActivityPhase = !inst.domIsStreaming
    ? 'idle'
    : activityPhase === 'executing'
    ? 'executing'
    : 'generating';
  if (Array.isArray(childConversationIds)) {
    inst.childConversationIds = [...new Set(childConversationIds.filter(Boolean))];
  } else if (changed) {
    inst.childConversationIds = [];
  }
  if (changed) {
    inst.stopTurnClock();
    inst.turnHighWaterMark = null;
    inst.frozenClockSnapshot = null;
    inst.settledIdleTurnState = null;
    inst.backendIsSubagentRunning = false;
    inst.backendRunningSubagentCount = 0;
    inst.backendActivityPhase = null;
    inst.backendIsStreaming = false;
    inst.isSubagentRunning = inst.domIsSubagentRunning;
    inst.runningSubagentCount = inst.domRunningSubagentCount;
    inst.isStreaming = inst.domIsStreaming;
    inst.hasActiveWork = Boolean(inst.domIsStreaming || inst.isSubagentRunning);
    inst.streamResumeAtMs = inst.hasActiveWork ? monotonicNowMs() : 0;
    inst.activityPhase = inst.computeMergedActivityPhase();
    inst.sessionRevision = inst.allocateRevision
      ? Math.max(inst.sessionRevision + 1, inst.allocateRevision())
      : inst.sessionRevision + 1;
    inst.lastMetricsSequence = 0;
    inst.lastAppliedUpdatedAt = 0;
    if (typeof inst.hideAllPopovers === 'function') {
      inst.hideAllPopovers();
    } else {
      inst.activePopoverId = null;
      inst.pinnedPopoverId = null;
    }
    inst.lastMetrics = createDefaultMetrics(newConvId, inst.sessionRevision);
    if (inst.shadow) {
      inst.applyMetricsToDom(inst.lastMetrics);
    }
    inst.renderSkeleton();
    inst.syncStreamingClass();
    inst.emitBridgeEvent('SESSION_ATTACHED');
  } else {
    if (prevDomStreaming && !inst.domIsStreaming) {
      inst.backendIsStreaming = false;
    }
    const wasActiveWork = inst.hasActiveWork;
    inst.isSubagentRunning = Boolean(inst.domIsSubagentRunning || inst.backendIsSubagentRunning);
    inst.runningSubagentCount = Math.max(
      inst.domRunningSubagentCount,
      inst.backendRunningSubagentCount
    );
    const subagentBackendStreaming = inst.isSubagentBackendStreaming(inst.lastMetrics);
    inst.isStreaming = Boolean(inst.domIsStreaming || subagentBackendStreaming);
    inst.hasActiveWork = Boolean(
      inst.isStreaming ||
        inst.isSubagentRunning ||
        (inst.lastMetrics?.session?.activeModelStepCount || 0) > 0 ||
        (inst.lastMetrics?.session?.activeToolStepCount || 0) > 0
    );
    if (!wasActiveWork && inst.hasActiveWork) {
      inst.streamResumeAtMs = monotonicNowMs();
      if (inst.lastMetrics?.availability === 'remote_unbridged') {
        inst.turnHighWaterMark = null;
        inst.frozenClockSnapshot = null;
      }
    }
    inst.activityPhase = inst.computeMergedActivityPhase();
    inst.syncStreamingClass();
  }
  return inst.sessionRevision;
}

export function hudInstanceNotifyModelOrStreamingChange(
  inst,
  modelId,
  isStreaming,
  isSubagentRunning = false,
  runningSubagentCount = 0,
  childConversationIds = null,
  activityPhase = null,
  modelCapacity = undefined
) {
  let changed = false;
  const validCap =
    typeof modelCapacity === 'number' && Number.isSafeInteger(modelCapacity) && modelCapacity > 0
      ? modelCapacity
      : undefined;
  const modelChanged = Boolean(modelId && modelId !== inst.currentModelId);
  const capChanged = validCap !== undefined && validCap !== inst.currentModelCapacity;
  if (modelChanged || capChanged) {
    if (modelId) inst.currentModelId = modelId;
    if (validCap !== undefined) inst.currentModelCapacity = validCap;
    else if (modelChanged) inst.currentModelCapacity = undefined;
    changed = true;
    inst.emitBridgeEvent('MODEL_CHANGED');
  }
  const nextDomSubagentRunning = Boolean(isSubagentRunning);
  const nextDomSubagentCount = Math.max(0, Number(runningSubagentCount) || 0);
  const nextDomStreaming = Boolean(isStreaming);
  const nextDomPhase = !nextDomStreaming
    ? 'idle'
    : activityPhase === 'executing'
    ? 'executing'
    : 'generating';
  const nextChildIds = Array.isArray(childConversationIds)
    ? [...new Set(childConversationIds.filter(Boolean))]
    : inst.childConversationIds;
  const childIdsChanged = nextChildIds.join(',') !== inst.childConversationIds.join(',');

  if (
    nextDomStreaming !== inst.domIsStreaming ||
    nextDomPhase !== inst.domActivityPhase ||
    nextDomSubagentRunning !== inst.domIsSubagentRunning ||
    nextDomSubagentCount !== inst.domRunningSubagentCount ||
    childIdsChanged
  ) {
    const wasActiveWork = inst.hasActiveWork;
    if (
      (inst.domActivityPhase === 'executing' && nextDomPhase === 'generating') ||
      nextDomPhase === 'idle'
    ) {
      inst.backendActivityPhase = null;
    }
    if (inst.domIsStreaming && !nextDomStreaming) {
      inst.backendIsStreaming = false;
    }
    inst.domIsStreaming = nextDomStreaming;
    inst.domActivityPhase = nextDomPhase;
    inst.domIsSubagentRunning = nextDomSubagentRunning;
    inst.domRunningSubagentCount = nextDomSubagentCount;
    inst.childConversationIds = nextChildIds;
    inst.isSubagentRunning = Boolean(inst.domIsSubagentRunning || inst.backendIsSubagentRunning);
    inst.runningSubagentCount = Math.max(
      inst.domRunningSubagentCount,
      inst.backendRunningSubagentCount
    );
    const subagentBackendStreaming = inst.isSubagentBackendStreaming(inst.lastMetrics);
    inst.isStreaming = Boolean(inst.domIsStreaming || subagentBackendStreaming);
    inst.hasActiveWork = Boolean(
      inst.isStreaming ||
        inst.isSubagentRunning ||
        (inst.lastMetrics?.session?.activeModelStepCount || 0) > 0 ||
        (inst.lastMetrics?.session?.activeToolStepCount || 0) > 0
    );
    if (!wasActiveWork && inst.hasActiveWork) {
      inst.streamResumeAtMs = monotonicNowMs();
      if (inst.lastMetrics?.availability === 'remote_unbridged') {
        inst.turnHighWaterMark = null;
        inst.frozenClockSnapshot = null;
      }
    }
    inst.activityPhase = inst.computeMergedActivityPhase();
    if (!inst.hasActiveWork) {
      inst.freezeActiveClocksForPendingIdle();
      inst.syncStreamingClass();
    } else {
      inst.syncStreamingClass();
      if (inst.lastMetrics && inst.shadow) {
        inst.applyMetricsToDom({
          ...inst.lastMetrics,
          isStreaming: inst.hasActiveWork,
          activityPhase: inst.activityPhase,
          isSubagentRunning: inst.isSubagentRunning,
          runningSubagentCount: inst.runningSubagentCount,
        });
      }
    }
    changed = true;
    inst.emitBridgeEvent('STREAMING_CHANGED');
  }
  return changed;
}

export function hudInstanceEmitBridgeEvent(inst, type, extra = undefined) {
  if (!inst.currentConvId) return;
  const payload = {
    type,
    ...(extra && typeof extra === 'object' ? extra : {}),
    conversationId: inst.currentConvId,
    cascadeId: inst.cascadeId,
    paneSlotId: inst.paneSlotId,
    paneKind: inst.paneKind,
    sessionRevision: inst.sessionRevision,
    modelId: inst.currentModelId,
    ...(typeof inst.currentModelCapacity === 'number' && inst.currentModelCapacity > 0
      ? { modelCapacity: inst.currentModelCapacity }
      : {}),
    isStreaming: inst.domIsStreaming,
    activityPhase: inst.domActivityPhase,
    isSubagentRunning: inst.domIsSubagentRunning,
    runningSubagentCount: inst.domRunningSubagentCount,
    ...(inst.childConversationIds.length > 0
      ? { childConversationIds: inst.childConversationIds }
      : {}),
    timestamp: Date.now(),
  };
  if (inst.onBridgeEvent) {
    try {
      inst.onBridgeEvent(payload);
    } catch {}
  }
  if (typeof globalThis.__gravityboxHudBridge === 'function') {
    try {
      globalThis.__gravityboxHudBridge(JSON.stringify(payload));
    } catch {}
  }
}

function hudInstanceSettleIdleTurnState(inst, metrics, mergedSubagentRunning) {
  // 收到后端权威 idle 确认包，解除挂起冻结态，停用旧轮跑表并按子智能体防闪烁/无时间戳中止兜底规则精准收敛
  inst.stopTurnClock();
  inst.frozenClockSnapshot = null;
  inst.streamResumeAtMs = 0;
  if (
    metrics.availability === 'cached' ||
    metrics.availability === 'remote_stale' ||
    metrics.availability === 'remote_unbridged' ||
    !isRawNumber(metrics.session?.currentTurnDurationSeconds)
  ) {
    return;
  }
  const rawTurns = isRawNumber(metrics.session?.turns) ? metrics.session.turns : 0;
  const rawSteps = isRawNumber(metrics.session?.steps) ? metrics.session.steps : 0;
  const rawBackendSec = Math.max(0, metrics.session.currentTurnDurationSeconds);
  if (
    inst.turnHighWaterMark &&
    inst.turnHighWaterMark.turns === 0 &&
    rawTurns === 1 &&
    rawBackendSec < inst.turnHighWaterMark.seconds
  ) {
    inst.turnHighWaterMark.turns = 1;
  }
  const prevSettled =
    inst.settledIdleTurnState &&
    inst.settledIdleTurnState.convId === inst.currentConvId &&
    inst.settledIdleTurnState.turns === rawTurns &&
    rawSteps <= inst.settledIdleTurnState.steps
      ? inst.settledIdleTurnState
      : null;
  if (prevSettled) {
    const isLateAbortedZeroResolution =
      metrics.session?.turnAborted === true &&
      prevSettled.hadAbortedZeroFallback === true &&
      metrics.session?.turnAbortedMissingEnd !== true &&
      rawBackendSec > 0;
    const floorSec = isLateAbortedZeroResolution
      ? rawBackendSec
      : Math.max(rawBackendSec, prevSettled.floorSec);
    const keepSubagentFloor = Boolean(
      prevSettled.hasSubagent && floorSec > rawBackendSec + 1e-6
    );
    const keepAbortedFloor = Boolean(
      metrics.session?.turnAborted === true &&
        (rawBackendSec <= 0 || metrics.session?.turnAbortedMissingEnd === true) &&
        floorSec > rawBackendSec + 1e-6
    );
    inst.turnHighWaterMark = keepSubagentFloor || keepAbortedFloor
      ? { turns: rawTurns, seconds: floorSec, hasSubagent: keepSubagentFloor }
      : null;
    inst.settledIdleTurnState = {
      convId: inst.currentConvId,
      turns: rawTurns,
      steps: Math.max(prevSettled.steps, rawSteps),
      floorSec,
      hasSubagent: keepSubagentFloor,
      hadAbortedZeroFallback: keepAbortedFloor,
    };
    return;
  }
  const hwMatchesTurn =
    inst.turnHighWaterMark && inst.turnHighWaterMark.turns === rawTurns;
  const isTrueSubagentGap = Boolean(
    hwMatchesTurn &&
      inst.turnHighWaterMark.hasSubagent &&
      rawBackendSec < inst.turnHighWaterMark.seconds - 1e-6 &&
      metrics.session?.hasSubagentInTurn !== true &&
      (Number(metrics.session?.subagentCount) || 0) <= 1 &&
      (Number(metrics.session?.turns) || 0) === 0
  );
  const keepAbortedZeroFallback = Boolean(
    hwMatchesTurn &&
      metrics.session?.turnAborted === true &&
      (rawBackendSec <= 0 ||
        (metrics.session?.turnAbortedMissingEnd === true &&
          rawBackendSec < inst.turnHighWaterMark.seconds - 1e-6))
  );
  if (!mergedSubagentRunning && !isTrueSubagentGap && !keepAbortedZeroFallback) {
    inst.turnHighWaterMark = null;
  }
  const floorSec =
    (isTrueSubagentGap || keepAbortedZeroFallback) && inst.turnHighWaterMark
      ? Math.max(rawBackendSec, inst.turnHighWaterMark.seconds)
      : rawBackendSec;
  inst.settledIdleTurnState = {
    convId: inst.currentConvId,
    turns: rawTurns,
    steps: rawSteps,
    floorSec,
    hasSubagent: isTrueSubagentGap,
    hadAbortedZeroFallback: keepAbortedZeroFallback,
  };
}

export function hudInstanceUpdateMetrics(inst, metrics) {
  if (!metrics || typeof metrics !== 'object') return false;
  // 三重防线校验：杜绝跨会话污染、同会话跨分栏串扰、A->B->A 迟到包及同代乱序旧包回退
  if (metrics.conversationId !== inst.currentConvId) {
    return false;
  }
  if (metrics.paneSlotId && inst.paneSlotId && metrics.paneSlotId !== inst.paneSlotId) {
    return false;
  }
  if (typeof metrics.sessionRevision === 'number') {
    if (inst.sessionRevision > 0 && metrics.sessionRevision !== inst.sessionRevision) {
      return false;
    }
    if (metrics.sessionRevision < inst.sessionRevision) {
      return false;
    }
  }
  if (typeof metrics.metricsSequence === 'number' && metrics.metricsSequence > 0) {
    if (metrics.metricsSequence <= inst.lastMetricsSequence) {
      return false;
    }
    inst.lastMetricsSequence = metrics.metricsSequence;
  } else if (
    typeof metrics.updatedAt === 'number' &&
    inst.lastAppliedUpdatedAt > 0 &&
    metrics.sessionRevision === inst.lastMetrics?.sessionRevision &&
    metrics.updatedAt < inst.lastAppliedUpdatedAt
  ) {
    return false;
  }
  if (typeof metrics.updatedAt === 'number' && metrics.updatedAt > 0) {
    inst.lastAppliedUpdatedAt = metrics.updatedAt;
  }
  inst.backendIsSubagentRunning = Boolean(metrics.isSubagentRunning);
  inst.backendRunningSubagentCount = Math.max(
    0,
    Number(metrics.runningSubagentCount) || 0,
    Number(metrics.session?.runningSubagentCount) || 0
  );
  const mergedSubagentRunning = Boolean(
    inst.backendIsSubagentRunning || inst.domIsSubagentRunning
  );
  const mergedSubagentCount = Math.max(
    inst.backendRunningSubagentCount,
    inst.domRunningSubagentCount
  );
  inst.isSubagentRunning = mergedSubagentRunning;
  inst.runningSubagentCount = mergedSubagentCount;
  const activeModelSteps = Math.max(0, Number(metrics.session?.activeModelStepCount) || 0);
  const activeToolSteps = Math.max(0, Number(metrics.session?.activeToolStepCount) || 0);
  inst.backendIsStreaming = Boolean(metrics.isStreaming);
  const subagentBackendStreaming = inst.isSubagentBackendStreaming(metrics);
  inst.isStreaming = Boolean(inst.domIsStreaming || subagentBackendStreaming);
  inst.hasActiveWork = Boolean(
    inst.isStreaming ||
      mergedSubagentRunning ||
      inst.backendIsStreaming ||
      activeModelSteps > 0 ||
      activeToolSteps > 0
  );
  inst.backendActivityPhase =
    metrics.activityPhase === 'generating' ||
    metrics.activityPhase === 'executing' ||
    metrics.activityPhase === 'idle'
      ? metrics.activityPhase
      : null;
  inst.activityPhase = inst.computeMergedActivityPhase(metrics);
  inst.lastMetrics = {
    ...metrics,
    isStreaming: inst.isStreaming,
    activityPhase: inst.activityPhase,
    isSubagentRunning: mergedSubagentRunning,
    runningSubagentCount: mergedSubagentCount,
  };
  if (!inst.hasActiveWork) {
    hudInstanceSettleIdleTurnState(inst, metrics, mergedSubagentRunning);
  }
  inst.applyMetricsToDom(inst.lastMetrics);
  return true;
}
