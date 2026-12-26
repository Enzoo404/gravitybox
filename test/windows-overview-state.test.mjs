import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));

async function loadOverviewStateModule(t) {
  const tempDir = await mkdtemp(join(tmpdir(), 'gb-win-overview-state-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  const src = await readFile(join(rootDir, 'windows/app/src/pages/overview/overview-state.ts'), 'utf8');
  const js = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const outPath = join(tempDir, 'overview-state.mjs');
  await writeFile(outPath, js, 'utf8');
  return import(pathToFileURL(outPath).href);
}

test('OverviewPage wires overview-state privacy toggle and scoped quota refresh error helpers', async () => {
  const src = await readFile(join(rootDir, 'windows/app/src/pages/OverviewPage.tsx'), 'utf8');
  assert.match(src, /shouldShowOverviewPrivacyToggle/);
  assert.match(src, /resolveHeroQuotaRefreshError/);
  assert.match(src, /shouldClearScopedQuotaRefreshError/);
  assert.match(src, /shouldApplyScopedQuotaRefreshError/);
  assert.match(src, /quotaRefreshSeqRef/);
  assert.doesNotMatch(src, /\{rawActiveEmail\s*&&\s*\(/);
});

test('UX-1: shouldShowOverviewPrivacyToggle aligns visibility across local email, SSH host label, and SSH list', async (t) => {
  const mod = await loadOverviewStateModule(t);

  assert.equal(
    mod.shouldShowOverviewPrivacyToggle({
      rawActiveEmail: 'alice@example.invalid',
      selectedSshHostLabel: null,
      sshHostCount: 0,
    }),
    true,
  );
  assert.equal(
    mod.shouldShowOverviewPrivacyToggle({
      rawActiveEmail: '',
      selectedSshHostLabel: 'gpu-box-01',
      sshHostCount: 0,
    }),
    true,
  );
  assert.equal(
    mod.shouldShowOverviewPrivacyToggle({
      rawActiveEmail: '',
      selectedSshHostLabel: null,
      sshHostCount: 1,
    }),
    true,
  );
  assert.equal(
    mod.shouldShowOverviewPrivacyToggle({
      rawActiveEmail: '   ',
      selectedSshHostLabel: '   ',
      sshHostCount: 0,
    }),
    false,
  );
});

test('UX-2: scoped manual quota refresh errors surface on selected SSH host without leaking across environments', async (t) => {
  const mod = await loadOverviewStateModule(t);

  const sshError = {
    scope: 'ssh:gpu-01',
    message: 'SSH quota probe failed',
    quotaUpdatedTsAtError: 1700000000000,
  };

  // Matches selected SSH host and takes precedence over backend lastError
  assert.equal(
    mod.resolveHeroQuotaRefreshError({
      selectedEnvId: 'ssh:gpu-01',
      selectedSshHost: { id: 'ssh:gpu-01', lastError: 'older backend error' },
      liveQuotaRefreshError: sshError,
      localBackendError: 'local error',
    }),
    'SSH quota probe failed',
  );

  // Falls back to selected SSH host lastError when no matching manual error exists
  assert.equal(
    mod.resolveHeroQuotaRefreshError({
      selectedEnvId: 'ssh:gpu-01',
      selectedSshHost: { id: 'ssh:gpu-01', lastError: 'remote disconnected' },
      liveQuotaRefreshError: { scope: 'local', message: 'local manual error' },
      localBackendError: 'local error',
    }),
    'remote disconnected',
  );

  // SSH manual error never leaks into local or all views
  assert.equal(
    mod.resolveHeroQuotaRefreshError({
      selectedEnvId: 'all',
      selectedSshHost: null,
      liveQuotaRefreshError: sshError,
      localBackendError: '',
    }),
    '',
  );
  assert.equal(
    mod.resolveHeroQuotaRefreshError({
      selectedEnvId: 'local',
      selectedSshHost: null,
      liveQuotaRefreshError: sshError,
      localBackendError: 'local backend notice',
    }),
    'local backend notice',
  );

  // Local manual error applies only on matching scope
  assert.equal(
    mod.resolveHeroQuotaRefreshError({
      selectedEnvId: 'local',
      selectedSshHost: null,
      liveQuotaRefreshError: { scope: 'local', message: 'Local quota check timed out' },
      localBackendError: '',
    }),
    'Local quota check timed out',
  );
  assert.equal(
    mod.resolveHeroQuotaRefreshError({
      selectedEnvId: 'all',
      selectedSshHost: null,
      liveQuotaRefreshError: { scope: 'local', message: 'Local quota check timed out' },
      localBackendError: '',
    }),
    '',
  );
});

test('UX-2: async sequence guard and recovery auto-clear prevent stale rejections and stale error banners', async (t) => {
  const mod = await loadOverviewStateModule(t);

  assert.equal(
    mod.shouldApplyScopedQuotaRefreshError({
      requestSeq: 2,
      currentSeq: 2,
      targetScope: 'ssh:gpu-01',
      currentScope: 'ssh:gpu-01',
    }),
    true,
  );
  assert.equal(
    mod.shouldApplyScopedQuotaRefreshError({
      requestSeq: 1,
      currentSeq: 2,
      targetScope: 'ssh:gpu-01',
      currentScope: 'ssh:gpu-01',
    }),
    false,
  );
  assert.equal(
    mod.shouldApplyScopedQuotaRefreshError({
      requestSeq: 2,
      currentSeq: 2,
      targetScope: 'ssh:gpu-01',
      currentScope: 'all',
    }),
    false,
  );

  const errState = {
    scope: 'ssh:gpu-01',
    message: 'SSH quota probe failed',
    quotaUpdatedTsAtError: 1700000000000,
  };

  // Same timestamp -> keep error visible
  assert.equal(
    mod.shouldClearScopedQuotaRefreshError({
      liveQuotaRefreshError: errState,
      currentScope: 'ssh:gpu-01',
      quotaUpdatedTs: 1700000000000,
      backendError: '',
    }),
    false,
  );

  // Timestamp advances, but backend still reports an error -> do not clear
  assert.equal(
    mod.shouldClearScopedQuotaRefreshError({
      liveQuotaRefreshError: errState,
      currentScope: 'ssh:gpu-01',
      quotaUpdatedTs: 1700000060000,
      backendError: 'still failing',
    }),
    false,
  );

  // Timestamp advances and backend error is clear -> auto-clear stale manual error
  assert.equal(
    mod.shouldClearScopedQuotaRefreshError({
      liveQuotaRefreshError: errState,
      currentScope: 'ssh:gpu-01',
      quotaUpdatedTs: 1700000060000,
      backendError: '',
    }),
    true,
  );

  // Scope changed (e.g. SSH host vanished -> fallback to 'all') -> clear
  assert.equal(
    mod.shouldClearScopedQuotaRefreshError({
      liveQuotaRefreshError: errState,
      currentScope: 'all',
      quotaUpdatedTs: 1700000000000,
      backendError: '',
    }),
    true,
  );
});
