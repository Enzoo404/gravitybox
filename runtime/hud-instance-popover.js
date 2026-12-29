import { computeUpwardPopoverPosition, applyPopoverGeometry, resetPopoverGeometryCache } from './hud-popover.js';

/**
 * HudInstance Popover 交互与定位模块：胶囊悬停/点击固定、全局关闭与向上浮层定位。
 * 统一使用 hudInstance* 前缀，在经典 IIFE 中位于 hud-instance.js 之前加载。
 */

const HUD_INSTANCE_POPOVER_WIDTHS = {
  session: 296,
  tokens: 296,
  context: 296,
  contextWide: 344,
};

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
      initialPos && typeof initialPos.width === 'number' && initialPos.width > 0 ? initialPos.width : standardWidth;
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
    const rawHeight =
      innerHeight || (typeof popover.scrollHeight === 'number' && popover.scrollHeight > 40 ? popover.scrollHeight : 0);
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
