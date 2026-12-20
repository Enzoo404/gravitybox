import {
  MODEL_GROUP_LABEL,
} from './engine-protection-rules.js';
import {
  compileDeclarativeTemplateRules,
  formatDuration,
  PERMISSION_PRESET_LABELS,
  PERMISSION_PRESET_SUBTITLES,
  buildTemplateIndex,
} from './engine-template-rules-core.js';
import { createEngineTemplateRules } from './engine-template-rules.js';

/**
 * Antigravity 运行时翻译内核：词典索引、上下文作用域查找、模板匹配与 SSH 报错翻译。
 * 在经典 IIFE 中位于 engine.js 之前加载。
 */

/* J04 disclosure: templates only understand {0}/{1}… placeholders. printf-style (%s/%d/…) and
   ICU plural/select messages are not recognised (the runtime substitutes the number before the
   engine can match), so callers/UI can state that explicitly instead of silently missing them. */
export const ENGINE_TEMPLATE_CAPABILITIES = {
  schema: 1,
  placeholders: {
    supported: ['{N}'],
    inlineGroup: {
      supported: 'same placeholder order, every non-empty translated run has an existing text slot (safe in-place mapping; links keep their visible text and interaction)',
      unsupported: 'placeholder reorder, placeholder set mismatch, or a non-empty run without a DOM text slot: the complete English sentence is kept (never partially translated, links/buttons are never cleared) and reported as unsupported/review for an in-order dictionary translation',
      collection: 'unsupported/ungrouped inline sentences are still collected as one whole-sentence key'
    }
  },
  unsupported: ['%s', '%d', '%i', '%u', 'icu-plural', 'inline-group-placeholder-reorder', 'inline-group-missing-slot'],
  note: '仅识别 {0}/{1}… 内联占位符。%s/%d 等 printf 占位与 ICU plural/select 文案不会被模板翻译（运行时数字无法匹配）；内联句只应用“顺序一致且每个非空译文段都有现成文本槽”的译文，重排/缺槽/占位符不一致时保留完整英文并标记 unsupported，需在词典中按原占位顺序提供译文。'
};

const ENGINE_FORMAT_WARNING = '占位符仅支持 {N}；%s/%d 与 ICU plural 不会被模板翻译';
export const ENGINE_INLINE_LAYOUT_WARNING = '内联占位符无法安全映射（语序重排/缺少对应文本槽/占位符集合不一致）：已保留完整英文，请在词典中按原占位顺序提供译文';

export function engineFormatWarningFor(text) {
  return (/%[sdifu]/.test(text) || /\{[A-Za-z_][\w]*\s*,\s*(?:plural|select|selectordinal|number|date|time)\s*,/.test(text)) ? ENGINE_FORMAT_WARNING : undefined;
}

export function engineInferKind(el) {
  if (!el || typeof el.closest !== 'function') return 'label';
  if (el.closest('button, [role="button"]')) return 'button';
  if (el.closest('[role="tab"]')) return 'tab';
  if (el.closest('[role="menuitem"], .monaco-menu-item')) return 'menuitem';
  if (el.closest('[role="tooltip"], [data-tooltip], [title]')) return 'tooltip';
  if (el.closest('h1, h2, h3, h4, h5, h6')) return 'heading';
  if (el.closest('label')) return 'label';
  if (el.closest('[role="option"], option')) return 'option';
  if (el.closest('[data-sonner-toast], [role="alert"], [role="status"]')) return 'toast';
  return 'label';
}

export function engineIsValidUiText(raw, normalize) {
  if (!raw || typeof raw !== 'string') return false;
  const text = normalize(raw);
  if (text.length < 2 || text.length > 400) return false;
  if (!/[a-zA-Z]{2,}/.test(text)) return false;
  if (/[\u3400-\u9fff]/.test(text)) return false;
  if (/(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:^|\s)(?:\/|~\/|[A-Za-z]:\\)|\b(?:sk-|AIza)[A-Za-z0-9_-]{12,})/.test(text)) return false;
  if (/^\d+[\w\s.-]*$/.test(text)) return false;
  if (/\[(?:calc|\d+|min|max|var|rgba?)[^\]]*\]/.test(text)) return false;
  if (/^\d+px\s+solid/i.test(text) || /^rgba?\(/i.test(text) || /cubic-bezier/i.test(text)) return false;
  if (/^system-ui,|^ui-monospace,/.test(text) || /^translate[XY]\(/.test(text)) return false;
  if (/^(?:grid-rows-|opacity-|scale-|max-h-|max-w-|min-w-|h-|w-|p-|bg-|border)/.test(text) && /-|:/.test(text)) return false;
  if (/^EDITION_\d+_TEST_ONLY$/.test(text) || /^Optional(?:Double|Int)?\.empty\(\)$/.test(text)) return false;
  if (/^(?:Alt|Ctrl|Cmd|Command|Option|Shift)\+[\w.]+$/i.test(text)) return false;
  if (/^[a-z-]+(?::[a-z-]+)*\s+[a-z-]+/.test(text) && /-|:/.test(text)) return false;
  return true;
}

/* J04: whole-sentence keys from inline groups are longer than a label and legitimately contain
   {N} placeholders; they still must not carry URLs/emails/paths/secrets or Chinese. */
export function engineIsValidTemplateText(raw, normalize) {
  if (!raw || typeof raw !== 'string') return false;
  const text = normalize(raw);
  if (text.length < 4 || text.length > 400) return false;
  if (!/[a-zA-Z]{2,}/.test(text)) return false;
  if (/[\u3400-\u9fff]/.test(text)) return false;
  if (/(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:^|\s)(?:\/|~\/|[A-Za-z]:\\)|\b(?:sk-|AIza)[A-Za-z0-9_-]{12,})/.test(text)) return false;
  return true;
}

export function createEngineTranslationCore({
  initialDictionary,
  conservative,
  normalize,
  lower,
  foldKey,
  isBrandName,
  scopeRoute,
  scopeKey,
  pluginDescription,
  isRelativeTimeBadge,
  isElapsedDurationNode,
}) {
  let dictionary = initialDictionary;
  let foldedMap = new Map();
  let customTemplateRules = [];
  let lastMatchedKeys = [];

  function rebuildIndex(dict) {
    dictionary = dict;
    foldedMap = new Map();
    customTemplateRules = compileDeclarativeTemplateRules(dict?.templateRules);
    if (!dict?.entries) return;
    for (const [k, v] of Object.entries(dict.entries)) {
      if (k.startsWith('@ui:')) continue;
      const f = foldKey(k);
      if (!foldedMap.has(f)) foldedMap.set(f, v);
    }
  }
  rebuildIndex(initialDictionary);

  /* Dictionary keys are matched case-insensitively via pre-compiled foldedMap in O(1) time,
     except standalone all-lowercase identifiers which must match explicitly to prevent file/branch
     names from colliding with capitalized UI labels. */
  const SINGLE_LOWER_IDENT_RE = /^[a-z][a-z0-9_-]*$/;
  function entryFor(key) {
    const entries = dictionary.entries;
    if (Object.hasOwn(entries, key)) return entries[key];
    if (SINGLE_LOWER_IDENT_RE.test(key)) return undefined;
    return foldedMap.get(foldKey(key));
  }

  function nestedLabel(name) {
    return isBrandName(name) ? name : (entryFor(name) || name);
  }

  function isDefaultPresetBadgeElement(el, scopeRoot) {
    if (!el) return false;
    const parentBadge = el.parentElement && el.parentElement !== scopeRoot ? el.parentElement : null;
    const parentBadgeText = parentBadge ? lower(normalize(parentBadge.textContent || '')) : '';
    const hasBadgeSvg =
      Boolean(el.querySelector?.('svg')) ||
      Boolean(parentBadge && (parentBadgeText === 'default' || parentBadgeText === '默认') && parentBadge.querySelector?.('svg'));
    if (hasBadgeSvg && !el.closest?.('button[aria-label*="Agent permissions preset" i],button[aria-label*="智能体权限预设"]')) {
      return true;
    }
    if (!scopeRoot?.querySelectorAll) return false;
    const firstTitleMatch = [...scopeRoot.querySelectorAll('*')].find((node) => {
      if (!node || node.tagName === 'svg' || node.closest?.('svg')) return false;
      if (node.childElementCount > 0) return false;
      const t = lower(normalize(node.textContent || ''));
      return t === 'default' || t === '按需询问';
    });
    return Boolean(firstTitleMatch && firstTitleMatch !== el && !el.contains(firstTitleMatch));
  }

  function resolvePermissionPresetLabel(key, el) {
    if (!el) return undefined;
    const lowerKey = lower(key);
    if (!Object.prototype.hasOwnProperty.call(PERMISSION_PRESET_LABELS, lowerKey)) return undefined;
    if (lowerKey === 'autonomous') return undefined;

    const ariaPresetContainer = el.closest?.('[aria-label*="Agent permissions preset" i],[aria-label*="智能体权限预设"]');
    const row = el.closest?.('[role="menuitem"],[role="option"],button,li,[role="listitem"]');
    if (lowerKey === 'default' && isDefaultPresetBadgeElement(el, row || ariaPresetContainer)) {
      return undefined;
    }

    if (ariaPresetContainer) {
      return PERMISSION_PRESET_LABELS[lowerKey];
    }

    if (!row) return undefined;

    const rowText = normalize(row.textContent || '');
    const menuContainer = row.closest?.('[role="menu"],[role="listbox"],[data-select-popup]');
    const containerText = normalize(menuContainer?.textContent || '');
    const inPresetContext =
      (menuContainer && /(?:Local Permissions|本地权限|Permission Presets?|Permissions Presets?|权限预设|Security Presets?|安全预设)/i.test(containerText)) ||
      PERMISSION_PRESET_SUBTITLES.some((s) => rowText.includes(s));
    if (!inPresetContext) return undefined;

    if (lowerKey === 'default') {
      const isDefaultPresetRow =
        rowText.includes('Ask before sensitive operations') ||
        rowText.includes('执行敏感操作前询问');
      if (!isDefaultPresetRow) return undefined;
      if (isDefaultPresetBadgeElement(el, row)) return undefined;
    }

    return PERMISSION_PRESET_LABELS[lowerKey];
  }

  const TEMPLATE_RULES = createEngineTemplateRules({
    nestedLabel,
    entryFor,
    normalize,
    MODEL_GROUP_LABEL,
    isRelativeTimeBadge,
    isElapsedDurationNode,
  });
  const TEMPLATE_INDEX = buildTemplateIndex(TEMPLATE_RULES);
  const LEADING_ASCII_WORD_RE = /^([A-Za-z]+)(?=[^A-Za-z]|$)/;

  function applyTemplateReplacement(key, rule, match) {
    if (
      typeof rule.replace === 'function' &&
      match.index === 0 &&
      match[0].length === key.length
    ) {
      return match.groups !== undefined
        ? rule.replace(...match, 0, key, match.groups)
        : rule.replace(...match, 0, key);
    }
    return key.replace(rule.pattern, rule.replace);
  }

  function matchTemplate(key, el) {
    if (isElapsedDurationNode(el) && /^\d+\s*(?:d|h|m|s|ms)(?:\s+\d+\s*(?:h|m|s|ms))*$/i.test(key)) {
      lastMatchedKeys = ['{duration}'];
      return formatDuration(key);
    }
    const hasInlineSlot = /\{\d+\}/.test(key);
    for (let i = 0; i < customTemplateRules.length; i++) {
      const rule = customTemplateRules[i];
      if (Boolean(rule.inlineOnly) !== hasInlineSlot) continue;
      const customMatch = rule.pattern.exec(key);
      if (!customMatch) continue;
      const replaced = applyTemplateReplacement(key, rule, customMatch);
      if (!hasInlineSlot && /\{\d+\}/.test(replaced)) continue;
      lastMatchedKeys = [rule.key];
      return replaced;
    }
    const bucket = hasInlineSlot ? TEMPLATE_INDEX.inline : TEMPLATE_INDEX.nonInline;
    const firstChar = key.charCodeAt(0);
    let primary = null;
    if (firstChar >= 48 && firstChar <= 57) {
      primary = bucket.digitRules;
    } else {
      const wm = LEADING_ASCII_WORD_RE.exec(key);
      if (wm) {
        primary = bucket.wordBuckets.get(wm[1].toLowerCase()) || null;
      } else if (key.length > 0) {
        primary = bucket.charBuckets.get(key[0]) || null;
      }
    }
    const lastChar = key.length > 0 ? key[key.length - 1].toLowerCase() : '';
    const secondary = lastChar ? bucket.suffixCharBuckets.get(lastChar) || null : null;
    const fallback = bucket.fallbackRules;
    let pi = 0;
    let si = 0;
    let fi = 0;
    const plen = primary ? primary.length : 0;
    const slen = secondary ? secondary.length : 0;
    const flen = fallback.length;
    while (pi < plen || si < slen || fi < flen) {
      const pIdx = pi < plen ? primary[pi].idx : Infinity;
      const sIdx = si < slen ? secondary[si].idx : Infinity;
      const fIdx = fi < flen ? fallback[fi].idx : Infinity;
      let entry;
      if (pIdx <= sIdx && pIdx <= fIdx) {
        entry = primary[pi++];
      } else if (sIdx <= fIdx) {
        entry = secondary[si++];
      } else {
        entry = fallback[fi++];
      }
      const rule = entry.rule;
      const match = rule.pattern.exec(key);
      if (!match) continue;
      if (rule.guard && !rule.guard(el, match)) continue;
      const replaced = applyTemplateReplacement(key, rule, match);
      if (!hasInlineSlot && /\{\d+\}/.test(replaced)) continue;
      lastMatchedKeys = [rule.key];
      return replaced;
    }
    return undefined;
  }

  function splitOuterWhitespace(str) {
    let start = 0;
    const len = str.length;
    while (start < len && /\s/.test(str[start])) start++;
    let end = len;
    while (end > start && /\s/.test(str[end - 1])) end--;
    return [str.slice(0, start), str.slice(end)];
  }

  function translateSshErrorText(original, el) {
    lastMatchedKeys = [];
    if (String(original).length > 8000) return original;
    const lines = String(original).split('\n');
    let changed = false;
    const out = lines.map((rawLine) => {
      const [lead, tail] = splitOuterWhitespace(rawLine);
      const trimmed = rawLine.trim();
      if (!trimmed || /^Logs:\s+\S+/i.test(trimmed)) return rawLine;
      const codeMatch = trimmed.match(/^([A-Z][A-Z0-9_]{2,}:\s+)([\s\S]+)$/);
      const codePrefix = codeMatch ? codeMatch[1] : '';
      const body = codeMatch ? codeMatch[2] : trimmed;
      const reportedIdx = body.indexOf(' reported:');
      if (reportedIdx > 0) {
        const hostPart = body.slice(0, reportedIdx).trim();
        const detailPart = body.slice(reportedIdx + ' reported:'.length).trimStart();
        if (hostPart) {
          lastMatchedKeys.push('{host} reported: {detail}');
          changed = true;
          return `${lead}${codePrefix}${hostPart} 返回：${detailPart}${tail}`;
        }
      }
      const normBody = normalize(body);
      if (!normBody || /(?:https?:\/\/|^(?:\/|~\/|[A-Za-z]:\\))/.test(normBody)) return rawLine;
      let val = entryFor(normBody);
      if (val !== undefined) {
        lastMatchedKeys.push(normBody);
      } else {
        val = matchTemplate(normBody, el);
      }
      if (val !== undefined && val !== body) {
        changed = true;
        return `${lead}${codePrefix}${val}${tail}`;
      }
      return rawLine;
    });
    return changed ? out.join('\n') : original;
  }

  function translation(original, el, kind = undefined) {
    lastMatchedKeys = [];
    if (typeof original !== 'string' || original.length === 0) return original;
    const isSshErrEl = Boolean(
      el?.closest?.('[data-testid="ssh-connect-error"],[data-testid="toast-notification"][data-notification-tag="ssh-connect-failed"]'),
    );
    if (!isSshErrEl && original.length > 2400) return original;
    if (isSshErrEl && original.length > 8000) return original;
    const key = normalize(original);
    if (el?.closest?.('[data-testid="ssh-config-file-name"],[data-testid="ssh-config-file"]') && /\s+\(default\)$/i.test(key)) {
      const localized = original.replace(/\s+\(default\)(\s*)$/i, '（默认）$1');
      if (localized !== original) { lastMatchedKeys = ['{name} (Default)']; return localized; }
    }
    const permissionPresetLabel = resolvePermissionPresetLabel(key, el);
    if (permissionPresetLabel !== undefined) {
      lastMatchedKeys = [key];
      const [lead, tail] = splitOuterWhitespace(original);
      return lead + permissionPresetLabel + tail;
    }
    if (isSshErrEl && (original.includes('\n') || key.toLowerCase().includes(' reported:') || /^[A-Z][A-Z0-9_]{2,}:\s+/.test(key))) {
      return translateSshErrorText(original, el);
    }
    if (!key || !/[A-Za-z]/.test(key) || /^(?:https?:\/\/|\/|~\/|[A-Za-z]:\\)/.test(key)) return original;
    if ((key.includes('://') || key.includes('@')) && /https?:\/\/|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/.test(key)) {
      const templated = matchTemplate(key, el);
      if (templated !== undefined) {
        const [lead, tail] = splitOuterWhitespace(original);
        return lead + templated + tail;
      }
      return original;
    }
    if (isBrandName(key)) return original;
    const route = el ? scopeRoute(el) : null;
    const scoped = el ? scopeKey(key, kind || engineInferKind(el), route) : null;
    const pluginScoped = el && pluginDescription(el) ? scopeKey(key, 'description', '/customizations') : null;
    let contextual = (scoped && dictionary.entries[scoped]) ?? (pluginScoped && dictionary.entries[pluginScoped]);
    if (contextual === undefined && scoped) {
      const lowerScoped = scopeKey(lower(key), kind || engineInferKind(el), route);
      contextual = dictionary.entries[lowerScoped];
    }
    if (contextual === undefined && el && route) {
      contextual = dictionary.entries[`@ui:${route}|label|${key}`] ?? dictionary.entries[`@ui:${route}|heading|${key}`] ?? dictionary.entries[`@ui:${route}|text|${key}`] ?? dictionary.entries[`@ui:${route}|option|${key}`]
        ?? dictionary.entries[`@ui:${route}|label|${lower(key)}`] ?? dictionary.entries[`@ui:${route}|heading|${lower(key)}`] ?? dictionary.entries[`@ui:${route}|text|${lower(key)}`] ?? dictionary.entries[`@ui:${route}|option|${lower(key)}`];
    }
    if (typeof contextual === 'string') { lastMatchedKeys = [key]; return original.match(/^\s*/)[0] + contextual + original.match(/\s*$/)[0]; }
    let value = undefined;
    if (conservative) {
      value = entryFor(key);
      if (value !== undefined) lastMatchedKeys = [key];
      else value = matchTemplate(key, el);
      return value === undefined ? original : original.match(/^\s*/)[0] + value + original.match(/\s*$/)[0];
    }

    // P1-2: 含数字的文案优先匹配模板，避免词典中的硬编码覆盖通用模板；未命中时不再二次重复全扫模板。
    let templateTried = false;
    if (/\d/.test(key)) {
      value = matchTemplate(key, el);
      templateTried = true;
    }
    if (value === undefined) { value = entryFor(key); if (value !== undefined) lastMatchedKeys = [key]; }
    if (value === undefined && !templateTried) value = matchTemplate(key, el);
    if (value === undefined) return original;
    const lead = original.match(/^\s*/)[0];
    const tail = original.match(/\s*$/)[0];
    return lead + value + tail;
  }

  return {
    rebuildIndex,
    entryFor,
    nestedLabel,
    matchTemplate,
    translation,
    getDictionary: () => dictionary,
    getCustomTemplateRules: () => customTemplateRules,
    getTemplateRules: () => TEMPLATE_RULES,
    getLastMatchedKeys: () => lastMatchedKeys,
    setLastMatchedKeys: (keys) => { lastMatchedKeys = keys; },
    getRuleCatalog: () => [...new Set([...customTemplateRules.map(r => r.key), ...TEMPLATE_RULES.map(r => r.key)])],
  };
}
