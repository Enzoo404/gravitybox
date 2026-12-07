import {
  WORKSPACE_LAYOUT_CSS,
  WORKSPACE_ROOT_STYLE_ID,
  WORKSPACE_FONT_STYLE_ID,
} from './workspace-styles.js';

const WORKSPACE_I18N = {
  'zh-Hans': {
    projectsTitle: '项目',
    searchProjects: '搜索项目...',
    sortLabel: '排序',
    sortRecentDesc: '最近对话 (新→旧)',
    sortRecentAsc: '对话时间 (旧→新)',
    sortNameAsc: '项目名称 (A→Z)',
    sortNameDesc: '项目名称 (Z→A)',
    newProject: '新建项目',
    unassignedProject: '无项目',
    conversationsTitle: '会话',
    newConversation: '新建会话',
    creating: '创建中...',
    showArchived: '已归档',
    refresh: '刷新',
    refreshProjects: '刷新项目',
    runningBadge: '进行中',
    pinnedBadge: '置顶',
    archivedBadge: '已归档',
    pinAction: '置顶',
    unpinAction: '取消置顶',
    archiveAction: '归档',
    unarchiveAction: '取消归档',
    loading: '加载中...',
    loadMore: '加载更多',
    allLoaded: '已加载全部',
    emptyConversations: '当前项目暂无会话',
    emptyArchivedConversations: '当前项目暂无已归档会话',
    serverOffline: '本地服务暂未就绪，点击刷新重试',
    automations: '自动化',
    plugins: '插件',
    settings: '设置',
    nativeLayout: '原生视图',
    threeColLayout: '三栏模式',
    fabLabel: '排版与布局',
    panelTitle: '工作台与会话排版',
    enableThreeCol: '启用纯三栏布局',
    proseFont: '正文字体',
    codeFont: '代码块字体',
    customFontPlaceholder: '自定义字体名（如 PingFang SC）',
    fontSize: '会话字号',
    resetDefaults: '恢复默认',
    defaultProse: '跟随系统默认',
    defaultCode: '原生等宽 (Google Sans Code)',
    justNow: '刚刚',
  },
  en: {
    projectsTitle: 'Projects',
    searchProjects: 'Search projects...',
    sortLabel: 'Sort',
    sortRecentDesc: 'Recent chat (New→Old)',
    sortRecentAsc: 'Chat time (Old→New)',
    sortNameAsc: 'Name (A→Z)',
    sortNameDesc: 'Name (Z→A)',
    newProject: 'New project',
    unassignedProject: 'No Project',
    conversationsTitle: 'Conversations',
    newConversation: 'New chat',
    creating: 'Creating...',
    showArchived: 'Archived',
    refresh: 'Refresh',
    refreshProjects: 'Refresh projects',
    runningBadge: 'Running',
    pinnedBadge: 'Pinned',
    archivedBadge: 'Archived',
    pinAction: 'Pin',
    unpinAction: 'Unpin',
    archiveAction: 'Archive',
    unarchiveAction: 'Unarchive',
    loading: 'Loading...',
    loadMore: 'Load more',
    allLoaded: 'All loaded',
    emptyConversations: 'No conversations in this project',
    emptyArchivedConversations: 'No archived conversations in this project',
    serverOffline: 'Local service unavailable, retry',
    automations: 'Automations',
    plugins: 'Plugins',
    settings: 'Settings',
    nativeLayout: 'Native view',
    threeColLayout: '3-Column',
    fabLabel: 'Layout & Font',
    panelTitle: 'Workspace & Typography',
    enableThreeCol: 'Pure 3-Column Layout',
    proseFont: 'Prose Font',
    codeFont: 'Code Font',
    customFontPlaceholder: 'Custom font family (e.g. Inter)',
    fontSize: 'Font Size',
    resetDefaults: 'Reset defaults',
    defaultProse: 'System Default',
    defaultCode: 'Native Monospace',
    justNow: 'Just now',
  },
};

const UNSAFE_CSS_RE = /[;{}\r\n<>/*]|expression\s*\(|url\s*\(|javascript:|@import/i;
const PROJECTS_AUTO_REFRESH_INTERVAL_MS = 15000;

function sanitizeFontValue(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160 || UNSAFE_CSS_RE.test(trimmed)) return '';
  return trimmed;
}

function clampFontSize(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 14;
  return Math.max(12, Math.min(24, Math.round(n)));
}

function normalizeSortOrder(raw) {
  if (raw === 'recent_desc' || raw === 'recent_asc' || raw === 'name_asc' || raw === 'name_desc') {
    return raw;
  }
  return 'recent_desc';
}

function normalizePrefs(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    threeColumnEnabled: typeof obj.threeColumnEnabled === 'boolean' ? obj.threeColumnEnabled : true,
    showArchivedConversations: obj.showArchivedConversations === true,
    projectSortOrder: normalizeSortOrder(obj.projectSortOrder),
    proseFontFamily: sanitizeFontValue(obj.proseFontFamily),
    codeFontFamily: sanitizeFontValue(obj.codeFontFamily),
    fontSizePx: clampFontSize(obj.fontSizePx),
  };
}

function sortRealProjects(projects, sortOrder) {
  const list = [...projects];
  const order = normalizeSortOrder(sortOrder);
  list.sort((a, b) => {
    const aConv = Number(a.lastConversationTimeMs) || 0;
    const bConv = Number(b.lastConversationTimeMs) || 0;
    const aMtime = Number(a.mtimeMs) || 0;
    const bMtime = Number(b.mtimeMs) || 0;
    const aName = String(a.name || '');
    const bName = String(b.name || '');

    if (order === 'name_asc') {
      const cmp = aName.localeCompare(bName, undefined, { sensitivity: 'base', numeric: true });
      return cmp !== 0 ? cmp : bConv - aConv;
    }
    if (order === 'name_desc') {
      const cmp = bName.localeCompare(aName, undefined, { sensitivity: 'base', numeric: true });
      return cmp !== 0 ? cmp : bConv - aConv;
    }
    if (order === 'recent_asc') {
      const aHas = aConv > 0;
      const bHas = bConv > 0;
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aConv !== bConv) return aConv - bConv;
      if (aMtime !== bMtime) return aMtime - bMtime;
      return aName.localeCompare(bName, undefined, { sensitivity: 'base', numeric: true });
    }
    if (bConv !== aConv) return bConv - aConv;
    if (bMtime !== aMtime) return bMtime - aMtime;
    return aName.localeCompare(bName, undefined, { sensitivity: 'base', numeric: true });
  });
  return list;
}

function normalizeLocale(raw) {
  return String(raw || '').toLowerCase().startsWith('en') ? 'en' : 'zh-Hans';
}

function detectDarkTheme() {
  try {
    const html = document.documentElement;
    if (html.classList.contains('dark') || html.getAttribute('data-theme') === 'dark') return true;
    const bg = getComputedStyle(document.body).backgroundColor;
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (m) {
      const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
      return lum < 128;
    }
  } catch {}
  return false;
}

function formatRelativeTime(iso, t) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.floor((Date.now() - ts) / 60000);
  if (diffMin < 1) return t('justNow');
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

export class AntigravityWorkspaceManager {
  constructor(boot) {
    this.runtimeId = String(boot?.runtimeId || 'runtime');
    this.locale = normalizeLocale(boot?.locale);
    this.prefs = normalizePrefs(boot?.prefs);
    this.active = false;
    this.projects = [];
    this.projectFilter = '';
    this.selectedProjectId = '';
    this.conversations = [];
    this.nextPageToken = '';
    this.selectedConversationId = '';
    this.loadingConversations = false;
    this.creatingConversation = false;
    this.loadError = '';
    this.pendingRequests = new Map();
    this.reqSeq = 0;
    this.rootEl = null;
    this.observer = null;
    this.sentinelObserver = null;
    this.themeObserver = null;
    this.anchorObserver = null;
    this.anchorCleanupTimer = null;
    this.syncTimer = null;
    this.projectsRefreshTimer = null;
    this.projectsAutoRefreshTimer = null;
    this.refreshingProjectsPromise = null;
    this.lastProjectsRefreshAt = 0;
    this.conversationsRefreshTimer = null;
    this.conversationsWatchTimer = null;
    this.conversationsWatchUntilMs = 0;
    this.refreshingConversationsPromise = null;
    this.lastConversationsRefreshAt = 0;
    this.hasLoadedMorePages = false;
    this.resetConvScrollPending = false;
    this.lastDomStreamingActive = false;
    this.domChangeDebounceTimer = null;
    this.lastObservedHref = typeof location !== 'undefined' ? location.href : '';
    this.onPopStateBound = null;
    this.onWindowFocusBound = null;
    this.onVisibilityChangeBound = null;
    this.onComposerKeyDownBound = null;
    this.onComposerClickBound = null;
  }

  t(key) {
    const dict = WORKSPACE_I18N[this.locale] || WORKSPACE_I18N['zh-Hans'];
    return dict[key] || WORKSPACE_I18N['zh-Hans'][key] || key;
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.injectLayoutStyles();
    this.applyFontStyles();
    this.applyThemeAttribute();
    this.applyThreeColumnFlag();
    this.sync();
    this.startObservers();
    this.startProjectsAutoRefresh();
    void this.bootstrapData();
  }

  dispose() {
    this.active = false;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.projectsRefreshTimer) {
      clearTimeout(this.projectsRefreshTimer);
      this.projectsRefreshTimer = null;
    }
    if (this.projectsAutoRefreshTimer) {
      clearInterval(this.projectsAutoRefreshTimer);
      this.projectsAutoRefreshTimer = null;
    }
    if (this.conversationsRefreshTimer) {
      clearTimeout(this.conversationsRefreshTimer);
      this.conversationsRefreshTimer = null;
    }
    if (this.conversationsWatchTimer) {
      clearInterval(this.conversationsWatchTimer);
      this.conversationsWatchTimer = null;
    }
    if (this.domChangeDebounceTimer) {
      clearTimeout(this.domChangeDebounceTimer);
      this.domChangeDebounceTimer = null;
    }
    if (this.onPopStateBound) {
      window.removeEventListener('popstate', this.onPopStateBound);
      this.onPopStateBound = null;
    }
    if (this.onWindowFocusBound) {
      window.removeEventListener('focus', this.onWindowFocusBound);
      this.onWindowFocusBound = null;
    }
    if (this.onVisibilityChangeBound) {
      document.removeEventListener('visibilitychange', this.onVisibilityChangeBound);
      this.onVisibilityChangeBound = null;
    }
    if (this.onComposerKeyDownBound) {
      document.removeEventListener('keydown', this.onComposerKeyDownBound, true);
      this.onComposerKeyDownBound = null;
    }
    if (this.onComposerClickBound) {
      document.removeEventListener('click', this.onComposerClickBound, true);
      this.onComposerClickBound = null;
    }
    this.clearNativeAnchor();
    try { this.observer?.disconnect(); } catch {}
    try { this.sentinelObserver?.disconnect(); } catch {}
    try { this.themeObserver?.disconnect(); } catch {}
    this.observer = null;
    this.sentinelObserver = null;
    this.themeObserver = null;
    try { this.rootEl?.remove(); } catch {}
    try { document.querySelectorAll('[data-gb-floating-controls="true"]').forEach((el) => el.remove()); } catch {}
    this.rootEl = null;
    try { document.documentElement.removeAttribute('data-gb-three-column'); } catch {}
    try { document.getElementById(WORKSPACE_FONT_STYLE_ID)?.remove(); } catch {}
    try { document.getElementById(WORKSPACE_ROOT_STYLE_ID)?.remove(); } catch {}
    for (const waiter of this.pendingRequests.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('disposed'));
    }
    this.pendingRequests.clear();
  }

  setLocale(nextLocale) {
    const normalized = normalizeLocale(nextLocale);
    if (this.locale === normalized) return;
    this.locale = normalized;
    this.renderProjectsList();
    this.renderConversationsColumn();
  }

  setPrefs(nextPrefs) {
    this.prefs = normalizePrefs(nextPrefs);
    this.applyThreeColumnFlag();
    this.applyFontStyles();
    this.renderProjectsList();
    this.renderConversationsColumn();
  }

  applyThemeAttribute() {
    try {
      document.documentElement.setAttribute('data-gb-theme', detectDarkTheme() ? 'dark' : 'light');
    } catch {}
  }

  applyThreeColumnFlag() {
    try {
      if (this.prefs.threeColumnEnabled) {
        document.documentElement.setAttribute('data-gb-three-column', '1');
      } else {
        document.documentElement.removeAttribute('data-gb-three-column');
      }
    } catch {}
  }

  injectLayoutStyles() {
    try {
      let style = document.getElementById(WORKSPACE_ROOT_STYLE_ID);
      if (!style) {
        style = document.createElement('style');
        style.id = WORKSPACE_ROOT_STYLE_ID;
        (document.head || document.documentElement).appendChild(style);
      }
      if (style.textContent !== WORKSPACE_LAYOUT_CSS) {
        style.textContent = WORKSPACE_LAYOUT_CSS;
      }
    } catch {}
  }

  applyFontStyles() {
    try {
      let style = document.getElementById(WORKSPACE_FONT_STYLE_ID);
      if (!style) {
        style = document.createElement('style');
        style.id = WORKSPACE_FONT_STYLE_ID;
        (document.head || document.documentElement).appendChild(style);
      }
      const prose = sanitizeFontValue(this.prefs.proseFontFamily);
      const code = sanitizeFontValue(this.prefs.codeFontFamily);
      const size = clampFontSize(this.prefs.fontSizePx);
      const isDefaultSize = size === 14;
      if (!prose && !code && isDefaultSize) {
        style.textContent = '';
        return;
      }
      const rules = [];
      const proseDecls = [];
      if (prose) proseDecls.push(`font-family: ${prose} !important;`);
      if (!isDefaultSize) proseDecls.push(`font-size: ${size}px !important;`);
      if (proseDecls.length > 0) {
        rules.push(`
          [data-testid="conversation-view"] [data-testid="planner-response-text"],
          [data-testid="conversation-view"] [data-testid="planner-response-text"] .text-base,
          [data-testid="conversation-view"] [data-testid="planner-response-text"] p,
          [data-testid="conversation-view"] [data-testid="planner-response-text"] li,
          [data-testid="conversation-view"] [data-testid="planner-response-text"] blockquote,
          [data-testid="conversation-view"] [data-testid="planner-response-text"] td,
          [data-testid="conversation-view"] [data-testid="planner-response-text"] th,
          [data-testid="conversation-view"] [data-testid="user-message-content"],
          [data-testid="conversation-view"] [data-testid="user-message-content"] * {
            ${proseDecls.join(' ')}
          }
        `);
        if (!isDefaultSize) {
          rules.push(`
            [data-testid="conversation-view"] [data-testid="planner-response-text"] h1 { font-size: ${Math.round(size * 1.35)}px !important; }
            [data-testid="conversation-view"] [data-testid="planner-response-text"] h2 { font-size: ${Math.round(size * 1.22)}px !important; }
            [data-testid="conversation-view"] [data-testid="planner-response-text"] h3 { font-size: ${Math.round(size * 1.1)}px !important; }
          `);
        }
      }
      const codeDecls = [];
      if (code) codeDecls.push(`font-family: ${code} !important;`);
      if (!isDefaultSize) codeDecls.push(`font-size: ${Math.max(11, Math.round(size * 0.9))}px !important;`);
      if (codeDecls.length > 0) {
        rules.push(`
          [data-testid="conversation-view"] pre,
          [data-testid="conversation-view"] code,
          [data-testid="conversation-view"] pre code,
          [data-testid="conversation-view"] [data-testid*="diff"] {
            ${codeDecls.join(' ')}
          }
        `);
      }
      style.textContent = rules.join('\n');
    } catch {}
  }

  callBridge(action, payload = {}) {
    const bridgeFn = globalThis.__gravityboxWorkspaceBridge;
    if (typeof bridgeFn !== 'function') {
      return Promise.reject(new Error('Workspace bridge not ready'));
    }
    const reqId = `ws-${Date.now()}-${++this.reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(reqId);
        reject(new Error(`Bridge request timeout: ${action}`));
      }, 10000);
      this.pendingRequests.set(reqId, { resolve, reject, timer });
      try {
        bridgeFn(JSON.stringify({ reqId, action, payload }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(reqId);
        reject(err);
      }
    });
  }

  onBridgeResponse(msg) {
    if (!msg || typeof msg !== 'object') return;
    const waiter = this.pendingRequests.get(msg.reqId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.pendingRequests.delete(msg.reqId);
    if (msg.ok) waiter.resolve(msg.data);
    else waiter.reject(new Error(msg.error || 'Bridge request failed'));
  }

  readRouteContext() {
    try {
      const url = new URL(location.href);
      const pathMatch = url.pathname.match(/^\/c\/([0-9a-f-]{8,})/i);
      const convId = pathMatch ? pathMatch[1] : '';
      const projectParam = url.searchParams.get('project') || '';
      return { conversationId: convId, projectId: projectParam };
    } catch {
      return { conversationId: '', projectId: '' };
    }
  }

  async bootstrapData() {
    try {
      const init = await this.callBridge('WORKSPACE_INIT', {});
      if (!this.active) return;
      if (init?.prefs) {
        this.setPrefs(init.prefs);
      }
      if (init?.locale) {
        this.locale = normalizeLocale(init.locale);
      }
      if (Array.isArray(init?.projects)) {
        this.projects = init.projects;
      }
      const route = this.readRouteContext();
      this.selectedConversationId = route.conversationId || '';
      const matchedRouteProj = route.projectId
        ? this.projects.find(
            (p) => p.id === route.projectId || (Array.isArray(p.projectIds) && p.projectIds.includes(route.projectId))
          )
        : null;
      const orderedReal = sortRealProjects(
        this.projects.filter((p) => !p.isVirtualUnassigned),
        this.prefs.projectSortOrder
      );
      const initialProject =
        matchedRouteProj?.id ||
        orderedReal[0]?.id ||
        this.projects[0]?.id ||
        'outside-of-project';
      this.selectedProjectId = initialProject;
      this.renderProjectsList();
      await this.loadProjectConversations(initialProject, { autoSelect: !route.conversationId });
    } catch (err) {
      this.loadError = err?.message || String(err);
      this.renderConversationsColumn();
    }
  }

  getProjectMatch(projectId) {
    if (!projectId || projectId === 'outside-of-project') return null;
    for (const p of this.projects) {
      if (p.isVirtualUnassigned) continue;
      if (p.id === projectId || (Array.isArray(p.projectIds) && p.projectIds.includes(projectId))) {
        return p;
      }
    }
    return null;
  }

  getMaxConversationTimeMs(convs) {
    let maxTs = 0;
    if (!Array.isArray(convs)) return 0;
    for (const c of convs) {
      if (!c || typeof c !== 'object') continue;
      const ts = Number(c.updateTimeMs) || Date.parse(c.updateTime || c.createTime || '') || 0;
      if (Number.isFinite(ts) && ts > maxTs) {
        maxTs = ts;
      }
    }
    return maxTs;
  }

  touchProjectActivity(projectId, timestampMs) {
    const ts = Number(timestampMs) || 0;
    if (!Number.isFinite(ts) || ts <= 0) return false;
    const proj = this.getProjectMatch(projectId);
    if (!proj) return false;
    const prevTs = Number(proj.lastConversationTimeMs) || 0;
    if (ts <= prevTs) return false;
    const beforeIds = sortRealProjects(
      this.projects.filter((p) => !p.isVirtualUnassigned),
      this.prefs.projectSortOrder
    ).map((p) => p.id);
    proj.lastConversationTimeMs = ts;
    const afterIds = sortRealProjects(
      this.projects.filter((p) => !p.isVirtualUnassigned),
      this.prefs.projectSortOrder
    ).map((p) => p.id);
    const selectedRankChanged =
      proj.id === this.selectedProjectId &&
      beforeIds.indexOf(proj.id) !== afterIds.indexOf(proj.id);
    this.renderProjectsList({ scrollSelectedIntoView: selectedRankChanged });
    return true;
  }

  projectsSnapshotChanged(prev, next) {
    if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) {
      const a = prev[i];
      const b = next[i];
      if (!a || !b) return true;
      if (
        a.id !== b.id ||
        a.name !== b.name ||
        a.primaryFolder !== b.primaryFolder ||
        (Array.isArray(a.projectIds) ? a.projectIds.length : 0) !== (Array.isArray(b.projectIds) ? b.projectIds.length : 0) ||
        (Number(a.lastConversationTimeMs) || 0) !== (Number(b.lastConversationTimeMs) || 0) ||
        (Number(a.mtimeMs) || 0) !== (Number(b.mtimeMs) || 0) ||
        Boolean(a.isVirtualUnassigned) !== Boolean(b.isVirtualUnassigned)
      ) {
        return true;
      }
    }
    return false;
  }

  startProjectsAutoRefresh() {
    if (this.projectsAutoRefreshTimer) {
      clearInterval(this.projectsAutoRefreshTimer);
      this.projectsAutoRefreshTimer = null;
    }
    this.projectsAutoRefreshTimer = setInterval(() => {
      if (!this.active || document.hidden) return;
      if (Date.now() - this.lastProjectsRefreshAt >= PROJECTS_AUTO_REFRESH_INTERVAL_MS - 1000) {
        void this.refreshProjects();
      }
      if (Date.now() - this.lastConversationsRefreshAt >= PROJECTS_AUTO_REFRESH_INTERVAL_MS - 1000) {
        void this.refreshCurrentConversationsSilent();
      }
    }, PROJECTS_AUTO_REFRESH_INTERVAL_MS);
  }

  isPlaceholderConversationTitle(conv) {
    if (!conv || typeof conv !== 'object') return false;
    const title = typeof conv.title === 'string' ? conv.title.trim() : '';
    const id = typeof conv.id === 'string' ? conv.id.trim() : '';
    return !title || (id.length > 0 && title === id);
  }

  conversationsSnapshotChanged(prev, next) {
    if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) {
      const a = prev[i];
      const b = next[i];
      if (!a || !b) return true;
      if (
        a.id !== b.id ||
        a.title !== b.title ||
        Boolean(a.isRunning) !== Boolean(b.isRunning) ||
        Boolean(a.pinned) !== Boolean(b.pinned) ||
        Boolean(a.archived) !== Boolean(b.archived) ||
        String(a.updateTime || '') !== String(b.updateTime || '')
      ) {
        return true;
      }
    }
    return false;
  }

  needsFastConversationWatch() {
    if (!this.active) return false;
    if (Date.now() < this.conversationsWatchUntilMs) return true;
    return this.conversations.some((c) => c && (c.isRunning || this.isPlaceholderConversationTitle(c)));
  }

  syncConversationWatchTimer() {
    if (this.needsFastConversationWatch()) {
      if (!this.conversationsWatchTimer) {
        this.conversationsWatchTimer = setInterval(() => {
          if (!this.active) return;
          if (!this.needsFastConversationWatch()) {
            clearInterval(this.conversationsWatchTimer);
            this.conversationsWatchTimer = null;
            return;
          }
          if (document.hidden) return;
          void this.refreshCurrentConversationsSilent();
        }, 2000);
      }
    } else if (this.conversationsWatchTimer) {
      clearInterval(this.conversationsWatchTimer);
      this.conversationsWatchTimer = null;
    }
  }

  armConversationActivityWatch(durationMs = 30000) {
    if (!this.active) return;
    const nextUntil = Date.now() + Math.max(2000, Number(durationMs) || 30000);
    if (nextUntil > this.conversationsWatchUntilMs) {
      this.conversationsWatchUntilMs = nextUntil;
    }
    this.syncConversationWatchTimer();
  }

  scheduleRefreshConversations(delayMs = 0) {
    if (!this.active) return;
    if (this.conversationsRefreshTimer) {
      clearTimeout(this.conversationsRefreshTimer);
      this.conversationsRefreshTimer = null;
    }
    const wait = Math.max(0, Number(delayMs) || 0);
    this.conversationsRefreshTimer = setTimeout(() => {
      this.conversationsRefreshTimer = null;
      void this.refreshCurrentConversationsSilent();
    }, wait);
  }

  async refreshCurrentConversationsSilent() {
    if (!this.active || !this.selectedProjectId || this.loadingConversations) return;
    if (this.refreshingConversationsPromise) {
      try {
        await this.refreshingConversationsPromise;
      } catch {}
      return;
    }
    const targetProjectId = this.selectedProjectId;
    const targetIncludeArchived = this.prefs.showArchivedConversations;
    const task = (async () => {
      try {
        const activeProj = this.projects.find((p) => p.id === targetProjectId);
        const projectIds =
          activeProj && Array.isArray(activeProj.projectIds) && activeProj.projectIds.length > 0
            ? activeProj.projectIds
            : [targetProjectId];
        const res = await this.callBridge('LIST_CONVERSATIONS', {
          projectId: targetProjectId,
          projectIds,
          pageSize: 30,
          pageToken: '',
          includeArchived: targetIncludeArchived,
          onlyArchived: targetIncludeArchived,
        });
        if (
          !this.active ||
          this.selectedProjectId !== targetProjectId ||
          this.prefs.showArchivedConversations !== targetIncludeArchived
        ) {
          return;
        }
        this.lastConversationsRefreshAt = Date.now();
        const incoming = res && Array.isArray(res.conversations) ? res.conversations : [];
        const incomingNextToken = res && typeof res.nextPageToken === 'string' ? res.nextPageToken : '';
        let nextList = incoming;
        let nextToken = incomingNextToken;
        if (this.hasLoadedMorePages) {
          const incomingIds = new Set(incoming.map((c) => c.id));
          const tail = this.conversations.filter((c) => !incomingIds.has(c.id));
          nextList = incoming.concat(tail);
          nextToken = this.nextPageToken;
        }
        const maxConvTs = this.getMaxConversationTimeMs(nextList);
        if (maxConvTs > 0) {
          this.touchProjectActivity(targetProjectId, maxConvTs);
        }
        const changed =
          this.conversationsSnapshotChanged(this.conversations, nextList) ||
          (!this.hasLoadedMorePages && this.nextPageToken !== nextToken);
        if (changed) {
          this.conversations = nextList;
          this.nextPageToken = nextToken;
          this.renderConversationsColumn();
        }
      } catch {} finally {
        this.refreshingConversationsPromise = null;
        this.syncConversationWatchTimer();
      }
    })();
    this.refreshingConversationsPromise = task;
    await task;
  }

  scheduleRefreshProjects(delayMs = 0) {
    if (!this.active) return;
    if (this.projectsRefreshTimer) {
      clearTimeout(this.projectsRefreshTimer);
      this.projectsRefreshTimer = null;
    }
    const wait = Math.max(0, Number(delayMs) || 0);
    this.projectsRefreshTimer = setTimeout(() => {
      this.projectsRefreshTimer = null;
      void this.refreshProjects();
    }, wait);
  }

  setProjectsRefreshingUi(refreshing) {
    if (!this.rootEl) return;
    const btn = this.rootEl.querySelector('[data-gb-project-refresh]');
    if (!btn) return;
    btn.disabled = Boolean(refreshing);
    btn.classList.toggle('is-refreshing', Boolean(refreshing));
  }

  async refreshProjects(opts = {}) {
    if (!this.active) return;
    const manual = opts.manual === true;
    if (manual && this.projectsRefreshTimer) {
      clearTimeout(this.projectsRefreshTimer);
      this.projectsRefreshTimer = null;
    }
    if (this.refreshingProjectsPromise) {
      if (manual) this.setProjectsRefreshingUi(true);
      try {
        await this.refreshingProjectsPromise;
      } finally {
        if (manual) this.setProjectsRefreshingUi(false);
      }
      return;
    }
    if (manual) this.setProjectsRefreshingUi(true);
    const task = (async () => {
      try {
        const res = await this.callBridge('LIST_PROJECTS', { sortOrder: this.prefs.projectSortOrder });
        if (!this.active) return;
        this.lastProjectsRefreshAt = Date.now();
        if (Array.isArray(res && res.projects)) {
          const incomingProjects = res.projects;
          const selectedConvMaxTs = this.getMaxConversationTimeMs(this.conversations);
          if (selectedConvMaxTs > 0 && this.selectedProjectId && this.selectedProjectId !== 'outside-of-project') {
            for (const p of incomingProjects) {
              if (
                !p.isVirtualUnassigned &&
                (p.id === this.selectedProjectId ||
                  (Array.isArray(p.projectIds) && p.projectIds.includes(this.selectedProjectId)))
              ) {
                if (selectedConvMaxTs > (Number(p.lastConversationTimeMs) || 0)) {
                  p.lastConversationTimeMs = selectedConvMaxTs;
                }
              }
            }
          }
          const sortedIncoming = sortRealProjects(
            incomingProjects.filter((p) => !p.isVirtualUnassigned),
            this.prefs.projectSortOrder
          );
          const unassigned = incomingProjects.filter((p) => p.isVirtualUnassigned);
          const mergedProjects = sortedIncoming.concat(unassigned);
          if (this.projectsSnapshotChanged(this.projects, mergedProjects)) {
            const prevRealIds = sortRealProjects(
              this.projects.filter((p) => !p.isVirtualUnassigned),
              this.prefs.projectSortOrder
            ).map((p) => p.id);
            const nextRealIds = sortedIncoming.map((p) => p.id);
            const selectedMoved =
              Boolean(this.selectedProjectId) &&
              prevRealIds.indexOf(this.selectedProjectId) !== nextRealIds.indexOf(this.selectedProjectId);
            this.projects = mergedProjects;
            this.renderProjectsList({ scrollSelectedIntoView: selectedMoved });
          }
        }
      } catch {} finally {
        this.refreshingProjectsPromise = null;
        if (manual) this.setProjectsRefreshingUi(false);
      }
    })();
    this.refreshingProjectsPromise = task;
    await task;
  }

  async selectProject(projectId) {
    if (!projectId || projectId === this.selectedProjectId) return;
    this.selectedProjectId = projectId;
    this.conversations = [];
    this.nextPageToken = '';
    this.hasLoadedMorePages = false;
    this.resetConvScrollPending = true;
    this.conversationsWatchUntilMs = 0;
    this.loadError = '';
    this.renderProjectsList();
    await this.loadProjectConversations(projectId, { autoSelect: true });
  }

  async loadProjectConversations(projectId, opts = {}) {
    if (this.loadingConversations && opts.append) return;
    const isAppend = opts.append === true;
    if (isAppend && !this.nextPageToken) return;
    this.loadingConversations = true;
    this.loadError = '';
    this.renderConversationsColumn();
    try {
      const activeProj = this.projects.find((p) => p.id === projectId);
      const projectIds = Array.isArray(activeProj?.projectIds) && activeProj.projectIds.length > 0
        ? activeProj.projectIds
        : [projectId];
      const res = await this.callBridge('LIST_CONVERSATIONS', {
        projectId,
        projectIds,
        pageSize: 30,
        pageToken: isAppend ? this.nextPageToken : '',
        includeArchived: this.prefs.showArchivedConversations,
        onlyArchived: this.prefs.showArchivedConversations,
      });
      if (!this.active || this.selectedProjectId !== projectId) return;
      const incoming = Array.isArray(res?.conversations) ? res.conversations : [];
      if (isAppend) {
        const seen = new Set(this.conversations.map((c) => c.id));
        let appendedAny = false;
        for (const item of incoming) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            this.conversations.push(item);
            appendedAny = true;
          }
        }
        if (appendedAny) {
          this.hasLoadedMorePages = true;
        }
      } else {
        this.hasLoadedMorePages = false;
        this.conversations = incoming;
      }
      const maxConvTs = this.getMaxConversationTimeMs(this.conversations);
      if (maxConvTs > 0) {
        this.touchProjectActivity(projectId, maxConvTs);
      }
      this.nextPageToken = typeof res?.nextPageToken === 'string' ? res.nextPageToken : '';

      if (opts.autoSelect && !isAppend) {
        const targetId = res?.autoSelectedConversationId || null;
        if (targetId) {
          this.selectedConversationId = targetId;
          this.navigateToConversation(targetId, projectId);
        } else {
          this.selectedConversationId = '';
          this.navigateToProjectHome(projectId);
        }
      }
    } catch (err) {
      this.loadError = err?.message || String(err);
    } finally {
      this.loadingConversations = false;
      this.lastConversationsRefreshAt = Date.now();
      this.renderConversationsColumn();
      this.syncConversationWatchTimer();
    }
  }

  navigateToRoute(targetPathAndQuery) {
    try {
      const targetUrl = new URL(targetPathAndQuery, location.origin);
      const currentFull = location.pathname + location.search;
      const nextFull = targetUrl.pathname + targetUrl.search;
      if (currentFull === nextFull) return;
      // 优先点击原生页面内对应会话锚点，交由宿主前端路由自然处理
      const matchingLink = document.querySelector(`a[href="${targetUrl.pathname}"], a[href="${nextFull}"]`);
      if (matchingLink && typeof matchingLink.click === 'function') {
        matchingLink.click();
        return;
      }
      history.pushState(null, '', nextFull);
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    } catch {}
  }

  navigateToConversation(conversationId, projectId) {
    if (!conversationId) return;
    this.selectedConversationId = conversationId;
    const pid = encodeURIComponent(projectId || this.selectedProjectId || 'outside-of-project');
    this.navigateToRoute(`/c/${encodeURIComponent(conversationId)}?project=${pid}`);
    this.renderConversationsColumn();
  }

  navigateToProjectHome(projectId) {
    const pid = encodeURIComponent(projectId || 'outside-of-project');
    this.navigateToRoute(`/?project=${pid}`);
  }

  async handleCreateConversation() {
    if (this.creatingConversation) return;
    this.creatingConversation = true;
    this.renderConversationsColumn();
    try {
      const projectId = this.selectedProjectId || 'outside-of-project';
      const res = await this.callBridge('CREATE_CONVERSATION', { projectId });
      const created = res?.conversation;
      if (created?.id) {
        this.conversations = [created, ...this.conversations.filter((c) => c.id !== created.id)];
        const createdTs = Number(created.updateTimeMs) || Date.parse(created.updateTime || created.createTime || '') || Date.now();
        this.touchProjectActivity(projectId, createdTs);
        this.navigateToConversation(created.id, projectId);
        this.focusComposerSoon();
        this.armConversationActivityWatch(30000);
        this.scheduleRefreshConversations(1200);
        this.scheduleRefreshProjects(1500);
      }
    } catch (err) {
      this.loadError = err?.message || String(err);
    } finally {
      this.creatingConversation = false;
      this.renderConversationsColumn();
    }
  }

  focusComposerSoon() {
    let attempts = 0;
    const timer = setInterval(() => {
      attempts++;
      const el = document.querySelector(
        '[data-testid="agent-input-box"] [contenteditable="true"], [data-testid="agent-input-box"] textarea'
      );
      if (el && typeof el.focus === 'function') {
        el.focus();
        clearInterval(timer);
      } else if (attempts >= 15) {
        clearInterval(timer);
      }
    }, 100);
  }

  async toggleConversationAnnotation(conv, field) {
    try {
      const nextVal = !conv[field];
      const res = await this.callBridge('UPDATE_CONVERSATION', {
        conversationId: conv.id,
        annotations: { [field]: nextVal },
      });
      if (res?.conversation) {
        await this.loadProjectConversations(this.selectedProjectId, { autoSelect: false });
      }
    } catch {}
  }

  async savePrefsPatch(patch) {
    this.setPrefs({ ...this.prefs, ...patch });
    try {
      const res = await this.callBridge('SAVE_PREFS', patch);
      if (res?.prefs) {
        this.setPrefs(res.prefs);
      }
    } catch {}
  }

  clearNativeAnchor() {
    if (this.anchorCleanupTimer) {
      clearTimeout(this.anchorCleanupTimer);
      this.anchorCleanupTimer = null;
    }
    try { this.anchorObserver?.disconnect(); } catch {}
    this.anchorObserver = null;
    try {
      document.documentElement.removeAttribute('data-gb-anchor-active');
    } catch {}
  }

  proxyNativeClick(selector, fallbackRoute, anchorEl) {
    const btn = document.querySelector(selector);
    if (btn && typeof btn.click === 'function') {
      if (anchorEl && typeof anchorEl.getBoundingClientRect === 'function') {
        this.clearNativeAnchor();
        const r = anchorEl.getBoundingClientRect();
        const docStyle = document.documentElement.style;
        docStyle.setProperty('--gb-ws-anchor-top', `${Math.round(r.top)}px`);
        docStyle.setProperty('--gb-ws-anchor-left', `${Math.round(r.left)}px`);
        docStyle.setProperty('--gb-ws-anchor-w', `${Math.max(1, Math.round(r.width))}px`);
        docStyle.setProperty('--gb-ws-anchor-h', `${Math.max(1, Math.round(r.height))}px`);
        document.documentElement.setAttribute('data-gb-anchor-active', 'add-project');
        void btn.offsetHeight;
        btn.click();

        if (typeof MutationObserver === 'function') {
          let sawExpanded = btn.getAttribute('aria-expanded') === 'true';
          this.anchorObserver = new MutationObserver(() => {
            const expanded = btn.getAttribute('aria-expanded');
            if (expanded === 'true') sawExpanded = true;
            else if (sawExpanded && expanded === 'false') {
              setTimeout(() => this.clearNativeAnchor(), 180);
              this.scheduleRefreshProjects(500);
            }
          });
          this.anchorObserver.observe(btn, { attributes: true, attributeFilter: ['aria-expanded'] });
        }
        this.anchorCleanupTimer = setTimeout(() => this.clearNativeAnchor(), 30000);
        return;
      }
      btn.click();
      return;
    }
    if (fallbackRoute) {
      this.navigateToRoute(fallbackRoute);
    }
  }

  syncRouteFromLocation() {
    this.lastObservedHref = location.href;
    const route = this.readRouteContext();
    let projectChanged = false;
    if (route.projectId) {
      const matched = this.getProjectMatch(route.projectId);
      const targetProjectId = matched ? matched.id : route.projectId === 'outside-of-project' ? 'outside-of-project' : '';
      if (targetProjectId && targetProjectId !== this.selectedProjectId) {
        this.selectedProjectId = targetProjectId;
        this.conversations = [];
        this.nextPageToken = '';
        projectChanged = true;
        this.renderProjectsList({ scrollSelectedIntoView: true });
      }
    }
    if (projectChanged) {
      if (route.conversationId) {
        this.selectedConversationId = route.conversationId;
      }
      void this.loadProjectConversations(this.selectedProjectId, { autoSelect: !route.conversationId });
      this.scheduleRefreshProjects(600);
      return;
    }
    if (route.conversationId && route.conversationId !== this.selectedConversationId) {
      this.selectedConversationId = route.conversationId;
      const known = this.conversations.some((c) => c.id === route.conversationId);
      if (!known && this.selectedProjectId) {
        void this.loadProjectConversations(this.selectedProjectId, { autoSelect: false });
      } else {
        this.renderConversationsColumn();
        this.scheduleRefreshConversations(400);
      }
      this.armConversationActivityWatch(20000);
      this.scheduleRefreshProjects(800);
    }
  }

  scheduleConversationSyncFromDom(delayMs = 1000) {
    if (!this.active || this.domChangeDebounceTimer) return;
    this.domChangeDebounceTimer = setTimeout(() => {
      this.domChangeDebounceTimer = null;
      if (!this.active || document.hidden) return;
      if (Date.now() - this.lastConversationsRefreshAt >= 1200) {
        void this.refreshCurrentConversationsSilent();
      }
    }, Math.max(200, Number(delayMs) || 1000));
  }

  isExternalWorkspaceMutation(mutations) {
    if (!Array.isArray(mutations) || mutations.length === 0) return false;
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      const target = m && m.target;
      if (!target || typeof target.closest !== 'function') {
        const parent = target && target.parentElement;
        if (parent && typeof parent.closest === 'function') {
          if (parent.closest('[data-gb-workspace-root="true"]') || parent.closest('[data-testid="agent-input-box"]')) {
            continue;
          }
          return true;
        }
        continue;
      }
      if (target.closest('[data-gb-workspace-root="true"]') || target.closest('[data-testid="agent-input-box"]')) {
        continue;
      }
      return true;
    }
    return false;
  }

  startObservers() {
    if (typeof MutationObserver !== 'function') return;
    this.lastObservedHref = location.href;
    this.lastDomStreamingActive = Boolean(document.querySelector('[data-testid="input-cancel-button"]'));
    this.observer = new MutationObserver((mutations) => {
      if (!this.active) return;
      if (location.href !== this.lastObservedHref) {
        this.syncRouteFromLocation();
      }
      if (!this.rootEl || !this.rootEl.isConnected) {
        this.scheduleSync();
      }
      const streamingNow = Boolean(document.querySelector('[data-testid="input-cancel-button"]'));
      if (streamingNow !== this.lastDomStreamingActive) {
        this.lastDomStreamingActive = streamingNow;
        this.armConversationActivityWatch(30000);
        this.scheduleRefreshConversations(400);
        this.scheduleRefreshProjects(1200);
      } else if (this.isExternalWorkspaceMutation(mutations)) {
        const hasPendingPlaceholder = this.conversations.some((c) => this.isPlaceholderConversationTitle(c));
        if (hasPendingPlaceholder || Date.now() - this.lastConversationsRefreshAt > 4000) {
          this.scheduleConversationSyncFromDom(hasPendingPlaceholder ? 700 : 1400);
        }
      }
    });
    if (document.body) {
      this.observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
    this.themeObserver = new MutationObserver(() => this.applyThemeAttribute());
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'style'],
    });
    this.onPopStateBound = () => {
      this.syncRouteFromLocation();
    };
    window.addEventListener('popstate', this.onPopStateBound);

    this.onWindowFocusBound = () => {
      if (!this.active) return;
      if (Date.now() - this.lastProjectsRefreshAt > 2500) {
        this.scheduleRefreshProjects(250);
      }
      if (Date.now() - this.lastConversationsRefreshAt > 2500) {
        this.scheduleRefreshConversations(250);
      }
    };
    window.addEventListener('focus', this.onWindowFocusBound);

    this.onVisibilityChangeBound = () => {
      if (!this.active || document.hidden) return;
      if (Date.now() - this.lastProjectsRefreshAt > 2500) {
        this.scheduleRefreshProjects(250);
      }
      if (Date.now() - this.lastConversationsRefreshAt > 2500) {
        this.scheduleRefreshConversations(250);
      }
    };
    document.addEventListener('visibilitychange', this.onVisibilityChangeBound);

    this.onComposerKeyDownBound = (e) => {
      if (!this.active || e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      const target = e.target;
      if (target && typeof target.closest === 'function' && target.closest('[data-testid="agent-input-box"]')) {
        this.armConversationActivityWatch(30000);
        this.scheduleRefreshConversations(600);
        this.scheduleRefreshProjects(1200);
      }
    };
    document.addEventListener('keydown', this.onComposerKeyDownBound, true);

    this.onComposerClickBound = (e) => {
      if (!this.active) return;
      const target = e.target;
      if (!target || typeof target.closest !== 'function') return;
      const inputBox = target.closest('[data-testid="agent-input-box"]');
      if (inputBox && target.closest('button')) {
        this.armConversationActivityWatch(30000);
        this.scheduleRefreshConversations(600);
        this.scheduleRefreshProjects(1200);
      }
    };
    document.addEventListener('click', this.onComposerClickBound, true);
  }

  scheduleSync() {
    if (this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.sync();
    }, 80);
  }

  sync() {
    if (!this.active || !document.body) return;
    this.injectLayoutStyles();
    this.applyThemeAttribute();
    this.applyThreeColumnFlag();
    this.ensureWorkspaceRootMounted();
    try { document.querySelectorAll('[data-gb-floating-controls="true"]').forEach((el) => el.remove()); } catch {}
  }

  ensureWorkspaceRootMounted() {
    const split = document.querySelector('[data-testid="sidebar-split"]');
    if (!split) return;
    if (!this.rootEl || this.rootEl.parentElement !== split) {
      if (!this.rootEl) {
        this.rootEl = this.buildWorkspaceRoot();
      }
      split.insertBefore(this.rootEl, split.firstElementChild);
      this.renderProjectsList();
      this.renderConversationsColumn();
    }
  }

  buildWorkspaceRoot() {
    const root = document.createElement('div');
    root.setAttribute('data-gb-workspace-root', 'true');

    // 第 1 栏：项目栏
    const col1 = document.createElement('div');
    col1.className = 'gb-ws-col gb-ws-col-projects';

    const searchWrap = document.createElement('div');
    searchWrap.className = 'gb-ws-search-wrap';
    const searchInput = document.createElement('input');
    searchInput.className = 'gb-ws-search';
    searchInput.type = 'search';
    searchInput.setAttribute('data-gb-project-search', 'true');
    searchInput.placeholder = this.t('searchProjects');
    searchInput.addEventListener('input', () => {
      this.projectFilter = searchInput.value || '';
      this.renderProjectsList();
    });

    const sortRow = document.createElement('div');
    sortRow.className = 'gb-ws-sort-row';
    const sortLabel = document.createElement('span');
    sortLabel.className = 'gb-ws-sort-label';
    sortLabel.setAttribute('data-gb-project-sort-label', 'true');
    sortLabel.textContent = this.t('sortLabel');
    const sortSelect = document.createElement('select');
    sortSelect.className = 'gb-ws-sort-select';
    sortSelect.setAttribute('data-gb-project-sort', 'true');
    sortSelect.addEventListener('change', () => {
      const nextSort = normalizeSortOrder(sortSelect.value);
      void this.savePrefsPatch({ projectSortOrder: nextSort });
    });
    const projRefreshBtn = document.createElement('button');
    projRefreshBtn.type = 'button';
    projRefreshBtn.className = 'gb-ws-icon-btn gb-ws-proj-refresh-btn';
    projRefreshBtn.setAttribute('data-gb-project-refresh', 'true');
    projRefreshBtn.textContent = '↻';
    projRefreshBtn.title = this.t('refreshProjects');
    projRefreshBtn.setAttribute('aria-label', this.t('refreshProjects'));
    projRefreshBtn.addEventListener('click', () => void this.refreshProjects({ manual: true }));
    sortRow.append(sortLabel, sortSelect, projRefreshBtn);

    searchWrap.append(searchInput, sortRow);
    col1.appendChild(searchWrap);

    const projList = document.createElement('div');
    projList.className = 'gb-ws-list';
    projList.setAttribute('data-gb-project-list', 'true');
    col1.appendChild(projList);

    const projFooter = document.createElement('div');
    projFooter.className = 'gb-ws-projects-footer';
    projFooter.setAttribute('data-gb-project-footer', 'true');
    col1.appendChild(projFooter);

    // 栏间拖拽条 1
    const resizer1 = this.createColumnResizer('--gb-ws-col1-width', 160, 320);

    // 第 2 栏：会话栏
    const col2 = document.createElement('div');
    col2.className = 'gb-ws-col gb-ws-col-conversations';
    col2.setAttribute('data-gb-conv-col', 'true');

    // 栏间拖拽条 2
    const resizer2 = this.createColumnResizer('--gb-ws-col2-width', 240, 520);

    root.append(col1, resizer1, col2, resizer2);
    return root;
  }

  createColumnResizer(cssVar, minW, maxW) {
    const bar = document.createElement('div');
    bar.className = 'gb-ws-resizer';
    bar.addEventListener('mousedown', (downEvt) => {
      downEvt.preventDefault();
      bar.classList.add('is-dragging');
      const startX = downEvt.clientX;
      const targetCol = bar.previousElementSibling;
      const startW = targetCol ? targetCol.getBoundingClientRect().width : minW;
      const onMove = (moveEvt) => {
        const nextW = Math.max(minW, Math.min(maxW, Math.round(startW + (moveEvt.clientX - startX))));
        document.documentElement.style.setProperty(cssVar, `${nextW}px`);
      };
      const onUp = () => {
        bar.classList.remove('is-dragging');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
    return bar;
  }

  renderProjectsList(opts = {}) {
    if (!this.rootEl) return;
    const searchEl = this.rootEl.querySelector('[data-gb-project-search]');
    if (searchEl) searchEl.placeholder = this.t('searchProjects');

    const sortLabelEl = this.rootEl.querySelector('[data-gb-project-sort-label]');
    if (sortLabelEl) sortLabelEl.textContent = this.t('sortLabel');
    const projRefreshEl = this.rootEl.querySelector('[data-gb-project-refresh]');
    if (projRefreshEl) {
      projRefreshEl.title = this.t('refreshProjects');
      projRefreshEl.setAttribute('aria-label', this.t('refreshProjects'));
    }
    const sortSelectEl = this.rootEl.querySelector('[data-gb-project-sort]');
    if (sortSelectEl) {
      if (sortSelectEl.dataset.locale !== this.locale) {
        const opts = [
          { value: 'recent_desc', label: this.t('sortRecentDesc') },
          { value: 'recent_asc', label: this.t('sortRecentAsc') },
          { value: 'name_asc', label: this.t('sortNameAsc') },
          { value: 'name_desc', label: this.t('sortNameDesc') },
        ];
        sortSelectEl.replaceChildren();
        for (const opt of opts) {
          const optionEl = document.createElement('option');
          optionEl.value = opt.value;
          optionEl.textContent = opt.label;
          sortSelectEl.appendChild(optionEl);
        }
        sortSelectEl.dataset.locale = this.locale;
      }
      sortSelectEl.value = normalizeSortOrder(this.prefs.projectSortOrder);
    }

    const listEl = this.rootEl.querySelector('[data-gb-project-list]');
    const footerEl = this.rootEl.querySelector('[data-gb-project-footer]');
    if (!listEl || !footerEl) return;

    const prevScrollTop = listEl.scrollTop;
    listEl.replaceChildren();
    footerEl.replaceChildren();

    const keyword = this.projectFilter.trim().toLowerCase();
    const realProjects = sortRealProjects(
      this.projects.filter((p) => !p.isVirtualUnassigned),
      this.prefs.projectSortOrder
    );
    const unassigned = this.projects.find((p) => p.isVirtualUnassigned) || {
      id: 'outside-of-project',
      name: this.t('unassignedProject'),
      isVirtualUnassigned: true,
    };

    let selectedBtn = null;
    for (const proj of realProjects) {
      if (keyword && !proj.name.toLowerCase().includes(keyword) && !proj.primaryFolder.toLowerCase().includes(keyword)) {
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = this.selectedProjectId === proj.id;
      btn.className = `gb-ws-project-item${isSelected ? ' is-selected' : ''}`;
      btn.title = proj.primaryFolder || proj.name;
      const icon = document.createElement('span');
      icon.className = 'gb-ws-project-icon';
      icon.textContent = '📁';
      const label = document.createElement('span');
      label.className = 'gb-ws-project-name';
      label.textContent = proj.name;
      btn.append(icon, label);
      btn.addEventListener('click', () => void this.selectProject(proj.id));
      listEl.appendChild(btn);
      if (isSelected) selectedBtn = btn;
    }
    if (opts.scrollSelectedIntoView && selectedBtn && typeof selectedBtn.scrollIntoView === 'function') {
      selectedBtn.scrollIntoView({ block: 'nearest' });
    } else {
      listEl.scrollTop = prevScrollTop;
    }

    // 底部：新建项目 + 固定「无项目」 + 全局导航收拢菜单
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'gb-ws-project-item';
    const addIcon = document.createElement('span');
    addIcon.className = 'gb-ws-project-icon';
    addIcon.textContent = '➕';
    const addLabel = document.createElement('span');
    addLabel.className = 'gb-ws-project-name';
    addLabel.textContent = this.t('newProject');
    addBtn.append(addIcon, addLabel);
    addBtn.setAttribute('data-gb-add-project-btn', 'true');
    addBtn.addEventListener('click', () => {
      this.proxyNativeClick('[data-testid="sidebar-add-project-button"]', '', addBtn);
      setTimeout(() => void this.refreshProjects(), 2000);
    });
    footerEl.appendChild(addBtn);

    const noProjBtn = document.createElement('button');
    noProjBtn.type = 'button';
    noProjBtn.className = `gb-ws-project-item${this.selectedProjectId === unassigned.id ? ' is-selected' : ''}`;
    const npIcon = document.createElement('span');
    npIcon.className = 'gb-ws-project-icon';
    npIcon.textContent = '⊘';
    const npLabel = document.createElement('span');
    npLabel.className = 'gb-ws-project-name';
    npLabel.textContent = this.t('unassignedProject');
    noProjBtn.append(npIcon, npLabel);
    if (this.selectedProjectId === unassigned.id) {
      const check = document.createElement('span');
      check.textContent = '✓';
      noProjBtn.appendChild(check);
    }
    noProjBtn.addEventListener('click', () => void this.selectProject(unassigned.id));
    footerEl.appendChild(noProjBtn);

    const navStrip = document.createElement('div');
    navStrip.className = 'gb-ws-nav-strip';

    const navItems = [
      { label: this.t('automations'), sel: '[data-testid="automations-button"]', route: '' },
      { label: this.t('plugins'), sel: '[data-testid="plugins-button"]', route: '/customizations' },
      { label: this.t('settings'), sel: '[data-testid="settings-button"]', route: '/settings' },
    ];
    for (const item of navItems) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'gb-ws-icon-btn';
      b.textContent = item.label;
      b.addEventListener('click', () => this.proxyNativeClick(item.sel, item.route));
      navStrip.appendChild(b);
    }

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'gb-ws-icon-btn';
    collapseBtn.textContent = this.t('nativeLayout');
    collapseBtn.addEventListener('click', () => void this.savePrefsPatch({ threeColumnEnabled: false }));
    navStrip.appendChild(collapseBtn);

    footerEl.appendChild(navStrip);
  }

  renderConversationsColumn() {
    if (!this.rootEl) return;
    const col2 = this.rootEl.querySelector('[data-gb-conv-col]');
    if (!col2) return;

    const prevListEl = col2.querySelector('.gb-ws-list');
    const prevScrollTop = prevListEl ? prevListEl.scrollTop : 0;

    try { this.sentinelObserver?.disconnect(); } catch {}
    col2.replaceChildren();

    const toolbar = document.createElement('div');
    toolbar.className = 'gb-ws-conv-toolbar';

    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'gb-ws-primary-btn';
    newBtn.disabled = this.creatingConversation;
    newBtn.textContent = this.creatingConversation ? this.t('creating') : `+ ${this.t('newConversation')}`;
    newBtn.addEventListener('click', () => void this.handleCreateConversation());

    const rightBtns = document.createElement('div');
    rightBtns.style.display = 'flex';
    rightBtns.style.gap = '4px';

    const archBtn = document.createElement('button');
    archBtn.type = 'button';
    archBtn.className = `gb-ws-icon-btn${this.prefs.showArchivedConversations ? ' is-active' : ''}`;
    archBtn.setAttribute('data-gb-archived-toggle', 'true');
    archBtn.textContent = this.t('showArchived');
    archBtn.addEventListener('click', async () => {
      this.resetConvScrollPending = true;
      await this.savePrefsPatch({ showArchivedConversations: !this.prefs.showArchivedConversations });
      await this.loadProjectConversations(this.selectedProjectId, { autoSelect: false });
    });

    const refBtn = document.createElement('button');
    refBtn.type = 'button';
    refBtn.className = 'gb-ws-icon-btn';
    refBtn.textContent = '↻';
    refBtn.title = this.t('refresh');
    refBtn.addEventListener('click', () => {
      void this.loadProjectConversations(this.selectedProjectId, { autoSelect: false });
      this.scheduleRefreshProjects(0);
    });

    rightBtns.append(archBtn, refBtn);
    toolbar.append(newBtn, rightBtns);
    col2.appendChild(toolbar);

    const listEl = document.createElement('div');
    listEl.className = 'gb-ws-list';

    if (this.loadError && this.conversations.length === 0) {
      const errBox = document.createElement('div');
      errBox.className = 'gb-ws-empty';
      errBox.textContent = this.t('serverOffline');
      listEl.appendChild(errBox);
    } else if (!this.loadingConversations && this.conversations.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'gb-ws-empty';
      empty.textContent = this.prefs.showArchivedConversations
        ? this.t('emptyArchivedConversations')
        : this.t('emptyConversations');
      listEl.appendChild(empty);
    } else {
      for (const conv of this.conversations) {
        const card = document.createElement('div');
        card.className = `gb-ws-conv-item${this.selectedConversationId === conv.id ? ' is-selected' : ''}`;
        card.setAttribute('role', 'button');
        card.tabIndex = 0;
        card.title = conv.title;

        if (conv.isRunning) {
          const dot = document.createElement('span');
          dot.className = 'gb-ws-dot-running';
          dot.title = this.t('runningBadge');
          card.appendChild(dot);
        } else if (conv.pinned) {
          const pin = document.createElement('span');
          pin.className = 'gb-ws-conv-pin';
          pin.textContent = '📌';
          pin.title = this.t('pinnedBadge');
          card.appendChild(pin);
        }

        const title = document.createElement('span');
        title.className = 'gb-ws-conv-title';
        title.textContent = conv.title;
        card.appendChild(title);

        const right = document.createElement('div');
        right.className = 'gb-ws-conv-right';

        const time = document.createElement('span');
        time.className = 'gb-ws-conv-time';
        time.textContent = formatRelativeTime(conv.updateTime, (k) => this.t(k));
        right.appendChild(time);

        const actions = document.createElement('div');
        actions.className = 'gb-ws-conv-actions';
        const pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = 'gb-ws-mini-act';
        pinBtn.textContent = conv.pinned ? '📌' : '📍';
        pinBtn.title = conv.pinned ? this.t('unpinAction') : this.t('pinAction');
        pinBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.toggleConversationAnnotation(conv, 'pinned');
        });
        const archAct = document.createElement('button');
        archAct.type = 'button';
        archAct.className = 'gb-ws-mini-act';
        archAct.textContent = conv.archived ? '↩' : '🗄';
        archAct.title = conv.archived ? this.t('unarchiveAction') : this.t('archiveAction');
        archAct.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.toggleConversationAnnotation(conv, 'archived');
        });
        actions.append(pinBtn, archAct);
        right.appendChild(actions);

        card.appendChild(right);
        card.addEventListener('click', () => this.navigateToConversation(conv.id, this.selectedProjectId));
        card.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            this.navigateToConversation(conv.id, this.selectedProjectId);
          }
        });
        listEl.appendChild(card);
      }

      if (this.nextPageToken) {
        const sentinel = document.createElement('div');
        sentinel.className = 'gb-ws-sentinel';
        if (this.loadingConversations) {
          sentinel.textContent = this.t('loading');
        } else {
          const moreBtn = document.createElement('button');
          moreBtn.type = 'button';
          moreBtn.className = 'gb-ws-icon-btn';
          moreBtn.textContent = this.t('loadMore');
          moreBtn.addEventListener('click', () =>
            void this.loadProjectConversations(this.selectedProjectId, { append: true })
          );
          sentinel.appendChild(moreBtn);
        }
        listEl.appendChild(sentinel);
        if (typeof IntersectionObserver === 'function') {
          this.sentinelObserver = new IntersectionObserver(
            (entries) => {
              if (entries.some((e) => e.isIntersecting) && !this.loadingConversations && this.nextPageToken) {
                void this.loadProjectConversations(this.selectedProjectId, { append: true });
              }
            },
            { root: listEl, threshold: 0.1 }
          );
          this.sentinelObserver.observe(sentinel);
        }
      } else if (this.conversations.length > 0) {
        const doneEl = document.createElement('div');
        doneEl.className = 'gb-ws-sentinel';
        doneEl.textContent = this.loadingConversations ? this.t('loading') : this.t('allLoaded');
        listEl.appendChild(doneEl);
      }
    }

    col2.appendChild(listEl);
    if (prevScrollTop > 0 && !this.resetConvScrollPending) {
      listEl.scrollTop = prevScrollTop;
    }
    this.resetConvScrollPending = false;
  }
}

(function bootstrapWorkspaceInstance() {
  const boot = globalThis.__GRAVITYBOX_WORKSPACE_BOOT__ || {};
  const prev = globalThis.__GRAVITYBOX_WORKSPACE_V1__;
  if (prev && prev.active && prev.runtimeId === boot.runtimeId) {
    if (boot.prefs) prev.setPrefs?.(boot.prefs);
    if (boot.locale) prev.setLocale?.(boot.locale);
    prev.sync?.();
    return;
  }
  if (prev && typeof prev.dispose === 'function') {
    prev.dispose();
  }
  const manager = new AntigravityWorkspaceManager(boot);
  globalThis.__GRAVITYBOX_WORKSPACE_V1__ = manager;
  manager.start();
})();
