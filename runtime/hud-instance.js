import { formatTurnDurationCompact } from './hud-metric-format.js';
import { hudText, normalizeHudLocale } from './hud-i18n.js';
import {
  parseCssColor,
  computeContrastRatio,
  readRootCssVarFromHost,
  readThemeProbeStylesFromHost,
  evaluateNativeThemeSyncState,
  createBatchedCssVarReader,
  computeDocumentThemeSignature,
} from './hud-color-theme.js';
import {
  monotonicNowMs,
  formatDetailCompactNumber,
  formatBarCompactCount,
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
  tickTurnClockStep,
  unregisterSharedTurnClock,
} from './hud-clock.js';
import {
  buildHudShellHtml,
  syncSubagentTagDom,
  buildSessionReadoutAria,
  renderModelStagesListInto,
} from './hud-templates.js';
import {
  hudInstanceResetToEmptyState,
  hudInstanceIsSubagentBackendStreaming,
  hudInstanceComputeMergedActivityPhase,
  hudInstanceSwitchConversation,
  hudInstanceNotifyModelOrStreamingChange,
  hudInstanceEmitBridgeEvent,
  hudInstanceUpdateMetrics,
} from './hud-instance-state.js';
import { hudInstanceApplyMetricsToDom } from './hud-instance-render.js';
import {
  hudInstanceSyncTheme,
  hudInstanceSyncHorizontalBounds,
  hudInstanceSyncVerticalCentering,
  hudInstanceMount,
  hudInstanceReconcile,
  hudInstanceBindEvents,
  hudInstanceRebindResizeObserver,
  hudInstanceHandleContainerResize,
  hudInstanceHandleWindowResize,
  hudInstanceCleanupListeners,
} from './hud-instance-events.js';
import {
  hudInstanceHandleCapsuleHover,
  hudInstanceHandleCapsuleLeave,
  hudInstanceHandleCapsuleClick,
  hudInstanceHandleCapsuleKeydown,
  hudInstanceHandleGlobalPointerDown,
  hudInstanceHandleGlobalKeyDown,
  hudInstanceShowPopover,
  hudInstanceResolvePopoverWidth,
  hudInstanceSyncPopoverScrollCue,
  hudInstanceRepositionActivePopover,
  hudInstanceHideAllPopovers,
} from './hud-instance-popover.js';

/**
 * 单分栏自治 HUD 实例 (HudInstance - Antigravity Native v2.1)
 * 负责实例宿主挂载、主题联动、垂直/水平几何平衡、Shadow DOM 缓存与对外契约；
 * 状态机位于 hud-instance-state.js，指标渲染位于 hud-instance-render.js，
 * 宿主挂载与事件位于 hud-instance-events.js，Popover 交互定位位于 hud-instance-popover.js。
 */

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
    this.themeCheckDirty = false;
    this.geometryDirty = true;
    this.lastNativeDarkOled = false;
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
    this.scrollRepositionRaf = 0;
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
    hudInstanceResetToEmptyState(this);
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
    return hudInstanceSwitchConversation(
      this,
      newConvId,
      modelId,
      isStreaming,
      isSubagentRunning,
      runningSubagentCount,
      childConversationIds,
      activityPhase,
      modelCapacity
    );
  }

  isSubagentBackendStreaming(metricsRef = null) {
    return hudInstanceIsSubagentBackendStreaming(this, metricsRef);
  }

  computeMergedActivityPhase(metricsOverride = null) {
    return hudInstanceComputeMergedActivityPhase(this, metricsOverride);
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
    return hudInstanceNotifyModelOrStreamingChange(
      this,
      modelId,
      isStreaming,
      isSubagentRunning,
      runningSubagentCount,
      childConversationIds,
      activityPhase,
      modelCapacity
    );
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
    hudInstanceEmitBridgeEvent(this, type, extra);
  }

  updateMetrics(metrics) {
    return hudInstanceUpdateMetrics(this, metrics);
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

  markGeometryDirty() {
    this.geometryDirty = true;
  }

  computeThemeSignature() {
    const readCssVar =
      typeof createBatchedCssVarReader === 'function'
        ? createBatchedCssVarReader(this.host)
        : (name) => this.readRootCssVar(name);
    return computeDocumentThemeSignature(readCssVar);
  }

  syncTheme() {
    hudInstanceSyncTheme(this);
  }

  syncHorizontalBounds(targetComposer = this.targetComposer, precomputedRect = null) {
    return hudInstanceSyncHorizontalBounds(this, targetComposer, precomputedRect);
  }

  syncVerticalCentering(skipHorizontalBounds = false, precomputedComposerRect = null) {
    hudInstanceSyncVerticalCentering(this, skipHorizontalBounds, precomputedComposerRect);
  }

  mount(targetComposer) {
    hudInstanceMount(this, targetComposer);
  }

  reconcile(targetComposer, options = undefined) {
    hudInstanceReconcile(this, targetComposer, options);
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
      if (typeof stagesListEl.replaceChildren === 'function') stagesListEl.replaceChildren();
      stagesListEl.textContent = '';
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

  /**
   * @param {number} sec
   * @param {string | boolean} [locale]
   */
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
    hudInstanceApplyMetricsToDom(this, metrics);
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
    hudInstanceBindEvents(this, targetComposer);
  }

  rebindResizeObserver(targetComposer) {
    hudInstanceRebindResizeObserver(this, targetComposer);
  }

  handleContainerResize(width) {
    hudInstanceHandleContainerResize(this, width);
  }

  handleWindowResize() {
    hudInstanceHandleWindowResize(this);
  }

  handleCapsuleHover(capsule) {
    hudInstanceHandleCapsuleHover(this, capsule);
  }

  handleCapsuleLeave() {
    hudInstanceHandleCapsuleLeave(this);
  }

  handleCapsuleClick(capsule, event) {
    hudInstanceHandleCapsuleClick(this, capsule, event);
  }

  handleCapsuleKeydown(capsule, event) {
    hudInstanceHandleCapsuleKeydown(this, capsule, event);
  }

  handleGlobalPointerDown(event) {
    hudInstanceHandleGlobalPointerDown(this, event);
  }

  handleGlobalKeyDown(event) {
    hudInstanceHandleGlobalKeyDown(this, event);
  }

  showPopover(id) {
    hudInstanceShowPopover(this, id);
  }

  resolvePopoverWidth(id) {
    return hudInstanceResolvePopoverWidth(this, id);
  }

  syncPopoverScrollCue(popover, inner) {
    hudInstanceSyncPopoverScrollCue(popover, inner);
  }

  repositionActivePopover(force = false) {
    hudInstanceRepositionActivePopover(this, force);
  }

  hideAllPopovers() {
    hudInstanceHideAllPopovers(this);
  }

  cleanupListeners() {
    hudInstanceCleanupListeners(this);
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
    this.geometryDirty = true;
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
