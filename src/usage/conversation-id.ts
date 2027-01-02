import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { resolveCanonicalSessionGroupKey } from './aggregate-identity.js';

export type UsageConversationSortBy = 'cost' | 'tokens' | 'requests' | 'recent';
export type UsageConversationSourceKind = 'ide' | 'cli' | 'ssh';

const PUBLIC_CONVERSATION_ID_RE = /^[0-9a-f]{12}$/;
const EXACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_UUID_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|pb)$/i;
const EMBEDDED_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export interface ConversationIdentityLike {
  env_kind?: unknown;
  env_id?: unknown;
  env_label?: unknown;
  environment_kind?: unknown;
  environment_id?: unknown;
  environment_label?: unknown;
  trajectory_id?: unknown;
  source_id?: unknown;
  db_file?: unknown;
  event_key?: unknown;
  timestamp_seconds?: unknown;
  model?: unknown;
  total_tokens?: unknown;
}

export function normalizeConversationSortBy(raw: unknown): UsageConversationSortBy {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'tokens' || s === 'requests' || s === 'recent' || s === 'cost') return s;
  return 'cost';
}

export function normalizePublicConversationIdFilter(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  return PUBLIC_CONVERSATION_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function resolveConversationSourceKind(ev: ConversationIdentityLike): UsageConversationSourceKind {
  const rawEnvKind = String(ev.env_kind ?? ev.environment_kind ?? '')
    .trim()
    .toLowerCase();
  const rawEnvId = String(ev.env_id ?? ev.environment_id ?? '')
    .trim()
    .toLowerCase();
  if (rawEnvKind === 'ssh' || rawEnvId.startsWith('ssh:')) return 'ssh';
  const rawSource = String(ev.source_id ?? '')
    .trim()
    .toLowerCase();
  if (rawSource.includes('antigravity-cli')) return 'cli';
  return 'ide';
}

/**
 * 提取本机 IDE 会话的标准 conversation_id UUID（供只读元数据查表与子智能体父子归并使用）。
 * 优先取 `db_file`（`<conversation_id>.db`/`.pb`），因为官方 `conversation_summaries.db` 以它为主键，
 * 而 `trajectory_id` 在 Antigravity 中是另一套独立内部 UUID；仅在缺少 UUID 文件名时才回退 `source_id`/`trajectory_id`。
 * SSH 远端与 agy CLI 会话返回 null。
 */
export function extractLocalConversationUuid(ev: ConversationIdentityLike): string | null {
  if (resolveConversationSourceKind(ev) !== 'ide') return null;
  const dbRaw = typeof ev.db_file === 'string' ? ev.db_file.trim() : '';
  if (dbRaw) {
    const dbBase = dbRaw.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
    const dbMatch = dbBase.match(SESSION_UUID_DB_RE);
    if (dbMatch?.[1]) return dbMatch[1];
  }
  const src = typeof ev.source_id === 'string' ? ev.source_id.trim() : '';
  if (src) {
    const srcMatch = src.match(EMBEDDED_UUID_RE);
    if (srcMatch?.[1]) return srcMatch[1].toLowerCase();
  }
  const tid = typeof ev.trajectory_id === 'string' ? ev.trajectory_id.trim().toLowerCase() : '';
  if (EXACT_UUID_RE.test(tid)) return tid;
  return null;
}

const MAX_HASH_CACHE_ENTRIES = 16_384;
const CONVERSATION_HASH_CACHE = new Map<string, string>();

function sha256ConversationIdCached(hashInput: string): string {
  const hit = CONVERSATION_HASH_CACHE.get(hashInput);
  if (hit !== undefined) {
    // Refresh LRU recency
    CONVERSATION_HASH_CACHE.delete(hashInput);
    CONVERSATION_HASH_CACHE.set(hashInput, hit);
    return hit;
  }
  const id = createHash('sha256').update(hashInput).digest('hex').slice(0, 12);
  if (CONVERSATION_HASH_CACHE.size >= MAX_HASH_CACHE_ENTRIES) {
    const oldest = CONVERSATION_HASH_CACHE.keys().next().value;
    if (oldest !== undefined) CONVERSATION_HASH_CACHE.delete(oldest);
  }
  CONVERSATION_HASH_CACHE.set(hashInput, id);
  return id;
}

export function derivePublicConversationIdForRootUuid(rootUuid: string): string {
  return sha256ConversationIdCached(`gb-conv-v1\0group\0local\0uuid:${rootUuid}`);
}

export function derivePublicConversationIdForGroupKey(groupKey: string): string {
  return sha256ConversationIdCached(`gb-conv-v1\0group\0${groupKey}`);
}

/**
 * 派生 Zero-PII 匿名会话短 ID（12 位 hex）。
 * 绝不暴露原始路径、db_file、source_id 或 trajectory_id。
 * 传入 `parentMap` 时，本机子智能体与父对话统一派生到父对话 ID，实现列表聚合与点击下钻口径 1:1 一致。
 */
export function derivePublicConversationId(
  ev: ConversationIdentityLike,
  parentMap?: ReadonlyMap<string, string>,
): string {
  const localUuid = extractLocalConversationUuid(ev);
  if (localUuid) {
    const rootUuid = parentMap?.get(localUuid) ?? localUuid;
    return derivePublicConversationIdForRootUuid(rootUuid);
  }
  const groupKey = resolveCanonicalSessionGroupKey({
    env_kind: ev.env_kind ?? ev.environment_kind,
    env_id: ev.env_id ?? ev.environment_id,
    env_label: ev.env_label ?? ev.environment_label,
    trajectory_id: ev.trajectory_id,
    source_id: ev.source_id,
    db_file: ev.db_file,
  });
  if (groupKey) {
    return sha256ConversationIdCached(`gb-conv-v1\0group\0${groupKey}`);
  }
  const anonSeed = `anon\0${String(ev.event_key ?? '')}\0${String(ev.timestamp_seconds ?? 0)}\0${String(ev.model ?? '')}\0${String(ev.total_tokens ?? 0)}`;
  return createHash('sha256').update(`gb-conv-v1\0${anonSeed}`).digest('hex').slice(0, 12);
}

export function derivePublicConversationIdFromPayloadJson(
  rawPayload: unknown,
  eventKey: unknown,
  parentMap?: ReadonlyMap<string, string>,
): string {
  if (typeof rawPayload !== 'string' || !rawPayload) return '';
  try {
    const parsed = JSON.parse(rawPayload) as Record<string, unknown>;
    return derivePublicConversationId(
      {
        environment_kind: parsed.environment_kind,
        environment_id: parsed.environment_id,
        environment_label: parsed.environment_label,
        trajectory_id: parsed.trajectory_id,
        source_id: parsed.source_id,
        db_file: parsed.db_file,
        event_key: parsed.event_key ?? eventKey,
        timestamp_seconds: parsed.timestamp_seconds,
        model: parsed.model,
        total_tokens: parsed.total_tokens,
      },
      parentMap,
    );
  } catch {
    return '';
  }
}

export function registerConversationIdFunctions(db: DatabaseSync, parentMap?: ReadonlyMap<string, string>): void {
  const rowIdentityCache = new Map<string, string | null>();
  const MAX_ROW_IDENTITY_CACHE = 16_384;
  db.function(
    'gb_conv_id',
    { deterministic: false },
    (
      envKind: unknown,
      envId: unknown,
      envLabel: unknown,
      trajId: unknown,
      sourceId: unknown,
      dbFile: unknown,
      evKey: unknown,
      ts: unknown,
      model: unknown,
      totalTok: unknown,
    ) => {
      const hasSessionFields = Boolean(dbFile || sourceId || trajId);
      if (hasSessionFields) {
        const cacheKey = `${String(envKind ?? '')}\0${String(envId ?? '')}\0${String(envLabel ?? '')}\0${String(trajId ?? '')}\0${String(sourceId ?? '')}\0${String(dbFile ?? '')}`;
        const hit = rowIdentityCache.get(cacheKey);
        if (hit !== undefined) {
          // Refresh LRU recency
          rowIdentityCache.delete(cacheKey);
          rowIdentityCache.set(cacheKey, hit);
          if (hit !== null) return hit;
        } else {
          const identity = {
            env_kind: envKind,
            env_id: envId,
            env_label: envLabel,
            trajectory_id: trajId,
            source_id: sourceId,
            db_file: dbFile,
          };
          const localUuid = extractLocalConversationUuid(identity);
          let resolved: string | null = null;
          if (localUuid) {
            const rootUuid = parentMap?.get(localUuid) ?? localUuid;
            resolved = derivePublicConversationIdForRootUuid(rootUuid);
          } else {
            const groupKey = resolveCanonicalSessionGroupKey(identity);
            if (groupKey) {
              resolved = sha256ConversationIdCached(`gb-conv-v1\0group\0${groupKey}`);
            }
          }
          if (rowIdentityCache.size >= MAX_ROW_IDENTITY_CACHE) {
            const oldest = rowIdentityCache.keys().next().value;
            if (oldest !== undefined) rowIdentityCache.delete(oldest);
          }
          rowIdentityCache.set(cacheKey, resolved);
          if (resolved !== null) return resolved;
        }
      }
      return derivePublicConversationId(
        {
          env_kind: envKind,
          env_id: envId,
          env_label: envLabel,
          trajectory_id: trajId,
          source_id: sourceId,
          db_file: dbFile,
          event_key: evKey,
          timestamp_seconds: ts,
          model,
          total_tokens: totalTok,
        },
        parentMap,
      );
    },
  );
  db.function('gb_conv_id_payload', { deterministic: false }, (payload: unknown, evKey: unknown) =>
    derivePublicConversationIdFromPayloadJson(payload, evKey, parentMap),
  );
}
