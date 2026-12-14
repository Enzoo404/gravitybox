/**
 * Strongly-typed IPC command envelope and safe field extraction helpers.
 * Runtime wire format is unchanged: every command payload is a JSON object with a string `command`.
 */

export type IpcCommandPayload = Record<string, unknown> & {
  command: string;
  id?: unknown;
  requestId?: unknown;
  idempotencyKey?: unknown;
  authToken?: unknown;
};

export function optString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function optTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function optBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function optStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((item): item is string => typeof item === 'string') ? value : undefined;
}

export function optRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
