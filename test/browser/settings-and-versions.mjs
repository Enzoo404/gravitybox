import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CDP } from '../../dist/cdp.js';

export async function runSettingsAndVersionsChecks(ctx) {
  let main = ctx.main;
  const {
    page, origin, port, root, check, until, command, text, status, override, documentReady, openIsolatedPage, collectUntranslatedFull, browserCommand,
  } = ctx;
  await check('动态规则和内联模板记录真实命中，英文对照不被报告为漏译',async()=>{
    const tree=await main.send('Page.getFrameTree'),ctx=await main.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-localization-v1'});
    await override({'Audit contextual reference {0}.':'审查{0}的上下文参考。'});
    await main.evaluate(`(()=>{const el=document.createElement('div');el.id='rule-test';el.innerHTML='<button id="rule-worked">Worked for 23s</button><div id="rule-inline" role="alert">Audit contextual reference <a href="#read-only">Public docs</a>.</div>';document.body.prepend(el)})()`);
    await until(async()=>/已用时/.test(await text(main,'#rule-worked')));await main.evaluate('window.scrollTo(0,0)');await until(async()=>(await text(main,'#rule-inline'))==='审查Public docs的上下文参考。');
    const rows=await until(async()=>{const r=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.auditUi(["Worked for {duration}","Audit contextual reference {0}."])',ctx.executionContextId);if(r?.observations?.some(item=>item.key==='Worked for {duration}'&&item.state==='verified'))return r;},6000);assert.ok(rows.observations.some(r=>r.key==='Worked for {duration}'&&r.state==='verified'));assert.ok(rows.observations.some(r=>r.key==='Audit contextual reference {0}.'&&r.state==='verified'),JSON.stringify(rows));
    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("en")',ctx.executionContextId);await until(async()=>['en','mixed'].includes((await status()).languageMode));const english=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.auditUi(["Worked for {duration}"])',ctx.executionContextId);assert.equal(english.intentionalEnglish,true);assert.equal(english.observations.length,0);
    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("zh")',ctx.executionContextId);await until(async()=>(await status()).languageMode==='zh');await main.evaluate('document.querySelector("#rule-test").remove()');await override({});
  });
  await check('兼容模式保留严格模板与控件译文，仍保护个人内容和复杂内联',async()=>{
    await command('pause');await until(async()=>(await status()).mode==='paused');
    const tree=await main.send('Page.getFrameTree'),ctx=await main.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-conservative-test'});
    await main.evaluate(`(()=>{const el=document.createElement('div');el.id='conservative-test';el.innerHTML='<button id="conservative-known">Known action</button><button id="conservative-dynamic">Worked for 91s</button><div data-message-id="protected"><button id="conservative-private">Known action</button></div>';document.body.prepend(el)})()`);
    const engine=await readFile(join(root,'dist/engine.js'),'utf8');await main.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({origin,path:'/fixture',conservative:true,dictionary:{schema:1,version:'conservative',entries:{'Known action':'已知操作'}}})};
${engine}`,ctx.executionContextId);
    await until(async()=>await text(main,'#conservative-known')==='已知操作');assert.equal(await text(main,'#conservative-dynamic'),'已用时 91秒');assert.equal(await text(main,'#conservative-private'),'Known action');await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()',ctx.executionContextId);await main.evaluate('document.querySelector("#conservative-test").remove()');await command('resume');await until(async()=>(await status()).mode==='connected');
  });
  await check('插件说明仅在明确的目录卡片应用场景译文，不翻译同文普通段落',async()=>{
    let target,cdp;
    try{
      ({target,cdp}=await openIsolatedPage('/customizations'));const tree=await cdp.send('Page.getFrameTree'),ctx=await cdp.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-plugin-test'});
      await cdp.evaluate(`document.body.innerHTML='<main><div><a href="/customizations/plugins/public-plugin">Public Plugin</a><p id="plugin-desc">Read and draft public documents.</p><button>Install</button></div><p id="outside-desc">Read and draft public documents.</p></main>'`);
      const engine=await readFile(join(root,'dist/engine.js'),'utf8');await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({origin,path:'/customizations',dictionary:{schema:1,version:'plugin',entries:{'@ui:/customizations|description|Read and draft public documents.':'阅读并起草公共文档。'}}})};
${engine}`,ctx.executionContextId);await until(async()=>await text(cdp,'#plugin-desc')==='阅读并起草公共文档。');assert.equal(await text(cdp,'#outside-desc'),'Read and draft public documents.');await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()',ctx.executionContextId);
      const gate=await cdp.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-gated-test'});
      await cdp.evaluate(`document.body.innerHTML='<button id="gate-known">Known gated action</button>'`);
      await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({origin,path:'/customizations',conservative:true,dictionary:{schema:1,version:'gate',entries:{'Known gated action':'已识别操作'}}})};
${engine}`,gate.executionContextId);assert.equal(await text(cdp,'#gate-known'),'Known gated action');
      await cdp.evaluate(`document.body.insertAdjacentHTML('beforeend','<nav aria-label="Sidebar"><a href="/history">History</a></nav>')`);await until(async()=>await text(cdp,'#gate-known')==='已识别操作');assert.equal((await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.maintenanceState()',gate.executionContextId)).busy,false);await cdp.evaluate(`document.body.insertAdjacentHTML('beforeend','<textarea id=\"draft-guard\"></textarea>');document.querySelector('#draft-guard').value='Unsent draft'`);assert.equal((await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.maintenanceState()',gate.executionContextId)).busy,true);assert.equal(await cdp.evaluate(`document.querySelector('#draft-guard').value`),'Unsent draft');await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()',gate.executionContextId);
      await cdp.send('Page.navigate',{url:origin+'/login'});await until(async()=>await text(cdp,'button')==='Settings');const loginTree=await cdp.send('Page.getFrameTree'),login=await cdp.send('Page.createIsolatedWorld',{frameId:loginTree.frameTree.frame.id,worldName:'GRAVITYBOX-auth-guard-test'});
      await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({origin,path:'/login',dictionary:{schema:1,version:'guard',entries:{Settings:'设置'}}})};
${engine}`,login.executionContextId);assert.equal(await text(cdp,'button'),'Settings');assert.equal(await cdp.evaluate('!!globalThis.__GRAVITYBOX_ENGINE_V1__',login.executionContextId),false);

    }finally{cdp?.close();if(target?.targetId)await browserCommand('Target.closeTarget',{targetId:target.targetId}).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });}
  });
  await check('插件说明多文本节点与场景译文粒度一致，普通段落仍受保护',async()=>{
    let target,cdp;
    try{
      ({target,cdp}=await openIsolatedPage('/customizations'));
      await cdp.evaluate(`document.body.innerHTML='<div><a href="/customizations/plugins/chunks">Chunked Plugin</a><p id="block-one">Read public documents.</p><p id="block-two"><span>Draft public documents.</span> Review public documents.</p><button>Install</button></div><p id="not-card">Read public documents.</p>'`);
      const tree=await cdp.send('Page.getFrameTree'),ctx=await cdp.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-plugin-chunks'}),engine=await readFile(join(root,'dist/engine.js'),'utf8');
      const entries={'@ui:/customizations|description|Read public documents.':'阅读公共文档。','@ui:/customizations|description|Draft public documents.':'起草公共文档。','@ui:/customizations|description|Review public documents.':'审查公共文档。'};
      await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({origin,path:'/customizations',dictionary:{schema:1,version:'chunks',entries}})};
${engine}`,ctx.executionContextId);
      await until(async()=>await text(cdp,'#block-one')==='阅读公共文档。');assert.equal((await text(cdp,'#block-two')).replace(/\s/g,''),'起草公共文档。审查公共文档。');assert.equal(await text(cdp,'#not-card'),'Read public documents.');
      const catalogue=await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.pluginCatalog()',ctx.executionContextId);assert.deepEqual(catalogue.map(x=>x.description).sort(),['Read public documents.','Draft public documents.','Review public documents.'].sort());
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()',ctx.executionContextId);
    }finally{cdp?.close();if(target?.targetId)await browserCommand('Target.closeTarget',{targetId:target.targetId}).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });}
  });
  await check('P-R2-5: 多卡片插件目录线性扫描、外层双链接容器排除与 O(depth) 描述查表', async () => {
    let target, cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/customizations'));
      await cdp.evaluate(`(() => {
        const cards = Array.from({ length: 24 }, (_, idx) =>
          '<article class="p-card"><a href="/customizations/plugins/demo-plugin-' + idx + '">Demo Plugin ' + idx + '</a><p id="p-desc-' + idx + '">Shared catalog description.</p><button>Install</button></article>'
        ).join('');
        document.body.innerHTML = '<div class="outer-multi">' + cards + '</div><div class="noise"><a href="/other/a">A</a><a href="https://example.invalid/b">B</a><p id="outside-desc">Shared catalog description.</p></div>';
      })()`);
      const tree = await cdp.send('Page.getFrameTree');
      const ctx = await cdp.send('Page.createIsolatedWorld', {
        frameId: tree.frameTree.frame.id,
        worldName: 'GRAVITYBOX-plugin-pr25',
      });
      const engine = await readFile(join(root, 'dist/engine.js'), 'utf8');
      const entries = {
        '@ui:/customizations|description|Shared catalog description.': '共享目录插件描述。',
      };
      await cdp.evaluate(
        `globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({ origin, path: '/customizations', dictionary: { schema: 1, version: 'pr25', entries } })};\n${engine}`,
        ctx.executionContextId,
      );
      await until(async () => (await text(cdp, '#p-desc-0')) === '共享目录插件描述。');
      assert.equal(await text(cdp, '#p-desc-23'), '共享目录插件描述。');
      assert.equal(await text(cdp, '#outside-desc'), 'Shared catalog description.');
      const catalog = await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.pluginCatalog()', ctx.executionContextId);
      assert.equal(catalog.length, 24);
      assert.equal(catalog[0].id, 'demo-plugin-0');
      assert.equal(catalog[23].id, 'demo-plugin-23');
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()', ctx.executionContextId);
    } finally {
      cdp?.close();
      if (target?.targetId) {
        await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch((error) => {
          chromeErrors += `\nTarget cleanup: ${error.message}`;
        });
      }
    }
  });
  await check('独立设置壳可保守汉化提示与占位符，引导页仍拒绝注入',async()=>{
    let target,cdp;
    try{
      ({target,cdp}=await openIsolatedPage('/settings-standalone'));const engine=await readFile(join(root,'dist/engine.js'),'utf8');
      await cdp.evaluate(`document.body.innerHTML='<section data-testid="settings-root"><nav role="tablist"><button>General</button></nav><input id="standalone-input" placeholder="Find settings" value="Private draft"><div role="tooltip" id="standalone-tooltip">Worked for 12s</div><div class="monaco-editor">Settings</div></section>'`);
      const tree=await cdp.send('Page.getFrameTree'),ctx=await cdp.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-standalone-test'});
      const boot={origin,path:'/settings-standalone',conservative:true,dictionary:{schema:1,version:'standalone',entries:{General:'通用','Find settings':'查找设置',Settings:'设置'}}};
      await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify(boot)};
${engine}`,ctx.executionContextId);
      await until(async()=>await cdp.evaluate('document.querySelector("#standalone-input").placeholder')==='查找设置');assert.equal(await cdp.evaluate('document.querySelector("#standalone-input").value'),'Private draft');assert.equal(await text(cdp,'.monaco-editor'),'Settings');assert.equal(await text(cdp,'#standalone-tooltip'),'已用时 12秒');await cdp.evaluate("history.pushState({},'', '/onboarding');document.querySelector('[data-testid=settings-root]').insertAdjacentHTML('beforeend','<button id=\"auth-sensitive\">Private onboarding heading</button>')");assert.equal((await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.collectUntranslated()',ctx.executionContextId)).length,0);await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()',ctx.executionContextId);
      await cdp.send('Page.navigate',{url:origin+'/onboarding'});await until(async()=>await text(cdp,'button')==='Settings');
      const authTree=await cdp.send('Page.getFrameTree'),auth=await cdp.send('Page.createIsolatedWorld',{frameId:authTree.frameTree.frame.id,worldName:'GRAVITYBOX-onboarding-test'});
      await cdp.evaluate(`document.body.innerHTML='<nav aria-label="Sidebar"><a href="/history">History</a></nav><button>Settings</button>'`);await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({...boot,path:'/onboarding'})};
${engine}`,auth.executionContextId);assert.equal(await cdp.evaluate('!!globalThis.__GRAVITYBOX_ENGINE_V1__',auth.executionContextId),false);assert.equal(await text(cdp,'button'),'Settings');
    }finally{cdp?.close();if(target?.targetId)await browserCommand('Target.closeTarget',{targetId:target.targetId}).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });}
  });
  await check('class 抖动不触发全量 reconcile/重建，保护状态变化仍能纠正', async () => {
    const tree = await main.send('Page.getFrameTree');const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(()=>{const host=document.createElement('div');host.id='jitter-probe';let rows='';for(let i=0;i<120;i++)rows+='<button class="row" id="jrow'+i+'">Settings</button>';host.innerHTML=rows+'<div id="jitter-host"></div>';document.body.append(host);const jitter=document.querySelector('#jitter-host');for(let i=0;i<120;i++){const d=document.createElement('div');d.className='jitter';jitter.append(d)}})()`);
    await until(async () => await text(main, '#jrow119') === '设置');
    await new Promise(resolve => setTimeout(resolve, 300));
    const before = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state()', context.executionContextId);
    await main.evaluate(`(()=>{const rows=[...document.querySelectorAll('#jitter-host .jitter')];for(let round=0;round<4;round++)for(const row of rows)row.className='jitter round'+round})()`);
    await new Promise(resolve => setTimeout(resolve, 250));
    const after = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state()', context.executionContextId);
    assert.equal(after.reconcileChecks, before.reconcileChecks, 'class 抖动不应触发 reconcile');
    assert.ok(after.scanCount <= before.scanCount + 1, 'class 抖动不应重建整页');
    assert.ok(after.maxSliceMs <= 80, 'maxSliceMs=' + after.maxSliceMs);
    /* 保护状态真的变化时仍然纠正：已翻译节点被标记为 markdown 后恢复英文，移除后重新汉化 */
    await main.evaluate('document.querySelector("#jrow0").classList.add("markdown")');
    await until(async () => await text(main, '#jrow0') === 'Settings');
    await main.evaluate('document.querySelector("#jrow0").classList.remove("markdown")');
    await until(async () => await text(main, '#jrow0') === '设置');
    await main.evaluate('document.querySelector("#jitter-probe").remove()');
  });
  await check('词典同步提示只在版本改变后出现，重复应用及英文对照保持安静',async()=>{
    try { await main.send('Page.bringToFront'); } catch {
      main.close();const same=await until(async()=>(await(await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t=>t.id===page.id));main=new CDP(same.webSocketDebuggerUrl);ctx.main=main;await main.connect();await main.send('Page.enable');await main.send('Page.bringToFront');
    }
    await new Promise(r=>setTimeout(r,2600));
    try { await main.send('Page.enable'); } catch {
      main.close();const same=await until(async()=>(await(await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t=>t.id===page.id));main=new CDP(same.webSocketDebuggerUrl);ctx.main=main;await main.connect();await main.send('Page.enable');
    }
    const tree=await main.send('Page.getFrameTree'),ctx=await main.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-localization-v1'});
    await main.evaluate(`globalThis.__GB_TOAST_TEST__={...globalThis.__GRAVITYBOX_BOOT__.dictionary,version:'toast-test-'+Date.now()};globalThis.__GRAVITYBOX_ENGINE_V1__.update(globalThis.__GB_TOAST_TEST__)`,ctx.executionContextId);
    await until(async()=>await text(main,'#__gravitybox_toast__')==='GravityBox · 词典已同步更新');await until(async()=>await text(main,'#__gravitybox_toast__')===undefined,3000);
    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.update(globalThis.__GB_TOAST_TEST__)',ctx.executionContextId);await new Promise(r=>setTimeout(r,200));assert.equal(await text(main,'#__gravitybox_toast__'),undefined);
    await main.evaluate(`globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage('en')`,ctx.executionContextId);await main.evaluate(`globalThis.__GRAVITYBOX_ENGINE_V1__.update({...globalThis.__GB_TOAST_TEST__,version:'toast-english'})`,ctx.executionContextId);await new Promise(r=>setTimeout(r,200));assert.equal(await text(main,'#__gravitybox_toast__'),undefined);await command('pause');await command('resume');await until(async()=>(await status()).mode==='connected');
  });
  await check('页面重载与暂停交错后不遗留引擎，连续恢复仍能正常退出',async()=>{
    for(let n=0;n<3;n++){
      await Promise.all([main.send('Page.reload'),command('pause')]);
      // Chrome may replace the renderer's inspection transport during reload. Rebind the test reader
      // to the same target; the backend and all restoration assertions remain unchanged.
      main.close();const same=await until(async()=>(await(await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t=>t.id===page.id));main=new CDP(same.webSocketDebuggerUrl);ctx.main=main;await main.connect();await main.send('Page.enable');
      await until(async()=>await text(main,'#settings')==='Settings');await new Promise(r=>setTimeout(r,180));assert.equal(await text(main,'#settings'),'Settings');
      await command('resume');await until(async()=>await text(main,'#settings')==='设置');
    }
  });
  await check('真实设置结构：兼容模式翻译普通标签和说明、保留代码/链接/项目名，并可在设置已打开时启动',async()=>{
    const target=await browserCommand('Target.createTarget',{url:origin+'/?settingsOpen=true&settingsScreen=General'});let cdp;
    try {
      const page=await until(async()=>(await(await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t=>t.id===target.targetId));cdp=new CDP(page.webSocketDebuggerUrl);await cdp.connect();await documentReady(cdp);
      const html='<div role="dialog" aria-label="Settings"><button aria-label="Close">Close</button><aside><h1>Settings</h1><button>General</button><button>App Settings</button><button>Appearance</button><h2>Project list</h2><button id="settings-project">Queued Messages</button><button id="settings-expand" class="text-xs mx-4 hover:underline">Show All</button><button id="settings-expand-sm" class="text-sm mx-4 hover:underline">Show All</button><button id="settings-expand-less" class="text-sm mx-4 hover:underline">Show Less</button><h2>Not in a project</h2><button>Chats</button></aside><main><h2>General</h2><div id="settings-description">Configure agent execution, queued message delivery, and permissions.</div><div><span id="settings-queued">Queued Messages</span><div>Configure when follow-up messages are sent.</div><span id="settings-policy">Permission Preset</span><p id="settings-inline">Type <code>/</code> and select <code>plan</code> to have the agent generate a plan.</p><div class="font-mono" style="white-space: pre"><div><span id="settings-code-name">Name</span></div></div><div data-gravitybox-user-content id="settings-private">Permission Preset</div><input value="Queued Messages"></div></main></div><div id="settings-outside">Permission Preset</div>';
      await cdp.evaluate('document.body.innerHTML='+JSON.stringify(html));
      const entries={Name:'名称','Show All':'显示全部','Show less':'收起',Settings:'设置',General:'通用','App Settings':'应用设置',Appearance:'外观','Queued Messages':'排队消息','Permission Preset':'权限预设','Configure when follow-up messages are sent.':'配置何时发送后续追问消息。','Configure agent execution, queued message delivery, and permissions.':'配置智能体执行、排队消息发送及权限。','Type {0} and select {1} to have the agent generate a plan.':'输入 {0} 并选择 {1}，让智能体生成规划。'};
      const engine=await readFile(join(root,'dist/engine.js'),'utf8');await cdp.evaluate('globalThis.__GRAVITYBOX_BOOT__='+JSON.stringify({origin,path:'/',dictionary:{schema:1,version:'real-settings-regression',entries},conservative:true})+';'+engine);
      await until(async()=>await text(cdp,'#settings-queued')==='排队消息');assert.equal(await text(cdp,'#settings-policy'),'权限预设');assert.equal(await text(cdp,'#settings-description'),'配置智能体执行、排队消息发送及权限。');
      assert.equal(await text(cdp,'#settings-inline'),'输入 / 并选择 plan，让智能体生成规划。');assert.equal(await cdp.evaluate('document.querySelector("input").value'),'Queued Messages');assert.equal(await text(cdp,'#settings-project'),'Queued Messages');assert.equal(await text(cdp,'#settings-expand'),'显示全部');assert.equal(await text(cdp,'#settings-expand-sm'),'显示全部');assert.equal(await text(cdp,'#settings-expand-less'),'收起');assert.equal(await text(cdp,'#settings-code-name'),'Name');assert.equal(await text(cdp,'#settings-private'),'Permission Preset');assert.equal(await text(cdp,'#settings-outside'),'Permission Preset');assert.equal(await text(cdp,'code'),' /'.trim());
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()');assert.equal(await text(cdp,'#settings-queued'),'Queued Messages');assert.equal(await text(cdp,'#settings-inline'),'Type / and select plan to have the agent generate a plan.');
    }finally{cdp?.close();if(target?.targetId)await browserCommand('Target.closeTarget',{targetId:target.targetId}).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });}
  });
  await check('2.31-2.32 适配：新交互卡片选择性保护、新版实体路由、长文案采集与新动态模板', async () => {
    let target,cdp;
    try {
      ({target,cdp}=await openIsolatedPage('/'));
      const longCopy='Run a swarm: several agents working in parallel on one task, each in its own conversation, collaborating through a shared message board. Use when work splits cleanly.';
      const html=`<main><div data-testid="coordinator-worker-card" role="button"><span id="v232-worker-name" class="text-sm truncate">Settings</span><div id="v232-worker-latest" data-testid="coordinator-card-latest-line">Settings</div><button id="v232-worker-stop" title="Stop Subagent">Stop Subagent</button></div><button id="v232-side-popout" data-testid="side-question-popout" aria-label="Open in full conversation"></button><div id="v232-side-user" data-testid="side-question-followup-user">Settings</div><div id="v232-side-thinking" data-testid="side-question-followup-thinking">Thinking...</div><div id="v232-voice-summary" data-testid="voice-transcript-summary">Settings</div><nav aria-label="Sidebar"><a id="v232-link-skill" href="/customizations/marketplaces/official/skills/my-skill">Settings</a><a id="v232-link-bundle" href="/customizations/marketplaces/official/bundles/my-bundle">Settings</a><a id="v232-link-sidecar" href="/customizations/sidecars/my-sidecar">Settings</a><a id="v232-link-trigger" href="/sidecars/triggers/my-trigger">Settings</a><a id="v232-link-nav" href="/customizations">Customizations</a></nav><div role="menu"><div data-testid="model-selector-panel"><span id="v232-model-weekly">Gemini Flash Next Weekly Limit</span><span id="v232-model-daily">Gemini Flash Next Daily Limit</span></div></div><div role="tooltip" id="v232-cancel-q">Cancel Questionnaire and Stop the Agent (Esc)</div><button id="v232-long-btn">${longCopy}</button></main>`;
      await cdp.evaluate('document.body.innerHTML='+JSON.stringify(html));
      const entries={Settings:'设置','Stop Subagent':'停止子智能体','Open in full conversation':'在完整对话中打开','Thinking...':'思考中...',Customizations:'自定义项'};
      const engine=await readFile(join(root,'dist/engine.js'),'utf8');
      await cdp.evaluate('globalThis.__GRAVITYBOX_BOOT__='+JSON.stringify({origin,path:'/',dictionary:{schema:1,version:'v232-regression',entries}})+';'+engine);
      await until(async()=>await text(cdp,'#v232-worker-stop')==='停止子智能体');
      assert.equal(await cdp.evaluate('document.querySelector("#v232-worker-stop").getAttribute("title")'),'停止子智能体');
      assert.equal(await text(cdp,'#v232-worker-name'),'Settings');
      assert.equal(await text(cdp,'#v232-worker-latest'),'Settings');
      assert.equal(await cdp.evaluate('document.querySelector("#v232-side-popout").getAttribute("aria-label")'),'在完整对话中打开');
      assert.equal(await text(cdp,'#v232-side-user'),'Settings');
      assert.equal(await text(cdp,'#v232-side-thinking'),'思考中...');
      assert.equal(await text(cdp,'#v232-voice-summary'),'Settings');
      for(const id of ['#v232-link-skill','#v232-link-bundle','#v232-link-sidecar','#v232-link-trigger'])assert.equal(await text(cdp,id),'Settings');
      assert.equal(await text(cdp,'#v232-link-nav'),'自定义项');
      assert.equal(await text(cdp,'#v232-model-weekly'),'Gemini Flash Next 每周限额');
      assert.equal(await text(cdp,'#v232-model-daily'),'Gemini Flash Next 每日限额');
      assert.equal(await text(cdp,'#v232-cancel-q'),'取消问卷并停止智能体 (Esc)');
      await cdp.evaluate('document.querySelector("#v232-long-btn")?.scrollIntoView({block:"center"})');
      const collected=await until(async()=>{
        const list=await collectUntranslatedFull(cdp);
        if(list.some(item=>item.key===longCopy))return list;
      },8000,'v232 longCopy collectUntranslated');
      assert.equal(collected.some(item=>item.key===longCopy),true,'超过 120 字符的安全界面文案应被 collectUntranslated 采集');
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()');
    }finally{cdp?.close();if(target?.targetId)await browserCommand('Target.closeTarget',{targetId:target.targetId}).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });}
  });
  await check('引导条款弹窗多文本节点、弯引号与升级套餐说明均可正确汉化并无损恢复', async () => {
    let target, cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/'));
      await cdp.evaluate(`(() => {
        document.body.innerHTML = '<div role="dialog" aria-modal="true"><h2 id="terms-h2">One last thing before getting started\\u2026</h2><p id="terms-sub">A few things to know, and a couple settings to review.</p><ul><li><span id="terms-opt-title">Optimized for you</span><span id="terms-opt-body"></span></li><li><span id="terms-safe-title">Built to help, not hurt</span><span id="terms-safe-body">Automated safeguards help to protect your conversations from insecure or unsafe content. That being said, users should be aware of potential agentic risks, including data exfiltration.</span></li><li><span id="terms-ctrl-title">You are in control</span><span id="terms-ctrl-body"></span></li></ul><label><input type="checkbox"><span id="terms-improve"><span>Help us improve Antigravity.</span> Allow Google to collect and use your Interactions data, subject to the <a href="https://antigravity.google/terms">Google Antigravity Terms of Service</a> and <a href="https://policies.google.com/privacy">Google Privacy Policy</a>. You can control this from your settings at any point.</span></label><label><input type="checkbox"><span id="terms-stay"></span></label><button id="terms-btn">Continue</button></div><div role="dialog" aria-label="Settings"><aside><h1>Settings</h1><button>General</button><button>Models</button><button>Appearance</button></aside><main><h2>Models</h2><div id="plan-upgrade-desc">You can upgrade to a higher Google AI Ultra plan to receive the highest rate limits.</div></main></div>';
        const opt = document.querySelector('#terms-opt-body');
        opt.append(
          document.createTextNode('Customize your experience across the agent, plugins, and product from the settings and marketplace. We won\\u2019t show you ads or let advertisers influence what '),
          document.createTextNode('Antigravity'),
          document.createTextNode(' says.')
        );
        const ctrl = document.querySelector('#terms-ctrl-body');
        ctrl.append(
          document.createTextNode('Antigravity'),
          document.createTextNode('\\u2019s agents are powerful and will help you get a lot done better and faster than before, but still make sure to verify the actions taken by the agent.')
        );
        const stay = document.querySelector('#terms-stay');
        const stayTitle = document.createElement('span');
        stayTitle.textContent = 'Stay up to date.';
        stay.append(
          stayTitle,
          document.createTextNode(' '),
          document.createTextNode('Sign up for newsletters, tips and tricks, and other notifications about '),
          document.createTextNode('Antigravity'),
          document.createTextNode('.')
        );
      })()`);
      const entries = JSON.parse(await readFile(join(root, 'dict/base.json'), 'utf8'));
      const engine = await readFile(join(root, 'dist/engine.js'), 'utf8');
      await cdp.evaluate('globalThis.__GRAVITYBOX_BOOT__=' + JSON.stringify({ origin, path: '/', dictionary: { schema: 1, version: 'terms-modal-regression', entries } }) + ';' + engine);
      await until(async () => await text(cdp, '#terms-stay') === '获取最新动态。 订阅 Antigravity 的产品动态、实用技巧及其他通知。');
      assert.equal(await text(cdp, '#terms-h2'), '开始前，还有最后几项确认…');
      assert.equal(await text(cdp, '#terms-sub'), '请先了解以下要点，并核对相关设置。');
      assert.equal(await text(cdp, '#terms-opt-title'), '为您优化体验');
      assert.equal(await text(cdp, '#terms-opt-body'), '您可在设置和市场中自定义智能体、插件及产品的整体体验。我们绝不向您展示广告，也不会让广告商左右 Antigravity 的回复。');
      assert.equal(await text(cdp, '#terms-safe-title'), '助力开发，安全护航');
      assert.equal(await text(cdp, '#terms-safe-body'), '自动安全防护机制有助于保护您的对话免受不安全或危险内容的影响。尽管如此，仍请留意智能体可能带来的潜在风险（包括数据外泄）。');
      assert.equal(await text(cdp, '#terms-ctrl-title'), '操作由您掌控');
      assert.equal(await text(cdp, '#terms-ctrl-body'), 'Antigravity 的智能体功能强大，能助您更高效、更出色地完成更多工作，但仍请务必核实其执行的每项操作。');
      assert.equal(await text(cdp, '#terms-improve'), '帮助我们改进 Antigravity。 允许 Google 收集并使用您的交互数据，并遵循 Google Antigravity 服务条款与 Google 隐私政策。您可随时在设置中更改此项。');
      assert.equal(await text(cdp, '#terms-btn'), '继续');
      assert.equal(await text(cdp, '#plan-upgrade-desc'), '您可以升级到更高阶的 Google AI Ultra 套餐以获得最高速率限额。');
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()');
      assert.equal(await text(cdp, '#terms-stay'), 'Stay up to date. Sign up for newsletters, tips and tricks, and other notifications about Antigravity.');
      assert.equal(await text(cdp, '#terms-opt-body'), 'Customize your experience across the agent, plugins, and product from the settings and marketplace. We won\u2019t show you ads or let advertisers influence what Antigravity says.');
    } finally { cdp?.close(); if (target?.targetId) await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; }); }
  });
  await check('1.1.2 补全：项目已存在多片段弹窗、创建项目重复提示行与含 SVG 图标的归档通知均可整句汉化并无损恢复', async () => {
    let target, cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/'));
      await cdp.evaluate(`(() => {
        document.body.innerHTML = [
          '<div role="dialog" aria-modal="true">',
          '  <h2>Project already exists</h2>',
          '  <div id="dup-single" class="text-foreground"></div>',
          '  <div id="dup-multi" class="text-foreground"></div>',
          '  <button>Back</button><button>Create New</button><button>Use Existing</button>',
          '</div>',
          '<div role="dialog" aria-modal="true">',
          '  <h2>Create a Project</h2>',
          '  <div id="create-dup" class="flex items-center gap-1 text-sm text-muted-foreground select-none"><svg width="13" height="13" aria-label="info"><circle cx="6" cy="6" r="5"></circle></svg><span id="create-dup-prefix">A</span><button id="create-dup-btn" type="button" onclick="window.__dupBtnClicks=(window.__dupBtnClicks||0)+1">project</button><span id="create-dup-suffix">with the same folder exists</span></div>',
          '  <div id="create-dup-similar" class="flex items-center gap-1 text-sm text-muted-foreground select-none"><svg width="13" height="13" aria-label="info"><circle cx="6" cy="6" r="5"></circle></svg><span>A similar</span><button type="button">project</button><span>exists</span></div>',
          '</div>',
          '<div data-sonner-toast="true" role="status">',
          '  <span id="toast-title">Conversation Archived</span>',
          '  <p id="toast-archived">View archived in the sidebar (<svg id="toast-filter-svg" width="14" height="14" aria-label="filter"><path d="M1 2h12"></path></svg> menu).</p>',
          '  <button>Undo</button>',
          '</div>',
          '<div data-testid="empty-state">',
          '  <span id="empty-search">Search conversations with <svg width="14" height="14" aria-label="search"><circle cx="6" cy="6" r="4"></circle></svg> in the top left.</span>',
          '  <span id="empty-archived">View archived in the sidebar <span class="whitespace-nowrap">(<svg width="14" height="14" aria-label="filter"><path d="M1 2h12"></path></svg> menu)</span>.</span>',
          '</div>'
        ].join('');
        const single = document.querySelector('#dup-single');
        const name1 = document.createElement('span');
        name1.textContent = 'gravitybox1.1.1';
        single.append(
          document.createTextNode('Project '),
          name1,
          document.createTextNode(' already exists for this '),
          document.createTextNode('folder'),
          document.createTextNode('. Would you like to continue using it or make a new one?')
        );
        const multi = document.querySelector('#dup-multi');
        const name2 = document.createElement('span');
        name2.textContent = 'gravitybox-multi';
        multi.append(
          document.createTextNode('Project '),
          name2,
          document.createTextNode(' already exists for this '),
          document.createTextNode('combination of folders'),
          document.createTextNode('. Would you like to continue using it or make a new one?')
        );
      })()`);
      const entries = JSON.parse(await readFile(join(root, 'dict/base.json'), 'utf8'));
      const engine = await readFile(join(root, 'dist/engine.js'), 'utf8');
      await cdp.evaluate('globalThis.__GRAVITYBOX_BOOT__=' + JSON.stringify({ origin, path: '/', dictionary: { schema: 1, version: 'v112-ui-fixes', entries } }) + ';' + engine);
      await until(async () => (await text(cdp, '#dup-single')) === '此文件夹已存在项目 gravitybox1.1.1。您想继续使用它，还是新建一个？');
      assert.equal(await text(cdp, '#dup-multi'), '此文件夹组合已存在项目 gravitybox-multi。您想继续使用它，还是新建一个？');
      await until(async () => (await text(cdp, '#create-dup-prefix')) === '已存在使用相同文件夹的' && (await text(cdp, '#create-dup-btn')) === '项目');
      assert.equal(await text(cdp, '#create-dup-suffix'), '');
      await until(async () => (await text(cdp, '#create-dup-similar')) === '已存在类似的项目');
      await cdp.evaluate('document.querySelector("#create-dup-btn").click()');
      assert.equal(await cdp.evaluate('window.__dupBtnClicks'), 1);
      await until(async () => (await text(cdp, '#toast-archived')) === '可在侧边栏（菜单）中查看已归档项。');
      assert.equal(await cdp.evaluate('document.querySelector("#toast-filter-svg")?.tagName.toLowerCase()'), 'svg');
      assert.equal(await cdp.evaluate('document.querySelector("#toast-filter-svg")?.getAttribute("aria-label")'), 'filter');
      assert.equal(await text(cdp, '#empty-search'), '使用左上角的搜索对话。');
      assert.equal(await text(cdp, '#empty-archived'), '可在侧边栏（菜单）中查看已归档项。');
      /* P1-03：未命中词典的复合提示组保持完整英文（不把中间 <button>project</button> 孤立译成“项目”），并按整句模板采集；已翻译组变为未知句式时连带还原 <button> */
      await cdp.evaluate(`document.querySelector('[role="dialog"] + [role="dialog"]').insertAdjacentHTML('beforeend', '<div id="create-dup-untranslated" class="flex items-center gap-1 text-sm"><svg width="13" height="13"><circle cx="6" cy="6" r="5"></circle></svg><span>A</span><button id="create-dup-untranslated-btn" type="button">project</button><span>is invalid</span></div>')`);
      await cdp.evaluate('document.querySelector("#create-dup-untranslated").scrollIntoView({block:"center"})');
      const compCollected = await until(async () => {
        const list = await collectUntranslatedFull(cdp);
        if (list.some(item => item.key === 'A {0} is invalid')) return list;
      }, 8000, 'compositePromptGroup whole-sentence collection');
      assert.equal(await text(cdp, '#create-dup-untranslated-btn'), 'project', '整句未命中时中间按钮不得被孤立翻译为“项目”');
      assert.equal(compCollected.some(item => item.key === 'is invalid'), false, '复合提示组不得拆碎采集局部 span');
      await cdp.evaluate('document.querySelector("#create-dup-suffix").firstChild.nodeValue = "has an invalid location"');
      await until(async () => (await text(cdp, '#create-dup-prefix')) === 'A' && (await text(cdp, '#create-dup-btn')) === 'project');
      assert.equal(await text(cdp, '#create-dup-suffix'), 'has an invalid location');
      assert.equal(await cdp.evaluate('!!document.querySelector("#create-dup").dataset.gravityboxLoc'), false);
      /* F-01 / F-05 回归：单侧 span+button 普通行不被 compositePromptGroup 吞掉；带前置 SVG 装饰图标的按钮正常汉化且不污染 collectUntranslated */
      await cdp.evaluate(`document.body.insertAdjacentHTML('beforeend', [
        '<div role="region">',
        '  <div id="single-side-row" class="flex items-center justify-between"><svg width="13" height="13"><circle cx="6" cy="6" r="5"></circle></svg><span id="single-side-lbl">Theme</span><button id="single-side-btn" type="button">Reset</button></div>',
        '  <button id="svg-btn-abbr" type="button"><svg width="13" height="13"><circle cx="6" cy="6" r="5"></circle></svg> Add MCP Server</button>',
        '  <button id="svg-btn-new" type="button"><svg width="13" height="13"><circle cx="6" cy="6" r="5"></circle></svg> BrandNewSvgAction</button>',
        '</div>'
      ].join(''))`);
      await until(async () => (await text(cdp, '#single-side-lbl')) === '主题' && (await text(cdp, '#single-side-btn')) === '重置');
      await until(async () => (await text(cdp, '#svg-btn-abbr')).includes('添加 MCP 服务器'));
      const svgCollected = await collectUntranslatedFull(cdp);
      assert.equal(svgCollected.some(item => item.key.includes('{0} Add MCP Server')), false, '已翻译的带 SVG 图标按钮（含英文缩写）不得被误采为半翻译混合组');
      assert.equal(svgCollected.some(item => item.key === 'BrandNewSvgAction'), true, '未翻译的带前置 SVG 图标按钮应按纯文本采集');
      assert.equal(svgCollected.some(item => item.key === '{0} BrandNewSvgAction'), false, '前置装饰 SVG 不得污染按钮候选 key');
      assert.equal(svgCollected.some(item => item.key === 'Theme {0}'), false, '单侧 span+button 普通行不得被采集为复合模板');
      /* 动态变更回受支持的复数模板后再次原子成组汉化，并测试双语切换与卸载还原 */
      await cdp.evaluate('document.querySelector("#create-dup-suffix").firstChild.nodeValue = "with the same folders exists"');
      await until(async () => (await text(cdp, '#create-dup-prefix')) === '已存在使用相同文件夹的' && (await text(cdp, '#create-dup-btn')) === '项目' && (await text(cdp, '#create-dup-suffix')) === '');
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("en")');
      assert.equal(await text(cdp, '#dup-single'), 'Project gravitybox1.1.1 already exists for this folder. Would you like to continue using it or make a new one?');
      assert.equal(await text(cdp, '#create-dup-prefix'), 'A');
      assert.equal(await text(cdp, '#create-dup-btn'), 'project');
      assert.equal(await text(cdp, '#create-dup-suffix'), 'with the same folders exists');
      assert.equal(await cdp.evaluate('!!document.querySelector("#create-dup").dataset.gravityboxLoc'), false);
      assert.equal(await text(cdp, '#toast-archived'), 'View archived in the sidebar ( menu).');
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("zh")');
      assert.equal(await text(cdp, '#toast-archived'), '可在侧边栏（菜单）中查看已归档项。');
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()');
      assert.equal(await text(cdp, '#dup-single'), 'Project gravitybox1.1.1 already exists for this folder. Would you like to continue using it or make a new one?');
      assert.equal(await text(cdp, '#create-dup-prefix'), 'A');
      assert.equal(await text(cdp, '#toast-archived'), 'View archived in the sidebar ( menu).');
    } finally { cdp?.close(); if (target?.targetId) await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; }); }
  });
  await check('2.33.0 新增动态模板规则（规划进度、Cookie/预览、扩展包、语音重试、对比度与异常路径提示）正确汉化与还原', async () => {
    let target, cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/'));
      const html = [
        '<div role="region">',
        '  <ol id="v233-plan" aria-label="Plan, 2 of 5 steps done"></ol>',
        '  <span id="v233-step" data-testid="new-sidecar-summary">Step 2 of 4</span>',
        '  <span id="v233-cookies">12 cookies</span>',
        '  <button id="v233-del-cookie" aria-label="Delete cookies for example.com"></button>',
        '  <button id="v233-add-bundle" aria-label="Add bundle StarterPack"></button>',
        '  <button id="v233-adding-plugins" aria-label="Adding plugins from official-hub"></button>',
        '  <span id="v233-retry-stt">Retrying transcription (attempt 2)\u2026</span>',
        '  <div id="v233-preview-err">The preview did not respond on port 3000.</div>',
        '  <p id="v233-looser">These plugins in StarterPack may have looser code review. Review their contents before adding the bundle.</p>',
        '  <div role="tooltip" id="v233-contrast">Low contrast ratio (2.4:1). Text may be hard to read.</div>',
        '  <button id="v233-filter" aria-label="Filter skills and rules: All"></button>',
        '  <div role="alert" id="v233-file-err">Can\u2019t create this path \u2014 \u201creadme.md\u201d is a file, not a folder.</div>',
        '  <span id="v233-ssh">You\'re signing in on devbox.example. Your sign-in stays on that machine.</span>',
        '  <button id="v233-grants" aria-label="Permissions, 3 grants"></button>',
        '  <div role="alert" id="v233-bad-folders">2 folders in this project could not be loaded because their locations are invalid.</div>',
        '  <button data-testid="tool-group-collapsible"><span id="v233-thinking-label">Thinking</span><span id="v233-elapsed-sec" data-testid="tool-group-elapsed">42s</span><span id="v233-elapsed-min" data-testid="tool-group-elapsed">1m 12s</span><span id="v233-elapsed-hr" data-testid="tool-group-elapsed">1h 2m 3s</span></button>',
        '  <div data-testid="running-row"><span id="v233-running-min">5m</span></div>',
        '  <span id="v233-ago-sec">42s ago</span>',
        '</div>'
      ].join('');
      await cdp.evaluate('document.body.innerHTML=' + JSON.stringify(html));
      const entries = JSON.parse(await readFile(join(root, 'dict/base.json'), 'utf8'));
      const engine = await readFile(join(root, 'dist/engine.js'), 'utf8');
      await cdp.evaluate('globalThis.__GRAVITYBOX_BOOT__=' + JSON.stringify({ origin, path: '/', dictionary: { schema: 1, version: 'v233-templates', entries } }) + ';' + engine);
      await until(async () => (await text(cdp, '#v233-step')) === '第 2 / 4 步');
      assert.equal(await cdp.evaluate('document.querySelector("#v233-plan").getAttribute("aria-label")'), '规划进度：已完成 2 / 5 步');
      assert.equal(await text(cdp, '#v233-cookies'), '12 个 Cookie');
      assert.equal(await cdp.evaluate('document.querySelector("#v233-del-cookie").getAttribute("aria-label")'), '删除 example.com 的 Cookie');
      assert.equal(await cdp.evaluate('document.querySelector("#v233-add-bundle").getAttribute("aria-label")'), '添加扩展包 StarterPack');
      assert.equal(await cdp.evaluate('document.querySelector("#v233-adding-plugins").getAttribute("aria-label")'), '正在从 official-hub 添加插件');
      assert.equal(await text(cdp, '#v233-retry-stt'), '正在重试语音转写（第 2 次尝试）…');
      assert.equal(await text(cdp, '#v233-preview-err'), '端口 3000 上的预览未响应。');
      assert.equal(await text(cdp, '#v233-looser'), 'StarterPack 中的这些插件可能代码审查较宽松。添加扩展包前请先检查其内容。');
      assert.equal(await text(cdp, '#v233-contrast'), '对比度较低（2.4:1），文字可能不易辨认。');
      assert.equal(await cdp.evaluate('document.querySelector("#v233-filter").getAttribute("aria-label")'), '筛选技能与规则：全部');
      assert.equal(await text(cdp, '#v233-file-err'), '无法创建此路径 — “readme.md”是文件，而非文件夹。');
      assert.equal(await text(cdp, '#v233-ssh'), '您正在 devbox.example 上登录。您的登录状态仅保留在该设备上。');
      assert.equal(await cdp.evaluate('document.querySelector("#v233-grants").getAttribute("aria-label")'), '权限，3 项授权');
      assert.equal(await text(cdp, '#v233-bad-folders'), '此项目中有 2 个文件夹因其位置无效而无法加载。');
      assert.equal(await text(cdp, '#v233-thinking-label'), '正在思考...');
      assert.equal(await text(cdp, '#v233-elapsed-sec'), '42秒');
      assert.equal(await text(cdp, '#v233-elapsed-min'), '1分12秒');
      assert.equal(await text(cdp, '#v233-elapsed-hr'), '1小时2分3秒');
      assert.equal(await text(cdp, '#v233-running-min'), '5分');
      assert.equal(await text(cdp, '#v233-ago-sec'), '42秒前');
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()');
      assert.equal(await text(cdp, '#v233-step'), 'Step 2 of 4');
      assert.equal(await text(cdp, '#v233-elapsed-sec'), '42s');
      assert.equal(await text(cdp, '#v233-elapsed-min'), '1m 12s');
      assert.equal(await cdp.evaluate('document.querySelector("#v233-plan").getAttribute("aria-label")'), 'Plan, 2 of 5 steps done');
    } finally { cdp?.close(); if (target?.targetId) await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; }); }
  });
  await check('设置首帧、同词典刷新、热更新和退出动画保持译文，不跨帧回写英文', async () => {
    let target,cdp;
    try {
      ({target,cdp}=await openIsolatedPage('/'));
      const rows=Array.from({length:320},(_,i)=>`<div data-testid="conversation-row-sidebar"><span class="truncate">Private conversation ${i}</span><span>1d</span></div>`).join('');
      const html='<div role="dialog" aria-label="Settings" id="flash-root"><button aria-label="Close">Close</button><aside><h1 id="flash-heading">Settings</h1><button id="flash-general">General</button><button id="flash-app">Application</button><button>Appearance</button><h2>Project list</h2><button id="flash-project">Application</button>'+rows+'</aside><main><h2>General</h2><span id="flash-label">Permission Preset</span><div id="flash-description">Configure agent execution, queued message delivery, and permissions.</div><p id="flash-inline">Type <code>/</code> and select <code>plan</code> to have the agent generate a plan.</p><div data-testid="shortcut-row-artifactStartComment"><span id="flash-shortcut-artifact">Comment on Selection</span></div><div data-testid="artifact-viewer"><span id="flash-real-artifact">Comment on Selection</span></div><input id="flash-input" value="Permission Preset"><div data-gravitybox-user-content id="flash-private">Permission Preset</div></main></div>';
      const entries={Settings:'设置',Close:'关闭',General:'通用',Application:'应用设置','App Settings':'应用设置',Appearance:'外观','Permission Preset':'权限预设','Comment on Selection':'对选中内容添加评论','Configure agent execution, queued message delivery, and permissions.':'配置智能体执行、排队消息发送及权限。','Type {0} and select {1} to have the agent generate a plan.':'输入 {0} 并选择 {1}，让智能体生成规划。'};
      await cdp.evaluate(`document.body.innerHTML='<nav aria-label="Sidebar"><a href="/history">History</a></nav><div id="flash-mount"></div>';globalThis.__FLASH_HTML__=${JSON.stringify(html)};globalThis.__FLASH_DICT__=${JSON.stringify({schema:1,version:'settings-frames-1',entries})}`);
      const engine=await readFile(join(root,'dist/engine.js'),'utf8');
      await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__={origin:${JSON.stringify(origin)},path:'/',dictionary:globalThis.__FLASH_DICT__,conservative:true};\n${engine}`);
      await cdp.evaluate(`globalThis.__flashFrames=async(count=6)=>{const frames=[];for(let i=0;i<count;i++){await new Promise(requestAnimationFrame);frames.push(document.querySelector('#flash-heading')?.textContent==='设置'&&document.querySelector('#flash-general')?.textContent==='通用'&&document.querySelector('#flash-app')?.textContent==='应用设置'&&document.querySelector('#flash-label')?.textContent==='权限预设'&&/^(输入|通过)/.test(document.querySelector('#flash-inline')?.textContent??''));}return frames;}`);
      const first=await cdp.evaluate(`(async()=>{document.querySelector('#flash-mount').innerHTML=globalThis.__FLASH_HTML__;setTimeout(()=>history.pushState({},'','/?settingsOpen=true&settingsScreen=General'),35);return await globalThis.__flashFrames();})()`);
      assert.ok(first.every(Boolean),'DOM-first settings mount exposed English at a paint: '+JSON.stringify(first));
      await until(async()=>await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().pending')===0);
      await cdp.evaluate(`globalThis.__flashEnglishWrites=[];globalThis.__flashObserver=new MutationObserver(records=>{for(const r of records)if(r.target.parentElement?.closest('#flash-inline'))for(const value of [r.oldValue,r.target.nodeValue])if(/Type |and select|to have the agent/.test(value??''))globalThis.__flashEnglishWrites.push(value);});globalThis.__flashObserver.observe(document.querySelector('#flash-inline'),{subtree:true,characterData:true,characterDataOldValue:true});`);
      const repeated=await cdp.evaluate(`(async()=>{for(let i=0;i<3;i++)globalThis.__GRAVITYBOX_ENGINE_V1__.update(globalThis.__FLASH_DICT__);return await globalThis.__flashFrames();})()`);
      assert.ok(repeated.every(Boolean),'Same dictionary refresh exposed English');
      assert.deepEqual(await cdp.evaluate('globalThis.__flashEnglishWrites'),[],'Same dictionary must not restore English text slots');
      const updated=await cdp.evaluate(`(async()=>{globalThis.__FLASH_DICT__={...globalThis.__FLASH_DICT__,version:'settings-frames-2',entries:{...globalThis.__FLASH_DICT__.entries,'Type {0} and select {1} to have the agent generate a plan.':'通过 {0} 与 {1} 生成规划。'}};globalThis.__GRAVITYBOX_ENGINE_V1__.update(globalThis.__FLASH_DICT__);return await globalThis.__flashFrames();})()`);
      assert.ok(updated.every(Boolean),'Dictionary hot reload exposed English');
      assert.deepEqual(await cdp.evaluate('globalThis.__flashEnglishWrites'),[],'Hot reload must commit new inline runs directly');
      assert.equal(await text(cdp,'#flash-inline'),'通过 / 与 plan 生成规划。');
      const closing=await cdp.evaluate(`(async()=>{history.pushState({},'','/');globalThis.__GRAVITYBOX_ENGINE_V1__.refresh();return await globalThis.__flashFrames();})()`);
      assert.ok(closing.every(Boolean),'URL-first exit animation restored English before dialog removal');
      assert.equal(await cdp.evaluate('document.querySelector("#flash-input").value'),'Permission Preset');
      assert.equal(await text(cdp,'#flash-private'),'Permission Preset');
      assert.equal(await text(cdp,'.truncate'),'Private conversation 0');
      assert.equal(await text(cdp,'#flash-project'),'Application','A project name matching the new navigation alias remains protected');
      assert.equal(await text(cdp,'#flash-shortcut-artifact'),'对选中内容添加评论','Shortcut row with artifactStartComment commandId must not be blocked by artifact selector');
      assert.equal(await text(cdp,'#flash-real-artifact'),'Comment on Selection','Real artifact viewer container must remain protected');
      assert.equal(await text(cdp,'code'),'/');
      await cdp.evaluate('globalThis.__flashObserver.disconnect();document.querySelector("#flash-mount").replaceChildren();globalThis.__GRAVITYBOX_ENGINE_V1__.refresh()');
      const reopened=await cdp.evaluate(`(async()=>{history.pushState({},'','/?settingsOpen=true&settingsScreen=General');document.querySelector('#flash-mount').innerHTML=globalThis.__FLASH_HTML__;return await globalThis.__flashFrames();})()`);
      assert.ok(reopened.every(Boolean),'Reopened settings reused a detached scope or exposed English');
      await cdp.evaluate("history.pushState({},'', '/?settingsOpen=true&settingsScreen=Unknown');globalThis.__GRAVITYBOX_ENGINE_V1__.refresh()");
      await until(async()=>await text(cdp,'#flash-label')==='Permission Preset');
      const returned=await cdp.evaluate(`(async()=>{history.pushState({},'','/?settingsOpen=true&settingsScreen=General');globalThis.__GRAVITYBOX_ENGINE_V1__.refresh();return await globalThis.__flashFrames();})()`);
      assert.ok(returned.every(Boolean),'Unsupported screen must invalidate the scope and revalidate on return');
      await cdp.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.dispose()');
      assert.equal(await text(cdp,'#flash-inline'),'Type / and select plan to have the agent generate a plan.');
    } finally { cdp?.close();if(target?.targetId)await browserCommand('Target.closeTarget',{targetId:target.targetId}).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; }); }
  });
  await check('设置面板 Orchestrator/Executor Model 行不被 data-testid*="model" 误拦截，下拉选择器仍受保护', async () => {
    let target, cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/?settingsOpen=true&settingsScreen=Models'));
      const html = `
        <nav aria-label="Sidebar"><a href="/history">History</a></nav>
        <div role="dialog" aria-label="Settings">
          <aside>
            <h1>Settings</h1>
            <button>General</button>
            <button>Application</button>
            <button>Models</button>
          </aside>
          <main>
            <h2>Models</h2>
            <h3 id="orch-sec">Orchestrator Settings</h3>
            <div data-testid="orchestrator-model-row">
              <span id="orch-label">Orchestrator Model</span>
              <span id="orch-desc">Plans the work, makes design decisions, and reviews the result. Pick a top-tier model. You can also pick one per conversation from the Orchestrator row in the model menu.</span>
              <button id="orch-trigger" data-testid="model-selector-trigger">Settings</button>
            </div>
            <div data-testid="executor-model-row">
              <span id="exec-label">Executor Model</span>
              <span id="exec-desc">Carries out the plan: searches, edits, builds, and tests. Pick a faster, cheaper model.</span>
              <button id="exec-trigger" aria-haspopup="menu">Settings</button>
            </div>
          </main>
        </div>
        <div data-testid="orchestrator-model-row"><span id="outside-model-row-text">Orchestrator Model</span></div>
        <div role="menu">
          <div role="menuitem"><span>Gemini 4 Carbon</span> <span id="effort-row-suffix">Medium</span></div>
          <div role="menuitem"><span id="effort-low">Low</span></div>
          <div role="menuitem"><span id="effort-medium">Medium</span></div>
          <div role="menuitem"><span id="effort-high">High</span></div>
          <div role="menuitem"><span id="effort-xhigh">Extra High</span></div>
        </div>
      `;
      const baseDict = JSON.parse(await readFile(join(root, 'dict/base.json'), 'utf8'));
      await cdp.evaluate(`document.body.innerHTML=${JSON.stringify(html)}`);
      const engine = await readFile(join(root, 'dist/engine.js'), 'utf8');
      await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({ origin, path: '/', dictionary: { schema: 1, version: 'orch-model-row-1', entries: baseDict }, conservative: true })};\n${engine}`);
      await until(async () => await text(cdp, '#orch-label') === 'Orchestrator 模型');
      assert.equal(await text(cdp, '#orch-sec'), 'Orchestrator 设置');
      assert.equal(await text(cdp, '#orch-desc'), baseDict['Plans the work, makes design decisions, and reviews the result. Pick a top-tier model. You can also pick one per conversation from the Orchestrator row in the model menu.']);
      assert.equal(await text(cdp, '#exec-label'), 'Executor 模型');
      assert.equal(await text(cdp, '#exec-desc'), '负责执行计划：搜索、编辑、构建与测试。建议选择速度更快、成本更低的模型。');
      assert.equal(await text(cdp, '#orch-trigger'), 'Settings');
      assert.equal(await text(cdp, '#exec-trigger'), 'Settings');
      assert.equal(await text(cdp, '#outside-model-row-text'), 'Orchestrator Model');
      assert.equal(await text(cdp, '#effort-row-suffix'), 'Medium');
      assert.equal(await text(cdp, '#effort-low'), 'Low');
      assert.equal(await text(cdp, '#effort-medium'), 'Medium');
      assert.equal(await text(cdp, '#effort-high'), 'High');
      assert.equal(await text(cdp, '#effort-xhigh'), 'Extra High');
    } finally {
      cdp?.close();
      if (target?.targetId) await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });
    }
  });
  await check('Antigravity 2.42.0 无 h1 设置弹窗：Portal 首帧零闪烁、切屏抢占、Models & Usage 限额/编排器汉化与保护', async () => {
    let target, cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/'));
      const hiddenTabs = Array.from({ length: 12 }, (_, i) => {
        const items = Array.from({ length: 45 }, (__, j) => `<div><span>Settings</span><span>Permission Preset ${i}-${j}</span></div>`).join('');
        return `<div style="display: none" data-hidden-tab="${i}"><h2>Appearance</h2>${items}</div>`;
      }).join('');
      const portalHtml = `
        <div data-base-ui-portal="">
          <div class="settings-modal-backdrop">
            <div role="dialog" aria-label="Settings" class="settings-modal-container">
              <button aria-label="Close" id="v242-close">Close</button>
              <div data-testid="settings-sidebar">
                <input data-settings-search="true" id="v242-search" placeholder="Search settings" />
                <h2>Preferences</h2>
                <button data-testid="settings-nav-item-General" id="v242-nav-general"><span>General</span></button>
                <button data-testid="settings-nav-item-Appearance" id="v242-nav-appearance"><span>Appearance</span></button>
                <button data-testid="settings-nav-item-Models" id="v242-nav-models"><span>Models &amp; Usage</span></button>
                <button data-testid="settings-nav-item-Credentials" id="v242-nav-env"><span>Environments</span></button>
                <h2>Projects</h2>
                <button data-testid="settings-nav-item-General" id="v242-project-name"><span>General</span></button>
                <button data-testid="settings-nav-item-Provide Feedback" id="v242-feedback"><span>Give Feedback</span></button>
              </div>
              <div data-testid="settings-main-scroller">
                <div class="grow w-full">
                  <div id="v242-tab-general" style="display: block">
                    <h2 id="v242-general-h2">General</h2>
                    <span id="v242-general-desc">Configure your interface layout, chat input, application behavior, and workspace defaults.</span>
                  </div>
                  ${hiddenTabs}
                  <div id="v242-tab-models" style="display: none">
                    <h2 id="v242-models-h2">Models &amp; Usage</h2>
                    <div id="models-orchestrator-model">
                      <div data-testid="orchestrator-model">
                        <span id="v242-orch-title">Orchestrator Model</span>
                        <span id="v242-orch-desc">Plans the work, makes design decisions, and reviews the result. Pick a top-tier model. You can also pick one per conversation from the Orchestrator row in the model menu.</span>
                        <button type="button" class="agy-select-trigger" id="v242-orch-btn"><span>Gemini 4 Neon High</span></button>
                      </div>
                    </div>
                    <div id="models-executor-model">
                      <div data-testid="orchestrator-executor-model">
                        <span id="v242-exec-title">Executor Model</span>
                        <span id="v242-exec-desc">Carries out the plan: searches, edits, builds, and tests. Pick a faster, cheaper model.</span>
                        <button type="button" class="agy-select-trigger" id="v242-exec-btn"><span>Settings</span></button>
                      </div>
                    </div>
                    <div id="models-quota" data-testid="models-quota-section">
                      <span id="v242-gemini-group">Gemini Models</span>
                      <span id="v242-weekly-title">Weekly Limit Remaining</span>
                      <span id="v242-weekly-desc">You have used some of your weekly limit, it will fully refresh in 1 day, 21 hours.</span>
                      <span id="v242-fiveh-title">Five Hour Limit Remaining</span>
                      <span id="v242-fiveh-desc">You have used some of your 5-hour limit, it will fully refresh in 3 hours, 51 minutes.</span>
                      <span id="v242-claude-group">Claude and GPT models</span>
                      <span id="v242-claude-weekly-hit">You have hit your weekly limit, it refreshes in 2 days, 13 hours. If on a supported paid plan, you can use AI credits in the interim or upgrade to a higher tier.</span>
                      <span id="v242-claude-fiveh-na">You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully refresh in 2 days, 13 hours.</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      `;
      const baseDict = JSON.parse(await readFile(join(root, 'dict/base.json'), 'utf8'));
      const overlayDict = {
        ...baseDict,
        General: '常规',
        'Models & Usage': '模型与用量',
        Environments: '运行环境',
        'Give Feedback': '提供反馈',
        'Orchestrator Model': '编排器模型',
        'Executor Model': '执行器模型',
      };
      await cdp.evaluate(`document.body.innerHTML='<nav aria-label="边栏"><a href="/history">History</a></nav><div id="v242-mount"></div>';globalThis.__V242_HTML__=${JSON.stringify(portalHtml)};`);
      const engine = await readFile(join(root, 'dist/engine.js'), 'utf8');
      await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({ origin, path: '/', dictionary: { schema: 1, version: 'v242-settings-1', entries: overlayDict }, conservative: false })};\n${engine}`);
      await until(async () => await cdp.evaluate('Boolean(globalThis.__GRAVITYBOX_ENGINE_V1__?.state?.().active)'));
      const openFrames = await cdp.evaluate(`(async()=>{
        document.querySelector('#v242-mount').innerHTML = globalThis.__V242_HTML__;
        const frames = [];
        for (let i = 0; i < 6; i++) {
          await new Promise(requestAnimationFrame);
          frames.push(
            document.querySelector('#v242-search')?.getAttribute('placeholder') === '搜索设置' &&
            document.querySelector('#v242-nav-general')?.textContent === '常规' &&
            document.querySelector('#v242-general-h2')?.textContent === '常规' &&
            document.querySelector('#v242-general-desc')?.textContent === '配置界面布局、对话输入、应用行为与工作区默认设置。'
          );
        }
        return frames;
      })()`);
      assert.ok(openFrames.every(Boolean), '2.42.0 no-h1 settings portal exposed English on open: ' + JSON.stringify(openFrames));
      assert.equal(await text(cdp, '#v242-project-name'), 'General', 'Project name in 2.42.0 settings sidebar must stay protected');
      assert.equal(await text(cdp, '#v242-feedback'), '提供反馈', 'Built-in Give Feedback button below Projects must stay translatable');
      const switchFrames = await cdp.evaluate(`(async()=>{
        history.pushState({}, '', '/?settingsOpen=true&settingsScreen=Models');
        document.querySelector('#v242-tab-general').style.display = 'none';
        document.querySelector('#v242-tab-models').style.display = 'block';
        const frames = [];
        for (let i = 0; i < 4; i++) {
          await new Promise(requestAnimationFrame);
          frames.push(
            document.querySelector('#v242-orch-title')?.textContent === '编排器模型' &&
            document.querySelector('#v242-exec-title')?.textContent === '执行器模型' &&
            document.querySelector('#v242-gemini-group')?.textContent === 'Gemini 系列模型' &&
            document.querySelector('#v242-weekly-title')?.textContent === '每周剩余限额' &&
            document.querySelector('#v242-fiveh-title')?.textContent === '5小时剩余限额' &&
            document.querySelector('#v242-claude-group')?.textContent === 'Claude 与 GPT 系列模型'
          );
        }
        return frames;
      })()`);
      assert.ok(switchFrames.every(Boolean), 'Switching to Models tab exposed English or blocked quota/orchestrator sections: ' + JSON.stringify(switchFrames));
      assert.equal(await text(cdp, '#v242-weekly-desc'), '您已使用了部分每周限额，将在 1天 21小时 后完全刷新。');
      assert.equal(await text(cdp, '#v242-fiveh-desc'), '您已使用了部分5小时限额，将在 3小时 51分钟 后完全刷新。');
      assert.equal(
        await text(cdp, '#v242-claude-weekly-hit'),
        '您已达到每周限额，将在 2天 13小时 后刷新。如果您使用的是支持的付费套餐，在此期间可以使用 AI 额度，或升级至更高层级。',
      );
      assert.equal(
        await text(cdp, '#v242-claude-fiveh-na'),
        '您已达到每周限额，5小时限额当前不适用。您的每周限额将在 2天 13小时 后完全刷新。',
      );
      assert.equal(await text(cdp, '#v242-orch-btn'), 'Gemini 4 Neon High');
      assert.equal(await text(cdp, '#v242-exec-btn'), 'Settings', 'agy-select-trigger inside orchestrator-executor-model must remain protected');
      // Credentials (Environments) URL screen must remain recognized as system settings.
      await cdp.evaluate(`history.pushState({}, '', '/?settingsOpen=true&settingsScreen=Credentials'); globalThis.__GRAVITYBOX_ENGINE_V1__.refresh();`);
      await until(async () => await text(cdp, '#v242-orch-title') === '编排器模型');
      assert.equal(await text(cdp, '#v242-weekly-title'), '每周剩余限额');
    } finally {
      cdp?.close();
      if (target?.targetId) await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });
    }
  });
  await check('Antigravity 2.43.0 独立 Usage / Devices 设置页配额异步渲染、动态模板与新增用户内容保护', async () => {
    let target, cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/?settingsOpen=true&settingsScreen=Usage'));
      const html = `
        <nav aria-label="边栏"><a href="/history">History</a></nav>
        <div role="dialog" aria-label="Settings">
          <div data-testid="settings-sidebar">
            <button data-testid="settings-nav-item-Models" id="v243-nav-models"><span>Models</span></button>
            <button data-testid="settings-nav-item-Usage" id="v243-nav-usage"><span>Usage</span></button>
            <button data-testid="settings-nav-item-Devices" id="v243-nav-devices"><span>Devices</span></button>
          </div>
          <div data-testid="settings-main-scroller">
            <h2 id="v243-usage-h2">Usage</h2>
            <p id="v243-usage-desc">Manage your plan, model quota, and credits.</p>
            <div id="v243-async-quota-mount"></div>
          </div>
        </div>
        <div data-testid="inline-artifact-comment-quote" id="v243-comment-quote">Settings</div>
        <div data-testid="inline-artifact-comment-body" id="v243-comment-body">Weekly Limit Remaining</div>
        <button data-testid="running-subagent-title" id="v243-subagent-title">Settings</button>
        <div data-testid="mcp-app-context-group-pill" id="v243-mcp-pill"><span>Settings</span></div>
        <div data-testid="mcp-app-context-group-item">
          <div id="v243-mcp-item-title">Settings</div>
          <button id="v243-mcp-item-remove" type="button">Remove</button>
        </div>
      `;
      const asyncQuotaHtml = `
        <div class="space-y-2">
          <h3><div class="flex items-center gap-1.5"><span id="v243-gemini-group">Gemini Models</span></div></h3>
          <div>
            <div><span id="v243-weekly-title">Weekly Limit Remaining</span></div>
            <span id="v243-weekly-desc">You have used some of your weekly limit, it will fully refresh in 3 days, 22 hours.</span>
          </div>
          <div>
            <div><span id="v243-fiveh-title">Five Hour Limit Remaining</span></div>
            <span id="v243-fiveh-hit">You have hit your 5-hour limit, it will refresh in 1 hour, 20 minutes. If on a supported paid plan, you can use AI credits in the interim.</span>
          </div>
        </div>
        <div class="space-y-2">
          <h3><div class="flex items-center gap-1.5"><span id="v243-claude-group">Claude and GPT models</span></div></h3>
          <div>
            <div><span id="v243-daily-title">Daily Limit Remaining</span></div>
            <span id="v243-fiveh-so-na">You have hit your 5-hour limit, so the weekly limit does not currently apply. Your 5-hour limit will refresh in 2 hours, 15 minutes.</span>
            <span id="v243-admin-overage">You have hit your weekly limit, it refreshes in 3 days, 4 hours. Contact your administrator for pay-as-you-go overages.</span>
          </div>
        </div>
        <div class="space-y-2">
          <h3><span id="v243-tp-group">Third-Party Models</span></h3>
          <span id="v243-mp-sync">Community Hub has not synced yet. Its plugins show up here once it has.</span>
          <span id="v243-media-load">Click to load video from cdn.example.com</span>
        </div>
      `;
      const baseDict = JSON.parse(await readFile(join(root, 'dict/base.json'), 'utf8'));
      await cdp.evaluate(`document.body.innerHTML=${JSON.stringify(html)};globalThis.__V243_QUOTA__=${JSON.stringify(asyncQuotaHtml)};`);
      const engine = await readFile(join(root, 'dist/engine.js'), 'utf8');
      // 模拟 conservative=true（未验证/保守模式）下同样能正确识别 Usage 与 Devices 设置页并翻译异步挂载的配额卡片
      await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({ origin, path: '/', dictionary: { schema: 1, version: 'v243-settings-1', entries: baseDict }, conservative: true })};\n${engine}`);
      await until(async () => await text(cdp, '#v243-usage-desc') === '管理您的套餐、模型配额与 AI 额度。');
      await cdp.evaluate(`document.querySelector('#v243-async-quota-mount').innerHTML = globalThis.__V243_QUOTA__;`);
      await until(async () => await text(cdp, '#v243-weekly-desc') === '您已使用了部分每周限额，将在 3天 22小时 后完全刷新。');
      assert.equal(await text(cdp, '#v243-gemini-group'), 'Gemini 系列模型');
      assert.equal(await text(cdp, '#v243-weekly-title'), '每周剩余限额');
      assert.equal(await text(cdp, '#v243-fiveh-title'), '5小时剩余限额');
      assert.equal(await text(cdp, '#v243-fiveh-hit'), '您已达到5小时限额，将在 1小时 20分钟 后刷新。如果您使用的是支持的付费套餐，在此期间可以使用 AI 额度。');
      assert.equal(await text(cdp, '#v243-claude-group'), 'Claude 与 GPT 系列模型');
      assert.equal(await text(cdp, '#v243-daily-title'), '每日剩余限额');
      assert.equal(await text(cdp, '#v243-fiveh-so-na'), '您已达到5小时限额，每周限额当前不适用。您的5小时限额将在 2小时 15分钟 后刷新。');
      assert.equal(await text(cdp, '#v243-admin-overage'), '您已达到每周限额，将在 3天 4小时 后刷新。如需使用按量付费超额用量，请联系您的管理员。');
      assert.equal(await text(cdp, '#v243-tp-group'), '第三方模型');
      assert.equal(await text(cdp, '#v243-mp-sync'), 'Community Hub 尚未同步。同步后，其中的插件会显示在此处。');
      assert.equal(await text(cdp, '#v243-media-load'), '点击从 cdn.example.com 加载视频');
      assert.equal(await text(cdp, '#v243-nav-devices'), '设备');
      // 2.43.0 新增用户内容容器必须保护，仅操作按钮可译
      assert.equal(await text(cdp, '#v243-comment-quote'), 'Settings');
      assert.equal(await text(cdp, '#v243-comment-body'), 'Weekly Limit Remaining');
      assert.equal(await text(cdp, '#v243-subagent-title'), 'Settings');
      assert.equal(await text(cdp, '#v243-mcp-pill'), 'Settings');
      assert.equal(await text(cdp, '#v243-mcp-item-title'), 'Settings');
      assert.equal(await text(cdp, '#v243-mcp-item-remove'), '移除');
      // Devices URL screen 同样须保持系统设置识别
      await cdp.evaluate(`history.pushState({}, '', '/?settingsOpen=true&settingsScreen=Devices'); globalThis.__GRAVITYBOX_ENGINE_V1__.refresh();`);
      await until(async () => await text(cdp, '#v243-weekly-title') === '每周剩余限额');
    } finally {
      cdp?.close();
      if (target?.targetId) await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });
    }
  });
  await check('Antigravity 2.42.0 /settings-standalone 无 dialog/nav 结构可正常启动并汉化', async () => {
    let target, cdp;
    try {
      ({ target, cdp } = await openIsolatedPage('/settings-standalone'));
      const html = `
        <div id="standalone-shell">
          <div data-testid="settings-title-bar-text" id="st-title">Settings</div>
          <div data-testid="settings-sidebar">
            <button data-testid="settings-nav-item-General" id="st-nav-general">General</button>
            <button data-testid="settings-nav-item-Models" id="st-nav-models">Models &amp; Usage</button>
          </div>
          <div data-testid="settings-main-scroller">
            <div data-testid="models-quota-section"><span id="st-quota">Weekly Limit Remaining</span></div>
          </div>
        </div>
      `;
      const baseDict = JSON.parse(await readFile(join(root, 'dict/base.json'), 'utf8'));
      await cdp.evaluate(`document.body.innerHTML=${JSON.stringify(html)}`);
      const engine = await readFile(join(root, 'dist/engine.js'), 'utf8');
      await cdp.evaluate(`globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({ origin, path: '/', dictionary: { schema: 1, version: 'v242-standalone-1', entries: baseDict }, conservative: true, shellValidated: false })};\n${engine}`);
      await until(async () => await text(cdp, '#st-quota') === '每周剩余限额');
      assert.equal(await text(cdp, '#st-title'), '设置');
      assert.equal(await text(cdp, '#st-nav-general'), '通用');
      assert.equal(await text(cdp, '#st-nav-models'), '模型与使用量');
    } finally {
      cdp?.close();
      if (target?.targetId) await browserCommand('Target.closeTarget', { targetId: target.targetId }).catch(error => { chromeErrors += '\nTarget cleanup: ' + error.message; });
    }
  });
  await check('Audit-#12 真实控制器入口：2.42.0 设置页项目同名保护、切屏、隐藏标签、帧耗时、暂停还原与刷新恢复', async () => {
    const portalHtml = `
      <div id="e2e-v242-host" data-base-ui-portal="">
        <div class="settings-modal-backdrop">
          <div role="dialog" aria-label="Settings" class="settings-modal-container">
            <div data-testid="settings-sidebar">
              <input data-settings-search="true" id="e2e-v242-search" placeholder="Search settings" />
              <h2>Preferences</h2>
              <button data-testid="settings-nav-item-General" id="e2e-v242-nav-general"><span>General</span></button>
              <button data-testid="settings-nav-item-Models" id="e2e-v242-nav-models"><span>Models &amp; Usage</span></button>
              <h2>Projects</h2>
              <button data-testid="settings-nav-item-General" id="e2e-v242-project"><span>General</span></button>
            </div>
            <div data-testid="settings-main-scroller">
              <div id="e2e-v242-tab-general" style="display: block">
                <h2 id="e2e-v242-general-h2">General</h2>
                <span id="e2e-v242-general-desc">Configure your interface layout, chat input, application behavior, and workspace defaults.</span>
              </div>
              <div id="e2e-v242-hidden" style="display: none"><span>Settings</span></div>
              <div id="e2e-v242-tab-models" style="display: none">
                <div data-testid="models-quota-section">
                  <span id="e2e-v242-weekly">Weekly Limit Remaining</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    try {
      await override({
        'Search settings': '搜索设置',
        General: '通用',
        'Models & Usage': '模型与使用量',
        'Weekly Limit Remaining': '每周剩余限额',
        'Configure your interface layout, chat input, application behavior, and workspace defaults.':
          '配置界面布局、对话输入、应用行为与工作区默认设置。',
      });
      await until(async () => (await status()).mode === 'connected');
      const openProbe = await main.evaluate(`(async()=>{
        document.querySelector('#e2e-v242-host')?.remove();
        document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(portalHtml)});
        const frames = [];
        const frameDurations = [];
        let last = performance.now();
        for (let i = 0; i < 6; i++) {
          await new Promise(requestAnimationFrame);
          const now = performance.now();
          frameDurations.push(Math.round((now - last) * 10) / 10);
          last = now;
          frames.push(
            document.querySelector('#e2e-v242-search')?.getAttribute('placeholder') === '搜索设置' &&
            document.querySelector('#e2e-v242-nav-general')?.textContent === '通用' &&
            document.querySelector('#e2e-v242-general-h2')?.textContent === '通用' &&
            document.querySelector('#e2e-v242-general-desc')?.textContent === '配置界面布局、对话输入、应用行为与工作区默认设置。'
          );
        }
        return { frames, frameDurations };
      })()`);
      assert.ok(
        openProbe.frames.every(Boolean),
        `Real controller entry exposed English on 2.42.0 settings open: ${JSON.stringify(openProbe)}`,
      );
      assert.equal(await text(main, '#e2e-v242-project'), 'General', 'Project name matching General must stay protected');

      // 切换隐藏标签 -> Models & Usage
      const switchOk = await main.evaluate(`(async()=>{
        document.querySelector('#e2e-v242-tab-general').style.display = 'none';
        document.querySelector('#e2e-v242-tab-models').style.display = 'block';
        const checks = [];
        for (let i = 0; i < 4; i++) {
          await new Promise(requestAnimationFrame);
          checks.push(document.querySelector('#e2e-v242-weekly')?.textContent === '每周剩余限额');
        }
        return checks.every(Boolean);
      })()`);
      assert.equal(switchOk, true, 'Switching hidden Models tab via real controller must translate without flash');

      // 暂停 -> 恢复英文原文；恢复 -> 重新汉化
      assert.equal((await command('pause')).ok, true);
      await until(async () => await text(main, '#e2e-v242-weekly') === 'Weekly Limit Remaining', 8000);
      assert.equal(await text(main, '#e2e-v242-nav-general'), 'General');
      assert.equal((await command('resume')).ok, true);
      await until(async () => await text(main, '#e2e-v242-weekly') === '每周剩余限额', 8000);
      assert.equal(await text(main, '#e2e-v242-project'), 'General');

      // 刷新页面后经真实控制器自动恢复最新词典
      await main.send('Page.reload');
      await until(async () => await text(main, '#settings') === '设置', 8000);
    } finally {
      await main.evaluate('document.querySelector("#e2e-v242-host")?.remove()').catch(() => {});
      await override({}).catch(() => {});
    }
  });
}
