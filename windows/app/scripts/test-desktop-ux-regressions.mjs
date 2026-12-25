import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const appRoot = join(scriptDir, '..');
const repoRoot = join(appRoot, '../..');

async function loadTsModule(absPath, rewrite = (code) => code) {
  const source = await readFile(absPath, 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const rewritten = rewrite(js);
  return import(`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`);
}

test('U1: UsageLogModal cancels pending search debounce on immediate actions and inside fetchRows', async () => {
  const src = await readFile(join(appRoot, 'src/sheets/UsageLogModal.tsx'), 'utf8');
  assert.match(src, /const cancelPendingDebounce = useCallback\(/);
  assert.match(src, /debounceRef\.current = window\.setTimeout\(\(\) => \{\s*debounceRef\.current = null;/);
  assert.match(
    src,
    /const fetchRows = useCallback\([\s\S]*?\) => \{\s*cancelPendingDebounce\(\);\s*const seq = \+\+reqSeqRef\.current;/,
  );
  for (const handlerName of [
    'handleClearDrilldown',
    'handleViewModeChange',
    'handleSortByChange',
    'handleSelectConversation',
    'handleQueryChange',
    'handlePeriodChange',
    'handleReturnToCustomRange',
    'handleEnvironmentChange',
    'handleAccountChange',
    'handleClearSearchOnly',
    'handleClearAllFilters',
    'handleJumpPage',
  ]) {
    const idx = src.indexOf(`const ${handlerName} =`);
    assert.ok(idx >= 0, `expected ${handlerName} in UsageLogModal.tsx`);
    const slice = src.slice(idx, idx + 420);
    assert.match(slice, /cancelPendingDebounce\(\)/, `${handlerName} must cancel pending debounce`);
  }
});

test('U2: resolveProxyStatusView isolates manual draft from stale system proxy state', async () => {
  const proxyUrlSource = await readFile(join(appRoot, 'src/lib/proxy-url.ts'), 'utf8');
  const proxyUrlJs = ts.transpileModule(proxyUrlSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const proxyUrlDataUrl = `data:text/javascript;base64,${Buffer.from(proxyUrlJs, 'utf8').toString('base64')}`;

  const { redactProxyUrl } = await import(proxyUrlDataUrl);
  const { resolveProxyStatusView } = await loadTsModule(join(appRoot, 'src/pages/settings/proxy-helpers.ts'), (code) =>
    code.replace(/from ['"]\.\.\/\.\.\/lib\/proxy-url['"]/g, `from '${proxyUrlDataUrl}'`),
  );

  const t = (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key);

  // Switching from active/mismatching system proxy to empty manual draft must not leak system status or relaunch CTA
  const manualDraftFromSystem = resolveProxyStatusView({
    proxyError: '',
    proxyModeDraft: 'manual',
    proxyInfo: {
      mode: 'system',
      source: 'system',
      effectiveUrl: 'http://127.0.0.1:7890',
      runningState: 'mismatch',
      runningActualUrl: 'http://127.0.0.1:8080',
    },
    proxyManualInput: '',
    proxyDirtyRelaunch: true,
    antigravityRunning: true,
    maskText: (raw) => String(raw ?? ''),
    redactUrl: redactProxyUrl,
    t,
  });
  assert.deepEqual(manualDraftFromSystem, {
    text: 'settings.proxy.status.manual_prompt',
    tone: 'muted',
    showRelaunch: false,
  });

  // Switching from unsupported system PAC state to manual draft must also show manual_prompt instead of PAC warning
  const manualDraftFromPac = resolveProxyStatusView({
    proxyError: '',
    proxyModeDraft: 'manual',
    proxyInfo: {
      mode: 'system',
      source: 'system_pac_unsupported',
    },
    proxyManualInput: 'http://127.0.0.1:9000',
    proxyDirtyRelaunch: false,
    antigravityRunning: true,
    maskText: (raw) => String(raw ?? ''),
    redactUrl: redactProxyUrl,
    t,
  });
  assert.deepEqual(manualDraftFromPac, {
    text: 'settings.proxy.status.manual_prompt',
    tone: 'muted',
    showRelaunch: false,
  });

  // Validation errors still surface while in manual draft mode
  const manualDraftError = resolveProxyStatusView({
    proxyError: 'Invalid manual proxy',
    proxyModeDraft: 'manual',
    proxyInfo: { mode: 'system', source: 'system', effectiveUrl: 'http://127.0.0.1:7890' },
    proxyManualInput: 'bad://url',
    proxyDirtyRelaunch: false,
    antigravityRunning: true,
    maskText: (raw) => `masked:${raw}`,
    redactUrl: redactProxyUrl,
    t,
  });
  assert.deepEqual(manualDraftError, {
    text: 'masked:Invalid manual proxy',
    tone: 'warning',
    showRelaunch: false,
  });

  // Saved manual mode reports active matched state normally
  const savedManualMatched = resolveProxyStatusView({
    proxyError: '',
    proxyModeDraft: 'manual',
    proxyInfo: {
      mode: 'manual',
      source: 'manual',
      effectiveUrl: 'http://127.0.0.1:7890',
      runningState: 'matched',
      runningActualUrl: 'http://127.0.0.1:7890',
    },
    proxyManualInput: 'http://127.0.0.1:7890',
    proxyDirtyRelaunch: false,
    antigravityRunning: true,
    maskText: (raw) => String(raw ?? ''),
    redactUrl: redactProxyUrl,
    t,
  });
  assert.equal(savedManualMatched.tone, 'active');
  assert.equal(savedManualMatched.showRelaunch, false);
  assert.match(savedManualMatched.text, /^settings\.proxy\.status\.matched:/);
});

test('U3: reconcileRuntimeCacheToggle restores auto-disabled runtime toggle after undo while respecting manual disable', async () => {
  const { applyManualRuntimeCacheToggle, reconcileRuntimeCacheToggle, resetRuntimeCacheToggle } = await loadTsModule(
    join(appRoot, 'src/sheets/maintenance/runtime-toggle.ts'),
  );

  // 1. Clean drains runtime bytes to 0 -> auto-disabled; undo restores bytes > 0 -> auto re-enabled
  let state = resetRuntimeCacheToggle();
  assert.deepEqual(state, { enabled: true, autoDisabled: false });

  state = reconcileRuntimeCacheToggle(state, 0);
  assert.deepEqual(state, { enabled: false, autoDisabled: true });

  state = reconcileRuntimeCacheToggle(state, 2048);
  assert.deepEqual(state, { enabled: true, autoDisabled: false });

  // 2. Manual disable must NOT be re-enabled by subsequent scans (even after passing through 0 bytes)
  state = applyManualRuntimeCacheToggle(false);
  assert.deepEqual(state, { enabled: false, autoDisabled: false });

  state = reconcileRuntimeCacheToggle(state, 0);
  assert.deepEqual(state, { enabled: false, autoDisabled: false });

  state = reconcileRuntimeCacheToggle(state, 4096);
  assert.deepEqual(state, { enabled: false, autoDisabled: false });

  // 3. Re-enabling manually then draining to 0 sets autoDisabled again
  state = applyManualRuntimeCacheToggle(true);
  state = reconcileRuntimeCacheToggle(state, 0);
  assert.deepEqual(state, { enabled: false, autoDisabled: true });

  // 4. Closing modal resets both flags
  state = resetRuntimeCacheToggle();
  assert.deepEqual(state, { enabled: true, autoDisabled: false });
});

test('C6: normalizeEffortModelRows preserves distinct avgOutputTps and medianOutputTps', async () => {
  const catalogJson = await readFile(join(repoRoot, 'assets/model-catalog.json'), 'utf8');
  const catalogDataUrl = `data:text/javascript;base64,${Buffer.from(`export default ${catalogJson};`, 'utf8').toString('base64')}`;
  const i18nStubUrl = `data:text/javascript;base64,${Buffer.from(
    'export function translate(_locale, key) { return key; }\n',
    'utf8',
  ).toString('base64')}`;

  const { normalizeEffortModelRows } = await loadTsModule(join(appRoot, 'src/lib/format-models.ts'), (code) =>
    code
      .replace(/from ['"]@root-assets\/model-catalog\.json['"]/g, `from '${catalogDataUrl}'`)
      .replace(/from ['"]\.\/i18n['"]/g, `from '${i18nStubUrl}'`),
  );

  const rows = normalizeEffortModelRows([
    {
      model: 'gemini-4-neon',
      modelId: 'gemini-4-neon',
      thinkingEffort: 'high',
      totalTokens: 5000,
      avgOutputTps: 68.4,
      medianOutputTps: 49.2,
    },
    {
      model: 'claude-sonnet-4-6',
      model_id: 'claude-sonnet-4-6',
      thinking_effort: 'medium',
      total_tokens: 4000,
      avg_output_tps: 55.1,
      median_output_tps: 41.3,
    },
    {
      model: 'gpt-5',
      modelId: 'gpt-5',
      totalTokens: 3000,
      avgOutputTps: 52.0,
    },
    {
      model: 'gemini-4-carbon',
      modelId: 'gemini-4-carbon',
      totalTokens: 2000,
      medianOutputTps: 37.5,
    },
    {
      model: 'gemini-3-flash',
      modelId: 'gemini-3-flash',
      totalTokens: 1000,
      avgOutputTps: 44.0,
      medianOutputTps: 0,
    },
  ]);

  assert.equal(rows[0].avgOutputTps, 68.4);
  assert.equal(rows[0].medianOutputTps, 49.2);

  assert.equal(rows[1].avgOutputTps, 55.1);
  assert.equal(rows[1].medianOutputTps, 41.3);

  assert.equal(rows[2].avgOutputTps, 52.0);
  assert.equal(rows[2].medianOutputTps, 52.0);

  assert.equal(rows[3].avgOutputTps, 37.5);
  assert.equal(rows[3].medianOutputTps, 37.5);

  assert.equal(rows[4].avgOutputTps, 44.0);
  assert.equal(rows[4].medianOutputTps, 44.0);
});
