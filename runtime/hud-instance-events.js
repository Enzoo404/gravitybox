import { HUD_STYLES_CSS } from './hud-styles.js';
import {
  computeContextProgressColor,
  createBatchedCssVarReader,
  detectHostDarkTheme,
} from './hud-color-theme.js';
import { ANTIGRAVITY_DOM_SELECTORS } from './hud-dom-selectors.js';
import {
  resolveVisibleHorizontalBounds,
  computeUpwardPopoverPosition,
  applyPopoverGeometry,
  resetPopoverGeometryCache,
} from './hud-popover.js';

/**
 * HudInstance 宿主挂载、主题/几何布局、事件绑定、ResizeObserver 与 Popover 交互定位模块。
 * 统一使用 hudInstance* 前缀，在经典 IIFE 中位于 hud-instance.js 之前加载。
 */

const HUD_INSTANCE_POPOVER_WIDTHS = {
  session: 296,
  tokens: 296,
  context: 296,
  contextWide: 344,
};

export function hudInstanceSyncTheme(inst) {
  if (!inst.host || typeof document === 'undefined') return;
  inst.themeCheckDirty = false;
  const batchedReadCssVar =
    typeof createBatchedCssVarReader === 'function'
      ? createBatchedCssVarReader(inst.host)
      : (name) => inst.readRootCssVar(name);
  const isDark = detectHostDarkTheme({
    readCssVar: batchedReadCssVar,
    readProbeStyles: () => inst.readThemeProbeStyles(),
  });

  inst.isDarkTheme = isDark;
  const nextThemeAttr = isDark ? 'dark' : 'light';
  if (inst.host.getAttribute('data-theme') !== nextThemeAttr) {
    inst.host.setAttribute('data-theme', nextThemeAttr);
  }
  const useNativeSync = inst.evaluateNativeThemeSync(isDark, batchedReadCssVar);
  if (useNativeSync) {
    if (inst.host.getAttribute('data-theme-sync') !== 'native') {
      inst.host.setAttribute('data-theme-sync', 'native');
    }
    if (inst.lastNativeDarkOled) {
      if (inst.host.getAttribute('data-theme-oled') !== 'true') {
        inst.host.setAttribute('data-theme-oled', 'true');
      }
    } else if (inst.host.getAttribute('data-theme-oled') !== null) {
      inst.host.removeAttribute?.('data-theme-oled');
    }
  } else {
    if (inst.host.getAttribute('data-theme-sync') !== null) {
      inst.host.removeAttribute?.('data-theme-sync');
    }
    if (inst.host.getAttribute('data-theme-oled') !== null) {
      inst.host.removeAttribute?.('data-theme-oled');
    }
  }
  const meterFillEl = inst.getShadowEl('#hud-meter-fill');
  if (meterFillEl && inst.lastMetrics?.context?.hasUsageData) {
    const ratioClamped = Math.min(1.0, Math.max(0, Number(inst.lastMetrics.context.usedRatio) || 0));
    meterFillEl.setAttribute('fill', computeContextProgressColor(ratioClamped, isDark));
  }
  const stagesListEl = inst.getShadowEl('#hud-ctx-stages-list');
  const stageBars = stagesListEl?.querySelectorAll?.('.hud-stage-bar-fill');
  if (stageBars && typeof stageBars.forEach === 'function') {
    stageBars.forEach((bar) => {
      const rawRatio = Number(bar.getAttribute?.('data-stage-ratio'));
      const ratioClamped = Number.isFinite(rawRatio) ? Math.min(1.0, Math.max(0, rawRatio)) : 0;
      if (bar.style) {
        bar.style.backgroundColor = computeContextProgressColor(ratioClamped, isDark);
      }
    });
  }
}

export function hudInstanceSyncHorizontalBounds(inst, targetComposer = inst.targetComposer, precomputedRect = null) {
  if (!targetComposer) return 0;
  const composerRect =
    precomputedRect ||
    (typeof targetComposer.getBoundingClientRect === 'function'
      ? targetComposer.getBoundingClientRect()
      : null);
  const rawWidth = composerRect?.width ?? targetComposer.clientWidth ?? 0;
  const boundsFn =
    typeof resolveVisibleHorizontalBounds === 'function'
      ? resolveVisibleHorizontalBounds
      : globalThis.__GRAVITYBOX_HUD_POPOVER__?.resolveVisibleHorizontalBounds;
  if (!inst.host || !composerRect || !(rawWidth > 0) || typeof boundsFn !== 'function') {
    return rawWidth;
  }
  const bounds = boundsFn(targetComposer);
  const visibleLeft = Math.max(composerRect.left, bounds.left);
  const visibleRight = Math.min(composerRect.right, bounds.right);
  const obstructedRight = composerRect.right - visibleRight > 1;
  const obstructedLeft = visibleLeft - composerRect.left > 1;
  if (visibleRight > visibleLeft && (obstructedRight || obstructedLeft)) {
    const clampedWidth = Math.max(110, Math.floor(visibleRight - visibleLeft));
    const nextMaxWidth = `${clampedWidth}px`;
    const nextAlignSelf = obstructedRight && !obstructedLeft ? 'flex-start' : 'center';
    const nextMarginLeft = obstructedLeft ? `${Math.round(visibleLeft - composerRect.left)}px` : '0px';
    if (inst.host.style.maxWidth !== nextMaxWidth) inst.host.style.maxWidth = nextMaxWidth;
    if (inst.host.style.alignSelf !== nextAlignSelf) inst.host.style.alignSelf = nextAlignSelf;
    if (inst.host.style.marginLeft !== nextMarginLeft) inst.host.style.marginLeft = nextMarginLeft;
    return clampedWidth;
  }
  if (inst.host.style.maxWidth !== '100%') inst.host.style.maxWidth = '100%';
  if (inst.host.style.alignSelf) inst.host.style.alignSelf = '';
  if (inst.host.style.marginLeft && inst.host.style.marginLeft !== '0px') inst.host.style.marginLeft = '0px';
  return rawWidth;
}

export function hudInstanceSyncVerticalCentering(inst, skipHorizontalBounds = false, precomputedComposerRect = null) {
  if (!inst.host || !inst.targetComposer) return;
  // Own only our box. Never rewrite the host application's ancestor padding.
  if (inst.host.style.marginTop !== '4px') inst.host.style.marginTop = '4px';
  if (inst.host.style.marginBottom !== '4px') inst.host.style.marginBottom = '4px';
  if (!skipHorizontalBounds) {
    inst.syncHorizontalBounds(inst.targetComposer, precomputedComposerRect);
  }
  const win = typeof window !== 'undefined' ? window : globalThis.window;
  if (typeof inst.host.getBoundingClientRect !== 'function') return;
  const composer = precomputedComposerRect || inst.targetComposer.getBoundingClientRect?.();
  const rect = inst.host.getBoundingClientRect();
  const vh = Number(win?.innerHeight) || 0;
  // Align the normal bottom-docked composer; centred welcome-page composers
  // keep their natural layout instead of being moved towards the viewport edge.
  if (composer && vh && composer.top > vh / 2 && rect.height > 0) {
    const topGap = rect.top - composer.bottom;
    const bottomGap = vh - rect.bottom;
    if (bottomGap >= 0 && bottomGap < 48) {
      const previous = parseFloat(inst.host.style.getPropertyValue?.('--hud-offset') || '0') || 0;
      const offset = Math.max(-8, Math.min(8, previous + (bottomGap - topGap) / 2));
      if (Math.abs(offset) >= 0.5) {
        const nextOffset = `${offset}px`;
        if (inst.host.style.getPropertyValue?.('--hud-offset') !== nextOffset) {
          inst.host.style.setProperty?.('--hud-offset', nextOffset);
        }
        const nextTranslate = `0 var(--hud-offset, 0px)`;
        if (inst.host.style.translate !== nextTranslate) {
          inst.host.style.translate = nextTranslate;
        }
        return;
      }
    }
  }
  if (inst.host.style.getPropertyValue?.('--hud-offset') !== '0px') {
    inst.host.style.setProperty?.('--hud-offset', '0px');
  }
  if (inst.host.style.translate !== 'none') {
    inst.host.style.translate = 'none';
  }
}

export function hudInstanceMount(inst, targetComposer) {
  if (!targetComposer) return;
  const isRemount = Boolean(inst.host || inst.shadow);
  const preservedClocks =
    inst.hasActiveWork &&
    (inst.turnClockAnchor || inst.modelClockAnchor || inst.toolClockAnchor)
      ? {
          turnClockAnchor: inst.turnClockAnchor ? { ...inst.turnClockAnchor } : null,
          modelClockAnchor: inst.modelClockAnchor ? { ...inst.modelClockAnchor } : null,
          toolClockAnchor: inst.toolClockAnchor ? { ...inst.toolClockAnchor } : null,
        }
      : null;
  inst.cleanupListeners();
  inst.activePopoverId = null;
  inst.pinnedPopoverId = null;
  if (preservedClocks) {
    inst.turnClockAnchor = preservedClocks.turnClockAnchor;
    inst.modelClockAnchor = preservedClocks.modelClockAnchor;
    inst.toolClockAnchor = preservedClocks.toolClockAnchor;
  }
  inst.targetComposer = targetComposer;

  const doc = targetComposer.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc) return;

  if (inst.host) {
    try {
      inst.host.remove?.();
    } catch {}
    inst.host = null;
  }

  inst.host = doc.createElement('div');
  inst.host.id = inst.isPrimaryPane
    ? '__gravitybox_hud_host__'
    : `__gravitybox_hud_host_${inst.cascadeId}__`;
  inst.host.className = '__gravitybox_hud_host__';
  inst.host.setAttribute('data-gravitybox-protect', 'true');
  inst.host.setAttribute('data-gravitybox-hud', 'v2');
  inst.host.setAttribute('data-cascade-id', inst.cascadeId);

  Object.assign(inst.host.style, {
    display: 'flex',
    justifyContent: 'center',
    alignItems: 'center',
    width: '100%',
    maxWidth: '100%',
    minWidth: '0',
    height: '24px',
    marginTop: '4px',
    marginBottom: '4px',
    pointerEvents: 'none',
    userSelect: 'none',
    transform: 'none',
    filter: 'none',
    boxSizing: 'border-box',
  });

  inst.syncTheme();

  inst.resetDomCache();
  inst.shadow = inst.host.attachShadow({ mode: 'open' });
  const stylesCss =
    typeof HUD_STYLES_CSS === 'string'
      ? HUD_STYLES_CSS
      : globalThis.__GRAVITYBOX_HUD_STYLES_CSS__ || '';
  inst.shadow.innerHTML = `<style>${stylesCss}</style>${inst.buildHudHtml()}`;
  inst.domRefsShadow = inst.shadow;

  if (typeof targetComposer.insertAdjacentElement === 'function') {
    targetComposer.insertAdjacentElement('afterend', inst.host);
  } else if (targetComposer.parentNode) {
    targetComposer.parentNode.appendChild(inst.host);
  }
  inst.hostMountedInDom = Boolean(inst.host.isConnected);
  inst.syncTheme();
  inst.lastThemeSig = inst.computeThemeSignature();
  inst.themeCheckDirty = false;

  const initialRect =
    typeof targetComposer.getBoundingClientRect === 'function'
      ? targetComposer.getBoundingClientRect()
      : null;
  const initialWidth = inst.syncHorizontalBounds(targetComposer, initialRect);
  inst.syncVerticalCentering(true, initialRect);
  const vh =
    Number((typeof window !== 'undefined' ? window : globalThis.window)?.innerHeight) || 0;
  inst.lastCenteringSig = `${Math.round(initialWidth)}:${Math.round(initialRect?.top ?? 0)}:${Math.round(initialRect?.bottom ?? 0)}:${vh}`;
  if (initialWidth > 0) {
    inst.handleContainerResize(initialWidth);
  }
  inst.geometryDirty = false;
  inst.bindEvents(targetComposer);
  if (inst.lastMetrics) {
    inst.applyMetricsToDom(inst.lastMetrics);
  }
  if (isRemount && preservedClocks && inst.currentConvId) {
    inst.requestRefresh();
  }
}

export function hudInstanceReconcile(inst, targetComposer, options = undefined) {
  if (!targetComposer) return;
  if (!inst.host || !inst.host.isConnected) {
    inst.mount(targetComposer);
    return;
  }
  const composerChanged = inst.targetComposer !== targetComposer;
  let moved = composerChanged;
  inst.targetComposer = targetComposer;
  if (inst.host.previousElementSibling !== targetComposer) {
    if (typeof targetComposer.insertAdjacentElement === 'function') {
      targetComposer.insertAdjacentElement('afterend', inst.host);
      moved = true;
    }
  }
  if (composerChanged) {
    inst.rebindResizeObserver(targetComposer);
  }
  if (moved) {
    inst.geometryDirty = true;
  }
  inst.hostMountedInDom = Boolean(inst.host.isConnected);
  const skipGeometryCheck =
    Boolean(options?.skipGeometryCheck) && !moved && !inst.geometryDirty;
  if (!skipGeometryCheck) {
    const rect =
      typeof targetComposer.getBoundingClientRect === 'function'
        ? targetComposer.getBoundingClientRect()
        : null;
    const width = inst.syncHorizontalBounds(targetComposer, rect);
    const vh =
      Number((typeof window !== 'undefined' ? window : globalThis.window)?.innerHeight) || 0;
    const centerSig = `${Math.round(width)}:${Math.round(rect?.top ?? 0)}:${Math.round(rect?.bottom ?? 0)}:${vh}`;
    const widthChanged = width > 0 && Math.abs(width - inst.lastReconcileWidth) >= 1;
    if (moved || widthChanged || inst.lastCenteringSig !== centerSig) {
      inst.lastCenteringSig = centerSig;
      inst.syncVerticalCentering(true, rect);
    }
    if (width > 0 && (moved || widthChanged)) {
      inst.handleContainerResize(width);
    }
    inst.geometryDirty = false;
  }
  const skipThemeCheck = Boolean(options?.skipThemeCheck) && !moved && !inst.themeCheckDirty;
  if (!skipThemeCheck) {
    inst.themeCheckDirty = false;
    const themeSig = inst.computeThemeSignature();
    if (moved || themeSig !== inst.lastThemeSig) {
      inst.lastThemeSig = themeSig;
      inst.syncTheme();
    }
  }
}

export function hudInstanceBindEvents(inst, targetComposer) {
  inst.abortController = new AbortController();
  const { signal } = inst.abortController;
  const win = typeof window !== 'undefined' ? window : globalThis.window;

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('resize', () => inst.handleWindowResize(), { signal });
    win.addEventListener(
      'scroll',
      (e) => {
        if (!inst.activePopoverId) return;
        const path = typeof e?.composedPath === 'function' ? e.composedPath() : [];
        if (inst.host && path.includes(inst.host)) return;
        if (inst.scrollRepositionRaf) return;
        if (typeof win.requestAnimationFrame === 'function') {
          inst.scrollRepositionRaf = win.requestAnimationFrame(() => {
            inst.scrollRepositionRaf = 0;
            if (inst.activePopoverId) inst.repositionActivePopover(false);
          });
        } else {
          inst.repositionActivePopover(false);
        }
      },
      { signal, passive: true, capture: true }
    );
    win.addEventListener('pointerdown', (e) => inst.handleGlobalPointerDown(e), {
      signal,
      passive: true,
      capture: true,
    });
    win.addEventListener('keydown', (e) => inst.handleGlobalKeyDown(e), { signal });
    win.addEventListener(
      'blur',
      () => {
        if (inst.activePopoverId || inst.pinnedPopoverId) {
          inst.hideAllPopovers();
        }
      },
      { signal }
    );
    const mql = win.matchMedia?.('(prefers-color-scheme: dark)');
    mql?.addEventListener?.('change', () => inst.syncTheme(), { signal });
  }
  const doc = typeof document !== 'undefined' ? document : null;
  doc?.addEventListener?.(
    'visibilitychange',
    () => {
      if (doc.visibilityState === 'visible') {
        try {
          inst.onVisibilityResume?.();
        } catch {}
        inst.syncTheme();
        if (inst.turnClockAnchor && (inst.hasActiveWork || inst.isStreaming || inst.isSubagentRunning)) {
          inst.tickTurnClock();
        }
      }
    },
    { signal }
  );

  if (inst.shadow && typeof inst.shadow.querySelectorAll === 'function') {
    const capsules = inst.shadow.querySelectorAll('.capsule');
    capsules.forEach((capsule) => {
      if (typeof capsule.addEventListener !== 'function') return;
      capsule.addEventListener(
        'mousedown',
        (e) => {
          e.preventDefault();
        },
        { signal }
      );
      capsule.addEventListener('mouseenter', () => inst.handleCapsuleHover(capsule), { signal });
      capsule.addEventListener('mouseleave', () => inst.handleCapsuleLeave(), { signal });
      capsule.addEventListener('click', (e) => inst.handleCapsuleClick(capsule, e), { signal });
      capsule.addEventListener('keydown', (e) => inst.handleCapsuleKeydown(capsule, e), {
        signal,
      });
    });

    const popovers = inst.shadow.querySelectorAll('.hud-popover');
    popovers.forEach((popover) => {
      if (typeof popover.addEventListener !== 'function') return;
      popover.addEventListener(
        'mouseenter',
        () => {
          if (inst.hoverLeaveTimer) {
            clearTimeout(inst.hoverLeaveTimer);
            inst.hoverLeaveTimer = null;
          }
        },
        { signal }
      );
      popover.addEventListener(
        'mouseleave',
        () => {
          if (!inst.pinnedPopoverId) {
            inst.handleCapsuleLeave();
          }
        },
        { signal }
      );
      const inner = popover.querySelector?.('.hud-popover-inner');
      inner?.addEventListener?.(
        'scroll',
        () => {
          inst.syncPopoverScrollCue(popover, inner);
        },
        { signal, passive: true }
      );
    });
  }

  inst.rebindResizeObserver(targetComposer);
}

export function hudInstanceRebindResizeObserver(inst, targetComposer) {
  if (inst.resizeObserver) {
    try {
      inst.resizeObserver.disconnect();
    } catch {}
    inst.resizeObserver = null;
  }
  if (typeof ResizeObserver === 'function' && targetComposer) {
    inst.resizeObserver = new ResizeObserver((entries) => {
      inst.geometryDirty = true;
      const activeComposer = inst.targetComposer || targetComposer;
      const boundedWidth = inst.syncHorizontalBounds(activeComposer);
      if (boundedWidth > 0) {
        inst.handleContainerResize(boundedWidth);
      } else {
        for (const entry of entries) {
          const width = entry.contentRect?.width ?? activeComposer.clientWidth ?? 0;
          if (width > 0) inst.handleContainerResize(width);
        }
      }
      inst.syncVerticalCentering(true);
      inst.geometryDirty = false;
    });
    try {
      inst.resizeObserver.observe(targetComposer);
      const convPane = targetComposer.closest?.(ANTIGRAVITY_DOM_SELECTORS.layout.paneResizeBoundary);
      if (convPane && convPane !== targetComposer) {
        inst.resizeObserver.observe(convPane);
      }
      const splitRoot = targetComposer.closest?.(ANTIGRAVITY_DOM_SELECTORS.layout.splitRoot);
      if (splitRoot && splitRoot !== targetComposer && splitRoot !== convPane) {
        inst.resizeObserver.observe(splitRoot);
      }
    } catch {}
  }
}

export function hudInstanceHandleContainerResize(inst, width) {
  if (!inst.shadow) return;
  const container = inst.getShadowEl('.hud-container');
  if (!container || !container.classList) return;

  let nextTier = 'full';
  if (width > 0 && width <= 260) {
    nextTier = 'micro';
    container.classList.add('is-ultra-compact', 'is-micro-compact');
    container.classList.remove('is-compact', 'is-mid-compact');
  } else if (width > 260 && width < 360) {
    nextTier = 'ultra';
    container.classList.add('is-ultra-compact');
    container.classList.remove('is-compact', 'is-mid-compact', 'is-micro-compact');
  } else if (width >= 360 && width <= 440) {
    nextTier = 'compact';
    container.classList.add('is-compact');
    container.classList.remove('is-ultra-compact', 'is-mid-compact', 'is-micro-compact');
  } else if (width > 440 && width <= 510) {
    nextTier = 'mid';
    container.classList.add('is-mid-compact');
    container.classList.remove('is-compact', 'is-ultra-compact', 'is-micro-compact');
  } else {
    container.classList.remove('is-compact', 'is-ultra-compact', 'is-mid-compact', 'is-micro-compact');
  }

  inst.lastContainerWidthTier = nextTier;
  if (width > 0) inst.lastReconcileWidth = width;

  if (inst.activePopoverId) {
    inst.repositionActivePopover(true);
  }
}

export function hudInstanceHandleWindowResize(inst) {
  inst.geometryDirty = true;
  if (inst.targetComposer) {
    const width = inst.syncHorizontalBounds(inst.targetComposer);
    inst.syncVerticalCentering(true);
    if (width > 0) {
      inst.handleContainerResize(width);
    }
  } else {
    inst.syncVerticalCentering();
  }
  inst.geometryDirty = false;
  if (inst.activePopoverId) {
    inst.repositionActivePopover(true);
  }
}

export function hudInstanceHandleCapsuleHover(inst, capsule) {
  const id = capsule.getAttribute('data-capsule-id');
  if (!id) return;
  if (inst.hoverLeaveTimer) {
    clearTimeout(inst.hoverLeaveTimer);
    inst.hoverLeaveTimer = null;
  }
  if (inst.pinnedPopoverId && inst.pinnedPopoverId !== id) return;
  if (inst.activePopoverId === id) return;
  if (inst.hoverEnterTimer) clearTimeout(inst.hoverEnterTimer);
  inst.hoverEnterTimer = setTimeout(() => {
    inst.hoverEnterTimer = null;
    if (inst.pinnedPopoverId && inst.pinnedPopoverId !== id) return;
    inst.showPopover(id);
  }, 90);
}

export function hudInstanceHandleCapsuleLeave(inst) {
  if (inst.hoverEnterTimer) {
    clearTimeout(inst.hoverEnterTimer);
    inst.hoverEnterTimer = null;
  }
  if (inst.pinnedPopoverId) return;
  if (inst.hoverLeaveTimer) clearTimeout(inst.hoverLeaveTimer);
  inst.hoverLeaveTimer = setTimeout(() => {
    inst.hoverLeaveTimer = null;
    if (!inst.pinnedPopoverId) {
      inst.hideAllPopovers();
    }
  }, 150);
}

export function hudInstanceHandleCapsuleClick(inst, capsule, event) {
  event?.stopPropagation?.();
  const id = capsule.getAttribute('data-capsule-id');
  if (!id) return;
  if (inst.hoverEnterTimer) {
    clearTimeout(inst.hoverEnterTimer);
    inst.hoverEnterTimer = null;
  }
  if (inst.pinnedPopoverId === id) {
    inst.pinnedPopoverId = null;
    inst.hideAllPopovers();
  } else {
    inst.pinnedPopoverId = id;
    inst.showPopover(id);
  }
}

export function hudInstanceHandleCapsuleKeydown(inst, capsule, event) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    inst.handleCapsuleClick(capsule, event);
  } else if (event.key === 'Escape') {
    inst.pinnedPopoverId = null;
    inst.hideAllPopovers();
  }
}

export function hudInstanceHandleGlobalPointerDown(inst, event) {
  if (!inst.activePopoverId && !inst.pinnedPopoverId) return;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (inst.host && path.includes(inst.host)) return;
  inst.pinnedPopoverId = null;
  inst.hideAllPopovers();
}

export function hudInstanceHandleGlobalKeyDown(inst, event) {
  if (event.key === 'Escape' && (inst.activePopoverId || inst.pinnedPopoverId)) {
    inst.pinnedPopoverId = null;
    inst.hideAllPopovers();
  }
}

export function hudInstanceShowPopover(inst, id) {
  if (!inst.shadow) return;
  if (inst.onPopoverOpen) {
    try {
      inst.onPopoverOpen(inst.paneSlotId);
    } catch {}
  }
  inst.activePopoverId = id;
  const capsules = inst.getShadowCapsules();
  capsules.forEach((cap) => {
    const capId = cap.getAttribute('data-capsule-id');
    const match = capId === id;
    const isPinned = Boolean(inst.pinnedPopoverId && capId === inst.pinnedPopoverId);
    cap.setAttribute('aria-expanded', match ? 'true' : 'false');
    cap.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
    if (cap.classList) {
      if (match) cap.classList.add('is-active');
      else cap.classList.remove('is-active');
      if (isPinned) cap.classList.add('is-pinned');
      else cap.classList.remove('is-pinned');
    }
  });

  const popovers = inst.getShadowPopovers();
  popovers.forEach((pop) => {
    const popId = pop.getAttribute('data-popover-id');
    const match = popId === id;
    const isPinned = Boolean(inst.pinnedPopoverId && popId === inst.pinnedPopoverId);
    if (pop.classList) {
      if (isPinned) pop.classList.add('is-pinned');
      else pop.classList.remove('is-pinned');
    }
    if (match) {
      pop.removeAttribute('hidden');
      try {
        if (typeof pop.showPopover === 'function') {
          pop.showPopover();
        }
      } catch {}
    } else {
      try {
        if (typeof pop.hidePopover === 'function') {
          pop.hidePopover();
        }
      } catch {}
      if (pop.classList) pop.classList.remove('is-visible');
      pop.setAttribute('hidden', '');
    }
  });

  // 先在未激活过渡态完成定位与祖先包含块校准，触发一次布局后再附加 is-visible 以保留 130ms 入场过渡动画
  inst.repositionActivePopover(true);
  const activePop = inst.getShadowEl(`#hud-popover-${id}`);
  if (activePop && activePop.classList) {
    void activePop.offsetWidth;
    activePop.classList.add('is-visible');
  }
}

export function hudInstanceResolvePopoverWidth(inst, id) {
  if (id === 'context') {
    return inst.contextPopoverNeedsWideLayout
      ? HUD_INSTANCE_POPOVER_WIDTHS.contextWide
      : HUD_INSTANCE_POPOVER_WIDTHS.context;
  }
  return HUD_INSTANCE_POPOVER_WIDTHS[id] || 296;
}

export function hudInstanceSyncPopoverScrollCue(popover, inner) {
  if (!popover?.classList || !inner) return;
  const scrollH = typeof inner.scrollHeight === 'number' ? inner.scrollHeight : 0;
  const clientH = typeof inner.clientHeight === 'number' ? inner.clientHeight : 0;
  const scrollTop = typeof inner.scrollTop === 'number' ? inner.scrollTop : 0;
  if (scrollH > clientH + 2 && scrollTop + clientH < scrollH - 2) {
    popover.classList.add('is-scrollable');
  } else {
    popover.classList.remove('is-scrollable');
  }
}

export function hudInstanceRepositionActivePopover(inst, force = false) {
  if (!inst.shadow || !inst.activePopoverId) return;
  const id = inst.activePopoverId;
  const capsule = inst.getShadowEl(`.capsule[data-capsule-id="${id}"]`);
  const popover = inst.getShadowEl(`#hud-popover-${id}`);
  const arrow = inst.getShadowEl(`#arrow-${id}`);
  if (!capsule || !popover) return;

  const standardWidth = inst.resolvePopoverWidth(id);
  const calcFn =
    typeof computeUpwardPopoverPosition === 'function'
      ? computeUpwardPopoverPosition
      : globalThis.__GRAVITYBOX_HUD_POPOVER__?.computeUpwardPopoverPosition;
  const applyFn =
    typeof applyPopoverGeometry === 'function'
      ? applyPopoverGeometry
      : globalThis.__GRAVITYBOX_HUD_POPOVER__?.applyPopoverGeometry;

  if (typeof calcFn === 'function') {
    // 5-01: 先依据分栏约束计算实际目标宽度并同步 .is-narrow，再用该受限宽度测量内容高度，
    // 避免先把 popover.style.width 覆写为 standardWidth 后又因命中几何缓存而残留溢出。
    const initialPos = calcFn(capsule, standardWidth, 195, 12, 8, 12);
    const targetWidth =
      initialPos && typeof initialPos.width === 'number' && initialPos.width > 0
        ? initialPos.width
        : standardWidth;
    if (popover.style && popover.style.width !== `${targetWidth}px`) {
      popover.style.width = `${targetWidth}px`;
    }
    if (targetWidth <= 230) {
      popover.classList?.add?.('is-narrow');
    } else {
      popover.classList?.remove?.('is-narrow');
    }
    const inner = inst.getShadowEl(`#hud-popover-${id} .hud-popover-inner`);
    const innerHeight = typeof inner?.scrollHeight === 'number' && inner.scrollHeight > 40 ? inner.scrollHeight : 0;
    const rawHeight = innerHeight || (typeof popover.scrollHeight === 'number' && popover.scrollHeight > 40 ? popover.scrollHeight : 0);
    const measuredHeight = rawHeight > 40 ? Math.min(rawHeight, 480) : 195;
    const pos = calcFn(capsule, standardWidth, measuredHeight, 12, 8, 12);
    if (typeof applyFn === 'function') {
      applyFn(popover, arrow, pos, { force });
    }
    inst.syncPopoverScrollCue(popover, inner);
  }
}

export function hudInstanceHideAllPopovers(inst) {
  if (inst.hoverEnterTimer) {
    clearTimeout(inst.hoverEnterTimer);
    inst.hoverEnterTimer = null;
  }
  if (inst.hoverLeaveTimer) {
    clearTimeout(inst.hoverLeaveTimer);
    inst.hoverLeaveTimer = null;
  }
  inst.activePopoverId = null;
  inst.pinnedPopoverId = null;
  if (!inst.shadow || typeof inst.shadow.querySelectorAll !== 'function') return;
  const resetGeoFn =
    typeof resetPopoverGeometryCache === 'function'
      ? resetPopoverGeometryCache
      : globalThis.__GRAVITYBOX_HUD_POPOVER__?.resetPopoverGeometryCache;
  const capsules = inst.getShadowCapsules();
  capsules.forEach((cap) => {
    cap.setAttribute('aria-expanded', 'false');
    cap.setAttribute('aria-pressed', 'false');
    if (cap.classList) cap.classList.remove('is-active', 'is-pinned');
  });
  const popovers = inst.getShadowPopovers();
  popovers.forEach((pop) => {
    try {
      if (typeof pop.hidePopover === 'function') {
        pop.hidePopover();
      }
    } catch {}
    if (typeof resetGeoFn === 'function') {
      resetGeoFn(pop);
    }
    if (pop.classList) pop.classList.remove('is-visible', 'is-scrollable', 'is-pinned');
    pop.setAttribute('hidden', '');
  });
}

export function hudInstanceCleanupListeners(inst) {
  inst.stopTurnClock();
  if (inst.scrollRepositionRaf) {
    const win = typeof window !== 'undefined' ? window : globalThis.window;
    try {
      win?.cancelAnimationFrame?.(inst.scrollRepositionRaf);
    } catch {}
    inst.scrollRepositionRaf = 0;
  }
  if (inst.hoverEnterTimer) {
    clearTimeout(inst.hoverEnterTimer);
    inst.hoverEnterTimer = null;
  }
  if (inst.hoverLeaveTimer) {
    clearTimeout(inst.hoverLeaveTimer);
    inst.hoverLeaveTimer = null;
  }
  if (inst.abortController) {
    inst.abortController.abort();
    inst.abortController = null;
  }
  if (inst.resizeObserver) {
    inst.resizeObserver.disconnect();
    inst.resizeObserver = null;
  }
}
