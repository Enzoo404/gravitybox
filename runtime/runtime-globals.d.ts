/**
 * runtime/ 注入脚本的 TypeScript checkJs 全局类型声明（仅用于 tsconfig.runtime.json 静态检查，不进入 IIFE 产物）。
 */

declare module '../dist/metric-format.js' {
  export function compactBarNumber(value: number): string;
  export function compactUsd(value: number): string;
  export function durationText(seconds: number, locale?: string): string;
  export function formatTurnDurationCompact(seconds: number, locale?: string): string;
}

declare module '../dist/regex-safety.js' {
  export function isRepeatableBraceQuantifier(tail: string): boolean;
  export function hasNestedQuantifiedGroup(pattern: string): boolean;
}

declare global {
  // CDP Isolated World 注入上下文与跨模块桥接句柄
  var __GRAVITYBOX_BOOT__: any;
  var __GRAVITYBOX_HUD_BOOT__: any;
  var __GRAVITYBOX_ENGINE_V1__: any;
  var __GRAVITYBOX_HUD_V1__: any;
  var __GRAVITYBOX_ATTACH_HUD__: any;
  var __GRAVITYBOX_ATTACH_DEEP_SCAN__: any;
  var __GRAVITYBOX_PENDING_BOOT__: any;
  var __GRAVITYBOX_OBS_FOCUS_DISPOSE__: any;
  var __GRAVITYBOX_HUD_REVISION__: any;
  var __GRAVITYBOX_HUD_STYLES_CSS__: any;
  var __GRAVITYBOX_HUD_INSTANCE__: any;
  var __GRAVITYBOX_HUD_POPOVER__: any;
  var __gravityboxHudBridge: ((payload: string) => void) | undefined;
  var __gravityboxUpdateHudMetrics: ((metrics: any) => boolean) | undefined;
  var __gravityboxWindowFocus: ((ts: string) => void) | undefined;
  var __gravityboxLanguageChanged: ((mode: string) => void) | undefined;
  var __gravityboxDeepScan: any;

  // ENGINE_MODULE_FILES 拼装到经典 IIFE 作用域内供 runtime/engine.js（无 import）直接调用的符号
  var SETTINGS_SCREEN_RE: RegExp;
  var BASE_SETTINGS_NAV_KEYS: string[];
  var SETTINGS_NAV_SET: Set<string>;
  var UI_WITHOUT_REGION: string;
  var UI: string;
  var UI_SELECTOR_WITHOUT_REGION: string;
  var UI_SELECTOR: string;
  var CONTENT_HOST_REGION: string;
  var CONTENT_HOST_EMPTY_TEXTS: Set<string>;
  var OVERVIEW_SECTION_LABELS: Set<string>;
  var PROTECTED_CORE: string;
  var PROTECTED: string;
  var SETTINGS_MODEL_PROTECTED: string;
  var SETTINGS_MODEL_WIDGET: string;
  var USER_CONTENT: string;
  var ENTITY_HREF: RegExp;
  var ENTITY_CONTAINER: string;
  var ENTITY_ROW: string;
  var ROW_ACTIONS: string;
  var USER_NAME_ROW: string;
  var USER_NAME_LEAF: string;
  var USER_NAMED_CONTROL_EXEMPT: string;
  var BRAND_NAMES: Set<string>;
  var TRANSLATABLE_ATTRS: string[];
  var TERMINAL_ENTITY_ROW: string;
  var TERMINAL_ROW_ACTION: string;
  var BLOCKED_ROW_ACTION_PAIRS: Array<[string, string]>;
  var PROTECTIVE_CLASSES: Set<string>;
  var PROTECTION_ATTRS: string[];
  var PROTECTION_ATTR_SET: Set<string>;
  var OBSERVER_ATTR_FILTER: string[];
  var MODEL_GROUP_LABEL: RegExp;
  var MODEL_LIMIT_LABEL: RegExp;
  var MODEL_PERCENT_LEFT: RegExp;
  var PROJECT_SELECTOR_PLACEHOLDER_LABELS: Set<string>;
  var INLINE_TAGS: Set<string>;

  var ENGINE_TEMPLATE_CAPABILITIES: any;
  var ENGINE_INLINE_LAYOUT_WARNING: string;
  function engineFormatWarningFor(text: string): string | undefined;
  function engineInferKind(el: any): string;
  function engineIsValidUiText(raw: any, normalize: (s: string) => string): boolean;
  function engineIsValidTemplateText(raw: any, normalize: (s: string) => string): boolean;
  function createEngineProtectionEvaluator(ctx: any): any;
  function createEngineTranslationCore(ctx: any): any;
  function createEngineInlineGroups(ctx: any): any;
  function engineVisibleUi(el: any): boolean;
  function engineInjectMicroPatch(): void;
  function engineCreateToastController(): { showToast(message: string, duration?: number): void; clearToast(): void };
  function engineCreateFocusController(): { install(): void; remove(): void };
  function engineCreateShortcutHandler(ctx: any): (event: any) => void;
  function engineRestoreSlotsOnDispose(ctx: any): { restored: number; skipped: number };
  function engineComputeDraftState(): any;
  function engineComputeMaintenanceState(): any;
  function createEngineSettingsAndPluginHelpers(ctx: any): any;
  function createEngineAuditAndCollector(ctx: any): any;
  function createEngineScheduler(ctx: any): any;
}

export {};
