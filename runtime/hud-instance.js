import { compactBarNumber, compactUsd, durationText, formatTurnDurationCompact } from '../dist/metric-format.js';
import { hudText, normalizeHudLocale } from './hud-i18n.js';
import { HUD_STYLES_CSS } from './hud-styles.js';
import {
  computeContextProgressColor,
  parseCssColor,
  computeContrastRatio,
  readRootCssVarFromHost,
  readThemeProbeStylesFromHost,
  evaluateNativeThemeSyncState,
  createBatchedCssVarReader,
  computeDocumentThemeSignature,
  detectHostDarkTheme,
} from './hud-color-theme.js';
import {
  isRawNumber,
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
  formatBareCompactDuration,
  createDefaultMetrics,
} from './hud-format.js';
import {
  isSameOrMigratedFirstTurn,
  isAwaitingPostIdleNewTurnFlush,
  getLiveClockSeconds,
  capPostIdleBackendTurnSec,
  syncSubClockAnchor,
  updateSubClockDomElement,
  freezeActiveClocksState,
  syncTurnClockState,
  resolveLiveClockMetrics,
  tickTurnClockStep,
  unregisterSharedTurnClock,
} from './hud-clock.js';
import { ANTIGRAVITY_DOM_SELECTORS } from './hud-dom-selectors.js';
import {
  buildHudShellHtml,
  syncSubagentTagDom,
  buildSessionReadoutAria,
  renderModelStagesListInto,
  renderUnavailableOrRemoteFallback,
} from './hud-templates.js';
import {
  resolveVisibleHorizontalBounds,
  computeUpwardPopoverPosition,
  applyPopoverGeometry,
  resetPopoverGeometryCache,
} from './hud-popover.js';

/**
 * 单分栏自治 HUD 实例 (HudInstance - Antigravity Native v2.1)
 * 包含：
 * 1. 输入框底边与应用底端之间的精确垂直居中平衡器 (syncVerticalCentering)
 * 2. Antigravity 原生一体化分段遥测条与向上展开卡片（完全移除原生 title 悬浮提示避免遮挡）
 * 3. 子智能体运行状态实时感知与展示（支持 DOM + SQLite 双栈子智能体追踪）
 * 4. 100% 真实会话底层指标渲染（零虚构 1M 上限，零硬编码 1.9K/7.6K 提示词，修正思维链模型 TPS/TTFT）
 * 5. Open Shadow DOM 双向隔离、AbortController 信号守卫与双重令牌防篡改
 */

const POPOVER_WIDTHS = {
  session: 296,
  tokens: 296,
  context: 296,
  contextWide: 344,
};

export class HudInstance {
  constructor(cascadeId, options = {}) {
    this.cascadeId = cascadeId || 'default-pane';
    this.paneSlotId = options.paneSlotId || this.cascadeId;
    this.isPrimaryPane = Boolean(options.isPrimaryPane);
    this.paneKind = options.paneKind || (options.isSubpane ? 'subagent' : 'main');
    this.isSubpane = Boolean(options.isSubpane || this.paneKind !== 'main');
    this.locale = normalizeHudLocale(options.locale || options.languageMode || 'zh-Hans');
    this.languageMode = this.locale === 'zh-Hans' ? 'zh' : this.locale;
    this.onBridgeEvent = typeof options.onBridgeEvent === 'function' ? options.onBridgeEvent : null;
    this.onPopoverOpen = typeof options.onPopoverOpen === 'function' ? options.onPopoverOpen : null;
    this.allocateRevision = typeof options.allocateRevision === 'function' ? options.allocateRevision : null;
    this.onVisibilityResume = typeof options.onVisibilityResume === 'function' ? options.onVisibilityResume : null;
    this.currentConvId = null;
    this.sessionRevision = 0;
    this.lastMetricsSequence = 0;
    this.lastAppliedUpdatedAt = 0;
    this.currentModelId = '';
    this.currentModelCapacity = undefined;
    this.backendIsStreaming = false;
    this.domIsStreaming = false;
    this.domActivityPhase = 'idle';
    this.backendActivityPhase = null;
    this.activityPhase = 'idle';
    this.domIsSubagentRunning = false;
    this.domRunningSubagentCount = 0;
    this.backendIsSubagentRunning = false;
    this.backendRunningSubagentCount = 0;
    this.childConversationIds = [];
    this.isStreaming = false;
    this.hasActiveWork = false;
    this.isSubagentRunning = false;
    this.runningSubagentCount = 0;
    this.abortController = null;
    this.resizeObserver = null;
    this.host = null;
    this.shadow = null;
    this.isDarkTheme = false;
    this.domRefs = null;
    this.domRefsShadow = null;
    this.targetComposer = null;
    this.hostMountedInDom = false;
    this.lastThemeSig = '';
    this.lastReconcileWidth = -1;
    this.lastContainerWidthTier = '';
    this.lastCenteringSig = '';
    this.activePopoverId = null;
    this.pinnedPopoverId = null;
    this.contextPopoverNeedsWideLayout = false;
    this.hoverEnterTimer = null;
    this.hoverLeaveTimer = null;
    this.turnClockTimer = null;
    this.turnClockAnchor = null;
    this.modelClockAnchor = null;
    this.toolClockAnchor = null;
    this.turnHighWaterMark = null;
    this.frozenClockSnapshot = null;
    this.settledIdleTurnState = null;
    this.streamResumeAtMs = 0;
    this.lastMetrics = createDefaultMetrics('default', 0);
  }

  resetToEmptyState() {
    this.stopTurnClock();
    this.turnHighWaterMark = null;
    this.frozenClockSnapshot = null;
    this.settledIdleTurnState = null;
    this.streamResumeAtMs = 0;
    this.currentConvId = null;
    this.currentModelId = '';
    this.currentModelCapacity = undefined;
    this.backendIsStreaming = false;
    this.domIsStreaming = false;
    this.domActivityPhase = 'idle';
    this.backendActivityPhase = null;
    this.activityPhase = 'idle';
    this.domIsSubagentRunning = false;
    this.domRunningSubagentCount = 0;
    this.backendIsSubagentRunning = false;
    this.backendRunningSubagentCount = 0;
    this.childConversationIds = [];
    this.isStreaming = false;
    this.hasActiveWork = false;
    this.isSubagentRunning = false;
    this.runningSubagentCount = 0;
    this.pinnedPopoverId = null;
    this.lastMetrics = createDefaultMetrics('default', 0);
    if (this.shadow) {
      this.applyMetricsToDom(this.lastMetrics);
    }
    this.renderSkeleton();
  }

  getCurrentConvId() {
    return this.currentConvId;
  }

  getSessionRevision() {
    return this.sessionRevision;
  }

  switchConversation(
    newConvId,
    modelId = null,
    isStreaming = false,
    isSubagentRunning = false,
    runningSubagentCount = 0,
    childConversationIds = null,
    activityPhase = null,
    modelCapacity = undefined
  ) {
    if (!newConvId) return this.sessionRevision;
    const changed = this.currentConvId !== newConvId;
    this.currentConvId = newConvId;
    const validCap =
      typeof modelCapacity === 'number' && Number.isSafeInteger(modelCapacity) && modelCapacity > 0
        ? modelCapacity
        : undefined;
    if (changed) {
      this.currentModelId = modelId || '';
      this.currentModelCapacity = validCap;
    } else {
      if (modelId) this.currentModelId = modelId;
      if (validCap !== undefined) this.currentModelCapacity = validCap;
    }
    const prevDomStreaming = this.domIsStreaming;
    this.domIsSubagentRunning = Boolean(isSubagentRunning);
    this.domRunningSubagentCount = Math.max(0, Number(runningSubagentCount) || 0);
    // domIsStreaming 与 domActivityPhase 仅由当前分栏前台模型/流式状态决定，不与独立子智能体混用
    this.domIsStreaming = Boolean(isStreaming);
    this.domActivityPhase = !this.domIsStreaming
      ? 'idle'
      : activityPhase === 'executing'
      ? 'executing'
      : 'generating';
    if (Array.isArray(childConversationIds)) {
      this.childConversationIds = [...new Set(childConversationIds.filter(Boolean))];
    } else if (changed) {
      this.childConversationIds = [];
    }
    if (changed) {
      this.stopTurnClock();
      this.turnHighWaterMark = null;
      this.frozenClockSnapshot = null;
      this.settledIdleTurnState = null;
      this.backendIsSubagentRunning = false;
      this.backendRunningSubagentCount = 0;
      this.backendActivityPhase = null;
      this.backendIsStreaming = false;
      this.isSubagentRunning = this.domIsSubagentRunning;
      this.runningSubagentCount = this.domRunningSubagentCount;
      this.isStreaming = this.domIsStreaming;
      this.hasActiveWork = Boolean(this.domIsStreaming || this.isSubagentRunning);
      this.streamResumeAtMs = this.hasActiveWork ? monotonicNowMs() : 0;
      this.activityPhase = this.computeMergedActivityPhase();
      this.sessionRevision = this.allocateRevision
        ? Math.max(this.sessionRevision + 1, this.allocateRevision())
        : this.sessionRevision + 1;
      this.lastMetricsSequence = 0;
      this.lastAppliedUpdatedAt = 0;
      this.pinnedPopoverId = null;
      this.lastMetrics = createDefaultMetrics(newConvId, this.sessionRevision);
      if (this.shadow) {
        this.applyMetricsToDom(this.lastMetrics);
      }
      this.renderSkeleton();
      this.syncStreamingClass();
      this.emitBridgeEvent('SESSION_ATTACHED');
    } else {
      if (prevDomStreaming && !this.domIsStreaming) {
        this.backendIsStreaming = false;
      }
      const wasActiveWork = this.hasActiveWork;
      this.isSubagentRunning = Boolean(this.domIsSubagentRunning || this.backendIsSubagentRunning);
      this.runningSubagentCount = Math.max(
        this.domRunningSubagentCount,
        this.backendRunningSubagentCount
      );
      const subagentBackendStreaming = this.isSubagentBackendStreaming(this.lastMetrics);
      this.isStreaming = Boolean(this.domIsStreaming || subagentBackendStreaming);
      this.hasActiveWork = Boolean(
        this.isStreaming ||
          this.isSubagentRunning ||
          (this.lastMetrics?.session?.activeModelStepCount || 0) > 0 ||
          (this.lastMetrics?.session?.activeToolStepCount || 0) > 0
      );
      if (!wasActiveWork && this.hasActiveWork) {
        this.streamResumeAtMs = monotonicNowMs();
        if (this.lastMetrics?.availability === 'remote_unbridged') {
          this.turnHighWaterMark = null;
          this.frozenClockSnapshot = null;
        }
      }
      this.activityPhase = this.computeMergedActivityPhase();
      this.syncStreamingClass();
    }
    return this.sessionRevision;
  }

  isSubagentBackendStreaming(metricsRef = null) {
    return Boolean(
      metricsRef?.session?.isSubagentTrajectory === true &&
        this.backendIsStreaming
    );
  }

  computeMergedActivityPhase(metricsOverride = null) {
    const refMetrics = metricsOverride || this.lastMetrics;
    const subpaneDbActive =
      Boolean(
        this.isSubpane ||
          this.paneKind === 'btw' ||
          this.paneKind === 'subagent' ||
          refMetrics?.session?.isSubagentTrajectory
      ) &&
      ((refMetrics?.session?.activeModelStepCount || 0) > 0 ||
        (refMetrics?.session?.activeToolStepCount || 0) > 0);
    const subagentTrajectoryStreaming = this.isSubagentBackendStreaming(refMetrics);
    // 当前分栏前台模型未处于流式轮次时（除非是独立子智能体/BTW 分栏且底层数据库实锤存在活跃步或后端判定子轨迹流式中），小圆点保持灰色 idle
    if (!this.domIsStreaming && !subpaneDbActive && !subagentTrajectoryStreaming) return 'idle';
    const refBackendPhase = metricsOverride?.activityPhase ?? this.backendActivityPhase;
    if (this.domActivityPhase === 'executing' || refBackendPhase === 'executing') {
      return 'executing';
    }
    return 'generating';
  }

  notifyModelOrStreamingChange(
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
    const modelChanged = Boolean(modelId && modelId !== this.currentModelId);
    const capChanged = validCap !== undefined && validCap !== this.currentModelCapacity;
    if (modelChanged || capChanged) {
      if (modelId) this.currentModelId = modelId;
      if (validCap !== undefined) this.currentModelCapacity = validCap;
      else if (modelChanged) this.currentModelCapacity = undefined;
      changed = true;
      this.emitBridgeEvent('MODEL_CHANGED');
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
      : this.childConversationIds;
    const childIdsChanged = nextChildIds.join(',') !== this.childConversationIds.join(',');

    if (
      nextDomStreaming !== this.domIsStreaming ||
      nextDomPhase !== this.domActivityPhase ||
      nextDomSubagentRunning !== this.domIsSubagentRunning ||
      nextDomSubagentCount !== this.domRunningSubagentCount ||
      childIdsChanged
    ) {
      const wasActiveWork = this.hasActiveWork;
      if (
        (this.domActivityPhase === 'executing' && nextDomPhase === 'generating') ||
        nextDomPhase === 'idle'
      ) {
        this.backendActivityPhase = null;
      }
      if (this.domIsStreaming && !nextDomStreaming) {
        this.backendIsStreaming = false;
      }
      this.domIsStreaming = nextDomStreaming;
      this.domActivityPhase = nextDomPhase;
      this.domIsSubagentRunning = nextDomSubagentRunning;
      this.domRunningSubagentCount = nextDomSubagentCount;
      this.childConversationIds = nextChildIds;
      this.isSubagentRunning = Boolean(this.domIsSubagentRunning || this.backendIsSubagentRunning);
      this.runningSubagentCount = Math.max(
        this.domRunningSubagentCount,
        this.backendRunningSubagentCount
      );
      const subagentBackendStreaming = this.isSubagentBackendStreaming(this.lastMetrics);
      this.isStreaming = Boolean(this.domIsStreaming || subagentBackendStreaming);
      this.hasActiveWork = Boolean(
        this.isStreaming ||
          this.isSubagentRunning ||
          (this.lastMetrics?.session?.activeModelStepCount || 0) > 0 ||
          (this.lastMetrics?.session?.activeToolStepCount || 0) > 0
      );
      if (!wasActiveWork && this.hasActiveWork) {
        this.streamResumeAtMs = monotonicNowMs();
        if (this.lastMetrics?.availability === 'remote_unbridged') {
          this.turnHighWaterMark = null;
          this.frozenClockSnapshot = null;
        }
      }
      this.activityPhase = this.computeMergedActivityPhase();
      if (!this.hasActiveWork) {
        this.freezeActiveClocksForPendingIdle();
        this.syncStreamingClass();
      } else {
        this.syncStreamingClass();
        if (this.lastMetrics && this.shadow) {
          this.applyMetricsToDom({
            ...this.lastMetrics,
            isStreaming: this.hasActiveWork,
            activityPhase: this.activityPhase,
            isSubagentRunning: this.isSubagentRunning,
            runningSubagentCount: this.runningSubagentCount,
          });
        }
      }
      changed = true;
      this.emitBridgeEvent('STREAMING_CHANGED');
    }
    return changed;
  }

  isSameOrMigratedFirstTurn(hw, turns, refSec = null) {
    return isSameOrMigratedFirstTurn(hw, turns, refSec);
  }

  isAwaitingPostIdleNewTurnFlush(metrics) {
    return isAwaitingPostIdleNewTurnFlush(this, metrics);
  }

  /**
   * 当 DOM 先检测到轮次暂停/结束而后端权威包尚未抵达时，停止本地定时器并冻结当前高水位，
   * 避免立刻用过期的 this.lastMetrics 刷旧 DOM，等待真实 updateMetrics 到来后再统一校准或恢复。
   */
  freezeActiveClocksForPendingIdle() {
    freezeActiveClocksState(this);
  }

  requestRefresh(options = {}) {
    if (!this.currentConvId) return;
    if (options && options.bumpRevision === true) {
      this.sessionRevision = this.allocateRevision
        ? Math.max(this.sessionRevision + 1, this.allocateRevision())
        : this.sessionRevision + 1;
      this.lastMetricsSequence = 0;
      this.lastAppliedUpdatedAt = 0;
    }
    this.emitBridgeEvent('REQUEST_REFRESH', options?.softWake === true ? { softWake: true } : undefined);
  }

  requestSoftWake() {
    this.requestRefresh({ softWake: true });
  }

  emitBridgeEvent(type, extra = undefined) {
    if (!this.currentConvId) return;
    const payload = {
      type,
      ...(extra && typeof extra === 'object' ? extra : {}),
      conversationId: this.currentConvId,
      cascadeId: this.cascadeId,
      paneSlotId: this.paneSlotId,
      paneKind: this.paneKind,
      sessionRevision: this.sessionRevision,
      modelId: this.currentModelId,
      ...(typeof this.currentModelCapacity === 'number' && this.currentModelCapacity > 0
        ? { modelCapacity: this.currentModelCapacity }
        : {}),
      isStreaming: this.domIsStreaming,
      activityPhase: this.domActivityPhase,
      isSubagentRunning: this.domIsSubagentRunning,
      runningSubagentCount: this.domRunningSubagentCount,
      ...(this.childConversationIds.length > 0
        ? { childConversationIds: this.childConversationIds }
        : {}),
      timestamp: Date.now(),
    };
    if (this.onBridgeEvent) {
      try {
        this.onBridgeEvent(payload);
      } catch {}
    }
    if (typeof globalThis.__gravityboxHudBridge === 'function') {
      try {
        globalThis.__gravityboxHudBridge(JSON.stringify(payload));
      } catch {}
    }
  }

  updateMetrics(metrics) {
    if (!metrics || typeof metrics !== 'object') return false;
    // 三重防线校验：杜绝跨会话污染、同会话跨分栏串扰、A->B->A 迟到包及同代乱序旧包回退
    if (metrics.conversationId !== this.currentConvId) {
      return false;
    }
    if (metrics.paneSlotId && this.paneSlotId && metrics.paneSlotId !== this.paneSlotId) {
      return false;
    }
    if (typeof metrics.sessionRevision === 'number') {
      if (this.sessionRevision > 0 && metrics.sessionRevision !== this.sessionRevision) {
        return false;
      }
      if (metrics.sessionRevision < this.sessionRevision) {
        return false;
      }
    }
    if (typeof metrics.metricsSequence === 'number' && metrics.metricsSequence > 0) {
      if (metrics.metricsSequence <= this.lastMetricsSequence) {
        return false;
      }
      this.lastMetricsSequence = metrics.metricsSequence;
    } else if (
      typeof metrics.updatedAt === 'number' &&
      this.lastAppliedUpdatedAt > 0 &&
      metrics.sessionRevision === this.lastMetrics?.sessionRevision &&
      metrics.updatedAt < this.lastAppliedUpdatedAt
    ) {
      return false;
    }
    if (typeof metrics.updatedAt === 'number' && metrics.updatedAt > 0) {
      this.lastAppliedUpdatedAt = metrics.updatedAt;
    }
    this.backendIsSubagentRunning = Boolean(metrics.isSubagentRunning);
    this.backendRunningSubagentCount = Math.max(
      0,
      Number(metrics.runningSubagentCount) || 0,
      Number(metrics.session?.runningSubagentCount) || 0
    );
    const mergedSubagentRunning = Boolean(
      this.backendIsSubagentRunning || this.domIsSubagentRunning
    );
    const mergedSubagentCount = Math.max(
      this.backendRunningSubagentCount,
      this.domRunningSubagentCount
    );
    this.isSubagentRunning = mergedSubagentRunning;
    this.runningSubagentCount = mergedSubagentCount;
    const activeModelSteps = Math.max(0, Number(metrics.session?.activeModelStepCount) || 0);
    const activeToolSteps = Math.max(0, Number(metrics.session?.activeToolStepCount) || 0);
    this.backendIsStreaming = Boolean(metrics.isStreaming);
    const subagentBackendStreaming = this.isSubagentBackendStreaming(metrics);
    this.isStreaming = Boolean(this.domIsStreaming || subagentBackendStreaming);
    this.hasActiveWork = Boolean(
      this.isStreaming ||
        mergedSubagentRunning ||
        this.backendIsStreaming ||
        activeModelSteps > 0 ||
        activeToolSteps > 0
    );
    this.backendActivityPhase =
      metrics.activityPhase === 'generating' ||
      metrics.activityPhase === 'executing' ||
      metrics.activityPhase === 'idle'
        ? metrics.activityPhase
        : null;
    this.activityPhase = this.computeMergedActivityPhase(metrics);
    this.lastMetrics = {
      ...metrics,
      isStreaming: this.isStreaming,
      activityPhase: this.activityPhase,
      isSubagentRunning: mergedSubagentRunning,
      runningSubagentCount: mergedSubagentCount,
    };
    if (!this.hasActiveWork) {
      // 收到后端权威 idle 确认包，解除挂起冻结态，停用旧轮跑表并按子智能体防闪烁/无时间戳中止兜底规则精准收敛
      this.stopTurnClock();
      this.frozenClockSnapshot = null;
      this.streamResumeAtMs = 0;
      if (
        metrics.availability !== 'cached' &&
        metrics.availability !== 'remote_stale' &&
        metrics.availability !== 'remote_unbridged' &&
        isRawNumber(metrics.session?.currentTurnDurationSeconds)
      ) {
        const rawTurns = isRawNumber(metrics.session?.turns) ? metrics.session.turns : 0;
        const rawSteps = isRawNumber(metrics.session?.steps) ? metrics.session.steps : 0;
        const rawBackendSec = Math.max(0, metrics.session.currentTurnDurationSeconds);
        if (
          this.turnHighWaterMark &&
          this.turnHighWaterMark.turns === 0 &&
          rawTurns === 1 &&
          rawBackendSec < this.turnHighWaterMark.seconds
        ) {
          this.turnHighWaterMark.turns = 1;
        }
        const prevSettled =
          this.settledIdleTurnState &&
          this.settledIdleTurnState.convId === this.currentConvId &&
          this.settledIdleTurnState.turns === rawTurns &&
          rawSteps <= this.settledIdleTurnState.steps
            ? this.settledIdleTurnState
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
          this.turnHighWaterMark = keepSubagentFloor || keepAbortedFloor
            ? { turns: rawTurns, seconds: floorSec, hasSubagent: keepSubagentFloor }
            : null;
          this.settledIdleTurnState = {
            convId: this.currentConvId,
            turns: rawTurns,
            steps: Math.max(prevSettled.steps, rawSteps),
            floorSec,
            hasSubagent: keepSubagentFloor,
            hadAbortedZeroFallback: keepAbortedFloor,
          };
        } else {
          const hwMatchesTurn =
            this.turnHighWaterMark && this.turnHighWaterMark.turns === rawTurns;
          const isTrueSubagentGap = Boolean(
            hwMatchesTurn &&
              this.turnHighWaterMark.hasSubagent &&
              rawBackendSec < this.turnHighWaterMark.seconds - 1e-6 &&
              metrics.session?.hasSubagentInTurn !== true &&
              (Number(metrics.session?.subagentCount) || 0) <= 1 &&
              (Number(metrics.session?.turns) || 0) === 0
          );
          const keepAbortedZeroFallback = Boolean(
            hwMatchesTurn &&
              metrics.session?.turnAborted === true &&
              (rawBackendSec <= 0 ||
                (metrics.session?.turnAbortedMissingEnd === true &&
                  rawBackendSec < this.turnHighWaterMark.seconds - 1e-6))
          );
          if (!mergedSubagentRunning && !isTrueSubagentGap && !keepAbortedZeroFallback) {
            this.turnHighWaterMark = null;
          }
          const floorSec =
            (isTrueSubagentGap || keepAbortedZeroFallback) && this.turnHighWaterMark
              ? Math.max(rawBackendSec, this.turnHighWaterMark.seconds)
              : rawBackendSec;
          this.settledIdleTurnState = {
            convId: this.currentConvId,
            turns: rawTurns,
            steps: rawSteps,
            floorSec,
            hasSubagent: isTrueSubagentGap,
            hadAbortedZeroFallback: keepAbortedZeroFallback,
          };
        }
      }
    }
    this.applyMetricsToDom(this.lastMetrics);
    return true;
  }

  t(key, params) {
    return hudText(this.locale, key, params);
  }

  setLanguage(mode) {
    const resolved = normalizeHudLocale(mode);
    const next = resolved === 'zh-Hans' ? 'zh' : resolved;
    if (this.locale === resolved && this.languageMode === next) return;
    this.locale = resolved;
    this.languageMode = next;
    if (this.lastMetrics && this.shadow) {
      this.applyMetricsToDom(this.lastMetrics);
    }
  }

  readRootCssVar(name) {
    return readRootCssVarFromHost(this.host, name);
  }

  readThemeProbeStyles() {
    return readThemeProbeStylesFromHost(this.host, this.getShadowEl('#hud-theme-probe'));
  }

  evaluateNativeThemeSync(isDark, readCssVar = null) {
    const result = evaluateNativeThemeSyncState({
      isDark,
      readCssVar: readCssVar || ((name) => this.readRootCssVar(name)),
      readProbeStyles: () => this.readThemeProbeStyles(),
    });
    this.lastNativeDarkOled = result.isOled;
    return result.useNativeSync;
  }

  markThemeDirty() {
    this.themeCheckDirty = true;
  }

  computeThemeSignature() {
    const readCssVar =
      typeof createBatchedCssVarReader === 'function'
        ? createBatchedCssVarReader(this.host)
        : (name) => this.readRootCssVar(name);
    return computeDocumentThemeSignature(readCssVar);
  }

  syncTheme() {
    if (!this.host || typeof document === 'undefined') return;
    this.themeCheckDirty = false;
    const batchedReadCssVar =
      typeof createBatchedCssVarReader === 'function'
        ? createBatchedCssVarReader(this.host)
        : (name) => this.readRootCssVar(name);
    const isDark = detectHostDarkTheme({
      readCssVar: batchedReadCssVar,
      readProbeStyles: () => this.readThemeProbeStyles(),
    });

    this.isDarkTheme = isDark;
    const nextThemeAttr = isDark ? 'dark' : 'light';
    if (this.host.getAttribute('data-theme') !== nextThemeAttr) {
      this.host.setAttribute('data-theme', nextThemeAttr);
    }
    const useNativeSync = this.evaluateNativeThemeSync(isDark, batchedReadCssVar);
    if (useNativeSync) {
      if (this.host.getAttribute('data-theme-sync') !== 'native') {
        this.host.setAttribute('data-theme-sync', 'native');
      }
      if (this.lastNativeDarkOled) {
        if (this.host.getAttribute('data-theme-oled') !== 'true') {
          this.host.setAttribute('data-theme-oled', 'true');
        }
      } else if (this.host.getAttribute('data-theme-oled') !== null) {
        this.host.removeAttribute?.('data-theme-oled');
      }
    } else {
      if (this.host.getAttribute('data-theme-sync') !== null) {
        this.host.removeAttribute?.('data-theme-sync');
      }
      if (this.host.getAttribute('data-theme-oled') !== null) {
        this.host.removeAttribute?.('data-theme-oled');
      }
    }
    const meterFillEl = this.getShadowEl('#hud-meter-fill');
    if (meterFillEl && this.lastMetrics?.context?.hasUsageData) {
      const ratioClamped = Math.min(1.0, Math.max(0, Number(this.lastMetrics.context.usedRatio) || 0));
      meterFillEl.setAttribute('fill', computeContextProgressColor(ratioClamped, isDark));
    }
    const stagesListEl = this.getShadowEl('#hud-ctx-stages-list');
    const stageBars = stagesListEl?.querySelectorAll?.('.hud-stage-bar-fill');
    if (stageBars && typeof stageBars.forEach === 'function') {
      stageBars.forEach((bar) => {
        const rawRatio = Number(bar.getAttribute?.('data-stage-ratio'));
        const ratioClamped = Number.isFinite(rawRatio) ? Math.min(1.0, Math.max(0, rawRatio)) : 0;
        if (bar.style) {
          bar.style.backgroundColor = computeContextProgressColor(ratioClamped, isDark);
        }
      });
    }
  }

  syncHorizontalBounds(targetComposer = this.targetComposer) {
    if (!targetComposer) return 0;
    const composerRect =
      typeof targetComposer.getBoundingClientRect === 'function'
        ? targetComposer.getBoundingClientRect()
        : null;
    const rawWidth = composerRect?.width ?? targetComposer.clientWidth ?? 0;
    const boundsFn =
      typeof resolveVisibleHorizontalBounds === 'function'
        ? resolveVisibleHorizontalBounds
        : globalThis.__GRAVITYBOX_HUD_POPOVER__?.resolveVisibleHorizontalBounds;
    if (!this.host || !composerRect || !(rawWidth > 0) || typeof boundsFn !== 'function') {
      return rawWidth;
    }
    const bounds = boundsFn(targetComposer);
    const visibleLeft = Math.max(composerRect.left, bounds.left);
    const visibleRight = Math.min(composerRect.right, bounds.right);
    const obstructedRight = composerRect.right - visibleRight > 1;
    const obstructedLeft = visibleLeft - composerRect.left > 1;
    if (visibleRight > visibleLeft && (obstructedRight || obstructedLeft)) {
      const clampedWidth = Math.max(110, Math.floor(visibleRight - visibleLeft));
      this.host.style.maxWidth = `${clampedWidth}px`;
      this.host.style.alignSelf = obstructedRight && !obstructedLeft ? 'flex-start' : 'center';
      this.host.style.marginLeft = obstructedLeft ? `${Math.round(visibleLeft - composerRect.left)}px` : '0px';
      return clampedWidth;
    }
    if (this.host.style.maxWidth !== '100%') this.host.style.maxWidth = '100%';
    if (this.host.style.alignSelf) this.host.style.alignSelf = '';
    if (this.host.style.marginLeft && this.host.style.marginLeft !== '0px') this.host.style.marginLeft = '0px';
    return rawWidth;
  }

  syncVerticalCentering(skipHorizontalBounds = false) {
    if (!this.host || !this.targetComposer) return;
    // Own only our box. Never rewrite the host application's ancestor padding.
    if (this.host.style.marginTop !== '4px') this.host.style.marginTop = '4px';
    if (this.host.style.marginBottom !== '4px') this.host.style.marginBottom = '4px';
    if (!skipHorizontalBounds) {
      this.syncHorizontalBounds(this.targetComposer);
    }
    const win = typeof window !== 'undefined' ? window : globalThis.window;
    if (typeof this.host.getBoundingClientRect !== 'function') return;
    const composer = this.targetComposer.getBoundingClientRect?.();
    const rect = this.host.getBoundingClientRect();
    const vh = Number(win?.innerHeight) || 0;
    // Align the normal bottom-docked composer; centred welcome-page composers
    // keep their natural layout instead of being moved towards the viewport edge.
    if (composer && vh && composer.top > vh / 2 && rect.height > 0) {
      const topGap = rect.top - composer.bottom;
      const bottomGap = vh - rect.bottom;
      if (bottomGap >= 0 && bottomGap < 48) {
        const previous = parseFloat(this.host.style.getPropertyValue?.('--hud-offset') || '0') || 0;
        const offset = Math.max(-8, Math.min(8, previous + (bottomGap - topGap) / 2));
        if (Math.abs(offset) >= 0.5) {
          this.host.style.setProperty?.('--hud-offset', `${offset}px`);
          this.host.style.translate = `0 var(--hud-offset, 0px)`;
          return;
        }
      }
    }
    this.host.style.setProperty?.('--hud-offset', '0px');
    this.host.style.translate = 'none';
  }

  mount(targetComposer) {
    if (!targetComposer) return;
    const isRemount = Boolean(this.host || this.shadow);
    const preservedClocks =
      this.hasActiveWork &&
      (this.turnClockAnchor || this.modelClockAnchor || this.toolClockAnchor)
        ? {
            turnClockAnchor: this.turnClockAnchor ? { ...this.turnClockAnchor } : null,
            modelClockAnchor: this.modelClockAnchor ? { ...this.modelClockAnchor } : null,
            toolClockAnchor: this.toolClockAnchor ? { ...this.toolClockAnchor } : null,
          }
        : null;
    this.cleanupListeners();
    this.activePopoverId = null;
    this.pinnedPopoverId = null;
    if (preservedClocks) {
      this.turnClockAnchor = preservedClocks.turnClockAnchor;
      this.modelClockAnchor = preservedClocks.modelClockAnchor;
      this.toolClockAnchor = preservedClocks.toolClockAnchor;
    }
    this.targetComposer = targetComposer;

    const doc = targetComposer.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return;

    if (this.host) {
      try {
        this.host.remove?.();
      } catch {}
      this.host = null;
    }

    this.host = doc.createElement('div');
    this.host.id = this.isPrimaryPane
      ? '__gravitybox_hud_host__'
      : `__gravitybox_hud_host_${this.cascadeId}__`;
    this.host.className = '__gravitybox_hud_host__';
    this.host.setAttribute('data-gravitybox-protect', 'true');
    this.host.setAttribute('data-gravitybox-hud', 'v2');
    this.host.setAttribute('data-cascade-id', this.cascadeId);

    Object.assign(this.host.style, {
      display: 'flex',
      justifyContent: 'center',
      alignItems: 'center',
      width: '100%',
      maxWidth: '100%',
      minWidth: '0',
      height: '24px',
      marginTop: '4px',
      marginBottom: '4px',
      pointerEvents: 'none',
      userSelect: 'none',
      transform: 'none',
      filter: 'none',
      boxSizing: 'border-box',
    });

    this.syncTheme();

    this.resetDomCache();
    this.shadow = this.host.attachShadow({ mode: 'open' });
    const stylesCss =
      typeof HUD_STYLES_CSS === 'string'
        ? HUD_STYLES_CSS
        : globalThis.__GRAVITYBOX_HUD_STYLES_CSS__ || '';
    this.shadow.innerHTML = `<style>${stylesCss}</style>${this.buildHudHtml()}`;
    this.domRefsShadow = this.shadow;

    if (typeof targetComposer.insertAdjacentElement === 'function') {
      targetComposer.insertAdjacentElement('afterend', this.host);
    } else if (targetComposer.parentNode) {
      targetComposer.parentNode.appendChild(this.host);
    }
    this.hostMountedInDom = Boolean(this.host.isConnected);
    this.syncTheme();
    this.lastThemeSig = this.computeThemeSignature();
    this.themeCheckDirty = false;

    const initialRect =
      typeof targetComposer.getBoundingClientRect === 'function'
        ? targetComposer.getBoundingClientRect()
        : null;
    const initialWidth = this.syncHorizontalBounds(targetComposer);
    this.syncVerticalCentering(true);
    const vh =
      Number((typeof window !== 'undefined' ? window : globalThis.window)?.innerHeight) || 0;
    this.lastCenteringSig = `${Math.round(initialWidth)}:${Math.round(initialRect?.top ?? 0)}:${Math.round(initialRect?.bottom ?? 0)}:${vh}`;
    if (initialWidth > 0) {
      this.handleContainerResize(initialWidth);
    }
    this.bindEvents(targetComposer);
    if (this.lastMetrics) {
      this.applyMetricsToDom(this.lastMetrics);
    }
    if (isRemount && preservedClocks && this.currentConvId) {
      this.requestRefresh();
    }
  }

  reconcile(targetComposer, options = undefined) {
    if (!targetComposer) return;
    if (!this.host || !this.host.isConnected) {
      this.mount(targetComposer);
      return;
    }
    const composerChanged = this.targetComposer !== targetComposer;
    let moved = composerChanged;
    this.targetComposer = targetComposer;
    if (this.host.previousElementSibling !== targetComposer) {
      if (typeof targetComposer.insertAdjacentElement === 'function') {
        targetComposer.insertAdjacentElement('afterend', this.host);
        moved = true;
      }
    }
    if (composerChanged) {
      this.rebindResizeObserver(targetComposer);
    }
    this.hostMountedInDom = Boolean(this.host.isConnected);
    const rect =
      typeof targetComposer.getBoundingClientRect === 'function'
        ? targetComposer.getBoundingClientRect()
        : null;
    const width = this.syncHorizontalBounds(targetComposer);
    const vh =
      Number((typeof window !== 'undefined' ? window : globalThis.window)?.innerHeight) || 0;
    const centerSig = `${Math.round(width)}:${Math.round(rect?.top ?? 0)}:${Math.round(rect?.bottom ?? 0)}:${vh}`;
    const widthChanged = width > 0 && Math.abs(width - this.lastReconcileWidth) >= 1;
    if (moved || widthChanged || this.lastCenteringSig !== centerSig) {
      this.lastCenteringSig = centerSig;
      this.syncVerticalCentering(true);
    }
    const skipThemeCheck = Boolean(options?.skipThemeCheck) && !moved && !this.themeCheckDirty;
    if (!skipThemeCheck) {
      this.themeCheckDirty = false;
      const themeSig = this.computeThemeSignature();
      if (moved || themeSig !== this.lastThemeSig) {
        this.lastThemeSig = themeSig;
        this.syncTheme();
      }
    }
    if (width > 0 && (moved || widthChanged)) {
      this.handleContainerResize(width);
    }
  }

  buildHudHtml() {
    return buildHudShellHtml({
      locale: this.locale,
      t: (key, params) => this.t(key, params),
    });
  }

  resetDomCache() {
    this.domRefs = null;
    this.domRefsShadow = null;
  }

  ensureDomCache() {
    if (!this.shadow) {
      this.resetDomCache();
      return null;
    }
    if (this.domRefsShadow !== this.shadow || !this.domRefs) {
      this.domRefsShadow = this.shadow;
      this.domRefs = { bySelector: new Map(), capsules: null, popovers: null };
    }
    return this.domRefs;
  }

  getShadowEl(selector) {
    const cache = this.ensureDomCache();
    if (!cache) return null;
    if (cache.bySelector.has(selector)) return cache.bySelector.get(selector);
    const el = this.shadow.querySelector(selector);
    if (el) cache.bySelector.set(selector, el);
    return el;
  }

  getShadowCapsules() {
    const cache = this.ensureDomCache();
    if (!cache) return [];
    if (!cache.capsules && typeof this.shadow.querySelectorAll === 'function') {
      cache.capsules = [...this.shadow.querySelectorAll('.capsule')];
    }
    return cache.capsules || [];
  }

  getShadowPopovers() {
    const cache = this.ensureDomCache();
    if (!cache) return [];
    if (!cache.popovers && typeof this.shadow.querySelectorAll === 'function') {
      cache.popovers = [...this.shadow.querySelectorAll('.hud-popover')];
    }
    return cache.popovers || [];
  }

  renderSkeleton() {
    if (!this.shadow) return;
    const capsules = this.getShadowCapsules();
    for (const c of capsules) {
      if (c.classList) {
        c.classList.add('is-skeleton');
        c.classList.remove('has-compaction', 'has-model-tag');
      }
    }
    const compBadgeEl = this.getShadowEl('#hud-compaction-badge');
    if (compBadgeEl) {
      compBadgeEl.textContent = '';
      compBadgeEl.setAttribute('hidden', '');
      compBadgeEl.removeAttribute('aria-label');
      compBadgeEl.removeAttribute('data-compaction-tier');
      compBadgeEl.classList?.remove('is-compaction-low', 'is-compaction-warn', 'is-compaction-danger');
    }
    const modelTagEl = this.getShadowEl('#hud-ctx-model-tag');
    if (modelTagEl) {
      modelTagEl.setAttribute('hidden', '');
    }
    const modelFullEl = this.getShadowEl('#hud-ctx-model-full');
    if (modelFullEl) modelFullEl.textContent = '';
    const modelShortEl = this.getShadowEl('#hud-ctx-model-short');
    if (modelShortEl) modelShortEl.textContent = '';
    const stagesWrapEl = this.getShadowEl('#hud-ctx-stages-wrap');
    if (stagesWrapEl) stagesWrapEl.setAttribute('hidden', '');
    this.contextPopoverNeedsWideLayout = false;
    this.getShadowEl('#hud-popover-context')?.setAttribute?.('data-layout-width', 'compact');
    const stagesListEl = this.getShadowEl('#hud-ctx-stages-list');
    if (stagesListEl) {
      stagesListEl.textContent = '';
      stagesListEl.innerHTML = '';
    }
    this.getShadowEl('#row-ctx-model')?.removeAttribute?.('hidden');
    this.getShadowEl('#row-ctx-compactions')?.removeAttribute?.('hidden');
    const stepCacheResetEl = this.getShadowEl('#val-ctx-step-cache');
    if (stepCacheResetEl) stepCacheResetEl.textContent = '—';
    const compactionsResetEl = this.getShadowEl('#val-ctx-compactions');
    if (compactionsResetEl) compactionsResetEl.textContent = '—';
    const latestTpsEl = this.getShadowEl('#val-tps-latest');
    if (latestTpsEl) {
      latestTpsEl.textContent = '—';
      latestTpsEl.removeAttribute('hidden');
    }
    this.hideAllPopovers();
  }

  syncStreamingClass() {
    if (!this.shadow) return;
    const sessionCapsule = this.getShadowEl('.capsule-session');
    const sessionPopover = this.getShadowEl('#hud-popover-session');
    const phase =
      this.activityPhase === 'generating' || this.activityPhase === 'executing'
        ? this.activityPhase
        : 'idle';
    const applyPhaseClasses = (targetElement) => {
      if (!targetElement || !targetElement.classList) return;
      if (phase !== 'idle') {
        targetElement.classList.add('is-streaming');
      } else {
        targetElement.classList.remove('is-streaming');
      }
      if (phase === 'generating') {
        targetElement.classList.add('is-generating');
      } else {
        targetElement.classList.remove('is-generating');
      }
      if (phase === 'executing') {
        targetElement.classList.add('is-executing');
      } else {
        targetElement.classList.remove('is-executing');
      }
    };
    if (sessionCapsule && sessionCapsule.classList) {
      applyPhaseClasses(sessionCapsule);
    }
    applyPhaseClasses(sessionPopover);

    const subagentRow = this.getShadowEl('#row-subagent-status');
    const lblSubEl = this.getShadowEl('#lbl-subagent-status');
    const valSubEl = this.getShadowEl('#val-subagent-status');
    const activeSubagents = Math.max(1, this.runningSubagentCount || 1);
    const activeSubagentsBar = formatBarCompactCount(activeSubagents);
    const activeSubagentsPop = formatDetailCompactNumber(activeSubagents);
    const subStepsCount = Math.max(0, Number(this.lastMetrics?.session?.subagentSteps) || 0);
    const subStepsPop = formatDetailCompactNumber(subStepsCount);
    const rawSubSuffix =
      subStepsCount > 0 ? this.t('subStepsSuffix', { steps: subStepsPop }) : '';
    const subStepSuffix =
      this.locale === 'en' ? rawSubSuffix.replace(/\b1 steps\b/g, '1 step') : rawSubSuffix;

    this.syncSubagentTagElement(this.isSubagentRunning, activeSubagentsBar, activeSubagents);
    if (this.isSubagentRunning) {
      if (subagentRow) {
        subagentRow.removeAttribute('hidden');
      }
      if (lblSubEl) {
        lblSubEl.textContent = this.t('lblSubagentStatus');
      }
      if (valSubEl) {
        valSubEl.textContent = this.t('subRunning', { count: activeSubagentsPop, suffix: subStepSuffix });
      }
    } else {
      const totalSubagents = Math.max(0, Number(this.lastMetrics?.session?.subagentCount) || 0);
      if (totalSubagents > 0) {
        if (subagentRow) subagentRow.removeAttribute('hidden');
        if (lblSubEl) lblSubEl.textContent = this.t('lblSubagentStatus');
        if (valSubEl) {
          const totalSubPop = formatDetailCompactNumber(totalSubagents);
          valSubEl.textContent = this.t('subScheduled', { count: totalSubPop, suffix: subStepSuffix });
        }
      } else if (subagentRow) {
        subagentRow.setAttribute('hidden', '');
      }
    }
  }

  syncSubagentTagElement(isRunning, activeSubagentsBar = '1', activeSubagents = 1) {
    syncSubagentTagDom({
      getShadowEl: (sel) => this.getShadowEl(sel),
      isRunning,
      activeSubagentsBar,
      activeSubagents,
    });
  }

  buildSessionReadoutForAria(subagentRunning = false, activeSubagents = 1) {
    return buildSessionReadoutAria({
      getShadowEl: (sel) => this.getShadowEl(sel),
      t: (key, params) => this.t(key, params),
      subagentRunning,
      activeSubagents,
    });
  }

  formatCompactTurnDuration(sec, locale = this.locale) {
    const resolved = locale === true ? 'en' : locale === false ? 'zh-Hans' : (locale || this.locale);
    return formatTurnDurationCompact(sec, resolved);
  }

  formatBareCompactDuration(sec) {
    return formatBareCompactDuration(sec);
  }

  stopTurnClock() {
    unregisterSharedTurnClock(this);
    this.turnClockAnchor = null;
    this.modelClockAnchor = null;
    this.toolClockAnchor = null;
  }

  getLiveClockSeconds(anchor, nowMs = monotonicNowMs()) {
    return getLiveClockSeconds(anchor, nowMs);
  }

  syncSubClock(anchorKey, backendTotal, completedBase, rate, isWorkingNow, nowMs, resumeFloor = 0) {
    syncSubClockAnchor(this, anchorKey, backendTotal, completedBase, rate, isWorkingNow, nowMs, resumeFloor);
  }

  updateSubClockDom(anchor, selector, locale, nowMs) {
    return updateSubClockDomElement(this, anchor, selector, locale, nowMs);
  }

  capPostIdleBackendTurnSec(rawBackendSec, metrics, nowMs = monotonicNowMs()) {
    return capPostIdleBackendTurnSec(this, rawBackendSec, metrics, nowMs);
  }

  syncTurnClock(metrics, isWorkingNow) {
    syncTurnClockState(this, metrics, isWorkingNow);
  }

  setTurnDurationText(label, showDot) {
    if (!this.shadow) return;
    const turnDurEl = this.getShadowEl('#hud-txt-session .hud-turn-dur');
    if (!turnDurEl) return;
    const resolvedShowDot =
      showDot !== undefined
        ? showDot
        : Boolean(this.getShadowEl('#hud-txt-session .hud-turns')?.textContent);
    const dotEl = this.getShadowEl('#hud-txt-session .hud-turn-dot');
    const textEl = this.getShadowEl('#hud-txt-session .hud-turn-text');
    if (dotEl && textEl) {
      const nextDot = resolvedShowDot ? '· ' : '';
      if (dotEl.textContent !== nextDot) {
        dotEl.textContent = nextDot;
      }
      if (textEl.textContent !== label) {
        textEl.textContent = label;
      }
      return;
    }
    const nextTurnText = resolvedShowDot ? `· ${label}` : label;
    if (turnDurEl.textContent !== nextTurnText) {
      turnDurEl.textContent = nextTurnText;
    }
  }

  tickTurnClock() {
    tickTurnClockStep(this);
  }

  applyMetricsToDom(metrics) {
    if (!this.shadow || !metrics) return;
    const locale = this.locale || normalizeHudLocale(this.languageMode);
    const isZh = locale === 'zh-Hans';
    const q = (sel) => this.getShadowEl(sel);
    const setElText = (el, val) => {
      if (el && el.textContent !== val) el.textContent = val;
    };
    const setTxt = (sel, val) => {
      setElText(q(sel), val);
    };

    const capsules = this.getShadowCapsules();
    for (const c of capsules) {
      if (c.classList) c.classList.remove('is-skeleton');
    }
    this.syncStreamingClass();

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
        this.isSubagentRunning ||
        (Number(s.runningSubagentCount) || 0) > 0 ||
        this.runningSubagentCount > 0
    );
    const activeSubagents = Math.max(
      Number(metrics.runningSubagentCount) || 0,
      Number(s.runningSubagentCount) || 0,
      this.runningSubagentCount,
      subagentRunning ? 1 : 0
    );
    const totalSubagents = Math.max(Number(s.subagentCount) || 0, activeSubagents);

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
    const isWorkingNow = Boolean(this.hasActiveWork || this.isStreaming || this.isSubagentRunning);
    const awaitingNewTurnFlush = isWorkingNow && this.isAwaitingPostIdleNewTurnFlush(metrics);
    const isFrozenRemoteStale = isRemoteStale && (!this.isStreaming || !metrics.isStreaming);
    const clockActive =
      isWorkingNow &&
      !unavailable &&
      !isFrozenRemoteStale &&
      (metrics.availability !== 'cached' || Boolean(this.turnClockAnchor));
    this.syncTurnClock(metrics, clockActive);
    const clockNowMs = monotonicNowMs();
    const {
      rawBackendTurnSec,
      sameTurnFloor,
      liveElapsedSec,
      liveModelSec,
      liveToolSec,
    } = resolveLiveClockMetrics(this, metrics, {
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
      ? this.t('tpsMeasuring')
      : s.outputTpsFormatted === '—' || !isRawNumber(s.outputTps)
      ? '—'
      : `${compactBarNumber(Math.round(s.outputTps))} tok/s`;
    const popTpsText = isPendingTps
      ? this.t('tpsMeasuring')
      : formatRateMetric(s.outputTps, s.outputTpsFormatted, ' tok/s');

    const isSubagentSession = Boolean(this.paneKind === 'subagent' || s.isSubagentTrajectory === true);
    if (turnsEl) {
      turnsEl.textContent =
        isSubagentSession && rawTurns === 0 && rawSteps > 0
          ? ''
          : this.t('turnsUnit', { count: turnsBarCount });
    }
    if (turnDurEl) {
      let compactDur;
      if (liveElapsedSec !== null && (isWorkingNow || sameTurnFloor > (rawBackendTurnSec ?? 0))) {
        compactDur = this.formatCompactTurnDuration(liveElapsedSec, locale);
      } else {
        compactDur = isZh
          ? (s.currentTurnDurationCompactZh || (liveElapsedSec !== null ? this.formatCompactTurnDuration(liveElapsedSec, locale) : this.t('turnCompactDefault')))
          : (s.currentTurnDurationCompactEn || (liveElapsedSec !== null ? this.formatCompactTurnDuration(liveElapsedSec, locale) : this.t('turnCompactDefault')));
      }
      this.setTurnDurationText(compactDur, Boolean(turnsEl?.textContent));
    }
    setElText(speedEl, ` · ${barSpeedText}`);
    void subagentTagEl;
    this.syncSubagentTagElement(subagentRunning, activeSubagentsBar, activeSubagents);

    // 2. 更新分段 2 (Token 用量)
    const tokTotalEl = q('#hud-txt-tokens .hud-tok-total');
    const cachePrefixEl = q('#hud-txt-tokens .hud-cache-prefix');
    const cacheLabelEl = q('#hud-txt-tokens .hud-cache-label');
    const cacheValEl = q('#hud-txt-tokens .hud-cache-val');
    setElText(
      tokTotalEl,
      formatBarTokenCount(t.totalTokens, t.totalTokensCompact)
    );
    if (cachePrefixEl) cachePrefixEl.textContent = this.t('cachePrefix');
    if (cacheLabelEl) cacheLabelEl.textContent = this.t('cacheLabel');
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
    const sessionCompCount = !hasTelemetry ? 0 : Math.max(0, Math.floor(Number(s.compactionCount) || 0));
    const hasPerModelCompaction =
      isRawNumber(c.activeModelCompactionCount) ||
      stages.some((st) => st && isRawNumber(st.compactionCount));
    const effectiveModelCompCount = !hasTelemetry
      ? 0
      : showMultiModel && hasPerModelCompaction
      ? Math.max(
          0,
          Math.floor(
            Number(c.activeModelCompactionCount ?? activeStageObj?.compactionCount) || 0
          )
        )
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
            ? this.t('compactionAriaOnce')
            : this.t('compactionAria', { count: compBarText })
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

    const isDark = Boolean(this.isDarkTheme || this.host?.getAttribute?.('data-theme') === 'dark');
    const strokeColor = computeContextProgressColor(ratioClamped, isDark);

    if (meterFillEl) {
      const fillWidth = Number((54 * ratioClamped).toFixed(2));
      meterFillEl.setAttribute('width', String(fillWidth));
      meterFillEl.setAttribute('fill', strokeColor);
    }

    // 4. 更新 Popover 1 (会话统计 - 采用紧凑数字表示法)
    setTxt('#pop-session-title', this.t('popSessionTitle'));
    const rawPopSessionBadge =
      isSubagentSession && rawTurns === 0 && rawSteps > 0
        ? this.t('popSessionBadge', { turns: 0, steps: stepsPopCount }).replace(/^0\s*(?:轮|turns)\s*/i, '')
        : this.t('popSessionBadge', { turns: turnsPopCount, steps: stepsPopCount });
    setTxt(
      '#pop-session-badge',
      isZh
        ? rawPopSessionBadge
        : rawPopSessionBadge.replace(/\b1 turns\b/g, '1 turn').replace(/\b1 steps\b/g, '1 step')
    );
    setTxt('#lbl-model-dur', this.t('lblModelDur'));
    setTxt(
      '#val-model-dur',
      formatDuration(liveModelSec, s.modelDurationFormatted, locale)
    );
    setTxt('#lbl-tool-dur', this.t('lblToolDur'));
    setTxt(
      '#val-tool-dur',
      formatDuration(liveToolSec, s.toolDurationFormatted, locale)
    );
    setTxt('#lbl-ttft', this.t('lblTtft'));
    setTxt(
      '#val-ttft',
      formatRateMetric(s.averageTtftSeconds, s.averageTtftFormatted, this.t('secSuffix'))
    );
    setTxt('#lbl-tps', this.t('lblTps'));
    setTxt('#val-tps', popTpsText);
    setTxt('#lbl-turn-dur', this.t('lblTurnDur'));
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
    setTxt('#lbl-ttft-latest', this.t('lblTtftLatest'));
    const latestStepTtftRawFormatted = isZh ? s.latestStepTtftFormatted : s.latestStepTtftFormattedEn;
    const hasLatestStepTtft =
      hasTelemetry &&
      isRawNumber(s.latestStepTtftSeconds) &&
      Boolean(latestStepTtftRawFormatted) &&
      latestStepTtftRawFormatted !== '—';
    const latestStepTtftText = hasLatestStepTtft
      ? formatRateMetric(s.latestStepTtftSeconds, latestStepTtftRawFormatted, this.t('secSuffix'))
      : '—';
    setTxt('#val-ttft-latest', latestStepTtftText);
    setTxt('#lbl-tps-latest', this.t('lblTpsLatest'));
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
    const modelTurnSec = durationText(liveTurnModel, locale);
    const toolTurnSec = durationText(liveTurnTool, locale);
    q('#val-turn-dur')?.setAttribute(
      'aria-description',
      this.t('turnBreakdownDesc', { model: modelTurnSec, tool: toolTurnSec })
    );
    const statusNoteEl = q('#hud-session-status-note');
    if (statusNoteEl) {
      if (isRemoteUnbridged) {
        statusNoteEl.textContent = this.t('remoteUnbridgedNote');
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
        const obs = ts
          ? new Date(ts).toLocaleTimeString(obsLocale, {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
              hour12: false,
            })
          : '';
        const baseNote = isRemoteStale
          ? this.t('remoteStaleNote')
          : metrics.availability === 'cached'
          ? this.t('noteCached')
          : this.t('notePartial');
        const timePart = obs ? this.t('noteTimeParen', { time: obs }) : '';
        statusNoteEl.textContent = `${baseNote}${timePart}`;
        statusNoteEl.removeAttribute('hidden');
      } else {
        statusNoteEl.textContent = '';
        statusNoteEl.setAttribute('hidden', '');
      }
    }
    q('#val-ttft')?.setAttribute('aria-description', this.t('descTtft'));
    q('#val-tps')?.setAttribute('aria-description', this.t('descTps'));
    q('#val-ttft-latest')?.setAttribute('aria-description', this.t('descTtftLatest'));
    q('#val-tps-latest')?.setAttribute('aria-description', this.t('descTpsLatest'));

    const subagentRow = q('#row-subagent-status');
    setTxt('#lbl-subagent-status', this.t('lblSubagentStatus'));
    const subStepsCount = Math.max(0, Number(s.subagentSteps) || 0);
    const subStepsPop = formatDetailCompactNumber(subStepsCount);
    const activeSubagentsPop = formatDetailCompactNumber(activeSubagents);
    const totalSubagentsPop = formatDetailCompactNumber(totalSubagents);
    const rawSubSuffix =
      subStepsCount > 0 ? this.t('subStepsSuffix', { steps: subStepsPop }) : '';
    const subStepSuffix =
      this.locale === 'en' ? rawSubSuffix.replace(/\b1 steps\b/g, '1 step') : rawSubSuffix;
    if (subagentRow) {
      if (subagentRunning || totalSubagents > 0) {
        subagentRow.removeAttribute('hidden');
        if (subagentRunning) {
          setTxt(
            '#val-subagent-status',
            this.t('subRunning', { count: activeSubagentsPop, suffix: subStepSuffix })
          );
        } else {
          setTxt(
            '#val-subagent-status',
            this.t('subScheduled', { count: totalSubagentsPop, suffix: subStepSuffix })
          );
        }
      } else {
        subagentRow.setAttribute('hidden', '');
        setTxt('#val-subagent-status', '—');
      }
    }

    // 5. 更新 Popover 2 (Token 用量)
    setTxt('#pop-tokens-title', this.t('popTokensTitle'));
    setTxt('#pop-tokens-badge', formatTokenCount(t.totalTokens, t.totalTokensFormatted));
    setTxt('#lbl-cache-hit', this.t('lblCacheHit'));
    setTxt('#val-cache-hit', formatPopoverPercent(t.cacheHitRate, t.cacheHitRateFormatted));
    setTxt('#lbl-uncached-in', this.t('lblUncachedIn'));
    setTxt('#val-uncached-in', formatTokenCount(t.uncachedInputTokens, t.uncachedInputFormatted));
    setTxt('#lbl-cached-read', this.t('lblCachedRead'));
    setTxt('#val-cached-read', formatTokenCount(t.cachedReadTokens, t.cachedReadFormatted));
    const cacheWriteRow = q('#row-cache-write');
    setTxt('#lbl-cache-write', this.t('lblCacheWrite'));
    if (cacheWriteRow) {
      if (Number(t.cacheWriteTokens) > 0) {
        cacheWriteRow.removeAttribute('hidden');
        setTxt(
          '#val-cache-write',
          formatTokenCount(t.cacheWriteTokens, t.cacheWriteFormatted)
        );
      } else {
        cacheWriteRow.setAttribute('hidden', '');
        setTxt('#val-cache-write', '0 tok');
      }
    }
    setTxt('#lbl-output-tok', this.t('lblOutputTok'));
    setTxt('#val-output-tok', formatTokenCount(t.outputTokens, t.outputFormatted));

    const reasoningRow = q('#row-reasoning-tok');
    setTxt('#lbl-reasoning-tok', this.t('lblReasoningTok'));
    if (reasoningRow) {
      if (Number(t.reasoningTokens) > 0) {
        reasoningRow.removeAttribute('hidden');
        setTxt(
          '#val-reasoning-tok',
          `${formatDetailCompactNumber(t.reasoningTokens)} / ${formatDetailCompactNumber(t.candidateTokens || 0)} tok`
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
    setTxt('#lbl-est-cost', this.t('lblEstCost'));
    setTxt('#val-est-cost', estCostText);
    setTxt('#lbl-cache-saved', this.t('lblCacheSaved'));
    setTxt('#val-cache-saved', formatUsdDisplay(t.cacheSavedUsd, t.cacheSavedFormatted));
    q('#val-est-cost')?.setAttribute('aria-description', this.t('descEstCost'));
    q('#val-cache-saved')?.setAttribute('aria-description', this.t('descCacheSaved'));

    // 6. 更新 Popover 3 (当前上下文实况 - 100% 真实底层数据)
    const activeRole = activeStageObj?.role;
    const hasActiveRole = activeRole === 'planner' || activeRole === 'executor';
    let popCtxPrefixText = this.t('popCtxPrefix');
    if (hasTelemetry && (showMultiModel || hasActiveRole) && validShortLabel) {
      popCtxPrefixText = this.t('popCtxPrefixWithModel', { model: validShortLabel });
    }
    setTxt('#pop-ctx-prefix', popCtxPrefixText);
    const popRoleEl = q('#pop-ctx-role');
    if (popRoleEl) {
      if (hasTelemetry && validShortLabel && (activeRole === 'planner' || activeRole === 'executor')) {
        popRoleEl.textContent =
          activeRole === 'planner' ? this.t('stageRolePlannerBadge') : this.t('stageRoleExecutorBadge');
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
    const wSys = hasContextUsage ? Math.max(0, Number(b.cachedContextRatio ?? b.systemRatio) || 0) : 0;
    const wTool = hasContextUsage ? Math.max(0, Number(b.uncachedContextRatio ?? b.toolRatio) || 0) : 0;
    if (segSysEl) segSysEl.style.width = `${wSys.toFixed(3)}%`;
    if (segToolEl) segToolEl.style.width = `${wTool.toFixed(3)}%`;
    if (segMsgEl) segMsgEl.style.width = '0%';

    setTxt('#lbl-seg-sys', this.t('lblSegSys'));
    setTxt('#val-seg-sys', hasContextUsage ? formatTokenCount(b.cachedContextTokens ?? b.systemTokens, b.cachedContextFormatted || b.systemTokensCompact) : '—');
    setTxt('#lbl-seg-tool', this.t('lblSegTool'));
    setTxt('#val-seg-tool', hasContextUsage ? formatTokenCount(b.uncachedContextTokens ?? b.toolTokens, b.uncachedContextFormatted || b.toolTokensCompact) : '—');
    setTxt('#lbl-seg-msg', this.t('lblSegMsg'));
    setTxt('#val-seg-msg', hasContextUsage ? formatTokenCount(b.latestOutputTokens ?? b.messageTokens, b.latestOutputFormatted || b.messageTokensCompact) : '—');
    setTxt('#lbl-ctx-step-cache', this.t('lblCtxStepCache'));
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
      setTxt('#lbl-ctx-peak', showMultiModel ? this.t('lblCtxModelPeak') : this.t('lblCtxPeak'));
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
          showMultiModel && effectivePeakCompCount > 0 ? this.t('ctxPeakCompSuffix', { count: compPopText }) : '';
        setTxt('#val-ctx-peak', `${peakVal}${compSuffix}`);
      }
    }
    const compactionsRow = q('#row-ctx-compactions');
    if (compactionsRow) {
      setTxt('#lbl-ctx-compactions', this.t('lblCtxCompactions'));
      if (showMultiModel) {
        compactionsRow.setAttribute('hidden', '');
      } else {
        compactionsRow.removeAttribute('hidden');
        setTxt(
          '#val-ctx-compactions',
          hasTelemetry ? this.t('ctxCompactionsCount', { count: compPopText }) : '—'
        );
      }
    }
    const modelRow = q('#row-ctx-model');
    if (modelRow) {
      setTxt('#lbl-ctx-model', this.t('lblCtxModel'));
      setTxt('#val-ctx-model', c.modelDisplayName || c.modelId || '—');
      if (showMultiModel) modelRow.setAttribute('hidden', '');
      else modelRow.removeAttribute('hidden');
    }
    const stagesWrapEl = q('#hud-ctx-stages-wrap');
    const stagesListEl = q('#hud-ctx-stages-list');
    if (stagesWrapEl) {
      if (showMultiModel) {
        const stagesSectionTitle = visibleStages.every((st) => st.hasUsageData !== true)
          ? this.t('lblStageSectionPending')
          : this.t('lblStageSectionMulti');
        setTxt('#lbl-ctx-stages', stagesSectionTitle);
        this.renderModelStagesList(stagesListEl, visibleStages, isDark);
        stagesWrapEl.removeAttribute('hidden');
      } else {
        stagesWrapEl.setAttribute('hidden', '');
        this.renderModelStagesList(stagesListEl, [], isDark);
      }
    }

    const nextContextWide = Boolean(
      hasTelemetry && (showMultiModel || (hasActiveRole && Boolean(validShortLabel)))
    );
    const contextWidthChanged = this.contextPopoverNeedsWideLayout !== nextContextWide;
    this.contextPopoverNeedsWideLayout = nextContextWide;
    const popContextForWidth = q('#hud-popover-context');
    if (popContextForWidth) {
      popContextForWidth.setAttribute('data-layout-width', nextContextWide ? 'wide' : 'compact');
    }
    const shouldForcePopoverReposition = contextWidthChanged && this.activePopoverId === 'context';

    // 7. 同步多语言无障碍标签 (aria-label) 与可核查精确整数摘要 (data-exact-summary)
    const toolbarEl = q('.hud-container');
    if (toolbarEl) {
      toolbarEl.setAttribute('aria-label', this.t('toolbarLabel'));
      if (metrics.availability) {
        toolbarEl.setAttribute('data-availability', String(metrics.availability));
      }
    }
    const phase =
      this.activityPhase === 'generating' || this.activityPhase === 'executing'
        ? this.activityPhase
        : 'idle';
    const phaseText = phase === 'generating'
      ? this.t('phaseGenerating')
      : phase === 'executing'
      ? this.t('phaseExecuting')
      : this.t('phaseIdle');

    const capSession = q('.capsule-session');
    const capTokens = q('.capsule-tokens');
    const capContext = q('.capsule-context');
    const sessionReadout = this.buildSessionReadoutForAria(subagentRunning, activeSubagents);
    const tokensReadout = (q('#hud-txt-tokens')?.textContent || '').replace(/\s+/g, ' ').trim();
    const contextReadout = pctText;
    if (capSession) {
      capSession.setAttribute(
        'aria-label',
        this.t('ariaSessionSummary', { phase: phaseText, readout: sessionReadout })
      );
    }
    if (capTokens) {
      capTokens.setAttribute(
        'aria-label',
        this.t('ariaTokensSummary', { readout: tokensReadout })
      );
    }
    if (capContext) {
      const modelNote = showMultiModel
        ? this.t('ariaContextModelNote', { model: validShortLabel })
        : '';
      let compNote = '';
      if (compCount >= 1) {
        compNote =
          compCount === 1
            ? this.t('ariaContextCompNoteOnce')
            : this.t('ariaContextCompNote', { count: formatBarCompactCount(compCount) });
      }
      capContext.setAttribute(
        'aria-label',
        this.t('ariaContextSummary', { readout: contextReadout, note: `${modelNote}${compNote}` })
      );
    }

    const popSession = q('#hud-popover-session');
    const popTokens = q('#hud-popover-tokens');
    const popContext = q('#hud-popover-context');
    if (popSession) {
      popSession.setAttribute('aria-label', this.t('popoverSessionAria'));
      popSession.setAttribute(
        'data-exact-summary',
        `turns=${rawTurns}; steps=${rawSteps}; modelSec=${Number(liveModelSec || 0).toFixed(2)}; toolSec=${Number(liveToolSec || 0).toFixed(2)}; ttftSec=${Number(s.averageTtftSeconds || 0).toFixed(2)}; tps=${Number(s.outputTps || 0).toFixed(2)}; compactions=${sessionCompCount}`
      );
    }
    if (popTokens) {
      popTokens.setAttribute('aria-label', this.t('popoverTokensAria'));
      popTokens.setAttribute(
        'data-exact-summary',
        `total=${Math.floor(Number(t.totalTokens) || 0)}; uncachedInput=${Math.floor(Number(t.uncachedInputTokens) || 0)}; cachedRead=${Math.floor(Number(t.cachedReadTokens) || 0)}; cacheWrite=${Math.floor(Number(t.cacheWriteTokens) || 0)}; output=${Math.floor(Number(t.outputTokens) || 0)}; reasoning=${Math.floor(Number(t.reasoningTokens) || 0)}; reply=${Math.floor(Number(t.candidateTokens) || 0)}`
      );
    }
    if (popContext) {
      popContext.setAttribute('aria-label', this.t('popoverContextAria'));
      popContext.setAttribute(
        'data-exact-summary',
        `used=${Math.floor(Number(c.usedTokens) || 0)}; capacity=${Math.floor(Number(c.capacityTokens) || 0)}; peak=${Math.floor(Number(c.peakContextTokens ?? c.usedTokens) || 0)}; compactions=${sessionCompCount}; modelCompactions=${effectivePeakCompCount}; model=${c.modelDisplayName || c.modelId || ''}`
      );
    }

    if (unavailable || isRemoteUnbridged) {
      renderUnavailableOrRemoteFallback({
        inst: this,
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
    if (this.activePopoverId) this.repositionActivePopover(shouldForcePopoverReposition);
  }

  renderModelStagesList(listEl, stages, isDark) {
    renderModelStagesListInto({
      listEl,
      host: this.host,
      stages,
      isDark,
      locale: this.locale,
      t: (key, params) => this.t(key, params),
    });
  }

  bindEvents(targetComposer) {
    this.abortController = new AbortController();
    const { signal } = this.abortController;
    const win = typeof window !== 'undefined' ? window : globalThis.window;

    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('resize', () => this.handleWindowResize(), { signal });
      win.addEventListener(
        'scroll',
        (e) => {
          if (!this.activePopoverId) return;
          const path = typeof e?.composedPath === 'function' ? e.composedPath() : [];
          if (this.host && path.includes(this.host)) return;
          if (this.scrollRepositionRaf) return;
          if (typeof win.requestAnimationFrame === 'function') {
            this.scrollRepositionRaf = win.requestAnimationFrame(() => {
              this.scrollRepositionRaf = 0;
              if (this.activePopoverId) this.repositionActivePopover(false);
            });
          } else {
            this.repositionActivePopover(false);
          }
        },
        { signal, passive: true, capture: true }
      );
      win.addEventListener('pointerdown', (e) => this.handleGlobalPointerDown(e), {
        signal,
        passive: true,
        capture: true,
      });
      win.addEventListener('keydown', (e) => this.handleGlobalKeyDown(e), { signal });
      win.addEventListener(
        'blur',
        () => {
          if (!this.pinnedPopoverId && this.activePopoverId) {
            this.hideAllPopovers();
          }
        },
        { signal }
      );
      const mql = win.matchMedia?.('(prefers-color-scheme: dark)');
      mql?.addEventListener?.('change', () => this.syncTheme(), { signal });
    }
    const doc = typeof document !== 'undefined' ? document : null;
    doc?.addEventListener?.(
      'visibilitychange',
      () => {
        if (doc.visibilityState === 'visible') {
          try {
            this.onVisibilityResume?.();
          } catch {}
          this.syncTheme();
          if (this.turnClockAnchor && (this.hasActiveWork || this.isStreaming || this.isSubagentRunning)) {
            this.tickTurnClock();
          }
        }
      },
      { signal }
    );

    if (this.shadow && typeof this.shadow.querySelectorAll === 'function') {
      const capsules = this.shadow.querySelectorAll('.capsule');
      capsules.forEach((capsule) => {
        if (typeof capsule.addEventListener !== 'function') return;
        capsule.addEventListener(
          'mousedown',
          (e) => {
            e.preventDefault();
          },
          { signal }
        );
        capsule.addEventListener('mouseenter', () => this.handleCapsuleHover(capsule), { signal });
        capsule.addEventListener('mouseleave', () => this.handleCapsuleLeave(), { signal });
        capsule.addEventListener('click', (e) => this.handleCapsuleClick(capsule, e), { signal });
        capsule.addEventListener('keydown', (e) => this.handleCapsuleKeydown(capsule, e), {
          signal,
        });
      });

      const popovers = this.shadow.querySelectorAll('.hud-popover');
      popovers.forEach((popover) => {
        if (typeof popover.addEventListener !== 'function') return;
        popover.addEventListener(
          'mouseenter',
          () => {
            if (this.hoverLeaveTimer) {
              clearTimeout(this.hoverLeaveTimer);
              this.hoverLeaveTimer = null;
            }
          },
          { signal }
        );
        popover.addEventListener(
          'mouseleave',
          () => {
            if (!this.pinnedPopoverId) {
              this.handleCapsuleLeave();
            }
          },
          { signal }
        );
        const inner = popover.querySelector?.('.hud-popover-inner');
        inner?.addEventListener?.(
          'scroll',
          () => {
            this.syncPopoverScrollCue(popover, inner);
          },
          { signal, passive: true }
        );
      });
    }

    this.rebindResizeObserver(targetComposer);
  }

  rebindResizeObserver(targetComposer) {
    if (this.resizeObserver) {
      try {
        this.resizeObserver.disconnect();
      } catch {}
      this.resizeObserver = null;
    }
    if (typeof ResizeObserver === 'function' && targetComposer) {
      this.resizeObserver = new ResizeObserver((entries) => {
        const activeComposer = this.targetComposer || targetComposer;
        const boundedWidth = this.syncHorizontalBounds(activeComposer);
        if (boundedWidth > 0) {
          this.handleContainerResize(boundedWidth);
        } else {
          for (const entry of entries) {
            const width = entry.contentRect?.width ?? activeComposer.clientWidth ?? 0;
            if (width > 0) this.handleContainerResize(width);
          }
        }
        this.syncVerticalCentering(true);
      });
      try {
        this.resizeObserver.observe(targetComposer);
        const convPane = targetComposer.closest?.(ANTIGRAVITY_DOM_SELECTORS.layout.paneResizeBoundary);
        if (convPane && convPane !== targetComposer) {
          this.resizeObserver.observe(convPane);
        }
        const splitRoot = targetComposer.closest?.(ANTIGRAVITY_DOM_SELECTORS.layout.splitRoot);
        if (splitRoot && splitRoot !== targetComposer && splitRoot !== convPane) {
          this.resizeObserver.observe(splitRoot);
        }
      } catch {}
    }
  }

  handleContainerResize(width) {
    if (!this.shadow) return;
    const container = this.getShadowEl('.hud-container');
    if (!container || !container.classList) return;

    let nextTier = 'full';
    if (width > 0 && width <= 260) {
      nextTier = 'micro';
      container.classList.add('is-ultra-compact', 'is-micro-compact');
      container.classList.remove('is-compact', 'is-mid-compact');
    } else if (width > 260 && width < 360) {
      nextTier = 'ultra';
      container.classList.add('is-ultra-compact');
      container.classList.remove('is-compact', 'is-mid-compact', 'is-micro-compact');
    } else if (width >= 360 && width <= 440) {
      nextTier = 'compact';
      container.classList.add('is-compact');
      container.classList.remove('is-ultra-compact', 'is-mid-compact', 'is-micro-compact');
    } else if (width > 440 && width <= 510) {
      nextTier = 'mid';
      container.classList.add('is-mid-compact');
      container.classList.remove('is-compact', 'is-ultra-compact', 'is-micro-compact');
    } else {
      container.classList.remove('is-compact', 'is-ultra-compact', 'is-mid-compact', 'is-micro-compact');
    }

    this.lastContainerWidthTier = nextTier;
    if (width > 0) this.lastReconcileWidth = width;

    if (this.activePopoverId) {
      this.repositionActivePopover(true);
    }
  }

  handleWindowResize() {
    if (this.targetComposer) {
      const width = this.syncHorizontalBounds(this.targetComposer);
      this.syncVerticalCentering(true);
      if (width > 0) {
        this.handleContainerResize(width);
      }
    } else {
      this.syncVerticalCentering();
    }
    if (this.activePopoverId) {
      this.repositionActivePopover(true);
    }
  }

  handleCapsuleHover(capsule) {
    const id = capsule.getAttribute('data-capsule-id');
    if (!id) return;
    if (this.hoverLeaveTimer) {
      clearTimeout(this.hoverLeaveTimer);
      this.hoverLeaveTimer = null;
    }
    if (this.pinnedPopoverId && this.pinnedPopoverId !== id) {
      return;
    }
    if (this.activePopoverId === id) return;
    if (this.hoverEnterTimer) clearTimeout(this.hoverEnterTimer);
    this.hoverEnterTimer = setTimeout(() => {
      this.hoverEnterTimer = null;
      this.showPopover(id);
    }, 90);
  }

  handleCapsuleLeave() {
    if (this.hoverEnterTimer) {
      clearTimeout(this.hoverEnterTimer);
      this.hoverEnterTimer = null;
    }
    if (this.pinnedPopoverId) return;
    if (this.hoverLeaveTimer) clearTimeout(this.hoverLeaveTimer);
    this.hoverLeaveTimer = setTimeout(() => {
      this.hoverLeaveTimer = null;
      if (!this.pinnedPopoverId) {
        this.hideAllPopovers();
      }
    }, 150);
  }

  handleCapsuleClick(capsule, event) {
    event?.stopPropagation?.();
    const id = capsule.getAttribute('data-capsule-id');
    if (!id) return;
    if (this.hoverEnterTimer) {
      clearTimeout(this.hoverEnterTimer);
      this.hoverEnterTimer = null;
    }
    if (this.pinnedPopoverId === id) {
      this.pinnedPopoverId = null;
      this.hideAllPopovers();
    } else {
      this.pinnedPopoverId = id;
      this.showPopover(id);
    }
  }

  handleCapsuleKeydown(capsule, event) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.handleCapsuleClick(capsule, event);
    } else if (event.key === 'Escape') {
      this.pinnedPopoverId = null;
      this.hideAllPopovers();
    }
  }

  handleGlobalPointerDown(event) {
    if (!this.activePopoverId && !this.pinnedPopoverId) return;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    if (this.host && path.includes(this.host)) return;
    this.pinnedPopoverId = null;
    this.hideAllPopovers();
  }

  handleGlobalKeyDown(event) {
    if (event.key === 'Escape' && (this.activePopoverId || this.pinnedPopoverId)) {
      this.pinnedPopoverId = null;
      this.hideAllPopovers();
    }
  }

  showPopover(id) {
    if (!this.shadow) return;
    if (this.onPopoverOpen) {
      try {
        this.onPopoverOpen(this.paneSlotId);
      } catch {}
    }
    this.activePopoverId = id;
    const capsules = this.getShadowCapsules();
    capsules.forEach((cap) => {
      const match = cap.getAttribute('data-capsule-id') === id;
      cap.setAttribute('aria-expanded', match ? 'true' : 'false');
      if (cap.classList) {
        if (match) cap.classList.add('is-active');
        else cap.classList.remove('is-active');
      }
    });

    const popovers = this.getShadowPopovers();
    popovers.forEach((pop) => {
      const match = pop.getAttribute('data-popover-id') === id;
      if (match) {
        pop.removeAttribute('hidden');
        try {
          if (typeof pop.showPopover === 'function') {
            pop.showPopover();
          }
        } catch {}
      } else {
        try {
          if (typeof pop.hidePopover === 'function') {
            pop.hidePopover();
          }
        } catch {}
        if (pop.classList) pop.classList.remove('is-visible');
        pop.setAttribute('hidden', '');
      }
    });

    // 先在未激活过渡态完成定位与祖先包含块校准，触发一次布局后再附加 is-visible 以保留 130ms 入场过渡动画
    this.repositionActivePopover(true);
    const activePop = this.getShadowEl(`#hud-popover-${id}`);
    if (activePop && activePop.classList) {
      void activePop.offsetWidth;
      activePop.classList.add('is-visible');
    }
  }

  resolvePopoverWidth(id) {
    if (id === 'context') {
      return this.contextPopoverNeedsWideLayout ? POPOVER_WIDTHS.contextWide : POPOVER_WIDTHS.context;
    }
    return POPOVER_WIDTHS[id] || 296;
  }

  syncPopoverScrollCue(popover, inner) {
    if (!popover?.classList || !inner) return;
    const scrollH = typeof inner.scrollHeight === 'number' ? inner.scrollHeight : 0;
    const clientH = typeof inner.clientHeight === 'number' ? inner.clientHeight : 0;
    const scrollTop = typeof inner.scrollTop === 'number' ? inner.scrollTop : 0;
    if (scrollH > clientH + 2 && scrollTop + clientH < scrollH - 2) {
      popover.classList.add('is-scrollable');
    } else {
      popover.classList.remove('is-scrollable');
    }
  }

  repositionActivePopover(force = false) {
    if (!this.shadow || !this.activePopoverId) return;
    const id = this.activePopoverId;
    const capsule = this.getShadowEl(`.capsule[data-capsule-id="${id}"]`);
    const popover = this.getShadowEl(`#hud-popover-${id}`);
    const arrow = this.getShadowEl(`#arrow-${id}`);
    if (!capsule || !popover) return;

    const standardWidth = this.resolvePopoverWidth(id);
    const calcFn =
      typeof computeUpwardPopoverPosition === 'function'
        ? computeUpwardPopoverPosition
        : globalThis.__GRAVITYBOX_HUD_POPOVER__?.computeUpwardPopoverPosition;
    const applyFn =
      typeof applyPopoverGeometry === 'function'
        ? applyPopoverGeometry
        : globalThis.__GRAVITYBOX_HUD_POPOVER__?.applyPopoverGeometry;

    if (typeof calcFn === 'function') {
      // 5-01: 先依据分栏约束计算实际目标宽度并同步 .is-narrow，再用该受限宽度测量内容高度，
      // 避免先把 popover.style.width 覆写为 standardWidth 后又因命中几何缓存而残留溢出。
      const initialPos = calcFn(capsule, standardWidth, 195, 12, 8, 12);
      const targetWidth =
        initialPos && typeof initialPos.width === 'number' && initialPos.width > 0
          ? initialPos.width
          : standardWidth;
      if (popover.style && popover.style.width !== `${targetWidth}px`) {
        popover.style.width = `${targetWidth}px`;
      }
      if (targetWidth <= 230) {
        popover.classList?.add?.('is-narrow');
      } else {
        popover.classList?.remove?.('is-narrow');
      }
      const inner = this.getShadowEl(`#hud-popover-${id} .hud-popover-inner`);
      const innerHeight = typeof inner?.scrollHeight === 'number' && inner.scrollHeight > 40 ? inner.scrollHeight : 0;
      const rawHeight = innerHeight || (typeof popover.scrollHeight === 'number' && popover.scrollHeight > 40 ? popover.scrollHeight : 0);
      const measuredHeight = rawHeight > 40 ? Math.min(rawHeight, 480) : 195;
      const pos = calcFn(capsule, standardWidth, measuredHeight, 12, 8, 12);
      if (typeof applyFn === 'function') {
        applyFn(popover, arrow, pos, { force });
      }
      this.syncPopoverScrollCue(popover, inner);
    }
  }

  hideAllPopovers() {
    this.activePopoverId = null;
    this.pinnedPopoverId = null;
    if (!this.shadow || typeof this.shadow.querySelectorAll !== 'function') return;
    const resetGeoFn =
      typeof resetPopoverGeometryCache === 'function'
        ? resetPopoverGeometryCache
        : globalThis.__GRAVITYBOX_HUD_POPOVER__?.resetPopoverGeometryCache;
    const capsules = this.getShadowCapsules();
    capsules.forEach((cap) => {
      cap.setAttribute('aria-expanded', 'false');
      if (cap.classList) cap.classList.remove('is-active');
    });
    const popovers = this.getShadowPopovers();
    popovers.forEach((pop) => {
      try {
        if (typeof pop.hidePopover === 'function') {
          pop.hidePopover();
        }
      } catch {}
      if (typeof resetGeoFn === 'function') {
        resetGeoFn(pop);
      }
      if (pop.classList) pop.classList.remove('is-visible', 'is-scrollable');
      pop.setAttribute('hidden', '');
    });
  }

  cleanupListeners() {
    this.stopTurnClock();
    if (this.scrollRepositionRaf) {
      const win = typeof window !== 'undefined' ? window : globalThis.window;
      try {
        win?.cancelAnimationFrame?.(this.scrollRepositionRaf);
      } catch {}
      this.scrollRepositionRaf = 0;
    }
    if (this.hoverEnterTimer) {
      clearTimeout(this.hoverEnterTimer);
      this.hoverEnterTimer = null;
    }
    if (this.hoverLeaveTimer) {
      clearTimeout(this.hoverLeaveTimer);
      this.hoverLeaveTimer = null;
    }
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
  }

  dispose() {
    if (this.currentConvId) {
      this.emitBridgeEvent('SESSION_DETACHED');
    }
    this.cleanupListeners();
    if (this.host) {
      this.host.remove();
      this.host = null;
    }
    this.shadow = null;
    this.resetDomCache();
    this.targetComposer = null;
    this.hostMountedInDom = false;
    this.lastThemeSig = '';
    this.lastReconcileWidth = -1;
    this.lastContainerWidthTier = '';
    this.lastCenteringSig = '';
    this.activePopoverId = null;
    this.pinnedPopoverId = null;
    this.contextPopoverNeedsWideLayout = false;
  }
}

export { parseCssColor, computeContrastRatio };
globalThis.__GRAVITYBOX_HUD_INSTANCE__ = { HudInstance, parseCssColor, computeContrastRatio };
