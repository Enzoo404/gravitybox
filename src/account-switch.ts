import { type ApplicationChannel, type ApplicationTarget, applicationTarget } from './application-target.js';
import { sampleAntigravityProcesses, type AntigravityProcessClassification } from './antigravity-processes.js';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { readFile, mkdir, lstat, unlink, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { atomicJson, atomicText, sanitizeError } from './files.js';
import { ReentrantMutex } from './mutex.js';
import { withProcessLease } from './process-lock.js';
import { AccountsManager, SystemKeychainAdapter, buildGoOauthPayload, decodeKeychainOauthPayload, syncAccountToKeychain, type KeychainAdapter, type Account } from './accounts.js';
import {
  ANTIGRAVITY_ALL_TOPIC_SENTINELS,
  ANTIGRAVITY_NON_SENSITIVE_VSCDB_KEYS,
  ANTIGRAVITY_SWITCH_VSCDB_KEYS,
  ANTIGRAVITY_TOPIC_SENTINELS,
  ANTIGRAVITY_VSCDB_KEYS,
  decodeTopicRow,
  encodeEnterpriseProjectTopicPayload,
  encodeOauthTokenTopicPayload,
  encodeUserStatusTopicPayload,
  removeTopicRow,
  replaceTopicRow,
} from './upstream/state-vscdb-schema.js';
export { removeTopicRow, replaceTopicRow } from './upstream/state-vscdb-schema.js';
import { bt } from './i18n.js';
import {
  appProcesses,
  classifyWindowsProcesses,
  defaultAntigravityInstallDirs,
  defaultGravityBoxStateDir,
  isOwnedByCurrentUser,
  isPathUnder,
  isWindows,
  pathsEqual,
  unlinkWithRetry,
} from './platform/index.js';

const TOKEN = ANTIGRAVITY_VSCDB_KEYS.OAUTH_TOKEN;
const USER = ANTIGRAVITY_VSCDB_KEYS.USER_STATUS;
const INIT = ANTIGRAVITY_VSCDB_KEYS.AGENT_MANAGER_INIT_STATE;
const PROJECT = ANTIGRAVITY_VSCDB_KEYS.ENTERPRISE_PREFERENCES;
const KEYS = [...ANTIGRAVITY_SWITCH_VSCDB_KEYS];
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
type Rows = Record<string, string>;
type SavedFile = { path: string; before: string; after: string; afterDigest?: string };
type CliSnapshot = {
  path: string;
  existedBefore: boolean;
  before: string | null;
  afterDigest?: string;
  afterEmail?: string;
  afterRefreshDigest?: string;
};
type Journal = {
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
  at: string;
  clearedAt?: string;
  expiredAt?: string;
};
type RollbackRecord = {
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
  originalJournal: Journal;
};

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}
function rowsDigest(rows: Rows): string {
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

interface DatabaseTransactionBackend {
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
        const pending = this.pending!; this.pending = undefined; pending.resolve(reply);
      }
    });
    this.child.stdout.on('end', () => {
      const tail = this.stdoutDecoder.end();
      if (tail) this.output += tail;
    });
  }
  private fail() { this.failed = true; this.pending?.reject(new Error(bt('switch.err.db_tx_failed'))); this.pending = undefined; }
  async sql(sql: string): Promise<string> {
    if (this.failed) throw new Error(bt('switch.err.db_closed'));
    const marker = `GB_${randomUUID()}`;
    const response = new Promise<string>((resolve, reject) => { this.pending = { marker, resolve, reject }; });
    this.child.stdin.write(`${sql}\n.print ${marker}\n`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([response, new Promise<never>((_, reject) => { timer = setTimeout(() => { this.child.kill(); reject(new Error(bt('switch.err.db_busy'))); }, 6000); })]); }
    finally { clearTimeout(timer); }
  }
  async begin() { await this.sql('.timeout 3000\n.mode json\nBEGIN IMMEDIATE;'); }
  async rows(): Promise<Rows> {
    const raw = await this.sql(`SELECT key,value FROM ItemTable WHERE key IN (${KEYS.map(quote).join(',')});`);
    return Object.fromEntries((JSON.parse(raw || '[]') as { key: string; value: string }[]).map(r => [r.key, r.value]));
  }
  async replace(rows: Rows) {
    await this.sql(`DELETE FROM ItemTable WHERE key IN (${KEYS.map(quote).join(',')});\n${Object.entries(rows).map(([k, v]) => `INSERT INTO ItemTable(key,value) VALUES(${quote(k)},${quote(v)});`).join('\n')}`);
  }
  async finish(commit: boolean) { try { await this.sql(commit ? 'COMMIT;' : 'ROLLBACK;'); } finally { this.child.stdin.end(); } }
  async close() {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 1500);
    try { await this.exited; } finally { clearTimeout(timer); }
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
    this.backend = isWindows()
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


function nextRows(before: Rows, acc: Account): Rows {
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
  const after: Rows = { ...before,
    [TOKEN]: replaceTopicRow(before[TOKEN], ANTIGRAVITY_TOPIC_SENTINELS.OAUTH_TOKEN_INFO, payload),
    [USER]: replaceTopicRow(
      undefined,
      ANTIGRAVITY_TOPIC_SENTINELS.USER_STATUS,
      encodeUserStatusTopicPayload({ displayName: acc.name || acc.email, email: acc.email }),
    ),
    [ANTIGRAVITY_VSCDB_KEYS.ONBOARDING]: 'true',
  };
  if (token.project_id) {
    after[PROJECT] = replaceTopicRow(
      before[PROJECT],
      ANTIGRAVITY_TOPIC_SENTINELS.ENTERPRISE_GCP_PROJECT_ID,
      encodeEnterpriseProjectTopicPayload(token.project_id),
    );
  } else if (before[PROJECT] !== undefined) {
    let nextProject: string | null = null;
    try {
      nextProject = removeTopicRow(before[PROJECT], ANTIGRAVITY_TOPIC_SENTINELS.ENTERPRISE_GCP_PROJECT_ID);
    } catch {
      // Legacy non-protobuf fixture values fall back to deleting the row on personal switch.
      nextProject = null;
    }
    if (nextProject === null) delete after[PROJECT];
    else after[PROJECT] = nextProject;
  }
  delete after[INIT];
  return after;
}

const NON_SENSITIVE_STATE_ROW_KEYS = ANTIGRAVITY_NON_SENSITIVE_VSCDB_KEYS;

function sanitizeJournalRows(rows: Rows): Rows {
  const result: Rows = {};
  for (const [k, v] of Object.entries(rows || {})) {
    if (NON_SENSITIVE_STATE_ROW_KEYS.has(k)) {
      result[k] = v;
    } else if (k === TOKEN || k.toLowerCase().includes('token') || k.toLowerCase().includes('oauth')) {
      result[k] = '[REDACTED_OAUTH_TOKEN]';
    } else {
      result[k] = '[REDACTED_STATE_ROW]';
    }
  }
  return result;
}

/**
 * 白名单制文件脱敏：除 accounts.json 仅含非敏感索引摘要外，任何其它文件路径（无论是否有 .json 后缀）
 * 一律视为可能包含 OAuth 凭据并彻底脱敏。
 */
function isNonSensitiveIndexFile(filePath: string): boolean {
  return basename(filePath.replaceAll('\\', '/')) === 'accounts.json';
}

function sanitizeJournalFiles(files: SavedFile[]): SavedFile[] {
  return (files || []).map(f => {
    if (!isNonSensitiveIndexFile(f.path)) {
      return {
        path: f.path,
        before: '[REDACTED_ACCOUNT]',
        after: '[REDACTED_ACCOUNT]',
      };
    }
    return f;
  });
}

function sanitizeJournalCliSnapshots(snapshots?: CliSnapshot[]): CliSnapshot[] | undefined {
  if (!snapshots) return undefined;
  return snapshots.map(s => ({
    path: s.path,
    existedBefore: s.existedBefore,
    before: s.before !== null ? '[REDACTED_CLI]' : null,
  }));
}

function tryParseJsonRecord(raw: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const TOPIC_SENTINELS = ANTIGRAVITY_ALL_TOPIC_SENTINELS;

function valueContainsEmail(raw: unknown, emailLower: string): boolean {
  if (typeof raw !== 'string' || !raw || raw.startsWith('[REDACTED')) return false;
  if (raw.toLowerCase().includes(emailLower)) return true;

  // 1) macOS go-keyring-base64:<b64> 与 Windows 裸 JSON 钥匙串载荷
  const decodedKeychain = decodeKeychainOauthPayload(raw);
  if (decodedKeychain && decodedKeychain.toLowerCase().includes(emailLower)) return true;

  // 2) state.vscdb 双层 Base64 + Protobuf Topic 行（如 userStatusSentinelKey）
  for (const sentinel of TOPIC_SENTINELS) {
    try {
      const payload = decodeTopicRow(raw, sentinel);
      if (payload && payload.toString('utf8').toLowerCase().includes(emailLower)) return true;
    } catch {}
  }

  // 3) 通用 JSON { data } 包装或单层/嵌套 Base64 兜底
  let candidate = raw.trim();
  if (candidate.startsWith('{')) {
    const parsed = tryParseJsonRecord(candidate);
    if (typeof parsed?.data === 'string') {
      candidate = parsed.data.trim();
    }
  }
  if (/^[A-Za-z0-9+/]{8,}={0,2}$/.test(candidate)) {
    try {
      const decoded = Buffer.from(candidate, 'base64').toString('utf8');
      if (decoded.toLowerCase().includes(emailLower)) return true;
      // 防御未来非已知 sentinel 的嵌套 Base64 字段
      const innerMatches = decoded.match(/[A-Za-z0-9+/]{16,}={0,2}/g) ?? [];
      for (const token of innerMatches) {
        if (token.length > 16384) continue;
        try {
          if (Buffer.from(token, 'base64').toString('utf8').toLowerCase().includes(emailLower)) return true;
        } catch {}
      }
    } catch {}
  }
  return false;
}

export function journalReferencesAccount(
  journal: Pick<Journal, 'before' | 'after' | 'files' | 'cliSnapshots' | 'keychainBefore'>,
  target: { id: string; email?: string | null }
): boolean {
  const id = target.id.trim();
  const emailLower = (target.email ?? '').trim().toLowerCase();

  for (const file of journal.files || []) {
    const base = basename((file.path || '').replaceAll('\\', '/'));
    if (id && base === `${id}.json`) return true;
    if (isNonSensitiveIndexFile(file.path || '')) {
      for (const content of [file.before, file.after]) {
        const obj = typeof content === 'string' ? tryParseJsonRecord(content) : null;
        if (!obj) continue;
        if (id && obj.current_account_id === id) return true;
        if (emailLower && typeof obj.current_account_id === 'string' && Array.isArray(obj.accounts)) {
          const activeEntry = obj.accounts.find((item: any) => item?.id === obj.current_account_id);
          if (typeof activeEntry?.email === 'string' && activeEntry.email.trim().toLowerCase() === emailLower) {
            return true;
          }
        }
      }
    }
  }

  if (emailLower) {
    for (const snap of journal.cliSnapshots || []) {
      if (snap.afterEmail?.trim().toLowerCase() === emailLower) return true;
      if (valueContainsEmail(snap.before, emailLower)) return true;
    }
    if (valueContainsEmail(journal.keychainBefore, emailLower)) return true;
    for (const val of Object.values(journal.before || {})) {
      if (valueContainsEmail(val, emailLower)) return true;
    }
    for (const val of Object.values(journal.after || {})) {
      if (valueContainsEmail(val, emailLower)) return true;
    }
  }

  return false;
}

function resolveManagedFileTarget(
  file: SavedFile,
  currentContent: string,
  targetDirection: 'before' | 'after'
): string | null {
  const matchesBefore = currentContent === file.before;
  const matchesAfter = (file.afterDigest ? sha256(currentContent) === file.afterDigest : false) || currentContent === file.after;
  if (matchesBefore || matchesAfter) {
    return targetDirection === 'before' ? file.before : file.after;
  }

  const curObj = tryParseJsonRecord(currentContent);
  const beforeObj = tryParseJsonRecord(file.before);
  if (!curObj || !beforeObj) return null;

  if (isNonSensitiveIndexFile(file.path)) {
    const afterObj = tryParseJsonRecord(file.after);
    const matchesIndexBefore =
      (curObj.current_account_id ?? null) === (beforeObj.current_account_id ?? null) &&
      (curObj.current_target_ide ?? null) === (beforeObj.current_target_ide ?? null);
    const matchesIndexAfter = Boolean(
      afterObj &&
      (curObj.current_account_id ?? null) === (afterObj.current_account_id ?? null) &&
      (curObj.current_target_ide ?? null) === (afterObj.current_target_ide ?? null)
    );
    if (!matchesIndexBefore && !matchesIndexAfter) return null;
    const targetObj = targetDirection === 'after' ? afterObj : beforeObj;
    if (!targetObj) return null;

    const merged: Record<string, any> = { ...curObj };
    if ('current_account_id' in targetObj) merged.current_account_id = targetObj.current_account_id;
    else delete merged.current_account_id;
    if ('current_target_ide' in targetObj) merged.current_target_ide = targetObj.current_target_ide;
    else delete merged.current_target_ide;

    const targetAccountIds = new Set<string>();
    if (typeof beforeObj.current_account_id === 'string' && beforeObj.current_account_id) {
      targetAccountIds.add(beforeObj.current_account_id);
    }
    if (typeof afterObj?.current_account_id === 'string' && afterObj.current_account_id) {
      targetAccountIds.add(afterObj.current_account_id);
    }
    if (targetAccountIds.size > 0 && Array.isArray(curObj.accounts) && Array.isArray(targetObj.accounts)) {
      const targetEntriesById = new Map<string, Record<string, any>>();
      for (const a of targetObj.accounts) {
        if (a && typeof a === 'object' && typeof a.id === 'string' && targetAccountIds.has(a.id)) {
          targetEntriesById.set(a.id, a);
        }
      }
      if (targetEntriesById.size > 0) {
        merged.accounts = curObj.accounts.map((a: any) => {
          if (!a || typeof a !== 'object' || typeof a.id !== 'string') return a;
          const targetEntry = targetEntriesById.get(a.id);
          if (!targetEntry) return a;
          const nextEntry = { ...a };
          if ('last_used' in targetEntry) nextEntry.last_used = targetEntry.last_used;
          else delete nextEntry.last_used;
          return nextEntry;
        });
      }
    }
    return JSON.stringify(merged, null, 2) + '\n';
  }

  if (
    curObj.id !== beforeObj.id ||
    curObj.email !== beforeObj.email ||
    Boolean(curObj.disabled) !== Boolean(beforeObj.disabled) ||
    Boolean(curObj.validation_blocked) !== Boolean(beforeObj.validation_blocked) ||
    (curObj.token?.refresh_token ?? null) !== (beforeObj.token?.refresh_token ?? null) ||
    (curObj.token?.project_id ?? null) !== (beforeObj.token?.project_id ?? null)
  ) {
    return null;
  }
  const targetAccountObj = targetDirection === 'after' ? tryParseJsonRecord(file.after) : beforeObj;
  if (!targetAccountObj) return null;
  const mergedAccount: Record<string, any> = { ...curObj };
  if ('last_used' in targetAccountObj) mergedAccount.last_used = targetAccountObj.last_used;
  else delete mergedAccount.last_used;
  return JSON.stringify(mergedAccount, null, 2) + '\n';
}

export class AccountSwitchService {
  private keychain: KeychainAdapter;
  private journalPath: string;
  private target: ApplicationTarget;
  private purgeQueueMutex = new ReentrantMutex();
  private preflightTokens = new Map<string, { targetAccountId: string; targetRevision: string; expiresAt: number }>();
  constructor(private manager: AccountsManager, private options: {
    stateDir: string; profile: string; keychain?: KeychainAdapter; channel?: ApplicationChannel; target?: ApplicationTarget;
    homeDir?: string; geminiDir?: string;
    now?: () => number; // Isolated tests only; never accepted over IPC.
    writeCliText?: (path: string, content: string) => Promise<void>; // Fault injection, never accepted over IPC.
    isRunning?: () => Promise<boolean>; // Isolated tests only; never accepted over IPC.
    inspectProcesses?: () => Promise<AntigravityProcessClassification>; // Isolated tests only; never accepted over IPC.
    databaseFactory?: (path: string) => DatabaseTransaction; // Fault injection, never accepted over IPC.
  }) {
    this.keychain = options.keychain ?? new SystemKeychainAdapter();
    this.target = options.target ?? applicationTarget(options.channel ?? 'stable', undefined, { profile: options.profile });
    this.journalPath = join(options.stateDir, 'account-switch-journal-stable.json');
  }

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private computeTargetRevision(acc: Account): string {
    return sha256(JSON.stringify({
      id: acc.id,
      email: acc.email,
      disabled: Boolean(acc.disabled),
      validation_blocked: Boolean(acc.validation_blocked),
      refresh_token: acc.token?.refresh_token ?? '',
      access_token: acc.token?.access_token ?? '',
      expiry_timestamp: acc.token?.expiry_timestamp ?? 0,
      project_id: acc.token?.project_id ?? null,
    }));
  }

  async issuePreflightToken(targetAccountId: string): Promise<{ token: string; targetRevision: string; expiresAt: number } | null> {
    const id = targetAccountId.trim();
    if (!id) return null;
    const acc = await this.manager.getAccount(id).catch(() => null);
    if (!acc) return null;
    const now = this.nowMs();
    for (const [key, item] of this.preflightTokens) {
      if (item.expiresAt <= now) this.preflightTokens.delete(key);
    }
    while (this.preflightTokens.size >= 32) {
      const oldest = this.preflightTokens.keys().next().value;
      if (!oldest) break;
      this.preflightTokens.delete(oldest);
    }
    const token = randomUUID();
    const targetRevision = this.computeTargetRevision(acc);
    const expiresAt = now + 5 * 60_000;
    this.preflightTokens.set(token, { targetAccountId: id, targetRevision, expiresAt });
    return { token, targetRevision, expiresAt };
  }

  async consumeAndVerifyPreflightToken(token: string, targetAccountId: string): Promise<void> {
    const trimmed = token.trim();
    const id = targetAccountId.trim();
    const now = this.nowMs();
    const record = trimmed ? this.preflightTokens.get(trimmed) : undefined;
    if (trimmed) this.preflightTokens.delete(trimmed);
    if (!record || record.expiresAt <= now || record.targetAccountId !== id) {
      throw new Error(bt('switch.err.preflight_invalid'));
    }
    const acc = await this.manager.getAccount(id).catch(() => null);
    if (!acc || acc.disabled || acc.validation_blocked) {
      throw new Error(bt('switch.err.preflight_target_changed'));
    }
    if (this.computeTargetRevision(acc) !== record.targetRevision) {
      throw new Error(bt('switch.err.preflight_target_changed'));
    }
  }

  private getCliCredentialPaths(): string[] {
    const baseGeminiDir = this.options.geminiDir
      ?? (this.options.homeDir ? join(this.options.homeDir, '.gemini') : undefined)
      ?? (pathsEqual(this.options.stateDir, defaultGravityBoxStateDir()) ? join(homedir(), '.gemini') : undefined);
    if (!baseGeminiDir) return [];
    return [
      join(baseGeminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
      join(baseGeminiDir, 'jetski-standalone-oauth-token'),
    ];
  }

  /**
   * 附属同步本机已存在的同源 agy CLI 凭据文件（非侵入：文件不存在绝不创建；不进入 journal.files 严格摘要锁）。
   */
  private async syncExistingCliCredentials(payloadJson: string | null): Promise<{ syncedPaths: string[]; warnings: string[] }> {
    const syncedPaths: string[] = [];
    const warnings: string[] = [];
    if (!payloadJson) return { syncedPaths, warnings };
    for (const cliPath of this.getCliCredentialPaths()) {
      try {
        const info = await lstat(cliPath).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return null;
          throw err;
        });
        if (!info) continue;
        if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
          warnings.push(`${cliPath}: skipped non-regular or non-user file`);
          continue;
        }
        await atomicText(cliPath, payloadJson.endsWith('\n') ? payloadJson : `${payloadJson}\n`);
        syncedPaths.push(cliPath);
      } catch (error) {
        warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
      }
    }
    return { syncedPaths, warnings };
  }

  private async resolveRollbackCliPayload(journal: Journal): Promise<string | null> {
    const decodedBefore = decodeKeychainOauthPayload(journal.keychainBefore);
    if (decodedBefore) {
      try {
        const parsed = JSON.parse(decodedBefore);
        if (parsed && typeof parsed === 'object' && parsed.token && typeof parsed.token.refresh_token === 'string' && parsed.token.refresh_token) {
          return JSON.stringify(parsed);
        }
      } catch {}
    }
    const indexSnapshot = (journal.files || []).find(f => isNonSensitiveIndexFile(f.path));
    if (indexSnapshot?.before) {
      try {
        const prevIndex = JSON.parse(indexSnapshot.before) as { current_account_id?: string | null };
        const prevId = prevIndex?.current_account_id;
        if (typeof prevId === 'string' && prevId) {
          const prevAcc = await this.manager.getAccount(prevId).catch(() => null);
          if (prevAcc?.token?.refresh_token) {
            return buildGoOauthPayload(prevAcc);
          }
        }
      } catch {}
    }
    return null;
  }

  setTarget(target: ApplicationTarget) {
    this.target = target;
    this.options.channel = target.channel;
    this.options.profile = target.profile;
    this.journalPath = join(this.options.stateDir, 'account-switch-journal-stable.json');
  }

  private get rollbackPath() { return this.journalPath + '.rollback.json'; }
  private database(path: string) { return this.options.databaseFactory?.(path) ?? new DatabaseTransaction(path); }

  private async snapshotExistingCliCredentials(payloadJson: string | null, acc: Account): Promise<CliSnapshot[]> {
    const snapshots: CliSnapshot[] = [];
    const afterText = payloadJson ? (payloadJson.endsWith('\n') ? payloadJson : `${payloadJson}\n`) : null;
    const afterDigest = afterText ? sha256(afterText) : undefined;
    const afterRefreshDigest = acc.token?.refresh_token ? sha256(acc.token.refresh_token) : undefined;
    for (const cliPath of this.getCliCredentialPaths()) {
      const info = await lstat(cliPath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') return null;
        throw err;
      });
      if (!info) continue;
      if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) continue;
      const before = await readFile(cliPath, 'utf8');
      snapshots.push({
        path: cliPath,
        existedBefore: true,
        before,
        ...(afterDigest ? { afterDigest } : {}),
        ...(acc.email ? { afterEmail: acc.email } : {}),
        ...(afterRefreshDigest ? { afterRefreshDigest } : {}),
      });
    }
    return snapshots;
  }

  private async restoreCliSnapshots(
    snapshots: CliSnapshot[] | undefined,
    fallbackJournal?: Journal
  ): Promise<{
    syncedPaths: string[];
    warnings: string[];
    retryableSnapshots: CliSnapshot[];
    externalConflictPaths: string[];
  }> {
    const writeCli = this.options.writeCliText ?? atomicText;
    if (Array.isArray(snapshots)) {
      if (snapshots.length === 0) {
        return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
      }
    } else if (fallbackJournal) {
      const fallbackPayload = await this.resolveRollbackCliPayload(fallbackJournal);
      if (!fallbackPayload) return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
      const indexSnap = (fallbackJournal.files || []).find(f => isNonSensitiveIndexFile(f.path));
      const afterIndex = indexSnap?.after ? tryParseJsonRecord(indexSnap.after) : null;
      const afterAcc = Array.isArray(afterIndex?.accounts)
        ? afterIndex.accounts.find((a: any) => a?.id === afterIndex.current_account_id)
        : null;
      const switchedToEmail = typeof afterAcc?.email === 'string' ? afterAcc.email.trim().toLowerCase() : '';
      if (!switchedToEmail) return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
      const syncedPaths: string[] = [];
      const warnings: string[] = [];
      const retryableSnapshots: CliSnapshot[] = [];
      const externalConflictPaths: string[] = [];
      const payloadWithNl = fallbackPayload.endsWith('\n') ? fallbackPayload : `${fallbackPayload}\n`;
      for (const cliPath of this.getCliCredentialPaths()) {
        try {
          const info = await lstat(cliPath).catch((err: NodeJS.ErrnoException) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
          if (!info || !info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) continue;
          const cur = tryParseJsonRecord(await readFile(cliPath, 'utf8'));
          const curEmail = String(cur?.token?.email ?? cur?.id_token_email ?? '').trim().toLowerCase();
          if (curEmail !== switchedToEmail) {
            externalConflictPaths.push(cliPath);
            warnings.push(`${cliPath}: skipped restore due to external CLI credential change`);
            continue;
          }
          await writeCli(cliPath, payloadWithNl);
          syncedPaths.push(cliPath);
        } catch (error) {
          retryableSnapshots.push({
            path: cliPath,
            existedBefore: true,
            before: payloadWithNl,
            afterEmail: switchedToEmail,
          });
          warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
        }
      }
      return { syncedPaths, warnings, retryableSnapshots, externalConflictPaths };
    } else {
      return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
    }
    const syncedPaths: string[] = [];
    const warnings: string[] = [];
    const retryableSnapshots: CliSnapshot[] = [];
    const externalConflictPaths: string[] = [];
    for (const snap of snapshots) {
      if (!snap.existedBefore || snap.before === null || snap.before === '[REDACTED_CLI]') continue;
      try {
        const info = await lstat(snap.path).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return null;
          throw err;
        });
        if (!info) {
          externalConflictPaths.push(snap.path);
          warnings.push(`${snap.path}: skipped restore (file missing)`);
          continue;
        }
        if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
          externalConflictPaths.push(snap.path);
          warnings.push(`${snap.path}: skipped non-regular or non-user file`);
          continue;
        }
        const current = await readFile(snap.path, 'utf8');
        if (current === snap.before) {
          syncedPaths.push(snap.path);
          continue;
        }
        const matchesAfterDigest = Boolean(snap.afterDigest && sha256(current) === snap.afterDigest);
        let matchesSameAccountRefresh = false;
        if (!matchesAfterDigest && snap.afterEmail) {
          const parsed = tryParseJsonRecord(current);
          const curEmail = parsed?.token?.email ?? parsed?.id_token_email;
          const curRefresh = parsed?.token?.refresh_token;
          if (
            typeof curEmail === 'string' &&
            curEmail.toLowerCase() === snap.afterEmail.toLowerCase() &&
            (!snap.afterRefreshDigest || (typeof curRefresh === 'string' && sha256(curRefresh) === snap.afterRefreshDigest))
          ) {
            matchesSameAccountRefresh = true;
          }
        }
        if (!matchesAfterDigest && !matchesSameAccountRefresh) {
          externalConflictPaths.push(snap.path);
          warnings.push(`${snap.path}: skipped restore due to external CLI credential change`);
          continue;
        }
        await writeCli(snap.path, snap.before);
        syncedPaths.push(snap.path);
      } catch (error) {
        retryableSnapshots.push(snap);
        warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
      }
    }
    return { syncedPaths, warnings, retryableSnapshots, externalConflictPaths };
  }

  private completedRollback(journal: Journal): Journal {
    return { ...journal, before: sanitizeJournalRows(journal.before), after: sanitizeJournalRows(journal.after),
      afterDigest: undefined, files: sanitizeJournalFiles(journal.files),
      ...(journal.cliSnapshots ? { cliSnapshots: sanitizeJournalCliSnapshots(journal.cliSnapshots) } : {}),
      keychainBefore: null,
      keychainAfter: '', keychainAfterDigest: undefined, status: 'rolled-back' };
  }

  private pendingCliRollback(journal: Journal, retryableSnapshots: CliSnapshot[]): Journal {
    return {
      ...journal,
      before: sanitizeJournalRows(journal.before),
      after: sanitizeJournalRows(journal.after),
      afterDigest: undefined,
      files: sanitizeJournalFiles(journal.files),
      cliSnapshots: retryableSnapshots,
      keychainBefore: null,
      keychainAfter: '',
      keychainAfterDigest: undefined,
      status: 'cli-rollback-pending',
    };
  }

  private expiredJournal(journal: Journal): Journal {
    return {
      version: 1,
      status: 'expired',
      at: journal.at,
      expiredAt: new Date(this.nowMs()).toISOString(),
      before: {},
      after: {},
      files: [],
      cliSnapshots: [],
      keychainBefore: null,
      keychainAfter: '',
    };
  }

  /** Reconcile an interrupted undo using the committed database as the decision point.
   * All resources are compared against both recorded states before any overwrite.
   * The durable record survives a compensation failure and can be retried after restart.
   */
  private async reconcileRollback(): Promise<'none' | 'restored' | 'rolled-back' | 'cli-rollback-pending'> {
    let record: RollbackRecord;
    try { await this.regular(this.rollbackPath); record = JSON.parse(await readFile(this.rollbackPath, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none'; throw error; }
    const dbPath = join(this.options.profile, 'User', 'globalStorage', 'state.vscdb');
    const accountsIndexPath = join(this.options.stateDir, 'accounts.json');
    const accountsDirPath = join(this.options.stateDir, 'accounts');
    const isAllowedRollbackFile = (filePath: string): boolean => {
      if (pathsEqual(filePath, accountsIndexPath)) return true;
      if (!isPathUnder(filePath, accountsDirPath)) return false;
      const name = basename(filePath.replaceAll('\\', '/'));
      return /^[a-zA-Z0-9_-]+\.json$/.test(name) && pathsEqual(filePath, join(accountsDirPath, name));
    };
    if (record.version !== 1 || !['prepared', 'committed'].includes(record.phase) || !pathsEqual(record.databasePath, dbPath) ||
        !Array.isArray(record.files) || record.files.some(f => !isAllowedRollbackFile(f.path))) {
      throw new Error(bt('switch.err.rollback_identity'));
    }
    const currentJournal = JSON.parse(await readFile(this.journalPath, 'utf8')) as Journal;
    const isOptionalStringArray = (value: unknown): boolean =>
      value === undefined || (Array.isArray(value) && value.every(item => typeof item === 'string'));
    if (!isOptionalStringArray(currentJournal.cliSyncedPaths) || !isOptionalStringArray(currentJournal.cliWarnings)) {
      throw new Error(bt('switch.err.journal_modified'));
    }
    // R2-P1-01: Strip controlled CLI outcome metadata when comparing journal identity so rollback's
    // own completed journal (with cliSyncedPaths/cliWarnings) is always accepted on retry/recovery.
    const stripControlledCliMeta = (j: Journal): Journal => {
      const copy: Journal = { ...j };
      delete copy.cliSyncedPaths;
      delete copy.cliWarnings;
      return copy;
    };
    const original = record.originalJournal;
    const knownJournals = [
      stripControlledCliMeta(original),
      stripControlledCliMeta({ ...original, status: 'rolling-back' }),
      stripControlledCliMeta(this.completedRollback(original)),
    ];
    const canonicalCurrent = JSON.stringify(stripControlledCliMeta(currentJournal));
    let journalMatchesKnown = knownJournals.some(value => JSON.stringify(value) === canonicalCurrent);
    // 10-handoff: Also accept cli-rollback-pending written right before rollbackPath unlinks,
    // verifying desktop fields match pendingCliRollback(original, []) and every remaining CLI
    // snapshot belongs verbatim to the original transaction's snapshot set.
    if (!journalMatchesKnown && currentJournal.status === 'cli-rollback-pending') {
      const allowedCliSet = new Set(
        (record.cliSnapshots ?? original.cliSnapshots ?? []).map(snap => JSON.stringify(snap)),
      );
      const currentCliList = Array.isArray(currentJournal.cliSnapshots) ? currentJournal.cliSnapshots : null;
      const cliSubsetValid = Boolean(
        currentCliList &&
        currentCliList.length > 0 &&
        currentCliList.every(snap => allowedCliSet.has(JSON.stringify(snap))),
      );
      const expectedPendingBase = JSON.stringify(
        stripControlledCliMeta(this.pendingCliRollback(original, [])),
      );
      const currentPendingBase = JSON.stringify(
        stripControlledCliMeta({ ...currentJournal, cliSnapshots: [] }),
      );
      if (cliSubsetValid && currentPendingBase === expectedPendingBase) {
        journalMatchesKnown = true;
      }
    }
    if (!journalMatchesKnown) {
      throw new Error(bt('switch.err.journal_modified'));
    }
    if (await this.optionalRegular(dbPath) !== record.hadDatabase) throw new Error(bt('switch.err.db_changed_rollback_kept'));
    const tx = record.hadDatabase ? this.database(dbPath) : undefined;
    try {
      await tx?.begin();
      const rows = tx ? await tx.rows() : {};
      const isBefore = rowsDigest(rows) === rowsDigest(record.rowsBefore), isAfter = rowsDigest(rows) === rowsDigest(record.rowsAfter);
      if (!isBefore && !isAfter) throw new Error(bt('switch.err.db_external_modified'));
      const committed = isAfter && (
        !isBefore ||
        record.phase === 'committed' ||
        currentJournal.status === 'rolled-back' ||
        currentJournal.status === 'cli-rollback-pending'
      );
      for (const file of record.files) {
        await this.regular(file.path);
        const value = await readFile(file.path, 'utf8');
        if (value !== file.before && value !== file.after && !resolveManagedFileTarget(file, value, committed ? 'after' : 'before')) {
          throw new Error(bt('switch.err.account_file_external'));
        }
      }
      const password = await this.keychain.readPassword('gemini', 'antigravity');
      if (password !== record.keychainBefore && password !== record.keychainAfter) throw new Error(bt('switch.err.keychain_external'));
      for (const file of record.files) {
        const current = await readFile(file.path, 'utf8');
        const desired = committed
          ? (current === file.after ? file.after : (resolveManagedFileTarget(file, current, 'after') ?? file.after))
          : (current === file.before ? file.before : (resolveManagedFileTarget(file, current, 'before') ?? file.before));
        if (current !== desired) await atomicText(file.path, desired);
      }
      const desiredPassword = committed ? record.keychainAfter : record.keychainBefore;
      if (password !== desiredPassword) {
        if (desiredPassword === null) await this.keychain.deletePassword('gemini', 'antigravity');
        else await this.keychain.writePassword('gemini', 'antigravity', desiredPassword);
      }
      // No database rewrite: its observed committed state selected which file/keychain state to keep.
      await tx?.finish(false);
      // R2-P1-01 & P1-03 & S01: Converge agy CLI snapshots BEFORE marking rolled-back and unlinking rollbackPath.
      // If any CLI snapshot fails with a retryable I/O error, persist cli-rollback-pending instead of terminal rolled-back.
      let cliStillPending = false;
      if (committed) {
        const cliSnapshots =
          currentJournal.status === 'cli-rollback-pending' && Array.isArray(currentJournal.cliSnapshots)
            ? currentJournal.cliSnapshots
            : (record.cliSnapshots ?? original.cliSnapshots);
        const cliSync = await this.restoreCliSnapshots(cliSnapshots, original);
        if (cliSync.retryableSnapshots.length > 0) {
          cliStillPending = true;
          await atomicJson(this.journalPath, {
            ...this.pendingCliRollback(original, cliSync.retryableSnapshots),
            ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          });
        } else {
          await atomicJson(this.journalPath, {
            ...this.completedRollback(original),
            ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          });
        }
      } else {
        await atomicJson(this.journalPath, original);
      }
      await unlinkWithRetry(this.rollbackPath);
      this.manager.invalidateRuntimeCaches?.();
      return committed ? (cliStillPending ? 'cli-rollback-pending' : 'rolled-back') : 'restored';
    } finally { await tx?.close(); }
  }
  private async guardStopped() {
    if (this.options.isRunning) {
      if (await this.options.isRunning()) throw new Error(bt('switch.err.stop_app_first'));
      return;
    }
    if (!this.options.inspectProcesses && isWindows()) {
      const candidateRoots = new Set<string>([this.target.appPath]);
      for (const dir of defaultAntigravityInstallDirs()) {
        candidateRoots.add(join(dir, 'Antigravity'));
        candidateRoots.add(join(dir, 'Antigravity - Insiders'));
        candidateRoots.add(join(dir, 'Antigravity Insiders'));
        candidateRoots.add(join(dir, 'Antigravity-Insiders'));
      }
      const procs = await appProcesses(Array.from(candidateRoots));
      const classified = classifyWindowsProcesses(procs, this.target.appPath);
      if (classified.insidersRunning || classified.uiRunning) {
        throw new Error(bt('switch.err.stop_app_first'));
      }
      if (classified.detachedDaemons.length > 0) {
        const kinds = classified.detachedDaemonKinds
          .map(kind => bt(`switch.daemon_kind.${kind}`))
          .join(', ');
        const pids = classified.detachedDaemons.map(d => d.pid).join(', ');
        throw new Error(bt('switch.err.detached_daemon_running', { kinds, pids }));
      }
      return;
    }
    const classified = this.options.inspectProcesses
      ? await this.options.inspectProcesses()
      : await sampleAntigravityProcesses({ appPath: this.target.appPath, checkInsiders: true });
    if (classified.insidersRunning || classified.uiRunning) {
      throw new Error(bt('switch.err.stop_app_first'));
    }
    if (classified.detachedDaemons.length > 0) {
      const kinds = classified.detachedDaemonKinds
        .map(kind => bt(`switch.daemon_kind.${kind}`))
        .join(', ');
      const pids = classified.detachedDaemons.map(d => d.pid).join(', ');
      throw new Error(bt('switch.err.detached_daemon_running', { kinds, pids }));
    }
  }
  private async archivePreviousJournal(previous: Journal) {
    const backupsDir = join(this.options.stateDir, 'account-switch-backups');
    const sanitized: Journal = {
      ...previous,
      before: sanitizeJournalRows(previous.before),
      after: sanitizeJournalRows(previous.after),
      keychainBefore: previous.keychainBefore ? '[REDACTED]' : null,
      keychainAfter: previous.keychainAfter ? '[REDACTED]' : '',
      files: sanitizeJournalFiles(previous.files),
      ...(previous.cliSnapshots ? { cliSnapshots: sanitizeJournalCliSnapshots(previous.cliSnapshots) } : {}),
    };
    const now = Date.now();
    await atomicJson(join(backupsDir, `${now}_${randomUUID().slice(0, 8)}.json`), sanitized);
    // 最多保留最近 3 份历史切号归档，按确凿时间戳排序清理早期记录
    const list = (await readdir(backupsDir).catch(() => [] as string[])).filter(n => n.endsWith('.json'));
    if (list.length > 3) {
      const filesWithTime = await Promise.all(list.map(async name => {
        const p = join(backupsDir, name);
        const match = name.match(/^(\d+)_/);
        if (match) return { path: p, time: Number(match[1]) };
        const st = await lstat(p).catch(() => null);
        return { path: p, time: st?.mtimeMs ?? 0 };
      }));
      filesWithTime.sort((a, b) => a.time - b.time);
      for (const item of filesWithTime.slice(0, filesWithTime.length - 3)) {
        await unlink(item.path).catch(() => {});
      }
    }
  }

  private async regular(path: string) {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) throw new Error(bt('switch.err.invalid_login_file'));
  }
  private async optionalRegular(path: string): Promise<boolean> {
    try {
      await this.regular(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  private async locked<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
    const path = join(this.options.stateDir, 'account-switch.lock');
    return withProcessLease(
      path,
      () => this.manager.runExclusive(operation),
      { timeoutMs: 0, busyMessage: bt('switch.err.busy') }
    );
  }
  private async restoreFiles(files: SavedFile[], keychainBefore: string | null, keychainAfter: string, keychainAfterDigest?: string) {
    const resolvedTargets: Array<{ path: string; current: string; target: string }> = [];
    for (const file of files) {
      const value = await readFile(file.path, 'utf8');
      const target = resolveManagedFileTarget(file, value, 'before');
      if (target === null) throw new Error(bt('switch.err.files_changed_after'));
      resolvedTargets.push({ path: file.path, current: value, target });
    }
    const current = await this.keychain.readPassword('gemini', 'antigravity');
    const matchesKeychainBefore = current === keychainBefore;
    const matchesKeychainAfter = (keychainAfter && keychainAfter !== '[REDACTED]' && current === keychainAfter) || (keychainAfterDigest && current !== null && sha256(current) === keychainAfterDigest);
    if (!matchesKeychainBefore && !matchesKeychainAfter) throw new Error(bt('switch.err.keychain_updated'));
    let firstError: unknown = null;
    for (const item of resolvedTargets) {
      if (item.current === item.target) continue;
      try {
        await atomicText(item.path, item.target);
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    }
    if (!matchesKeychainBefore) {
      try {
        if (keychainBefore === null) await this.keychain.deletePassword('gemini', 'antigravity');
        else await this.keychain.writePassword('gemini', 'antigravity', keychainBefore);
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    }
    if (firstError !== null) throw firstError;
  }
  async switchAccount(id: string, target = 'all') {
    if (!['all', 'app'].includes(target)) throw new Error(bt('switch.err.desktop_only'));
    return this.locked(async () => {
      await this.guardStopped();
      await this.reconcileRollback();
      let previous: Journal | undefined;
      try { previous = JSON.parse(await readFile(this.journalPath, 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(bt('switch.err.journal_unreadable')); }
      if (previous && !['complete', 'rolled-back', 'cleared', 'expired'].includes(previous.status)) throw new Error(bt('switch.err.previous_incomplete'));
      const acc = await this.manager.getAccount(id);
      if (!acc || acc.disabled || acc.validation_blocked) throw new Error(bt('switch.err.account_unavailable'));
      if (!acc.token?.refresh_token) throw new Error(bt('switch.err.refresh_credentials_first'));
      // Best-effort harvest of outgoing account's fresher local session token before overwriting host credentials.
      const preHarvestIndex = await this.manager.loadIndex().catch(() => null);
      const outgoingId = preHarvestIndex?.current_account_id;
      if (outgoingId && outgoingId !== id && typeof this.manager.harvestTokenForAccountId === 'function') {
        await this.manager.harvestTokenForAccountId(outgoingId, {
          keychain: this.keychain,
          homeDir: this.options.homeDir,
          profileDir: this.options.profile,
        }).catch(() => {});
      }
      const db = join(this.options.profile, 'User', 'globalStorage', 'state.vscdb');
      const hasDb = await this.optionalRegular(db);
      const transaction = hasDb ? this.database(db) : undefined;
      let journal: Journal | undefined, committed = false, commitAttempted = false, transactionClosed = false;
      const finalizeCommittedSwitch = async (activeJournal: Journal, activeAfter: Rows, activeFilesWithDigest: SavedFile[], activeCliPayload: ReturnType<typeof buildGoOauthPayload>) => {
        this.manager.invalidateRuntimeCaches?.();
        await this.manager.recordAutoSwitchChoice(acc.id).catch(() => {});
        // P1-03: 先执行同源 agy CLI 凭据同步，再将事务日志置为 complete，防止中途中断导致终态失真。
        const cliSync = await this.syncExistingCliCredentials(activeCliPayload);
        await atomicJson(this.journalPath, {
          ...activeJournal,
          status: 'complete',
          after: sanitizeJournalRows(activeAfter),
          keychainAfter: '[REDACTED]',
          files: activeFilesWithDigest.map(f => ({
            path: f.path,
            before: f.before,
            after: !isNonSensitiveIndexFile(f.path) ? '[REDACTED_ACCOUNT]' : f.after,
            afterDigest: f.afterDigest,
          })),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        });
        return {
          switchedTo: acc.email,
          message: bt('switch.msg.switched'),
          ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        };
      };
      let switchAfter: Rows = {};
      let switchFilesWithDigest: SavedFile[] = [];
      let switchCliPayload: ReturnType<typeof buildGoOauthPayload> | undefined;
      try {
        let before: Rows = {}, after: Rows = {};
        if (transaction) {
          await transaction.begin();
          before = await transaction.rows();
          after = nextRows(before, acc);
        }
        switchAfter = after;
        const index = await this.manager.loadIndex();
        const stamp = Math.floor(Date.now() / 1000);
        const accountNext = { ...acc, last_used: stamp };
        const indexNext = { ...index, current_account_id: id, current_target_ide: 'app', accounts: index.accounts.map(a => a.id === id ? { ...a, last_used: stamp } : a) };
        const files: SavedFile[] = [];
        const snapshot = async (path: string, value: unknown) => { await this.regular(path); files.push({ path, before: await readFile(path, 'utf8'), after: JSON.stringify(value, null, 2) + '\n' }); };
        await snapshot(join(this.options.stateDir, 'accounts', `${id}.json`), accountNext);
        await snapshot(join(this.options.stateDir, 'accounts.json'), indexNext);
        const keychainBefore = await this.keychain.readPassword('gemini', 'antigravity');
        // Build the exact intended value with an in-memory adapter; no system write yet.
        let keychainAfter = '';
        await syncAccountToKeychain(acc, { payloadEncoding: this.keychain.payloadEncoding, readPassword: async () => null, deletePassword: async () => {}, writePassword: async (_s, _a, value) => { keychainAfter = value; } });
        const afterDigest = rowsDigest(after);
        const keychainAfterDigest = sha256(keychainAfter);
        const filesWithDigest: SavedFile[] = files.map(f => ({ ...f, afterDigest: sha256(f.after) }));
        switchFilesWithDigest = filesWithDigest;
        const cliPayload = buildGoOauthPayload(acc);
        switchCliPayload = cliPayload;
        const cliSnapshots = await this.snapshotExistingCliCredentials(cliPayload, acc);
        const preparedJournal: Journal = { version: 1, status: 'pending', before, after, afterDigest, files: filesWithDigest, cliSnapshots, keychainBefore, keychainAfter, keychainAfterDigest, at: new Date().toISOString() };
        if (previous) await this.archivePreviousJournal(previous);
        await atomicJson(this.journalPath, preparedJournal);
        journal = preparedJournal;
        await this.guardStopped();
        if (transaction) await transaction.replace(after);
        await this.keychain.writePassword('gemini', 'antigravity', keychainAfter);
        for (const file of files) {
          if (await readFile(file.path, 'utf8') !== file.before) throw new Error(bt('switch.err.record_changed_retry'));
          await atomicText(file.path, file.after);
        }
        await this.guardStopped();
        if (transaction) {
          commitAttempted = true;
          await transaction.finish(true);
        }
        committed = true;
        return await finalizeCommittedSwitch(journal, after, filesWithDigest, cliPayload);
      } catch (error) {
        if (!committed) {
          if (commitAttempted && transaction && journal) {
            await transaction.close().catch(() => {});
            transactionClosed = true;
            let outcome: 'committed' | 'uncommitted' | 'ambiguous' = 'ambiguous';
            let verifyTx: DatabaseTransactionBackend | undefined;
            try {
              verifyTx = this.database(db);
              await verifyTx.begin();
              const observedRows = await verifyTx.rows();
              await verifyTx.finish(false).catch(() => {});
              const observedDigest = rowsDigest(observedRows);
              const beforeDigest = rowsDigest(journal.before);
              const targetAfterDigest = journal.afterDigest ?? rowsDigest(journal.after);
              if (observedDigest === targetAfterDigest && observedDigest !== beforeDigest) {
                outcome = 'committed';
              } else if (observedDigest === beforeDigest && observedDigest !== targetAfterDigest) {
                outcome = 'uncommitted';
              } else if (observedDigest === targetAfterDigest && observedDigest === beforeDigest) {
                // Database rows were identical before/after switch; files and keychain are already on after.
                outcome = 'committed';
              }
            } catch {
              outcome = 'ambiguous';
            } finally {
              await verifyTx?.close().catch(() => {});
            }
            if (outcome === 'committed') {
              committed = true;
              try {
                return await finalizeCommittedSwitch(journal, switchAfter, switchFilesWithDigest, switchCliPayload!);
              } catch {
                throw new Error(bt('switch.err.committed_journal_unsaved'));
              }
            }
            if (outcome === 'ambiguous') {
              // Preserve pending journal and recovery material without rolling back files/keychain blindly.
              throw new Error(bt('switch.err.restore_blocked'));
            }
          } else {
            await transaction?.finish(false).catch(() => {});
          }
          if (journal) {
            try { await this.restoreFiles(journal.files, journal.keychainBefore, journal.keychainAfter, journal.keychainAfterDigest); await atomicJson(this.journalPath, this.completedRollback(journal)); }
            catch { throw new Error(bt('switch.err.restore_blocked')); }
          }
          throw new Error(error instanceof Error ? error.message : bt('switch.err.switch_failed_restored'));
        }
        throw new Error(bt('switch.err.committed_journal_unsaved'));
      } finally { if (!transactionClosed) await transaction?.close(); }
    });
  }
  async pruneExpiredRecovery(): Promise<{ pruned: boolean }> {
    try {
      return await this.locked(async () => {
        if (await this.optionalRegular(this.rollbackPath)) return { pruned: false };
        let raw: string;
        try {
          raw = await readFile(this.journalPath, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { pruned: false };
          return { pruned: false };
        }
        const journal = tryParseJsonRecord(raw) as Journal | null;
        if (!journal || journal.status !== 'complete') return { pruned: false };
        const at = Date.parse(journal.at);
        if (Number.isFinite(at) && this.nowMs() - at <= 7 * 86400000) return { pruned: false };
        await atomicJson(this.journalPath, this.expiredJournal(journal));
        return { pruned: true };
      });
    } catch {
      return { pruned: false };
    }
  }

  async recoveryInfo() {
    try {
      let raw = await readFile(this.journalPath, 'utf8');
      let journal = JSON.parse(raw) as Journal;
      const interruptedUndo = await this.optionalRegular(this.rollbackPath);
      const at = Date.parse(journal.at);
      const isCompleteExpired = !interruptedUndo && journal.status === 'complete' && (!Number.isFinite(at) || this.nowMs() - at > 7 * 86400000);
      if (isCompleteExpired) {
        const pruned = await this.pruneExpiredRecovery();
        if (pruned.pruned) {
          raw = await readFile(this.journalPath, 'utf8');
          journal = JSON.parse(raw) as Journal;
        }
      }
      const parsedAt = Date.parse(journal.at);
      const expiresAt = Number.isFinite(parsedAt) ? new Date(parsedAt + 7 * 86400000).toISOString() : null;
      const pending = interruptedUndo || !['complete', 'rolled-back', 'cleared', 'expired'].includes(journal.status);
      const hasCliCreds = Boolean(journal.cliSnapshots?.some(s => s.existedBefore && s.before !== null && s.before !== '[REDACTED_CLI]'));
      const hasBeforeCreds = Object.values(journal.before ?? {}).some(
        v => typeof v === 'string' && v.length > 0 && v !== '[REDACTED_OAUTH_TOKEN]' && v !== '[REDACTED_STATE_ROW]' && v !== '[REDACTED]'
      );
      const hasFileCreds = Boolean(journal.files?.some(f => {
        if (isNonSensitiveIndexFile(f.path)) return false;
        const beforeRaw = typeof f.before === 'string' && f.before.length > 0 && f.before !== '[REDACTED_ACCOUNT]';
        const afterRaw = typeof f.after === 'string' && f.after.length > 0 && f.after !== '[REDACTED_ACCOUNT]';
        return beforeRaw || afterRaw;
      }));
      const isTerminalHidden = journal.status === 'cleared' || journal.status === 'expired';
      return {
        available: !isTerminalHidden || interruptedUndo,
        status: interruptedUndo ? 'rollback-pending' : journal.status,
        createdAt: journal.at,
        expiresAt,
        pending,
        expired: !pending && (journal.status === 'expired' || !expiresAt || Date.parse(expiresAt) < this.nowMs()),
        digest: sha256(raw),
        containsCredentials: interruptedUndo || hasBeforeCreds || hasFileCreds || !!journal.keychainBefore || hasCliCreds,
      };
    } catch(error) {if((error as NodeJS.ErrnoException).code==='ENOENT')return{available:false}; throw new Error(bt('switch.err.recovery_unreadable'));}
  }
  async clearRecovery(expectedDigest: string) {
    const result = await this.locked(async()=>{
      if (await this.optionalRegular(this.rollbackPath)) throw new Error(bt('switch.err.rollback_unfinished_clear'));
      const raw=await readFile(this.journalPath,'utf8'), journal=JSON.parse(raw) as Journal;
      if(sha256(raw)!==expectedDigest)throw new Error(bt('switch.err.recovery_changed_repreview'));
      if(!['complete','rolled-back'].includes(journal.status))throw new Error(bt('switch.err.incomplete_clear_forbidden'));
      await atomicJson(this.journalPath,{version:1,status:'cleared',at:journal.at,clearedAt:new Date().toISOString(),before:{},after:{},files:[],cliSnapshots:[],keychainBefore:null,keychainAfter:''});
      return {message:bt('switch.msg.recovery_cleared')};
    });
    await this.drainPendingRecoveryPurges().catch(() => {});
    return result;
  }
  private get pendingPurgesPath() {
    return join(this.options.stateDir, 'pending-recovery-purges.json');
  }

  /**
   * H-34: Coordinate account deletion with any pending `.rollback.json` transaction.
   * Attempts safe convergence if Antigravity is stopped; if a pending rollback still depends
   * on the account being deleted (or cannot safely converge), refuses deletion rather than
   * stranding subsequent switch/rollback operations in ENOENT deadlock.
   */
  async guardAccountDeletion(id: string): Promise<void> {
    const targetId = id.trim();
    if (!targetId) return;
    await this.locked(async () => {
      if (!(await this.optionalRegular(this.rollbackPath))) return;
      let canReconcile = false;
      try {
        await this.guardStopped();
        canReconcile = true;
      } catch {
        canReconcile = false;
      }
      if (canReconcile) {
        try {
          await this.reconcileRollback();
          if (!(await this.optionalRegular(this.rollbackPath))) {
            return;
          }
        } catch {
          // Fall through to dependency check below.
        }
      }
      const targetAccountFile = join(this.options.stateDir, 'accounts', `${targetId}.json`);
      let dependsOnAccount = true;
      try {
        const record = JSON.parse(await readFile(this.rollbackPath, 'utf8')) as RollbackRecord;
        if (Array.isArray(record?.files)) {
          dependsOnAccount = record.files.some(
            file => typeof file?.path === 'string' && pathsEqual(file.path, targetAccountFile)
          );
        }
      } catch {
        dependsOnAccount = true;
      }
      if (dependsOnAccount) {
        throw new Error(bt('switch.err.rollback_unfinished_clear'));
      }
    });
  }

  private async withPurgeQueueLock<T>(action: () => Promise<T>): Promise<T> {
    return this.purgeQueueMutex.run(
      () => withProcessLease(join(this.options.stateDir, 'pending-recovery-purges.lock'), action),
      { label: 'AccountSwitchService.purgeQueue' },
    );
  }

  private async readPendingPurges(): Promise<Array<{ id: string; email?: string; queuedAt: string }>> {
    let raw: string;
    try {
      raw = await readFile(this.pendingPurgesPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('pending-recovery-purges.json has invalid format');
    }
    return parsed.filter(
      (item): item is { id: string; email?: string; queuedAt: string } =>
        Boolean(item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim().length > 0),
    );
  }

  private async writePendingPurges(
    entries: Array<{ id: string; email?: string; queuedAt: string }>,
    writeQueue: (path: string, value: unknown) => Promise<void> = atomicJson,
  ): Promise<void> {
    if (entries.length === 0) {
      try {
        await unlinkWithRetry(this.pendingPurgesPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return;
    }
    await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
    await writeQueue(this.pendingPurgesPath, entries.slice(-200));
  }

  /**
   * 03: Persist recovery-purge intent durably BEFORE committing account deletion.
   * Unlike best-effort helpers, read/write errors propagate so deletion cannot silently drop or overwrite purge intent.
   */
  async preparePendingRecoveryPurge(
    target: { id: string; email?: string | null },
    options?: { writeQueue?: (path: string, value: unknown) => Promise<void> },
  ): Promise<void> {
    const id = target.id.trim();
    if (!id) return;
    const email = typeof target.email === 'string' && target.email.trim() ? target.email.trim().toLowerCase() : undefined;
    await this.withPurgeQueueLock(async () => {
      const current = await this.readPendingPurges();
      const filtered = current.filter(item => item.id !== id && (!email || (item.email || '').toLowerCase() !== email));
      filtered.push({ id, ...(email ? { email } : {}), queuedAt: new Date().toISOString() });
      await this.writePendingPurges(filtered, options?.writeQueue ?? atomicJson);
    });
  }

  private async upsertPendingRecoveryPurge(
    target: { id: string; email?: string | null },
    options?: { writeQueue?: (path: string, value: unknown) => Promise<void> },
  ): Promise<boolean> {
    try {
      await this.preparePendingRecoveryPurge(target, options);
      return true;
    } catch {
      return false;
    }
  }

  private async removePendingRecoveryPurge(target: { id: string; email?: string | null }): Promise<void> {
    const id = target.id.trim();
    const email = typeof target.email === 'string' && target.email.trim() ? target.email.trim().toLowerCase() : '';
    await this.withPurgeQueueLock(async () => {
      let current: Array<{ id: string; email?: string; queuedAt: string }>;
      try {
        current = await this.readPendingPurges();
      } catch {
        return;
      }
      const next = current.filter(item => item.id !== id && (!email || (item.email || '').toLowerCase() !== email));
      if (next.length !== current.length) {
        await this.writePendingPurges(next).catch(() => {});
      }
    });
  }

  async purgeRecoveryForDeletedAccount(
    target: { id: string; email?: string | null },
    options?: {
      persistOnFailure?: boolean;
      writeJournal?: (path: string, value: unknown) => Promise<void>;
      writeQueue?: (path: string, value: unknown) => Promise<void>;
    },
  ): Promise<{
    cleared: boolean;
    pending: boolean;
    reason: 'cleared' | 'missing' | 'unreadable' | 'already_cleared' | 'rollback_pending' | 'pending' | 'unmatched' | 'write_failed' | 'lock_busy';
  }> {
    const shouldPersist = options?.persistOnFailure !== false;
    const writeJournal = options?.writeJournal ?? atomicJson;
    if (shouldPersist) {
      await this.upsertPendingRecoveryPurge(target, options);
    }
    try {
      const result = await this.locked(async () => {
        if (await this.optionalRegular(this.rollbackPath)) {
          return { cleared: false, pending: true, reason: 'rollback_pending' as const };
        }
        let raw: string;
        try {
          raw = await readFile(this.journalPath, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return { cleared: false, pending: false, reason: 'missing' as const };
          }
          return { cleared: false, pending: true, reason: 'unreadable' as const };
        }
        const journal = tryParseJsonRecord(raw) as Journal | null;
        if (!journal || typeof journal.status !== 'string') {
          return { cleared: false, pending: true, reason: 'unreadable' as const };
        }
        if (journal.status === 'cleared' || journal.status === 'expired') {
          return { cleared: false, pending: false, reason: 'already_cleared' as const };
        }
        if (!['complete', 'rolled-back'].includes(journal.status)) {
          return { cleared: false, pending: true, reason: 'pending' as const };
        }
        if (!journalReferencesAccount(journal, target)) {
          return { cleared: false, pending: false, reason: 'unmatched' as const };
        }
        try {
          await writeJournal(this.journalPath, {
            version: 1,
            status: 'cleared',
            at: journal.at,
            clearedAt: new Date().toISOString(),
            before: {},
            after: {},
            files: [],
            cliSnapshots: [],
            keychainBefore: null,
            keychainAfter: '',
          });
        } catch {
          return { cleared: false, pending: true, reason: 'write_failed' as const };
        }
        return { cleared: true, pending: false, reason: 'cleared' as const };
      });
      if (!result.pending && shouldPersist) {
        await this.removePendingRecoveryPurge(target);
      }
      return result;
    } catch {
      return { cleared: false, pending: true, reason: 'lock_busy' };
    }
  }

  async drainPendingRecoveryPurges(options?: {
    writeJournal?: (path: string, value: unknown) => Promise<void>;
  }): Promise<{ processed: number; cleared: number; remaining: number }> {
    let entries: Array<{ id: string; email?: string; queuedAt: string }>;
    try {
      entries = await this.withPurgeQueueLock(() => this.readPendingPurges());
    } catch {
      // Queue file temporarily unreadable — leave it untouched so queued purges are never lost.
      return { processed: 0, cleared: 0, remaining: 1 };
    }
    if (entries.length === 0) {
      return { processed: 0, cleared: 0, remaining: 0 };
    }
    let cleared = 0;
    const completedEntries: Array<{ id: string; queuedAt: string }> = [];
    for (const entry of entries) {
      // H-27: Three-state account existence probe — distinguish exists, absent, and unknown (read error).
      // Only scrub recovery data when the account is definitively absent.
      let accountPresence: 'exists' | 'absent' | 'unknown';
      try {
        const found = await this.manager.getAccount(entry.id);
        accountPresence = found ? 'exists' : 'absent';
      } catch {
        accountPresence = 'unknown';
      }
      if (accountPresence === 'unknown') {
        continue;
      }
      if (accountPresence === 'exists') {
        completedEntries.push({ id: entry.id, queuedAt: entry.queuedAt });
        continue;
      }
      const res = await this.purgeRecoveryForDeletedAccount(
        { id: entry.id, email: entry.email ?? null },
        { persistOnFailure: false, ...(options?.writeJournal ? { writeJournal: options.writeJournal } : {}) },
      );
      if (res.cleared) cleared += 1;
      if (!res.pending) {
        completedEntries.push({ id: entry.id, queuedAt: entry.queuedAt });
      }
    }
    // H-32: Re-read the latest queue under lock and remove only confirmed-completed (id, queuedAt) pairs
    // so tasks enqueued concurrently during draining are never overwritten or dropped.
    const remainingCount = await this.withPurgeQueueLock(async () => {
      let latest: Array<{ id: string; email?: string; queuedAt: string }>;
      try {
        latest = await this.readPendingPurges();
      } catch {
        return entries.length;
      }
      const next = latest.filter(
        item => !completedEntries.some(done => done.id === item.id && done.queuedAt === item.queuedAt),
      );
      if (next.length !== latest.length) {
        try {
          await this.writePendingPurges(next);
          return next.length;
        } catch {
          // Persist/unlink failed — report actual on-disk queue count rather than falsely returning 0.
          return latest.length;
        }
      }
      return latest.length;
    });
    return { processed: entries.length, cleared, remaining: remainingCount };
  }
  async rollback() {
    const result = await this.locked(async () => {
      await this.guardStopped();
      const reconcileOutcome = await this.reconcileRollback();
      if (reconcileOutcome === 'rolled-back') return { message: bt('switch.msg.interrupted_restored') };
      if (reconcileOutcome === 'cli-rollback-pending') {
        const latest = JSON.parse(await readFile(this.journalPath, 'utf8')) as Journal;
        const pendingCount = latest.cliSnapshots?.length ?? 1;
        return {
          message: bt('switch.msg.restored_cli_pending', { count: pendingCount }),
          partial: true,
          cliPending: pendingCount,
          ...(latest.cliSyncedPaths?.length ? { cliSynced: latest.cliSyncedPaths.length } : {}),
          ...(latest.cliWarnings?.length ? { cliWarnings: latest.cliWarnings } : {}),
        };
      }
      const journal = JSON.parse(await readFile(this.journalPath, 'utf8')) as Journal;
      if (journal.status === 'rolled-back') throw new Error(bt('switch.err.already_rolled_back'));
      if (journal.status === 'cleared') throw new Error(bt('switch.err.already_cleared'));
      if (journal.status === 'expired') throw new Error(bt('switch.err.expired_7d'));
      if (journal.status === 'cli-rollback-pending') {
        // S01: Desktop was already rolled back; retry only the pending agy CLI snapshot writes.
        const cliSync = await this.restoreCliSnapshots(journal.cliSnapshots, journal);
        if (cliSync.retryableSnapshots.length > 0) {
          await atomicJson(this.journalPath, {
            ...this.pendingCliRollback(journal, cliSync.retryableSnapshots),
            ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          });
          return {
            message: bt('switch.msg.restored_cli_pending', { count: cliSync.retryableSnapshots.length }),
            partial: true,
            cliPending: cliSync.retryableSnapshots.length,
            ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          };
        }
        await atomicJson(this.journalPath, {
          ...this.completedRollback(journal),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        });
        if (cliSync.externalConflictPaths.length > 0) {
          return {
            message: bt('switch.msg.restored_cli_external_changed'),
            partial: true,
            cliExternalConflicts: cliSync.externalConflictPaths.length,
            ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          };
        }
        return {
          message: bt('switch.msg.restored_previous'),
          ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        };
      }
      if (journal.status === 'complete' && (!Number.isFinite(Date.parse(journal.at)) || this.nowMs() - Date.parse(journal.at) > 7 * 86400000)) {
        await atomicJson(this.journalPath, this.expiredJournal(journal));
        throw new Error(bt('switch.err.expired_7d'));
      }
      const db = join(this.options.profile, 'User', 'globalStorage', 'state.vscdb');
      const hasDb = await this.optionalRegular(db);
      const transaction = hasDb ? this.database(db) : undefined;
      let record: RollbackRecord | undefined;
      try {
        let rows: Rows = {};
        if (transaction) {
          await transaction.begin();
          rows = await transaction.rows();
          const currentCanonical = JSON.stringify(Object.entries(rows).sort());
          const beforeCanonical = JSON.stringify(Object.entries(journal.before).sort());
          const matchesBefore = currentCanonical === beforeCanonical;
          const currentDigest = rowsDigest(rows);
          const matchesAfterDigest = journal.afterDigest ? currentDigest === journal.afterDigest : false;
          const matchesAfterRows = journal.after ? currentCanonical === JSON.stringify(Object.entries(journal.after).sort()) : false;
          if (!matchesBefore && !matchesAfterDigest && !matchesAfterRows) throw new Error(bt('switch.err.db_changed_abort_rollback'));
        } else {
          if (Object.keys(journal.before || {}).length > 0) throw new Error(bt('switch.err.db_changed_abort_rollback'));
        }
        const snapshots: SavedFile[] = [];
        for (const file of journal.files) {
          await this.regular(file.path);
          const current = await readFile(file.path, 'utf8');
          const resolved = resolveManagedFileTarget(file, current, 'before');
          if (resolved === null) throw new Error(bt('switch.err.files_changed_after'));
          snapshots.push({ path: file.path, before: current, after: resolved });
        }
        record = { version: 1, phase: 'prepared', databasePath: db, hadDatabase: hasDb, rowsBefore: rows, rowsAfter: journal.before,
          files: snapshots, ...(journal.cliSnapshots ? { cliSnapshots: journal.cliSnapshots } : {}), keychainBefore: await this.keychain.readPassword('gemini', 'antigravity'), keychainAfter: journal.keychainBefore, originalJournal: journal };
        await atomicJson(this.rollbackPath, record);
        await atomicJson(this.journalPath, { ...journal, status: 'rolling-back' });
        await this.restoreFiles(journal.files, journal.keychainBefore, journal.keychainAfter, journal.keychainAfterDigest);
        if (transaction) await transaction.replace(journal.before);
        await this.guardStopped();
        if (transaction) await transaction.finish(true);
        this.manager.invalidateRuntimeCaches?.();
        record.phase = 'committed'; await atomicJson(this.rollbackPath, record);
        // P1-03 & S01: 先恢复同源 agy CLI 凭据快照；若遭遇可重试写入错误则落盘 cli-rollback-pending 保留待重试快照，绝不提前标记已撤销。
        const cliSync = await this.restoreCliSnapshots(journal.cliSnapshots, journal);
        if (cliSync.retryableSnapshots.length > 0) {
          await atomicJson(this.journalPath, {
            ...this.pendingCliRollback(journal, cliSync.retryableSnapshots),
            ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          });
          await unlinkWithRetry(this.rollbackPath);
          return {
            message: bt('switch.msg.restored_cli_pending', { count: cliSync.retryableSnapshots.length }),
            partial: true,
            cliPending: cliSync.retryableSnapshots.length,
            ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          };
        }
        await atomicJson(this.journalPath, {
          ...this.completedRollback(journal),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        });
        await unlinkWithRetry(this.rollbackPath);
        if (cliSync.externalConflictPaths.length > 0) {
          return {
            message: bt('switch.msg.restored_cli_external_changed'),
            partial: true,
            cliExternalConflicts: cliSync.externalConflictPaths.length,
            ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          };
        }
        return {
          message: bt('switch.msg.restored_previous'),
          ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        };
      } catch (error) {
        await transaction?.finish(false).catch(() => {});
        await transaction?.close();
        if (record) {
          try {
            const reconcileOutcome = await this.reconcileRollback();
            if (reconcileOutcome === 'rolled-back') {
              return { message: bt('switch.msg.restored_previous') };
            }
            if (reconcileOutcome === 'cli-rollback-pending') {
              const latest = JSON.parse(await readFile(this.journalPath, 'utf8')) as Journal;
              const pendingCount = latest.cliSnapshots?.length ?? 1;
              return {
                message: bt('switch.msg.restored_cli_pending', { count: pendingCount }),
                partial: true,
                cliPending: pendingCount,
                ...(latest.cliSyncedPaths?.length ? { cliSynced: latest.cliSyncedPaths.length } : {}),
                ...(latest.cliWarnings?.length ? { cliWarnings: latest.cliWarnings } : {}),
              };
            }
          } catch {
            throw new Error(bt('switch.err.rollback_blocked'));
          }
        }
        throw error;
      } finally { await transaction?.close(); }
    });
    await this.drainPendingRecoveryPurges().catch(() => {});
    return result;
  }
}
