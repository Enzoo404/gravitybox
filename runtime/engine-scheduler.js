import {
  TRANSLATABLE_ATTRS,
  USER_CONTENT,
  USER_NAME_ROW,
  USER_NAME_LEAF,
  USER_NAMED_CONTROL_EXEMPT,
  BLOCKED_ROW_ACTION_PAIRS,
  PROTECTION_ATTR_SET,
  OBSERVER_ATTR_FILTER,
} from './engine-protection-rules.js';

/**
 * Antigravity 运行时 DOM 扫描调度器、增量对账器与 MutationObserver 控制器。
 * 在经典 IIFE 中位于 engine.js 之前加载。
 */

export function createEngineScheduler({
  nodeSlots,
  activeNodes,
  observed,
  inlineGroups,
  inlineGroupContainers,
  unsupportedInlineGroupReasons,
  unsupportedInlineGroupSet,
  ownedProjectMarkers,
  waiting,
  settingsWaiting,
  pending,
  protectionTokens,
  protectionToken,
  protectionChanged,
  matches,
  blocked,
  eligible,
  isRelativeTimeBadge,
  modelUiLabel,
  projectSelectorPlaceholderLabel,
  translatable,
  getValue,
  updateValue,
  inlineGroupEngine,
  uiHelpers,
  toastCtrl,
  staticProtectedObsSelector,
  getActive,
  getRouteExcluded,
  getLanguageMode,
  checkRoute,
  nextScanCount,
  refreshProjectNames,
  markProjectSearchDirty,
  isProjectSearchDirty,
  recordMaxSliceMs,
  onDictionaryToastShown,
}) {
  const QUEUE_LIMIT = 50000;
  const RECONCILE_BUDGET_MS = 4;
  const DEFAULT_FLUSH_BUDGET_MS = 8;
  const SETTINGS_FLUSH_BUDGET_MS = 24;
  const SETTINGS_CANDIDATE_SELECTOR = '[role="dialog"],[data-testid="settings-root"],[data-testid="settings-dialog"],[data-testid="settings-sidebar"],[data-testid="settings-main-scroller"]';
  const PLUGIN_CATALOG_ROUTE_RE = /^\/customizations(?:\/installed)?$/;
  const DIALOG_OR_ALERT_SELECTOR = '[role="dialog"],[role="alertdialog"]';
  const COMBOBOX_SIBLING_SELECTOR = '[contenteditable="true"][role="combobox"]';
  const INLINE_LEAF_TAGS = new Set(['SPAN', 'P', 'A', 'CODE', 'PRE', 'LI', 'STRONG', 'EM', 'B', 'I', 'SMALL', 'SVG', 'PATH', 'BR', 'HR']);

  let timer = null;
  let scanning = false;
  let requeueDocument = false;
  let dictionaryToastPending = false;
  let dictionaryToastLastAt = -Infinity;
  let reconcileRequested = false;
  let pruneRequested = false;
  let queueTrimmed = false;
  let droppedBatches = 0;
  let reconcileQueue = null;
  let reconcileChecks = 0;
  let reconcilePasses = 0;
  let lastPruneAt = 0;
  let updateGeneration = 0;
  let updateTimer = null;
  let observedTabHost = null;
  let observedTabChildren = new WeakSet();

  const settingsTabObserver = new MutationObserver(mutations => {
    if (!getActive() || getRouteExcluded()) return;
    let revealed = false;
    for (const mutation of mutations) {
      const target = /** @type {HTMLElement} */ (mutation.target);
      if (!target?.isConnected || target.style?.display === 'none') continue;
      const oldStyle = mutation.oldValue || '';
      if (!/\bdisplay\s*:\s*none\b/i.test(oldStyle)) continue;
      waiting.delete(target);
      settingsWaiting.add(target);
      revealed = true;
    }
    if (revealed && !scanning) flush();
  });

  function clearSettingsTabObserver() {
    if (observedTabHost !== null) {
      settingsTabObserver.disconnect();
      observedTabHost = null;
      observedTabChildren = new WeakSet();
    }
  }

  function syncSettingsTabObserver(tabHost) {
    if (!tabHost || !tabHost.isConnected) {
      clearSettingsTabObserver();
      return;
    }
    if (observedTabHost !== tabHost) {
      clearSettingsTabObserver();
      observedTabHost = tabHost;
    }
    for (const child of tabHost.children) {
      if (!observedTabChildren.has(child)) {
        observedTabChildren.add(child);
        settingsTabObserver.observe(child, { attributes: true, attributeFilter: ['style'], attributeOldValue: true });
      }
    }
  }

  const observerOptions = {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: OBSERVER_ATTR_FILTER,
  };

  function pushTree(node, scan = 0, queue = waiting) {
    if (!node?.isConnected) return;
    if (node.nodeType === Node.TEXT_NODE) { updateValue(node, '', scan); return; }
    if (![Node.ELEMENT_NODE, Node.DOCUMENT_NODE, Node.DOCUMENT_FRAGMENT_NODE].includes(node.nodeType)) return;
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (queue === settingsWaiting && node.style?.display === 'none') {
        waiting.add(node);
        return;
      }
      protectionTokens.set(node, protectionToken(node));
      for (const attr of TRANSLATABLE_ATTRS)
        if (node.hasAttribute(attr)) updateValue(node, attr, scan);
      const isConvoRow = matches(node, '[data-testid="conversation-row-sidebar"],[data-testid*="conversation-row"],a[href^="/c/"],a[href*="/c/"]');
      if (blocked(node, scan)) {
        if (isConvoRow) {
          for (const el of node.querySelectorAll('span,time,button,[role="button"]')) {
            const tag = el.tagName;
            if (tag === 'BUTTON' || el.getAttribute?.('role') === 'button') {
              queue.add(el);
            } else if (isRelativeTimeBadge(el)) {
              queue.add(el);
            }
          }
        }
        if (node.closest('[data-testid*="model"]')) for (const label of node.querySelectorAll('span,p,h1,h2,h3,h4,div')) if (modelUiLabel(label)) queue.add(label);
        if (matches(node, '[data-testid="project-selector-trigger"],[data-testid="project-selector-no-project"]')) {
          for (const label of node.querySelectorAll('span,div')) {
            if (projectSelectorPlaceholderLabel?.(label)) queue.add(label);
          }
        }
        if ((matches(node, USER_NAME_ROW) || matches(node, USER_NAME_LEAF)) && !node.closest(USER_CONTENT)) {
          for (const control of node.querySelectorAll(`button,[role="button"],a[href],label,[role="menuitem"],${USER_NAMED_CONTROL_EXEMPT}`)) {
            if (!blocked(control, scan)) queue.add(control);
          }
        }
        for (const [rowSel, actionSel] of BLOCKED_ROW_ACTION_PAIRS) {
          if (matches(node, rowSel)) {
            for (const action of node.querySelectorAll(actionSel)) {
              if (!blocked(action, scan)) queue.add(action);
            }
          }
        }
        return;
      }
      if (node.shadowRoot) { observe(node.shadowRoot); queue.add(node.shadowRoot); }
      if (inlineGroupEngine.tryTranslateInlineGroup(node, scan, queue)) return;
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) queue.add(node.childNodes[i]);
  }

  function reconcileRecords() {
    if (!reconcileQueue) { reconcilePasses++; reconcileQueue = { nodes: [...activeNodes], index: 0 }; }
    const queue = reconcileQueue;
    const scan = nextScanCount();
    if (queue.index === 0 && inlineGroupContainers.size) {
      refreshProjectNames(scan);
      for (const groupEl of [...inlineGroupContainers]) {
        if (!groupEl.isConnected) { inlineGroupContainers.delete(groupEl); continue; }
        if (!eligible(groupEl, scan)) inlineGroupEngine.invalidateInlineGroup(groupEl);
      }
    }
    const started = performance.now();
    while (queue.index < queue.nodes.length && performance.now() - started < RECONCILE_BUDGET_MS) {
      const node = queue.nodes[queue.index++];
      reconcileChecks++;
      if (!node.isConnected) { activeNodes.delete(node); continue; }
      const slots = nodeSlots.get(node);
      if (!slots?.size) { activeNodes.delete(node); continue; }
      for (const attr of [...slots.keys()]) if (!translatable(node, attr, scan)) updateValue(node, attr, scan);
    }
    if (queue.index >= queue.nodes.length) reconcileQueue = null;
    else if (timer === null) timer = setTimeout(flush, 0);
  }

  function pruneActiveNodes() {
    lastPruneAt = performance.now();
    uiHelpers?.pruneSettingsAndPlugins();
    if (!uiHelpers?.getSettingsPaneCache?.()?.tabHost?.isConnected) clearSettingsTabObserver();
    for (const ref of ownedProjectMarkers) if (!ref.deref()) ownedProjectMarkers.delete(ref);
    for (const node of activeNodes) if (!node.isConnected) activeNodes.delete(node);
    for (const el of inlineGroupContainers) if (!el.isConnected) inlineGroupContainers.delete(el);
    for (const el of unsupportedInlineGroupSet) if (!el.isConnected) { unsupportedInlineGroupSet.delete(el); unsupportedInlineGroupReasons.delete(el); }
  }

  function cleanup() {
    let reset = false;
    for (const root of observed) if (root !== document && !root.host?.isConnected) { observed.delete(root); reset = true; }
    if (reset) { observer.disconnect(); for (const root of observed) observer.observe(root, observerOptions); }
  }

  function schedule(node) {
    if (!getActive()) return;
    pending.add(node);
    if (timer === null && !scanning) timer = setTimeout(flush, 0);
  }

  function flush() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (!getActive()) return;
    checkRoute();
    if (getRouteExcluded()) {
      pending.clear(); waiting.clear(); settingsWaiting.clear();
      requeueDocument = false; scanning = false;
      return;
    }
    scanning = true;
    const flushStarted = performance.now();
    const scan = nextScanCount();
    refreshProjectNames(scan);
    const settingsPane = uiHelpers ? uiHelpers.systemSettingsPane() : null;
    const settingsPaneCache = uiHelpers?.getSettingsPaneCache?.() ?? null;
    const settingsRoot = settingsPane ? settingsPaneCache?.root : null;
    syncSettingsTabObserver(settingsPane ? settingsPaneCache?.tabHost ?? null : null);
    for (const node of pending) {
      if (settingsPane?.contains(node) || (settingsRoot?.contains(node) && node !== settingsRoot)) settingsWaiting.add(node);
      else {
        waiting.add(node);
        if (settingsPane && (node === settingsRoot || node.contains?.(settingsPane))) {
          for (const element of settingsPaneCache.chrome) settingsWaiting.add(element);
          settingsWaiting.add(settingsPane);
        }
      }
    }
    pending.clear();
    let work = 0;
    while ((settingsWaiting.size || waiting.size) && work < 5000) {
      const isSettingsQueue = settingsWaiting.size > 0;
      const budgetMs = isSettingsQueue ? SETTINGS_FLUSH_BUDGET_MS : DEFAULT_FLUSH_BUDGET_MS;
      if (performance.now() - flushStarted >= budgetMs) break;
      const queue = isSettingsQueue ? settingsWaiting : waiting;
      const node = queue.values().next().value;
      queue.delete(node);
      pushTree(node, scan, queue);
      work++;
    }
    scanning = false;
    if (waiting.size + settingsWaiting.size > QUEUE_LIMIT) {
      waiting.clear(); settingsWaiting.clear();
      requeueDocument = true;
      queueTrimmed = true;
      droppedBatches++;
    }
    if (waiting.size || settingsWaiting.size || pending.size || requeueDocument) {
      if (requeueDocument && !waiting.size && !settingsWaiting.size && !pending.size) { requeueDocument = false; schedule(document); }
      if (timer === null) timer = setTimeout(flush, 0);
    } else {
      requeueDocument = false;
      if (reconcileQueue || reconcileRequested) {
        reconcileRequested = false;
        pruneRequested = false;
        reconcileRecords();
      }
      cleanup();
      if (pruneRequested || performance.now() - lastPruneAt > 2000) {
        pruneRequested = false;
        pruneActiveNodes();
      }
      if (dictionaryToastPending) {
        dictionaryToastPending = false;
        if (getLanguageMode() === 'zh' && document.visibilityState === 'visible' && performance.now() - dictionaryToastLastAt > 2500) {
          dictionaryToastLastAt = performance.now();
          toastCtrl.showToast('GravityBox · 词典已同步更新', 1000);
          onDictionaryToastShown?.();
        }
      }
    }
    recordMaxSliceMs(performance.now() - flushStarted);
  }

  function removedMatchesCombobox(removed) {
    for (let i = 0; i < removed.length; i++) {
      const n = removed[i];
      if (n.nodeType !== Node.ELEMENT_NODE) continue;
      const el = /** @type {Element} */ (n);
      if (matches(el, COMBOBOX_SIBLING_SELECTOR)) return true;
      if (el.childElementCount > 0 && el.querySelector?.(COMBOBOX_SIBLING_SELECTOR)) return true;
    }
    return false;
  }

  function removedContainsTracked(removed) {
    for (let i = 0; i < removed.length; i++) {
      const n = removed[i];
      if (activeNodes.has(n) || inlineGroupContainers.has(n)) return true;
      if (n.nodeType === Node.ELEMENT_NODE) {
        const el = /** @type {Element} */ (n);
        if (
          el.hasAttribute('data-gravitybox-loc') ||
          (el.childElementCount > 0 && el.querySelector?.('[data-gravitybox-loc="1"]'))
        ) {
          return true;
        }
      }
    }
    return false;
  }

  const observer = new MutationObserver(mutations => {
    if (!scanning) checkRoute();
    if (getRouteExcluded()) return;
    let hasAdded = false;
    const staticProtectedMemo = new Map();
    for (const mutation of mutations) {
      /** @type {any} */
      const mTarget = mutation.target;
      const targetEl = mTarget.nodeType === Node.ELEMENT_NODE ? mTarget : mTarget.parentElement;
      let cachedProt = targetEl ? staticProtectedMemo.get(targetEl) : undefined;
      if (!cachedProt) {
        const staticRoot = targetEl?.closest?.(staticProtectedObsSelector) ?? null;
        const inStaticProtected = Boolean(
          staticRoot &&
          !targetEl.closest?.('[data-testid="conversation-row-sidebar"],[data-testid*="model"]')
        );
        cachedProt = { staticRoot, inStaticProtected };
        if (targetEl) staticProtectedMemo.set(targetEl, cachedProt);
      }
      const { staticRoot, inStaticProtected } = cachedProt;
      if (mutation.type === 'childList') {
        if (inStaticProtected) {
          const removed = mutation.removedNodes;
          for (let i = 0; i < removed.length; i++) {
            if (activeNodes.has(removed[i])) {
              reconcileRequested = true;
              break;
            }
          }
          if (!reconcileRequested && activeNodes.size > 0) {
            const added = mutation.addedNodes;
            for (let i = 0; i < added.length; i++) {
              const n = added[i];
              if (activeNodes.has(n)) {
                reconcileRequested = true;
                break;
              }
              if (n.nodeType === Node.ELEMENT_NODE) {
                const el = /** @type {Element} */ (n);
                if (
                  el.hasAttribute('data-gravitybox-loc') ||
                  (el.childElementCount > 0 && el.querySelector?.('[data-gravitybox-loc="1"]'))
                ) {
                  reconcileRequested = true;
                  break;
                }
              }
            }
          }
          continue;
        }
        for (const node of mutation.addedNodes) { pending.add(node); hasAdded = true; }
        if (mutation.removedNodes.length) {
          const spCache = uiHelpers?.getSettingsPaneCache?.();
          const settingsDisconnected = Boolean(spCache && (!spCache.root.isConnected || !spCache.pane.isConnected));
          if (settingsDisconnected) uiHelpers?.markSettingsLookupDirty();
          if (activeNodes.size > 0 || inlineGroupContainers.size > 0) {
            if (!reconcileRequested) {
              const needsFullReconcile =
                settingsDisconnected ||
                spCache !== null ||
                Boolean(targetEl?.closest?.(SETTINGS_CANDIDATE_SELECTOR)) ||
                PLUGIN_CATALOG_ROUTE_RE.test(location.pathname) ||
                Boolean(targetEl?.closest?.(DIALOG_OR_ALERT_SELECTOR)) ||
                inlineGroups.has(mTarget) ||
                removedMatchesCombobox(mutation.removedNodes);
              if (needsFullReconcile) {
                reconcileRequested = true;
              } else if (!pruneRequested && removedContainsTracked(mutation.removedNodes)) {
                pruneRequested = true;
              }
            }
          }
        }
        if (inlineGroups.has(mTarget)) inlineGroupEngine.refreshInlineGroup(mTarget, nextScanCount());
        if (!isProjectSearchDirty() && mTarget.nodeType === Node.ELEMENT_NODE && (matches(mTarget, '[data-testid="project-header"],[data-testid*="project-selector"]') || mTarget.closest('[data-testid="project-header"],[data-testid*="project-selector"]'))) {
          markProjectSearchDirty();
        }
      } else if (mutation.type === 'characterData') {
        if (inStaticProtected && !nodeSlots.has(mTarget)) continue;
        const slot = nodeSlots.get(mTarget)?.get('');
        const expected = getLanguageMode() === 'en' ? slot?.original : slot?.last;
        if (slot && getValue(mTarget, '') === expected) continue;
        pending.add(mTarget);
      } else {
        const attr = mutation.attributeName || '';
        const slot = nodeSlots.get(mTarget)?.get(attr);
        const expected = getLanguageMode() === 'en' ? slot?.original : slot?.last;
        if (slot && getValue(mTarget, attr) === expected) continue;
        if (attr === 'href' && mTarget.tagName !== 'A') continue;
        if (inStaticProtected && staticRoot !== mTarget && !nodeSlots.has(mTarget)) continue;
        if (PROTECTION_ATTR_SET.has(attr)) {
          if (attr === 'role' || attr === 'data-testid') {
            if (uiHelpers?.getSettingsPaneCache?.() !== null || targetEl?.closest?.(SETTINGS_CANDIDATE_SELECTOR) || targetEl?.getAttribute?.('role') === 'dialog') {
              uiHelpers?.markSettingsLookupDirty();
            }
          }
          if (!protectionChanged(mTarget)) continue;
          reconcileRequested = true;
        } else if (attr === 'aria-label' && (uiHelpers?.getSettingsPaneCache?.() !== null || targetEl?.getAttribute?.('role') === 'dialog' || targetEl?.closest?.(SETTINGS_CANDIDATE_SELECTOR))) {
          uiHelpers?.markSettingsLookupDirty();
        }
        pending.add(mTarget);
      }
    }
    let maybeSettings = uiHelpers?.getSettingsPaneCache?.() !== null;
    if (!maybeSettings && hasAdded) {
      for (const node of pending) {
        const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        if (!el) continue;
        if (el.closest?.(SETTINGS_CANDIDATE_SELECTOR)) {
          maybeSettings = true;
          break;
        }
        if (INLINE_LEAF_TAGS.has(el.tagName)) continue;
        if (
          (typeof el.childElementCount === 'number' ? el.childElementCount > 0 : Boolean(el.firstElementChild)) &&
          el.querySelector?.(SETTINGS_CANDIDATE_SELECTOR)
        ) {
          maybeSettings = true;
          break;
        }
      }
    }
    if (maybeSettings) uiHelpers?.markSettingsLookupDirty();
    const settingsPane = maybeSettings ? (uiHelpers ? uiHelpers.systemSettingsPane() : null) : null;
    const settingsRoot = settingsPane ? uiHelpers?.getSettingsPaneCache?.()?.root : null;
    const settingsContainer = settingsRoot || settingsPane;
    let settingsChanged = false;
    if (settingsContainer) {
      for (const node of pending) {
        if (settingsContainer.contains(node) || node.contains?.(settingsContainer)) {
          settingsChanged = true;
          break;
        }
      }
    }
    if ((settingsChanged || ((hasAdded || (pending.size > 0 && !reconcileRequested)) && pending.size <= 32)) && !scanning) {
      flush();
    } else if ((pending.size || reconcileRequested || pruneRequested) && timer === null && !scanning) {
      timer = setTimeout(flush, 0);
    }
  });

  function observe(root) {
    if (!observed.has(root)) {
      observed.add(root);
      observer.observe(root, observerOptions);
    }
  }

  function suspendForRouteExclusion() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    clearSettingsTabObserver();
    pending.clear();
    waiting.clear();
    settingsWaiting.clear();
    requeueDocument = false;
    reconcileRequested = false;
    pruneRequested = false;
    reconcileQueue = null;
  }

  function resumeFromRouteExclusion() {
    requeueDocument = true;
    schedule(document);
  }

  function startDictionaryUpdatePass() {
    dictionaryToastPending = true;
    const generation = ++updateGeneration;
    if (updateTimer !== null) { clearTimeout(updateTimer); updateTimer = null; }
    const groups = [...inlineGroupContainers];
    const nodes = [...activeNodes];
    let groupIndex = 0;
    let nodeIndex = 0;
    const updateSlice = () => {
      if (!getActive() || generation !== updateGeneration) return;
      updateTimer = null;
      const started = performance.now();
      const scan = nextScanCount();
      while (groupIndex < groups.length && performance.now() - started < 4) inlineGroupEngine.refreshInlineGroup(groups[groupIndex++], scan);
      while (nodeIndex < nodes.length && performance.now() - started < 4) {
        const node = nodes[nodeIndex++];
        if (!node.isConnected) { activeNodes.delete(node); continue; }
        const slots = nodeSlots.get(node);
        if (!slots) { activeNodes.delete(node); continue; }
        for (const attr of [...slots.keys()]) updateValue(node, attr, scan);
      }
      recordMaxSliceMs(performance.now() - started);
      if (generation !== updateGeneration) return;
      if (groupIndex < groups.length || nodeIndex < nodes.length) updateTimer = setTimeout(updateSlice, 0);
      else { requeueDocument = true; schedule(document); }
    };
    updateSlice();
  }

  function flushIfIdle() {
    if (!scanning) flush();
  }

  function disposeScheduler() {
    observer.disconnect();
    clearSettingsTabObserver();
    if (timer !== null) { clearTimeout(timer); timer = null; }
    reconcileQueue = null;
    ++updateGeneration;
    if (updateTimer !== null) { clearTimeout(updateTimer); updateTimer = null; }
    pending.clear();
    waiting.clear();
    settingsWaiting.clear();
  }

  function getStats() {
    return {
      reconcileChecks,
      reconcilePasses,
      reconcilePending: reconcileQueue ? reconcileQueue.nodes.length - reconcileQueue.index : 0,
      queueTrimmed,
      droppedBatches,
    };
  }

  return {
    observe,
    schedule,
    flush,
    flushIfIdle,
    suspendForRouteExclusion,
    resumeFromRouteExclusion,
    startDictionaryUpdatePass,
    disposeScheduler,
    getStats,
  };
}
