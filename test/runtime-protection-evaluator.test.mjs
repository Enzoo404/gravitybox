import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngineProtectionEvaluator } from '../runtime/engine-protection-evaluator.js';

function createMockElement({
  tagName = 'DIV',
  attrs = {},
  classes = [],
  style = {},
  textContent = '',
  parentElement = null,
  children = [],
  rootHost = null,
} = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const classSet = new Set(classes);
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    style: { ...style },
    textContent,
    parentElement,
    children: [...children],
    firstChild: null,
    get childElementCount() {
      return el.children.length;
    },
    get className() {
      return [...classSet].join(' ');
    },
    classList: {
      contains: (c) => classSet.has(c),
      add: (c) => classSet.add(c),
    },
    getAttribute: (name) => (attrMap.has(name) ? attrMap.get(name) : null),
    setAttribute: (name, value) => attrMap.set(name, String(value)),
    hasAttribute: (name) => attrMap.has(name),
    getRootNode: () => (rootHost ? { host: rootHost } : { host: null }),
    contains: (other) => {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches: (selectorList) => matchSelectorList(el, selectorList),
    closest: (selectorList) => {
      let cur = el;
      while (cur) {
        if (matchSelectorList(cur, selectorList)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector: (selectorList) => {
      const queue = [...el.children];
      while (queue.length > 0) {
        const node = queue.shift();
        if (matchSelectorList(node, selectorList)) return node;
        queue.push(...node.children);
      }
      return null;
    },
  };
  for (const child of el.children) {
    child.parentElement = el;
  }
  return el;
}

function matchSimpleSelector(el, rawSel) {
  let sel = rawSel.trim();
  if (!sel) return false;
  // Support :not(...) suffixes
  while (true) {
    const notMatch = sel.match(/:not\(([^()]+)\)/);
    if (!notMatch) break;
    if (matchSimpleSelector(el, notMatch[1])) return false;
    sel = sel.slice(0, notMatch.index) + sel.slice(notMatch.index + notMatch[0].length);
  }
  const tagMatch = sel.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    sel = sel.slice(tagMatch[0].length);
  }
  for (const cm of sel.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
    if (!el.classList.contains(cm[1])) return false;
  }
  for (const am of sel.matchAll(/\[([^\]=~*^$]+)(?:([*^$]?=)["']?([^"'\]]*)["']?)?\]/g)) {
    const attrName = am[1].trim();
    const op = am[2];
    const expected = am[3] ?? '';
    const actual = el.getAttribute(attrName);
    if (!op) {
      if (actual === null) return false;
    } else if (op === '=') {
      if (actual !== expected) return false;
    } else if (op === '*=') {
      if (actual === null || !actual.includes(expected)) return false;
    } else if (op === '^=') {
      if (actual === null || !actual.startsWith(expected)) return false;
    } else if (op === '$=') {
      if (actual === null || !actual.endsWith(expected)) return false;
    }
  }
  return true;
}

function matchCompoundChain(el, selector) {
  const parts = selector.trim().split(/\s+/);
  if (parts.length === 1) return matchSimpleSelector(el, parts[0]);
  if (!matchSimpleSelector(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    let found = false;
    while (cur) {
      if (matchSimpleSelector(cur, parts[i])) {
        found = true;
        cur = cur.parentElement;
        break;
      }
      cur = cur.parentElement;
    }
    if (!found) return false;
  }
  return true;
}

function matchSelectorList(el, selectorList) {
  if (!selectorList || typeof selectorList !== 'string') return false;
  // Split top-level commas (outside brackets/parens)
  const selectors = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorList.length; i += 1) {
    const ch = selectorList[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      selectors.push(selectorList.slice(start, i));
      start = i + 1;
    }
  }
  selectors.push(selectorList.slice(start));
  return selectors.some((s) => matchCompoundChain(el, s));
}

function setupDomGlobals(t) {
  const prevNode = globalThis.Node;
  const prevLocation = globalThis.location;
  globalThis.Node = { ELEMENT_NODE: 1 };
  globalThis.location = { origin: 'http://localhost:3000', href: 'http://localhost:3000/' };
  t.after(() => {
    globalThis.Node = prevNode;
    globalThis.location = prevLocation;
  });
}

function makeEvaluator(overrides = {}) {
  let routeExcluded = overrides.routeExcluded ?? false;
  let restricted = overrides.restricted ?? false;
  return createEngineProtectionEvaluator({
    conservative: overrides.conservative ?? true,
    normalize: (s) =>
      String(s ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    lower: (s) => String(s ?? '').toLowerCase(),
    nodeSlots: new WeakMap(),
    ownedProjectMarkers: new Set(),
    originalText: (el) => el?.textContent ?? '',
    inSystemSettings: overrides.inSystemSettings ?? (() => false),
    settingsProjectName: overrides.settingsProjectName ?? (() => false),
    pluginDescription: overrides.pluginDescription ?? (() => false),
    getRouteExcluded: () => routeExcluded,
    restrictedAdaptiveRoute: () => restricted,
    isProjectSearchDirty: () => false,
    clearProjectSearchDirty: () => {},
  });
}

test('runtime protection evaluator: 品牌词、显式用户内容保护与保护指纹变更检测', (t) => {
  setupDomGlobals(t);
  const ev = makeEvaluator();

  assert.equal(ev.isBrandName('Antigravity'), true);
  assert.equal(ev.isBrandName('Claude'), true);
  assert.equal(ev.isBrandName('Settings'), false);

  const userMsg = createMockElement({ attrs: { 'data-gravitybox-user-content': '1' } });
  const nestedSpan = createMockElement({ tagName: 'SPAN', textContent: 'Settings', parentElement: userMsg });
  assert.equal(ev.hasExplicitUserContentProtection(nestedSpan), true);
  assert.equal(ev.blocked(nestedSpan, 1), true);
  assert.equal(ev.eligible(nestedSpan, 1), false);

  // protectionToken & protectionChanged track entity tabs, URIs, and dynamic attributes
  const plainDiv = createMockElement();
  assert.equal(ev.protectionChanged(plainDiv), false, '空白普通节点首次不触发保护变更');
  plainDiv.setAttribute('data-tab-id', 'file__demo.ts');
  assert.equal(ev.protectionChanged(plainDiv), true, '切换为实体文件 Tab 后必须检测为保护变更');
  assert.equal(ev.protectionChanged(plainDiv), false, '相同保护指纹第二次不重复触发');
  assert.equal(ev.isProtectedElement(plainDiv, 1), true, 'file__ 前缀 Tab 为受保护实体');

  const sysTab = createMockElement({ attrs: { 'data-tab-id': 'overview' } });
  assert.equal(ev.isProtectedElement(sysTab, 1), false, '系统 Tab 不误判为实体 Tab');

  // RTL file path element is protected
  const rtlParent = createMockElement({ style: { direction: 'rtl' } });
  const pathSpan = createMockElement({ tagName: 'SPAN', style: { unicodeBidi: 'embed' }, parentElement: rtlParent });
  assert.equal(ev.isProtectedElement(pathSpan, 1), true);
});

test('runtime protection evaluator: 模型白名单标签、相对时间徽章、耗时节点与对话弹窗放行边界', (t) => {
  setupDomGlobals(t);
  const ev = makeEvaluator({ conservative: true });

  // Model selector panel fixed UI label is eligible despite being inside a model container
  const modelPanel = createMockElement({ attrs: { 'data-testid': 'model-selector-panel' } });
  const quotaLabel = createMockElement({ tagName: 'SPAN', textContent: 'Weekly limit', parentElement: modelPanel });
  const resetLabel = createMockElement({
    tagName: 'SPAN',
    textContent: 'Weekly limit, resets in 4h 20m',
    parentElement: modelPanel,
  });
  const modelName = createMockElement({ tagName: 'SPAN', textContent: 'My Custom Model', parentElement: modelPanel });
  assert.equal(ev.modelUiLabel(quotaLabel), true);
  assert.equal(ev.modelUiLabel(resetLabel), true);
  assert.equal(ev.modelUiLabel(modelName), false);
  assert.equal(ev.eligible(quotaLabel, 1), true);
  assert.equal(ev.blocked(quotaLabel, 1), false);

  // Relative time badge inside conversation-row-sidebar bypasses row protection, but title does not
  const sidebarRow = createMockElement({ attrs: { 'data-testid': 'conversation-row-sidebar' } });
  const timeBadge = createMockElement({ tagName: 'SPAN', textContent: '5m', parentElement: sidebarRow });
  const titleNode = createMockElement({
    tagName: 'SPAN',
    classes: ['truncate'],
    textContent: '5m',
    parentElement: sidebarRow,
  });
  assert.equal(ev.isRelativeTimeBadge(timeBadge), true);
  assert.equal(ev.isRelativeTimeBadge(titleNode), false);
  assert.equal(ev.eligible(timeBadge, 1), true);

  // Elapsed duration node detection
  const runningRow = createMockElement({ attrs: { 'data-testid': 'running-row' } });
  const elapsedSpan = createMockElement({ tagName: 'SPAN', textContent: '12s', parentElement: runningRow });
  assert.equal(ev.isElapsedDurationNode(elapsedSpan), true);

  // Dialog prompt paragraph is eligible inside confirm dialog, blocked inside Settings dialog
  const confirmBtn = createMockElement({ tagName: 'BUTTON', textContent: 'Confirm' });
  const promptP = createMockElement({ tagName: 'P', textContent: 'Delete this item?' });
  const confirmDialog = createMockElement({
    attrs: { role: 'dialog', 'aria-label': 'Delete Item' },
    children: [promptP, confirmBtn],
  });
  assert.ok(confirmDialog);
  assert.equal(ev.isDialogPromptParagraph(promptP), true);
  assert.equal(ev.eligible(promptP, 1), true);

  const settingsP = createMockElement({ tagName: 'P', textContent: 'Settings detail' });
  const settingsBtn = createMockElement({ tagName: 'BUTTON', textContent: 'Save' });
  const settingsDialog = createMockElement({
    attrs: { role: 'dialog', 'aria-label': 'Settings' },
    children: [settingsP, settingsBtn],
  });
  assert.ok(settingsDialog);
  assert.equal(ev.isDialogPromptParagraph(settingsP), false);

  // Route excluded immediately blocks all elements
  const excludedEv = makeEvaluator({ routeExcluded: true });
  const plainBtn = createMockElement({ tagName: 'BUTTON', textContent: 'Save' });
  assert.equal(excludedEv.blocked(plainBtn, 1), true);
});
