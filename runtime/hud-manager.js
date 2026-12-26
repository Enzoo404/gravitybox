import { normalizeHudLocale, HUD_I18N } from './hud-i18n.js';
import { HUD_STYLES_CSS } from './hud-styles.js';
import { HudInstance } from './hud-instance.js';
import { computeUpwardPopoverPosition } from './hud-popover.js';
import { resolveHudBootContext, createHudStandaloneGuards } from './hud-bootstrap.js';
import {
  ANTIGRAVITY_DOM_SELECTORS,
  RESTRICTED_HUD_ROUTE,
  SIDE_QUESTION_HEADER_BUTTON_TESTIDS,
  isNodeVisibleInDom,
  findVisibleOrFirstInDom,
  pickNonNestedInDom,
} from './hud-dom-selectors.js';
import {
  discoverPaneViewsInDocument,
  inferPaneContextFromDom,
  collectDomSubagentIdsFromDom,
  resolveComposerElementFromDom,
  resolveConversationIdFromDom,
  parseContextWindowTokensValue,
  resolveActiveModelCapacityFromDom,
  resolveActiveModelFromDom,
  resolveSubagentStateFromDom,
  resolveActivityPhaseFromDom,
} from './hud-dom-probe.js';
import {
  hudManagerAttachDomObservers,
  hudManagerStartRouteTimer,
  hudManagerClearComposerObservers,
  hudManagerHandleContextRingMutations,
  hudManagerHandleComposerTextMutations,
  hudManagerSyncComposerObservers,
} from './hud-manager-observers.js';
import { SUBAGENT_STOP_ALL_OR_SINGLE_BUTTON_RE } from './hud-dom-activity-probe.js';

/**
 * 分栏多会话 HUD 顶层生命周期管理器 (AntigravityHudManager v2.1)
 * 专注路由安全守卫、多实例生命周期与 Bridge 分发；
 * DOM 观测器与定时器调度位于 hud-manager-observers.js，官方 DOM 选择器契约位于
 * hud-dom-selectors.js，探测逻辑位于 hud-dom-probe.js。
 */

const HUD_LAYOUT_MUTATION_ATTRS = new Set([
  'data-side-panel-open',
  'data-aux-pane-open',
  'data-split-transition',
  'hidden',
]);

function isPotentialSubagentStopButton(btn) {
  if (!btn) return false;
  const btnTestId = (btn.getAttribute?.('data-testid') || '').toLowerCase();
  if (SIDE_QUESTION_HEADER_BUTTON_TESTIDS.has(btnTestId)) return false;
  const rawLabel =
    btn.getAttribute?.('aria-label') || btn.getAttribute?.('title') || btn.textContent || '';
  if (!rawLabel || rawLabel.length > 96) return false;
  return SUBAGENT_STOP_ALL_OR_SINGLE_BUTTON_RE.test(rawLabel.trim());
}

export class AntigravityHudManager {
  constructor(options = {}) {
    this.instances = new Map();
    this.viewToSlotId = typeof WeakMap === 'function' ? new WeakMap() : null;
    this.nextSlotSeq = 1;
    this.nextRevisionCounter = Number(globalThis.__GRAVITYBOX_HUD_REVISION__) || 0;
    this.mutationObserver = null;
    this.themeObserver = null;
    this.composerTextObservers = new Map();
    this.composerContextRingObservers = new Map();
    this.domReadyAbort = null;
    this.visibilityHandler = null;
    this.reconcileTimer = null;
    this.routeTimer = null;
    this.lastRoutePathname = '';
    this.lastSafetyReconcileAtMs = 0;
    this.lastContextWakeupAtBySlot = new Map();
    this.active = false;
    this.enabled = options.enabled !== false;
    this.routeExcluded = false;
    this.externalRouteExcluded = false;
    this.internalRouteExcluded = false;
    this.locale = normalizeHudLocale(options.locale || options.languageMode || 'zh-Hans');
    this.languageMode = this.locale === 'zh-Hans' ? 'zh' : this.locale;
    this.onBridgeEvent = typeof options.onBridgeEvent === 'function' ? options.onBridgeEvent : null;
  }

  allocateSessionRevision() {
    this.nextRevisionCounter = Math.max(this.nextRevisionCounter, Number(globalThis.__GRAVITYBOX_HUD_REVISION__) || 0) + 1;
    globalThis.__GRAVITYBOX_HUD_REVISION__ = this.nextRevisionCounter;
    return this.nextRevisionCounter;
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.checkRoute();

    const attachDomObservers = () => {
      if (this.domReadyAbort) {
        this.domReadyAbort.abort();
        this.domReadyAbort = null;
      }
      hudManagerAttachDomObservers(this, {
        onNonAriaAttrMutation: (attr) => {
          if (attr === 'data-theme') {
            for (const inst of this.instances.values()) {
              inst.markThemeDirty?.();
            }
          } else if (HUD_LAYOUT_MUTATION_ATTRS.has(attr)) {
            for (const inst of this.instances.values()) {
              inst.markGeometryDirty?.();
            }
          }
        },
      });
    };

    if (typeof document !== 'undefined' && document.body) {
      attachDomObservers();
    } else if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.domReadyAbort = new AbortController();
      window.addEventListener(
        'DOMContentLoaded',
        () => {
          this.domReadyAbort = null;
          attachDomObservers();
        },
        { once: true, signal: this.domReadyAbort.signal }
      );
    }

    hudManagerStartRouteTimer(this, attachDomObservers);
  }

  setEnabled(enabled) {
    const next = Boolean(enabled);
    if (this.enabled === next) return;
    this.enabled = next;
    if (!this.enabled) {
      if (this.reconcileTimer !== null) {
        clearTimeout(this.reconcileTimer);
        this.reconcileTimer = null;
      }
      this.clearComposerTextObservers();
      for (const instance of this.instances.values()) {
        instance.dispose();
      }
      this.instances.clear();
    } else if (this.active && !this.routeExcluded) {
      this.reconcileMounts();
    }
  }

  syncAllSessions() {
    if (!this.active || !this.enabled || this.routeExcluded) return;
    this.reconcileMounts();
    for (const instance of this.instances.values()) {
      // 推进单调刷新代际 (sessionRevision)，避免清零 lastMetricsSequence 后被旧在途轮询包短暂覆盖最新视图
      instance.requestRefresh?.({ bumpRevision: true });
    }
  }

  checkRoute() {
    if (typeof location === 'undefined') return;
    this.internalRouteExcluded = RESTRICTED_HUD_ROUTE.test(location.pathname || '');
    this.applyEffectiveRouteExclusion();
  }

  setRouteExcluded(excluded) {
    this.externalRouteExcluded = Boolean(excluded);
    this.applyEffectiveRouteExclusion();
  }

  applyEffectiveRouteExclusion() {
    const next = Boolean(this.externalRouteExcluded || this.internalRouteExcluded);
    if (this.routeExcluded === next) return;
    this.routeExcluded = next;
    if (this.routeExcluded) {
      if (this.reconcileTimer !== null) {
        clearTimeout(this.reconcileTimer);
        this.reconcileTimer = null;
      }
      this.clearComposerTextObservers();
      for (const instance of this.instances.values()) {
        instance.dispose();
      }
      this.instances.clear();
    } else if (this.active && this.enabled) {
      this.reconcileMounts();
    }
  }

  setLanguage(mode) {
    const resolved = normalizeHudLocale(mode);
    const next = resolved === 'zh-Hans' ? 'zh' : resolved;
    this.locale = resolved;
    this.languageMode = next;
    for (const instance of this.instances.values()) {
      instance.setLanguage(resolved);
    }
  }

  handleInstancePopoverOpen(originSlotId) {
    for (const [slotId, inst] of this.instances.entries()) {
      if (slotId !== originSlotId && typeof inst?.hideAllPopovers === 'function') {
        inst.hideAllPopovers();
      }
    }
  }

  clearComposerTextObservers() {
    hudManagerClearComposerObservers(this);
  }

  handleComposerContextRingMutations(mutations, ownerSlotId) {
    hudManagerHandleContextRingMutations(this, mutations, ownerSlotId);
  }

  handleComposerTextMutations(mutations) {
    hudManagerHandleComposerTextMutations(this, mutations);
  }

  syncComposerTextObservers(composerToSlot) {
    hudManagerSyncComposerObservers(this, composerToSlot);
  }

  /**
   * 扫描并协调所有活跃会话分栏 (支持传入模拟 views 列表或自动从 document 查询)
   */
  reconcileMounts(explicitViews = null) {
    if (this.routeExcluded || !this.enabled) return;
    const InstanceCtor =
      typeof HudInstance === 'function'
        ? HudInstance
        : globalThis.__GRAVITYBOX_HUD_INSTANCE__?.HudInstance;
    if (!InstanceCtor) return;

    let views = explicitViews;
    if (!views) {
      views = discoverPaneViewsInDocument();
    }
    if (!views || !views.length) {
      this.clearComposerTextObservers();
      this.lastContextWakeupAtBySlot.clear();
      for (const [id, instance] of this.instances.entries()) {
        instance.dispose();
        this.instances.delete(id);
      }
      return;
    }

    const ps = ANTIGRAVITY_DOM_SELECTORS.pane;
    const panes = views
      .filter(Boolean)
      .map((view, index) => {
        const viewTestId = view?.getAttribute?.('data-testid');
        const isMainConvView = viewTestId === 'conversation-view';
        const subagentConvNode =
          viewTestId === 'subagent-tab-conversation'
            ? view
            : !isMainConvView
            ? this.findVisibleOrFirst(view, ps.subagentTabConvWithCascade)
            : null;
        const btwConvNode =
          viewTestId === 'side-question-tab-conversation'
            ? view
            : !isMainConvView
            ? this.findVisibleOrFirst(view, ps.btwTabConvWithCascade)
            : null;
        const activeBtw = btwConvNode && this.isNodeVisibleInDom(btwConvNode, view) ? btwConvNode : null;
        const activeSub =
          subagentConvNode && this.isNodeVisibleInDom(subagentConvNode, view) ? subagentConvNode : null;
        const subConvNode = activeBtw || activeSub || btwConvNode || subagentConvNode;
        const resolvedSubTestId = subConvNode?.getAttribute?.('data-testid');
        const paneKind = isMainConvView
          ? 'main'
          : resolvedSubTestId === 'side-question-tab-conversation'
          ? 'btw'
          : resolvedSubTestId === 'subagent-tab-conversation'
          ? 'subagent'
          : viewTestId === 'side-question-tab-content'
          ? 'btw'
          : viewTestId === 'subagent-tab-content'
          ? 'subagent'
          : view?.getAttribute?.('data-media-drop-scope') === 'subpane'
          ? 'subagent'
          : 'main';
        const isSubpane = paneKind !== 'main';
        const rawCascadeId =
          subConvNode?.getAttribute?.('data-cascade-id') || view.getAttribute?.('data-cascade-id');
        let slotId = this.viewToSlotId?.get(view);
        if (!slotId) {
          slotId = `slot-${this.nextSlotSeq++}`;
          this.viewToSlotId?.set(view, slotId);
        }
        return {
          view,
          index,
          paneKind,
          isSubpane,
          subConvNode,
          rawCascadeId,
          slotId,
          composer:
            this.resolveComposerElement(subConvNode || view) ||
            (subConvNode && subConvNode !== view ? this.resolveComposerElement(view) : null),
        };
      })
      .filter((p) => p.composer);
    const activeSlots = new Set(panes.map((p) => p.slotId));
    let paneTopologyChanged = false;
    for (const [slot, instance] of this.instances) {
      if (!activeSlots.has(slot)) {
        instance.dispose();
        this.instances.delete(slot);
        this.lastContextWakeupAtBySlot.delete(slot);
        paneTopologyChanged = true;
      }
    }
    if (!paneTopologyChanged) {
      for (const p of panes) {
        if (!this.instances.has(p.slotId)) {
          paneTopologyChanged = true;
          break;
        }
      }
    }
    if (paneTopologyChanged) {
      for (const instance of this.instances.values()) {
        instance.markGeometryDirty?.();
      }
    }
    this.syncComposerTextObservers(new Map(panes.map((p) => [p.composer, p.slotId])));
    const mainPaneCount = panes.filter((p) => !p.isSubpane).length;
    const sharedGlobalSubagentIds = mainPaneCount <= 1 ? this.collectDomSubagentIds() : null;
    for (const { view, index, paneKind, isSubpane, subConvNode, rawCascadeId, slotId, composer } of panes) {
      // HR-04: 多标签子分栏下将探测作用域严格收敛到当前可见 subConvNode（并兼容 BTW 兄弟 composer 布局），隔离隐藏兄弟标签运行态信号
      const probeRoot = isSubpane && subConvNode ? subConvNode : view;
      const externalComposer =
        isSubpane &&
        composer &&
        composer !== probeRoot &&
        (typeof probeRoot.contains !== 'function' || !probeRoot.contains(composer)) &&
        !composer.closest?.(ps.subpaneTabBoundary)
          ? composer
          : null;
      const domSubagentIds = isSubpane
        ? []
        : sharedGlobalSubagentIds ?? this.collectDomSubagentIds(view, mainPaneCount);
      const effectiveViewCount = isSubpane ? Math.max(2, views.length) : Math.max(1, mainPaneCount);
      const convId = this.resolveConversationId(probeRoot, rawCascadeId, effectiveViewCount, isSubpane);
      const modelId =
        this.resolveActiveModel(probeRoot, effectiveViewCount) ||
        (externalComposer ? this.resolveActiveModel(externalComposer, effectiveViewCount) : '');
      const modelCapacity =
        this.resolveActiveModelCapacity(probeRoot, effectiveViewCount) ??
        (externalComposer ? this.resolveActiveModelCapacity(externalComposer, effectiveViewCount) : undefined);
      const visCache = isSubpane ? new WeakMap() : null;
      const collectStopCandidateButtons = (root, excludeSubpaneTabs = false) => {
        if (!root || typeof root.querySelectorAll !== 'function') return [];
        const raw = root.querySelectorAll(ANTIGRAVITY_DOM_SELECTORS.activity.interactiveButtons);
        const list = raw ? (typeof raw[Symbol.iterator] === 'function' ? [...raw] : Array.from(raw)) : [];
        const matched = [];
        for (const btn of list) {
          if (!isPotentialSubagentStopButton(btn)) continue;
          if (excludeSubpaneTabs && btn.closest?.(ps.subpaneTabBoundary)) continue;
          if (isSubpane && !this.isNodeVisibleInDom(btn, view, visCache)) continue;
          matched.push(btn);
        }
        return matched;
      };
      const sharedButtons = collectStopCandidateButtons(probeRoot);
      const composerButtons = externalComposer ? collectStopCandidateButtons(externalComposer) : [];
      const headerButtons =
        isSubpane && paneKind === 'subagent' && probeRoot !== view && typeof view.querySelectorAll === 'function'
          ? collectStopCandidateButtons(view, true)
          : [];
      const mergedButtons =
        composerButtons.length > 0 || headerButtons.length > 0
          ? [...sharedButtons, ...composerButtons, ...headerButtons]
          : sharedButtons;
      const subagentState = this.resolveSubagentState(probeRoot, {
        isSubpane,
        paneKind,
        buttons: mergedButtons,
      });
      const activityPhase = this.resolveActivityPhase(probeRoot, subagentState, {
        isSubpane,
        paneKind,
        buttons: mergedButtons,
        composer: externalComposer,
      });
      const isStreaming = activityPhase !== 'idle';
      let instance = this.instances.get(slotId);
      if (!instance) {
        instance = new InstanceCtor(slotId, {
          paneSlotId: slotId,
          isPrimaryPane: index === 0 && !isSubpane,
          isSubpane,
          paneKind,
          locale: this.locale,
          languageMode: this.languageMode,
          onBridgeEvent: this.onBridgeEvent,
          onPopoverOpen: (origin) => this.handleInstancePopoverOpen(origin),
          allocateRevision: () => this.allocateSessionRevision(),
        });
        this.instances.set(slotId, instance);
        instance.mount(composer);
      } else {
        instance.reconcile(composer, { skipThemeCheck: true, skipGeometryCheck: true });
      }
      instance.isSubpane = isSubpane;
      instance.paneKind = paneKind;
      if (!convId) {
        if (instance.currentConvId) {
          instance.emitBridgeEvent('SESSION_DETACHED');
        }
        instance.resetToEmptyState
          ? instance.resetToEmptyState()
          : ((instance.currentConvId = null), instance.renderSkeleton());
        continue;
      }
      if (instance.getCurrentConvId() !== convId) {
        instance.switchConversation(
          convId,
          modelId,
          isStreaming,
          subagentState.isSubagentRunning,
          subagentState.runningSubagentCount,
          domSubagentIds,
          activityPhase,
          modelCapacity
        );
      } else {
        instance.notifyModelOrStreamingChange(
          modelId,
          isStreaming,
          subagentState.isSubagentRunning,
          subagentState.runningSubagentCount,
          domSubagentIds,
          activityPhase,
          modelCapacity
        );
      }
    }
  }

  isNodeVisibleInDom(el, stopAt = null, visibilityCache = null) {
    return isNodeVisibleInDom(el, stopAt, visibilityCache);
  }

  findVisibleOrFirst(root, selector) {
    return findVisibleOrFirstInDom(root, selector);
  }

  inferPaneContext(view, options = {}) {
    return inferPaneContextFromDom(view, options);
  }

  pickNonNested(view, selector) {
    return pickNonNestedInDom(view, selector);
  }

  collectDomSubagentIds(scopedView = null, mainPaneCount = 1) {
    return collectDomSubagentIdsFromDom(scopedView, mainPaneCount);
  }

  resolveComposerElement(view) {
    return resolveComposerElementFromDom(view);
  }

  resolveConversationId(view, rawCascadeId, totalViews = 1, isSubpane = null) {
    return resolveConversationIdFromDom(view, rawCascadeId, totalViews, isSubpane);
  }

  parseContextWindowTokens(raw) {
    return parseContextWindowTokensValue(raw);
  }

  resolveActiveModelCapacity(view, totalViews = 1) {
    return resolveActiveModelCapacityFromDom(view, totalViews);
  }

  resolveActiveModel(view, totalViews = 1) {
    return resolveActiveModelFromDom(view, totalViews);
  }

  resolveSubagentState(view, options = {}) {
    return resolveSubagentStateFromDom(view, options);
  }

  resolveActivityPhase(view, precomputedSubagentState = null, options = {}) {
    return resolveActivityPhaseFromDom(view, precomputedSubagentState, options);
  }

  resolveStreamingState(view, precomputedSubagentState = null, options = {}) {
    return this.resolveActivityPhase(view, precomputedSubagentState, options) !== 'idle';
  }

  dispatchMetrics(metrics) {
    if (!metrics || typeof metrics !== 'object') return false;
    let handled = false;
    for (const instance of this.instances.values()) {
      if (metrics.paneSlotId && instance.paneSlotId && instance.paneSlotId !== metrics.paneSlotId) {
        continue;
      }
      if (instance.getCurrentConvId() === metrics.conversationId) {
        if (instance.updateMetrics(metrics)) {
          handled = true;
        }
      }
    }
    return handled;
  }

  state() {
    return {
      active: this.active,
      enabled: this.enabled,
      instanceCount: this.instances.size,
      routeExcluded: this.routeExcluded,
      languageMode: this.languageMode,
    };
  }

  dispose() {
    this.active = false;
    if (this.visibilityHandler && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.domReadyAbort) {
      this.domReadyAbort.abort();
      this.domReadyAbort = null;
    }
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.routeTimer !== null) {
      clearInterval(this.routeTimer);
      this.routeTimer = null;
    }
    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
    if (this.themeObserver) {
      this.themeObserver.disconnect();
      this.themeObserver = null;
    }
    this.clearComposerTextObservers();
    this.lastContextWakeupAtBySlot.clear();
    for (const instance of this.instances.values()) {
      instance.dispose();
    }
    this.instances.clear();
  }
}

// 在浏览器/CDP 隔离世界中自动挂载并暴露全局控制句柄
(function attachGlobalHudController() {
  globalThis.__GRAVITYBOX_ATTACH_HUD__ = attachGlobalHudController;
  if (typeof document === 'undefined') return;
  const ctx = resolveHudBootContext();
  if (!ctx.allowed) return;
  const { boot, bootKey, standalone, initialEnabled, initialLang, runtimeIdSig } = ctx;
  const buildSig = typeof HUD_STYLES_CSS === 'string' && typeof HUD_I18N === 'object'
    ? `${runtimeIdSig}:${HUD_STYLES_CSS.length}:${Object.keys(HUD_I18N['zh-Hans'] || {}).length}`
    : runtimeIdSig;
  if (globalThis.__GRAVITYBOX_HUD_V1__?.active) {
    const existingSig = globalThis.__GRAVITYBOX_HUD_V1__.__hudBuildSig;
    if (!existingSig || existingSig === buildSig) {
      if (!existingSig) globalThis.__GRAVITYBOX_HUD_V1__.__hudBuildSig = buildSig;
      globalThis.__GRAVITYBOX_HUD_V1__.setStandalone?.(standalone, boot);
      globalThis.__GRAVITYBOX_HUD_V1__.setLanguage?.(initialLang);
      globalThis.__GRAVITYBOX_HUD_V1__.setEnabled?.(initialEnabled);
      globalThis.__GRAVITYBOX_HUD_V1__.reconcileMounts?.();
      return;
    }
    try {
      globalThis.__GRAVITYBOX_HUD_V1__.dispose?.();
    } catch {}
  } else if (globalThis.__GRAVITYBOX_HUD_V1__) {
    try {
      globalThis.__GRAVITYBOX_HUD_V1__.dispose?.();
    } catch {}
  }
  const manager = new AntigravityHudManager({
    locale: initialLang,
    languageMode: initialLang === 'zh-Hans' ? 'zh' : initialLang,
    enabled: initialEnabled,
  });
  manager.start();

  const hudApi = {
    __hudBuildSig: buildSig,
    runtimeId: runtimeIdSig,
    get active() {
      return manager.active;
    },
    get enabled() {
      return manager.enabled;
    },
    manager,
    reconcileMounts: (views) => manager.reconcileMounts(views),
    syncAllSessions: () => manager.syncAllSessions(),
    dispatchMetrics: (metrics) => manager.dispatchMetrics(metrics),
    setLanguage: (mode) => manager.setLanguage(mode),
    setEnabled: (enabled) => manager.setEnabled(enabled),
    setRouteExcluded: (excluded) => manager.setRouteExcluded(excluded),
    setStandalone: () => false,
    isStandalone: () => false,
    computeUpwardPopoverPosition:
      typeof computeUpwardPopoverPosition === 'function'
        ? computeUpwardPopoverPosition
        : globalThis.__GRAVITYBOX_HUD_POPOVER__?.computeUpwardPopoverPosition,
    dispose: () => {
      guards.dispose();
      manager.dispose();
      if (globalThis.__GRAVITYBOX_HUD_V1__ === hudApi) {
        delete globalThis.__gravityboxUpdateHudMetrics;
        delete globalThis.__GRAVITYBOX_HUD_V1__;
      }
      if (globalThis.__GRAVITYBOX_ATTACH_HUD__ === attachGlobalHudController) {
        delete globalThis.__GRAVITYBOX_ATTACH_HUD__;
      }
      if (bootKey === '__GRAVITYBOX_HUD_BOOT__' && globalThis.__GRAVITYBOX_HUD_BOOT__ === boot) {
        delete globalThis.__GRAVITYBOX_HUD_BOOT__;
      }
    },
  };
  const guards = createHudStandaloneGuards(hudApi, boot);
  hudApi.setStandalone = (enabled, nextBoot) => {
    const flag = Boolean(enabled);
    if (globalThis.__GRAVITYBOX_HUD_BOOT__ && typeof globalThis.__GRAVITYBOX_HUD_BOOT__ === 'object') {
      globalThis.__GRAVITYBOX_HUD_BOOT__.standalone = flag;
    }
    return guards.setStandalone(flag, nextBoot);
  };
  hudApi.isStandalone = () => guards.isStandalone();
  if (standalone) {
    guards.setStandalone(true, boot);
  }

  globalThis.__GRAVITYBOX_HUD_V1__ = hudApi;
  globalThis.__gravityboxUpdateHudMetrics = (metrics) => manager.dispatchMetrics(metrics);
})();
