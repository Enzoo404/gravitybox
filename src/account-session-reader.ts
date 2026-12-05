import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { ApplicationTarget } from './application-target.js';
import { ProtobufReader } from './protobuf.js';
import { decodeTopicRow } from './account-state.js';
import {
  SystemKeychainAdapter,
  decodeKeychainOauthPayload,
  type KeychainAdapter,
} from './account-keychain.js';
import {
  defaultAntigravityProfileDir,
  defaultAppSupportDir,
  defaultGravityBoxStateDir,
  pathsEqual,
} from './platform/index.js';
import {
  extractTopicDataString,
  readAntigravityStateDb,
} from './account-probe.js';
import type { TokenData } from './account-quota.js';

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

export function parseExplicitExpiryTimestamp(rawExpiryTs: unknown, rawExpiryIso: unknown): number | undefined {
  if (typeof rawExpiryTs === 'number' && Number.isFinite(rawExpiryTs) && rawExpiryTs > 0) {
    return rawExpiryTs > 1e11 ? Math.floor(rawExpiryTs / 1000) : Math.floor(rawExpiryTs);
  }
  if (typeof rawExpiryTs === 'string' && /^\d+(\.\d+)?$/.test(rawExpiryTs.trim())) {
    const num = Number(rawExpiryTs.trim());
    if (Number.isFinite(num) && num > 0) {
      return num > 1e11 ? Math.floor(num / 1000) : Math.floor(num);
    }
  }
  if (typeof rawExpiryIso === 'string' && rawExpiryIso.trim()) {
    const ms = Date.parse(rawExpiryIso.trim());
    if (Number.isFinite(ms) && ms > 0) {
      return Math.floor(ms / 1000);
    }
  }
  return undefined;
}

export function buildExtractedOAuthToken(rawToken: any, fallbackEmail: string | null): { token: TokenData; email: string | null } {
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
  const email = rawToken.email || fallbackEmail || null;
  return {
    token: {
      access_token: accessToken,
      refresh_token: rawToken.refresh_token,
      expires_in: rawToken.expires_in ?? (expiryTs > nowSec ? expiryTs - nowSec : 0),
      expiry_timestamp: expiryTs,
      token_type: rawToken.token_type || 'Bearer',
      email,
      project_id: rawToken.project_id || null,
      is_gcp_tos: Boolean(rawToken.is_gcp_tos),
      id_token: rawToken.id_token || null,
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

export async function readLocalSessionCredentialsFromHost(
  host: LocalSessionReaderHost,
  options?: ReadLocalSessionCredentialsOptions
): Promise<{ token: TokenData | null; email: string | null }> {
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

  const readSessionToken = async () => {
    if (!allowHostSessionFiles) return;
    const candidates = [
      join(homeDir, '.gemini', 'jetski-standalone-oauth-token'),
      join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    ];
    for (const p of candidates) {
      try {
        const raw = await readFile(p, 'utf8');
        const json = JSON.parse(raw);
        const t = json.token || json;
        if (t?.refresh_token) {
          const parsed = buildExtractedOAuthToken(t, json.id_token_email || null);
          extractedToken = parsed.token;
          extractedEmail = parsed.email;
          return;
        }
      } catch {}
    }
  };

  // 1. 若在沙箱目录下，优先读取沙箱 session 文件，避免越界读取宿主真实 Keychain
  if (isSandboxHome) {
    await readSessionToken();
  }

  // 2. Keychain 优先读取 (显式传入 keychain 或非沙箱模式)
  if (!extractedToken && allowHostKeychain) {
    const keychain = options?.keychain ?? new SystemKeychainAdapter();
    try {
      const pass = await keychain.readPassword('gemini', 'antigravity');
      const raw = decodeKeychainOauthPayload(pass);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.token?.refresh_token) {
          const extracted = buildExtractedOAuthToken(parsed.token, parsed.id_token_email || null);
          extractedToken = extracted.token;
          extractedEmail = extracted.email;
        }
      }
    } catch {}
  }

  // 3. 检查本地 session 文件 (非沙箱模式回退)
  if (!extractedToken) {
    await readSessionToken();
  }

  // 4. 检查 state.vscdb：在非沙箱模式下始终核对以防旧 Keychain 掩盖较新会话，在沙箱模式下仅读取显式指定的目标配置目录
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

  for (const vscdbPath of candidateVscdbPaths) {
    const stateRows = await readAntigravityStateDb(vscdbPath, [
      'antigravityUnifiedStateSync.oauthToken',
      'antigravityUnifiedStateSync.userStatus',
      'antigravityUnifiedStateSync.enterprisePreferences',
    ]);
    if (stateRows.size === 0) continue;
    const oauthRawB64 = extractTopicDataString(stateRows.get('antigravityUnifiedStateSync.oauthToken'));
    const userStatusB64 = extractTopicDataString(stateRows.get('antigravityUnifiedStateSync.userStatus'));
    const entPrefB64 = extractTopicDataString(stateRows.get('antigravityUnifiedStateSync.enterprisePreferences'));
    let entProjectId: string | null = null;
    if (entPrefB64) {
      try {
        const entBuf = decodeTopicRow(entPrefB64, 'enterpriseGcpProjectId');
        if (entBuf) {
          entProjectId = ProtobufReader.findString(entBuf, 3) || null;
        }
      } catch {}
    }

    let vscdbEmail: string | null = null;
    if (userStatusB64) {
      try {
        const userBuf = decodeTopicRow(userStatusB64, 'userStatusSentinelKey');
        if (userBuf) {
          const email = ProtobufReader.findString(userBuf, 7);
          if (email) vscdbEmail = email;
        }
      } catch {}
    }

    let vscdbToken: TokenData | null = null;
    if (oauthRawB64) {
      try {
        const payloadBuf = decodeTopicRow(oauthRawB64, 'oauthTokenInfoSentinelKey');
        if (payloadBuf) {
          const accessToken = ProtobufReader.findString(payloadBuf, 1) || '';
          const refreshToken = ProtobufReader.findString(payloadBuf, 3) || '';
          const idToken = ProtobufReader.findString(payloadBuf, 5) || null;
          const gcpTosFlag = ProtobufReader.findVarint(payloadBuf, 6);
          const nowSec = Math.floor(Date.now() / 1000);
          let expirySec = accessToken ? nowSec + 3600 : 0;
          const timeBuf = ProtobufReader.findField(payloadBuf, 4);
          if (timeBuf) {
            const sec = ProtobufReader.findVarint(timeBuf, 1);
            if (sec !== null && sec >= 0) expirySec = sec;
          }
          if (refreshToken) {
            vscdbToken = {
              access_token: accessToken,
              refresh_token: refreshToken,
              expires_in: Math.max(0, expirySec - nowSec),
              expiry_timestamp: expirySec,
              token_type: 'Bearer',
              email: vscdbEmail,
              project_id: entProjectId,
              is_gcp_tos: Boolean(gcpTosFlag && gcpTosFlag > 0),
              id_token: idToken,
            };
          }
        }
      } catch {}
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
        if (vscdbMatchesUser && !extractedToken.project_id && entProjectId) {
          extractedToken.project_id = entProjectId;
        }
      }
    }
    break;
  }

  return { token: extractedToken, email: extractedEmail };
}
