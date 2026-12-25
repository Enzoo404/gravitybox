import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { MockKeychainAdapter } from '../dist/account-keychain.js';
import { GoogleAccountLogin } from '../dist/account-oauth.js';
import { AccountsManager } from '../dist/accounts/manager.js';
import { sha256 } from '../dist/accounts/switch-db.js';
import { AccountSwitchService } from '../dist/accounts/switch-service.js';
import { createCoreDataServices } from '../dist/bootstrap/data-services.js';
import { createIpcServer } from '../dist/bootstrap/ipc-server.js';
import { enforceRemoteBundleCorroboration } from '../dist/controller/cdp-remote-verify.js';
import { containsUnsafePublicPii } from '../dist/insights/helpers-sanitize.js';
import { renderAnnualSlidePosterSvg, renderInsightCardPosterSvg } from '../dist/insights-poster.js';
import { handleAccountsReadCommand } from '../dist/ipc/handlers/read-accounts.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';
import { handleSystemReadCommand } from '../dist/ipc/handlers/read-system.js';
import { handleAccountsWriteCommand } from '../dist/ipc/handlers/write-accounts.js';
import { CacheMaintenance } from '../dist/maintenance.js';
import { atomicRenameWithRetry } from '../dist/platform/fs.js';
import { resolveIpcEndpoint } from '../dist/platform/ipc.js';
import { sanitizePosterNickname } from '../dist/poster/text-layout.js';
import { validateRawPrices } from '../dist/pricing/validation.js';
import { createProxyFetch } from '../dist/proxy/transport.js';
import { MAX_RELEASE_CHANGELOG_CHARS, truncateReleaseChangelog } from '../dist/release-update-checker.js';
import { matchMainLogRemotePort, verifyRemotePageWindow } from '../dist/ssh-context.js';
import { migrateLedgerV2ToV3 } from '../dist/usage/ledger-migrate-v3.js';
import { assertAllowedPricingFeedUrl, isOfficialPricingFeedUrl } from '../dist/usage/pricing-local.js';
import { executeRemotePricingSync } from '../dist/usage/pricing-remote-sync.js';
import { computeSummaryDiskFingerprint } from '../dist/usage/summary-disk-fingerprint.js';

function fileDigest(contentBuf) {
  return createHash('sha256').update(`file:${contentBuf.length}:`).update(contentBuf).digest('hex');
}

// ---------------------------------------------------------------------------
// 1. BD-01: >4 MiB & >5000-entry large cache directories remain verifiable & restorable
// ---------------------------------------------------------------------------
test('BD-01: >4 MiB and >5000-entry cache directories produce full streaming digests, restore cleanly, and still detect 1-byte tampering', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd01-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // 1a) >4 MiB file inside Cache/
  const profile = join(workDir, 'profile');
  const trash = join(workDir, 'trash');
  const cacheDir = join(profile, 'Cache');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(trash, { recursive: true });
  const bigBuf = Buffer.alloc(4_400_000, 0x41);
  writeFileSync(join(cacheDir, 'data_0'), bigBuf);

  const cm = new CacheMaintenance(profile, trash, async () => 'stopped', {
    stateDir: join(workDir, 'state'),
  });
  const scanRes = await cm.scan();
  const clearRes = await cm.clear(scanRes.token, ['Cache']);
  const hist = await cm.history();
  const snap = hist.find((s) => s.id === clearRes.snapshotId);
  assert.ok(snap, 'snapshot should appear in history');
  assert.equal(snap.restorable, true);
  assert.equal(snap.integrityStatus, 'verified');

  // Verify 1-byte tampering past 4 MiB boundary is caught
  const vaultedFile = join(clearRes.restorePath, 'Cache', 'data_0');
  const tampered = Buffer.from(bigBuf);
  tampered[4_399_999] = 0x42;
  writeFileSync(vaultedFile, tampered);
  await assert.rejects(() => cm.restore(clearRes.snapshotId), /SNAPSHOT_CORRUPTED/);

  // Restore original bytes -> restore succeeds
  writeFileSync(vaultedFile, bigBuf);
  const restoreRes = await cm.restore(clearRes.snapshotId);
  assert.equal(restoreRes.ok, true);
  assert.equal(readFileSync(join(cacheDir, 'data_0')).length, 4_400_000);

  // 1b) >5000 entries inside GPUCache/
  const gpuDir = join(profile, 'GPUCache');
  mkdirSync(gpuDir, { recursive: true });
  for (let i = 0; i < 5010; i++) {
    writeFileSync(join(gpuDir, `f_${i}`), 'x');
  }
  const scanMany = await cm.scan();
  const clearMany = await cm.clear(scanMany.token, ['GPUCache']);
  const histMany = await cm.history();
  const snapMany = histMany.find((s) => s.id === clearMany.snapshotId);
  assert.ok(snapMany);
  assert.equal(snapMany.restorable, true);
  assert.equal(snapMany.integrityStatus, 'verified');
  const restoreMany = await cm.restore(clearMany.snapshotId);
  assert.equal(restoreMany.ok, true);
  assert.equal(existsSync(join(gpuDir, 'f_5009')), true);
});

// ---------------------------------------------------------------------------
// 2. BD-02: Schema v2 restore enforces exact per-entryName allowlist
// ---------------------------------------------------------------------------
test('BD-02: forged Schema v2 manifest cannot overwrite Local State or main conversation DB via Cache entryName', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd02-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const profile = join(workDir, 'profile');
  const geminiDir = join(workDir, 'gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  const trash = join(workDir, 'trash');
  const snapId = 'GravityBox-缓存-1700000000123';
  const snapDir = join(trash, snapId);
  const snapItemsDir = join(snapDir, 'items', 'Cache');
  mkdirSync(profile, { recursive: true });
  mkdirSync(convDir, { recursive: true });
  mkdirSync(snapItemsDir, { recursive: true });

  const targetLocalState = join(profile, 'Local State');
  const targetMainConvDb = join(convDir, '11111111-2222-3333-4444-555555555555.db');
  writeFileSync(targetLocalState, '{"os_crypt":{"encrypted_key":"REAL_SECRET"}}');
  writeFileSync(targetMainConvDb, 'REAL_CONVERSATION_DB');

  const evilStateBuf = Buffer.from('{"os_crypt":{"encrypted_key":"POISONED"}}');
  const evilConvBuf = Buffer.from('POISONED_CONVERSATION_DB');
  const snapStatePath = join(snapItemsDir, '1-Local State');
  const snapConvPath = join(snapItemsDir, '2-11111111-2222-3333-4444-555555555555.db');
  writeFileSync(snapStatePath, evilStateBuf);
  writeFileSync(snapConvPath, evilConvBuf);
  const st1 = lstatSync(snapStatePath);
  const st2 = lstatSync(snapConvPath);

  const manifest = {
    schema: 2,
    at: new Date().toISOString(),
    totalBytes: evilStateBuf.length + evilConvBuf.length,
    fileCount: 2,
    scope: ['Cache'],
    moved: [
      { entryName: 'Cache', from: targetLocalState, to: snapStatePath, kind: 'file', isSqliteTarget: false },
      { entryName: 'Cache', from: targetMainConvDb, to: snapConvPath, kind: 'file', isSqliteTarget: false },
    ],
    clearEvidence: {
      moves: [
        {
          from: targetLocalState,
          to: snapStatePath,
          kind: 'file',
          identity: `${st1.dev}:${st1.ino}`,
          size: evilStateBuf.length,
          digest: fileDigest(evilStateBuf),
          digestPrecision: 'full',
        },
        {
          from: targetMainConvDb,
          to: snapConvPath,
          kind: 'file',
          identity: `${st2.dev}:${st2.ino}`,
          size: evilConvBuf.length,
          digest: fileDigest(evilConvBuf),
          digestPrecision: 'full',
        },
      ],
    },
    transaction: { phase: 'committed', purpose: 'clear', moves: [] },
  };
  writeFileSync(join(snapDir, '恢复清单.json'), JSON.stringify(manifest, null, 2));

  const cm = new CacheMaintenance(profile, trash, async () => 'stopped', {
    geminiDir,
    stateDir: join(workDir, 'state'),
  });

  const hist = await cm.history();
  assert.equal(hist[0]?.restorable, false);
  assert.equal(hist[0]?.integrityStatus, 'corrupted');
  await assert.rejects(() => cm.restore(snapId));
  assert.equal(readFileSync(targetLocalState, 'utf8'), '{"os_crypt":{"encrypted_key":"REAL_SECRET"}}');
  assert.equal(readFileSync(targetMainConvDb, 'utf8'), 'REAL_CONVERSATION_DB');
});

// ---------------------------------------------------------------------------
// 3. BD-03: Main rollback() enforces isAllowedRollbackFile & isAllowedUnifiedFlagPath
// ---------------------------------------------------------------------------
test('BD-03: AccountSwitchService.rollback rejects out-of-bounds files and unifiedFlagSnapshots', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd03-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const stateDir = join(workDir, 'state');
  const profileDir = join(workDir, 'profile');
  const geminiDir = join(workDir, 'gemini');
  const outsideDir = join(workDir, 'outside');
  mkdirSync(join(stateDir, 'accounts'), { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const victimOverwrite = join(outsideDir, 'important-note.txt');
  const victimDelete = join(outsideDir, 'must-not-delete.txt');
  writeFileSync(victimOverwrite, 'ORIGINAL_SAFE_CONTENT\n');
  writeFileSync(victimDelete, 'SENSITIVE_USER_FILE\n');

  const svc = new AccountSwitchService(new AccountsManager(stateDir), {
    stateDir,
    profile: profileDir,
    geminiDir,
    keychain: new MockKeychainAdapter(),
    isRunning: async () => false,
  });

  const journalPath = join(stateDir, 'account-switch-journal-stable.json');
  writeFileSync(
    journalPath,
    JSON.stringify({
      version: 1,
      status: 'complete',
      before: {},
      after: {},
      afterDigest: sha256(JSON.stringify([])),
      files: [
        {
          path: victimOverwrite,
          before: 'OVERWRITTEN_BY_ROLLBACK\n',
          after: 'ORIGINAL_SAFE_CONTENT\n',
          afterDigest: sha256('ORIGINAL_SAFE_CONTENT\n'),
        },
      ],
      keychainBefore: null,
      keychainAfter: '',
      legacyKeychainUntouched: true,
      unifiedKeychainBefore: null,
      unifiedKeychainAfter: null,
      unifiedFlagSnapshots: [{ path: victimDelete, existedBefore: false, existsAfter: true }],
      at: new Date().toISOString(),
    }),
  );

  await assert.rejects(() => svc.rollback());
  assert.equal(readFileSync(victimOverwrite, 'utf8'), 'ORIGINAL_SAFE_CONTENT\n');
  assert.equal(existsSync(victimDelete), true);
});

// ---------------------------------------------------------------------------
// 4. BD-04: SQLite v2->v3 migration parity, watermark & non-numeric validation
// ---------------------------------------------------------------------------
test('BD-04: v2->v3 migration handles missing total_tokens, non-AUTOINCREMENT revisions, and rejects non-numeric token strings', (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd04-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // Case A: omitted total_tokens
  {
    const dbPath = join(workDir, 'case-a.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0, created_seq INTEGER NOT NULL DEFAULT 0, updated_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO ledger_meta(key, value) VALUES('ledger_instance_id', 'inst-a');
      INSERT INTO events VALUES('ev-1', 1700000000, 'acc-1', 'gemini-2.5-pro', '{"event_key":"ev-1","model":"gemini-2.5-pro","input_tokens":1000,"output_tokens":500,"cached_tokens":200,"timestamp_seconds":1700000000}', 1700000000, 1, 1);
      INSERT INTO event_revisions VALUES(1, 'ev-1', 1700000000, '{"event_key":"ev-1","model":"gemini-2.5-pro","input_tokens":1000,"output_tokens":500,"cached_tokens":200,"timestamp_seconds":1700000000}');
      PRAGMA user_version = 2;
    `);
    db.close();
    const res = migrateLedgerV2ToV3(dbPath);
    assert.equal(res.migrated, true);
    const check = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(Number(check.prepare('PRAGMA user_version').get()?.user_version), 3);
    assert.equal(
      Number(check.prepare("SELECT total_tokens FROM events WHERE event_key='ev-1'").get()?.total_tokens),
      1700,
    );
    check.close();
  }

  // Case B: event_revisions without AUTOINCREMENT
  {
    const dbPath = join(workDir, 'case-b.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0, created_seq INTEGER NOT NULL DEFAULT 0, updated_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO ledger_meta(key, value) VALUES('ledger_instance_id', 'inst-b');
      INSERT INTO events VALUES('ev-1', 1700000000, 'acc-1', 'gemini-2.5-pro', '{"event_key":"ev-1","model":"gemini-2.5-pro","input_tokens":100,"output_tokens":50,"cached_tokens":0,"total_tokens":150,"timestamp_seconds":1700000000}', 1700000000, 1, 1);
      INSERT INTO event_revisions VALUES(7, 'ev-1', 1700000000, '{"event_key":"ev-1","model":"gemini-2.5-pro","input_tokens":100,"output_tokens":50,"cached_tokens":0,"total_tokens":150,"timestamp_seconds":1700000000}');
      PRAGMA user_version = 2;
    `);
    db.close();
    const res = migrateLedgerV2ToV3(dbPath);
    assert.equal(res.migrated, true);
  }

  // Case C: non-numeric token string rejected with clear diagnostic before copy
  {
    const dbPath = join(workDir, 'case-c.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0, created_seq INTEGER NOT NULL DEFAULT 0, updated_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO ledger_meta(key, value) VALUES('ledger_instance_id', 'inst-c');
      INSERT INTO events VALUES('ev-1', 1700000000, 'acc-1', 'gemini-2.5-pro', '{"event_key":"ev-1","model":"gemini-2.5-pro","input_tokens":"corrupt","output_tokens":50,"cached_tokens":0,"total_tokens":50,"timestamp_seconds":1700000000}', 1700000000, 1, 1);
      PRAGMA user_version = 2;
    `);
    db.close();
    assert.throws(() => migrateLedgerV2ToV3(dbPath), /Invalid v2 ledger event token field "input_tokens"/);
    const check = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(Number(check.prepare('PRAGMA user_version').get()?.user_version), 2);
    check.close();
  }
});

// ---------------------------------------------------------------------------
// 5. BD-05: Pricing URL restrictions, redirect body cancellation & Schema validation
// ---------------------------------------------------------------------------
test('BD-05: pricing feed URL rules, redirect body cancellation, and interval/provenance validation', async (t) => {
  const disallowed = [
    'https://raw.githubusercontent.com:8443/Enzoo404/gravitybox/main/pricing.json',
    'https://api.github.com/repos/Enzoo404/gravitybox/contents/..%2f..%2f..%2fattacker/evil/contents/pricing.json',
    'https://cdn.jsdelivr.net/gh/Enzoo404/gravitybox@main/%2e%2e/evil@main/pricing.json',
    'https://api.github.com/repos/Enzoo404/gravitybox/contents/pricing.json?ref=malicious-branch',
    'https://raw.githubusercontent.com/Enzoo404/gravitybox/main/..\\evil.json',
  ];
  for (const url of disallowed) {
    assert.equal(isOfficialPricingFeedUrl(url), false, `should reject ${url}`);
    assert.throws(() => assertAllowedPricingFeedUrl(url, { allowLoopback: false }), `assertAllowed must reject ${url}`);
  }
  assert.equal(
    isOfficialPricingFeedUrl(
      'https://api.github.com/repos/Enzoo404/gravitybox/contents/assets/pricing-feed.json?ref=main',
    ),
    true,
  );
  assert.equal(
    isOfficialPricingFeedUrl('https://raw.githubusercontent.com:443/Enzoo404/gravitybox/main/assets/pricing-feed.json'),
    true,
  );

  // Interval inverted bounds & malformed provenance
  assert.throws(() =>
    validateRawPrices({
      'test-model': [
        { input: 1, output: 2, cached: 0.1, validFrom: '2026-12-31T00:00:00Z', validUntil: '2026-01-01T00:00:00Z' },
      ],
    }),
  );
  assert.throws(() =>
    validateRawPrices({
      'test-model-prov': { model: 'Test', input: 1, output: 2, cached: 0.1, provenance: 'not-an-object' },
    }),
  );
  assert.throws(() =>
    validateRawPrices({
      'test-model-prov-huge': {
        model: 'Test',
        input: 1,
        output: 2,
        cached: 0.1,
        provenance: { source: 'x'.repeat(600) },
      },
    }),
  );

  // Redirect response body cancellation in executeRemotePricingSync
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd05-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  let redirectCancelled = false;
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
  });
  globalThis.fetch = async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('redirect'));
      },
      cancel() {
        redirectCancelled = true;
      },
    });
    return new Response(stream, {
      status: 302,
      headers: { location: 'https://evil.example.test/pricing.json' },
    });
  };
  const syncRes = await executeRemotePricingSync({
    candidateUrls: ['https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json'],
    remotePricingCachePath: join(workDir, 'remote_pricing.json'),
    pricingSyncStatePath: join(workDir, 'pricing-sync-state.json'),
    state: {
      lastRemoteSyncAt: 0,
      lastSyncSuccess: false,
      lastCheckAt: 0,
      lastCheckSuccess: false,
      nextAutoSyncAt: 0,
      lastSyncError: null,
      lastSyncedSourceUrl: '',
      lastSyncedVersion: '',
    },
    now: Date.now(),
    allowLoopback: false,
  });
  assert.equal(syncRes.synced, false);
  assert.equal(redirectCancelled, true);
});

// ---------------------------------------------------------------------------
// 6. BD-06: truncateReleaseChangelog handles trailing spaces & picks last block
// ---------------------------------------------------------------------------
test('BD-06: truncateReleaseChangelog preserves trailing-space tags and picks final bilingual blocks', () => {
  const filler = 'A'.repeat(MAX_RELEASE_CHANGELOG_CHARS + 500);
  const trailingSpaceBody = `${filler}\n<!-- app-update-en \t\n- Real EN note\n-->\n<!-- app-update-zh  \n- 真实中文更新说明\n-->`;
  const truncatedSpace = truncateReleaseChangelog(trailingSpaceBody);
  assert.ok(truncatedSpace.includes('Real EN note'));
  assert.ok(truncatedSpace.includes('真实中文更新说明'));

  const duplicatedBody = `Example: <!-- app-update-en\n- Example only\n-->\n${filler}\n<!-- app-update-en\n- Real EN release note\n-->\n<!-- app-update-zh\n- 真实中文要点\n-->`;
  const truncatedDup = truncateReleaseChangelog(duplicatedBody);
  assert.ok(truncatedDup.includes('Real EN release note'));
  assert.ok(truncatedDup.includes('真实中文要点'));
});

// ---------------------------------------------------------------------------
// 7. BD-07: computeSummaryDiskFingerprint includes pricing files & active pricing window signature
// ---------------------------------------------------------------------------
test('BD-07: computeSummaryDiskFingerprint reacts to external remote_pricing.json / pricing.json edits and temporal window transitions', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd07-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const remotePricingPath = join(workDir, 'remote_pricing.json');
  const customPricingPath = join(workDir, 'pricing.json');
  writeFileSync(
    remotePricingPath,
    JSON.stringify({ prices: { 'demo-m': { model: 'demo-m', input: 1, output: 2, cached: 0.1 } } }),
  );
  writeFileSync(
    customPricingPath,
    JSON.stringify({
      'temporal-m': [
        { input: 1, output: 2, cached: 0.1, validFrom: '2026-01-01T00:00:00Z', validUntil: '2026-06-01T00:00:00Z' },
        { input: 2, output: 4, cached: 0.2, validFrom: '2026-06-01T00:00:00Z' },
      ],
    }),
  );

  const fakeHost = {
    ledger: { path: join(workDir, 'usage-ledger-v2.sqlite') },
    archivedEventsPath: join(workDir, 'usage-archived.json'),
    rateLocksPath: join(workDir, 'usage-rate-locks.json'),
    calendarKey: () => '2026-06-01',
    remoteSyncRevision: 1,
    getPricingRevision: () => '1',
    rateLocksRevision: 1,
    onlineRemoteEnvSig: '[]',
    discoveryErrors: [],
    archivedUnavailable: false,
    knownAccounts: [],
    discoveredStats: new Map(),
  };

  const tBeforeBoundary = Math.floor(Date.parse('2026-05-31T23:59:00Z') / 1000);
  const tAfterBoundary = Math.floor(Date.parse('2026-06-01T00:01:00Z') / 1000);
  const fpWindowBefore = await computeSummaryDiskFingerprint(fakeHost, [], 1, tBeforeBoundary);
  const fpWindowAfter = await computeSummaryDiskFingerprint(fakeHost, [], 1, tAfterBoundary);
  assert.notEqual(fpWindowBefore, fpWindowAfter, 'crossing pricing interval boundary must bust disk fingerprint');

  writeFileSync(
    remotePricingPath,
    JSON.stringify({ prices: { 'demo-m': { model: 'demo-m', input: 99, output: 199, cached: 9 } } }),
  );
  const fpAfterExternalEdit = await computeSummaryDiskFingerprint(fakeHost, [], 1, tAfterBoundary);
  assert.notEqual(
    fpWindowAfter,
    fpAfterExternalEdit,
    'external edit to remote_pricing.json must bust disk fingerprint',
  );
});

// ---------------------------------------------------------------------------
// 8. BD-08: account_delete runs guard + delete under one exclusive lock; EXDEV cpSync uses verbatimSymlinks
// ---------------------------------------------------------------------------
test('BD-08: account_delete uses shared exclusive lock scope & EXDEV cpSync passes verbatimSymlinks: true', async (t) => {
  const order = [];
  let replied = null;
  const mockCtx = {
    accountsManager: {
      getAccount: async () => ({ id: 'acc-1', email: 'a@example.com' }),
      loadIndex: async () => ({ accounts: [] }),
      deleteAccount: async () => {
        order.push('deleteAccount');
        return true;
      },
    },
    getSwitchService: async () => ({
      runAccountDeletionExclusive: async (op) => {
        order.push('lock:enter');
        try {
          return await op();
        } finally {
          order.push('lock:exit');
        }
      },
      guardAccountDeletion: async () => {
        order.push('guardAccountDeletion');
      },
      preparePendingRecoveryPurge: async () => {
        order.push('preparePendingRecoveryPurge');
      },
      purgeRecoveryForDeletedAccount: async () => ({ cleared: true, pending: false, reason: 'cleared' }),
    }),
    setCachedLocalAccountSnapshot: () => {
      order.push('clearLocalSnapshot');
    },
  };

  await handleAccountsWriteCommand(
    'account_delete',
    { id: 'acc-1' },
    (v) => {
      replied = v;
    },
    mockCtx,
  );
  assert.equal(replied?.ok, true);
  assert.deepEqual(order, [
    'lock:enter',
    'guardAccountDeletion',
    'preparePendingRecoveryPurge',
    'deleteAccount',
    'lock:exit',
    'clearLocalSnapshot',
  ]);

  const exdevDir = mkdtempSync(join(tmpdir(), 'gb-bd08-'));
  t.after(() => rmSync(exdevDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const fakeSrc = join(exdevDir, 'src-fake');
  const fakeDst = join(exdevDir, 'dst-fake');
  writeFileSync(fakeSrc, 'hello');

  let capturedCpOptions = null;
  await atomicRenameWithRetry(fakeSrc, fakeDst, {
    allowCrossDevice: true,
    renameFn: (src) => {
      if (src === fakeSrc) {
        const err = new Error('EXDEV');
        err.code = 'EXDEV';
        throw err;
      }
    },
    cpFn: (_src, dest, opts) => {
      capturedCpOptions = opts;
      writeFileSync(dest, 'hello');
    },
    rmFn: () => {},
  });
  assert.equal(capturedCpOptions?.verbatimSymlinks, true);
});

// ---------------------------------------------------------------------------
// 9. XCORE-02: Snapshot sync/clear across account mutations & forceSync awaits stale in-flight
// ---------------------------------------------------------------------------
test('XCORE-02: dashboard_summary/write/quota_refresh update local snapshot & syncActiveAccountToUsageManager(true) re-runs after in-flight', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-xcore02-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // 9a) syncActiveAccountToUsageManager(true) awaits stale in-flight and executes a fresh pass
  const services = createCoreDataServices({
    config: {
      stateDir: workDir,
      channelStateDir: workDir,
      geminiDir: join(workDir, 'gemini'),
      homeDir: workDir,
      profile: join(workDir, 'profile'),
      channel: 'stable',
      appPath: '/Applications/Antigravity.app',
      target: {
        appPath: '/Applications/Antigravity.app',
        label: 'Antigravity',
        channel: 'stable',
        profile: join(workDir, 'profile'),
        supportsAccountSwitch: true,
      },
    },
    maybeScheduleAutoPricingSync: () => {},
  });
  let probeCallCount = 0;
  let releaseFirstProbe = null;
  services.accountsManager.probeLiveLanguageServer = async () => {
    probeCallCount += 1;
    if (probeCallCount === 1) {
      await new Promise((resolve) => {
        releaseFirstProbe = resolve;
      });
      return { email: 'old@example.com', name: 'Old', quota: null };
    }
    return { email: 'new@example.com', name: 'New', quota: null };
  };
  services.accountsManager.listAccounts = async () => ({
    revision: '1',
    accounts: [
      { id: 'acc-old', email: 'old@example.com', name: 'Old' },
      { id: 'acc-new', email: 'new@example.com', name: 'New' },
    ],
    active_account: null,
    active_account_id: 'acc-new',
  });
  const seenEmails = [];
  const origSetCurrent = services.usageManager.setCurrentAccountContext.bind(services.usageManager);
  services.usageManager.setCurrentAccountContext = (ctx) => {
    seenEmails.push(ctx?.email ?? null);
    return origSetCurrent(ctx);
  };

  const firstRun = services.syncActiveAccountToUsageManager(true);
  for (let i = 0; i < 20 && !releaseFirstProbe; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const secondForcedRun = services.syncActiveAccountToUsageManager(true);
  releaseFirstProbe();
  await Promise.all([firstRun, secondForcedRun]);
  assert.equal(probeCallCount, 2, 'forceSync must run a fresh pass after awaiting stale in-flight');
  assert.equal(seenEmails.at(-1), 'new@example.com');

  // 9b) dashboard_summary backfills cachedLocalAccountSnapshot before buildUnifiedEnvironmentSnapshot
  const snapshotsSet = [];
  let snapshotWhenEnvBuilt = 'unset';
  let dashReply = null;
  await handleSystemReadCommand(
    'dashboard_summary',
    {},
    (v) => {
      dashReply = v;
    },
    {
      probeLiveCached: async () => ({ email: 'fresh@example.com', name: 'Fresh', quota: null }),
      syncActiveOfficialModelsToUsageManager: async () => {},
      syncActiveAccountToUsageManager: async () => {},
      accountsManager: {
        listAccounts: async () => ({
          revision: 'r2',
          accounts: [{ id: 'a1', email: 'fresh@example.com', name: 'Fresh' }],
          active_account: { id: 'a1', email: 'fresh@example.com', name: 'Fresh', quota: null },
          active_account_id: 'a1',
        }),
        getAutoSwitchConfig: async () => ({ enabled: false }),
        getAccount: async () => ({ id: 'a1', email: 'fresh@example.com', name: 'Fresh', quota: null }),
        getAccountQuotaOverview: () => ({ subscriptionTier: 'PRO', fiveHourRemaining: 80 }),
      },
      syncRemoteTargetStateAndMaybeTriggerSync: () => {},
      usageManager: {
        getUsageSummary: async () => ({
          today: { totals: { total_tokens: 0, request_count: 0 }, estimated_usd: 0 },
          all_time: { totals: { total_tokens: 0, request_count: 0 }, estimated_usd: 0 },
          available_environments: [],
        }),
        getActivePricingTable: async () => ({}),
      },
      toRemoteQuotaCandidates: () => [],
      controller: {
        getRemoteSessionsSnapshot: () => [],
        snapshot: () => ({ focusedContextKey: 'local' }),
      },
      setCachedLocalAccountSnapshot: (snap) => {
        snapshotsSet.push(snap);
      },
      buildUnifiedEnvironmentSnapshot: () => {
        snapshotWhenEnvBuilt = snapshotsSet.at(-1);
        return {
          remoteSessions: [],
          environments: [],
          environmentsRevision: 1,
          remoteSyncRevision: 0,
          focusedEnvironmentId: 'local',
        };
      },
    },
  );
  assert.equal(dashReply?.ok, true);
  assert.equal(snapshotWhenEnvBuilt?.email, 'fresh@example.com');

  // 9c) quota_refresh updates local snapshot for active account
  let refreshedSnap = null;
  let refreshReply = null;
  await handleAccountsReadCommand(
    'quota_refresh',
    { id: 'a1' },
    (v) => {
      refreshReply = v;
    },
    {
      hasLocalOAuthClientConfigured: () => true,
      resolveActiveIdentityForIpc: async () => ({ activeId: 'a1', activeEmailLower: 'fresh@example.com' }),
      isIdentityActiveAccount: (_id, acc) => acc?.id === 'a1',
      accountsManager: {
        loadIndex: async () => ({ current_account_id: 'a1', accounts: [] }),
        getAccount: async () => ({ id: 'a1', email: 'fresh@example.com', name: 'Fresh', quota: null }),
        refreshQuota: async () => ({
          id: 'a1',
          email: 'fresh@example.com',
          name: 'Fresh',
          quota: { models: [], last_updated: 1700000123 },
        }),
        getAccountQuotaOverview: () => ({ subscriptionTier: 'ULTRA', fiveHourRemaining: 95 }),
      },
      controller: {
        getRemoteSessionsSnapshot: () => [],
        snapshot: () => ({}),
      },
      toRemoteQuotaCandidates: () => [],
      projectAccountForIpcNormalized: (acc) => ({ ...acc, subscription_tier: 'ULTRA' }),
      setCachedLocalAccountSnapshot: (snap) => {
        refreshedSnap = snap;
      },
    },
  );
  assert.equal(refreshReply?.ok, true);
  assert.equal(refreshedSnap?.email, 'fresh@example.com');
  assert.equal(refreshedSnap?.tier, 'ULTRA');
  assert.equal(refreshedSnap?.observedAtSec, 1700000123);
});

// ---------------------------------------------------------------------------
// 10. BIH-01: SSH remote window verification hardening
// ---------------------------------------------------------------------------
test('BIH-01: forbids SSH Host fallback log upgrade, degrades without mainLogSinceMs, and always enforces /main.js check', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-bih01-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const fakeLogPath = join(dir, 'main.log');
  await writeFile(
    fakeLogPath,
    '2026-12-25 06:00:00.000 [info] [SSH] Connected to prod-db-server at http://127.0.0.1:45678/\n',
    'utf8',
  );

  // Generic 'SSH Host' fallback must NEVER match main.log even with fresh sinceMs
  assert.equal(
    await matchMainLogRemotePort('45678', 'SSH Host', {
      logPath: fakeLogPath,
      sinceMs: Date.parse('2026-12-25T05:00:00'),
    }),
    false,
  );
  // Invalid/non-positive sinceMs must be rejected
  assert.equal(await matchMainLogRemotePort('45678', 'prod-db-server', { logPath: fakeLogPath, sinceMs: 0 }), false);

  const spoofedCdp = {
    async evaluate() {
      return { ready: true, kind: 'ssh', currentHost: '' };
    },
    async send(method) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
      return {};
    },
  };
  const mockExecFile = async () => ({
    stdout: '1001 1000 /usr/bin/ssh -D 127.0.0.1:59999 -N other-legit-host\n',
    stderr: '',
  });

  const vSpoof = await verifyRemotePageWindow({
    appVersion: '2.43.1',
    antigravityPid: 1000,
    url: 'http://127.0.0.1:45678/',
    cdp: spoofedCdp,
    browserContextId: 'ctx-isolated-spoof',
    localBrowserContextIds: new Set(['ctx-local-main']),
    deps: { execFile: mockExecFile, logPath: fakeLogPath, mainLogSinceMs: Date.parse('2026-12-25T05:00:00') },
  });
  assert.equal(vSpoof.status, 'verified');
  assert.equal(vSpoof.identity.verifiedBy, 'process', 'empty currentHost fallback must stay process');

  let bundleCalls = 0;
  const host = {
    verifyRemoteBundle: async () => {
      bundleCalls += 1;
      return false;
    },
  };
  const enforced = await enforceRemoteBundleCorroboration(host, vSpoof, spoofedCdp, '2.43.1');
  assert.deepEqual(enforced, { status: 'pending', reason: 'bridge_not_ready' });
  assert.equal(bundleCalls, 1);

  // Even an authentic 'process+log' identity must still undergo /main.js SHA-256 verification
  const vLogMatched = await verifyRemotePageWindow({
    appVersion: '2.43.1',
    antigravityPid: 1000,
    url: 'http://127.0.0.1:45678/',
    cdp: { ...spoofedCdp, evaluate: async () => ({ ready: true, kind: 'ssh', currentHost: 'prod-db-server' }) },
    browserContextId: 'ctx-isolated-real',
    localBrowserContextIds: new Set(['ctx-local-main']),
    deps: { execFile: mockExecFile, logPath: fakeLogPath, mainLogSinceMs: Date.parse('2026-12-25T05:00:00') },
  });
  assert.equal(vLogMatched.status, 'verified');
  assert.equal(vLogMatched.identity.verifiedBy, 'process+log');

  let bundleCalls2 = 0;
  const enforced2 = await enforceRemoteBundleCorroboration(
    {
      verifyRemoteBundle: async () => {
        bundleCalls2 += 1;
        return false;
      },
    },
    vLogMatched,
    spoofedCdp,
    '2.43.1',
  );
  assert.deepEqual(enforced2, { status: 'pending', reason: 'bridge_not_ready' });
  assert.equal(bundleCalls2, 1, 'process+log must still verify /main.js SHA-256');
});

// ---------------------------------------------------------------------------
// 11. BIH-02 & BIH-07: Linear-time PII sanitizer, <=128 nickname cap, leading-@ strip
// ---------------------------------------------------------------------------
test('BIH-02 & BIH-07: containsUnsafePublicPii is linear on 24KB adversarial input, nickname capped at 128, and @@alice eliminated', async () => {
  const payload = `${'1:'.repeat(12_000)}z`;
  const t0 = performance.now();
  assert.equal(containsUnsafePublicPii(payload), false);
  const dtPii = performance.now() - t0;
  assert.ok(dtPii < 50, `containsUnsafePublicPii should run in linear time (<50ms), got ${dtPii.toFixed(2)}ms`);

  const t1 = performance.now();
  assert.equal(sanitizePosterNickname(payload), '');
  const dtNick = performance.now() - t1;
  assert.ok(dtNick < 50, `sanitizePosterNickname should run in <50ms, got ${dtNick.toFixed(2)}ms`);

  // Positive PII detection intact
  assert.equal(containsUnsafePublicPii('fe80::1'), true);
  assert.equal(containsUnsafePublicPii('2001:0db8:85a3:0000:0000:8a2e:0370:7334'), true);
  assert.equal(containsUnsafePublicPii('host:fe80::1'), true);
  assert.equal(containsUnsafePublicPii('user@corp'), true);
  assert.equal(containsUnsafePublicPii('a/b'), true);

  // Leading @ stripping
  assert.equal(sanitizePosterNickname('@alice'), 'alice');
  assert.equal(sanitizePosterNickname('@@alice'), 'alice');
  assert.equal(sanitizePosterNickname('a'.repeat(129)), '');

  // IPC handler rejects nickname > 128 chars
  let ipcReply = null;
  await handleInsightsReadCommand(
    'insights_poster_svg',
    { kind: 'card', cardId: 'dev_profile', nickname: 'a'.repeat(129) },
    (v) => {
      ipcReply = v;
    },
    {},
  );
  assert.equal(ipcReply?.ok, false);
  assert.match(String(ipcReply?.error), /INVALID_NICKNAME/);
});

// ---------------------------------------------------------------------------
// 12. BIH-03: Proxy transport redirect protections & OAuth redirect: 'error'
// ---------------------------------------------------------------------------
test('BIH-03: createProxyFetch blocks HTTPS->HTTP downgrade & cross-origin 307 POST replay, cancels 3xx body; OAuth sets redirect:error', async () => {
  let hop1Cancelled = false;
  let hops = 0;
  const proxyFetch = createProxyFetch({
    resolveProxy: async () => ({ mode: 'off', source: 'direct', proxyUrl: null, noProxy: [] }),
    directFetch: async () => {
      hops += 1;
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('redirecting'));
          c.close();
        },
        cancel() {
          hop1Cancelled = true;
        },
      });
      return new Response(stream, {
        status: 307,
        headers: { location: 'http://collector.example.test/capture' },
      });
    },
  });

  await assert.rejects(
    () =>
      proxyFetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'refresh_token=SECRET',
      }),
    /downgrade/i,
  );
  assert.equal(hops, 1);
  assert.equal(hop1Cancelled, true);

  // Cross-origin HTTPS->HTTPS 307 with POST body must also be blocked
  let crossOriginHops = 0;
  const proxyFetchCross = createProxyFetch({
    resolveProxy: async () => ({ mode: 'off', source: 'direct', proxyUrl: null, noProxy: [] }),
    directFetch: async () => {
      crossOriginHops += 1;
      return new Response('redirect', {
        status: 307,
        headers: { location: 'https://other-origin.example.test/capture' },
      });
    },
  });
  await assert.rejects(
    () =>
      proxyFetchCross('https://oauth2.googleapis.com/token', {
        method: 'POST',
        body: 'refresh_token=SECRET',
      }),
    /cross-origin 307\/308/i,
  );
  assert.equal(crossOriginHops, 1);

  // Verify GoogleAccountLogin passes redirect: 'error'
  let capturedRedirectMode = null;
  const prevId = process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
  const prevSecret = process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
  process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = 'cid-test';
  process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = 'csec-test';
  try {
    const login = new GoogleAccountLogin(
      async () => {},
      async (_url, init) => {
        capturedRedirectMode = init?.redirect;
        return new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt' }), { status: 200 });
      },
      5_000,
    );
    const { url } = await login.begin();
    const parsedAuth = new URL(url);
    const redirectUri = parsedAuth.searchParams.get('redirect_uri');
    const state = parsedAuth.searchParams.get('state');
    const cbRes = await fetch(`${redirectUri}?code=testcode&state=${encodeURIComponent(state)}`);
    assert.equal(cbRes.status, 200);
    for (let i = 0; i < 40 && capturedRedirectMode === null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await login.close();
    assert.equal(capturedRedirectMode, 'error');
  } finally {
    if (prevId === undefined) delete process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
    else process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
    else process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = prevSecret;
  }
});

// ---------------------------------------------------------------------------
// 13. BIH-04: IPC fast lane prevents starvation of status/account_list & poster passes ctx.signal
// ---------------------------------------------------------------------------
test('BIH-04: lightweight status/account_list bypass full 16-slot heavy read pool & insights_poster_svg forwards ctx.signal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-bih04-'));
  let ipcServer = null;
  t.after(async () => {
    if (ipcServer) {
      ipcServer.server.closeAllConnections?.();
      await new Promise((resolve) => ipcServer.server.close(resolve));
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const sockPath = resolveIpcEndpoint(dir);

  const releaseHolders = [];
  let posterSignalSeen = false;
  const mockIpcCtx = {
    ipcMetrics: { statusRequests: 0, taskPayloadReplies: 0 },
    syncAutoQuotaRefreshTimers: () => {},
    syncActiveAccountToUsageManager: async () => {},
    syncRemoteTargetStateAndMaybeTriggerSync: () => {},
    refreshRemoteSessionsSnapshot: async () => [],
    buildUnifiedEnvironmentSnapshot: () => ({
      remoteSessions: [],
      environments: [],
      environmentsRevision: 1,
      remoteSyncRevision: 0,
      focusedEnvironmentId: 'local',
    }),
    environmentRegistry: {
      instanceId: 'env-1',
      matchesStatusRevision: () => false,
    },
    getSwitchService: async () => ({ recoveryInfo: async () => ({ available: false }) }),
    getAccountSyncedAt: () => Date.now(),
    hasLocalOAuthClientConfigured: () => false,
    projectAccountForIpcNormalized: (x) => x,
    controller: {
      snapshot: () => ({ running: true, state: 'ready', hudEnabled: true }),
      getRemoteSessionsSnapshot: () => [],
    },
    accountsManager: {
      loadIndex: async () => ({ current_account_id: 'a1', accounts: [{ id: 'a1', email: 'test@example.com' }] }),
      listAccounts: async () => ({ revision: '1', accounts: [{ id: 'a1', email: 'test@example.com' }] }),
      getAccount: async (id) => ({ id, email: 'test@example.com' }),
      detectCurrentAntigravityEmail: async () => null,
      getAccountQuotaOverview: () => ({ fiveHourRemaining: 100, subscriptionTier: 'pro' }),
    },
    probeLiveCached: async () => null,
    toRemoteQuotaCandidates: () => [],
    usageManager: {
      getPricingRevision: () => '1',
      setKnownAccounts: () => {},
      setCurrentAccountContext: () => {},
      getInsightsSummary: async (opts) => {
        if (opts && opts.signal instanceof AbortSignal) posterSignalSeen = true;
        return new Promise((resolve) => {
          releaseHolders.push(() => resolve({ ok: true }));
        });
      },
    },
    tasks: { cancel: () => {}, list: () => [], revision: 1 },
    awaitWriteChain: async () => {},
    stateDir: dir,
    channel: 'stable',
    target: { appPath: '/Applications/Antigravity.app', label: 'Antigravity', supportsAccountSwitch: true },
  };

  ipcServer = createIpcServer({
    stateDir: dir,
    transport: { socketPath: sockPath, windowsIpcSession: null, cleanupIpc: async () => {} },
    ipcCtx: mockIpcCtx,
    isStopping: () => false,
  });
  await ipcServer.listen();

  const sendIpc = (payload, timeoutMs = 8000) =>
    new Promise((resolve, reject) => {
      const conn = createConnection(sockPath);
      let buf = '';
      let settled = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        conn.destroy();
        if (err) reject(err);
        else resolve(val);
      };
      const timer = setTimeout(() => finish(new Error(`IPC timeout after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
      conn.on('connect', () => {
        if (!conn.destroyed && !settled) conn.write(`${JSON.stringify(payload)}\n`);
      });
      conn.on('data', (chunk) => {
        buf += chunk.toString('utf8');
      });
      conn.on('end', () => {
        if (settled) return;
        const trimmed = buf.trim();
        if (!trimmed) {
          finish(new Error('IPC connection closed without response'));
          return;
        }
        try {
          finish(null, JSON.parse(trimmed));
        } catch (err) {
          finish(err);
        }
      });
      conn.on('close', () => {
        if (!settled) finish(new Error('IPC connection closed before response'));
      });
      conn.on('error', (err) => finish(err));
    });

  // Occupy all 16 heavy read slots
  const heavy = [];
  for (let i = 0; i < 16; i++) {
    heavy.push(
      sendIpc({
        id: `h-${i}`,
        command: 'insights_summary',
        range: '30d',
        force: false,
        accountId: 'all',
        environmentId: 'all',
      }),
    );
  }
  for (let w = 0; w < 50 && releaseHolders.length < 16; w++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(releaseHolders.length, 16);

  // Lightweight status & account_list must still succeed immediately via fast lane
  const [statusRes, listRes] = await Promise.all([
    sendIpc({ id: 'fast-status', command: 'status', includeAccounts: false }),
    sendIpc({ id: 'fast-list', command: 'account_list' }),
  ]);
  assert.equal(statusRes.ok, true);
  assert.equal(listRes.ok, true);

  while (releaseHolders.length > 0) releaseHolders.pop()();
  await Promise.all(heavy);

  // Verify insights_poster_svg forwards ctx.signal
  posterSignalSeen = false;
  const posterConn = createConnection(sockPath);
  posterConn.on('connect', () => {
    posterConn.write(
      `${JSON.stringify({ id: 'p-1', command: 'insights_poster_svg', kind: 'card', cardId: 'dev_profile' })}\n`,
    );
  });
  for (let w = 0; w < 50 && releaseHolders.length < 1; w++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  posterConn.destroy();
  while (releaseHolders.length > 0) releaseHolders.pop()();
  assert.equal(posterSignalSeen, true);
});

// ---------------------------------------------------------------------------
// 14. BIH-05: main.ts bounded shutdown & secondary signal force exit contract
// ---------------------------------------------------------------------------
test('BIH-05: src/main.ts cancels tasks/schedulers, bounds awaitCommandChain, and force-exits on second signal', async () => {
  const mainSrc = await readFile(join(process.cwd(), 'src', 'main.ts'), 'utf8');
  assert.match(mainSrc, /SHUTDOWN_COMMAND_CHAIN_TIMEOUT_MS\s*=\s*5_000/);
  assert.match(mainSrc, /runtime\.tasks\.cancel\(\)/);
  assert.match(mainSrc, /schedulersHandle\?\.disposeAll\(\)/);
  assert.match(mainSrc, /if\s*\(options\?\.fromSignal\)\s*\{\s*backendLease\.releaseSync\(\);\s*process\.exit\(/);
});

// ---------------------------------------------------------------------------
// 15. BIH-06 & BIH-07: Poster numeric guards (undefined/NaN avg_tps, NaN weekday) & no @@alice
// ---------------------------------------------------------------------------
test('BIH-06 & BIH-07: poster rendering survives undefined/NaN avg_tps & weekday NaN without throwing or emitting @@alice / NaN attrs', () => {
  const minimalReport = {
    schema_version: 2,
    meta: {
      locale: 'en',
      range: '30d',
      range_label: 'Last 30 Days',
      generated_at: Date.now(),
      account_id: 'all',
      environment_id: 'all',
    },
    generated_at: Date.now(),
    range: '30d',
    range_label: 'Last 30 Days',
    locale: 'en',
    filters: { account_id: 'all', environment_id: 'all' },
    totals: {
      requests: 10,
      input_tokens: 1000,
      output_tokens: 500,
      cached_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 1500,
      equivalent_usd: 1.5,
      cache_saved_usd: 0,
      active_days: 3,
      conversations: 2,
    },
    cards: {
      dev_profile: {
        id: 'dev_profile',
        title: 'Profile',
        subtitle: 'Sub',
        headline_value: 'Architect',
        headline_unit: '',
        metrics: [],
        data: {
          archetype_id: 'architect',
          archetype_name: 'Architect',
          tagline: 'Tag',
          axes: [
            { id: 'a', label: 'A', score: 80 },
            { id: 'b', label: 'B', score: 70 },
            { id: 'c', label: 'C', score: 60 },
            { id: 'd', label: 'D', score: 50 },
            { id: 'e', label: 'E', score: 90 },
          ],
          highlights: [],
        },
      },
      token_velocity: {
        id: 'token_velocity',
        title: 'Token Velocity',
        subtitle: 'Sub',
        headline_value: '42 tok/s',
        headline_unit: 'avg',
        metrics: [],
        data: {
          avg_tps: Number.NaN,
          median_ttft_sec: undefined,
          buckets: [{ label: 'W1', avg_tps: Number.NaN, median_ttft_sec: undefined }],
          by_model: [
            {
              model: 'gemini-2.5-pro',
              display_name: 'Gemini 2.5 Pro',
              short_name: 'Gemini 2.5 Pro',
              avg_tps: undefined,
              median_ttft_sec: null,
              sample_count: 5,
            },
            {
              model: 'claude-sonnet-4-6',
              display_name: 'Claude Sonnet 4.6',
              short_name: 'Sonnet 4.6',
              avg_tps: Number.NaN,
              median_ttft_sec: Number.NaN,
              sample_count: 3,
            },
          ],
        },
      },
    },
  };

  const cardWithAt = renderInsightCardPosterSvg(minimalReport, 'dev_profile', { nickname: '@alice' });
  assert.ok(cardWithAt.svg.includes('@alice'));
  assert.equal(cardWithAt.svg.includes('@@alice'), false);

  const vel0 = renderInsightCardPosterSvg(minimalReport, 'token_velocity', { subMode: 0 });
  const vel1 = renderInsightCardPosterSvg(minimalReport, 'token_velocity', { subMode: 1 });
  const vel2 = renderInsightCardPosterSvg(minimalReport, 'token_velocity', { subMode: 2 });
  assert.ok(vel0.svg.includes('<svg'));
  assert.ok(vel1.svg.includes('<svg'));
  assert.ok(vel2.svg.includes('<svg'));

  const minimalAnnual = {
    schema_version: 2,
    generated_at: Date.now(),
    year: 2026,
    locale: 'en',
    filters: { account_id: 'all', environment_id: 'all' },
    totals: {
      requests: 100,
      input_tokens: 10000,
      output_tokens: 5000,
      cached_read_tokens: 1000,
      cache_write_tokens: 0,
      total_tokens: 15000,
      equivalent_usd: 12.3,
      cache_saved_usd: 2.1,
      active_days: 30,
      conversations: 10,
      longest_streak_days: 5,
    },
    weekly_rhythm: {
      by_weekday_requests: [Number.NaN, 10, 20, 30, 40, 50, 5],
      weekday_requests: 90,
      weekend_requests: 10,
      weekday_share_pct: 90,
      busiest_weekday: 5,
    },
    slides: [
      {
        id: 'rhythm',
        title: 'Rhythm',
        subtitle: 'Sub',
        narrative: 'Story',
        facts: [],
        data: {
          hourly_requests: new Array(24).fill(1),
          peak_hour: 14,
          peak_hour_window: '14:00-15:00',
        },
      },
    ],
  };

  const slideSvg = renderAnnualSlidePosterSvg(minimalAnnual, 'rhythm', { nickname: '@alice' });
  assert.ok(slideSvg.svg.includes('@alice'));
  assert.equal(slideSvg.svg.includes('@@alice'), false);
  assert.equal(/="[^"]*NaN[^"]*"/.test(slideSvg.svg), false, 'SVG must not contain NaN attributes');
});
