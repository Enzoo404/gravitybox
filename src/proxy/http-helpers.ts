import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { safeDecodeComponent, unbracketHost } from './url.js';

export const MAX_REDIRECT_HOPS = 5;
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PROXY_TIMEOUT_MS = 30_000;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export function getAbortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

export function headersToRecord(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  const h = new Headers(initHeaders);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers).some(k => k.toLowerCase() === target);
}

export function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      delete headers[key];
    }
  }
}

export async function serializeRequestBody(
  body: BodyInit | null | undefined,
  headers: Record<string, string>,
): Promise<Buffer | null> {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  if (body instanceof URLSearchParams) {
    if (!hasHeaderCaseInsensitive(headers, 'content-type')) {
      headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
    }
    return Buffer.from(body.toString(), 'utf8');
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  if (typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const chunks: Buffer[] = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  }
  throw new TypeError('Unsupported request body type for proxied fetch');
}

export function buildProxyAuthHeader(proxyUrl: URL): string | null {
  if (!proxyUrl.username && !proxyUrl.password) return null;
  const decodedUser = safeDecodeComponent(proxyUrl.username);
  const decodedPass = safeDecodeComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${decodedUser}:${decodedPass}`).toString('base64')}`;
}

export function buildWebResponse(
  finalUrl: URL,
  res: http.IncomingMessage,
  bodyBuffer: Buffer,
): Response {
  const status = res.statusCode ?? 200;
  const statusText = res.statusMessage ?? '';
  const webHeaders = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        webHeaders.append(key, item);
      }
    } else {
      webHeaders.append(key, value);
    }
  }
  const responseBody = NULL_BODY_STATUSES.has(status) ? null : new Uint8Array(bodyBuffer);
  const response = new Response(responseBody, {
    status,
    statusText,
    headers: webHeaders,
  });
  Object.defineProperty(response, 'url', {
    value: finalUrl.href,
    enumerable: true,
    configurable: true,
  });
  return response;
}

export function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export async function openConnectTunnel(
  proxyUrl: URL,
  targetUrl: URL,
  signal: AbortSignal | undefined,
  tlsCa?: string | Buffer | Array<string | Buffer>,
  timeoutMs: number = DEFAULT_PROXY_TIMEOUT_MS,
): Promise<tls.TLSSocket> {
  if (signal?.aborted) {
    throw getAbortReason(signal);
  }

  const targetPort = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 443;
  const rawHost = targetUrl.hostname;
  const unbracketedHost = unbracketHost(rawHost);
  const connectAuthority = `${rawHost}:${targetPort}`;

  const proxyPort = proxyUrl.port
    ? Number.parseInt(proxyUrl.port, 10)
    : proxyUrl.protocol === 'https:'
      ? 443
      : 80;
  const proxyHost = unbracketHost(proxyUrl.hostname);

  const connectHeaders: Record<string, string> = {
    Host: connectAuthority,
    'Proxy-Connection': 'Keep-Alive',
  };
  const proxyAuth = buildProxyAuthHeader(proxyUrl);
  if (proxyAuth) {
    connectHeaders['Proxy-Authorization'] = proxyAuth;
  }

  return await new Promise<tls.TLSSocket>((resolveSocket, rejectSocket) => {
    let settled = false;
    let connectReq: http.ClientRequest | null = null;
    let tunnelSocket: net.Socket | null = null;
    let tlsSocket: tls.TLSSocket | null = null;

    let onTlsSecureConnect: (() => void) | null = null;
    let onTlsError: ((err: Error) => void) | null = null;
    let onTlsClose: (() => void) | null = null;

    const cleanupSignal = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const cleanupTlsHandshakeListeners = () => {
      if (!tlsSocket) return;
      if (onTlsSecureConnect) tlsSocket.off('secureConnect', onTlsSecureConnect);
      if (onTlsError) tlsSocket.off('error', onTlsError);
      if (onTlsClose) tlsSocket.off('close', onTlsClose);
      onTlsSecureConnect = null;
      onTlsError = null;
      onTlsClose = null;
    };
    const onTimeout = () => {
      finishReject(new Error(`Proxy CONNECT tunnel timed out after ${timeoutMs}ms`));
    };
    let wallTimer: NodeJS.Timeout | undefined;
    const cleanupTimeout = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = undefined;
      }
      connectReq?.setTimeout(0);
      connectReq?.off('timeout', onTimeout);
      tunnelSocket?.setTimeout(0);
      tunnelSocket?.off('timeout', onTimeout);
      tlsSocket?.setTimeout(0);
      tlsSocket?.off('timeout', onTimeout);
    };
    const finishResolve = (sock: tls.TLSSocket) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      cleanupTimeout();
      cleanupTlsHandshakeListeners();
      // Keep a fallback 'error' listener across the Promise handoff and post-close window
      // so asynchronous TCP RST / TLS alerts never crash the process with uncaught 'error'.
      sock.on('error', () => {});
      resolveSocket(sock);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      cleanupTimeout();
      cleanupTlsHandshakeListeners();
      tlsSocket?.on('error', () => {});
      tunnelSocket?.on('error', () => {});
      tlsSocket?.destroy();
      tunnelSocket?.destroy();
      connectReq?.socket?.destroy();
      connectReq?.destroy();
      rejectSocket(err);
    };

    const transport = proxyUrl.protocol === 'https:' ? https : http;
    connectReq = transport.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: connectAuthority,
      headers: connectHeaders,
      agent: false,
      ...(proxyUrl.protocol === 'https:' && tlsCa ? { ca: tlsCa } : {}),
    });

    const onAbort = () => {
      finishReject(getAbortReason(signal!));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    wallTimer = setTimeout(onTimeout, timeoutMs);
    wallTimer.unref?.();
    connectReq.setTimeout(timeoutMs, onTimeout);
    connectReq.on('error', err => finishReject(err));
    connectReq.once('close', () => {
      if (!settled && !tunnelSocket) {
        finishReject(new Error('Proxy CONNECT connection closed before response'));
      }
    });

    connectReq.on('connect', (proxyRes, socket, head) => {
      tunnelSocket = socket;
      connectReq?.setTimeout(0);
      connectReq?.off('timeout', onTimeout);
      socket.setTimeout(0);
      if (signal?.aborted) {
        finishReject(getAbortReason(signal));
        return;
      }
      if (proxyRes.statusCode !== 200) {
        finishReject(new Error(`Proxy CONNECT failed with HTTP ${proxyRes.statusCode ?? 'unknown'}`));
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }

      const servername = net.isIP(unbracketedHost) === 0 ? unbracketedHost : undefined;
      tlsSocket = tls.connect({
        socket,
        servername,
        rejectUnauthorized: true,
        ...(tlsCa ? { ca: tlsCa } : {}),
      });

      tlsSocket.setTimeout(timeoutMs, onTimeout);
      onTlsSecureConnect = () => {
        if (signal?.aborted) {
          finishReject(getAbortReason(signal));
          return;
        }
        finishResolve(tlsSocket!);
      };
      onTlsError = (err: Error) => finishReject(err);
      onTlsClose = () => {
        if (!settled) {
          finishReject(new Error('TLS handshake over proxy tunnel closed unexpectedly'));
        }
      };
      tlsSocket.once('secureConnect', onTlsSecureConnect);
      tlsSocket.once('error', onTlsError);
      tlsSocket.once('close', onTlsClose);
    });

    connectReq.end();
  });
}
