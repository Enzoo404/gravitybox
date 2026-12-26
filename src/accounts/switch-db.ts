/**
 * 切号事务数据类型与 SQLite 数据库事务后端（macOS/POSIX sqlite3 CLI + Windows node:sqlite）。
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { bt } from '../i18n.js';
import { isWindows } from '../platform/index.js';
import {
  ANTIGRAVITY_SWITCH_VSCDB_KEYS,
  ANTIGRAVITY_TOPIC_SENTINELS,
  ANTIGRAVITY_VSCDB_KEYS,
  encodeEnterpriseProjectTopicPayload,
  encodeOauthTokenTopicPayload,
  encodeUserStatusTopicPayload,
  removeTopicRow,
  replaceTopicRow,
} from '../upstream/state-vscdb-schema.js';
import type { Account } from './types.js';

export const SWITCH_TOKEN_KEY = ANTIGRAVITY_VSCDB_KEYS.OAUTH_TOKEN;
export const SWITCH_USER_KEY = ANTIGRAVITY_VSCDB_KEYS.USER_STATUS;
export const SWITCH_INIT_KEY = ANTIGRAVITY_VSCDB_KEYS.AGENT_MANAGER_INIT_STATE;
export const SWITCH_PROJECT_KEY = ANTIGRAVITY_VSCDB_KEYS.ENTERPRISE_PREFERENCES;
const KEYS = [...ANTIGRAVITY_SWITCH_VSCDB_KEYS];
const quote = (s: string) =>
  s.includes('\0')
    ? `CAST(X'${Buffer.from(s, 'utf8').toString('hex')}' AS TEXT)`
    : `'${s.replaceAll("'", "''")}'`;

export type Rows = Record<string, string>;

export type SavedFile = {
  path: string;
  before: string;
  after: string;
  afterDigest?: string;
};

export type CliSnapshot = {
  path: string;
  existedBefore: boolean;
  before: string | null;
  afterDigest?: string;
  afterEmail?: string;
  afterRefreshDigest?: string;
  deletedAfter?: boolean;
};

export type UnifiedFlagSnapshot = {
  path: string;
  existedBefore: boolean;
  existsAfter: boolean;
};

export type Journal = {
  version: 1;
  status: string;
  before: Rows;
  after: Rows;
  afterDigest?: string;
  files: SavedFile[];
  cliSnapshots?: CliSnapshot[];
  cliSyncedPaths?: string[];
  cliWarnings?: string[];
  keychainBefore: string | null;
  keychainAfter: string;
  keychainAfterDigest?: string;
  keychainSlot?: 'legacy' | 'unified';
  legacyKeychainUntouched?: boolean;
  unifiedKeychainBefore?: string | null;
  unifiedKeychainAfter?: string | null;
  unifiedKeychainAfterDigest?: string;
  unifiedFlagSnapshots?: UnifiedFlagSnapshot[];
  at: string;
  clearedAt?: string;
  expiredAt?: string;
};

export type RollbackRecord = {
  version: 1;
  phase: 'prepared' | 'committed';
  databasePath: string;
  hadDatabase: boolean;
  rowsBefore: Rows;
  rowsAfter: Rows;
  files: SavedFile[];
  cliSnapshots?: CliSnapshot[];
  cliSyncedPaths?: string[];
  cliWarnings?: string[];
  keychainBefore: string | null;
  keychainAfter: string | null;
  legacyKeychainUntouched?: boolean;
  unifiedKeychainBefore?: string | null;
  unifiedKeychainAfter?: string | null;
  unifiedFlagSnapshots?: UnifiedFlagSnapshot[];
  originalJournal: Journal;
};

export function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export function rowsDigest(rows: Rows): string {
  return sha256(JSON.stringify(Object.entries(rows || {}).sort()));
}

const requireForSqlite = createRequire(import.meta.url);
let cachedDatabaseSyncCtor: (new (location: string) => DatabaseSyncType) | null = null;
function loadDatabaseSync(): new (location: string) => DatabaseSyncType {
  if (!cachedDatabaseSyncCtor) {
    const mod = requireForSqlite('node:sqlite') as { DatabaseSync: new (location: string) => DatabaseSyncType };
    cachedDatabaseSyncCtor = mod.DatabaseSync;
  }
  return cachedDatabaseSyncCtor;
}

export interface DatabaseTransactionBackend {
  sql?(sql: string): Promise<string>;
  begin(): Promise<void>;
  rows(): Promise<Rows>;
  replace(rows: Rows): Promise<void>;
  finish(commit: boolean): Promise<void>;
  close(): Promise<void>;
}

// macOS / POSIX path: unchanged upstream sqlite3 CLI transaction.
// sqlite3 stays in BEGIN IMMEDIATE while the other resources are committed. SQL goes through
// stdin, so neither tokens nor database values appear in command arguments or diagnostics.
class PosixSqliteCliTransaction implements DatabaseTransactionBackend {
  private child;
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private output = '';
  private pending?: { marker: string; resolve: (s: string) => void; reject: (e: Error) => void };
  private failed = false;
  private exited: Promise<void>;
  constructor(path: string) {
    this.child = spawn('/usr/bin/sqlite3', ['-batch', '-bail', path], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.exited = new Promise(resolve => this.child.once('close', () => resolve()));
    this.child.stdin.on('error', () => this.fail());
    this.child.stderr.on('data', () => this.fail());
    this.child.on('error', () => this.fail());
    this.child.on('exit', () => this.fail());
    this.child.stdout.on('data', chunk => {
      this.output += Buffer.isBuffer(chunk) ? this.stdoutDecoder.write(chunk) : String(chunk);
      if (this.output.length > 4_000_000) return this.fail();
      const marker = this.pending?.marker;
      if (marker && this.output.includes(marker)) {
        const reply = this.output.slice(0, this.output.indexOf(marker)).trim();
        this.output = this.output.slice(this.output.indexOf(marker) + marker.length).trimStart();
        const pending = this.pending!;
        this.pending = undefined;
        pending.resolve(reply);
      }
    });
    this.child.stdout.on('end', () => {
      const tail = this.stdoutDecoder.end();
      if (tail) this.output += tail;
    });
  }
  private fail() {
    this.failed = true;
    this.pending?.reject(new Error(bt('switch.err.db_tx_failed')));
    this.pending = undefined;
  }
  async sql(sql: string): Promise<string> {
    if (this.failed) throw new Error(bt('switch.err.db_closed'));
    const marker = `GB_${randomUUID()}`;
    const response = new Promise<string>((resolve, reject) => {
      this.pending = { marker, resolve, reject };
    });
    this.child.stdin.write(`${sql}\n.print ${marker}\n`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        response,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.failed = true;
            this.pending = undefined;
            this.child.kill();
            reject(new Error(bt('switch.err.db_busy')));
          }, 6000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async begin() {
    await this.sql('.timeout 3000\n.mode json\nBEGIN IMMEDIATE;');
  }
  async rows(): Promise<Rows> {
    const raw = await this.sql(`SELECT key,value FROM ItemTable WHERE key IN (${KEYS.map(quote).join(',')});`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw || '[]');
    } catch {
      throw new Error(bt('switch.err.db_tx_failed'));
    }
    if (!Array.isArray(parsed)) {
      throw new Error(bt('switch.err.db_tx_failed'));
    }
    return Object.fromEntries((parsed as { key: string; value: string }[]).map(r => [r.key, r.value]));
  }
  async replace(rows: Rows) {
    await this.sql(`DELETE FROM ItemTable WHERE key IN (${KEYS.map(quote).join(',')});\n${Object.entries(rows).map(([k, v]) => `INSERT INTO ItemTable(key,value) VALUES(${quote(k)},${quote(v)});`).join('\n')}`);
  }
  async finish(commit: boolean) {
    try {
      await this.sql(commit ? 'COMMIT;' : 'ROLLBACK;');
    } finally {
      this.child.stdin.end();
    }
  }
  async close() {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 1500);
    timer.unref?.();
    try {
      await this.exited;
    } finally {
      clearTimeout(timer);
    }
  }
}

// Windows path: in-process node:sqlite BEGIN IMMEDIATE write transaction (loaded lazily so macOS
// never loads node:sqlite or emits ExperimentalWarning on stderr).
class WindowsNodeSqliteTransaction implements DatabaseTransactionBackend {
  private db: DatabaseSyncType | null = null;
  private inTransaction = false;
  private closed = false;
  private initError: Error | null = null;

  constructor(private readonly dbPath: string) {
    try {
      const DatabaseSync = loadDatabaseSync();
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec('PRAGMA busy_timeout = 3000;');
    } catch (error) {
      try { this.db?.close(); } catch {}
      this.db = null;
      this.initError = this.wrapError(error);
      this.closed = true;
    }
  }

  private wrapError(error: unknown): Error {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    if (/SQLITE_BUSY|database is locked|locked/i.test(msg)) {
      return new Error(bt('switch.err.db_busy'));
    }
    return new Error(bt('switch.err.db_tx_failed'));
  }

  private requireDb(): DatabaseSyncType {
    if (this.initError) throw this.initError;
    if (this.closed || !this.db) throw new Error(bt('switch.err.db_closed'));
    return this.db;
  }

  private closeSync(): void {
    if (this.closed) return;
    this.closed = true;
    const conn = this.db;
    this.db = null;
    if (!conn) return;
    if (this.inTransaction) {
      try { conn.exec('ROLLBACK;'); } catch {}
      this.inTransaction = false;
    }
    try { conn.close(); } catch {}
  }

  async begin(): Promise<void> {
    const db = this.requireDb();
    try {
      db.exec('BEGIN IMMEDIATE;');
      this.inTransaction = true;
    } catch (error) {
      throw this.wrapError(error);
    }
  }

  async rows(): Promise<Rows> {
    const db = this.requireDb();
    try {
      const placeholders = KEYS.map(() => '?').join(',');
      const rawRows = db
        .prepare(`SELECT key, value FROM ItemTable WHERE key IN (${placeholders})`)
        .all(...KEYS) as Array<{ key?: unknown; value?: unknown }>;
      const result: Rows = {};
      for (const row of rawRows) {
        if (typeof row.key === 'string' && typeof row.value === 'string') {
          result[row.key] = row.value;
        }
      }
      return result;
    } catch (error) {
      throw this.wrapError(error);
    }
  }

  async replace(rows: Rows): Promise<void> {
    const db = this.requireDb();
    try {
      const placeholders = KEYS.map(() => '?').join(',');
      db.prepare(`DELETE FROM ItemTable WHERE key IN (${placeholders})`).run(...KEYS);
      const insertStmt = db.prepare('INSERT INTO ItemTable(key, value) VALUES(?, ?)');
      for (const [k, v] of Object.entries(rows)) {
        insertStmt.run(k, v);
      }
    } catch (error) {
      throw this.wrapError(error);
    }
  }

  async finish(commit: boolean): Promise<void> {
    const db = this.requireDb();
    try {
      if (this.inTransaction) {
        db.exec(commit ? 'COMMIT;' : 'ROLLBACK;');
        this.inTransaction = false;
      }
    } catch (error) {
      throw this.wrapError(error);
    } finally {
      this.closeSync();
    }
  }

  async close(): Promise<void> {
    this.closeSync();
  }
}

export class DatabaseTransaction {
  private readonly backend: DatabaseTransactionBackend;

  constructor(path: string) {
    this.backend =
      isWindows() || !existsSync('/usr/bin/sqlite3')
        ? new WindowsNodeSqliteTransaction(path)
        : new PosixSqliteCliTransaction(path);
  }

  async sql(sql: string): Promise<string> {
    if (!this.backend.sql) throw new Error(bt('switch.err.db_tx_failed'));
    return await this.backend.sql(sql);
  }

  async begin(): Promise<void> {
    await this.backend.begin();
  }

  async rows(): Promise<Rows> {
    return await this.backend.rows();
  }

  async replace(rows: Rows): Promise<void> {
    await this.backend.replace(rows);
  }

  async finish(commit: boolean): Promise<void> {
    await this.backend.finish(commit);
  }

  async close(): Promise<void> {
    await this.backend.close();
  }
}

export function nextRows(before: Rows, acc: Account): Rows {
  const token = acc.token;
  const personal = /@(gmail|outlook|hotmail|qq|163)\.com$/i.test(acc.email);
  const accessToken = token.access_token && token.access_token !== 'pending_refresh' ? token.access_token : '';
  const expirySec = Number.isFinite(token.expiry_timestamp) && token.expiry_timestamp > 0 ? Math.floor(token.expiry_timestamp) : 0;
  const payload = encodeOauthTokenTopicPayload({
    accessToken,
    refreshToken: token.refresh_token,
    expirySec,
    idToken: token.id_token,
    isGcpTos: !personal && Boolean(token.is_gcp_tos),
  });
  const after: Rows = {
    ...before,
    [SWITCH_TOKEN_KEY]: replaceTopicRow(before[SWITCH_TOKEN_KEY], ANTIGRAVITY_TOPIC_SENTINELS.OAUTH_TOKEN_INFO, payload),
    [SWITCH_USER_KEY]: replaceTopicRow(
      undefined,
      ANTIGRAVITY_TOPIC_SENTINELS.USER_STATUS,
      encodeUserStatusTopicPayload({ displayName: acc.name || acc.email, email: acc.email }),
    ),
    [ANTIGRAVITY_VSCDB_KEYS.ONBOARDING]: 'true',
  };
  if (token.project_id) {
    after[SWITCH_PROJECT_KEY] = replaceTopicRow(
      before[SWITCH_PROJECT_KEY],
      ANTIGRAVITY_TOPIC_SENTINELS.ENTERPRISE_GCP_PROJECT_ID,
      encodeEnterpriseProjectTopicPayload(token.project_id),
    );
  } else if (before[SWITCH_PROJECT_KEY] !== undefined) {
    let nextProject: string | null = null;
    try {
      nextProject = removeTopicRow(before[SWITCH_PROJECT_KEY], ANTIGRAVITY_TOPIC_SENTINELS.ENTERPRISE_GCP_PROJECT_ID);
    } catch {
      // Legacy non-protobuf fixture values fall back to deleting the row on personal switch.
      nextProject = null;
    }
    if (nextProject === null) delete after[SWITCH_PROJECT_KEY];
    else after[SWITCH_PROJECT_KEY] = nextProject;
  }
  delete after[SWITCH_INIT_KEY];
  return after;
}
