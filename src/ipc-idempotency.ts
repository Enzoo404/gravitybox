import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface IdempotencyStoreOptions {
  resultTtlMs?: number;
  inFlightTimeoutMs?: number;
  maxInFlightHoldMs?: number;
  maxEntries?: number;
  /** Opt-in only: allow evicting an unresolved in-flight owner after maxInFlightHoldMs (default false to prevent dual ownership). */
  allowStaleOwnerEviction?: boolean;
  /** Optional 0600 JSON file path to persist completed results across process restarts within resultTtlMs. */
  persistPath?: string;
}

export type IdempotencyReserveState = 'owner' | 'waiting' | 'conflict' | 'full';

export type IdempotencyReservation =
  | { state: 'owner'; token: symbol }
  | { state: 'waiting' | 'conflict' | 'full' };

interface IdempotencyEntry {
  at: number;
  fingerprint: string;
  token: symbol;
  result?: any;
  waiters: ((result: any) => void)[];
  timer?: ReturnType<typeof setTimeout>;
}

export class IdempotencyStore {
  private map = new Map<string, IdempotencyEntry>();
  private readonly resultTtlMs: number;
  private readonly inFlightTimeoutMs: number;
  private readonly maxInFlightHoldMs: number;
  private readonly maxEntries: number;
  private readonly allowStaleOwnerEviction: boolean;
  private readonly persistPath?: string;

  constructor(options: IdempotencyStoreOptions = {}) {
    this.resultTtlMs = Math.max(1, options.resultTtlMs ?? 60_000);
    this.inFlightTimeoutMs = Math.max(1, options.inFlightTimeoutMs ?? 125_000);
    // P1-06: 分离「客户端等待超时」与「服务端执行所有权」，原操作仍在途时默认绝不驱逐所有权防止同键并发重入
    this.maxInFlightHoldMs = options.maxInFlightHoldMs !== undefined
      ? Math.max(this.inFlightTimeoutMs, options.maxInFlightHoldMs)
      : Math.max(this.inFlightTimeoutMs * 6, 15 * 60_000);
    this.maxEntries = Math.max(1, options.maxEntries ?? 1000);
    this.allowStaleOwnerEviction = options.allowStaleOwnerEviction === true;
    this.persistPath = options.persistPath;
    if (this.persistPath) {
      this.hydrateFromDisk();
    }
  }

  private hydrateFromDisk(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.persistPath, 'utf8')) as {
        version?: unknown;
        entries?: Array<{ key?: unknown; at?: unknown; fingerprint?: unknown; result?: unknown }>;
      };
      if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) return;
      const now = Date.now();
      for (const item of parsed.entries) {
        if (this.map.size >= this.maxEntries) break;
        if (
          typeof item?.key !== 'string' ||
          !item.key ||
          typeof item.fingerprint !== 'string' ||
          typeof item.at !== 'number' ||
          !Number.isFinite(item.at) ||
          item.result === undefined ||
          now - item.at > this.resultTtlMs
        ) {
          continue;
        }
        this.map.set(item.key, {
          at: item.at,
          fingerprint: item.fingerprint,
          token: Symbol(`idempotency:hydrated:${item.key}`),
          result: item.result,
          waiters: [],
        });
      }
    } catch {
      // Corrupt or unreadable cache never blocks startup
    }
  }

  private persistCompletedToDisk(): void {
    if (!this.persistPath) return;
    const now = Date.now();
    const entries: Array<{ key: string; at: number; fingerprint: string; result: unknown }> = [];
    for (const [key, entry] of this.map) {
      if (entry.result !== undefined && now - entry.at <= this.resultTtlMs) {
        entries.push({ key, at: entry.at, fingerprint: entry.fingerprint, result: entry.result });
      }
    }
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true, mode: 0o700 });
      const tmp = `${this.persistPath}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
      renameSync(tmp, this.persistPath);
    } catch {
      // Best-effort persistence: never fail an already-completed IPC reply
    }
  }

  reserve(
    key: string,
    fingerprint: string,
    reply: (result: any) => void,
    timeoutResult: unknown = { ok: false, error: 'Request timed out' },
  ): IdempotencyReserveState {
    return this.reserveWithToken(key, fingerprint, reply, timeoutResult).state;
  }

  reserveWithToken(
    key: string,
    fingerprint: string,
    reply: (result: any) => void,
    timeoutResult: unknown = { ok: false, error: 'Request timed out' },
  ): IdempotencyReservation {
    const now = Date.now();
    for (const [k, v] of this.map) {
      if (v.result !== undefined && now - v.at > this.resultTtlMs) {
        if (v.timer) {
          clearTimeout(v.timer);
          v.timer = undefined;
        }
        this.map.delete(k);
        continue;
      }
      if (v.result === undefined && now - v.at > this.inFlightTimeoutMs) {
        // 先唤醒已挂起的等待者返回超时（P1-45），但绝不因超时驱逐仍在途任务的 owner 所有权（P1-06）
        if (v.waiters.length) {
          for (const waiter of v.waiters.splice(0)) waiter(timeoutResult);
        }
        if (this.allowStaleOwnerEviction && now - v.at > this.maxInFlightHoldMs) {
          if (v.timer) {
            clearTimeout(v.timer);
            v.timer = undefined;
          }
          this.map.delete(k);
        }
      }
    }
    const hit = this.map.get(key);
    if (hit) {
      if (hit.fingerprint !== fingerprint) return { state: 'conflict' };
      if (hit.result !== undefined) {
        reply(hit.result);
      } else if (now - hit.at > this.inFlightTimeoutMs) {
        // 原操作已超时但仍在后台执行：直接向新重试者返回超时/等待，绝不再授予第二个 owner
        reply(timeoutResult);
      } else {
        hit.waiters.push(reply);
      }
      return { state: 'waiting' };
    }
    if (this.map.size >= this.maxEntries) {
      // P1-04: Never evict unexpired completed results before resultTtlMs, otherwise a retry within the
      // promised cache window could gain a second owner token and re-execute side effects.
      for (const [k, v] of this.map) {
        if (v.result !== undefined && now - v.at > this.resultTtlMs) {
          if (v.timer) {
            clearTimeout(v.timer);
            v.timer = undefined;
          }
          this.map.delete(k);
          if (this.map.size < this.maxEntries) break;
        }
      }
      if (this.map.size >= this.maxEntries) return { state: 'full' };
    }
    const token = Symbol(`idempotency:${key}`);
    const entry: IdempotencyEntry = { at: now, fingerprint, token, waiters: [] };
    entry.timer = setTimeout(() => {
      const current = this.map.get(key);
      if (current !== entry || current.result !== undefined) return;
      current.timer = undefined;
      for (const waiter of current.waiters.splice(0)) waiter(timeoutResult);
    }, this.inFlightTimeoutMs);
    entry.timer.unref?.();
    this.map.set(key, entry);
    return { state: 'owner', token };
  }

  complete(key: string, result: any, ownerToken?: symbol): boolean {
    const hit = this.map.get(key);
    if (!hit) return false;
    if (ownerToken !== undefined && hit.token !== ownerToken) return false;
    if (hit.timer) {
      clearTimeout(hit.timer);
      hit.timer = undefined;
    }
    hit.result = result;
    hit.at = Date.now();
    this.persistCompletedToDisk();
    for (const reply of hit.waiters.splice(0)) reply(result);
    return true;
  }

  fail(key: string, result: any, ownerToken?: symbol): boolean {
    const hit = this.map.get(key);
    if (!hit) return false;
    if (ownerToken !== undefined && hit.token !== ownerToken) return false;
    if (hit.timer) {
      clearTimeout(hit.timer);
      hit.timer = undefined;
    }
    this.map.delete(key);
    for (const reply of hit.waiters.splice(0)) reply(result);
    return true;
  }
}
export function canonicalPayload(value: any, topLevel = true): any {
  if (Array.isArray(value)) return value.map(item => canonicalPayload(item, false));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value)
    .filter(key => !topLevel || !['requestId', 'idempotencyKey', 'authToken'].includes(key))
    .sort().map(key => [key, canonicalPayload(value[key], false)]));
}
