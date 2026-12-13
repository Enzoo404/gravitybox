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
  const nodeSlots = new WeakMap();
  let settingsPaneCache = null;
  let settingsLookupDirty = true;
  let settingsLookupHref = '';
  function settingsDialogRoot(el) {
    const root=el?.closest?.('[role="dialog"],[data-testid="settings-root"],[data-testid="settings-dialog"]');
    if(!root)return null;
    const labels=['Settings','设置',options.dictionary?.entries?.Settings].filter(Boolean);
    const hasHeader=[...root.querySelectorAll('h1')].some(e=>labels.includes(normalize(originalText(e)))||labels.includes(normalize(e.textContent||'')));
    return hasHeader?root:null;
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
    const query=new URL(href).searchParams;
    const screen=query.get('settingsScreen');
    if(screen&&!SETTINGS_SCREEN_RE.test(screen)){settingsPaneCache=null;settingsLookupDirty=false;return null;}
    const cached = settingsPaneCache;
    // React can mount before updating the URL, and retain the dialog during its exit animation.
    // A validated, connected pane remains the same scope until it is replaced or detached.
    if(cached&&cached.path===location.pathname&&(!screen||screen===cached.screen)
      &&cached.root.isConnected&&cached.pane.isConnected&&cached.heading.isConnected
      &&cached.root.contains(cached.header)&&cached.pane.contains(cached.heading)&&!cached.pane.contains(cached.header))return cached.pane;
    if (cached) settingsLookupDirty = true;
    settingsPaneCache=null;
    if (!settingsLookupDirty) return null;
    settingsLookupDirty = false;
    const clean=e=>(e?.textContent||'').replace(/\s+/g,' ').trim();
    const rawLabel=e=>normalize(originalText(e))||clean(e);
    const isNavMatch=e=>{const raw=rawLabel(e).toLowerCase(),cur=clean(e).toLowerCase();return SETTINGS_NAV_SET.has(raw)||SETTINGS_NAV_SET.has(cur);};
    const labels=['Settings','设置',options.dictionary?.entries?.Settings].filter(Boolean);
    const selectors=labels.map(label=>'[role="dialog"][aria-label="'+CSS.escape(label)+'"]').concat('[data-testid="settings-root"]','[data-testid="settings-dialog"]');
    for(const root of document.querySelectorAll(selectors.join(','))) {
      const header=[...root.querySelectorAll('h1')].find(e=>labels.includes(rawLabel(e))||labels.includes(clean(e)));
      if(!header)continue;
      const navigationButtons=[...root.querySelectorAll('button')].filter(e=>isNavMatch(e)||(e.getAttribute('data-testid')||'').startsWith('settings-nav-item-'));
      const names=new Set(navigationButtons.map(e=>rawLabel(e).toLowerCase()));
      if(names.size<3)continue;
      const headings=[...root.querySelectorAll('h2')].filter(isNavMatch);
      const heading=headings.find(e=>e.closest('[style*="display: block"]'))||headings[0];
      if(!heading)continue;
      let pane=heading;
      while(pane.parentElement&&root.contains(pane.parentElement)&&!pane.parentElement.contains(header))pane=pane.parentElement;
      if(pane!==root&&pane.contains(heading)&&!pane.contains(header)){
        const close=root.querySelector('button[aria-label="Close"],button[aria-label="关闭"]');
        const sidebarChrome=[...root.querySelectorAll('h1,h2,button')].filter(e=>!pane.contains(e));
        settingsPaneCache={root,pane,header,heading,chrome:[...new Set([header,...navigationButtons,...sidebarChrome,...(close?[close]:[])])],path:location.pathname,screen};
        return pane;
      }
    }
    return null;
  }
  if(options.path!=='/fixture'&&(options.shellValidated===false||(options.conservative&&!options.shellValidated))){
    const ready=()=>!!document.body&&(!!systemSettingsPane()||(!!document.querySelector('[aria-label*="Sidebar" i],[aria-label*="侧边栏"],[data-testid*="sidebar" i],[data-testid="agent-input-box"]')&&!!document.querySelector('[data-testid="model-selector-trigger"],a[href="/history"],a[href="/customizations"],[data-testid="agent-input-box"],textarea,input'))||(/^\/(?:settings(?:\/[^?#]*)?|settings-standalone)$/.test(location.pathname)&&!!document.querySelector('[role="dialog"][aria-label="Settings"],[role="dialog"][aria-label="设置"],[data-testid*="settings"]')&&!!document.querySelector('[role="tablist"],nav,[role="navigation"]'))||(location.pathname==='/terminal-standalone'&&!!document.querySelector('.xterm,.monaco-editor,[data-testid*="terminal"]')));
    if(!ready()){
      globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel();let stopped=false;const watcher=new MutationObserver(()=>{if(!stopped&&ready()){cancel();options.shellValidated=true;bootstrapRuntime();}});const timeout=setTimeout(()=>cancel(),5000);
      function cancel(){stopped=true;watcher.disconnect();clearTimeout(timeout);delete globalThis.__GRAVITYBOX_PENDING_BOOT__;}
      globalThis.__GRAVITYBOX_PENDING_BOOT__={cancel};watcher.observe(document,{childList:true,subtree:true});return;
    }options.shellValidated=true;
  }

  const KEY = '__GRAVITYBOX_ENGINE_V1__';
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
  function installFocusListeners() {
    if (typeof window !== 'undefined') window.addEventListener('focus', reportWindowFocus, true);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', handleVisibilityFocus, true);
  }
  function removeFocusListeners() {
    if (typeof window !== 'undefined') window.removeEventListener('focus', reportWindowFocus, true);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', handleVisibilityFocus, true);
  }
  if (options.translationEnabled === false) {
    if (globalThis[KEY]) {
      if (globalThis[KEY].state?.()?.runtimeId === options.runtimeId && globalThis[KEY].state?.()?.hudOnly === true && globalThis[KEY].getLanguageMode?.() === 'en') {
        globalThis[KEY].update?.(options.dictionary);
        globalThis.__GRAVITYBOX_ATTACH_HUD__?.();
        return;
      }
      try { globalThis[KEY].dispose?.({ keepHud: true }); } catch {}
    }
    installFocusListeners();
    // HUD-only connection: expose the lifecycle contract without installing
    // translators, project markers, mutation observers or scan collectors.
    let dictionary = options.dictionary;
    const state = () => ({ active: true, hudOnly: true, version: dictionary.version, runtimeId: options.runtimeId,
      languageMode: 'en', pending: 0, scanCount: 0, translatedNodes: 0 });
    globalThis[KEY] = {
      state, getLanguageMode: () => 'en', refresh() {},
      update(next) { dictionary = next; }, setShortcutEnabled() {},
      dispose(opts) {
        removeFocusListeners();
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
  installFocusListeners();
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
  /* J04 disclosure: templates only understand {0}/{1}… placeholders. printf-style (%s/%d/…) and
     ICU plural/select messages are not recognised (the runtime substitutes the number before the
     engine can match), so callers/UI can state that explicitly instead of silently missing them. */
  const TEMPLATE_CAPABILITIES = {
    schema: 1,
    placeholders: {
      supported: ['{N}'],
      inlineGroup: {
        supported: 'same placeholder order, every non-empty translated run has an existing text slot (safe in-place mapping; links keep their visible text and interaction)',
        unsupported: 'placeholder reorder, placeholder set mismatch, or a non-empty run without a DOM text slot: the complete English sentence is kept (never partially translated, links/buttons are never cleared) and reported as unsupported/review for an in-order dictionary translation',
        collection: 'unsupported/ungrouped inline sentences are still collected as one whole-sentence key'
      }
    },
    unsupported: ['%s', '%d', '%i', '%u', 'icu-plural', 'inline-group-placeholder-reorder', 'inline-group-missing-slot'],
    note: '仅识别 {0}/{1}… 内联占位符。%s/%d 等 printf 占位与 ICU plural/select 文案不会被模板翻译（运行时数字无法匹配）；内联句只应用“顺序一致且每个非空译文段都有现成文本槽”的译文，重排/缺槽/占位符不一致时保留完整英文并标记 unsupported，需在词典中按原占位顺序提供译文。'
  };
  const FORMAT_WARNING = '占位符仅支持 {N}；%s/%d 与 ICU plural 不会被模板翻译';
  function formatWarningFor(text) {
    return (/%[sdifu]/.test(text) || /\{[A-Za-z_][\w]*\s*,\s*(?:plural|select|selectordinal|number|date|time)\s*,/.test(text)) ? FORMAT_WARNING : undefined;
  }
  const QUEUE_LIMIT = 50000;
  const activeNodes = new Set();
  const observed = new Set();
  const inlineGroups = new WeakMap();
  const inlineGroupInlineElements = new WeakMap();
  const inlineGroupContainers = new Set();
  /* J04 conservative correction: templates whose translation cannot be laid out losslessly keep the
     complete English sentence and are reported (one whole-sentence candidate + layoutWarning). */
  const unsupportedInlineGroupReasons = new WeakMap();
  const unsupportedInlineGroupSet = new Set();
  const INLINE_LAYOUT_WARNING = '内联占位符无法安全映射（语序重排/缺少对应文本槽/占位符集合不一致）：已保留完整英文，请在词典中按原占位顺序提供译文';
  const lower = s => s.toLowerCase();
  const foldKey = s => lower(s).replace(/[\u2018\u2019]/g, "'");
  let auditKeys = null, auditExpires = 0;
  const auditTrail = new Map();
  function visibleUi(el) {
    if (!el?.getClientRects().length) return false;
    const rect=el.getBoundingClientRect();
    return rect.bottom>0 && rect.right>0 && rect.top<innerHeight && rect.left<innerWidth && getComputedStyle(el).visibility!=='hidden';
  }
  function auditRecord(original, current, el, kind, matches=[]) {
    if (!auditKeys || Date.now() > auditExpires) { auditKeys = null; return; }
    if(auditTrail.size>=5000||!visibleUi(el))return;
    const candidates=matches.length?matches:[original];
    const route=scopeRoute(el);
    for(const item of candidates){const key=auditKeys.get(normalize(item));if(!key)continue;const state=languageMode==='zh'&&normalize(current)!==normalize(original)?'verified':'untranslated';auditTrail.set(route+'\n'+key,{route,key,state,kind});}
  }

  function inferKind(el) {
    if (!el || typeof el.closest !== 'function') return 'label';
    if (el.closest('button, [role="button"]')) return 'button';
    if (el.closest('[role="tab"]')) return 'tab';
    if (el.closest('[role="menuitem"], .monaco-menu-item')) return 'menuitem';
    if (el.closest('[role="tooltip"], [data-tooltip], [title]')) return 'tooltip';
    if (el.closest('h1, h2, h3, h4, h5, h6')) return 'heading';
    if (el.closest('label')) return 'label';
    if (el.closest('[role="option"], option')) return 'option';
    if (el.closest('[data-sonner-toast], [role="alert"], [role="status"]')) return 'toast';
    return 'label';
  }

  function isValidUiText(raw) {
    if (!raw || typeof raw !== 'string') return false;
    const text = normalize(raw);
    if (text.length < 2 || text.length > 400) return false;
    if (!/[a-zA-Z]{2,}/.test(text)) return false;
    if (/[\u3400-\u9fff]/.test(text)) return false;
    if (/(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:^|\s)(?:\/|~\/|[A-Za-z]:\\)|\b(?:sk-|AIza)[A-Za-z0-9_-]{12,})/.test(text)) return false;
    if (/^\d+[\w\s.-]*$/.test(text)) return false;
    if (/\[(?:calc|\d+|min|max|var|rgba?)[^\]]*\]/.test(text)) return false;
    if (/^\d+px\s+solid/i.test(text) || /^rgba?\(/i.test(text) || /cubic-bezier/i.test(text)) return false;
    if (/^system-ui,|^ui-monospace,/.test(text) || /^translate[XY]\(/.test(text)) return false;
    if (/^(?:grid-rows-|opacity-|scale-|max-h-|max-w-|min-w-|h-|w-|p-|bg-|border)/.test(text) && /-|:/.test(text)) return false;
    if (/^EDITION_\d+_TEST_ONLY$/.test(text) || /^Optional(?:Double|Int)?\.empty\(\)$/.test(text)) return false;
    if (/^(?:Alt|Ctrl|Cmd|Command|Option|Shift)\+[\w.]+$/i.test(text)) return false;
    if (/^[a-z-]+(?::[a-z-]+)*\s+[a-z-]+/.test(text) && /-|:/.test(text)) return false;
    return true;
  }
  /* J04: whole-sentence keys from inline groups are longer than a label and legitimately contain
     {N} placeholders; they still must not carry URLs/emails/paths/secrets or Chinese. */
  function isValidTemplateText(raw) {
    if (!raw || typeof raw !== 'string') return false;
    const text = normalize(raw);
    if (text.length < 4 || text.length > 400) return false;
    if (!/[a-zA-Z]{2,}/.test(text)) return false;
    if (/[\u3400-\u9fff]/.test(text)) return false;
    if (/(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:^|\s)(?:\/|~\/|[A-Za-z]:\\)|\b(?:sk-|AIza)[A-Za-z0-9_-]{12,})/.test(text)) return false;
    return true;
  }

  let dictionary = options.dictionary;
  let foldedMap = new Map();
  let languageMode = options.translationEnabled === false ? 'en' : 'zh'; // 'zh' | 'en'
  let active = true;
  let observer;
  let timer = null;
  let scanning = false;

  let lastMatchedKeys=[];
  const conservative=!!options.conservative;
  const restrictedAdaptiveRoute=()=>false;
  const scopeRoute=(el)=>{if(inSystemSettings(el,scanCount))return '/settings';const panel=el?.closest('[role="dialog"],[data-testid*="settings"],[data-testid*="preferences"]');if(panel&&((panel.getAttribute('data-testid')||'').match(/settings|preferences/)||/^(Settings|设置)$/i.test(panel.getAttribute('aria-label')||'')||/^(Settings|设置)$/.test(panel.querySelector('h1,[role="heading"]')?.textContent?.trim()??'')))return '/settings';return location.pathname==='/fixture'?'/fixture':/^\/customizations(?:\/installed)?$/.test(location.pathname)?location.pathname:location.pathname.startsWith('/feeds')?'/feeds':location.pathname.startsWith('/settings')?'/settings':location.pathname.startsWith('/automations')?'/automations':location.pathname.startsWith('/sidecars')?'/sidecars':['/','/history'].includes(location.pathname)?location.pathname:'/other';};
  const scopeKey=(key,kind,route=scopeRoute())=>`@ui:${route}|${kind}|${key}`;
  /* J02 SPA route guard. The bootstrap allow-list above is evaluated once per document, but the app
     is a SPA: in-app navigation keeps the same document and the same injected engine, so an
     out-of-list route (onboarding/oauth/login/unknown) used to keep receiving translations. The
     guard re-checks the same allow-list on popstate/hashchange, before every flush, on update()
     (the controller calls it after navigatedWithinDocument) and by a light poll. Outside the list
     the engine suspends, restores every translation it owns to English and drops its queue; when
     the route comes back the document is rescanned and Chinese is re-applied. */
  const ALLOWED_ROUTE = /^(?:\/|\/(?:feeds|history|sidecars|customizations|automations|settings|settings-standalone|terminal-standalone|new-project|multi|artifact|s|chatski-connect)(?:\/.*)?|\/c(?:\/|\/(?:[0-9a-f-]{36}|_new)(?:\/.*)?)?|\/(?:forked|view|battle)\/.*)$/i;
  const RESTRICTED_ROUTE = /^\/(?:onboarding|oauth|auth|login|sign-in)(?:\/|$)/i;
  let routeExcluded = false;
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
      pluginCards = []; pluginCardsAt = -1;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      pending.clear(); waiting.clear(); settingsWaiting.clear(); requeueDocument = false; reconcileRequested = false; reconcileQueue = null;
      /* updateValue() is the single place that knows how to put a slot back to English and drop it;
         reusing it here keeps suspension and restoration in agreement (no stale slot afterwards). */
      restoreAllSlots();
    } else {
      requeueDocument = true;
      schedule(document);
    }
    return routeExcluded;
  }
  function checkRoute() { if (active) applyRouteGuard(false); }
  routeExcluded = !routeAllowedNow();
  let pluginCardsAt=-1,pluginCards=[];
  function pluginCardRoots(){
    if(!/^\/customizations(?:\/installed)?$/.test(location.pathname)){pluginCards=[];pluginCardsAt=-1;return [];}
    if(pluginCardsAt===scanCount)return pluginCards;pluginCardsAt=scanCount;pluginCards=[];
    const pluginLink=a=>{try{const u=new URL(a.href,location.href);return u.origin===location.origin&&/^\/customizations\/(?:plugins\/[\w.-]+|marketplaces\/[\w.-]+\/plugins\/[\w.-]+)$/.test(u.pathname);}catch{return false;}};
    for(const anchor of [...document.querySelectorAll('a[href]')].filter(pluginLink)){
      let card=anchor.parentElement;
      for(let i=0;i<7&&card;i++,card=card.parentElement){
        if(['BODY','HTML','MAIN'].includes(card.tagName))break;
        const links=[...card.querySelectorAll('a[href]')].filter(pluginLink);if(links.length!==1)break;
        if(card.querySelector('input,textarea,[contenteditable="true"],pre,code'))break;
        if(!card.querySelector('button,[role="button"]'))continue;
        const walker=document.createTreeWalker(card,NodeFilter.SHOW_TEXT);let description=false,count=0;
        while(walker.nextNode()&&++count<300){const n=walker.currentNode;if(n.parentElement.closest('a,button,[role="button"],svg,script,style'))continue;const text=normalize(n.nodeValue);if(text&&!['Official','官方','Installed','已安装','New','新','Notice','说明','Preview','预览','Beta'].includes(text)){description=true;break;}}
        if(description){pluginCards.push({card,anchor});break;}
      }
    }return pluginCards;
  }
  function pluginDescription(el){return !!el&&!el.closest('a,button,[role="button"]')&&pluginCardRoots().some(({card})=>card.contains(el));}
  /* Entity names are never translated, but a build that translated them before this guard existed
     can still hold Chinese slots; report the recorded original so plugin metadata stays stable. */
  function originalText(element) {
    let out = '';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) { const node = walker.currentNode; out += nodeSlots.get(node)?.get('')?.original ?? node.nodeValue ?? ''; }
    return out;
  }
  function pluginCatalog(){
    if(routeExcluded||restrictedAdaptiveRoute())return [];
    const entries=[];
    for(const {card,anchor} of pluginCardRoots()){
      if(blocked(card,scanCount))continue;const parts=[],walker=document.createTreeWalker(card,NodeFilter.SHOW_TEXT);let count=0;
      while(walker.nextNode()&&++count<300){const n=walker.currentNode;if(n.parentElement.closest('a,button,[role="button"],svg,script,style')||blocked(n.parentElement,scanCount))continue;const text=normalize(nodeSlots.get(n)?.get('')?.original??n.nodeValue);if(text&&!['Official','官方','Installed','已安装','New','新','Notice','说明','Preview','预览','Beta'].includes(text))parts.push(text);}
      const u=new URL(anchor.href,location.href);
      const labelAttr=anchor.getAttribute('aria-label');
      const labelOriginal=normalize(nodeSlots.get(anchor)?.get('aria-label')?.original ?? labelAttr ?? originalText(anchor));
      for(const description of new Set(parts)){entries.push({id:u.pathname.split('/').at(-1),name:labelOriginal.slice(0,160),description:description.slice(0,2000),truncated:description.length>2000,source:location.pathname.endsWith('/installed')?'installed-view':'marketplace-view'});if(entries.length>=250)break;}
      if(entries.length>=250)break;
    }return entries;
  }
  let customTemplateRules = [];
  function rebuildIndex(dict) {
    dictionary = dict;
    foldedMap = new Map();
    customTemplateRules = compileDeclarativeTemplateRules(dict?.templateRules);
    if (!dict?.entries) return;
    for (const [k, v] of Object.entries(dict.entries)) {
      if(k.startsWith('@ui:'))continue;
      const f = foldKey(k);
      if (!foldedMap.has(f)) foldedMap.set(f, v);
    }
  }
  rebuildIndex(options.dictionary);

  function injectMicroPatch() {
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
  injectMicroPatch();
  /* A Set keeps one entry per node, so repeated notifications for the same element (or an
     element already queued through an ancestor) are free. An array let the same subtree be
     re-expanded once per duplicate, which grew without bound under sustained mutations. */
  const waiting = new Set();
  const settingsWaiting = new Set();
  let requeueDocument = false;
  let dictionaryToastPending = false;
  let dictionaryToastLastAt = -Infinity;
  let reconcileRequested = false;
  let queueTrimmed = false;
  let droppedBatches = 0;
  let skippedRestores = 0;
  let scanCount = 0;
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

  const MODEL_LABELS = new Set(['Model', 'Usage', 'View Usage', 'Weekly limit', 'Daily limit', 'Weekly Limit Remaining', 'Five Hour Limit Remaining', 'Gemini Models', 'Claude and GPT models', 'Gemini 4 Argon', 'Gemini 4 Argon Weekly Limit', 'Gemini 4 Carbon', 'Gemini 4 Carbon Weekly Limit', 'New', 'Notice', 'Unavailable', 'Refreshing...', 'No quota information available.', '% left']);
  const MODEL_RESET_LABEL = /^(?:(?:Weekly|Daily|\d+[smhd])\s+limit,\s*)?resets in (?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i;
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
  let settingsHeadingsCache = null;
  function settingsProjectName(element,scan) {
    const button=element?.closest?.('button');
    if(!button||inSystemSettings(button,scan))return false;
    const pane=settingsScope;
    const root=pane?.closest('[role="dialog"],[data-testid="settings-root"],[data-testid="settings-dialog"]')||settingsDialogRoot(button);
    if(!root?.contains(button))return false;
    if(pane?pane.contains(button):Boolean(button.closest('main,[role="tabpanel"]')))return false;
    // The small standalone expansion control is built-in navigation, unlike project rows.
    const original=nodeSlots.get(button.firstChild)?.get('')?.original??button.textContent??'';
    if(button.matches('.mx-4.hover\\:underline:is(.text-xs,.text-sm)')&&['Show All','Show all','Show Less','Show less','显示全部','Collapse','收起'].includes(normalize(original)))return false;
    let start, next;
    if (settingsHeadingsCache && settingsHeadingsCache.scan === scan && settingsHeadingsCache.root === root && settingsHeadingsCache.pane === pane) {
      start = settingsHeadingsCache.start;
      next = settingsHeadingsCache.next;
    } else {
      const headings=[...root.querySelectorAll('h2')].filter(e=>pane?!pane.contains(e):!e.closest('main,[role="tabpanel"]'));
      const label=e=>normalize(originalText(e))||(e.textContent||'').replace(/\s+/g,' ').trim();
      start=headings.find(e=>['Projects','Project list','Workspaces','项目列表','项目','工作区'].includes(label(e))) ?? null;
      next=start ? (headings.find(e=>e!==start&&(start.compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING)) ?? null) : null;
      settingsHeadingsCache = { scan, root, pane, start, next };
    }
    if(!start||!(start.compareDocumentPosition(button)&Node.DOCUMENT_POSITION_FOLLOWING))return false;
    return !next||!!(button.compareDocumentPosition(next)&Node.DOCUMENT_POSITION_FOLLOWING);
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
    } else if (inSystemSettings(element,scan)&&ancestors(element).some(el=>el.classList?.contains('font-mono')&&/^(pre|pre-wrap|break-spaces)$/.test(el.style.whiteSpace))) {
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
  let settingsScope=null,settingsScopeScan=-1;
  function inSystemSettings(element,scan) {
    if(scan!==settingsScopeScan||settingsScope&&!settingsScope.isConnected){settingsScopeScan=scan;settingsScope=systemSettingsPane();}
    return !!element&&!!settingsScope&&settingsScope.contains(element);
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
    } else if (conservative&&(!element||!element.closest('button,[role="button"],[role="tab"],[role="menuitem"],[role="tooltip"],[role="alert"],[role="status"],label,h1,h2,h3,h4,a[href],[role="navigation"],[data-testid*="card"],[data-testid="cascade-system-message-toolbar"],[contenteditable="true"][role="combobox"]+p,[data-select-popup],[role="menu"],[role="listbox"],[role="option"],[data-testid*="empty"],[data-testid*="sidecar"],[data-testid*="trigger"],[data-testid*="modal"],[data-testid="toast-notification"],[data-testid="ssh-connect-progress"],[data-testid="ssh-connect-error"],[data-testid="ssh-config-file"],[data-testid="ssh-machine-switcher-status"]'))&&!pluginDescription(element)&&!inSystemSettings(element,scan)) {
      isElig = false;
    } else {
      isElig = !blocked(element, scan) && (hasUiContext(element, UI, UI_WITHOUT_REGION) || pluginDescription(element) || inSystemSettings(element,scan));
    }
    eligibleCache.set(element, { scan, val: isElig });
    return isElig;
  }
  /* Dictionary keys are matched case-insensitively via pre-compiled foldedMap in O(1) time,
     except standalone all-lowercase identifiers which must match explicitly to prevent file/branch
     names from colliding with capitalized UI labels. */
  const SINGLE_LOWER_IDENT_RE = /^[a-z][a-z0-9_-]*$/;
  function entryFor(key) {
    const entries = dictionary.entries;
    if (Object.hasOwn(entries, key)) return entries[key];
    if (SINGLE_LOWER_IDENT_RE.test(key)) return undefined;
    return foldedMap.get(foldKey(key));
  }
  function nestedLabel(name) {
    return isBrandName(name) ? name : (entryFor(name) || name);
  }

  function isDefaultPresetBadgeElement(el, scopeRoot) {
    if (!el) return false;
    const parentBadge = el.parentElement && el.parentElement !== scopeRoot ? el.parentElement : null;
    const parentBadgeText = parentBadge ? lower(normalize(parentBadge.textContent || '')) : '';
    const hasBadgeSvg =
      Boolean(el.querySelector?.('svg')) ||
      Boolean(parentBadge && (parentBadgeText === 'default' || parentBadgeText === '默认') && parentBadge.querySelector?.('svg'));
    if (hasBadgeSvg && !el.closest?.('button[aria-label*="Agent permissions preset" i],button[aria-label*="智能体权限预设"]')) {
      return true;
    }
    if (!scopeRoot?.querySelectorAll) return false;
    const firstTitleMatch = [...scopeRoot.querySelectorAll('*')].find((node) => {
      if (!node || node.tagName === 'svg' || node.closest?.('svg')) return false;
      if (node.childElementCount > 0) return false;
      const t = lower(normalize(node.textContent || ''));
      return t === 'default' || t === '按需询问';
    });
    return Boolean(firstTitleMatch && firstTitleMatch !== el && !el.contains(firstTitleMatch));
  }

  function resolvePermissionPresetLabel(key, el) {
    if (!el) return undefined;
    const lowerKey = lower(key);
    if (!Object.prototype.hasOwnProperty.call(PERMISSION_PRESET_LABELS, lowerKey)) return undefined;
    if (lowerKey === 'autonomous') return undefined;

    const ariaPresetContainer = el.closest?.('[aria-label*="Agent permissions preset" i],[aria-label*="智能体权限预设"]');
    const row = el.closest?.('[role="menuitem"],[role="option"],button,li,[role="listitem"]');
    if (lowerKey === 'default' && isDefaultPresetBadgeElement(el, row || ariaPresetContainer)) {
      return undefined;
    }

    if (ariaPresetContainer) {
      return PERMISSION_PRESET_LABELS[lowerKey];
    }

    if (!row) return undefined;

    const rowText = normalize(row.textContent || '');
    const menuContainer = row.closest?.('[role="menu"],[role="listbox"],[data-select-popup]');
    const containerText = normalize(menuContainer?.textContent || '');
    const inPresetContext =
      (menuContainer && /(?:Local Permissions|本地权限|Permission Presets?|Permissions Presets?|权限预设|Security Presets?|安全预设)/i.test(containerText)) ||
      PERMISSION_PRESET_SUBTITLES.some((s) => rowText.includes(s));
    if (!inPresetContext) return undefined;

    if (lowerKey === 'default') {
      const isDefaultPresetRow =
        rowText.includes('Ask before sensitive operations') ||
        rowText.includes('执行敏感操作前询问');
      if (!isDefaultPresetRow) return undefined;
      if (isDefaultPresetBadgeElement(el, row)) return undefined;
    }

    return PERMISSION_PRESET_LABELS[lowerKey];
  }

  const TEMPLATE_RULES = createEngineTemplateRules({
    nestedLabel,
    entryFor,
    normalize,
    MODEL_GROUP_LABEL,
    isRelativeTimeBadge,
    isElapsedDurationNode,
  });
  const TEMPLATE_INDEX = buildTemplateIndex(TEMPLATE_RULES);
  const LEADING_ASCII_WORD_RE = /^([A-Za-z]{2,})(?=[\s:,\-!.'"]|$)/;
  function matchTemplate(key, el) {
    if (isElapsedDurationNode(el) && /^\d+\s*(?:d|h|m|s|ms)(?:\s+\d+\s*(?:h|m|s|ms))*$/i.test(key)) {
      lastMatchedKeys = ['{duration}'];
      return formatDuration(key);
    }
    const hasInlineSlot = /\{\d+\}/.test(key);
    for (let i = 0; i < customTemplateRules.length; i++) {
      const rule = customTemplateRules[i];
      if (Boolean(rule.inlineOnly) !== hasInlineSlot) continue;
      if (!rule.pattern.test(key)) continue;
      const replaced = key.replace(rule.pattern, rule.replace);
      if (!hasInlineSlot && /\{\d+\}/.test(replaced)) continue;
      lastMatchedKeys = [rule.key];
      return replaced;
    }
    const bucket = hasInlineSlot ? TEMPLATE_INDEX.inline : TEMPLATE_INDEX.nonInline;
    const firstChar = key.charCodeAt(0);
    let primary = null;
    if (firstChar >= 48 && firstChar <= 57) {
      primary = bucket.digitRules;
    } else {
      const wm = LEADING_ASCII_WORD_RE.exec(key);
      if (wm) {
        primary = bucket.wordBuckets.get(wm[1].toLowerCase()) || null;
      }
    }
    const fallback = bucket.fallbackRules;
    let pi = 0;
    let fi = 0;
    const plen = primary ? primary.length : 0;
    const flen = fallback.length;
    while (pi < plen || fi < flen) {
      let entry;
      if (pi < plen && (fi >= flen || primary[pi].idx < fallback[fi].idx)) {
        entry = primary[pi++];
      } else {
        entry = fallback[fi++];
      }
      const rule = entry.rule;
      const match = key.match(rule.pattern);
      if (!match) continue;
      if (rule.guard && !rule.guard(el, match)) continue;
      const replaced = key.replace(rule.pattern, rule.replace);
      if (!hasInlineSlot && /\{\d+\}/.test(replaced)) continue;
      lastMatchedKeys = [rule.key];
      return replaced;
    }
    return undefined;
  }

  function translateSshErrorText(original, el) {
    lastMatchedKeys = [];
    const lines = String(original).split('\n');
    let changed = false;
    const out = lines.map((rawLine) => {
      const lead = rawLine.match(/^\s*/)[0];
      const tail = rawLine.match(/\s*$/)[0];
      const trimmed = rawLine.trim();
      if (!trimmed || /^Logs:\s+\S+/i.test(trimmed)) return rawLine;
      const codeMatch = trimmed.match(/^([A-Z][A-Z0-9_]{2,}:\s+)([\s\S]+)$/);
      const codePrefix = codeMatch ? codeMatch[1] : '';
      const body = codeMatch ? codeMatch[2] : trimmed;
      const reportedMatch = body.match(/^(.+?)\s+reported:\s*([\s\S]*)$/);
      if (reportedMatch) {
        lastMatchedKeys.push('{host} reported: {detail}');
        changed = true;
        return `${lead}${codePrefix}${reportedMatch[1]} 返回：${reportedMatch[2]}${tail}`;
      }
      const normBody = normalize(body);
      if (!normBody || /(?:https?:\/\/|^(?:\/|~\/|[A-Za-z]:\\))/.test(normBody)) return rawLine;
      let val = entryFor(normBody);
      if (val !== undefined) {
        lastMatchedKeys.push(normBody);
      } else {
        val = matchTemplate(normBody, el);
      }
      if (val !== undefined && val !== body) {
        changed = true;
        return `${lead}${codePrefix}${val}${tail}`;
      }
      return rawLine;
    });
    return changed ? out.join('\n') : original;
  }

  function translation(original,el,kind) {
    lastMatchedKeys=[];
    const key = normalize(original);
    if (el?.closest?.('[data-testid="ssh-config-file-name"],[data-testid="ssh-config-file"]') && /\s+\(default\)$/i.test(key)) {
      const localized = original.replace(/\s+\(default\)(\s*)$/i, '（默认）$1');
      if (localized !== original) { lastMatchedKeys = ['{name} (Default)']; return localized; }
    }
    const permissionPresetLabel = resolvePermissionPresetLabel(key, el);
    if (permissionPresetLabel !== undefined) {
      lastMatchedKeys = [key];
      return original.match(/^\s*/)[0] + permissionPresetLabel + original.match(/\s*$/)[0];
    }
    if (el?.closest?.('[data-testid="ssh-connect-error"],[data-testid="toast-notification"][data-notification-tag="ssh-connect-failed"]')
        && (original.includes('\n') || /^.+\s+reported:\s*/i.test(key) || /^[A-Z][A-Z0-9_]{2,}:\s+/.test(key))) {
      return translateSshErrorText(original, el);
    }
    if (!key || !/[A-Za-z]/.test(key) || /(?:https?:\/\/|^(?:\/|~\/|[A-Za-z]:\\))/.test(key)) return original;
    if (/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/.test(key)) {
      const templated = matchTemplate(key, el);
      if (templated !== undefined) return original.match(/^\s*/)[0] + templated + original.match(/\s*$/)[0];
      return original;
    }
    if (isBrandName(key)) return original;
    const route=el?scopeRoute(el):null;
    const scoped=el?scopeKey(key,kind||inferKind(el),route):null;
    const pluginScoped=el&&pluginDescription(el)?scopeKey(key,'description','/customizations'):null;
    let contextual=(scoped&&dictionary.entries[scoped])??(pluginScoped&&dictionary.entries[pluginScoped]);
    if(contextual===undefined&&scoped){
      const lowerScoped = scopeKey(lower(key),kind||inferKind(el),route);
      contextual=dictionary.entries[lowerScoped];
    }
    if(contextual===undefined&&el&&route){
      contextual=dictionary.entries[`@ui:${route}|label|${key}`]??dictionary.entries[`@ui:${route}|heading|${key}`]??dictionary.entries[`@ui:${route}|text|${key}`]??dictionary.entries[`@ui:${route}|option|${key}`]
        ??dictionary.entries[`@ui:${route}|label|${lower(key)}`]??dictionary.entries[`@ui:${route}|heading|${lower(key)}`]??dictionary.entries[`@ui:${route}|text|${lower(key)}`]??dictionary.entries[`@ui:${route}|option|${lower(key)}`];
    }
    if(typeof contextual==='string'){lastMatchedKeys=[key];return original.match(/^\s*/)[0]+contextual+original.match(/\s*$/)[0];}
    let value = undefined;
    if(conservative){value=entryFor(key);if(value!==undefined)lastMatchedKeys=[key];else value=matchTemplate(key, el);return value===undefined?original:original.match(/^\s*/)[0]+value+original.match(/\s*$/)[0];}

    // P1-2: 含数字的文案优先匹配模板，避免词典中的硬编码覆盖通用模板；未命中时不再二次重复全扫模板。
    let templateTried = false;
    if (/\d/.test(key)) {
      value = matchTemplate(key, el);
      templateTried = true;
    }
    if (value === undefined) { value = entryFor(key); if(value!==undefined)lastMatchedKeys=[key]; }
    if (value === undefined && !templateTried) value = matchTemplate(key, el);
    if (value === undefined) return original;
    const lead = original.match(/^\s*/)[0];
    const tail = original.match(/\s*$/)[0];
    return lead + value + tail;
  }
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
      el.dataset.gravityboxLoc = '1';
    } else {
      delete el.dataset.gravityboxLoc;
    }
  }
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
        invalidateInlineGroup(group);
        if (group && tryTranslateInlineGroup(group, scan)) return;
        if (node.parentElement && node.parentElement !== group && tryTranslateInlineGroup(node.parentElement, scan)) return;
      } else return;
    }
    if (!attr) {
      const outerComposite = node.parentElement?.parentElement;
      if (outerComposite && !inlineGroups.has(outerComposite) && compositePromptGroup(outerComposite, scan)) {
        if (tryTranslateInlineGroup(outerComposite, scan)) return;
      }
    }
    const retained = nodeSlots.get(node)?.get(attr);
    const original = retained && current === retained.last ? retained.original : current;
    lastMatchedKeys=[];
    const next = modelUiLabel(el) && normalize(original)==='New' ? (lastMatchedKeys=['New'],'新') : translation(original,el,attr==='placeholder'?'placeholder':inferKind(el));
    if (next !== original) {
      if (!slots) { slots = new Map(); nodeSlots.set(node, slots); }
      slots.set(attr, { original, last: next, matchedKeys:[...lastMatchedKeys], dictionaryVersion:dictionary.version });
      activeNodes.add(node);
    } else {
      if (slots) {
        slots.delete(attr);
        if (!slots.size) activeNodes.delete(node);
      }

    }
    const targetVal = languageMode === 'en' ? original : next;
    if (current !== targetVal) setValue(node, attr, targetVal);
    auditRecord(original,targetVal,el,attr ? 'attribute' : inferKind(el),nodeSlots.get(node)?.get(attr)?.matchedKeys??[]);

    syncElementLocFlag(el);
  }
  /* `input` / `textarea` are PROTECTED so their typed value is never touched, but their
     translated metadata (placeholder / title / aria-label / data-tooltip) is not user content:
     the app renders Chinese UI labels there, so those attributes are handled before the block. */
  /* Decides whether a translatable attribute (placeholder / title / aria-label / data-tooltip) may
     be translated. The attribute must sit in the same UI context a text node would need, but form
     fields are walked through instead of blocking: they are PROTECTED for their typed value, which
     is never touched, whereas a standalone <input placeholder="Search"> is a real UI string.
     An input that lives inside a conversation row or a code block still has no UI context, so it
     correctly stays English. */
  function attributeAllowed(element, attribute) {
    if(routeExcluded||restrictedAdaptiveRoute())return false;
    if (!TRANSLATABLE_ATTRS.includes(attribute)) return false;
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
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
  function isInlineTag(el) { return Boolean(el && INLINE_TAGS.has((el.tagName || '').toUpperCase())); }
  function isIconElement(el) { return Boolean(el && (el.tagName || '').toUpperCase() === 'SVG'); }

  function isInlineGroupContainer(el, scan = 0) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (!eligible(el, scan) || blocked(el, scan)) return false;
    if (el.closest?.('[data-testid="ssh-connect-error"],[data-testid="toast-notification"][data-notification-tag="ssh-connect-failed"]')
        && ((el.textContent || '').includes('\n') || el.querySelector?.('.font-mono'))) {
      return false;
    }
    const children = el.childNodes;
    if (children.length < 2 || children.length > 20) return false;
    let hasText = false;
    let hasInline = false;
    let allText = true;
    let allInlineIcons = true;
    let hasTextBeforeInline = false;
    let hasTextAfterInline = false;
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (c.nodeType === Node.TEXT_NODE) {
        if (normalize(c.nodeValue || '')) {
          hasText = true;
          if (!hasInline) hasTextBeforeInline = true;
          else hasTextAfterInline = true;
        }
      } else if (c.nodeType === Node.ELEMENT_NODE) {
        allText = false;
        if (!isInlineTag(c)) return false;
        if (c.querySelector('div, p, ul, ol, li, table, form, section, article')) return false;
        if (!isIconElement(c)) allInlineIcons = false;
        hasInline = true;
      } else {
        return false;
      }
    }
    if (hasInline && allInlineIcons && !(hasTextBeforeInline && hasTextAfterInline)) return false;
    return (hasText && hasInline) || (allText && children.length >= 2 && hasText);
  }

  function invalidateInlineGroup(el) {
    const nodes = inlineGroups.get(el);
    const inlineEls = inlineGroupInlineElements.get(el);
    inlineGroupContainers.delete(el);
    inlineGroupInlineElements.delete(el);
    clearInlineGroupUnsupported(el);
    if (nodes) {
      inlineGroups.delete(el);
      for (const node of nodes) {
        const slots = nodeSlots.get(node);
        const slot = slots?.get('');
        if (slot?.group !== el) continue;
        if (getValue(node, '') === slot.last) setValue(node, '', slot.original);
        slots.delete('');
        if (!slots.size) activeNodes.delete(node);
      }
    }
    if (inlineEls) {
      for (const inlineEl of inlineEls) {
        const walker = document.createTreeWalker(inlineEl, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const tNode = walker.currentNode;
          const tSlots = nodeSlots.get(tNode);
          const tSlot = tSlots?.get('');
          if (!tSlot || tSlot.group) continue;
          if (getValue(tNode, '') === tSlot.last) setValue(tNode, '', tSlot.original);
          tSlots.delete('');
          if (!tSlots.size) activeNodes.delete(tNode);
        }
        syncElementLocFlag(inlineEl);
      }
    }
    if (nodes || inlineEls) syncElementLocFlag(el);
  }

  /* J04 (conservative): the template is the element's direct children rendered as text runs plus
     {N} placeholders. Only a translation that can be laid out losslessly in place is applied:
     same placeholder multiset, identical placeholder order, and an existing text run for every
     non-empty translated segment. Reordered/missing/extra placeholders or a needed run without a
     DOM slot keep the COMPLETE English sentence (no partial translation, no plain-text fallback,
     links/buttons are never cleared and React-owned inline nodes are never moved); those groups are
     marked unsupported for review and are still collected as one whole-sentence key. */
  function groupTemplate(el) {
    const children = el.childNodes;
    let rawTemplate = '';
    const inlineElements = [];
    const slotsMap = new Map();
    let currentSlot = 0;
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (c.nodeType === Node.TEXT_NODE) {
        const slot = nodeSlots.get(c)?.get('');
        const origText = (slot && slot.original !== undefined) ? slot.original : (c.nodeValue || '');
        rawTemplate += origText;
        if (!slotsMap.has(currentSlot)) slotsMap.set(currentSlot, []);
        slotsMap.get(currentSlot).push({ node: c, original: origText });
      } else if (c.nodeType === Node.ELEMENT_NODE) {
        const idx = inlineElements.length;
        inlineElements.push(c);
        rawTemplate += `{${idx}}`;
        currentSlot = idx + 1;
      }
    }
    return { rawTemplate, inlineElements, slotsMap };
  }
  function groupDisplayedTemplate(el) {
    let raw = '';
    let index = 0;
    for (const c of el.childNodes) {
      if (c.nodeType === Node.TEXT_NODE) raw += c.nodeValue || '';
      else if (c.nodeType === Node.ELEMENT_NODE) { raw += `{${index}}`; index++; }
    }
    return raw;
  }
  function placeholderTokens(text) { return text.match(/\{\d+\}/g) ?? []; }
  function samePlaceholderSet(left, right) {
    if (left.length !== right.length) return false;
    const a = left.map(token => token.replace(/\D/g, '')).sort().join(',');
    const b = right.map(token => token.replace(/\D/g, '')).sort().join(',');
    return a === b;
  }
  function writeGroupSlot(node, el, zhVal, original, groupKeys) {
    let slots = nodeSlots.get(node);
    if (!slots) { slots = new Map(); nodeSlots.set(node, slots); }
    const prevOriginal = slots.get('')?.original;
    const finalOriginal = prevOriginal !== undefined ? prevOriginal : original;
    slots.set('', { original: finalOriginal, last: zhVal, group: el, groupParent: node.parentElement, matchedKeys: groupKeys, dictionaryVersion: dictionary.version });
    activeNodes.add(node);
    const targetVal = languageMode === 'en' ? finalOriginal : zhVal;
    if (node.nodeValue !== targetVal) setValue(node, '', targetVal);
  }
  function applyGroupSegments(el, segments, slotsMap, inlineElements, groupKeys, norm, zh, queue = waiting, trackInlineElements = false) {
    clearInlineGroupUnsupported(el);
    inlineGroups.set(el, [...slotsMap.values()].flat().map(item => item.node));
    if (trackInlineElements) inlineGroupInlineElements.set(el, [...inlineElements]);
    else inlineGroupInlineElements.delete(el);
    inlineGroupContainers.add(el);
    for (let s = 0; s <= inlineElements.length; s++) {
      const items = slotsMap.get(s) || [];
      const part = segments[s] !== undefined ? segments[s] : '';
      for (let k = 0; k < items.length; k++) writeGroupSlot(items[k].node, el, k === 0 ? part : '', items[k].original, groupKeys);
    }
    auditRecord(norm, zh, el, 'template', groupKeys);
    syncElementLocFlag(el);
    for (let i = inlineElements.length - 1; i >= 0; i--) queue.add(inlineElements[i]);
    return true;
  }
  function inlineGroupFor(node, scan) {
    const parent = node.parentElement;
    if (!parent) return null;
    if (isInlineTag(parent) || parent.tagName === 'BUTTON') {
      const outer = parent.parentElement;
      if (outer && (isInlineGroupContainer(outer, scan) || compositePromptGroup(outer, scan))) return outer;
    }
    return (isInlineGroupContainer(parent, scan) || compositePromptGroup(parent, scan)) ? parent : null;
  }
  function compositePromptGroup(el, scan = 0) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return null;
    if (!eligible(el, scan) || blocked(el, scan)) return null;
    const children = el.childNodes;
    if (children.length < 2 || children.length > 10) return null;
    let rawTemplate = '';
    let displayedTemplate = '';
    const inlineElements = [];
    const slotsMap = new Map();
    let currentSlot = 0;
    let seenSemantic = false;
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (c.nodeType === Node.TEXT_NODE) {
        if (normalize(c.nodeValue || '')) return null;
        continue;
      }
      if (c.nodeType !== Node.ELEMENT_NODE) return null;
      if (!seenSemantic && isIconElement(c)) continue;
      if (c.tagName === 'SPAN' && c.childElementCount === 0 && c.childNodes.length === 1 && c.firstChild.nodeType === Node.TEXT_NODE) {
        seenSemantic = true;
        const textNode = c.firstChild;
        const curText = textNode.nodeValue || '';
        const origText = nodeSlots.get(textNode)?.get('')?.original ?? curText;
        if (!normalize(origText)) return null;
        if (rawTemplate && !/\s$/.test(rawTemplate) && !/^\s/.test(origText)) rawTemplate += ' ';
        rawTemplate += origText;
        if (displayedTemplate && !/\s$/.test(displayedTemplate) && curText && !/^\s/.test(curText)) displayedTemplate += ' ';
        displayedTemplate += curText;
        if (!slotsMap.has(currentSlot)) slotsMap.set(currentSlot, []);
        slotsMap.get(currentSlot).push({ node: textNode, original: origText });
        continue;
      }
      if ((c.tagName === 'BUTTON' || c.tagName === 'A') && c.childElementCount === 0 && !blocked(c, scan)) {
        seenSemantic = true;
        const idx = inlineElements.length;
        if (idx > 0) return null;
        inlineElements.push(c);
        if (rawTemplate && !/\s$/.test(rawTemplate)) rawTemplate += ' ';
        rawTemplate += `{${idx}}`;
        if (displayedTemplate && !/\s$/.test(displayedTemplate)) displayedTemplate += ' ';
        displayedTemplate += `{${idx}}`;
        currentSlot = idx + 1;
        continue;
      }
      return null;
    }
    if (!inlineElements.length || !(slotsMap.get(0)?.length) || !(slotsMap.get(1)?.length)) return null;
    return { rawTemplate, displayedTemplate, inlineElements, slotsMap };
  }
  function validateInlineSegments(norm, zh, slotsMap) {
    const normPlaceholders = placeholderTokens(norm), zhPlaceholders = placeholderTokens(zh);
    if (!samePlaceholderSet(zhPlaceholders, normPlaceholders)) return null;
    if (zhPlaceholders.join() !== normPlaceholders.join()) return null;
    const segments = zh.split(/\{\d+\}/);
    if (segments.some((part, index) => part && (slotsMap.get(index)?.length ?? 0) === 0)) return null;
    return segments;
  }
  function markInlineGroupUnsupported(el, reason) {
    unsupportedInlineGroupReasons.set(el, reason || INLINE_LAYOUT_WARNING);
    unsupportedInlineGroupSet.add(el);
    return true; /* handled: keep the complete English sentence, do not translate descendants */
  }
  function clearInlineGroupUnsupported(el) {
    unsupportedInlineGroupReasons.delete(el);
    unsupportedInlineGroupSet.delete(el);
  }
  function invalidateRecordedGroupIfStale(el) {
    const recorded = inlineGroups.get(el);
    if (recorded?.some(node => {
      const slot = nodeSlots.get(node)?.get('');
      return !slot || slot.group !== el || slot.groupParent !== node.parentElement || (getValue(node, '') !== slot.last && getValue(node, '') !== slot.original);
    })) invalidateInlineGroup(el);
  }
  function mapZhTerminalPunct(ch) {
    if (ch === '.') return '。';
    if (ch === '?') return '？';
    if (ch === '!') return '！';
    return '';
  }
  function translateInlineGroupText(norm, el) {
    const direct = translation(norm, el);
    if (direct !== norm && /[\u3400-\u9fff]/.test(direct)) {
      return { zh: direct, keys: [...lastMatchedKeys] };
    }
    // Trailing standalone placeholder(s) after a complete sentence (e.g. "Main sentence. {0}.")
    const trailingMatch = norm.match(/^([\s\S]+?[.?!])(\s*)((?:\{\d+\})+)([.?!])?$/);
    if (trailingMatch) {
      const [, prefix, sep, tailPh, tailPunct] = trailingMatch;
      const prefixZh = translation(prefix, el);
      const prefixKeys = [...lastMatchedKeys];
      if (
        prefixZh !== prefix &&
        /[\u3400-\u9fff]/.test(prefixZh) &&
        placeholderTokens(prefixZh).join(',') === placeholderTokens(prefix).join(',')
      ) {
        const mappedPunct = tailPunct ? mapZhTerminalPunct(tailPunct) : '';
        return { zh: `${prefixZh}${sep ? ' ' : ''}${tailPh}${mappedPunct}`, keys: prefixKeys };
      }
    }
    // Atomic sentence-level split: only accept if every sentence translates cleanly with preserved placeholders.
    const sentences = norm.split(/(?<=[.?!])\s+/);
    if (sentences.length < 2) return null;
    const translatedParts = [];
    const collectedKeys = [];
    let hasTranslatedProse = false;
    for (const rawSentence of sentences) {
      const sentence = normalize(rawSentence);
      if (!sentence) continue;
      const purePh = sentence.match(/^((?:\{\d+\})+)([.?!])?$/);
      if (purePh) {
        translatedParts.push(`${purePh[1]}${purePh[2] ? mapZhTerminalPunct(purePh[2]) : ''}`);
        continue;
      }
      const partZh = translation(sentence, el);
      const partKeys = [...lastMatchedKeys];
      if (
        partZh === sentence ||
        !/[\u3400-\u9fff]/.test(partZh) ||
        placeholderTokens(partZh).join(',') !== placeholderTokens(sentence).join(',')
      ) {
        return null;
      }
      hasTranslatedProse = true;
      translatedParts.push(partZh);
      for (const k of partKeys) if (!collectedKeys.includes(k)) collectedKeys.push(k);
    }
    if (!hasTranslatedProse || !translatedParts.length) return null;
    let combined = translatedParts[0];
    for (let i = 1; i < translatedParts.length; i++) {
      const prev = combined;
      const next = translatedParts[i];
      const needSpace = /\{\d+\}$/.test(prev) || /^\{\d+\}/.test(next);
      combined += (needSpace ? ' ' : '') + next;
    }
    return { zh: combined, keys: collectedKeys };
  }
  function tryTranslateInlineGroup(el, scan = 0, queue = waiting) {
    if (conservative && !inSystemSettings(el, scan) && !el.closest(inContentHostRegion(el) ? '[data-testid*="empty"],[data-testid*="sidecar"],[data-testid*="modal"],[data-testid*="card"]' : '[data-testid*="empty"],[data-testid*="sidecar"],[data-testid*="modal"],[data-testid*="card"],[role="region"]')) return false;
    const standard = isInlineGroupContainer(el, scan);
    if (!standard) {
      const composite = compositePromptGroup(el, scan);
      if (!composite) {
        if (inlineGroups.has(el)) invalidateInlineGroup(el);
        clearInlineGroupUnsupported(el);
        return false;
      }
      invalidateRecordedGroupIfStale(el);
      const norm = normalize(composite.rawTemplate);
      if (!norm) return false;
      const resolved = translateInlineGroupText(norm, el);
      if (!resolved) {
        if (inlineGroups.has(el)) invalidateInlineGroup(el);
        clearInlineGroupUnsupported(el);
        return true;
      }
      const { zh, keys: groupKeys } = resolved;
      const segments = validateInlineSegments(norm, zh, composite.slotsMap);
      if (!segments) {
        if (inlineGroups.has(el)) invalidateInlineGroup(el);
        return markInlineGroupUnsupported(el);
      }
      return applyGroupSegments(el, segments, composite.slotsMap, composite.inlineElements, groupKeys, norm, zh, queue, true);
    }
    invalidateRecordedGroupIfStale(el);
    const { rawTemplate, inlineElements, slotsMap } = groupTemplate(el);
    const norm = normalize(rawTemplate);
    if (!norm) return false;
    const resolved = translateInlineGroupText(norm, el);
    if (!resolved) { clearInlineGroupUnsupported(el); return false; }
    const { zh, keys: groupKeys } = resolved;
    if (!inlineElements.length) {
      const items = slotsMap.get(0) || [];
      if (items.length <= 1) return false;
      clearInlineGroupUnsupported(el);
      inlineGroups.set(el, items.map(item => item.node));
      inlineGroupContainers.add(el);
      for (let k = 0; k < items.length; k++) writeGroupSlot(items[k].node, el, k === 0 ? zh : '', items[k].original, groupKeys);
      auditRecord(norm, zh, el, 'template', groupKeys);
      syncElementLocFlag(el);
      return true;
    }
    /* Conservative J04 correction: never rearrange React-owned inline nodes and never move inline
       text into a plain-text run. Only a same-order translation whose non-empty runs all own an
       existing text slot is applied in place; everything else keeps the complete English sentence
       (no fragment half-translation, links/buttons untouched) and is marked unsupported/review. */
    const segments = validateInlineSegments(norm, zh, slotsMap);
    if (!segments) return markInlineGroupUnsupported(el);
    return applyGroupSegments(el, segments, slotsMap, inlineElements, groupKeys, norm, zh, queue);
  }

  function refreshInlineGroup(el, scan) {
    const translated = el.isConnected && tryTranslateInlineGroup(el, scan);
    const reason = unsupportedInlineGroupReasons.get(el);
    // Keep a valid old translation until the new runs can be committed in this same task.
    // Removed/unsafe translations still restore complete English and retain their review marker.
    if (!translated || reason) {
      invalidateInlineGroup(el);
      if (reason) markInlineGroupUnsupported(el, reason);
    }
  }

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
        if (isConvoRow) for (const badge of node.querySelectorAll('span,time')) if (isRelativeTimeBadge(badge)) queue.add(badge);
        if (isConvoRow) for (const control of node.querySelectorAll('button,[role="button"]')) queue.add(control);
        if (node.closest('[data-testid*="model"]')) for (const label of node.querySelectorAll('span,p,h1,h2,h3,h4,div')) if (modelUiLabel(label)) queue.add(label);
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
      if (tryTranslateInlineGroup(node, scan, queue)) return;
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) queue.add(node.childNodes[i]);
  }
  /* When a node stops being translatable (moved into protected content, or a protection-state
     fingerprint changed) the slot may be stale. The sweep is budgeted and incremental: a slice
     spends at most RECONCILE_BUDGET_MS, the remaining nodes stay queued for the next flush, and a
     fresh scan token per slice keeps the per-scan blocked/eligible caches useful. */
  const RECONCILE_BUDGET_MS = 4;
  let reconcileQueue = null;
  let reconcileChecks = 0;
  let reconcilePasses = 0;
  let lastPruneAt = 0;
  function reconcileRecords() {
    if (!reconcileQueue) { reconcilePasses++; reconcileQueue = { nodes: [...activeNodes], index: 0 }; }
    const queue = reconcileQueue;
    const scan = ++scanCount;
    if (queue.index === 0 && inlineGroupContainers.size) {
      refreshProjectNames(scan);
      for (const groupEl of [...inlineGroupContainers]) {
        if (!groupEl.isConnected) { inlineGroupContainers.delete(groupEl); continue; }
        if (!eligible(groupEl, scan)) invalidateInlineGroup(groupEl);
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
    if (settingsPaneCache && !settingsPaneCache.root.isConnected) { settingsPaneCache = null; settingsScope = null; settingsScopeScan = -1; }
    if (!/^\/customizations(?:\/installed)?$/.test(location.pathname)) { pluginCards = []; pluginCardsAt = -1; }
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
    if (!active) return;
    pending.add(node);
    if (timer === null && !scanning) timer = setTimeout(flush, 0);
  }
  function flush() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (!active) return;
    checkRoute();
    if (routeExcluded) { pending.clear(); waiting.clear(); settingsWaiting.clear(); requeueDocument = false; scanning = false; return; }
    scanning = true;
    const flushStarted = performance.now();
    const scan = ++scanCount;
    refreshProjectNames(scan);
    const settingsPane = systemSettingsPane();
    const settingsRoot = settingsPane ? settingsPaneCache?.root : null;
    for (const node of pending) {
      if (settingsPane?.contains(node) || (settingsRoot?.contains(node) && node !== settingsRoot)) settingsWaiting.add(node);
      else {
        waiting.add(node);
        if (settingsPane && node.contains?.(settingsPane)) {
          for (const element of settingsPaneCache.chrome) settingsWaiting.add(element);
          settingsWaiting.add(settingsPane);
        }
      }
    }
    pending.clear();
    let work = 0;
    /* Drain by insertion order with an explicit cursor: re-adding a node during the sweep used
       to be revisited in the same slice, which is how a single mutation could be re-expanded
       many times over. Nodes appended by this sweep are picked up by the next one. */
    // The validated settings content pane runs before background/sidebar work within the same
    // 8ms budget; hidden inactive settings tabs are deferred to `waiting` so visible settings paint in Chinese on frame 1.
    while ((settingsWaiting.size || waiting.size) && work < 5000 && performance.now() - flushStarted < 8) {
      const queue = settingsWaiting.size ? settingsWaiting : waiting;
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
      /* A reconcile pass writes nothing when every recorded node is already in its correct
         state, so it cannot re-arm itself; when it does write, the resulting mutations bring us
         back here once more and the second pass is a no-op. */
      if (reconcileQueue || reconcileRequested) { reconcileRequested = false; reconcileRecords(); }
      else {
        cleanup();
        if (performance.now() - lastPruneAt > 2000) pruneActiveNodes();
      }
      if(dictionaryToastPending){
        dictionaryToastPending=false;
        if(languageMode==='zh'&&document.visibilityState==='visible'&&performance.now()-dictionaryToastLastAt>2500){dictionaryToastLastAt=performance.now();showToast('GravityBox · 词典已同步更新',1000);}
      }
    }
    maxSliceMs = Math.max(maxSliceMs, performance.now() - flushStarted);
  }
  const observerOptions = { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: OBSERVER_ATTR_FILTER };
  function observe(root) { if (!observed.has(root)) { observed.add(root); observer.observe(root, observerOptions); } }
  /* Any mutation of class / role / contenteditable / protection / message / link attributes can switch
     a node between "translatable" and "protected", so a reconcile pass is requested; the reconcile
     walks only the recorded nodes instead of re-scanning the changed node's whole subtree. */
  const STATIC_PROTECTED_OBS_SELECTOR =
    '[data-gravitybox-protect],.monaco-editor,.xterm,[data-message-id],[data-message-author-role],[data-testid="planner-response-text"],.markdown,.prose,pre,code,.code-block,.code-line,.line-content,[data-line-tokens],.notebook-code-cell,.notebook-code-input,.notebook-output-text,[data-testid="csv-scroll-viewport"],[data-testid="lsp-reference-item"],[contenteditable]:not([contenteditable="false"]),[role="tree"],[role="treeitem"],[data-file-uri][data-line-number]:not([data-testid="comment-box-row"]):not([data-testid="comment-thread-row"]),[data-testid="workspace-trust-folder"],[data-testid="session-live-thinking-body"],[data-testid="live-browser-tab-address"],[data-testid="automation-command-text"],[data-testid="dynamic-oauth-callback-uri"]';
  const INLINE_LEAF_TAGS = new Set(['SPAN', 'P', 'A', 'CODE', 'PRE', 'LI', 'STRONG', 'EM', 'B', 'I', 'SMALL', 'SVG', 'PATH', 'BR', 'HR']);
  observer = new MutationObserver(mutations => {
    if (!scanning) checkRoute();
    if (routeExcluded) return;
    let hasAdded = false;
    const staticProtectedMemo = new Map();
    for (const mutation of mutations) {
      const targetEl = mutation.target.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target.parentElement;
      let cachedProt = targetEl ? staticProtectedMemo.get(targetEl) : undefined;
      if (!cachedProt) {
        const staticRoot = targetEl?.closest?.(STATIC_PROTECTED_OBS_SELECTOR) ?? null;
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
          if (mutation.removedNodes.length && [...mutation.removedNodes].some(n => activeNodes.has(n))) reconcileRequested = true;
          if (mutation.addedNodes.length && activeNodes.size > 0 && [...mutation.addedNodes].some(n => activeNodes.has(n) || (n.nodeType === Node.ELEMENT_NODE && (n.hasAttribute('data-gravitybox-loc') || n.querySelector?.('[data-gravitybox-loc="1"]'))))) reconcileRequested = true;
          continue;
        }
        for (const node of mutation.addedNodes) {
          pending.add(node);
          hasAdded = true;
        }
        if (mutation.removedNodes.length) {
          reconcileRequested = true;
          if (settingsPaneCache && (!settingsPaneCache.root.isConnected || !settingsPaneCache.pane.isConnected)) {
            settingsLookupDirty = true;
          }
        }
        if (inlineGroups.has(mutation.target)) refreshInlineGroup(mutation.target, ++scanCount);
        if (!projectSearchDirty && mutation.target.nodeType === Node.ELEMENT_NODE && (matches(mutation.target, '[data-testid="project-header"],[data-testid*="project-selector"]') || mutation.target.closest('[data-testid="project-header"],[data-testid*="project-selector"]'))) projectSearchDirty = true;
      } else if (mutation.type === 'characterData') {
        if (inStaticProtected && !nodeSlots.has(mutation.target)) continue;
        /* Ignore the engine's own text mutations to avoid self-feedback churn. */
        const slot = nodeSlots.get(mutation.target)?.get('');
        if (slot && getValue(mutation.target, '') === slot.last) continue;
        /* Text updates only need this node re-evaluated; reconcile is reserved for protection
           changes, so streamed tokens no longer trigger a recorded-node sweep. */
        pending.add(mutation.target);
      } else {
        /* Ignore the engine's own attribute mutations. */
        const attr = mutation.attributeName || '';
        const slot = nodeSlots.get(mutation.target)?.get(attr);
        if (slot && getValue(mutation.target, attr) === slot.last) continue;
        if (attr === 'href' && mutation.target.tagName !== 'A') continue;
        if (inStaticProtected && staticRoot !== mutation.target && !nodeSlots.has(mutation.target)) continue;
        if (PROTECTION_ATTR_SET.has(attr)) {
          if (attr === 'role' || attr === 'data-testid') {
            if (settingsPaneCache !== null || targetEl?.closest?.('[role="dialog"],[data-testid="settings-root"],[data-testid="settings-dialog"]') || targetEl?.getAttribute?.('role') === 'dialog') {
              settingsLookupDirty = true;
            }
          }
          if (!protectionChanged(mutation.target)) continue;
          reconcileRequested = true;
        } else if (attr === 'aria-label' && (settingsPaneCache !== null || targetEl?.getAttribute?.('role') === 'dialog' || targetEl?.closest?.('[role="dialog"],[data-testid="settings-root"],[data-testid="settings-dialog"]'))) {
          settingsLookupDirty = true;
        }
        pending.add(mutation.target);
      }
    }
    // Mounts and React text updates in settings are handled before paint. The normal page queue
    // retains its existing incremental scheduling and every queue still obeys flush's budget.
    const maybeSettings = settingsPaneCache !== null || (hasAdded && [...pending].some(node => {
      const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
      if (!el) return false;
      if (el.closest?.('[role="dialog"],[data-testid="settings-root"],[data-testid="settings-dialog"]')) return true;
      if (INLINE_LEAF_TAGS.has(el.tagName)) return false;
      return Boolean(el.querySelector?.('[role="dialog"],[data-testid="settings-root"],[data-testid="settings-dialog"]'));
    }));
    if (maybeSettings) settingsLookupDirty = true;
    const settingsPane = maybeSettings ? systemSettingsPane() : null;
    const settingsRoot = settingsPane ? settingsPaneCache?.root : null;
    const settingsChanged = (settingsRoot || settingsPane) && [...pending].some(node => (settingsRoot || settingsPane).contains(node));
    if ((settingsChanged || ((hasAdded || (pending.size > 0 && !reconcileRequested)) && pending.size <= 32)) && !scanning) {
      flush();
    } else if ((pending.size || reconcileRequested) && timer === null && !scanning) {
      timer = setTimeout(flush, 0);
    }
  });
  let updateGeneration = 0;
  let updateTimer = null;
  const api = {
    refresh() {
      if (!active) return api.state();
      checkRoute();
      settingsLookupDirty = true;
      const pane = systemSettingsPane();
      if (pane) {
        pending.add(settingsPaneCache?.root || pane);
        if (!scanning) flush();
      } else {
        schedule(document);
      }
      return api.state();
    },
    update(next) {
      if (!active || !next || next.schema !== 1 || typeof next.version !== 'string' || !next.entries) throw new Error('Invalid dictionary');
      checkRoute();
      settingsLookupDirty = true;
      const changed = next.version !== dictionary.version || JSON.stringify(next.templateRules ?? null) !== JSON.stringify(dictionary?.templateRules ?? null);
      if (!changed) return api.refresh();
      rebuildIndex(next);
      dictionaryToastPending = true;
      const generation = ++updateGeneration;
      if (updateTimer !== null) { clearTimeout(updateTimer); updateTimer = null; }
      const groups = [...inlineGroupContainers], nodes = [...activeNodes];
      let groupIndex = 0, nodeIndex = 0;
      const updateSlice = () => {
        if (!active || generation !== updateGeneration) return;
        updateTimer = null;
        const started = performance.now();
        const scan = ++scanCount;
        while (groupIndex < groups.length && performance.now()-started < 4) refreshInlineGroup(groups[groupIndex++], scan);
        while (nodeIndex < nodes.length && performance.now()-started < 4) {
          const node = nodes[nodeIndex++];
          if (!node.isConnected) { activeNodes.delete(node); continue; }
          const slots = nodeSlots.get(node); if (!slots) { activeNodes.delete(node); continue; }
          for (const attr of [...slots.keys()]) updateValue(node,attr,scan);
        }
        maxSliceMs = Math.max(maxSliceMs,performance.now()-started);
        if (generation !== updateGeneration) return;
        if(groupIndex<groups.length||nodeIndex<nodes.length) updateTimer = setTimeout(updateSlice,0);
        else {requeueDocument=true;schedule(document);}
      };
      updateSlice();
      requeueDocument = true;
      schedule(document);
      return api.state();
    },
    toggleLanguage(mode) {
      const next = mode || (languageMode === 'zh' ? 'en' : 'zh');
      languageMode = next;
      const scan = ++scanCount;
      refreshProjectNames(scan);
      for (const groupEl of [...inlineGroupContainers]) {
        if (!groupEl.isConnected) { inlineGroupContainers.delete(groupEl); continue; }
        if (!eligible(groupEl, scan)) invalidateInlineGroup(groupEl);
      }
      for (const node of [...activeNodes]) {
        if (!node.isConnected) { activeNodes.delete(node); continue; }
        const slots = nodeSlots.get(node);
        if (!slots) { activeNodes.delete(node); continue; }
        for (const [attr, slot] of [...slots]) {
          const current = getValue(node, attr);
          if (!translatable(node, attr, scan)) {
            if (current === slot.last) setValue(node, attr, slot.original);
            slots.delete(attr);
            if (!slots.size) activeNodes.delete(node);
            syncElementLocFlag(attr ? node : node.parentElement);
            if (slot.group) syncElementLocFlag(slot.group);
            continue;
          }
          if (languageMode === 'en') {
            if (current === slot.last) setValue(node, attr, slot.original);
          } else {
            if (current === slot.original) setValue(node, attr, slot.last);
          }
          syncElementLocFlag(attr ? node : node.parentElement);
          if (slot.group) syncElementLocFlag(slot.group);
        }
      }
      try{globalThis.__gravityboxLanguageChanged?.(languageMode);}catch{}
      try{globalThis.__GRAVITYBOX_HUD_V1__?.setLanguage?.(languageMode);}catch{}
      return { mode: languageMode, activeNodes: activeNodes.size, groups: inlineGroupContainers.size };
    },
    getLanguageMode() { return languageMode; },
    setShortcutEnabled(enabled){shortcutEnabled=options.path==='/fixture'&&enabled===true;return{enabled:shortcutEnabled};},
    draftState(){
      const rendered=e=>!!e?.getClientRects().length&&getComputedStyle(e).visibility!=="hidden";
      const draft=[...document.querySelectorAll('input,textarea,[contenteditable]:not([contenteditable="false"])')].some(e=>rendered(e)&&!e.readOnly&&!e.disabled&&!['button','submit','reset','checkbox','radio','range','hidden','file'].includes(e.type)&&(e.value??e.textContent??'').trim());
      const attachments=[...document.querySelectorAll('input[type="file"]')].some(e=>e.files?.length>0)||[...document.querySelectorAll('[data-testid*="attachment"],[data-testid*="file-chip"],[data-testid*="context-chip"],[data-testid="attached-context-pill"]')].some(rendered);
      const unsaved=[...document.querySelectorAll('.tab.dirty,[data-dirty="true"],[role="tab"][aria-label*="unsaved" i]')].some(rendered);
      const generating=[...document.querySelectorAll('button,[role="button"]')].some(e=>{
        if(!rendered(e))return false;
        if(e.getAttribute('data-testid')==='input-cancel-button')return true;
        const label=(e.getAttribute('aria-label')||e.getAttribute('title')||e.textContent||'').trim();
        if(/^(?:Stop generating|Cancel generation|Cancel\s*[（(][^）)]+[）)]|停止生成|取消生成|终止生成|取消\s*[（(][^）)]+[）)])$/i.test(label))return true;
        if(/^(?:Stop|停止)$/i.test(label)&&Boolean(e.closest('[data-testid="agent-input-box"],.surface-composer')))return true;
        return false;
      });
      return {busy:draft||attachments||unsaved||generating,draft,attachments,unsaved,generating};
    },
    maintenanceState(){const state=api.draftState();return{...state,busy:state.busy||[...document.querySelectorAll('[role="dialog"],[role="menu"]')].some(visibleUi)};},
    collectUntranslated(options = {}) {
      if(languageMode==='en'||routeExcluded||restrictedAdaptiveRoute())return [];
      const budgetMs = options?.fullScan ? Infinity : 12;
      const collectStarted=performance.now();lastCollectionTruncated=false;
      const rows=new Map(),scan=++scanCount;refreshProjectNames(scan);
      const add=(raw,el,kind,attribute,template=false,layoutWarning)=>{
        if(template&&conservative&&!inSystemSettings(el,scan))return;
        if(conservative&&!attribute&&!template&&!isDialogPromptParagraph(el)&&!el?.closest('button,[role="button"],[role="tab"],[role="menuitem"],[role="tooltip"],label,h1,h2,h3,h4,[data-select-popup],[role="menu"],[role="listbox"],[role="option"]')&&!inSystemSettings(el,scan))return;
        const valid=template?isValidTemplateText(raw):isValidUiText(raw);
        if(rows.size>=500||!visibleUi(el)||userNamed(el)||(attribute ? !attributeAllowed(el,attribute) : blocked(el,scan)||(!template&&!hasUiContext(el,UI_SELECTOR,UI_SELECTOR_WITHOUT_REGION)&&!inSystemSettings(el,scan)&&!isDialogPromptParagraph(el)))||pluginDescription(el)||!valid)return;
        const key=normalize(raw),route=scopeRoute(el);
        if(isBrandName(key))return;
        /* An unsupported inline layout is still a candidate even when the dictionary holds an
           unusable translation: the user needs it listed to supply an in-order one. */
        if(!layoutWarning&&(entryFor(key)!==undefined||dictionary.entries[scopeKey(key,kind,route)]!==undefined))return;
        const warning=formatWarningFor(raw);
        rows.set(scopeKey(key,kind,route),{key,kind,route,source:'runtime-ui',
          ...(warning?{formatWarning:warning}:{}),
          ...(layoutWarning?{layoutWarning}:{})});
      };
      collectRoots: for(const root of observed){
        if(performance.now()-collectStarted>budgetMs){lastCollectionTruncated=true;break;}
        if(root!==document&&!root.host?.isConnected)continue;
        const walker=document.createTreeWalker(root===document?(document.body||document.documentElement):root,NodeFilter.SHOW_TEXT);
        let visited=0;const handledGroups=new Set();
        while(walker.nextNode()&&rows.size<500&&++visited<15000){
          if(performance.now()-collectStarted>budgetMs){lastCollectionTruncated=true;break collectRoots;}
          const n=walker.currentNode;
          /* J04: report one whole-sentence key for an inline group instead of its fragments. */
          const group=inlineGroupFor(n,scan);
          if(group){
            if(!handledGroups.has(group)){
              handledGroups.add(group);
              const comp=!isInlineGroupContainer(group,scan)?compositePromptGroup(group,scan):null;
              const displayed=comp?comp.displayedTemplate:groupDisplayedTemplate(group);
              const rawTpl=comp?comp.rawTemplate:groupTemplate(group).rawTemplate;
              const hasChinese=/[\u3400-\u9fff]/.test(displayed), hasEnglish=/[a-zA-Z]{2,}/.test(displayed);
              /* Fully translated groups are not candidates. A mixed group (some fragments already
                 translated individually by the dictionary) is offered as its whole English template
                 so one re-translation can replace the fragment mix. */
              const layoutWarning=unsupportedInlineGroupReasons.get(group);
              if(hasChinese&&hasEnglish)add(rawTpl,group,inferKind(group),undefined,true,layoutWarning);
              else if(!hasChinese)add(displayed,group,inferKind(group),undefined,true,layoutWarning);
            }
            continue;
          }
          add(n.textContent,n.parentElement,inferKind(n.parentElement));
        }
        for(const el of root.querySelectorAll('[title],[aria-label],[placeholder],[data-tooltip]')){
          if(performance.now()-collectStarted>budgetMs){lastCollectionTruncated=true;break collectRoots;}
          for(const attr of TRANSLATABLE_ATTRS)if(el.hasAttribute(attr)&&attributeAllowed(el,attr))add(el.getAttribute(attr),el,attr==='placeholder'?'placeholder':inferKind(el),attr);
        }
      }maxSliceMs=Math.max(maxSliceMs,performance.now()-collectStarted);return [...rows.values()];
    },
    pluginCatalog(){return pluginCatalog();},
    ruleCatalog(){return [...new Set([...customTemplateRules.map(r=>r.key),...TEMPLATE_RULES.map(r=>r.key)])];},
    capabilities(){return TEMPLATE_CAPABILITIES;},
    startAudit(knownKeys = []) {
      auditKeys = new Map([...knownKeys,...customTemplateRules.map(r=>r.key),...TEMPLATE_RULES.map(r=>r.key)].filter(k => typeof k === 'string').map(k => [normalize(k),k]));
      auditExpires = Date.now() + 15 * 60 * 1000; auditTrail.clear();
      return { expiresAt: new Date(auditExpires).toISOString() };
    },
    stopAudit() { auditKeys = null; auditTrail.clear();return { active:false }; },
    auditUi(knownKeys = []) {
      if(languageMode==='en'||routeExcluded)return{observations:[],unmatchedCount:0,protectedCount:0,languageMode:'en',intentionalEnglish:languageMode==='en',routeExcluded};
      // Only return catalogued UI strings. Unknown text is counted, never copied out of the page.
      const auditStarted=performance.now();
      const known = new Map([...knownKeys,...customTemplateRules.map(r=>r.key),...TEMPLATE_RULES.map(r=>r.key)].filter(k => typeof k === 'string').map(k => [normalize(k), k]));
      const observations = new Map(); let unmatchedCount = 0; let protectedCount = 0; let visited = 0; let truncated = false;
      const scan = ++scanCount;
      refreshProjectNames(scan);
      const record = (key, state, kind) => { if (observations.get(key)?.state !== 'untranslated') observations.set(key, { key, state, kind }); };
      auditRoots: for (const root of observed) {
        if (performance.now()-auditStarted>80) {truncated=true;break;}
        if (root !== document && !root.host?.isConnected) continue;
        const walker = document.createTreeWalker(root === document ? (document.body || document.documentElement) : root, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          if (++visited > 50000 || performance.now()-auditStarted>80) { truncated = true; break auditRoots; }
          const node = walker.currentNode, el = node.parentElement;
          if (!el || !node.textContent?.trim()) continue;
          if (blocked(el, scan)) { protectedCount++; continue; }
          if (!eligible(el, scan) || !visibleUi(el)) continue;
          const slot = nodeSlots.get(node)?.get('');
          const original = normalize(slot?.original ?? node.textContent), current = normalize(node.textContent);
          const matches=slot?.dictionaryVersion===dictionary.version?slot.matchedKeys??[]:[];
          if(matches.length){
            const groupOk=!slot.group||inlineGroups.get(slot.group)?.every(n=>n.nodeValue===nodeSlots.get(n)?.get('')?.last);
            for(const match of matches)if(known.has(normalize(match)))record(known.get(normalize(match)),languageMode==='zh'&&current===normalize(slot.last)&&groupOk?'verified':'untranslated',slot.group?'template':inferKind(el));
            continue;
          }
          const key = known.get(original);
          if (key) record(key, current !== original && /[\u3400-\u9fff]/.test(current) ? 'verified' : 'untranslated', inferKind(el));
          else if (/^Worked for\s+(\d+.*)$/i.test(original)) record('Worked for {duration}', current !== original && /[\u3400-\u9fff]/.test(current) ? 'verified' : 'untranslated', 'template');
          else if (/^Resets in (?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/.test(original)) record('Resets in {duration}', current !== original ? 'verified' : 'untranslated', 'template');
          else if (/^(?:(?:\d+[smhd]|Weekly|Daily))\s+limit,\s*resets\s+in\s+(?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i.test(original)) record('{window} limit, resets in {duration}', current !== original ? 'verified' : 'untranslated', 'template');
          else if (isValidUiText(current)) unmatchedCount++;
        }
        for (const el of root.querySelectorAll('[title],[aria-label],[placeholder],[data-tooltip]')) {
          if (++visited > 50000 || performance.now()-auditStarted>80) { truncated = true; break auditRoots; }
          if (!visibleUi(el)) continue;
          for (const attr of TRANSLATABLE_ATTRS) {
            if (!el.hasAttribute(attr) || !attributeAllowed(el,attr)) continue;
            const current = normalize(el.getAttribute(attr));
            const attributeSlot=nodeSlots.get(el)?.get(attr);
            const original = normalize(attributeSlot?.original ?? current), key = known.get(original);
            if(attributeSlot?.dictionaryVersion===dictionary.version&&attributeSlot.matchedKeys?.length){for(const match of attributeSlot.matchedKeys)if(known.has(normalize(match)))record(known.get(normalize(match)),languageMode==='zh'&&current===normalize(attributeSlot.last)?'verified':'untranslated','attribute');continue;}
            if (key) record(key,current !== original && /[\u3400-\u9fff]/.test(current) ? 'verified' : 'untranslated','attribute');
          }
        }
        if (truncated) break;
      }
      const recent=[...auditTrail.values()];auditTrail.clear();
      maxSliceMs=Math.max(maxSliceMs,performance.now()-auditStarted);
      return { observations: [...observations.values()], recent, unmatchedCount, protectedCount, truncated, auditActive: !!auditKeys && Date.now() < auditExpires };
    },
    state() {
      return {
        active, version: dictionary.version, translatedNodes: activeNodes.size,
        groups: inlineGroupContainers.size,
        observedRoots: observed.size, pending: waiting.size + settingsWaiting.size + pending.size,
        scanCount, maxSliceMs, lastCollectionTruncated, languageMode,routeExcluded,runtimeId:options.runtimeId,
        reconcileChecks, reconcilePasses, reconcilePending: reconcileQueue ? reconcileQueue.nodes.length - reconcileQueue.index : 0,
        capabilities: TEMPLATE_CAPABILITIES,
        unsupportedGroups: unsupportedInlineGroupSet.size,
        skippedRestores, queueTrimmed, droppedBatches
      };
    },
    dispose(opts) {
      if (!opts?.keepHud) { try { globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.(); } catch {} }
      auditKeys = null; auditTrail.clear();
      active = false; observer.disconnect(); clearTimeout(timer); timer = null; reconcileQueue = null;
      ++updateGeneration; if (updateTimer !== null) { clearTimeout(updateTimer); updateTimer = null; }
      if (routeTimer) { clearInterval(routeTimer); routeTimer = null; }
      try { window.removeEventListener('popstate', checkRoute); window.removeEventListener('hashchange', checkRoute); } catch {}
      pending.clear(); waiting.clear(); settingsWaiting.clear();
      removeFocusListeners();
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', handleKeydown, true);
      }
      if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
      const toast = document.getElementById('__gravitybox_toast__');
      if (toast) toast.remove();

      const style = document.getElementById('__gravitybox_micro_patch__');
      if (style) style.remove();
      let restored = 0; let skipped = 0;
      for (const node of activeNodes) {
        if (node.isConnected) {
          const slots = nodeSlots.get(node);
          if (slots) for (const [attr, slot] of slots) {
            if (getValue(node, attr) === slot.last) { setValue(node, attr, slot.original); restored++; } else skipped++;
            const el = attr ? node : node.parentElement;
            if (el && el.nodeType === Node.ELEMENT_NODE) delete el.dataset.gravityboxLoc;
          }
        }
      }
      skippedRestores = skipped;
      for (const ref of ownedProjectMarkers) ref.deref()?.classList.remove('gravitybox-project-name'); ownedProjectMarkers.clear();
      pluginCards = []; pluginCardsAt = -1; settingsPaneCache = null; settingsScope = null; settingsScopeScan = -1;
      if (globalThis.__GRAVITYBOX_BOOT__ === options) delete globalThis.__GRAVITYBOX_BOOT__;
      activeNodes.clear(); observed.clear(); inlineGroupContainers.clear(); unsupportedInlineGroupSet.clear(); delete globalThis[KEY];
      return { restored, skipped, active: false };
    }
  };

  let toastTimer = null;
  function showToast(message, duration=1200) {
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
      const reduceMotion=globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      toast.style.transition=reduceMotion?'none':'opacity 0.25s ease, transform 0.25s ease';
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

  function handleKeydown(event) {
    const target = event.composedPath?.()[0];
    const focused = target?.nodeType === Node.ELEMENT_NODE ? target : document.activeElement;
    if (!shortcutEnabled || event.repeat || event.defaultPrevented || routeExcluded || focused?.closest?.('input,textarea,[contenteditable]:not([contenteditable="false"]),.monaco-editor,.xterm,[role="textbox"],[role="combobox"]')) return;
    if (event.metaKey && event.altKey && (event.code === 'KeyL' || event.key === 'l' || event.key === 'L')) {
      event.preventDefault();
      event.stopPropagation();
      const res = api.toggleLanguage();
      const msg = res.mode === 'zh'
        ? 'GravityBox · 已切换为简体中文 (⌥⌘L)'
        : 'GravityBox · Switched to English (⌥⌘L)';
      showToast(msg);
    }
  }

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
  observe(document); schedule(document);
})();
