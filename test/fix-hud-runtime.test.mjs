import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

import {
  resolveVisibleHorizontalBounds,
  computeUpwardPopoverPosition,
  applyPopoverGeometry,
} from '../runtime/hud-popover.js';
import { HUD_STYLES_CSS } from '../runtime/hud-styles.js';
import { HudInstance, parseCssColor, computeContrastRatio } from '../runtime/hud-instance.js';
import { AntigravityHudManager } from '../runtime/hud-manager.js';
import {
  buildConversationHudMetrics,
  ConversationMetricsEngine,
} from '../dist/hud/metrics-engine.js';
import { CdpHudBridge } from '../dist/hud/hud-bridge.js';

class MiniElement {
  constructor(tagName = 'div', ownerDocument = null) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentElement = null;
    this.parentNode = null;
    this.children = [];
    this.attrs = new Map();
    this.style = {
      setProperty: (k, v) => {
        this.style[k] = v;
      },
      getPropertyValue: (k) => this.style[k] || '',
    };
    this.textContent = '';
    this.listeners = new Map();
    this._rect = { left: 0, right: 400, top: 600, bottom: 624, width: 400, height: 24 };
    this._rootNode = null;
    this.shadowRoot = null;
    this._classes = new Set();
    this.classList = {
      add: (...cls) => cls.forEach((c) => c && this._classes.add(c)),
      remove: (...cls) => cls.forEach((c) => this._classes.delete(c)),
      contains: (c) => this._classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (this._classes.has(c)) this._classes.delete(c);
          else this._classes.add(c);
        } else if (force) this._classes.add(c);
        else this._classes.delete(c);
      },
    };
  }
  get className() {
    return [...this._classes].join(' ');
  }
  set className(val) {
    this._classes = new Set(String(val || '').split(/\s+/).filter(Boolean));
  }
  get isConnected() {
    let cur = this;
    while (cur.parentElement) cur = cur.parentElement;
    return Boolean(this.ownerDocument && (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement));
  }
  get previousElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? this.parentElement.children[idx - 1] : null;
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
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
    if (!child.ownerDocument && this.ownerDocument) child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    return child;
  }
  insertAdjacentElement(pos, el) {
    if (pos === 'afterend' && this.parentElement) {
      el.parentElement = this.parentElement;
      el.parentNode = this.parentElement;
      const idx = this.parentElement.children.indexOf(this);
      this.parentElement.children.splice(idx + 1, 0, el);
      return el;
    }
    return this.appendChild(el);
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
    this.parentNode = null;
  }
  contains(target) {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement || null;
    }
    return false;
  }
  getRootNode() {
    if (this._rootNode) return this._rootNode;
    let cur = this;
    while (cur.parentElement) cur = cur.parentElement;
    return cur._rootNode || cur;
  }
  getBoundingClientRect() {
    return { ...this._rect };
  }
  addEventListener(type, fn) {
    const arr = this.listeners.get(type) || [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  dispatchEvent(ev) {
    const arr = this.listeners.get(ev.type) || [];
    for (const fn of arr) fn(ev);
    return true;
  }
  attachShadow() {
    const shadow = new MiniShadowRoot(this);
    this.shadowRoot = shadow;
    return shadow;
  }
  matches(selector) {
    return selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => this._matchesSimple(part));
  }
  _matchesSimple(sel) {
    const tokens = sel.match(/(\[[^\]]+\]|\.[a-zA-Z0-9_-]+|#[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+)/g) || [];
    for (const tok of tokens) {
      if (tok.startsWith('.')) {
        if (!this._classes.has(tok.slice(1))) return false;
      } else if (tok.startsWith('#')) {
        if (this.id !== tok.slice(1) && this.getAttribute('id') !== tok.slice(1)) return false;
      } else if (tok.startsWith('[')) {
        const inner = tok.slice(1, -1);
        const eq = inner.match(/^([^=~*^$]+)(?:([*^$]?=)["']?([^"']*)["']?)?$/);
        if (!eq) return false;
        const [, attr, op, val] = eq;
        if (!op) {
          if (!this.hasAttribute(attr)) return false;
        } else {
          const actual = this.getAttribute(attr);
          if (actual === null) return false;
          if (op === '=' && actual !== val) return false;
          if (op === '*=' && !actual.includes(val)) return false;
          if (op === '^=' && !actual.startsWith(val)) return false;
          if (op === '$=' && !actual.endsWith(val)) return false;
        }
      } else {
        if (this.tagName !== tok.toUpperCase()) return false;
      }
    }
    return tokens.length > 0;
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children || []) {
        if (ch.matches?.(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

class MiniShadowRoot {
  constructor(host) {
    this.host = host;
    this.elements = new Map();
    this.capsules = [];
    this.popovers = [];
    this._innerHTML = '';
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val);
    this.elements.clear();
    const container = new MiniElement('div');
    container.className = 'hud-container';
    container._rootNode = this;
    this.elements.set('.hud-container', container);
    this.capsules = ['session', 'tokens', 'context'].map((id) => {
      const btn = new MiniElement('button');
      btn.className = `capsule capsule-${id}`;
      btn.setAttribute('data-capsule-id', id);
      btn._rootNode = this;
      btn._rect = { left: 260, right: 360, top: 700, bottom: 720, width: 100, height: 20 };
      this.elements.set(`.capsule[data-capsule-id="${id}"]`, btn);
      this.elements.set(`.capsule-${id}`, btn);
      return btn;
    });
    this.popovers = ['session', 'tokens', 'context'].map((id) => {
      const pop = new MiniElement('div');
      pop.id = `hud-popover-${id}`;
      pop.className = 'hud-popover';
      pop.setAttribute('data-popover-id', id);
      pop.setAttribute('hidden', '');
      pop._rootNode = this;
      const inner = new MiniElement('div');
      inner.className = 'hud-popover-inner';
      inner.scrollHeight = 180;
      pop.appendChild(inner);
      const arrow = new MiniElement('div');
      arrow.id = `arrow-${id}`;
      pop.appendChild(arrow);
      this.elements.set(`#hud-popover-${id}`, pop);
      this.elements.set(`#hud-popover-${id} .hud-popover-inner`, inner);
      this.elements.set(`#arrow-${id}`, arrow);
      return pop;
    });
    const turnDur = new MiniElement('span');
    turnDur.className = 'hud-turn-dur';
    this.elements.set('#hud-txt-session .hud-turn-dur', turnDur);
    const valTurn = new MiniElement('span');
    valTurn.id = 'val-turn-dur';
    this.elements.set('#val-turn-dur', valTurn);
    const valModel = new MiniElement('span');
    valModel.id = 'val-model-dur';
    this.elements.set('#val-model-dur', valModel);
    const valTool = new MiniElement('span');
    valTool.id = 'val-tool-dur';
    this.elements.set('#val-tool-dur', valTool);
  }
  querySelector(sel) {
    return this.elements.get(sel) || null;
  }
  querySelectorAll(sel) {
    if (sel === '.capsule') return this.capsules;
    if (sel === '.hud-popover') return this.popovers;
    return [];
  }
}

function makeFakeDom() {
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    documentElement: null,
    body: null,
    createElement(tag) {
      return new MiniElement(tag, doc);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    getElementById() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new MiniElement('html', doc);
  doc.body = new MiniElement('body', doc);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

describe('HR-02 & HR-09: Popover Shadow DOM 穿透分栏防遮挡、极小视口钳制与滚动跟随', () => {
  it('HR-02: Shadow DOM 内部胶囊调用 resolveVisibleHorizontalBounds 穿透 ShadowRoot.host 精确夹紧左栏', () => {
    const doc = makeFakeDom();
    const splitRoot = doc.createElement('div');
    splitRoot.setAttribute('data-split-root', 'true');
    splitRoot._rect = { left: 0, right: 1024, top: 0, bottom: 768, width: 1024, height: 768 };

    const leftPane = doc.createElement('div');
    leftPane.setAttribute('data-testid', 'conversation-view');
    leftPane._rect = { left: 0, right: 380, top: 0, bottom: 768, width: 380, height: 768 };

    const rightPane = doc.createElement('div');
    rightPane._rect = { left: 380, right: 1024, top: 0, bottom: 768, width: 644, height: 768 };

    const host = doc.createElement('div');
    host.className = '__gravitybox_hud_host__';
    host._rect = { left: 0, right: 380, top: 720, bottom: 744, width: 380, height: 24 };
    leftPane.appendChild(host);
    splitRoot.appendChild(leftPane);
    splitRoot.appendChild(rightPane);
    doc.body.appendChild(splitRoot);

    const shadow = host.attachShadow({ mode: 'open' });
    const capsule = new MiniElement('button');
    capsule._rootNode = shadow;
    capsule._rect = { left: 300, right: 370, top: 722, bottom: 740, width: 70, height: 18 };

    // 模拟真实 DOM 边界：capsule 自身在 Shadow 内没有 light-DOM parent，closest 必为 null
    assert.equal(capsule.closest('[data-split-root="true"]'), null);
    assert.equal(leftPane.contains(capsule), false);

    const win = { innerWidth: 1024, innerHeight: 768, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) };
    const bounds = resolveVisibleHorizontalBounds(capsule, win);
    assert.equal(bounds.left, 0);
    assert.equal(bounds.right, 380, '必须穿透 ShadowRoot.host 识别左分栏 380px 右边界');

    const prevWin = globalThis.window;
    globalThis.window = win;
    try {
      const pos = computeUpwardPopoverPosition(capsule, 344, 190, 12, 8, 12);
      assert.ok(pos.left + pos.width <= 380 - 12, `Popover 右缘(${pos.left + pos.width}) 不得突破左分栏(${380 - 12})`);
    } finally {
      globalThis.window = prevWin;
    }
  });

  it('HR-09 + CE-13: 极矮视口不强给 100px 越界、极窄分栏不超宽、应用窄态与捕获阶段 scroll 重定位', () => {
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    const winListeners = [];
    const fakeWin = {
      innerWidth: 320,
      innerHeight: 160,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', colorScheme: '', backgroundColor: '' }),
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener: (type, fn, opts) => winListeners.push({ type, fn, opts }),
      removeEventListener() {},
    };
    const doc = makeFakeDom();
    globalThis.window = fakeWin;
    globalThis.document = doc;
    try {
      // 1. 320x160 极矮视口：胶囊位于 y=80..100，上方仅 72px、下方仅 52px，扣除 effectiveVMargin(6px) 后可用空间 66px (< 100)
      const tinyCapsule = new MiniElement('button');
      tinyCapsule._rect = { left: 100, right: 180, top: 80, bottom: 100, width: 80, height: 20 };
      const tinyPos = computeUpwardPopoverPosition(tinyCapsule, 296, 190, 12, 8, 12);
      assert.ok(tinyPos.maxHeight <= 66 && tinyPos.maxHeight > 0, `极矮视口 maxHeight 须严格受实际可用空间约束，实得 ${tinyPos.maxHeight}`);
      assert.ok(tinyCapsule._rect.top - 8 - tinyPos.maxHeight >= 0, '向上弹出顶部不得越出视口 y < 0');

      // 2. 115px 极窄分栏
      const narrowPane = doc.createElement('div');
      narrowPane.setAttribute('data-testid', 'conversation-view');
      narrowPane._rect = { left: 10, right: 125, top: 0, bottom: 600, width: 115, height: 600 };
      const narrowHost = doc.createElement('div');
      narrowPane.appendChild(narrowHost);
      doc.body.appendChild(narrowPane);
      const shadow = narrowHost.attachShadow({ mode: 'open' });
      const narrowCap = new MiniElement('button');
      narrowCap._rootNode = shadow;
      narrowCap._rect = { left: 20, right: 110, top: 500, bottom: 520, width: 90, height: 20 };

      fakeWin.innerHeight = 600;
      const narrowPos = computeUpwardPopoverPosition(narrowCap, 344, 190, 12, 8, 12);
      assert.ok(narrowPos.left >= 10 && narrowPos.left + narrowPos.width <= 125, `极窄分栏弹窗(${narrowPos.left}..${narrowPos.left + narrowPos.width})不得越界 10..125`);

      const pop = new MiniElement('div');
      const arrow = new MiniElement('div');
      applyPopoverGeometry(pop, arrow, narrowPos, { force: true });
      assert.equal(pop.classList.contains('is-narrow'), true, '宽 <= 230px 时应标记 is-narrow 允许上下文表头换行');
      assert.equal(pop.style.getPropertyValue('--hud-popover-max-height'), `${narrowPos.maxHeight}px`);

      // 3. 捕获阶段被动 scroll 监听：宿主滚动重定位、Popover 自身 host 内滚动忽略
      const composer = doc.createElement('div');
      composer.className = 'surface-composer';
      doc.body.appendChild(composer);
      const inst = new HudInstance('pane-scroll', { isPrimaryPane: true });
      inst.mount(composer);
      inst.showPopover('session');
      let repositionCalls = 0;
      const origReposition = inst.repositionActivePopover.bind(inst);
      inst.repositionActivePopover = (force) => {
        repositionCalls++;
        return origReposition(force);
      };
      const scrollReg = winListeners.find((l) => l.type === 'scroll');
      assert.ok(scrollReg && scrollReg.opts?.capture === true && scrollReg.opts?.passive === true, '必须注册 passive+capture scroll 监听');
      scrollReg.fn({ composedPath: () => [inst.host] });
      assert.equal(repositionCalls, 0, 'Popover 内部自身滚动不得触发外层重定位');
      scrollReg.fn({ composedPath: () => [doc.body] });
      assert.equal(repositionCalls, 1, '外部宿主滚动应触发 Popover 实时重定位');
      inst.dispose();
    } finally {
      globalThis.window = prevWin;
      globalThis.document = prevDoc;
    }
  });
});

describe('HR-03 & HR-07: CdpHudBridge 远端局部失败/截断保护与异步并发竞态', () => {
  const mkSummary = (cascadeId, overrides = {}) => ({
    cascadeId,
    stepCount: 12,
    status: 3,
    lastModifiedTime: '2026-06-01T00:00:00Z',
    ...overrides,
  });

  const mkStep = (idx, type, modelUsage = null) => ({
    idx,
    type,
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      startedAt: new Date(1_750_000_000_000 + idx * 2000).toISOString(),
      completedAt: new Date(1_750_000_001_000 + idx * 2000).toISOString(),
      ...(modelUsage ? { modelUsage } : {}),
    },
  });

  it('HR-03: trajectoriesRes 超时保留 BTW 克隆前缀去重与子缓存；主单端失败回退缓存；截断子轨迹不标终态且分页 authExpired 切入 unbridged', async () => {
    const pushed = [];
    const fakeCdp = {
      send: async () => ({}),
      evaluate: async (expr) => {
        const marker = '))(';
        const idx = expr.indexOf(marker);
        if (idx >= 0) pushed.push(JSON.parse(expr.slice(idx + marker.length, -1)));
        return true;
      },
    };

    const btwId = '11111111-1111-1111-1111-111111111111';
    const childId = '22222222-2222-2222-2222-222222222222';
    let mode = 'full';

    const rpcClient = {
      probeUserAndQuota: async () => ({ ok: false, reason: 'rpc_error', authExpired: false }),
      getAllCascadeTrajectories: async () => {
        if (mode === 'traj_timeout') {
          return { ok: false, reason: 'timeout', authExpired: false, error: 'timeout' };
        }
        return {
          ok: true,
          latencyMs: 5,
          data: [
            mkSummary(btwId, { trajectoryType: 22, forkStepIndex: 1, stepCount: 4 }),
            mkSummary(childId, { parentConversationId: btwId, rootConversationId: btwId, stepCount: 2, status: 3 }),
          ],
        };
      },
      getTrajectorySteps: async (cid) => {
        if (cid === btwId) {
          if (mode === 'steps_fail') {
            return { ok: false, reason: 'timeout', authExpired: false };
          }
          if (mode === 'page_auth_expired') {
            return { ok: true, complete: false, authExpired: true, data: [], latencyMs: 5 };
          }
          return {
            ok: true,
            complete: true,
            latencyMs: 5,
            data: [
              mkStep(0, 14),
              mkStep(1, 15, { rawInputTokens: 9000, outputTokens: 1000 }),
              mkStep(2, 14),
              mkStep(3, 15, { rawInputTokens: 100, outputTokens: 50 }),
            ],
          };
        }
        // child
        if (mode === 'child_partial') {
          return {
            ok: true,
            complete: false,
            partialReason: 'timeout',
            latencyMs: 5,
            data: [mkStep(0, 15, { rawInputTokens: 20, outputTokens: 10 })],
          };
        }
        return {
          ok: true,
          complete: true,
          latencyMs: 5,
          data: [mkStep(0, 15, { rawInputTokens: 20, outputTokens: 10 })],
        };
      },
      getGeneratorMetadata: async () => ({ ok: true, complete: true, latencyMs: 5, data: [] }),
      getExecutorMetadata: async () => ({ ok: true, latencyMs: 5, data: null }),
    };

    const bridge = new CdpHudBridge({ pollIntervalMs: 0 });
    try {
      await bridge.attachToTarget('t-ssh', fakeCdp, () => 1, 'GRAVITYBOX-localization-v1', {
        sourceKind: 'remote',
        remoteKey: 'rk-1',
        hostLabel: 'dev-box',
        origin: 'https://ssh.local',
        rpcClient,
      });

      bridge.handleRawBindingPayload(
        't-ssh',
        JSON.stringify({
          type: 'SESSION_ATTACHED',
          conversationId: btwId,
          cascadeId: 'slot-btw',
          paneSlotId: 'slot-btw',
          paneKind: 'btw',
          sessionRevision: 1,
          isStreaming: false,
          timestamp: Date.now(),
        })
      );
      await new Promise((r) => setTimeout(r, 40));
      const first = pushed.at(-1);
      assert.equal(first.availability, 'ready');
      // forkStepIndex=1 剔除 idx<=1 (9000+1000)，仅计步 3 (100+50=150) + 子步 (20+10=30) = 180
      assert.equal(first.tokens.totalTokens, 180, 'BTW 首次应剔除父克隆前缀并保留子轨迹');

      // 场景 1：仅 GetAllCascadeTrajectories 超时 -> 必须保留 cached summary 的 forkStepIndex 去重，不暴涨至 10180，且标 partial
      mode = 'traj_timeout';
      await bridge.refreshPaneMetrics('t-ssh::slot-btw', true);
      const afterTrajFail = pushed.at(-1);
      assert.equal(afterTrajFail.availability, 'partial');
      assert.equal(afterTrajFail.tokens.totalTokens, 180, 'trajectoriesRes 超时不得破坏 BTW 克隆前缀去重或清空子轨迹');

      // 场景 2：主 stepsRes 失败而 genRes 成功 -> 沿用旧缓存 steps 不归零
      mode = 'steps_fail';
      await bridge.refreshPaneMetrics('t-ssh::slot-btw', true);
      const afterStepsFail = pushed.at(-1);
      assert.equal(afterStepsFail.availability, 'partial');
      assert.equal(afterStepsFail.tokens.totalTokens, 180, 'stepsRes 单端失败须回退缓存不跌零');

      // 场景 3：子轨迹分页截断 (ok: true, complete: false) -> 不标终态，总状态 partial
      bridge.remoteSessionCache.clear();
      mode = 'child_partial';
      await bridge.refreshPaneMetrics('t-ssh::slot-btw', true);
      const afterChildPartial = pushed.at(-1);
      assert.equal(afterChildPartial.availability, 'partial');
      const cacheEntry = [...bridge.remoteSessionCache.values()][0];
      assert.equal(cacheEntry.childTrajectories[0]?.isTerminal, false, '截断子轨迹绝不得标记 isTerminal=true 固化缓存');

      // 场景 4：分页中途 authExpired (ok: true, complete: false, authExpired: true) -> 切入 remote_unbridged
      mode = 'page_auth_expired';
      await bridge.refreshPaneMetrics('t-ssh::slot-btw', true);
      const afterAuth = pushed.at(-1);
      assert.equal(afterAuth.availability, 'remote_unbridged', 'ok:true + authExpired:true 必须切入 remote_unbridged');
    } finally {
      bridge.dispose();
    }
  });

  it('HR-07: 远端切会话不阻塞且中止旧批次、detachTarget 零僵尸键、recomputeFromCacheOnly 不丢鲜活数据且序号单调', async () => {
    const pushed = [];
    let pushGate = null;
    const fakeCdp = {
      send: async () => ({}),
      evaluate: async (expr) => {
        if (pushGate) await pushGate();
        const marker = '))(';
        const idx = expr.indexOf(marker);
        if (idx >= 0) pushed.push(JSON.parse(expr.slice(idx + marker.length, -1)));
        return true;
      },
    };

    const convA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const convB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const childrenOfA = Array.from({ length: 8 }, (_, i) => `00000000-0000-0000-0000-00000000000${i + 1}`);
    let releaseBatch1;
    const batch1Gate = new Promise((r) => { releaseBatch1 = r; });
    const fetchedChildrenOfA = [];
    let batch1StartedResolve;
    const batch1Started = new Promise((r) => { batch1StartedResolve = r; });

    let liveFetchCountB = 0;
    let releaseLiveB;
    let liveBStartedResolve;
    const liveBGate = new Promise((r) => { releaseLiveB = r; });
    const liveBStarted = new Promise((r) => { liveBStartedResolve = r; });

    const rpcClient = {
      probeUserAndQuota: async () => ({ ok: false, reason: 'rpc_error', authExpired: false }),
      getAllCascadeTrajectories: async () => ({
        ok: true,
        latencyMs: 1,
        data: [
          mkSummary(convA),
          mkSummary(convB),
          ...childrenOfA.map((cid) => mkSummary(cid, { parentConversationId: convA, rootConversationId: convA })),
        ],
      }),
      getTrajectorySteps: async (cid) => {
        if (childrenOfA.includes(cid)) {
          fetchedChildrenOfA.push(cid);
          if (fetchedChildrenOfA.length === 1) batch1StartedResolve();
          await batch1Gate;
          return { ok: true, complete: true, latencyMs: 1, data: [mkStep(0, 15, { rawInputTokens: 10, outputTokens: 5 })] };
        }
        if (cid === convB) {
          liveFetchCountB++;
          if (liveFetchCountB === 2) {
            liveBStartedResolve();
            await liveBGate;
            return { ok: true, complete: true, latencyMs: 1, data: [mkStep(0, 15, { rawInputTokens: 500, outputTokens: 200 })] };
          }
          return { ok: true, complete: true, latencyMs: 1, data: [mkStep(0, 15, { rawInputTokens: 100, outputTokens: 50 })] };
        }
        return { ok: true, complete: true, latencyMs: 1, data: [mkStep(0, 15, { rawInputTokens: 50, outputTokens: 20 })] };
      },
      getGeneratorMetadata: async () => ({ ok: true, complete: true, latencyMs: 1, data: [] }),
    };

    const bridge = new CdpHudBridge({ pollIntervalMs: 0 });
    try {
      await bridge.attachToTarget('t-race', fakeCdp, () => 1, 'GRAVITYBOX-localization-v1', {
        sourceKind: 'remote',
        remoteKey: 'rk-race',
        hostLabel: 'host-race',
        origin: 'https://race.local',
        rpcClient,
      });

      // 1. 挂载 A，挂起在子轨迹第 1 批 (前 4 个)
      bridge.handleRawBindingPayload('t-race', JSON.stringify({
        type: 'SESSION_ATTACHED', conversationId: convA, cascadeId: 'slot-1', paneSlotId: 'slot-1', sessionRevision: 1, timestamp: Date.now(),
      }));
      await batch1Started;

      // 切换到 B（同 paneSlotId）-> 不被 A 阻塞，立即完成首次推送
      bridge.handleRawBindingPayload('t-race', JSON.stringify({
        type: 'SESSION_ATTACHED', conversationId: convB, cascadeId: 'slot-1', paneSlotId: 'slot-1', sessionRevision: 2, timestamp: Date.now(),
      }));
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(pushed.some((m) => m.conversationId === convB && m.tokens.totalTokens === 150), '切至会话 B 必须立即推送，不被旧会话 A 锁饿死');

      // 放行 A 第 1 批，断言 A 立即早退，绝不发起第 2 批 (children 5..8)
      releaseBatch1();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(fetchedChildrenOfA.length, 4, '旧会话 A 失活后必须在批次间早退，不得再发第 2 批子 RPC');

      // 2. 实时远端轮询 B（返回 700 tok）在途期间触发 refreshAllForLocaleChange (recomputeFromCacheOnly: true)
      const livePollPromise = bridge.refreshPaneMetrics('t-race::slot-1', false);
      await liveBStarted;
      await bridge.refreshAllForLocaleChange();
      assert.equal(pushed.at(-1).tokens.totalTokens, 150, '语言切换先从缓存推 150 tok');
      releaseLiveB();
      await livePollPromise;
      assert.equal(pushed.at(-1).tokens.totalTokens, 700, '在途实时远端新数据 (700 tok) 必须以更高序号送达，不得被 recomputeFromCacheOnly 超车丢弃');

      // 3. detachTarget 期间在途 pollActiveSessions 结束后不得向 remotePollTokenByTarget 回写僵尸键
      let holdDetachResolve;
      const holdDetach = new Promise((r) => { holdDetachResolve = r; });
      const origGetSteps = rpcClient.getTrajectorySteps;
      rpcClient.getTrajectorySteps = async () => {
        await holdDetach;
        return { ok: true, complete: true, latencyMs: 1, data: [] };
      };
      const pollPromise = bridge.pollActiveSessions(true);
      bridge.detachTarget('t-race');
      holdDetachResolve();
      await pollPromise;
      assert.equal(bridge.remotePollTokenByTarget.size, 0, 'detachTarget 后 remotePollTokenByTarget 不得残留僵尸键');
      rpcClient.getTrajectorySteps = origGetSteps;

      // 4. commitMetricsIfChanged: 新包 (seq=200) 先于旧包 (seq=100) 完成 pushMetricsToTarget 时，序号绝不倒退
      await bridge.attachToTarget('t-order', fakeCdp, () => 1, 'GRAVITYBOX-localization-v1', { sourceKind: 'local' });
      bridge.handleRawBindingPayload('t-order', JSON.stringify({
        type: 'SESSION_ATTACHED', conversationId: 'conv-order', cascadeId: 'slot-o', paneSlotId: 'slot-o', sessionRevision: 1, timestamp: Date.now(),
      }));
      const paneSession = bridge.activePanes.get('t-order::slot-o');
      const mOld = buildConversationHudMetrics({ conversationId: 'conv-order', paneSlotId: 'slot-o', sessionRevision: 1, metricsSequence: 100, steps: [] });
      const mNew = buildConversationHudMetrics({ conversationId: 'conv-order', paneSlotId: 'slot-o', sessionRevision: 1, metricsSequence: 200, steps: [{ stepType: 15, status: 3, rawInputTokens: 10, outputTokens: 5, hasUsage: true }] });
      let releaseOldPush;
      let callIdx = 0;
      pushGate = () => {
        callIdx++;
        if (callIdx === 1) return new Promise((r) => { releaseOldPush = r; });
        return Promise.resolve();
      };
      const oldCommit = bridge.commitMetricsIfChanged('t-order::slot-o', paneSession, mOld, 100, true);
      const newCommit = bridge.commitMetricsIfChanged('t-order::slot-o', paneSession, mNew, 200, true);
      await newCommit;
      assert.equal(paneSession.metricsSequence, 200);
      const keyAfterNew = paneSession.lastMetricsKey;
      releaseOldPush();
      await oldCommit;
      assert.equal(paneSession.metricsSequence, 200, '迟到旧包完成 push 后绝不得倒退 metricsSequence');
      assert.equal(paneSession.lastMetricsKey, keyAfterNew, '迟到旧包完成 push 后绝不得覆写 lastMetricsKey');
    } finally {
      bridge.dispose();
    }
  });
});

describe('HR-04 & HR-12 & HR-14: 多标签子分栏隔离、热升级签名、HUD-only 桩替换与变异循环优化', () => {
  it('HR-04: 隐藏运行中 subagent 标签不串扰可见空闲 BTW 标签；可见 subagent 仍识别顶栏 Stop subagent', () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const doc = makeFakeDom();
    const fakeWin = {
      innerWidth: 1200,
      innerHeight: 800,
      getComputedStyle: (el) => ({
        display: el.style?.display || 'block',
        visibility: el.style?.visibility || 'visible',
        opacity: '1',
      }),
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = doc;
    globalThis.window = fakeWin;
    try {
      const subpane = doc.createElement('div');
      subpane.setAttribute('data-media-drop-scope', 'subpane');
      subpane._rect = { left: 700, right: 1180, top: 0, bottom: 800, width: 480, height: 800 };

      // 隐藏的运行中 Subagent 标签
      const hiddenSubTab = doc.createElement('div');
      hiddenSubTab.setAttribute('data-testid', 'subagent-tab-conversation');
      hiddenSubTab.setAttribute('data-cascade-id', '33333333-3333-3333-3333-333333333333');
      hiddenSubTab.style.display = 'none';
      const hiddenCancel = doc.createElement('button');
      hiddenCancel.setAttribute('data-testid', 'input-cancel-button');
      const hiddenSpinner = doc.createElement('div');
      hiddenSpinner.setAttribute('data-testid', 'status-loading-spinner');
      const hiddenModel = doc.createElement('button');
      hiddenModel.setAttribute('data-testid', 'model-selector-trigger');
      hiddenModel.setAttribute('data-model-id', 'claude-opus-4-6-hidden');
      const hiddenComposer = doc.createElement('div');
      hiddenComposer.className = 'surface-composer';
      hiddenComposer.appendChild(hiddenModel);
      hiddenSubTab.appendChild(hiddenCancel);
      hiddenSubTab.appendChild(hiddenSpinner);
      hiddenSubTab.appendChild(hiddenComposer);

      // 可见的空闲 BTW 标签
      const visibleBtwTab = doc.createElement('div');
      visibleBtwTab.setAttribute('data-testid', 'side-question-tab-conversation');
      visibleBtwTab.setAttribute('data-cascade-id', '44444444-4444-4444-4444-444444444444');
      const btwComposer = doc.createElement('div');
      btwComposer.className = 'surface-composer';
      const btwModel = doc.createElement('button');
      btwModel.setAttribute('data-testid', 'model-selector-trigger');
      btwModel.setAttribute('data-model-id', 'gemini-3-flash-btw');
      btwComposer.appendChild(btwModel);
      visibleBtwTab.appendChild(btwComposer);

      subpane.appendChild(hiddenSubTab);
      subpane.appendChild(visibleBtwTab);
      doc.body.appendChild(subpane);

      const manager = new AntigravityHudManager();
      manager.reconcileMounts([subpane]);
      const inst = [...manager.instances.values()][0];
      assert.ok(inst);
      assert.equal(inst.getCurrentConvId(), '44444444-4444-4444-4444-444444444444');
      assert.equal(inst.activityPhase, 'idle', '隐藏运行中 Subagent 标签不得污染可见空闲 BTW 标签');
      assert.equal(inst.isStreaming, false);
      assert.equal(inst.currentModelId, 'gemini-3-flash-btw', '模型探测必须限定于当前可见子标签');

      // 切换可见性：隐藏 BTW，显示 Subagent 并在 subpane 顶栏放 Stop subagent 按钮
      visibleBtwTab.style.display = 'none';
      hiddenSubTab.style.display = 'block';
      hiddenCancel.remove();
      const topStopBtn = doc.createElement('button');
      topStopBtn.setAttribute('aria-label', 'Stop subagent');
      subpane.appendChild(topStopBtn);

      manager.reconcileMounts([subpane]);
      assert.equal(inst.getCurrentConvId(), '33333333-3333-3333-3333-333333333333');
      assert.equal(inst.isStreaming, true, '可见 Subagent 标签仍可识别 subpane 顶栏 Stop subagent 按钮');

      // HR-14: viewToSlotId 为 null 时不抛错
      manager.viewToSlotId = null;
      assert.doesNotThrow(() => manager.reconcileMounts([subpane]));
      manager.dispose();
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  });

  it('2.36.0: 辅助分栏悬浮输入框隔离与 subagent-tab-content 子分栏识别', () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const doc = makeFakeDom();
    const fakeWin = {
      innerWidth: 1200,
      innerHeight: 800,
      location: { pathname: '/c/99999999-9999-9999-9999-999999999999', search: '' },
      getComputedStyle: (el) => ({
        display: el.style?.display || 'block',
        visibility: el.style?.visibility || 'visible',
        opacity: '1',
      }),
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = doc;
    globalThis.window = fakeWin;
    try {
      // 1. 仅存在 aux-pane-floating-composer（折叠胶囊与展开态），无 conversation-view：绝不挂载 HUD
      const floatingHost = doc.createElement('div');
      floatingHost.setAttribute('data-testid', 'aux-pane-floating-composer-host');
      const collapsedFloating = doc.createElement('div');
      collapsedFloating.setAttribute('data-testid', 'aux-pane-floating-composer');
      collapsedFloating.setAttribute('data-mode', 'collapsed');
      collapsedFloating.className = 'agy-floating-composer-pill surface-composer';
      const expandedFloating = doc.createElement('div');
      expandedFloating.setAttribute('data-testid', 'aux-pane-floating-composer');
      expandedFloating.setAttribute('data-mode', 'expanded');
      const expandedBox = doc.createElement('div');
      expandedBox.setAttribute('data-testid', 'agent-input-box');
      const expandedSurface = doc.createElement('div');
      expandedSurface.className = 'surface-composer';
      expandedBox.appendChild(expandedSurface);
      expandedFloating.appendChild(expandedBox);
      floatingHost.appendChild(collapsedFloating);
      floatingHost.appendChild(expandedFloating);
      doc.body.appendChild(floatingHost);

      const manager = new AntigravityHudManager();
      manager.reconcileMounts();
      assert.equal(manager.instances.size, 0, '独立悬浮输入框绝不得触发 standaloneBoxes 挂载 HUD');
      assert.equal(manager.resolveComposerElement(collapsedFloating), null);
      assert.equal(manager.resolveComposerElement(expandedFloating), null);
      floatingHost.remove();

      // 2. conversation-view 前置嵌套 subagent-tab-content 与 floating-composer 时，主栏须跳过它们准确命中主输入框
      const convView = doc.createElement('div');
      convView.setAttribute('data-testid', 'conversation-view');
      convView.setAttribute('data-cascade-id', '11111111-1111-1111-1111-111111111111');

      const nestedSubContent = doc.createElement('div');
      nestedSubContent.setAttribute('data-testid', 'subagent-tab-content');
      const nestedSubComposer = doc.createElement('div');
      nestedSubComposer.className = 'surface-composer';
      nestedSubContent.appendChild(nestedSubComposer);
      convView.appendChild(nestedSubContent);

      const nestedFloatHost = doc.createElement('div');
      nestedFloatHost.setAttribute('data-testid', 'aux-pane-floating-composer-host');
      const nestedFloatComposer = doc.createElement('div');
      nestedFloatComposer.setAttribute('data-testid', 'aux-pane-floating-composer');
      nestedFloatComposer.setAttribute('data-mode', 'collapsed');
      nestedFloatComposer.className = 'surface-composer';
      nestedFloatHost.appendChild(nestedFloatComposer);
      convView.appendChild(nestedFloatHost);

      const mainBox = doc.createElement('div');
      mainBox.setAttribute('data-testid', 'agent-input-box');
      const mainComposer = doc.createElement('div');
      mainComposer.className = 'surface-composer';
      mainBox.appendChild(mainComposer);
      convView.appendChild(mainBox);
      doc.body.appendChild(convView);

      assert.equal(
        manager.resolveComposerElement(convView),
        mainComposer,
        '主栏 resolveComposerElement 必须跳过 subagent-tab-content 与 floating-composer 命中主输入框'
      );

      // 2b. 悬浮输入框内的模型触发按钮与流式停止按钮不得污染主栏 pickNonNested / resolveActiveModel / resolveActivityPhase
      const floatModelBtn = doc.createElement('button');
      floatModelBtn.setAttribute('data-testid', 'model-selector-trigger');
      floatModelBtn.setAttribute('data-model-id', 'gemini-floating-wrong');
      floatModelBtn.textContent = 'Gemini Floating Wrong';
      const floatCancelBtn = doc.createElement('button');
      floatCancelBtn.setAttribute('data-testid', 'input-cancel-button');
      nestedFloatComposer.appendChild(floatModelBtn);
      nestedFloatComposer.appendChild(floatCancelBtn);

      const mainModelBtn = doc.createElement('button');
      mainModelBtn.setAttribute('data-testid', 'model-selector-trigger');
      mainModelBtn.setAttribute('data-model-id', 'claude-opus-4-6');
      mainModelBtn.textContent = 'Claude Opus 4.6';
      mainComposer.appendChild(mainModelBtn);

      assert.equal(
        manager.pickNonNested(convView, '[data-testid="model-selector-trigger"]'),
        mainModelBtn,
        'pickNonNested 必须跳过 aux-pane-floating-composer 内的节点'
      );
      assert.equal(
        manager.resolveActiveModel(convView, 1),
        'claude-opus-4-6',
        'resolveActiveModel 必须忽略悬浮输入框内的模型按钮'
      );
      assert.equal(
        manager.resolveActivityPhase(convView, { composer: mainComposer }),
        'idle',
        'resolveActivityPhase 必须忽略悬浮输入框内的 input-cancel-button 流式信号'
      );

      // 3. subagent-tab-content 作为子分栏时须正确识别为 subagent 且隔离 URL 主会话 UUID
      const standaloneSubContent = doc.createElement('div');
      standaloneSubContent.setAttribute('data-testid', 'subagent-tab-content');
      const ctx = manager.inferPaneContext(standaloneSubContent);
      assert.equal(ctx.paneKind, 'subagent');
      assert.equal(ctx.isSubpane, true);
      assert.equal(ctx.isSubagentPane, true);
      assert.equal(
        manager.resolveConversationId(standaloneSubContent, null, 1),
        'default',
        'subagent-tab-content 不得回退读取 URL 中的主会话 UUID'
      );

      manager.dispose();
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  });

  it('HR-12: buildSig 纳入 boot.runtimeId 触发热升级替换；独立 hud-runtime 与 engine 升级协同工作', () => {
    const engineCode = readFileSync(new URL('../dist/engine.js', import.meta.url), 'utf8');
    const hudCode = readFileSync(new URL('../dist/hud-runtime.js', import.meta.url), 'utf8');
    const doc = makeFakeDom();
    const sandbox = {
      location: { origin: 'http://127.0.0.1:9999', pathname: '/fixture', href: 'http://127.0.0.1:9999/fixture' },
      document: doc,
      window: {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener() {},
        removeEventListener() {},
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', colorScheme: '', backgroundColor: '' }),
      },
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11, DOCUMENT_POSITION_FOLLOWING: 4 },
      NodeFilter: { SHOW_TEXT: 4 },
      MutationObserver: class { observe() {} disconnect() {} },
      CSS: { escape: (s) => s },
      URL,
      performance,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      AbortController,
      console,
    };
    sandbox.globalThis = sandbox;

    // 1. 以独立 hud-runtime 启动 HUD-only 模式 (runtimeId = 'v1')，无需加载 engine.js 与词典
    sandbox.__GRAVITYBOX_HUD_BOOT__ = {
      origin: 'http://127.0.0.1:9999',
      path: '/fixture',
      runtimeId: 'v1',
      hudEnabled: true,
      locale: 'en',
      standalone: true,
    };
    runInNewContext(hudCode, sandbox, { filename: 'hud-runtime-v1.js' });
    assert.equal(sandbox.__GRAVITYBOX_ENGINE_V1__, undefined, '独立 HUD-only 注入不应创建翻译引擎实例');
    const hudV1 = sandbox.__GRAVITYBOX_HUD_V1__;
    assert.equal(hudV1?.active, true);
    assert.equal(hudV1?.isStandalone?.(), true);
    assert.ok(hudV1?.__hudBuildSig.startsWith('v1:'), `buildSig 必须前缀包含 runtimeId，实得 ${hudV1?.__hudBuildSig}`);

    // 2. 切 runtimeId = 'v2' 并叠加注入 engine.js + hud-runtime.js -> 热替换 HUD 且启动完整翻译引擎
    let v1Disposed = false;
    const origDispose = hudV1.dispose;
    hudV1.dispose = () => {
      v1Disposed = true;
      return origDispose();
    };
    sandbox.__GRAVITYBOX_BOOT__ = {
      origin: 'http://127.0.0.1:9999',
      path: '/fixture',
      runtimeId: 'v2',
      translationEnabled: true,
      hudEnabled: true,
      dictionary: { schema: 1, version: '1.0', entries: { Settings: '设置' } },
    };
    sandbox.__GRAVITYBOX_HUD_BOOT__ = {
      origin: 'http://127.0.0.1:9999',
      path: '/fixture',
      runtimeId: 'v2',
      hudEnabled: true,
      locale: 'zh-Hans',
      standalone: false,
    };
    runInNewContext(engineCode, sandbox, { filename: 'engine-v2.js' });
    runInNewContext(hudCode, sandbox, { filename: 'hud-runtime-v2.js' });
    assert.equal(sandbox.__GRAVITYBOX_ENGINE_V1__.state().hudOnly, undefined, '完整模式必须运行翻译引擎');
    assert.equal(typeof sandbox.__GRAVITYBOX_ENGINE_V1__.toggleLanguage, 'function');
    assert.equal(v1Disposed, true, 'runtimeId 变更时必须 dispose 旧 HUD 并热替换');
    assert.equal(sandbox.__GRAVITYBOX_HUD_V1__.isStandalone(), false, '共存模式下应把路由守卫交回 engine');
    assert.ok(sandbox.__GRAVITYBOX_HUD_V1__.__hudBuildSig.startsWith('v2:'));
    sandbox.__GRAVITYBOX_ENGINE_V1__.dispose();
  });
});

describe('HR-05 & HR-08 & HR-14: metrics-engine 跨轮子步、swarm_wait 排除、代数防回填与非前缀 contextSteps', () => {
  it('HR-05 & HR-14: 跨轮活跃子步不冻结且本轮夹紧、swarm_wait 完工不计入工具用时、乱序 contextSteps 一致', () => {
    const nowSec = Date.now() / 1000;
    const turn1User = { stepType: 14, status: 3, startTimeSeconds: nowSec - 50, endTimeSeconds: nowSec - 50 };
    const turn2User = { stepType: 14, status: 3, startTimeSeconds: nowSec - 20, endTimeSeconds: nowSec - 20 };
    const runningCrossTurnChild = {
      stepType: 16,
      status: 2, // RUNNING
      toolCallName: 'run_command',
      startTimeSeconds: nowSec - 45,
      isSubagentStep: true,
    };

    const mCross = buildConversationHudMetrics({
      conversationId: 'conv-hr05',
      isStreaming: true,
      isSubagentRunning: true,
      runningSubagentCount: 1,
      contextSteps: [turn1User, turn2User],
      steps: [turn1User, runningCrossTurnChild, turn2User], // 非前缀顺序，同时验证 HR-14
    });
    assert.equal(mCross.session.activeToolStepCount, 1, '跨轮活跃子工具步必须被计入 activeToolStepCount');
    assert.ok(Math.abs(mCross.session.inFlightToolDurationSeconds - 45) < 1.5, `全会话在途工具耗时应约为 45s，实得 ${mCross.session.inFlightToolDurationSeconds}`);
    assert.ok(Math.abs(mCross.session.currentTurnToolDurationSeconds - 20) < 1.5, `本轮工具耗时应夹紧至约 20s，实得 ${mCross.session.currentTurnToolDurationSeconds}`);

    const waitTurnUser = { stepType: 14, status: 3, startTimeSeconds: nowSec - 750, endTimeSeconds: nowSec - 750 };
    const swarmWaitStep = {
      stepType: 16,
      status: 3, // DONE
      toolCallName: 'default_api:swarm_wait',
      startTimeSeconds: nowSec - 700,
      endTimeSeconds: nowSec - 100,
    };
    const realToolStep = {
      stepType: 16,
      status: 3,
      toolCallName: 'read_file',
      startTimeSeconds: nowSec - 100,
      endTimeSeconds: nowSec - 95,
    };
    const childSwarmWaitStep = {
      stepType: 16,
      status: 3,
      toolCallName: 'swarm_wait',
      startTimeSeconds: nowSec - 650,
      endTimeSeconds: nowSec - 120,
      isSubagentStep: true,
    };
    const mWait = buildConversationHudMetrics({
      conversationId: 'conv-hr05-wait',
      isStreaming: false,
      contextSteps: [waitTurnUser, swarmWaitStep, realToolStep],
      steps: [waitTurnUser, swarmWaitStep, realToolStep, childSwarmWaitStep],
    });
    assert.equal(mWait.session.toolDurationSeconds, 5, '已完成的 swarm_wait 休眠时长不得计入 toolDurationSeconds');
    assert.equal(mWait.session.currentTurnToolDurationSeconds, 5, '已完成的 swarm_wait 不得计入 currentTurnToolDurationSeconds');
  });

  it('HR-08: invalidatePricingCache 隔离在途旧定价读、clearCache 隔离在途 DB 读回填', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'gb-hr08-'));
    try {
      const convDir = join(tmp, 'conversations');
      const stateDir = join(tmp, 'state');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(convDir, { recursive: true });
      await mkdir(stateDir, { recursive: true });

      const remotePricingPath = join(stateDir, 'remote_pricing.json');
      const writePrice = async (inputPrice) => {
        await writeFile(
          remotePricingPath,
          JSON.stringify({
            feedVersion: '2099-01-01',
            feedUpdatedAt: '2099-01-01T00:00:00Z',
            prices: {
              'hr08-test-model': { model: 'HR08 Test Model', input: inputPrice, output: 10, cached: 1, cacheWrite: 2 },
            },
          })
        );
      };
      await writePrice(3.5);

      const engine = new ConversationMetricsEngine({ conversationsDir: convDir, stateDir });
      // 并发旧读 + 覆盖文件 + invalidatePricingCache + 新读
      const oldRead = engine.getEffectivePricingTable();
      await writePrice(9.25);
      engine.invalidatePricingCache();
      const newRead = engine.getEffectivePricingTable();
      const [, newTable] = await Promise.all([oldRead, newRead]);
      assert.equal(newTable['hr08-test-model']?.input, 9.25, 'invalidatePricingCache 后必须读到新费率');
      assert.equal(engine.cachedPricingTable?.table?.['hr08-test-model']?.input, 9.25, '旧 promise 绝不可将旧费率回写覆盖新缓存');

      // 构造最小有效 SQLite 对话库，验证 clearCache() 隔离在途读取回填
      const convId = '55555555-5555-5555-5555-555555555555';
      const dbPath = join(convDir, `${convId}.db`);
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)');
        const blob = Buffer.from([0x08, 0x01]);
        db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(0, 14, 3, blob);
      } finally {
        db.close();
      }
      const inFlightMetrics = engine.getConversationMetrics({ conversationId: convId });
      engine.clearCache();
      await inFlightMetrics;
      assert.equal(engine.cache.size, 0, 'clearCache 后在途读取 resolve 绝不得重新填充 cache');
      assert.equal(engine.terminalChildCache.size, 0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('HR-10 & HR-11: 主题探测(body[style]/alpha/显式 light)、重挂载清 Popover 状态与单调走表', () => {
  it('HR-10 + CE-13: 主题签名含 body[style]、body 优先 html、rgba(alpha=0) 不误判深色、CSS 含标准后置 :host([data-theme="light"])', () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const doc = makeFakeDom();
    let computedBg = 'rgba(10, 10, 12, 0)';
    let sysDark = false;
    globalThis.document = doc;
    globalThis.window = {
      innerWidth: 1024,
      innerHeight: 768,
      getComputedStyle: (el) => ({
        colorScheme: '',
        backgroundColor: el === doc.body ? computedBg : '',
      }),
      matchMedia: () => ({ matches: sysDark, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    };
    try {
      const composer = doc.createElement('div');
      doc.body.appendChild(composer);
      const inst = new HudInstance('pane-theme', { isPrimaryPane: true });
      inst.mount(composer);

      // 1. rgba(10, 10, 12, 0) 透明背景不得误判为深色
      inst.syncTheme();
      assert.equal(inst.isDarkTheme, false, '透明 rgba(10, 10, 12, 0) 必须回退系统浅色');
      assert.equal(inst.host.getAttribute('data-theme'), 'light');

      // 2. 仅变更 body[style] 必须触发签名变化与深色切换
      const sigBefore = inst.computeThemeSignature();
      computedBg = 'rgb(20, 20, 24)';
      doc.body.setAttribute('style', 'background-color: rgb(20, 20, 24)');
      assert.notEqual(inst.computeThemeSignature(), sigBefore, 'computeThemeSignature 必须包含 body[style]');
      inst.reconcile(composer);
      assert.equal(inst.isDarkTheme, true);
      assert.equal(inst.host.getAttribute('data-theme'), 'dark');

      // 3. html.dark + body.theme-light -> body 显式浅色优先，host 标 data-theme="light"
      doc.documentElement.className = 'dark';
      doc.body.className = 'theme-light';
      inst.syncTheme();
      assert.equal(inst.isDarkTheme, false);
      assert.equal(inst.host.getAttribute('data-theme'), 'light');

      // 4. CE-13: HUD_STYLES_CSS 不使用复合 :host(...):host-context(...)，并在深色块后以标准 :host([data-theme="light"]) 覆写
      assert.equal(HUD_STYLES_CSS.includes(':host(:not([data-theme="light"])):host-context'), false);
      const darkIdx = HUD_STYLES_CSS.indexOf(':host([data-theme="dark"])');
      const lightIdx = HUD_STYLES_CSS.indexOf(':host([data-theme="light"])');
      const nativeLightIdx = HUD_STYLES_CSS.indexOf(':host([data-theme="light"][data-theme-sync="native"])');
      const nativeDarkIdx = HUD_STYLES_CSS.indexOf(':host([data-theme="dark"][data-theme-sync="native"])');
      assert.ok(darkIdx > 0 && lightIdx > darkIdx, '标准 :host([data-theme="light"]) 覆写块必须位于深色规则之后');
      assert.ok(nativeLightIdx > lightIdx && nativeDarkIdx > lightIdx, '原生主题联动覆写块必须位于标准 :host([data-theme="light"]) 之后');
      inst.dispose();
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  });

  it('HR-10-THEME: parseCssColor/对比度计算与极性/实色/对比度守卫完整覆盖', () => {
    // 1. parseCssColor 多格式解析（Hex / rgb / rgba / CSS4 color(srgb) / oklab）
    assert.deepEqual(parseCssColor('#fff'), { r: 255, g: 255, b: 255, a: 1 });
    assert.deepEqual(parseCssColor('#1A1B26'), { r: 26, g: 27, b: 38, a: 1 });
    const rgbaColon = parseCssColor('rgb(14 55 65 / 50%)');
    assert.ok(rgbaColon && rgbaColon.r === 14 && rgbaColon.g === 55 && rgbaColon.b === 65 && Math.abs(rgbaColon.a - 0.5) < 1e-6);
    const srgbColor = parseCssColor('color(srgb 0.994118 0.987059 0.969412)');
    assert.ok(srgbColor && Math.round(srgbColor.r) === 254 && Math.round(srgbColor.g) === 252 && Math.round(srgbColor.b) === 247 && srgbColor.a === 1);
    const oklabWhite = parseCssColor('oklab(1 0 0)');
    assert.ok(oklabWhite && Math.round(oklabWhite.r) === 255 && Math.round(oklabWhite.g) === 255 && Math.round(oklabWhite.b) === 255);
    assert.equal(parseCssColor('not-a-color'), null);
    assert.ok(computeContrastRatio(parseCssColor('#FFFFFF'), parseCssColor('#0A0A0C')) > 18);

    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const doc = makeFakeDom();
    const rootVars = new Map();
    globalThis.document = doc;
    globalThis.window = {
      innerWidth: 1024,
      innerHeight: 768,
      getComputedStyle: (el) => {
        if (el === doc.documentElement) {
          return {
            colorScheme: '',
            backgroundColor: '',
            getPropertyValue: (name) => rootVars.get(name) || '',
          };
        }
        return { colorScheme: '', backgroundColor: '' };
      },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    };
    try {
      const composer = doc.createElement('div');
      doc.body.appendChild(composer);
      const inst = new HudInstance('pane-theme-sync', { isPrimaryPane: true });
      inst.mount(composer);

      // 无 :root 变量时不得启用 data-theme-sync
      assert.equal(inst.host.getAttribute('data-theme-sync'), null);

      // 2. 合法浅色主题（Solarized Light 实色卡片）启用 data-theme-sync="native"
      doc.body.className = 'theme-light';
      const sigInitial = inst.computeThemeSignature();
      rootVars.set('--onyx-raised', '#FEFCF7');
      rootVars.set('--foreground', '#435155');
      assert.notEqual(inst.computeThemeSignature(), sigInitial, 'computeThemeSignature 必须感知 :root CSS 变量变化');
      inst.reconcile(composer);
      assert.equal(inst.host.getAttribute('data-theme'), 'light');
      assert.equal(inst.host.getAttribute('data-theme-sync'), 'native');

      // 3. 合法深色主题（Solarized Dark）启用 data-theme-sync="native"
      doc.body.className = 'theme-dark';
      rootVars.set('--onyx-raised', '#0E3741');
      rootVars.set('--foreground', '#93A1A1');
      inst.reconcile(composer);
      assert.equal(inst.host.getAttribute('data-theme'), 'dark');
      assert.equal(inst.host.getAttribute('data-theme-sync'), 'native');

      // 4. 极性冲突（html.dark + body.theme-light + 残留深色 --onyx-raised）必须拒绝同步
      doc.documentElement.className = 'dark';
      doc.body.className = 'theme-light';
      rootVars.set('--onyx-raised', '#15151A');
      rootVars.set('--foreground', '#FFFFFF');
      inst.syncTheme();
      assert.equal(inst.host.getAttribute('data-theme'), 'light');
      assert.equal(inst.host.getAttribute('data-theme-sync'), null);

      // 5. 半透明 --card 必须拒绝同步
      doc.documentElement.className = '';
      doc.body.className = 'theme-light';
      rootVars.set('--onyx-raised', 'rgba(255, 255, 255, 0.3)');
      rootVars.set('--foreground', '#0A0A0C');
      inst.syncTheme();
      assert.equal(inst.host.getAttribute('data-theme-sync'), null);

      // 6. 低对比度组合（#16171B + #20222A）必须拒绝同步
      doc.body.className = 'theme-dark';
      rootVars.set('--onyx-raised', '#16171B');
      rootVars.set('--foreground', '#20222A');
      inst.syncTheme();
      assert.equal(inst.host.getAttribute('data-theme-sync'), null);

      // 7. 浅色仅设 --background（无 --onyx-raised / --card）时同样可激活 native 同步
      doc.documentElement.className = '';
      doc.body.className = 'theme-light';
      rootVars.delete('--onyx-raised');
      rootVars.delete('--card');
      rootVars.set('--background', '#FAF4E5');
      rootVars.set('--foreground', '#435155');
      inst.syncTheme();
      assert.equal(inst.host.getAttribute('data-theme'), 'light');
      assert.equal(inst.host.getAttribute('data-theme-sync'), 'native');

      // 8. 浅色下残留深色 --background (#1A1B26) + 浅色 --onyx-raised (#FFFFFF) 必须被极性守卫拦截
      doc.documentElement.className = '';
      doc.body.className = 'theme-light';
      rootVars.set('--background', '#1A1B26');
      rootVars.set('--onyx-raised', '#FFFFFF');
      rootVars.set('--foreground', '#0A0A0C');
      inst.syncTheme();
      assert.equal(inst.host.getAttribute('data-theme'), 'light');
      assert.equal(inst.host.getAttribute('data-theme-sync'), null);

      inst.dispose();
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  });

  it('HR-11: mount() 重挂载重置 Popover 状态防悬停假死；走表免疫 Date.now() 回拨与前跳', () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevDateNow = Date.now;
    const prevPerfNow = performance.now;
    const doc = makeFakeDom();
    globalThis.document = doc;
    globalThis.window = {
      innerWidth: 1024,
      innerHeight: 768,
      getComputedStyle: () => ({ colorScheme: '', backgroundColor: '' }),
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    };
    let fakeDateNow = 1_750_000_000_000;
    let fakePerfNow = 50_000;
    Date.now = () => fakeDateNow;
    performance.now = () => fakePerfNow;
    try {
      const composer = doc.createElement('div');
      doc.body.appendChild(composer);
      const inst = new HudInstance('pane-hr11', { isPrimaryPane: true });
      inst.mount(composer);

      // 1. 固定 tokens 弹窗后模拟 React 重挂载，验证 activePopoverId/pinnedPopoverId 清空且单击立即生效
      const tokCap = inst.shadow.querySelector('.capsule[data-capsule-id="tokens"]');
      inst.handleCapsuleClick(tokCap);
      assert.equal(inst.pinnedPopoverId, 'tokens');
      assert.equal(inst.activePopoverId, 'tokens');
      inst.host.remove();
      inst.reconcile(composer);
      assert.equal(inst.activePopoverId, null, 'mount 重建后必须重置 activePopoverId');
      assert.equal(inst.pinnedPopoverId, null, 'mount 重建后必须重置 pinnedPopoverId');
      const newTokCap = inst.shadow.querySelector('.capsule[data-capsule-id="tokens"]');
      inst.handleCapsuleClick(newTokCap);
      assert.equal(inst.pinnedPopoverId, 'tokens', '重挂载后单击一次即可重新打开固定弹窗');

      // 2. 墙钟 Date.now() 剧烈跳变（-30s / +60s）不得影响基于 performance.now() 的走表
      inst.switchConversation('conv-mono', 'gemini-3-flash', true, false, 0, null, 'generating');
      inst.updateMetrics({
        conversationId: 'conv-mono',
        sessionRevision: inst.getSessionRevision(),
        metricsSequence: 1,
        isStreaming: true,
        activityPhase: 'generating',
        session: {
          turns: 1,
          steps: 1,
          modelDurationSeconds: 10,
          inFlightModelDurationSeconds: 1,
          activeModelStepCount: 1,
          currentTurnDurationSeconds: 10,
        },
        tokens: { totalTokens: 100 },
        context: { hasUsageData: true, usedRatio: 0.1 },
      });
      fakeDateNow -= 30_000; // 墙钟回拨 30s
      fakePerfNow += 2_000; // 真实经过 2s
      inst.tickTurnClock();
      assert.ok(Math.abs(inst.turnHighWaterMark.seconds - 12) < 0.1, `墙钟回拨后高水位应为 12s，实得 ${inst.turnHighWaterMark.seconds}`);

      fakeDateNow += 90_000; // 墙钟前跳 90s
      fakePerfNow += 1_000; // 真实再经过 1s
      inst.tickTurnClock();
      assert.ok(Math.abs(inst.turnHighWaterMark.seconds - 13) < 0.1, `墙钟前跳后高水位应为 13s，实得 ${inst.turnHighWaterMark.seconds}`);

      inst.dispose();
    } finally {
      Date.now = prevDateNow;
      performance.now = prevPerfNow;
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  });
});

describe('HR-13: deep-scan 异步取消、畸形 URL 保护与 begin 竞态防监听泄漏', () => {
  it('begin 期间 dispose 零监听泄漏、step 期间 dispose 无 TypeError、畸形 href 安全忽略', async () => {
    const deepScanCode = readFileSync(new URL('../runtime/deep-scan.js', import.meta.url), 'utf8');
    const docListeners = new Set();
    let resolveDigest;
    const digestPromise = new Promise((r) => { resolveDigest = r; });

    const doc = {
      activeElement: null,
      scrollingElement: null,
      body: {},
      documentElement: {},
      querySelectorAll(sel) {
        if (sel === 'a[href]') {
          return [
            {
              href: 'http://[bad',
              getAttribute: (k) => (k === 'href' ? 'http://[bad' : null),
              getClientRects: () => [{ width: 10, height: 10 }],
              closest: () => null,
            },
            {
              href: { baseVal: '/history' }, // SVGAnimatedString 形态
              getAttribute: (k) => (k === 'href' ? '/history' : null),
              getClientRects: () => [{ width: 10, height: 10 }],
              closest: () => null,
              click() {},
            },
          ];
        }
        return [];
      },
      querySelector() {
        return null;
      },
      addEventListener(type, fn, cap) {
        docListeners.add(`${type}:${cap}:${fn.name}`);
      },
      removeEventListener(type, fn, cap) {
        docListeners.delete(`${type}:${cap}:${fn.name}`);
      },
      dispatchEvent() {},
    };

    let digestMode = 'pending';
    const engine = {
      draftState: () => ({ busy: false }),
      getLanguageMode: () => 'zh',
      collectUntranslated: () => [],
      auditUi: () => ({}),
      pluginCatalog: () => [],
      dispose: () => ({ restored: 0 }),
    };
    const sandbox = {
      __GRAVITYBOX_ENGINE_V1__: engine,
      __GRAVITYBOX_BOOT__: { path: '/', locale: 'zh-Hans', dictionary: { entries: {} } },
      document: doc,
      location: { origin: 'http://127.0.0.1:8888', pathname: '/', href: 'http://127.0.0.1:8888/' },
      history: { length: 1, back() {}, go() {} },
      innerWidth: 1200,
      getComputedStyle: () => ({ visibility: 'visible', overflowY: 'visible' }),
      crypto: {
        subtle: {
          digest: async () => (digestMode === 'pending' ? digestPromise : new Uint8Array(32).buffer),
        },
      },
      TextEncoder,
      URL,
      performance,
      setTimeout,
      clearTimeout,
    };
    sandbox.globalThis = sandbox;
    runInNewContext(deepScanCode, sandbox, { filename: 'deep-scan.js' });

    // 1. begin() 在 await editorHash() 期间触发 dispose() -> 零残留捕获监听
    const pendingBegin = engine.deepScan.begin([]);
    const concurrentBegin = await engine.deepScan.begin([]);
    assert.equal(concurrentBegin.ok, false, '并发 begin 必须被 beginPending 拦截');
    engine.dispose();
    resolveDigest(new Uint8Array(32).buffer);
    const beginRes = await pendingBegin;
    assert.equal(beginRes.ok, false);
    assert.equal(docListeners.size, 0, 'begin 挂起期间 dispose 后绝不得残留任何全局捕获监听器');

    // 2. 重新挂载并验证畸形 <a href="http://[bad"> 不抛错 + step() 挂起期间 dispose 无 TypeError
    delete engine.deepScan;
    digestMode = 'immediate';
    runInNewContext(deepScanCode, sandbox, { filename: 'deep-scan-2.js' });
    const started = await engine.deepScan.begin([]);
    assert.equal(started.ok, true);
    const stepPromise = engine.deepScan.step('history');
    setTimeout(() => engine.dispose(), 40);
    const stepRes = await stepPromise;
    assert.equal(stepRes.ok, false, 'step 挂起期间 dispose 应平滑返回 ok:false 而非抛出 TypeError');
  });

  it('D6-4: HUD 运行时子模块零顶层符号冲突、DOM 防腐选择器集中收口且与汉化模块零耦合', async () => {
    const copyRuntimeSrc = await readFile(new URL('../tools/copy-runtime.mjs', import.meta.url), 'utf8');
    const filesBlock = copyRuntimeSrc.match(/const HUD_RUNTIME_FILES\s*=\s*\[([\s\S]*?)\];/)?.[1] || '';
    const hudFiles = [...filesBlock.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.ok(hudFiles.length >= 12, `预期 HUD_RUNTIME_FILES 至少包含 12 个模块，实际为 ${hudFiles.length}`);

    const newModules = [
      'hud-dom-selectors.js',
      'hud-color-theme.js',
      'hud-format.js',
      'hud-clock.js',
      'hud-templates.js',
      'hud-dom-probe.js',
    ];
    for (const mod of newModules) {
      assert.ok(hudFiles.includes(mod), `HUD_RUNTIME_FILES 必须包含 ${mod}`);
    }

    // 1. 校验所有 HUD_RUNTIME_FILES 合并为同一 IIFE 时无重复顶层声明
    const topLevelOwners = new Map();
    const duplicates = [];
    for (const file of hudFiles) {
      const src = await readFile(new URL(`../runtime/${file}`, import.meta.url), 'utf8');
      for (const m of src.matchAll(/^(?:export\s+)?(?:async\s+function|function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm)) {
        const name = m[1];
        if (topLevelOwners.has(name)) {
          duplicates.push(`${name}: ${topLevelOwners.get(name)} vs ${file}`);
        } else {
          topLevelOwners.set(name, file);
        }
      }
      // 校验不引入汉化引擎/深扫/词典模块
      assert.doesNotMatch(
        src,
        /from\s+['"][^'"]*(?:engine\.js|deep-scan\.js|dictionary|dict\/base)/,
        `${file} 不得反向导入汉化或词典模块`
      );
    }
    assert.deepEqual(duplicates, [], `HUD 运行时模块存在顶层符号名冲突: ${duplicates.join(', ')}`);

    // 2. 校验具名官方 data-testid 选择器集中收口在 runtime/hud-dom-selectors.js，不再散落于 manager/probe 代码中
    const stripBlockAndLineComments = (s) =>
      s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    for (const file of ['hud-manager.js', 'hud-dom-probe.js']) {
      const src = await readFile(new URL(`../runtime/${file}`, import.meta.url), 'utf8');
      const codeOnly = stripBlockAndLineComments(src);
      const leakedSelectors = codeOnly.match(/\[data-testid[*^$~|]?=["'][^"']+["']\]/g) || [];
      assert.deepEqual(
        leakedSelectors,
        [],
        `${file} 不应直接硬编码具名 [data-testid=...] 选择器，应统一收口至 runtime/hud-dom-selectors.js`
      );
    }

    // 3. 验证原向后兼容导出与新防腐契约导出可用
    const selectorsMod = await import('../runtime/hud-dom-selectors.js');
    assert.ok(selectorsMod.ANTIGRAVITY_DOM_SELECTORS?.pane?.mainConversationView);
    assert.ok(selectorsMod.ANTIGRAVITY_DOM_SELECTORS?.composer?.inputBox);
    assert.ok(Array.isArray(selectorsMod.HUD_OBSERVED_ATTRIBUTES) && selectorsMod.HUD_OBSERVED_ATTRIBUTES.length >= 16);
    assert.equal(typeof HudInstance, 'function');
    assert.equal(typeof AntigravityHudManager, 'function');
    assert.equal(typeof parseCssColor, 'function');
    assert.equal(typeof computeContrastRatio, 'function');
  });
});
