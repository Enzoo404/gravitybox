import {
  TRANSLATABLE_ATTRS,
  UI_SELECTOR,
  UI_SELECTOR_WITHOUT_REGION,
} from './engine-protection-rules.js';
import {
  engineFormatWarningFor,
  engineInferKind,
  engineIsValidUiText,
  engineIsValidTemplateText,
} from './engine-translation-core.js';
import { engineVisibleUi } from './engine-ui-helpers.js';

/**
 * Antigravity 运行时未译采集、覆盖率审计与语言切换批处理模块。
 * 在经典 IIFE 中位于 engine.js 之前加载。
 */

export function createEngineAuditAndCollector({
  conservative,
  normalize,
  nodeSlots,
  activeNodes,
  observed,
  inlineGroups,
  inlineGroupContainers,
  unsupportedInlineGroupReasons,
  getLanguageMode,
  setLanguageMode,
  getRouteExcluded,
  restrictedAdaptiveRoute,
  nextScanCount,
  recordMaxSliceMs,
  setLastCollectionTruncated,
  getDictionary,
  getCustomTemplateRules,
  getTemplateRules,
  entryFor,
  isBrandName,
  scopeRoute,
  scopeKey,
  inSystemSettings,
  isDialogPromptParagraph,
  userNamed,
  attributeAllowed,
  blocked,
  eligible,
  hasUiContext,
  pluginDescription,
  refreshProjectNames,
  inlineGroupFor,
  isInlineGroupContainer,
  compositePromptGroup,
  groupDisplayedTemplate,
  groupTemplate,
  invalidateInlineGroup,
  getValue,
  setValue,
  translatable,
  syncElementLocFlag,
}) {
  let auditKeys = null;
  let auditExpires = 0;
  const auditTrail = new Map();

  function auditRecord(original, current, el, kind, matches = []) {
    if (!auditKeys || Date.now() > auditExpires) { auditKeys = null; return; }
    if (auditTrail.size >= 5000 || !engineVisibleUi(el)) return;
    const candidates = matches.length ? matches : [original];
    const route = scopeRoute(el);
    for (const item of candidates) {
      const key = auditKeys.get(normalize(item));
      if (!key) continue;
      const state = getLanguageMode() === 'zh' && normalize(current) !== normalize(original) ? 'verified' : 'untranslated';
      auditTrail.set(route + '\n' + key, { route, key, state, kind });
    }
  }

  function startAudit(knownKeys = []) {
    auditKeys = new Map(
      [...knownKeys, ...getCustomTemplateRules().map(r => r.key), ...getTemplateRules().map(r => r.key)]
        .filter(k => typeof k === 'string')
        .map(k => [normalize(k), k])
    );
    auditExpires = Date.now() + 15 * 60 * 1000;
    auditTrail.clear();
    return { expiresAt: new Date(auditExpires).toISOString() };
  }

  function stopAudit() {
    auditKeys = null;
    auditTrail.clear();
    return { active: false };
  }

  function clearAudit() {
    auditKeys = null;
    auditTrail.clear();
  }

  function collectUntranslated(options = {}) {
    if (getLanguageMode() === 'en' || getRouteExcluded() || restrictedAdaptiveRoute()) return [];
    const budgetMs = options?.fullScan ? Infinity : 12;
    const collectStarted = performance.now();
    setLastCollectionTruncated(false);
    const rows = new Map();
    const scan = nextScanCount();
    const dictionary = getDictionary();
    refreshProjectNames(scan);
    const add = (raw, el, kind, attribute = undefined, template = false, layoutWarning = undefined) => {
      if (template && conservative && !inSystemSettings(el, scan)) return;
      if (conservative && !attribute && !template && !isDialogPromptParagraph(el) && !el?.closest('button,[role="button"],[role="tab"],[role="menuitem"],[role="tooltip"],label,h1,h2,h3,h4,[data-select-popup],[role="menu"],[role="listbox"],[role="option"]') && !inSystemSettings(el, scan)) return;
      const valid = template ? engineIsValidTemplateText(raw, normalize) : engineIsValidUiText(raw, normalize);
      if (rows.size >= 500 || !engineVisibleUi(el) || userNamed(el) || (attribute ? !attributeAllowed(el, attribute) : blocked(el, scan) || (!template && !hasUiContext(el, UI_SELECTOR, UI_SELECTOR_WITHOUT_REGION) && !inSystemSettings(el, scan) && !isDialogPromptParagraph(el))) || pluginDescription(el) || !valid) return;
      const key = normalize(raw), route = scopeRoute(el);
      if (isBrandName(key)) return;
      /* An unsupported inline layout is still a candidate even when the dictionary holds an
         unusable translation: the user needs it listed to supply an in-order one. */
      if (!layoutWarning && (entryFor(key) !== undefined || dictionary.entries[scopeKey(key, kind, route)] !== undefined)) return;
      const warning = engineFormatWarningFor(raw);
      rows.set(scopeKey(key, kind, route), {
        key,
        kind,
        route,
        source: 'runtime-ui',
        ...(warning ? { formatWarning: warning } : {}),
        ...(layoutWarning ? { layoutWarning } : {}),
      });
    };
    collectRoots: for (const root of observed) {
      if (performance.now() - collectStarted > budgetMs) { setLastCollectionTruncated(true); break; }
      if (root !== document && !root.host?.isConnected) continue;
      const walker = document.createTreeWalker(root === document ? (document.body || document.documentElement) : root, NodeFilter.SHOW_TEXT);
      let visited = 0;
      const handledGroups = new Set();
      while (walker.nextNode() && rows.size < 500 && ++visited < 15000) {
        if (performance.now() - collectStarted > budgetMs) { setLastCollectionTruncated(true); break collectRoots; }
        const n = walker.currentNode;
        /* J04: report one whole-sentence key for an inline group instead of its fragments. */
        const group = inlineGroupFor(n, scan);
        if (group) {
          if (!handledGroups.has(group)) {
            handledGroups.add(group);
            const comp = !isInlineGroupContainer(group, scan) ? compositePromptGroup(group, scan) : null;
            const displayed = comp ? comp.displayedTemplate : groupDisplayedTemplate(group);
            const rawTpl = comp ? comp.rawTemplate : groupTemplate(group).rawTemplate;
            const hasChinese = /[\u3400-\u9fff]/.test(displayed), hasEnglish = /[a-zA-Z]{2,}/.test(displayed);
            /* Fully translated groups are not candidates. A mixed group (some fragments already
               translated individually by the dictionary) is offered as its whole English template
               so one re-translation can replace the fragment mix. */
            const layoutWarning = unsupportedInlineGroupReasons.get(group);
            if (hasChinese && hasEnglish) add(rawTpl, group, engineInferKind(group), undefined, true, layoutWarning);
            else if (!hasChinese) add(displayed, group, engineInferKind(group), undefined, true, layoutWarning);
          }
          continue;
        }
        add(n.textContent, n.parentElement, engineInferKind(n.parentElement));
      }
      for (const el of root.querySelectorAll('[title],[aria-label],[placeholder],[data-tooltip]')) {
        if (performance.now() - collectStarted > budgetMs) { setLastCollectionTruncated(true); break collectRoots; }
        for (const attr of TRANSLATABLE_ATTRS) if (el.hasAttribute(attr) && attributeAllowed(el, attr)) add(el.getAttribute(attr), el, attr === 'placeholder' ? 'placeholder' : engineInferKind(el), attr);
      }
    }
    recordMaxSliceMs(performance.now() - collectStarted);
    return [...rows.values()];
  }

  function auditUi(knownKeys = []) {
    const languageMode = getLanguageMode();
    const routeExcluded = getRouteExcluded();
    if (languageMode === 'en' || routeExcluded) {
      return { observations: [], unmatchedCount: 0, protectedCount: 0, languageMode: 'en', intentionalEnglish: languageMode === 'en', routeExcluded };
    }
    // Only return catalogued UI strings. Unknown text is counted, never copied out of the page.
    const auditStarted = performance.now();
    const dictionary = getDictionary();
    const known = new Map(
      [...knownKeys, ...getCustomTemplateRules().map(r => r.key), ...getTemplateRules().map(r => r.key)]
        .filter(k => typeof k === 'string')
        .map(k => [normalize(k), k])
    );
    const observations = new Map();
    let unmatchedCount = 0;
    let protectedCount = 0;
    let visited = 0;
    let truncated = false;
    const scan = nextScanCount();
    refreshProjectNames(scan);
    const record = (key, state, kind) => {
      if (observations.get(key)?.state !== 'untranslated') observations.set(key, { key, state, kind });
    };
    auditRoots: for (const root of observed) {
      if (performance.now() - auditStarted > 80) { truncated = true; break; }
      if (root !== document && !root.host?.isConnected) continue;
      const walker = document.createTreeWalker(root === document ? (document.body || document.documentElement) : root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        if (++visited > 50000 || performance.now() - auditStarted > 80) { truncated = true; break auditRoots; }
        const node = walker.currentNode, el = node.parentElement;
        if (!el || !node.textContent?.trim()) continue;
        if (blocked(el, scan)) { protectedCount++; continue; }
        if (!eligible(el, scan) || !engineVisibleUi(el)) continue;
        const slot = nodeSlots.get(node)?.get('');
        const original = normalize(slot?.original ?? node.textContent), current = normalize(node.textContent);
        const matches = slot?.dictionaryVersion === dictionary.version ? slot.matchedKeys ?? [] : [];
        if (matches.length) {
          const groupOk = !slot.group || inlineGroups.get(slot.group)?.every(n => n.nodeValue === nodeSlots.get(n)?.get('')?.last);
          for (const match of matches) if (known.has(normalize(match))) record(known.get(normalize(match)), languageMode === 'zh' && current === normalize(slot.last) && groupOk ? 'verified' : 'untranslated', slot.group ? 'template' : engineInferKind(el));
          continue;
        }
        const key = known.get(original);
        if (key) record(key, current !== original && /[\u3400-\u9fff]/.test(current) ? 'verified' : 'untranslated', engineInferKind(el));
        else if (/^Worked for\s+(\d+.*)$/i.test(original)) record('Worked for {duration}', current !== original && /[\u3400-\u9fff]/.test(current) ? 'verified' : 'untranslated', 'template');
        else if (/^Resets in (?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/.test(original)) record('Resets in {duration}', current !== original ? 'verified' : 'untranslated', 'template');
        else if (/^(?:(?:\d+[smhd]|Weekly|Daily))\s+limit,\s*resets\s+in\s+(?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i.test(original)) record('{window} limit, resets in {duration}', current !== original ? 'verified' : 'untranslated', 'template');
        else if (engineIsValidUiText(current, normalize)) unmatchedCount++;
      }
      for (const el of root.querySelectorAll('[title],[aria-label],[placeholder],[data-tooltip]')) {
        if (++visited > 50000 || performance.now() - auditStarted > 80) { truncated = true; break auditRoots; }
        if (!engineVisibleUi(el)) continue;
        for (const attr of TRANSLATABLE_ATTRS) {
          if (!el.hasAttribute(attr) || !attributeAllowed(el, attr)) continue;
          const current = normalize(el.getAttribute(attr));
          const attributeSlot = nodeSlots.get(el)?.get(attr);
          const original = normalize(attributeSlot?.original ?? current), key = known.get(original);
          if (attributeSlot?.dictionaryVersion === dictionary.version && attributeSlot.matchedKeys?.length) {
            for (const match of attributeSlot.matchedKeys) if (known.has(normalize(match))) record(known.get(normalize(match)), languageMode === 'zh' && current === normalize(attributeSlot.last) ? 'verified' : 'untranslated', 'attribute');
            continue;
          }
          if (key) record(key, current !== original && /[\u3400-\u9fff]/.test(current) ? 'verified' : 'untranslated', 'attribute');
        }
      }
      if (truncated) break;
    }
    const recent = [...auditTrail.values()];
    auditTrail.clear();
    recordMaxSliceMs(performance.now() - auditStarted);
    return { observations: [...observations.values()], recent, unmatchedCount, protectedCount, truncated, auditActive: !!auditKeys && Date.now() < auditExpires };
  }

  function toggleLanguage(mode) {
    const next = mode || (getLanguageMode() === 'zh' ? 'en' : 'zh');
    setLanguageMode(next);
    const scan = nextScanCount();
    refreshProjectNames(scan);
    for (const groupEl of [...inlineGroupContainers]) {
      if (!groupEl.isConnected) { inlineGroupContainers.delete(groupEl); continue; }
      if (!eligible(groupEl, scan)) invalidateInlineGroup(groupEl);
    }
    for (const node of [...activeNodes]) {
      if (!node.isConnected) { activeNodes.delete(node); continue; }
      const slots = nodeSlots.get(node);
      if (!slots) { activeNodes.delete(node); continue; }
      for (const [attr, slot] of [...slots]) {
        const current = getValue(node, attr);
        if (!translatable(node, attr, scan)) {
          if (current === slot.last) setValue(node, attr, slot.original);
          slots.delete(attr);
          if (!slots.size) activeNodes.delete(node);
          syncElementLocFlag(attr ? node : node.parentElement);
          if (slot.group) syncElementLocFlag(slot.group);
          continue;
        }
        if (next === 'en') {
          if (current === slot.last) setValue(node, attr, slot.original);
        } else {
          if (current === slot.original) setValue(node, attr, slot.last);
        }
        syncElementLocFlag(attr ? node : node.parentElement);
        if (slot.group) syncElementLocFlag(slot.group);
      }
    }
    try { globalThis.__gravityboxLanguageChanged?.(next); } catch {}
    try { globalThis.__GRAVITYBOX_HUD_V1__?.setLanguage?.(next); } catch {}
    return { mode: next, activeNodes: activeNodes.size, groups: inlineGroupContainers.size };
  }

  return {
    auditRecord,
    startAudit,
    stopAudit,
    clearAudit,
    collectUntranslated,
    auditUi,
    toggleLanguage,
  };
}
