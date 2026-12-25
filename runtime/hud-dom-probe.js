import {
  ANTIGRAVITY_DOM_SELECTORS,
  NESTED_SUBPANE_SELECTOR,
  FLOATING_COMPOSER_SELECTOR,
  GLOBAL_MODEL_TRIGGER_SELECTOR,
  isSubpaneVisibleInDom,
  isNodeVisibleInDom,
  findVisibleOrFirstInDom,
  isInsideNestedSubpaneInDom,
  isInsideFloatingComposerInDom,
  pickNonNestedInDom,
} from './hud-dom-selectors.js';

export {
  resolveSubagentStateFromDom,
  resolveActivityPhaseFromDom,
} from './hud-dom-activity-probe.js';

/**
 * Antigravity DOM 探测适配器：
 * 基于 runtime/hud-dom-selectors.js 的官方选择器契约，完成分栏发现、Composer 定位、
 * 会话 UUID 解析、模型与上下文容量识别；子智能体状态与前台活动阶段探测位于
 * runtime/hud-dom-activity-probe.js 并由本模块重导出。
 */

export function discoverPaneViewsInDocument() {
  if (typeof document === 'undefined') return null;
  const found = [...document.querySelectorAll(ANTIGRAVITY_DOM_SELECTORS.pane.mainConversationView)];
  const subConvs = [
    ...document.querySelectorAll(ANTIGRAVITY_DOM_SELECTORS.pane.subpaneConversations),
  ];
  for (const subConv of subConvs) {
    const subpane =
      subConv.closest?.(ANTIGRAVITY_DOM_SELECTORS.pane.subpaneDropScope) || subConv.parentElement;
    if (!subpane || found.includes(subpane)) continue;
    if (isSubpaneVisibleInDom(subpane)) {
      found.push(subpane);
    }
  }
  if (found.length > 0) {
    return found;
  }
  const standaloneBoxes = [
    ...document.querySelectorAll(ANTIGRAVITY_DOM_SELECTORS.composer.inputBox),
  ].filter((box) => !isInsideFloatingComposerInDom(box));
  if (standaloneBoxes.length > 0) {
    return standaloneBoxes.map((box) => box.parentElement || box);
  }
  return null;
}

export function inferPaneContextFromDom(view, options = {}) {
  const viewTestId = view?.getAttribute?.('data-testid');
  const needsSubTabProbe =
    !options?.paneKind &&
    options?.isSubpane !== false &&
    viewTestId !== 'conversation-view' &&
    viewTestId !== 'side-question-tab-conversation' &&
    viewTestId !== 'subagent-tab-conversation';
  const btwNode = needsSubTabProbe
    ? findVisibleOrFirstInDom(view, ANTIGRAVITY_DOM_SELECTORS.pane.btwTabConv)
    : null;
  const subNode = needsSubTabProbe
    ? findVisibleOrFirstInDom(view, ANTIGRAVITY_DOM_SELECTORS.pane.subagentTabConv)
    : null;
  const activeSubTabKind =
    btwNode && isNodeVisibleInDom(btwNode, view)
      ? 'btw'
      : subNode && isNodeVisibleInDom(subNode, view)
      ? 'subagent'
      : btwNode
      ? 'btw'
      : subNode
      ? 'subagent'
      : null;
  const inferredPaneKind =
    options?.paneKind ||
    (options?.isSubpane === false
      ? 'main'
      : viewTestId === 'conversation-view'
      ? 'main'
      : viewTestId === 'side-question-tab-conversation'
      ? 'btw'
      : viewTestId === 'subagent-tab-conversation'
      ? 'subagent'
      : activeSubTabKind
      ? activeSubTabKind
      : viewTestId === 'side-question-tab-content'
      ? 'btw'
      : viewTestId === 'subagent-tab-content'
      ? 'subagent'
      : view?.getAttribute?.('data-media-drop-scope') === 'subpane'
      ? 'subagent'
      : options?.isSubpane
      ? 'subagent'
      : 'main');
  const isSubpane =
    typeof options?.isSubpane === 'boolean' ? options.isSubpane : inferredPaneKind !== 'main';
  const isBtwPane = inferredPaneKind === 'btw';
  const isSubagentPane = isSubpane && !isBtwPane;
  return { paneKind: inferredPaneKind, isSubpane, isBtwPane, isSubagentPane };
}

export function collectDomSubagentIdsFromDom(scopedView = null, mainPaneCount = 1) {
  const ids = new Set();
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const useScopedOnly = Boolean(scopedView && mainPaneCount > 1);
  if (!useScopedOnly) {
    const loc =
      typeof window !== 'undefined' && window.location
        ? window.location
        : globalThis.window?.location;
    if (loc && typeof loc.search === 'string' && loc.search.includes('subagent_convo__')) {
      const matches = loc.search.matchAll(/subagent_convo__([0-9a-f-]{36})/gi);
      for (const m of matches) {
        if (m[1] && uuidRe.test(m[1])) ids.add(m[1].toLowerCase());
      }
    }
  }
  const queryRoot =
    useScopedOnly && typeof scopedView.querySelectorAll === 'function'
      ? scopedView
      : !useScopedOnly && typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
      ? document
      : null;
  if (queryRoot) {
    const nodes = queryRoot.querySelectorAll(ANTIGRAVITY_DOM_SELECTORS.subagent.domIdentityNodes);
    if (nodes && typeof nodes.forEach === 'function') {
      nodes.forEach((n) => {
        if (typeof n?.closest === 'function') {
          const btwAncestor = n.closest(ANTIGRAVITY_DOM_SELECTORS.pane.btwTabBoundary);
          if (btwAncestor && btwAncestor !== scopedView) return;
        }
        const cid = n.getAttribute?.('data-cascade-id') || '';
        if (uuidRe.test(cid)) ids.add(cid.toLowerCase());
        const rawId = n.getAttribute?.('id') || '';
        if (rawId.startsWith('subagentView-')) {
          const sub = rawId.slice('subagentView-'.length);
          if (uuidRe.test(sub)) ids.add(sub.toLowerCase());
        }
      });
    }
  }
  return [...ids];
}

function isUsableComposerNode(el, view) {
  if (!el || el.isConnected === false) return false;
  if (isInsideFloatingComposerInDom(el)) return false;
  return isNodeVisibleInDom(el, view);
}

export function pickComposerCandidateFromDom(view, selector) {
  if (!view || typeof view.querySelector !== 'function') return null;
  const isMainConv = view.getAttribute?.('data-testid') === 'conversation-view';
  if (typeof view.querySelectorAll !== 'function') {
    const el = view.querySelector(selector);
    if (!isUsableComposerNode(el, view)) return null;
    if (isMainConv && isInsideNestedSubpaneInDom(view, el)) return null;
    return el;
  }
  const matches = view.querySelectorAll(selector);
  if (!matches) return null;
  const list = typeof matches[Symbol.iterator] === 'function' ? [...matches] : Array.from(matches);
  for (const el of list) {
    if (!isUsableComposerNode(el, view)) continue;
    if (isMainConv && isInsideNestedSubpaneInDom(view, el)) continue;
    return el;
  }
  return null;
}

export function resolveComposerElementFromDom(view) {
  if (!view || typeof view.querySelector !== 'function') return null;
  const cs = ANTIGRAVITY_DOM_SELECTORS.composer;
  return (
    pickComposerCandidateFromDom(view, cs.directSurfaceComposer) ||
    pickComposerCandidateFromDom(view, cs.nestedSurfaceComposer) ||
    pickComposerCandidateFromDom(view, cs.surfaceComposer) ||
    pickComposerCandidateFromDom(view, cs.inputBox) ||
    (isUsableComposerNode(view, null) && view.matches?.(cs.inputBox) ? view : null)
  );
}

/**
 * 精确解析每个分栏对应的会话 UUID：
 * 1. data-conversation-id 属性
 * 2. 分栏自身携带的非默认 data-cascade-id（修复双分栏下被 window.location 覆盖的缺陷）
 * 3. 分栏内部 /c/<uuid> 锚点
 * 4. 单栏模式下回退至 window.location.pathname 中的 /c/<uuid>
 */
export function resolveConversationIdFromDom(view, rawCascadeId, totalViews = 1, isSubpane = null) {
  const viewTestId = view?.getAttribute?.('data-testid');
  const subpaneDetected = isSubpane !== null
    ? Boolean(isSubpane)
    : Boolean(
        view?.getAttribute?.('data-media-drop-scope') === 'subpane' ||
        viewTestId === 'subagent-tab-conversation' ||
        viewTestId === 'subagent-tab-content' ||
        viewTestId === 'side-question-tab-conversation' ||
        viewTestId === 'side-question-tab-content' ||
        (viewTestId !== 'conversation-view' &&
          findVisibleOrFirstInDom(view, ANTIGRAVITY_DOM_SELECTORS.pane.subpaneConversations))
      );
  const allowUrl = totalViews === 1 && !subpaneDetected;
  if (view && typeof view.getAttribute === 'function') {
    const directId = view.getAttribute('data-conversation-id');
    if (directId && directId !== 'conversation') return directId;
  }
  const effectiveCascadeId =
    rawCascadeId ||
    view?.getAttribute?.('data-cascade-id') ||
    (viewTestId !== 'conversation-view'
      ? findVisibleOrFirstInDom(
          view,
          ANTIGRAVITY_DOM_SELECTORS.pane.subpaneConversationsBtwFirst
        )?.getAttribute?.('data-cascade-id')
      : null) ||
    null;
  if (
    effectiveCascadeId &&
    effectiveCascadeId !== 'conversation' &&
    effectiveCascadeId !== 'default' &&
    !effectiveCascadeId.startsWith('fallback-pane-') &&
    !effectiveCascadeId.startsWith('pane-')
  ) {
    const loc =
      typeof window !== 'undefined' && window.location
        ? window.location
        : globalThis.window?.location;
    const urlMatch =
      allowUrl && loc && typeof loc.pathname === 'string'
        ? loc.pathname.match(/\/c\/([a-zA-Z0-9_-]+)/)
        : null;
    if (urlMatch && urlMatch[1] && urlMatch[1] !== '_new' && !/^[0-9a-f-]{36}$/i.test(effectiveCascadeId)) {
      return urlMatch[1];
    }
    return effectiveCascadeId;
  }
  if (view && typeof view.querySelector === 'function') {
    const anchor = pickNonNestedInDom(view, ANTIGRAVITY_DOM_SELECTORS.pane.conversationHeaderLink);
    if (anchor) {
      const href = anchor.getAttribute?.('href') || anchor.href || '';
      const match = String(href).match(/\/c\/([a-zA-Z0-9_-]+)/);
      if (match && match[1] && match[1] !== '_new') return match[1];
    }
  }
  if (allowUrl) {
    const loc =
      typeof window !== 'undefined' && window.location
        ? window.location
        : globalThis.window?.location;
    if (loc && typeof loc.pathname === 'string') {
      const urlMatch = loc.pathname.match(/\/c\/([a-zA-Z0-9_-]+)/);
      if (urlMatch && urlMatch[1] && urlMatch[1] !== '_new') return urlMatch[1];
    }
  }
  return totalViews > 1 ? null : 'default';
}

export function parseContextWindowTokensValue(raw) {
  if (typeof raw === 'number') {
    const rounded = Math.round(raw);
    return Number.isSafeInteger(rounded) && rounded >= 4096 && rounded <= 10_000_000 ? rounded : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/,/g, '');
  if (!cleaned) return undefined;
  const match = cleaned.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?(?:\s*(?:tok|tokens))?$/);
  if (!match) return undefined;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = (match[2] || '').toLowerCase();
  const mult = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
  const tokens = Math.round(num * mult);
  return Number.isSafeInteger(tokens) && tokens >= 4096 && tokens <= 10_000_000 ? tokens : undefined;
}

export function findGlobalNonSubpaneModelTriggerInDom() {
  if (typeof document === 'undefined') return null;
  if (typeof document.querySelectorAll === 'function') {
    const matches = document.querySelectorAll(GLOBAL_MODEL_TRIGGER_SELECTOR);
    if (matches) {
      const list =
        typeof matches[Symbol.iterator] === 'function' ? [...matches] : Array.from(matches);
      for (const el of list) {
        if (!el) continue;
        if (
          typeof el.closest === 'function' &&
          (el.closest(NESTED_SUBPANE_SELECTOR) || el.closest(FLOATING_COMPOSER_SELECTOR))
        ) {
          continue;
        }
        return el;
      }
      return null;
    }
  }
  const fallback =
    typeof document.querySelector === 'function'
      ? document.querySelector(GLOBAL_MODEL_TRIGGER_SELECTOR)
      : null;
  if (
    fallback &&
    typeof fallback.closest === 'function' &&
    (fallback.closest(NESTED_SUBPANE_SELECTOR) || fallback.closest(FLOATING_COMPOSER_SELECTOR))
  ) {
    return null;
  }
  return fallback;
}

export function findModelSelectorTriggerFromDom(view, totalViews = 1) {
  if (!view || typeof view.querySelector !== 'function') return null;
  const ms = ANTIGRAVITY_DOM_SELECTORS.model;
  const localTrigger =
    pickNonNestedInDom(view, ms.triggerTestId) ||
    pickNonNestedInDom(view, ms.triggerClass) ||
    pickNonNestedInDom(view, ms.triggerFallbackButton);
  if (localTrigger) return localTrigger;
  if (totalViews === 1 && typeof document !== 'undefined') {
    return findGlobalNonSubpaneModelTriggerInDom();
  }
  return null;
}

export function resolveActiveModelCapacityFromDom(view, totalViews = 1) {
  const trigger = findModelSelectorTriggerFromDom(view, totalViews);
  if (!trigger || typeof trigger.getAttribute !== 'function') return undefined;
  const raw = trigger.getAttribute('data-context-window');
  return parseContextWindowTokensValue(raw);
}

export function resolveActiveModelFromDom(view, totalViews = 1) {
  if (!view || typeof view.querySelector !== 'function') return '';
  const isMainConv = view.getAttribute?.('data-testid') === 'conversation-view';
  const ms = ANTIGRAVITY_DOM_SELECTORS.model;
  const localTrigger =
    pickNonNestedInDom(view, ms.triggerTestId) ||
    pickNonNestedInDom(view, ms.triggerClass) ||
    pickNonNestedInDom(view, ms.triggerFallbackButton);

  const extractFromTrigger = (trigger) => {
    if (!trigger) return null;
    const dataModel =
      trigger.getAttribute?.('data-model-id') || trigger.getAttribute?.('data-value');
    if (dataModel && dataModel.trim()) return dataModel.trim();

    // 2.43.1+ 提供专用模型名子节点，优先读取以避免流式期 aria-label 附带说明尾句干扰
    const labelNode =
      typeof trigger.querySelector === 'function' ? trigger.querySelector(ms.triggerLabel) : null;
    const labelText = (labelNode?.textContent || '').replace(/\s+/g, ' ').trim();
    if (labelText && !/^(Model|模型|Select model|选择模型)$/i.test(labelText)) {
      return labelText;
    }

    const aria = trigger.getAttribute?.('aria-label') || trigger.getAttribute?.('title') || '';
    const ariaMatch = aria.match(/(?:current:|当前[：:])\s*(.+)$/i);
    if (ariaMatch && ariaMatch[1]) {
      // 剥离 2.43.1+ 流式期追加的说明句（如 ". Applies to /btw..." / ". 适用于 /btw..."），保留版本号小数点（如 5.5 / 3.8）
      const cleanedAria = ariaMatch[1]
        .replace(/(?:\.\s+.*|。.*|\.$)$/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleanedAria) return cleanedAria;
    }

    const text = (trigger.textContent || '').replace(/\s+/g, ' ').trim();
    if (text && !/^(Model|模型|Select model|选择模型)$/i.test(text)) {
      return text;
    }
    return null;
  };

  const localModel = extractFromTrigger(localTrigger);
  if (localModel) return localModel;

  // 优先扫描当前分栏内部的工具栏模型按钮，避免双分栏/子分栏被全局 document 覆盖
  if (typeof view.querySelectorAll === 'function') {
    const buttons = view.querySelectorAll(ANTIGRAVITY_DOM_SELECTORS.composer.toolbarButtons);
    if (buttons && typeof buttons.forEach === 'function') {
      let matchedModel = null;
      buttons.forEach((btn) => {
        if (matchedModel) return;
        if (isMainConv && isInsideNestedSubpaneInDom(view, btn)) return;
        if (isInsideFloatingComposerInDom(btn)) return;
        if (
          typeof btn?.closest === 'function' &&
          btn.closest(ANTIGRAVITY_DOM_SELECTORS.composer.attachmentChipBoundary)
        ) {
          return;
        }
        const attrCandidate = extractFromTrigger(
          btn.hasAttribute?.('data-model-id') ||
            btn.hasAttribute?.('data-context-window') ||
            /(?:Select model|选择模型)/i.test(btn.getAttribute?.('aria-label') || '')
            ? btn
            : null
        );
        if (attrCandidate) {
          matchedModel = attrCandidate;
          return;
        }
        const t = (btn.textContent || '').replace(/\s+/g, ' ').trim();
        if (/\b(?:Orchestrator|Gemini|Claude|GPT|o1|o3|o4)\b|编排器/i.test(t)) {
          matchedModel = t;
        }
      });
      if (matchedModel) return matchedModel;
    }
  }

  if (totalViews === 1 && typeof document !== 'undefined') {
    const globalTrigger = findGlobalNonSubpaneModelTriggerInDom();
    const globalModel = extractFromTrigger(globalTrigger);
    if (globalModel) return globalModel;
  }

  return '';
}
