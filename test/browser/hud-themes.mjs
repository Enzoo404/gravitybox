import assert from 'node:assert/strict';

export async function runHudThemesChecks(ctx) {
  const {
    main, state, origin, port, temp, root, chrome,
    initialDictionaryVersion,
    check, until, command, text, status, override,
    documentReady, normalizePage, openIsolatedPage, collectUntranslatedFull, browserCommand,
  } = ctx;
  await check('HR-02 & HR-10 (CE-13): 真实 Chromium Shadow DOM 分栏防遮挡与 html.dark + body.theme-light 显式浅色 CSS 覆写', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      document.querySelector('#hr02-split-fixture')?.remove();
      document.body.insertAdjacentHTML('beforeend',
        '<div id="hr02-split-fixture" data-split-root="true" style="position:fixed;left:0;top:0;width:1020px;height:700px;display:flex;z-index:9999;background:#fff">' +
          '<div id="hr02-left-pane" data-testid="conversation-view" data-cascade-id="66666666-6666-4666-8666-666666666666" style="width:380px;height:700px;display:flex;flex-direction:column;justify-content:flex-end;box-sizing:border-box;">' +
            '<div data-testid="agent-input-box"><div class="surface-composer" style="width:100%;height:40px;"></div></div>' +
          '</div>' +
          '<div id="hr02-right-pane" style="width:640px;height:700px;background:#f4f4f6;"></div>' +
        '</div>'
      );
    })()`);
    try {
      await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.reconcileMounts?.()', ctx.executionContextId);
      await until(async () => await main.evaluate('Boolean(document.querySelector("#hr02-left-pane #__gravitybox_hud_host__")?.shadowRoot)', ctx.executionContextId), 5000, 'hr02 hud mounted');
      const popGeom = await main.evaluate(`(() => {
        const host = document.querySelector('#hr02-left-pane #__gravitybox_hud_host__');
        const btn = host?.shadowRoot?.querySelector('.capsule-context');
        if (!btn) return null;
        btn.click();
        const pop = host.shadowRoot.querySelector('#hud-popover-context');
        const pr = pop.getBoundingClientRect();
        const lr = document.querySelector('#hr02-left-pane').getBoundingClientRect();
        return { hidden: pop.hasAttribute('hidden'), popLeft: pr.left, popRight: pr.right, paneLeft: lr.left, paneRight: lr.right };
      })()`, ctx.executionContextId);
      assert.ok(popGeom && !popGeom.hidden && popGeom.popRight <= popGeom.paneRight - 10, `真实 Shadow DOM Popover 必须夹紧在左栏内: ${JSON.stringify(popGeom)}`);

      // HR-10 (CE-13): html.dark + body.theme-light 真实 Chromium 计算样式必须为浅色而非深色 #16171B
      const themeColors = await main.evaluate(`(() => {
        document.documentElement.classList.add('dark');
        document.body.classList.add('theme-light');
        const host = document.querySelector('#hr02-left-pane #__gravitybox_hud_host__');
        const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
        const inst = mgr ? [...mgr.instances.values()].find((i) => i.host === host) : null;
        inst?.syncTheme();
        const pop = host.shadowRoot.querySelector('#hud-popover-context');
        const cs = getComputedStyle(pop);
        return { dataTheme: host.getAttribute('data-theme'), popBg: cs.backgroundColor, popColor: cs.color };
      })()`, ctx.executionContextId);
      assert.equal(themeColors.dataTheme, 'light', 'html.dark + body.theme-light 下宿主必须显式设置 data-theme="light"');
      assert.match(themeColors.popBg, /^rgba?\(255,\s*255,\s*255/, `CE-13 后置 :host([data-theme="light"]) 必须压过 :host-context(html.dark)，实得 ${themeColors.popBg}`);
    } finally {
      await main.evaluate(`(() => {
        document.documentElement.classList.remove('dark');
        document.body.classList.remove('theme-light');
        document.querySelector('#hr02-split-fixture')?.remove();
      })()`).catch(() => {});
      await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.reconcileMounts?.()', ctx.executionContextId).catch(() => {});
    }
  });
  await check('HR-10-THEME: 真实 Chromium 多主题 CSS 变量联动（Light/Solarized/Tokyo Night）、极性/半透明/对比度守卫与实时回退', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      document.querySelector('#hr10-theme-fixture')?.remove();
      document.body.insertAdjacentHTML('beforeend',
        '<div id="hr10-theme-fixture" data-testid="conversation-view" data-cascade-id="77777777-7777-4777-8777-777777777777" style="position:fixed;left:20px;bottom:20px;width:520px;height:360px;display:flex;flex-direction:column;justify-content:flex-end;z-index:9999;background:var(--background, #fff)">' +
          '<div data-testid="agent-input-box"><div class="surface-composer" style="width:100%;height:42px;"></div></div>' +
        '</div>'
      );
    })()`);
    try {
      await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.reconcileMounts?.()', ctx.executionContextId);
      await until(async () => await main.evaluate('Boolean(document.querySelector("#hr10-theme-fixture #__gravitybox_hud_host__")?.shadowRoot)', ctx.executionContextId), 5000, 'hr10 theme hud mounted');
      const runCase = async (setupJs) => main.evaluate(`(() => {
        ${setupJs}
        const host = document.querySelector('#hr10-theme-fixture #__gravitybox_hud_host__');
        const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
        const inst = mgr ? [...mgr.instances.values()].find((i) => i.host === host) : null;
        inst?.syncTheme();
        const pop = host.shadowRoot.querySelector('#hud-popover-tokens');
        if (pop.hasAttribute('hidden')) {
          host.shadowRoot.querySelector('.capsule-tokens')?.click();
        }
        const dock = host.shadowRoot.querySelector('.hud-dock-surface');
        const cs = getComputedStyle(pop);
        const dockCs = getComputedStyle(dock);
        const parse = globalThis.__GRAVITYBOX_HUD_INSTANCE__?.parseCssColor;
        return {
          dataTheme: host.getAttribute('data-theme'),
          dataThemeSync: host.getAttribute('data-theme-sync'),
          popBgRaw: cs.backgroundColor,
          popBg: parse ? parse(cs.backgroundColor) : null,
          popColor: parse ? parse(cs.color) : null,
          popBorder: parse ? parse(cs.borderTopColor) : null,
          popShadow: cs.boxShadow,
          dockBg: dockCs.backgroundColor,
        };
      })()`, ctx.executionContextId);

      // 1. Default Light
      const defLight = await runCase(`
        const rs = document.documentElement.style;
        rs.setProperty('--background', '#FFFFFF');
        rs.setProperty('--onyx-raised', '#FFFFFF');
        rs.setProperty('--card', '#FFFFFF');
        rs.setProperty('--card-border', 'rgb(10 10 12 / 0.07)');
        rs.setProperty('--border', 'rgb(10 10 12 / 0.06)');
        rs.setProperty('--foreground', '#0A0A0C');
        rs.setProperty('--secondary-foreground', '#3F3F46');
        rs.setProperty('--muted-foreground', '#71717A');
        document.body.classList.remove('theme-dark', 'dark');
        document.body.classList.add('theme-light');
      `);
      assert.equal(defLight.dataTheme, 'light');
      assert.equal(defLight.dataThemeSync, 'native');
      assert.ok(Math.round(defLight.popBg.r) === 255 && Math.round(defLight.popBg.g) === 255 && Math.round(defLight.popBg.b) === 255);
      assert.ok(Math.round(defLight.popColor.r) === 10 && Math.round(defLight.popColor.g) === 10 && Math.round(defLight.popColor.b) === 12);

      // 2. Solarized Light (Antigravity --background 90% + --onyx-raised 10% 保真混合，不被漂白成纯白)
      const solLight = await runCase(`
        const rs = document.documentElement.style;
        rs.setProperty('--background', '#FAF4E5');
        rs.setProperty('--card', 'color-mix(in srgb, #FAF4E5 30%, #ffffff)');
        rs.setProperty('--onyx-raised', 'color-mix(in srgb, #FAF4E5 30%, #ffffff)');
        rs.setProperty('--card-border', 'color-mix(in srgb, #435155 12%, var(--card))');
        rs.setProperty('--border', 'rgba(0, 0, 0, 0.075)');
        rs.setProperty('--foreground', '#435155');
        rs.setProperty('--secondary-foreground', 'color-mix(in srgb, #435155 78%, #FAF4E5)');
        rs.setProperty('--muted-foreground', 'color-mix(in srgb, #435155 57%, #FAF4E5)');
        document.body.classList.remove('theme-dark', 'dark');
        document.body.classList.add('theme-light');
      `);
      assert.equal(solLight.dataTheme, 'light');
      assert.equal(solLight.dataThemeSync, 'native');
      assert.ok(
        Math.abs(solLight.popBg.r - 250.35) <= 2 &&
          Math.abs(solLight.popBg.g - 244.77) <= 2 &&
          Math.abs(solLight.popBg.b - 230.82) <= 2 &&
          solLight.popBg.b <= 235,
        `Solarized Light 卡片背景应保真跟随暖米色主题，不能被漂白为近纯白，实得 ${solLight.popBgRaw}`
      );
      assert.ok(Math.round(solLight.popColor.r) === 67 && Math.round(solLight.popColor.g) === 81 && Math.round(solLight.popColor.b) === 85);

      // 2b. Catppuccin Latte (柔和冷灰蓝浅色保真联动)
      const catLight = await runCase(`
        const rs = document.documentElement.style;
        rs.setProperty('--background', '#EAECF0');
        rs.setProperty('--card', 'color-mix(in srgb, #EAECF0 30%, #ffffff)');
        rs.setProperty('--onyx-raised', 'color-mix(in srgb, #EAECF0 30%, #ffffff)');
        rs.setProperty('--card-border', 'color-mix(in srgb, #4C4F69 12%, var(--card))');
        rs.setProperty('--border', 'rgba(0, 0, 0, 0.08)');
        rs.setProperty('--foreground', '#4C4F69');
        rs.setProperty('--secondary-foreground', 'color-mix(in srgb, #4C4F69 78%, #EAECF0)');
        rs.setProperty('--muted-foreground', 'color-mix(in srgb, #4C4F69 57%, #EAECF0)');
        document.body.classList.remove('theme-dark', 'dark');
        document.body.classList.add('theme-light');
      `);
      assert.equal(catLight.dataTheme, 'light');
      assert.equal(catLight.dataThemeSync, 'native');
      assert.ok(
        Math.abs(catLight.popBg.r - 235.47) <= 2 &&
          Math.abs(catLight.popBg.g - 237.33) <= 2 &&
          Math.abs(catLight.popBg.b - 241.05) <= 2,
        `Catppuccin Latte 卡片背景应匹配柔和冷灰蓝，实得 ${catLight.popBgRaw}`
      );
      assert.ok(Math.round(catLight.popColor.r) === 76 && Math.round(catLight.popColor.g) === 79 && Math.round(catLight.popColor.b) === 105);

      // 3. Tokyo Night Dark (含深色 1px 顶部内高光)
      const tokyoDark = await runCase(`
        const rs = document.documentElement.style;
        rs.setProperty('--background', '#1A1B26');
        rs.setProperty('--onyx-raised', 'color-mix(in srgb, #ffffff 5.6%, #1A1B26)');
        rs.setProperty('--card', 'color-mix(in srgb, #ffffff 4.8%, #1A1B26)');
        rs.setProperty('--card-border', 'color-mix(in srgb, #A9B1D6 14%, var(--card))');
        rs.setProperty('--border', 'rgba(255, 255, 255, 0.085)');
        rs.setProperty('--foreground', '#A9B1D6');
        rs.setProperty('--secondary-foreground', 'color-mix(in srgb, #A9B1D6 73%, #1A1B26)');
        rs.setProperty('--muted-foreground', 'color-mix(in srgb, #A9B1D6 51%, #1A1B26)');
        document.body.classList.remove('theme-light', 'light');
        document.body.classList.add('theme-dark');
      `);
      assert.equal(tokyoDark.dataTheme, 'dark');
      assert.equal(tokyoDark.dataThemeSync, 'native');
      assert.ok(Math.abs(tokyoDark.popBg.r - 39) <= 2 && Math.abs(tokyoDark.popBg.g - 40) <= 2 && Math.abs(tokyoDark.popBg.b - 50) <= 2, `Tokyo Night Dark 背景应匹配 #272832 近似色，实得 ${tokyoDark.popBgRaw}`);
      assert.ok(Math.round(tokyoDark.popColor.r) === 169 && Math.round(tokyoDark.popColor.g) === 177 && Math.round(tokyoDark.popColor.b) === 214);
      assert.ok(tokyoDark.popShadow.includes('inset'), '深色主题卡片必须包含顶部 1px inset 内高光');

      // 4. Solarized Dark (验证非中性深海青底色卡片可正常通过对比度守卫)
      const solDark = await runCase(`
        const rs = document.documentElement.style;
        rs.setProperty('--background', '#002B36');
        rs.setProperty('--onyx-raised', 'color-mix(in srgb, #ffffff 5.6%, #002B36)');
        rs.setProperty('--card', 'color-mix(in srgb, #ffffff 4.8%, #002B36)');
        rs.setProperty('--card-border', 'color-mix(in srgb, #93A1A1 14%, var(--card))');
        rs.setProperty('--foreground', '#93A1A1');
        rs.removeProperty('--secondary-foreground');
        rs.removeProperty('--muted-foreground');
        document.body.classList.remove('theme-light', 'light');
        document.body.classList.add('theme-dark');
      `);
      assert.equal(solDark.dataTheme, 'dark');
      assert.equal(solDark.dataThemeSync, 'native');
      assert.ok(Math.abs(solDark.popBg.r - 14) <= 2 && Math.abs(solDark.popBg.g - 55) <= 2 && Math.abs(solDark.popBg.b - 65) <= 2, `Solarized Dark 背景应匹配深青抬升面，实得 ${solDark.popBgRaw}`);

      // 5. 极性冲突守卫：html.dark + body.theme-light + 残留深色 --onyx-raised 必须撤销同步并回退纯白
      const conflictGuard = await runCase(`
        const rs = document.documentElement.style;
        rs.setProperty('--onyx-raised', '#15151A');
        rs.setProperty('--foreground', '#FFFFFF');
        document.documentElement.classList.add('dark');
        document.body.classList.remove('theme-dark');
        document.body.classList.add('theme-light');
      `);
      assert.equal(conflictGuard.dataTheme, 'light');
      assert.equal(conflictGuard.dataThemeSync, null);
      assert.ok(Math.round(conflictGuard.popBg.r) === 255 && Math.round(conflictGuard.popBg.g) === 255 && Math.round(conflictGuard.popBg.b) === 255);

      // 6. 半透明与低对比度守卫均自动回退内置安全色板
      const alphaGuard = await runCase(`
        document.documentElement.classList.remove('dark');
        document.body.classList.remove('theme-light');
        document.body.classList.add('theme-dark');
        const rs = document.documentElement.style;
        rs.setProperty('--onyx-raised', 'rgba(22, 23, 27, 0.5)');
        rs.setProperty('--foreground', '#FFFFFF');
      `);
      assert.equal(alphaGuard.dataThemeSync, null);
      assert.ok(Math.round(alphaGuard.popBg.r) === 22 && Math.round(alphaGuard.popBg.g) === 23 && Math.round(alphaGuard.popBg.b) === 27);

      const contrastGuard = await runCase(`
        const rs = document.documentElement.style;
        rs.setProperty('--onyx-raised', '#16171B');
        rs.setProperty('--foreground', '#20222A');
      `);
      assert.equal(contrastGuard.dataThemeSync, null);
      assert.ok(Math.round(contrastGuard.popColor.r) === 244 && Math.round(contrastGuard.popColor.g) === 244 && Math.round(contrastGuard.popColor.b) === 246);

      // 6b. 浅色切换过渡态残留深色 --background + 浅色 --onyx-raised 必须被极性守卫撤销并回退纯白
      const staleLightBgGuard = await runCase(`
        document.documentElement.classList.remove('dark');
        document.body.classList.remove('theme-dark', 'dark');
        document.body.classList.add('theme-light');
        const rs = document.documentElement.style;
        rs.setProperty('--background', '#1A1B26');
        rs.setProperty('--onyx-raised', '#FFFFFF');
        rs.setProperty('--foreground', '#0A0A0C');
      `);
      assert.equal(staleLightBgGuard.dataTheme, 'light');
      assert.equal(staleLightBgGuard.dataThemeSync, null);
      assert.ok(Math.round(staleLightBgGuard.popBg.r) === 255 && Math.round(staleLightBgGuard.popBg.g) === 255 && Math.round(staleLightBgGuard.popBg.b) === 255);

      // 6c. 现代 hsl(...) 定义的低对比度 --muted-foreground 也必须被探针解析并触发对比度守卫回退
      const mutedContrastGuard = await runCase(`
        document.documentElement.classList.add('dark');
        document.body.classList.remove('theme-light');
        document.body.classList.add('theme-dark');
        const rs = document.documentElement.style;
        rs.setProperty('--onyx-raised', '#16171B');
        rs.setProperty('--foreground', '#F4F4F6');
        rs.setProperty('--secondary-foreground', '#B4B8C4');
        rs.setProperty('--muted-foreground', 'hsl(225 10% 14%)');
      `);
      assert.equal(mutedContrastGuard.dataTheme, 'dark');
      assert.equal(mutedContrastGuard.dataThemeSync, null, '低对比度 hsl --muted-foreground 必须触发回退');

      // 7. 清除所有宿主变量后自动退回默认浅色
      const cleared = await runCase(`
        document.documentElement.classList.remove('dark');
        document.body.classList.remove('theme-dark', 'theme-light', 'dark', 'light');
        const rs = document.documentElement.style;
        for (const p of ['--background', '--onyx-raised', '--card', '--card-border', '--border', '--foreground', '--secondary-foreground', '--muted-foreground']) {
          rs.removeProperty(p);
        }
      `);
      assert.equal(cleared.dataTheme, 'light');
      assert.equal(cleared.dataThemeSync, null);
      assert.ok(Math.round(cleared.popBg.r) === 255 && Math.round(cleared.popBg.g) === 255 && Math.round(cleared.popBg.b) === 255);
    } finally {
      await main.evaluate(`(() => {
        document.documentElement.classList.remove('dark');
        document.body.classList.remove('theme-light', 'theme-dark', 'dark', 'light');
        const rs = document.documentElement.style;
        for (const p of ['--background', '--onyx-raised', '--card', '--card-border', '--border', '--foreground', '--secondary-foreground', '--muted-foreground']) {
          rs.removeProperty(p);
        }
        document.querySelector('#hr10-theme-fixture')?.remove();
      })()`).catch(() => {});
      await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.reconcileMounts?.()', ctx.executionContextId).catch(() => {});
    }
  });
  await check('HUD 视觉与交互防回归门禁：窄分栏保核心数字、英文 Cache Hit 空格、WCAG 对比度/主题守卫、焦点环与箭头居中', async () => {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      document.querySelector('#hud-visual-gate-fixture')?.remove();
      document.body.insertAdjacentHTML('beforeend',
        '<div id="hud-visual-gate-fixture" data-testid="conversation-view" data-cascade-id="88888888-8888-4888-8888-888888888888" style="position:fixed;left:40px;bottom:24px;width:620px;height:420px;display:flex;flex-direction:column;justify-content:flex-end;z-index:9999;background:#fff;box-sizing:border-box;">' +
          '<div data-testid="agent-input-box"><div class="surface-composer" style="width:100%;height:44px;"></div></div>' +
        '</div>'
      );
    })()`);
    try {
      await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.reconcileMounts?.()', ctx.executionContextId);
      await until(async () => await main.evaluate('Boolean(document.querySelector("#hud-visual-gate-fixture #__gravitybox_hud_host__")?.shadowRoot)', ctx.executionContextId), 5000, 'hud visual gate mounted');

      const dispatchGateMetrics = async ({ compactionCount = 2, isSubagentRunning = true, runningSubagentCount = 2 } = {}) => {
        await main.evaluate(`(() => {
          const host = document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__');
          const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
          const inst = mgr ? [...mgr.instances.values()].find((i) => i.host === host) : null;
          if (!inst) return;
          mgr.dispatchMetrics({
            conversationId: inst.getCurrentConvId(),
            paneSlotId: inst.paneSlotId,
            sessionRevision: inst.getSessionRevision(),
            metricsSequence: Math.max(Date.now() + 30_000_000, (inst.lastMetricsSequence || 0) + 1),
            updatedAt: Date.now(),
            availability: 'ready',
            isStreaming: true,
            activityPhase: 'executing',
            isSubagentRunning: ${JSON.stringify(isSubagentRunning)},
            runningSubagentCount: ${runningSubagentCount},
            session: {
              turns: 14,
              steps: 68,
              compactionCount: ${compactionCount},
              runningSubagentCount: ${runningSubagentCount},
              subagentCount: ${runningSubagentCount},
              modelDurationSeconds: 112,
              toolDurationSeconds: 48,
              averageTtftSeconds: 1.4,
              outputTps: 118,
              outputTpsFormatted: '118 tok/s',
              currentTurnDurationSeconds: 125,
              currentTurnDurationCompactZh: '本轮 2m',
              currentTurnDurationCompactEn: 'Turn 2m',
            },
            tokens: {
              totalTokens: 58600000,
              totalTokensCompact: '58.6M tok',
              cacheHitRate: 0.96,
              cacheHitRateFormatted: '96%',
              uncachedInputTokens: 2100000,
              cachedReadTokens: 56100000,
              outputTokens: 400000,
            },
            context: {
              hasUsageData: true,
              modelId: 'gemini-4-hydrogen',
              modelDisplayName: 'Gemini 4 Very Long Hydrogen Preview',
              modelShortLabel: 'Very Long Hydrogen Preview',
              modelCompactLabel: 'H',
              isMultiModel: true,
              isOrchestrator: true,
              activeModelCompactionCount: ${compactionCount},
              usedTokens: 430000,
              usedTokensCompact: '430K',
              peakContextTokens: 460000,
              capacityTokens: 512000,
              capacityTokensCompact: '512K',
              isFallbackCapacity: false,
              usedRatio: 430000 / 512000,
              usedRatioFormatted: '84%',
              breakdown: { cachedContextTokens: 410000, cachedContextRatio: 80.1, uncachedContextTokens: 20000, uncachedContextRatio: 3.9, latestOutputTokens: 3200 },
              modelStages: [
                { slotKey: 'orchestrator:carbon', role: 'planner', modelId: 'gemini-4-carbon', modelDisplayName: 'Orchestrator (Carbon)', shortLabel: 'Carbon', compactLabel: 'C', hasUsageData: true, isActive: false, compactionCount: 1, usedTokens: 310000, capacityTokens: 512000, usedRatio: 310000 / 512000, usedRatioFormatted: '60.5%' },
                { slotKey: 'orchestrator:hydrogen', role: 'executor', modelId: 'gemini-4-hydrogen', modelDisplayName: 'Gemini 4 Very Long Hydrogen Preview', shortLabel: 'Very Long Hydrogen Preview', compactLabel: 'H', hasUsageData: true, isActive: true, compactionCount: ${compactionCount}, usedTokens: 430000, capacityTokens: 512000, usedRatio: 430000 / 512000, usedRatioFormatted: '84%' },
              ],
            },
          });
        })()`, ctx.executionContextId);
      };

      await dispatchGateMetrics({ compactionCount: 2 });

      // 门禁 1: 窄分栏（520/440/420/380px）.hud-tok-total 宽度 > 0 且不截断；260px #hud-txt-context 不截断
      for (const w of [520, 440, 420, 380]) {
        await main.evaluate(`(() => {
          const fix = document.querySelector('#hud-visual-gate-fixture');
          fix.style.width = '${w}px';
          const host = fix.querySelector('#__gravitybox_hud_host__');
          const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
          const inst = mgr ? [...mgr.instances.values()].find((i) => i.host === host) : null;
          inst?.handleContainerResize(${w});
        })()`, ctx.executionContextId);
        const narrowMetrics = await main.evaluate(`(() => {
          const sr = document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__').shadowRoot;
          const cap = sr.querySelector('.capsule-tokens');
          const tot = sr.querySelector('.hud-tok-total');
          const cache = sr.querySelector('.hud-tok-cache');
          const r = tot.getBoundingClientRect();
          return {
            w: r.width,
            scrollW: tot.scrollWidth,
            clientW: tot.clientWidth,
            capScrollW: cap.scrollWidth,
            capClientW: cap.clientWidth,
            cacheDisplay: getComputedStyle(cache).display,
          };
        })()`);
        assert.ok(narrowMetrics.w > 0 && narrowMetrics.scrollW <= narrowMetrics.clientW + 0.5, `宽 ${w}px 下 .hud-tok-total 不得归零或截断: ${JSON.stringify(narrowMetrics)}`);
        if (w <= 440) {
          assert.equal(narrowMetrics.cacheDisplay, 'none', `宽 ${w}px 下次要缓存命中段应隐藏以保护核心 Token 总量`);
          assert.ok(narrowMetrics.capScrollW <= narrowMetrics.capClientW + 0.5, `宽 ${w}px 下 .capsule-tokens 外层不得裁切核心 Token 总量: ${JSON.stringify(narrowMetrics)}`);
        }
      }

      await main.evaluate(`(() => {
        const fix = document.querySelector('#hud-visual-gate-fixture');
        fix.style.width = '260px';
        const host = fix.querySelector('#__gravitybox_hud_host__');
        const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
        const inst = mgr ? [...mgr.instances.values()].find((i) => i.host === host) : null;
        inst?.handleContainerResize(260);
      })()`, ctx.executionContextId);
      const microCheck = await main.evaluate(`(() => {
        const sr = document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__').shadowRoot;
        const ctxTxt = sr.querySelector('#hud-txt-context');
        const tag = sr.querySelector('#hud-ctx-model-tag');
        return {
          text: ctxTxt.textContent.trim(),
          scrollW: ctxTxt.scrollWidth,
          clientW: ctxTxt.clientWidth,
          tagDisplay: getComputedStyle(tag).display,
        };
      })()`);
      assert.equal(microCheck.tagDisplay, 'none', '260px 微紧凑态应隐藏模型单字母徽标以保上下文百分比');
      assert.ok(microCheck.scrollW <= microCheck.clientW + 0.5, `260px 下 #hud-txt-context (${microCheck.text}) 不得截断: ${JSON.stringify(microCheck)}`);

      // 门禁 2: 英文模式宽栏 .hud-cache-label white-space 含 pre 且 Range 测量 Cache 与 Hit 间距 >= 2px
      await main.evaluate(`(() => {
        const fix = document.querySelector('#hud-visual-gate-fixture');
        fix.style.width = '620px';
        globalThis.__GRAVITYBOX_HUD_V1__?.setLanguage?.('en');
        const host = fix.querySelector('#__gravitybox_hud_host__');
        const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
        const inst = mgr ? [...mgr.instances.values()].find((i) => i.host === host) : null;
        inst?.handleContainerResize(620);
      })()`, ctx.executionContextId);
      await dispatchGateMetrics({ compactionCount: 2 });
      const cacheSpaceCheck = await main.evaluate(`(() => {
        const sr = document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__').shadowRoot;
        const prefixEl = sr.querySelector('.hud-cache-prefix');
        const labelEl = sr.querySelector('.hud-cache-label');
        const cs = getComputedStyle(labelEl);
        const prefixRect = prefixEl.getBoundingClientRect();
        const textNode = labelEl.firstChild;
        const txt = textNode?.nodeValue || '';
        const hIdx = txt.search(/\\S/);
        const range = document.createRange();
        range.setStart(textNode, Math.max(0, hIdx));
        range.setEnd(textNode, Math.min(txt.length, Math.max(0, hIdx) + 1));
        const hRect = range.getBoundingClientRect();
        return {
          whiteSpace: cs.whiteSpace,
          prefixText: prefixEl.textContent,
          labelText: labelEl.textContent,
          gapPx: +(hRect.left - prefixRect.right).toFixed(2),
        };
      })()`);
      assert.ok(cacheSpaceCheck.whiteSpace.includes('pre'), `英文 .hud-cache-label whiteSpace 必须含 pre: ${JSON.stringify(cacheSpaceCheck)}`);
      assert.ok(cacheSpaceCheck.gapPx >= 2, `英文 Cache 与 Hit 视觉间距必须 >= 2px，避免粘连为 CacheHit: ${JSON.stringify(cacheSpaceCheck)}`);

      // 门禁 3: 压缩徽章 1/2/3 档与浅色子智能体 WCAG 对比度 >= 4.5 + 低对比宿主回退 + OLED 纯黑抬升
      const evalContrastSuite = async () => main.evaluate(`(() => {
        const parseColor = globalThis.__GRAVITYBOX_HUD_INSTANCE__.parseCssColor;
        const contrastRatio = globalThis.__GRAVITYBOX_HUD_INSTANCE__.computeContrastRatio;
        const sr = document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__').shadowRoot;
        const badge = sr.querySelector('#hud-compaction-badge');
        const sub = sr.querySelector('.hud-subagent-tag');
        const bCs = getComputedStyle(badge);
        const fg = parseColor(bCs.color);
        const bgStops = [];
        if (bCs.backgroundImage && bCs.backgroundImage !== 'none') {
          const matches = bCs.backgroundImage.match(/rgba?\\([^)]+\\)/g) || [];
          for (const m of matches) {
            const c = parseColor(m);
            if (c) bgStops.push(c);
          }
        }
        if (bgStops.length === 0) {
          const c = parseColor(bCs.backgroundColor);
          if (c) bgStops.push(c);
        }
        const minBadgeCr = Math.min(...bgStops.map((bg) => contrastRatio(bg, fg)));
        const subCs = getComputedStyle(sub);
        const subFg = parseColor(subCs.color);
        const subCrOnWhite = contrastRatio({ r: 255, g: 255, b: 255, a: 1 }, subFg);
        return { minBadgeCr: +minBadgeCr.toFixed(2), subCrOnWhite: +subCrOnWhite.toFixed(2), tier: badge.getAttribute('data-compaction-tier') };
      })()`, ctx.executionContextId);

      for (const theme of ['light', 'dark']) {
        await main.evaluate(`(() => {
          document.body.classList.remove('theme-light', 'theme-dark');
          document.body.classList.add('theme-${theme}');
          const host = document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__');
          const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
          const inst = mgr ? [...mgr.instances.values()].find((i) => i.host === host) : null;
          inst?.syncTheme();
        })()`, ctx.executionContextId);
        for (const cCount of [1, 2, 3]) {
          await dispatchGateMetrics({ compactionCount: cCount });
          const cr = await evalContrastSuite();
          assert.ok(cr.minBadgeCr >= 4.5, `${theme} 压缩徽章 tier=${cr.tier} 最小对比度必须 >= 4.5: ${JSON.stringify(cr)}`);
          if (theme === 'light' && cCount === 1) {
            assert.ok(cr.subCrOnWhite >= 4.5, `浅色子智能体蓝字对比度必须 >= 4.5: ${JSON.stringify(cr)}`);
          }
        }
      }

      const themeGuardChecks = await main.evaluate(`(() => {
        const rs = document.documentElement.style;
        const host = document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__');
        const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
        const inst = mgr ? [...mgr.instances.values()].find((i) => i.host === host) : null;
        // 低对比浅灰宿主（sec=3.29 < 4.0）必须拒绝 native 同步
        document.body.classList.remove('theme-dark');
        document.body.classList.add('theme-light');
        rs.setProperty('--background', '#F0F0F2');
        rs.setProperty('--onyx-raised', '#EAEAEF');
        rs.setProperty('--card', '#ECECF0');
        rs.setProperty('--foreground', '#6B6B72');
        rs.setProperty('--secondary-foreground', '#83838B');
        rs.setProperty('--muted-foreground', '#9A9AA3');
        inst?.syncTheme();
        const lowContrastSync = host.getAttribute('data-theme-sync');

        // OLED 纯黑宿主（亮度 < 12）必须触发表面抬升 data-theme-oled="true"
        document.body.classList.remove('theme-light');
        document.body.classList.add('theme-dark');
        rs.setProperty('--background', '#000000');
        rs.setProperty('--onyx-raised', '#000000');
        rs.setProperty('--card', '#000000');
        rs.setProperty('--foreground', '#E4E4E7');
        rs.setProperty('--secondary-foreground', '#8B8B94');
        rs.setProperty('--muted-foreground', '#66666E');
        inst?.syncTheme();
        const pop = host.shadowRoot.querySelector('#hud-popover-tokens');
        const parse = globalThis.__GRAVITYBOX_HUD_INSTANCE__.parseCssColor;
        const oledBg = parse(getComputedStyle(pop).backgroundColor);
        const oledAttr = host.getAttribute('data-theme-oled');

        // 恢复浅色
        document.body.classList.remove('theme-dark');
        document.body.classList.add('theme-light');
        for (const p of ['--background', '--onyx-raised', '--card', '--foreground', '--secondary-foreground', '--muted-foreground']) {
          rs.removeProperty(p);
        }
        inst?.syncTheme();
        return { lowContrastSync, oledAttr, oledBg };
      })()`, ctx.executionContextId);
      assert.equal(themeGuardChecks.lowContrastSync, null, '低对比浅灰宿主必须被 evaluateNativeThemeSync 拒绝回退');
      assert.equal(themeGuardChecks.oledAttr, 'true', 'OLED 纯黑深色宿主必须标记 data-theme-oled="true"');
      assert.ok(themeGuardChecks.oledBg && themeGuardChecks.oledBg.r >= 14, `OLED 浮层背景必须抬升脱离纯黑，实得 ${JSON.stringify(themeGuardChecks.oledBg)}`);

      // 门禁 4: .capsule:focus-visible 键盘聚焦具备清晰焦点环且零几何跳动
      const focusCheck = await main.evaluate(`(() => {
        const sr = document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__').shadowRoot;
        const cap = sr.querySelector('.capsule-tokens');
        const before = cap.getBoundingClientRect();
        return { x: before.left, y: before.top, w: before.width, h: before.height };
      })()`);
      await main.evaluate(`document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__').shadowRoot.querySelector('.capsule-session').focus()`);
      await main.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      await main.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      const afterFocus = await until(async () => {
        const cur = await main.evaluate(`(() => {
          const sr = document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__').shadowRoot;
          const cap = sr.querySelector('.capsule-tokens');
          const r = cap.getBoundingClientRect();
          const cs = getComputedStyle(cap);
          return {
            matchesFocusVisible: cap.matches(':focus-visible'),
            boxShadow: cs.boxShadow,
            borderColor: cs.borderTopColor,
            x: r.left, y: r.top, w: r.width, h: r.height,
          };
        })()`);
        if (cur.matchesFocusVisible && (cur.boxShadow.includes('49, 134, 255') || cur.boxShadow.includes('88, 155, 255'))) {
          return cur;
        }
        return null;
      }, 2000, 'capsule focus-visible ring transition');
      assert.equal(afterFocus.matchesFocusVisible, true, 'Tab 键盘聚焦后 .capsule-tokens 必须命中 :focus-visible');
      assert.ok(afterFocus.boxShadow.includes('49, 134, 255') || afterFocus.boxShadow.includes('88, 155, 255'), `:focus-visible 必须呈现品牌蓝焦点环: ${afterFocus.boxShadow}`);
      assert.ok(
        Math.abs(afterFocus.x - focusCheck.x) <= 0.5 &&
        Math.abs(afterFocus.y - focusCheck.y) <= 0.5 &&
        Math.abs(afterFocus.w - focusCheck.w) <= 0.5 &&
        Math.abs(afterFocus.h - focusCheck.h) <= 0.5,
        `键盘聚焦不得引发胶囊几何跳动: before=${JSON.stringify(focusCheck)} after=${JSON.stringify(afterFocus)}`
      );

      // 门禁 5: 未贴边 Popover 小三角中心与触发胶囊中心偏差 <= 0.6px
      const arrowCheck = await main.evaluate(`(() => {
        const sr = document.querySelector('#hud-visual-gate-fixture #__gravitybox_hud_host__').shadowRoot;
        const cap = sr.querySelector('.capsule-tokens');
        cap.click();
        const pop = sr.querySelector('#hud-popover-tokens');
        const arrow = sr.querySelector('#arrow-tokens');
        const cr = cap.getBoundingClientRect();
        const ar = arrow.getBoundingClientRect();
        const pr = pop.getBoundingClientRect();
        const delta = Math.abs((ar.left + ar.right) / 2 - (cr.left + cr.right) / 2);
        if (!pop.hasAttribute('hidden')) cap.click();
        return { delta: +delta.toFixed(2), popLeft: +pr.left.toFixed(2), arrowCenter: +((ar.left + ar.right) / 2).toFixed(2), capCenter: +((cr.left + cr.right) / 2).toFixed(2) };
      })()`);
      assert.ok(arrowCheck.delta <= 0.6, `未贴边 Popover 箭头中心偏差必须 <= 0.6px: ${JSON.stringify(arrowCheck)}`);
    } finally {
      await main.evaluate(`(() => {
        document.body.classList.remove('theme-light', 'theme-dark');
        document.querySelector('#hud-visual-gate-fixture')?.remove();
        globalThis.__GRAVITYBOX_HUD_V1__?.setLanguage?.('zh-Hans');
      })()`, ctx.executionContextId).catch(() => {});
      await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.reconcileMounts?.()', ctx.executionContextId).catch(() => {});
    }
  });
}
