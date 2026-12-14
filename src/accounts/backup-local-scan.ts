/**
 * 本机兼容生态账号目录扫描、预览指纹令牌（scanToken）与安全批量导入。
 */

import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { bt } from '../i18n.js';
import { isOwnedByCurrentUser } from '../platform/index.js';
import { sanitizeJsonString } from './quota-errors.js';
import { readSafeLocalFile, verifyWindowsEntryOwned } from './backup-safe-io.js';
import {
  extractCandidatesFromParsedJson,
  importAccountsFromJsonWithHost,
  type AccountBackupHost,
} from './backup-transfer.js';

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
    const parsed: unknown = JSON.parse(sanitizeJsonString(rawBuf));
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
