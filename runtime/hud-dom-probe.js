import {
  ANTIGRAVITY_DOM_SELECTORS,
  NON_RUNNING_AGENT_STATUS_TESTIDS,
  NON_RUNNING_AGENT_STATUS_SELECTOR,
  NON_RUNNING_AGENT_DOT_STATE_RE,
  NESTED_SUBPANE_SELECTOR,
  FLOATING_COMPOSER_SELECTOR,
  SIDE_QUESTION_HEADER_BUTTON_TESTIDS,
  GLOBAL_MODEL_TRIGGER_SELECTOR,
  isSubpaneVisibleInDom,
  isNodeVisibleInDom,
  findVisibleOrFirstInDom,
  isInsideNestedSubpaneInDom,
  isInsideFloatingComposerInDom,
  pickNonNestedInDom,
} from './hud-dom-selectors.js';

/**
 * Antigravity DOM 探测适配器：
 * 基于 runtime/hud-dom-selectors.js 的官方选择器契约，完成分栏发现、Composer 定位、
 * 会话 UUID 解析、模型与上下文容量识别、子智能体状态与前台活动阶段探测。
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

    const aria = trigger.getAttribute?.('aria-label') || trigger.getAttribute?.('title') || '';
    const ariaMatch = aria.match(/(?:current:|当前[：:])\s*(.+)$/i);
    if (ariaMatch && ariaMatch[1]) return ariaMatch[1].trim();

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
        if (/\b(?:Orchestrator|Gemini|Claude|GPT|o1|o3|o4)\b/i.test(t)) {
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

/**
 * 检测当前分栏是否存在后台正在工作的子智能体，综合多源正向活跃探针：
 * 1. `[data-testid="idle-status-text"]` 文本（如 `"1 subagent running"`, `"2 subagents running"`, `"Working"`, `"1 个子智能体正在运行"`）
 * 2. `[data-testid="running-subagent-steps-toggle"]`, `[data-testid="running-subagent-browser-steps"]`, `[data-testid="browser-subagent-thinking"]`
 * 3. `[aria-label^="Open Subagent:"]` / `[data-testid="browser-subagent-row"]` 中不含非运行态图标（`done` / `killed` / `canceled` / `error` / `failed` / `waiting` / `blocked` / `paused`）或非运行态圆点的活跃卡片
 */
export function resolveSubagentStateFromDom(view, options = {}) {
  const fallback = { isSubagentRunning: false, runningSubagentCount: 0 };
  if (!view || typeof view.querySelectorAll !== 'function') return fallback;

  const { isSubpane, isSubagentPane } = inferPaneContextFromDom(view, options);
  const ss = ANTIGRAVITY_DOM_SELECTORS.subagent;

  let runningCount = 0;
  let exactIdleSubagentCount = 0;
  let detected = false;

  const idleStatusNodes = view.querySelectorAll(ss.idleStatusText);
  if (idleStatusNodes && typeof idleStatusNodes.forEach === 'function') {
    idleStatusNodes.forEach((node) => {
      if (!isSubpane && isInsideNestedSubpaneInDom(view, node)) return;
      const txt = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt) return;
      const segments = txt
        .split(/[,，·•;|\n()（）]+/)
        .map((seg) => seg.trim())
        .filter(Boolean);
      segments.forEach((seg) => {
        // 区分混合计数 ("2 subagents/tasks running" 含终端后台任务) 与官方纯子智能体计数 ("1 subagent running" / "6 subagents running")
        // 并屏蔽同一横幅内并存的 blocked / waiting / standing by 等非运行态提示数字
        const mixedCountMatch = seg.match(/(\d+)\s*(?:个)?\s*(?:subagents?\s*\/\s*tasks?|子智能体\s*\/\s*任务|子代理\s*\/\s*任务)/i);
        const pureRunningMatch = !mixedCountMatch
          ? seg.match(
              /(\d+)\s*(?:个)?\s*(?:subagents?\b|子智能体|子代理)\s*(?:is|are|正在|处于)?\s*(?:running|working|运行中|正在运行|执行中|处理中)/i
            )
          : null;
        const pureCountMatch = !mixedCountMatch
          ? pureRunningMatch || seg.match(/(\d+)\s*(?:个)?\s*(?:subagents?\b|子智能体|子代理)/i)
          : null;
        const hasRunningKeyword = /(?:running|working|运行中|正在运行|执行中|处理中)/i.test(seg);
        if (pureCountMatch && (pureRunningMatch || hasRunningKeyword)) {
          detected = true;
          const parsed = parseInt(pureCountMatch[1], 10);
          if (parsed > exactIdleSubagentCount) exactIdleSubagentCount = parsed;
          if (parsed > runningCount) runningCount = parsed;
        } else if (mixedCountMatch && hasRunningKeyword) {
          // 混合文案 y = f + n (至少 1 个子智能体 + 至少 1 个后台终端任务)，不可将终端任务数计入子智能体数量
          detected = true;
          if (runningCount < 1) runningCount = 1;
        } else if (
          /\bsubagents?(?:\/tasks?)?\s+(?:running|working)\b|(?:子智能体|子代理).*(?:运行|工作|执行)/i.test(
            seg
          )
        ) {
          detected = true;
          if (runningCount < 1) runningCount = 1;
        }
      });
    });
  }

  // 子智能体自身分栏内的 running-subagent / browser-subagent-thinking 与 Stop subagent 属于本栏自身运行态，不作为嵌套子智能体计数
  if (!isSubagentPane) {
    const activeSubagentMarkers = view.querySelectorAll(ss.activeMarkers);
    if (activeSubagentMarkers && activeSubagentMarkers.length > 0) {
      const markerContainers = new Set();
      if (typeof activeSubagentMarkers.forEach === 'function') {
        activeSubagentMarkers.forEach((m) => {
          if (!isSubpane && isInsideNestedSubpaneInDom(view, m)) return;
          const container = m.closest?.(ss.activeContainer) || m;
          markerContainers.add(container);
        });
      }
      if (markerContainers.size > 0) {
        detected = true;
        const markerCount = Math.max(1, markerContainers.size);
        if (exactIdleSubagentCount === 0 && runningCount < markerCount) {
          runningCount = markerCount;
        }
      }
    }
  }

  // 检查子智能体引用芯片是否仍处于加载态（排除权限来源标签、已完成/未读状态、终端后台任务图标 status-task-running 及静态卡片）
  const agentRefs = view.querySelectorAll(ss.openSubagentRefs);
  if (agentRefs && typeof agentRefs.forEach === 'function') {
    const activeRefOwners = new Set();
    agentRefs.forEach((ref) => {
      if (!isSubpane && isInsideNestedSubpaneInDom(view, ref)) return;
      if (typeof ref.querySelector !== 'function') return;
      const refTestId = (ref.getAttribute?.('data-testid') || '').toLowerCase();
      if (
        refTestId === 'subagent-permission-source' ||
        ref.closest?.(ss.permissionSource)
      ) {
        return;
      }
      const finishedIcon =
        NON_RUNNING_AGENT_STATUS_TESTIDS.has(refTestId) ||
        refTestId === 'status-unread-dot' ||
        Boolean(ref.querySelector(`${NON_RUNNING_AGENT_STATUS_SELECTOR}, ${ss.unreadDot}`));
      if (finishedIcon) return;
      const dotEl = ref.querySelector(ss.agentStateDot);
      const dotState = (dotEl?.getAttribute?.('data-agent-state-dot') || '').trim();
      if (dotEl && dotState && NON_RUNNING_AGENT_DOT_STATE_RE.test(dotState)) return;
      const hasActiveStateDot = Boolean(
        dotEl && !NON_RUNNING_AGENT_DOT_STATE_RE.test(dotState)
      );
      const hasActiveDotOrSpinner =
        hasActiveStateDot || Boolean(ref.querySelector(ss.refLoadingSpinners));
      if (hasActiveDotOrSpinner) {
        const owner = ref.closest?.(ss.refOwner) || ref;
        const ariaIdentity = (ref.getAttribute?.('aria-label') || '')
          .replace(/^(?:Open Subagent:|打开子智能体[：:]|打开子代理[：:])\s*/i, '')
          .trim();
        const id = owner.getAttribute?.('data-cascade-id') || owner.getAttribute?.('id') || ariaIdentity;
        activeRefOwners.add(id || owner);
      }
    });
    const activeRefCount = activeRefOwners.size;
    if (activeRefCount > 0) {
      detected = true;
      if (exactIdleSubagentCount === 0 && activeRefCount > runningCount) runningCount = activeRefCount;
    }
  }

  const buttons =
    options?.buttons ?? view.querySelectorAll(ANTIGRAVITY_DOM_SELECTORS.activity.interactiveButtons);
  if (buttons && typeof buttons.forEach === 'function') {
    buttons.forEach((btn) => {
      if (!isSubpane && isInsideNestedSubpaneInDom(view, btn)) return;
      const btnTestId = (btn.getAttribute?.('data-testid') || '').toLowerCase();
      if (SIDE_QUESTION_HEADER_BUTTON_TESTIDS.has(btnTestId)) return;
      const label = (
        btn.getAttribute?.('aria-label') ||
        btn.getAttribute?.('title') ||
        btn.textContent ||
        ''
      ).trim();
      const isSubagentStopBtn = isSubagentPane
        ? /^(?:Stop All Subagents|停止所有子智能体)$/i.test(label)
        : /^(?:Stop All Subagents|Stop subagent|停止所有子智能体|停止子智能体)$/i.test(label);
      if (isSubagentStopBtn) {
        detected = true;
        if (runningCount < 1) runningCount = 1;
      }
    });
  }

  // 扫描正在执行中的子智能体调度工具卡片 (要求存在明确子智能体工具语义且具备正向加载指示器，杜绝正文文本误判)
  const activeToolNodes = view.querySelectorAll(ss.toolCallCards);
  if (activeToolNodes && typeof activeToolNodes.forEach === 'function') {
    activeToolNodes.forEach((node) => {
      if (isSubpane && node === view) return;
      if (!isSubpane && isInsideNestedSubpaneInDom(view, node)) return;
      if (
        node.getAttribute?.('data-testid') === 'subagent-permission-source' ||
        node.closest?.(ss.permissionSource)
      ) {
        return;
      }
      const testId = (node.getAttribute?.('data-testid') || '').toLowerCase();
      const headerEl = node.querySelector?.(ss.toolCardHeader) || node;
      const headerText = (headerEl.textContent || '').replace(/\s+/g, ' ').trim();
      const isSubagentTool =
        testId.includes('subagent') ||
        /\b(?:invoke_subagent|browser_subagent|start_subagent|spawn_subagent)\b/i.test(headerText);
      if (!isSubagentTool) return;
      const finished =
        NON_RUNNING_AGENT_STATUS_TESTIDS.has(testId) ||
        Boolean(node.querySelector?.(NON_RUNNING_AGENT_STATUS_SELECTOR));
      if (finished) return;
      const dotEl = node.querySelector?.(ss.agentStateDot);
      const dotState = (dotEl?.getAttribute?.('data-agent-state-dot') || '').trim();
      if (dotEl && NON_RUNNING_AGENT_DOT_STATE_RE.test(dotState)) return;
      const hasSpinner = Boolean(
        node.getAttribute?.('data-state') === 'running' ||
        node.querySelector?.(ss.loadingSpinners)
      );
      if (hasSpinner) {
        detected = true;
        if (runningCount < 1) runningCount = 1;
      }
    });
  }

  return {
    isSubagentRunning: detected,
    runningSubagentCount: detected ? Math.max(1, runningCount) : 0,
  };
}

export function resolveActivityPhaseFromDom(view, precomputedSubagentState = null, options = {}) {
  if (!view || typeof view.querySelectorAll !== 'function') return 'idle';
  const { isSubpane, isSubagentPane } = inferPaneContextFromDom(view, options);
  const as = ANTIGRAVITY_DOM_SELECTORS.activity;
  const ss = ANTIGRAVITY_DOM_SELECTORS.subagent;
  void precomputedSubagentState;

  let hasIdleStatusBanner = false;
  if (!isSubpane) {
    const idleBannerNodes = view.querySelectorAll(ss.idleStatusText);
    if (idleBannerNodes && typeof idleBannerNodes.forEach === 'function') {
      idleBannerNodes.forEach((node) => {
        if (hasIdleStatusBanner) return;
        if (isInsideNestedSubpaneInDom(view, node)) return;
        if ((node.textContent || '').trim()) hasIdleStatusBanner = true;
      });
    }
  }

  // 仅认准当前分栏的前台轮次终止/流式信号（排除后台等待期的 idle-status-text 伴生 agent-loading 与附件处理状态）
  const rawFgNodes = view.querySelectorAll(as.foregroundTurnSignals);
  const extraFgNodes =
    options?.composer && typeof options.composer.querySelectorAll === 'function'
      ? options.composer.querySelectorAll(as.foregroundTurnSignals)
      : null;
  const foregroundTurnNodes = [
    ...(rawFgNodes ? (typeof rawFgNodes[Symbol.iterator] === 'function' ? [...rawFgNodes] : Array.from(rawFgNodes)) : []),
    ...(extraFgNodes ? (typeof extraFgNodes[Symbol.iterator] === 'function' ? [...extraFgNodes] : Array.from(extraFgNodes)) : []),
  ];
  let hasForegroundTurn = false;
  let onlyAgentLoadingSeen = false;
  if (foregroundTurnNodes.length > 0) {
    foregroundTurnNodes.forEach((node) => {
      if (hasForegroundTurn) return;
      if (isInsideFloatingComposerInDom(node)) return;
      const nodeTestId = node.getAttribute?.('data-testid') || '';
      if (!isSubpane) {
        if (isInsideNestedSubpaneInDom(view, node)) return;
        if (nodeTestId !== 'input-cancel-button' && typeof node?.closest === 'function') {
          const nestedCard = node.closest(as.nestedNonForegroundCards);
          if (nestedCard && nestedCard !== view) return;
        }
      }
      if (!isSubpane && nodeTestId === 'agent-loading' && hasIdleStatusBanner) {
        onlyAgentLoadingSeen = true;
        return;
      }
      hasForegroundTurn = true;
    });
  }
  void onlyAgentLoadingSeen;
  let hasSubpaneThinkingMarker = false;

  if (isSubagentPane) {
    const subpaneThinking = view.querySelectorAll?.(ss.browserSubagentThinking);
    if (subpaneThinking && subpaneThinking.length > 0) {
      hasForegroundTurn = true;
      hasSubpaneThinkingMarker = true;
    } else {
      const subpaneActiveNodes = view.querySelectorAll(ss.runningStepsNodes);
      if (subpaneActiveNodes && subpaneActiveNodes.length > 0) {
        hasForegroundTurn = true;
      }
    }
  }

  if (!hasForegroundTurn) {
    const composerRoot = resolveComposerElementFromDom(view) || options?.composer || null;
    const buttonScope = composerRoot || (isSubpane ? view : null);
    const buttons = buttonScope?.querySelectorAll?.(as.interactiveButtons);
    if (buttons && typeof buttons.forEach === 'function') {
      buttons.forEach((btn) => {
        if (hasForegroundTurn) return;
        if (!isSubpane && isInsideNestedSubpaneInDom(view, btn)) return;
        if (typeof btn?.closest === 'function') {
          if (btn.closest(ANTIGRAVITY_DOM_SELECTORS.composer.popupOverlayBoundary)) return;
        }
        const btnTestId = (btn.getAttribute?.('data-testid') || '').toLowerCase();
        if (SIDE_QUESTION_HEADER_BUTTON_TESTIDS.has(btnTestId)) return;
        const btnClass = typeof btn.className === 'string' ? btn.className.toLowerCase() : '';
        if (/(?:voice|dictat|microphone|audio-record|speech|record-audio)/i.test(`${btnTestId} ${btnClass}`)) {
          return;
        }
        const label = (
          btn.getAttribute?.('aria-label') ||
          btn.getAttribute?.('title') ||
          btn.textContent ||
          ''
        ).trim();
        if (/(?:voice|dictat|recording|microphone|语音|录音|听写|麦克风)/i.test(label)) {
          return;
        }
        if (
          /^(?:Stop generating|Stop|Cancel generation|Cancel\s*[（(][^）)]+[）)]|停止生成|停止|中断|取消\s*[（(][^）)]+[）)])$/i.test(
            label
          ) ||
          (/(?:cancel|stop)/i.test(btnTestId) && /^(?:Cancel|取消)$/i.test(label)) ||
          (isSubagentPane && /^(?:Stop subagent|停止子智能体)$/i.test(label))
        ) {
          hasForegroundTurn = true;
        }
      });
    }
    if (!hasForegroundTurn && isSubagentPane) {
      const viewButtons = options?.buttons ?? view.querySelectorAll(as.interactiveButtons);
      if (viewButtons && typeof viewButtons.forEach === 'function') {
        viewButtons.forEach((btn) => {
          const label = (
            btn.getAttribute?.('aria-label') ||
            btn.getAttribute?.('title') ||
            btn.textContent ||
            ''
          ).trim();
          if (/^(?:Stop subagent|停止子智能体)$/i.test(label)) {
            hasForegroundTurn = true;
          }
        });
      }
    }
  }

  const toolStatusNodes = view.querySelectorAll(as.ephemeralToolStatus);
  let hasApprovalWait = false;
  let hasEphemeralToolRunning = false;
  let hasEphemeralThinking = hasSubpaneThinkingMarker;
  if (toolStatusNodes && typeof toolStatusNodes.forEach === 'function') {
    toolStatusNodes.forEach((node) => {
      if (!isSubpane && isInsideNestedSubpaneInDom(view, node)) return;
      const statusText = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!statusText) return;
      if (/(?:Waiting for your approval|等待您的批准)/i.test(statusText)) {
        hasApprovalWait = true;
      } else if (/^(?:Thinking\b|Thought\b|Compacting\b|思考|正在思考|思维|压缩)/i.test(statusText)) {
        hasEphemeralThinking = true;
      } else {
        hasEphemeralToolRunning = true;
      }
    });
  }

  // 主会话对话流内嵌入的子智能体卡片 / 后台运行汇总卡片的局部 spinner 与 shimmer 属于后台/子代理信号，
  // 不得把主会话前台纯文本生成误判为 executing（前台普通 tool-call / tool-invocation 仍保留为 executing）
  const isInsideEmbeddedNonForegroundCard = (node) => {
    if (isSubpane || typeof node?.closest !== 'function') return false;
    const card = node.closest(as.embeddedNonForegroundCards);
    return Boolean(card && card !== view);
  };

  // 注意：status-task-running 为后台终端任务图标 (>_) 而非前台工具 Spinner，此处仅匹配 status-loading-spinner
  const taskRunningNodes = view.querySelectorAll(as.statusLoadingSpinner);
  let hasTaskSpinner = false;
  if (taskRunningNodes && taskRunningNodes.length > 0) {
    if (isSubpane) {
      hasTaskSpinner = true;
    } else {
      const list = typeof taskRunningNodes.forEach === 'function' ? taskRunningNodes : Array.from(taskRunningNodes);
      list.forEach((n) => {
        if (
          !hasTaskSpinner &&
          !isInsideNestedSubpaneInDom(view, n) &&
          !isInsideEmbeddedNonForegroundCard(n)
        ) {
          hasTaskSpinner = true;
        }
      });
    }
  }

  let hasToolCardShimmer = false;
  let hasModelThinkingShimmer = false;
  const shimmerNodes = view.querySelectorAll(as.shimmerText);
  if (shimmerNodes && typeof shimmerNodes.forEach === 'function') {
    shimmerNodes.forEach((node) => {
      if (!isSubpane && (isInsideNestedSubpaneInDom(view, node) || isInsideEmbeddedNonForegroundCard(node))) {
        return;
      }
      const parentTestId = node.closest?.('[data-testid]')?.getAttribute?.('data-testid') || '';
      if (parentTestId === 'idle-status-text') return;
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (
        parentTestId === 'agent-loading' ||
        /^(?:Thinking\b|Thought\b|Compacting\b|思考|正在思考|思维|压缩)/i.test(text)
      ) {
        hasModelThinkingShimmer = true;
      } else if (text) {
        hasToolCardShimmer = true;
      }
    });
  }

  // 当前分栏前台模型已停止（无终止/停止按钮）：无论是否存在后台工具或独立子智能体，小圆点一律保持灰色 idle
  if (!hasForegroundTurn) {
    return 'idle';
  }

  if (
    hasApprovalWait &&
    !hasModelThinkingShimmer &&
    !hasEphemeralThinking &&
    !hasToolCardShimmer &&
    !hasEphemeralToolRunning
  ) {
    return 'idle';
  }

  // 前台轮次活跃且正在与工具互动（包括同时存在思考文本与工具运行卡片时）：优先显示蓝色呼吸 executing
  if (hasEphemeralToolRunning || hasToolCardShimmer || hasTaskSpinner) {
    return 'executing';
  }

  return 'generating';
}
