import { mapCortexStepStatusToNumeric } from '../hud/cortex-status.js';

export { mapCortexStepStatusToNumeric };

/**
 * Antigravity Connect JSON RPC 协议基础编解码与 Cortex 枚举归一化。
 */

export const SUBAGENT_TOOL_NAME_SET = new Set([
  'invoke_subagent',
  'default_api:invoke_subagent',
  'browser_subagent',
  'start_subagent',
  'spawn_subagent',
]);

export function normalizeTokenInt(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
    }
  }
  return 0;
}

export function normalizePositiveInt(raw: unknown): number | undefined {
  const val = normalizeTokenInt(raw);
  return val > 0 ? val : undefined;
}

export function normalizeModelEnum(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) && n > 0 ? n : undefined;
    }
    const placeholderMatch = trimmed.match(/^MODEL_PLACEHOLDER_M(\d+)$/i);
    if (placeholderMatch?.[1]) {
      const n = 1000 + Number(placeholderMatch[1]);
      return Number.isSafeInteger(n) && n > 1000 ? n : undefined;
    }
  }
  return undefined;
}

/**
 * 解析 Connect JSON Duration 字段（支持 `"2.487s"`、数值秒或 `{ seconds, nanos }`）。
 */
export function parseConnectDurationSeconds(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^(-?\d+(?:\.\d+)?)\s*s$/i);
    if (!m) return null;
    const val = Number(m[1]);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as { seconds?: unknown; nanos?: unknown };
    const secRaw = typeof rec.seconds === 'string' ? Number(rec.seconds) : Number(rec.seconds ?? 0);
    const nanosRaw = typeof rec.nanos === 'string' ? Number(rec.nanos) : Number(rec.nanos ?? 0);
    if (!Number.isFinite(secRaw) || !Number.isFinite(nanosRaw)) return null;
    const total = secRaw + nanosRaw / 1e9;
    return Number.isFinite(total) && total >= 0 ? total : null;
  }
  return null;
}

/**
 * 解析 Connect JSON Timestamp 字段（支持 RFC3339 字符串、Unix 秒/毫秒数或 `{ seconds, nanos }`）。
 */
export function parseConnectTimestampSeconds(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw > 1e12 ? raw / 1000 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? ms / 1000 : null;
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as { seconds?: unknown; nanos?: unknown };
    const secRaw = typeof rec.seconds === 'string' ? Number(rec.seconds) : Number(rec.seconds ?? 0);
    const nanosRaw = typeof rec.nanos === 'string' ? Number(rec.nanos) : Number(rec.nanos ?? 0);
    if (!Number.isFinite(secRaw) || !Number.isFinite(nanosRaw)) return null;
    const total = secRaw + nanosRaw / 1e9;
    return Number.isFinite(total) && total > 0 ? total : null;
  }
  return null;
}

/**
 * 将 CortexStepType 枚举字符串或数字转换为内部数值 stepType。
 */
export function mapCortexStepTypeToNumeric(rawType: unknown): number {
  if (typeof rawType === 'number') {
    return Number.isSafeInteger(rawType) && rawType >= 0 ? rawType : 16;
  }
  if (typeof rawType !== 'string') return 81;
  const cleaned = rawType.trim().toUpperCase().replace(/^CORTEX_STEP_TYPE_/, '');
  if (!cleaned || cleaned === 'UNSPECIFIED') return 0;
  if (cleaned === 'USER_INPUT') return 14;
  if (cleaned === 'PLANNER_RESPONSE') return 15;
  if (cleaned === 'CHECKPOINT') return 23;
  if (cleaned === 'DONE' || cleaned === 'FINISH' || cleaned === 'NOTIFY_USER' || cleaned === 'EPHEMERAL_MESSAGE') return 2;
  if (
    cleaned === 'INVOKE_SUBAGENT' ||
    cleaned === 'SUBAGENT' ||
    cleaned === 'BROWSER_SUBAGENT' ||
    cleaned === 'START_SUBAGENT' ||
    cleaned === 'SPAWN_SUBAGENT'
  ) {
    return 127;
  }
  if (
    cleaned === 'GENERIC' ||
    cleaned === 'HANDOFF' ||
    cleaned === 'TRANSPARENT_HANDOFF' ||
    cleaned === 'SYSTEM_MESSAGE' ||
    cleaned === 'ERROR_MESSAGE' ||
    cleaned === 'CONVERSATION_HISTORY' ||
    cleaned === 'KNOWLEDGE_ARTIFACTS' ||
    cleaned === 'INITIALIZATION'
  ) {
    return 81;
  }
  return 16;
}

export function isPlannerStepType(rawType: unknown): boolean {
  return mapCortexStepTypeToNumeric(rawType) === 15;
}
