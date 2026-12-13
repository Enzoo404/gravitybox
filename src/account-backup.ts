import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { bt } from './i18n.js';
import { atomicJson, commitFileSet } from './files.js';
import { isOwnedByCurrentUser, isWindows, safeOpenFlagsNoFollow } from './platform/index.js';
import { getGoogleClientId, getGoogleClientSecret } from './account-cloud.js';
import {
  computeAccountRevision,
  generateDeviceProfile,
  parseExplicitExpiryTimestamp,
  sanitizeJsonString,
  type Account,
  type AccountIndex,
  type AccountSummary,
} from './account-quota.js';

/**
 * 账号批量 JSON 导入与全量备份导出安全事务模块。
 */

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

export function extractCandidatesFromParsedJson(parsed: unknown): { items: any[]; isIndexOnly: boolean } {
  if (Array.isArray(parsed)) {
    return { items: parsed, isIndexOnly: false };
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.accounts)) {
      const items = obj.accounts;
      const hasAnyCredentials = items.some((item: any) =>
        Boolean(item && typeof item === 'object' && (item.refresh_token || item.refreshToken || item.token?.refresh_token || item.token?.refreshToken))
      );
      if (items.length > 0 && !hasAnyCredentials && ('current_account_id' in obj || obj.version === '2.0')) {
        return { items: [], isIndexOnly: true };
      }
      return { items, isIndexOnly: false };
    }
    return { items: [obj], isIndexOnly: false };
  }
  return { items: [], isIndexOnly: false };
}

type SafeReadErrorCode = 'unsafe_file' | 'file_too_large' | 'unreadable';

class SafeLocalFileReadError extends Error {
  constructor(public readonly reasonCode: SafeReadErrorCode) {
    super(reasonCode);
  }
}

export type WindowsFileOwnerChecker = (filePath: string) => Promise<boolean>;
let windowsFileOwnerCheckerHook: WindowsFileOwnerChecker | null = null;

/** 仅用于测试或平台注入覆盖 Windows 文件属主校验器。 */
export function setWindowsFileOwnerCheckerForTest(checker: WindowsFileOwnerChecker | null): void {
  windowsFileOwnerCheckerHook = checker;
}

async function verifyWindowsEntryOwned(entryPath: string): Promise<boolean> {
  if (!isWindows() && !windowsFileOwnerCheckerHook) return true;
  if (windowsFileOwnerCheckerHook) {
    return windowsFileOwnerCheckerHook(entryPath).catch(() => false);
  }
  try {
    const { checkFileOwner } = await import('./platform/win32-helper.js');
    const res = await checkFileOwner(entryPath);
    return res.ownedByCurrentUser && !res.isReparsePoint;
  } catch {
    return false;
  }
}

/**
 * 统一的无跟随单句柄安全读取入口（消除 lstat -> readFile TOCTOU 与超限读取）：
 * 1. 先检查父目录及目标自身非符号链接且归属当前用户；
 * 2. POSIX 使用 O_RDONLY | O_NOFOLLOW 打开句柄，并在同一句柄上 fstat 校验类型、属主、inode 与大小；
 * 3. 从同一句柄按字节上限增量读取（最多 maxBytes + 1 字节），超限立即拒绝。
 */
export async function readSafeLocalFile(
  filePath: string,
  maxBytes: number,
  expectedIdentity?: { dev: number; ino: number },
  options?: { allowFallbackWhenHelperMissing?: boolean }
): Promise<Buffer> {
  // P1-02: Windows production path reads on a single Win32 handle inside win-helper
  // (verifies ancestor reparse points, leaf non-reparse/regular file, Owner SID, and bounded bytes atomically).
  if (isWindows() && !windowsFileOwnerCheckerHook) {
    let fallbackToNodeHandle = false;
    try {
      const { readSafeFile, Win32HelperError } = await import('./platform/win32-helper.js');
      try {
        return await readSafeFile(filePath, maxBytes);
      } catch (err) {
        if (err instanceof Win32HelperError) {
          if (err.code === 'FILE_TOO_LARGE') throw new SafeLocalFileReadError('file_too_large');
          if (err.code === 'UNSAFE_FILE') throw new SafeLocalFileReadError('unsafe_file');
          if (err.code === 'HELPER_NOT_FOUND' && options?.allowFallbackWhenHelperMissing) {
            fallbackToNodeHandle = true;
          } else {
            throw new SafeLocalFileReadError('unreadable');
          }
        } else {
          throw new SafeLocalFileReadError('unreadable');
        }
      }
    } catch (err) {
      if (err instanceof SafeLocalFileReadError) throw err;
      throw new SafeLocalFileReadError('unsafe_file');
    }
    if (!fallbackToNodeHandle) {
      throw new SafeLocalFileReadError('unsafe_file');
    }
  }
  const parentDir = dirname(filePath);
  const parentSt = await lstat(parentDir).catch(() => null);
  if (!parentSt || parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
    throw new SafeLocalFileReadError('unsafe_file');
  }
  const entrySt = await lstat(filePath).catch(() => null);
  if (!entrySt) {
    throw new SafeLocalFileReadError('unreadable');
  }
  if (entrySt.isSymbolicLink() || !entrySt.isFile() || !isOwnedByCurrentUser(entrySt)) {
    throw new SafeLocalFileReadError('unsafe_file');
  }
  if (!(await verifyWindowsEntryOwned(filePath))) {
    throw new SafeLocalFileReadError('unsafe_file');
  }

  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(filePath, safeOpenFlagsNoFollow());
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EPERM' || code === 'EACCES') {
      throw new SafeLocalFileReadError('unsafe_file');
    }
    throw new SafeLocalFileReadError('unreadable');
  }

  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile() || !isOwnedByCurrentUser(fdStat)) {
      throw new SafeLocalFileReadError('unsafe_file');
    }
    if (
      !isWindows() &&
      expectedIdentity &&
      expectedIdentity.ino > 0 &&
      (fdStat.dev !== expectedIdentity.dev || fdStat.ino !== expectedIdentity.ino)
    ) {
      throw new SafeLocalFileReadError('unsafe_file');
    }
    if (fdStat.size > maxBytes) {
      throw new SafeLocalFileReadError('file_too_large');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(65536, maxBytes + 1);
    const scratch = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const remainingAllowance = maxBytes + 1 - total;
      const toRead = Math.min(chunkSize, remainingAllowance);
      const { bytesRead } = await fh.read(scratch, 0, toRead, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new SafeLocalFileReadError('file_too_large');
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await fh.close().catch(() => {});
  }
}

const MAX_EXTERNAL_IMPORT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_EXTERNAL_IMPORT_ACCOUNTS = 200;
const MAX_GRAVITYBOX_BACKUP_BYTES = 16 * 1024 * 1024;
const MAX_GRAVITYBOX_BACKUP_ACCOUNTS = 1000;

function isGravityBoxBackupObject(parsed: unknown): boolean {
  return Boolean(
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    (parsed as Record<string, unknown>).schema === 'gravitybox.accounts.backup' &&
    Array.isArray((parsed as Record<string, unknown>).accounts)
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
      for (const entry of jsonEntries) {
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

  const rawRecords: Array<{ source: string; data: any }> = [];
  for (const candidate of candidateFiles) {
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
        continue;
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

    for (const { source, data } of rawRecords) {
      if (!data || typeof data !== 'object') {
        skipped.push({ source, reason: bt('accounts.import.err.invalid_record') });
        continue;
      }
      const email = String(data.email ?? data.token?.email ?? data.id_token_email ?? '').trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.endsWith('@antigravity.user')) {
        skipped.push({ source, reason: bt('accounts.import.err.invalid_email') });
        continue;
      }
      const rawRefresh = data.refreshToken ?? data.refresh_token ?? data.token?.refresh_token ?? data.token?.refreshToken;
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
      const rawAccess = data.accessToken ?? data.access_token ?? data.token?.access_token ?? data.token?.accessToken;
      const cleanAccess = typeof rawAccess === 'string' && !/[\r\n\x00]/.test(rawAccess) ? rawAccess.trim().slice(0, 8192) : '';
      const accessToken = cleanAccess || 'pending_refresh';
      const rawExpiresIn = data.expiresIn ?? data.expires_in ?? data.token?.expires_in ?? data.token?.expiresIn;
      const expiresIn = typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn >= 0 ? Math.floor(rawExpiresIn) : undefined;
      const explicitExpiryTs = parseExplicitExpiryTimestamp(
        data.expiryTimestamp ?? data.expiry_timestamp ?? data.token?.expiry_timestamp ?? data.token?.expiryTimestamp,
        data.expiry ?? data.token?.expiry
      );
      const customLabel = parseOptionalCleanString(
        data.custom_label !== undefined ? data.custom_label : data.customLabel,
        80
      );
      const name = parseOptionalCleanString(data.name, 80);
      const projectId = parseOptionalCleanString(
        data.projectId !== undefined ? data.projectId : (data.project_id !== undefined ? data.project_id : (data.token?.project_id !== undefined ? data.token.project_id : data.token?.projectId)),
        256
      );
      const oauthClientKey = parseOptionalCleanString(
        data.oauthClientKey !== undefined ? data.oauthClientKey : (data.oauth_client_key !== undefined ? data.oauth_client_key : (data.token?.oauth_client_key !== undefined ? data.token.oauth_client_key : data.token?.oauthClientKey)),
        128
      );
      const isGcpTos = data.isGcpTos !== undefined ? data.isGcpTos : (data.is_gcp_tos !== undefined ? data.is_gcp_tos : (data.token?.is_gcp_tos !== undefined ? data.token.is_gcp_tos : data.token?.isGcpTos));
      const idToken = parseOptionalCleanString(
        data.idToken !== undefined ? data.idToken : (data.id_token !== undefined ? data.id_token : (data.token?.id_token !== undefined ? data.token.id_token : data.token?.idToken)),
        16384
      );
      const tokenType = data.token_type ?? data.tokenType ?? data.token?.token_type ?? data.token?.tokenType;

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
  const existingInfo = await lstat(resolvedPath).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (
    existingInfo &&
    (!existingInfo.isFile() ||
      existingInfo.isSymbolicLink() ||
      !isOwnedByCurrentUser(existingInfo) ||
      !(await verifyWindowsEntryOwned(resolvedPath)))
  ) {
    throw new Error(bt('files.refuse_non_user_file'));
  }

  await host.init();
  return host.withWriteLock(async () => {
    const index = await host.loadIndex();
    const exportedAccounts: Array<Record<string, unknown>> = [];
    const exportedIds = new Set<string>();
    for (const summary of index.accounts) {
      if (selectedIds !== null && !selectedIds.has(summary.id)) continue;
      let acc: Account | null;
      try {
        acc = await host.getAccount(summary.id);
      } catch (err) {
        if (selectedIds !== null) throw err;
        continue;
      }
      if (!acc || !acc.token?.refresh_token) continue;
      exportedIds.add(summary.id);
      exportedAccounts.push({
        email: acc.email,
        name: acc.name ?? null,
        custom_label: acc.custom_label ?? null,
        protected_models: acc.protected_models ?? [],
        created_at: acc.created_at,
        last_used: acc.last_used,
        token: {
          access_token: acc.token.access_token,
          refresh_token: acc.token.refresh_token,
          token_type: acc.token.token_type || 'Bearer',
          expires_in: acc.token.expires_in,
          expiry_timestamp: acc.token.expiry_timestamp,
          email: acc.token.email ?? acc.email,
          project_id: acc.token.project_id ?? null,
          oauth_client_key: acc.token.oauth_client_key ?? null,
          is_gcp_tos: Boolean(acc.token.is_gcp_tos),
          id_token: acc.token.id_token ?? null,
        },
      });
    }
    if (exportedAccounts.length === 0) {
      throw new Error(bt('accounts.export.err.no_accounts'));
    }
    // H-36: When explicit accountIds were requested, never silently drop missing/unreadable accounts.
    if (selectedIds !== null) {
      const missingIds = [...selectedIds].filter(id => !exportedIds.has(id));
      if (missingIds.length > 0) {
        throw new Error(bt('accounts.err.not_found_by_id', { id: missingIds.join(', ') }));
      }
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
    await atomicJson(resolvedPath, payload);
    return { path: resolvedPath, count: exportedAccounts.length };
  });
}

function formatDisplayLocalPath(fullPath: string, homeDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const normalizedFull = fullPath.replaceAll('\\', '/');
  const appData = env.APPDATA?.trim();
  if (appData) {
    const normalizedAppData = resolve(appData).replaceAll('\\', '/').replace(/\/+$/, '');
    if (normalizedFull.toLowerCase().startsWith(`${normalizedAppData.toLowerCase()}/`)) {
      return `%APPDATA%${normalizedFull.slice(normalizedAppData.length)}`;
    }
  }
  const normalizedHome = resolve(homeDir).replaceAll('\\', '/').replace(/\/+$/, '');
  if (normalizedHome && normalizedFull.toLowerCase().startsWith(`${normalizedHome.toLowerCase()}/`)) {
    return `~${normalizedFull.slice(normalizedHome.length)}`;
  }
  return normalizedFull;
}

async function isIndexOnlyAccountsJson(filePath: string, expectedIdentity?: { dev: number; ino: number }): Promise<boolean> {
  const MAX_INDEX_PROBE_BYTES = 2 * 1024 * 1024;
  try {
    const rawBuf = await readSafeLocalFile(filePath, MAX_INDEX_PROBE_BYTES, expectedIdentity);
    const parsed = JSON.parse(sanitizeJsonString(rawBuf));
    return extractCandidatesFromParsedJson(parsed).isIndexOnly;
  } catch {
    return false;
  }
}

/**
 * 解析本机常见兼容工具的账号 JSON 路径：
 * - 若传入 customPaths（含空数组）：仅解析显式路径，不静默回退到全局自动探测；
 *   支持目录（自动识别下级 `accounts/` 子目录）、仅索引 `accounts.json`（自动展开同级 `accounts/`）或单个账号 JSON 文件；
 * - 若未传入 customPaths：自动探测本机常见生态账号目录/文件（拒绝符号链接与非当前用户属主文件）。
 */
export async function resolveKnownLocalAccountPaths(
  homeDir: string,
  customPaths?: unknown,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ resolvedPaths: string[]; displayPaths: string[]; searchedPaths: string[] }> {
  const candidates: string[] = [];
  if (customPaths !== undefined) {
    if (Array.isArray(customPaths)) {
      for (const raw of customPaths) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        candidates.push(resolve(raw.trim()));
      }
    }
  } else {
    candidates.push(join(homeDir, '.antigravity_cockpit', 'accounts'));
    const appData = env.APPDATA?.trim();
    if (appData) {
      candidates.push(join(appData, 'opencode', 'antigravity-accounts.json'));
    }
    candidates.push(join(homeDir, '.config', 'opencode', 'antigravity-accounts.json'));
  }

  const searchedPaths = Array.from(new Set(candidates));
  const resolvedSet = new Set<string>();

  for (const candidate of searchedPaths) {
    const st = await lstat(candidate).catch(() => null);
    if (!st || st.isSymbolicLink() || !isOwnedByCurrentUser(st) || !(await verifyWindowsEntryOwned(candidate))) continue;

    if (st.isDirectory()) {
      const nestedAccounts = join(candidate, 'accounts');
      const nestedSt = await lstat(nestedAccounts).catch(() => null);
      if (nestedSt && nestedSt.isDirectory() && !nestedSt.isSymbolicLink() && isOwnedByCurrentUser(nestedSt) && (await verifyWindowsEntryOwned(nestedAccounts))) {
        resolvedSet.add(nestedAccounts);
      } else {
        resolvedSet.add(candidate);
      }
      continue;
    }

    if (st.isFile()) {
      if (basename(candidate).toLowerCase() === 'accounts.json') {
        const siblingAccounts = join(dirname(candidate), 'accounts');
        const siblingSt = await lstat(siblingAccounts).catch(() => null);
        if (
          siblingSt &&
          siblingSt.isDirectory() &&
          !siblingSt.isSymbolicLink() &&
          isOwnedByCurrentUser(siblingSt) &&
          (await verifyWindowsEntryOwned(siblingAccounts)) &&
          (await isIndexOnlyAccountsJson(candidate, { dev: st.dev, ino: st.ino }))
        ) {
          resolvedSet.add(siblingAccounts);
          continue;
        }
      }
      resolvedSet.add(candidate);
    }
  }

  const resolvedPaths = [...resolvedSet];
  const displayPaths = resolvedPaths.map((p) => formatDisplayLocalPath(p, homeDir, env));
  return { resolvedPaths, displayPaths, searchedPaths };
}

export interface LocalAccountScanImportResult {
  found: boolean;
  searchedPaths: string[];
  resolvedPaths: string[];
  displayPaths: string[];
  scanToken?: string;
  imported: number;
  updated: number;
  skipped: Array<{ source: string; reason: string }>;
  expiredWithoutRefreshConfig: number;
}

interface LocalScanFileFingerprint {
  path: string;
  sha256: string;
}

interface LocalScanBatchRecord {
  homeDir: string;
  resolvedPaths: string[];
  displayPaths: string[];
  searchedPaths: string[];
  files: LocalScanFileFingerprint[];
  expiresAt: number;
}

const LOCAL_SCAN_BATCH_TTL_MS = 5 * 60_000;
const MAX_LOCAL_SCAN_BATCHES = 32;
const localScanBatches = new Map<string, LocalScanBatchRecord>();

function pruneExpiredLocalScanBatches(nowMs = Date.now(), options: { reserveSlot?: boolean } = {}): void {
  for (const [token, batch] of localScanBatches) {
    if (batch.expiresAt <= nowMs) localScanBatches.delete(token);
  }
  const limit = options.reserveSlot ? MAX_LOCAL_SCAN_BATCHES - 1 : MAX_LOCAL_SCAN_BATCHES;
  while (localScanBatches.size > limit) {
    const oldestKey = localScanBatches.keys().next().value;
    if (!oldestKey) break;
    localScanBatches.delete(oldestKey);
  }
}

async function fingerprintLocalScanInputs(inputPaths: string[]): Promise<LocalScanFileFingerprint[]> {
  const MAX_FILE_BYTES = 2 * 1024 * 1024;
  const seen = new Set<string>();
  const out: LocalScanFileFingerprint[] = [];
  for (const rawPath of inputPaths) {
    const absPath = resolve(rawPath);
    const st = await lstat(absPath).catch(() => null);
    if (!st || st.isSymbolicLink() || !isOwnedByCurrentUser(st) || !(await verifyWindowsEntryOwned(absPath))) continue;
    if (st.isDirectory()) {
      const entries = await readdir(absPath, { withFileTypes: true }).catch(() => null);
      if (!entries) continue;
      const jsonEntries = entries
        .filter(e => e.name.toLowerCase().endsWith('.json') && e.name !== 'accounts.json' && e.name !== 'accounts-deleted.json' && e.name !== 'auto_switch.json')
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of jsonEntries) {
        const childPath = join(absPath, entry.name);
        if (seen.has(childPath)) continue;
        const childSt = await lstat(childPath).catch(() => null);
        if (!childSt || !childSt.isFile() || childSt.isSymbolicLink() || !isOwnedByCurrentUser(childSt) || childSt.size > MAX_FILE_BYTES) continue;
        try {
          const buf = await readSafeLocalFile(childPath, MAX_FILE_BYTES, { dev: childSt.dev, ino: childSt.ino });
          seen.add(childPath);
          out.push({ path: childPath, sha256: createHash('sha256').update(buf).digest('hex') });
        } catch {}
      }
    } else if (st.isFile() && st.size <= MAX_FILE_BYTES && !seen.has(absPath)) {
      try {
        const buf = await readSafeLocalFile(absPath, MAX_FILE_BYTES, { dev: st.dev, ino: st.ino });
        seen.add(absPath);
        out.push({ path: absPath, sha256: createHash('sha256').update(buf).digest('hex') });
      } catch {}
    }
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

export async function importAccountsFromLocalScanWithHost(
  host: AccountBackupHost,
  homeDir: string,
  options: {
    customPaths?: unknown;
    env?: NodeJS.ProcessEnv;
    dryRun?: boolean;
    scanToken?: string;
  } = {}
): Promise<LocalAccountScanImportResult> {
  // S06: When confirming a previewed batch with scanToken, lock import strictly to the previewed files & digests.
  if (options.dryRun !== true && options.scanToken !== undefined) {
    const token = typeof options.scanToken === 'string' ? options.scanToken.trim() : '';
    const nowMs = Date.now();
    pruneExpiredLocalScanBatches(nowMs);
    const batch = token ? localScanBatches.get(token) : undefined;
    if (token) localScanBatches.delete(token);
    if (!batch || batch.expiresAt <= nowMs || batch.homeDir !== resolve(homeDir)) {
      throw new Error(bt('accounts.scan.token_invalid'));
    }
    const currentSnapshot = await fingerprintLocalScanInputs(batch.resolvedPaths);
    const sameBatch =
      currentSnapshot.length === batch.files.length &&
      currentSnapshot.every((item, idx) => item.path === batch.files[idx]!.path && item.sha256 === batch.files[idx]!.sha256);
    if (!sameBatch) {
      throw new Error(bt('accounts.scan.batch_changed'));
    }
    const filePaths = batch.files.map(item => item.path);
    const result = await importAccountsFromJsonWithHost(host, filePaths);
    return {
      found: true,
      searchedPaths: batch.searchedPaths,
      resolvedPaths: batch.resolvedPaths,
      displayPaths: batch.displayPaths,
      ...result,
    };
  }

  const { resolvedPaths, displayPaths, searchedPaths } = await resolveKnownLocalAccountPaths(
    homeDir,
    options.customPaths,
    options.env
  );
  if (resolvedPaths.length === 0 || options.dryRun === true) {
    let scanToken: string | undefined;
    let found = false;
    if (options.dryRun === true && resolvedPaths.length > 0) {
      const files = await fingerprintLocalScanInputs(resolvedPaths);
      // H-44: Only report found=true and issue scanToken when candidate JSON files actually exist.
      if (files.length > 0) {
        found = true;
        pruneExpiredLocalScanBatches(Date.now(), { reserveSlot: true });
        scanToken = randomUUID();
        localScanBatches.set(scanToken, {
          homeDir: resolve(homeDir),
          resolvedPaths,
          displayPaths,
          searchedPaths,
          files,
          expiresAt: Date.now() + LOCAL_SCAN_BATCH_TTL_MS,
        });
      }
    }
    return {
      found,
      searchedPaths,
      resolvedPaths: found ? resolvedPaths : [],
      displayPaths: found ? displayPaths : [],
      ...(scanToken ? { scanToken } : {}),
      imported: 0,
      updated: 0,
      skipped: [],
      expiredWithoutRefreshConfig: 0,
    };
  }
  const result = await importAccountsFromJsonWithHost(host, resolvedPaths);
  return {
    found: true,
    searchedPaths,
    resolvedPaths,
    displayPaths,
    ...result,
  };
}
