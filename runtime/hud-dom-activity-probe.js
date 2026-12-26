import {
  ANTIGRAVITY_DOM_SELECTORS,
  NON_RUNNING_AGENT_STATUS_TESTIDS,
  NON_RUNNING_AGENT_STATUS_SELECTOR,
  NON_RUNNING_AGENT_DOT_STATE_RE,
  SIDE_QUESTION_HEADER_BUTTON_TESTIDS,
  isInsideNestedSubpaneInDom,
  isInsideFloatingComposerInDom,
} from './hud-dom-selectors.js';
import {
  inferPaneContextFromDom,
  resolveComposerElementFromDom,
} from './hud-dom-probe.js';

/**
 * Antigravity DOM 子智能体运行态与前台活动阶段探测模块。
 * 由 runtime/hud-dom-probe.js 拆分并重导出，保持外部 ESM 与经典 IIFE 100% 兼容。
 */

export const SUBAGENT_STOP_ALL_BUTTON_RE =
  /^(?:Stop All Subagents|停止所有子智能体|停止所有子代理)$/i;
export const SUBAGENT_STOP_BUTTON_RE =
  /^(?:Stop subagent|停止子智能体|停止子代理)$/i;
export const SUBAGENT_STOP_ALL_OR_SINGLE_BUTTON_RE =
  /^(?:Stop All Subagents|Stop subagent|停止所有子智能体|停止子智能体|停止所有子代理|停止子代理)$/i;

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
              /(\d+)\s*(?:个)?\s*(?:subagents?\b|子智能体|子代理)\s*(?:is|are|正在|处于)?\s*(?:running|working|运行中|正在运行|执行中|处理中|工作中)/i
            )
          : null;
        const pureCountMatch = !mixedCountMatch
          ? pureRunningMatch || seg.match(/(\d+)\s*(?:个)?\s*(?:subagents?\b|子智能体|子代理)/i)
          : null;
        const hasRunningKeyword = /(?:running|working|运行中|正在运行|执行中|处理中|工作中)/i.test(seg);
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
          .replace(/^(?:Open Subagent:|打开子智能体[：:]|打开子代理[：:]|打开代理[：:])\s*/i, '')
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
        ? SUBAGENT_STOP_ALL_BUTTON_RE.test(label)
        : SUBAGENT_STOP_ALL_OR_SINGLE_BUTTON_RE.test(label);
      if (isSubagentStopBtn) {
        detected = true;
        if (runningCount < 1) runningCount = 1;
      }
    });
  }

  // 反转探测正在执行中的子智能体调度工具卡片：先查活跃加载指示器再回溯所属工具卡，消除 O(历史工具卡) 全子树遍历
  const spinnerNodes = view.querySelectorAll(ss.loadingSpinners);
  if (spinnerNodes && typeof spinnerNodes.forEach === 'function') {
    const checkedToolCards = new Set();
    spinnerNodes.forEach((spinner) => {
      if (detected && runningCount >= 1) return;
      const node =
        (typeof spinner.matches === 'function' && spinner.matches(ss.toolCallCards) ? spinner : null) ||
        spinner.closest?.(ss.toolCallCards) ||
        null;
      if (!node || checkedToolCards.has(node)) return;
      checkedToolCards.add(node);
      if (isSubpane && node === view) return;
      const testId = (node.getAttribute?.('data-testid') || '').toLowerCase();
      if (testId === 'subagent-permission-source' || NON_RUNNING_AGENT_STATUS_TESTIDS.has(testId)) {
        return;
      }
      if (!isSubpane && isInsideNestedSubpaneInDom(view, node)) return;
      if (node.closest?.(ss.permissionSource)) return;
      const headerEl = node.querySelector?.(ss.toolCardHeader) || node;
      const headerText = (headerEl.textContent || '').replace(/\s+/g, ' ').trim();
      const isSubagentTool =
        testId.includes('subagent') ||
        /\b(?:invoke_subagent|browser_subagent|start_subagent|spawn_subagent)\b/i.test(headerText);
      if (!isSubagentTool) return;
      if (node.querySelector?.(NON_RUNNING_AGENT_STATUS_SELECTOR)) return;
      const dotEl = node.querySelector?.(ss.agentStateDot);
      const dotState = (dotEl?.getAttribute?.('data-agent-state-dot') || '').trim();
      if (dotEl && NON_RUNNING_AGENT_DOT_STATE_RE.test(dotState)) return;
      detected = true;
      if (runningCount < 1) runningCount = 1;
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
        if (isInsideFloatingComposerInDom(btn)) return;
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
          /^(?:Stop generating|Stop|Cancel generation|Stop side question|Cancel\s*[（(][^）)]+[）)]|停止生成|取消生成|停止侧边提问|停止|中断|取消\s*[（(][^）)]+[）)])$/i.test(
            label
          ) ||
          (/(?:cancel|stop)/i.test(btnTestId) && /^(?:Cancel|取消)$/i.test(label)) ||
          (isSubagentPane && SUBAGENT_STOP_BUTTON_RE.test(label))
        ) {
          hasForegroundTurn = true;
        }
      });
    }
    if (!hasForegroundTurn && isSubagentPane) {
      const viewButtons = options?.buttons ?? view.querySelectorAll(as.interactiveButtons);
      if (viewButtons && typeof viewButtons.forEach === 'function') {
        viewButtons.forEach((btn) => {
          if (hasForegroundTurn) return;
          if (isInsideFloatingComposerInDom(btn)) return;
          const label = (
            btn.getAttribute?.('aria-label') ||
            btn.getAttribute?.('title') ||
            btn.textContent ||
            ''
          ).trim();
          if (SUBAGENT_STOP_BUTTON_RE.test(label)) {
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
      if (/(?:Waiting for (?:your )?(?:tool permission |computer app access )?approval|Needs your approval|等待您的批准|正在等待批准|需要您的批准|等待审批|需要审批|等待批准|需要批准|等待确认|需要您确认|正在等待您确认敏感操作|等待用户输入)/i.test(statusText)) {
        hasApprovalWait = true;
      } else if (/^(?:Thinking\b|Thought\b|Still thinking\b|Compacting\b|思考|正在思考|已思考|仍在思考|思维|压缩|正在压缩|正在整理上下文)/i.test(statusText)) {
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
        /^(?:Thinking\b|Thought\b|Still thinking\b|Compacting\b|思考|正在思考|已思考|仍在思考|思维|压缩|正在压缩|正在整理上下文)/i.test(text)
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
