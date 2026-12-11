import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import ts from 'typescript';

import { getActiveLocale, resolveInitialRuntimeLanguage, setActiveLocale } from '../dist/i18n.js';
import { handleLocalizationWriteCommand } from '../dist/ipc/handlers/write-localization.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';
import { CdpHudBridge } from '../dist/hud/hud-bridge.js';
import { pickComposerCandidateFromDom, resolveComposerElementFromDom } from '../runtime/hud-dom-probe.js';
import { renderUnavailableOrRemoteFallback } from '../runtime/hud-templates.js';
import { hudText } from '../runtime/hud-i18n.js';

const rootDir = fileURLToPath(new URL('..', import.meta.url));

async function importTranspiledTs(relPath) {
  const source = await readFile(join(rootDir, relPath), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

test('B06-01: Windows backendRequest 将 ok:false 转为 BackendRequestError，且写操作不误报成功', async () => {
  const tauriSrc = await readFile(join(rootDir, 'windows/app/src/lib/tauri.ts'), 'utf8');
  assert.match(tauriSrc, /export class BackendRequestError extends Error/);
  assert.match(tauriSrc, /export async function backendRequestRaw/);
  assert.match(tauriSrc, /\(res as Record<string, unknown>\)\.ok === false/);
  assert.match(tauriSrc, /throw new BackendRequestError\(message,\s*\{\s*errorCode,\s*payload:\s*rec\s*\}\)/);

  const addModalSrc = await readFile(join(rootDir, 'windows/app/src/sheets/AddAccountModal.tsx'), 'utf8');
  assert.match(addModalSrc, /await backendRequest\(\{\s*command:\s*'account_save_current'\s*\}\)/);
  assert.match(addModalSrc, /command:\s*'account_export_backup'/);
  assert.match(addModalSrc, /if \(res\.ok === false \|\| \(typeof res\.count === 'number' && res\.count <= 0\)\)/);

  const appCtxSrc = await readFile(join(rootDir, 'windows/app/src/context/AppContext.tsx'), 'utf8');
  assert.match(appCtxSrc, /await backendRequestRaw<ReleaseUpdateCheckReply>\(\{\s*command:\s*'release_update_check'/);
  assert.match(appCtxSrc, /await backendRequest<\{\s*message\?: string\s*\}>\(\{\s*command:\s*'account_switch'/);
});

test('B06-02: 隐私遮挡开启时 HUD 桥接与模板绝不泄露邮箱型 SSH 标签，双端统一使用稳定匿名标签', async () => {
  const sensitiveHost = 'alice.smith@example.invalid';
  const bridge = new CdpHudBridge({ privacyMaskAccounts: true });
  try {
    const metrics = bridge.buildRemoteUnbridgedMetrics(
      {
        paneKey: 't1::slot-1',
        targetId: 't1',
        paneSlotId: 'slot-1',
        conversationId: 'conv-1',
        sessionRevision: 1,
        metricsSequence: 0,
        lastMetricsKey: '',
        foregroundStreaming: false,
        activityPhase: 'idle',
        isSubagentRunning: false,
        runningSubagentCount: 0,
        childConversationIds: [],
        lastActivityAt: 0,
        modelId: '',
      },
      {
        targetId: 't1',
        sourceKind: 'remote',
        remoteKey: `ssh:${sensitiveHost}`,
        hostLabel: sensitiveHost,
      },
      1,
    );
    assert.equal(metrics.privacyMaskAccounts, true);
    assert.equal(metrics.remoteHostLabel, undefined);
    assert.equal(metrics.remoteHostMaskIndex, 1);

    const renderedText = new Map();
    const attrs = new Map();
    const makeEl = (sel) => ({
      textContent: '',
      setAttribute(name, val) {
        attrs.set(`${sel}:${name}`, val);
      },
      removeAttribute() {},
      classList: { remove() {}, add() {} },
    });
    const fakeEls = new Map([
      ['#cap-session', makeEl('#cap-session')],
      ['#cap-tokens', makeEl('#cap-tokens')],
      ['#cap-context', makeEl('#cap-context')],
    ]);
    const inst = {
      t: (key, params) => hudText('zh-Hans', key, params),
      formatBareCompactDuration: (sec) => `${sec}s`,
      setTurnDurationText: () => {},
      renderModelStagesList: () => {},
    };
    const setTxt = (sel, val) => {
      renderedText.set(sel, val);
    };
    const q = (sel) => fakeEls.get(sel) ?? null;

    renderUnavailableOrRemoteFallback({
      inst,
      q,
      setTxt,
      setElText: () => {},
      metrics,
      unavailable: false,
      isRemoteUnbridged: true,
      isWorkingNow: false,
      liveElapsedSec: 0,
      locale: 'zh-Hans',
      isDark: true,
      capSession: fakeEls.get('#cap-session'),
      capTokens: fakeEls.get('#cap-tokens'),
      capContext: fakeEls.get('#cap-context'),
    });

    const visibleTurns = renderedText.get('#hud-txt-session .hud-turns') || '';
    const sessionAria = attrs.get('#cap-session:aria-label') || '';
    assert.ok(!visibleTurns.includes(sensitiveHost), `visible HUD leaked raw host: ${visibleTurns}`);
    assert.ok(!sessionAria.includes(sensitiveHost), `aria-label leaked raw host: ${sessionAria}`);
    assert.ok(visibleTurns.includes('SSH 环境 1'), `expected masked host label, got: ${visibleTurns}`);
    assert.ok(sessionAria.includes('SSH 环境 1'), `expected masked aria-label, got: ${sessionAria}`);
  } finally {
    bridge.dispose();
  }

  const swiftSshSrc = await readFile(join(rootDir, 'native/SshEnvironment.swift'), 'utf8');
  assert.match(swiftSshSrc, /static func displayHostLabel\(/);
  const swiftUsageCardSrc = await readFile(join(rootDir, 'native/UsageEventCard.swift'), 'utf8');
  assert.match(swiftUsageCardSrc, /SshEnvironmentResolver\.displayHostLabel\(/);
  const winUsageLogSrc = await readFile(join(rootDir, 'windows/app/src/sheets/UsageLogModal.tsx'), 'utf8');
  assert.match(winUsageLogSrc, /displaySshHostLabel\(/);
});

test('B06-03: Windows 共用异步任务轮询器严格区分 succeeded / partial / interrupted / missing', async () => {
  const mod = await importTranspiledTs('windows/app/src/lib/task-polling.ts');
  const { pollBackendTaskUntilDone } = mod;
  const messages = {
    incomplete: 'incomplete',
    partialFallback: 'partial',
    interruptedFallback: 'interrupted',
    missing: 'missing',
    timeout: 'timeout',
  };
  const noopSleep = async () => {};

  const interrupted = await pollBackendTaskUntilDone({
    taskId: 't-int',
    fetchTaskList: async () => ({ tasks: [{ id: 't-int', state: 'interrupted', message: 'restarted' }] }),
    isActive: () => true,
    timeoutMs: 5000,
    messages,
    sleep: noopSleep,
  });
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.state, 'interrupted');

  const partial = await pollBackendTaskUntilDone({
    taskId: 't-part',
    fetchTaskList: async () => ({ tasks: [{ id: 't-part', state: 'partial', message: '1 failed' }] }),
    isActive: () => true,
    timeoutMs: 5000,
    messages,
    sleep: noopSleep,
  });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.message, '1 failed');

  let missingPolls = 0;
  const missing = await pollBackendTaskUntilDone({
    taskId: 't-miss',
    fetchTaskList: async () => {
      missingPolls += 1;
      return { tasks: [] };
    },
    isActive: () => true,
    timeoutMs: 5000,
    maxMissingPolls: 3,
    messages,
    sleep: noopSleep,
  });
  assert.equal(missing.status, 'missing');
  assert.equal(missingPolls, 3);

  let delayedPolls = 0;
  const delayedSuccess = await pollBackendTaskUntilDone({
    taskId: 't-ok',
    fetchTaskList: async () => {
      delayedPolls += 1;
      if (delayedPolls < 2) return { tasks: [] };
      return { tasks: [{ id: 't-ok', state: 'succeeded', message: 'done' }] };
    },
    isActive: () => true,
    timeoutMs: 5000,
    maxMissingPolls: 3,
    messages,
    sleep: noopSleep,
  });
  assert.equal(delayedSuccess.status, 'succeeded');
  assert.equal(delayedSuccess.message, 'done');
});

test('B06-04: Windows AddAccountModal OAuth 轮询按代次与 sessionId 隔离，旧请求无法终止新会话', async () => {
  const src = await readFile(join(rootDir, 'windows/app/src/sheets/AddAccountModal.tsx'), 'utf8');
  assert.match(src, /const oauthGenerationRef = useRef\(0\)/);
  assert.match(src, /const activeOauthSessionIdRef = useRef<string \| null>\(null\)/);
  assert.match(src, /const stopPolling = \(expectedTimerId\?: number\)/);
  assert.match(src, /const gen = \+\+oauthGenerationRef\.current/);
  assert.match(src, /oauthGenerationRef\.current === gen &&\s*activeOauthSessionIdRef\.current === id/);
  assert.match(src, /stopPolling\(timerId\)/);
});

test('B06-05: 双端隐私开关写盘失败时开启立即保护并告警、关闭不撤销现有保护', async () => {
  const swiftSrc = await readFile(join(rootDir, 'native/Assistant.swift'), 'utf8');
  assert.match(swiftSrc, /try configuration\.save\(\)/);
  assert.match(swiftSrc, /accounts\.privacy\.save_failed_disable/);
  assert.match(swiftSrc, /accounts\.privacy\.save_failed_enabled/);
  assert.match(swiftSrc, /"command": "privacy_mask_set"/);

  const winCtxSrc = await readFile(join(rootDir, 'windows/app/src/context/AppContext.tsx'), 'utf8');
  assert.match(winCtxSrc, /accounts\.privacy\.save_failed_disable/);
  assert.match(winCtxSrc, /accounts\.privacy\.save_failed_enabled/);
  assert.match(winCtxSrc, /broadcastPrivacyMask\(true\)/);
  assert.match(winCtxSrc, /ui-privacy-mask-session/);

  const rustCmdSrc = await readFile(join(rootDir, 'windows/app/src-tauri/src/commands.rs'), 'utf8');
  assert.match(rustCmdSrc, /pub fn broadcast_privacy_mask\(/);
});

test('B06-06: 主分栏 composer 选择器跳过隐藏与已断开的旧节点，优先绑定可见新节点', () => {
  const hiddenOld = {
    id: 'old-hidden',
    isConnected: true,
    style: { display: 'none', visibility: 'visible' },
    hasAttribute: () => false,
    closest: () => null,
    parentElement: null,
  };
  const detachedOld = {
    id: 'old-detached',
    isConnected: false,
    style: { display: 'block', visibility: 'visible' },
    hasAttribute: () => false,
    closest: () => null,
    parentElement: null,
  };
  const visibleNew = {
    id: 'new-visible',
    isConnected: true,
    style: { display: 'flex', visibility: 'visible' },
    hasAttribute: () => false,
    closest: () => null,
    parentElement: null,
  };

  const mainViewWithBoth = {
    getAttribute: (name) => (name === 'data-testid' ? 'conversation-view' : null),
    querySelector: () => hiddenOld,
    querySelectorAll: () => [hiddenOld, detachedOld, visibleNew],
  };
  assert.equal(pickComposerCandidateFromDom(mainViewWithBoth, '[data-testid="composer"]'), visibleNew);
  assert.equal(resolveComposerElementFromDom(mainViewWithBoth), visibleNew);

  const mainViewOnlyHidden = {
    getAttribute: (name) => (name === 'data-testid' ? 'conversation-view' : null),
    querySelector: () => hiddenOld,
    querySelectorAll: () => [hiddenOld, detachedOld],
  };
  assert.equal(pickComposerCandidateFromDom(mainViewOnlyHidden, '[data-testid="composer"]'), null);
  assert.equal(resolveComposerElementFromDom(mainViewOnlyHidden), null);
});

test('B06-07: runtime/engine.js 将显式 USER_CONTENT 提升为最高优先级绝对保护，早于相对时间与模型例外', async () => {
  const engineSrc = await readFile(join(rootDir, 'runtime/engine.js'), 'utf8');
  assert.match(engineSrc, /function hasExplicitUserContentProtection\(element\)/);
  assert.match(
    engineSrc,
    /function isRelativeTimeBadge\(element\) \{\s*if \([^)]*hasExplicitUserContentProtection\(element\)\) return false;/,
  );
  assert.match(
    engineSrc,
    /function modelUiLabel\(element\) \{\s*if \([^)]*hasExplicitUserContentProtection\(element\)/,
  );

  const blockedIdx = engineSrc.indexOf('function blocked(element, scan = 0)');
  const blockedSlice = engineSrc.slice(blockedIdx, blockedIdx + 1200);
  const explicitBlockedPos = blockedSlice.indexOf('hasExplicitUserContentProtection(element)');
  const relTimeBlockedPos = blockedSlice.indexOf('isRelativeTimeBadge(element)');
  assert.ok(explicitBlockedPos > 0 && relTimeBlockedPos > explicitBlockedPos, 'blocked() must check explicit USER_CONTENT before isRelativeTimeBadge');

  const eligibleIdx = engineSrc.indexOf('function eligible(element, scan = 0)');
  const eligibleSlice = engineSrc.slice(eligibleIdx, eligibleIdx + 600);
  const explicitEligPos = eligibleSlice.indexOf('hasExplicitUserContentProtection(element)');
  const relTimeEligPos = eligibleSlice.indexOf('isRelativeTimeBadge(element)');
  assert.ok(explicitEligPos > 0 && relTimeEligPos > explicitEligPos, 'eligible() must check explicit USER_CONTENT before isRelativeTimeBadge');
});

test('B06-08: Windows 启动后端始终传 --locale 与 --system-locales，英文系统首启解析为 en', async () => {
  const rustBackendSrc = await readFile(join(rootDir, 'windows/app/src-tauri/src/backend.rs'), 'utf8');
  assert.match(rustBackendSrc, /fn GetUserPreferredUILanguages\(/);
  assert.match(rustBackendSrc, /detect_system_preferred_locales\(/);
  assert.match(rustBackendSrc, /\.unwrap_or\("system"\)/);
  assert.match(rustBackendSrc, /cmd\.arg\("--system-locales"\)/);

  const resolvedEn = resolveInitialRuntimeLanguage({
    configuredLanguage: 'system',
    systemLocales: ['en-US'],
  });
  assert.deepEqual(resolvedEn, { configuredLanguage: 'system', resolvedLocale: 'en' });

  const resolvedZh = resolveInitialRuntimeLanguage({
    configuredLanguage: 'system',
    systemLocales: ['zh-CN', 'en-US'],
  });
  assert.deepEqual(resolvedZh, { configuredLanguage: 'system', resolvedLocale: 'zh-Hans' });
});

test('B06-09: 汉化命令绝不改写显示语言，且 main.ts 正确透传 applyLocalePreference 选项参数', async (t) => {
  const prevLocale = getActiveLocale();
  t.after(() => setActiveLocale(prevLocale));
  setActiveLocale('en');

  let localeMutated = false;
  let prefSaved = false;
  const replies = [];
  const ctx = {
    setExplicitTranslationPreference() {
      localeMutated = true;
    },
    async ensureDictionaryReady() {},
    async applyLocalePreference() {
      localeMutated = true;
    },
    async saveRuntimePreferences() {
      prefSaved = true;
    },
    cancelRunningDeepScan() {},
    controller: { async pause() {}, async resume() {} },
  };

  for (const cmd of ['translation_set', 'resume', 'reapply']) {
    const outcome = await handleLocalizationWriteCommand(
      cmd,
      cmd === 'translation_set' ? { command: cmd, enabled: true } : { command: cmd },
      (r) => replies.push(r),
      ctx,
    );
    assert.equal(outcome, 'replied');
  }

  assert.equal(localeMutated, false);
  assert.equal(prefSaved, false);
  assert.equal(replies.length, 3);
  for (const r of replies) {
    assert.equal(r.ok, false);
    assert.equal(r.errorCode, 'translation_unavailable_in_english');
    assert.match(r.error, /English/i);
  }

  const mainSrc = await readFile(join(rootDir, 'src/main.ts'), 'utf8');
  assert.match(
    mainSrc,
    /applyLocalePreference:\s*\(requested,\s*resolved,\s*options\)\s*=>\s*applyLocalePreference\(requested,\s*resolved,\s*options\)/,
  );
});

test('B06-10: 快照过期返回 errorCode:snapshot_expired 与本地化文案，双端支持自动清除并重载预览', async (t) => {
  const prevLocale = getActiveLocale();
  t.after(() => setActiveLocale(prevLocale));

  const runExpiredQuery = async (locale, kind) => {
    setActiveLocale(locale);
    let replyPayload = null;
    const handled = await handleInsightsReadCommand(
      'insights_poster_svg',
      {
        command: 'insights_poster_svg',
        kind,
        ...(kind === 'card' ? { cardId: 'compute_value', range: '30d' } : { year: 2026 }),
        snapshotId: 'ann_nonexistent_1234',
      },
      (payload) => {
        replyPayload = payload;
      },
      {
        usageManager: {
          resolveInsightsSnapshot: () => null,
          resolveAnnualSnapshot: () => null,
        },
      },
    );
    assert.equal(handled, true);
    return replyPayload;
  };

  const zhAnnual = await runExpiredQuery('zh-Hans', 'annual_long');
  assert.equal(zhAnnual.ok, false);
  assert.equal(zhAnnual.errorCode, 'snapshot_expired');
  assert.match(zhAnnual.error, /快照已失效/);

  const enCard = await runExpiredQuery('en', 'card');
  assert.equal(enCard.ok, false);
  assert.equal(enCard.errorCode, 'snapshot_expired');
  assert.match(enCard.error, /Preview snapshot expired/i);

  const swiftBackendSrc = await readFile(join(rootDir, 'native/Backend.swift'), 'utf8');
  assert.match(swiftBackendSrc, /let errorCode: String\?/);
  const swiftAnnualSrc = await readFile(join(rootDir, 'native/AnnualReportSheet.swift'), 'utf8');
  assert.match(swiftAnnualSrc, /errorCode == "snapshot_expired"/);
  const winAnnualSrc = await readFile(join(rootDir, 'windows/app/src/sheets/AnnualReportModal.tsx'), 'utf8');
  assert.match(winAnnualSrc, /errorCode === 'snapshot_expired'/);
});
