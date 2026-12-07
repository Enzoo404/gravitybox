export type WorkspaceProjectSortOrder = 'recent_desc' | 'recent_asc' | 'name_asc' | 'name_desc';

export interface WorkspaceLayoutPreferences {
  threeColumnEnabled: boolean;
  showArchivedConversations: boolean;
  projectSortOrder: WorkspaceProjectSortOrder;
  proseFontFamily: string;
  codeFontFamily: string;
  fontSizePx: number;
}

export const DEFAULT_WORKSPACE_PREFS: Readonly<WorkspaceLayoutPreferences> = Object.freeze({
  threeColumnEnabled: true,
  showArchivedConversations: false,
  projectSortOrder: 'recent_desc',
  proseFontFamily: '',
  codeFontFamily: '',
  fontSizePx: 14,
});

export function normalizeProjectSortOrder(
  raw: unknown,
  fallback: WorkspaceProjectSortOrder = DEFAULT_WORKSPACE_PREFS.projectSortOrder
): WorkspaceProjectSortOrder {
  if (raw === 'recent_desc' || raw === 'recent_asc' || raw === 'name_asc' || raw === 'name_desc') {
    return raw;
  }
  return fallback;
}

export const MIN_CONVERSATION_FONT_SIZE_PX = 12;
export const MAX_CONVERSATION_FONT_SIZE_PX = 24;

const UNSAFE_CSS_VALUE_RE = /[;{}\r\n<>/*]|expression\s*\(|url\s*\(|javascript:|@import/i;
const ALLOWED_FONT_FAMILY_CHARS_RE = /^[\p{L}\p{N}\s,'"_.-]+$/u;

/**
 * 清洗用户输入的字体族字符串，防止 CSS 注入或破坏宿主样式表。
 * 非法或含危险关键字的输入将安全回退为空串（跟随原生默认字体）。
 */
export function sanitizeCssFontFamily(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160) return '';
  if (UNSAFE_CSS_VALUE_RE.test(trimmed)) return '';
  if (!ALLOWED_FONT_FAMILY_CHARS_RE.test(trimmed)) return '';
  return trimmed;
}

export function clampConversationFontSizePx(raw: unknown, fallback = DEFAULT_WORKSPACE_PREFS.fontSizePx): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  return Math.max(MIN_CONVERSATION_FONT_SIZE_PX, Math.min(MAX_CONVERSATION_FONT_SIZE_PX, rounded));
}

export function normalizeWorkspacePrefs(
  raw: unknown,
  fallback: WorkspaceLayoutPreferences = DEFAULT_WORKSPACE_PREFS
): WorkspaceLayoutPreferences {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    threeColumnEnabled:
      typeof obj.threeColumnEnabled === 'boolean' ? obj.threeColumnEnabled : fallback.threeColumnEnabled,
    showArchivedConversations:
      typeof obj.showArchivedConversations === 'boolean'
        ? obj.showArchivedConversations
        : fallback.showArchivedConversations,
    projectSortOrder:
      obj.projectSortOrder !== undefined
        ? normalizeProjectSortOrder(obj.projectSortOrder, fallback.projectSortOrder)
        : fallback.projectSortOrder,
    proseFontFamily:
      obj.proseFontFamily !== undefined ? sanitizeCssFontFamily(obj.proseFontFamily) : fallback.proseFontFamily,
    codeFontFamily:
      obj.codeFontFamily !== undefined ? sanitizeCssFontFamily(obj.codeFontFamily) : fallback.codeFontFamily,
    fontSizePx:
      obj.fontSizePx !== undefined
        ? clampConversationFontSizePx(obj.fontSizePx, fallback.fontSizePx)
        : fallback.fontSizePx,
  };
}

export function extractWorkspacePrefsPatch(raw: unknown): Partial<WorkspaceLayoutPreferences> {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const patch: Partial<WorkspaceLayoutPreferences> = {};
  if (typeof obj.threeColumnEnabled === 'boolean') {
    patch.threeColumnEnabled = obj.threeColumnEnabled;
  }
  if (typeof obj.showArchivedConversations === 'boolean') {
    patch.showArchivedConversations = obj.showArchivedConversations;
  }
  if (obj.projectSortOrder !== undefined) {
    patch.projectSortOrder = normalizeProjectSortOrder(obj.projectSortOrder);
  }
  if (obj.proseFontFamily !== undefined) {
    patch.proseFontFamily = sanitizeCssFontFamily(obj.proseFontFamily);
  }
  if (obj.codeFontFamily !== undefined) {
    patch.codeFontFamily = sanitizeCssFontFamily(obj.codeFontFamily);
  }
  if (obj.fontSizePx !== undefined) {
    patch.fontSizePx = clampConversationFontSizePx(obj.fontSizePx);
  }
  return patch;
}
