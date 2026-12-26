import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolveSubagentStateFromDom,
  SUBAGENT_STOP_ALL_BUTTON_RE,
  SUBAGENT_STOP_ALL_OR_SINGLE_BUTTON_RE,
  SUBAGENT_STOP_BUTTON_RE,
} from '../runtime/hud-dom-activity-probe.js';
import { HudInstance } from '../runtime/hud-instance.js';
import { AntigravityHudManager } from '../runtime/hud-manager.js';

function createFakeDom(docOverrides = {}) {
  class FakeClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromAttr(val) {
      this._set = new Set(
        String(val || '')
          .split(/\s+/)
          .filter(Boolean),
      );
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
    }
    contains(name) {
      return this._set.has(name);
    }
  }

  class FakeElement {
    constructor(tag, ownerDoc) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = ownerDoc;
      this.attrs = new Map();
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.style = {
        getPropertyValue: (k) => this.style[k] || '',
        setProperty: (k, v) => {
          this.style[k] = v;
        },
      };
      this.classList = new FakeClassList(this);
      this._textContent = '';
      this._rect = { left: 0, top: 700, width: 520, height: 24, right: 520, bottom: 724 };
      this.clientWidth = 520;
      this.shadowRoot = null;
      this.querySelectorCalls = 0;
      this.rectCalls = 0;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.body || cur === this.ownerDocument) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get className() {
      return [...this.classList._set].join(' ');
    }
    set className(val) {
      this.classList._syncFromAttr(val);
    }
    get id() {
      return this.attrs.get('id') || '';
    }
    set id(v) {
      this.attrs.set('id', String(v));
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
    }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attrs.set(k, val);
      if (k === 'class') this.classList._syncFromAttr(val);
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this.attrs.has(k);
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    appendChild(child) {
      child.parentElement = this;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
      this.parentNode = null;
    }
    insertAdjacentElement(pos, el) {
      if (pos === 'afterend' && this.parentElement) {
        el.remove();
        const idx = this.parentElement.children.indexOf(this);
        this.parentElement.children.splice(idx + 1, 0, el);
        el.parentElement = this.parentElement;
        el.parentNode = this.parentElement;
      }
      return el;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    attachShadow() {
      const sh = new FakeElement('shadow-root', this.ownerDocument);
      sh.host = this;
      const hudContainer = new FakeElement('div', this.ownerDocument);
      hudContainer.className = 'hud-container';
      sh.appendChild(hudContainer);
      this.shadowRoot = sh;
      return sh;
    }
    getBoundingClientRect() {
      this.rectCalls += 1;
      return { ...this._rect };
    }
    matches(selector) {
      const parts = String(selector)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return parts.some((part) => this._matchesSingle(part));
    }
    _matchesSingle(sel) {
      if (sel.includes(' ')) {
        const tokens = sel.split(/\s+/).filter(Boolean);
        const last = tokens[tokens.length - 1];
        if (!this._matchesSimple(last)) return false;
        let cur = this.parentElement;
        for (let i = tokens.length - 2; i >= 0; i--) {
          let found = false;
          while (cur) {
            if (cur._matchesSimple(tokens[i])) {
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
      return this._matchesSimple(sel);
    }
    _matchesSimple(s) {
      let rest = s;
      const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
      if (tagMatch) {
        if (this.tagName !== tagMatch[1].toUpperCase()) return false;
        rest = rest.slice(tagMatch[0].length);
      }
      const clsMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
      for (const m of clsMatches) {
        if (!this.classList.contains(m[1])) return false;
      }
      const attrMatches = [...rest.matchAll(/\[([^\]=*^]+)(?:(\*|\^)?="([^"]*)")?\]/g)];
      for (const m of attrMatches) {
        const [, name, op, val] = m;
        const actual = this.getAttribute(name);
        if (op === undefined && val === undefined) {
          if (actual === null) return false;
        } else if (op === '*') {
          if (actual === null || !actual.includes(val)) return false;
        } else if (op === '^') {
          if (actual === null || !actual.startsWith(val)) return false;
        } else if (actual !== val) {
          return false;
        }
      }
      return true;
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      this.querySelectorCalls += 1;
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const doc = {
    hidden: false,
    visibilityState: 'visible',
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    ...docOverrides,
  };
  doc.body = new FakeElement('body', doc);
  doc.documentElement = new FakeElement('html', doc);
  return { doc, FakeElement };
}

test('P7-a: resolveSubagentStateFromDom 反转 spinner->toolCard 探测，历史已完成工具卡零子树遍历且精确识别活跃子智能体', () => {
  const { doc } = createFakeDom();
  const view = doc.createElement('div');
  view.setAttribute('data-testid', 'conversation-view');
  doc.body.appendChild(view);

  // 150 张已完成的历史工具卡片（不含 spinner）
  const historyCards = [];
  for (let i = 0; i < 150; i++) {
    const card = doc.createElement('div');
    card.setAttribute('data-testid', 'tool-call');
    const hdr = doc.createElement('header');
    hdr.textContent = 'invoke_subagent';
    card.appendChild(hdr);
    view.appendChild(card);
    historyCards.push(card);
  }

  // 1. 全部历史已完成时：返回 false 且 150 张历史卡均未执行 card.querySelector
  const idleRes = resolveSubagentStateFromDom(view);
  assert.equal(idleRes.isSubagentRunning, false);
  assert.equal(idleRes.runningSubagentCount, 0);
  const totalHistoryQueriesIdle = historyCards.reduce((sum, c) => sum + c.querySelectorCalls, 0);
  assert.equal(totalHistoryQueriesIdle, 0, '无活跃 spinner 时不得对历史工具卡执行子树 querySelector');

  // 2. 添加 1 张活跃的 invoke_subagent 工具卡（带 .animate-spin 子节点）
  const activeCard = doc.createElement('div');
  activeCard.setAttribute('data-testid', 'tool-call');
  const activeHdr = doc.createElement('header');
  activeHdr.textContent = 'invoke_subagent: researcher';
  const spin = doc.createElement('span');
  spin.className = 'animate-spin';
  activeCard.appendChild(activeHdr);
  activeCard.appendChild(spin);
  view.appendChild(activeCard);

  const runningRes = resolveSubagentStateFromDom(view);
  assert.equal(runningRes.isSubagentRunning, true);
  assert.equal(runningRes.runningSubagentCount, 1);
  const totalHistoryQueriesRunning = historyCards.reduce((sum, c) => sum + c.querySelectorCalls, 0);
  assert.equal(totalHistoryQueriesRunning, 0, '活跃 spinner 反转探测时历史已完成工具卡仍应为 0 次 querySelector');

  // 3. 普通非子智能体工具卡带 spinner 不得误判，而卡片自身 data-state="running" 的子智能体卡应准确识别
  activeCard.remove();
  const normalTool = doc.createElement('div');
  normalTool.setAttribute('data-testid', 'tool-call');
  const normalHdr = doc.createElement('header');
  normalHdr.textContent = 'read_file';
  const normalSpin = doc.createElement('span');
  normalSpin.className = 'animate-spin';
  normalTool.appendChild(normalHdr);
  normalTool.appendChild(normalSpin);
  view.appendChild(normalTool);
  assert.equal(resolveSubagentStateFromDom(view).isSubagentRunning, false);

  const selfRunningSubagentCard = doc.createElement('div');
  selfRunningSubagentCard.setAttribute('data-testid', 'subagent-card-active');
  selfRunningSubagentCard.setAttribute('data-state', 'running');
  view.appendChild(selfRunningSubagentCard);
  assert.equal(resolveSubagentStateFromDom(view).isSubagentRunning, true);
});

test('P7-b: AntigravityHudManager 子分栏停止按钮先做廉价属性/文本预过滤，仅对命中候选调用 isNodeVisibleInDom', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { doc } = createFakeDom();
  globalThis.document = doc;
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };

  const manager = new AntigravityHudManager({ enabled: true });
  try {
    const subPane = doc.createElement('div');
    subPane.setAttribute('data-testid', 'subagent-tab-conversation');
    subPane.setAttribute('data-cascade-id', 'aaaaaaaa-1111-2222-3333-444444444444');
    const composer = doc.createElement('div');
    composer.setAttribute('data-testid', 'agent-input-box');
    subPane.appendChild(composer);

    // 添加 80 个与停止无关的普通按钮
    for (let i = 0; i < 80; i++) {
      const btn = doc.createElement('button');
      btn.setAttribute('aria-label', `Copy block ${i}`);
      btn.textContent = 'Copy';
      subPane.appendChild(btn);
    }
    // 添加 1 个真正的 Stop subagent 按钮
    const stopBtn = doc.createElement('button');
    stopBtn.setAttribute('aria-label', 'Stop subagent');
    subPane.appendChild(stopBtn);
    doc.body.appendChild(subPane);

    let visibilityCheckCalls = 0;
    const origVis = manager.isNodeVisibleInDom.bind(manager);
    manager.isNodeVisibleInDom = (el, stopAt, cache) => {
      if (el?.tagName === 'BUTTON') visibilityCheckCalls += 1;
      return origVis(el, stopAt, cache);
    };

    manager.reconcileMounts([subPane]);
    assert.equal(
      visibilityCheckCalls,
      1,
      '80 个普通按钮应被廉价预过滤拦截，仅 1 个 Stop subagent 按钮进入 isNodeVisibleInDom',
    );
    const inst = [...manager.instances.values()][0];
    assert.equal(inst.isStreaming, true);

    // 隐藏该 Stop 按钮后再次 reconcile，应正确识别为非流式
    stopBtn.setAttribute('hidden', '');
    visibilityCheckCalls = 0;
    manager.reconcileMounts([subPane]);
    assert.equal(visibilityCheckCalls, 1);
    assert.equal(inst.isStreaming, false);
  } finally {
    manager.dispose();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('P10: geometryDirty 未脏时跳过重复 getBoundingClientRect 与 syncHorizontalBounds，resize/布局变更/迁移后重新测量', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRO = globalThis.ResizeObserver;
  const { doc } = createFakeDom();
  let roCallback = null;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      roCallback = cb;
    }
    observe() {}
    disconnect() {}
  };
  globalThis.document = doc;
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };

  const manager = new AntigravityHudManager({ enabled: true });
  try {
    const view = doc.createElement('div');
    view.setAttribute('data-testid', 'conversation-view');
    view.setAttribute('data-cascade-id', 'bbbbbbbb-1111-2222-3333-444444444444');
    view._rect = { left: 0, top: 0, width: 1200, height: 900, right: 1200, bottom: 900 };
    const composer = doc.createElement('div');
    composer.setAttribute('data-testid', 'agent-input-box');
    composer._rect = { left: 100, top: 700, width: 520, height: 24, right: 620, bottom: 724 };
    view.appendChild(composer);
    doc.body.appendChild(view);

    // 1. 首次挂载测量完成后 geometryDirty 复位为 false
    manager.reconcileMounts([view]);
    const inst = [...manager.instances.values()][0];
    assert.ok(inst instanceof HudInstance);
    assert.equal(inst.geometryDirty, false);

    let horizontalCalls = 0;
    const origSyncH = inst.syncHorizontalBounds.bind(inst);
    inst.syncHorizontalBounds = (...args) => {
      horizontalCalls += 1;
      return origSyncH(...args);
    };
    const rectCallsBefore = composer.rectCalls;

    // 2. 连续 5 次未发生几何变化的 reconcileMounts 必须跳过同步 getBoundingClientRect 与 syncHorizontalBounds
    for (let i = 0; i < 5; i++) {
      manager.reconcileMounts([view]);
    }
    assert.equal(composer.rectCalls, rectCallsBefore, '未变化 tick 不得触发 composer.getBoundingClientRect');
    assert.equal(horizontalCalls, 0, '未变化 tick 不得触发 syncHorizontalBounds');

    // 3. 标记布局脏（如 data-side-panel-open / 30s 巡检）后，下一次 reconcileMounts 必须重新测量并复位 geometryDirty
    composer._rect = { left: 100, top: 700, width: 320, height: 24, right: 420, bottom: 724 };
    inst.markGeometryDirty();
    assert.equal(inst.geometryDirty, true);
    manager.reconcileMounts([view]);
    assert.equal(horizontalCalls, 1, '标脏后 reconcileMounts 必须重新执行 syncHorizontalBounds');
    assert.equal(composer.rectCalls, rectCallsBefore + 1);
    assert.equal(inst.geometryDirty, false, '测量完成后 geometryDirty 必须复位为 false');
    assert.equal(inst.lastReconcileWidth, 320);

    // 4. 复位后再跑一次稳定 reconcileMounts，再次跳过测量
    manager.reconcileMounts([view]);
    assert.equal(horizontalCalls, 1);

    // 5. ResizeObserver 与 window.resize 触发重新测量并保持 geometryDirty = false
    composer._rect = { left: 100, top: 700, width: 460, height: 24, right: 560, bottom: 724 };
    roCallback([{ contentRect: { width: 460 } }]);
    assert.equal(horizontalCalls, 2);
    assert.equal(inst.lastReconcileWidth, 460);
    assert.equal(inst.geometryDirty, false);

    composer._rect = { left: 100, top: 700, width: 580, height: 24, right: 680, bottom: 724 };
    inst.handleWindowResize();
    assert.equal(horizontalCalls, 3);
    assert.equal(inst.lastReconcileWidth, 580);
    assert.equal(inst.geometryDirty, false);

    // 6. composer 发生替换（moved=true）时即使 skipGeometryCheck=true 也必须重测
    const composer2 = doc.createElement('div');
    composer2.setAttribute('data-testid', 'agent-input-box');
    composer2._rect = { left: 80, top: 700, width: 390, height: 24, right: 470, bottom: 724 };
    composer.remove();
    view.appendChild(composer2);
    manager.reconcileMounts([view]);
    assert.equal(horizontalCalls, 4);
    assert.equal(inst.lastReconcileWidth, 390);
    assert.equal(inst.geometryDirty, false);
  } finally {
    manager.dispose();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.ResizeObserver = prevRO;
  }
});

test('C-New3: 子智能体停止按钮正则由 hud-dom-activity-probe 单一真源导出且中英文语义完全一致', () => {
  for (const label of ['Stop All Subagents', '停止所有子智能体', '停止所有子代理']) {
    assert.equal(SUBAGENT_STOP_ALL_BUTTON_RE.test(label), true);
    assert.equal(SUBAGENT_STOP_ALL_OR_SINGLE_BUTTON_RE.test(label), true);
    assert.equal(SUBAGENT_STOP_BUTTON_RE.test(label), false);
  }
  for (const label of ['Stop subagent', '停止子智能体', '停止子代理']) {
    assert.equal(SUBAGENT_STOP_BUTTON_RE.test(label), true);
    assert.equal(SUBAGENT_STOP_ALL_OR_SINGLE_BUTTON_RE.test(label), true);
    assert.equal(SUBAGENT_STOP_ALL_BUTTON_RE.test(label), false);
  }
  for (const label of ['Stop generating', 'Copy', 'Stop all']) {
    assert.equal(SUBAGENT_STOP_ALL_OR_SINGLE_BUTTON_RE.test(label), false);
    assert.equal(SUBAGENT_STOP_BUTTON_RE.test(label), false);
    assert.equal(SUBAGENT_STOP_ALL_BUTTON_RE.test(label), false);
  }
});
