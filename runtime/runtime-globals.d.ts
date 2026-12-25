/**
 * runtime/ 注入脚本的 TypeScript checkJs 全局类型声明（仅用于 tsconfig.runtime.json 静态检查，不进入 IIFE 产物）。
 */

declare module '../dist/metric-format.js' {
  export function compactBarNumber(value: number): string;
  export function compactUsd(value: number): string;
  export function durationText(seconds: number, locale?: string): string;
  export function formatTurnDurationCompact(seconds: number, locale?: string): string;
}

declare global {
  // CDP Isolated World 注入上下文与跨模块桥接句柄
  var __GRAVITYBOX_HUD_BOOT__: any;
  var __GRAVITYBOX_HUD_V1__: any;
  var __GRAVITYBOX_ATTACH_HUD__: any;
  var __GRAVITYBOX_OBS_FOCUS_DISPOSE__: any;
  var __GRAVITYBOX_HUD_REVISION__: any;
  var __GRAVITYBOX_HUD_STYLES_CSS__: any;
  var __GRAVITYBOX_HUD_INSTANCE__: any;
  var __GRAVITYBOX_HUD_POPOVER__: any;
  var __gravityboxHudBridge: ((payload: string) => void) | undefined;
  var __gravityboxUpdateHudMetrics: ((metrics: any) => boolean) | undefined;
  var __gravityboxWindowFocus: ((ts: string) => void) | undefined;
}

export {};
