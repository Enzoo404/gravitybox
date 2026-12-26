/**
 * 切号附属同源 agy CLI 凭据文件属主校验、路径白名单、同步、快照与回滚恢复。
 */

import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ANTIGRAVITY_LEGACY_TOKEN_FILE,
  ANTIGRAVITY_UNIFIED_TOKEN_FILE,
  buildGoOauthPayload,
  decodeKeychainOauthPayload,
  isUnifiedOauthAccount,
} from '../account-keychain.js';
import { atomicText, sanitizeError } from '../files.js';
import { bt } from '../i18n.js';
import { isOwnedByCurrentUser, pathsEqual, unlinkWithRetry } from '../platform/index.js';
import type { CliSnapshot, Journal } from './switch-db.js';
import { isNonSensitiveIndexFile, tryParseJsonRecord } from './switch-journal.js';
import {
  digestSecretValue,
  resolveSwitchGeminiDir,
  type SwitchGeminiDirSource,
  verifySecretDigest,
} from './switch-slots.js';
import type { Account } from './types.js';

export type CliCredentialPathContext = SwitchGeminiDirSource;

export interface CliCredentialRestoreContext extends CliCredentialPathContext {
  writeCliText?: (path: string, content: string) => Promise<void>;
  getAccount(id: string): Promise<Account | null>;
}

export async function assertRegularOwnedFile(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
    throw new Error(bt('switch.err.invalid_login_file'));
  }
}

export async function isOptionalRegularOwnedFile(path: string): Promise<boolean> {
  try {
    await assertRegularOwnedFile(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function getCliCredentialPaths(ctx: CliCredentialPathContext, options?: { targetUnified?: boolean }): string[] {
  const baseGeminiDir = resolveSwitchGeminiDir(ctx);
  if (!baseGeminiDir) return [];
  if (options?.targetUnified) {
    return [
      join(baseGeminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
      join(baseGeminiDir, ANTIGRAVITY_UNIFIED_TOKEN_FILE),
    ];
  }
  return [
    join(baseGeminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
    join(baseGeminiDir, ANTIGRAVITY_LEGACY_TOKEN_FILE),
  ];
}

export function resolveAllowedCliCredentialPath(ctx: CliCredentialPathContext, filePath: string): string | null {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  if (filePath.split(/[\\/]+/).includes('..')) return null;
  const allowed = new Set([
    ...getCliCredentialPaths(ctx, { targetUnified: false }),
    ...getCliCredentialPaths(ctx, { targetUnified: true }),
  ]);
  for (const candidate of allowed) {
    if (pathsEqual(filePath, candidate)) return candidate;
  }
  return null;
}

export function isAllowedCliCredentialPath(ctx: CliCredentialPathContext, filePath: string): boolean {
  return resolveAllowedCliCredentialPath(ctx, filePath) !== null;
}

function getStaleUnifiedTokenFilePath(ctx: CliCredentialPathContext): string | null {
  const baseGeminiDir = resolveSwitchGeminiDir(ctx);
  return baseGeminiDir ? join(baseGeminiDir, ANTIGRAVITY_UNIFIED_TOKEN_FILE) : null;
}

/**
 * 附属同步本机已存在的同源 agy CLI 凭据文件（非侵入：文件不存在绝不创建；不进入 journal.files 严格摘要锁）。
 * 切换到 Legacy 槽位时，若残留 Unified 文件回退凭据则同步清理，防止 Antigravity 文件模式回读旧号。
 */
export async function syncExistingCliCredentials(
  ctx: CliCredentialPathContext,
  payloadJson: string | null,
  options?: { targetUnified?: boolean },
): Promise<{ syncedPaths: string[]; warnings: string[] }> {
  const syncedPaths: string[] = [];
  const warnings: string[] = [];
  if (!payloadJson) return { syncedPaths, warnings };
  const targetUnified = options?.targetUnified === true;
  for (const cliPath of getCliCredentialPaths(ctx, { targetUnified })) {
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
  if (!targetUnified) {
    const staleUnifiedPath = getStaleUnifiedTokenFilePath(ctx);
    if (staleUnifiedPath) {
      try {
        const info = await lstat(staleUnifiedPath).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return null;
          throw err;
        });
        if (info) {
          if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
            warnings.push(`${staleUnifiedPath}: skipped non-regular or non-user file`);
          } else {
            await unlinkWithRetry(staleUnifiedPath);
            syncedPaths.push(staleUnifiedPath);
          }
        }
      } catch (error) {
        warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
      }
    }
  }
  return { syncedPaths, warnings };
}

export async function resolveRollbackCliPayload(
  ctx: Pick<CliCredentialRestoreContext, 'getAccount'>,
  journal: Journal,
): Promise<string | null> {
  for (const rawBefore of [journal.unifiedKeychainBefore, journal.keychainBefore]) {
    const decodedBefore = decodeKeychainOauthPayload(rawBefore);
    if (!decodedBefore) continue;
    try {
      const parsed = tryParseJsonRecord(decodedBefore);
      const tokenRec =
        parsed?.token && typeof parsed.token === 'object' && !Array.isArray(parsed.token)
          ? (parsed.token as Record<string, unknown>)
          : null;
      if (parsed && tokenRec && typeof tokenRec.refresh_token === 'string' && tokenRec.refresh_token) {
        return JSON.stringify(parsed);
      }
    } catch {}
  }
  const indexSnapshot = (journal.files || []).find((f) => isNonSensitiveIndexFile(f.path));
  if (indexSnapshot?.before) {
    try {
      const prevIndex = JSON.parse(indexSnapshot.before) as { current_account_id?: string | null };
      const prevId = prevIndex?.current_account_id;
      if (typeof prevId === 'string' && prevId) {
        const prevAcc = await ctx.getAccount(prevId).catch(() => null);
        if (prevAcc?.token?.refresh_token) {
          return buildGoOauthPayload(prevAcc);
        }
      }
    } catch {}
  }
  return null;
}

export async function snapshotExistingCliCredentials(
  ctx: CliCredentialPathContext,
  payloadJson: string | null,
  acc: Account,
): Promise<CliSnapshot[]> {
  const snapshots: CliSnapshot[] = [];
  const targetUnified = isUnifiedOauthAccount(acc);
  const afterText = payloadJson ? (payloadJson.endsWith('\n') ? payloadJson : `${payloadJson}\n`) : null;
  const afterDigest = afterText ? digestSecretValue(afterText) : undefined;
  const afterRefreshDigest = acc.token?.refresh_token ? digestSecretValue(acc.token.refresh_token) : undefined;
  for (const cliPath of getCliCredentialPaths(ctx, { targetUnified })) {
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
  if (!targetUnified) {
    const staleUnifiedPath = getStaleUnifiedTokenFilePath(ctx);
    if (staleUnifiedPath) {
      const info = await lstat(staleUnifiedPath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') return null;
        throw err;
      });
      if (info && info.isFile() && !info.isSymbolicLink() && isOwnedByCurrentUser(info)) {
        const before = await readFile(staleUnifiedPath, 'utf8');
        snapshots.push({
          path: staleUnifiedPath,
          existedBefore: true,
          before,
          deletedAfter: true,
        });
      }
    }
  }
  return snapshots;
}

export async function restoreCliSnapshots(
  ctx: CliCredentialRestoreContext,
  snapshots: CliSnapshot[] | undefined,
  fallbackJournal?: Journal,
): Promise<{
  syncedPaths: string[];
  warnings: string[];
  retryableSnapshots: CliSnapshot[];
  externalConflictPaths: string[];
}> {
  const writeCli = ctx.writeCliText ?? atomicText;
  if (Array.isArray(snapshots)) {
    if (snapshots.length === 0) {
      return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
    }
  } else if (fallbackJournal) {
    const fallbackPayload = await resolveRollbackCliPayload(ctx, fallbackJournal);
    if (!fallbackPayload) {
      return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
    }
    const indexSnap = (fallbackJournal.files || []).find((f) => isNonSensitiveIndexFile(f.path));
    const afterIndex = indexSnap?.after ? tryParseJsonRecord(indexSnap.after) : null;
    const afterAccounts = Array.isArray(afterIndex?.accounts) ? afterIndex.accounts : null;
    const afterAcc =
      afterAccounts?.find((item): item is Record<string, unknown> => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
        return (item as Record<string, unknown>).id === afterIndex?.current_account_id;
      }) ?? null;
    const switchedToEmail = typeof afterAcc?.email === 'string' ? afterAcc.email.trim().toLowerCase() : '';
    if (!switchedToEmail) {
      return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
    }
    const syncedPaths: string[] = [];
    const warnings: string[] = [];
    const retryableSnapshots: CliSnapshot[] = [];
    const externalConflictPaths: string[] = [];
    const payloadWithNl = fallbackPayload.endsWith('\n') ? fallbackPayload : `${fallbackPayload}\n`;
    for (const cliPath of getCliCredentialPaths(ctx)) {
      try {
        const info = await lstat(cliPath).catch((err: NodeJS.ErrnoException) =>
          err?.code === 'ENOENT' ? null : Promise.reject(err),
        );
        if (!info || !info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) continue;
        const cur = tryParseJsonRecord(await readFile(cliPath, 'utf8'));
        const curToken =
          cur?.token && typeof cur.token === 'object' && !Array.isArray(cur.token)
            ? (cur.token as Record<string, unknown>)
            : null;
        const curEmail = String(curToken?.email ?? cur?.id_token_email ?? '')
          .trim()
          .toLowerCase();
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
    const canonicalPath =
      snap && typeof snap.path === 'string' ? resolveAllowedCliCredentialPath(ctx, snap.path) : null;
    if (!canonicalPath) {
      const badPath = typeof snap?.path === 'string' ? snap.path : '<invalid>';
      externalConflictPaths.push(badPath);
      warnings.push(`${badPath}: skipped restore (disallowed CLI credential path)`);
      continue;
    }
    if (!snap.existedBefore || snap.before === null || snap.before === '[REDACTED_CLI]') continue;
    try {
      const info = await lstat(canonicalPath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') return null;
        throw err;
      });
      if (!info) {
        if (snap.deletedAfter) {
          await writeCli(canonicalPath, snap.before);
          syncedPaths.push(canonicalPath);
          continue;
        }
        externalConflictPaths.push(canonicalPath);
        warnings.push(`${canonicalPath}: skipped restore (file missing)`);
        continue;
      }
      if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
        externalConflictPaths.push(canonicalPath);
        warnings.push(`${canonicalPath}: skipped non-regular or non-user file`);
        continue;
      }
      const current = await readFile(canonicalPath, 'utf8');
      if (current === snap.before) {
        syncedPaths.push(canonicalPath);
        continue;
      }
      const matchesAfterDigest = Boolean(snap.afterDigest && verifySecretDigest(current, snap.afterDigest));
      let matchesSameAccountRefresh = false;
      if (!matchesAfterDigest && snap.afterEmail) {
        const parsed = tryParseJsonRecord(current);
        const parsedToken =
          parsed?.token && typeof parsed.token === 'object' && !Array.isArray(parsed.token)
            ? (parsed.token as Record<string, unknown>)
            : null;
        const curEmail = parsedToken?.email ?? parsed?.id_token_email;
        const curRefresh = parsedToken?.refresh_token;
        if (
          typeof curEmail === 'string' &&
          curEmail.toLowerCase() === snap.afterEmail.toLowerCase() &&
          (!snap.afterRefreshDigest ||
            (typeof curRefresh === 'string' && verifySecretDigest(curRefresh, snap.afterRefreshDigest)))
        ) {
          matchesSameAccountRefresh = true;
        }
      }
      if (!matchesAfterDigest && !matchesSameAccountRefresh) {
        externalConflictPaths.push(canonicalPath);
        warnings.push(`${canonicalPath}: skipped restore due to external CLI credential change`);
        continue;
      }
      await writeCli(canonicalPath, snap.before);
      syncedPaths.push(canonicalPath);
    } catch (error) {
      retryableSnapshots.push(snap);
      warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
    }
  }
  return { syncedPaths, warnings, retryableSnapshots, externalConflictPaths };
}
