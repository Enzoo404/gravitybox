import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { ApplicationTarget } from './application-target.js';
import { readSafeLocalFile } from './account-backup.js';
import {
  ANTIGRAVITY_SESSION_READ_VSCDB_KEYS,
  ANTIGRAVITY_VSCDB_KEYS,
  decodeEnterpriseProjectId,
  decodeOauthTokenTopicPayload,
  decodeUserStatusEmail,
} from './upstream/state-vscdb-schema.js';
import {
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
  ANTIGRAVITY_KEYCHAIN_SERVICE,
  ANTIGRAVITY_LEGACY_TOKEN_FILE,
  ANTIGRAVITY_UNIFIED_SESSION_FLAG_FILE,
  ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING,
  ANTIGRAVITY_UNIFIED_TOKEN_FILE,
  SystemKeychainAdapter,
  decodeKeychainOauthPayload,
  type KeychainAdapter,
} from './account-keychain.js';
import {
  defaultAntigravityProfileDir,
  defaultAppSupportDir,
  defaultGravityBoxStateDir,
  isOwnedByCurrentUser,
  pathsEqual,
} from './platform/index.js';
import { readAntigravityStateDb } from './account-probe.js';
import { parseExplicitExpiryTimestamp, type TokenData } from './account-quota.js';
export { parseExplicitExpiryTimestamp } from './account-quota.js';

/**
 * 本机 Antigravity 活跃会话凭据只读采集与多源（Keychain / OAuth 文件 / state.vscdb Protobuf）择优合并模块。
 */

export interface LocalSessionReaderHost {
  readonly stateDir: string;
  readonly target: ApplicationTarget;
}

export interface ReadLocalSessionCredentialsOptions {
  keychain?: KeychainAdapter;
  homeDir?: string;
  appSupportDir?: string;
  profileDir?: string;
  expectedEmail?: string;
  strictSandboxGuard?: boolean;
}

export interface RawExtractedOAuthToken {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  expiry_timestamp?: unknown;
  expiry?: unknown;
  token_type?: unknown;
  email?: unknown;
  project_id?: unknown;
  is_gcp_tos?: unknown;
  id_token?: unknown;
  unified?: unknown;
}

export async function isUnifiedSessionFlagPresent(geminiDir: string): Promise<boolean> {
  const candidates = [
    join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING),
    join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_FILE),
  ];
  for (const flagPath of candidates) {
    try {
      const info = await lstat(flagPath);
      if (info.isFile() && !info.isSymbolicLink() && isOwnedByCurrentUser(info)) {
        return true;
      }
    } catch {}
  }
  return false;
}

export function buildExtractedOAuthToken(
  rawTokenInput: RawExtractedOAuthToken | Record<string, unknown>,
  fallbackEmail: string | null,
  options?: { unified?: boolean },
): { token: TokenData; email: string | null } {
  const rawToken = rawTokenInput as RawExtractedOAuthToken;
  const nowSec = Math.floor(Date.now() / 1000);
  const explicitTs = parseExplicitExpiryTimestamp(rawToken.expiry_timestamp, rawToken.expiry);
  const accessToken = typeof rawToken.access_token === 'string' ? rawToken.access_token : '';
  const isEpochZeroIso = typeof rawToken.expiry === 'string' && rawToken.expiry.trim().length > 0 && Date.parse(rawToken.expiry.trim()) === 0;
  const hasZeroExpiry =
    rawToken.expiry_timestamp === 0 ||
    isEpochZeroIso ||
    rawToken.expires_in === 0 ||
    !accessToken ||
    accessToken === 'pending_refresh';
  const expiryTs = explicitTs ?? (hasZeroExpiry ? 0 : nowSec + (Number(rawToken.expires_in) || 3600));
  const email = (typeof rawToken.email === 'string' && rawToken.email) || fallbackEmail || null;
  const rawExpiresIn = typeof rawToken.expires_in === 'number' && Number.isFinite(rawToken.expires_in)
    ? rawToken.expires_in
    : undefined;
  const isUnified = options?.unified === true || rawToken.unified === true;
  return {
    token: {
      access_token: accessToken,
      refresh_token: typeof rawToken.refresh_token === 'string' ? rawToken.refresh_token : '',
      expires_in: rawExpiresIn ?? (expiryTs > nowSec ? expiryTs - nowSec : 0),
      expiry_timestamp: expiryTs,
      token_type: typeof rawToken.token_type === 'string' && rawToken.token_type ? rawToken.token_type : 'Bearer',
      email,
      project_id: typeof rawToken.project_id === 'string' && rawToken.project_id ? rawToken.project_id : null,
      is_gcp_tos: Boolean(rawToken.is_gcp_tos),
      id_token: typeof rawToken.id_token === 'string' && rawToken.id_token ? rawToken.id_token : null,
      ...(isUnified ? { unified: true } : {}),
    },
    email,
  };
}

export function shouldPreferTokenCandidate(current: TokenData, candidate: TokenData, nowSec: number): boolean {
  const hasValidAccess = (t: TokenData): boolean =>
    Boolean(t.access_token && t.access_token !== 'pending_refresh');
  const getExpiry = (t: TokenData): number =>
    Number.isFinite(t.expiry_timestamp) ? t.expiry_timestamp : 0;

  const curValid = hasValidAccess(current);
  const candValid = hasValidAccess(candidate);
  if (candValid !== curValid) return candValid;
  if (!candValid) return false;

  const curExp = getExpiry(current);
  const candExp = getExpiry(candidate);
  const curUnexpired = curExp > nowSec;
  const candUnexpired = candExp > nowSec;
  if (candUnexpired !== curUnexpired) return candUnexpired;
  return candExp > curExp;
}

export interface LocalSessionIdentityConflict {
  primaryEmail: string;
  vscdbEmail: string;
  vscdbToken?: TokenData;
}

export async function readLocalSessionCredentialsFromHost(
  host: LocalSessionReaderHost,
  options?: ReadLocalSessionCredentialsOptions
): Promise<{ token: TokenData | null; email: string | null; conflict?: LocalSessionIdentityConflict }> {
  const defaultStateDir = defaultGravityBoxStateDir();
  const isDefaultStateDir = pathsEqual(host.stateDir, defaultStateDir);
  const defaultProfileDir = defaultAntigravityProfileDir(homedir(), process.env, process.platform, host.target.name);
  const hasCustomTargetProfile = !pathsEqual(resolve(host.target.profile), resolve(defaultProfileDir));
  if (
    options?.strictSandboxGuard
    && options.homeDir === undefined
    && options.appSupportDir === undefined
    && options.keychain === undefined
    && options.profileDir === undefined
    && !isDefaultStateDir
    && !hasCustomTargetProfile
  ) {
    return { token: null, email: null };
  }

  const homeDir = options?.homeDir ?? homedir();
  const appSupportDir = options?.appSupportDir ?? defaultAppSupportDir();
  const isSandboxHome = !pathsEqual(homeDir, homedir());
  const allowHostSessionFiles = options?.homeDir !== undefined || isDefaultStateDir;
  const allowHostKeychain = Boolean(options?.keychain) || (!isSandboxHome && isDefaultStateDir);
  const expectedLower = options?.expectedEmail?.trim().toLowerCase() ?? null;

  let extractedToken: TokenData | null = null;
  let extractedEmail: string | null = null;
  let extractedFromUnifiedSlot = false;
  const geminiDir = join(homeDir, '.gemini');
  const unifiedFlagActive = allowHostSessionFiles ? await isUnifiedSessionFlagPresent(geminiDir) : false;

  type SlotReadResult = { token: TokenData; email: string | null; fromUnified: boolean };

  const readSessionTokenFromSlot = async (slot: 'legacy' | 'unified'): Promise<SlotReadResult | null> => {
    if (!allowHostSessionFiles) return null;
    const candidates = slot === 'unified'
      ? [join(geminiDir, ANTIGRAVITY_UNIFIED_TOKEN_FILE)]
      : [
          join(geminiDir, ANTIGRAVITY_LEGACY_TOKEN_FILE),
          join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
        ];
    for (const p of candidates) {
      try {
        // S08: Route CLI credential file reads through single-handle no-follow safe reader.
        const raw = (await readSafeLocalFile(p, 2 * 1024 * 1024, undefined, { allowFallbackWhenHelperMissing: true })).toString('utf8');
        const json = JSON.parse(raw);
        const t = json.token || json;
        if (t?.refresh_token) {
          const parsed = buildExtractedOAuthToken(t, json.id_token_email || null, {
            unified: slot === 'unified' || json.unified === true,
          });
          return {
            token: parsed.token,
            email: parsed.email,
            fromUnified: slot === 'unified',
          };
        }
      } catch {}
    }
    return null;
  };

  const readKeychainSlot = async (slot: 'legacy' | 'unified'): Promise<SlotReadResult | null> => {
    if (!allowHostKeychain) return null;
    const keychain = options?.keychain ?? new SystemKeychainAdapter();
    const accountName = slot === 'unified'
      ? ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED
      : ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY;
    try {
      const pass = await keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, accountName);
      const raw = decodeKeychainOauthPayload(pass);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.token?.refresh_token) {
          const extracted = buildExtractedOAuthToken(parsed.token, parsed.id_token_email || null, {
            unified: slot === 'unified' || parsed.unified === true,
          });
          return {
            token: extracted.token,
            email: extracted.email,
            fromUnified: slot === 'unified',
          };
        }
      }
    } catch {}
    return null;
  };

  // 与官方 Antigravity 2.40.0 slottedTokenStorage.active() 保持同序：
  // 存在 unified 标志文件时优先读 unified 槽位，否则优先读 legacy 槽位，缺失时兜底另一槽位。
  const slotOrder: ReadonlyArray<'legacy' | 'unified'> = unifiedFlagActive
    ? ['unified', 'legacy']
    : ['legacy', 'unified'];

  // 1. 若在沙箱目录下，优先读取沙箱 session 文件，避免越界读取宿主真实 Keychain
  if (isSandboxHome) {
    for (const slot of slotOrder) {
      if (extractedToken) break;
      const found = await readSessionTokenFromSlot(slot);
      if (found) {
        extractedToken = found.token;
        extractedEmail = found.email;
        extractedFromUnifiedSlot = found.fromUnified;
      }
    }
  }

  // 2. 按活跃槽位优先级读取系统凭据库 (显式传入 keychain 或非沙箱模式)
  for (const slot of slotOrder) {
    if (extractedToken) break;
    const foundKeychain = await readKeychainSlot(slot);
    if (foundKeychain) {
      extractedToken = foundKeychain.token;
      extractedEmail = foundKeychain.email;
      extractedFromUnifiedSlot = foundKeychain.fromUnified;
      break;
    }
    if (!isSandboxHome) {
      const foundFile = await readSessionTokenFromSlot(slot);
      if (foundFile) {
        extractedToken = foundFile.token;
        extractedEmail = foundFile.email;
        extractedFromUnifiedSlot = foundFile.fromUnified;
      }
    }
  }

  // 3. 沙箱模式下如显式 keychain 未命中，再兜底未读到的 session 文件
  if (!extractedToken && isSandboxHome) {
    for (const slot of slotOrder) {
      if (extractedToken) break;
      const found = await readSessionTokenFromSlot(slot);
      if (found) {
        extractedToken = found.token;
        extractedEmail = found.email;
        extractedFromUnifiedSlot = found.fromUnified;
      }
    }
  }

  // 4. Antigravity 2.40.0 Unified 槽位激活时主认证已与 state.vscdb 解耦，跳过旧库冲突检测以防陈旧记录误报
  if (unifiedFlagActive && extractedFromUnifiedSlot && extractedToken) {
    return { token: extractedToken, email: extractedEmail };
  }

  // 5. 检查 state.vscdb：在非沙箱模式下始终核对以防旧 Keychain 掩盖较新会话，在沙箱模式下仅读取显式指定的目标配置目录
  const primaryProfileVscdb = join(options?.profileDir ?? host.target.profile, 'User', 'globalStorage', 'state.vscdb');
  const fallbackProfileVscdb = options?.appSupportDir
    ? join(appSupportDir, host.target.name, 'User', 'globalStorage', 'state.vscdb')
    : primaryProfileVscdb;
  const candidateVscdbPaths = isSandboxHome
    ? Array.from(new Set([
        ...(options?.appSupportDir ? [fallbackProfileVscdb] : []),
        ...(options?.profileDir || hasCustomTargetProfile ? [primaryProfileVscdb] : []),
      ]))
    : Array.from(new Set(
        options?.appSupportDir ? [fallbackProfileVscdb, primaryProfileVscdb] : [primaryProfileVscdb]
      ));

  let conflict: LocalSessionIdentityConflict | undefined;
  for (const vscdbPath of candidateVscdbPaths) {
    const stateRows = await readAntigravityStateDb(vscdbPath, [...ANTIGRAVITY_SESSION_READ_VSCDB_KEYS]);
    if (stateRows.size === 0) continue;
    const entProjectId = decodeEnterpriseProjectId(stateRows.get(ANTIGRAVITY_VSCDB_KEYS.ENTERPRISE_PREFERENCES));
    const vscdbEmail = decodeUserStatusEmail(stateRows.get(ANTIGRAVITY_VSCDB_KEYS.USER_STATUS));

    let vscdbToken: TokenData | null = null;
    const nowSec = Math.floor(Date.now() / 1000);
    const decodedOauth = decodeOauthTokenTopicPayload(stateRows.get(ANTIGRAVITY_VSCDB_KEYS.OAUTH_TOKEN), nowSec);
    if (decodedOauth) {
      vscdbToken = {
        access_token: decodedOauth.accessToken,
        refresh_token: decodedOauth.refreshToken,
        expires_in: Math.max(0, decodedOauth.expirySec - nowSec),
        expiry_timestamp: decodedOauth.expirySec,
        token_type: 'Bearer',
        email: vscdbEmail,
        project_id: entProjectId,
        is_gcp_tos: decodedOauth.isGcpTos,
        id_token: decodedOauth.idToken,
      };
    }

    if (!extractedToken) {
      if (vscdbToken) {
        extractedToken = vscdbToken;
        extractedEmail = extractedEmail || vscdbEmail;
      }
    } else {
      const currentEmail = extractedEmail || extractedToken.email;
      if (vscdbToken) {
        const candidateEmail = vscdbEmail || vscdbToken.email;
        const sameRefresh = Boolean(
          vscdbToken.refresh_token &&
          extractedToken.refresh_token &&
          vscdbToken.refresh_token === extractedToken.refresh_token
        );
        const sameEmail = Boolean(
          currentEmail &&
          candidateEmail &&
          currentEmail.trim().toLowerCase() === candidateEmail.trim().toLowerCase()
        );
        const emailsConflict = Boolean(currentEmail && candidateEmail && !sameEmail);
        if (
          expectedLower
          && candidateEmail?.trim().toLowerCase() === expectedLower
          && currentEmail?.trim().toLowerCase() !== expectedLower
        ) {
          extractedToken = vscdbToken;
          extractedEmail = candidateEmail;
        } else if (emailsConflict && (!expectedLower || currentEmail!.trim().toLowerCase() !== expectedLower)) {
          // S05: Surface keychain vs state.vscdb identity divergence instead of silently keeping stale credentials.
          conflict = {
            primaryEmail: currentEmail!.trim(),
            vscdbEmail: candidateEmail!.trim(),
            vscdbToken,
          };
        } else if (!emailsConflict && (sameRefresh || sameEmail)) {
          const nowSec = Math.floor(Date.now() / 1000);
          const preferVscdb = shouldPreferTokenCandidate(extractedToken, vscdbToken, nowSec);
          const winner = preferVscdb ? vscdbToken : extractedToken;
          const loser = preferVscdb ? extractedToken : vscdbToken;
          extractedToken = {
            ...winner,
            email: winner.email || loser.email || currentEmail || candidateEmail || null,
            project_id: winner.project_id || loser.project_id || entProjectId || null,
            id_token: winner.id_token || loser.id_token || null,
            is_gcp_tos: Boolean(winner.is_gcp_tos || loser.is_gcp_tos),
          };
          extractedEmail = extractedEmail || candidateEmail || null;
        }
      } else {
        const vscdbMatchesUser =
          !vscdbEmail ||
          !currentEmail ||
          vscdbEmail.trim().toLowerCase() === currentEmail.trim().toLowerCase();
        if (!vscdbMatchesUser && (!expectedLower || currentEmail!.trim().toLowerCase() !== expectedLower)) {
          conflict = {
            primaryEmail: currentEmail!.trim(),
            vscdbEmail: vscdbEmail!.trim(),
          };
        } else if (vscdbMatchesUser && !extractedToken.project_id && entProjectId) {
          extractedToken.project_id = entProjectId;
        }
      }
    }
    break;
  }

  return { token: extractedToken, email: extractedEmail, ...(conflict ? { conflict } : {}) };
}
