import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ProtobufWriter as HudWriter } from '../../dist/protobuf.js';

export async function runHudIsolationChecks(ctx) {
  const {
    main, temp, check, until, command, text,
  } = ctx;
  await check('真实 HUD binding→Worker SQLite→分栏投递；同会话双栏、A→B→A 与英文独立运行', async () => {
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    const directory = join(temp, 'gemini', 'antigravity', 'conversations');
    await mkdir(directory, { recursive: true });
    const metadata = input => Buffer.concat([
      HudWriter.encodeLengthDelimited(1, HudWriter.encodeVarintField(1, 100)),
      HudWriter.encodeLengthDelimited(7, HudWriter.encodeVarintField(1, 102)),
      HudWriter.encodeLengthDelimited(9, Buffer.concat([HudWriter.encodeVarintField(2, input), HudWriter.encodeVarintField(3, 50)])),
    ]);
    for (let i = 0; i < ids.length; i++) {
      const db = new DatabaseSync(join(directory, `${ids[i]}.db`));
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
      db.prepare('INSERT INTO steps VALUES(0,14,3,NULL)').run();
      db.prepare('INSERT INTO steps VALUES(1,15,3,?)').run(metadata(100 + i * 100));
      db.close();
    }
    const tree = await main.send('Page.getFrameTree');
    const worldCtx = await main.send('Page.createIsolatedWorld', {
      frameId: tree.frameTree.frame.id,
      worldName: 'GRAVITYBOX-hud-v1',
    });
    await main.evaluate(`document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(
      ids.map((id, i) => `<div id="binding-pane-${i}" data-testid="conversation-view" data-cascade-id="${id}" style="position:fixed;top:30px;left:${i * 470}px;width:450px;background:white"><div data-testid="agent-input-box"><div class="surface-composer" style="height:50px"><button data-testid="model-selector-trigger" aria-label="Select model, current: Gemini 3.8 Flash">Gemini 3.8 Flash</button></div></div></div>`).join('')
    )})`);
    const values = () => main.evaluate(
      `(() => [...globalThis.__GRAVITYBOX_HUD_V1__.manager.instances.values()].map(i => ({ slot:i.paneSlotId, revision:i.sessionRevision, conversation:i.currentConvId, tokens:i.lastMetrics.tokens.totalTokens, availability:i.lastMetrics.availability })))()`,
      worldCtx.executionContextId
    );
    await until(async () => {
      const rows = await values();
      return rows.length === 2 && rows[0].tokens === 150 && rows[1].tokens === 250;
    });
    const original = await values();
    assert.notEqual(original[0].slot, original[1].slot);
    assert.equal(await text(main, '#binding-pane-0 [data-testid="model-selector-trigger"]'), 'Gemini 3.8 Flash');

    // A -> B
    await main.evaluate(`document.querySelector('#binding-pane-0').setAttribute('data-cascade-id', '${ids[1]}')`);
    await until(async () => {
      const rows = await values();
      return rows.length === 2 && rows.every(r => r.conversation === ids[1] && r.tokens === 250);
    });

    // B -> A（刷新数据并递增 sessionRevision）
    const db = new DatabaseSync(join(directory, `${ids[0]}.db`));
    db.prepare('UPDATE steps SET metadata=? WHERE idx=1').run(metadata(101));
    db.close();
    await main.evaluate(`document.querySelector('#binding-pane-0').setAttribute('data-cascade-id', '${ids[0]}')`);
    await until(async () => {
      const rows = await values();
      return rows[0]?.conversation === ids[0] && rows[0].tokens === 151;
    });
    const returned = await values();
    assert.equal(returned[0].slot, original[0].slot);
    assert.ok(returned[0].revision > original[0].revision);
    assert.equal(returned[1].tokens, 250);

    // 切换全局语言为英文：HUD 立即切换英文且零汉字残留
    await command({ command: 'language_set', language: 'en' });
    await until(async () => await main.evaluate(`globalThis.__GRAVITYBOX_HUD_V1__?.manager?.state().languageMode === 'en'`, worldCtx.executionContextId));
    await until(async () => {
      const rows = await values();
      return rows.length === 2 && rows[0].tokens === 151;
    });
    assert.equal(await text(main, '#settings'), 'Settings');
    assert.equal(await main.evaluate(`globalThis.__GRAVITYBOX_HUD_V1__.manager.languageMode`, worldCtx.executionContextId), 'en');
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
    assert.equal(enHudAudit.texts.some(t => /[\u3400-\u9fff]/.test(t)), false, JSON.stringify(enHudAudit));

    // 中等宽度紧凑布局下缓存命中数字保持可见
    await main.evaluate(`(() => {
      const pane0 = document.querySelector('#binding-pane-0');
      if (pane0) pane0.style.width = '480px';
    })()`);
    await main.evaluate(`globalThis.__GRAVITYBOX_HUD_V1__?.reconcileMounts?.()`, worldCtx.executionContextId);
    await until(async () => await main.evaluate(`(() => {
      const host = document.querySelector('#binding-pane-0 #__gravitybox_hud_host__') || document.querySelector('#__gravitybox_hud_host__');
      const root = host?.shadowRoot?.querySelector('#hud-toolbar');
      const cacheVal = host?.shadowRoot?.querySelector('#hud-txt-tokens .hud-cache-val');
      if (!root?.classList.contains('is-mid-compact') || !cacheVal) return false;
      const cs = getComputedStyle(cacheVal);
      return cs.display !== 'none' && cacheVal.offsetWidth > 0 && cacheVal.textContent.trim().length > 0;
    })()`));

    await main.evaluate(`document.querySelector('#binding-pane-0').remove();document.querySelector('#binding-pane-1').remove()`);
    await command({ command: 'language_set', language: 'zh-Hans' });
    await until(async () => await main.evaluate(`globalThis.__GRAVITYBOX_HUD_V1__?.manager?.state().languageMode === 'zh'`, worldCtx.executionContextId));
  });
}
