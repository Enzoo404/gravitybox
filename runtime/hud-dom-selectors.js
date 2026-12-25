/**
 * Antigravity 官方前端 DOM 防腐契约层 (DOM Selector Manifest & Scope Guards)。
 *
 * 将全部依赖官方 Antigravity 前端 DOM 结构的选择器、data-testid 集合、属性白名单与
 * 可见性/嵌套边界守卫集中收口于此；上游版本调整 DOM 结构时只需维护本文件并复跑 DOM 契约测试。
 */

export const RESTRICTED_HUD_ROUTE =
  /^\/(?:onboarding|oauth|auth|login|sign-in|api|browser|preview)(?:\/|$)/i;

export const NON_RUNNING_AGENT_STATUS_TESTIDS = new Set([
  'agent-status-done',
  'agent-status-killed',
  'agent-status-canceled',
  'agent-status-error',
  'agent-status-failed',
  'agent-status-waiting',
  'agent-status-blocked',
  'agent-status-paused',
]);

export const NON_RUNNING_AGENT_STATUS_SELECTOR = [...NON_RUNNING_AGENT_STATUS_TESTIDS]
  .map((id) => `[data-testid="${id}"]`)
  .join(', ');

export const NON_RUNNING_AGENT_DOT_STATE_RE =
  /^(?:idle|done|completed|paused|stopped|error|failed|canceled|cancelled|killed|inactive|none|false|0|waiting|standing[\s_-]*by|blocked|needs[\s_-]*(?:you|attention|approval|input))$/i;

/** 2.34.0+ 子智能体分栏与 BTW 侧边提问分栏嵌套边界 */
export const NESTED_SUBPANE_SELECTOR =
  '[data-media-drop-scope="subpane"], [data-testid="subagent-tab-conversation"], [data-testid="subagent-tab-content"], [data-testid="side-question-tab-conversation"], [data-testid="side-question-tab-content"]';

/** 2.36.0+ 浮动输入宿主隔离边界 */
export const FLOATING_COMPOSER_SELECTOR =
  '[data-testid="aux-pane-floating-composer"], [data-testid="aux-pane-floating-composer-host"]';

/** 2.34.0+ BTW 侧边提问分栏顶部操作按钮（非前台主会话停止按钮） */
export const SIDE_QUESTION_HEADER_BUTTON_TESTIDS = new Set([
  'side-question-tab-stop',
  'side-question-tab-promote',
  'side-question-tab-delete',
]);

export const URGENT_CHILD_MUTATION_SELECTOR =
  '.surface-composer, .model-selector, [data-testid="agent-input-box"], [data-testid="conversation-view"], [data-testid="subagent-tab-conversation"], [data-testid="subagent-tab-content"], [data-testid="side-question-tab-conversation"], [data-testid="side-question-tab-content"], [data-media-drop-scope="subpane"], [data-testid="input-cancel-button"], [data-testid="agent-loading"], [data-testid="ephemeral-tool-status"], [data-testid="idle-status-text"], [data-testid="model-selector-trigger"], [data-testid="running-subagent-steps-toggle"], [data-testid="running-subagent-browser-steps"], [data-testid="browser-subagent-thinking"], [data-cascade-id], [data-conversation-id], [data-subagent-id]';

export const URGENT_TARGET_ANCESTOR_SELECTOR =
  '.surface-composer, .model-selector, [data-testid="agent-input-box"], [data-testid="model-selector-trigger"], [data-testid="idle-status-text"], [data-testid="ephemeral-tool-status"], [data-testid="agent-loading"]';

export const GLOBAL_MODEL_TRIGGER_SELECTOR =
  '[data-testid="model-selector-trigger"], .model-selector, button[data-context-window], button[aria-label*="Select model"], button[aria-label*="选择模型"]';

/** 收口全部语义分组选择器，供 hud-dom-probe.js 与 hud-manager.js 统一引用 */
export const ANTIGRAVITY_DOM_SELECTORS = Object.freeze({
  pane: Object.freeze({
    mainConversationView: '[data-testid="conversation-view"]',
    subpaneDropScope: '[data-media-drop-scope="subpane"]',
    subpaneConversations:
      '[data-testid="subagent-tab-conversation"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]',
    subpaneConversationsBtwFirst:
      '[data-testid="side-question-tab-conversation"][data-cascade-id], [data-testid="subagent-tab-conversation"][data-cascade-id]',
    subpaneTabBoundary:
      '[data-testid="subagent-tab-conversation"], [data-testid="side-question-tab-conversation"]',
    subagentTabConv: '[data-testid="subagent-tab-conversation"]',
    subagentTabConvWithCascade: '[data-testid="subagent-tab-conversation"][data-cascade-id]',
    btwTabConv: '[data-testid="side-question-tab-conversation"]',
    btwTabConvWithCascade: '[data-testid="side-question-tab-conversation"][data-cascade-id]',
    btwTabBoundary:
      '[data-testid="side-question-tab-content"], [data-testid="side-question-tab-conversation"]',
    conversationHeaderLink:
      '[data-testid="conversation-header"] a[href*="/c/"], a[data-conversation-link][href*="/c/"]',
  }),
  composer: Object.freeze({
    inputBox: '[data-testid="agent-input-box"]',
    directSurfaceComposer: '[data-testid="agent-input-box"] > .surface-composer',
    nestedSurfaceComposer: '[data-testid="agent-input-box"] .surface-composer',
    surfaceComposer: '.surface-composer',
    editableControl: '[contenteditable="true"], textarea, input',
    toolbarButtons: '.surface-composer button, [data-testid="agent-input-box"] button',
    attachmentChipBoundary:
      '[data-testid*="attachment"], [data-testid*="file-chip"], [data-testid*="context-chip"], [data-testid="attached-context-pill"], [data-testid*="mention-chip"], [data-testid="entity-pill"], [data-testid="user-message-document-chip"], [data-testid="comment-pill"], .chat-mention-chip',
    popupOverlayBoundary: '[role="menu"], [role="listbox"], [role="dialog"], [data-select-popup]',
  }),
  model: Object.freeze({
    triggerTestId: '[data-testid="model-selector-trigger"]',
    triggerLabel: '[data-testid="model-selector-trigger-label"]',
    triggerClass: '.model-selector',
    triggerFallbackButton:
      'button[data-context-window], button[data-model-id], button[aria-label*="Select model"], button[aria-label*="选择模型"]',
    composerMutationTrigger:
      'button, [role="button"], .model-selector, [data-testid="model-selector-trigger"]',
  }),
  subagent: Object.freeze({
    domIdentityNodes:
      '[data-testid="subagent-tab-conversation"][data-cascade-id], [id^="subagentView-"]',
    idleStatusText: '[data-testid="idle-status-text"]',
    activeMarkers:
      '[data-testid="running-subagent-steps-toggle"], [data-testid="running-subagent-browser-steps"], [data-testid="browser-subagent-thinking"]',
    activeContainer:
      '[data-testid="browser-subagent-row"], [id^="subagentView-"], [data-cascade-id]',
    browserSubagentThinking: '[data-testid="browser-subagent-thinking"]',
    runningStepsNodes:
      '[data-testid="running-subagent-steps-toggle"], [data-testid="running-subagent-browser-steps"]',
    openSubagentRefs:
      '[aria-label^="Open Subagent:"], [aria-label^="打开子智能体："], [aria-label^="打开子智能体:"], [aria-label^="打开子代理："], [aria-label^="打开子代理:"], [aria-label^="打开代理："], [aria-label^="打开代理:"]',
    permissionSource: '[data-testid="subagent-permission-source"]',
    refOwner: '[data-testid="browser-subagent-row"], [id^="subagentView-"]',
    toolCallCards:
      '[data-testid="tool-call"], [data-testid="tool-invocation"], [data-testid*="subagent-card"], [data-testid="browser-subagent-row"]',
    toolCardHeader: '[data-testid*="tool-name"], [data-testid*="header"], summary, header, button',
    loadingSpinners:
      '.animate-spin, .codicon-loading, .spinner, [data-testid="status-loading-spinner"], [data-state="running"]',
    refLoadingSpinners:
      '[data-testid="status-loading-spinner"], .animate-spin, .codicon-loading, .spinner',
    unreadDot: '[data-testid="status-unread-dot"]',
    agentStateDot: '[data-agent-state-dot]',
  }),
  activity: Object.freeze({
    foregroundTurnSignals:
      '[data-testid="input-cancel-button"], [data-testid="agent-loading"], [data-state="streaming"], [data-streaming="true"]',
    nestedNonForegroundCards:
      '[data-testid*="subagent-card"], [data-testid="browser-subagent-row"], [data-testid="tool-call"], [data-testid="tool-invocation"], [data-testid="running-items-card"], [data-testid="idle-status-text"]',
    embeddedNonForegroundCards:
      '[aria-label^="Open Subagent:"], [aria-label^="打开子智能体："], [aria-label^="打开子智能体:"], [aria-label^="打开子代理："], [aria-label^="打开子代理:"], [aria-label^="打开代理："], [aria-label^="打开代理:"], [data-testid*="subagent-card"], [data-testid="browser-subagent-row"], [data-testid="running-items-card"], [data-testid="idle-status-text"]',
    ephemeralToolStatus: '[data-testid="ephemeral-tool-status"]',
    statusLoadingSpinner: '[data-testid="status-loading-spinner"]',
    shimmerText: '.animate-shimmer-text',
    interactiveButtons: 'button, [role="button"]',
  }),
  observer: Object.freeze({
    ariaRelevantMatches:
      '.surface-composer, .model-selector, .animate-shimmer-text, .animate-spin, .codicon-loading, .spinner',
    ariaRelevantAncestors:
      '[data-testid="idle-status-text"], [data-testid="ephemeral-tool-status"], [data-testid="agent-loading"], [data-testid="model-selector-trigger"], .surface-composer',
    contextRingSpinnerBoundary:
      '.animate-spin, .codicon-loading, .spinner, [data-testid="status-loading-spinner"]',
    contextRingScopeBoundary:
      '.surface-composer, [data-testid="agent-input-box"], [data-testid*="context"]',
  }),
  layout: Object.freeze({
    paneResizeBoundary:
      '[data-testid="conversation-view"], [data-media-drop-scope="subpane"], [data-testid="subagent-tab-content"], [data-testid="side-question-tab-content"]',
    popoverPaneBoundary:
      '[data-testid="conversation-view"], [data-media-drop-scope="subpane"], [data-testid="subagent-tab-conversation"], [data-testid="subagent-tab-content"], [data-testid="side-question-tab-conversation"], [data-testid="side-question-tab-content"]',
    overviewPanelHost: '[data-testid="overview-panel-host"]',
    splitRoot: '[data-split-root="true"]',
  }),
});

export const HUD_OBSERVED_ATTRIBUTES = Object.freeze([
  'data-cascade-id',
  'data-conversation-id',
  'data-context-window',
  'data-model-id',
  'data-state',
  'data-streaming',
  'data-testid',
  'data-theme',
  'data-subagent-id',
  'data-agent-state',
  'data-agent-state-dot',
  'data-side-panel-open',
  'data-aux-pane-open',
  'data-split-transition',
  'aria-label',
  'hidden',
]);

export function isSubpaneVisibleInDom(subpane) {
  if (!subpane || typeof subpane.getBoundingClientRect !== 'function') return false;
  const win = typeof window !== 'undefined' ? window : globalThis.window;
  const vw = Number(win?.innerWidth) || 0;
  if (win && typeof win.getComputedStyle === 'function') {
    try {
      const cs = win.getComputedStyle(subpane);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') {
        return false;
      }
    } catch {}
  }
  const rect = subpane.getBoundingClientRect();
  if (!rect || rect.width < 120 || rect.height < 120) return false;
  if (vw > 0 && (rect.left >= vw - 8 || rect.right <= 8)) return false;
  return true;
}

export function isNodeVisibleInDom(el, stopAt = null, visibilityCache = null) {
  if (!el) return false;
  if (visibilityCache && visibilityCache.has(el)) {
    return Boolean(visibilityCache.get(el));
  }
  const win = typeof window !== 'undefined' ? window : globalThis.window;
  const visited = visibilityCache ? [] : null;
  let cursor = el;
  let depth = 0;
  let visible = true;
  while (cursor && cursor !== stopAt && depth++ < 8) {
    if (visibilityCache && visibilityCache.has(cursor)) {
      visible = Boolean(visibilityCache.get(cursor));
      break;
    }
    if (visited) visited.push(cursor);
    if (cursor.hasAttribute?.('hidden')) {
      visible = false;
      break;
    }
    if (cursor.style?.display === 'none' || cursor.style?.visibility === 'hidden') {
      visible = false;
      break;
    }
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const cs = win.getComputedStyle(cursor);
        if (cs?.display === 'none' || cs?.visibility === 'hidden') {
          visible = false;
          break;
        }
      } catch {}
    }
    cursor = cursor.parentElement || null;
  }
  if (visited && visibilityCache) {
    // Only cache when we walked to a definitive hidden node or reached stopAt/root (depth < 8).
    if (!visible) {
      for (const n of visited) visibilityCache.set(n, false);
    } else if (!cursor || cursor === stopAt || visibilityCache.has(cursor)) {
      for (const n of visited) visibilityCache.set(n, true);
    } else {
      visibilityCache.set(el, true);
    }
  }
  return visible;
}

export function findVisibleOrFirstInDom(root, selector) {
  if (!root) return null;
  if (typeof root.querySelectorAll === 'function') {
    const matches = root.querySelectorAll(selector);
    if (matches) {
      const list =
        typeof matches[Symbol.iterator] === 'function' ? [...matches] : Array.from(matches);
      let first = null;
      for (const el of list) {
        if (!el) continue;
        if (!first) first = el;
        if (isNodeVisibleInDom(el, root)) return el;
      }
      if (first) return first;
    }
  }
  return typeof root.querySelector === 'function' ? root.querySelector(selector) : null;
}

export function isInsideNestedSubpaneInDom(view, node) {
  if (!node || typeof node.closest !== 'function') return false;
  const nested = node.closest(NESTED_SUBPANE_SELECTOR);
  return Boolean(nested && nested !== view);
}

export function isInsideFloatingComposerInDom(node) {
  if (!node || typeof node.closest !== 'function') return false;
  return Boolean(node.closest(FLOATING_COMPOSER_SELECTOR));
}

export function pickNonNestedInDom(view, selector) {
  if (!view || typeof view.querySelector !== 'function') return null;
  const isMainConv = view.getAttribute?.('data-testid') === 'conversation-view';
  if (!isMainConv) {
    if (typeof view.querySelectorAll !== 'function') {
      const single = view.querySelector(selector);
      return single && !isInsideFloatingComposerInDom(single) ? single : null;
    }
    const matches = view.querySelectorAll(selector);
    if (!matches) return null;
    const list = typeof matches[Symbol.iterator] === 'function' ? [...matches] : Array.from(matches);
    let firstEligible = null;
    for (const el of list) {
      if (!el || isInsideFloatingComposerInDom(el)) continue;
      if (!firstEligible) firstEligible = el;
      if (isNodeVisibleInDom(el, view)) return el;
    }
    return firstEligible;
  }
  if (typeof view.querySelectorAll !== 'function') {
    const single = view.querySelector(selector);
    return single && !isInsideFloatingComposerInDom(single) ? single : null;
  }
  const matches = view.querySelectorAll(selector);
  if (!matches) return null;
  const list = typeof matches[Symbol.iterator] === 'function' ? [...matches] : Array.from(matches);
  for (const el of list) {
    if (!el) continue;
    if (isInsideNestedSubpaneInDom(view, el)) continue;
    if (isInsideFloatingComposerInDom(el)) continue;
    return el;
  }
  return null;
}
