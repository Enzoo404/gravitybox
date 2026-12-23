import {
  SETTINGS_SCREEN_RE,
  SETTINGS_NAV_SET,
} from './engine-protection-rules.js';

/**
 * Antigravity 运行时 UI 辅助模块：微补丁样式注入、Toast 通知、草稿/维护状态探测、
 * 系统设置面板识别与插件目录卡片扫描。
 * 在经典 IIFE 中位于 engine.js 之前加载。
 */

export function engineVisibleUi(el) {
  if (!el?.getClientRects().length) return false;
  const rect = el.getBoundingClientRect();
  return rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth && getComputedStyle(el).visibility !== 'hidden';
}

export function engineInjectMicroPatch() {
  try {
    if (typeof document === 'undefined' || document.getElementById('__gravitybox_micro_patch__')) return;
    const target = document.head || document.documentElement;
    if (!target) return;
    const style = document.createElement('style');
    style.id = '__gravitybox_micro_patch__';
    style.textContent = `
        button[data-gravitybox-loc="1"], [role="button"][data-gravitybox-loc="1"], [role="tab"][data-gravitybox-loc="1"],
        button[data-gravitybox-ui], [role="button"][data-gravitybox-ui], [role="tab"][data-gravitybox-ui] {
          white-space: nowrap;
        }
        p[data-gravitybox-loc="1"], .description[data-gravitybox-loc="1"],
        p[data-gravitybox-ui], .description[data-gravitybox-ui] {
          line-height: 1.5;
        }
      `;
    target.appendChild(style);
  } catch {}
}

export function engineCreateToastController() {
  let toastTimer = null;

  function showToast(message, duration = 1200) {
    try {
      if (typeof document === 'undefined') return;
      let toast = document.getElementById('__gravitybox_toast__');
      if (!toast) {
        toast = document.createElement('div');
        toast.id = '__gravitybox_toast__';
        toast.setAttribute('data-gravitybox-protect', 'true');
        Object.assign(toast.style, {
          position: 'fixed',
          top: '16px',
          right: '16px',
          zIndex: '2147483647',
          pointerEvents: 'none',
          padding: '8px 16px',
          borderRadius: '20px',
          fontSize: '12px',
          fontWeight: '500',
          lineHeight: '1.4',
          fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
          color: '#ffffff',
          background: 'rgba(30, 30, 35, 0.78)',
          backdropFilter: 'blur(12px)',
          WebkitBackdropFilter: 'blur(12px)',
          border: '1px solid rgba(255, 255, 255, 0.18)',
          boxShadow: '0 8px 32px rgba(0, 0, 0, 0.36)',
          transition: 'opacity 0.25s cubic-bezier(0.16, 1, 0.3, 1), transform 0.25s cubic-bezier(0.16, 1, 0.3, 1)',
          transform: 'translateY(-4px)',
          opacity: '0',
        });
        (document.body || document.documentElement).appendChild(toast);
      }
      const reduceMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      toast.style.transition = reduceMotion ? 'none' : 'opacity 0.25s ease, transform 0.25s ease';
      toast.textContent = message;
      requestAnimationFrame(() => {
        toast.style.opacity = '1';
        toast.style.transform = 'translateY(0)';
      });
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(-4px)';
        toastTimer = setTimeout(() => {
          if (toast && toast.parentNode) toast.remove();
          toastTimer = null;
        }, 300);
      }, duration);
    } catch {}
  }

  function clearToast() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    const toast = typeof document !== 'undefined' ? document.getElementById('__gravitybox_toast__') : null;
    if (toast) toast.remove();
  }

  return { showToast, clearToast };
}

export function engineCreateFocusController() {
  function reportWindowFocus() {
    try {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (typeof globalThis.__gravityboxWindowFocus === 'function') {
        globalThis.__gravityboxWindowFocus(String(Date.now()));
      }
    } catch {}
  }
  function handleVisibilityFocus() {
    if (typeof document === 'undefined' || !document.hidden) reportWindowFocus();
  }
  return {
    install() {
      if (typeof window !== 'undefined') window.addEventListener('focus', reportWindowFocus, true);
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', handleVisibilityFocus, true);
    },
    remove() {
      if (typeof window !== 'undefined') window.removeEventListener('focus', reportWindowFocus, true);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', handleVisibilityFocus, true);
    },
  };
}

export function engineCreateShortcutHandler({
  isShortcutEnabled,
  isRouteExcluded,
  toggleLanguage,
  showToast,
}) {
  return function handleKeydown(event) {
    const target = event.composedPath?.()[0];
    const focused = target?.nodeType === Node.ELEMENT_NODE ? target : document.activeElement;
    if (!isShortcutEnabled() || event.repeat || event.defaultPrevented || isRouteExcluded() || focused?.closest?.('input,textarea,[contenteditable]:not([contenteditable="false"]),.monaco-editor,.xterm,[role="textbox"],[role="combobox"]')) return;
    if (event.metaKey && event.altKey && (event.code === 'KeyL' || event.key === 'l' || event.key === 'L')) {
      event.preventDefault();
      event.stopPropagation();
      const res = toggleLanguage();
      const msg = res.mode === 'zh'
        ? 'GravityBox · 已切换为简体中文 (⌥⌘L)'
        : 'GravityBox · Switched to English (⌥⌘L)';
      showToast(msg);
    }
  };
}

export function engineRestoreSlotsOnDispose({ activeNodes, nodeSlots, getValue, setValue, ownedProjectMarkers }) {
  let restored = 0;
  let skipped = 0;
  for (const node of activeNodes) {
    if (node.isConnected) {
      const slots = nodeSlots.get(node);
      if (slots) {
        for (const [attr, slot] of slots) {
          if (getValue(node, attr) === slot.last) {
            setValue(node, attr, slot.original);
            restored++;
          } else {
            skipped++;
          }
          const el = attr ? node : node.parentElement;
          if (el && el.nodeType === Node.ELEMENT_NODE) delete el.dataset.gravityboxLoc;
        }
      }
    }
  }
  for (const ref of ownedProjectMarkers) ref.deref()?.classList.remove('gravitybox-project-name');
  ownedProjectMarkers.clear();
  return { restored, skipped };
}

export function engineComputeDraftState() {
  const rendered = (e) => !!e?.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const draft = [...document.querySelectorAll('input,textarea,[contenteditable]:not([contenteditable="false"])')].some((e) => {
    /** @type {any} */
    const inputEl = e;
    return (
      rendered(inputEl) &&
      !inputEl.readOnly &&
      !inputEl.disabled &&
      !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'hidden', 'file'].includes(inputEl.type) &&
      (inputEl.value ?? inputEl.textContent ?? '').trim()
    );
  });
  const attachments = [...document.querySelectorAll('input[type="file"]')].some((e) => /** @type {HTMLInputElement} */ (e).files?.length > 0) ||
    [...document.querySelectorAll('[data-testid*="attachment"],[data-testid*="file-chip"],[data-testid*="context-chip"],[data-testid="attached-context-pill"],[data-testid="mcp-app-context-group-pill"]')].some(rendered);
  const unsaved = [...document.querySelectorAll('.tab.dirty,[data-dirty="true"],[role="tab"][aria-label*="unsaved" i]')].some(rendered);
  const generating = [...document.querySelectorAll('button,[role="button"]')].some((e) => {
    if (!rendered(e)) return false;
    if (e.getAttribute('data-testid') === 'input-cancel-button') return true;
    const label = (e.getAttribute('aria-label') || e.getAttribute('title') || e.textContent || '').trim();
    if (/^(?:Stop generating|Cancel generation|Cancel\s*[（(][^）)]+[）)]|停止生成|取消生成|终止生成|取消\s*[（(][^）)]+[）)])$/i.test(label)) return true;
    if (/^(?:Stop|停止)$/i.test(label) && Boolean(e.closest('[data-testid="agent-input-box"],.surface-composer'))) return true;
    return false;
  });
  return { busy: draft || attachments || unsaved || generating, draft, attachments, unsaved, generating };
}

export function engineComputeMaintenanceState() {
  const state = engineComputeDraftState();
  return {
    ...state,
    busy: state.busy || [...document.querySelectorAll('[role="dialog"],[role="menu"]')].some(engineVisibleUi),
  };
}

export function createEngineSettingsAndPluginHelpers({
  options,
  normalize,
  nodeSlots,
  getScanCount,
  getRouteExcluded,
  restrictedAdaptiveRoute,
  getBlocked,
}) {
  let settingsPaneCache = null;
  let settingsLookupDirty = true;
  let settingsLookupHref = '';
  let settingsScope = null;
  let settingsScopeScan = -1;
  let settingsHeadingsCache = null;
  let pluginCardsAt = -1;
  let pluginCards = [];
  let pluginCardSet = new Set();
  const PLUGIN_HREF_HINT_RE = /\/customizations\/(?:plugins|marketplaces)\//;
  const PLUGIN_PATH_RE = /^\/customizations\/(?:plugins\/[\w.-]+|marketplaces\/[\w.-]+\/plugins\/[\w.-]+)$/;
  const PLUGIN_BADGE_LABELS = new Set(['Official', '官方', 'Installed', '已安装', 'New', '新', 'Notice', '说明', 'Preview', '预览', 'Beta']);

  /* Entity names are never translated, but a build that translated them before this guard existed
     can still hold Chinese slots; report the recorded original so plugin metadata stays stable. */
  function originalText(element) {
    let out = '';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      out += nodeSlots.get(node)?.get('')?.original ?? node.nodeValue ?? '';
    }
    return out;
  }

  function findSettingsTabHost(pane) {
    if (!pane || pane.nodeType !== Node.ELEMENT_NODE) return null;
    const countDisplayChildren = (container) => {
      let count = 0;
      for (const child of container.children) {
        const display = /** @type {HTMLElement} */ (child).style?.display;
        if (display === 'none' || display === 'block') count++;
      }
      return count;
    };
    if (countDisplayChildren(pane) >= 2) return pane;
    for (const child of pane.children) {
      if (countDisplayChildren(child) >= 2) return child;
    }
    return null;
  }

  function settingsDialogRoot(el) {
    const root = el?.closest?.('[role="dialog"],[data-testid="settings-root"],[data-testid="settings-dialog"]');
    if (root) {
      if (root.querySelector('[data-testid="settings-sidebar"],[data-testid="settings-main-scroller"]')) {
        return root;
      }
      const labels = ['Settings', '设置', options.dictionary?.entries?.Settings].filter(Boolean);
      const hasHeader = [...root.querySelectorAll('h1')].some(e => labels.includes(normalize(originalText(e))) || labels.includes(normalize(e.textContent || '')));
      if (hasHeader) return root;
    }
    const sidebar = el?.closest?.('[data-testid="settings-sidebar"]');
    if (sidebar) {
      const scroller = document.querySelector('[data-testid="settings-main-scroller"]');
      if (scroller && !scroller.contains(sidebar) && !sidebar.contains(scroller)) {
        let common = sidebar.parentElement;
        while (common && !common.contains(scroller)) common = common.parentElement;
        if (common && common !== document.documentElement) return common;
      }
    }
    return null;
  }

  function systemSettingsPane() {
    const href = location.href;
    if (href !== settingsLookupHref) {
      settingsLookupHref = href;
      settingsLookupDirty = true;
    }
    if (!settingsPaneCache && !settingsLookupDirty) {
      return null;
    }
    const query = new URL(href).searchParams;
    const screen = query.get('settingsScreen');
    if (screen && !SETTINGS_SCREEN_RE.test(screen)) { settingsPaneCache = null; settingsLookupDirty = false; return null; }
    const cached = settingsPaneCache;
    // React can mount before updating the URL, and retain the dialog during its exit animation.
    // A validated, connected pane remains the same scope until it is replaced or detached.
    if (cached && cached.path === location.pathname && (!screen || screen === cached.screen)
      && cached.root.isConnected && cached.pane.isConnected && cached.root.contains(cached.pane)) {
      const modernValid = Boolean(cached.sidebar && cached.sidebar.isConnected && cached.root.contains(cached.sidebar) && !cached.pane.contains(cached.sidebar));
      const legacyValid = Boolean(cached.header && cached.heading && cached.heading.isConnected && cached.root.contains(cached.header) && cached.pane.contains(cached.heading) && !cached.pane.contains(cached.header));
      if (modernValid || legacyValid) return cached.pane;
    }
    if (cached) settingsLookupDirty = true;
    settingsPaneCache = null;
    if (!settingsLookupDirty) return null;
    settingsLookupDirty = false;
    const clean = e => (e?.textContent || '').replace(/\s+/g, ' ').trim();
    const rawLabel = e => normalize(originalText(e)) || clean(e);
    const isNavMatch = e => { const raw = rawLabel(e).toLowerCase(), cur = clean(e).toLowerCase(); return SETTINGS_NAV_SET.has(raw) || SETTINGS_NAV_SET.has(cur); };
    // Antigravity 2.42.0+ settings layout: explicit settings-sidebar + settings-main-scroller
    // without a mandatory <h1>Settings</h1> heading (supports both modal dialog and /settings-standalone).
    const mainScroller = document.querySelector('[data-testid="settings-main-scroller"]');
    if (mainScroller) {
      const dialogRoot = mainScroller.closest('[role="dialog"],[data-testid="settings-root"],[data-testid="settings-dialog"]');
      const searchRoot = dialogRoot || document;
      const sidebar = searchRoot.querySelector('[data-testid="settings-sidebar"]');
      if (sidebar && !mainScroller.contains(sidebar) && !sidebar.contains(mainScroller)) {
        const navigationButtons = [...sidebar.querySelectorAll('button')].filter(
          e => isNavMatch(e) || (e.getAttribute('data-testid') || '').startsWith('settings-nav-item-')
        );
        const names = new Set(navigationButtons.map(e => (e.getAttribute('data-testid') || rawLabel(e)).toLowerCase()));
        if (names.size >= 2) {
          let root = dialogRoot;
          if (!root) {
            let common = mainScroller.parentElement;
            while (common && !common.contains(sidebar)) common = common.parentElement;
            root = common && common !== document.documentElement ? common : (mainScroller.parentElement || mainScroller);
          }
          const close = root.querySelector('button[aria-label="Close"],button[aria-label="关闭"]');
          const titleBar = root.querySelector('[data-testid="settings-title-bar-text"]');
          const searchInputs = [...root.querySelectorAll('input[data-settings-search="true"],input[placeholder]')].filter(e => !mainScroller.contains(e));
          const outerButtons = [...root.querySelectorAll('h1,h2,button')].filter(e => !mainScroller.contains(e) && !sidebar.contains(e));
          const chrome = [...new Set([sidebar, ...outerButtons, ...searchInputs, ...(close ? [close] : []), ...(titleBar ? [titleBar] : [])])];
          const tabHost = findSettingsTabHost(mainScroller);
          settingsPaneCache = {
            root,
            pane: mainScroller,
            sidebar,
            header: null,
            heading: null,
            tabHost,
            chrome,
            path: location.pathname,
            screen,
          };
          return mainScroller;
        }
      }
    }
    const labels = ['Settings', '设置', options.dictionary?.entries?.Settings].filter(Boolean);
    const selectors = labels.map(label => '[role="dialog"][aria-label="' + CSS.escape(label) + '"]').concat('[data-testid="settings-root"]', '[data-testid="settings-dialog"]');
    for (const root of document.querySelectorAll(selectors.join(','))) {
      const header = [...root.querySelectorAll('h1')].find(e => labels.includes(rawLabel(e)) || labels.includes(clean(e)));
      if (!header) continue;
      const navigationButtons = [...root.querySelectorAll('button')].filter(e => isNavMatch(e) || (e.getAttribute('data-testid') || '').startsWith('settings-nav-item-'));
      const names = new Set(navigationButtons.map(e => rawLabel(e).toLowerCase()));
      if (names.size < 3) continue;
      const headings = [...root.querySelectorAll('h2')].filter(isNavMatch);
      const heading = headings.find(e => e.closest('[style*="display: block"]')) || headings[0];
      if (!heading) continue;
      /** @type {Element} */
      let pane = heading;
      while (pane.parentElement && root.contains(pane.parentElement) && !pane.parentElement.contains(header)) pane = pane.parentElement;
      if (pane !== root && pane.contains(heading) && !pane.contains(header)) {
        const close = root.querySelector('button[aria-label="Close"],button[aria-label="关闭"]');
        const searchInputs = [...root.querySelectorAll('input[data-settings-search="true"],input[placeholder]')].filter(e => !pane.contains(e));
        const sidebarChrome = [...root.querySelectorAll('h1,h2,button')].filter(e => !pane.contains(e));
        const tabHost = findSettingsTabHost(pane);
        settingsPaneCache = {
          root,
          pane,
          sidebar: null,
          header,
          heading,
          tabHost,
          chrome: [...new Set([header, ...navigationButtons, ...sidebarChrome, ...searchInputs, ...(close ? [close] : [])])],
          path: location.pathname,
          screen,
        };
        return pane;
      }
    }
    return null;
  }

  function inSystemSettings(element, scan) {
    if (scan !== settingsScopeScan || (settingsScope && !settingsScope.isConnected)) {
      settingsScopeScan = scan;
      settingsScope = systemSettingsPane();
    }
    return !!element && !!settingsScope && settingsScope.contains(element);
  }

  function settingsProjectName(element, scan) {
    const button = element?.closest?.('button');
    if (!button || inSystemSettings(button, scan)) return false;
    const pane = settingsScope;
    const root = pane?.closest('[role="dialog"],[data-testid="settings-root"],[data-testid="settings-dialog"]') || settingsDialogRoot(button);
    if (!root?.contains(button)) return false;
    if (pane ? pane.contains(button) : Boolean(button.closest('main,[role="tabpanel"]'))) return false;
    // Built-in footer/action controls below the project list are navigation, not project names.
    const testid = button.getAttribute('data-testid') || '';
    if (
      testid === 'settings-nav-item-Provide Feedback' ||
      testid === 'settings-nav-item-Give Feedback' ||
      testid === 'settings-upload-debug-bundle-button'
    ) return false;
    // The small standalone expansion control is built-in navigation, unlike project rows.
    const original = nodeSlots.get(button.firstChild)?.get('')?.original ?? button.textContent ?? '';
    if (button.matches('.mx-4.hover\\:underline:is(.text-xs,.text-sm)') && ['Show All', 'Show all', 'Show Less', 'Show less', '显示全部', 'Collapse', '收起'].includes(normalize(original))) return false;
    let start, next;
    if (settingsHeadingsCache && settingsHeadingsCache.scan === scan && settingsHeadingsCache.root === root && settingsHeadingsCache.pane === pane) {
      start = settingsHeadingsCache.start;
      next = settingsHeadingsCache.next;
    } else {
      const headings = [...root.querySelectorAll('h2')].filter(e => pane ? !pane.contains(e) : !e.closest('main,[role="tabpanel"]'));
      const label = e => normalize(originalText(e)) || (e.textContent || '').replace(/\s+/g, ' ').trim();
      start = headings.find(e => ['Projects', 'Project list', 'Workspaces', '项目列表', '项目', '工作区'].includes(label(e))) ?? null;
      next = start ? (headings.find(e => e !== start && (start.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING)) ?? null) : null;
      settingsHeadingsCache = { scan, root, pane, start, next };
    }
    if (!start || !(start.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
    return !next || !!(button.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  function isPluginLink(a) {
    const rawHref = a.getAttribute('href') || '';
    if (!PLUGIN_HREF_HINT_RE.test(rawHref)) return false;
    try {
      const u = new URL(a.href, location.href);
      return u.origin === location.origin && PLUGIN_PATH_RE.test(u.pathname);
    } catch {
      return false;
    }
  }

  function pluginCardRoots() {
    if (!/^\/customizations(?:\/installed)?$/.test(location.pathname)) {
      pluginCards = [];
      pluginCardSet.clear();
      pluginCardsAt = -1;
      return [];
    }
    const scanCount = getScanCount();
    if (pluginCardsAt === scanCount) return pluginCards;
    pluginCardsAt = scanCount;
    pluginCards = [];
    pluginCardSet = new Set();
    const pluginAnchors = [];
    for (const anchor of document.querySelectorAll('a[href]')) {
      if (isPluginLink(anchor)) pluginAnchors.push(anchor);
    }
    if (!pluginAnchors.length) return pluginCards;
    const anchorCount = new Map();
    for (const anchor of pluginAnchors) {
      for (let ancestor = anchor.parentElement; ancestor; ancestor = ancestor.parentElement) {
        if (ancestor.tagName === 'BODY' || ancestor.tagName === 'HTML' || ancestor.tagName === 'MAIN') break;
        anchorCount.set(ancestor, (anchorCount.get(ancestor) ?? 0) + 1);
      }
    }
    for (const anchor of pluginAnchors) {
      let card = anchor.parentElement;
      for (let i = 0; i < 7 && card; i++, card = card.parentElement) {
        if (card.tagName === 'BODY' || card.tagName === 'HTML' || card.tagName === 'MAIN') break;
        if (anchorCount.get(card) !== 1) break;
        if (card.querySelector('input,textarea,[contenteditable="true"],pre,code')) break;
        if (!card.querySelector('button,[role="button"]')) continue;
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let description = false, count = 0;
        while (walker.nextNode() && ++count < 300) {
          const n = walker.currentNode;
          if (n.parentElement.closest('a,button,[role="button"],svg,script,style')) continue;
          const text = normalize(n.nodeValue);
          if (text && !PLUGIN_BADGE_LABELS.has(text)) { description = true; break; }
        }
        if (description) {
          pluginCards.push({ card, anchor });
          pluginCardSet.add(card);
          break;
        }
      }
    }
    return pluginCards;
  }

  function pluginDescription(el) {
    if (!el || el.closest('a,button,[role="button"]')) return false;
    pluginCardRoots();
    if (!pluginCardSet.size) return false;
    for (let cur = el; cur; cur = cur.parentElement) {
      if (pluginCardSet.has(cur)) return true;
    }
    return false;
  }

  function pluginCatalog() {
    if (getRouteExcluded() || restrictedAdaptiveRoute()) return [];
    const blocked = getBlocked();
    const scanCount = getScanCount();
    const entries = [];
    for (const { card, anchor } of pluginCardRoots()) {
      if (blocked(card, scanCount)) continue;
      const parts = [], walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      let count = 0;
      while (walker.nextNode() && ++count < 300) {
        const n = walker.currentNode;
        if (n.parentElement.closest('a,button,[role="button"],svg,script,style') || blocked(n.parentElement, scanCount)) continue;
        const text = normalize(nodeSlots.get(n)?.get('')?.original ?? n.nodeValue);
        if (text && !['Official', '官方', 'Installed', '已安装', 'New', '新', 'Notice', '说明', 'Preview', '预览', 'Beta'].includes(text)) parts.push(text);
      }
      const u = new URL(anchor.href, location.href);
      const labelAttr = anchor.getAttribute('aria-label');
      const labelOriginal = normalize(nodeSlots.get(anchor)?.get('aria-label')?.original ?? labelAttr ?? originalText(anchor));
      for (const description of new Set(parts)) {
        entries.push({
          id: u.pathname.split('/').at(-1),
          name: labelOriginal.slice(0, 160),
          description: description.slice(0, 2000),
          truncated: description.length > 2000,
          source: location.pathname.endsWith('/installed') ? 'installed-view' : 'marketplace-view',
        });
        if (entries.length >= 250) break;
      }
      if (entries.length >= 250) break;
    }
    return entries;
  }

  return {
    originalText,
    settingsDialogRoot,
    systemSettingsPane,
    inSystemSettings,
    settingsProjectName,
    pluginCardRoots,
    pluginDescription,
    pluginCatalog,
    getSettingsPaneCache: () => settingsPaneCache,
    markSettingsLookupDirty: () => { settingsLookupDirty = true; },
    clearPluginCards: () => { pluginCards = []; pluginCardSet.clear(); pluginCardsAt = -1; },
    pruneSettingsAndPlugins: () => {
      if (settingsPaneCache && !settingsPaneCache.root.isConnected) {
        settingsPaneCache = null;
        settingsScope = null;
        settingsScopeScan = -1;
        settingsHeadingsCache = null;
      }
      if (!/^\/customizations(?:\/installed)?$/.test(location.pathname)) {
        pluginCards = [];
        pluginCardSet.clear();
        pluginCardsAt = -1;
      }
    },
    resetAll: () => {
      pluginCards = [];
      pluginCardSet.clear();
      pluginCardsAt = -1;
      settingsPaneCache = null;
      settingsScope = null;
      settingsScopeScan = -1;
      settingsHeadingsCache = null;
    },
  };
}
