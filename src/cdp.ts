import { EventEmitter } from 'node:events';
import { bt } from './i18n.js';

export function assertLoopback(raw: string, protocols: string[] = ['ws:']): URL {
  const url = new URL(raw);
  if (!protocols.includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) {
    throw new Error(bt('cdp.loopback_only'));
  }
  return url;
}

export function isValidExecutionContextId(contextId: unknown): contextId is number {
  return typeof contextId === 'number' && Number.isSafeInteger(contextId) && contextId > 0;
}

export type CdpRecord = Record<string, unknown>;

export interface CdpProtocolError extends Error {
  cdpCode?: number;
  cdpMessage?: string;
}

export function isStaleCdpContextError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as CdpProtocolError;
  if (e.name === 'StaleExecutionContextError') return true;
  const diag = typeof e.cdpMessage === 'string' && e.cdpMessage.length > 0 ? e.cdpMessage : e.message;
  if (/Execution context was destroyed|Cannot find context with specified id/i.test(String(diag ?? ''))) {
    return true;
  }
  return false;
}

export class CDP extends EventEmitter {
  private socket?: WebSocket;
  private cancelConnect?: () => void;
  private sequence = 0;
  private pending = new Map<number, { resolve: (result: CdpRecord) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  constructor(readonly url: string) { super(); assertLoopback(url); }
  async connect(): Promise<void> {
    const socket = this.socket = new WebSocket(this.url);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (this.cancelConnect === abortHandshake) this.cancelConnect = undefined;
          fn();
        }
      };
      const abortHandshake = () => done(() => {
        try { socket.close(); } catch {}
        reject(new Error(bt('cdp.connection_closed')));
      });
      this.cancelConnect = abortHandshake;
      const timer = setTimeout(() => done(() => { try { socket.close(); } catch {} reject(new Error(bt('cdp.connect_timeout'))); }), 4000);
      timer.unref?.();
      socket.addEventListener('open', () => done(resolve), { once: true });
      socket.addEventListener('error', () => done(() => reject(new Error(bt('cdp.connect_failed')))), { once: true });
      socket.addEventListener('close', () => done(() => reject(new Error(bt('cdp.connection_closed')))), { once: true });
    });
    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (typeof message.id === 'number') {
          const waiter = this.pending.get(message.id);
          if (!waiter) return;
          this.pending.delete(message.id); clearTimeout(waiter.timer);
          if (message.error) {
            const cdpErr: CdpProtocolError = new Error(bt('cdp.request_failed', { code: message.error.code }));
            if (typeof message.error.code === 'number') cdpErr.cdpCode = message.error.code;
            if (typeof message.error.message === 'string') cdpErr.cdpMessage = message.error.message;
            waiter.reject(cdpErr);
          } else waiter.resolve(message.result ?? {});
        } else if (message.method) this.emit(message.method, message.params ?? {});
      } catch { this.emit('protocolWarning'); }
    });
    socket.addEventListener('close', () => {
      this.rejectAll(); this.emit('disconnected');
    });
    socket.addEventListener('error', () => this.emit('transportWarning'));
  }
  send<T extends CdpRecord = CdpRecord>(method: string, params: object = {}, timeoutMs = 6000): Promise<T> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error(bt('cdp.connection_closed')));
    const effectiveTimeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : 6000;
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(bt('cdp.request_timeout'))); }, effectiveTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: (res) => resolve(res as T), reject, timer });
      try { this.socket!.send(JSON.stringify({ id, method, params })); }
      catch { this.pending.delete(id); clearTimeout(timer); reject(new Error(bt('cdp.send_failed'))); }
    });
  }
  async evaluate<T = CdpRecord>(expression: string, contextId?: number, options?: { timeoutMs?: number }): Promise<T> {
    const params: Record<string, unknown> = { expression, returnByValue: true, awaitPromise: true };
    if (arguments.length >= 2) {
      if (!isValidExecutionContextId(contextId)) {
        throw new Error(bt('cdp.connection_closed'));
      }
      params.contextId = contextId;
    }
    const result = await this.send<{ exceptionDetails?: unknown; result?: { value?: T } }>('Runtime.evaluate', params, options?.timeoutMs);
    if (result.exceptionDetails) throw new Error(bt('cdp.eval_failed'));
    return result.result?.value as T;
  }
  async evaluateIsolated<T = CdpRecord>(expression: string, contextId: number, options?: { timeoutMs?: number }): Promise<T> {
    if (!isValidExecutionContextId(contextId)) {
      throw new Error(bt('cdp.connection_closed'));
    }
    return this.evaluate<T>(expression, contextId, options);
  }
  private rejectAll() {
    for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error(bt('cdp.connection_closed'))); }
    this.pending.clear();
  }
  close() { this.cancelConnect?.(); this.rejectAll(); try { this.socket?.close(); } catch {} this.removeAllListeners(); }
}
