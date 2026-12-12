import { normalizeHudLocale } from './hud-i18n.js';
import { HudInstance } from './hud-instance.js';
import { computeUpwardPopoverPosition } from './hud-popover.js';
import { resolveHudBootContext, createHudStandaloneGuards } from './hud-bootstrap.js';
import {
  ANTIGRAVITY_DOM_SELECTORS,
  RESTRICTED_HUD_ROUTE,
  URGENT_CHILD_MUTATION_SELECTOR,
  URGENT_TARGET_ANCESTOR_SELECTOR,
  HUD_OBSERVED_ATTRIBUTES,
  isSubpaneVisibleInDom,
  isNodeVisibleInDom,
  findVisibleOrFirstInDom,
  isInsideNestedSubpaneInDom,
  isInsideFloatingComposerInDom,
  pickNonNestedInDom,
} from './hud-dom-selectors.js';
import {
  discoverPaneViewsInDocument,
  inferPaneContextFromDom,
  collectDomSubagentIdsFromDom,
  pickComposerCandidateFromDom,
  resolveComposerElementFromDom,
  resolveConversationIdFromDom,
  parseContextWindowTokensValue,
  findGlobalNonSubpaneModelTriggerInDom,
  findModelSelectorTriggerFromDom,
  resolveActiveModelCapacityFromDom,
  resolveActiveModelFromDom,
  resolveSubagentStateFromDom,
  resolveActivityPhaseFromDom,
} from './hud-dom-probe.js';

/**
 * 分栏多会话 HUD 顶层生命周期管理器 (AntigravityHudManager v2.1)
 * 专注 MutationObserver 调度、路由安全守卫、多实例生命周期与 Bridge 分发；
 * 官方 DOM 选择器契约收口于 hud-dom-selectors.js，探测逻辑收口于 hud-dom-probe.js。
 */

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
      if (!this.active || this.mutationObserver) return;
      if (typeof document === 'undefined' || !document.body) return;
      if (this.enabled && !this.routeExcluded) {
        this.reconcileMounts();
      }
      if (typeof MutationObserver !== 'function') return;
      const isUrgentChildElement = (node) => {
        if (!node || node.nodeType !== 1) return false;
        if (
          node.hasAttribute?.('data-testid') ||
          node.hasAttribute?.('data-cascade-id') ||
          node.hasAttribute?.('data-conversation-id') ||
          node.hasAttribute?.('data-subagent-id') ||
          node.hasAttribute?.('data-media-drop-scope') ||
          node.hasAttribute?.('data-model-id') ||
          node.hasAttribute?.('data-context-window') ||
          node.matches?.(URGENT_CHILD_MUTATION_SELECTOR)
        ) {
          return true;
        }
        return Boolean(node.querySelector?.(URGENT_CHILD_MUTATION_SELECTOR));
      };
      const isUrgentChildMutation = (m, t) => {
        if (
          !t ||
          t === document.body ||
          t === document.documentElement ||
          t.hasAttribute?.('data-cascade-id') ||
          t.hasAttribute?.('data-conversation-id') ||
          t.hasAttribute?.('data-subagent-id') ||
          t.hasAttribute?.('data-media-drop-scope') ||
          t.closest?.(URGENT_TARGET_ANCESTOR_SELECTOR)
        ) {
          return true;
        }
        const lists = [m.addedNodes, m.removedNodes];
        for (const list of lists) {
          if (!list || !list.length) continue;
          const limit = Math.min(list.length, 16);
          for (let i = 0; i < limit; i++) {
            if (isUrgentChildElement(list[i])) return true;
          }
        }
        return false;
      };
      this.mutationObserver = new MutationObserver((mutations) => {
        if (!this.active || !this.enabled) return;
        if (this.reconcileTimer !== null) return;
        let hasUrgent = false;
        let hasAttrMutation = false;
        let hasContentChildList = false;
        if (Array.isArray(mutations) && mutations.length > 0) {
          let hasRelevant = false;
          let childChecks = 0;
          for (const m of mutations) {
            const t = m?.target;
            if (
              t &&
              (t.classList?.contains?.('__gravitybox_hud_host__') ||
                t.closest?.('.__gravitybox_hud_host__'))
            ) {
              continue;
            }
            if (m?.type === 'childList') {
              hasRelevant = true;
              if (!hasUrgent && childChecks < 32) {
                childChecks++;
                if (isUrgentChildMutation(m, t)) hasUrgent = true;
                else hasContentChildList = true;
              } else {
                hasContentChildList = true;
              }
              if (hasUrgent) break;
              continue;
            }
            const attr = m?.attributeName || '';
            // attributeFilter 仅监听 data-*、hidden 与 aria-label：非 aria-label 属性全部视为紧急状态变化
            if (attr !== 'aria-label') {
              if (attr === 'data-theme') {
                for (const inst of this.instances.values()) {
                  inst.markThemeDirty?.();
                }
              }
              hasRelevant = true;
              hasUrgent = true;
              hasAttrMutation = true;
              break;
            }
            if (
              !t ||
              t === document.body ||
              t === document.documentElement ||
              typeof t.matches !== 'function'
            ) {
              hasRelevant = true;
              hasAttrMutation = true;
              continue;
            }
            if (
              t.tagName === 'BUTTON' ||
              t.getAttribute?.('role') === 'button' ||
              t.hasAttribute?.('data-testid') ||
              t.hasAttribute?.('data-cascade-id') ||
              t.hasAttribute?.('data-conversation-id') ||
              t.hasAttribute?.('data-subagent-id') ||
              t.hasAttribute?.('data-media-drop-scope') ||
              t.matches(ANTIGRAVITY_DOM_SELECTORS.observer.ariaRelevantMatches) ||
              t.closest?.(ANTIGRAVITY_DOM_SELECTORS.observer.ariaRelevantAncestors)
            ) {
              hasRelevant = true;
              hasAttrMutation = true;
              if (t.tagName === 'BUTTON' || attr === 'aria-label') hasUrgent = true;
            }
            if (hasRelevant && hasUrgent) break;
          }
          if (!hasRelevant) return;
        } else {
          hasUrgent = true;
        }

        const delayMs = hasUrgent ? 20 : hasContentChildList && !hasAttrMutation ? 140 : 60;
        this.reconcileTimer = setTimeout(() => {
          this.reconcileTimer = null;
          this.checkRoute();
          if (this.enabled && !this.routeExcluded) {
            this.reconcileMounts();
          }
        }, delayMs);
      });
      this.mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [...HUD_OBSERVED_ATTRIBUTES],
      });
      // 仅对根节点 (document.body / document.documentElement, subtree: false) 监听主题 class/style，避免流式光标/动画引发全子树回调风暴
      this.themeObserver = new MutationObserver(() => {
        if (!this.active || !this.enabled) return;
        for (const inst of this.instances.values()) {
          inst.markThemeDirty?.();
        }
        if (this.reconcileTimer !== null) return;
        this.reconcileTimer = setTimeout(() => {
          this.reconcileTimer = null;
          this.checkRoute();
          if (this.enabled && !this.routeExcluded) {
            this.reconcileMounts();
          }
        }, 60);
      });
      try {
        this.themeObserver.observe(document.body, {
          attributes: true,
          attributeFilter: ['class', 'data-theme', 'style', 'hidden'],
        });
      } catch {}
      if (document.documentElement && typeof document.documentElement.nodeType === 'number') {
        try {
          this.themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'data-theme', 'style', 'hidden'],
          });
        } catch {}
      }
      if (!this.visibilityHandler && typeof document.addEventListener === 'function') {
        this.visibilityHandler = () => {
          if (!this.active || document.hidden === true) return;
          for (const inst of this.instances.values()) {
            inst.markThemeDirty?.();
          }
          this.checkRoute();
          if (this.enabled && !this.routeExcluded) {
            this.reconcileMounts();
          }
        };
        document.addEventListener('visibilitychange', this.visibilityHandler);
      }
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

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.lastRoutePathname = typeof window.location?.pathname === 'string' ? window.location.pathname : '';
      this.lastSafetyReconcileAtMs = Date.now();
      this.routeTimer = setInterval(() => {
        if (!this.active) return;
        if (typeof document !== 'undefined' && document.hidden === true) return;
        if (!this.mutationObserver && typeof document !== 'undefined' && document.body) {
          attachDomObservers();
          return;
        }
        const curPath = typeof window.location?.pathname === 'string' ? window.location.pathname : '';
        const pathChanged = curPath !== this.lastRoutePathname;
        if (pathChanged) {
          this.lastRoutePathname = curPath;
        }
        this.checkRoute();
        if (!this.enabled || this.routeExcluded) return;
        let needsReconcile = pathChanged || this.instances.size === 0;
        if (!needsReconcile) {
          for (const inst of this.instances.values()) {
            if (!inst.host?.isConnected || !inst.targetComposer?.isConnected) {
              needsReconcile = true;
              break;
            }
          }
        }
        const nowMs = Date.now();
        if (!needsReconcile && nowMs - this.lastSafetyReconcileAtMs >= 10_000) {
          needsReconcile = true;
          for (const inst of this.instances.values()) {
            inst.markThemeDirty?.();
          }
        }
        if (needsReconcile) {
          this.lastSafetyReconcileAtMs = nowMs;
          this.reconcileMounts();
        }
      }, 2000);
      if (typeof this.routeTimer?.unref === 'function') {
        this.routeTimer.unref();
      }
    }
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
    for (const obs of this.composerTextObservers.values()) {
      try {
        obs.disconnect();
      } catch {}
    }
    this.composerTextObservers.clear();
    for (const entry of this.composerContextRingObservers.values()) {
      try {
        entry.obs.disconnect();
      } catch {}
    }
    this.composerContextRingObservers.clear();
  }

  handleComposerContextRingMutations(mutations, ownerSlotId) {
    if (!this.active || !this.enabled || this.routeExcluded || !ownerSlotId) return;
    if (!Array.isArray(mutations) || mutations.length === 0) return;
    let hasContextRingWake = false;
    for (const m of mutations) {
      if (m?.type === 'attributes' && m.attributeName === 'stroke-dashoffset') {
        const t = m.target;
        if (
          t &&
          typeof t.closest === 'function' &&
          !t.closest(ANTIGRAVITY_DOM_SELECTORS.observer.contextRingSpinnerBoundary)
        ) {
          hasContextRingWake = true;
          break;
        }
      }
    }
    if (!hasContextRingWake) return;
    const nowMs = Date.now();
    const lastAt = this.lastContextWakeupAtBySlot.get(ownerSlotId) || 0;
    if (nowMs - lastAt >= 200) {
      this.lastContextWakeupAtBySlot.set(ownerSlotId, nowMs);
      const inst = this.instances.get(ownerSlotId);
      if (inst?.currentConvId) {
        if (typeof inst.requestSoftWake === 'function') {
          inst.requestSoftWake();
        } else {
          inst.requestRefresh?.({ softWake: true });
        }
      }
    }
  }

  handleComposerTextMutations(mutations) {
    if (!this.active || !this.enabled || this.routeExcluded || this.reconcileTimer !== null) return;
    if (!Array.isArray(mutations) || mutations.length === 0) return;

    let hasRelevant = false;
    for (const m of mutations) {
      if (m?.type !== 'characterData') continue;
      const parent = m.target?.parentElement || m.target?.parentNode;
      if (!parent) continue;
      if (
        parent.classList?.contains?.('__gravitybox_hud_host__') ||
        parent.closest?.('.__gravitybox_hud_host__')
      ) {
        continue;
      }
      if (parent.closest?.(ANTIGRAVITY_DOM_SELECTORS.composer.editableControl)) {
        continue;
      }
      if (parent.closest?.(ANTIGRAVITY_DOM_SELECTORS.model.composerMutationTrigger)) {
        hasRelevant = true;
        break;
      }
    }
    if (!hasRelevant) return;

    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      this.checkRoute();
      if (this.active && this.enabled && !this.routeExcluded) {
        this.reconcileMounts();
      }
    }, 20);
  }

  syncComposerTextObservers(composerToSlot) {
    const canObserve =
      typeof MutationObserver === 'function' && this.active && this.enabled && !this.routeExcluded;
    const isMap = composerToSlot instanceof Map;
    for (const [composer, obs] of this.composerTextObservers.entries()) {
      if (!canObserve || !composerToSlot.has(composer)) {
        try {
          obs.disconnect();
        } catch {}
        this.composerTextObservers.delete(composer);
      }
    }
    for (const [composer, entry] of this.composerContextRingObservers.entries()) {
      if (!canObserve || !composerToSlot.has(composer)) {
        try {
          entry.obs.disconnect();
        } catch {}
        this.composerContextRingObservers.delete(composer);
      } else if (isMap) {
        entry.slotId = composerToSlot.get(composer) || entry.slotId;
      }
    }
    if (!canObserve) return;

    const entries = isMap
      ? [...composerToSlot.entries()]
      : [...composerToSlot].map((c) => [c, null]);
    for (const [composer, slotId] of entries) {
      if (!this.composerTextObservers.has(composer)) {
        const obs = new MutationObserver((mutations) => this.handleComposerTextMutations(mutations));
        try {
          obs.observe(composer, { characterData: true, subtree: true });
          this.composerTextObservers.set(composer, obs);
        } catch {
          try {
            obs.disconnect();
          } catch {}
        }
      }
      if (slotId && !this.composerContextRingObservers.has(composer)) {
        const entry = { obs: null, slotId };
        const ringObs = new MutationObserver((mutations) =>
          this.handleComposerContextRingMutations(mutations, entry.slotId)
        );
        entry.obs = ringObs;
        try {
          ringObs.observe(composer, {
            attributes: true,
            attributeFilter: ['stroke-dashoffset'],
            subtree: true,
          });
          this.composerContextRingObservers.set(composer, entry);
        } catch {
          try {
            ringObs.disconnect();
          } catch {}
        }
      }
    }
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
    for (const [slot, instance] of this.instances) {
      if (!activeSlots.has(slot)) {
        instance.dispose();
        this.instances.delete(slot);
        this.lastContextWakeupAtBySlot.delete(slot);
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
      const collectVisibleButtons = (root) => {
        if (!root || typeof root.querySelectorAll !== 'function') return [];
        const raw = root.querySelectorAll(ANTIGRAVITY_DOM_SELECTORS.activity.interactiveButtons);
        const list = raw ? (typeof raw[Symbol.iterator] === 'function' ? [...raw] : Array.from(raw)) : [];
        return isSubpane ? list.filter((b) => this.isNodeVisibleInDom(b, view)) : list;
      };
      const sharedButtons = collectVisibleButtons(probeRoot);
      const composerButtons = externalComposer ? collectVisibleButtons(externalComposer) : [];
      const headerButtons =
        isSubpane && paneKind === 'subagent' && probeRoot !== view && typeof view.querySelectorAll === 'function'
          ? (() => {
              const raw = view.querySelectorAll(ANTIGRAVITY_DOM_SELECTORS.activity.interactiveButtons);
              const list = raw ? (typeof raw[Symbol.iterator] === 'function' ? [...raw] : Array.from(raw)) : [];
              return list.filter(
                (b) => !b.closest?.(ps.subpaneTabBoundary) && this.isNodeVisibleInDom(b, view)
              );
            })()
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
        instance.reconcile(composer, { skipThemeCheck: true });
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

  isSubpaneVisible(subpane) {
    return isSubpaneVisibleInDom(subpane);
  }

  isNodeVisibleInDom(el, stopAt = null) {
    return isNodeVisibleInDom(el, stopAt);
  }

  findVisibleOrFirst(root, selector) {
    return findVisibleOrFirstInDom(root, selector);
  }

  isInsideNestedSubpane(view, node) {
    return isInsideNestedSubpaneInDom(view, node);
  }

  isInsideFloatingComposer(node) {
    return isInsideFloatingComposerInDom(node);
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

  pickComposerCandidate(view, selector) {
    return pickComposerCandidateFromDom(view, selector);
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

  findGlobalNonSubpaneModelTrigger() {
    return findGlobalNonSubpaneModelTriggerInDom();
  }

  findModelSelectorTrigger(view, totalViews = 1) {
    return findModelSelectorTriggerFromDom(view, totalViews);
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
