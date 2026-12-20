/* Original runtime engine for GravityBox. Runs in an isolated CDP world; no application code is patched. */
(function bootstrapRuntime() {
  'use strict';
  const options = globalThis.__GRAVITYBOX_BOOT__;
  try {
    if (typeof window !== 'undefined' && window.self !== window.top) return;
  } catch {
    return;
  }
  if (!options || location.origin !== options.origin) return;
  if (options.path === '/fixture' && location.pathname !== '/fixture') return;
  const allowedPath=location.pathname==='/'||/^\/(?:feeds|history|sidecars|customizations|automations|settings|settings-standalone|terminal-standalone|new-project|multi|artifact|s|chatski-connect)(?:\/.*)?$/i.test(location.pathname)||/^\/c(?:\/|\/(?:[0-9a-f-]{36}|_new)(?:\/.*)?)?$/i.test(location.pathname)||/^\/(?:forked|view|battle)\/.*$/i.test(location.pathname)||(options.path==='/fixture'&&location.pathname==='/fixture');
  if(!allowedPath)return;
  if(options.conservative&&/^\/(?:oauth|auth|login|sign-in)(?:\/|$)/i.test(location.pathname))return;
  // Recognize the actual system-settings shell, then admit only its content pane.
  // Project navigation, editable values, chat and code keep their existing protection.
  const normalize = s => s.replace(/\s+/g, ' ').trim();
  const lower = s => s.toLowerCase();
  const foldKey = s => lower(s).replace(/[\u2018\u2019]/g, "'");
  const nodeSlots = new WeakMap();
  const conservative = !!options.conservative;
  const restrictedAdaptiveRoute = () => false;
  let routeExcluded = false;
  let scanCount = 0;

  const uiHelpers = typeof createEngineSettingsAndPluginHelpers === 'function'
    ? createEngineSettingsAndPluginHelpers({
        options,
        normalize,
        nodeSlots,
        getScanCount: () => scanCount,
        getRouteExcluded: () => routeExcluded,
        restrictedAdaptiveRoute,
        getBlocked: () => blocked,
      })
    : null;
  const originalText = uiHelpers ? uiHelpers.originalText : (el => el?.textContent || '');
  const systemSettingsPane = uiHelpers ? uiHelpers.systemSettingsPane : (() => null);
  const inSystemSettings = uiHelpers ? uiHelpers.inSystemSettings : (() => false);
  const settingsProjectName = uiHelpers ? uiHelpers.settingsProjectName : (() => false);
  const pluginDescription = uiHelpers ? uiHelpers.pluginDescription : (() => false);
  const pluginCatalog = uiHelpers ? uiHelpers.pluginCatalog : (() => []);

  if(options.path!=='/fixture'&&(options.shellValidated===false||(options.conservative&&!options.shellValidated))){
    const ready=()=>!!document.body&&(!!systemSettingsPane()||(!!document.querySelector('[aria-label*="Sidebar" i],[aria-label*="侧边栏"],[aria-label*="边栏"],[data-testid*="sidebar" i],[data-testid="agent-input-box"]')&&!!document.querySelector('[data-testid="model-selector-trigger"],a[href="/history"],a[href="/customizations"],[data-testid="agent-input-box"],textarea,input'))||(/^\/(?:settings(?:\/[^?#]*)?|settings-standalone)$/.test(location.pathname)&&!!document.querySelector('[role="dialog"][aria-label="Settings"],[role="dialog"][aria-label="设置"],[data-testid*="settings"]')&&!!document.querySelector('[role="tablist"],nav,[role="navigation"],[data-testid="settings-sidebar"],[data-testid="settings-main-scroller"]'))||(location.pathname==='/terminal-standalone'&&!!document.querySelector('.xterm,.monaco-editor,[data-testid*="terminal"]')));
    if(!ready()){
      globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel();let stopped=false;let checkTimer=null;
      const runCheck=()=>{checkTimer=null;if(!stopped&&ready()){cancel();options.shellValidated=true;bootstrapRuntime();}};
      const watcher=new MutationObserver(()=>{if(!stopped&&checkTimer===null){checkTimer=setTimeout(runCheck,60);}});
      const timeout=setTimeout(()=>cancel(),5000);
      function cancel(){stopped=true;watcher.disconnect();if(checkTimer!==null){clearTimeout(checkTimer);checkTimer=null;}clearTimeout(timeout);delete globalThis.__GRAVITYBOX_PENDING_BOOT__;}
      globalThis.__GRAVITYBOX_PENDING_BOOT__={cancel};watcher.observe(document,{childList:true,subtree:true});return;
    }
    globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.();
    options.shellValidated=true;
  } else if (options.shellValidated === true) {
    globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.();
  }

  const KEY = '__GRAVITYBOX_ENGINE_V1__';
  const focusCtrl = typeof engineCreateFocusController === 'function'
    ? engineCreateFocusController()
    : { install() {}, remove() {} };
  if (options.translationEnabled === false) {
    if (globalThis[KEY]) {
      if (globalThis[KEY].state?.()?.runtimeId === options.runtimeId && globalThis[KEY].state?.()?.hudOnly === true && globalThis[KEY].getLanguageMode?.() === 'en') {
        globalThis[KEY].update?.(options.dictionary);
        globalThis.__GRAVITYBOX_ATTACH_HUD__?.();
        return;
      }
      try { globalThis[KEY].dispose?.({ keepHud: true }); } catch {}
    }
    try { globalThis.__GRAVITYBOX_OBS_FOCUS_DISPOSE__?.(); } catch {}
    focusCtrl.install();
    // HUD-only connection: expose the lifecycle contract without installing
    // translators, project markers, mutation observers or scan collectors.
    let dictionary = options.dictionary;
    const state = () => ({ active: true, hudOnly: true, version: dictionary.version, runtimeId: options.runtimeId,
      languageMode: 'en', pending: 0, scanCount: 0, translatedNodes: 0 });
    globalThis[KEY] = {
      state, getLanguageMode: () => 'en', refresh() {},
      update(next) { dictionary = next; }, setShortcutEnabled() {},
      dispose(opts) {
        globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.();
        focusCtrl.remove();
        if (!opts?.keepHud) { try { globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.(); } catch {} }
        delete globalThis[KEY];
        if (globalThis.__GRAVITYBOX_BOOT__ === options) delete globalThis.__GRAVITYBOX_BOOT__;
        return { restored: 0, skipped: 0, active: false };
      },
    };
    globalThis.__GRAVITYBOX_ATTACH_HUD__?.();
    return;
  }
  if (globalThis[KEY]) {
    if (globalThis[KEY].state?.()?.hudOnly) {
      try { globalThis[KEY].dispose?.({ keepHud: true }); } catch {}
    } else {
      globalThis[KEY].setShortcutEnabled?.(options.shortcutEnabled !== false);
      globalThis[KEY].update(options.dictionary);
      return;
    }
  }
  focusCtrl.install();
  let shortcutEnabled = options.path === '/fixture' && options.shortcutEnabled !== false;
  const ownedProjectMarkers = new Set();
  function entityAnchorPath(anchor) {
    try { const url = new URL(anchor.getAttribute('href') || '', location.href); return url.origin === location.origin ? url.pathname : ''; } catch { return ''; }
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
  function isBrandName(value) { return BRAND_NAMES.has(lower(normalize(value))); }

  const activeNodes = new Set();
  const observed = new Set();
  const inlineGroups = new WeakMap();
  const inlineGroupInlineElements = new WeakMap();
  const inlineGroupContainers = new Set();
  /* J04 conservative correction: templates whose translation cannot be laid out losslessly keep the
     complete English sentence and are reported (one whole-sentence candidate + layoutWarning). */
  const unsupportedInlineGroupReasons = new WeakMap();
  const unsupportedInlineGroupSet = new Set();

  let languageMode = options.translationEnabled === false ? 'en' : 'zh'; // 'zh' | 'en'
  let active = true;

  const scopeRoute = (el = null) => {
    if (inSystemSettings(el, scanCount)) return '/settings';
    const panel = el?.closest('[role="dialog"],[data-testid*="settings"],[data-testid*="preferences"]');
    if (panel && ((panel.getAttribute('data-testid') || '').match(/settings|preferences/) || /^(Settings|设置)$/i.test(panel.getAttribute('aria-label') || '') || Boolean(panel.querySelector('[data-testid="settings-sidebar"],[data-testid="settings-main-scroller"]')) || /^(Settings|设置)$/.test(panel.querySelector('h1,[role="heading"]')?.textContent?.trim() ?? ''))) return '/settings';
    return location.pathname === '/fixture' ? '/fixture' : /^\/customizations(?:\/installed)?$/.test(location.pathname) ? location.pathname : location.pathname.startsWith('/feeds') ? '/feeds' : location.pathname.startsWith('/settings') ? '/settings' : location.pathname.startsWith('/automations') ? '/automations' : location.pathname.startsWith('/sidecars') ? '/sidecars' : ['/', '/history'].includes(location.pathname) ? location.pathname : '/other';
  };
  const scopeKey = (key, kind, route = scopeRoute()) => `@ui:${route}|${kind}|${key}`;

  /* J02 SPA route guard. The bootstrap allow-list above is evaluated once per document, but the app
     is a SPA: in-app navigation keeps the same document and the same injected engine, so an
     out-of-list route (onboarding/oauth/login/unknown) used to keep receiving translations. */
  const ALLOWED_ROUTE = /^(?:\/|\/(?:feeds|history|sidecars|customizations|automations|settings|settings-standalone|terminal-standalone|new-project|multi|artifact|s|chatski-connect)(?:\/.*)?|\/c(?:\/|\/(?:[0-9a-f-]{36}|_new)(?:\/.*)?)?|\/(?:forked|view|battle)\/.*)$/i;
  const RESTRICTED_ROUTE = /^\/(?:onboarding|oauth|auth|login|sign-in)(?:\/|$)/i;
  let routeTimer = null;
  function routeAllowedNow() {
    if (options.path === '/fixture') return location.pathname === '/fixture';
    if (RESTRICTED_ROUTE.test(location.pathname)) return false;
    return ALLOWED_ROUTE.test(location.pathname);
  }
  function restoreAllSlots() {
    /* A fresh scan token invalidates the per-scan eligible/blocked caches; reusing the current
       scanCount would read a stale "eligible" entry and leave the Chinese text in place. */
    const scan = ++scanCount;
    for (const node of activeNodes) {
      if (!node.isConnected) { activeNodes.delete(node); continue; }
      const slots = nodeSlots.get(node);
      if (!slots?.size) { activeNodes.delete(node); continue; }
      for (const attr of [...slots.keys()]) updateValue(node, attr, scan);
    }
  }
  function applyRouteGuard(force = false) {
    const excluded = !routeAllowedNow();
    if (excluded === routeExcluded && !force) return routeExcluded;
    routeExcluded = excluded;
    try { globalThis.__GRAVITYBOX_HUD_V1__?.setRouteExcluded?.(routeExcluded); } catch {}
    if (excluded) {
      uiHelpers?.clearPluginCards();
      scheduler.suspendForRouteExclusion();
      restoreAllSlots();
    } else {
      scheduler.resumeFromRouteExclusion();
    }
    return routeExcluded;
  }
  function checkRoute() { if (active) applyRouteGuard(false); }
  routeExcluded = !routeAllowedNow();

  engineInjectMicroPatch();
  const toastCtrl = engineCreateToastController();
  const waiting = new Set();
  const settingsWaiting = new Set();
  let skippedRestores = 0;
  let maxSliceMs = 0;
  let lastCollectionTruncated = false;
  const pending = new Set();
  let projectNames = new Set();
  let projectSnapshotAt = -1;
  let projectQueryAt = -Infinity;
  let projectSearchDirty = true;

  function ancestors(element) {
    const result = [];
    while (element) {
      result.push(element);
      element = element.parentElement || (element.getRootNode()?.host ?? null);
    }
    return result;
  }
  function matches(element, selector) { try { return element.matches(selector); } catch { return false; } }
  /* J08: protection-state fingerprint per element. Presentational class churn (hover/active/
     animation utilities) keeps the token unchanged, so the observer can drop those mutations
     entirely instead of scheduling a subtree rescan and a recorded-node reconcile. Only state that
     can flip "translatable <-> protected" (protection-relevant classes, role, contenteditable,
     protection markers, data-testid) invalidates the element, and therefore its recorded subtree. */
  const ENTITY_TAB_ID_PREFIXES = ['file__', 'directory__', 'virtual__', 'artifact__', 'bgtask__', 'subagent__', 'subagent_convo__', 'side_question__', 'custom__', 'sidecar__', 'mcp_app__', 'terminal__'];
  const SYSTEM_TAB_IDS = new Set(['overview', 'fileExplorer', 'review', 'terminal', 'file__empty', 'side_question__draft', 'newTab__empty']);
  function isEntityTabId(tabId) {
    if (!tabId || SYSTEM_TAB_IDS.has(tabId) || tabId.startsWith('side_question__draft__')) return false;
    return ENTITY_TAB_ID_PREFIXES.some(prefix => tabId.startsWith(prefix));
  }
  function isEntityTabElement(el) {
    return Boolean(el && el.nodeType === Node.ELEMENT_NODE && isEntityTabId(el.getAttribute?.('data-tab-id') || ''));
  }
  function isFilePathElement(el) {
    return Boolean(el && el.nodeType === Node.ELEMENT_NODE && el.style?.unicodeBidi === 'embed' && el.parentElement?.style?.direction === 'rtl');
  }
  function inProtectedEntityRowWithActions(el) {
    return Boolean(el?.closest && BLOCKED_ROW_ACTION_PAIRS.some(([rowSel, actionSel]) => el.closest(rowSel) && !el.closest(actionSel)));
  }
  const protectionTokens = new WeakMap();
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
    const entityFlags =
      (isEntityTabElement(el) ? 'T' : '') +
      ((el.hasAttribute('data-uri') && testid !== 'comment-pill') ? 'U' : '') +
      ((el.hasAttribute('data-file-uri') && el.hasAttribute('data-line-number')) ? 'L' : '') +
      ((testid.startsWith('fastpick-item-') && /(?:^\/|:\/\/)/.test(el.getAttribute('data-item-id') || '')) ? 'F' : '');
    return protective + '|' + (el.getAttribute('role') || '') + '|' + (el.getAttribute('contenteditable') || '') +
      '|' + (el.hasAttribute('data-gravitybox-protect') ? 'p' : '') + (el.hasAttribute('data-gravitybox-user-content') ? 'u' : '') + (el.hasAttribute('data-gravitybox-user-name') ? 'n' : '') + (el.hasAttribute('data-line-tokens') ? 't' : '') +
      '|' + (el.hasAttribute('data-message-id') ? 'm' : '') + (el.hasAttribute('data-message-author-role') ? 'a' : '') +
      '|' + isProtectedHref(el) +
      '|' + testid +
      '|' + entityFlags;
  }
  const EMPTY_PROTECTION_TOKEN = '|||||||';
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
    if (projectSearchDirty) { if (now - projectQueryAt < 750) return; }
    else if (now - projectQueryAt < 5000) { projectSnapshotAt = scan; return; }
    projectSnapshotAt = scan; projectQueryAt = now; projectSearchDirty = false;
    const next = new Set();
    for (const node of document.querySelectorAll('[data-testid="project-header"]')) {
      const name = normalize(node.textContent || '');
      if (!name) continue;
      next.add(name);
      /* Tag the button that carries a project name so later mutation/removal is noticed even
         after the header itself is gone; the class is also part of PROTECTED. Guard the write:
         classList.add on an element that already has the class is a no-op, but an unconditional
         write produced a mutation on every scan and drove the flush timer into a busy loop. */
      if (matches(node, 'button,[role="button"]') && !node.classList.contains('gravitybox-project-name')) { node.classList.add('gravitybox-project-name'); ownedProjectMarkers.add(new WeakRef(node)); }
    }
    projectNames = next;
  }
  const blockedCache = new WeakMap();
  const eligibleCache = new WeakMap();

  const MODEL_LABELS = new Set(['Model', 'Usage', 'View Usage', 'Weekly limit', 'Daily limit', 'Weekly Limit Remaining', 'Five Hour Limit Remaining', 'Gemini Models', 'Claude and GPT models', 'Gemini Argon', 'Gemini Argon Weekly Limit', 'Gemini Carbon', 'Gemini Carbon Weekly Limit', 'Gemini 4 Argon', 'Gemini 4 Argon Weekly Limit', 'Gemini 4 Carbon', 'Gemini 4 Carbon Weekly Limit', 'New', 'Notice', 'Unavailable', 'Refreshing...', 'No quota information available.', '% left']);
  const MODEL_RESET_LABEL = /^(?:(?:Weekly|Daily|\d+[smhd])\s+limit,\s*|Out of quota\s*·\s*)?resets in (?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i;
  function hasExplicitUserContentProtection(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    return Boolean(element.closest?.(USER_CONTENT) || ancestors(element).some(el => matches(el, USER_CONTENT)));
  }

  function modelUiLabel(element) {
    if (!element || element.childElementCount || hasExplicitUserContentProtection(element) || !element.closest('[role="menu"],[role="tooltip"],[data-testid="model-selector-panel"],[data-testid="model-quota-panel"],[data-select-popup]')) return false;
    const original = nodeSlots.get(element.firstChild)?.get('')?.original ?? element.textContent ?? '';
    const value = normalize(original);
    if (!MODEL_LABELS.has(value) && !MODEL_LIMIT_LABEL.test(value) && !MODEL_PERCENT_LEFT.test(value) && !MODEL_GROUP_LABEL.test(value) && !MODEL_RESET_LABEL.test(value)) return false;
    // Only fixed interface labels may cross model containers. Content, names and editors stay protected.
    return ancestors(element).every(el => !matches(el, PROTECTED) || (el.hasAttribute('data-testid') && /model/.test(el.getAttribute('data-testid')) && !matches(el, '[data-gravitybox-protect],[contenteditable],.model-item')));
  }

  function isRelativeTimeBadge(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE || element.childElementCount || hasExplicitUserContentProtection(element)) return false;
    // A time-shaped user title/body is still user content. Only a leaf badge inside a known row
    // can bypass the row's protection; use its saved original so Chinese does not change eligibility.
    const row = element.closest('[data-testid="conversation-row-sidebar"]');
    if (!row || element.matches('.truncate,[data-testid*="title"]') || element.closest('.truncate,[data-gravitybox-protect],.markdown,.prose,[data-message-author-role]')) return false;
    if (ancestors(element).some(el => el !== row && el.matches(PROTECTED))) return false;
    const text = element.firstChild;
    const original = nodeSlots.get(text)?.get('')?.original ?? element.textContent ?? '';
    return /^\d+(?:m|h|d|w|mo|y)$/.test(normalize(original));
  }
  function isElapsedDurationNode(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    return Boolean(
      element.closest(
        '[data-testid="tool-group-elapsed"],[data-testid="tool-group-collapsible"],[data-testid="running-row"],[data-testid="ephemeral-tool-status"]'
      )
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
    return inSystemSettings(el, scan) && matches(el, SETTINGS_MODEL_WIDGET) && Boolean(el.closest('[data-testid*="model"]'));
  }
  function blocked(element, scan = 0) {
    if(routeExcluded||restrictedAdaptiveRoute())return true;
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return true;
    const cached = blockedCache.get(element);
    if (cached !== undefined && cached.scan === scan) return cached.val;
    let isProt;
    // Explicit J01 user-content markers and their descendants are unconditionally protected before any exceptions.
    if (hasExplicitUserContentProtection(element)) {
      isProt = true;
    } else if (
      inSystemSettings(element, scan) &&
      ancestors(element).some(
        el =>
          el.classList?.contains('font-mono') &&
          (/^(pre|pre-wrap|break-spaces)$/.test(el.style.whiteSpace) ||
            el.classList.contains('whitespace-pre') ||
            el.classList.contains('whitespace-pre-wrap') ||
            el.classList.contains('whitespace-break-spaces')),
      )
    ) {
      isProt = true;
    } else if (isRelativeTimeBadge(element) || modelUiLabel(element)) {
      isProt = false;
    } else if (userNamed(element) || settingsProjectName(element,scan) || inProtectedEntityRowWithActions(element)) {
      isProt = true;
    } else {
      const dialogProjectBtn = element.closest?.('[role="dialog"] button, [role="dialog"] [role="button"]');
      const isDialogProject = Boolean(dialogProjectBtn && projectNames.has(normalize(originalText(dialogProjectBtn))));
      isProt = isDialogProject || ancestors(element).some(el => isProtectedElement(el, scan));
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
    if (!element.classList?.contains('agy-hover-label') || element.closest('button,a[href],[role="button"]')) return false;
    return OVERVIEW_SECTION_LABELS.has(normalize(originalText(element)));
  }
  function hasUiContext(element, withRegion, withoutRegion) {
    if (!element) return false;
    if (inContentHostRegion(element)) {
      return Boolean(element.closest(withoutRegion)) || isContentHostEmptyState(element) || isOverviewSectionLabel(element);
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
    if (dialogLabel === 'Settings' || dialogLabel === '设置' || dialog.querySelector('aside,[data-testid*="settings"]')) return false;
    return Boolean(dialog.querySelector('[data-testid*="confirm"],button'));
  }
  function eligible(element, scan = 0) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    const cached = eligibleCache.get(element);
    if (cached !== undefined && cached.scan === scan) return cached.val;
    let isElig;
    if (hasExplicitUserContentProtection(element)) {
      isElig = false;
    } else if (isRelativeTimeBadge(element) || modelUiLabel(element)) {
      isElig = true;
    } else if (isDialogPromptParagraph(element)) {
      isElig = !blocked(element, scan);
    } else if (conservative&&(!element||!element.closest('button,[role="button"],[role="tab"],[role="menuitem"],[role="tooltip"],[role="alert"],[role="status"],label,h1,h2,h3,h4,a[href],[role="navigation"],[data-testid*="card"],[data-testid="cascade-system-message-toolbar"],[contenteditable="true"][role="combobox"]+p,[data-select-popup],[role="menu"],[role="listbox"],[role="option"],[data-testid*="empty"],[data-testid*="sidecar"],[data-testid*="trigger"],[data-testid*="modal"],[data-testid="toast-notification"],[data-testid="ssh-connect-progress"],[data-testid="ssh-connect-error"],[data-testid="ssh-config-file"],[data-testid="ssh-machine-switcher-status"],[data-testid="settings-title-bar-text"]'))&&!pluginDescription(element)&&!inSystemSettings(element,scan)) {
      isElig = false;
    } else {
      isElig = !blocked(element, scan) && (hasUiContext(element, UI, UI_WITHOUT_REGION) || pluginDescription(element) || inSystemSettings(element,scan));
    }
    eligibleCache.set(element, { scan, val: isElig });
    return isElig;
  }

  const translationCore = createEngineTranslationCore({
    initialDictionary: options.dictionary,
    conservative,
    normalize,
    lower,
    foldKey,
    isBrandName,
    scopeRoute,
    scopeKey,
    pluginDescription,
    isRelativeTimeBadge,
    isElapsedDurationNode,
  });

  function getValue(node, attr) { return attr ? node.getAttribute(attr) : node.nodeValue; }
  function setValue(node, attr, value) {
    /* Writing a value that is already there still produces a MutationObserver record for an
       observed attribute, which re-schedules this node indefinitely. */
    if (getValue(node, attr) === value) return;
    if (attr) node.setAttribute(attr, value); else node.nodeValue = value;
  }
  /* Single source of truth for "may this node/attribute currently hold a translation?". Having one
     predicate is what keeps translation and restoration in agreement: when they disagreed, a value
     flip-flopped between English and Chinese on every scan. */
  function translatable(node, attr, scan) {
    if (attr) return attributeAllowed(node, attr);
    return eligible(node.parentElement, scan);
  }
  function elementHasActiveTranslation(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (inlineGroups.has(el)) return true;
    for (const attr of TRANSLATABLE_ATTRS) {
      if (nodeSlots.get(el)?.has(attr)) return true;
    }
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE && nodeSlots.get(child)?.has('')) return true;
    }
    return false;
  }
  function syncElementLocFlag(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
    if (languageMode === 'zh' && elementHasActiveTranslation(el)) {
      const isCardRoleButton =
        el.getAttribute?.('role') === 'button' &&
        (Boolean(el.querySelector?.('p,div,ul,ol,h1,h2,h3,h4,h5,h6')) ||
          (!inlineGroups.has(el) && !Array.from(el.childNodes).some(c => c.nodeType === Node.TEXT_NODE && nodeSlots.get(c)?.has(''))));
      if (isCardRoleButton) {
        delete el.dataset.gravityboxLoc;
      } else {
        el.dataset.gravityboxLoc = '1';
      }
    } else {
      delete el.dataset.gravityboxLoc;
    }
  }

  const inlineGroupEngine = createEngineInlineGroups({
    conservative,
    normalize,
    nodeSlots,
    activeNodes,
    waiting,
    inlineGroups,
    inlineGroupInlineElements,
    inlineGroupContainers,
    unsupportedInlineGroupReasons,
    unsupportedInlineGroupSet,
    eligible,
    blocked,
    inSystemSettings,
    inContentHostRegion,
    getDictionary: translationCore.getDictionary,
    getLanguageMode: () => languageMode,
    getLastMatchedKeys: translationCore.getLastMatchedKeys,
    translation: translationCore.translation,
    getValue,
    setValue,
    auditRecord: (orig, cur, el, kind, matches) => auditAndCollector.auditRecord(orig, cur, el, kind, matches),
    syncElementLocFlag,
  });

  const auditAndCollector = createEngineAuditAndCollector({
    conservative,
    normalize,
    nodeSlots,
    activeNodes,
    observed,
    inlineGroups,
    inlineGroupContainers,
    unsupportedInlineGroupReasons,
    getLanguageMode: () => languageMode,
    setLanguageMode: (next) => { languageMode = next; },
    getRouteExcluded: () => routeExcluded,
    restrictedAdaptiveRoute,
    nextScanCount: () => ++scanCount,
    recordMaxSliceMs: (ms) => { maxSliceMs = Math.max(maxSliceMs, ms); },
    setLastCollectionTruncated: (v) => { lastCollectionTruncated = v; },
    getDictionary: translationCore.getDictionary,
    getCustomTemplateRules: translationCore.getCustomTemplateRules,
    getTemplateRules: translationCore.getTemplateRules,
    entryFor: translationCore.entryFor,
    isBrandName,
    scopeRoute,
    scopeKey,
    inSystemSettings,
    isDialogPromptParagraph,
    userNamed,
    attributeAllowed,
    blocked,
    eligible,
    hasUiContext,
    pluginDescription,
    refreshProjectNames,
    inlineGroupFor: inlineGroupEngine.inlineGroupFor,
    isInlineGroupContainer: inlineGroupEngine.isInlineGroupContainer,
    compositePromptGroup: inlineGroupEngine.compositePromptGroup,
    groupDisplayedTemplate: inlineGroupEngine.groupDisplayedTemplate,
    groupTemplate: inlineGroupEngine.groupTemplate,
    invalidateInlineGroup: inlineGroupEngine.invalidateInlineGroup,
    getValue,
    setValue,
    translatable,
    syncElementLocFlag,
  });

  function updateValue(node, attr = '', scan = 0) {
    let slots = nodeSlots.get(node);
    const old = slots?.get(attr);
    const current = getValue(node, attr);
    const el = attr ? node : node.parentElement;
    if (current === null) {
      if (slots) { slots.delete(attr); if (!slots.size) activeNodes.delete(node); }
      syncElementLocFlag(el);
      return;
    }
    if (!translatable(node, attr, scan)) {
      /* No longer allowed: put the original back (only if we are the ones who changed it), then
         drop the slot so a later re-entry starts from the real text instead of a stale value. */
      if (old && current === old.last) setValue(node, attr, old.original);
      if (slots) { slots.delete(attr); if (!slots.size) activeNodes.delete(node); }
      syncElementLocFlag(el);
      return;
    }
    if (old?.group) {
      if (current !== old.last && current !== old.original) {
        const group = old.group;
        inlineGroupEngine.invalidateInlineGroup(group);
        if (group && inlineGroupEngine.tryTranslateInlineGroup(group, scan)) return;
        if (node.parentElement && node.parentElement !== group && inlineGroupEngine.tryTranslateInlineGroup(node.parentElement, scan)) return;
      } else return;
    }
    if (!attr) {
      const outerComposite = node.parentElement?.parentElement;
      if (outerComposite && !inlineGroups.has(outerComposite) && inlineGroupEngine.compositePromptGroup(outerComposite, scan)) {
        if (inlineGroupEngine.tryTranslateInlineGroup(outerComposite, scan)) return;
      }
    }
    const retained = nodeSlots.get(node)?.get(attr);
    const original = retained && current === retained.last ? retained.original : current;
    translationCore.setLastMatchedKeys([]);
    const next = modelUiLabel(el) && normalize(original) === 'New'
      ? (translationCore.setLastMatchedKeys(['New']), '新')
      : translationCore.translation(original, el, attr === 'placeholder' ? 'placeholder' : engineInferKind(el));
    if (next !== original) {
      if (!slots) { slots = new Map(); nodeSlots.set(node, slots); }
      slots.set(attr, { original, last: next, matchedKeys: [...translationCore.getLastMatchedKeys()], dictionaryVersion: translationCore.getDictionary().version });
      activeNodes.add(node);
    } else {
      if (slots) {
        slots.delete(attr);
        if (!slots.size) activeNodes.delete(node);
      }
    }
    const targetVal = languageMode === 'en' ? original : next;
    if (current !== targetVal) setValue(node, attr, targetVal);
    auditAndCollector.auditRecord(original, targetVal, el, attr ? 'attribute' : engineInferKind(el), nodeSlots.get(node)?.get(attr)?.matchedKeys ?? []);

    syncElementLocFlag(el);
  }

  /* `input` / `textarea` are PROTECTED so their typed value is never touched, but their
     translated metadata (placeholder / title / aria-label / data-tooltip) is not user content:
     the app renders Chinese UI labels there, so those attributes are handled before the block. */
  function attributeAllowed(element, attribute) {
    if(routeExcluded||restrictedAdaptiveRoute())return false;
    if (!TRANSLATABLE_ATTRS.includes(attribute)) return false;
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    if (hasExplicitUserContentProtection(element)) return false;
    const original = nodeSlots.get(element)?.get(attribute)?.original ?? element.getAttribute(attribute) ?? '';
    const row = element.closest('[data-testid="conversation-row-sidebar"]');
    if (row && element.matches('button,[role="button"]') && ['More options','Pin conversation','Unpin conversation','Archive conversation','Unarchive conversation','Delete conversation'].includes(normalize(original))) {
      return ancestors(element).every(el=>!matches(el,PROTECTED)||el===row);
    }
    if (userNamed(element)) return false;
    if (inProtectedEntityRowWithActions(element)) return false;
    if (attribute === 'title' && element.matches('[data-testid="webview-download-open"]')) return false;
    if (attribute === 'aria-label' && element.matches('button[data-testid="model-selector-trigger"],[role="button"][data-testid="model-selector-trigger"]')
        && /^Select model,\s*current:\s*.+$/i.test(original)) {
      return ancestors(element).every(el => !isProtectedElement(el, scanCount) || el === element);
    }
    const protectedParents = ancestors(element).filter(el => isProtectedElement(el, scanCount));
    if (protectedParents.some(el => el !== element || !['INPUT', 'TEXTAREA'].includes(el.tagName))) return false;
    // These first-party controls have no UI ancestor. Keep the exception exact so arbitrary
    // form metadata outside known UI (including the unknown-area fixture) remains untouched.
    if (attribute==='placeholder' && element.matches('input') && normalize(original)==='Search customizations...') return true;
    if (attribute==='aria-label' && (normalize(original)==='Customizations views' || (element.tagName==='NAV' && (normalize(original)==='File path breadcrumbs' || normalize(original)==='Sidebar')))) return true;
    return hasUiContext(element, UI, UI_WITHOUT_REGION);
  }

  const STATIC_PROTECTED_OBS_SELECTOR =
    '[data-gravitybox-protect],.monaco-editor,.xterm,[data-message-id],[data-message-author-role],[data-testid="planner-response-text"],.markdown,.prose,pre,code,.code-block,.code-line,.line-content,[data-line-tokens],.notebook-code-cell,.notebook-code-input,.notebook-output-text,[data-testid="csv-scroll-viewport"],[data-testid="lsp-reference-item"],[contenteditable]:not([contenteditable="false"]),[role="tree"],[role="treeitem"],[data-file-uri][data-line-number]:not([data-testid="comment-box-row"]):not([data-testid="comment-thread-row"]),[data-testid="workspace-trust-folder"],[data-testid="session-live-thinking-body"],[data-testid="live-browser-tab-address"],[data-testid="automation-command-text"],[data-testid="dynamic-oauth-callback-uri"]';

  const scheduler = createEngineScheduler({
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
    translatable,
    getValue,
    updateValue,
    inlineGroupEngine,
    uiHelpers,
    toastCtrl,
    staticProtectedObsSelector: STATIC_PROTECTED_OBS_SELECTOR,
    getActive: () => active,
    getRouteExcluded: () => routeExcluded,
    getLanguageMode: () => languageMode,
    checkRoute,
    nextScanCount: () => ++scanCount,
    refreshProjectNames,
    markProjectSearchDirty: () => { projectSearchDirty = true; },
    isProjectSearchDirty: () => projectSearchDirty,
    recordMaxSliceMs: (ms) => { maxSliceMs = Math.max(maxSliceMs, ms); },
  });

  const api = {
    refresh() {
      if (!active) return api.state();
      checkRoute();
      uiHelpers?.markSettingsLookupDirty();
      const pane = systemSettingsPane();
      if (pane) {
        pending.add(uiHelpers?.getSettingsPaneCache?.()?.root || pane);
        scheduler.flushIfIdle();
      } else {
        scheduler.schedule(document);
      }
      return api.state();
    },
    update(next) {
      if (!active || !next || next.schema !== 1 || typeof next.version !== 'string' || !next.entries) throw new Error('Invalid dictionary');
      checkRoute();
      uiHelpers?.markSettingsLookupDirty();
      const curDict = translationCore.getDictionary();
      const changed = next.version !== curDict.version || JSON.stringify(next.templateRules ?? null) !== JSON.stringify(curDict?.templateRules ?? null);
      if (!changed) return api.refresh();
      translationCore.rebuildIndex(next);
      scheduler.startDictionaryUpdatePass();
      return api.state();
    },
    toggleLanguage(mode) { return auditAndCollector.toggleLanguage(mode); },
    getLanguageMode() { return languageMode; },
    setShortcutEnabled(enabled) { shortcutEnabled = options.path === '/fixture' && enabled === true; return { enabled: shortcutEnabled }; },
    draftState() { return engineComputeDraftState(); },
    maintenanceState() { return engineComputeMaintenanceState(); },
    collectUntranslated(opts = {}) { return auditAndCollector.collectUntranslated(opts); },
    pluginCatalog() { return pluginCatalog(); },
    ruleCatalog() { return translationCore.getRuleCatalog(); },
    capabilities() { return ENGINE_TEMPLATE_CAPABILITIES; },
    startAudit(knownKeys = []) { return auditAndCollector.startAudit(knownKeys); },
    stopAudit() { return auditAndCollector.stopAudit(); },
    auditUi(knownKeys = []) { return auditAndCollector.auditUi(knownKeys); },
    state() {
      const stats = scheduler.getStats();
      return {
        active, version: translationCore.getDictionary().version, translatedNodes: activeNodes.size,
        groups: inlineGroupContainers.size,
        observedRoots: observed.size, pending: waiting.size + settingsWaiting.size + pending.size,
        scanCount, maxSliceMs, lastCollectionTruncated, languageMode, routeExcluded, runtimeId: options.runtimeId,
        reconcileChecks: stats.reconcileChecks, reconcilePasses: stats.reconcilePasses, reconcilePending: stats.reconcilePending,
        capabilities: ENGINE_TEMPLATE_CAPABILITIES,
        unsupportedGroups: unsupportedInlineGroupSet.size,
        skippedRestores, queueTrimmed: stats.queueTrimmed, droppedBatches: stats.droppedBatches
      };
    },
    dispose(opts) {
      if (!opts?.keepHud) { try { globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.(); } catch {} }
      auditAndCollector.clearAudit();
      active = false;
      scheduler.disposeScheduler();
      if (routeTimer) { clearInterval(routeTimer); routeTimer = null; }
      try { window.removeEventListener('popstate', checkRoute); window.removeEventListener('hashchange', checkRoute); } catch {}
      focusCtrl.remove();
      if (typeof window !== 'undefined') window.removeEventListener('keydown', handleKeydown, true);
      toastCtrl.clearToast();
      const style = document.getElementById('__gravitybox_micro_patch__');
      if (style) style.remove();
      const { restored, skipped } = engineRestoreSlotsOnDispose({ activeNodes, nodeSlots, getValue, setValue, ownedProjectMarkers });
      skippedRestores = skipped;
      uiHelpers?.resetAll();
      if (globalThis.__GRAVITYBOX_BOOT__ === options) delete globalThis.__GRAVITYBOX_BOOT__;
      activeNodes.clear(); observed.clear(); inlineGroupContainers.clear(); unsupportedInlineGroupSet.clear(); delete globalThis[KEY];
      return { restored, skipped, active: false };
    }
  };

  const handleKeydown = engineCreateShortcutHandler({
    isShortcutEnabled: () => shortcutEnabled,
    isRouteExcluded: () => routeExcluded,
    toggleLanguage: () => api.toggleLanguage(),
    showToast: (msg) => toastCtrl.showToast(msg),
  });

  if (typeof window !== 'undefined' && options.path === '/fixture') {
    window.addEventListener('keydown', handleKeydown, true);
  }

  globalThis.__GRAVITYBOX_OBS_FOCUS_DISPOSE__?.();
  globalThis[KEY] = api;
  globalThis.__GRAVITYBOX_ATTACH_DEEP_SCAN__?.();
  globalThis.__GRAVITYBOX_ATTACH_HUD__?.();
  try {
    window.addEventListener('popstate', checkRoute);
    window.addEventListener('hashchange', checkRoute);
    /* pushState() fires no event of its own; a light poll plus the flush/observer checks above catch
       in-app navigation even when the router swaps the URL before it renders the new view. */
    routeTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      checkRoute();
    }, 2000);
    if (typeof routeTimer?.unref === 'function') routeTimer.unref();
  } catch {}
  scheduler.observe(document); scheduler.schedule(document);
})();
