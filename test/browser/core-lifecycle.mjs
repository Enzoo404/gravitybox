import assert from 'node:assert/strict';
import { CDP } from '../../dist/cdp.js';

export async function runCoreLifecycleChecks(ctx) {
  const {
    main, origin, port, check, until, command, text, status, documentReady, normalizePage, browserCommand,
  } = ctx;

  await check('纯 HUD 模式不篡改宿主界面文案且独立挂载 HUD', async () => {
    const tree = await main.send('Page.getFrameTree');
    const world = await main.send('Page.createIsolatedWorld', {
      frameId: tree.frameTree.frame.id,
      worldName: 'GRAVITYBOX-hud-v1',
    });
    await until(
      async () =>
        (await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.active === true', world.executionContextId)) === true,
      8000,
      'hud active',
    );
    assert.equal(await text(main, '#settings'), 'Settings');
    assert.equal(await main.evaluate('globalThis.__GRAVITYBOX_ENGINE_V1__', world.executionContextId), undefined);
  });

  await check('开关 HUD 与全局语言切换实时生效，不产生残留错误', async () => {
    const tree = await main.send('Page.getFrameTree');
    const world = await main.send('Page.createIsolatedWorld', {
      frameId: tree.frameTree.frame.id,
      worldName: 'GRAVITYBOX-hud-v1',
    });
    assert.equal((await command({ command: 'language_set', language: 'en' })).ok, true);
    await until(
      async () =>
        (await main.evaluate(
          'globalThis.__GRAVITYBOX_HUD_V1__?.manager?.languageMode === "en"',
          world.executionContextId,
        )) === true,
      8000,
      'hud locale en',
    );
    assert.equal((await command({ command: 'hud_set', enabled: false })).ok, true);
    await until(
      async () =>
        (await main.evaluate('Boolean(globalThis.__GRAVITYBOX_HUD_V1__?.active)', world.executionContextId)) === false,
      8000,
      'hud disabled',
    );
    assert.equal((await command({ command: 'hud_set', enabled: true })).ok, true);
    assert.equal((await command({ command: 'language_set', language: 'zh-Hans' })).ok, true);
    await until(
      async () =>
        (await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.active === true', world.executionContextId)) === true,
      8000,
      'hud restored',
    );
    assert.deepEqual((await status()).errors, []);
  });

  await check('第二窗口自动连接并独立挂载 HUD', async () => {
    const target = await browserCommand('Target.createTarget', { url: `${origin}/fixture` });
    const page = await until(async () =>
      (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((p) => p.id === target.targetId),
    );
    ctx.second = new CDP(page.webSocketDebuggerUrl);
    await ctx.second.connect();
    await normalizePage(ctx.second);
    await documentReady(ctx.second);
    await until(async () => (await status()).windows === 2);
  });

  await check('未知页面不注入，返回受支持页面后恢复连接', async () => {
    await main.send('Page.navigate', { url: `${origin}/external` });
    await until(async () => (await status()).windows === 1);
    assert.equal(await main.evaluate('document.querySelector("button").textContent'), 'Settings');
    await main.send('Page.navigate', { url: `${origin}/fixture` });
    await until(async () => (await status()).windows === 2);
  });
}

export async function runExitCheck(ctx) {
  const { main, chrome, check, until, command } = ctx;
  const { finalStatus } = await ctx.captureMetrics();
  await check('退出助手卸载 HUD 且不退出浏览器', async () => {
    await command('stop');
    await until(async () => ctx.backend.exitCode === 0);
    const tree = await main.send('Page.getFrameTree');
    const isolated = await main.send('Page.createIsolatedWorld', {
      frameId: tree.frameTree.frame.id,
      worldName: 'GRAVITYBOX-hud-v1',
    });
    const hudActive = await main.evaluate(
      'Boolean(globalThis.__GRAVITYBOX_HUD_V1__?.active)',
      isolated.executionContextId,
    );
    assert.equal(hudActive, false, JSON.stringify({ hudActive, finalStatus }));
    assert.equal(chrome.exitCode, null);
  });
}
