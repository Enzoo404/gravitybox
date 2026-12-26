import {
  ANTIGRAVITY_DOM_SELECTORS,
  URGENT_CHILD_MUTATION_SELECTOR,
  URGENT_TARGET_ANCESTOR_SELECTOR,
  HUD_OBSERVED_ATTRIBUTES,
} from './hud-dom-selectors.js';

/**
 * AntigravityHudManager DOM 观测器与定时器调度模块。
 * 统一使用 hudManager* 前缀，在经典 IIFE 中位于 hud-manager.js 之前加载。
 */

function hudManagerIsUrgentChildElement(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.classList?.contains?.('__gravitybox_hud_host__')) return false;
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
  if (typeof node.childElementCount === 'number' ? node.childElementCount === 0 : !node.firstElementChild) {
    return false;
  }
  return Boolean(node.querySelector?.(URGENT_CHILD_MUTATION_SELECTOR));
}

function hudManagerIsUrgentChildMutation(m, t) {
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
      if (hudManagerIsUrgentChildElement(list[i])) return true;
    }
  }
  return false;
}

export function hudManagerAttachDomObservers(manager, hooks = {}) {
  if (!manager.active || manager.mutationObserver) return;
  if (typeof document === 'undefined' || !document.body) return;
  if (manager.enabled && !manager.routeExcluded) {
    manager.reconcileMounts();
  }
  if (typeof MutationObserver !== 'function') return;

  const onNonAriaAttrMutation =
    typeof hooks.onNonAriaAttrMutation === 'function' ? hooks.onNonAriaAttrMutation : null;

  let timerUrgent = false;

  manager.mutationObserver = new MutationObserver((mutations) => {
    if (!manager.active || !manager.enabled) return;
    const hasPendingTimer = manager.reconcileTimer !== null;
    if (hasPendingTimer && timerUrgent) {
      // 即使已排定紧急定时器，仍须捕获非根节点 data-theme 与布局属性变更，避免跳过主题/几何校验。
      if (onNonAriaAttrMutation && Array.isArray(mutations)) {
        let notifiedTheme = false;
        let notifiedLayout = false;
        for (const m of mutations) {
          if (m?.type !== 'attributes') continue;
          const a = m.attributeName;
          if (a === 'data-theme' && !notifiedTheme) {
            notifiedTheme = true;
            onNonAriaAttrMutation(a);
          } else if (
            !notifiedLayout &&
            (a === 'data-side-panel-open' ||
              a === 'data-aux-pane-open' ||
              a === 'data-split-transition' ||
              a === 'hidden')
          ) {
            notifiedLayout = true;
            onNonAriaAttrMutation(a);
          }
          if (notifiedTheme && notifiedLayout) break;
        }
      }
      return;
    }
    let hasUrgent = false;
    let hasAttrMutation = false;
    let hasContentChildList = false;
    if (Array.isArray(mutations) && mutations.length > 0) {
      let hasRelevant = false;
      let childChecks = 0;
      for (const m of mutations) {
        /** @type {any} */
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
            if (hudManagerIsUrgentChildMutation(m, t)) hasUrgent = true;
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
          onNonAriaAttrMutation?.(attr);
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

    if (hasPendingTimer) {
      // 仅当新到紧急变更时抢占取消原有 60ms/140ms 慢定时器并缩短至 20ms。
      if (!hasUrgent) return;
      clearTimeout(manager.reconcileTimer);
      manager.reconcileTimer = null;
    }

    const delayMs = hasUrgent ? 20 : hasContentChildList && !hasAttrMutation ? 140 : 60;
    timerUrgent = hasUrgent;
    manager.reconcileTimer = setTimeout(() => {
      manager.reconcileTimer = null;
      timerUrgent = false;
      manager.checkRoute();
      if (manager.enabled && !manager.routeExcluded) {
        manager.reconcileMounts();
      }
    }, delayMs);
  });
  manager.mutationObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [...HUD_OBSERVED_ATTRIBUTES],
  });

  // 仅对根节点 (document.body / document.documentElement, subtree: false) 监听主题 class/style，避免流式光标/动画引发全子树回调风暴
  manager.themeObserver = new MutationObserver(() => {
    if (!manager.active || !manager.enabled) return;
    for (const inst of manager.instances.values()) {
      inst.markThemeDirty?.();
      inst.markGeometryDirty?.();
    }
    if (manager.reconcileTimer !== null) return;
    manager.reconcileTimer = setTimeout(() => {
      manager.reconcileTimer = null;
      manager.checkRoute();
      if (manager.enabled && !manager.routeExcluded) {
        manager.reconcileMounts();
      }
    }, 60);
  });
  try {
    manager.themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'style', 'hidden'],
    });
  } catch {}
  if (document.documentElement && typeof document.documentElement.nodeType === 'number') {
    try {
      manager.themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-theme', 'style', 'hidden'],
      });
    } catch {}
  }
  if (!manager.visibilityHandler && typeof document.addEventListener === 'function') {
    manager.visibilityHandler = () => {
      if (!manager.active || document.hidden === true) return;
      for (const inst of manager.instances.values()) {
        inst.markThemeDirty?.();
        inst.markGeometryDirty?.();
      }
      manager.checkRoute();
      if (manager.enabled && !manager.routeExcluded) {
        manager.reconcileMounts();
      }
    };
    document.addEventListener('visibilitychange', manager.visibilityHandler);
  }
}

export function hudManagerStartRouteTimer(manager, attachDomObservers) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  if (manager.routeTimer !== null && manager.routeTimer !== undefined) {
    clearInterval(manager.routeTimer);
    manager.routeTimer = null;
  }
  manager.lastRoutePathname = typeof window.location?.pathname === 'string' ? window.location.pathname : '';
  manager.lastSafetyReconcileAtMs = Date.now();
  manager.routeTimer = setInterval(() => {
    if (!manager.active) return;
    if (typeof document !== 'undefined' && document.hidden === true) return;
    if (!manager.mutationObserver && typeof document !== 'undefined' && document.body) {
      attachDomObservers();
      return;
    }
    const curPath = typeof window.location?.pathname === 'string' ? window.location.pathname : '';
    const pathChanged = curPath !== manager.lastRoutePathname;
    if (pathChanged) {
      manager.lastRoutePathname = curPath;
    }
    manager.checkRoute();
    if (!manager.enabled || manager.routeExcluded) return;
    let needsReconcile = pathChanged || manager.instances.size === 0;
    if (!needsReconcile) {
      for (const inst of manager.instances.values()) {
        if (!inst.host?.isConnected || !inst.targetComposer?.isConnected) {
          needsReconcile = true;
          break;
        }
      }
    }
    const nowMs = Date.now();
    if (!needsReconcile && nowMs - manager.lastSafetyReconcileAtMs >= 30_000) {
      needsReconcile = true;
      for (const inst of manager.instances.values()) {
        inst.markThemeDirty?.();
        inst.markGeometryDirty?.();
      }
    }
    if (needsReconcile) {
      manager.lastSafetyReconcileAtMs = nowMs;
      manager.reconcileMounts();
    }
  }, 2000);
  if (typeof manager.routeTimer?.unref === 'function') {
    manager.routeTimer.unref();
  }
}

export function hudManagerClearComposerObservers(manager) {
  for (const obs of manager.composerTextObservers.values()) {
    try {
      obs.disconnect();
    } catch {}
  }
  manager.composerTextObservers.clear();
  for (const entry of manager.composerContextRingObservers.values()) {
    try {
      entry?.obs?.disconnect?.();
    } catch {}
  }
  manager.composerContextRingObservers.clear();
}

export function hudManagerHandleContextRingMutations(manager, mutations, ownerSlotId) {
  if (!manager.active || !manager.enabled || manager.routeExcluded || !ownerSlotId) return;
  if (!Array.isArray(mutations) || mutations.length === 0) return;
  let hasContextRingWake = false;
  for (const m of mutations) {
    if (m?.type === 'attributes' && m.attributeName === 'stroke-dashoffset') {
      /** @type {any} */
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
  const lastAt = manager.lastContextWakeupAtBySlot.get(ownerSlotId) || 0;
  if (nowMs - lastAt >= 200) {
    manager.lastContextWakeupAtBySlot.set(ownerSlotId, nowMs);
    const inst = manager.instances.get(ownerSlotId);
    if (inst?.currentConvId) {
      if (typeof inst.requestSoftWake === 'function') {
        inst.requestSoftWake();
      } else {
        inst.requestRefresh?.({ softWake: true });
      }
    }
  }
}

export function hudManagerHandleComposerTextMutations(manager, mutations) {
  if (!manager.active || !manager.enabled || manager.routeExcluded || manager.reconcileTimer !== null) return;
  if (!Array.isArray(mutations) || mutations.length === 0) return;

  let hasRelevant = false;
  for (const m of mutations) {
    if (m?.type !== 'characterData') continue;
    /** @type {any} */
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

  manager.reconcileTimer = setTimeout(() => {
    manager.reconcileTimer = null;
    manager.checkRoute();
    if (manager.active && manager.enabled && !manager.routeExcluded) {
      manager.reconcileMounts();
    }
  }, 20);
}

export function hudManagerSyncComposerObservers(manager, composerToSlot) {
  const canObserve =
    typeof MutationObserver === 'function' && manager.active && manager.enabled && !manager.routeExcluded;
  const isMap = composerToSlot instanceof Map;
  for (const [composer, obs] of manager.composerTextObservers.entries()) {
    if (!canObserve || !composerToSlot.has(composer)) {
      try {
        obs.disconnect();
      } catch {}
      manager.composerTextObservers.delete(composer);
    }
  }
  for (const [composer, entry] of manager.composerContextRingObservers.entries()) {
    if (!canObserve || !composerToSlot.has(composer)) {
      try {
        entry?.obs?.disconnect?.();
      } catch {}
      manager.composerContextRingObservers.delete(composer);
    } else if (isMap) {
      entry.slotId = composerToSlot.get(composer) || entry.slotId;
    }
  }
  if (!canObserve) return;

  const entries = isMap
    ? [...composerToSlot.entries()]
    : [...composerToSlot].map((c) => [c, null]);
  for (const [composer, slotId] of entries) {
    const existingObs = manager.composerTextObservers.get(composer);
    const existingRing = manager.composerContextRingObservers.get(composer);
    // 合并每个 composer 的文本观察器与 context ring 属性观察器为单个 MutationObserver，将活跃观察器数减半
    if (!existingObs || (slotId && !existingRing)) {
      if (existingObs) {
        try {
          existingObs.disconnect();
        } catch {}
        manager.composerTextObservers.delete(composer);
      }
      const ringState = existingRing || (slotId ? { obs: null, slotId } : null);
      if (ringState && slotId) ringState.slotId = slotId;
      const unifiedObs = new MutationObserver((mutations) => {
        manager.handleComposerTextMutations(mutations);
        if (ringState?.slotId) {
          manager.handleComposerContextRingMutations(mutations, ringState.slotId);
        }
      });
      try {
        const observeOpts = ringState
          ? {
              characterData: true,
              attributes: true,
              attributeFilter: ['stroke-dashoffset'],
              subtree: true,
            }
          : { characterData: true, subtree: true };
        unifiedObs.observe(composer, observeOpts);
        manager.composerTextObservers.set(composer, unifiedObs);
        if (ringState) {
          manager.composerContextRingObservers.set(composer, ringState);
        }
      } catch {
        try {
          unifiedObs.disconnect();
        } catch {}
      }
    }
  }
}
