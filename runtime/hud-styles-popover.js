/**
 * GravityBox Conversation Status HUD 向上展开详情卡片 (Upward Popover) 样式片段。
 * 由 runtime/hud-styles.js 拼装为完整 HUD_STYLES_CSS。
 */

export const HUD_STYLES_POPOVER_CSS = `
/* ==================== 向上展开详情卡片 (Antigravity Native Upward Popover) ==================== */
/* 外层定位壳设置 overflow: visible，防止底部 -6px 指示小三角被 overflow 裁切 */
.hud-popover {
  position: fixed;
  display: flex;
  flex-direction: column;
  inset: auto;
  margin: 0;
  padding: 0;
  box-sizing: border-box;
  max-width: calc(100vw - 8px);
  max-height: calc(100vh - 8px);
  overflow: visible;
  border-radius: var(--hud-radius-card);
  background-color: var(--hud-popover-bg);
  border: 1px solid var(--hud-popover-border);
  box-shadow: var(--hud-popover-shadow);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  z-index: 2147483640;
  pointer-events: auto;
  user-select: text;
  -webkit-user-select: text;
  font-family: "Google Sans Text", "Google Sans", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  color: var(--hud-text-primary);
  opacity: 0;
  transform: translateY(4px) scale(0.985);
  transition: opacity 130ms cubic-bezier(0.16, 1, 0.3, 1), transform 130ms cubic-bezier(0.16, 1, 0.3, 1);
}

/* 透明悬停桥接层：消除鼠标从底部状态栏移向 Popover 时跨越 8px 间隙导致的闪烁关闭 */
.hud-popover::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: -10px;
  height: 10px;
  background: transparent;
  pointer-events: auto;
}

.hud-popover.is-visible {
  opacity: 1;
  transform: translateY(0) scale(1);
}

@starting-style {
  .hud-popover.is-visible {
    opacity: 0;
    transform: translateY(4px) scale(0.985);
  }
}

.hud-popover[hidden] {
  display: none !important;
}

.hud-popover-inner {
  box-sizing: border-box;
  width: 100%;
  flex: 0 1 auto;
  min-height: 0;
  max-height: calc(var(--hud-popover-max-height, calc(100vh - 8px)) - 2px);
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
  scrollbar-color: var(--hud-divider) transparent;
  padding: 12px 14px;
  border-radius: var(--hud-radius-card);
}

.hud-popover-inner::-webkit-scrollbar {
  width: 5px;
}

.hud-popover-inner::-webkit-scrollbar-track {
  background: transparent;
}

.hud-popover-inner::-webkit-scrollbar-thumb {
  background-color: var(--hud-divider);
  border-radius: 9999px;
}

.hud-popover.is-scrollable::before {
  content: "";
  position: absolute;
  left: 1px;
  right: 1px;
  bottom: 1px;
  height: 20px;
  border-radius: 0 0 calc(var(--hud-radius-card) - 1px) calc(var(--hud-radius-card) - 1px);
  background: linear-gradient(to bottom, transparent, var(--hud-popover-bg));
  pointer-events: none;
  z-index: 1;
}

.hud-popover-arrow {
  position: absolute;
  bottom: -5.5px;
  width: 14px;
  height: 6px;
  transform: translateX(-50%);
  pointer-events: none;
  z-index: 2;
}

.hud-popover.is-downward .hud-popover-arrow {
  bottom: auto;
  top: -5.5px;
  transform: translateX(-50%) rotate(180deg);
}

.hud-popover.is-downward::after {
  bottom: auto;
  top: -10px;
}

.hud-popover-arrow svg {
  display: block;
  width: 14px;
  height: 6px;
}

.hud-popover-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  line-height: 1.25;
}

.hud-popover-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--hud-text-primary);
  min-width: 0;
  flex-wrap: wrap;
  white-space: normal;
  overflow-wrap: anywhere;
}

.hud-popover-title .hud-status-dot {
  margin-right: 0;
}

.hud-popover-title-regular {
  font-weight: 500;
  color: var(--hud-text-secondary);
}

.hud-popover-title-strong {
  font-weight: 600;
  color: var(--hud-text-primary);
  font-variant-numeric: tabular-nums;
}

#hud-popover-context .hud-popover-header {
  flex-wrap: nowrap;
  gap: 6px;
}

#hud-popover-context .hud-popover-title {
  flex: 1 1 auto;
  min-width: 0;
  gap: 4px;
  flex-wrap: nowrap;
}

#hud-popover-context.is-narrow .hud-popover-header {
  flex-wrap: wrap;
  row-gap: 4px;
}

#hud-popover-context.is-narrow .hud-popover-title {
  flex-wrap: wrap;
}

#hud-popover-context #pop-ctx-prefix {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

#hud-popover-context #pop-ctx-pct,
#hud-popover-context #pop-ctx-capacity {
  flex: 0 0 auto;
  flex-shrink: 0;
  white-space: nowrap;
}

.hud-role-badge {
  display: inline-flex;
  align-items: center;
  padding: 1.5px 5px;
  border-radius: 4px;
  background-color: var(--hud-role-badge-bg);
  color: var(--hud-role-badge-fg);
  font-size: 9.5px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  flex: 0 0 auto;
  flex-shrink: 0;
}

.hud-role-badge[hidden] {
  display: none !important;
}

.hud-popover-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 6.5px;
  border-radius: 6px;
  background-color: var(--hud-badge-bg);
  font-size: 11px;
  font-weight: 600;
  color: var(--hud-text-primary);
  font-variant-numeric: tabular-nums;
  max-width: 100%;
  box-sizing: border-box;
  white-space: normal;
  overflow-wrap: anywhere;
}

.hud-popover-badge-muted {
  display: inline-flex;
  align-items: center;
  padding: 2px 6.5px;
  border-radius: 6px;
  background-color: var(--hud-badge-bg);
  font-size: 11px;
  font-weight: 500;
  color: var(--hud-text-secondary);
  font-variant-numeric: tabular-nums;
  max-width: 100%;
  box-sizing: border-box;
  white-space: normal;
  overflow-wrap: anywhere;
}

.hud-popover-divider {
  height: 1px;
  width: 100%;
  background-color: var(--hud-divider);
  margin: 8px 0;
}

.hud-popover-divider-dashed {
  height: 0;
  width: 100%;
  border-top: 1px dashed var(--hud-divider);
  margin: 8px 0;
}

.hud-popover-grid {
  display: flex;
  flex-direction: column;
  gap: var(--hud-space-compact);
}

.hud-popover-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  line-height: 1.35;
}

.hud-popover-row[hidden] {
  display: none !important;
}

.hud-popover-label {
  display: inline-flex;
  align-items: center;
  gap: var(--hud-space-compact);
  color: var(--hud-text-secondary);
  font-size: 11.5px;
  font-weight: 400;
  flex: 0 1 auto;
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
}

.hud-popover-val {
  color: var(--hud-text-primary);
  font-size: 11.5px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  flex: 1 1 auto;
  min-width: 0;
  text-align: right;
  white-space: normal;
  overflow-wrap: anywhere;
}

.hud-popover-row.has-tip {
  cursor: help;
}

.hud-popover-row.has-tip .hud-popover-label {
  text-decoration: underline dotted color-mix(in srgb, var(--hud-text-secondary) 48%, transparent);
  text-underline-offset: 2.5px;
}

#val-model-dur,
#val-tool-dur,
#val-turn-dur,
#val-ttft,
#val-tps,
#val-ttft-latest,
#val-tps-latest,
#val-est-cost,
#val-cache-saved,
#val-ctx-step-cache,
#val-ctx-compactions,
#val-seg-sys,
#val-seg-tool,
#val-seg-msg,
#val-uncached-in,
#val-cached-read,
#val-cache-write,
#val-output-tok {
  white-space: nowrap;
}

#hud-popover-context #lbl-seg-msg,
#hud-popover-context #lbl-ctx-step-cache {
  padding-left: 13px;
}

@media (prefers-reduced-motion: reduce) {
  .capsule,
  .capsule-donut,
  .hud-compaction-badge,
  .hud-status-dot,
  .hud-popover,
  .hud-progress-seg,
  .hud-stage-bar-fill,
  #hud-meter-fill {
    transition: none !important;
  }
  .capsule.is-skeleton,
  .capsule.is-streaming .hud-status-dot,
  .hud-popover.is-streaming .hud-status-dot,
  .capsule.is-generating .hud-status-dot,
  .hud-popover.is-generating .hud-status-dot,
  .capsule.is-executing .hud-status-dot,
  .hud-popover.is-executing .hud-status-dot {
    animation: none !important;
  }
  .capsule.is-skeleton {
    background: var(--hud-skeleton-base) !important;
  }
  .capsule:active {
    transform: none !important;
  }
}

/* Antigravity 原生上下文构成进度条 */
.hud-progress-track {
  display: flex;
  flex-direction: row;
  align-items: stretch;
  width: 100%;
  height: 5px;
  border-radius: 9999px;
  background-color: var(--hud-progress-track);
  overflow: hidden;
  margin: 8px 0 10px 0;
}

.hud-progress-seg {
  height: 100%;
  transition: width 180ms ease;
}

.hud-seg-sys {
  background-color: var(--hud-seg-sys-color);
}

.hud-seg-tool {
  background-color: var(--hud-seg-tool-color);
}

.hud-seg-msg {
  background-color: var(--hud-seg-msg-color);
}

.hud-legend-dot {
  width: 7px;
  height: 7px;
  border-radius: 9999px;
  flex-shrink: 0;
}

.hud-popover-status-note {
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--hud-divider);
  font-size: 10.5px;
  color: var(--hud-warn-color);
  line-height: 1.35;
}

.hud-popover-status-note[hidden] {
  display: none !important;
}

/* Popover 3: Orchestrator 双阶段 / 多模型独立上下文对照区 */
.hud-ctx-stages-wrap[hidden] {
  display: none !important;
}

.hud-ctx-stages-divider {
  height: 0;
  width: 100%;
  border-top: 1px dashed var(--hud-divider);
  margin: 8px 0 7px 0;
}

.hud-ctx-stages-title {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--hud-text-muted);
  margin-bottom: 6px;
  line-height: 1.2;
}

.hud-ctx-stages-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.hud-stage-item {
  display: flex;
  flex-direction: column;
  gap: 3.5px;
}

.hud-stage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  row-gap: 2px;
  column-gap: 8px;
  line-height: 1.25;
}

.hud-stage-name {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 500;
  color: var(--hud-text-secondary);
  flex: 1 1 96px;
  min-width: 0;
  overflow: hidden;
}

.hud-stage-label {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hud-stage-item.is-active .hud-stage-name {
  color: var(--hud-text-primary);
  font-weight: 600;
}

.hud-stage-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  flex-shrink: 0;
  border: 1.25px solid var(--hud-text-muted);
  background: transparent;
  box-sizing: border-box;
}

.hud-stage-item.is-active .hud-stage-dot {
  border-color: transparent;
  background-color: var(--hud-accent-blue);
}

.hud-stage-item.is-pending .hud-stage-dot {
  border-color: transparent;
  background-color: var(--hud-divider);
}

.hud-stage-badge {
  padding: 1px 4.5px;
  border-radius: 4px;
  background-color: var(--hud-badge-bg);
  color: var(--hud-accent-blue);
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.2;
  flex: 0 0 auto;
  flex-shrink: 0;
}

.hud-stage-compaction {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 13px;
  height: 13px;
  padding: 0 3.5px;
  border-radius: 9999px;
  border: 1px solid var(--hud-compaction-low-border);
  background: var(--hud-compaction-low-bg);
  color: var(--hud-compaction-low-fg);
  box-shadow: var(--hud-compaction-low-shadow);
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  box-sizing: border-box;
  flex: 0 0 auto;
  flex-shrink: 0;
}

.hud-stage-compaction.is-compaction-low {
  border-color: var(--hud-compaction-low-border);
  background: var(--hud-compaction-low-bg);
  color: var(--hud-compaction-low-fg);
  box-shadow: var(--hud-compaction-low-shadow);
}

.hud-stage-compaction.is-compaction-warn {
  border-color: var(--hud-compaction-warn-border);
  background: var(--hud-compaction-warn-bg);
  color: var(--hud-compaction-warn-fg);
  box-shadow: var(--hud-compaction-warn-shadow);
}

.hud-stage-compaction.is-compaction-danger {
  border-color: var(--hud-compaction-danger-border);
  background: var(--hud-compaction-danger-bg);
  color: var(--hud-compaction-danger-fg);
  box-shadow: var(--hud-compaction-danger-shadow);
}

.hud-stage-val {
  font-size: 11px;
  font-weight: 500;
  color: var(--hud-text-primary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
  margin-left: auto;
}

.hud-stage-item.is-pending .hud-stage-val {
  color: var(--hud-text-muted);
  font-weight: 400;
}

.hud-stage-bar-track {
  width: 100%;
  height: 3.5px;
  border-radius: 9999px;
  background-color: var(--hud-progress-track);
  overflow: hidden;
}

.hud-stage-bar-fill {
  height: 100%;
  border-radius: 9999px;
  transition: width 220ms ease, background-color 220ms ease;
  opacity: 0.72;
}

.hud-stage-item.is-active .hud-stage-bar-fill {
  opacity: 1;
}
`;
