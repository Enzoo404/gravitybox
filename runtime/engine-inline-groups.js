import { INLINE_TAGS } from './engine-protection-rules.js';
import { ENGINE_INLINE_LAYOUT_WARNING } from './engine-translation-core.js';

/**
 * Antigravity 运行时复合内联容器整句翻译模块 (Inline-Group Contextual Translation)。
 * 在经典 IIFE 中位于 engine.js 之前加载。
 */

export function createEngineInlineGroups({
  conservative,
  normalize,
  nodeSlots,
  activeNodes,
  waiting,
  inlineGroups,
  inlineGroupInlineElements,
  inlineGroupContainers,
  unsupportedInlineGroupReasons,
  unsupportedInlineGroupSet,
  eligible,
  blocked,
  inSystemSettings,
  inContentHostRegion,
  getDictionary,
  getLanguageMode,
  getLastMatchedKeys,
  translation,
  getValue,
  setValue,
  auditRecord,
  syncElementLocFlag,
}) {
  function isInlineTag(el) { return Boolean(el && INLINE_TAGS.has((el.tagName || '').toUpperCase())); }
  function isIconElement(el) { return Boolean(el && (el.tagName || '').toUpperCase() === 'SVG'); }

  function isInlineGroupContainer(el, scan = 0) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (!eligible(el, scan) || blocked(el, scan)) return false;
    if (el.closest?.('[data-testid="ssh-connect-error"],[data-testid="toast-notification"][data-notification-tag="ssh-connect-failed"]')
        && ((el.textContent || '').includes('\n') || el.querySelector?.('.font-mono'))) {
      return false;
    }
    const children = el.childNodes;
    if (children.length < 2 || children.length > 20) return false;
    let hasText = false;
    let hasInline = false;
    let allText = true;
    let allInlineIcons = true;
    let hasTextBeforeInline = false;
    let hasTextAfterInline = false;
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (c.nodeType === Node.TEXT_NODE) {
        if (normalize(c.nodeValue || '')) {
          hasText = true;
          if (!hasInline) hasTextBeforeInline = true;
          else hasTextAfterInline = true;
        }
      } else if (c.nodeType === Node.ELEMENT_NODE) {
        allText = false;
        if (!isInlineTag(c)) return false;
        if (c.querySelector('div, p, ul, ol, li, table, form, section, article')) return false;
        if (!isIconElement(c)) allInlineIcons = false;
        hasInline = true;
      } else {
        return false;
      }
    }
    if (hasInline && allInlineIcons && !(hasTextBeforeInline && hasTextAfterInline)) return false;
    return (hasText && hasInline) || (allText && children.length >= 2 && hasText);
  }

  function markInlineGroupUnsupported(el, reason = undefined) {
    unsupportedInlineGroupReasons.set(el, reason || ENGINE_INLINE_LAYOUT_WARNING);
    unsupportedInlineGroupSet.add(el);
    return true; /* handled: keep the complete English sentence, do not translate descendants */
  }

  function clearInlineGroupUnsupported(el) {
    unsupportedInlineGroupReasons.delete(el);
    unsupportedInlineGroupSet.delete(el);
  }

  function invalidateInlineGroup(el) {
    const nodes = inlineGroups.get(el);
    const inlineEls = inlineGroupInlineElements.get(el);
    inlineGroupContainers.delete(el);
    inlineGroupInlineElements.delete(el);
    clearInlineGroupUnsupported(el);
    if (nodes) {
      inlineGroups.delete(el);
      for (const node of nodes) {
        const slots = nodeSlots.get(node);
        const slot = slots?.get('');
        if (slot?.group !== el) continue;
        if (getValue(node, '') === slot.last) setValue(node, '', slot.original);
        slots.delete('');
        if (!slots.size) activeNodes.delete(node);
      }
    }
    if (inlineEls) {
      for (const inlineEl of inlineEls) {
        const walker = document.createTreeWalker(inlineEl, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const tNode = walker.currentNode;
          const tSlots = nodeSlots.get(tNode);
          const tSlot = tSlots?.get('');
          if (!tSlot || tSlot.group) continue;
          if (getValue(tNode, '') === tSlot.last) setValue(tNode, '', tSlot.original);
          tSlots.delete('');
          if (!tSlots.size) activeNodes.delete(tNode);
        }
        syncElementLocFlag(inlineEl);
      }
    }
    if (nodes || inlineEls) syncElementLocFlag(el);
  }

  /* J04 (conservative): the template is the element's direct children rendered as text runs plus
     {N} placeholders. Only a translation that can be laid out losslessly in place is applied:
     same placeholder multiset, identical placeholder order, and an existing text run for every
     non-empty translated segment. Reordered/missing/extra placeholders or a needed run without a
     DOM slot keep the COMPLETE English sentence (no partial translation, no plain-text fallback,
     links/buttons are never cleared and React-owned inline nodes are never moved); those groups are
     marked unsupported for review and are still collected as one whole-sentence key. */
  function groupTemplate(el) {
    const children = el.childNodes;
    let rawTemplate = '';
    const inlineElements = [];
    const slotsMap = new Map();
    let currentSlot = 0;
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (c.nodeType === Node.TEXT_NODE) {
        const slot = nodeSlots.get(c)?.get('');
        const origText = (slot && slot.original !== undefined) ? slot.original : (c.nodeValue || '');
        rawTemplate += origText;
        if (!slotsMap.has(currentSlot)) slotsMap.set(currentSlot, []);
        slotsMap.get(currentSlot).push({ node: c, original: origText });
      } else if (c.nodeType === Node.ELEMENT_NODE) {
        const idx = inlineElements.length;
        inlineElements.push(c);
        rawTemplate += `{${idx}}`;
        currentSlot = idx + 1;
      }
    }
    return { rawTemplate, inlineElements, slotsMap };
  }

  function groupDisplayedTemplate(el) {
    let raw = '';
    let index = 0;
    for (const c of el.childNodes) {
      if (c.nodeType === Node.TEXT_NODE) raw += c.nodeValue || '';
      else if (c.nodeType === Node.ELEMENT_NODE) { raw += `{${index}}`; index++; }
    }
    return raw;
  }

  function placeholderTokens(text) { return text.match(/\{\d+\}/g) ?? []; }

  function samePlaceholderSet(left, right) {
    if (left.length !== right.length) return false;
    const a = left.map(token => token.replace(/\D/g, '')).sort().join(',');
    const b = right.map(token => token.replace(/\D/g, '')).sort().join(',');
    return a === b;
  }

  function writeGroupSlot(node, el, zhVal, original, groupKeys) {
    let slots = nodeSlots.get(node);
    if (!slots) { slots = new Map(); nodeSlots.set(node, slots); }
    const prevOriginal = slots.get('')?.original;
    const finalOriginal = prevOriginal !== undefined ? prevOriginal : original;
    slots.set('', {
      original: finalOriginal,
      last: zhVal,
      group: el,
      groupParent: node.parentElement,
      matchedKeys: groupKeys,
      dictionaryVersion: getDictionary().version,
    });
    activeNodes.add(node);
    const targetVal = getLanguageMode() === 'en' ? finalOriginal : zhVal;
    if (node.nodeValue !== targetVal) setValue(node, '', targetVal);
  }

  function applyGroupSegments(el, segments, slotsMap, inlineElements, groupKeys, norm, zh, queue = waiting, trackInlineElements = false) {
    clearInlineGroupUnsupported(el);
    inlineGroups.set(el, [...slotsMap.values()].flat().map(item => item.node));
    if (trackInlineElements) inlineGroupInlineElements.set(el, [...inlineElements]);
    else inlineGroupInlineElements.delete(el);
    inlineGroupContainers.add(el);
    for (let s = 0; s <= inlineElements.length; s++) {
      const items = slotsMap.get(s) || [];
      const part = segments[s] !== undefined ? segments[s] : '';
      for (let k = 0; k < items.length; k++) writeGroupSlot(items[k].node, el, k === 0 ? part : '', items[k].original, groupKeys);
    }
    auditRecord(norm, zh, el, 'template', groupKeys);
    syncElementLocFlag(el);
    for (let i = inlineElements.length - 1; i >= 0; i--) queue.add(inlineElements[i]);
    return true;
  }

  function compositePromptGroup(el, scan = 0) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return null;
    if (!eligible(el, scan) || blocked(el, scan)) return null;
    const children = el.childNodes;
    if (children.length < 2 || children.length > 10) return null;
    let rawTemplate = '';
    let displayedTemplate = '';
    const inlineElements = [];
    const slotsMap = new Map();
    let currentSlot = 0;
    let seenSemantic = false;
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (c.nodeType === Node.TEXT_NODE) {
        if (normalize(c.nodeValue || '')) return null;
        continue;
      }
      if (c.nodeType !== Node.ELEMENT_NODE) return null;
      if (!seenSemantic && isIconElement(c)) continue;
      if (c.tagName === 'SPAN' && c.childElementCount === 0 && c.childNodes.length === 1 && c.firstChild.nodeType === Node.TEXT_NODE) {
        seenSemantic = true;
        const textNode = c.firstChild;
        const curText = textNode.nodeValue || '';
        const origText = nodeSlots.get(textNode)?.get('')?.original ?? curText;
        if (!normalize(origText)) return null;
        if (rawTemplate && !/\s$/.test(rawTemplate) && !/^\s/.test(origText)) rawTemplate += ' ';
        rawTemplate += origText;
        if (displayedTemplate && !/\s$/.test(displayedTemplate) && curText && !/^\s/.test(curText)) displayedTemplate += ' ';
        displayedTemplate += curText;
        if (!slotsMap.has(currentSlot)) slotsMap.set(currentSlot, []);
        slotsMap.get(currentSlot).push({ node: textNode, original: origText });
        continue;
      }
      if ((c.tagName === 'BUTTON' || c.tagName === 'A') && c.childElementCount === 0 && !blocked(c, scan)) {
        seenSemantic = true;
        const idx = inlineElements.length;
        if (idx > 0) return null;
        inlineElements.push(c);
        if (rawTemplate && !/\s$/.test(rawTemplate)) rawTemplate += ' ';
        rawTemplate += `{${idx}}`;
        if (displayedTemplate && !/\s$/.test(displayedTemplate)) displayedTemplate += ' ';
        displayedTemplate += `{${idx}}`;
        currentSlot = idx + 1;
        continue;
      }
      return null;
    }
    if (!inlineElements.length || !(slotsMap.get(0)?.length) || !(slotsMap.get(1)?.length)) return null;
    return { rawTemplate, displayedTemplate, inlineElements, slotsMap };
  }

  function inlineGroupFor(node, scan) {
    const parent = node.parentElement;
    if (!parent) return null;
    if (isInlineTag(parent) || parent.tagName === 'BUTTON') {
      const outer = parent.parentElement;
      if (outer && (isInlineGroupContainer(outer, scan) || compositePromptGroup(outer, scan))) return outer;
    }
    return (isInlineGroupContainer(parent, scan) || compositePromptGroup(parent, scan)) ? parent : null;
  }

  function validateInlineSegments(norm, zh, slotsMap) {
    const normPlaceholders = placeholderTokens(norm), zhPlaceholders = placeholderTokens(zh);
    if (!samePlaceholderSet(zhPlaceholders, normPlaceholders)) return null;
    if (zhPlaceholders.join() !== normPlaceholders.join()) return null;
    const segments = zh.split(/\{\d+\}/);
    if (segments.some((part, index) => part && (slotsMap.get(index)?.length ?? 0) === 0)) return null;
    return segments;
  }

  function invalidateRecordedGroupIfStale(el) {
    const recorded = inlineGroups.get(el);
    if (recorded?.some(node => {
      const slot = nodeSlots.get(node)?.get('');
      return !slot || slot.group !== el || slot.groupParent !== node.parentElement || (getValue(node, '') !== slot.last && getValue(node, '') !== slot.original);
    })) invalidateInlineGroup(el);
  }

  function mapZhTerminalPunct(ch) {
    if (ch === '.') return '。';
    if (ch === '?') return '？';
    if (ch === '!') return '！';
    return '';
  }

  function translateInlineGroupText(norm, el) {
    const direct = translation(norm, el);
    if (direct !== norm && /[\u3400-\u9fff]/.test(direct)) {
      return { zh: direct, keys: [...getLastMatchedKeys()] };
    }
    // Trailing standalone placeholder(s) after a complete sentence (e.g. "Main sentence. {0}.")
    const trailingMatch = norm.match(/^([\s\S]+?[.?!])(\s*)((?:\{\d+\})+)([.?!])?$/);
    if (trailingMatch) {
      const [, prefix, sep, tailPh, tailPunct] = trailingMatch;
      const prefixZh = translation(prefix, el);
      const prefixKeys = [...getLastMatchedKeys()];
      if (
        prefixZh !== prefix &&
        /[\u3400-\u9fff]/.test(prefixZh) &&
        placeholderTokens(prefixZh).join(',') === placeholderTokens(prefix).join(',')
      ) {
        const mappedPunct = tailPunct ? mapZhTerminalPunct(tailPunct) : '';
        return { zh: `${prefixZh}${sep ? ' ' : ''}${tailPh}${mappedPunct}`, keys: prefixKeys };
      }
    }
    // Atomic sentence-level split: only accept if every sentence translates cleanly with preserved placeholders.
    const sentences = norm.split(/(?<=[.?!])\s+/);
    if (sentences.length < 2) return null;
    const translatedParts = [];
    const collectedKeys = [];
    let hasTranslatedProse = false;
    for (const rawSentence of sentences) {
      const sentence = normalize(rawSentence);
      if (!sentence) continue;
      const purePh = sentence.match(/^((?:\{\d+\})+)([.?!])?$/);
      if (purePh) {
        translatedParts.push(`${purePh[1]}${purePh[2] ? mapZhTerminalPunct(purePh[2]) : ''}`);
        continue;
      }
      const partZh = translation(sentence, el);
      const partKeys = [...getLastMatchedKeys()];
      if (
        partZh === sentence ||
        !/[\u3400-\u9fff]/.test(partZh) ||
        placeholderTokens(partZh).join(',') !== placeholderTokens(sentence).join(',')
      ) {
        return null;
      }
      hasTranslatedProse = true;
      translatedParts.push(partZh);
      for (const k of partKeys) if (!collectedKeys.includes(k)) collectedKeys.push(k);
    }
    if (!hasTranslatedProse || !translatedParts.length) return null;
    let combined = translatedParts[0];
    for (let i = 1; i < translatedParts.length; i++) {
      const prev = combined;
      const next = translatedParts[i];
      const needSpace = /\{\d+\}$/.test(prev) || /^\{\d+\}/.test(next);
      combined += (needSpace ? ' ' : '') + next;
    }
    return { zh: combined, keys: collectedKeys };
  }

  function tryTranslateInlineGroup(el, scan = 0, queue = waiting) {
    if (conservative && !inSystemSettings(el, scan) && !el.closest(inContentHostRegion(el) ? '[data-testid*="empty"],[data-testid*="sidecar"],[data-testid*="modal"],[data-testid*="card"]' : '[data-testid*="empty"],[data-testid*="sidecar"],[data-testid*="modal"],[data-testid*="card"],[role="region"]')) return false;
    const standard = isInlineGroupContainer(el, scan);
    if (!standard) {
      const composite = compositePromptGroup(el, scan);
      if (!composite) {
        if (inlineGroups.has(el)) invalidateInlineGroup(el);
        clearInlineGroupUnsupported(el);
        return false;
      }
      invalidateRecordedGroupIfStale(el);
      const norm = normalize(composite.rawTemplate);
      if (!norm) return false;
      const resolved = translateInlineGroupText(norm, el);
      if (!resolved) {
        if (inlineGroups.has(el)) invalidateInlineGroup(el);
        clearInlineGroupUnsupported(el);
        return true;
      }
      const { zh, keys: groupKeys } = resolved;
      const segments = validateInlineSegments(norm, zh, composite.slotsMap);
      if (!segments) {
        if (inlineGroups.has(el)) invalidateInlineGroup(el);
        return markInlineGroupUnsupported(el);
      }
      return applyGroupSegments(el, segments, composite.slotsMap, composite.inlineElements, groupKeys, norm, zh, queue, true);
    }
    invalidateRecordedGroupIfStale(el);
    const { rawTemplate, inlineElements, slotsMap } = groupTemplate(el);
    const norm = normalize(rawTemplate);
    if (!norm) return false;
    const resolved = translateInlineGroupText(norm, el);
    if (!resolved) { clearInlineGroupUnsupported(el); return false; }
    const { zh, keys: groupKeys } = resolved;
    if (!inlineElements.length) {
      const items = slotsMap.get(0) || [];
      if (items.length <= 1) return false;
      clearInlineGroupUnsupported(el);
      inlineGroups.set(el, items.map(item => item.node));
      inlineGroupContainers.add(el);
      for (let k = 0; k < items.length; k++) writeGroupSlot(items[k].node, el, k === 0 ? zh : '', items[k].original, groupKeys);
      auditRecord(norm, zh, el, 'template', groupKeys);
      syncElementLocFlag(el);
      return true;
    }
    /* Conservative J04 correction: never rearrange React-owned inline nodes and never move inline
       text into a plain-text run. Only a same-order translation whose non-empty runs all own an
       existing text slot is applied in place; everything else keeps the complete English sentence
       (no fragment half-translation, links/buttons untouched) and is marked unsupported/review. */
    const segments = validateInlineSegments(norm, zh, slotsMap);
    if (!segments) return markInlineGroupUnsupported(el);
    return applyGroupSegments(el, segments, slotsMap, inlineElements, groupKeys, norm, zh, queue);
  }

  function refreshInlineGroup(el, scan) {
    const translated = el.isConnected && tryTranslateInlineGroup(el, scan);
    const reason = unsupportedInlineGroupReasons.get(el);
    // Keep a valid old translation until the new runs can be committed in this same task.
    // Removed/unsafe translations still restore complete English and retain their review marker.
    if (!translated || reason) {
      invalidateInlineGroup(el);
      if (reason) markInlineGroupUnsupported(el, reason);
    }
  }

  return {
    isInlineGroupContainer,
    invalidateInlineGroup,
    groupTemplate,
    groupDisplayedTemplate,
    inlineGroupFor,
    compositePromptGroup,
    tryTranslateInlineGroup,
    refreshInlineGroup,
  };
}
