import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isOwnedByCurrentUser } from './platform/index.js';

export interface IdempotencyStoreOptions {
  resultTtlMs?: number;
  inFlightTimeoutMs?: number;
  maxInFlightHoldMs?: number;
  maxEntries?: number;
  /** Max serialized bytes per persisted entry (default 64 KiB). */
  maxEntryBytes?: number;
  /** Max total serialized bytes for the persisted cache file (default 1 MiB). */
  maxTotalBytes?: number;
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
  result?: unknown;
  persistable?: boolean;
  waiters: ((result: unknown) => void)[];
  timer?: ReturnType<typeof setTimeout>;
}

export class IdempotencyStore {
  private map = new Map<string, IdempotencyEntry>();
  private readonly resultTtlMs: number;
  private readonly inFlightTimeoutMs: number;
  private readonly maxInFlightHoldMs: number;
  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;
  private readonly maxTotalBytes: number;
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
    this.maxEntryBytes = Math.max(256, options.maxEntryBytes ?? 64 * 1024);
    this.maxTotalBytes = Math.max(this.maxEntryBytes, options.maxTotalBytes ?? 1024 * 1024);
    this.allowStaleOwnerEviction = options.allowStaleOwnerEviction === true;
    this.persistPath = options.persistPath;
    if (this.persistPath) {
      this.hydrateFromDisk();
    }
  }

  private isSafePersistFile(filePath: string): boolean {
    try {
      const parentStat = lstatSync(dirname(filePath));
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory() || !isOwnedByCurrentUser(parentStat)) {
        return false;
      }
      const stat = lstatSync(filePath);
      return stat.isFile() && !stat.isSymbolicLink() && isOwnedByCurrentUser(stat);
    } catch {
      return false;
    }
  }

  private hydrateFromDisk(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    if (!this.isSafePersistFile(this.persistPath)) return;
    let shouldRewrite = false;
    try {
      const parsed = JSON.parse(readFileSync(this.persistPath, 'utf8')) as {
        version?: unknown;
        entries?: Array<{ key?: unknown; at?: unknown; fingerprint?: unknown; result?: unknown }>;
      };
      if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) {
        if (this.isSafePersistFile(this.persistPath)) {
          try { unlinkSync(this.persistPath); } catch {}
        }
        return;
      }
      const now = Date.now();
      for (const item of parsed.entries) {
        if (this.map.size >= this.maxEntries) {
          shouldRewrite = true;
          break;
        }
        if (
          typeof item?.key !== 'string' ||
          !item.key ||
          typeof item.fingerprint !== 'string' ||
          typeof item.at !== 'number' ||
          !Number.isFinite(item.at) ||
          item.result === undefined ||
          now - item.at > this.resultTtlMs
        ) {
          shouldRewrite = true;
          continue;
        }
        this.map.set(item.key, {
          at: item.at,
          fingerprint: item.fingerprint,
          token: Symbol(`idempotency:hydrated:${item.key}`),
          result: item.result,
          persistable: true,
          waiters: [],
        });
      }
      // S10: Immediately scrub expired/dropped bytes from disk on startup instead of leaving stale records behind.
      if (shouldRewrite) {
        this.persistCompletedToDisk();
      }
    } catch {
      // Corrupt or unreadable cache never blocks startup; remove stale unreadable bytes best-effort.
      if (this.isSafePersistFile(this.persistPath)) {
        try { unlinkSync(this.persistPath); } catch {}
      }
    }
  }

  private persistCompletedToDisk(): void {
    if (!this.persistPath) return;
    const now = Date.now();
    const candidates: Array<{ key: string; at: number; fingerprint: string; result: unknown; bytes: number }> = [];
    for (const [key, entry] of this.map) {
      if (entry.persistable === false) continue;
      if (entry.result !== undefined && now - entry.at <= this.resultTtlMs) {
        const serialized = JSON.stringify({ key, at: entry.at, fingerprint: entry.fingerprint, result: entry.result });
        const bytes = Buffer.byteLength(serialized, 'utf8');
        if (bytes <= this.maxEntryBytes) {
          candidates.push({ key, at: entry.at, fingerprint: entry.fingerprint, result: entry.result, bytes });
        }
      }
    }
    if (candidates.length === 0) {
      if (this.isSafePersistFile(this.persistPath)) {
        try { unlinkSync(this.persistPath); } catch {}
      }
      return;
    }
    candidates.sort((a, b) => b.at - a.at);
    const entries: Array<{ key: string; at: number; fingerprint: string; result: unknown }> = [];
    let totalBytes = 32;
    for (const item of candidates) {
      if (totalBytes + item.bytes + 2 > this.maxTotalBytes) continue;
      totalBytes += item.bytes + 2;
      entries.push({ key: item.key, at: item.at, fingerprint: item.fingerprint, result: item.result });
    }
    if (entries.length === 0) {
      if (this.isSafePersistFile(this.persistPath)) {
        try { unlinkSync(this.persistPath); } catch {}
      }
      return;
    }
    const persistPath = this.persistPath;
    if (!persistPath) return;
    let tmp: string | null = null;
    try {
      const parentDir = dirname(persistPath);
      mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      const parentStat = lstatSync(parentDir);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory() || !isOwnedByCurrentUser(parentStat)) return;
      try {
        const destStat = lstatSync(persistPath);
        if (destStat.isSymbolicLink() || !destStat.isFile() || !isOwnedByCurrentUser(destStat)) return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return;
      }
      const tmpPath = `${persistPath}.${randomUUID()}.tmp`;
      tmp = tmpPath;
      writeFileSync(tmpPath, JSON.stringify({ version: 1, entries }), { mode: 0o600, flag: 'wx', flush: true });
      const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          renameSync(tmpPath, persistPath);
          tmp = null;
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (attempt < 4 && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
            try { Atomics.wait(sleepBuf, 0, 0, 15 * (attempt + 1)); } catch {}
            continue;
          }
          throw err;
        }
      }
    } catch {
      if (tmp) {
        try { unlinkSync(tmp); } catch {}
      }
      // Best-effort persistence: never fail an already-completed IPC reply
    }
  }

  reserve(
    key: string,
    fingerprint: string,
    reply: (result: unknown) => void,
    timeoutResult: unknown = { ok: false, error: 'Request timed out' },
  ): IdempotencyReserveState {
    return this.reserveWithToken(key, fingerprint, reply, timeoutResult).state;
  }

  reserveWithToken(
    key: string,
    fingerprint: string,
    reply: (result: unknown) => void,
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

  complete(key: string, result: unknown, ownerToken?: symbol, options?: { persist?: boolean }): boolean {
    const hit = this.map.get(key);
    if (!hit) return false;
    if (ownerToken !== undefined && hit.token !== ownerToken) return false;
    if (hit.timer) {
      clearTimeout(hit.timer);
      hit.timer = undefined;
    }
    hit.result = result;
    hit.persistable = options?.persist !== false;
    hit.at = Date.now();
    if (hit.persistable) {
      this.persistCompletedToDisk();
    }
    for (const reply of hit.waiters.splice(0)) reply(result);
    return true;
  }

  fail(key: string, result: unknown, ownerToken?: symbol): boolean {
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
const MAX_CANONICAL_PAYLOAD_DEPTH = 64;

export function canonicalPayload(value: unknown, topLevel = true, depth = 0): unknown {
  if (depth > MAX_CANONICAL_PAYLOAD_DEPTH) {
    throw new RangeError('IPC payload nesting depth exceeded');
  }
  if (Array.isArray(value)) return value.map(item => canonicalPayload(item, false, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record)
    .filter(key => !topLevel || !['requestId', 'idempotencyKey', 'authToken'].includes(key))
    .sort().map(key => [key, canonicalPayload(record[key], false, depth + 1)]));
}
