import { durationText } from './hud-metric-format.js';
import { computeContextProgressColor } from './hud-color-theme.js';
import {
  isRawNumber,
  formatDetailCompactNumber,
  formatBarCompactCount,
  formatPopoverPercent,
  formatConciseStageModelName,
  escapeHudHtml,
} from './hud-format.js';

/**
 * HUD Shadow DOM 骨架模板、多模型上下文阶段列表与降级态渲染模块。
 */

export function buildHudShellHtml({ locale, t: rawT }) {
  /** @type {(key: string, params?: Record<string, unknown>) => string} */
  const t = (key, params) => escapeHudHtml(rawT(key, params));
  const zeroDur = escapeHudHtml(durationText(0, locale));
  return `
      <div class="hud-container" id="hud-toolbar" role="toolbar" aria-label="${t('toolbarLabel')}">
        <div class="hud-dock-surface">
          <!-- 分段 1: 会话与执行耗时 (移除原生 title 提示，杜绝遮挡上浮卡片) -->
          <button type="button" class="capsule capsule-session" data-capsule-id="session" aria-haspopup="dialog" aria-expanded="false" aria-label="${t('capsuleSessionLabel')}">
            <span class="hud-status-dot" aria-hidden="true"></span>
            <span class="capsule-text" id="hud-txt-session">
              <span class="hud-turns">${t('turnsUnit', { count: 0 })}</span><span class="hud-turn-dur"><span class="hud-turn-dot">· </span><span class="hud-turn-text">${t('turnCompactDefault')}</span></span><span class="hud-speed"> · —</span><span class="hud-subagent-tag" hidden><span class="hud-subagent-sep" aria-hidden="true"></span><svg class="hud-subagent-icon" viewBox="0 0 12 12" aria-hidden="true"><circle cx="3" cy="3" r="1.5" fill="currentColor"/><circle cx="9.2" cy="3.8" r="1.35" fill="currentColor"/><circle cx="9.2" cy="8.8" r="1.35" fill="currentColor"/><path d="M4.3 3.2H5.8C6.5 3.2 7 3.7 7 4.4M5.8 3.2V7.6C5.8 8.3 6.3 8.8 7 8.8H7.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="hud-subagent-count"></span></span>
            </span>
          </button>

          <span class="hud-seg-sep" aria-hidden="true"></span>

          <!-- 分段 2: 累计 Token 账本 (移除原生 title 提示，杜绝遮挡上浮卡片) -->
          <button type="button" class="capsule capsule-tokens" data-capsule-id="tokens" aria-haspopup="dialog" aria-expanded="false" aria-label="${t('capsuleTokensLabel')}">
            <svg class="capsule-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 1.2L9.9 6.1L14.8 8L9.9 9.9L8 14.8L6.1 9.9L1.2 8L6.1 6.1L8 1.2Z" fill="currentColor"/>
            </svg>
            <span class="capsule-text" id="hud-txt-tokens">
              <span class="hud-tok-total">0 tok</span><span class="hud-tok-cache"><span class="hud-cache-dot"> · </span><span class="hud-cache-prefix">${t('cachePrefix')}</span><span class="hud-cache-label">${t('cacheLabel')}</span><span class="hud-cache-space"> </span><span class="hud-cache-val">0%</span></span>
            </span>
          </button>

          <span class="hud-seg-sep" aria-hidden="true"></span>

          <!-- 分段 3: 当前上下文实况 (左侧显示当前展示模型的上下文压缩次数徽章，0 次隐藏，>=1 次显示；多模型/Orchestrator 时显示模型短标) -->
          <button type="button" class="capsule capsule-context" data-capsule-id="context" aria-haspopup="dialog" aria-expanded="false" aria-label="${t('capsuleContextLabel')}">
            <span class="hud-compaction-badge" id="hud-compaction-badge" hidden></span>
            <span class="hud-ctx-model-tag" id="hud-ctx-model-tag" hidden><span class="hud-ctx-model-full" id="hud-ctx-model-full"></span><span class="hud-ctx-model-short" id="hud-ctx-model-short"></span></span>
            <svg class="capsule-donut" viewBox="0 0 56 8" preserveAspectRatio="none" aria-hidden="true">
              <rect x="0.5" y="1.5" width="55" height="5" rx="2.5" fill="var(--hud-progress-track)" stroke="var(--hud-divider)" stroke-width="0.6"/>
              <rect id="hud-meter-fill" x="1" y="2" width="0" height="4" rx="2" fill="var(--hud-seg-sys-color)"/>
            </svg>
            <span class="capsule-text" id="hud-txt-context">0%</span>
          </button>
        </div>
      </div>

      <!-- 向上展开详情卡片 1: 会话统计 -->
      <div class="hud-popover" id="hud-popover-session" data-popover-id="session" popover="manual" role="dialog" aria-label="${t('popoverSessionAria')}" hidden>
        <div class="hud-popover-inner">
          <div class="hud-popover-header">
            <span class="hud-popover-title">
              <span class="hud-status-dot" aria-hidden="true"></span>
              <span id="pop-session-title">${t('popSessionTitle')}</span>
            </span>
            <span class="hud-popover-badge" id="pop-session-badge">${t('popSessionBadge', { turns: 0, steps: 0 })}</span>
          </div>
          <div class="hud-popover-divider"></div>
          <div class="hud-popover-grid">
            <div class="hud-popover-row">
              <span class="hud-popover-label" id="lbl-model-dur">${t('lblModelDur')}</span>
              <span class="hud-popover-val" id="val-model-dur">${zeroDur}</span>
            </div>
            <div class="hud-popover-row">
              <span class="hud-popover-label" id="lbl-tool-dur">${t('lblToolDur')}</span>
              <span class="hud-popover-val" id="val-tool-dur">${zeroDur}</span>
            </div>
            <div class="hud-popover-row">
              <span class="hud-popover-label" id="lbl-ttft">${t('lblTtft')}</span>
              <span class="hud-popover-val" id="val-ttft">—</span>
            </div>
            <div class="hud-popover-row">
              <span class="hud-popover-label" id="lbl-tps">${t('lblTps')}</span>
              <span class="hud-popover-val" id="val-tps">—</span>
            </div>
          </div>
          <div class="hud-popover-divider-dashed" aria-hidden="true"></div>
          <div class="hud-popover-grid">
            <div class="hud-popover-row" id="row-turn-dur">
              <span class="hud-popover-label" id="lbl-turn-dur">${t('lblTurnDur')}</span>
              <span class="hud-popover-val" id="val-turn-dur">${zeroDur}</span>
            </div>
            <div class="hud-popover-row" id="row-ttft-latest">
              <span class="hud-popover-label" id="lbl-ttft-latest">${t('lblTtftLatest')}</span>
              <span class="hud-popover-val" id="val-ttft-latest">—</span>
            </div>
            <div class="hud-popover-row" id="row-tps-latest">
              <span class="hud-popover-label" id="lbl-tps-latest">${t('lblTpsLatest')}</span>
              <span class="hud-popover-val" id="val-tps-latest">—</span>
            </div>
            <div class="hud-popover-row" id="row-subagent-status" hidden>
              <span class="hud-popover-label" id="lbl-subagent-status">${t('lblSubagentStatus')}</span>
              <span class="hud-popover-val" id="val-subagent-status">—</span>
            </div>
          </div>
          <div class="hud-popover-status-note" id="hud-session-status-note" hidden></div>
        </div>
        <div class="hud-popover-arrow" id="arrow-session">
          <svg viewBox="0 0 14 6" aria-hidden="true">
            <path d="M0 0 L7 6 L14 0 Z" fill="var(--hud-popover-bg)" stroke="none"/>
            <path d="M0.5 0 L7 5.5 L13.5 0" fill="none" stroke="var(--hud-popover-border)" stroke-width="1" stroke-linejoin="round"/>
          </svg>
        </div>
      </div>

      <!-- 向上展开详情卡片 2: Token 用量 -->
      <div class="hud-popover" id="hud-popover-tokens" data-popover-id="tokens" popover="manual" role="dialog" aria-label="${t('popoverTokensAria')}" hidden>
        <div class="hud-popover-inner">
          <div class="hud-popover-header">
            <span class="hud-popover-title">
              <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" style="color:var(--hud-accent-blue)">
                <path d="M8 1.2L9.9 6.1L14.8 8L9.9 9.9L8 14.8L6.1 9.9L1.2 8L6.1 6.1L8 1.2Z" fill="currentColor"/>
              </svg>
              <span id="pop-tokens-title">${t('popTokensTitle')}</span>
            </span>
            <span class="hud-popover-badge" id="pop-tokens-badge">0 tok</span>
          </div>
          <div class="hud-popover-divider"></div>
          <div class="hud-popover-grid">
            <div class="hud-popover-row">
              <span class="hud-popover-label" id="lbl-cache-hit">${t('lblCacheHit')}</span>
              <span class="hud-popover-val" id="val-cache-hit">0%</span>
            </div>
            <div class="hud-popover-row">
              <span class="hud-popover-label" id="lbl-uncached-in">${t('lblUncachedIn')}</span>
              <span class="hud-popover-val" id="val-uncached-in">0 tok</span>
            </div>
            <div class="hud-popover-row">
              <span class="hud-popover-label" id="lbl-cached-read">${t('lblCachedRead')}</span>
              <span class="hud-popover-val" id="val-cached-read">0 tok</span>
            </div>
            <div class="hud-popover-row" id="row-cache-write" hidden>
              <span class="hud-popover-label" id="lbl-cache-write">${t('lblCacheWrite')}</span>
              <span class="hud-popover-val" id="val-cache-write">0 tok</span>
            </div>
            <div class="hud-popover-row">
              <span class="hud-popover-label" id="lbl-output-tok">${t('lblOutputTok')}</span>
              <span class="hud-popover-val" id="val-output-tok">0 tok</span>
            </div>
            <div class="hud-popover-row" id="row-reasoning-tok" hidden>
              <span class="hud-popover-label" id="lbl-reasoning-tok">${t('lblReasoningTok')}</span>
              <span class="hud-popover-val" id="val-reasoning-tok">0 / 0 tok</span>
            </div>
          </div>
          <div class="hud-popover-divider-dashed" aria-hidden="true"></div>
          <div class="hud-popover-grid">
            <div class="hud-popover-row" id="row-est-cost">
              <span class="hud-popover-label" id="lbl-est-cost">${t('lblEstCost')}</span>
              <span class="hud-popover-val" id="val-est-cost">—</span>
            </div>
            <div class="hud-popover-row" id="row-cache-saved">
              <span class="hud-popover-label" id="lbl-cache-saved">${t('lblCacheSaved')}</span>
              <span class="hud-popover-val" id="val-cache-saved">—</span>
            </div>
          </div>
        </div>
        <div class="hud-popover-arrow" id="arrow-tokens">
          <svg viewBox="0 0 14 6" aria-hidden="true">
            <path d="M0 0 L7 6 L14 0 Z" fill="var(--hud-popover-bg)" stroke="none"/>
            <path d="M0.5 0 L7 5.5 L13.5 0" fill="none" stroke="var(--hud-popover-border)" stroke-width="1" stroke-linejoin="round"/>
          </svg>
        </div>
      </div>

      <!-- 向上展开详情卡片 3: 当前上下文实况 -->
      <div class="hud-popover" id="hud-popover-context" data-popover-id="context" popover="manual" role="dialog" aria-label="${t('popoverContextAria')}" hidden>
        <div class="hud-popover-inner">
          <div class="hud-popover-header">
            <span class="hud-popover-title">
              <span class="hud-popover-title-regular" id="pop-ctx-prefix">${t('popCtxPrefix')}</span>
              <span class="hud-role-badge" id="pop-ctx-role" hidden></span>
              <span class="hud-popover-title-strong" id="pop-ctx-pct">0%</span>
            </span>
            <span class="hud-popover-badge-muted" id="pop-ctx-capacity">— / —</span>
          </div>
          <div class="hud-progress-track" id="pop-ctx-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="hud-progress-seg hud-seg-sys" id="seg-sys" style="width: 0%"></div>
            <div class="hud-progress-seg hud-seg-tool" id="seg-tool" style="width: 0%"></div>
            <div class="hud-progress-seg hud-seg-msg" id="seg-msg" style="width: 0%"></div>
          </div>
          <div class="hud-popover-grid">
            <div class="hud-popover-row">
              <span class="hud-popover-label">
                <span class="hud-legend-dot" style="background-color: var(--hud-seg-sys-color)"></span>
                <span id="lbl-seg-sys">${t('lblSegSys')}</span>
              </span>
              <span class="hud-popover-val" id="val-seg-sys">0 tok</span>
            </div>
            <div class="hud-popover-row">
              <span class="hud-popover-label">
                <span class="hud-legend-dot" style="background-color: var(--hud-seg-tool-color)"></span>
                <span id="lbl-seg-tool">${t('lblSegTool')}</span>
              </span>
              <span class="hud-popover-val" id="val-seg-tool">0 tok</span>
            </div>
            <div class="hud-popover-row">
              <span class="hud-popover-label">
                <span id="lbl-seg-msg">${t('lblSegMsg')}</span>
              </span>
              <span class="hud-popover-val" id="val-seg-msg">0 tok</span>
            </div>
            <div class="hud-popover-row" id="row-ctx-step-cache">
              <span class="hud-popover-label" id="lbl-ctx-step-cache">${t('lblCtxStepCache')}</span>
              <span class="hud-popover-val" id="val-ctx-step-cache">—</span>
            </div>
          </div>
          <div class="hud-popover-divider-dashed" id="divider-ctx-summary" aria-hidden="true"></div>
          <div class="hud-popover-grid">
            <div class="hud-popover-row" id="row-ctx-peak">
              <span class="hud-popover-label" id="lbl-ctx-peak">${t('lblCtxPeak')}</span>
              <span class="hud-popover-val" id="val-ctx-peak">0 tok</span>
            </div>
            <div class="hud-popover-row" id="row-ctx-compactions">
              <span class="hud-popover-label" id="lbl-ctx-compactions">${t('lblCtxCompactions')}</span>
              <span class="hud-popover-val" id="val-ctx-compactions">—</span>
            </div>
            <div class="hud-popover-row" id="row-ctx-model">
              <span class="hud-popover-label" id="lbl-ctx-model">${t('lblCtxModel')}</span>
              <span class="hud-popover-val" id="val-ctx-model">—</span>
            </div>
          </div>
          <div class="hud-ctx-stages-wrap" id="hud-ctx-stages-wrap" hidden>
            <div class="hud-ctx-stages-divider" aria-hidden="true"></div>
            <div class="hud-ctx-stages-title" id="lbl-ctx-stages"></div>
            <div class="hud-ctx-stages-list" id="hud-ctx-stages-list"></div>
          </div>
        </div>
        <div class="hud-popover-arrow" id="arrow-context">
          <svg viewBox="0 0 14 6" aria-hidden="true">
            <path d="M0 0 L7 6 L14 0 Z" fill="var(--hud-popover-bg)" stroke="none"/>
            <path d="M0.5 0 L7 5.5 L13.5 0" fill="none" stroke="var(--hud-popover-border)" stroke-width="1" stroke-linejoin="round"/>
          </svg>
        </div>
      </div>
      <span id="hud-theme-probe" class="hud-theme-probe" aria-hidden="true"></span>
    `;
}

export function syncSubagentTagDom({ getShadowEl, isRunning, activeSubagentsBar = '1', activeSubagents = 1 }) {
  const subagentTagEl = getShadowEl('#hud-txt-session .hud-subagent-tag');
  if (!subagentTagEl) return;
  const sepEl =
    getShadowEl('#hud-txt-session .hud-subagent-sep') ||
    subagentTagEl.querySelector?.('.hud-subagent-sep') ||
    null;
  const countEl =
    getShadowEl('#hud-txt-session .hud-subagent-count') ||
    subagentTagEl.querySelector?.('.hud-subagent-count') ||
    null;
  if (isRunning) {
    subagentTagEl.removeAttribute?.('hidden');
    subagentTagEl.setAttribute?.('data-subagent-active', 'true');
    subagentTagEl.setAttribute?.('data-subagent-count', String(activeSubagents));
    if (sepEl && sepEl.textContent !== ' · ') sepEl.textContent = ' · ';
    if (countEl) {
      const nextCount = activeSubagents > 1 ? String(activeSubagentsBar) : '';
      if (countEl.textContent !== nextCount) countEl.textContent = nextCount;
    } else {
      const fallbackGlyph = activeSubagents > 1 ? ` · ⑂${activeSubagentsBar}` : ' · ⑂';
      if (subagentTagEl.textContent !== fallbackGlyph) subagentTagEl.textContent = fallbackGlyph;
    }
  } else {
    subagentTagEl.setAttribute?.('hidden', '');
    subagentTagEl.removeAttribute?.('data-subagent-active');
    subagentTagEl.removeAttribute?.('data-subagent-count');
    if (sepEl && sepEl.textContent !== '') sepEl.textContent = '';
    if (countEl) {
      if (countEl.textContent !== '') countEl.textContent = '';
    } else if (subagentTagEl.textContent !== '') {
      subagentTagEl.textContent = '';
    }
  }
}

export function buildSessionReadoutAria({ getShadowEl, t, subagentRunning = false, activeSubagents = 1 }) {
  const turnsTxt = (getShadowEl('#hud-txt-session .hud-turns')?.textContent || '').trim();
  const turnDurTxt = (getShadowEl('#hud-txt-session .hud-turn-dur')?.textContent || '').replace(/\s+/g, ' ').trim();
  const speedTxt = (getShadowEl('#hud-txt-session .hud-speed')?.textContent || '').replace(/\s+/g, ' ').trim();
  const baseReadout = `${turnsTxt}${turnsTxt && turnDurTxt ? ' ' : ''}${turnDurTxt}${speedTxt ? ` ${speedTxt}` : ''}`
    .replace(/\s+/g, ' ')
    .trim();
  if (!subagentRunning) return baseReadout;
  const countBar = formatBarCompactCount(Math.max(1, activeSubagents));
  const subAria =
    activeSubagents > 1
      ? t('subagentTagPlural', { count: countBar })
      : t('subagentTagSingle');
  return `${baseReadout}${subAria}`.replace(/\s+/g, ' ').trim();
}

export function renderModelStagesListInto({ listEl, host, stages, isDark, locale, t }) {
  if (!listEl) return;
  if (!Array.isArray(stages) || stages.length === 0) {
    if (listEl.__gbStagesSig === '') return;
    listEl.__gbStagesSig = '';
    if (typeof listEl.replaceChildren === 'function') listEl.replaceChildren();
    listEl.textContent = '';
    return;
  }
  const sigParts = [`${isDark ? 1 : 0}|${locale || ''}`];
  for (const s of stages) {
    if (!s || typeof s !== 'object') continue;
    sigParts.push(
      `${s.role || ''}|${s.shortLabel || ''}|${s.modelId || ''}|${s.modelDisplayName || ''}|${s.hasUsageData === true ? 1 : 0}|${s.isActive ? 1 : 0}|${Math.round((Number(s.usedRatio) || 0) * 1000)}|${s.usedTokensCompact || ''}|${s.capacityCompact || ''}|${s.usedTokens || 0}|${s.peakContextTokens || 0}|${s.compactionCount || 0}`
    );
  }
  const nextSig = sigParts.join('\x1f');
  if (listEl.__gbStagesSig === nextSig) return;
  listEl.__gbStagesSig = nextSig;
  const doc =
    listEl.ownerDocument ||
    host?.ownerDocument ||
    (typeof document !== 'undefined' && typeof document.createElement === 'function' ? document : null);
  const useDomNodes = Boolean(
    doc && typeof doc.createElement === 'function' && typeof listEl.replaceChildren === 'function'
  );
  const nodes = [];
  const htmlParts = [];

  for (const stage of stages) {
    if (!stage || typeof stage !== 'object') continue;
    const isPending = stage.hasUsageData !== true;
    const isActive = Boolean(stage.isActive);
    const rawStageShort = String(stage.shortLabel || '').trim();
    const hasNamedStageShort =
      Boolean(rawStageShort) && rawStageShort !== 'pending' && rawStageShort !== 'unknown' && rawStageShort !== '—';
    const shortModel = hasNamedStageShort
      ? rawStageShort
      : String(stage.modelDisplayName || stage.modelId || '—');
    const hasRoleBadge =
      hasNamedStageShort && (stage.role === 'planner' || stage.role === 'executor');
    const roleBadgeText = hasRoleBadge
      ? stage.role === 'planner'
        ? t('stageRolePlannerBadge')
        : t('stageRoleExecutorBadge')
      : '';
    const stageTitle =
      stage.role === 'planner'
        ? !hasNamedStageShort
          ? (locale === 'en' ? 'Plan Stage' : '规划阶段')
          : shortModel
        : stage.role === 'executor'
        ? !hasNamedStageShort
          ? t('stageRoleExecutorPending')
          : shortModel
        : formatConciseStageModelName(stage.modelDisplayName || shortModel);

    let valText;
    let ratioClamped = 0;
    if (isPending) {
      valText = t('stagePending');
    } else {
      const rawRatio = Number(stage.usedRatio) || 0;
      ratioClamped = Math.min(1.0, Math.max(0, rawRatio));
      const prefix = stage.isFallbackCapacity ? '~' : '';
      const pct = `${prefix}${formatPopoverPercent(rawRatio, stage.usedRatioFormatted)}`;
      const usedStr = isRawNumber(stage.usedTokens)
        ? formatDetailCompactNumber(stage.usedTokens)
        : String(stage.usedTokensCompact || '0').replace(/\s*tok$/i, '');
      const capStr =
        isRawNumber(stage.capacityTokens) && stage.capacityTokens > 0
          ? `${stage.isFallbackCapacity ? '~' : ''}${formatDetailCompactNumber(stage.capacityTokens)}`
          : '—';
      valText = `${pct} · ${usedStr} / ${capStr}`;
    }

    const barWidthPct = isPending ? 0 : Number((ratioClamped * 100).toFixed(2));
    const barColor = computeContextProgressColor(ratioClamped, isDark);
    const stageCompCount = Math.max(0, Math.floor(Number(stage.compactionCount) || 0));
    const stageCompTier =
      stageCompCount >= 3 ? 'danger' : stageCompCount === 2 ? 'warn' : stageCompCount === 1 ? 'low' : '';
    const stageCompText = stageCompCount >= 1 ? formatBarCompactCount(stageCompCount) : '';
    const stageCompAria =
      stageCompCount === 1
        ? t('compactionAriaOnce')
        : stageCompCount > 1
        ? t('compactionAria', { count: formatDetailCompactNumber(stageCompCount) })
        : '';
    const itemClasses = [
      'hud-stage-item',
      isActive ? 'is-active' : '',
      isPending ? 'is-pending' : '',
    ]
      .filter(Boolean)
      .join(' ');

    if (useDomNodes) {
      const item = doc.createElement('div');
      item.className = itemClasses;
      if (stage.slotKey) item.setAttribute('data-stage-slot', String(stage.slotKey));
      if (stageCompCount >= 1) item.setAttribute('data-stage-compactions', String(stageCompCount));

      const head = doc.createElement('div');
      head.className = 'hud-stage-head';

      const nameEl = doc.createElement('span');
      nameEl.className = 'hud-stage-name';

      const dot = doc.createElement('span');
      dot.className = 'hud-stage-dot';
      dot.setAttribute('aria-hidden', 'true');
      nameEl.appendChild(dot);

      const labelSpan = doc.createElement('span');
      labelSpan.className = 'hud-stage-label';
      labelSpan.textContent = stageTitle;
      nameEl.appendChild(labelSpan);

      if (hasRoleBadge) {
        const roleBadge = doc.createElement('span');
        roleBadge.className = `hud-role-badge is-role-${stage.role}`;
        roleBadge.textContent = roleBadgeText;
        nameEl.appendChild(roleBadge);
      }

      if (isActive) {
        const badge = doc.createElement('span');
        badge.className = 'hud-stage-badge';
        badge.textContent = t('stageActiveBadge');
        nameEl.appendChild(badge);
      }

      if (stageCompCount >= 1 && stageCompTier) {
        const compBadge = doc.createElement('span');
        compBadge.className = `hud-stage-compaction is-compaction-${stageCompTier}`;
        compBadge.setAttribute('data-compaction-tier', stageCompTier);
        if (stageCompAria) compBadge.setAttribute('aria-label', stageCompAria);
        compBadge.textContent = stageCompText;
        nameEl.appendChild(compBadge);
      }

      const valEl = doc.createElement('span');
      valEl.className = 'hud-stage-val';
      valEl.textContent = valText;

      head.appendChild(nameEl);
      head.appendChild(valEl);

      const track = doc.createElement('div');
      track.className = 'hud-stage-bar-track';

      const fill = doc.createElement('div');
      fill.className = 'hud-stage-bar-fill';
      fill.setAttribute('data-stage-ratio', String(ratioClamped));
      fill.style.width = `${barWidthPct}%`;
      fill.style.backgroundColor = barColor;

      track.appendChild(fill);
      item.appendChild(head);
      item.appendChild(track);
      nodes.push(item);
    } else {
      const roleBadgeHtml = hasRoleBadge
        ? `<span class="hud-role-badge is-role-${escapeHudHtml(stage.role)}">${escapeHudHtml(roleBadgeText)}</span>`
        : '';
      const badgeHtml = isActive
        ? `<span class="hud-stage-badge">${escapeHudHtml(t('stageActiveBadge'))}</span>`
        : '';
      const compAriaAttr = stageCompAria ? ` aria-label="${escapeHudHtml(stageCompAria)}"` : '';
      const compBadgeHtml =
        stageCompCount >= 1 && stageCompTier
          ? `<span class="hud-stage-compaction is-compaction-${stageCompTier}" data-compaction-tier="${stageCompTier}"${compAriaAttr}>${escapeHudHtml(stageCompText)}</span>`
          : '';
      const slotAttr = stage.slotKey ? ` data-stage-slot="${escapeHudHtml(String(stage.slotKey))}"` : '';
      const compAttr = stageCompCount >= 1 ? ` data-stage-compactions="${stageCompCount}"` : '';
      htmlParts.push(
        `<div class="${itemClasses}"${slotAttr}${compAttr}>` +
          `<div class="hud-stage-head">` +
            `<span class="hud-stage-name"><span class="hud-stage-dot" aria-hidden="true"></span><span class="hud-stage-label">${escapeHudHtml(stageTitle)}</span>${roleBadgeHtml}${badgeHtml}${compBadgeHtml}</span>` +
            `<span class="hud-stage-val">${escapeHudHtml(valText)}</span>` +
          `</div>` +
          `<div class="hud-stage-bar-track"><div class="hud-stage-bar-fill" data-stage-ratio="${ratioClamped}" style="width:${barWidthPct}%;background-color:${barColor}"></div></div>` +
        `</div>`
      );
    }
  }

  if (useDomNodes) {
    listEl.replaceChildren(...nodes);
  } else {
    listEl.innerHTML = htmlParts.join('');
  }
}

export function renderUnavailableOrRemoteFallback({
  inst,
  metrics,
  locale,
  unavailable,
  isRemoteUnbridged,
  isWorkingNow,
  liveElapsedSec,
  isDark,
  q,
  setElText,
  setTxt,
  ctxCapsule,
  modelTagEl,
  modelFullEl,
  modelShortEl,
  stagesWrapEl,
  stagesListEl,
  modelRow,
  compactionsRow,
  capSession,
  capTokens,
  capContext,
  popContext,
}) {
  if (unavailable) {
    inst.contextPopoverNeedsWideLayout = false;
    popContext?.setAttribute?.('data-layout-width', 'compact');
    const isLoad = metrics.availability === 'loading';
    const isNewConv = metrics.conversationId === 'default';
    const sessionEmptyLabel = isLoad
      ? inst.t('statusLoading')
      : isNewConv
      ? inst.t('statusNewChat')
      : inst.t('statusNoData');
    const stateLabel = isLoad ? inst.t('statusLoading') : inst.t('dataUnavailableAria');
    const sep = locale === 'en' ? ': ' : '：';
    if (capSession) {
      capSession.setAttribute('aria-label', `${inst.t('capsuleSessionLabel')}${sep}${sessionEmptyLabel}`);
    }
    if (capTokens) {
      capTokens.setAttribute('aria-label', `${inst.t('capsuleTokensLabel')}${sep}${stateLabel}`);
    }
    if (capContext) {
      capContext.setAttribute('aria-label', `${inst.t('capsuleContextLabel')}${sep}${stateLabel}`);
    }
    setTxt('#hud-txt-session .hud-turns', '');
    inst.setTurnDurationText(sessionEmptyLabel, false);
    setTxt('#hud-txt-session .hud-speed', '');
    q('#val-tps-latest')?.removeAttribute('hidden');
    ctxCapsule?.classList?.remove('has-model-tag');
    modelTagEl?.setAttribute('hidden', '');
    setElText(modelFullEl, '');
    setElText(modelShortEl, '');
    stagesWrapEl?.setAttribute('hidden', '');
    inst.renderModelStagesList(stagesListEl, [], isDark);
    modelRow?.removeAttribute('hidden');
    compactionsRow?.removeAttribute('hidden');
    for (const sel of ['#hud-txt-tokens .hud-tok-total','#hud-txt-tokens .hud-cache-val','#hud-txt-context','#pop-session-badge','#pop-tokens-badge','#val-cache-hit','#val-uncached-in','#val-cached-read','#val-output-tok','#val-est-cost','#val-cache-saved','#val-model-dur','#val-tool-dur','#val-ttft','#val-tps','#val-ttft-latest','#val-tps-latest','#val-turn-dur','#val-ctx-step-cache','#val-ctx-peak','#val-ctx-compactions']) setTxt(sel, '—');
  } else if (isRemoteUnbridged) {
    const isPrivacyMasked = metrics.privacyMaskAccounts === true;
    const rawMaskIndex = Number(metrics.remoteHostMaskIndex);
    const hasMaskIndex = Number.isInteger(rawMaskIndex) && rawMaskIndex > 0;
    const cleanHost = typeof metrics.remoteHostLabel === 'string' ? metrics.remoteHostLabel.trim() : '';
    const hostLabel = isPrivacyMasked
      ? hasMaskIndex
        ? inst.t('remoteHostMasked', { index: rawMaskIndex })
        : inst.t('remoteHostFallback')
      : cleanHost
        ? inst.t('remoteHostBadge', { host: cleanHost })
        : inst.t('remoteHostFallback');
    const observedSec =
      isWorkingNow || (liveElapsedSec !== null && liveElapsedSec > 0)
        ? Math.max(0, Number(liveElapsedSec || 0))
        : 0;
    const hasObservedDur = isWorkingNow || observedSec > 0;
    const durText = hasObservedDur
      ? inst.t('remoteObservedDur', { dur: inst.formatBareCompactDuration(observedSec) })
      : inst.t('statusRemoteUnbridged');
    const sep = locale === 'en' ? ': ' : '：';
    if (capSession) {
      capSession.setAttribute('aria-label', `${inst.t('capsuleSessionLabel')}${sep}${hostLabel} · ${durText}`);
    }
    if (capTokens) {
      capTokens.setAttribute('aria-label', `${inst.t('capsuleTokensLabel')}${sep}${inst.t('dataUnavailableAria')}`);
    }
    if (capContext) {
      capContext.setAttribute('aria-label', `${inst.t('capsuleContextLabel')}${sep}${inst.t('dataUnavailableAria')}`);
    }
    setTxt('#hud-txt-session .hud-turns', `${hostLabel} `);
    inst.setTurnDurationText(durText, true);
    setTxt('#hud-txt-session .hud-speed', '');
    q('#val-tps-latest')?.removeAttribute('hidden');
    ctxCapsule?.classList?.remove('has-model-tag');
    modelTagEl?.setAttribute('hidden', '');
    setElText(modelFullEl, '');
    setElText(modelShortEl, '');
    stagesWrapEl?.setAttribute('hidden', '');
    inst.renderModelStagesList(stagesListEl, [], isDark);
    modelRow?.removeAttribute('hidden');
    compactionsRow?.removeAttribute('hidden');
    for (const sel of ['#hud-txt-tokens .hud-tok-total','#hud-txt-tokens .hud-cache-val','#hud-txt-context','#pop-session-badge','#pop-tokens-badge','#val-cache-hit','#val-uncached-in','#val-cached-read','#val-output-tok','#val-est-cost','#val-cache-saved','#val-model-dur','#val-tool-dur','#val-ttft','#val-tps','#val-ttft-latest','#val-tps-latest','#val-ctx-step-cache','#val-ctx-peak','#val-ctx-compactions']) setTxt(sel, '—');
    setTxt('#val-turn-dur', hasObservedDur ? durationText(observedSec, locale) : '—');
  }
}
