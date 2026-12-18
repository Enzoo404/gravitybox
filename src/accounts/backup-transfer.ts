/**
 * 账号批量 JSON 导入与全量备份导出安全事务模块。
 */

import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { bt } from '../i18n.js';
import { atomicJson, commitFileSet } from '../files.js';
import { isOwnedByCurrentUser, isWindows } from '../platform/index.js';
import { getGoogleClientId, getGoogleClientSecret } from '../account-cloud.js';
import {
  computeAccountRevision,
  generateDeviceProfile,
  parseExplicitExpiryTimestamp,
  sanitizeJsonString,
} from './quota-errors.js';
import type { Account, AccountIndex, AccountSummary } from './types.js';
import {
  SafeLocalFileReadError,
  readSafeLocalFile,
  verifyWindowsEntryOwned,
} from './backup-safe-io.js';

export interface AccountBackupHost {
  readonly stateDir: string;
  readonly accountsDir: string;
  readonly indexPath: string;
  readonly tombstonesPath: string;
  init(): Promise<void>;
  withWriteLock<T>(fn: () => Promise<T>): Promise<T>;
  loadIndex(): Promise<AccountIndex>;
  getAccount(id: string): Promise<Account | null>;
  loadTombstones(): Promise<Array<{ id: string; email: string; at: number }>>;
  deleteAccountCacheEntry(id: string): void;
  clearIndexCache(): void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function extractCandidatesFromParsedJson(parsed: unknown): { items: unknown[]; isIndexOnly: boolean } {
  if (Array.isArray(parsed)) {
    return { items: parsed, isIndexOnly: false };
  }
  const obj = asRecord(parsed);
  if (obj) {
    if (Array.isArray(obj.accounts)) {
      const items: unknown[] = obj.accounts;
      const hasAnyCredentials = items.some((item) => {
        const rec = asRecord(item);
        if (!rec) return false;
        const token = asRecord(rec.token);
        return Boolean(rec.refresh_token || rec.refreshToken || token?.refresh_token || token?.refreshToken);
      });
      if (items.length > 0 && !hasAnyCredentials && ('current_account_id' in obj || obj.version === '2.0')) {
        return { items: [], isIndexOnly: true };
      }
      return { items, isIndexOnly: false };
    }
    return { items: [obj], isIndexOnly: false };
  }
  return { items: [], isIndexOnly: false };
}

const MAX_EXTERNAL_IMPORT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_EXTERNAL_IMPORT_ACCOUNTS = 200;
const MAX_GRAVITYBOX_BACKUP_BYTES = 16 * 1024 * 1024;
const MAX_GRAVITYBOX_BACKUP_ACCOUNTS = 1000;

function isGravityBoxBackupObject(parsed: unknown): boolean {
  const rec = asRecord(parsed);
  return Boolean(
    rec &&
    rec.schema === 'gravitybox.accounts.backup' &&
    Array.isArray(rec.accounts)
  );
}

/**
 * 批量从 JSON 文件或目录导入账号（单锁批量事务，仅按标准化 email 去重，隔离外部 id 碰撞）
 */
export async function importAccountsFromJsonWithHost(
  host: AccountBackupHost,
  rawPaths: unknown
): Promise<{
  imported: number;
  updated: number;
  skipped: Array<{ source: string; reason: string }>;
  expiredWithoutRefreshConfig: number;
}> {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new Error(bt('accounts.import.err.no_paths'));
  }
  const inputPaths = Array.from(new Set(
    rawPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map(p => resolve(p.trim()))
  ));
  if (inputPaths.length === 0) {
    throw new Error(bt('accounts.import.err.no_paths'));
  }

  const MAX_FILE_BYTES = MAX_GRAVITYBOX_BACKUP_BYTES;
  const MAX_DIRECTORY_JSON_FILES = 256;
  const skipped: Array<{ source: string; reason: string }> = [];
  const candidateFiles: Array<{ path: string; dev: number; ino: number }> = [];
  const seenFiles = new Set<string>();

  for (const inputPath of inputPaths) {
    const st = await lstat(inputPath).catch(() => null);
    if (!st) {
      skipped.push({ source: inputPath, reason: bt('accounts.import.err.not_found') });
      continue;
    }
    if (st.isSymbolicLink() || !isOwnedByCurrentUser(st) || !(await verifyWindowsEntryOwned(inputPath))) {
      skipped.push({ source: inputPath, reason: bt('accounts.import.err.unsafe_file') });
      continue;
    }
    if (st.isDirectory()) {
      const entries = await readdir(inputPath, { withFileTypes: true }).catch(() => null);
      if (!entries) {
        skipped.push({ source: inputPath, reason: bt('accounts.import.err.unreadable') });
        continue;
      }
      const jsonEntries = entries
        .filter(e => e.name.toLowerCase().endsWith('.json') && e.name !== 'accounts.json' && e.name !== 'accounts-deleted.json' && e.name !== 'auto_switch.json')
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of jsonEntries.slice(0, MAX_DIRECTORY_JSON_FILES)) {
        const childPath = join(inputPath, entry.name);
        if (seenFiles.has(childPath)) continue;
        const childSt = await lstat(childPath).catch(() => null);
        if (!childSt || !childSt.isFile() || childSt.isSymbolicLink() || !isOwnedByCurrentUser(childSt) || !(await verifyWindowsEntryOwned(childPath))) {
          skipped.push({ source: childPath, reason: bt('accounts.import.err.unsafe_file') });
          continue;
        }
        if (childSt.size > MAX_FILE_BYTES) {
          skipped.push({ source: childPath, reason: bt('accounts.import.err.file_too_large') });
          continue;
        }
        seenFiles.add(childPath);
        candidateFiles.push({ path: childPath, dev: childSt.dev, ino: childSt.ino });
      }
    } else if (st.isFile()) {
      if (st.size > MAX_FILE_BYTES) {
        skipped.push({ source: inputPath, reason: bt('accounts.import.err.file_too_large') });
        continue;
      }
      if (!seenFiles.has(inputPath)) {
        seenFiles.add(inputPath);
        candidateFiles.push({ path: inputPath, dev: st.dev, ino: st.ino });
      }
    } else {
      skipped.push({ source: inputPath, reason: bt('accounts.import.err.unsafe_file') });
    }
  }

  const rawRecords: Array<{ source: string; data: unknown }> = [];
  for (const candidate of candidateFiles) {
    if (rawRecords.length >= MAX_GRAVITYBOX_BACKUP_ACCOUNTS) {
      skipped.push({ source: candidate.path, reason: bt('accounts.import.err.limit_exceeded', { max: MAX_GRAVITYBOX_BACKUP_ACCOUNTS }) });
      break;
    }
    const filePath = candidate.path;
    let rawBuf: Buffer;
    try {
      rawBuf = await readSafeLocalFile(filePath, MAX_FILE_BYTES, { dev: candidate.dev, ino: candidate.ino });
    } catch (err) {
      if (err instanceof SafeLocalFileReadError) {
        const reasonKey =
          err.reasonCode === 'file_too_large'
            ? 'accounts.import.err.file_too_large'
            : err.reasonCode === 'unsafe_file'
              ? 'accounts.import.err.unsafe_file'
              : 'accounts.import.err.unreadable';
        skipped.push({ source: filePath, reason: bt(reasonKey) });
      } else {
        skipped.push({ source: filePath, reason: bt('accounts.import.err.unreadable') });
      }
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(sanitizeJsonString(rawBuf));
    } catch {
      skipped.push({ source: filePath, reason: bt('accounts.import.err.invalid_json') });
      continue;
    }
    const isNativeBackup = isGravityBoxBackupObject(parsed);
    // H-35: External files remain bounded to 2 MiB / 200 records; GravityBox's own backup schema allows symmetrical 16 MiB / 1000 records.
    if (!isNativeBackup && rawBuf.byteLength > MAX_EXTERNAL_IMPORT_FILE_BYTES) {
      skipped.push({ source: filePath, reason: bt('accounts.import.err.file_too_large') });
      continue;
    }
    const extracted = extractCandidatesFromParsedJson(parsed);
    if (extracted.isIndexOnly) {
      skipped.push({ source: filePath, reason: bt('accounts.import.err.index_file') });
      continue;
    }
    if (extracted.items.length === 0) {
      skipped.push({ source: filePath, reason: bt('accounts.import.err.empty_records') });
      continue;
    }
    const recordLimit = isNativeBackup ? MAX_GRAVITYBOX_BACKUP_ACCOUNTS : MAX_EXTERNAL_IMPORT_ACCOUNTS;
    for (let i = 0; i < extracted.items.length; i++) {
      if (rawRecords.length >= recordLimit) {
        skipped.push({ source: `${filePath}#${i + 1}`, reason: bt('accounts.import.err.limit_exceeded', { max: recordLimit }) });
        break;
      }
      rawRecords.push({
        source: extracted.items.length > 1 ? `${filePath}#${i + 1}` : filePath,
        data: extracted.items[i],
      });
    }
  }

  await host.init();
  return host.withWriteLock(async () => {
    const index = await host.loadIndex();
    const now = Math.floor(Date.now() / 1000);
    const oauthConfigured = Boolean(getGoogleClientId() && getGoogleClientSecret());
    let imported = 0;
    let updated = 0;
    let expiredWithoutRefreshConfig = 0;
    const clearedEmails = new Set<string>();
    const clearedIds = new Set<string>();
    const touchedEmailStatus = new Map<string, boolean>();
    const pendingAccountsById = new Map<string, Account>();

    for (const { source, data: rawData } of rawRecords) {
      const data = asRecord(rawData);
      if (!data) {
        skipped.push({ source, reason: bt('accounts.import.err.invalid_record') });
        continue;
      }
      const tokenObj = asRecord(data.token);
      const email = String(data.email ?? tokenObj?.email ?? data.id_token_email ?? '').trim().toLowerCase();
      if (
        !email ||
        email.length > 320 ||
        /[\r\n\x00-\x1f\x7f]/.test(email) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        email.endsWith('@antigravity.user')
      ) {
        skipped.push({ source, reason: bt('accounts.import.err.invalid_email') });
        continue;
      }
      const rawRefresh = data.refreshToken ?? data.refresh_token ?? tokenObj?.refresh_token ?? tokenObj?.refreshToken;
      const refreshToken = typeof rawRefresh === 'string' ? rawRefresh.trim() : '';
      if (!refreshToken || refreshToken.length > 8192 || /[\r\n\x00]/.test(refreshToken)) {
        skipped.push({ source, reason: bt('accounts.import.err.missing_refresh_token') });
        continue;
      }
      const parseOptionalCleanString = (val: unknown, maxLen: number): string | null | undefined => {
        if (val === undefined) return undefined;
        if (val === null) return null;
        if (typeof val !== 'string' || /[\x00]/.test(val)) return undefined;
        const trimmed = val.trim();
        if (!trimmed) return null;
        return trimmed.slice(0, maxLen);
      };
      const rawAccess = data.accessToken ?? data.access_token ?? tokenObj?.access_token ?? tokenObj?.accessToken;
      const cleanAccess = typeof rawAccess === 'string' && !/[\r\n\x00]/.test(rawAccess) ? rawAccess.trim().slice(0, 8192) : '';
      const accessToken = cleanAccess || 'pending_refresh';
      const rawExpiresIn = data.expiresIn ?? data.expires_in ?? tokenObj?.expires_in ?? tokenObj?.expiresIn;
      const expiresIn = typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn >= 0 ? Math.floor(rawExpiresIn) : undefined;
      const explicitExpiryTs = parseExplicitExpiryTimestamp(
        data.expiryTimestamp ?? data.expiry_timestamp ?? tokenObj?.expiry_timestamp ?? tokenObj?.expiryTimestamp,
        data.expiry ?? tokenObj?.expiry
      );
      const customLabel = parseOptionalCleanString(
        data.custom_label !== undefined ? data.custom_label : data.customLabel,
        80
      );
      const name = parseOptionalCleanString(data.name, 80);
      const projectId = parseOptionalCleanString(
        data.projectId !== undefined ? data.projectId : (data.project_id !== undefined ? data.project_id : (tokenObj?.project_id !== undefined ? tokenObj.project_id : tokenObj?.projectId)),
        256
      );
      const oauthClientKey = parseOptionalCleanString(
        data.oauthClientKey !== undefined ? data.oauthClientKey : (data.oauth_client_key !== undefined ? data.oauth_client_key : (tokenObj?.oauth_client_key !== undefined ? tokenObj.oauth_client_key : tokenObj?.oauthClientKey)),
        128
      );
      const isGcpTos = data.isGcpTos !== undefined ? data.isGcpTos : (data.is_gcp_tos !== undefined ? data.is_gcp_tos : (tokenObj?.is_gcp_tos !== undefined ? tokenObj.is_gcp_tos : tokenObj?.isGcpTos));
      const idToken = parseOptionalCleanString(
        data.idToken !== undefined ? data.idToken : (data.id_token !== undefined ? data.id_token : (tokenObj?.id_token !== undefined ? tokenObj.id_token : tokenObj?.idToken)),
        16384
      );
      const rawUnified = data.unified !== undefined ? data.unified : tokenObj?.unified;
      const explicitUnified = typeof rawUnified === 'boolean' ? rawUnified : undefined;
      const tokenType = data.token_type ?? data.tokenType ?? tokenObj?.token_type ?? tokenObj?.tokenType;

      const emailKey = email.toLowerCase();
      // 严格仅按标准化小写 email 匹配现有账号，绝不按外部 JSON 里的 id 匹配覆盖其他邮箱
      const existingIdx = index.accounts.findIndex(a => a.email.toLowerCase() === emailKey);
      const existingSummary = existingIdx >= 0 ? index.accounts[existingIdx] : undefined;
      let existing: Account | null = null;
      if (existingSummary) {
        // H-33: When email matches an existing index entry, a read error or missing file must fail this record
        // rather than creating a second UUID and orphaning the original account file.
        try {
          existing = pendingAccountsById.get(existingSummary.id) ?? await host.getAccount(existingSummary.id);
        } catch {
          skipped.push({ source, reason: bt('accounts.import.err.unreadable') });
          continue;
        }
        if (!existing) {
          skipped.push({ source, reason: bt('accounts.import.err.unreadable') });
          continue;
        }
      }

      let toSave: Account;
      if (existing && existingSummary) {
        const refreshTokenChanged = refreshToken !== existing.token.refresh_token;
        const candidateAccess = rawAccess !== undefined
          ? accessToken
          : (refreshTokenChanged ? 'pending_refresh' : existing.token.access_token);
        const forceResetExpiry =
          candidateAccess === 'pending_refresh' &&
          explicitExpiryTs === undefined &&
          expiresIn === undefined;
        const candidateExpiryTs = forceResetExpiry
          ? 0
          : explicitExpiryTs !== undefined
            ? explicitExpiryTs
            : (expiresIn !== undefined ? now + expiresIn : existing.token.expiry_timestamp);
        const existingAccessValid = Boolean(
          existing.token.access_token && existing.token.access_token !== 'pending_refresh'
        );
        const incomingAccessValid = Boolean(candidateAccess && candidateAccess !== 'pending_refresh');
        const preserveExistingAccess =
          !refreshTokenChanged &&
          existingAccessValid &&
          Number.isFinite(existing.token.expiry_timestamp) &&
          (!incomingAccessValid || existing.token.expiry_timestamp > candidateExpiryTs);
        const nextAccessToken = preserveExistingAccess ? existing.token.access_token : candidateAccess;
        const resolvedExpiryTs = preserveExistingAccess ? existing.token.expiry_timestamp : candidateExpiryTs;
        const resolvedExpiresIn = preserveExistingAccess
          ? existing.token.expires_in
          : (forceResetExpiry
            ? 0
            : explicitExpiryTs !== undefined
              ? Math.max(0, explicitExpiryTs - now)
              : (expiresIn ?? existing.token.expires_in));
        toSave = {
          ...existing,
          email: existing.email || email,
          name: name !== undefined ? name : existing.name,
          custom_label: customLabel !== undefined ? customLabel : existing.custom_label,
          disabled: false,
          disabled_reason: null,
          disabled_at: null,
          quota_refresh_error: null,
          quota_refresh_error_code: null,
          validation_blocked: false,
          validation_blocked_until: null,
          validation_blocked_reason: null,
          validation_url: null,
          ...(Array.isArray(data.protected_models) ? {
            protected_models: data.protected_models.filter((m: unknown): m is string => typeof m === 'string'),
          } : {}),
          token: {
            ...existing.token,
            refresh_token: refreshToken,
            access_token: nextAccessToken,
            expires_in: resolvedExpiresIn,
            expiry_timestamp: resolvedExpiryTs,
            token_type: typeof tokenType === 'string' && tokenType ? tokenType : (existing.token.token_type || 'Bearer'),
            email: email,
            project_id: projectId !== undefined ? projectId : existing.token.project_id,
            oauth_client_key: oauthClientKey !== undefined ? oauthClientKey : existing.token.oauth_client_key,
            is_gcp_tos: isGcpTos !== undefined ? Boolean(isGcpTos) : existing.token.is_gcp_tos,
            id_token: idToken !== undefined ? idToken : existing.token.id_token,
            ...(explicitUnified !== undefined
              ? (explicitUnified ? { unified: true } : { unified: undefined })
              : (!refreshTokenChanged && existing.token.unified === true ? { unified: true } : { unified: undefined })),
          },
        };
        updated += 1;
      } else {
        // 新增账号始终由 GravityBox 自行生成本地 UUID，杜绝外部 id 碰撞
        const id = randomUUID();
        const resolvedExpiryTs = explicitExpiryTs !== undefined
          ? explicitExpiryTs
          : (expiresIn !== undefined ? now + expiresIn : (accessToken === 'pending_refresh' ? 0 : now + 3600));
        const exp = explicitExpiryTs !== undefined
          ? Math.max(0, explicitExpiryTs - now)
          : (expiresIn ?? (accessToken === 'pending_refresh' ? 0 : 3600));
        toSave = {
          id,
          email,
          name: name ?? null,
          token: {
            access_token: accessToken,
            refresh_token: refreshToken,
            expires_in: exp,
            expiry_timestamp: resolvedExpiryTs,
            token_type: typeof tokenType === 'string' && tokenType ? tokenType : 'Bearer',
            email,
            project_id: projectId ?? null,
            oauth_client_key: oauthClientKey ?? null,
            is_gcp_tos: Boolean(isGcpTos ?? false),
            id_token: idToken ?? null,
            ...(explicitUnified === true ? { unified: true } : {}),
          },
          device_profile: generateDeviceProfile(),
          quota: null,
          disabled: false,
          protected_models: Array.isArray(data.protected_models) ? data.protected_models.filter((m: unknown): m is string => typeof m === 'string') : [],
          validation_blocked: false,
          created_at: typeof data.created_at === 'number' && Number.isFinite(data.created_at) && data.created_at > 0 ? Math.floor(data.created_at) : now,
          last_used: typeof data.last_used === 'number' && Number.isFinite(data.last_used) && data.last_used > 0 ? Math.floor(data.last_used) : now,
          custom_label: customLabel ?? null,
        };
        imported += 1;
      }

      pendingAccountsById.set(toSave.id, toSave);
      clearedEmails.add(emailKey);
      clearedIds.add(toSave.id);

      const isExpiredOrMissingAccess =
        !toSave.token.access_token ||
        toSave.token.access_token === 'pending_refresh' ||
        !Number.isFinite(toSave.token.expiry_timestamp) ||
        toSave.token.expiry_timestamp <= now + 60;
      touchedEmailStatus.set(emailKey, !oauthConfigured && isExpiredOrMissingAccess);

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
      if (existingIdx >= 0) {
        index.accounts[existingIdx] = summary;
      } else {
        index.accounts.push(summary);
      }
      if (!index.current_account_id) {
        index.current_account_id = toSave.id;
      }
    }

    if (imported + updated > 0) {
      const fileValues: Array<{ path: string; after: string | null }> = [];
      for (const [accId, accPayload] of pendingAccountsById) {
        fileValues.push({
          path: join(host.accountsDir, `${accId}.json`),
          after: JSON.stringify(accPayload, null, 2) + '\n',
        });
      }
      if (clearedEmails.size > 0 || clearedIds.size > 0) {
        const latestTombstones = await host.loadTombstones();
        const nextTombstones = latestTombstones.filter(
          item => !clearedIds.has(item.id) && !clearedEmails.has(item.email.toLowerCase())
        );
        if (nextTombstones.length !== latestTombstones.length) {
          fileValues.push({
            path: host.tombstonesPath,
            after: JSON.stringify(nextTombstones, null, 2) + '\n',
          });
        }
      }
      fileValues.push({
        path: host.indexPath,
        after: JSON.stringify(index, null, 2) + '\n',
      });

      const importJournalPath = join(host.stateDir, 'account-import-commit.json');
      await commitFileSet(importJournalPath, fileValues, { rollbackOnFailure: true });
      for (const accId of pendingAccountsById.keys()) {
        host.deleteAccountCacheEntry(accId);
      }
      host.clearIndexCache();
    }

    for (const isExpiredNoOAuth of touchedEmailStatus.values()) {
      if (isExpiredNoOAuth) expiredWithoutRefreshConfig += 1;
    }

    return {
      imported,
      updated,
      skipped,
      expiredWithoutRefreshConfig,
    };
  });
}

/**
 * 导出账号备份 JSON（支持全量或按 accountIds 选择导出；强制 confirmed === true，由后端直接以 0600 权限原子落盘，IPC 零凭据返回）
 */
export async function exportAccountsBackupWithHost(
  host: AccountBackupHost,
  targetPath: string,
  confirmed: boolean,
  accountIds?: string[]
): Promise<{ path: string; count: number }> {
  if (confirmed !== true) {
    throw new Error(bt('accounts.export.err.confirm_required'));
  }
  if (accountIds !== undefined && !Array.isArray(accountIds)) {
    throw new Error(bt('accounts.export.err.no_accounts'));
  }
  const selectedIds = accountIds !== undefined
    ? new Set(accountIds.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))
    : null;
  if (selectedIds !== null && selectedIds.size === 0) {
    throw new Error(bt('accounts.export.err.no_accounts'));
  }
  const cleanPath = typeof targetPath === 'string' ? targetPath.trim() : '';
  if (!cleanPath) {
    throw new Error(bt('accounts.export.err.invalid_path'));
  }
  const resolvedPath = resolve(cleanPath);
  const resolvedStateDir = resolve(host.stateDir);
  const isCaseInsensitiveFs = process.platform === 'darwin' || process.platform === 'win32';
  const isInsideStateDir = (candidatePath: string, stateRoot: string): boolean => {
    const compareTarget = isCaseInsensitiveFs ? candidatePath.toLowerCase() : candidatePath;
    const compareStateDir = isCaseInsensitiveFs ? stateRoot.toLowerCase() : stateRoot;
    const relToState = relative(compareStateDir, compareTarget);
    return (
      relToState === '' ||
      (relToState !== '..' &&
        !relToState.startsWith('..' + sep) &&
        !relToState.startsWith('../') &&
        !isAbsolute(relToState))
    );
  };
  if (isWindows()) {
    const trimmedRaw = targetPath.trim();
    const rawWithoutDrive = /^[A-Za-z]:/.test(trimmedRaw) ? trimmedRaw.slice(2) : trimmedRaw;
    const resolvedWithoutDrive = /^[A-Za-z]:/.test(resolvedPath) ? resolvedPath.slice(2) : resolvedPath;
    if (trimmedRaw.includes('\0') || rawWithoutDrive.includes(':') || resolvedWithoutDrive.includes(':')) {
      throw new Error(bt('accounts.export.err.invalid_path'));
    }
  }
  if (isInsideStateDir(resolvedPath, resolvedStateDir)) {
    throw new Error(bt('accounts.export.err.invalid_path'));
  }
  await host.init();
  return host.withWriteLock(async () => {
    const parentDir = dirname(resolvedPath);
    const parentInfo = await lstat(parentDir).catch(() => null);
    if (
      !parentInfo ||
      !parentInfo.isDirectory() ||
      parentInfo.isSymbolicLink() ||
      !isOwnedByCurrentUser(parentInfo) ||
      !(await verifyWindowsEntryOwned(parentDir))
    ) {
      throw new Error(bt('accounts.export.err.invalid_parent'));
    }
    let realParentDir: string;
    try {
      realParentDir = await realpath(parentDir);
    } catch {
      throw new Error(bt('accounts.export.err.invalid_parent'));
    }
    const canonicalTarget = join(realParentDir, basename(resolvedPath));
    const realStateDir = await realpath(resolvedStateDir).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return resolvedStateDir;
      throw new Error(bt('accounts.export.err.invalid_path'));
    });
    if (isInsideStateDir(canonicalTarget, realStateDir)) {
      throw new Error(bt('accounts.export.err.invalid_path'));
    }
    const existingInfo = await lstat(canonicalTarget).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (
      existingInfo &&
      (!existingInfo.isFile() ||
        existingInfo.isSymbolicLink() ||
        !isOwnedByCurrentUser(existingInfo) ||
        !(await verifyWindowsEntryOwned(canonicalTarget)))
    ) {
      throw new Error(bt('files.refuse_non_user_file'));
    }

    const index = await host.loadIndex();
    const indexAccounts = Array.isArray(index?.accounts) ? index.accounts : [];
    const seenIndexIds = new Set<string>();
    const duplicateIndexIds = new Set<string>();
    for (const summary of indexAccounts) {
      const id = typeof summary?.id === 'string' ? summary.id.trim() : '';
      if (!id) continue;
      if (seenIndexIds.has(id)) {
        duplicateIndexIds.add(id);
      } else {
        seenIndexIds.add(id);
      }
    }

    const expectedIds: string[] = [];
    if (selectedIds !== null) {
      for (const id of selectedIds) {
        expectedIds.push(id);
      }
    } else {
      for (const summary of indexAccounts) {
        const id = typeof summary?.id === 'string' ? summary.id.trim() : '';
        if (!id) {
          throw new Error('ACCOUNTS_BACKUP_INCOMPLETE: invalid empty account id in index');
        }
        expectedIds.push(id);
      }
    }

    if (expectedIds.length === 0) {
      throw new Error(bt('accounts.export.err.no_accounts'));
    }

    const expectedSet = new Set(expectedIds);
    const conflictingDuplicates = [...duplicateIndexIds].filter(id => expectedSet.has(id));
    if (conflictingDuplicates.length > 0) {
      throw new Error(
        `ACCOUNTS_BACKUP_INCOMPLETE: duplicate account index entries detected (${conflictingDuplicates.length})`
      );
    }

    const exportedAccounts: Array<Record<string, unknown>> = [];
    const exportedIds = new Set<string>();
    const seenEmailsLower = new Set<string>();
    let unreadableCount = 0;
    let missingCount = 0;
    let missingCredentialsCount = 0;
    let invalidReimportCount = 0;
    let duplicateEmailCount = 0;

    for (const id of expectedSet) {
      if (!seenIndexIds.has(id)) {
        missingCount += 1;
        continue;
      }
      let acc: Account | null;
      try {
        acc = await host.getAccount(id);
      } catch {
        unreadableCount += 1;
        continue;
      }
      if (!acc) {
        missingCount += 1;
        continue;
      }
      const email = typeof acc.email === 'string' ? acc.email.trim() : '';
      const refreshToken = typeof acc.token?.refresh_token === 'string' ? acc.token.refresh_token.trim() : '';
      if (!refreshToken) {
        missingCredentialsCount += 1;
        continue;
      }
      if (!email) {
        invalidReimportCount += 1;
        continue;
      }
      const emailLower = email.toLowerCase();
      if (seenEmailsLower.has(emailLower)) {
        duplicateEmailCount += 1;
        continue;
      }
      seenEmailsLower.add(emailLower);
      exportedIds.add(id);
      exportedAccounts.push({
        email,
        name: acc.name ?? null,
        custom_label: acc.custom_label ?? null,
        protected_models: acc.protected_models ?? [],
        created_at: acc.created_at,
        last_used: acc.last_used,
        token: {
          access_token: acc.token.access_token,
          refresh_token: refreshToken,
          token_type: acc.token.token_type || 'Bearer',
          expires_in: acc.token.expires_in,
          expiry_timestamp: acc.token.expiry_timestamp,
          email: acc.token.email ?? email,
          project_id: acc.token.project_id ?? null,
          oauth_client_key: acc.token.oauth_client_key ?? null,
          is_gcp_tos: Boolean(acc.token.is_gcp_tos),
          id_token: acc.token.id_token ?? null,
          ...(acc.token.unified === true ? { unified: true } : {}),
        },
      });
    }

    const failedTotal =
      unreadableCount + missingCount + missingCredentialsCount + invalidReimportCount + duplicateEmailCount;
    if (exportedAccounts.length === 0 && failedTotal === missingCount) {
      throw new Error(bt('accounts.export.err.no_accounts'));
    }
    if (failedTotal > 0 || exportedIds.size !== expectedSet.size) {
      const reasons: string[] = [];
      if (unreadableCount > 0) reasons.push(`unreadable=${unreadableCount}`);
      if (missingCount > 0) reasons.push(`not found/missing=${missingCount}`);
      if (missingCredentialsCount > 0) reasons.push(`missing_credentials=${missingCredentialsCount}`);
      if (invalidReimportCount > 0) reasons.push(`invalid_record=${invalidReimportCount}`);
      if (duplicateEmailCount > 0) reasons.push(`duplicate_email=${duplicateEmailCount}`);
      throw new Error(
        `ACCOUNTS_BACKUP_INCOMPLETE: requested=${expectedSet.size}, failed=${failedTotal} (${reasons.join(', ')})`
      );
    }
    // H-35: Enforce symmetrical count & byte limits so every exported GravityBox backup can be re-imported completely.
    if (exportedAccounts.length > MAX_GRAVITYBOX_BACKUP_ACCOUNTS) {
      throw new Error(bt('accounts.import.err.limit_exceeded', { max: MAX_GRAVITYBOX_BACKUP_ACCOUNTS }));
    }
    const exportedIso = new Date().toISOString();
    const payload = {
      schema: 'gravitybox.accounts.backup',
      version: '1.0',
      exportedAt: exportedIso,
      exported_at: exportedIso,
      accounts: exportedAccounts,
    };
    const serializedBytes = Buffer.byteLength(JSON.stringify(payload, null, 2) + '\n', 'utf8');
    if (serializedBytes > MAX_GRAVITYBOX_BACKUP_BYTES) {
      throw new Error(bt('accounts.import.err.file_too_large'));
    }
    await atomicJson(canonicalTarget, payload);
    return { path: resolvedPath, count: exportedAccounts.length };
  });
}
