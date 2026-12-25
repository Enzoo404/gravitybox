import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { sanitizeError } from '../files.js';
import { bt } from '../i18n.js';
import type { IpcHandlerContext } from '../ipc/context.js';
import type { IpcCommandPayload } from '../ipc/protocol.js';
import {
  dispatchConcurrentReadCommand,
  dispatchSerializedWriteCommand,
  isConcurrentReadCommand,
  isFastLaneReadCommand,
  tryHandleSyncSystemCommand,
} from '../ipc/router.js';
import { sanitizeErrorMessage } from '../ipc/utils.js';
import { IdempotencyStore, canonicalPayload } from '../ipc-idempotency.js';
import {
  cleanupIpcEndpoint,
  cleanupIpcSession,
  finalizeIpcEndpointAfterListen,
  isWindows,
  prepareIpcEndpointForListen,
  prepareWindowsIpcForListen,
  resolveIpcEndpoint,
  verifyIpcAuthToken,
  writeIpcSession,
  type WindowsIpcSession,
} from '../platform/index.js';

export const PERSISTABLE_IDEMPOTENCY_COMMANDS = new Set<string>([
  'account_upsert',
  'account_rename',
  'account_reorder',
  'account_delete',
  'account_switch',
  'account_switch_rollback',
  'account_recovery_clear',
  'account_import_json',
  'account_import_local_scan',
  'auto_switch_set',
  'language_set',
  'proxy_set',
  'privacy_mask_set',
  'maintenance_clear',
  'maintenance_smart_clear',
  'maintenance_restore',
]);

export interface PreparedIpcTransport {
  socketPath: string;
  windowsIpcSession: WindowsIpcSession | null;
  cleanupIpc: () => Promise<void>;
}

export async function prepareIpcTransport(stateDir: string): Promise<PreparedIpcTransport> {
  let windowsIpcSession: WindowsIpcSession | null = null;
  let socketPath = resolveIpcEndpoint(stateDir);
  if (isWindows()) {
    windowsIpcSession = await prepareWindowsIpcForListen(stateDir);
    socketPath = windowsIpcSession.pipeName;
  } else {
    await prepareIpcEndpointForListen(socketPath);
  }
  const cleanupIpc = async () => {
    if (windowsIpcSession) {
      await cleanupIpcSession(stateDir, process.pid).catch(() => {});
    } else {
      await cleanupIpcEndpoint(socketPath).catch(() => {});
    }
  };
  return { socketPath, windowsIpcSession, cleanupIpc };
}

export interface IpcServerHandle {
  server: Server;
  awaitCommandChain: () => Promise<void>;
  listen: () => Promise<void>;
}

export function createIpcServer(deps: {
  stateDir: string;
  transport: PreparedIpcTransport;
  ipcCtx: IpcHandlerContext;
  isStopping: () => boolean;
}): IpcServerHandle {
  const { stateDir, transport, ipcCtx, isStopping } = deps;
  const { socketPath, windowsIpcSession } = transport;

  const idempotencyStore = new IdempotencyStore({
    persistPath: join(stateDir, 'ipc-idempotency-cache.json'),
  });
  let commandChain = Promise.resolve();
  const MAX_CONCURRENT_READS = 16;
  const MAX_FAST_LANE_READS = 8;
  const FIRST_LINE_WALL_TIMEOUT_MS = 10_000;
  let activeConcurrentReads = 0;
  let activeFastLaneReads = 0;

  const server = createServer(client => {
    const connAbort = new AbortController();
    let handled = false;
    let firstLineTimer: ReturnType<typeof setTimeout> | undefined;
    const clearFirstLineTimer = () => {
      if (firstLineTimer) {
        clearTimeout(firstLineTimer);
        firstLineTimer = undefined;
      }
    };
    const abortConnection = () => {
      clearFirstLineTimer();
      if (!connAbort.signal.aborted) connAbort.abort();
    };
    // 首行请求接收前采用 10s 绝对墙钟超时 + 10s 空闲超时，防止慢速滴流长期占满 maxConnections；
    // 解析出合法指令后再切换至 120s 长操作超时。
    firstLineTimer = setTimeout(() => {
      if (!handled) {
        abortConnection();
        client.destroy();
      }
    }, FIRST_LINE_WALL_TIMEOUT_MS);
    firstLineTimer.unref?.();
    client.setTimeout(FIRST_LINE_WALL_TIMEOUT_MS, () => {
      abortConnection();
      client.destroy();
    });
    client.on('close', abortConnection);

    const chunks: Buffer[] = [];
    let received = 0;
    let parsed: IpcCommandPayload | undefined;
    let idempotencyToken: symbol | undefined;

    const reply = (value: unknown, onFlushed?: () => void) => {
      if (idempotencyToken !== undefined) {
        const token = idempotencyToken;
        idempotencyToken = undefined;
        const key = String(parsed?.idempotencyKey);
        if (value && typeof value === 'object' && (value as { ok?: unknown }).ok === false) {
          idempotencyStore.fail(key, value, token);
        } else {
          const allowDiskPersist = typeof parsed?.command === 'string' && PERSISTABLE_IDEMPOTENCY_COMMANDS.has(parsed.command);
          idempotencyStore.complete(key, value, token, { persist: allowDiskPersist });
        }
      }
      if (client.destroyed) {
        onFlushed?.();
        return;
      }
      const valueObj = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
      const withId: Record<string, unknown> =
        parsed?.id !== undefined && typeof value === 'object' && value !== null
          ? { id: parsed.id, ...valueObj, ...(parsed.requestId !== undefined ? { requestId: parsed.requestId } : {}) }
          : { ...valueObj, ...(parsed?.requestId !== undefined ? { requestId: parsed.requestId } : {}) };
      client.end(JSON.stringify(withId) + '\n', onFlushed);
    };

    client.on('error', abortConnection);
    client.on('data', rawChunk => {
      if (handled) return;
      const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk;
      received += chunk.length;
      if (received > 4_000_000) {
        chunks.length = 0;
        handled = true;
        clearFirstLineTimer();
        reply({ ok: false, error: bt('main.request_too_large') });
        return;
      }
      const nlIndex = chunk.indexOf(0x0a);
      if (nlIndex === -1) {
        chunks.push(chunk);
        return;
      }
      if (nlIndex > 0) chunks.push(chunk.subarray(0, nlIndex));
      const line = Buffer.concat(chunks).toString('utf8');
      chunks.length = 0;
      handled = true;
      clearFirstLineTimer();
      client.setTimeout(120_000, () => {
        abortConnection();
        client.destroy();
      });
      let rawParsed: unknown;
      try {
        rawParsed = JSON.parse(line);
      } catch {
        reply({ ok: false, error: bt('main.request_invalid_format') });
        return;
      }
      if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
        reply({ ok: false, error: bt('main.request_invalid_format') });
        return;
      }
      const payload = rawParsed as IpcCommandPayload;
      parsed = payload;
      if (windowsIpcSession && !verifyIpcAuthToken(payload.authToken, windowsIpcSession.authToken)) {
        reply({ ok: false, error: bt('main.socket_mismatch') });
        return;
      }
      const command = payload.command;
      if (isStopping() && command !== 'stop') {
        reply({ ok: false, error: bt('main.assistant_not_running') });
        return;
      }
      if (payload.idempotencyKey) {
        if (typeof payload.idempotencyKey !== 'string' || payload.idempotencyKey.length > 256) {
          reply({ ok: false, error: bt('main.idempotency_invalid') });
          return;
        }
        let fingerprint: string;
        try {
          fingerprint = createHash('sha256').update(JSON.stringify(canonicalPayload(payload))).digest('hex');
        } catch {
          reply({ ok: false, error: bt('main.request_invalid_format') });
          return;
        }
        const reservation = idempotencyStore.reserveWithToken(
          payload.idempotencyKey,
          fingerprint,
          reply,
          { ok: false, error: bt('main.request_timeout') }
        );
        if (reservation.state === 'waiting') return;
        if (reservation.state !== 'owner') {
          reply({
            ok: false,
            error: reservation.state === 'conflict' ? bt('main.idempotency_conflict') : bt('main.too_many_requests'),
          });
          return;
        }
        idempotencyToken = reservation.token;
      }
      if (tryHandleSyncSystemCommand(command, payload, reply, ipcCtx)) {
        return;
      }
      if (command === 'stop') {
        ipcCtx.tasks.cancel();
      }
      // 只读及自管理锁的配额刷新命令直接并发响应，不阻塞在全局写锁 commandChain 队列后；
      // 轻量只读 `status`/`account_list` 享有独立快车道槽位，避免被重型聚合/外联占满。
      if (isConcurrentReadCommand(command, payload)) {
        const fastLane = isFastLaneReadCommand(command);
        if (fastLane) {
          if (activeFastLaneReads >= MAX_FAST_LANE_READS) {
            reply({ ok: false, error: bt('main.too_many_requests') });
            return;
          }
          activeFastLaneReads += 1;
        } else {
          if (activeConcurrentReads >= MAX_CONCURRENT_READS) {
            reply({ ok: false, error: bt('main.too_many_requests') });
            return;
          }
          activeConcurrentReads += 1;
        }
        const readCtx = { ...ipcCtx, signal: connAbort.signal };
        (async () => {
          try {
            const handledRead = await dispatchConcurrentReadCommand(command, payload, reply, readCtx);
            if (!handledRead) {
              reply({ ok: false, error: bt('main.unknown_command') });
            }
          } catch (error) {
            reply({ ok: false, error: sanitizeErrorMessage(error) });
          } finally {
            if (fastLane) {
              activeFastLaneReads = Math.max(0, activeFastLaneReads - 1);
            } else {
              activeConcurrentReads = Math.max(0, activeConcurrentReads - 1);
            }
            if (idempotencyToken !== undefined) {
              reply({ ok: false, error: connAbort.signal.aborted ? 'aborted' : bt('main.request_timeout') });
            }
          }
        })();
        return;
      }
      commandChain = commandChain.catch(() => {}).then(async () => {
        try {
          if (isStopping() && command !== 'stop') {
            reply({ ok: false, error: bt('main.assistant_not_running') });
            return;
          }
          const outcome = await dispatchSerializedWriteCommand(command, payload, reply, ipcCtx);
          if (outcome === 'replied') return;
          if (outcome === 'unhandled') throw new Error(bt('main.unknown_command'));
          await ipcCtx.awaitWriteChain();
          reply({ ok: true, status: ipcCtx.controller.snapshot() });
        } catch (error) {
          reply({ ok: false, error: sanitizeErrorMessage(error) });
        } finally {
          if (idempotencyToken !== undefined) {
            reply({ ok: false, error: connAbort.signal.aborted ? 'aborted' : bt('main.request_timeout') });
          }
        }
      });
    });
  });

  server.maxConnections = 64;

  const listen = async (): Promise<void> => {
    if (isWindows()) {
      await new Promise<void>((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolveListen);
      });
    } else {
      const previousUmask = process.umask(0o177);
      try {
        await new Promise<void>((resolveListen, reject) => {
          server.once('error', reject);
          server.listen(socketPath, resolveListen);
        });
      } finally {
        process.umask(previousUmask);
      }
    }
    server.on('error', error => {
      console.error(`[GravityBox] ${sanitizeError(error?.message ?? bt('main.uncaught_exception'))}`);
    });
    if (windowsIpcSession) {
      await writeIpcSession(stateDir, windowsIpcSession);
    } else {
      await finalizeIpcEndpointAfterListen(socketPath);
    }
  };

  return {
    server,
    awaitCommandChain: async () => {
      await commandChain.catch(() => {});
    },
    listen,
  };
}
