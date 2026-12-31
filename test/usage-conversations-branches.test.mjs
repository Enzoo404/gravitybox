import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DEFAULT_API_PRICES } from '../dist/pricing.js';
import {
  buildConversationScopeCacheKey,
  clearLedgerConversationsCacheForTests,
  ledgerConversationsPage,
  lookupCachedConversationTuples,
} from '../dist/usage/aggregate-conversations-page.js';
import {
  accumulateConversationEvent,
  finalizeConversationsPage,
  materializeConversationEntries,
  queryInMemoryUsageConversationsPage,
  sliceMaterializedConversationsPage,
} from '../dist/usage/conversation-aggregator.js';
import {
  derivePublicConversationId,
  derivePublicConversationIdFromPayloadJson,
  extractLocalConversationUuid,
  normalizeConversationSortBy,
  normalizePublicConversationIdFilter,
  registerConversationIdFunctions,
  resolveConversationSourceKind,
} from '../dist/usage/conversation-id.js';
import {
  clearConversationMetadataCacheForTests,
  EMPTY_CONVERSATION_METADATA_INDEX,
  extractWorkspaceBasename,
  loadConversationMetadataIndex,
} from '../dist/usage/conversation-metadata.js';
import {
  V3_EVENTS_TABLE_SQL,
  V3_INDEXES_AND_TRIGGERS_SQL,
  V3_SECONDARY_TABLES_SQL,
} from '../dist/usage/ledger-schema-v3.js';
import { UsageLedger } from '../dist/usage-ledger.js';

function fixedMiddaySec() {
  return Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
}

function makeV3Db() {
  const db = new DatabaseSync(':memory:');
  db.exec(V3_EVENTS_TABLE_SQL);
  for (const sql of V3_SECONDARY_TABLES_SQL) db.exec(sql);
  for (const sql of V3_INDEXES_AND_TRIGGERS_SQL) db.exec(sql);
  db.exec('PRAGMA user_version = 3;');
  return db;
}

function insertV3Event(db, ev, seq) {
  const payload = JSON.stringify(ev);
  db.prepare(
    `INSERT INTO events(
      event_key, timestamp, source_id, legacy_event_key, account_id, account_email, account_email_lower,
      account_confidence, env_kind, env_id, env_label, trajectory_id, model, thinking_effort,
      input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens,
      streaming_duration_seconds, turn_index, db_file, created_seq, updated_seq, is_synthetic, is_superseded
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
  ).run(
    ev.event_key,
    ev.timestamp_seconds,
    ev.source_id ?? '',
    ev.legacy_event_key ?? '',
    ev.account_id ?? '',
    ev.account_email ?? '',
    String(ev.account_email ?? '')
      .trim()
      .toLowerCase(),
    ev.account_confidence ?? 'observed',
    ev.environment_kind ?? 'local',
    ev.environment_id ?? 'local',
    ev.environment_label ?? '',
    ev.trajectory_id ?? '',
    ev.model,
    ev.thinking_effort ?? '',
    ev.input_tokens ?? 0,
    ev.output_tokens ?? 0,
    ev.cached_tokens ?? 0,
    ev.cache_write_tokens ?? 0,
    ev.total_tokens ?? 0,
    ev.streaming_duration_seconds ?? null,
    ev.turn_index ?? null,
    ev.db_file ?? '',
    seq,
    seq,
  );
  db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES (?, ?, ?, ?)').run(
    seq,
    ev.event_key,
    ev.timestamp_seconds,
    payload,
  );
}

test('conversation-id: normalization, source kind, UUID extraction, payload JSON and SQLite UDF cache', () => {
  assert.equal(normalizeConversationSortBy('TOKENS'), 'tokens');
  assert.equal(normalizeConversationSortBy('requests'), 'requests');
  assert.equal(normalizeConversationSortBy('recent'), 'recent');
  assert.equal(normalizeConversationSortBy('unknown'), 'cost');
  assert.equal(normalizeConversationSortBy(null), 'cost');

  assert.equal(normalizePublicConversationIdFilter('  AABBCC112233  '), 'aabbcc112233');
  assert.equal(normalizePublicConversationIdFilter('not-hex-1234'), undefined);
  assert.equal(normalizePublicConversationIdFilter(42), undefined);

  assert.equal(resolveConversationSourceKind({ env_kind: 'ssh' }), 'ssh');
  assert.equal(resolveConversationSourceKind({ environment_id: 'ssh:prod-node' }), 'ssh');
  assert.equal(resolveConversationSourceKind({ source_id: 'antigravity-cli:session-1' }), 'cli');
  assert.equal(resolveConversationSourceKind({ db_file: 'conv.db' }), 'ide');

  const uuid1 = '11111111-2222-3333-4444-555555555555';
  const uuid2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  assert.equal(extractLocalConversationUuid({ env_kind: 'ssh', db_file: `${uuid1}.db` }), null);
  assert.equal(extractLocalConversationUuid({ db_file: `C:\\Users\\demo\\${uuid1}.pb` }), uuid1);
  assert.equal(extractLocalConversationUuid({ source_id: `ide/${uuid2}/events` }), uuid2);
  assert.equal(extractLocalConversationUuid({ trajectory_id: uuid2.toUpperCase() }), uuid2);
  assert.equal(extractLocalConversationUuid({ db_file: 'plain.db', trajectory_id: 'short' }), null);

  const parentMap = new Map([[uuid2, uuid1]]);
  assert.equal(
    derivePublicConversationId({ db_file: `${uuid2}.db` }, parentMap),
    derivePublicConversationId({ db_file: `${uuid1}.db` }, parentMap),
  );
  // Anonymous fallback when no session fields exist
  const anonA = derivePublicConversationId({ event_key: 'k1', timestamp_seconds: 100, model: 'm1', total_tokens: 10 });
  const anonB = derivePublicConversationId({ event_key: 'k2', timestamp_seconds: 100, model: 'm1', total_tokens: 10 });
  assert.match(anonA, /^[0-9a-f]{12}$/);
  assert.notEqual(anonA, anonB);

  // Payload JSON helper (valid, empty, malformed)
  assert.equal(derivePublicConversationIdFromPayloadJson('', 'k1'), '');
  assert.equal(derivePublicConversationIdFromPayloadJson('{bad', 'k1'), '');
  assert.equal(
    derivePublicConversationIdFromPayloadJson(JSON.stringify({ db_file: `${uuid2}.db` }), 'k1', parentMap),
    derivePublicConversationId({ db_file: `${uuid1}.db` }),
  );

  // SQLite UDF registration + cache hit/miss + anon fallback + payload UDF
  const db = new DatabaseSync(':memory:');
  try {
    registerConversationIdFunctions(db, parentMap);
    const id1 = db
      .prepare('SELECT gb_conv_id(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS id')
      .get('local', 'local', '', '', '', `${uuid2}.db`, 'e1', 100, 'm', 10).id;
    // Cache hit for identical session tuple
    const id2 = db
      .prepare('SELECT gb_conv_id(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS id')
      .get('local', 'local', '', '', '', `${uuid2}.db`, 'e2', 200, 'm', 20).id;
    assert.equal(id1, id2);
    // Group-key branch inside UDF (SSH)
    const sshId = db
      .prepare('SELECT gb_conv_id(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS id')
      .get('ssh', 'ssh:box', 'box', 'traj-remote-1', 'remote:1', '', 'e3', 300, 'm', 30).id;
    assert.match(sshId, /^[0-9a-f]{12}$/);
    // No session fields -> anonymous fallback
    const anonSql = db
      .prepare('SELECT gb_conv_id(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS id')
      .get('local', 'local', '', '', '', '', 'anon-key', 400, 'm', 40).id;
    assert.match(anonSql, /^[0-9a-f]{12}$/);
    // Payload UDF
    const payId = db
      .prepare('SELECT gb_conv_id_payload(?, ?) AS id')
      .get(JSON.stringify({ db_file: `${uuid1}.db` }), 'e1').id;
    assert.equal(payId, id1);
  } finally {
    db.close();
  }
});

test('conversation-metadata: workspace basename extraction, cycle guards, schema variants, WAL cache and corruption fallback', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-conv-meta-'));
  t.after(() => {
    clearConversationMetadataCacheForTests();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // extractWorkspaceBasename edge cases
  assert.equal(extractWorkspaceBasename(null), undefined);
  assert.equal(extractWorkspaceBasename('   '), undefined);
  assert.equal(extractWorkspaceBasename('["file:///Users/demo/work/gravitybox"]'), 'gravitybox');
  assert.equal(extractWorkspaceBasename('[invalid-json'), '[invalid-json');
  assert.equal(extractWorkspaceBasename('file:///C:/\nfile:///Users/alice/my%20repo/'), 'my repo');
  assert.equal(extractWorkspaceBasename('file:///Users/alice/bad%ZZname'), 'bad%ZZname');
  assert.equal(extractWorkspaceBasename('file:///'), undefined);
  assert.equal(extractWorkspaceBasename('C:\\'), undefined);
  assert.equal(extractWorkspaceBasename('custom://host/folder/proj-a, /Users/demo/other'), 'proj-a');

  // Empty/missing/0-byte file
  assert.equal(loadConversationMetadataIndex(''), EMPTY_CONVERSATION_METADATA_INDEX);
  assert.equal(loadConversationMetadataIndex(join(dir, 'missing.db')), EMPTY_CONVERSATION_METADATA_INDEX);
  const emptyFile = join(dir, 'empty.db');
  writeFileSync(emptyFile, '');
  assert.equal(loadConversationMetadataIndex(emptyFile), EMPTY_CONVERSATION_METADATA_INDEX);

  // Corrupt DB fallback
  const corruptDb = join(dir, 'corrupt.db');
  writeFileSync(corruptDb, 'not a sqlite db');
  assert.equal(loadConversationMetadataIndex(corruptDb), EMPTY_CONVERSATION_METADATA_INDEX);

  // DB without expected tables
  const noTablesPath = join(dir, 'no-tables.db');
  const noTablesDb = new DatabaseSync(noTablesPath);
  noTablesDb.exec('CREATE TABLE other(id TEXT);');
  noTablesDb.close();
  assert.equal(loadConversationMetadataIndex(noTablesPath), EMPTY_CONVERSATION_METADATA_INDEX);

  // DB with alternate column names (child_id/parent_id + id/parent_id/agent_name), cycle guard & WAL cache
  const metaPath = join(dir, 'summaries.db');
  const rootId = '11111111-1111-1111-1111-111111111111';
  const childId = '22222222-2222-2222-2222-222222222222';
  const grandChildId = '33333333-3333-3333-3333-333333333333';
  const cycA = '44444444-4444-4444-4444-444444444444';
  const cycB = '55555555-5555-5555-5555-555555555555';
  const longTitle = `${'A'.repeat(200)}\u0007\nline2`;
  const mdb = new DatabaseSync(metaPath);
  mdb.exec('PRAGMA journal_mode = WAL;');
  mdb.exec('CREATE TABLE conversation_parents(child_id TEXT, parent_id TEXT);');
  mdb.exec(
    'CREATE TABLE conversation_summaries(id TEXT, title TEXT, workspace_uris TEXT, parent_id TEXT, agent_name TEXT);',
  );
  mdb.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(childId, rootId);
  mdb.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(grandChildId, childId);
  mdb.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(cycA, cycB);
  mdb.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(cycB, cycA);
  mdb
    .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)')
    .run(rootId, longTitle, '["file:///Users/demo/project-alpha"]', null, 'planner');
  mdb
    .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)')
    .run('not-a-uuid', 'Ignored', null, null, null);
  mdb
    .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)')
    .run(childId, 'Subtask', 'file:///Users/demo/sub-ws', rootId, 'worker');

  // Load while WAL is active (exercises WAL stat branch)
  clearConversationMetadataCacheForTests();
  const idx1 = loadConversationMetadataIndex(metaPath);
  assert.equal(idx1.resolveRootUuid(grandChildId), rootId);
  assert.equal(idx1.resolveRootUuid(''), '');
  // Cycle breaks without infinite loop
  assert.ok([cycA, cycB].includes(idx1.resolveRootUuid(cycA)));
  const rootMeta = idx1.getMeta(rootId.toUpperCase());
  assert.ok(rootMeta?.title?.endsWith('…'));
  assert.equal(rootMeta?.workspaceName, 'project-alpha');
  assert.equal(rootMeta?.agentName, 'planner');

  // Cache hit returns identical index reference
  const idx2 = loadConversationMetadataIndex(metaPath);
  assert.equal(idx2, idx1);

  mdb.close();
  // Advance mtime to confirm invalidation
  const future = new Date(Date.now() + 5000);
  utimesSync(metaPath, future, future);
  const idx3 = loadConversationMetadataIndex(metaPath);
  assert.notEqual(idx3, idx1);
});

test('conversation-aggregator: sorting tie-breakers, search matchers, subagent workspace fallback, and in-memory filters', () => {
  const nowSec = fixedMiddaySec();
  const rootUuid = 'aaaaaaaa-1111-2222-3333-444444444444';
  const subUuid = 'bbbbbbbb-1111-2222-3333-444444444444';
  const parentMap = new Map([[subUuid, rootUuid]]);
  const byUuid = new Map([
    [rootUuid, { uuid: rootUuid, title: 'Orbit Refactor' }],
    [subUuid, { uuid: subUuid, workspaceName: 'sub-workspace', parentUuid: rootUuid }],
  ]);
  const metaIndex = {
    byUuid,
    parentMap,
    resolveRootUuid: (u) => parentMap.get(u.toLowerCase()) ?? u.toLowerCase(),
    getMeta: (u) => byUuid.get(u.toLowerCase()),
  };

  const buckets = new Map();
  // Subagent arrives first (timestamp newer, missing account email), parent arrives later with earlier ts + email
  accumulateConversationEvent(
    buckets,
    {
      event_key: 'sub-1',
      timestamp_seconds: nowSec - 10,
      db_file: `${subUuid}.db`,
      model: 'claude-sonnet-4-6',
      thinking_effort: 'high',
      input_tokens: 0,
      output_tokens: 100,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 100,
      turn_index: 3,
      streaming_duration_seconds: 2,
    },
    'claude-sonnet-4-6',
    null,
    metaIndex,
  );
  accumulateConversationEvent(
    buckets,
    {
      event_key: 'root-1',
      timestamp_seconds: nowSec - 50,
      db_file: `${rootUuid}.db`,
      account_email: 'alice@example.invalid',
      account_confidence: 'observed',
      model: 'claude-opus-4-6',
      input_tokens: 0,
      output_tokens: 100,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 100,
      streaming_duration_seconds: 2,
    },
    'claude-opus-4-6',
    0.25,
    metaIndex,
  );
  // CLI conversation + SSH conversation for search & tie-breaker tests
  accumulateConversationEvent(
    buckets,
    {
      event_key: 'cli-1',
      timestamp_seconds: nowSec - 20,
      source_id: 'antigravity-cli:s1',
      model: 'gemini-3-flash',
      input_tokens: 100,
      output_tokens: 100,
      cached_tokens: 50,
      cache_write_tokens: 0,
      total_tokens: 250,
    },
    'gemini-3-flash',
    null,
    metaIndex,
  );
  accumulateConversationEvent(
    buckets,
    {
      event_key: 'ssh-1',
      timestamp_seconds: nowSec - 20,
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-node',
      environment_label: 'gpu-node',
      trajectory_id: 'remote-traj-1',
      model: 'gemini-3-flash',
      input_tokens: 100,
      output_tokens: 100,
      cached_tokens: 50,
      cache_write_tokens: 0,
      total_tokens: 250,
    },
    'gemini-3-flash',
    null,
    metaIndex,
  );

  const entries = materializeConversationEntries(buckets, metaIndex);
  const rootEntry = entries.find((e) => e.row.title === 'Orbit Refactor');
  assert.ok(rootEntry);
  assert.equal(rootEntry.row.workspace_name, 'sub-workspace');
  assert.equal(rootEntry.row.subagent_count, 1);
  assert.equal(rootEntry.row.turn_count, 1); // fallbackTurnKeys used because parent had no turn_index
  assert.equal(rootEntry.row.account_email, 'alice@example.invalid');
  assert.equal(rootEntry.row.primary_model, 'claude-opus-4-6'); // tie-break alphabetically when tokens & count match
  assert.equal(rootEntry.row.cache_hit_rate, null); // promptTokens === 0

  // Search queries: #short_code, workspace, ssh label, cli/agy, model with empty efforts map
  const byCode = sliceMaterializedConversationsPage(entries, 'cost', 0, 10, `#${rootEntry.row.short_code}`);
  assert.equal(byCode.total, 1);
  assert.equal(sliceMaterializedConversationsPage(entries, 'tokens', 0, 10, 'sub-workspace').total, 1);
  assert.equal(sliceMaterializedConversationsPage(entries, 'requests', 0, 10, 'gpu-node').total, 1);
  assert.equal(sliceMaterializedConversationsPage(entries, 'recent', 0, 10, 'agy').total, 1);
  assert.equal(sliceMaterializedConversationsPage(entries, 'cost', 0, 10, 'no-such-match').total, 0);

  // Empty effort set branch in matchesConversationSearchQuery
  const emptyEffortEntry = {
    row: { ...rootEntry.row, title: undefined, workspace_name: undefined },
    modelEfforts: new Map([['claude-opus-4-6', new Set()]]),
  };
  assert.equal(sliceMaterializedConversationsPage([emptyEffortEntry], 'cost', 0, 10, 'opus').total, 1);

  // finalizeConversationsPage pagination + has_more
  const paged = finalizeConversationsPage(buckets, 'recent', 0, 1, { metadataIndex: metaIndex });
  assert.equal(paged.rows.length, 1);
  assert.equal(paged.has_more, true);

  // queryInMemoryUsageConversationsPage guards & filters
  const baseSnapshot = {
    summary: {
      generated_at: nowSec,
      snapshot_id: 'snap-1',
      selected_account_id: 'acc-1',
      selected_environment_id: 'local',
      custom_range: { startSec: nowSec - 100, endExclusiveSec: nowSec + 10 },
    },
    events: [
      {
        event_key: 'e1',
        timestamp_seconds: nowSec - 30,
        account_id: 'acc-1',
        account_email: 'shared@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
        db_file: `${rootUuid}.db`,
        model: 'claude-sonnet-4-6',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
      },
      {
        event_key: 'e2',
        timestamp_seconds: 0,
        account_id: 'acc-1',
        account_email: 'shared@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
        db_file: `${subUuid}.db`,
        model: 'claude-sonnet-4-6',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
      },
      {
        event_key: 'e3',
        timestamp_seconds: nowSec - 30,
        account_id: 'acc-2',
        account_email: 'shared@example.invalid',
        environment_kind: 'ssh',
        environment_id: 'ssh:box',
        db_file: '',
        trajectory_id: 't-ssh',
        model: 'claude-sonnet-4-6',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
      },
    ],
    prices: DEFAULT_API_PRICES,
  };
  const commonOpts = {
    query: '',
    offset: 0,
    limit: 20,
    knownAccounts: [
      { id: 'acc-1', email: 'shared@example.invalid' },
      { id: 'acc-2', email: 'shared@example.invalid' },
    ],
    resolvePricing: () => ({ input: 3, output: 15, cacheRead: 0.3 }),
    resolveCost: () => 0.1,
  };
  assert.throws(() =>
    queryInMemoryUsageConversationsPage({
      ...commonOpts,
      snapshot: baseSnapshot,
      period: 'today',
      accountId: 'acc-2',
    }),
  );
  assert.throws(() =>
    queryInMemoryUsageConversationsPage({
      ...commonOpts,
      snapshot: baseSnapshot,
      period: 'today',
      environmentId: 'ssh:box',
    }),
  );
  assert.throws(() =>
    queryInMemoryUsageConversationsPage({
      ...commonOpts,
      snapshot: { ...baseSnapshot, summary: { ...baseSnapshot.summary, custom_range: undefined } },
      period: 'custom',
    }),
  );
  const customPage = queryInMemoryUsageConversationsPage({
    ...commonOpts,
    snapshot: baseSnapshot,
    period: 'custom',
  });
  assert.equal(customPage.total, 1); // ts=0 skipped in custom range; ssh filtered out
  const allEmailPage = queryInMemoryUsageConversationsPage({
    ...commonOpts,
    snapshot: {
      ...baseSnapshot,
      summary: { generated_at: nowSec, selected_account_id: 'all', selected_environment_id: 'all' },
    },
    period: '7d',
    accountId: 'shared@example.invalid',
    environmentId: 'ssh:box',
  });
  assert.equal(allEmailPage.total, 1);
  const thirtyDayPage = queryInMemoryUsageConversationsPage({
    ...commonOpts,
    snapshot: {
      ...baseSnapshot,
      summary: { generated_at: nowSec, selected_account_id: 'all', selected_environment_id: 'all' },
    },
    period: '30d',
  });
  assert.equal(thirtyDayPage.total, 2);
});

test('aggregate-conversations-page: direct SQLite v3 columnar, append-only, pinned CTE, legacy lock, LRU cache & error guards', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-conv-page-'));
  const db = makeV3Db();
  t.after(() => {
    clearLedgerConversationsCacheForTests();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const nowSec = fixedMiddaySec();
  const baseEv1 = {
    event_key: 'ev-1',
    legacy_event_key: 'legacy-ev-1',
    timestamp_seconds: nowSec - 120,
    source_id: '',
    db_file: '11111111-1111-1111-1111-111111111111.db',
    account_id: 'acc-1',
    account_email: 'alice@example.invalid',
    environment_kind: 'local',
    environment_id: 'local',
    model: 'claude-opus-4-6',
    input_tokens: 1000,
    output_tokens: 500,
    cached_tokens: 0,
    cache_write_tokens: 200,
    total_tokens: 1700,
  };
  const baseEv2 = {
    event_key: 'ev-2',
    timestamp_seconds: nowSec - 60,
    source_id: '',
    db_file: '22222222-2222-2222-2222-222222222222.db',
    account_id: '',
    account_email: 'alice@example.invalid',
    environment_kind: 'local',
    environment_id: 'local',
    model: 'claude-sonnet-4-6',
    input_tokens: 1000,
    output_tokens: 500,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 1500,
  };
  const baseEv3 = {
    event_key: 'ev-3',
    timestamp_seconds: nowSec - 40,
    source_id: 'remote:ssh-1',
    db_file: '',
    trajectory_id: 'ssh-traj-1',
    account_id: '',
    account_email: '',
    environment_kind: 'ssh',
    environment_id: 'ssh:prod',
    environment_label: 'prod',
    model: 'gemini-3-flash',
    input_tokens: 500,
    output_tokens: 200,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 700,
  };
  insertV3Event(db, baseEv1, 1);
  insertV3Event(db, baseEv2, 2);
  insertV3Event(db, baseEv3, 3);

  // Legacy lock for ev-1 (missing cacheWrite triggers lockedMissingCw branch!)
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run(
    'legacy-ev-1',
    JSON.stringify({ input: 15, output: 75, cacheRead: 1.5 }),
    0.05,
  );
  db.prepare('INSERT INTO event_aliases(legacy_key, event_key) VALUES (?, ?)').run('legacy-ev-1', 'ev-1');
  db.prepare('INSERT INTO event_alias_sequences(legacy_key, created_seq) VALUES (?, ?)').run('legacy-ev-1', 1);
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run(
    'ev-2',
    JSON.stringify({ input: 3, output: 15, cacheRead: 0.3 }),
    0.01,
  );
  db.prepare('INSERT INTO snapshot_pins(snapshot_id, revision, expires) VALUES (?, ?, ?)').run(
    'snap-ok',
    3,
    Date.now() + 600_000,
  );
  db.prepare('INSERT INTO snapshot_pins(snapshot_id, revision, expires) VALUES (?, ?, ?)').run(
    'snap-expired',
    3,
    Date.now() - 10_000,
  );

  const mkSnap = (overrides = {}) => ({
    snapshotId: 'snap-ok',
    revision: 3,
    rateRevision: 1,
    generatedAt: nowSec,
    accountId: 'all',
    environmentId: 'all',
    ...overrides,
  });

  // Error guards: expired snapshot, rate_changes, custom without range, account/env mismatch
  assert.throws(() =>
    ledgerConversationsPage(db, {
      snapshot: mkSnap({ snapshotId: 'snap-expired' }),
      period: 'today',
      query: '',
      offset: 0,
      limit: 20,
    }),
  );
  db.prepare('INSERT INTO rate_changes(version, min_event_seq) VALUES (2, 1)').run();
  assert.throws(() =>
    ledgerConversationsPage(db, {
      snapshot: mkSnap({ rateRevision: 1 }),
      period: 'today',
      query: '',
      offset: 0,
      limit: 20,
    }),
  );
  db.prepare('DELETE FROM rate_changes').run();
  assert.throws(() =>
    ledgerConversationsPage(db, { snapshot: mkSnap(), period: 'custom', query: '', offset: 0, limit: 20 }),
  );
  assert.throws(() =>
    ledgerConversationsPage(db, {
      snapshot: mkSnap({ accountId: 'acc-1' }),
      period: 'today',
      query: '',
      offset: 0,
      limit: 20,
      accountId: 'acc-2',
    }),
  );
  assert.throws(() =>
    ledgerConversationsPage(db, {
      snapshot: mkSnap({ environmentId: 'local' }),
      period: 'today',
      query: '',
      offset: 0,
      limit: 20,
      environmentId: 'ssh:prod',
    }),
  );

  // Columnar fastpath: exact revision, legacy email-only match, unattributed, email-form, ssh env, custom, liveFiles
  const pAll = ledgerConversationsPage(db, { snapshot: mkSnap(), period: 'all', query: '', offset: 0, limit: 20 });
  assert.equal(pAll.total, 3);
  // Scope LRU cache hit
  const pAllHit = ledgerConversationsPage(db, { snapshot: mkSnap(), period: 'all', query: '', offset: 0, limit: 20 });
  assert.equal(pAllHit.total, 3);

  const pAccLegacy = ledgerConversationsPage(db, {
    snapshot: mkSnap(),
    period: 'today',
    query: '',
    offset: 0,
    limit: 20,
    accountId: 'acc-1',
    targetEmail: 'alice@example.invalid',
  });
  assert.equal(pAccLegacy.total, 2);

  const pEmailForm = ledgerConversationsPage(db, {
    snapshot: mkSnap(),
    period: '7d',
    query: '',
    offset: 0,
    limit: 20,
    accountId: 'alice@example.invalid',
  });
  assert.equal(pEmailForm.total, 2);

  const pUnattr = ledgerConversationsPage(db, {
    snapshot: mkSnap(),
    period: '30d',
    query: '',
    offset: 0,
    limit: 20,
    accountId: 'unattributed',
    environmentId: 'ssh:prod',
  });
  assert.equal(pUnattr.total, 1);

  const pLocalLive = ledgerConversationsPage(db, {
    snapshot: mkSnap(),
    period: 'custom',
    customRange: { startSec: nowSec - 200, endExclusiveSec: nowSec },
    query: '',
    offset: 0,
    limit: 20,
    environmentId: 'local',
    liveFiles: ['22222222-2222-2222-2222-222222222222.db'],
  });
  assert.equal(pLocalLive.total, 1);

  // Evict LRU cache (>8 distinct scopes)
  for (let i = 0; i < 9; i++) {
    ledgerConversationsPage(db, {
      snapshot: mkSnap(),
      period: 'custom',
      customRange: { startSec: nowSec - 200 - i, endExclusiveSec: nowSec + i },
      query: '',
      offset: 0,
      limit: 10,
    });
  }

  // Append-only revision -> canUseAppendOnlyColumnar path (snapshot at rev 3, current rev 4)
  insertV3Event(
    db,
    {
      ...baseEv3,
      event_key: 'ev-4',
      trajectory_id: 'ssh-traj-2',
      timestamp_seconds: nowSec - 5,
    },
    4,
  );
  const pAppendOnly = ledgerConversationsPage(db, {
    snapshot: mkSnap({ revision: 3, accountId: 'acc-1', resolvedAccountEmail: 'alice@example.invalid' }),
    period: 'today',
    query: '',
    offset: 0,
    limit: 20,
  });
  assert.equal(pAppendOnly.total, 2);

  // Non-append-only revision (update an earlier event_key at rev 5) -> forces pinned CTE fallback path!
  db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES (5, ?, ?, ?)').run(
    'ev-1',
    nowSec - 120,
    JSON.stringify({ ...baseEv1, total_tokens: 1800 }),
  );
  clearLedgerConversationsCacheForTests();
  const pCteAll = ledgerConversationsPage(db, {
    snapshot: mkSnap({ revision: 3 }),
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    liveFiles: ['22222222-2222-2222-2222-222222222222.db'],
  });
  assert.equal(pCteAll.total, 2);
  const pCteUnattr = ledgerConversationsPage(db, {
    snapshot: mkSnap({ revision: 3 }),
    period: 'custom',
    customRange: { startSec: nowSec - 200, endExclusiveSec: nowSec },
    query: '',
    offset: 0,
    limit: 20,
    accountId: 'unattributed',
    environmentId: 'ssh:prod',
  });
  assert.equal(pCteUnattr.total, 1);
  const pCteEmail = ledgerConversationsPage(db, {
    snapshot: mkSnap({ revision: 3 }),
    period: 'today',
    query: '',
    offset: 0,
    limit: 20,
    accountId: 'alice@example.invalid',
    environmentId: 'local',
  });
  assert.equal(pCteEmail.total, 2);
  const pCteTargetEmail = ledgerConversationsPage(db, {
    snapshot: mkSnap({ revision: 3 }),
    period: 'today',
    query: '',
    offset: 0,
    limit: 20,
    accountId: 'acc-1',
    targetEmail: 'alice@example.invalid',
  });
  assert.equal(pCteTargetEmail.total, 2);
  const pCteIdOnly = ledgerConversationsPage(db, {
    snapshot: mkSnap({ revision: 3 }),
    period: 'today',
    query: '',
    offset: 0,
    limit: 20,
    accountId: 'acc-1',
  });
  assert.equal(pCteIdOnly.total, 1);

  // Also test dbCacheKey scope cache + lookupCachedConversationTuples (miss, hit, unknown conv, anonymous row)
  clearLedgerConversationsCacheForTests();
  const snapAll = mkSnap({ revision: 5 });
  const cachePage1 = ledgerConversationsPage(db, {
    snapshot: snapAll,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    dbCacheKey: 'branch-cov-db',
  });
  assert.ok(cachePage1.rows.length >= 1);
  // Second call hits global dbCacheKey cache
  const cachePage2 = ledgerConversationsPage(db, {
    snapshot: snapAll,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    dbCacheKey: 'branch-cov-db',
  });
  assert.equal(cachePage2.total, cachePage1.total);
  const scopeKeyAll = buildConversationScopeCacheKey({
    snapshot: snapAll,
    period: 'all',
    effectiveAccountId: 'all',
    effectiveTargetEmail: '',
    effectiveEnvId: 'all',
    effectiveLiveFiles: [],
  });
  assert.deepEqual(
    lookupCachedConversationTuples(db, 'branch-cov-db', 'missing-scope', EMPTY_CONVERSATION_METADATA_INDEX, 'any'),
    { hit: false },
  );
  const knownConvId = cachePage1.rows[0].conversation_id;
  const hitKnown = lookupCachedConversationTuples(
    db,
    'branch-cov-db',
    scopeKeyAll,
    EMPTY_CONVERSATION_METADATA_INDEX,
    knownConvId,
  );
  assert.equal(hitKnown.hit, true);
  assert.equal(hitKnown.hasAnonymousRows, false);
  assert.ok(Array.isArray(hitKnown.tuples) && hitKnown.tuples.length >= 1);
  assert.deepEqual(
    lookupCachedConversationTuples(
      db,
      'branch-cov-db',
      scopeKeyAll,
      EMPTY_CONVERSATION_METADATA_INDEX,
      'non-existent-conv-id',
    ),
    { hit: true, hasAnonymousRows: false, tuples: [] },
  );

  // Anonymous row (no trajectory_id / source_id / db_file) -> marks tupleIndex.hasAnonymousRows = true
  insertV3Event(
    db,
    {
      event_key: 'ev-anon',
      timestamp_seconds: nowSec - 2,
      account_id: 'acc-1',
      account_email: 'alice@example.invalid',
      environment_kind: 'local',
      environment_id: 'local',
      model: 'claude-sonnet-4-6',
      input_tokens: 10,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 20,
    },
    6,
  );
  const snapAnon = mkSnap({ revision: 6 });
  ledgerConversationsPage(db, {
    snapshot: snapAnon,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    dbCacheKey: 'branch-cov-db-anon',
  });
  const scopeKeyAnon = buildConversationScopeCacheKey({
    snapshot: snapAnon,
    period: 'all',
    effectiveAccountId: 'all',
    effectiveTargetEmail: '',
    effectiveEnvId: 'all',
    effectiveLiveFiles: [],
  });
  assert.deepEqual(
    lookupCachedConversationTuples(
      db,
      'branch-cov-db-anon',
      scopeKeyAnon,
      EMPTY_CONVERSATION_METADATA_INDEX,
      knownConvId,
    ),
    {
      hit: true,
      hasAnonymousRows: true,
      tuples: [['local', 'local', '', '', '', '11111111-1111-1111-1111-111111111111.db']],
    },
  );
  const anonConvId = derivePublicConversationId({
    event_key: 'ev-anon',
    timestamp_seconds: nowSec - 2,
    environment_kind: 'local',
    environment_id: 'local',
    model: 'claude-sonnet-4-6',
    total_tokens: 20,
  });
  assert.deepEqual(
    lookupCachedConversationTuples(
      db,
      'branch-cov-db-anon',
      scopeKeyAnon,
      EMPTY_CONVERSATION_METADATA_INDEX,
      anonConvId,
    ),
    { hit: true, hasAnonymousRows: true, tuples: null, anonEventKeys: ['ev-anon'] },
  );
  assert.deepEqual(
    lookupCachedConversationTuples(
      db,
      'branch-cov-db-anon',
      scopeKeyAnon,
      EMPTY_CONVERSATION_METADATA_INDEX,
      'ffffffffffff',
    ),
    { hit: true, hasAnonymousRows: true, tuples: [] },
  );

  // Also test UsageLedger end-to-end save/close smoke to confirm v3 compatibility
  const ledger = new UsageLedger(dir);
  try {
    await ledger.save([baseEv1]);
  } finally {
    await ledger.close();
  }
});
