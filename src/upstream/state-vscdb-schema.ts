import { ProtobufReader as Reader, ProtobufWriter as Writer } from '../protobuf.js';
import { bt } from '../i18n.js';

/**
 * Antigravity 官方本地持久化存储（state.vscdb / ItemTable + Topic Protobuf）防腐契约层。
 *
 * 将全部依赖官方 `state.vscdb` 键名、Topic Sentinel 名称与 Protobuf 字段编号的读写逻辑
 * 收拢于此；上游调整存储格式时仅需更新本文件与对应单测。
 */

export const ANTIGRAVITY_VSCDB_KEYS = Object.freeze({
  OAUTH_TOKEN: 'antigravityUnifiedStateSync.oauthToken',
  USER_STATUS: 'antigravityUnifiedStateSync.userStatus',
  AGENT_MANAGER_INIT_STATE: 'jetskiStateSync.agentManagerInitState',
  ENTERPRISE_PREFERENCES: 'antigravityUnifiedStateSync.enterprisePreferences',
  ONBOARDING: 'antigravityOnboarding',
  AUTH_STATUS: 'antigravityAuthStatus',
} as const);

export const ANTIGRAVITY_SWITCH_VSCDB_KEYS = Object.freeze([
  ANTIGRAVITY_VSCDB_KEYS.OAUTH_TOKEN,
  ANTIGRAVITY_VSCDB_KEYS.USER_STATUS,
  ANTIGRAVITY_VSCDB_KEYS.AGENT_MANAGER_INIT_STATE,
  ANTIGRAVITY_VSCDB_KEYS.ENTERPRISE_PREFERENCES,
  ANTIGRAVITY_VSCDB_KEYS.ONBOARDING,
] as const);

export const ANTIGRAVITY_SESSION_READ_VSCDB_KEYS = Object.freeze([
  ANTIGRAVITY_VSCDB_KEYS.OAUTH_TOKEN,
  ANTIGRAVITY_VSCDB_KEYS.USER_STATUS,
  ANTIGRAVITY_VSCDB_KEYS.ENTERPRISE_PREFERENCES,
] as const);

export const ANTIGRAVITY_DESKTOP_EMAIL_VSCDB_KEYS = Object.freeze([
  ANTIGRAVITY_VSCDB_KEYS.USER_STATUS,
  ANTIGRAVITY_VSCDB_KEYS.AUTH_STATUS,
] as const);

export const ANTIGRAVITY_NON_SENSITIVE_VSCDB_KEYS: ReadonlySet<string> = new Set<string>([
  ANTIGRAVITY_VSCDB_KEYS.ONBOARDING,
]);

export const ANTIGRAVITY_TOPIC_SENTINELS = Object.freeze({
  USER_STATUS: 'userStatusSentinelKey',
  OAUTH_TOKEN_INFO: 'oauthTokenInfoSentinelKey',
  ENTERPRISE_GCP_PROJECT_ID: 'enterpriseGcpProjectId',
} as const);

export const ANTIGRAVITY_ALL_TOPIC_SENTINELS = Object.freeze([
  ANTIGRAVITY_TOPIC_SENTINELS.USER_STATUS,
  ANTIGRAVITY_TOPIC_SENTINELS.OAUTH_TOKEN_INFO,
  ANTIGRAVITY_TOPIC_SENTINELS.ENTERPRISE_GCP_PROJECT_ID,
] as const);

export const ANTIGRAVITY_VSCDB_PROTO_FIELDS = Object.freeze({
  OAUTH_TOKEN: Object.freeze({
    ACCESS_TOKEN: 1,
    TOKEN_TYPE: 2,
    REFRESH_TOKEN: 3,
    EXPIRY: 4,
    ID_TOKEN: 5,
    IS_GCP_TOS: 6,
  }),
  TIMESTAMP: Object.freeze({
    SECONDS: 1,
    NANOS: 2,
  }),
  USER_STATUS: Object.freeze({
    DISPLAY_NAME: 3,
    EMAIL: 7,
  }),
  ENTERPRISE_PREFERENCES: Object.freeze({
    PROJECT_ID: 3,
  }),
} as const);

export function extractTopicDataString(rawValue: string | undefined): string {
  if (!rawValue) return '';
  try {
    const parsed = JSON.parse(rawValue);
    return typeof parsed?.data === 'string' ? parsed.data : rawValue;
  } catch {
    return rawValue;
  }
}

function parseTopicValue(value: string | undefined): { wrapper?: Record<string, unknown>; encoded: string } {
  let wrapper: Record<string, unknown> | undefined;
  let encoded = value || '';
  if (encoded.startsWith('{')) {
    wrapper = JSON.parse(encoded);
    if (typeof wrapper?.data !== 'string') throw new Error(bt('account_state.err.invalid_format'));
    encoded = wrapper.data;
  }
  if (encoded && !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new Error(bt('account_state.err.invalid_format'));
  return { wrapper, encoded };
}

function filterTopicEntries(encoded: string, sentinel: string): Buffer[] {
  const data = Buffer.from(encoded, 'base64'), keep: Buffer[] = [];
  let offset = 0;
  while (offset < data.length) {
    const start = offset, tag = Reader.readVarint(data, offset);
    if (!tag) throw new Error(bt('account_state.err.incomplete'));
    const [field, pos] = tag;
    let content: Buffer | undefined;
    if ((field & 7) === 2) {
      const size = Reader.readVarint(data, pos);
      if (!size || !Number.isSafeInteger(size[0]) || size[0] < 0 || size[1] + size[0] > data.length) {
        throw new Error(bt('account_state.err.incomplete'));
      }
      offset = size[1] + size[0]; content = data.subarray(size[1], offset);
    } else if ((field & 7) === 0) {
      const v = Reader.readVarint(data, pos); if (!v) throw new Error(bt('account_state.err.incomplete')); offset = v[1];
    } else if ((field & 7) === 1) offset = pos + 8;
    else if ((field & 7) === 5) offset = pos + 4;
    else throw new Error(bt('account_state.err.invalid_format'));
    if (offset > data.length) throw new Error(bt('account_state.err.incomplete'));
    if (!(field === 10 && content && Reader.findString(content, 1) === sentinel)) keep.push(data.subarray(start, offset));
  }
  return keep;
}

export function replaceTopicRow(value: string | undefined, sentinel: string, payload: Buffer): string {
  const { wrapper, encoded } = parseTopicValue(value);
  const keep = filterTopicEntries(encoded, sentinel);
  const row = Writer.encodeString(1, payload.toString('base64'));
  keep.push(Writer.encodeLengthDelimited(1, Buffer.concat([Writer.encodeString(1, sentinel), Writer.encodeLengthDelimited(2, row)])));
  const result = Buffer.concat(keep).toString('base64');
  return wrapper ? JSON.stringify({ ...wrapper, data: result }) : result;
}

export function removeTopicRow(value: string | undefined, sentinel: string): string | null {
  if (!value) return null;
  const { wrapper, encoded } = parseTopicValue(value);
  if (!encoded) return null;
  const keep = filterTopicEntries(encoded, sentinel);
  if (keep.length === 0) return null;
  const result = Buffer.concat(keep).toString('base64');
  return wrapper ? JSON.stringify({ ...wrapper, data: result }) : result;
}

export function decodeTopicRow(value: string, sentinel: string): Buffer | null {
  let encoded = value;
  if (value.startsWith('{')) encoded = JSON.parse(value).data;
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new Error(bt('account_state.err.invalid_format'));
  const data = Buffer.from(encoded, 'base64');
  let offset = 0;
  while (offset < data.length) {
    const tag = Reader.readVarint(data, offset);
    if (!tag) break;
    const [field, pos] = tag;
    const wireType = field & 7;
    let content: Buffer | undefined;
    if (wireType === 2) {
      const size = Reader.readVarint(data, pos);
      if (!size || !Number.isSafeInteger(size[0]) || size[0] < 0 || size[1] + size[0] > data.length) break;
      offset = size[1] + size[0];
      content = data.subarray(size[1], offset);
    } else if (wireType === 0) {
      const v = Reader.readVarint(data, pos);
      if (!v) break;
      offset = v[1];
    } else if (wireType === 1) {
      offset = pos + 8;
      if (offset > data.length) break;
    } else if (wireType === 5) {
      offset = pos + 4;
      if (offset > data.length) break;
    } else {
      break;
    }
    if (field !== 10 || !content) continue;
    if (Reader.findString(content, 1) !== sentinel) continue;
    const row = Reader.findField(content, 2);
    if (!row) return null;
    const payload = Reader.findString(row, 1);
    if (payload && /^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return Buffer.from(payload, 'base64');
    return row; // Compatibility with the early, directly nested form.
  }
  return null;
}

export interface DecodedVscdbOauthToken {
  accessToken: string;
  refreshToken: string;
  idToken: string | null;
  expirySec: number;
  isGcpTos: boolean;
}

export function encodeOauthTokenTopicPayload(input: {
  accessToken: string;
  refreshToken: string;
  expirySec: number;
  idToken?: string | null;
  isGcpTos: boolean;
}): Buffer {
  const f = ANTIGRAVITY_VSCDB_PROTO_FIELDS.OAUTH_TOKEN;
  const ts = ANTIGRAVITY_VSCDB_PROTO_FIELDS.TIMESTAMP;
  return Buffer.concat([
    Writer.encodeString(f.ACCESS_TOKEN, input.accessToken),
    Writer.encodeString(f.TOKEN_TYPE, 'Bearer'),
    Writer.encodeString(f.REFRESH_TOKEN, input.refreshToken),
    Writer.encodeLengthDelimited(
      f.EXPIRY,
      Buffer.concat([Writer.encodeVarintField(ts.SECONDS, input.expirySec), Writer.encodeVarintField(ts.NANOS, 0)]),
    ),
    ...(input.idToken ? [Writer.encodeString(f.ID_TOKEN, input.idToken)] : []),
    Writer.encodeVarintField(f.IS_GCP_TOS, input.isGcpTos ? 1 : 0),
  ]);
}

export function decodeOauthTokenTopicPayload(
  rawTopicValue: string | undefined,
  nowSec: number = Math.floor(Date.now() / 1000),
): DecodedVscdbOauthToken | null {
  const encoded = extractTopicDataString(rawTopicValue);
  if (!encoded) return null;
  try {
    const payloadBuf = decodeTopicRow(encoded, ANTIGRAVITY_TOPIC_SENTINELS.OAUTH_TOKEN_INFO);
    if (!payloadBuf) return null;
    const f = ANTIGRAVITY_VSCDB_PROTO_FIELDS.OAUTH_TOKEN;
    const ts = ANTIGRAVITY_VSCDB_PROTO_FIELDS.TIMESTAMP;
    const accessToken = Reader.findString(payloadBuf, f.ACCESS_TOKEN) || '';
    const refreshToken = Reader.findString(payloadBuf, f.REFRESH_TOKEN) || '';
    if (!refreshToken) return null;
    const idToken = Reader.findString(payloadBuf, f.ID_TOKEN) || null;
    const gcpTosFlag = Reader.findVarint(payloadBuf, f.IS_GCP_TOS);
    let expirySec = accessToken ? nowSec + 3600 : 0;
    const timeBuf = Reader.findField(payloadBuf, f.EXPIRY);
    if (timeBuf) {
      const sec = Reader.findVarint(timeBuf, ts.SECONDS);
      if (sec !== null && sec >= 0) expirySec = sec;
    }
    return {
      accessToken,
      refreshToken,
      idToken,
      expirySec,
      isGcpTos: Boolean(gcpTosFlag && gcpTosFlag > 0),
    };
  } catch {
    return null;
  }
}

export function encodeUserStatusTopicPayload(input: { displayName: string; email: string }): Buffer {
  const f = ANTIGRAVITY_VSCDB_PROTO_FIELDS.USER_STATUS;
  return Buffer.concat([
    Writer.encodeString(f.DISPLAY_NAME, input.displayName),
    Writer.encodeString(f.EMAIL, input.email),
  ]);
}

export function decodeUserStatusEmail(rawTopicValue: string | undefined): string | null {
  const encoded = extractTopicDataString(rawTopicValue);
  if (!encoded) return null;
  try {
    const buf = decodeTopicRow(encoded, ANTIGRAVITY_TOPIC_SENTINELS.USER_STATUS);
    return buf ? (Reader.findString(buf, ANTIGRAVITY_VSCDB_PROTO_FIELDS.USER_STATUS.EMAIL) || null) : null;
  } catch {
    return null;
  }
}

export function encodeEnterpriseProjectTopicPayload(projectId: string): Buffer {
  return Writer.encodeString(ANTIGRAVITY_VSCDB_PROTO_FIELDS.ENTERPRISE_PREFERENCES.PROJECT_ID, projectId);
}

export function decodeEnterpriseProjectId(rawTopicValue: string | undefined): string | null {
  const encoded = extractTopicDataString(rawTopicValue);
  if (!encoded) return null;
  try {
    const buf = decodeTopicRow(encoded, ANTIGRAVITY_TOPIC_SENTINELS.ENTERPRISE_GCP_PROJECT_ID);
    return buf ? (Reader.findString(buf, ANTIGRAVITY_VSCDB_PROTO_FIELDS.ENTERPRISE_PREFERENCES.PROJECT_ID) || null) : null;
  } catch {
    return null;
  }
}
