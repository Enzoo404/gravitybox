import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ProtobufWriter as HudWriter } from '../../dist/protobuf.js';

export async function runHudIsolationChecks(ctx) {
  const {
    main, state, origin, port, temp, root, chrome,
    initialDictionaryVersion,
    check, until, command, text, status, override,
    documentReady, normalizePage, openIsolatedPage, collectUntranslatedFull, browserCommand,
  } = ctx;
  await check('真实 HUD binding→Worker SQLite→分栏投递；同会话双栏、A→B→A 与英文独立运行', async () => {
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    const directory = join(temp, 'gemini', 'antigravity', 'conversations'); await mkdir(directory, { recursive: true });
    const metadata = input => Buffer.concat([
      HudWriter.encodeLengthDelimited(1, HudWriter.encodeVarintField(1, 100)),
      HudWriter.encodeLengthDelimited(7, HudWriter.encodeVarintField(1, 102)),
      HudWriter.encodeLengthDelimited(9, Buffer.concat([HudWriter.encodeVarintField(2, input), HudWriter.encodeVarintField(3, 50)])),
    ]);
    for (let i=0;i<ids.length;i++) {
      const db = new DatabaseSync(join(directory, ids[i]+'.db'));
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
      db.prepare('INSERT INTO steps VALUES(0,14,3,NULL)').run();
      db.prepare('INSERT INTO steps VALUES(1,15,3,?)').run(metadata(100+i*100)); db.close();
    }
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(ids.map((id,i)=>`<div id="binding-pane-${i}" data-testid="conversation-view" data-cascade-id="${id}" style="position:fixed;top:30px;left:${i*470}px;width:450px;background:white"><div data-testid="agent-input-box"><div class="surface-composer" style="height:50px"><button data-testid="model-selector-trigger" aria-label="Select model, current: Gemini 3.8 Flash">Gemini 3.8 Flash</button></div></div></div>`).join(''))})`);
    const values = () => main.evaluate(`(() => [...globalThis.__GRAVITYBOX_HUD_V1__.manager.instances.values()].map(i => ({ slot:i.paneSlotId, revision:i.sessionRevision, conversation:i.currentConvId, tokens:i.lastMetrics.tokens.totalTokens, availability:i.lastMetrics.availability })))()`, ctx.executionContextId);
    await until(async()=> { const rows=await values(); return rows.length===2 && rows[0].tokens===150 && rows[1].tokens===250; });
    const original = await values(); assert.notEqual(original[0].slot, original[1].slot);
    await until(async()=>await main.evaluate(`document.querySelector('#binding-pane-0 [data-testid="model-selector-trigger"]').getAttribute('aria-label')`)==='选择模型，当前：Gemini 3.8 Flash');
    assert.equal(await text(main, '#binding-pane-0 [data-testid="model-selector-trigger"]'), 'Gemini 3.8 Flash');
    await main.evaluate(`document.querySelector('#binding-pane-0').setAttribute('data-cascade-id', '${ids[1]}')`);
    await until(async()=>{const rows=await values();return rows.length===2&&rows.every(r=>r.conversation===ids[1]&&r.tokens===250);});
    const db = new DatabaseSync(join(directory,ids[0]+'.db'));db.prepare('UPDATE steps SET metadata=? WHERE idx=1').run(metadata(101));db.close();
    await main.evaluate(`document.querySelector('#binding-pane-0').setAttribute('data-cascade-id', '${ids[0]}')`);
    await until(async()=>{const rows=await values();return rows[0]?.conversation===ids[0]&&rows[0].tokens===151;});
    const returned=await values();assert.equal(returned[0].slot,original[0].slot);assert.ok(returned[0].revision>original[0].revision);assert.equal(returned[1].tokens,250);
    await command('pause');
    await until(async()=>await main.evaluate(`globalThis.__GRAVITYBOX_HUD_V1__?.manager?.state().languageMode === 'en'`,ctx.executionContextId));
    await until(async()=>{const rows=await values();return rows.length===2&&rows[0].tokens===151;});
    assert.equal(await text(main,'#settings'),'Settings');
    assert.equal(await main.evaluate(`globalThis.__GRAVITYBOX_HUD_V1__.manager.languageMode`,ctx.executionContextId),'en');
    const enHudAudit = await main.evaluate(`(() => {
      const hosts = [...document.querySelectorAll('#__gravitybox_hud_host__')];
      const texts = [];
      for (const h of hosts) {
        const sr = h.shadowRoot;
        if (!sr) continue;
        for (const el of sr.querySelectorAll('.capsule, .hud-popover')) {
          if (el.getAttribute('aria-label')) texts.push(el.getAttribute('aria-label'));
          if (el.textContent) texts.push(el.textContent);
        }
      }
      return { hostCount: hosts.length, texts };
    })()`);
    assert.ok(enHudAudit.hostCount >= 1);
    assert.equal(enHudAudit.texts.some((t) => /[\u3400-\u9fff]/.test(t)), false, JSON.stringify(enHudAudit));

    await main.evaluate(`(() => {
      const pane0 = document.querySelector('#binding-pane-0');
      if (pane0) pane0.style.width = '480px';
    })()`);
    await main.evaluate(`globalThis.__GRAVITYBOX_HUD_V1__?.reconcileMounts?.()`, ctx.executionContextId);
    await until(async () => await main.evaluate(`(() => {
      const host = document.querySelector('#binding-pane-0 #__gravitybox_hud_host__') || document.querySelector('#__gravitybox_hud_host__');
      const root = host?.shadowRoot?.querySelector('#hud-toolbar');
      const cacheVal = host?.shadowRoot?.querySelector('#hud-txt-tokens .hud-cache-val');
      if (!root?.classList.contains('is-mid-compact') || !cacheVal) return false;
      const cs = getComputedStyle(cacheVal);
      return cs.display !== 'none' && cacheVal.offsetWidth > 0 && cacheVal.textContent.trim().length > 0;
    })()`));
    await main.evaluate(`document.querySelector('#binding-pane-0').remove();document.querySelector('#binding-pane-1').remove()`);await command('resume');
    await until(async()=>await text(main,'#settings')==='设置');
  });
  await check('SSH 弹窗词条、路径白名单、动态进度与多行错误容器拆译', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      const tpl = document.querySelector('#ssh-modal-fixture');
      const frag = tpl.content.cloneNode(true);
      const p = frag.querySelector('#ssh-dlg-prompt-two-nodes');
      p.append(document.createTextNode('Enter [user@]host[:port], or pick a host from your SSH config.'), document.createTextNode(' Then create the project in its window.'));
      document.body.appendChild(frag);
    })()`);
    await until(async () => await text(main, '#ssh-dlg-title') === '连接到 SSH 主机');
    await until(async () => await text(main, '#ssh-cfg-val') === '~/.ssh/config（默认）');
    assert.equal(await text(main, '#ssh-dlg-prompt-two-nodes'), '输入 [user@]host[:port]，或从您的 SSH 配置中选择主机，然后在该主机窗口中创建项目。');
    assert.equal((await text(main, '#ssh-cfg-lbl')).trim(), 'SSH 配置：');
    assert.equal(await text(main, '#ssh-progress'), '正在连接到 demo-host 上运行中的服务…');
    assert.equal(await text(main, '#ssh-hidden-count'), '2 个已隐藏主机');
    assert.equal(await text(main, '#ssh-toast-title'), '已连接到 demo-host');
    assert.equal(await text(main, '#ssh-user-alias'), 'demo-ssh-host', '用户真实 SSH 主机别名必须保留原文');
    await until(async () => /demo-host 返回：/.test(await text(main, '#ssh-err-text')));
    const errText = await text(main, '#ssh-err-text');
    assert.match(errText, /^CONNECTION_FAILED: 无法连接到 SSH 主机。/);
    assert.match(errText, /demo-host 返回：ssh: connect to host demo-host port 22: Operation timed out/);
    assert.match(errText, /Logs: \/Users\/demo\/Library\/Logs\/Antigravity\/main\.log/);
    const toastMsg = await text(main, '#ssh-toast-msg');
    assert.match(toastMsg, /^SSH_CONFIG_INVALID: SSH 无法使用您的配置文件。/);
    assert.match(toastMsg, /demo-host 返回：bad configuration option/);
    assert.match(toastMsg, /Logs: \/Users\/demo\/Library\/Logs\/Antigravity\/main\.log/);
    assert.equal(typeof await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().scanCount', ctx.executionContextId), 'number');
    await main.evaluate('document.querySelector("#ssh-fixture-root").remove()');
  });
  await check('P1-30 ~ P1-35 & P1-37: 弹窗项目名子元素保护、动态编辑器类名回退、监听不泄漏、相对时间防误译、2.34.0 模板与深扫保护', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });

    // P1-30: 弹窗内嵌套 span 项目按钮与 role="button" 项目控件保持原文
    await main.evaluate(`(() => {
      document.body.insertAdjacentHTML('beforeend',
        '<div id="p1-runtime-probe">' +
          '<div role="dialog" aria-label="Switch Project">' +
            '<button id="p1-dlg-proj-btn"><span id="p1-dlg-proj-span">Settings</span></button>' +
            '<div role="button" id="p1-dlg-proj-role"><span id="p1-dlg-proj-role-span">Settings</span></div>' +
            '<button id="p1-dlg-normal-btn">Cancel</button>' +
          '</div>' +
          '<div id="p1-dyn-code" data-gravitybox-ui><button id="p1-dyn-code-btn">Settings</button></div>' +
          '<div data-testid="quota-card"><button id="p1-quota-5h">5h</button><button id="p1-quota-7d">7d</button></div>' +
          '<div data-testid="conversation-row-sidebar"><span id="p1-sidebar-rel">13m</span></div>' +
          '<div data-gravitybox-ui>' +
            '<p id="p1-sr-inline">In System Settings, click <strong>+</strong>, choose <strong>Antigravity</strong>, then turn it on.</p>' +
            '<p id="p1-sr-relaunch">Relaunch Antigravity to finish Screen Recording.</p>' +
            '<button id="p1-sub-more">Show 3 more subagents</button>' +
            '<button id="p1-wrap-btn">Enable Word Wrap (Alt+Z)</button>' +
            '<p id="p1-save-err">Failed to save settings: disk full</p>' +
          '</div>' +
          '<div data-message-id="p1-stream-msg" class="markdown"><p id="p1-stream-text">Settings</p></div>' +
        '</div>'
      );
    })()`);

    await until(async () => await text(main, '#p1-dlg-normal-btn') === '取消');
    await until(async () => await text(main, '#p1-dyn-code-btn') === '设置');
    await until(async () => await text(main, '#p1-sidebar-rel') === '13分钟前');
    await until(async () => await text(main, '#p1-sr-relaunch') === '重新启动 Antigravity 以完成屏幕录制配置。');

    // P1-30 断言（含增量修改子节点文本后仍保持英文）
    assert.equal(await text(main, '#p1-dlg-proj-span'), 'Settings');
    assert.equal(await text(main, '#p1-dlg-proj-role-span'), 'Settings');
    await main.evaluate('document.querySelector("#p1-dlg-proj-span").textContent = "Settings"');
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(await text(main, '#p1-dlg-proj-span'), 'Settings');

    // P1-31: 动态添加 .monaco-editor 后必须触发 reconcile 还原英文
    await main.evaluate('document.querySelector("#p1-dyn-code").classList.add("monaco-editor")');
    await until(async () => await text(main, '#p1-dyn-code-btn') === 'Settings');
    await main.evaluate('document.querySelector("#p1-dyn-code").classList.remove("monaco-editor"); document.querySelector("#p1-dyn-code").classList.add("xterm")');
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(await text(main, '#p1-dyn-code-btn'), 'Settings');

    // P1-33: 配额区域 5h / 7d 不被误译为 "5小时前" / "7天前"，侧边栏 13m 与 #time-badge 仍正常
    assert.equal(await text(main, '#p1-quota-5h'), '5h');
    assert.equal(await text(main, '#p1-quota-7d'), '7d');
    assert.equal(await text(main, '#p1-sidebar-rel'), '13分钟前');
    assert.equal(await text(main, '#time-badge'), '5天前');

    // P1-34: 2.34.0 新增内联与动态模板全部准确汉化
    assert.equal(await text(main, '#p1-sr-inline'), '请在系统设置中点击 +，选择 Antigravity，然后开启它。');
    assert.equal(await text(main, '#p1-sub-more'), '显示另外 3 个子智能体');
    assert.equal(await text(main, '#p1-wrap-btn'), '开启自动换行 (Alt+Z)');
    assert.equal(await text(main, '#p1-save-err'), '保存设置失败：disk full');

    // P1-35: 流式受保护正文高频更新保持英文且不触发多余扫描错误
    const beforeScan = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().scanCount', ctx.executionContextId);
    await main.evaluate(`(() => {
      const p = document.querySelector('#p1-stream-text');
      for (let i = 0; i < 20; i++) p.textContent = 'Settings chunk ' + i;
    })()`);
    await new Promise(resolve => setTimeout(resolve, 120));
    const afterScan = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().scanCount', ctx.executionContextId);
    assert.equal(await text(main, '#p1-stream-text'), 'Settings chunk 19');
    assert.ok(afterScan - beforeScan <= 2, `受保护流式正文变更不应高频触发 flush（scanCount 增量=${afterScan - beforeScan}）`);

    // P1-32: 重复注入引擎脚本不重复注册 focus 监听器
    await main.send('Page.bringToFront');
    const engineCode = await readFile(join(root, 'dist/engine.js'), 'utf8');
    await main.evaluate(`(() => {
      globalThis.__p1FocusOrig = globalThis.__gravityboxWindowFocus;
      globalThis.__p1FocusCalls = 0;
      globalThis.__gravityboxWindowFocus = (...args) => { globalThis.__p1FocusCalls++; return globalThis.__p1FocusOrig?.(...args); };
    })()`, ctx.executionContextId);
    await main.evaluate(engineCode, ctx.executionContextId);
    await main.evaluate(engineCode, ctx.executionContextId);
    await main.evaluate('window.dispatchEvent(new Event("focus"))', ctx.executionContextId);
    const focusCalls = await main.evaluate(`(() => {
      const n = globalThis.__p1FocusCalls;
      globalThis.__gravityboxWindowFocus = globalThis.__p1FocusOrig;
      delete globalThis.__p1FocusOrig;
      delete globalThis.__p1FocusCalls;
      return n;
    })()`, ctx.executionContextId);
    assert.equal(focusCalls, 1, `重复注入后单次 focus 事件仅应触发 1 次回调，实际 ${focusCalls}`);

    // P1-37: deepScan editorHash 覆盖 contenteditable="plaintext-only"
    const savedInputVal = await main.evaluate('document.querySelector("#input").value');
    await main.evaluate(`(() => {
      document.querySelector("#p1-runtime-probe")?.remove();
      document.querySelector("#input").value = "";
      document.body.insertAdjacentHTML("beforeend", '<div id="p1-plain-ed" contenteditable="plaintext-only"></div>');
    })()`);
    const beginRes = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.begin([])', ctx.executionContextId);
    assert.equal(beginRes.ok, true, JSON.stringify(beginRes));
    await main.evaluate('document.querySelector("#p1-plain-ed").textContent = "user typed"');
    const finishRes = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.finish()', ctx.executionContextId);
    assert.equal(finishRes.editorsMatch, false, 'plaintext-only 编辑区内容变化必须被 editorHash 检测到');
    await main.evaluate(`(() => {
      document.querySelector("#p1-plain-ed")?.remove();
      document.querySelector("#input").value = ${JSON.stringify(savedInputVal)};
    })()`);
  });
  await check('P0-01: 节点原位复用进入保护区后自动恢复原文并注销记录，切语言不覆盖用户新值', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      document.body.insertAdjacentHTML('beforeend',
        '<div id="p0-reuse-wrap">' +
          '<button id="p0-reuse-msg">Settings</button>' +
          '<button id="p0-reuse-role">Settings</button>' +
          '<a id="p0-reuse-link" href="/settings">Settings</a>' +
          '<button id="p0-reuse-user">Settings</button>' +
        '</div>');
    })()`);
    await until(async () =>
      (await text(main, '#p0-reuse-msg')) === '设置' &&
      (await text(main, '#p0-reuse-role')) === '设置' &&
      (await text(main, '#p0-reuse-link')) === '设置' &&
      (await text(main, '#p0-reuse-user')) === '设置'
    );

    // 1. 节点原位加上 data-message-id / data-message-author-role / 会话 href 后，必须恢复原文并注销翻译记录
    await main.evaluate(`(() => {
      document.querySelector('#p0-reuse-msg').setAttribute('data-message-id', 'msg-1');
      document.querySelector('#p0-reuse-role').setAttribute('data-message-author-role', 'user');
      document.querySelector('#p0-reuse-link').setAttribute('href', '/c/12345678-1234-4123-8123-123456789abc');
    })()`);
    await until(async () =>
      (await text(main, '#p0-reuse-msg')) === 'Settings' &&
      (await text(main, '#p0-reuse-role')) === 'Settings' &&
      (await text(main, '#p0-reuse-link')) === 'Settings'
    );

    // 2. 先复用为带保护属性并被用户写入新内容，即使来回切换语言也不得覆盖用户最新正文
    await main.evaluate(`(() => {
      const u = document.querySelector('#p0-reuse-user');
      u.setAttribute('data-message-id', 'msg-user');
      u.firstChild.nodeValue = 'User edited message Settings';
    })()`);
    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("en")', ctx.executionContextId);
    assert.equal(await text(main, '#p0-reuse-user'), 'User edited message Settings');
    assert.equal(await text(main, '#p0-reuse-msg'), 'Settings');
    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("zh")', ctx.executionContextId);
    assert.equal(await text(main, '#p0-reuse-user'), 'User edited message Settings');
    assert.equal(await text(main, '#p0-reuse-msg'), 'Settings');
    assert.equal(await text(main, '#p0-reuse-role'), 'Settings');
    assert.equal(await text(main, '#p0-reuse-link'), 'Settings');
    await main.evaluate('document.querySelector("#p0-reuse-wrap")?.remove()');
  });
  await check('本地权限四档体系化翻译与默认徽章隔离', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      document.body.insertAdjacentHTML('beforeend',
        '<div id="perm-preset-test">' +
          '<button id="perm-trigger-turbo" aria-label="Agent permissions preset selector, current: Turbo"><span>Turbo</span></button>' +
          '<button id="perm-trigger-default" aria-label="Agent permissions preset selector, current: Default"><span>Default</span></button>' +
          '<button id="perm-outside-default">Default</button>' +
          '<button id="perm-outside-review">Request Review</button>' +
          '<div role="menu" aria-label="Local Permissions">' +
            '<div>Local Permissions</div>' +
            '<div role="menuitem">' +
              '<div><span id="perm-title-review">Request Review</span></div>' +
              '<div id="perm-sub-review">Every command requires approval.</div>' +
            '</div>' +
            '<div role="menuitem">' +
              '<div><span id="perm-title-default">Default</span><span class="badge"><span id="perm-badge-on-default">Default</span><svg width="10" height="10"></svg></span></div>' +
              '<div id="perm-sub-default">Ask before sensitive operations.</div>' +
            '</div>' +
            '<div role="menuitem">' +
              '<div><span id="perm-title-auto">Auto</span></div>' +
              '<div id="perm-sub-auto">Automatically decide if commands run.</div>' +
            '</div>' +
            '<div role="menuitem">' +
              '<div><span id="perm-title-turbo">Turbo</span><span class="badge"><span id="perm-badge-on-turbo">Default</span><svg width="10" height="10"></svg></span></div>' +
              '<div id="perm-sub-turbo">Run all commands without restrictions.</div>' +
            '</div>' +
            '<div role="menuitem" aria-label="Agent permissions preset: Default, Ask before sensitive operations">' +
              '<div><span id="perm-aria-row-title-default">Default</span><span class="badge"><span id="perm-aria-row-badge-default">Default</span><svg width="10" height="10"></svg></span></div>' +
              '<div>Ask before sensitive operations.</div>' +
            '</div>' +
          '</div>' +
        '</div>');
    })()`);
    await until(async () =>
      (await text(main, '#perm-title-review')) === '每次询问' &&
      (await text(main, '#perm-title-default')) === '按需询问' &&
      (await text(main, '#perm-title-auto')) === '自动审批' &&
      (await text(main, '#perm-title-turbo')) === '跳过审批' &&
      (await text(main, '#perm-badge-on-default')) === '默认' &&
      (await text(main, '#perm-badge-on-turbo')) === '默认' &&
      (await text(main, '#perm-aria-row-title-default')) === '按需询问' &&
      (await text(main, '#perm-aria-row-badge-default')) === '默认' &&
      (await text(main, '#perm-trigger-turbo')) === '跳过审批' &&
      (await text(main, '#perm-trigger-default')) === '按需询问'
    , 8000, 'local permissions zh-Hans');

    assert.equal(await text(main, '#perm-sub-review'), '每条命令均需批准。');
    assert.equal(await text(main, '#perm-sub-default'), '仅在执行敏感操作前询问。');
    assert.equal(await text(main, '#perm-sub-auto'), '自动判断是否直接运行命令。');
    assert.equal(await text(main, '#perm-sub-turbo'), '免审批无限制运行所有命令。');
    assert.equal(await text(main, '#perm-outside-default'), '默认');
    assert.equal(await text(main, '#perm-outside-review'), '请求审查');
    assert.equal(
      await main.evaluate('document.querySelector("#perm-trigger-turbo").getAttribute("aria-label")'),
      '智能体权限预设选择器，当前：跳过审批 (Turbo)'
    );
    assert.equal(
      await main.evaluate('document.querySelector("#perm-trigger-default").getAttribute("aria-label")'),
      '智能体权限预设选择器，当前：按需询问'
    );

    // 切回英文后必须全部恢复原文，切回中文后再次成体系生效
    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("en")', ctx.executionContextId);
    assert.equal(await text(main, '#perm-title-review'), 'Request Review');
    assert.equal(await text(main, '#perm-title-default'), 'Default');
    assert.equal(await text(main, '#perm-title-auto'), 'Auto');
    assert.equal(await text(main, '#perm-title-turbo'), 'Turbo');
    assert.equal(await text(main, '#perm-badge-on-turbo'), 'Default');
    assert.equal(
      await main.evaluate('document.querySelector("#perm-trigger-turbo").getAttribute("aria-label")'),
      'Agent permissions preset selector, current: Turbo'
    );

    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("zh")', ctx.executionContextId);
    await until(async () =>
      (await text(main, '#perm-title-default')) === '按需询问' &&
      (await text(main, '#perm-title-turbo')) === '跳过审批' &&
      (await text(main, '#perm-badge-on-turbo')) === '默认'
    , 8000, 'local permissions re-apply zh-Hans');

    await main.evaluate('document.querySelector("#perm-preset-test")?.remove()');
  });
  await check('代码查看面板、Diff、CSV 视口与 LSP 引用隔离保护', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      document.body.insertAdjacentHTML('beforeend',
        '<div id="issue33-code-viewer-test">' +
          '<div role="region" aria-label="Side Panel">' +
            '<div class="toolbar">' +
              '<button id="cv-toolbar-export">Export</button>' +
              '<button id="cv-toolbar-split">Split</button>' +
              '<button id="cv-toolbar-filter">Filter</button>' +
            '</div>' +
            '<div class="file-viewer-root">' +
              '<div class="code-line" data-line-number="1">' +
                '<div data-testid="code-gutter">1</div>' +
                '<div class="line-content">' +
                  '<div data-line-tokens="">' +
                    '<span>' +
                      '<span id="cv-tok-export">export</span>' +
                      '<span> const parts = raw.</span>' +
                      '<span id="cv-tok-split">split</span>' +
                      '<span>(",").</span>' +
                      '<span id="cv-tok-filter">filter</span>' +
                      '<span>(Boolean); const x = </span>' +
                      '<span id="cv-tok-unknown">untranslatedTsIdentifier</span>' +
                    '</span>' +
                  '</div>' +
                '</div>' +
              '</div>' +
              '<div data-testid="comment-box-row">' +
                '<button id="cv-comment-cancel">Cancel</button>' +
              '</div>' +
            '</div>' +
            '<div class="code-line" data-diff-type="1">' +
              '<div class="line-content">' +
                '<span id="cv-diff-export">export</span>' +
                '<span id="cv-diff-split">split</span>' +
              '</div>' +
            '</div>' +
            '<div class="code-block">' +
              '<div class="code-line">' +
                '<div class="line-content"><span id="cv-block-filter">filter</span></div>' +
              '</div>' +
            '</div>' +
            '<div class="notebook-cell notebook-code-cell">' +
              '<div class="notebook-code-input"><span id="cv-nb-export">export</span></div>' +
              '<div class="notebook-output-text"><span id="cv-nb-filter">filter</span></div>' +
            '</div>' +
            '<div data-testid="csv-file-viewer">' +
              '<button id="cv-csv-clear" data-testid="csv-filter-clear">Clear</button>' +
              '<div data-testid="csv-scroll-viewport" role="grid">' +
                '<button id="cv-csv-header" data-testid="csv-header-0"><span>Export</span></button>' +
                '<div id="cv-csv-cell">Filter</div>' +
              '</div>' +
            '</div>' +
            '<div data-testid="lsp-peek-references-panel" role="region" aria-label="References">' +
              '<button id="cv-lsp-item" data-testid="lsp-reference-item">' +
                '<span>a.ts:1:1</span>' +
                '<span id="cv-lsp-code">export</span>' +
              '</button>' +
            '</div>' +
            '<div id="cv-dyn-class-wrap"><span id="cv-dyn-class">Export</span></div>' +
            '<div id="cv-dyn-attr-wrap"><span id="cv-dyn-attr">Filter</span></div>' +
          '</div>' +
        '</div>');
      document.querySelector('#issue33-code-viewer-test')?.scrollIntoView({ block: 'center' });
    })()`);
    await until(async () =>
      (await text(main, '#cv-toolbar-export')) === '导出' &&
      (await text(main, '#cv-toolbar-split')) === '分屏' &&
      (await text(main, '#cv-toolbar-filter')) === '筛选' &&
      (await text(main, '#cv-comment-cancel')) === '取消' &&
      (await text(main, '#cv-csv-clear')) !== 'Clear' &&
      (await text(main, '#cv-dyn-class')) === '导出' &&
      (await text(main, '#cv-dyn-attr')) === '筛选'
    , 8000, 'issue33 code viewer zh-Hans');

    assert.equal(await text(main, '#cv-tok-export'), 'export');
    assert.equal(await text(main, '#cv-tok-split'), 'split');
    assert.equal(await text(main, '#cv-tok-filter'), 'filter');
    assert.equal(await text(main, '#cv-diff-export'), 'export');
    assert.equal(await text(main, '#cv-diff-split'), 'split');
    assert.equal(await text(main, '#cv-block-filter'), 'filter');
    assert.equal(await text(main, '#cv-nb-export'), 'export');
    assert.equal(await text(main, '#cv-nb-filter'), 'filter');
    assert.equal(await text(main, '#cv-csv-header'), 'Export');
    assert.equal(await text(main, '#cv-csv-cell'), 'Filter');
    assert.equal(await text(main, '#cv-lsp-code'), 'export');

    const collected = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.collectUntranslated({ fullScan: true })', ctx.executionContextId);
    assert.equal(collected.some(item => item.key === 'untranslatedTsIdentifier'), false);

    await main.evaluate(`(() => {
      document.querySelector('#cv-dyn-class-wrap').classList.add('code-line');
      document.querySelector('#cv-dyn-attr-wrap').setAttribute('data-line-tokens', '');
    })()`);
    await until(async () =>
      (await text(main, '#cv-dyn-class')) === 'Export' &&
      (await text(main, '#cv-dyn-attr')) === 'Filter'
    , 8000, 'issue33 dynamic code protection restore');

    await main.evaluate('document.querySelector("#issue33-code-viewer-test")?.remove()');
  });
  await check('HR-01 (CE-05): 用户实体名嵌套子节点/characterData 热更新/J01 触发器内显式保护与按钮边界精修', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      document.querySelector('#hr01-e2e-test')?.remove();
      document.body.insertAdjacentHTML('beforeend',
        '<div id="hr01-e2e-test">' +
          '<ul>' +
            '<li data-testid="automation-row">' +
              '<h3 data-testid="automation-title"><span id="hr01-nested-name" class="truncate">General</span><button id="hr01-inline-action">Cancel</button></h3>' +
              '<button id="hr01-row-btn" data-testid="automation-run-button">Settings</button>' +
            '</li>' +
            '<li data-testid="plugin-card">' +
              '<button id="hr01-name-btn" data-testid="project-name"><span id="hr01-name-btn-span">Settings</span></button>' +
              '<button id="hr01-install-btn" data-testid="plugin-install-button">Install</button>' +
            '</li>' +
          '</ul>' +
          '<button id="hr01-trigger-wrap" data-testid="workspace-selector-trigger"><span id="hr01-j01-explicit" data-gravitybox-user-name>General</span></button>' +
        '</div>'
      );
      document.querySelector('#hr01-e2e-test')?.scrollIntoView({ block: 'center' });
    })()`);
    try {
      await until(async () =>
        (await text(main, '#hr01-inline-action')) === '取消' &&
        (await text(main, '#hr01-row-btn')) === '设置' &&
        (await text(main, '#hr01-install-btn')) === '安装'
      , 8000, 'hr01 normal buttons translated');
      assert.equal(await text(main, '#hr01-nested-name'), 'General', '实体标题内嵌 span 必须保持原文');
      assert.equal(await text(main, '#hr01-name-btn-span'), 'Settings', 'CE-05: 本身即 name 节点的实体按钮必须受保护');
      assert.equal(await text(main, '#hr01-j01-explicit'), 'General', 'J01 显式标记在 -trigger 按钮内必须绝对优先保护');

      // characterData 热更新内嵌 span 文本为词典命中词 History
      await main.evaluate(`(() => {
        const span = document.querySelector('#hr01-nested-name');
        span.firstChild.nodeValue = 'History';
      })()`);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(await text(main, '#hr01-nested-name'), 'History', 'characterData 热更新嵌套实体名绝不可被汉化');

      const collected = await collectUntranslatedFull(main, ctx.executionContextId);
      assert.equal(collected.some((row) => row.key === 'History' || row.key === 'General'), false, '嵌套实体名绝不可泄露至未译采集集');
    } finally {
      await main.evaluate('document.querySelector("#hr01-e2e-test")?.remove();window.scrollTo(0,0)').catch(() => {});
    }
  });
  await check('HR-06: Monaco/contenteditable 内部高频变异不触发全量 reconcile/scanCount 风暴，移除保护根仍可重扫', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      document.querySelector('#hr06-e2e-test')?.remove();
      document.body.insertAdjacentHTML('beforeend',
        '<div id="hr06-e2e-test">' +
          '<div class="monaco-editor"><div class="view-lines" id="hr06-monaco-lines"></div></div>' +
          '<div id="hr06-ce" contenteditable="true">hello</div>' +
          '<div id="hr06-dynamic-root" data-gravitybox-protect><button id="hr06-dynamic-btn">Install</button></div>' +
        '</div>'
      );
      const lines = document.querySelector('#hr06-monaco-lines');
      for (let i = 0; i < 60; i++) {
        const d = document.createElement('div');
        d.className = 'view-line';
        d.textContent = 'const line' + i + ' = true;';
        lines.appendChild(d);
      }
    })()`);
    try {
      await until(async () => (await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().pending', ctx.executionContextId)) === 0, 5000, 'hr06 settled');
      await new Promise((r) => setTimeout(r, 120));
      const before = await main.evaluate('(() => { const s = globalThis.__GRAVITYBOX_ENGINE_V1__.state(); return { scanCount: s.scanCount, reconcilePasses: s.reconcilePasses }; })()', ctx.executionContextId);
      await main.evaluate(`(() => {
        const lines = [...document.querySelectorAll('#hr06-monaco-lines .view-line')];
        for (let r = 0; r < 100; r++) {
          const el = lines[r % lines.length];
          el.className = r % 2 === 0 ? 'view-line active-line' : 'view-line';
        }
        const ce = document.querySelector('#hr06-ce');
        for (let k = 0; k < 50; k++) {
          ce.firstChild.nodeValue = 'typing ' + k;
        }
      })()`);
      await new Promise((r) => setTimeout(r, 150));
      const after = await main.evaluate('(() => { const s = globalThis.__GRAVITYBOX_ENGINE_V1__.state(); return { scanCount: s.scanCount, reconcilePasses: s.reconcilePasses }; })()', ctx.executionContextId);
      assert.equal(after.scanCount, before.scanCount, `Monaco class 与 contenteditable 输入不得触发扫描风暴 (${before.scanCount} -> ${after.scanCount})`);
      assert.equal(after.reconcilePasses, before.reconcilePasses, `Monaco class 不得触发全量 reconcile (${before.reconcilePasses} -> ${after.reconcilePasses})`);

      assert.equal(await text(main, '#hr06-dynamic-btn'), 'Install');
      await main.evaluate('document.querySelector("#hr06-dynamic-root").removeAttribute("data-gravitybox-protect")');
      await until(async () => (await text(main, '#hr06-dynamic-btn')) === '安装', 6000, 'hr06 dynamic root unprotect');
    } finally {
      await main.evaluate('document.querySelector("#hr06-e2e-test")?.remove()').catch(() => {});
    }
  });
}
