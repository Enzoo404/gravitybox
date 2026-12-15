import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function runModernVersionsChecks(ctx) {
  const {
    main, state, origin, port, temp, root, chrome,
    initialDictionaryVersion,
    check, until, command, text, status, override,
    documentReady, normalizePage, openIsolatedPage, collectUntranslatedFull, browserCommand,
  } = ctx;
  await check('Issue #38 全局防误汉化：文件树/面包屑/编辑器标签页/目录视图/分支/终端/搜索/下载/标识符大小写保护', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      document.querySelector('#issue38-e2e-test')?.remove();
      document.body.insertAdjacentHTML('beforeend',
        '<div id="issue38-e2e-test" style="position:fixed;left:0;top:0;width:1200px;height:760px;overflow:auto;z-index:9998;background:#fff;">' +
          '<div data-side-panel-strip="true">' +
            '<div class="agy-aux-tab"><button id="i38-tab-desc" type="button" data-tab-id="file__file:///repo/.git/description" title="description"><div class="agy-aux-tab-title" title="description">description</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-dir" type="button" data-tab-id="directory__file:///repo/.git/hooks" title="hooks"><div class="agy-aux-tab-title">hooks</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-art" type="button" data-tab-id="artifact__file:///repo/Info" title="Info"><div class="agy-aux-tab-title">Info</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-sub" type="button" data-tab-id="subagent_convo__sub1" title="Services"><div class="agy-aux-tab-title">Services</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-sq" type="button" data-tab-id="side_question__sq1" title="History"><div class="agy-aux-tab-title">History</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-term" type="button" data-tab-id="terminal__t1" title="Settings"><div class="agy-aux-tab-title">Settings</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-sys-open" type="button" data-tab-id="file__empty" title="Open File"><div class="agy-aux-tab-title">Open File</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-sys-ov" type="button" data-tab-id="overview" title="Overview"><div class="agy-aux-tab-title">Overview</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-sys-rev" type="button" data-tab-id="review" title="Review"><div class="agy-aux-tab-title">Review</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-sys-fe" type="button" data-tab-id="fileExplorer" title="Files"><div class="agy-aux-tab-title">Files</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-sys-sq" type="button" data-tab-id="side_question__draft" title="New Side Question"><div class="agy-aux-tab-title">New Side Question</div></button></div>' +
            '<div class="agy-aux-tab"><button id="i38-tab-reuse" type="button" data-tab-id="file__empty" title="Settings"><div id="i38-tab-reuse-title" class="agy-aux-tab-title">Settings</div></button></div>' +
          '</div>' +
          '<div role="menu"><button id="i38-tab-menu-keep" role="menuitem">Keep Open</button><button id="i38-tab-menu-pin" role="menuitem">Pin Tab</button><button id="i38-tab-menu-close" role="menuitem">Close Tab</button></div>' +
          '<nav id="i38-bc-generic" aria-label="Breadcrumb"></nav>' +
          '<nav id="i38-bc-nav" aria-label="File path breadcrumbs">' +
            '<div data-uri="file:///repo"><button id="i38-bc-root" type="button">Docs</button></div>' +
            '<div data-uri="file:///repo/.git"><button id="i38-bc-git" type="button">.git</button></div>' +
            '<div data-uri="file:///repo/.git/hooks"><button id="i38-bc-hooks" type="button">hooks</button></div>' +
            '<div data-uri="file:///repo/.git/description"><button id="i38-bc-desc" type="button">description</button></div>' +
          '</nav>' +
          '<div data-side-panel-body="true">' +
            '<div role="region" aria-label="File Viewer">' +
              '<div data-testid="tab-file-tree-sidebar">' +
                '<button id="i38-sec-art" type="button"><span>Artifacts</span></button>' +
                '<button id="i38-sec-ws" type="button"><span>Workspace</span></button>' +
                '<button id="i38-tree-refresh" type="button" aria-label="Refresh">Refresh</button>' +
                '<input id="i38-tree-filter" data-testid="file-tree-filter-input" placeholder="Filter files..." aria-label="Filter files">' +
                '<div id="i38-tree-filter-empty" role="status" data-testid="file-tree-filter-empty">No matching files</div>' +
                '<div id="i38-tree-empty">Empty directory</div>' +
                '<div id="i38-sticky-wrap"><div role="treeitem"><div id="i38-sticky-hooks">hooks</div></div></div>' +
                '<div role="tree">' +
                  '<div role="treeitem"><div id="i38-node-hooks">hooks</div></div>' +
                  '<div role="treeitem"><div id="i38-node-info">info</div></div>' +
                  '<div role="treeitem"><div id="i38-node-desc">description</div></div>' +
                  '<div role="treeitem"><div id="i38-node-docs">Docs</div></div>' +
                  '<div role="treeitem"><div id="i38-node-services">Services</div></div>' +
                  '<div role="treeitem"><div id="i38-node-readme">README</div></div>' +
                  '<div role="treeitem"><div id="i38-node-license">License</div></div>' +
                  '<div role="treeitem"><div id="i38-node-settings">Settings</div></div>' +
                  '<div role="treeitem"><div id="i38-node-models">models</div></div>' +
                  '<div role="treeitem"><div id="i38-node-secret">secretPrivateRepoFile</div></div>' +
                '</div>' +
              '</div>' +
            '</div>' +
            '<div role="region" aria-label="Directory Viewer">' +
              '<div id="i38-dir-hooks">hooks</div>' +
              '<div id="i38-dir-info">info</div>' +
              '<div id="i38-dir-desc">description</div>' +
              '<div id="i38-dir-docs">Docs</div>' +
              '<div id="i38-dir-uploads">Uploads</div>' +
              '<div id="i38-dir-settings">Settings</div>' +
              '<div id="i38-dir-empty">No files or folders found</div>' +
            '</div>' +
            '<div role="region" aria-label="Log Viewer">' +
              '<div data-file-uri="file:///repo/app.log" data-line-number="1"><span id="i38-log-line">Settings</span></div>' +
            '</div>' +
            '<div data-testid="side-panel-new-tab-view">' +
              '<div><span id="i38-ov-sec-tasks" class="agy-hover-label">Background Tasks</span></div>' +
              '<div><span id="i38-ov-sec-files" class="agy-hover-label">Modified Files</span></div>' +
              '<div><span id="i38-ov-sec-uploads" class="agy-hover-label">Uploads</span></div>' +
              '<button id="i38-ov-file-row" type="button" data-testid="changed-file-row" data-file-uri="file:///repo/.git/description"><span class="agy-hover-label">description</span></button>' +
              '<button id="i38-ov-task-row" type="button" data-testid="background-task-row"><span class="agy-hover-label">secretShellCommandTask</span></button>' +
              '<button id="i38-ov-dec-row" type="button" data-testid="overview-decorator-row"><span class="agy-hover-label">Services</span></button>' +
              '<div data-testid="side-question-row"><span id="i38-ov-sq-label" class="agy-hover-label">Settings</span><button id="i38-ov-sq-del" type="button" data-testid="side-question-row-delete" aria-label="Delete side question: Settings"></button></div>' +
            '</div>' +
          '</div>' +
          '<div data-testid="changed-files-card-file" data-file-uri="file:///repo/.git/description">' +
            '<span id="i38-ft-name" data-testid="file-title-name">description</span>' +
            '<div style="direction: rtl"><span id="i38-ft-path" style="direction: ltr; unicode-bidi: embed;">.git/hooks/info</span></div>' +
            '<button id="i38-ft-btn" type="button">Review</button>' +
          '</div>' +
          '<button data-testid="branch-pill-trigger"><span id="i38-branch-pill" data-testid="branch-pill-label">default</span></button>' +
          '<div role="menu"><div id="i38-branch-repo" data-testid="branch-repo-label">Services</div><div id="i38-branch-opt" role="menuitem" data-testid="branch-option">customFeatureBranchXyz</div></div>' +
          '<div data-testid="bottom-terminal-panel-row-1"><button type="button"><span id="i38-term-name">Settings</span></button><button id="i38-term-split" type="button" data-testid="bottom-terminal-panel-split-1" aria-label="Split Terminal"></button></div>' +
          '<button id="i38-dl-btn" type="button" data-testid="webview-download-open" title="description"><span id="i38-dl-name" data-testid="webview-download-filename">description</span></button>' +
          '<div role="listbox">' +
            '<div id="i38-fp-file" role="option" data-testid="fastpick-item-f1" data-item-id="file:///repo/hooks"><span>hooks</span><span>.git/info</span></div>' +
            '<div id="i38-fp-cmd" role="option" data-testid="fastpick-item-c1" data-item-id="openSettings"><span>Settings</span></div>' +
            '<button id="i38-newtab-res" type="button" role="option" data-testid="new-tab-result-1"><span>description</span></button>' +
          '</div>' +
          '<a id="i38-entity-pill" data-testid="entity-pill" href="file:///repo/info">info</a>' +
          '<span data-testid="attached-context-pill"><span id="i38-ctx-pill">hooks</span><button id="i38-ctx-rm" type="button" data-testid="attached-context-pill-remove" aria-label="Close">×</button></span>' +
          '<span id="i38-sq-hdr" data-testid="side-question-tab-header-name">Settings</span>' +
          '<span id="i38-sub-hdr" data-testid="subagent-tab-header-title">Services</span>' +
          '<div id="i38-proj-item" data-testid="project-selector-item">General</div>' +
          '<button id="i38-lower-hooks" type="button">hooks</button>' +
          '<button id="i38-lower-info" type="button">info</button>' +
          '<button id="i38-lower-desc" type="button">description</button>' +
          '<button id="i38-lower-settings" type="button">settings</button>' +
          '<button id="i38-upper-hooks" type="button">Hooks</button>' +
          '<button id="i38-lower-more" type="button">more</button>' +
          '<button id="i38-lower-project" type="button">project</button>' +
        '</div>'
      );
    })()`);
    try {
      await until(async () =>
        (await text(main, '#i38-sec-art')) === '交付件' &&
        (await text(main, '#i38-sec-ws')) === '工作区' &&
        (await text(main, '#i38-tree-refresh')) === '刷新' &&
        (await text(main, '#i38-tree-filter-empty')) === '未找到匹配的文件' &&
        (await text(main, '#i38-tree-empty')) === '空目录' &&
        (await text(main, '#i38-dir-empty')) === '未找到文件或文件夹' &&
        (await text(main, '#i38-tab-sys-open')) === '打开文件' &&
        (await text(main, '#i38-tab-sys-ov')) === '概览' &&
        (await text(main, '#i38-tab-sys-rev')) === '审查' &&
        (await text(main, '#i38-tab-sys-fe')) === '文件' &&
        (await text(main, '#i38-tab-sys-sq')) === '新建侧边提问' &&
        (await text(main, '#i38-tab-reuse-title')) === '设置' &&
        (await text(main, '#i38-tab-menu-keep')) === '保持打开' &&
        (await text(main, '#i38-tab-menu-pin')) === '固定标签页' &&
        (await text(main, '#i38-tab-menu-close')) === '关闭标签页' &&
        (await text(main, '#i38-fp-cmd')) === '设置' &&
        (await text(main, '#i38-ft-btn')) === '审查' &&
        (await text(main, '#i38-upper-hooks')) === '钩子' &&
        (await text(main, '#i38-lower-more')) === '更多...' &&
        (await text(main, '#i38-lower-project')) === '项目' &&
        (await main.evaluate('document.querySelector("#i38-tree-filter").getAttribute("placeholder")')) === '筛选文件...' &&
        (await main.evaluate('document.querySelector("#i38-bc-nav").getAttribute("aria-label")')) === '文件路径面包屑导航' &&
        (await main.evaluate('document.querySelector("#i38-term-split").getAttribute("aria-label")')) === '拆分终端' &&
        (await main.evaluate('document.querySelector("#i38-ctx-rm").getAttribute("aria-label")')) === '关闭' &&
        (await text(main, '#i38-ov-sec-tasks')) === '后台任务' &&
        (await text(main, '#i38-ov-sec-files')) === '已修改的文件' &&
        (await text(main, '#i38-ov-sec-uploads')) === '上传内容' &&
        (await main.evaluate('document.querySelector("#i38-ov-sq-del").getAttribute("aria-label")')) === '删除侧边提问：Settings'
      , 8000, 'issue38 expected UI controls translated');

      // 在面包屑 aria-label 已译为中文后强制二次扫描，确认面包屑片段仍受 data-uri 结构保护
      await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.refresh()', ctx.executionContextId);
      await until(async () => (await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().pending', ctx.executionContextId)) === 0, 5000, 'issue38 settled after refresh');

      // 断言所有受保护数据域与小写标识符严格保持英文原样
      const expectedOriginal = {
        '#i38-tab-desc .agy-aux-tab-title': 'description',
        '#i38-tab-dir .agy-aux-tab-title': 'hooks',
        '#i38-tab-art .agy-aux-tab-title': 'Info',
        '#i38-tab-sub .agy-aux-tab-title': 'Services',
        '#i38-tab-sq .agy-aux-tab-title': 'History',
        '#i38-tab-term .agy-aux-tab-title': 'Settings',
        '#i38-bc-root': 'Docs',
        '#i38-bc-git': '.git',
        '#i38-bc-hooks': 'hooks',
        '#i38-bc-desc': 'description',
        '#i38-sticky-hooks': 'hooks',
        '#i38-node-hooks': 'hooks',
        '#i38-node-info': 'info',
        '#i38-node-desc': 'description',
        '#i38-node-docs': 'Docs',
        '#i38-node-services': 'Services',
        '#i38-node-readme': 'README',
        '#i38-node-license': 'License',
        '#i38-node-settings': 'Settings',
        '#i38-node-models': 'models',
        '#i38-node-secret': 'secretPrivateRepoFile',
        '#i38-dir-hooks': 'hooks',
        '#i38-dir-info': 'info',
        '#i38-dir-desc': 'description',
        '#i38-dir-docs': 'Docs',
        '#i38-dir-uploads': 'Uploads',
        '#i38-dir-settings': 'Settings',
        '#i38-log-line': 'Settings',
        '#i38-ov-file-row': 'description',
        '#i38-ov-task-row': 'secretShellCommandTask',
        '#i38-ov-dec-row': 'Services',
        '#i38-ov-sq-label': 'Settings',
        '#i38-ft-name': 'description',
        '#i38-ft-path': '.git/hooks/info',
        '#i38-branch-pill': 'default',
        '#i38-branch-repo': 'Services',
        '#i38-branch-opt': 'customFeatureBranchXyz',
        '#i38-term-name': 'Settings',
        '#i38-dl-name': 'description',
        '#i38-fp-file': 'hooks.git/info',
        '#i38-newtab-res': 'description',
        '#i38-entity-pill': 'info',
        '#i38-ctx-pill': 'hooks',
        '#i38-sq-hdr': 'Settings',
        '#i38-sub-hdr': 'Services',
        '#i38-proj-item': 'General',
        '#i38-lower-hooks': 'hooks',
        '#i38-lower-info': 'info',
        '#i38-lower-desc': 'description',
        '#i38-lower-settings': 'settings',
      };
      for (const [selector, expected] of Object.entries(expectedOriginal)) {
        assert.equal(await text(main, selector), expected, `${selector} 必须保持原样`);
      }
      assert.equal(await main.evaluate('document.querySelector("#i38-tab-desc").getAttribute("title")'), 'description');
      assert.equal(await main.evaluate('document.querySelector("#i38-tab-desc .agy-aux-tab-title").getAttribute("title")'), 'description');
      assert.equal(await main.evaluate('document.querySelector("#i38-dl-btn").getAttribute("title")'), 'description');
      assert.equal(await main.evaluate('document.querySelector("#i38-bc-generic").getAttribute("aria-label")'), 'Breadcrumb');

      // React 节点原地复用复原：file__empty ("设置") -> file__file:///repo/Settings ("Settings")
      await main.evaluate(`(() => {
        const btn = document.querySelector('#i38-tab-reuse');
        btn.setAttribute('data-tab-id', 'file__file:///repo/Settings');
      })()`);
      await until(async () =>
        (await text(main, '#i38-tab-reuse-title')) === 'Settings' &&
        (await main.evaluate('document.querySelector("#i38-tab-reuse").getAttribute("title")')) === 'Settings'
      , 8000, 'issue38 reused tab node must restore to original English');

      // collectUntranslated 不得泄露私有文件名/分支名/受保护小写标识符或未收录泛型 nav aria-label
      const collected = await collectUntranslatedFull(main, ctx.executionContextId);
      for (const leaked of ['secretPrivateRepoFile', 'customFeatureBranchXyz', '.git/hooks/info', 'Breadcrumb', 'secretShellCommandTask']) {
        assert.equal(collected.some((row) => row.key === leaked), false, `collectUntranslated 不得泄露受保护或非白名单数据: ${leaked}`);
      }

      // 双语热切换保持一致并恢复中文
      await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("en")', ctx.executionContextId);
      assert.equal(await text(main, '#i38-sec-ws'), 'Workspace');
      assert.equal(await text(main, '#i38-node-hooks'), 'hooks');
      await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("zh")', ctx.executionContextId);
      assert.equal(await text(main, '#i38-sec-ws'), '工作区');
      assert.equal(await text(main, '#i38-node-hooks'), 'hooks');
    } finally {
      await main.evaluate('document.querySelector("#issue38-e2e-test")?.remove()').catch(() => {});
    }
  });
  await check('Antigravity 2.36.0: /feeds 路由放行、悬浮输入框草稿保护与动态流内容防误译', async () => {
    let target, cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/'));
      const tree = await cdp.send('Page.getFrameTree');
      const ctx = await cdp.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-feeds-236-test' });
      const [baseDict, engine] = await Promise.all([
        readFile(join(root, 'dict/base.json'), 'utf8').then((s) => JSON.parse(s)),
        readFile(join(root, 'dist/engine.js'), 'utf8'),
      ]);
      await cdp.evaluate(`document.body.innerHTML = ${JSON.stringify(
        '<div id="feeds-236-fixture">' +
          '<nav aria-label="Sidebar"><a href="/feeds" id="f236-nav">Feeds</a></nav>' +
          '<button id="f236-filter" type="button">Filter feed</button>' +
          '<div data-testid="feed-card">' +
            '<div data-testid="feed-card-body">' +
              '<button id="f236-btn-approve" type="button">Approve &amp; run</button>' +
              '<button id="f236-btn-done" type="button">Mark done</button>' +
              '<span id="f236-needs">Needs you</span>' +
            '</div>' +
            '<p id="f236-reply" data-testid="feed-card-latest-reply">Continue</p>' +
            '<span id="f236-now" data-testid="feed-card-now-doing">Settings</span>' +
            '<div id="f236-blocker" data-testid="feed-card-blocker"><code>Review</code></div>' +
          '</div>' +
          '<div data-testid="aux-pane-floating-composer" data-mode="collapsed" class="surface-composer">' +
            '<button id="f236-float-btn" type="button" data-testid="aux-pane-floating-composer-trigger">' +
              '<span id="f236-float-draft">Continue</span>' +
            '</button>' +
          '</div>' +
          '<div id="f236-hosts" data-testid="credential-host-chips"><span>Settings</span></div>' +
          '<span id="f236-mention" data-testid="chat-mention-chip">Review</span>' +
        '</div>'
      )}`);
      await cdp.evaluate(
        `globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({ origin, path: '/', dictionary: { schema: 1, version: 'feeds-236', entries: baseDict } })};\n${engine}`,
        ctx.executionContextId
      );
      await until(async () => (await text(cdp, '#f236-nav')) === '动态流', 8000, '2.36.0 root feeds nav translated');

      // SPA 导航至 /feeds 并刷新，引擎必须放行且继续保持中文
      await cdp.evaluate(`history.pushState({}, '', '/feeds'); globalThis.__GRAVITYBOX_ENGINE_V1__.refresh();`, ctx.executionContextId);
      await until(async () =>
        (await cdp.evaluate('location.pathname')) === '/feeds' &&
        (await text(cdp, '#f236-nav')) === '动态流' &&
        (await text(cdp, '#f236-filter')) === '筛选动态流' &&
        (await text(cdp, '#f236-btn-approve')) === '批准并运行' &&
        (await text(cdp, '#f236-btn-done')) === '标记完成' &&
        (await text(cdp, '#f236-needs')) === '待处理'
      , 8000, '2.36.0 /feeds route remains translated');

      assert.equal(await text(cdp, '#f236-float-draft'), 'Continue', 'aux-pane-floating-composer-trigger 未发送草稿不得翻译');
      assert.equal(await text(cdp, '#f236-reply'), 'Continue', 'feed-card-latest-reply 动态流正文不得翻译');
      assert.equal(await text(cdp, '#f236-now'), 'Settings', 'feed-card-now-doing 动态流正文不得翻译');
      assert.equal(await text(cdp, '#f236-blocker'), 'Review', 'feed-card-blocker 不得翻译');
      assert.equal(await text(cdp, '#f236-hosts'), 'Settings', 'credential-host-chips 不得翻译');
      assert.equal(await text(cdp, '#f236-mention'), 'Review', 'chat-mention-chip 不得翻译');
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()', ctx.executionContextId);
    } finally {
      cdp?.close();
      if (target?.targetId) await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });
    }
  });
  await check('Antigravity 2.38.0: Workspace Trust 路径/思考正文/实时浏览器地址/自动化命令/OAuth 回调保护与新增词条模板翻译', async () => {
    let target, cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/'));
      const tree = await cdp.send('Page.getFrameTree');
      const ctx = await cdp.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-238-test' });
      const [baseDict, engine] = await Promise.all([
        readFile(join(root, 'dict/base.json'), 'utf8').then((s) => JSON.parse(s)),
        readFile(join(root, 'dist/engine.js'), 'utf8'),
      ]);
      await cdp.evaluate(`document.body.innerHTML = ${JSON.stringify(
        '<div id="v238-fixture" data-gravitybox-ui>' +
          '<button id="v238-import-chrome" type="button">Import from Chrome</button>' +
          '<h2 id="v238-banked-title">Banked Resets</h2>' +
          '<button id="v238-stay-restricted" type="button">Stay restricted</button>' +
          '<button id="v238-take-control" type="button">Take control</button>' +
          '<span id="v238-uploading-inline">Uploading <strong>my-skill</strong>...</span>' +
          '<button id="v238-use-banked" type="button">Use banked reset (2 left)</button>' +
          '<ul data-testid="workspace-trust-folder-list">' +
            '<li id="v238-trust-folder" data-testid="workspace-trust-folder">Settings</li>' +
          '</ul>' +
          '<div id="v238-thinking-body" data-testid="session-live-thinking-body">Continue</div>' +
          '<div id="v238-browser-addr" data-testid="live-browser-tab-address">Review</div>' +
          '<p id="v238-auto-cmd" data-testid="automation-command-text">Settings</p>' +
          '<code id="v238-oauth-uri" data-testid="dynamic-oauth-callback-uri">Cancel</code>' +
        '</div>'
      )}`);
      await cdp.evaluate(
        `globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({ origin, path: '/', dictionary: { schema: 1, version: '238-test', entries: baseDict } })};\n${engine}`,
        ctx.executionContextId
      );
      await until(async () =>
        (await text(cdp, '#v238-import-chrome')) === '从 Chrome 导入' &&
        (await text(cdp, '#v238-banked-title')) === '备用重置次数' &&
        (await text(cdp, '#v238-stay-restricted')) === '保持受限模式' &&
        (await text(cdp, '#v238-take-control')) === '接管控制' &&
        (await text(cdp, '#v238-uploading-inline')) === '正在上传 my-skill...' &&
        (await text(cdp, '#v238-use-banked')) === '使用备用重置（剩余 2 次）'
      , 8000, '2.38.0 strings, inline group, and template translated');

      assert.equal(await text(cdp, '#v238-trust-folder'), 'Settings', 'workspace-trust-folder 不得翻译');
      assert.equal(await text(cdp, '#v238-thinking-body'), 'Continue', 'session-live-thinking-body 不得翻译');
      assert.equal(await text(cdp, '#v238-browser-addr'), 'Review', 'live-browser-tab-address 不得翻译');
      assert.equal(await text(cdp, '#v238-auto-cmd'), 'Settings', 'automation-command-text 不得翻译');
      assert.equal(await text(cdp, '#v238-oauth-uri'), 'Cancel', 'dynamic-oauth-callback-uri 不得翻译');
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()', ctx.executionContextId);
    } finally {
      cdp?.close();
      if (target?.targetId) await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });
    }
  });
  await check('纯 HUD 轻量注入模式（hud-runtime.js）：零引擎挂载、独立 SPA 路由守卫与 pause/resume 热切换无闪烁', async () => {
    const hudRuntime = await readFile(join(root, 'dist/hud-runtime.js'), 'utf8');
    let target;
    let cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/customizations'));
      const tree = await cdp.send('Page.getFrameTree');
      const ctx = await cdp.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-hud-standalone-test' });
      await cdp.evaluate(`document.body.innerHTML = ${JSON.stringify(
        '<div data-testid="conversation-view" style="position:relative;width:720px;height:280px;">' +
          '<button id="hud-only-btn" type="button">Settings</button>' +
          '<div data-testid="agent-input-box"><textarea placeholder="Ask anything"></textarea></div>' +
        '</div>'
      )}`);
      await cdp.evaluate(
        `globalThis.__GRAVITYBOX_HUD_BOOT__=${JSON.stringify({ origin, path: '/customizations', runtimeId: 'standalone-e2e', hudEnabled: true, locale: 'en', standalone: true })};\n${hudRuntime}`,
        ctx.executionContextId
      );
      await until(async () => await cdp.evaluate('Boolean(globalThis.__GRAVITYBOX_HUD_V1__?.active)', ctx.executionContextId), 5000, 'standalone HUD active');
      assert.equal(await cdp.evaluate('Boolean(globalThis.__GRAVITYBOX_ENGINE_V1__)', ctx.executionContextId), false, '纯 HUD 模式不得注入 __GRAVITYBOX_ENGINE_V1__');
      assert.equal(await cdp.evaluate('globalThis.__GRAVITYBOX_HUD_V1__.isStandalone()', ctx.executionContextId), true, '独立模式必须开启 standalone 路由与焦点守卫');
      assert.equal(await text(cdp, '#hud-only-btn'), 'Settings', '纯 HUD 模式不得改动任何页面英文文案');
      await until(async () => await cdp.evaluate(`Boolean(document.querySelector('#__gravitybox_hud_host__')?.shadowRoot)`), 5000, 'standalone HUD shadow host');

      // 独立 SPA 路由守卫：切入 /login 自动隐藏 HUD，回到正常路由自动恢复
      await cdp.evaluate(`history.pushState(null, '', '/login')`);
      await until(async () => await cdp.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.manager?.routeExcluded === true', ctx.executionContextId), 3000, 'standalone routeExcluded=true on /login');
      await cdp.evaluate(`history.pushState(null, '', '/customizations')`);
      await until(async () => await cdp.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.manager?.routeExcluded === false', ctx.executionContextId), 3000, 'standalone routeExcluded=false on /customizations');
      await cdp.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.()', ctx.executionContextId);
    } finally {
      cdp?.close();
      if (target?.targetId) await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });
    }

    // 真实 Controller pause (full -> hudOnly) 与 resume (hudOnly -> full) 端到端切换
    const mainTree = await main.send('Page.getFrameTree');
    const mainCtx = await main.send('Page.createIsolatedWorld', { frameId: mainTree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__ && (globalThis.__GRAVITYBOX_HUD_V1__.__gbIdentityTag = "keep-alive-hud")', mainCtx.executionContextId);
    await command('pause');
    await until(async () => (await status()).mode === 'paused', 8000, 'paused mode');
    await until(async () => (await text(main, '#settings')) === 'Settings', 8000, 'restored English after pause');
    assert.equal(await main.evaluate('Boolean(globalThis.__GRAVITYBOX_ENGINE_V1__)', mainCtx.executionContextId), false, 'pause 进入 hudOnly 后必须卸载翻译引擎');
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.active === true', mainCtx.executionContextId), true, 'pause 进入 hudOnly 后 HUD 必须持续在线');
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.isStandalone?.() === true', mainCtx.executionContextId), true, 'pause 进入 hudOnly 后必须接管独立守卫');
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.__gbIdentityTag', mainCtx.executionContextId), 'keep-alive-hud', 'full -> hudOnly 切换不得销毁重建 HUD 实例');

    await command('resume');
    await until(async () => (await status()).mode === 'connected', 8000, 'connected mode after resume');
    await until(async () => (await text(main, '#settings')) === '设置', 8000, 're-translated after resume');
    assert.equal(await main.evaluate('Boolean(globalThis.__GRAVITYBOX_ENGINE_V1__?.state?.()?.active)', mainCtx.executionContextId), true, 'resume 后必须恢复翻译引擎');
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.active === true', mainCtx.executionContextId), true, 'resume 后 HUD 必须持续在线');
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.isStandalone?.() === false', mainCtx.executionContextId), true, 'resume 后应将路由守卫交回 engine');
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.__gbIdentityTag', mainCtx.executionContextId), 'keep-alive-hud', 'hudOnly -> full 切换不得销毁重建 HUD 实例');
  });
  await check('B06-07: 显式 data-gravitybox-user-name 保护时间形状文本，真实时间徽标仍可翻译', async () => {
    await main.evaluate(`(() => {
      document.getElementById('b06-07-fixture')?.remove();
      const row = document.createElement('div');
      row.id = 'b06-07-fixture';
      row.setAttribute('data-testid', 'conversation-row-sidebar');
      const userName = document.createElement('span');
      userName.id = 'b06-07-user-name';
      userName.setAttribute('data-gravitybox-user-name', '');
      userName.textContent = '3d';
      const userWrap = document.createElement('div');
      userWrap.setAttribute('data-gravitybox-user-content', '');
      const userChild = document.createElement('span');
      userChild.id = 'b06-07-user-content-child';
      userChild.textContent = '5h';
      userWrap.appendChild(userChild);
      const realBadge = document.createElement('span');
      realBadge.id = 'b06-07-real-badge';
      realBadge.textContent = '3d';
      row.append(userName, userWrap, realBadge);
      document.body.appendChild(row);
    })()`);
    await until(async () => (await text(main, '#b06-07-real-badge')) === '3天前', 8000, 'real relative time badge translated');
    assert.equal(await text(main, '#b06-07-user-name'), '3d', 'data-gravitybox-user-name 不得被相对时间例外改写');
    assert.equal(await text(main, '#b06-07-user-content-child'), '5h', 'data-gravitybox-user-content 子节点不得被相对时间例外改写');
    await main.evaluate(`document.getElementById('b06-07-fixture')?.remove()`);
  });
}
