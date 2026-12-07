import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CDP } from '../dist/cdp.js';
import { CdpWorkspaceBridge, WORKSPACE_BRIDGE_BINDING_NAME } from '../dist/workspace-bridge.js';
import { DEFAULT_WORKSPACE_PREFS, normalizeWorkspacePrefs } from '../dist/workspace-prefs.js';
import { WorkspaceService } from '../dist/workspace-service.js';
import { applicationTarget, resolveBundleLayout } from '../dist/application-target.js';

const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
if (!existsSync(EDGE_PATH)) {
  console.log('SKIP: Edge not installed at', EDGE_PATH);
  process.exit(0);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'gb-ws-e2e-'));
const geminiDir = join(tempRoot, 'gemini');
const projDir = join(geminiDir, 'config', 'projects');
const profileDir = join(tempRoot, 'edge-profile');
mkdirSync(projDir, { recursive: true });
mkdirSync(profileDir, { recursive: true });

writeFileSync(
  join(projDir, 'proj-alpha.json'),
  JSON.stringify({ id: 'proj-alpha', name: 'Alpha Web', projectResources: { resources: [{ gitFolder: { folderUri: 'file:///D:/alpha' } }] } })
);
writeFileSync(
  join(projDir, 'proj-beta.json'),
  JSON.stringify({ id: 'proj-beta', name: 'Beta Server', projectResources: { resources: [{ gitFolder: { folderUri: 'file:///D:/beta' } }] } })
);

const fixtureHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Antigravity Fixture</title>
<style>
  html, body { margin: 0; height: 100%; width: 100%; }
  [data-testid="sidebar-split"] { display: flex; width: 100vw; height: 100vh; }
  .native-left { width: 280px; background: #eee; }
  .native-sash { width: 1px; background: #ccc; }
  .native-main { flex: 1; display: flex; flex-direction: column; }
  [data-testid="planner-response-text"] p { font-family: system-ui, sans-serif; font-size: 14px; }
  [data-testid="conversation-view"] pre code { font-family: Consolas, monospace; font-size: 12.6px; }
</style>
</head>
<body>
  <div data-testid="sidebar-split">
    <div class="native-left">
      <button data-testid="sidebar-add-project-button" onclick="window.__LAST_NATIVE_ADD_RECT__ = this.getBoundingClientRect().toJSON()">New Project</button>
    </div>
    <div class="native-sash"><div><div data-testid="sidebar-sash"></div></div></div>
    <div class="native-main" data-testid="aux-pane-split">
      <div data-testid="conversation-view">
        <div data-testid="planner-response-text"><p id="prose-sample">Hello Antigravity</p></div>
        <pre><code id="code-sample">const x = 1;</code></pre>
        <div data-testid="agent-input-box"><textarea id="composer-input"></textarea></div>
      </div>
    </div>
  </div>
</body>
</html>`;

const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fixtureHtml);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;

let edgeProc;
let cdp;
let bridge;

try {
  edgeProc = spawn(
    EDGE_PATH,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      `${origin}/c/conv-a-1?project=proj-alpha`,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  const activePortFile = join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + 12000;
  let debugPort = 0;
  while (Date.now() < deadline) {
    if (existsSync(activePortFile)) {
      const txt = await readFile(activePortFile, 'utf8').catch(() => '');
      const firstLine = Number(txt.split(/\r?\n/)[0]);
      if (Number.isInteger(firstLine) && firstLine > 0) {
        debugPort = firstLine;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(debugPort > 0, 'Edge DevToolsActivePort ready');

  let pageTarget;
  while (Date.now() < deadline) {
    const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    pageTarget = targets.find((t) => t.type === 'page' && t.url.startsWith(origin));
    if (pageTarget) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(pageTarget, 'Page target found');

  cdp = new CDP(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  const readyDeadline = Date.now() + 8000;
  while (Date.now() < readyDeadline) {
    const ready = await cdp
      .evaluate(`document.readyState === 'complete' && location.origin === ${JSON.stringify(origin)} && !!document.body`)
      .catch(() => false);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const frameTree = await cdp.send('Page.getFrameTree');
  const world = await cdp.send('Page.createIsolatedWorld', {
    frameId: frameTree.frameTree.frame.id,
    worldName: 'GRAVITYBOX-localization-v1',
  });
  const contextId = world.executionContextId;

  let prefs = { ...DEFAULT_WORKSPACE_PREFS };
  let betaCreated = false;
  let betaRenamedTitle = '';
  const expectedLsExe = resolveBundleLayout(applicationTarget().appPath).languageServerPath;
  const wsService = new WorkspaceService({
    geminiDir,
    isWindowsPlatform: true,
    lsInspectImpl: async () => [
      {
        pid: process.pid,
        exePath: expectedLsExe,
        cmdLine: `"${expectedLsExe}"`,
        ports: [59999],
        csrfToken: 'tok',
      },
    ],
    rpcFetchImpl: async (_p, _port, path, _csrf, body) => {
      const req = JSON.parse(body || '{}');
      if (path.endsWith('/ListConversations') && !req.projectId) return { conversations: [] };
      if (path.endsWith('/ListConversations') && req.projectId === 'proj-alpha') {
        return {
          conversations: [
            {
              id: 'conv-a-1',
              metadata: { projectId: 'proj-alpha' },
              annotations: { title: 'Alpha Chat 1' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-07T01:00:00Z' },
            },
          ],
          nextPageToken: '',
        };
      }
      if (path.endsWith('/ListConversations') && req.projectId === 'proj-beta') {
        if (req.pageToken === 'page2') {
          return {
            conversations: [
              {
                id: 'conv-b-old',
                metadata: { projectId: 'proj-beta' },
                annotations: { title: 'Beta Page 2 Old' },
                state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-01T00:00:00Z' },
              },
            ],
            nextPageToken: '',
          };
        }
        const page1Items = [
          {
            id: 'conv-b-idle',
            metadata: { projectId: 'proj-beta' },
            annotations: { title: 'Beta Idle' },
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-07T02:00:00Z' },
          },
          {
            id: 'conv-b-running',
            metadata: { projectId: 'proj-beta' },
            annotations: { title: 'Beta Running' },
            state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-07T01:50:00Z' },
          },
        ];
        if (betaCreated) {
          page1Items.unshift({
            id: 'conv-b-new',
            metadata: { projectId: 'proj-beta' },
            annotations: betaRenamedTitle ? { title: betaRenamedTitle } : {},
            state: {
              runState: betaRenamedTitle ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
              updateTime: '2026-12-07T03:00:00Z',
            },
          });
        }
        if (req.includeArchived) {
          page1Items.push({
            id: 'conv-b-archived',
            metadata: { projectId: 'proj-beta' },
            annotations: { title: 'Beta Archived Chat', archived: true },
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-06T00:00:00Z' },
          });
        }
        return {
          conversations: page1Items,
          nextPageToken: 'page2',
        };
      }
      if (path.endsWith('/CreateConversation')) {
        if (req.projectId === 'proj-beta') {
          betaCreated = true;
        }
        return {
          conversation: {
            id: req.projectId === 'proj-alpha' ? 'conv-a-new' : 'conv-b-new',
            metadata: { projectId: req.projectId },
            annotations: req.projectId === 'proj-alpha' ? { title: 'New Chat' } : {},
            state: {
              runState: 'RUN_STATE_IDLE',
              updateTime: req.projectId === 'proj-alpha' ? '2026-12-07T04:00:00Z' : '2026-12-07T03:00:00Z',
            },
          },
        };
      }
      return {};
    },
  });

  bridge = new CdpWorkspaceBridge({
    workspaceService: wsService,
    getPrefs: () => ({ ...prefs }),
    savePrefs: async (patch) => {
      prefs = normalizeWorkspacePrefs({ ...prefs, ...patch });
      return { ...prefs };
    },
    getLocale: () => 'zh-Hans',
  });
  await bridge.attachToTarget(pageTarget.id, cdp, () => contextId, 'GRAVITYBOX-localization-v1');
  cdp.on('Runtime.bindingCalled', (ev) => {
    if (ev.name === WORKSPACE_BRIDGE_BINDING_NAME) {
      bridge.handleRawBindingPayload(pageTarget.id, ev.payload);
    }
  });

  const runtimeBundle = await readFile(new URL('../dist/workspace-runtime.js', import.meta.url), 'utf8');
  const bootCode = `globalThis.__GRAVITYBOX_WORKSPACE_BOOT__=${JSON.stringify({
    origin,
    path: '/c/conv-a-1',
    runtimeId: 'e2e',
    locale: 'zh-Hans',
    prefs,
  })};\n${runtimeBundle}`;
  await cdp.evaluateIsolated(bootCode, contextId);

  const waitUntil = async (fn, msg) => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error(`Timeout: ${msg}`);
  };

  // 1. 验证三栏挂载与原左栏隐藏
  const mountState = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const root = document.querySelector('[data-gb-workspace-root="true"]');
          const nativeLeft = document.querySelector('.native-left');
          const projs = [...document.querySelectorAll('[data-gb-project-list] .gb-ws-project-item')].map(e => e.textContent);
          if (!root || projs.length < 2) return null;
          return {
            threeColAttr: document.documentElement.getAttribute('data-gb-three-column'),
            nativeDisplay: getComputedStyle(nativeLeft).display,
            rootWidth: root.getBoundingClientRect().width,
            projs,
          };
        })()`,
        contextId
      ),
    'three-column mounted'
  );
  assert.equal(mountState.threeColAttr, '1');
  assert.equal(mountState.nativeDisplay, 'none');
  assert.ok(mountState.rootWidth > 350);

  // 验证无右上角遮挡浮窗、且会话列默认更宽及单行紧凑行高
  const compactCheck = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const card = document.querySelector('.gb-ws-conv-item');
          const col2 = document.querySelector('[data-gb-conv-col]');
          if (!card || !col2) return null;
          return {
            floatingCount: document.querySelectorAll('[data-gb-floating-controls]').length,
            col2Width: col2.getBoundingClientRect().width,
            cardHeight: card.getBoundingClientRect().height,
            cardTitle: card.title,
          };
        })()`,
        contextId
      ),
    'compact single-line conversation row & no floating overlay'
  );
  assert.equal(compactCheck.floatingCount, 0);
  assert.ok(compactCheck.col2Width >= 300);
  assert.ok(compactCheck.cardHeight > 0 && compactCheck.cardHeight <= 40);
  assert.equal(compactCheck.cardTitle, 'Alpha Chat 1');

  // 验证点击底部「新建项目」时原生触发锚点精确对齐到底部按钮而非 (0, 0)
  const addAnchorCheck = await cdp.evaluateIsolated(
    `(() => {
      const btn = document.querySelector('[data-gb-add-project-btn="true"]');
      const btnRect = btn.getBoundingClientRect();
      btn.click();
      return { expectedTop: Math.round(btnRect.top), expectedLeft: Math.round(btnRect.left) };
    })()`,
    contextId
  );
  const nativeRect = await cdp.evaluate(`window.__LAST_NATIVE_ADD_RECT__`);
  assert.ok(nativeRect && nativeRect.top > 100, `Native add-project rect should be anchored near bottom, got top=${nativeRect?.top}`);
  assert.ok(Math.abs(nativeRect.top - addAnchorCheck.expectedTop) <= 2);
  assert.ok(Math.abs(nativeRect.left - addAnchorCheck.expectedLeft) <= 2);

  // 2. 验证项目排序下拉控件（切换名称降序 / 升序并持久化偏好）
  await cdp.evaluateIsolated(
    `(() => {
      const sel = document.querySelector('[data-gb-project-sort="true"]');
      sel.value = 'name_desc';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`,
    contextId
  );
  const sortedDesc = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const items = [...document.querySelectorAll('[data-gb-project-list] .gb-ws-project-item')].map(e => e.textContent);
          return items[0]?.includes('Beta Server') ? items : null;
        })()`,
        contextId
      ),
    'project sort name_desc'
  );
  assert.ok(sortedDesc[0].includes('Beta Server'));
  assert.ok(sortedDesc[1].includes('Alpha Web'));
  assert.equal(prefs.projectSortOrder, 'name_desc');

  // 3. 点击项目 Beta Server -> 验证自动选中进行中会话 conv-b-running 并路由跳转
  await cdp.evaluateIsolated(
    `[...document.querySelectorAll('[data-gb-project-list] .gb-ws-project-item')].find(e => e.textContent.includes('Beta Server')).click()`,
    contextId
  );
  const afterSwitch = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `location.pathname.includes('/c/conv-b-running') ? { href: location.pathname + location.search, items: [...document.querySelectorAll('.gb-ws-conv-item')].map(e => e.textContent) } : null`,
        contextId
      ),
    'auto select running conversation on project switch'
  );
  assert.ok(afterSwitch.href.includes('project=proj-beta'));
  assert.equal(afterSwitch.items.length, 2);

  // 3. 点击加载更多分页 -> 追加第 2 页历史会话
  await cdp.evaluateIsolated(
    `document.querySelector('.gb-ws-sentinel button')?.click()`,
    contextId
  );
  const afterPage2 = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `document.querySelectorAll('.gb-ws-conv-item').length === 3 ? [...document.querySelectorAll('.gb-ws-conv-item')].map(e => e.textContent) : null`,
        contextId
      ),
    'load page 2'
  );
  assert.ok(afterPage2[2].includes('Beta Page 2 Old'));

  // 4. 点击快捷新建会话 -> 创建并跳转 + 聚焦输入框
  await cdp.evaluateIsolated(
    `document.querySelector('.gb-ws-conv-toolbar .gb-ws-primary-btn')?.click()`,
    contextId
  );
  const afterCreate = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `location.pathname.includes('/c/conv-b-new') && document.activeElement?.id === 'composer-input' ? { path: location.pathname, focused: document.activeElement.id } : null`,
        contextId
      ),
    'create conversation & focus composer'
  );
  assert.equal(afterCreate.focused, 'composer-input');

  // 4.1 模拟在新建会话发送消息并由服务端异步生成/重命名会话标题，无需手动点击刷新，左侧会话栏自动更新且保留已翻页内容
  betaRenamedTitle = 'Auto Renamed Beta Chat';
  const afterAutoRename = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const items = [...document.querySelectorAll('.gb-ws-conv-item')];
          const first = items[0];
          if (!first || !first.textContent.includes('Auto Renamed Beta Chat')) return null;
          return {
            titles: items.map(e => e.textContent),
            hasRunningDot: Boolean(first.querySelector('.gb-ws-dot-running')),
          };
        })()`,
        contextId
      ),
    'auto update conversation title & running dot without manual refresh'
  );
  assert.equal(afterAutoRename.hasRunningDot, true);
  assert.equal(afterAutoRename.titles.some((t) => t.includes('Beta Page 2 Old')), true);

  // 4.2 点击「已归档」按钮 -> 仅显示已归档会话，不包含未归档会话；再次点击切回正常未归档列表
  await cdp.evaluateIsolated(
    `document.querySelector('[data-gb-archived-toggle="true"]')?.click()`,
    contextId
  );
  const archivedOnlyList = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const btn = document.querySelector('[data-gb-archived-toggle="true"]');
          if (!btn || !btn.classList.contains('is-active')) return null;
          const items = [...document.querySelectorAll('.gb-ws-conv-item')].map(e => e.textContent);
          return items.length === 1 && items[0].includes('Beta Archived Chat') ? items : null;
        })()`,
        contextId
      ),
    'archived toggle shows only archived conversations'
  );
  assert.equal(archivedOnlyList.length, 1);
  assert.equal(archivedOnlyList[0].includes('Beta Archived Chat'), true);

  await cdp.evaluateIsolated(
    `document.querySelector('[data-gb-archived-toggle="true"]')?.click()`,
    contextId
  );
  await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const btn = document.querySelector('[data-gb-archived-toggle="true"]');
          if (!btn || btn.classList.contains('is-active')) return null;
          const items = [...document.querySelectorAll('.gb-ws-conv-item')].map(e => e.textContent);
          return items.some(t => t.includes('Auto Renamed Beta Chat')) && !items.some(t => t.includes('Beta Archived Chat'));
        })()`,
        contextId
      ),
    'restore unarchived conversation list'
  );

  // 4.5 切回「最近对话 (新→旧)」，此时 Beta Server (03:00Z) 在 Alpha Web (01:00Z) 之前；
  // 选中 Alpha Web 并新建会话 (04:00Z) 后，Alpha Web 应自动排在最上面
  await cdp.evaluateIsolated(
    `(() => {
      const sel = document.querySelector('[data-gb-project-sort="true"]');
      sel.value = 'recent_desc';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`,
    contextId
  );
  const recentOrderBefore = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const items = [...document.querySelectorAll('[data-gb-project-list] .gb-ws-project-item')].map(e => e.textContent);
          return items[0]?.includes('Beta Server') ? items : null;
        })()`,
        contextId
      ),
    'project sort recent_desc puts Beta Server first'
  );
  assert.ok(recentOrderBefore[0].includes('Beta Server'));
  assert.ok(recentOrderBefore[1].includes('Alpha Web'));

  await cdp.evaluateIsolated(
    `[...document.querySelectorAll('[data-gb-project-list] .gb-ws-project-item')].find(e => e.textContent.includes('Alpha Web')).click()`,
    contextId
  );
  await waitUntil(
    () => cdp.evaluateIsolated(`location.search.includes('project=proj-alpha')`, contextId),
    'switch back to Alpha Web'
  );
  await cdp.evaluateIsolated(
    `document.querySelector('.gb-ws-conv-toolbar .gb-ws-primary-btn')?.click()`,
    contextId
  );
  const recentOrderAfter = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const items = [...document.querySelectorAll('[data-gb-project-list] .gb-ws-project-item')].map(e => e.textContent);
          return location.pathname.includes('/c/conv-a-new') && items[0]?.includes('Alpha Web') ? items : null;
        })()`,
        contextId
      ),
    'Alpha Web automatically moves to top after creating a new conversation'
  );
  assert.ok(recentOrderAfter[0].includes('Alpha Web'));
  assert.ok(recentOrderAfter[1].includes('Beta Server'));

  // 4.6 手动刷新项目栏：磁盘新增 Gamma App 后点击项目栏刷新按钮立即可见
  writeFileSync(
    join(projDir, 'proj-gamma.json'),
    JSON.stringify({ id: 'proj-gamma', name: 'Gamma App', projectResources: { resources: [{ gitFolder: { folderUri: 'file:///D:/gamma' } }] } })
  );
  await cdp.evaluateIsolated(
    `document.querySelector('[data-gb-project-refresh="true"]')?.click()`,
    contextId
  );
  const afterManualRefresh = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const items = [...document.querySelectorAll('[data-gb-project-list] .gb-ws-project-item')].map(e => e.textContent);
          return items.some(t => t.includes('Gamma App')) ? items : null;
        })()`,
        contextId
      ),
    'manual project refresh shows Gamma App'
  );
  assert.equal(afterManualRefresh.some((t) => t.includes('Gamma App')), true);

  // 4.7 自动刷新项目栏：确认后台周期定时器已启用，且窗口重获焦点时自动发现 Delta App
  writeFileSync(
    join(projDir, 'proj-delta.json'),
    JSON.stringify({ id: 'proj-delta', name: 'Delta App', projectResources: { resources: [{ gitFolder: { folderUri: 'file:///D:/delta' } }] } })
  );
  await cdp.evaluateIsolated(
    `(() => {
      const ws = globalThis.__GRAVITYBOX_WORKSPACE_V1__;
      if (!ws || !ws.projectsAutoRefreshTimer) throw new Error('auto refresh timer missing');
      ws.lastProjectsRefreshAt = 0;
      window.dispatchEvent(new Event('focus'));
    })()`,
    contextId
  );
  const afterAutoRefresh = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const items = [...document.querySelectorAll('[data-gb-project-list] .gb-ws-project-item')].map(e => e.textContent);
          return items.some(t => t.includes('Delta App')) ? items : null;
        })()`,
        contextId
      ),
    'auto project refresh shows Delta App'
  );
  assert.equal(afterAutoRefresh.some((t) => t.includes('Delta App')), true);

  // 5. 推送字体与字号设置 -> 验证正文与代码块样式独立生效
  await bridge.broadcastPrefs({
    ...prefs,
    proseFontFamily: '"PingFang SC", Georgia, serif',
    codeFontFamily: '"JetBrains Mono", monospace',
    fontSizePx: 20,
  });
  const typo = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `(() => {
          const p = getComputedStyle(document.getElementById('prose-sample'));
          const c = getComputedStyle(document.getElementById('code-sample'));
          return p.fontSize === '20px' ? { pFont: p.fontFamily, pSize: p.fontSize, cFont: c.fontFamily, cSize: c.fontSize } : null;
        })()`,
        contextId
      ),
    'typography applied'
  );
  assert.ok(typo.pFont.includes('PingFang SC'));
  assert.equal(typo.pSize, '20px');
  assert.ok(typo.cFont.includes('JetBrains Mono'));
  assert.equal(typo.cSize, '18px');

  // 6. 关闭三栏开关 -> 恢复原生左栏显示
  await bridge.broadcastPrefs({ ...prefs, threeColumnEnabled: false });
  const restored = await waitUntil(
    () =>
      cdp.evaluateIsolated(
        `getComputedStyle(document.querySelector('.native-left')).display === 'block' && !document.documentElement.hasAttribute('data-gb-three-column')`,
        contextId
      ),
    'restore native layout'
  );
  assert.equal(restored, true);

  console.log('PASS: Edge Chromium E2E workspace layout & typography verified!');
} finally {
  bridge?.dispose();
  cdp?.close();
  if (edgeProc && edgeProc.exitCode === null) {
    try { edgeProc.kill(); } catch {}
    await new Promise((r) => {
      const timer = setTimeout(r, 1500);
      edgeProc.once('exit', () => { clearTimeout(timer); r(); });
    });
  }
  try { server.close(); } catch {}
  try { rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); } catch {}
}
