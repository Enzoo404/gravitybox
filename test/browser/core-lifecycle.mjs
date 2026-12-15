import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CDP } from '../../dist/cdp.js';
import { DEEP_STEPS } from '../../dist/deep-scan.js';

export async function runCoreLifecycleChecks(ctx) {
  const {
    main, state, origin, port, temp, root, chrome,
    initialDictionaryVersion,
    check, until, command, text, status, override,
    documentReady, normalizePage, openIsolatedPage, collectUntranslatedFull, browserCommand,
  } = ctx;
  await check('基础翻译与属性翻译', async () => {
    await until(async () => await text(main, '#settings') === '设置');
    assert.equal(await main.evaluate('document.querySelector("#settings").getAttribute("aria-label")'), '设置');
  });
  await check('深度扫描拒绝未发送草稿、只执行登记入口，并恢复页面和编辑区',async()=>{
    const tree=await main.send('Page.getFrameTree');const context=await main.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-localization-v1'});
    assert.equal((await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.begin([])',context.executionContextId)).ok,false,'A generic non-empty input is an unsaved draft');
    await main.evaluate('document.querySelector("#input").readOnly=true');
    for(const html of ['<input id="generic-draft" value="private" />','<div data-testid="attachment-chip">file</div>','<div class="tab dirty">editor</div>','<button aria-label="Stop generating">Stop generating</button>']) {
      await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div id="preflight-test">${html}</div>')`);
      assert.equal((await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.begin([])',context.executionContextId)).ok,false,'Draft, attachment, dirty editor and generation must block navigation');
      await main.evaluate('document.querySelector("#preflight-test").remove()');
    }
    const plan=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.plan()',context.executionContextId);assert.deepEqual(plan.sort(),DEEP_STEPS.map(s=>s.id).sort());
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div id="deep-test"><textarea aria-label="Message input" id="deep-draft">Private draft</textarea><button data-gravitybox-deep-step="history" id="deep-history">Open list</button><div data-gravitybox-deep-catalog><div><div><div><div><a href="/customizations/plugins/sample-plugin">Sample</a></div></div></div><p>A public description</p><script>secret-script-must-not-leak</script></div></div></div>');document.querySelector('#deep-history').onclick=()=>history.pushState({},'', '?deep=history')`);
    assert.equal((await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.begin(["Settings"])',context.executionContextId)).ok,false);assert.equal(await main.evaluate('document.querySelector("#deep-draft").value'),'Private draft');
    await main.evaluate('document.querySelector("#deep-draft").value=""');assert.equal((await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.begin(["Settings"])',context.executionContextId)).ok,true);
    assert.equal((await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.step("delete")',context.executionContextId)).ok,false);assert.equal((await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.step("history")',context.executionContextId)).ok,true);
    const sample=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.sample()',context.executionContextId);assert.ok(sample.plugins.some(p=>p.description==='A public description'));assert.equal(JSON.stringify(sample).includes('secret-script'),false);
    const restored=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.finish()',context.executionContextId);assert.equal(restored.routeRestored,true);assert.equal(restored.editorsMatch,true);
    await main.evaluate('document.querySelector("#deep-test").remove()');
  });
  await check('目录说明异步加载时等待数据就绪，不把空壳页面误记为采集完成',async()=>{
    const tree=await main.send('Page.getFrameTree');const context=await main.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-localization-v1'});
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div id="late-catalog-test"><button data-gravitybox-deep-step="marketplace" id="late-catalog-open">Open catalogue</button><div data-gravitybox-deep-catalog id="late-catalog-root"></div></div>');document.querySelector('#late-catalog-open').onclick=()=>setTimeout(()=>{document.querySelector('#late-catalog-root').innerHTML='<div><a href="/customizations/plugins/late-plugin">Late Plugin</a><p>A late public description</p></div>'},450)`);
    assert.equal((await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.begin([])',context.executionContextId)).ok,true);
    const started=Date.now();const step=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.step("marketplace")',context.executionContextId);assert.equal(step.ok,true);assert.equal(step.limited,false);assert.ok(Date.now()-started>=400);
    const sample=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.sample()',context.executionContextId);assert.ok(sample.plugins.some(p=>p.id==='late-plugin'));assert.equal((await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.deepScan.finish()',context.executionContextId)).editorsMatch,true);
    await main.evaluate('document.querySelector("#late-catalog-test").remove()');
  });
  await check('快捷键避让输入框、重复按键与用户关闭；卸载只清本轮标记',async()=>{
    const tree=await main.send('Page.getFrameTree'),ctx=await main.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-localization-v1'});
    const before=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().languageMode',ctx.executionContextId);
    await main.evaluate('document.querySelector("#input").focus()');
    assert.equal(await main.evaluate(`document.querySelector('#input').dispatchEvent(new KeyboardEvent('keydown',{key:'l',code:'KeyL',metaKey:true,altKey:true,bubbles:true,cancelable:true}))`),true);
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().languageMode',ctx.executionContextId),before);
    await main.evaluate('document.activeElement.blur()');
    assert.equal(await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'l',code:'KeyL',metaKey:true,altKey:true,repeat:true,bubbles:true,cancelable:true}))`),true);
    assert.equal((await command({command:'shortcut_set',enabled:false})).ok,true);
    assert.equal(await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'l',code:'KeyL',metaKey:true,altKey:true,bubbles:true,cancelable:true}))`),true);
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().languageMode',ctx.executionContextId),before);
    await command({command:'shortcut_set',enabled:true});
    await command('pause');
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<button id="own-project" data-testid="project-header">My project</button><button id="external-project" class="gravitybox-project-name" data-testid="project-header">Other project</button>')`);
    await command('resume');
    await until(async()=>await main.evaluate('document.querySelector("#own-project").classList.contains("gravitybox-project-name")'));
    await command('pause');
    assert.equal(await main.evaluate('document.querySelector("#own-project").classList.contains("gravitybox-project-name")'),false);
    assert.equal(await main.evaluate('document.querySelector("#external-project").classList.contains("gravitybox-project-name")'),true);
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__',ctx.executionContextId),undefined);
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.active === true && globalThis.__GRAVITYBOX_HUD_V1__?.manager?.languageMode === "en"',ctx.executionContextId),true);
    await main.evaluate('document.querySelector("#own-project").remove();document.querySelector("#external-project").remove()');await command('resume');await until(async()=>await text(main,'#settings')==='设置');
  });
  await check('聊天、代码、输入框、终端、标题及未知区域保持英文', async () => {
    for (const selector of ['#chat', '#chat-button', '#code', '#terminal', '#title', '#unknown', '#planner-link', '#user-step', '#project-name', '#breadcrumb', '#conversation-title-link']) assert.equal(await text(main, selector), 'Settings');
    /* 真实包用 react-markdown 渲染回复，标题会命中引擎的 h1/h2/h3；正文标题必须保持原文 */
    assert.equal(await text(main, '#chat-heading'), 'Overview');
    assert.equal(await main.evaluate('document.querySelector("#input").value'), 'Settings');
    assert.equal(await main.evaluate('document.querySelector("#input").title'), 'Settings');
    assert.equal(await text(main, '#raw-email-protected'), 'user@example.com');
  });
  await check('实机会话列表结构受保护（标题是 span.truncate，不在 a[href^="/c/"] 内）', async () => {
    assert.equal(await text(main, '#conversation-title'), 'Settings');
  });
  await check('动态模板与插值规则（执行计时、相对时间、计数器与操作项）自动匹配翻译', async () => {
    assert.equal(await text(main, '#worked-for'), '已用时 49秒');
    assert.equal(await text(main, '#see-more'), '查看另外 6 项');
    assert.equal(await text(main, '#tools-enabled'), '已启用 29 个工具');
    assert.equal(await text(main, '#more-actions'), 'Google Drive 的更多操作');
    assert.equal(await text(main, '#time-badge'), '5天前');
    assert.equal(await text(main, '#feedback-sender'), '以 user@example.com 身份发送反馈');
    assert.equal(await text(main, '#browser-opt-title'), '内置浏览器');
    assert.equal(await text(main, '#browser-opt-desc'), '配置链接打开方式与内置浏览器偏好设置。');
    assert.equal(await text(main, '#open-links-in'), '链接打开方式');
    assert.equal(await text(main, '#ext-browser'), '外部浏览器');
  });
  await check('Shadow DOM 内已有界面控件汉化', async () => assert.equal(await main.evaluate('document.querySelector("#shadow").shadowRoot.querySelector("button").textContent'), '设置'));
  await check('用户命名（卡片标题/选项/列表项/技能名）不被翻译或采集，命令菜单与按钮仍翻译', async () => {
    const tree = await main.send('Page.getFrameTree');const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await until(async () => await text(main, '#real-ui-button') === '设置');
    /* 真控件继续翻译：命令菜单项与普通按钮 */
    assert.equal(await text(main, '#command-item'), '保存');
    /* 显式约定（data-gravitybox-user-content）与结构识别（实体卡片/选择器/列表行/实体详情链接）都保持英文 */
    assert.equal(await text(main, '#automation-title'), 'Settings');
    assert.equal(await text(main, '#automation-desc'), 'Synthetic private automation description');
    assert.equal(await text(main, '#automation-structural-title'), 'Settings');
    assert.equal(await text(main, '#project-option'), 'Settings');
    assert.equal(await text(main, '#skill-name'), 'History');
    assert.equal(await main.evaluate('document.querySelector("#skill-name").getAttribute("title")'), 'History');
    /* 采集侧复用同一判定：用户命名不进候选，普通界面文案仍被采集 */
    await main.evaluate('document.querySelector("#user-content-card").insertAdjacentHTML("beforeend",\'<button id="collect-probe">Inspect dynamic widget</button>\')');
    await main.evaluate('document.querySelector("#collect-probe").scrollIntoView({block:"center"})');
    const rows = await until(async () => {
      const list = await collectUntranslatedFull(main, context.executionContextId);
      if (list.some(row => row.key === 'Inspect dynamic widget')) return list;
    }, 8000, 'collect-probe');
    assert.ok(rows.some(row => row.key === 'Inspect dynamic widget'), JSON.stringify(rows));
    for (const key of ['Synthetic Private Project Name', 'Synthetic private automation description', 'History']) assert.equal(rows.some(row => row.key === key), false, key);
    await main.evaluate('document.querySelector("#collect-probe").remove();window.scrollTo(0,0)');
  });
  await check('SPA 路由离开白名单立即停译并恢复英文，回到白名单后恢复汉化', async () => {
    await until(async () => await text(main, '#settings') === '设置');
    await main.evaluate('history.pushState({}, "", "/login")');
    await until(async () => await text(main, '#settings') === 'Settings');
    await main.evaluate('document.querySelector("[data-gravitybox-ui]").insertAdjacentHTML("beforeend", \'<button id="login-probe">Settings</button>\')');
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(await text(main, '#login-probe'), 'Settings');
    await main.evaluate('history.pushState({}, "", "/fixture")');
    await until(async () => await text(main, '#settings') === '设置');
    await until(async () => await text(main, '#login-probe') === '设置');
    await main.evaluate('document.querySelector("#login-probe").remove()');
  });
  await check('插件/第三方产品名不被汉化，插件卡片内真控件仍翻译', async () => {
    await until(async () => await text(main, '#plugin-install') === '安装');
    /* 插件名/品牌名保持原文（容器保护 + 品牌 allowlist），卡片内按钮等真控件继续翻译 */
    assert.equal(await text(main, '#plugin-card-title'), 'History');
    assert.equal(await text(main, '#brand-gemini'), 'Gemini');
    assert.equal(await text(main, '#brand-claude'), 'Claude');
  });
  await check('生产引擎按设置作用域解释同词，保留品牌与草稿原文', async () => {
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend', '<section id="term-contract"><button id="global-plan">Plan</button><div role="dialog" aria-label="Settings"><h3 id="settings-plan">Plan</h3><button id="font-brand">Inter</button><textarea id="term-draft">Plan</textarea></div></section>')`);
    try {
      await until(async () => await text(main, '#global-plan') === '规划' && await text(main, '#settings-plan') === '计划');
      assert.equal(await text(main, '#font-brand'), 'Inter');
      assert.equal(await main.evaluate('document.querySelector("#term-draft").value'), 'Plan');
    } finally { await main.evaluate('document.querySelector("#term-contract")?.remove()'); }
  });
  await main.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 840, deviceScaleFactor: 1, mobile: false });
  await check('下拉控件点击后英文内部键保持不变', async () => {
    await main.evaluate('document.querySelector("#dropdown").click();document.querySelector("[data-value]").click()');
    assert.equal(await text(main, '#result'), 'keep-english-key');
  });
  await check('原子保存自动改译，已显示中文无需重启更新', async () => {
    const start = Date.now(); await override({ Settings: '偏好设置', 'Custom action': '自定义操作' }, true);
    await until(async () => await text(main, '#settings') === '偏好设置'); ctx.setUpdateDuration(Date.now() - start);
    await until(async () => await text(main, '#custom') === '自定义操作');
    await until(async () => (await status()).dictionaryVersion !== initialDictionaryVersion);
  });
  await check('错误 JSON 保留上一有效词典，并显示错误', async () => {
    const before = (await status()).dictionaryVersion;
    await writeFile(join(state, '词典', '个人覆盖.json'), '{invalid');
    await until(async () => !!(await status()).dictionaryError);
    assert.equal(await text(main, '#settings'), '偏好设置'); assert.equal((await status()).dictionaryVersion, before);
  });
  await check('删除词条恢复原文；删除覆盖回退基础词典', async () => {
    await override({}); await until(async () => await text(main, '#settings') === '设置');
    assert.equal(await text(main, '#custom'), 'Custom action');
  });
  await check('应用动态改写节点被正确识别', async () => {
    await main.evaluate('document.querySelector("#settings").firstChild.nodeValue="Cancel"');
    await until(async () => await text(main, '#settings') === '取消');
  });
  await check('新增按钮自动翻译，移入聊天区后恢复原文', async () => {
    await main.evaluate('const b=document.createElement("button");b.id="late-button";b.textContent="Settings";document.querySelector("#late").append(b)');
    await until(async () => await text(main, '#late-button') === '设置');
    await main.evaluate('document.querySelector("[data-message-author-role]").append(document.querySelector("#late-button"))');
    await until(async () => await text(main, '#late-button') === 'Settings');
  });
  await check('第二窗口自动连接并接收词典更新', async () => {
    const target = await browserCommand('Target.createTarget', { url: `${origin}/fixture` });
    const page = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(page => page.id === target.targetId));
    ctx.second = new CDP(page.webSocketDebuggerUrl); await ctx.second.connect(); await normalizePage(ctx.second); await documentReady(ctx.second);
    await until(async () => (await status()).windows === 2);
    await override({ Settings: '窗口同步设置' });
    await until(async () => await text(ctx.second, '#settings') === '窗口同步设置');
    await until(async () => await text(main, '#settings') === '取消');
  });
  await check('刷新后采用最新词典自动恢复汉化', async () => {
    await main.send('Page.reload'); await until(async () => await text(main, '#settings') === '窗口同步设置');
  });
  await check('连续热更新与重复应用不叠加引擎', async () => {
    for (let i = 0; i < 12; i++) { await override({ Settings: `设置第${i}版` }); await until(async () => await text(main, '#settings') === `设置第${i}版`); }
    const tree = await main.send('Page.getFrameTree');
    const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    const metrics = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state()', context.executionContextId);
    assert.equal(metrics.observedRoots, 2); assert.ok(metrics.translatedNodes < 100);
    await command('resume');
    const repeated = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state()', context.executionContextId);
    assert.equal(repeated.observedRoots, metrics.observedRoots);
  });
  await check('快速连续保存后两个窗口采用同一最终词典', async () => {
    for (let i = 0; i < 6; i++) { await override({ Settings: `快速保存${i}` }, true); await new Promise(resolve => setTimeout(resolve, 40)); }
    await until(async () => await text(main, '#settings') === '快速保存5' && await text(ctx.second, '#settings') === '快速保存5');
    assert.deepEqual((await status()).errors, []);
    await override({ Settings: '设置第11版' }); await until(async () => await text(main, '#settings') === '设置第11版');
  });
  await check('写坏词典后重启助手采用持久化的有效词典', async () => {
    await writeFile(join(state, '词典', '个人覆盖.json'), '{invalid');
    await until(async () => !!(await status()).dictionaryError);
    await command('stop'); await until(async () => ctx.backend.exitCode === 0);
    ctx.backend = ctx.spawnBackend();
    await until(async () => (await status()).mode === 'connected' && !!(await status()).dictionaryError);
    await until(async () => await text(main, '#settings') === '设置第11版');
    await override({ Settings: '设置第11版' });
    await until(async () => !(await status()).dictionaryError);
  });
  await check('暂停恢复英文；恢复连接后重新汉化', async () => {
    assert.equal((await command('pause')).ok, true);
    await until(async () => await text(main, '#settings') === 'Settings' && await text(ctx.second, '#settings') === 'Settings', 8000, 'pause restore English');
    assert.equal(await text(main, '#settings'), 'Settings');
    assert.equal(await text(ctx.second, '#settings'), 'Settings');
    await command('resume'); await until(async () => await text(main, '#settings') === '设置第11版', 8000, 'resume restore Chinese');
  });
  await check('未知页面不注入，返回受支持页面后恢复', async () => {
    await main.send('Page.navigate', { url: `${origin}/external` });
    await until(async () => (await status()).windows === 1);
    assert.equal(await main.evaluate('document.querySelector("button").textContent'), 'Settings');
    await main.send('Page.navigate', { url: `${origin}/fixture` });
    await until(async () => await text(main, '#settings') === '设置第11版');
  });
}

export async function runExitCheck(ctx) {
  const {
    main, state, origin, port, temp, root, chrome,
    initialDictionaryVersion,
    check, until, command, text, status, override,
    documentReady, normalizePage, openIsolatedPage, collectUntranslatedFull, browserCommand,
  } = ctx;
  const { finalStatus } = await ctx.captureMetrics();
  await check('退出助手撤销翻译且不退出浏览器', async () => {
    await command('stop'); await until(async () => ctx.backend.exitCode === 0);
    const tree = await main.send('Page.getFrameTree');
    const isolated = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    const engineState = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__?.state()', isolated.executionContextId);
    assert.equal(await text(main, '#settings'), 'Settings', JSON.stringify({ engineState, finalStatus }));
    assert.equal(chrome.exitCode, null);
  });
}
