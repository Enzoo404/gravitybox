/**
 * Antigravity 官方前端防误译保护与 UI 选择器防腐清单 (Localization Protection & Selector Manifest)。
 *
 * 集中收口全部与上游 Antigravity DOM 结构耦合的保护选择器、放行容器、实体边界与品牌白名单，
 * 与 runtime/engine.js 扫描调度层严格单向隔离；上游版本改版或未来退出汉化时只需维护/下线本模块。
 */

export const SETTINGS_SCREEN_RE=/^(General|App|AppSettings|Application|Appearance|Account|Accounts|Plan|Notifications|NotificationSettings|Notification Settings|Models|ModelsAndUsage|Models & Usage|Usage|KeyboardShortcuts|Shortcuts|Customizations|Plugins|Editor|Tab|Browser|Developer|Project 4K|Jetski Chat|Provide Feedback|Give Feedback|Project General|Project Folders|Project Agent|Projects|Permissions|Workspaces|Workspace Settings|Workspace General|Workspace Folders|Workspace Agent|Computer Use|Voice|Dictation|Apps|Remote Control|Credentials|Environment|Environments|Devices|Import|Running|Agents|AgentAccess|Agent Access)$/i;
export const BASE_SETTINGS_NAV_KEYS=['General','通用','常规','App','应用','Application','App Settings','应用设置','Appearance','外观','Notifications','通知','Notification Settings','通知设置','Models','Models & Usage','Usage','模型','模型与使用量','模型与用量','用量','使用量','用量统计','驱动模型','Keyboard Shortcuts','Keyboard shortcuts','Shortcuts','快捷键','键盘快捷键','键盘快捷方式','Account','Accounts','账户','账号','Plan','计划','规划','Permissions','权限','Customizations','自定义','自定义项','Plugins','插件','Editor','Editor Settings','编辑器','编辑器设置','Tab','Tab 键补全','标签页','Browser','浏览器','Developer','开发者','Provide Feedback','Give Feedback','提供反馈','Projects','项目','Project General','项目常规','Project Folders','项目文件夹','Project Agent','项目智能体','Workspaces','工作区','Workspace Settings','工作区设置','Workspace General','工作区常规','Workspace Folders','工作区文件夹','Workspace Agent','工作区智能体','Computer Use','Voice','语音','Dictation','听写','Apps','Remote Control','Credentials','凭据','Environment','Environments','环境','运行环境','Devices','设备','Import','导入','Running','运行中','Agents','智能体','Agent Access','智能体访问权限'];
export const SETTINGS_NAV_SET=new Set(BASE_SETTINGS_NAV_KEYS.map(s=>s.toLowerCase()));

export const UI_WITHOUT_REGION = '[data-gravitybox-ui],button,a[href],h1,h2,h3,h4,[role="navigation"],[role="button"],[role="menuitem"],[role="tab"],[role="option"],[role="tooltip"],[role="dialog"],[role="status"],[role="alert"],[role="banner"],label,th,td,summary,figcaption,.monaco-menu-item,[data-sonner-toast],[data-testid="toast-notification"],[data-testid="ssh-connect-progress"],[data-testid="ssh-connect-error"],[data-testid="ssh-config-file"],[data-testid="ssh-machine-switcher-status"],[role="listitem"],[data-testid*="settings"],[data-testid*="preferences"],[data-testid*="empty"],[data-testid*="notice"],[data-testid*="banner"],[data-testid*="card"],[data-testid*="header"],[data-testid*="sidecar"],[data-testid*="trigger"],[data-testid="agent-input-box"],[contenteditable="true"][role="combobox"]+p,[data-testid="cascade-system-message-toolbar"],[data-testid="turn-cards-container"],[data-testid="side-question-followup-thinking"],[data-testid="file-tree-filter-input"],[data-testid="csv-filter-input"],[data-testid="new-tab-search-input"],[data-testid="aux-pane-terminals-section"],[data-testid="subagent-group-title"],[data-select-popup],[role="menu"],[role="listbox"]';
export const UI = UI_WITHOUT_REGION + ',[role="region"]';
export const UI_SELECTOR_WITHOUT_REGION = 'button, [role="button"], [role="tab"], [role="menuitem"], [role="tooltip"], [role="option"], label, option, th, td, summary, figcaption, .monaco-menu-item, [data-sonner-toast], [role="listitem"], h1, h2, h3, h4, [data-select-popup], [role="menu"], [role="listbox"]';
export const UI_SELECTOR = UI_SELECTOR_WITHOUT_REGION + ', [role="region"]';
export const CONTENT_HOST_REGION = '[data-side-panel-body],[data-testid="lsp-peek-references-panel"]';
export const CONTENT_HOST_EMPTY_TEXTS = new Set([
  'Empty directory',
  'No files or folders found',
  'No file changes',
  'No background tasks',
  'No artifacts generated',
  'No subagents',
  'Loading Notebook View...',
  'Loading subagent...',
  'Subagent ended',
  'Ask a side question without interrupting the main conversation',
  'No results',
  'No results found',
]);
export const OVERVIEW_SECTION_LABELS = new Set([
  'Overview',
  'Background Tasks',
  'Modified Files',
  'Uploads',
  'Goals',
  'Documents',
  'Links',
  'Artifacts',
  'Subagents',
  'Side Questions',
  'Terminals',
]);
/* PROTECTED keeps user content, code and editors in English. `[data-testid="conversation-row-sidebar"]`
   is the container the app really uses for the conversation list: its title <span> is NOT inside
   `a[href^="/c/"]`, so relying on the anchor alone left conversation titles translatable. */
export const PROTECTED_CORE = 'script,style,code,pre,input,textarea,svg,canvas,.file-tree,[data-message-id],[contenteditable]:not([contenteditable="false"]),[data-gravitybox-protect],[data-message-author-role],[data-testid*="message"]:not([data-testid="cascade-system-message-toolbar"]),[data-testid*="conversation-title"],[data-testid="conversation-row-sidebar"],[data-testid*="conversation-row"],[data-testid*="artifact"]:not([data-testid^="shortcut-row-"]),[data-testid="planner-response-text"],[data-testid="user-input-step"],[data-testid="breadcrumb-segment"],[data-testid="project-header"],[data-testid="project-selector-trigger"],a[href^="/c/"],a[href*="/c/"],.monaco-editor,.xterm,.markdown,.markdown-frontmatter,.markdown-alert-title,.notebook-markdown-cell,.prose,[role="log"],.chat-message,.message-content,.conversation-title,.terminal,.output-view,.debug-console,.code-view,.artifact-container,.model-item,.gravitybox-project-name,[data-testid*="attachment"],[data-testid*="file-chip"],[data-testid*="context-chip"],[data-testid="side-question-followup-user"],[data-testid="voice-transcript-summary"],[data-testid="coordinator-card-latest-line"],[data-testid="coordinator-worker-card"] .truncate,.code-block,.code-line,.line-content,[data-line-tokens],.notebook-code-cell,.notebook-code-input,.notebook-output-text,[data-testid="csv-scroll-viewport"],[data-testid="lsp-reference-item"],[role="tree"],[role="treeitem"],[data-uri]:not([data-testid="comment-pill"]),[data-testid="file-title-name"],[data-file-uri][data-line-number]:not([data-testid="comment-box-row"]):not([data-testid="comment-thread-row"]),[data-testid="branch-pill-label"],[data-testid="branch-option"],[data-testid="branch-repo-label"],[data-testid^="terminal-cwd-"],[data-testid="bottom-terminal-panel-title"],[data-testid="bottom-terminal-panel-active-shell"],[data-testid="live-turn-speaker"],[data-testid="webview-download-filename"],[data-testid="entity-pill"],[data-testid="user-message-document-chip"],[data-testid="pill-comment-anchor-text"],[data-testid="side-question-tab-header-name"],[data-testid="subagent-tab-header-title"],[data-testid="project-selector-item"],[data-testid^="github-repo-option-"],[data-testid^="gcp-project-combobox-option-"],[data-testid="ssh-host-project-item"],[data-testid^="wsl-connect-"],[data-testid^="new-tab-result-"],[data-testid^="fastpick-item-"][data-item-id*="://"],[data-testid^="fastpick-item-"][data-item-id^="/"],[data-testid="changed-file-row"],[data-testid="background-task-row"],[data-testid="overview-decorator-row"],[data-testid="browser-subagent-row"],[data-testid^="sidebar-agent-row-"],[data-testid="aux-pane-floating-composer-trigger"],[data-testid="feed-card-latest-reply"],[data-testid="feed-card-now-doing"],[data-testid="feed-card-blocker"],[data-testid="feed-details-plan-content"],[data-testid="agent-remote-session-search-result"],[data-testid="session-ref-snippet"],[data-testid="session-ref-title"],[data-testid="session-speaker-label"],[data-testid="chat-mention-chip"],[data-testid="credential-host-chips"],[data-testid="workspace-trust-folder"],[data-testid="session-live-thinking-body"],[data-testid="live-browser-tab-address"],[data-testid="automation-command-text"],[data-testid="dynamic-oauth-callback-uri"],[data-testid="inline-artifact-comment-quote"],[data-testid="inline-artifact-comment-body"],[data-testid="running-subagent-title"],[data-testid="mcp-app-context-group-pill"]';
export const PROTECTED = PROTECTED_CORE + ',[data-testid*="model"]:not([data-testid^="shortcut-row-"])';
export const SETTINGS_MODEL_PROTECTED = '[data-testid*="model-selector"],[data-testid*="model-picker"],[data-testid*="model-option"],[data-testid*="model-item"],[data-testid*="model-name"],[data-testid*="custom-model"]';
export const SETTINGS_MODEL_WIDGET = '[role="combobox"],[aria-haspopup],[role="menu"],[role="listbox"],[role="option"],.agy-select-trigger';
/* J01 positive user-content contract. A container marked `data-gravitybox-user-content` or an element
   marked `data-gravitybox-user-name` is user-authored text: never translated, never collected. On top
   of the explicit contract (usable by adapters and tests) entity surfaces are recognised
   structurally so user names stay English even on unmarked builds: links to a plugin/skill/
   session/automation detail page carry the entity name, and a heading / name field / list row /
   option row that belongs to an entity card is a name, not interface copy. Genuine controls
   (buttons, tabs, command menus) remain translatable: a `[role="menuitem"]` only counts as a name
   inside an entity container or a row with per-item actions. */
export const USER_CONTENT = '[data-gravitybox-user-content],[data-gravitybox-user-name]';
export const ENTITY_HREF = /^\/(?:c(?:\/|\/(?:[0-9a-f-]{36}|_new)(?:\/.*)?)?|customizations\/(?:plugins|skills|automations|sidecars)\/[\w.-]+|(?:customizations\/)?marketplaces\/[\w.-]+\/(?:plugins|skills|bundles)\/[\w.-]+|automations\/[\w.-]+|projects\/[\w.-]+|sidecars\/(?:triggers\/)?[\w.-]+)$/i;
export const ENTITY_CONTAINER = '[data-gravitybox-user-content],[data-testid="automation-card"],[data-testid="automation-row"],[data-testid="automation-item"],[data-testid="automation-list-item"],[data-testid*="workspace"],[data-testid*="project"],[data-testid*="skill"],[data-testid*="plugin"],[data-testid*="marketplace"],[data-testid*="session"]';
export const ENTITY_ROW = '[data-testid*="card"],[data-testid*="row"],li,[role="listitem"],[role="option"],[role="menuitem"],tr';
export const ROW_ACTIONS = '[data-testid*="actions"],[data-testid*="menu-trigger"],[aria-label*="More actions" i],[aria-label*="更多操作"],[aria-label="More options" i]';
export const USER_NAME_ROW = 'h1,h2,h3,h4,[data-testid*="name"],[data-testid*="title"]';
export const USER_NAME_LEAF = '[role="listitem"],[role="option"]';

export const USER_NAMED_CONTROL_EXEMPT =
  '[data-testid*="-toggle"],[data-testid*="-trigger"],[data-testid$="-button"],[data-testid$="-select"],[data-testid="ssh-config-file"],[data-testid="ssh-connect-progress"],[data-testid="ssh-connect-error"]';

/* J03: third-party/product names are not interface copy. Entity links/cards are protected
   structurally (J01); this allowlist covers brand-only labels rendered as plain text/buttons so a
   dictionary hit can never turn "Gemini"/"GitHub" into Chinese. */
export const BRAND_NAMES = new Set(['antigravity', 'gravitybox', 'gemini', 'claude', 'gpt', 'chatgpt', 'google', 'google chat', 'github', 'github copilot', 'copilot', 'chrome', 'chromium', 'firefox', 'safari', 'webkit', 'node.js', 'nodejs', 'npm', 'pnpm', 'yarn', 'deno', 'bun', 'electron', 'typescript', 'javascript', 'python', 'rust', 'golang', 'java', 'kotlin', 'swift', 'xcode', 'vscode', 'vs code', 'visual studio code', 'intellij idea', 'pycharm', 'webstorm', 'jetbrains', 'docker', 'kubernetes', 'postgresql', 'postgres', 'mysql', 'sqlite', 'redis', 'mongodb', 'react', 'vue', 'svelte', 'angular', 'next.js', 'vite', 'webpack', 'esbuild', 'tailwind', 'tailwind css', 'openai', 'anthropic', 'deepseek', 'mistral', 'llama', 'perplexity', 'notion', 'slack', 'linear', 'jira', 'figma', 'gitlab', 'bitbucket', 'vercel', 'cloudflare', 'firebase', 'supabase', 'prisma', 'playwright', 'puppeteer', 'xterm', 'monaco', 'markdown', 'latex', 'mermaid', 'git', 'mcp', 'oauth', 'jetski', 'sidecar', 'flutter', 'dart', 'agy', 'inter', 'google sans', 'google sans code', 'google sans text', 'jetbrains mono', 'fira code', 'fira mono', 'cascadia code', 'cascadia mono', 'sf mono', 'roboto mono', 'source code pro', 'consolas', 'menlo', 'courier new', 'ubuntu mono', 'inconsolata', 'hack', 'catppuccin', 'catppuccin frappe', 'catppuccin latte', 'catppuccin macchiato', 'catppuccin mocha', 'gruvbox', 'gruvbox material', 'gruvbox dark', 'gruvbox light', 'solarized', 'solarized light', 'solarized dark', 'one light', 'one dark', 'one dark pro', 'dracula', 'nord', 'monokai', 'monokai pro', 'monokai dimmed', 'tokyo night', 'ayu', 'ayu dark', 'ayu light', 'ayu mirage', 'quiet light', 'aoede', 'arlo', 'charon', 'cleo', 'fenrir', 'finn', 'fola', 'gero', 'kore', 'leda', 'lora', 'neno', 'olin', 'orus', 'puck', 'tari', 'zephyr', 'project 4k', 'workspace_1', 'workspace_2', 'workspace_3']);

export const TRANSLATABLE_ATTRS = ['title', 'aria-label', 'data-tooltip', 'placeholder'];

export const TERMINAL_ENTITY_ROW = '[data-testid^="terminal-item-"],[data-testid^="bottom-terminal-panel-row-"],[data-testid^="aux-terminal-row-"],[data-testid^="overview-terminal-"]';
export const TERMINAL_ROW_ACTION = '[data-testid^="bottom-terminal-panel-split-"],[data-testid^="bottom-terminal-panel-kill-"],[data-testid^="aux-terminal-kill-"],[data-testid^="split-terminal-"],[data-testid^="delete-terminal-"]';
export const BLOCKED_ROW_ACTION_PAIRS = [
  [TERMINAL_ENTITY_ROW, TERMINAL_ROW_ACTION],
  ['[data-testid="attached-context-pill"]', '[data-testid="attached-context-pill-remove"]'],
  ['[data-testid="changed-files-card-file"]', 'button'],
  ['[data-testid="side-question-row"]', '[data-testid="side-question-row-delete"]'],
  ['[data-testid="mcp-app-context-group-item"]', 'button'],
];

export const PROTECTIVE_CLASSES = new Set(['chat-message', 'message-content', 'conversation-title', 'terminal', 'output-view', 'debug-console', 'code-view', 'artifact-container', 'model-item', 'markdown', 'markdown-frontmatter', 'markdown-alert-title', 'notebook-markdown-cell', 'prose', 'file-tree', 'monaco-editor', 'xterm', 'gravitybox-project-name', 'code-block', 'code-line', 'line-content', 'notebook-code-cell', 'notebook-code-input', 'notebook-output-text']);
export const PROTECTION_ATTRS = ['class', 'role', 'contenteditable', 'data-testid', 'data-project-selection', 'data-gravitybox-protect', 'data-gravitybox-user-content', 'data-gravitybox-user-name', 'data-message-id', 'data-message-author-role', 'data-line-tokens', 'href', 'data-tab-id', 'data-uri', 'data-file-uri', 'data-line-number', 'data-item-id'];
export const PROTECTION_ATTR_SET = new Set(PROTECTION_ATTRS);
export const OBSERVER_ATTR_FILTER = [...TRANSLATABLE_ATTRS, ...PROTECTION_ATTRS];

export const MODEL_GROUP_LABEL = /^Models within this group:\s*((?:(?:Gemini|Claude|GPT)[\w .,+()/-]{0,399})?)$/i;
export const MODEL_LIMIT_LABEL = /^(?:\d+[smhd]\s+limit|Gemini(?:\s+\d+(?:\.\d+)?)?(?:\s+[A-Za-z][\w-]{0,48}){1,3}\s+(?:Weekly|Daily|Five Hour)\s+Limit)$/i;
export const MODEL_PERCENT_LEFT = /^(?:\d+%\s+)?left$/i;
export const PROJECT_SELECTOR_PLACEHOLDER_LABELS = new Set(['No Project', 'Select Project', 'Select Workspace']);

export const INLINE_TAGS = new Set(['CODE', 'STRONG', 'EM', 'A', 'KBD', 'B', 'I', 'SPAN', 'MARK', 'SMALL', 'SVG']);
