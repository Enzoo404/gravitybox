import {
  BLOCKED_ROW_ACTION_PAIRS,
  BRAND_NAMES,
  CONTENT_HOST_EMPTY_TEXTS,
  CONTENT_HOST_REGION,
  ENTITY_CONTAINER,
  ENTITY_HREF,
  ENTITY_ROW,
  MODEL_GROUP_LABEL,
  MODEL_LIMIT_LABEL,
  MODEL_PERCENT_LEFT,
  OVERVIEW_SECTION_LABELS,
  PROJECT_SELECTOR_PLACEHOLDER_LABELS,
  PROTECTED,
  PROTECTED_CORE,
  PROTECTIVE_CLASSES,
  ROW_ACTIONS,
  SETTINGS_MODEL_PROTECTED,
  SETTINGS_MODEL_WIDGET,
  UI,
  UI_WITHOUT_REGION,
  USER_CONTENT,
  USER_NAME_LEAF,
  USER_NAME_ROW,
  USER_NAMED_CONTROL_EXEMPT,
} from './engine-protection-rules.js';

/**
 * Antigravity 运行时元素保护与可译资格判定器。
 * 集中承载保护指纹、实体/用户内容拦截、白名单固定标签放行与 eligible/blocked 缓存，
 * 在经典 IIFE 中位于 engine.js 之前加载。
 */

const ENTITY_TAB_ID_PREFIXES = [
  'file__',
  'directory__',
  'virtual__',
  'artifact__',
  'bgtask__',
  'subagent__',
  'subagent_convo__',
  'side_question__',
  'custom__',
  'sidecar__',
  'mcp_app__',
  'terminal__',
];

const SYSTEM_TAB_IDS = new Set([
  'overview',
  'fileExplorer',
  'review',
  'terminal',
  'file__empty',
  'side_question__draft',
  'newTab__empty',
]);

const MODEL_LABELS = new Set([
  'Model',
  'Usage',
  'View Usage',
  'Weekly limit',
  'Daily limit',
  'Weekly Limit Remaining',
  'Five Hour Limit Remaining',
  'Daily Limit Remaining',
  'Weekly',
  'Gemini Models',
  'Claude and GPT models',
  'Third-Party Models',
  'Gemini Enterprise Quota',
  'Gemini Argon',
  'Gemini Argon Weekly Limit',
  'Gemini Carbon',
  'Gemini Carbon Weekly Limit',
  'Gemini 4 Argon',
  'Gemini 4 Argon Weekly Limit',
  'Gemini 4 Carbon',
  'Gemini 4 Carbon Weekly Limit',
  'New',
  'Notice',
  'Unavailable',
  'Refreshing...',
  'No quota information available.',
  '% left',
]);

const MODEL_RESET_LABEL =
  /^(?:(?:Weekly|Daily|\d+[smhd])\s+limit,\s*|Out of quota\s*·\s*)?resets in (?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i;

const PROJECT_SELECTOR_PLACEHOLDER_CONTAINER =
  '[data-testid="project-selector-trigger"],[data-testid="project-selector-no-project"]';
const ALLOWED_PROJECT_SELECTION_PLACEHOLDER_STATES = new Set(['standalone', 'none']);
const EMPTY_PROTECTION_TOKEN = '||||||||';

export function createEngineProtectionEvaluator({
  conservative,
  normalize,
  lower,
  nodeSlots,
  ownedProjectMarkers,
  originalText,
  inSystemSettings,
  settingsProjectName,
  pluginDescription,
  getRouteExcluded,
  restrictedAdaptiveRoute,
  isProjectSearchDirty,
  clearProjectSearchDirty,
}) {
  let projectNames = new Set();
  let projectSnapshotAt = -1;
  let projectQueryAt = -Infinity;
  const protectionTokens = new WeakMap();
  const blockedCache = new WeakMap();
  const eligibleCache = new WeakMap();
  const userContentCache = new WeakMap();
  const protectedAncestorCache = new WeakMap();
  let activeScanEpoch = 0;

  function parentOf(element) {
    return element.parentElement || (element.getRootNode()?.host ?? null);
  }

  function ancestors(element) {
    const result = [];
    while (element) {
      result.push(element);
      element = parentOf(element);
    }
    return result;
  }

  function matches(element, selector) {
    try {
      return element.matches(selector);
    } catch {
      return false;
    }
  }

  function entityAnchorPath(anchor) {
    try {
      const url = new URL(anchor.getAttribute('href') || '', location.href);
      return url.origin === location.origin ? url.pathname : '';
    } catch {
      return '';
    }
  }

  function isBrandName(value) {
    return BRAND_NAMES.has(lower(normalize(value)));
  }

  function userNamed(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    // 1. 显式 J01 用户内容契约与实体详情链接绝对优先，不可被外层 -trigger/-button/-select 绕过
    if (element.closest(USER_CONTENT)) return true;
    const anchor = element.closest('a[href]');
    if (anchor && ENTITY_HREF.test(entityAnchorPath(anchor))) return true;
    // 2. 非用户内容内的常规交互控件保持可译
    if (element.closest(USER_NAMED_CONTROL_EXEMPT)) return false;
    if (element.closest('[data-testid^="conversation-copy-"]')) return false;
    // 3. 穿透标题/名称内嵌子元素，同时放行标题内嵌操作按钮并保护本身即 name 节点的按钮 (CE-05)
    const nameHeading = element.closest(USER_NAME_ROW);
    if (nameHeading) {
      const nearestBtn = element.closest('button,[role="button"],[role="menuitem"]');
      if (!nearestBtn || nearestBtn === nameHeading || !nameHeading.contains(nearestBtn)) {
        const row = nameHeading.closest(ENTITY_ROW);
        if (
          row &&
          row.contains(element) &&
          !row.matches('[data-testid^="conversation-copy-"]') &&
          (row.querySelector(ROW_ACTIONS) ||
            (matches(row, ENTITY_CONTAINER) && !row.closest('[role="menu"]')) ||
            row.closest(ENTITY_CONTAINER))
        ) {
          return true;
        }
      }
    }
    const leaf = element.closest(USER_NAME_LEAF);
    if (leaf && !element.closest('button,[role="button"],a[href],label,[role="menuitem"]')) {
      /* A list row is data (user name); an option row is only a name inside an entity picker or a
         plain listbox. Options of a command menu (model picker, slash commands) are interface
         labels and stay translatable, which is what keeps real menus from being frozen. */
      if (leaf.matches('[role="option"]')) return Boolean(leaf.closest(ENTITY_CONTAINER));
      return true;
    }
    return false;
  }

  function isEntityTabId(tabId) {
    if (!tabId || SYSTEM_TAB_IDS.has(tabId) || tabId.startsWith('side_question__draft__')) return false;
    return ENTITY_TAB_ID_PREFIXES.some((prefix) => tabId.startsWith(prefix));
  }

  function isEntityTabElement(el) {
    return Boolean(el && el.nodeType === Node.ELEMENT_NODE && isEntityTabId(el.getAttribute?.('data-tab-id') || ''));
  }

  function isFilePathElement(el) {
    return Boolean(
      el &&
        el.nodeType === Node.ELEMENT_NODE &&
        el.style?.unicodeBidi === 'embed' &&
        el.parentElement?.style?.direction === 'rtl',
    );
  }

  function inProtectedEntityRowWithActions(el) {
    return Boolean(
      el?.closest &&
        BLOCKED_ROW_ACTION_PAIRS.some(([rowSel, actionSel]) => el.closest(rowSel) && !el.closest(actionSel)),
    );
  }

  function isProtectedHref(el) {
    if (!el || el.tagName !== 'A') return '';
    const href = el.getAttribute('href') || '';
    if (!href) return '';
    if (href.startsWith('/c/') || href.includes('/c/') || ENTITY_HREF.test(entityAnchorPath(el))) return '1';
    return '';
  }

  function protectionToken(el) {
    const raw = typeof el.className === 'string' ? el.className : '';
    let protective = '';
    for (const token of raw.split(/\s+/)) if (token && PROTECTIVE_CLASSES.has(token)) protective += token + ' ';
    const testid = el.getAttribute('data-testid') || '';
    const projectSelection = el.getAttribute('data-project-selection') || '';
    const entityFlags =
      (isEntityTabElement(el) ? 'T' : '') +
      (el.hasAttribute('data-uri') && testid !== 'comment-pill' ? 'U' : '') +
      (el.hasAttribute('data-file-uri') && el.hasAttribute('data-line-number') ? 'L' : '') +
      (testid.startsWith('fastpick-item-') && /(?:^\/|:\/\/)/.test(el.getAttribute('data-item-id') || '') ? 'F' : '');
    return (
      protective +
      '|' +
      (el.getAttribute('role') || '') +
      '|' +
      (el.getAttribute('contenteditable') || '') +
      '|' +
      (el.hasAttribute('data-gravitybox-protect') ? 'p' : '') +
      (el.hasAttribute('data-gravitybox-user-content') ? 'u' : '') +
      (el.hasAttribute('data-gravitybox-user-name') ? 'n' : '') +
      (el.hasAttribute('data-line-tokens') ? 't' : '') +
      '|' +
      (el.hasAttribute('data-message-id') ? 'm' : '') +
      (el.hasAttribute('data-message-author-role') ? 'a' : '') +
      '|' +
      isProtectedHref(el) +
      '|' +
      testid +
      '|' +
      projectSelection +
      '|' +
      entityFlags
    );
  }

  function protectionChanged(el) {
    const token = protectionToken(el);
    const previous = protectionTokens.get(el);
    protectionTokens.set(el, token);
    if (previous === undefined) return token !== EMPTY_PROTECTION_TOKEN;
    return previous !== token;
  }

  /* Project names are not fixed at load time: projects can be created, renamed or rendered
     after the engine starts. Re-snapshot whenever the DOM changed since the last evaluation. */
  function refreshProjectNames(scan) {
    if (projectSnapshotAt === scan) return;
    const now = performance.now();
    /* The header lookup is a whole-document query and project names only gate dialog-button
       protection. Refresh when the header subtree actually changed, at most once per 750ms, plus a
       slow heartbeat so renames are still observed without querying on every streamed token. */
    if (isProjectSearchDirty()) {
      if (now - projectQueryAt < 750) return;
    } else if (now - projectQueryAt < 5000) {
      projectSnapshotAt = scan;
      return;
    }
    projectSnapshotAt = scan;
    projectQueryAt = now;
    clearProjectSearchDirty();
    const next = new Set();
    for (const node of document.querySelectorAll('[data-testid="project-header"]')) {
      const name = normalize(node.textContent || '');
      if (!name) continue;
      next.add(name);
      /* Tag the button that carries a project name so later mutation/removal is noticed even
         after the header itself is gone; the class is also part of PROTECTED. Guard the write:
         classList.add on an element that already has the class is a no-op, but an unconditional
         write produced a mutation on every scan and drove the flush timer into a busy loop. */
      if (matches(node, 'button,[role="button"]') && !node.classList.contains('gravitybox-project-name')) {
        node.classList.add('gravitybox-project-name');
        ownedProjectMarkers.add(new WeakRef(node));
      }
    }
    projectNames = next;
  }

  function hasExplicitUserContentProtection(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    if (activeScanEpoch > 0) {
      const hit = userContentCache.get(element);
      if (hit !== undefined && hit.scan === activeScanEpoch) return hit.val;
      const parent = parentOf(element);
      const val =
        matches(element, USER_CONTENT) ||
        (parent && parent.nodeType === Node.ELEMENT_NODE
          ? hasExplicitUserContentProtection(parent)
          : false);
      userContentCache.set(element, { scan: activeScanEpoch, val });
      return val;
    }
    return Boolean(element.closest?.(USER_CONTENT) || ancestors(element).some((el) => matches(el, USER_CONTENT)));
  }

  function hasProtectedAncestor(element, scan = 0) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    if (scan > 0) {
      const hit = protectedAncestorCache.get(element);
      if (hit !== undefined && hit.scan === scan) return hit.val;
      const parent = parentOf(element);
      const val =
        isProtectedElement(element, scan) ||
        (parent && parent.nodeType === Node.ELEMENT_NODE
          ? hasProtectedAncestor(parent, scan)
          : false);
      protectedAncestorCache.set(element, { scan, val });
      return val;
    }
    return ancestors(element).some((el) => isProtectedElement(el, scan));
  }

  function modelUiLabel(element) {
    if (
      !element ||
      element.childElementCount ||
      hasExplicitUserContentProtection(element) ||
      !element.closest(
        '[role="menu"],[role="tooltip"],[data-testid="model-selector-panel"],[data-testid="model-quota-panel"],[data-select-popup]',
      )
    ) {
      return false;
    }
    const original = nodeSlots.get(element.firstChild)?.get('')?.original ?? element.textContent ?? '';
    const value = normalize(original);
    if (
      !MODEL_LABELS.has(value) &&
      !MODEL_LIMIT_LABEL.test(value) &&
      !MODEL_PERCENT_LEFT.test(value) &&
      !MODEL_GROUP_LABEL.test(value) &&
      !MODEL_RESET_LABEL.test(value)
    ) {
      return false;
    }
    // Only fixed interface labels may cross model containers. Content, names and editors stay protected.
    return ancestors(element).every(
      (el) =>
        !matches(el, PROTECTED) ||
        (el.hasAttribute('data-testid') &&
          /model/.test(el.getAttribute('data-testid')) &&
          !matches(el, '[data-gravitybox-protect],[contenteditable],.model-item')),
    );
  }

  function projectSelectorPlaceholderLabel(element) {
    if (
      !element ||
      element.nodeType !== Node.ELEMENT_NODE ||
      element.childElementCount ||
      hasExplicitUserContentProtection(element)
    ) {
      return false;
    }
    const container = element.closest(PROJECT_SELECTOR_PLACEHOLDER_CONTAINER);
    if (!container || element.closest('[data-testid="project-selector-item"]')) return false;
    if (container.getAttribute('data-testid') === 'project-selector-trigger') {
      const selection = container.getAttribute('data-project-selection');
      if (selection && !ALLOWED_PROJECT_SELECTION_PLACEHOLDER_STATES.has(selection)) return false;
    }
    const original = nodeSlots.get(element.firstChild)?.get('')?.original ?? element.textContent ?? '';
    const value = normalize(original);
    if (!PROJECT_SELECTOR_PLACEHOLDER_LABELS.has(value)) return false;
    return ancestors(element).every(
      (el) =>
        (el === container && !matches(el, '[data-gravitybox-protect],[contenteditable]')) || !matches(el, PROTECTED),
    );
  }

  function isRelativeTimeBadge(element) {
    if (
      !element ||
      element.nodeType !== Node.ELEMENT_NODE ||
      element.childElementCount ||
      hasExplicitUserContentProtection(element)
    )
      return false;
    // A time-shaped user title/body is still user content. Only a leaf badge inside a known row
    // can bypass the row's protection; use its saved original so Chinese does not change eligibility.
    const row = element.closest('[data-testid="conversation-row-sidebar"]');
    if (
      !row ||
      element.matches('.truncate,[data-testid*="title"]') ||
      element.closest('.truncate,[data-gravitybox-protect],.markdown,.prose,[data-message-author-role]')
    ) {
      return false;
    }
    if (ancestors(element).some((el) => el !== row && el.matches(PROTECTED))) return false;
    const text = element.firstChild;
    const original = nodeSlots.get(text)?.get('')?.original ?? element.textContent ?? '';
    return /^\d+(?:m|h|d|w|mo|y)$/.test(normalize(original));
  }

  function isElapsedDurationNode(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    return Boolean(
      element.closest(
        '[data-testid="tool-group-elapsed"],[data-testid="tool-group-collapsible"],[data-testid="running-row"],[data-testid="ephemeral-tool-status"]',
      ),
    );
  }

  function isDialogProjectButton(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE || !projectNames.size) return false;
    if (!matches(el, 'button,[role="button"]')) return false;
    if (!el.closest('[role="dialog"]')) return false;
    return projectNames.has(normalize(originalText(el)));
  }

  function isProtectedElement(el, scan = 0) {
    if (matches(el, PROTECTED_CORE)) return true;
    if (isEntityTabElement(el) || isFilePathElement(el)) return true;
    if (isDialogProjectButton(el)) return true;
    if (matches(el, '[data-testid*="model"]:not([data-testid^="shortcut-row-"])')) {
      return !inSystemSettings(el, scan) || matches(el, SETTINGS_MODEL_PROTECTED);
    }
    return (
      inSystemSettings(el, scan) && matches(el, SETTINGS_MODEL_WIDGET) && Boolean(el.closest('[data-testid*="model"]'))
    );
  }

  function blocked(element, scan = 0) {
    if (getRouteExcluded() || restrictedAdaptiveRoute()) return true;
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return true;
    const cached = blockedCache.get(element);
    if (cached !== undefined && cached.scan === scan) return cached.val;
    const prevScanEpoch = activeScanEpoch;
    activeScanEpoch = scan;
    let isProt;
    try {
    // Explicit J01 user-content markers and their descendants are unconditionally protected before any exceptions.
    if (hasExplicitUserContentProtection(element)) {
      isProt = true;
    } else if (
      inSystemSettings(element, scan) &&
      ancestors(element).some(
        (el) =>
          el.classList?.contains('font-mono') &&
          (/^(pre|pre-wrap|break-spaces)$/.test(el.style.whiteSpace) ||
            el.classList.contains('whitespace-pre') ||
            el.classList.contains('whitespace-pre-wrap') ||
            el.classList.contains('whitespace-break-spaces')),
      )
    ) {
      isProt = true;
    } else if (isRelativeTimeBadge(element) || modelUiLabel(element) || projectSelectorPlaceholderLabel(element)) {
      isProt = false;
    } else if (userNamed(element) || settingsProjectName(element, scan) || inProtectedEntityRowWithActions(element)) {
      isProt = true;
    } else {
      const dialogProjectBtn = element.closest?.('[role="dialog"] button, [role="dialog"] [role="button"]');
      const isDialogProject = Boolean(dialogProjectBtn && projectNames.has(normalize(originalText(dialogProjectBtn))));
      isProt = isDialogProject || hasProtectedAncestor(element, scan);
    }
    } finally {
      activeScanEpoch = prevScanEpoch;
    }
    blockedCache.set(element, { scan, val: isProt });
    return isProt;
  }

  function inContentHostRegion(element) {
    return Boolean(element?.closest?.(CONTENT_HOST_REGION));
  }

  function isContentHostEmptyState(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE || element.childElementCount > 0) return false;
    return CONTENT_HOST_EMPTY_TEXTS.has(normalize(originalText(element)));
  }

  function isOverviewSectionLabel(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE || element.childElementCount > 0) return false;
    if (!element.classList?.contains('agy-hover-label') || element.closest('button,a[href],[role="button"]'))
      return false;
    return OVERVIEW_SECTION_LABELS.has(normalize(originalText(element)));
  }

  function hasUiContext(element, withRegion, withoutRegion) {
    if (!element) return false;
    if (inContentHostRegion(element)) {
      return (
        Boolean(element.closest(withoutRegion)) || isContentHostEmptyState(element) || isOverviewSectionLabel(element)
      );
    }
    return Boolean(element.closest(withRegion));
  }

  function isDialogPromptParagraph(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    const p = element.closest('p');
    if (!p) return false;
    const dialog = p.closest('[role="dialog"],[role="alertdialog"]');
    if (!dialog) return false;
    const dialogLabel = dialog.getAttribute('aria-label');
    if (dialogLabel === 'Settings' || dialogLabel === '设置' || dialog.querySelector('aside,[data-testid*="settings"]'))
      return false;
    return Boolean(dialog.querySelector('[data-testid*="confirm"],button'));
  }

  function eligible(element, scan = 0) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    const cached = eligibleCache.get(element);
    if (cached !== undefined && cached.scan === scan) return cached.val;
    let isElig;
    if (hasExplicitUserContentProtection(element)) {
      isElig = false;
    } else if (isRelativeTimeBadge(element) || modelUiLabel(element) || projectSelectorPlaceholderLabel(element)) {
      isElig = true;
    } else if (isDialogPromptParagraph(element)) {
      isElig = !blocked(element, scan);
    } else if (
      conservative &&
      (!element ||
        !element.closest(
          'button,[role="button"],[role="tab"],[role="menuitem"],[role="tooltip"],[role="alert"],[role="status"],label,h1,h2,h3,h4,a[href],[role="navigation"],[data-testid*="card"],[data-testid="cascade-system-message-toolbar"],[contenteditable="true"][role="combobox"]+p,[data-select-popup],[role="menu"],[role="listbox"],[role="option"],[data-testid*="empty"],[data-testid*="sidecar"],[data-testid*="trigger"],[data-testid*="modal"],[data-testid="toast-notification"],[data-testid="ssh-connect-progress"],[data-testid="ssh-connect-error"],[data-testid="ssh-config-file"],[data-testid="ssh-machine-switcher-status"],[data-testid="settings-title-bar-text"]',
        )) &&
      !pluginDescription(element) &&
      !inSystemSettings(element, scan)
    ) {
      isElig = false;
    } else {
      isElig =
        !blocked(element, scan) &&
        (hasUiContext(element, UI, UI_WITHOUT_REGION) || pluginDescription(element) || inSystemSettings(element, scan));
    }
    eligibleCache.set(element, { scan, val: isElig });
    return isElig;
  }

  return {
    ancestors,
    matches,
    isBrandName,
    userNamed,
    inProtectedEntityRowWithActions,
    protectionTokens,
    protectionToken,
    protectionChanged,
    refreshProjectNames,
    hasExplicitUserContentProtection,
    modelUiLabel,
    projectSelectorPlaceholderLabel,
    isRelativeTimeBadge,
    isElapsedDurationNode,
    isProtectedElement,
    blocked,
    inContentHostRegion,
    hasUiContext,
    isDialogPromptParagraph,
    eligible,
  };
}
