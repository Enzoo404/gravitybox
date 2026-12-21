import assert from 'node:assert/strict';

export async function runInlineAndCatalogChecks(ctx) {
  const {
    main, check, until, text, override, collectUntranslatedFull,
  } = ctx;
  await check('一键中英双语热切换（Toggle）、CSS Micro-Patch 及 data-gravitybox-loc 生效验证', async () => {
    const hasStyle = await main.evaluate('!!document.getElementById("__gravitybox_micro_patch__")');
    assert.equal(hasStyle, true);
    const patchCss = await main.evaluate('document.getElementById("__gravitybox_micro_patch__")?.textContent ?? ""');
    assert.equal(patchCss.includes('font-family'), false, 'CSS Micro-Patch 不得覆盖宿主 font-family 继承链');
    assert.equal(patchCss.includes('-webkit-font-smoothing'), false, 'CSS Micro-Patch 不得覆盖宿主字体抗锯齿模式');

    // 验证翻译节点自动打标，切换语言时能正确撤销。
    const btnLoc = await main.evaluate('document.querySelector("#plain-btn")?.dataset?.gravityboxLoc');
    assert.equal(btnLoc, '1');

    const tree = await main.send('Page.getFrameTree');
    const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    const toggleToEn = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("en")', context.executionContextId);
    assert.equal(toggleToEn.mode, 'en');
    await until(async () => await text(main, '#settings') === 'Settings', 8000, 'toggleLanguage en');
    const btnLocEn = await main.evaluate('document.querySelector("#plain-btn")?.dataset?.gravityboxLoc');
    assert.equal(btnLocEn, undefined);

    const toggleToZh = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("zh")', context.executionContextId);
    assert.equal(toggleToZh.mode, 'zh');
    await until(async () => await text(main, '#settings') === '设置第11版', 8000, 'toggleLanguage zh');
    const btnLocZh = await main.evaluate('document.querySelector("#plain-btn")?.dataset?.gravityboxLoc');
    assert.equal(btnLocZh, '1');
  });
  await check('复合内联元素整句重组翻译（Inline-Group Contextual Translation）与无损还原', async () => {
    // 验证句子被整句模板翻译，且保留了 code 与 a 等内联节点
    await until(async () => (await text(main, '#delete-prompt'))?.includes('您确定要删除'));
    assert.equal(await text(main, '#delete-prompt'), '您确定要删除 my-branch 吗？');
    const codeTag = await main.evaluate('document.querySelector("#delete-prompt code")?.textContent');
    assert.equal(codeTag, 'my-branch');

    assert.equal(await text(main, '#ai-credits-prompt'), 'AI 额度会在超出模型配额时使用。请在 设置第11版 中查看您当前的 AI 额度。');
    const linkHref = await main.evaluate('document.querySelector("#ai-credits-prompt a")?.getAttribute("href")');
    assert.equal(linkHref, '/settings');

    // 切换英文时复合内联节点无损还原
    const tree = await main.send('Page.getFrameTree');
    const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("en")', context.executionContextId);
    assert.equal(await text(main, '#delete-prompt'), 'Are you sure you want to delete the my-branch?');
    assert.equal(await main.evaluate('document.querySelector("#delete-prompt code")?.textContent'), 'my-branch');

    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.toggleLanguage("zh")', context.executionContextId);
    assert.equal(await text(main, '#delete-prompt'), '您确定要删除 my-branch 吗？');
  });
  await check('内联模板：两占位符仅安全同序应用；重排/省略保留完整英文并标记 unsupported，整句采集', async () => {
    const tree = await main.send('Page.getFrameTree');const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    /* 伪词避免碎片被基础词典单独命中；<a> 用于验证不支持时链接文字/交互不被清空 */
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div id="j04-probe" data-gravitybox-ui><p id="j04-same">Snorfle <code>alpha</code> blim <code>beta</code>.</p><p id="j04-reorder">Blorp <a href="/help" id="j04-reorder-link">docs</a> zib <code>beta</code>.</p><p id="j04-omit">Glim <a href="/g" id="j04-omit-link">docs</a> zorp.</p></div>')`);
    await until(async () => await text(main, '#j04-same') === 'Snorfle alpha blim beta.');
    const original = await main.evaluate('globalThis.__GRAVITYBOX_BOOT__.dictionary', context.executionContextId);
    const probe = { ...original, version: 'j04-fix-' + Date.now(), entries: { ...original.entries,
      'Snorfle {0} blim {1}.': '斯诺福 {0} 布林 {1}。',
      'Blorp {0} zib {1}.': '先 {1}，再 {0}。',
      'Glim {0} zorp.': '格利姆。' } };
    await main.evaluate(`globalThis.__GRAVITYBOX_ENGINE_V1__.update(${JSON.stringify(probe)})`, context.executionContextId);
    /* 两占位符、顺序一致且每个非空译文段都有现成文本槽：安全原地应用，顺序正确 */
    await until(async () => await text(main, '#j04-same') === '斯诺福 alpha 布林 beta。');
    assert.equal(await main.evaluate('document.querySelector("#j04-same code")?.textContent'), 'alpha');
    /* 重排（引擎不支持安全重排）与省略占位符：保留完整英文，不半译、不清空链接 */
    await until(async () => await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().unsupportedGroups >= 2', context.executionContextId));
    assert.equal(await text(main, '#j04-reorder'), 'Blorp docs zib beta.');
    assert.equal(await text(main, '#j04-omit'), 'Glim docs zorp.');
    assert.equal(await main.evaluate('document.querySelector("#j04-reorder-link")?.textContent'), 'docs');
    assert.equal(await main.evaluate('document.querySelector("#j04-reorder-link")?.getAttribute("href")'), '/help');
    assert.ok(await main.evaluate('document.querySelector("#j04-reorder-link").getClientRects().length > 0'));
    assert.equal(await main.evaluate('!!document.querySelector("#j04-reorder").dataset.gravityboxLoc || !!document.querySelector("#j04-omit").dataset.gravityboxLoc'), false);
    /* 仍整句采集：unsupported 也给出整句 key + layoutWarning，不产生碎片 */
    await main.evaluate('document.querySelector("#j04-probe").scrollIntoView({block:"center"})');
    const rows = await until(async () => {
      const list = await collectUntranslatedFull(main, context.executionContextId);
      if (list.some(item => item.key === 'Blorp {0} zib {1}.') && list.some(item => item.key === 'Glim {0} zorp.')) return list;
    }, 8000, 'j04 unsupported inline keys');
    for (const key of ['Blorp {0} zib {1}.', 'Glim {0} zorp.']) {
      const row = rows.find(item => item.key === key);
      assert.ok(row, key + ' missing: ' + JSON.stringify(rows).slice(0, 400));
      assert.ok(row.layoutWarning && row.layoutWarning.includes('内联'), key + ' layoutWarning');
    }
    for (const fragment of ['Blorp', 'zib', 'Glim', 'zorp']) assert.equal(rows.some(item => item.key === fragment), false, fragment);
    /* 恢复基础词典：同序译文恢复英文，unsupported 句也保持英文，链接仍可见 */
    await main.evaluate(`globalThis.__GRAVITYBOX_ENGINE_V1__.update(${JSON.stringify(original)})`, context.executionContextId);
    await until(async () => await text(main, '#j04-same') === 'Snorfle alpha blim beta.');
    assert.equal(await text(main, '#j04-reorder'), 'Blorp docs zib beta.');
    assert.equal(await main.evaluate('document.querySelector("#j04-reorder-link")?.textContent'), 'docs');
    await main.evaluate('document.querySelector("#j04-probe").remove()');
  });
  await check('内联模板：合法同序但无尾 slot 的译文安全应用，<a> 文字可见可点，英文恢复无损', async () => {
    const tree = await main.send('Page.getFrameTree');const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div id="j04-notail-probe" data-gravitybox-ui><p id="j04-notail">Blorks <a href="/docs" id="j04-notail-link">quuxdocs</a></p><p id="j04-two">Glorp <code>alpha</code> blim <code>beta</code></p><p id="j04-tailmiss">Gronk <a href="/docs2" id="j04-tailmiss-link">quuxdocs</a></p></div>')`);
    await until(async () => await text(main, '#j04-notail') === 'Blorks quuxdocs');
    const original = await main.evaluate('globalThis.__GRAVITYBOX_BOOT__.dictionary', context.executionContextId);
    const probe = { ...original, version: 'j04-notail-' + Date.now(), entries: { ...original.entries,
      'Blorks {0}': '阅读{0}',
      'Glorp {0} blim {1}': '{0} 与 {1}',
      /* 合法同序，但译文在占位符之后追加文字：原句没有尾文本 run -> 必须保留完整英文 */
      'Gronk {0}': '{0}，请阅读' } };
    await main.evaluate(`globalThis.__GRAVITYBOX_ENGINE_V1__.update(${JSON.stringify(probe)})`, context.executionContextId);
    /* 无尾 slot（英文以占位符结尾、译文不再追加文字）是合法同序：应用后链接文字保留在 <a> 内 */
    await until(async () => await text(main, '#j04-notail') === '阅读quuxdocs');
    await until(async () => await text(main, '#j04-two') === 'alpha 与 beta');
    assert.equal(await main.evaluate('document.querySelector("#j04-notail-link")?.textContent'), 'quuxdocs');
    assert.equal(await main.evaluate('document.querySelector("#j04-notail-link")?.getAttribute("href")'), '/docs');
    assert.ok(await main.evaluate('document.querySelector("#j04-notail-link").getClientRects().length > 0'));
    assert.notEqual(await main.evaluate('getComputedStyle(document.querySelector("#j04-notail-link")).pointerEvents'), 'none');
    /* 真正缺尾 slot：同序译文 '{0}，请阅读' 需要占位符后的文本 run，但原句没有 -> 完整英文 + unsupported */
    assert.equal(await text(main, '#j04-tailmiss'), 'Gronk quuxdocs');
    assert.ok(await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().unsupportedGroups >= 1', context.executionContextId));
    assert.equal(await main.evaluate('document.querySelector("#j04-tailmiss-link")?.textContent'), 'quuxdocs');
    assert.equal(await main.evaluate('document.querySelector("#j04-tailmiss-link")?.getAttribute("href")'), '/docs2');
    assert.ok(await main.evaluate('document.querySelector("#j04-tailmiss-link").getClientRects().length > 0'));
    assert.equal(await main.evaluate('!!document.querySelector("#j04-tailmiss").dataset.gravityboxLoc'), false);
    await main.evaluate('document.querySelector("#j04-notail-probe").scrollIntoView({block:"center"})');
    const tailRows = await until(async () => {
      const list = await collectUntranslatedFull(main, context.executionContextId);
      if (list.some(item => item.key === 'Gronk {0}')) return list;
    }, 8000, 'j04 missing-tail key');
    const tailRow = tailRows.find(item => item.key === 'Gronk {0}');
    assert.ok(tailRow, 'missing-tail whole key absent: ' + JSON.stringify(tailRows).slice(0, 400));
    assert.ok(tailRow.layoutWarning && tailRow.layoutWarning.includes('内联'), 'missing-tail layoutWarning');
    /* 恢复英文：内联结构与链接文字无损 */
    await main.evaluate(`globalThis.__GRAVITYBOX_ENGINE_V1__.update(${JSON.stringify(original)})`, context.executionContextId);
    await until(async () => await text(main, '#j04-notail') === 'Blorks quuxdocs');
    await until(async () => await text(main, '#j04-two') === 'Glorp alpha blim beta');
    assert.equal(await text(main, '#j04-tailmiss'), 'Gronk quuxdocs');
    assert.equal(await main.evaluate('document.querySelector("#j04-tailmiss-link")?.textContent'), 'quuxdocs');
    assert.equal(await main.evaluate('document.querySelector("#j04-notail-link")?.textContent'), 'quuxdocs');
    await main.evaluate('document.querySelector("#j04-notail-probe").remove()');
  });
  await check('内联组防劫持与句子级组合回退：权限/删除确认完整汉化，未收录长句保持英文，MCP短标题正常汉化', async () => {
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend',
      '<div id="inline-combo-probe" data-gravitybox-ui>' +
        '<span id="perm-sub">Configure what the agent can do in local and remote conversations. <a id="perm-link" href="https://example.com">Learn more</a>.</span>' +
        '<p id="del-confirm">Are you sure you want to delete <strong>my-mcp</strong>? This action cannot be undone.</p>' +
        '<span id="unknown-cfg">Configure frobnicator widgets across orbital clusters. <a id="unknown-cfg-link" href="/x">Learn more</a>.</span>' +
        '<h2 id="mcp-cfg-title">Configure chrome-devtools</h2>' +
      '</div>'
    )`);
    await until(async () => await text(main, '#perm-sub') === '配置智能体在本地与远程对话中的操作权限。 了解更多。');
    assert.equal(await main.evaluate('document.querySelector("#perm-link")?.textContent'), '了解更多');
    assert.equal(await main.evaluate('document.querySelector("#perm-link")?.getAttribute("href")'), 'https://example.com');
    await until(async () => await text(main, '#del-confirm') === '您确定要删除 my-mcp 吗？此操作无法撤销。');
    await until(async () => await text(main, '#mcp-cfg-title') === '配置 chrome-devtools');
    const unknownText = await text(main, '#unknown-cfg');
    assert.equal(unknownText.includes('配置 frobnicator'), false, '未收录 Configure 长句绝不可被 Configure {server} 劫持成半中半英: ' + unknownText);
    assert.equal(unknownText.startsWith('Configure frobnicator widgets across orbital clusters.'), true);
    await main.evaluate('document.querySelector("#inline-combo-probe").remove()');
  });
  await check('2.38.0 Cloud 权限、Gemini API 密钥内联组与运行环境密钥按钮完整汉化', async () => {
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend',
      '<div id="v238-settings-probe" data-gravitybox-ui>' +
        '<span id="cloud-perm-sub">Configure what the agent can do in local and cloud conversations. <a id="cloud-perm-link" href="https://example.com">Learn more</a>.</span>' +
        '<div id="cloud-perm-desc">Controls permissions for cloud conversations.</div>' +
        '<div id="gemini-key-sub"><span>Add <span><a id="gemini-key-link" href="https://aistudio.google.com/apikey">your Google AI Studio key</a></span> to use Gemini models at API pricing for chats on this computer.</span></div>' +
        '<div id="env-desc">Configure global network secrets and environment variables for your cloud environments.</div>' +
        '<button id="btn-add-secret">+ Add secret</button>' +
        '<div id="empty-secret">No global network secrets saved yet.</div>' +
        '<button id="btn-add-var">+ Add variable</button>' +
        '<div id="empty-var">No global environment variables saved yet.</div>' +
      '</div>'
    )`);
    await until(async () => await text(main, '#cloud-perm-sub') === '配置智能体在本地与云端对话中的操作权限。 了解更多。', 8000, 'cloud perm inline');
    assert.equal(await main.evaluate('document.querySelector("#cloud-perm-link")?.textContent'), '了解更多');
    assert.equal(await text(main, '#cloud-perm-desc'), '控制云端对话的权限。');
    await until(async () => await text(main, '#gemini-key-sub') === '添加 您的 Google AI Studio 密钥，以按 API 计价在本机对话中使用 Gemini 模型。', 8000, 'gemini key inline');
    assert.equal((await text(main, '#gemini-key-sub')).includes('to use Gemini models'), false);
    assert.equal(await main.evaluate('document.querySelector("#gemini-key-link")?.textContent'), '您的 Google AI Studio 密钥');
    assert.equal(await main.evaluate('document.querySelector("#gemini-key-link")?.getAttribute("href")'), 'https://aistudio.google.com/apikey');
    await until(async () => await text(main, '#env-desc') === '为您的云端运行环境配置全局网络密钥和环境变量。', 8000, 'env desc');
    assert.equal(await text(main, '#btn-add-secret'), '+ 添加密钥');
    assert.equal(await text(main, '#empty-secret'), '尚未保存全局网络密钥。');
    assert.equal(await text(main, '#btn-add-var'), '+ 添加变量');
    assert.equal(await text(main, '#empty-var'), '尚未保存全局环境变量。');
    await main.evaluate('document.querySelector("#v238-settings-probe").remove()');
  });
  await check('%s/ICU 占位符不支持时明确披露（能力清单与候选标记）', async () => {
    const tree = await main.send('Page.getFrameTree');const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    const caps = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.capabilities()', context.executionContextId);
    assert.ok(caps.unsupported.includes('%s'));
    assert.ok(caps.unsupported.includes('icu-plural'));
    assert.ok(/\{N\}/.test(caps.placeholders.supported.join()));
    assert.equal(await text(main, '#percent-placeholder'), '%s items selected');
    await main.evaluate('document.querySelector("#percent-placeholder").scrollIntoView({block:"center"})');
    const rows = await until(async () => {
      const list = await collectUntranslatedFull(main, context.executionContextId);
      if (list.some(row => row.key === '%s items selected') && list.some(row => /plural/.test(row.key))) return list;
    }, 8000, 'percent and icu placeholders');
    const percent = rows.find(row => row.key === '%s items selected');
    assert.ok(percent, JSON.stringify(rows).slice(0, 400));
    assert.ok(percent.formatWarning && percent.formatWarning.includes('%s'));
    const icu = rows.find(row => /plural/.test(row.key));
    assert.ok(icu && icu.formatWarning, JSON.stringify(rows).slice(0, 400));
    assert.ok(await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().capabilities.unsupported.includes("icu-plural")', context.executionContextId));
  });
  await check('模型配额与动态时间子句及模型分组标题汉化', async () => {
    const quotaHtml = `
      <div id="quota-test" role="dialog">
        <h4 id="gemini-header">Gemini Models</h4>
        <h4 id="claude-header">Claude and GPT models</h4>
        <p id="quota-weekly">You have used some of your weekly limit, it will fully refresh in 20 hours, 52 minutes.</p>
        <p id="quota-5h">You have used some of your 5-hour limit, it will fully refresh in 54 minutes.</p>
        <p id="quota-weekly-hit">You have hit your weekly limit, it refreshes in 2 days, 13 hours. If on a supported paid plan, you can use AI credits in the interim or upgrade to a higher tier.</p>
        <p id="quota-5h-na">You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully refresh in 2 days, 13 hours.</p>
        <p id="quota-5h-hit">You have hit your 5-hour limit, it refreshes in 2 hours, 15 minutes. If on a supported paid plan, you can use AI credits in the interim or upgrade to a higher tier.</p>
        <p id="quota-out-reset">Out of quota · resets in 2h 15m</p>
        <p id="quota-model-reached">Your quota for Gemini 4 Pro has been reached.</p>
        <p id="quota-model-resets">Your quota for this model resets at 3:00 PM.</p>
        <p id="quota-5h-reached">Your 5-hour usage limit has been reached. It will refresh on 5:00 PM.</p>
        <p id="quota-banked-avail">2 banked resets available</p>
        <p id="v242-allow-min">Allow for 15 minutes</p>
        <p id="v242-standalone-app">Always isn't offered for helper-cli: it runs as a standalone executable without an app bundle.</p>
        <p id="v242-computer-use">Using computer · Chrome · Thinking (12s)…</p>
        <p id="v242-cookie-import">Imported 3 cookies for github.com from Chrome Work and reloaded github.com.</p>
        <p id="v242-voice-net">Your network blocked voice dictation. Ask your admin to exempt api.example.com from TLS inspection.</p>
        <p id="v242-browser-sub">Allow, ask, or block websites the agent can visit in the browser or read directly (same list as Permissions). Browser subagent requires <a href="#chrome">Google Chrome</a>.</p>
        <p id="v242-delete-data">Delete All Antigravity Data?</p>
      </div>
    `;
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(quotaHtml)})`);
    await until(async () => await text(main, '#gemini-header') === 'Gemini 系列模型');
    assert.equal(await text(main, '#claude-header'), 'Claude 与 GPT 系列模型');
    assert.equal(await text(main, '#quota-weekly'), '您已使用了部分每周限额，将在 20小时 52分钟 后完全刷新。');
    assert.equal(await text(main, '#quota-5h'), '您已使用了部分5小时限额，将在 54分钟 后完全刷新。');
    assert.equal(
      await text(main, '#quota-weekly-hit'),
      '您已达到每周限额，将在 2天 13小时 后刷新。如果您使用的是支持的付费套餐，在此期间可以使用 AI 额度，或升级至更高层级。',
    );
    assert.equal(
      await text(main, '#quota-5h-na'),
      '您已达到每周限额，5小时限额当前不适用。您的每周限额将在 2天 13小时 后完全刷新。',
    );
    assert.equal(
      await text(main, '#quota-5h-hit'),
      '您已达到5小时限额，将在 2小时 15分钟 后刷新。如果您使用的是支持的付费套餐，在此期间可以使用 AI 额度，或升级至更高层级。',
    );
    assert.equal(await text(main, '#quota-out-reset'), '配额已用完 · 2小时15分后重置');
    assert.equal(await text(main, '#quota-model-reached'), '您使用 Gemini 4 Pro 的配额已用完。');
    assert.equal(await text(main, '#quota-model-resets'), '您使用此模型的配额将于 3:00 PM 重置。');
    assert.equal(await text(main, '#quota-5h-reached'), '您已达到 5 小时用量限额。限额将于 5:00 PM 刷新。');
    assert.equal(await text(main, '#quota-banked-avail'), '2 次备用重置可用');
    assert.equal(await text(main, '#v242-allow-min'), '允许 15 分钟');
    assert.equal(
      await text(main, '#v242-standalone-app'),
      '不支持对 helper-cli 设为“始终”：它以独立可执行文件运行，不包含应用包。',
    );
    assert.equal(await text(main, '#v242-computer-use'), '正在操作电脑 · Chrome · 思考中 (12秒)…');
    assert.equal(
      await text(main, '#v242-cookie-import'),
      '已从 Chrome（Work）为 github.com 导入 3 个 Cookie，并重新加载了 github.com。',
    );
    assert.equal(
      await text(main, '#v242-voice-net'),
      '您的网络阻止了语音听写。请联系管理员将 api.example.com 从 TLS 检测中豁免。',
    );
    assert.equal(
      await text(main, '#v242-browser-sub'),
      '允许、询问或阻止智能体在浏览器中访问或直接读取的网站（与权限共用同一列表）。浏览器子智能体需要安装 Google Chrome。',
    );
    assert.equal(await text(main, '#v242-delete-data'), '确定要删除所有 Antigravity 数据吗？');
  });
  await check('真实模型容器仅放行固定标签，动态重置时间和命令展示汉化，模型与正文保持原样', async () => {
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="actual-model-menu" role="menu"><div data-testid="model-selector-panel"><h4 id="actual-model-label">Model</h4><div data-testid="model-option"><span id="actual-model-name">Settings</span><span id="actual-new">New</span></div><div role="menuitem"><span id="actual-usage">View Usage</span></div><div><span id="actual-weekly">Weekly Limit Remaining</span><span id="actual-reset">Resets in 6d 17h</span></div><div data-gravitybox-protect><span id="protected-quota">Weekly Limit Remaining</span></div></div></div><div role="option"><span id="compact-name">compact</span><span id="compact-description">Compact the conversation now (summarize history to free up the context window).</span><span id="teamwork-name">teamwork-preview</span></div>')`);
    await until(async()=>await text(main,'#actual-usage')==='查看用量');
    assert.equal(await text(main,'#actual-model-name'),'Settings');assert.equal(await text(main,'#actual-weekly'),'每周剩余限额');assert.equal(await text(main,'#protected-quota'),'Weekly Limit Remaining');assert.equal(await text(main,'#actual-reset'),'6天 17小时后重置');assert.equal(await text(main,'#compact-name'),'压缩对话');assert.equal(await text(main,'#teamwork-name'),'智能体团队（预览）');
    assert.equal(await text(main,'#actual-new'),'新');
    await main.evaluate(`document.querySelector('#actual-model-menu [data-testid="model-selector-panel"]').insertAdjacentHTML('beforeend','<div role="presentation"><div role="menu"><div role="group"><div role="presentation" id="late-quota-heading">Gemini Models</div><div><span id="late-quota-reset">Resets in 2h 11m</span></div></div></div></div>')`);
    await until(async()=>await text(main,'#late-quota-reset')==='2小时 11分钟后重置');assert.equal(await text(main,'#late-quota-heading'),'Gemini 系列模型');
    const tree=await main.send('Page.getFrameTree');const context=await main.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-localization-v1'});
    const before=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().scanCount',context.executionContextId);await new Promise(resolve=>setTimeout(resolve,300));assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().scanCount',context.executionContextId),before);
    await main.evaluate('document.querySelector("#actual-model-menu").scrollIntoView({block:"start"})');
    const audit=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.auditUi(["View Usage","Settings","Weekly Limit Remaining"])',context.executionContextId);assert.ok(audit.observations.some(e=>e.key==='View Usage'&&e.state==='verified'));assert.ok(audit.observations.some(e=>e.key==='Resets in {duration}'&&e.state==='verified'));
  });
  await check('上下文窗口弹层内的用量面板（model-quota-panel）固定标签汉化，非菜单容器也生效', async () => {
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div id="ctx-popover"><div data-testid="model-quota-panel"><div><span id="quota-panel-usage">Usage</span></div><div><h4 id="quota-panel-group">Gemini Models</h4><div><span id="quota-panel-weekly">Weekly limit</span><span id="quota-panel-left">50% left</span><span id="quota-panel-weekly-reset">Resets in 3d 18h</span></div><div><span id="quota-panel-5h">5h limit</span><span id="quota-panel-5h-reset">Resets in 1h 8m</span></div><div data-gravitybox-protect><span id="quota-panel-private">Weekly limit</span></div></div></div></div>')`);
    await until(async () => await text(main, '#quota-panel-weekly') === '每周限额');
    assert.equal(await text(main, '#quota-panel-usage'), '用量统计');
    assert.equal(await text(main, '#quota-panel-group'), 'Gemini 系列模型');
    assert.equal(await text(main, '#quota-panel-left'), '50% 剩余');
    assert.equal(await text(main, '#quota-panel-weekly-reset'), '3天 18小时后重置');
    assert.equal(await text(main, '#quota-panel-5h'), '5小时限额');
    assert.equal(await text(main, '#quota-panel-5h-reset'), '1小时 8分钟后重置');
    assert.equal(await text(main, '#quota-panel-private'), 'Weekly limit');
  });
  await check('项目选择器占位文案（No Project / Select Project）精准放行，真实项目名与切换态保持保护', async () => {
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend',
      '<div id="proj-placeholder-fixture">' +
      '<button id="proj-trigger-standalone" data-testid="project-selector-trigger" data-project-selection="standalone"><span id="proj-trigger-standalone-label" class="truncate">No Project</span></button>' +
      '<button id="proj-trigger-none" data-testid="project-selector-trigger" data-project-selection="none"><span id="proj-trigger-none-label" class="truncate">Select Project</span></button>' +
      '<div role="menu" data-testid="project-selector-list">' +
      '<div role="menuitem" data-testid="project-selector-no-project"><span id="proj-menu-no-project-label" class="truncate">No Project</span></div>' +
      '<div role="menuitem" data-testid="project-selector-item" data-project-name="No Project"><span id="proj-real-item-same-name" class="truncate">No Project</span></div>' +
      '</div>' +
      '<button data-testid="project-selector-trigger" data-project-selection="standalone" data-gravitybox-protect><span id="proj-trigger-protected">No Project</span></button>' +
      '</div>')`);
    await until(async () => (await text(main, '#proj-trigger-standalone-label')) === '无项目');
    assert.equal(await text(main, '#proj-trigger-none-label'), '选择项目');
    assert.equal(await text(main, '#proj-menu-no-project-label'), '无项目');
    assert.equal(await text(main, '#proj-real-item-same-name'), 'No Project');
    assert.equal(await text(main, '#proj-trigger-protected'), 'No Project');
    // 切换为真实项目选中态后，即使项目名恰好为 "No Project" 也必须自动还原为原英文
    await main.evaluate(`document.querySelector('#proj-trigger-standalone').setAttribute('data-project-selection', 'project')`);
    await until(async () => (await text(main, '#proj-trigger-standalone-label')) === 'No Project');
    // 切回 standalone 后重新恢复汉化
    await main.evaluate(`document.querySelector('#proj-trigger-standalone').setAttribute('data-project-selection', 'standalone')`);
    await until(async () => (await text(main, '#proj-trigger-standalone-label')) === '无项目');
    await main.evaluate(`document.querySelector('#proj-placeholder-fixture').remove()`);
  });
  await check('模型分组说明保留模型名，动态更新与秒级重置可翻译，受保护内容不变', async () => {
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div id="group-label-fixture" role="tooltip"><div data-testid="model-selector-panel"><span id="group-models">Models within this group: Gemini 3.8 Flash, Claude Sonnet 5.5, GPT-OSS 120B</span><span id="group-seconds">Resets in 3h 21m 9s</span><span id="group-soon">Resets in &lt;1m</span><div data-gravitybox-protect><span id="group-private">Models within this group: Gemini Private</span></div></div></div>')`);
    await until(async () => await text(main, '#group-models') === '此组包含的模型：Gemini 3.8 Flash, Claude Sonnet 5.5, GPT-OSS 120B');
    assert.equal(await text(main, '#group-seconds'), '3小时 21分钟 9秒后重置');
    assert.equal(await text(main, '#group-soon'), '将在 1 分钟内重置');
    assert.equal(await text(main, '#group-private'), 'Models within this group: Gemini Private');
    await main.evaluate(`document.querySelector('#group-models').textContent = 'Models within this group: Gemini 4 Argon (High)'`);
    await until(async () => await text(main, '#group-models') === '此组包含的模型：Gemini 4 Argon (High)');
    await main.evaluate(`document.querySelector('#group-label-fixture').remove()`);
  });
  await check('短暂菜单关闭后仍能保存已审核文案的巡检结果，停止后不再记录',async()=>{
    const tree=await main.send('Page.getFrameTree');const context=await main.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-localization-v1'});
    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.startAudit(["View Usage"])',context.executionContextId);
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div id="transient-audit-menu" role="menu"><div data-testid="model-selector-panel"><span id="transient-audit-label">View Usage</span></div></div>');document.querySelector('#transient-audit-menu').scrollIntoView({block:'start'})`);
    await until(async()=>await text(main,'#transient-audit-label')==='查看用量');await main.evaluate('document.querySelector("#transient-audit-menu").remove()');
    const audit=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.auditUi(["View Usage"])',context.executionContextId);assert.ok(audit.recent.some(e=>e.key==='View Usage'&&e.state==='verified'));assert.equal(JSON.stringify(audit.recent).includes('Settings'),false);
    await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.stopAudit()',context.executionContextId);assert.equal((await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.auditUi(["View Usage"])',context.executionContextId)).auditActive,false);
  });
  await check('页面扫描仅返回清单内的安全界面文案，未知文字和保护内容不出页面',async()=>{
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div data-gravitybox-ui><button id="unknown-ui-probe">Private unknown interface text</button></div><div class="prose"><button>Private protected content</button></div><button style="position:absolute;top:100000px" id="offscreen-audit">Offscreen interface label</button>')`);
    await main.evaluate('document.querySelector("#unknown-ui-probe").scrollIntoView({block:"start"})');
    const tree=await main.send('Page.getFrameTree');const context=await main.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-localization-v1'});
    const audit=await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.auditUi(["View Usage","Private protected content","Offscreen interface label"])',context.executionContextId);assert.ok(audit.unmatchedCount>0);assert.ok(audit.protectedCount>0);assert.equal(JSON.stringify(audit).includes('Private'),false);assert.equal(JSON.stringify(audit).includes('Offscreen'),false);
    await main.evaluate('document.querySelector("#unknown-ui-probe").parentElement.remove()');
  });
  await check('会话操作按钮元信息汉化，标题和正文中的同名内容保持原样',async()=>{
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div data-testid="conversation-row-sidebar"><span class="truncate" id="action-same-title">Pin conversation</span><button id="pin-ui-probe" aria-label="Pin conversation"></button><div data-gravitybox-protect><button id="protected-pin-probe" aria-label="Pin conversation"></button></div></div>')`);
    await until(async()=>await main.evaluate('document.querySelector("#pin-ui-probe").getAttribute("aria-label")')==='置顶对话');assert.equal(await text(main,'#action-same-title'),'Pin conversation');assert.equal(await main.evaluate('document.querySelector("#protected-pin-probe").getAttribute("aria-label")'),'Pin conversation');
  });
  await check('自定义页独立搜索框与分组元信息可翻译，输入值及未知区域保持原样',async()=>{
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend','<div><input id="standalone-custom-search" placeholder="Search customizations..." value="My private search"><div id="standalone-custom-group" role="group" aria-label="Customizations views"></div><button id="older-message-label">Load older messages, showing 10 of 1311</button></div><div class="prose"><input id="protected-custom-search" placeholder="Search customizations..."></div>')`);
    await until(async()=>await main.evaluate('document.querySelector("#standalone-custom-search").getAttribute("placeholder")')==='搜索自定义项...');assert.equal(await main.evaluate('document.querySelector("#standalone-custom-search").value'),'My private search');assert.equal(await main.evaluate('document.querySelector("#standalone-custom-group").getAttribute("aria-label")'),'自定义项视图');assert.equal(await main.evaluate('document.querySelector("#protected-custom-search").getAttribute("placeholder")'),'Search customizations...');assert.equal(await text(main,'#older-message-label'),'加载更早消息（已显示 10 / 1311 条）');
  });
  await check('⌥⌘L 窗口快捷键双语热切换与候选语境', async () => {
    const tree = await main.send('Page.getFrameTree');
    const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });

    // 1. 验证 collectUntranslated 返回包含 { key, kind }
    const uncollected = await collectUntranslatedFull(main, context.executionContextId);
    assert.ok(Array.isArray(uncollected));
    if (uncollected.length > 0) {
      assert.ok('key' in uncollected[0]);
      assert.ok('kind' in uncollected[0]);
    }

    // 2. 模拟 ⌥⌘L 切换到英文
    await main.evaluate(`
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'l',
        code: 'KeyL',
        altKey: true,
        metaKey: true,
        bubbles: true,
        cancelable: true
      }))
    `, context.executionContextId);

    await until(async () => await text(main, '#settings') === 'Settings');

    // 3. 模拟 ⌥⌘L 再次切换回中文
    await main.evaluate(`
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'l',
        code: 'KeyL',
        altKey: true,
        metaKey: true,
        bubbles: true,
        cancelable: true
      }))
    `, context.executionContextId);

    await until(async () => await text(main, '#settings') === '设置第11版');
  });
  await check('真实侧边栏时间徽章在祖先变化后不循环，正文时间文本受保护', async () => {
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div data-testid="conversation-row-sidebar" id="badge-row"><div><span id="protected-badge">5d</span><span class="truncate" id="time-title">5d</span></div></div><div class="markdown"><span id="time-body">Before</span></div>')`);
    const tree = await main.send('Page.getFrameTree');
    const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await until(async () => await text(main, '#protected-badge') === '5天前');
    await main.evaluate('document.querySelector("#badge-row").className="focused";document.querySelector("#time-body").firstChild.nodeValue="5d"');
    await until(async () => (await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().pending', context.executionContextId)) === 0);
    assert.equal(await text(main, '#time-title'), '5d'); assert.equal(await text(main, '#time-body'), '5d');
    const before = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().scanCount', context.executionContextId);
    await new Promise(r => setTimeout(r, 450));
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().scanCount', context.executionContextId), before);
  });
  await check('采集候选重新检查保护状态，排除句中的路径与邮箱', async () => {
    const tree = await main.send('Page.getFrameTree'); const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend', '<button id="candidate">Synthetic Private Project Name</button><button id="candidate-path">Open /Users/demo/Private.txt</button><button id="candidate-email">Email person@example.test</button>')`);
    await until(async () => (await collectUntranslatedFull(main, context.executionContextId)).some(e => e.key === 'Synthetic Private Project Name'), 8000, 'candidate Synthetic Private Project Name');
    await main.evaluate('document.querySelector("#candidate").setAttribute("data-gravitybox-protect", "true")');
    const candidates = await collectUntranslatedFull(main, context.executionContextId);
    for (const key of ['Synthetic Private Project Name', 'Open /Users/demo/Private.txt', 'Email person@example.test']) assert.equal(candidates.some(e => e.key === key), false);
    await main.evaluate('["candidate","candidate-path","candidate-email"].forEach(id=>document.getElementById(id).remove())');
  });
  await check('内联组部分动态更新还原旧片段，移除节点释放记录', async () => {
    const tree = await main.send('Page.getFrameTree'); const context = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate('document.querySelector("#delete-prompt").firstChild.nodeValue="Audit preserved "');
    await until(async () => await text(main, '#delete-prompt') === 'Audit preserved my-branch?');
    const baseline = await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().translatedNodes', context.executionContextId);
    await main.evaluate(`const section=document.createElement('section'); section.id='remove-probe'; section.setAttribute('data-gravitybox-ui','');section.innerHTML=Array.from({length:200},()=>'<button>Save</button>').join('');document.body.append(section)`);
    await until(async () => (await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().translatedNodes', context.executionContextId)) >= baseline + 200);
    await main.evaluate('document.getElementById("remove-probe").remove()');
    await until(async () => (await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__.state().translatedNodes', context.executionContextId)) <= baseline);
  });
  await new Promise(resolve => setTimeout(resolve, 300));

  await check('场景词典按角色应用，界面候选包含语境而不收集隐藏或受保护内容',async()=>{
    const tree=await main.send('Page.getFrameTree'),ctx=await main.send('Page.createIsolatedWorld',{frameId:tree.frameTree.frame.id,worldName:'GRAVITYBOX-localization-v1'});
    await override({'@ui:/fixture|button|Open resource':'打开资源','@ui:/fixture|heading|Open resource':'资源开放状态'});
    await main.evaluate(`(()=>{const el=document.createElement('section');el.id='context-test';el.innerHTML='<button id="ctx-button">Open resource</button><h2 id="ctx-heading">Open resource</h2><button id="ctx-new">Inspect dynamic widget</button><button style="display:none">Hidden private widget</button><div data-message-id="private"><button>Private account content</button></div>';document.body.prepend(el)})()`);
    await until(async()=>await text(main,'#ctx-button')==='打开资源');await main.evaluate('window.scrollTo(0,0)');assert.equal(await text(main,'#ctx-heading'),'资源开放状态');
    const rows=await until(async()=>{const list=await collectUntranslatedFull(main,ctx.executionContextId);if(list.some(r=>r.key==='Inspect dynamic widget'))return list;},8000,'ctx Inspect dynamic widget');const row=rows.find(r=>r.key==='Inspect dynamic widget');assert.equal(row.kind,'button');assert.equal(row.route,'/fixture');assert.equal(row.source,'runtime-ui');assert.equal(JSON.stringify(rows).includes('Hidden private'),false);assert.equal(JSON.stringify(rows).includes('Private account'),false);
    await main.evaluate('document.querySelector("#context-test").remove()');await override({});
  });

  await check('P-R2-2: 普通节点移除零全量对账，对话框与组合框移除照常触发对账', async () => {
    const tree = await main.send('Page.getFrameTree');
    const context = await main.send('Page.createIsolatedWorld', {
      frameId: tree.frameTree.frame.id,
      worldName: 'GRAVITYBOX-localization-v1',
    });

    // 1. 普通未翻译节点反复移除不得触发 reconcilePasses 增长
    await main.evaluate(`(() => {
      const host = document.createElement('div');
      host.id = 'pr22-churn-host';
      for (let i = 0; i < 30; i++) {
        const span = document.createElement('span');
        span.textContent = 'ephemeral-chunk-' + i;
        host.appendChild(span);
      }
      document.body.appendChild(host);
    })()`);
    await new Promise((r) => setTimeout(r, 120));
    const beforeChurn = await main.evaluate(
      'globalThis.__GRAVITYBOX_ENGINE_V1__.state().reconcilePasses',
      context.executionContextId,
    );
    await main.evaluate(`(() => {
      const host = document.getElementById('pr22-churn-host');
      while (host?.firstChild) host.firstChild.remove();
      host?.remove();
    })()`);
    await new Promise((r) => setTimeout(r, 180));
    const afterChurn = await main.evaluate(
      'globalThis.__GRAVITYBOX_ENGINE_V1__.state().reconcilePasses',
      context.executionContextId,
    );
    assert.equal(afterChurn, beforeChurn, '普通非上下文敏感 DOM 移除不得触发全量 reconcilePasses');

    // 2. 对话框上下文移除仍触发全量对账
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="pr22-dialog" role="dialog"><p id="pr22-dialog-child">temp</p></div>')`);
    await new Promise((r) => setTimeout(r, 80));
    const beforeDialog = await main.evaluate(
      'globalThis.__GRAVITYBOX_ENGINE_V1__.state().reconcilePasses',
      context.executionContextId,
    );
    await main.evaluate('document.getElementById("pr22-dialog-child")?.remove()');
    await until(
      async () =>
        (await main.evaluate(
          'globalThis.__GRAVITYBOX_ENGINE_V1__.state().reconcilePasses',
          context.executionContextId,
        )) > beforeDialog,
      4000,
      'dialog removal should trigger reconcilePasses',
    );
    await main.evaluate('document.getElementById("pr22-dialog")?.remove()');

    // 3. 移除含 [contenteditable="true"][role="combobox"] 的节点仍触发全量对账
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="pr22-combo-wrap"><div id="pr22-combo" contenteditable="true" role="combobox"></div><p>hint</p></div>')`);
    await new Promise((r) => setTimeout(r, 80));
    const beforeCombo = await main.evaluate(
      'globalThis.__GRAVITYBOX_ENGINE_V1__.state().reconcilePasses',
      context.executionContextId,
    );
    await main.evaluate('document.getElementById("pr22-combo")?.remove()');
    await until(
      async () =>
        (await main.evaluate(
          'globalThis.__GRAVITYBOX_ENGINE_V1__.state().reconcilePasses',
          context.executionContextId,
        )) > beforeCombo,
      4000,
      'combobox removal should trigger reconcilePasses',
    );
    await main.evaluate('document.getElementById("pr22-combo-wrap")?.remove()');
  });
}
