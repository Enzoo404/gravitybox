import assert from 'node:assert/strict';

export async function runHudLayoutChecks(ctx) {
  const {
    main, state, origin, port, temp, root, chrome,
    initialDictionaryVersion,
    check, until, command, text, status, override,
    documentReady, normalizePage, openIsolatedPage, collectUntranslatedFull, browserCommand,
  } = ctx;
  await check('HUD 独立挂载不覆盖输入区、窄屏单行、向上弹出及输入框零焦点争夺', async () => {
    await main.send('Page.bringToFront');
    await main.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    try {
    const tree = await main.send('Page.getFrameTree');
    const ctx = await main.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'GRAVITYBOX-localization-v1' });
    await main.evaluate(`(() => {
      const convView = document.createElement('div');
      convView.id = 'hud-e2e-fixture';
      convView.setAttribute('data-testid', 'conversation-view');
      convView.setAttribute('data-cascade-id', 'cascade-e2e');
      convView.setAttribute('data-conversation-id', '4ec6348d-0f58-49db-8aed-6f67dbb78f5d');
      convView.style.cssText = 'position:relative;display:flex;flex-direction:column;width:640px;margin:20px auto;';
      convView.innerHTML = '<div id="hud-e2e-msg-wrap" style="position:relative;height:180px;"><button id="hud-e2e-scroll-btn" type="button" aria-label="滚动到底部" style="position:absolute;left:180px;bottom:24px;width:40px;height:40px;z-index:20;border-radius:20px;">↓</button><button id="hud-e2e-stop-prop-btn" type="button" style="position:absolute;right:10px;top:10px;">Outside</button></div><div style="position:relative;z-index:10;display:flex;flex-direction:column;width:100%;"><div data-testid="agent-input-box" id="hud-e2e-box" style="display:flex;flex-direction:column;width:100%;"><div class="surface-composer" id="hud-e2e-composer" style="height:82px;border-radius:21px;"><div id="hud-e2e-editor" contenteditable="true" aria-label="Message input">Draft text</div><button data-testid="model-selector-trigger" data-model-id="gemini-4-argon">Gemini 4 Argon</button></div></div></div>';
      document.body.appendChild(convView);
      document.querySelector('#hud-e2e-stop-prop-btn').addEventListener('pointerdown', (e) => e.stopPropagation());
    })()`);
    await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.reconcileMounts()', ctx.executionContextId);
    await until(async () => await main.evaluate('!!document.querySelector("#__gravitybox_hud_host__")'));

    // 1. 验证 HUD 紧随输入框并占据独立空间，避免覆盖输入区域。
    const layoutInfo = await main.evaluate(`(() => {
      const composer = document.querySelector('#hud-e2e-composer');
      const host = document.querySelector('#__gravitybox_hud_host__');
      const cRect = composer.getBoundingClientRect();
      const hRect = host.getBoundingClientRect();
      return {
        isSiblingAfter: composer.nextElementSibling === host,
        gapTop: Math.round(hRect.top - cRect.bottom),
        hostHeight: Math.round(hRect.height),
        elevation: Math.round(hRect.bottom - cRect.bottom),
        protectedAttr: host.getAttribute('data-gravitybox-protect')
      };
    })()`);
    assert.equal(layoutInfo.isSiblingAfter, true);
    assert.ok(layoutInfo.gapTop >= 0);
    assert.ok(layoutInfo.hostHeight > 0);
    assert.ok(layoutInfo.elevation >= layoutInfo.hostHeight);
    assert.equal(layoutInfo.protectedAttr, 'true');

    // 2. 注入实测基准指标并验证 3 胶囊与向上展开 Popover
    await until(async () => {
      await main.evaluate(`(() => {
        const inst = [...globalThis.__GRAVITYBOX_HUD_V1__.manager.instances.values()][0];
        return globalThis.__gravityboxUpdateHudMetrics({
        conversationId: '4ec6348d-0f58-49db-8aed-6f67dbb78f5d',
        sessionRevision: inst.getSessionRevision(),
        metricsSequence: Math.max(Date.now() + 10_000_000, (inst.lastMetricsSequence || 0) + 1),
        updatedAt: Date.now(),
        isStreaming: false,
        session: {
          turns: 1,
          steps: 142,
          modelDurationSeconds: 3959.126,
          modelDurationFormatted: '1小时5分59秒',
          modelDurationFormattedEn: '1h5m59s',
          toolDurationSeconds: 751,
          toolDurationFormatted: '12分31秒',
          toolDurationFormattedEn: '12m31s',
          averageTtftSeconds: 19.7,
          averageTtftFormatted: '19.7 秒',
          averageTtftFormattedEn: '19.7s',
          outputTps: 90.126,
          outputTpsFormatted: '90.13 tok/s',
          latestStepOutputTps: 107.142,
          latestStepOutputTpsFormatted: '107.14 tok/s',
          latestStepTtftSeconds: 2.345,
          latestStepTtftFormatted: '2.35 秒',
          latestStepTtftFormattedEn: '2.35s',
          currentTurnOutputTps: 98.456,
          currentTurnOutputTpsFormatted: '98.46 tok/s',
          currentTurnTimedSamples: 3,
          currentTurnDurationSeconds: 18.4,
          currentTurnDurationFormatted: '18秒',
          currentTurnDurationFormattedEn: '18s',
          currentTurnDurationCompactZh: '本轮 18s',
          currentTurnDurationCompactEn: 'Turn 18s',
          currentTurnModelDurationSeconds: 14.2,
          currentTurnToolDurationSeconds: 4.2
        },
        tokens: {
          totalTokens: 58593793,
          totalTokensCompact: '58.6M tok',
          totalTokensFormatted: '58,593,793 tok',
          cacheHitRate: 0.9665,
          cacheHitRateFormatted: '97%',
          uncachedInputTokens: 1961501,
          uncachedInputFormatted: '1,961,501 tok',
          cachedReadTokens: 56526799,
          cachedReadFormatted: '56,526,799 tok',
          outputTokens: 105493,
          outputFormatted: '105,493 tok',
          estimatedCostUsd: 0.184,
          estimatedCostFormatted: '~$0.18',
          cacheSavedUsd: 1.024,
          cacheSavedFormatted: '~$1.02'
        },
        context: {
          modelId: 'gemini-4-argon',
          modelDisplayName: 'Gemini 4 Argon',
          usedTokens: 672000,
          usedTokensCompact: '~672K',
          capacityTokens: 1048576,
          capacityTokensCompact: '1M',
          usedRatio: 0.6408,
          usedRatioFormatted: '64%',
          breakdown: {
            systemTokens: 1900,
            systemTokensCompact: '~1.9K',
            systemRatio: 0.181,
            toolTokens: 7600,
            toolTokensCompact: '~7.6K',
            toolRatio: 0.725,
            messageTokens: 662500,
            messageTokensCompact: '~662K',
            messageRatio: 63.181
          }
        }
      }); })()`, ctx.executionContextId);
      const txt = await main.evaluate(`document.querySelector('#__gravitybox_hud_host__')?.shadowRoot?.querySelector('#hud-txt-session')?.textContent.replace(/\\s+/g, ' ').trim()`);
      return txt === '1 轮 · 本轮 18s · 90 tok/s';
    });

    const rendered = await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      const caps = [...sr.querySelectorAll('.capsule')];
      return {
        c1: sr.querySelector('#hud-txt-session').textContent.replace(/\\s+/g, ' ').trim(),
        c2: sr.querySelector('#hud-txt-tokens').textContent.replace(/\\s+/g, ' ').trim(),
        c3: sr.querySelector('#hud-txt-context').textContent.trim(),
        sameRow: caps.every(c => c.offsetTop === caps[0].offsetTop),
      };
    })()`);
    assert.equal(rendered.c1, '1 轮 · 本轮 18s · 90 tok/s');
    assert.equal(rendered.c2, '58.6M tok · 缓存命中 97%');
    assert.equal(rendered.c3, '64%');
    assert.equal(rendered.sameRow, true);
    const precision = await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      return {
        speed: sr.querySelector('#val-tps').textContent,
        latestTtft: sr.querySelector('#val-ttft-latest').textContent,
        latestSpeed: sr.querySelector('#val-tps-latest').textContent,
        hasDashedDivider: Boolean(sr.querySelector('#hud-popover-session .hud-popover-divider-dashed')),
        hasTokensDashedDivider: Boolean(sr.querySelector('#hud-popover-tokens .hud-popover-divider-dashed')),
        turnDuration: sr.querySelector('#val-turn-dur').textContent,
        duration: sr.querySelector('#val-model-dur').textContent,
        toolDuration: sr.querySelector('#val-tool-dur').textContent,
        ttft: sr.querySelector('#val-ttft').textContent,
        cache: sr.querySelector('#val-cache-hit').textContent,
        tokensBadge: sr.querySelector('#pop-tokens-badge').textContent,
        cachedRead: sr.querySelector('#val-cached-read').textContent,
        outputTok: sr.querySelector('#val-output-tok').textContent,
        estCost: sr.querySelector('#val-est-cost').textContent,
        cacheSaved: sr.querySelector('#val-cache-saved').textContent,
        context: sr.querySelector('#pop-ctx-pct').textContent,
        ctxCapacity: sr.querySelector('#pop-ctx-capacity').textContent,
        segMsgExists: Boolean(sr.querySelector('#seg-msg')),
        lblSegSysHasDot: Boolean(sr.querySelector('#lbl-seg-sys')?.closest('.hud-popover-label')?.querySelector('.hud-legend-dot')),
        lblSegToolHasDot: Boolean(sr.querySelector('#lbl-seg-tool')?.closest('.hud-popover-label')?.querySelector('.hud-legend-dot')),
        lblSegMsgHasDot: Boolean(sr.querySelector('#lbl-seg-msg')?.closest('.hud-popover-label')?.querySelector('.hud-legend-dot')),
      };
    })()`);
    assert.equal(precision.speed, '90.1 tok/s');
    assert.equal(precision.latestTtft, '2.35 秒');
    assert.equal(precision.latestSpeed, '107 tok/s');
    assert.equal(precision.segMsgExists, true);
    assert.equal(precision.lblSegSysHasDot, true);
    assert.equal(precision.lblSegToolHasDot, true);
    assert.equal(precision.lblSegMsgHasDot, false, '#lbl-seg-msg 旁不得显示误导性绿色圆点');
    assert.equal(precision.hasDashedDivider, true);
    assert.equal(precision.hasTokensDashedDivider, true);
    assert.equal(precision.turnDuration, '18秒');
    assert.equal(precision.duration, '1小时5分59秒');
    assert.equal(precision.toolDuration, '12分31秒');
    assert.equal(precision.ttft, '19.7 秒');
    assert.equal(precision.cache, '96.7%');
    assert.equal(precision.tokensBadge, '58.6M tok');
    assert.equal(precision.cachedRead, '56.5M tok');
    assert.equal(precision.outputTok, '105K tok');
    assert.equal(precision.estCost, '~$0.18');
    assert.equal(precision.cacheSaved, '~$1.02');
    assert.equal(precision.context, '64.1%');
    assert.equal(precision.ctxCapacity, '672K / 1.05M');

    // 3. 验证输入框焦点零争夺与向上展开 Popover
    const focusAndPopover = await main.evaluate(`(() => {
      const editor = document.querySelector('#hud-e2e-editor');
      editor.focus();
      const host = document.querySelector('#__gravitybox_hud_host__');
      const sr = host.shadowRoot;
      const cap1 = sr.querySelector('.capsule-session');
      const capDot = cap1.querySelector('.hud-status-dot');
      const idleCollapsedDotColor = getComputedStyle(capDot).backgroundColor;
      const mdEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      cap1.dispatchEvent(mdEvt);
      cap1.click();
      const pop1 = sr.querySelector('#hud-popover-session');
      const popDot = pop1.querySelector('.hud-status-dot');
      const idleActiveDotColor = getComputedStyle(capDot).backgroundColor;
      const idlePopoverDotColor = getComputedStyle(popDot).backgroundColor;
      const popRect = pop1.getBoundingClientRect();
      const capRect = cap1.getBoundingClientRect();
      const scrollBtn = document.querySelector('#hud-e2e-scroll-btn');
      const btnRect = scrollBtn.getBoundingClientRect();
      const overlapX = Math.max(popRect.left + 4, Math.min(popRect.right - 4, btnRect.left + btnRect.width / 2));
      const overlapY = Math.max(popRect.top + 4, Math.min(popRect.bottom - 4, btnRect.top + btnRect.height / 2));
      const topHit = document.elementFromPoint(overlapX, overlapY);
      return {
        defaultPrevented: mdEvt.defaultPrevented,
        editorStillFocused: document.activeElement === editor,
        popoverVisible: !pop1.hasAttribute('hidden'),
        isUpward: popRect.bottom <= capRect.top,
        outerOverflow: getComputedStyle(pop1).overflow,
        topLayerAboveZ20Button: topHit === host,
        idleCollapsedDotColor,
        idleActiveDotColor,
        idlePopoverDotColor
      };
    })()`);
    assert.equal(focusAndPopover.defaultPrevented, true, 'mousedown 必须阻止默认行为以防输入框失焦');
    assert.equal(focusAndPopover.editorStillFocused, true, '点击胶囊后输入框必须保持焦点');
    assert.equal(focusAndPopover.popoverVisible, true);
    assert.equal(focusAndPopover.isUpward, true, 'Popover 必须向上展开');
    assert.equal(focusAndPopover.outerOverflow, 'visible', 'Popover 外层必须为 overflow:visible 防止裁切底部小三角');
    assert.equal(focusAndPopover.topLayerAboveZ20Button, true, 'Popover 必须通过 Top Layer 位于 z-index:20 回到底部悬浮按钮之上，绝不被遮挡');
    assert.equal(focusAndPopover.idleActiveDotColor, focusAndPopover.idleCollapsedDotColor, '空闲时点击展开卡片小圆点必须保持灰色不变蓝');
    assert.equal(focusAndPopover.idlePopoverDotColor, focusAndPopover.idleCollapsedDotColor, '空闲时展开卡片内标题圆点也必须保持灰色');

    // 3a. 验证三态圆点：模型思考/输出常亮蓝色 -> 脚本执行蓝色呼吸 -> 两者停止灰色
    await main.evaluate(`(() => {
      const box = document.querySelector('#hud-e2e-composer');
      const cancelBtn = document.createElement('button');
      cancelBtn.id = 'hud-e2e-cancel-btn';
      cancelBtn.setAttribute('data-testid', 'input-cancel-button');
      cancelBtn.setAttribute('aria-label', 'Cancel (⌃C)');
      box.appendChild(cancelBtn);
    })()`);
    await until(async () => await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      return sr.querySelector('.capsule-session').classList.contains('is-generating') &&
        getComputedStyle(sr.querySelector('.capsule-session .hud-status-dot')).backgroundColor === 'rgb(49, 134, 255)';
    })()`));
    const generatingDotState = await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      const capStyle = getComputedStyle(sr.querySelector('.capsule-session .hud-status-dot'));
      const popStyle = getComputedStyle(sr.querySelector('#hud-popover-session .hud-status-dot'));
      return {
        capDot: capStyle.backgroundColor,
        popDot: popStyle.backgroundColor,
        capAnim: capStyle.animationName,
        popAnim: popStyle.animationName,
      };
    })()`);
    assert.equal(generatingDotState.capDot, 'rgb(49, 134, 255)', '模型思考/输出时胶囊圆点必须显示常亮蓝色');
    assert.equal(generatingDotState.popDot, 'rgb(49, 134, 255)', '模型思考/输出时展开卡片圆点同步为常亮蓝色');
    assert.equal(generatingDotState.capAnim, 'none', '模型本身思考/输出时圆点保持常亮不呼吸');
    assert.equal(generatingDotState.popAnim, 'none', '展开卡片圆点在模型思考/输出时保持常亮不呼吸');

    await main.evaluate(`(() => {
      const wrap = document.querySelector('#hud-e2e-msg-wrap');
      const scriptIndicator = document.createElement('span');
      scriptIndicator.id = 'hud-e2e-script-running';
      scriptIndicator.className = 'animate-shimmer-text';
      scriptIndicator.textContent = 'Running npm test';
      wrap.appendChild(scriptIndicator);
    })()`);
    try {
      await until(async () => await main.evaluate(`(() => {
        const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
        return sr.querySelector('.capsule-session').classList.contains('is-executing') &&
          getComputedStyle(sr.querySelector('.capsule-session .hud-status-dot')).animationName === 'hud-breathe-dot';
      })()`));
    } catch (error) {
      const diag = await main.evaluate(`(() => {
        const sr = document.querySelector('#__gravitybox_hud_host__')?.shadowRoot;
        const cap = sr?.querySelector('.capsule-session');
        const dot = cap?.querySelector('.hud-status-dot');
        return {
          className: cap?.className || null,
          dotAnim: dot ? getComputedStyle(dot).animationName : null,
          dotBg: dot ? getComputedStyle(dot).backgroundColor : null,
          reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
          hidden: document.hidden,
        };
      })()`).catch(() => null);
      throw new Error(`${error.message} [diag=${JSON.stringify(diag)}]`);
    }
    const executingDotState = await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      const capStyle = getComputedStyle(sr.querySelector('.capsule-session .hud-status-dot'));
      const popStyle = getComputedStyle(sr.querySelector('#hud-popover-session .hud-status-dot'));
      return {
        capAnim: capStyle.animationName,
        popAnim: popStyle.animationName,
      };
    })()`);
    assert.equal(executingDotState.capAnim, 'hud-breathe-dot', '模型暂停且脚本执行时胶囊圆点必须呈蓝色呼吸');
    assert.equal(executingDotState.popAnim, 'hud-breathe-dot', '模型暂停且脚本执行时展开卡片圆点同步呈蓝色呼吸');

    // 移除 Cancel 按钮后即使工具 shimmer 与 .codicon-loading 仍存在，小圆点也必须立即回到灰色静止
    await main.evaluate(`(() => {
      document.querySelector('#hud-e2e-cancel-btn').remove();
      const wrap = document.querySelector('#hud-e2e-msg-wrap');
      const codicon = document.createElement('span');
      codicon.id = 'hud-e2e-stale-codicon';
      codicon.className = 'codicon-loading';
      wrap.appendChild(codicon);
    })()`);
    await until(async () => await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      return !sr.querySelector('.capsule-session').classList.contains('is-streaming') &&
        getComputedStyle(sr.querySelector('.capsule-session .hud-status-dot')).animationName === 'none' &&
        getComputedStyle(sr.querySelector('.capsule-session .hud-status-dot')).backgroundColor === 'rgb(113, 113, 122)';
    })()`));
    await main.evaluate(`(() => {
      document.querySelector('#hud-e2e-script-running')?.remove();
      document.querySelector('#hud-e2e-stale-codicon')?.remove();
    })()`);

    // 3b. 验证外部控件 stopPropagation() 的 pointerdown 仍能经捕获阶段自动关闭已固定 Popover
    const dismissedByStopPropOutside = await main.evaluate(`(() => {
      const outsideBtn = document.querySelector('#hud-e2e-stop-prop-btn');
      outsideBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }));
      const pop1 = document.querySelector('#__gravitybox_hud_host__').shadowRoot.querySelector('#hud-popover-session');
      return pop1.hasAttribute('hidden');
    })()`);
    assert.equal(dismissedByStopPropOutside, true, '外部调用 stopPropagation 的 pointerdown 仍须在捕获阶段关闭 Popover');

    // 4. 验证 < 360px 窄屏分栏自动切换 .is-ultra-compact 且保持单行
    await main.evaluate(`document.querySelector('#hud-e2e-fixture').style.width = '340px'`);
    await until(async () => await main.evaluate(`document.querySelector('#__gravitybox_hud_host__').shadowRoot.querySelector('.hud-container').classList.contains('is-ultra-compact')`));
    const ultraCompactInfo = await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      const caps = [...sr.querySelectorAll('.capsule')];
      return {
        turnsDisplay: getComputedStyle(sr.querySelector('.hud-turns')).display,
        turnDotDisplay: getComputedStyle(sr.querySelector('.hud-turn-dot')).display,
        speedDisplay: getComputedStyle(sr.querySelector('.hud-speed')).display,
        cacheDisplay: getComputedStyle(sr.querySelector('.hud-tok-cache')).display,
        sameRow: caps.every(c => c.offsetTop === caps[0].offsetTop)
      };
    })()`);
    assert.equal(ultraCompactInfo.turnsDisplay, 'none');
    assert.equal(ultraCompactInfo.turnDotDisplay, 'none');
    assert.equal(ultraCompactInfo.speedDisplay, 'none');
    assert.equal(ultraCompactInfo.cacheDisplay, 'none');
    assert.equal(ultraCompactInfo.sameRow, true);

    // 5. 验证单色渐深蓝进度条与 1 实心品牌蓝 / 2 实心琥珀 / 3+ 实心正红压缩徽章渲染（含深/浅色统一纯白数字）
    const pushTier = async (compactionCount, usedRatio) => {
      await main.evaluate(`(() => {
        const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
        const inst = mgr ? [...mgr.instances.values()][0] : null;
        if (!inst || !inst.lastMetrics) return;
        mgr.dispatchMetrics({
          ...inst.lastMetrics,
          conversationId: inst.getCurrentConvId(),
          sessionRevision: inst.getSessionRevision(),
          metricsSequence: Math.max(Date.now() + 10_000_000, (inst.lastMetricsSequence || 0) + 1),
          updatedAt: Date.now(),
          availability: 'ready',
          session: { ...inst.lastMetrics.session, compactionCount: ${compactionCount} },
          context: {
            ...inst.lastMetrics.context,
            hasUsageData: true,
            usedTokens: Math.round(${usedRatio} * 1000000),
            usedRatio: ${usedRatio},
            isFallbackCapacity: false,
          },
        });
      })()`, ctx.executionContextId);
      return await main.evaluate(`(() => {
        const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
        const badge = sr.querySelector('#hud-compaction-badge');
        const fill = sr.querySelector('#hud-meter-fill');
        const bStyle = getComputedStyle(badge);
        return {
          hidden: badge.hasAttribute('hidden'),
          tier: badge.getAttribute('data-compaction-tier'),
          bgImage: bStyle.backgroundImage,
          bgColor: bStyle.backgroundColor,
          fgColor: bStyle.color,
          meterFill: fill.getAttribute('fill'),
        };
      })()`);
    };

    const tier1 = await pushTier(1, 0.15);
    const tier2 = await pushTier(2, 0.55);
    const tier3 = await pushTier(3, 0.92);
    assert.equal(tier1.hidden, false);
    assert.equal(tier1.tier, 'low');
    assert.equal(tier1.bgImage, 'none');
    assert.equal(tier1.bgColor, 'rgb(29, 100, 216)', '浅色模式下 1 次压缩徽章应使用 WCAG AA 深品牌蓝 #1D64D8');
    assert.equal(tier1.fgColor, 'rgb(255, 255, 255)', '浅色模式下 1 次压缩徽章数字必须为纯白');
    assert.equal(tier2.tier, 'warn');
    assert.ok(tier2.bgImage.includes('linear-gradient'), '2 次压缩应使用实心琥珀渐变');
    assert.equal(tier2.fgColor, 'rgb(255, 255, 255)', '浅色模式下 2 次压缩徽章数字必须为纯白');
    assert.equal(tier3.tier, 'danger');
    assert.ok(tier3.bgImage.includes('linear-gradient'), '3+ 次压缩应使用实心正红渐变');
    assert.equal(tier3.fgColor, 'rgb(255, 255, 255)', '浅色模式下 3+ 次压缩徽章数字必须为纯白');
    assert.notEqual(tier2.bgImage, tier3.bgImage, '2 次琥珀与 3+ 次正红渐变样式必须清晰区分');
    assert.notEqual(tier1.meterFill, tier3.meterFill, '进度条颜色应随占比加深');
    assert.match(tier3.meterFill, /^rgb\(/, '92% 仍保持单色渐深蓝 rgb() 而非跳变红/黄');
    const [rLow] = tier1.meterFill.match(/\d+/g).map(Number);
    const [rHigh, , bHigh] = tier3.meterFill.match(/\d+/g).map(Number);
    assert.ok(rLow > rHigh && bHigh > rHigh, '92% 时蓝色分量占优且比 15% 更深沉');

    await main.evaluate(`(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.querySelector('#__gravitybox_hud_host__')?.setAttribute('data-theme', 'dark');
    })()`);
    try {
      await pushTier(1, 0.15);
      await until(async () => {
        const cur = await main.evaluate(`(() => {
          const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
          const bStyle = getComputedStyle(sr.querySelector('#hud-compaction-badge'));
          return { bgColor: bStyle.backgroundColor, fgColor: bStyle.color };
        })()`);
        return cur.bgColor === 'rgb(29, 100, 216)' && cur.fgColor === 'rgb(255, 255, 255)';
      }, 2000, 'dark tier 1 badge transition');
      await pushTier(2, 0.55);
      await until(async () => {
        const cur = await main.evaluate(`(() => {
          const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
          const bStyle = getComputedStyle(sr.querySelector('#hud-compaction-badge'));
          return { bgImage: bStyle.backgroundImage, fgColor: bStyle.color };
        })()`);
        return cur.bgImage.includes('linear-gradient') && cur.fgColor === 'rgb(255, 255, 255)';
      }, 2000, 'dark tier 2 badge transition');
      await pushTier(3, 0.92);
      await until(async () => {
        const cur = await main.evaluate(`(() => {
          const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
          const bStyle = getComputedStyle(sr.querySelector('#hud-compaction-badge'));
          return { bgImage: bStyle.backgroundImage, fgColor: bStyle.color };
        })()`);
        return cur.bgImage.includes('linear-gradient') && cur.fgColor === 'rgb(255, 255, 255)';
      }, 2000, 'dark tier 3 badge transition');
    } finally {
      await main.evaluate(`(() => {
        document.documentElement.removeAttribute('data-theme');
        document.querySelector('#__gravitybox_hud_host__')?.removeAttribute('data-theme');
      })()`).catch(() => {});
    }

    // 6. 恢复 640px 宽分栏并验证 Orchestrator 双模型常驻短标、紧凑 7px 留白与真实 DOM 阶段对照渲染
    await main.evaluate(`document.querySelector('#hud-e2e-fixture').style.width = '640px'`);
    await until(async () => await main.evaluate(`!document.querySelector('#__gravitybox_hud_host__').shadowRoot.querySelector('.hud-container').classList.contains('is-ultra-compact')`));
    await main.evaluate(`(() => {
      const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
      const inst = mgr ? [...mgr.instances.values()][0] : null;
      if (!inst) return;
      mgr.dispatchMetrics({
        conversationId: inst.getCurrentConvId(),
        sessionRevision: inst.getSessionRevision(),
        metricsSequence: Math.max(Date.now() + 10_000_000, (inst.lastMetricsSequence || 0) + 1),
        updatedAt: Date.now(),
        availability: 'ready',
        isStreaming: false,
        session: { turns: 3, steps: 20, compactionCount: 0, modelDurationSeconds: 10, toolDurationSeconds: 5, averageTtftSeconds: 1.2, outputTps: 80, outputTpsFormatted: '80 tok/s', currentTurnDurationSeconds: 5, currentTurnDurationCompactZh: '本轮 5s' },
        tokens: { totalTokens: 1000000, totalTokensCompact: '1M tok', cacheHitRate: 0.9, cacheHitRateFormatted: '90%' },
        context: {
          hasUsageData: true,
          modelId: 'gemini-4-hydrogen',
          modelDisplayName: 'Gemini 4 Hydrogen (Orchestrator)',
          modelShortLabel: 'Hydrogen',
          modelCompactLabel: 'H',
          isMultiModel: true,
          isOrchestrator: true,
          usedTokens: 468000,
          usedTokensCompact: '468K',
          peakContextTokens: 468000,
          capacityTokens: 512000,
          capacityTokensCompact: '512K',
          isFallbackCapacity: false,
          usedRatio: 468000 / 512000,
          usedRatioFormatted: '91.4%',
          breakdown: { cachedContextTokens: 465000, cachedContextRatio: 90.8, uncachedContextTokens: 3000, uncachedContextRatio: 0.6, latestOutputTokens: 3730 },
          modelStages: [
            { slotKey: 'orchestrator:carbon', role: 'planner', modelId: 'gemini-4-carbon', modelDisplayName: 'Orchestrator (Carbon)', shortLabel: 'Carbon', compactLabel: 'C', hasUsageData: true, isActive: false, usedTokens: 462000, peakContextTokens: 462000, capacityTokens: 512000, isFallbackCapacity: false, usedRatio: 462000 / 512000, usedRatioFormatted: '90.2%' },
            { slotKey: 'orchestrator:hydrogen', role: 'executor', modelId: 'gemini-4-hydrogen', modelDisplayName: 'Gemini 4 Hydrogen (Orchestrator)', shortLabel: 'Hydrogen', compactLabel: 'H', hasUsageData: true, isActive: true, usedTokens: 468000, peakContextTokens: 468000, capacityTokens: 512000, isFallbackCapacity: false, usedRatio: 468000 / 512000, usedRatioFormatted: '91.4%' }
          ]
        }
      });
    })()`, ctx.executionContextId);
    const dualBrowserCheck = await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      const capCtx = sr.querySelector('.capsule-context');
      const caps = [...sr.querySelectorAll('.capsule')];
      const cs = getComputedStyle(capCtx);
      const stageItems = [...sr.querySelectorAll('#hud-ctx-stages-list .hud-stage-item')];
      return {
        sameRow: caps.every(c => c.offsetTop === caps[0].offsetTop),
        paddingLeft: cs.paddingLeft,
        paddingRight: cs.paddingRight,
        tagVisible: !sr.querySelector('#hud-ctx-model-tag').hasAttribute('hidden'),
        fullDisplay: getComputedStyle(sr.querySelector('#hud-ctx-model-full')).display,
        shortDisplay: getComputedStyle(sr.querySelector('#hud-ctx-model-short')).display,
        fullTag: sr.querySelector('#hud-ctx-model-full').textContent.trim(),
        ctxPct: sr.querySelector('#hud-txt-context').textContent.trim(),
        popPrefix: sr.querySelector('#pop-ctx-prefix').textContent,
        popRole: sr.querySelector('#pop-ctx-role')?.textContent,
        popRoleVisible: !sr.querySelector('#pop-ctx-role')?.hasAttribute('hidden'),
        stagesTitle: sr.querySelector('#lbl-ctx-stages')?.textContent,
        stageCount: stageItems.length,
        stageTexts: stageItems.map(el => el.textContent.replace(/\\s+/g, ' ').trim()),
      };
    })()`);
    assert.equal(dualBrowserCheck.sameRow, true, '双模型短标加入后三胶囊仍应严格保持同一行');
    assert.equal(dualBrowserCheck.paddingLeft, '7px');
    assert.equal(dualBrowserCheck.paddingRight, '7px');
    assert.equal(dualBrowserCheck.tagVisible, true);
    assert.notEqual(dualBrowserCheck.fullDisplay, 'none');
    assert.equal(dualBrowserCheck.shortDisplay, 'none');
    assert.equal(dualBrowserCheck.fullTag, 'Hydrogen');
    assert.equal(dualBrowserCheck.ctxPct, '91%');
    assert.equal(dualBrowserCheck.popPrefix, '当前上下文 · Hydrogen ');
    assert.equal(dualBrowserCheck.popRoleVisible, true);
    assert.equal(dualBrowserCheck.popRole, '执行');
    assert.equal(dualBrowserCheck.stagesTitle, '曾用模型上下文');
    assert.equal(dualBrowserCheck.stageCount, 1, 'Option A 底部列表仅保留非活跃模型');
    assert.match(dualBrowserCheck.stageTexts[0], /Carbon\s*规划.*90\.2% · 462K \/ 512K/);

    // 6a. 单模型常规态（未启用 Orchestrator 且无多模型历史）：上下文卡片自动收窄至 296px，与对话统计/Token 卡片保持一致宽度且零溢出
    await main.evaluate(`(() => {
      const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
      const inst = mgr ? [...mgr.instances.values()][0] : null;
      if (!inst) return;
      mgr.dispatchMetrics({
        conversationId: inst.getCurrentConvId(),
        sessionRevision: inst.getSessionRevision(),
        metricsSequence: Math.max(Date.now() + 9_500_000, (inst.lastMetricsSequence || 0) + 1),
        updatedAt: Date.now(),
        availability: 'ready',
        isStreaming: false,
        session: { turns: 2, steps: 8, compactionCount: 0, modelDurationSeconds: 6, toolDurationSeconds: 2, averageTtftSeconds: 1.0, outputTps: 72, outputTpsFormatted: '72 tok/s', currentTurnDurationSeconds: 4, currentTurnDurationCompactZh: '本轮 4s' },
        tokens: { totalTokens: 115000, totalTokensCompact: '115K tok', cacheHitRate: 0.91, cacheHitRateFormatted: '91%' },
        context: {
          hasUsageData: true,
          modelId: 'gemini-4-neon-high',
          modelDisplayName: 'Gemini 4 Neon (High)',
          modelShortLabel: 'Neon',
          modelCompactLabel: 'N',
          isMultiModel: false,
          isOrchestrator: false,
          usedTokens: 115000,
          usedTokensCompact: '115K',
          peakContextTokens: 115000,
          capacityTokens: 512000,
          capacityTokensCompact: '512K',
          isFallbackCapacity: false,
          usedRatio: 115000 / 512000,
          usedRatioFormatted: '22.4%',
          breakdown: { cachedContextTokens: 105000, cachedContextRatio: 20.5, uncachedContextTokens: 9320, uncachedContextRatio: 1.8, latestOutputTokens: 1350 },
          modelStages: []
        }
      });
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      const popCtx = sr.querySelector('#hud-popover-context');
      if (popCtx.hasAttribute('hidden')) {
        sr.querySelector('.capsule-context').click();
      }
    })()`, ctx.executionContextId);
    await until(async () => await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__')?.shadowRoot;
      const pop = sr?.querySelector('#hud-popover-context');
      if (!pop || pop.hasAttribute('hidden')) return false;
      return Math.round(pop.getBoundingClientRect().width) === 296;
    })()`), 8000, 'single-model context popover compacts to 296px');
    const singleModelCtxLayout = await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      const popCtx = sr.querySelector('#hud-popover-context');
      const popInner = popCtx.querySelector('.hud-popover-inner');
      const prefixRect = sr.querySelector('#pop-ctx-prefix').getBoundingClientRect();
      const capRect = sr.querySelector('#pop-ctx-capacity').getBoundingClientRect();
      return {
        popWidth: Math.round(popCtx.getBoundingClientRect().width),
        popHeight: Math.round(popCtx.getBoundingClientRect().height),
        layoutAttr: popCtx.getAttribute('data-layout-width'),
        innerOverflowX: popInner.scrollWidth > popInner.clientWidth + 1,
        headerSingleLine: Math.abs(prefixRect.top - capRect.top) < 6 && capRect.left >= prefixRect.right - 0.5,
        stepCacheVisible: !sr.querySelector('#row-ctx-step-cache').hasAttribute('hidden'),
        stepCacheVal: sr.querySelector('#val-ctx-step-cache').textContent.trim(),
        compactionsVisible: !sr.querySelector('#row-ctx-compactions').hasAttribute('hidden'),
        compactionsVal: sr.querySelector('#val-ctx-compactions').textContent.trim(),
        summaryDividerPresent: Boolean(sr.querySelector('#divider-ctx-summary')),
        modelRowVisible: !sr.querySelector('#row-ctx-model').hasAttribute('hidden'),
        modelVal: sr.querySelector('#val-ctx-model').textContent.trim(),
      };
    })()`);
    assert.equal(singleModelCtxLayout.popWidth, 296, '未启用 Orchestrator 的单模型上下文弹窗应收窄为 296px');
    assert.ok(singleModelCtxLayout.popHeight >= 205, `单模型上下文弹窗应与对话统计/Token 卡片保持接近高度，实际 ${singleModelCtxLayout.popHeight}px`);
    assert.equal(singleModelCtxLayout.layoutAttr, 'compact');
    assert.equal(singleModelCtxLayout.innerOverflowX, false, '296px 单模型上下文弹窗不得横向溢出');
    assert.equal(singleModelCtxLayout.headerSingleLine, true, '296px 单模型上下文弹窗顶部应单行对齐无重叠');
    assert.equal(singleModelCtxLayout.stepCacheVisible, true);
    assert.equal(singleModelCtxLayout.stepCacheVal, '91.3%');
    assert.equal(singleModelCtxLayout.compactionsVisible, true);
    assert.equal(singleModelCtxLayout.compactionsVal, '0 次');
    assert.equal(singleModelCtxLayout.summaryDividerPresent, true);
    assert.equal(singleModelCtxLayout.modelRowVisible, true);
    assert.equal(singleModelCtxLayout.modelVal, 'Gemini 4 Neon (High)');

    // 6b. 344px 上下文卡片真实布局校验：验证顶部单行防折行（标题与容量徽章同一行）、微胶囊角色标、统一“曾用模型上下文”单列表与长模型名下压缩徽章防裁切
    const checkLongStageLayout = async ({ activeDisplayName, activeShortLabel, activeCompactLabel = 'H', activeRole = 'executor', nonActiveDisplayName }) => {
      await main.evaluate(`(() => {
        const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
        const inst = mgr ? [...mgr.instances.values()][0] : null;
        if (!inst) return;
        mgr.dispatchMetrics({
          conversationId: inst.getCurrentConvId(),
          sessionRevision: inst.getSessionRevision(),
          metricsSequence: Math.max(Date.now() + 10_000_000, (inst.lastMetricsSequence || 0) + 1),
          updatedAt: Date.now(),
          availability: 'ready',
          isStreaming: false,
          session: { turns: 4, steps: 22, compactionCount: 0, modelDurationSeconds: 10, toolDurationSeconds: 5, averageTtftSeconds: 1.2, outputTps: 80, outputTpsFormatted: '80 tok/s', currentTurnDurationSeconds: 5, currentTurnDurationCompactZh: '本轮 5s' },
          tokens: { totalTokens: 1200000, totalTokensCompact: '1.2M tok', cacheHitRate: 0.9, cacheHitRateFormatted: '90%' },
          context: {
            hasUsageData: true,
            modelId: 'gemini-4-carbon',
            modelDisplayName: ${JSON.stringify(activeDisplayName)},
            modelShortLabel: ${JSON.stringify(activeShortLabel)},
            modelCompactLabel: ${JSON.stringify(activeCompactLabel)},
            isMultiModel: true,
            isOrchestrator: true,
            usedTokens: 256000,
            usedTokensCompact: '256K',
            peakContextTokens: 256000,
            capacityTokens: 512000,
            capacityTokensCompact: '512K',
            isFallbackCapacity: false,
            usedRatio: 0.5,
            usedRatioFormatted: '50%',
            breakdown: { cachedContextTokens: 250000, cachedContextRatio: 48.8, uncachedContextTokens: 6000, uncachedContextRatio: 1.2, latestOutputTokens: 1200 },
            modelStages: [
              { slotKey: 'orchestrator:carbon', role: ${JSON.stringify(activeRole)}, section: 'primary', modelId: 'gemini-4-carbon', modelDisplayName: ${JSON.stringify(activeDisplayName)}, shortLabel: ${JSON.stringify(activeShortLabel)}, compactLabel: ${JSON.stringify(activeCompactLabel)}, hasUsageData: true, isActive: true, usedTokens: 256000, peakContextTokens: 256000, capacityTokens: 512000, isFallbackCapacity: false, usedRatio: 0.5, usedRatioFormatted: '50%' },
              { slotKey: 'orchestrator:executor_pending', role: 'executor', section: 'primary', modelId: 'pending', modelDisplayName: '', shortLabel: '', compactLabel: '', hasUsageData: false, isActive: false, usedTokens: 0, peakContextTokens: 0, capacityTokens: 512000, isFallbackCapacity: false, usedRatio: 0, usedRatioFormatted: '0%' },
              { slotKey: 'model:gemini-4-hydrogen', role: 'executor', section: 'primary', modelId: 'gemini-4-hydrogen', modelDisplayName: ${JSON.stringify(nonActiveDisplayName)}, shortLabel: ${JSON.stringify(nonActiveDisplayName)}, compactLabel: 'H', hasUsageData: true, isActive: false, compactionCount: 2, usedTokens: 468000, peakContextTokens: 468000, capacityTokens: 512000, isFallbackCapacity: false, usedRatio: 468000 / 512000, usedRatioFormatted: '91.4%' }
            ]
          }
        });
        const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
        const popCtx = sr.querySelector('#hud-popover-context');
        if (popCtx.hasAttribute('hidden')) {
          sr.querySelector('.capsule-context').click();
        }
      })()`, ctx.executionContextId);
      await until(async () => await main.evaluate(`(() => {
        const sr = document.querySelector('#__gravitybox_hud_host__')?.shadowRoot;
        const pop = sr?.querySelector('#hud-popover-context');
        const stageLabel = sr?.querySelector('#hud-ctx-stages-list .hud-stage-item:not(.is-pending) .hud-stage-label');
        if (!pop || pop.hasAttribute('hidden') || !stageLabel) return false;
        return Math.round(pop.getBoundingClientRect().width) === 344;
      })()`));
      return await main.evaluate(`(() => {
        const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
        const popCtx = sr.querySelector('#hud-popover-context');
        const popInner = popCtx.querySelector('.hud-popover-inner');
        const titleEl = popCtx.querySelector('.hud-popover-title');
        const prefixEl = sr.querySelector('#pop-ctx-prefix');
        const roleEl = sr.querySelector('#pop-ctx-role');
        const pctEl = sr.querySelector('#pop-ctx-pct');
        const capEl = sr.querySelector('#pop-ctx-capacity');
        const targetItem = sr.querySelector('#hud-ctx-stages-list .hud-stage-item:not(.is-pending)');
        const nameEl = targetItem?.querySelector('.hud-stage-name');
        const labelEl = targetItem?.querySelector('.hud-stage-label');
        const itemRoleEl = targetItem?.querySelector('.hud-role-badge');
        const compEl = targetItem?.querySelector('.hud-stage-compaction');
        const valEl = targetItem?.querySelector('.hud-stage-val');
        const historyTitle = sr.querySelector('#hud-ctx-stages-list .hud-ctx-history-title');
        const pendingItem = sr.querySelector('#hud-ctx-stages-list .hud-stage-item.is-pending');
        const popRect = popCtx.getBoundingClientRect();
        const innerRect = popInner.getBoundingClientRect();
        const titleRect = titleEl.getBoundingClientRect();
        const prefixRect = prefixEl.getBoundingClientRect();
        const roleRect = roleEl && !roleEl.hasAttribute('hidden') ? roleEl.getBoundingClientRect() : null;
        const pctRect = pctEl.getBoundingClientRect();
        const capRect = capEl.getBoundingClientRect();
        const nameRect = nameEl.getBoundingClientRect();
        const compRect = compEl ? compEl.getBoundingClientRect() : null;
        const valRect = valEl.getBoundingClientRect();
        const overlaps = (a, b) => !(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5);
        return {
          popWidth: Math.round(popRect.width),
          innerOverflowX: popInner.scrollWidth > popInner.clientWidth,
          popPrefix: prefixEl.textContent,
          popRoleText: roleEl?.textContent ?? '',
          popRoleVisible: Boolean(roleEl && !roleEl.hasAttribute('hidden')),
          headerSingleLine: Math.abs(titleRect.top - capRect.top) < 8 && Math.abs(prefixRect.top - capRect.top) < 8,
          headerZeroOverlap: !overlaps(prefixRect, pctRect) && !overlaps(prefixRect, capRect) && !overlaps(pctRect, capRect) && (!roleRect || (!overlaps(prefixRect, roleRect) && !overlaps(roleRect, pctRect) && !overlaps(roleRect, capRect))),
          headerInsideBounds:
            prefixRect.left >= innerRect.left - 0.5 &&
            prefixRect.right <= innerRect.right + 0.5 &&
            (!roleRect || roleRect.right <= innerRect.right + 0.5) &&
            pctRect.right <= innerRect.right + 0.5 &&
            capRect.right <= innerRect.right + 0.5,
          stagesTitle: sr.querySelector('#lbl-ctx-stages')?.textContent,
          historyTitle: historyTitle ? historyTitle.textContent : null,
          activeInListCount: sr.querySelectorAll('#hud-ctx-stages-list .hud-stage-item.is-active').length,
          stageCount: sr.querySelectorAll('#hud-ctx-stages-list .hud-stage-item').length,
          pendingText: pendingItem?.textContent.replace(/\\s+/g, ' ').trim(),
          labelText: labelEl?.textContent,
          itemRoleText: itemRoleEl?.textContent ?? '',
          compText: compEl?.textContent,
          compWidth: compRect?.width ?? 0,
          compRight: compRect?.right ?? 0,
          nameRight: nameRect.right,
          valLeft: valRect.left,
        };
      })()`);
    };

    const layoutStd = await checkLongStageLayout({
      activeDisplayName: 'Orchestrator (Carbon)',
      activeShortLabel: 'Carbon',
      activeCompactLabel: 'C',
      activeRole: 'planner',
      nonActiveDisplayName: 'Hydrogen (High)',
    });
    assert.equal(layoutStd.popWidth, 344);
    assert.equal(layoutStd.innerOverflowX, false, '344px 上下文弹窗不得产生横向滚动条或溢出');
    assert.equal(layoutStd.popPrefix, '当前上下文 · Carbon ');
    assert.equal(layoutStd.popRoleVisible, true);
    assert.equal(layoutStd.popRoleText, '规划');
    assert.equal(layoutStd.headerSingleLine, true, '344px 弹窗顶部标题与容量徽章必须单行对齐不折行');
    assert.equal(layoutStd.headerZeroOverlap, true, '344px 弹窗顶部前缀、角色徽章、百分比与容量徽章不得重叠');
    assert.equal(layoutStd.headerInsideBounds, true, '344px 弹窗顶部元素不得超出内边距边界');
    assert.equal(layoutStd.stagesTitle, '曾用模型上下文');
    assert.equal(layoutStd.historyTitle, null, '统一单列表不应渲染二次 history 标题');
    assert.equal(layoutStd.activeInListCount, 0, 'Option A 底部列表不得包含当前活跃模型');
    assert.equal(layoutStd.stageCount, 2);
    assert.match(layoutStd.pendingText, /执行阶段.*待介入/);
    assert.equal(layoutStd.labelText, 'Hydrogen (High)');
    assert.equal(layoutStd.itemRoleText, '执行');
    assert.equal(layoutStd.compText, '2');
    assert.ok(layoutStd.compWidth > 0 && layoutStd.compWidth <= 20, '阶段压缩数字圆圈徽章必须保持紧凑单圆/小胶囊宽度');
    assert.ok(layoutStd.compRight <= layoutStd.nameRight + 0.5, `压缩徽章不得超出 .hud-stage-name 右边界 (${layoutStd.compRight} <= ${layoutStd.nameRight})`);
    assert.ok(layoutStd.compRight <= layoutStd.valLeft, `压缩徽章不得与右侧数值重叠 (${layoutStd.compRight} <= ${layoutStd.valLeft})`);

    const layoutLong = await checkLongStageLayout({
      activeDisplayName: 'Gemini 4 Very Long Hydrogen Preview (High Thinking)',
      activeShortLabel: 'Very Long Hydrogen Preview',
      activeRole: 'executor',
      nonActiveDisplayName: 'Very Long Hydrogen Preview (High Thinking)',
    });
    assert.equal(layoutLong.popWidth, 344);
    assert.equal(layoutLong.innerOverflowX, false, '长模型名下 344px 上下文弹窗不得横向溢出');
    assert.equal(layoutLong.popPrefix, '当前上下文 · Very Long Hydrogen Preview ');
    assert.equal(layoutLong.popRoleVisible, true);
    assert.equal(layoutLong.popRoleText, '执行');
    assert.equal(layoutLong.headerSingleLine, true, '长模型名下 344px 弹窗顶部仍应单行省略不折行');
    assert.equal(layoutLong.headerZeroOverlap, true, '长模型名下顶部前缀、角色徽章、百分比与容量徽章不得重叠');
    assert.equal(layoutLong.headerInsideBounds, true, '长模型名下顶部元素不得超出内边距边界');
    assert.equal(layoutLong.labelText, 'Very Long Hydrogen Preview (High Thinking)');
    assert.equal(layoutLong.itemRoleText, '执行');
    assert.equal(layoutLong.compText, '2');
    assert.ok(layoutLong.compRight <= layoutLong.nameRight + 0.5, `长模型名下压缩徽章不得被裁切 (${layoutLong.compRight} <= ${layoutLong.nameRight})`);
    assert.ok(layoutLong.compRight <= layoutLong.valLeft, `长模型名下压缩徽章不得与右侧数值重叠 (${layoutLong.compRight} <= ${layoutLong.valLeft})`);

    await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      const popCtx = sr.querySelector('#hud-popover-context');
      if (!popCtx.hasAttribute('hidden')) {
        sr.querySelector('.capsule-context').click();
      }
    })()`);

    // 7. 缩窄至 400px（<= 440px 紧凑态）：验证模型标签自动切换为单字母徽标 H 且不折行
    await main.evaluate(`document.querySelector('#hud-e2e-fixture').style.width = '400px'`);
    await until(async () => await main.evaluate(`document.querySelector('#__gravitybox_hud_host__').shadowRoot.querySelector('.hud-container').classList.contains('is-compact')`));
    const compactTagCheck = await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      const caps = [...sr.querySelectorAll('.capsule')];
      return {
        sameRow: caps.every(c => c.offsetTop === caps[0].offsetTop),
        fullDisplay: getComputedStyle(sr.querySelector('#hud-ctx-model-full')).display,
        shortDisplay: getComputedStyle(sr.querySelector('#hud-ctx-model-short')).display,
        shortText: sr.querySelector('#hud-ctx-model-short').textContent.trim(),
      };
    })()`);
    assert.equal(compactTagCheck.sameRow, true, '紧凑分栏下缩为单字母徽标后三胶囊仍应保持同行');
    assert.equal(compactTagCheck.fullDisplay, 'none');
    assert.notEqual(compactTagCheck.shortDisplay, 'none');
    assert.equal(compactTagCheck.shortText, 'H');

    // 8. Orchestrator 切回未压缩 Planner (Neon=0次, Hydrogen=2次) 时：常驻胶囊隐藏压缩徽标，对话统计弹窗显示会话总计「共 2 次」
    await main.evaluate(`document.querySelector('#hud-e2e-fixture').style.width = '560px'`);
    await main.evaluate(`(() => {
      const mgr = globalThis.__GRAVITYBOX_HUD_V1__?.manager;
      const inst = mgr ? [...mgr.instances.values()][0] : null;
      if (!inst) return;
      mgr.dispatchMetrics({
        conversationId: inst.getCurrentConvId(),
        sessionRevision: inst.getSessionRevision(),
        metricsSequence: Math.max(Date.now() + 20_000_000, (inst.lastMetricsSequence || 0) + 1),
        updatedAt: Date.now(),
        availability: 'ready',
        isStreaming: false,
        session: { turns: 6, steps: 28, compactionCount: 2, modelDurationSeconds: 150, toolDurationSeconds: 30, averageTtftSeconds: 1.1, outputTps: 105, outputTpsFormatted: '105 tok/s', currentTurnDurationSeconds: 180, currentTurnDurationCompactZh: '本轮 3m' },
        tokens: { totalTokens: 85300000, totalTokensCompact: '85.3M tok', cacheHitRate: 0.92, cacheHitRateFormatted: '92%' },
        context: {
          hasUsageData: true,
          modelId: 'gemini-4-neon',
          modelDisplayName: 'Orchestrator (Neon)',
          modelShortLabel: 'Neon',
          modelCompactLabel: 'N',
          isMultiModel: true,
          isOrchestrator: true,
          activeModelCompactionCount: 0,
          usedTokens: 344000,
          usedTokensCompact: '344K',
          peakContextTokens: 486000,
          capacityTokens: 512000,
          capacityTokensCompact: '512K',
          isFallbackCapacity: false,
          usedRatio: 344000 / 512000,
          usedRatioFormatted: '67.1%',
          breakdown: { cachedContextTokens: 339000, cachedContextRatio: 66.2, uncachedContextTokens: 5010, uncachedContextRatio: 0.98, latestOutputTokens: 366 },
          modelStages: [
            { slotKey: 'orchestrator:neon', role: 'planner', section: 'primary', modelId: 'gemini-4-neon', modelDisplayName: 'Orchestrator (Neon)', shortLabel: 'Neon', compactLabel: 'N', hasUsageData: true, isActive: true, usedTokens: 344000, peakContextTokens: 486000, capacityTokens: 512000, isFallbackCapacity: false, usedRatio: 344000 / 512000, usedRatioFormatted: '67.1%' },
            { slotKey: 'orchestrator:hydrogen', role: 'executor', section: 'primary', modelId: 'gemini-4-hydrogen', modelDisplayName: 'Gemini 4 Hydrogen (Orchestrator)', shortLabel: 'Hydrogen', compactLabel: 'H', hasUsageData: true, isActive: false, compactionCount: 2, usedTokens: 183000, peakContextTokens: 183000, capacityTokens: 512000, isFallbackCapacity: false, usedRatio: 183000 / 512000, usedRatioFormatted: '35.7%' }
          ]
        }
      });
    })()`, ctx.executionContextId);
    await until(async () => await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__')?.shadowRoot;
      return sr?.querySelector('#hud-ctx-model-full')?.textContent.trim() === 'Neon';
    })()`));
    const orchIsolationCheck = await main.evaluate(`(() => {
      const sr = document.querySelector('#__gravitybox_hud_host__').shadowRoot;
      sr.querySelector('.capsule-session').click();
      const popSession = sr.querySelector('#hud-popover-session');
      const popSessionRect = popSession.getBoundingClientRect();
      const out = {
        modelLabel: sr.querySelector('#hud-ctx-model-full')?.textContent.trim(),
        badgeHidden: sr.querySelector('#hud-compaction-badge')?.hasAttribute('hidden'),
        hasCompClass: sr.querySelector('.capsule-context')?.classList.contains('has-compaction'),
        sessionCompRowExists: Boolean(sr.querySelector('#row-session-compactions')),
        popSessionWidth: Math.round(popSessionRect.width),
        peakText: sr.querySelector('#val-ctx-peak')?.textContent.trim(),
      };
      if (!popSession.hasAttribute('hidden')) sr.querySelector('.capsule-session').click();
      return out;
    })()`);
    assert.equal(orchIsolationCheck.modelLabel, 'Neon');
    assert.equal(orchIsolationCheck.badgeHidden, true, 'Neon 未压缩时常驻胶囊不得显示 Hydrogen 的压缩徽标');
    assert.equal(orchIsolationCheck.hasCompClass, false);
    assert.equal(orchIsolationCheck.sessionCompRowExists, false, '对话统计弹窗不应包含上下文压缩行');
    assert.equal(orchIsolationCheck.popSessionWidth, 296);
    assert.equal(orchIsolationCheck.peakText.includes('已压缩'), false);

    await main.evaluate('document.querySelector("#hud-e2e-fixture").remove()');
    await main.evaluate('globalThis.__GRAVITYBOX_HUD_V1__?.reconcileMounts()', ctx.executionContextId);
    } finally {
      await main.send('Emulation.setEmulatedMedia', { features: [] }).catch(() => {});
    }
  });
}
