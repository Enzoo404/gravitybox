/**
 * 切号事务日志（journal）脱敏、凭据引用检测与托管文件状态合并解析。
 */

import { scryptSync } from 'node:crypto';
import { basename } from 'node:path';
import { decodeKeychainOauthPayload, isUnifiedOauthAccount } from '../account-keychain.js';
import { atomicJson } from '../files.js';
import type { Account } from './types.js';
import {
  ANTIGRAVITY_ALL_TOPIC_SENTINELS,
  ANTIGRAVITY_NON_SENSITIVE_VSCDB_KEYS,
  decodeTopicRow,
} from '../upstream/state-vscdb-schema.js';
import {
  SWITCH_TOKEN_KEY,
  sha256,
  type CliSnapshot,
  type Journal,
  type Rows,
  type SavedFile,
} from './switch-db.js';

const NON_SENSITIVE_STATE_ROW_KEYS = ANTIGRAVITY_NON_SENSITIVE_VSCDB_KEYS;
const TOPIC_SENTINELS = ANTIGRAVITY_ALL_TOPIC_SENTINELS;

function asJsonRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function sanitizeJournalRows(rows: Rows): Rows {
  const result: Rows = {};
  for (const [k, v] of Object.entries(rows || {})) {
    if (NON_SENSITIVE_STATE_ROW_KEYS.has(k)) {
      result[k] = v;
    } else if (k === SWITCH_TOKEN_KEY || k.toLowerCase().includes('token') || k.toLowerCase().includes('oauth')) {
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
export function isNonSensitiveIndexFile(filePath: string): boolean {
  return basename(filePath.replaceAll('\\', '/')) === 'accounts.json';
}

export function sanitizeJournalFiles(files: SavedFile[]): SavedFile[] {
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

export function sanitizeJournalCliSnapshots(snapshots?: CliSnapshot[]): CliSnapshot[] | undefined {
  if (!snapshots) return undefined;
  return snapshots.map(s => ({
    path: s.path,
    existedBefore: s.existedBefore,
    before: s.before !== null ? '[REDACTED_CLI]' : null,
  }));
}

export function tryParseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return asJsonRecord(parsed);
  } catch {
    return null;
  }
}

export function valueContainsEmail(raw: unknown, emailLower: string): boolean {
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
  journal: Pick<Journal, 'before' | 'after' | 'files' | 'cliSnapshots' | 'keychainBefore' | 'unifiedKeychainBefore'>,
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
          const activeEntry = obj.accounts.find((item): item is Record<string, unknown> => {
            const rec = asJsonRecord(item);
            return Boolean(rec && rec.id === obj.current_account_id);
          });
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
    if (valueContainsEmail(journal.unifiedKeychainBefore, emailLower)) return true;
    for (const val of Object.values(journal.before || {})) {
      if (valueContainsEmail(val, emailLower)) return true;
    }
    for (const val of Object.values(journal.after || {})) {
      if (valueContainsEmail(val, emailLower)) return true;
    }
  }

  return false;
}

export function resolveManagedFileTarget(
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

    const merged: Record<string, unknown> = { ...curObj };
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
      const targetEntriesById = new Map<string, Record<string, unknown>>();
      for (const item of targetObj.accounts) {
        const rec = asJsonRecord(item);
        if (rec && typeof rec.id === 'string' && targetAccountIds.has(rec.id)) {
          targetEntriesById.set(rec.id, rec);
        }
      }
      if (targetEntriesById.size > 0) {
        merged.accounts = curObj.accounts.map((item) => {
          const rec = asJsonRecord(item);
          if (!rec || typeof rec.id !== 'string') return item;
          const targetEntry = targetEntriesById.get(rec.id);
          if (!targetEntry) return item;
          const nextEntry: Record<string, unknown> = { ...rec };
          if ('last_used' in targetEntry) nextEntry.last_used = targetEntry.last_used;
          else delete nextEntry.last_used;
          return nextEntry;
        });
      }
    }
    return JSON.stringify(merged, null, 2) + '\n';
  }

  const curToken = asJsonRecord(curObj.token);
  const beforeToken = asJsonRecord(beforeObj.token);
  if (
    curObj.id !== beforeObj.id ||
    curObj.email !== beforeObj.email ||
    Boolean(curObj.disabled) !== Boolean(beforeObj.disabled) ||
    Boolean(curObj.validation_blocked) !== Boolean(beforeObj.validation_blocked) ||
    (curToken?.refresh_token ?? null) !== (beforeToken?.refresh_token ?? null) ||
    (curToken?.project_id ?? null) !== (beforeToken?.project_id ?? null)
  ) {
    return null;
  }
  const targetAccountObj = targetDirection === 'after' ? tryParseJsonRecord(file.after) : beforeObj;
  if (!targetAccountObj) return null;
  const mergedAccount: Record<string, unknown> = { ...curObj };
  if ('last_used' in targetAccountObj) mergedAccount.last_used = targetAccountObj.last_used;
  else delete mergedAccount.last_used;
  return JSON.stringify(mergedAccount, null, 2) + '\n';
}

export function completedRollbackJournal(journal: Journal): Journal {
  return {
    ...journal,
    before: sanitizeJournalRows(journal.before),
    after: sanitizeJournalRows(journal.after),
    afterDigest: undefined,
    files: sanitizeJournalFiles(journal.files),
    ...(journal.cliSnapshots ? { cliSnapshots: sanitizeJournalCliSnapshots(journal.cliSnapshots) } : {}),
    keychainBefore: null,
    keychainAfter: '',
    keychainAfterDigest: undefined,
    ...(journal.unifiedKeychainBefore !== undefined ? { unifiedKeychainBefore: null } : {}),
    ...(journal.unifiedKeychainAfter !== undefined ? { unifiedKeychainAfter: null } : {}),
    ...(journal.unifiedKeychainAfterDigest !== undefined ? { unifiedKeychainAfterDigest: undefined } : {}),
    status: 'rolled-back',
  };
}

export function pendingCliRollbackJournal(journal: Journal, retryableSnapshots: CliSnapshot[]): Journal {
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
    ...(journal.unifiedKeychainBefore !== undefined ? { unifiedKeychainBefore: null } : {}),
    ...(journal.unifiedKeychainAfter !== undefined ? { unifiedKeychainAfter: null } : {}),
    ...(journal.unifiedKeychainAfterDigest !== undefined ? { unifiedKeychainAfterDigest: undefined } : {}),
    status: 'cli-rollback-pending',
  };
}

export function expiredJournalRecord(journal: Journal, nowMs: number): Journal {
  return {
    version: 1,
    status: 'expired',
    at: journal.at,
    expiredAt: new Date(nowMs).toISOString(),
    before: {},
    after: {},
    files: [],
    cliSnapshots: [],
    keychainBefore: null,
    keychainAfter: '',
  };
}

export function computeAccountTargetRevision(acc: Account): string {
  const payload = JSON.stringify({
    id: acc.id,
    email: acc.email,
    disabled: Boolean(acc.disabled),
    validation_blocked: Boolean(acc.validation_blocked),
    refresh_token: acc.token?.refresh_token ?? '',
    access_token: acc.token?.access_token ?? '',
    expiry_timestamp: acc.token?.expiry_timestamp ?? 0,
    project_id: acc.token?.project_id ?? null,
    unified: isUnifiedOauthAccount(acc),
  });
  return scryptSync(payload, 'gravitybox:account-revision:v1', 32).toString('hex');
}

export function computeAccountIdentityPin(acc: Account): string {
  const payload = JSON.stringify({
    id: acc.id,
    email: acc.email,
    disabled: Boolean(acc.disabled),
    validation_blocked: Boolean(acc.validation_blocked),
    refresh_token: acc.token?.refresh_token ?? '',
    project_id: acc.token?.project_id ?? null,
    unified: isUnifiedOauthAccount(acc),
  });
  return scryptSync(payload, 'gravitybox:account-identity-pin:v1', 32).toString('hex');
}

const TRANSIENT_JOURNAL_WRITE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN']);

export async function writeJournalWithTransientRetry(
  journalPath: string,
  value: unknown,
  writer: (path: string, payload: unknown) => Promise<void> = atomicJson,
): Promise<void> {
  const delays = [50, 150];
  for (let attempt = 0; ; attempt++) {
    try {
      await writer(journalPath, value);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!code || !TRANSIENT_JOURNAL_WRITE_CODES.has(code) || attempt >= delays.length) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}
