/**
 * 账号存储层：目录初始化、崩溃日志恢复、索引对账/重建、单账号读写与乐观并发落盘。
 */

import { readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { warnThrottled } from '../diag-log.js';
import { bt } from '../i18n.js';
import {
  atomicJson,
  commitAccountAndIndex,
  commitFileSet,
  recoverAccountCommit,
  recoverFileSet,
} from '../files.js';
import { isOwnedByCurrentUser, pathsEqual } from '../platform/index.js';
import { readSafeLocalFile } from '../account-backup.js';
import { resolveQuotaStaleSeconds } from './quota-merge.js';
import {
  CodedAccountError,
  computeAccountRevision,
  sanitizeJsonString,
} from './quota-errors.js';
import type { Account, AccountIndex, AccountSummary } from './types.js';

export interface AccountTombstone {
  id: string;
  email: string;
  at: number;
}

export interface IndexCacheEntry {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  index: AccountIndex;
}

export interface ConfigStaleCacheEntry {
  raw: string;
  refreshMinutes: number;
  staleSeconds: number;
}

export interface AccountCacheEntry {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  account: Account;
  digest: string;
  revision: string;
}

export interface RefreshSaveMeta {
  expectedRefreshToken: string;
  isRefreshUpdate: boolean;
}

export interface AccountsStorageContext {
  stateDir: string;
  accountsDir: string;
  indexPath: string;
  tombstonesPath: string;
  getReconciled(): boolean;
  setReconciled(value: boolean): void;
  getReconciling(): boolean;
  setReconciling(value: boolean): void;
  getDirReadyPromise(): Promise<void> | null;
  setDirReadyPromise(value: Promise<void> | null): void;
  getIndexCache(): IndexCacheEntry | null;
  setIndexCache(value: IndexCacheEntry | null): void;
  getConfigStaleCache(): ConfigStaleCacheEntry | null;
  setConfigStaleCache(value: ConfigStaleCacheEntry | null): void;
  accountCache: Map<string, AccountCacheEntry>;
  accountFileDigests: WeakMap<Account, string>;
  refreshSaveMeta: WeakMap<Account, RefreshSaveMeta>;
  withWriteLock<T>(action: () => Promise<T>): Promise<T>;
  init(): Promise<void>;
  loadIndex(): Promise<AccountIndex>;
  rebuildIndex(): Promise<AccountIndex>;
  getAccount(id: string, options?: { bypassCache?: boolean }): Promise<Account | null>;
}

export function readConfiguredQuotaRefreshSettings(
  ctx: Pick<AccountsStorageContext, 'stateDir' | 'getConfigStaleCache' | 'setConfigStaleCache'>,
): { refreshMinutes: number; staleSeconds: number } {
  const configPath = join(ctx.stateDir, 'config.json');
  try {
    const raw = readFileSync(configPath, 'utf8');
    const cached = ctx.getConfigStaleCache();
    if (cached && cached.raw === raw) {
      return cached;
    }
    const parsed: unknown = JSON.parse(raw);
    const rawQuotaMins = parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>).quotaRefreshMinutes
      : undefined;
    const rawMins = typeof rawQuotaMins === 'number' && Number.isFinite(rawQuotaMins)
      ? Math.floor(rawQuotaMins)
      : 0;
    const staleSeconds = resolveQuotaStaleSeconds(rawMins);
    const next: ConfigStaleCacheEntry = { raw, refreshMinutes: rawMins, staleSeconds };
    ctx.setConfigStaleCache(next);
    return next;
  } catch {
    ctx.setConfigStaleCache(null);
    return { refreshMinutes: 0, staleSeconds: 900 };
  }
}

function isAccountTombstone(value: unknown): value is AccountTombstone {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.id === 'string' && typeof rec.email === 'string';
}

/**
 * 删除标记（tombstone）：账号删除成功后记录 id+email。
 * 作用：崩溃/外部同步/异常残留把账号文件写回目录时，reconcile 不得把它当成“孤儿文件自愈”复活。
 * 仅在文件确实不存在（ENOENT）时返回空数组；任何 I/O 或解析错误均上抛以阻止复活已删账号。
 */
export async function loadTombstones(tombstonesPath: string): Promise<AccountTombstone[]> {
  let raw: string;
  try {
    raw = await readFile(tombstonesPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('Invalid accounts-deleted.json format');
  }
  return parsed.filter(isAccountTombstone);
}

export async function initAccountsStorage(ctx: AccountsStorageContext): Promise<void> {
  if (!ctx.getDirReadyPromise()) {
    const promise = mkdir(ctx.accountsDir, { recursive: true, mode: 0o700 }).then(() => undefined).catch(err => {
      ctx.setDirReadyPromise(null);
      throw err;
    });
    ctx.setDirReadyPromise(promise);
  }
  await ctx.getDirReadyPromise();
  for (const journalName of ['account-delete-commit.json', 'account-import-commit.json']) {
    const journal = join(ctx.stateDir, journalName);
    let hasJournal = false;
    try {
      await lstat(journal);
      hasJournal = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (hasJournal) {
      await ctx.withWriteLock(async () => {
        let changes: { path?: unknown }[] | undefined;
        try {
          const parsed: unknown = JSON.parse(await readFile(journal, 'utf8'));
          const rawChanges = parsed && typeof parsed === 'object'
            ? (parsed as Record<string, unknown>).changes
            : undefined;
          changes = Array.isArray(rawChanges) ? rawChanges as { path?: unknown }[] : undefined;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        const accountPaths = (await readdir(ctx.accountsDir))
          .filter(name => /^[a-zA-Z0-9_-]+\.json$/.test(name))
          .map(name => join(ctx.accountsDir, name));
        for (const change of changes ?? []) {
          if (typeof change?.path !== 'string') continue;
          const base = basename(change.path.replaceAll('\\', '/'));
          if (/^[a-zA-Z0-9_-]+\.json$/.test(base) && pathsEqual(change.path, join(ctx.accountsDir, base))) {
            accountPaths.push(change.path);
          }
        }
        await recoverFileSet(journal, [ctx.indexPath, ctx.tombstonesPath, ...accountPaths]);
        ctx.setIndexCache(null);
        ctx.accountCache.clear();
        ctx.setReconciled(false);
      });
    }
  }
  if (!ctx.getReconciled()) {
    // H-31: Only mark reconciled = true after reconcileIndex actually completes cleanly;
    // use a re-entrancy guard while running so recursive loadIndex() calls don't loop.
    if (!ctx.getReconciling()) {
      ctx.setReconciling(true);
      try {
        const ok = await reconcileAccountsIndex(ctx);
        if (ok) ctx.setReconciled(true);
      } catch {
        // Keep reconciled = false so next init() retries once I/O recovers.
      } finally {
        ctx.setReconciling(false);
      }
    }
  }
}

/**
 * accounts/ 是事实来源，accounts.json 只是可重建的索引：进程可能在"账号文件已写、
 * 索引未写"之间崩溃，而 loadIndex() 对语法合法的旧索引不会自动 rebuild，
 * 该账号就会永久不出现在列表里。启动时对齐一次目录与索引即可自愈。
 */
export async function reconcileAccountsIndex(ctx: AccountsStorageContext): Promise<boolean> {
  const index = await ctx.loadIndex();
  let rawNames: string[];
  try {
    rawNames = await readdir(ctx.accountsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      rawNames = [];
    } else {
      // H-31: Directory unreadable (EACCES/EIO) — never rewrite a healthy index to empty.
      return false;
    }
  }
  const names = rawNames.filter(name => name.endsWith('.json'));
  const files = new Set(names.map(name => name.slice(0, -5)));
  const ids = new Set(index.accounts.map(account => account.id));
  let tombstones: AccountTombstone[];
  try {
    tombstones = await loadTombstones(ctx.tombstonesPath);
  } catch {
    // H-28: Tombstones unreadable — skip reconciliation so deleted accounts cannot be resurrected.
    return false;
  }
  const tombIds = new Set(tombstones.map(item => item.id));
  const tombEmails = new Set(tombstones.map(item => item.email.toLowerCase()));
  let dirty = files.size !== ids.size;
  if (!dirty) for (const id of files) if (!ids.has(id)) { dirty = true; break; }
  if (!dirty) for (const id of ids) if (!files.has(id)) { dirty = true; break; }
  // 已删除账号的文件重新出现（外部同步/异常残留）时，必须重建索引以清除，不得复活。
  if (!dirty) for (const id of files) if (tombIds.has(id)) { dirty = true; break; }
  if (!dirty) for (const summary of index.accounts) {
    if (tombIds.has(summary.id) || tombEmails.has(String(summary.email || '').toLowerCase())) { dirty = true; break; }
  }
  if (!dirty) {
    for (const summary of index.accounts) {
      let entry: { account: Account; digest: string; revision: string } | null;
      try {
        entry = await peekAccountEntry(ctx, summary.id);
      } catch {
        // Transient single-file read error — do not treat as missing/dirty.
        return false;
      }
      if (!entry) {
        dirty = true;
        break;
      }
      const acc = entry.account;
      if (summary.revision && entry.revision !== summary.revision) {
        dirty = true;
        break;
      }
      if (!summary.revision && (acc.email !== summary.email || acc.name !== summary.name || Boolean(acc.disabled) !== Boolean(summary.disabled))) {
        dirty = true;
        break;
      }
    }
  }
  if (dirty) await ctx.rebuildIndex();
  return true;
}

export async function loadAccountsIndex(ctx: AccountsStorageContext): Promise<AccountIndex> {
  await ctx.init();
  let hasCommitJournal = false;
  try {
    await lstat(`${ctx.indexPath}.commit.json`);
    hasCommitJournal = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (hasCommitJournal) {
    await ctx.withWriteLock(() => recoverAccountCommit(ctx.indexPath));
  }
  try {
    const st = await lstat(ctx.indexPath);
    if (!st.isFile() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) {
      throw new Error('unsafe_index_file');
    }
    const cached = ctx.getIndexCache();
    if (
      cached &&
      cached.dev === st.dev &&
      cached.ino === st.ino &&
      cached.mtimeMs === st.mtimeMs &&
      cached.ctimeMs === st.ctimeMs &&
      cached.size === st.size
    ) {
      return structuredClone(cached.index);
    }
    const raw = await readSafeLocalFile(
      ctx.indexPath,
      10 * 1024 * 1024,
      { dev: st.dev, ino: st.ino },
      { allowFallbackWhenHelperMissing: true }
    );
    const sanitized = sanitizeJsonString(raw);
    if (sanitized.trim()) {
      const parsed = JSON.parse(sanitized) as Partial<AccountIndex> | null;
      if (parsed && Array.isArray(parsed.accounts)) {
        const cleanAccounts = parsed.accounts.map((acc: AccountSummary) => ({
          ...acc,
          quota_refresh_error: acc.quota_refresh_error && /双周期|dual window/i.test(acc.quota_refresh_error) ? null : acc.quota_refresh_error,
          quota: acc.quota ? {
            ...acc.quota,
            subscription_tier: acc.quota.subscription_tier,
          } : acc.quota,
        }));
        const result: AccountIndex = {
          version: '2.0',
          accounts: cleanAccounts,
          current_account_id: parsed.current_account_id ?? null,
          current_target_ide: parsed.current_target_ide ?? null,
          current_ide_account_id: parsed.current_ide_account_id ?? null,
          current_vscode_account_id: parsed.current_vscode_account_id ?? null,
        };
        ctx.setIndexCache({
          dev: st.dev,
          ino: st.ino,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
          size: st.size,
          index: structuredClone(result),
        });
        return result;
      }
    }
  } catch {
    // Index missing or corrupted, attempt recovery
  }

  return await ctx.rebuildIndex();
}

export async function saveAccountsIndex(ctx: AccountsStorageContext, index: AccountIndex): Promise<void> {
  await ctx.init();
  return ctx.withWriteLock(async () => {
    await atomicJson(ctx.indexPath, index, undefined, { compact: true });
    ctx.setIndexCache(null);
  });
}

export async function rebuildAccountsIndex(ctx: AccountsStorageContext): Promise<AccountIndex> {
  await ctx.init();
  return ctx.withWriteLock(async () => {
    let previous: Partial<AccountIndex> = {};
    try {
      previous = JSON.parse(await readFile(ctx.indexPath, 'utf8')) as Partial<AccountIndex>;
    } catch (error) {
      warnThrottled('accounts-storage', 'read previous accounts index during rebuild failed', error, { ignoreMissing: true });
    }
    const previousById = new Map<string, AccountSummary>(
      (Array.isArray(previous.accounts) ? previous.accounts : [])
        .filter((a): a is AccountSummary => Boolean(a && typeof a.id === 'string'))
        .map(a => [a.id, a])
    );
    let files: string[];
    try {
      files = await readdir(ctx.accountsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        files = [];
      } else {
        // H-31: Refuse to overwrite accounts.json when accounts/ cannot be enumerated.
        throw error;
      }
    }
    const summaries: AccountSummary[] = [];
    const tombstones = await loadTombstones(ctx.tombstonesPath);
    const tombIds = new Set(tombstones.map(item => item.id));
    const tombEmails = new Set(tombstones.map(item => item.email.toLowerCase()));

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const idFromFile = file.slice(0, -5);
      try {
        const raw = await readSafeLocalFile(
          join(ctx.accountsDir, file),
          2 * 1024 * 1024,
          undefined,
          { allowFallbackWhenHelperMissing: true }
        );
        const acc = JSON.parse(sanitizeJsonString(raw)) as Account;
        if (acc && acc.id && (tombIds.has(acc.id) || tombEmails.has(String(acc.email || '').toLowerCase()))) {
          // 已删除账号的残留文件：清理而不是复活。
          await unlink(join(ctx.accountsDir, file)).catch(() => {});
          continue;
        }
        if (acc && acc.id && acc.email) {
          summaries.push({
            id: acc.id,
            email: acc.email,
            name: acc.name,
            disabled: acc.disabled ?? false,
            disabled_reason: acc.disabled_reason,
            disabled_at: acc.disabled_at,
            protected_models: acc.protected_models ?? [],
            created_at: acc.created_at ?? Date.now() / 1000,
            last_used: acc.last_used ?? Date.now() / 1000,
            custom_label: acc.custom_label,
            quota: acc.quota,
            quota_refresh_error: acc.quota_refresh_error,
            quota_refresh_error_code: acc.quota_refresh_error_code ?? null,
            revision: computeAccountRevision(acc),
            quota_last_updated: acc.quota?.last_updated ?? 0,
          });
        }
      } catch (err) {
        // H-31: If a single file suffered a transient read failure (not corrupt JSON), retain its prior summary.
        const isParseError = err instanceof SyntaxError;
        if (!isParseError && previousById.has(idFromFile) && !tombIds.has(idFromFile)) {
          const prevSummary = previousById.get(idFromFile)!;
          if (!tombEmails.has(String(prevSummary.email || '').toLowerCase())) {
            summaries.push(prevSummary);
          }
        }
      }
    }

    // Sort by existing order first, then last_used desc; deduplicate by normalized email (keeping existing index ID first).
    const order = new Map((Array.isArray(previous.accounts) ? previous.accounts : []).map((a, i) => [a.id, i]));
    summaries.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || (b.last_used ?? 0) - (a.last_used ?? 0));
    const seenEmails = new Set<string>();
    const dedupedSummaries: AccountSummary[] = [];
    for (const s of summaries) {
      const emailKey = String(s.email || '').trim().toLowerCase();
      if (emailKey && seenEmails.has(emailKey)) continue;
      if (emailKey) seenEmails.add(emailKey);
      dedupedSummaries.push(s);
    }
    const index: AccountIndex = {
      ...previous,
      version: '2.0',
      accounts: dedupedSummaries,
      current_account_id: dedupedSummaries.some(a => a.id === previous.current_account_id) ? previous.current_account_id! : dedupedSummaries[0]?.id ?? null,
    };
    await atomicJson(ctx.indexPath, index, undefined, { compact: true });
    ctx.setIndexCache(null);
    return index;
  });
}

export async function peekAccountEntry(
  ctx: AccountsStorageContext,
  id: string,
  options?: { bypassCache?: boolean },
): Promise<{ account: Account; digest: string; revision: string } | null> {
  await ctx.init();
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(bt('accounts.err.invalid_id'));
  const filePath = join(ctx.accountsDir, `${id}.json`);
  try {
    const st = await lstat(filePath);
    if (!st.isFile() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) {
      throw new Error(bt('accounts.err.corrupt_file'));
    }
    const cached = options?.bypassCache ? undefined : ctx.accountCache.get(id);
    if (
      cached &&
      cached.dev === st.dev &&
      cached.ino === st.ino &&
      cached.mtimeMs === st.mtimeMs &&
      cached.ctimeMs === st.ctimeMs &&
      cached.size === st.size
    ) {
      return cached;
    }
    const raw = await readSafeLocalFile(
      filePath,
      2 * 1024 * 1024,
      { dev: st.dev, ino: st.ino },
      { allowFallbackWhenHelperMissing: true }
    );
    const acc = JSON.parse(sanitizeJsonString(raw)) as Account;
    if (!acc) return null;
    if (acc.quota_refresh_error && /双周期|dual window/i.test(acc.quota_refresh_error)) {
      acc.quota_refresh_error = null;
    }
    const digest = createHash('sha256').update(raw).digest('hex');
    const revision = computeAccountRevision(acc);
    const entry: AccountCacheEntry = {
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      account: acc,
      digest,
      revision,
    };
    ctx.accountCache.set(id, entry);
    return entry;
  } catch (error) {
    ctx.accountCache.delete(id);
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(bt('accounts.err.corrupt_file'));
  }
}

export async function getAccountById(
  ctx: AccountsStorageContext,
  id: string,
  options?: { bypassCache?: boolean },
): Promise<Account | null> {
  const entry = await peekAccountEntry(ctx, id, options);
  if (!entry) return null;
  const clone = structuredClone(entry.account);
  ctx.accountFileDigests.set(clone, entry.digest);
  return clone;
}

export async function saveAccountToDisk(
  ctx: AccountsStorageContext,
  account: Account,
  options?: {
    expectedRefreshToken?: string;
    expectedFileDigest?: string;
    isRefreshUpdate?: boolean;
    outResult?: { savedAccount?: Account; quotaPreservedFromDisk?: boolean };
  }
): Promise<void> {
  if (typeof account?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(account.id)) {
    throw new CodedAccountError('invalid_id', bt('accounts.err.invalid_id'));
  }
  await ctx.init();

  return ctx.withWriteLock(async () => {
    const meta = ctx.refreshSaveMeta.get(account);
    const expectedRefresh = options?.expectedRefreshToken ?? meta?.expectedRefreshToken;
    const isRefreshUpdate = options?.isRefreshUpdate ?? meta?.isRefreshUpdate ?? false;

    const accountPath = join(ctx.accountsDir, `${account.id}.json`);
    // H-29: Always read directly from disk inside write lock for authoritative conflict & digest checks.
    const diskAccount = await ctx.getAccount(account.id, { bypassCache: true });
    const expectedFileDigest = options?.expectedFileDigest ?? ctx.accountFileDigests.get(account);
    const diskDigest = diskAccount ? ctx.accountFileDigests.get(diskAccount) : undefined;
    if (!isRefreshUpdate && expectedFileDigest && (!diskAccount || expectedFileDigest !== diskDigest)) {
      throw new CodedAccountError('conflict_modified', bt('accounts.err.conflict_modified'));
    }

    if (expectedRefresh !== undefined && diskAccount) {
      if (diskAccount.token.refresh_token !== expectedRefresh) {
        throw new CodedAccountError('credentials_updated', bt('accounts.err.credentials_updated'));
      }
    }

    if (isRefreshUpdate && !diskAccount) {
      throw new CodedAccountError('deleted_stop_refresh', bt('accounts.err.deleted_stop_refresh', { id: account.id }));
    }

    let toSave: Account = account;
    let quotaPreservedFromDisk = false;
    if (isRefreshUpdate && diskAccount) {
      // H-37: Never let an older local refresh overwrite a newer already-persisted quota snapshot (e.g. from SSH).
      const diskStamp = Number(diskAccount.quota?.last_updated ?? 0);
      const incomingStamp = Number(account.quota?.last_updated ?? 0);
      const diskHasModels = Boolean(diskAccount.quota && Array.isArray(diskAccount.quota.models) && diskAccount.quota.models.length > 0);
      const incomingHasModels = Boolean(account.quota && Array.isArray(account.quota.models) && account.quota.models.length > 0);
      const preserveNewerDiskQuota = Boolean(
        diskHasModels &&
        incomingHasModels &&
        diskStamp > 0 &&
        incomingStamp > 0 &&
        incomingStamp < diskStamp
      );
      quotaPreservedFromDisk = preserveNewerDiskQuota;
      toSave = {
        ...diskAccount,
        name: diskAccount.name || account.name,
        token: {
          ...diskAccount.token,
          ...account.token,
          ...(account.token.unified === true ? { unified: true } : { unified: undefined }),
        },
        custom_label: diskAccount.custom_label,
        disabled: diskAccount.disabled,
        disabled_reason: diskAccount.disabled_reason,
        disabled_at: diskAccount.disabled_at,
        protected_models: diskAccount.protected_models,
        created_at: diskAccount.created_at,
        quota: preserveNewerDiskQuota ? diskAccount.quota : account.quota,
        quota_refresh_error: preserveNewerDiskQuota ? diskAccount.quota_refresh_error : account.quota_refresh_error,
        quota_refresh_error_code: preserveNewerDiskQuota
          ? (diskAccount.quota_refresh_error_code ?? null)
          : (account.quota_refresh_error_code ?? null),
      };
    }

    if (diskAccount?.insiders_quota && !toSave.insiders_quota) {
      toSave = {
        ...toSave,
        insiders_quota: diskAccount.insiders_quota,
        insiders_quota_refresh_error: diskAccount.insiders_quota_refresh_error,
      };
    }

    // H-28: Check tombstones before committing; if clearing is needed, include tombstonesPath in the same atomic commitFileSet.
    let nextTombstonesPayload: string | null = null;
    if (!isRefreshUpdate) {
      const tombList = await loadTombstones(ctx.tombstonesPath);
      if (tombList.length > 0) {
        const emailKey = (toSave.email || '').toLowerCase();
        const filtered = tombList.filter(item => item.id !== toSave.id && (!emailKey || item.email.toLowerCase() !== emailKey));
        if (filtered.length !== tombList.length) {
          nextTombstonesPayload = JSON.stringify(filtered, null, 2) + '\n';
        }
      }
    }

    // Update index summary
    const index = await ctx.loadIndex();
    const summary: AccountSummary = {
      id: toSave.id,
      email: toSave.email,
      name: toSave.name,
      disabled: toSave.disabled,
      disabled_reason: toSave.disabled_reason,
      disabled_at: toSave.disabled_at,
      protected_models: toSave.protected_models ?? [],
      created_at: toSave.created_at,
      last_used: toSave.last_used,
      custom_label: toSave.custom_label,
      quota: toSave.quota,
      quota_refresh_error: toSave.quota_refresh_error,
      quota_refresh_error_code: toSave.quota_refresh_error_code ?? null,
      revision: computeAccountRevision(toSave),
      quota_last_updated: toSave.quota?.last_updated ?? 0,
    };

    const existingIdx = index.accounts.findIndex(a => a.id === toSave.id);
    if (existingIdx >= 0) {
      index.accounts[existingIdx] = summary;
    } else {
      index.accounts.unshift(summary);
    }

    if (!index.current_account_id) {
      index.current_account_id = toSave.id;
    }
    const serializedAccount = JSON.stringify(toSave, null, 2) + '\n';
    if (nextTombstonesPayload !== null) {
      await commitFileSet(
        join(ctx.stateDir, 'account-import-commit.json'),
        [
          { path: accountPath, after: serializedAccount },
          { path: ctx.tombstonesPath, after: nextTombstonesPayload },
          { path: ctx.indexPath, after: JSON.stringify(index, null, 2) + '\n' },
        ],
        { rollbackOnFailure: true },
      );
    } else {
      // 成对原子写入账号文件与索引文件，杜绝两次独立落盘中间崩溃引起的索引不一致
      await commitAccountAndIndex(accountPath, toSave, ctx.indexPath, index);
    }
    ctx.setIndexCache(null);
    ctx.accountCache.delete(toSave.id);
    // H-40: Compute digest directly from the committed payload instead of re-reading from disk.
    const nextDigest = createHash('sha256').update(serializedAccount, 'utf8').digest('hex');
    ctx.accountFileDigests.set(account, nextDigest);
    ctx.accountFileDigests.set(toSave, nextDigest);
    if (options?.outResult) {
      options.outResult.savedAccount = structuredClone(toSave);
      options.outResult.quotaPreservedFromDisk = quotaPreservedFromDisk;
    }
  });
}
