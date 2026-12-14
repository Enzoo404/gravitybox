import { HUD_STYLES_BAR_CSS } from './hud-styles-bar.js';
import { HUD_STYLES_POPOVER_CSS } from './hud-styles-popover.js';

/**
 * GravityBox Conversation Status HUD & Upward Popover 样式与 Design Tokens (v2.1 Antigravity Native UI)
 * 原生融合 Google Antigravity (.surface-composer / bg-card / Zenith Blue) 设计语言
 * 支持浅色/深色双模、@container 响应式容器查询、微光骨架屏动效与外层防裁切小三角
 */

const HUD_STYLES_THEME_CSS = `
:host {
  --hud-space-compact: 6px;
  --hud-radius-card: 12px;
  /* ==================== 浅色模式 (Antigravity Light Theme) ==================== */
  --hud-dock-bg: rgba(10, 10, 12, 0.032);
  --hud-dock-border: rgba(10, 10, 12, 0.075);
  --hud-dock-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.65);
  --hud-bg: transparent;
  --hud-bg-hover: rgba(255, 255, 255, 0.88);
  --hud-bg-active: #FFFFFF;
  --hud-border: transparent;
  --hud-border-hover: rgba(10, 10, 12, 0.07);
  --hud-seg-shadow-hover: 0 1px 2.5px rgba(10, 10, 12, 0.06);
  --hud-text-primary: #0A0A0C;
  --hud-text-secondary: #52525B;
  --hud-text-muted: #71717A;
  --hud-popover-bg: #FFFFFF;
  --hud-popover-border: rgba(10, 10, 12, 0.085);
  --hud-popover-shadow: 0 12px 32px -4px rgba(10, 10, 12, 0.12), 0 4px 12px -2px rgba(10, 10, 12, 0.06), inset 0 0.5px 0 rgba(255, 255, 255, 0.72);
  --hud-badge-bg: rgba(10, 10, 12, 0.045);
  --hud-divider: rgba(10, 10, 12, 0.08);
  --hud-progress-track: rgba(10, 10, 12, 0.065);

  /* Antigravity 原生品牌语义色 (Zenith Blue & Sky Cyan) */
  --hud-accent-blue: #3186FF;
  --hud-breathe-glow: rgba(49, 134, 255, 0.55);
  --hud-breathe-glow-end: rgba(49, 134, 255, 0);
  --hud-seg-sys-color: #3186FF;
  --hud-seg-tool-color: #38BDF8;
  --hud-seg-msg-color: #10B981;
  /* 与原生 App / 菜单栏 accessibleWarningColor (#B45309) / accessibleDangerColor (#B91C1C) 同色系 */
  --hud-warn-color: #B45309;
  --hud-danger-color: #B91C1C;
  --hud-subagent-fg: #1D64D8;
  --hud-compaction-low-bg: #1D64D8;
  --hud-compaction-low-fg: #FFFFFF;
  --hud-compaction-low-border: transparent;
  --hud-compaction-low-shadow: 0 1px 2px rgba(29, 100, 216, 0.28), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-warn-bg: linear-gradient(180deg, #B45309 0%, #92400E 100%);
  --hud-compaction-warn-fg: #FFFFFF;
  --hud-compaction-warn-border: transparent;
  --hud-compaction-warn-shadow: 0 1px 2px rgba(146, 64, 14, 0.30), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-danger-bg: linear-gradient(180deg, #DC2626 0%, #B91C1C 100%);
  --hud-compaction-danger-fg: #FFFFFF;
  --hud-compaction-danger-border: transparent;
  --hud-compaction-danger-shadow: 0 1px 2px rgba(185, 28, 28, 0.30), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-role-badge-bg: rgba(10, 10, 12, 0.055);
  --hud-role-badge-fg: #52525B;

  /* 骨架屏扫描动效 Tokens (Light) */
  --hud-skeleton-base: rgba(10, 10, 12, 0.04);
  --hud-skeleton-highlight: rgba(10, 10, 12, 0.10);

  display: flex;
  justify-content: center;
  align-items: center;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}

:host-context(body.theme-dark),
:host-context(html.dark),
:host-context([data-theme="dark"]),
:host([data-theme="dark"]) {
  /* ==================== 深色模式 (Antigravity Dark Theme) ==================== */
  --hud-dock-bg: rgba(255, 255, 255, 0.04);
  --hud-dock-border: rgba(255, 255, 255, 0.085);
  --hud-dock-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
  --hud-bg: transparent;
  --hud-bg-hover: rgba(255, 255, 255, 0.085);
  --hud-bg-active: rgba(255, 255, 255, 0.12);
  --hud-border: transparent;
  --hud-border-hover: rgba(255, 255, 255, 0.10);
  --hud-seg-shadow-hover: 0 1px 3px rgba(0, 0, 0, 0.35);
  --hud-text-primary: #F4F4F6;
  --hud-text-secondary: #A1A1AA;
  --hud-text-muted: #8E8E98;
  --hud-popover-bg: #16171B;
  --hud-popover-border: rgba(255, 255, 255, 0.12);
  --hud-popover-shadow: 0 16px 40px -6px rgba(0, 0, 0, 0.62), 0 6px 16px rgba(0, 0, 0, 0.42), inset 0 0.75px 0 rgba(255, 255, 255, 0.11);
  --hud-badge-bg: rgba(255, 255, 255, 0.07);
  --hud-divider: rgba(255, 255, 255, 0.09);
  --hud-progress-track: rgba(255, 255, 255, 0.10);

  /* Antigravity 原生品牌语义色 (Dark) */
  --hud-accent-blue: #589BFF;
  --hud-breathe-glow: rgba(88, 155, 255, 0.55);
  --hud-breathe-glow-end: rgba(88, 155, 255, 0);
  --hud-seg-sys-color: #589BFF;
  --hud-seg-tool-color: #38BDF8;
  --hud-seg-msg-color: #34D399;
  /* 与原生 App / 菜单栏 Dark systemOrange (#FF9F0A) / systemRed (#FF453A) 同色系 */
  --hud-warn-color: #FF9F0A;
  --hud-danger-color: #FF453A;
  --hud-subagent-fg: var(--hud-accent-blue);
  --hud-compaction-low-bg: #1D64D8;
  --hud-compaction-low-fg: #FFFFFF;
  --hud-compaction-low-border: transparent;
  --hud-compaction-low-shadow: 0 1px 2px rgba(29, 100, 216, 0.34), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-warn-bg: linear-gradient(180deg, #B45309 0%, #92400E 100%);
  --hud-compaction-warn-fg: #FFFFFF;
  --hud-compaction-warn-border: transparent;
  --hud-compaction-warn-shadow: 0 1px 2px rgba(146, 64, 14, 0.36), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-danger-bg: linear-gradient(180deg, #DC2626 0%, #B91C1C 100%);
  --hud-compaction-danger-fg: #FFFFFF;
  --hud-compaction-danger-border: transparent;
  --hud-compaction-danger-shadow: 0 1px 3px rgba(220, 38, 38, 0.36), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-role-badge-bg: rgba(255, 255, 255, 0.08);
  --hud-role-badge-fg: #A1A1AA;

  /* 骨架屏扫描动效 Tokens (Dark) */
  --hud-skeleton-base: rgba(255, 255, 255, 0.05);
  --hud-skeleton-highlight: rgba(255, 255, 255, 0.13);
}

/* HR-10 / CE-13: 标准后置显式浅色覆写块（双属性提高特异性至 (0,3,0)，压过 :host-context(html.dark) 的 (0,2,1)） */
:host([data-theme="light"]),
:host([data-theme="light"][data-theme="light"]) {
  --hud-dock-bg: rgba(10, 10, 12, 0.032);
  --hud-dock-border: rgba(10, 10, 12, 0.075);
  --hud-dock-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.65);
  --hud-bg: transparent;
  --hud-bg-hover: rgba(255, 255, 255, 0.88);
  --hud-bg-active: #FFFFFF;
  --hud-border: transparent;
  --hud-border-hover: rgba(10, 10, 12, 0.07);
  --hud-seg-shadow-hover: 0 1px 2.5px rgba(10, 10, 12, 0.06);
  --hud-text-primary: #0A0A0C;
  --hud-text-secondary: #52525B;
  --hud-text-muted: #71717A;
  --hud-popover-bg: #FFFFFF;
  --hud-popover-border: rgba(10, 10, 12, 0.085);
  --hud-popover-shadow: 0 12px 32px -4px rgba(10, 10, 12, 0.12), 0 4px 12px -2px rgba(10, 10, 12, 0.06), inset 0 0.5px 0 rgba(255, 255, 255, 0.72);
  --hud-badge-bg: rgba(10, 10, 12, 0.045);
  --hud-divider: rgba(10, 10, 12, 0.08);
  --hud-progress-track: rgba(10, 10, 12, 0.065);

  --hud-accent-blue: #3186FF;
  --hud-breathe-glow: rgba(49, 134, 255, 0.55);
  --hud-breathe-glow-end: rgba(49, 134, 255, 0);
  --hud-seg-sys-color: #3186FF;
  --hud-seg-tool-color: #38BDF8;
  --hud-seg-msg-color: #10B981;
  --hud-warn-color: #B45309;
  --hud-danger-color: #B91C1C;
  --hud-subagent-fg: #1D64D8;
  --hud-compaction-low-bg: #1D64D8;
  --hud-compaction-low-fg: #FFFFFF;
  --hud-compaction-low-border: transparent;
  --hud-compaction-low-shadow: 0 1px 2px rgba(29, 100, 216, 0.28), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-warn-bg: linear-gradient(180deg, #B45309 0%, #92400E 100%);
  --hud-compaction-warn-fg: #FFFFFF;
  --hud-compaction-warn-border: transparent;
  --hud-compaction-warn-shadow: 0 1px 2px rgba(146, 64, 14, 0.30), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-danger-bg: linear-gradient(180deg, #DC2626 0%, #B91C1C 100%);
  --hud-compaction-danger-fg: #FFFFFF;
  --hud-compaction-danger-border: transparent;
  --hud-compaction-danger-shadow: 0 1px 2px rgba(185, 28, 28, 0.30), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-role-badge-bg: rgba(10, 10, 12, 0.055);
  --hud-role-badge-fg: #52525B;

  --hud-skeleton-base: rgba(10, 10, 12, 0.04);
  --hud-skeleton-highlight: rgba(10, 10, 12, 0.10);
}

/* 原生主题联动：仅当 syncTheme() 通过极性/实色/对比度守卫后注入 data-theme-sync="native" 激活 */
:host([data-theme="light"][data-theme-sync="native"]) {
  --hud-popover-bg: color-mix(in srgb, var(--background, var(--onyx-raised, var(--card, #FFFFFF))) 90%, var(--onyx-raised, var(--card, #FFFFFF)));
  --hud-popover-border: color-mix(in srgb, var(--foreground, #0A0A0C) 11%, transparent);
  --hud-popover-shadow: 0 12px 32px -4px rgba(10, 10, 12, 0.13), 0 4px 12px -2px rgba(10, 10, 12, 0.06), inset 0 0.5px 0 color-mix(in srgb, #ffffff 78%, transparent);
  --hud-text-primary: var(--foreground, #0A0A0C);
  --hud-text-secondary: var(--secondary-foreground, var(--muted-foreground, #52525B));
  --hud-text-muted: color-mix(in srgb, var(--muted-foreground, #71717A) 80%, var(--foreground, #0A0A0C) 20%);
  --hud-dock-bg: color-mix(in srgb, var(--foreground, #0A0A0C) 3.8%, transparent);
  --hud-dock-border: var(--border, color-mix(in srgb, var(--foreground, #0A0A0C) 7.5%, transparent));
  --hud-dock-shadow: inset 0 1px 0 color-mix(in srgb, #ffffff 65%, transparent);
  --hud-bg-hover: color-mix(in srgb, var(--hud-popover-bg) 92%, #ffffff);
  --hud-bg-active: var(--hud-popover-bg);
  --hud-border-hover: color-mix(in srgb, var(--foreground, #0A0A0C) 11%, transparent);
  --hud-badge-bg: color-mix(in srgb, var(--foreground, #0A0A0C) 5%, transparent);
  --hud-divider: var(--border, color-mix(in srgb, var(--foreground, #0A0A0C) 8%, transparent));
  --hud-progress-track: color-mix(in srgb, var(--foreground, #0A0A0C) 7%, transparent);
  --hud-role-badge-bg: color-mix(in srgb, var(--foreground, #0A0A0C) 5.5%, transparent);
  --hud-role-badge-fg: var(--secondary-foreground, var(--muted-foreground, #52525B));
  --hud-skeleton-base: color-mix(in srgb, var(--foreground, #0A0A0C) 4%, transparent);
  --hud-skeleton-highlight: color-mix(in srgb, var(--foreground, #0A0A0C) 10%, transparent);
}

:host([data-theme="dark"][data-theme-sync="native"]) {
  --hud-popover-bg: var(--onyx-raised, var(--card, #16171B));
  --hud-popover-border: var(--card-border, var(--border, rgba(255, 255, 255, 0.10)));
  --hud-popover-shadow: 0 16px 40px -6px rgba(0, 0, 0, 0.62), 0 6px 16px rgba(0, 0, 0, 0.42), inset 0 0.75px 0 color-mix(in srgb, var(--foreground, #FFFFFF) 12%, transparent);
  --hud-text-primary: var(--foreground, #F4F4F6);
  --hud-text-secondary: var(--secondary-foreground, var(--muted-foreground, #A1A1AA));
  --hud-text-muted: color-mix(in srgb, var(--muted-foreground, #8E8E98) 80%, var(--foreground, #F4F4F6) 20%);
  --hud-dock-bg: color-mix(in srgb, var(--foreground, #FFFFFF) 4.5%, transparent);
  --hud-dock-border: var(--border, color-mix(in srgb, var(--foreground, #FFFFFF) 8.5%, transparent));
  --hud-dock-shadow: inset 0 1px 0 color-mix(in srgb, var(--foreground, #FFFFFF) 4%, transparent);
  --hud-bg-hover: color-mix(in srgb, var(--foreground, #FFFFFF) 8.5%, transparent);
  --hud-bg-active: color-mix(in srgb, var(--foreground, #FFFFFF) 12%, transparent);
  --hud-border-hover: var(--card-border, var(--border, rgba(255, 255, 255, 0.10)));
  --hud-badge-bg: color-mix(in srgb, var(--foreground, #FFFFFF) 7.5%, transparent);
  --hud-divider: var(--border, color-mix(in srgb, var(--foreground, #FFFFFF) 9%, transparent));
  --hud-progress-track: color-mix(in srgb, var(--foreground, #FFFFFF) 10%, transparent);
  --hud-role-badge-bg: color-mix(in srgb, var(--foreground, #FFFFFF) 8%, transparent);
  --hud-role-badge-fg: var(--secondary-foreground, var(--muted-foreground, #A1A1AA));
  --hud-skeleton-base: color-mix(in srgb, var(--foreground, #FFFFFF) 5%, transparent);
  --hud-skeleton-highlight: color-mix(in srgb, var(--foreground, #FFFFFF) 13%, transparent);
}

:host([data-theme="dark"][data-theme-sync="native"][data-theme-oled="true"]) {
  --hud-popover-bg: color-mix(in srgb, var(--onyx-raised, var(--card, #16171B)) 93%, #ffffff 7%);
  --hud-popover-border: rgba(255, 255, 255, 0.14);
  --hud-dock-bg: rgba(255, 255, 255, 0.06);
  --hud-dock-border: rgba(255, 255, 255, 0.14);
}
`;

const HUD_STYLES_PROBE_CSS = `
.hud-theme-probe {
  position: fixed;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  margin: 0;
  padding: 0;
  border: 0 solid var(--background, transparent);
  border-bottom-color: var(--secondary-foreground, var(--muted-foreground, transparent));
  border-left-color: var(--muted-foreground, transparent);
  overflow: hidden;
  visibility: hidden;
  pointer-events: none;
  background-color: var(--onyx-raised, var(--card, transparent));
  color: var(--foreground, transparent);
}

:host([data-theme="light"]) .hud-theme-probe {
  background-color: color-mix(in srgb, var(--background, var(--onyx-raised, var(--card, transparent))) 90%, var(--onyx-raised, var(--card, var(--background, transparent))));
}
`;

export const HUD_STYLES_CSS = `${HUD_STYLES_THEME_CSS}${HUD_STYLES_BAR_CSS}${HUD_STYLES_POPOVER_CSS}${HUD_STYLES_PROBE_CSS}`;

globalThis.__GRAVITYBOX_HUD_STYLES_CSS__ = HUD_STYLES_CSS;
