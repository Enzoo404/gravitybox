import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import type {
  ProxyFetchFactoryOptions,
  ProxyStreamDownloadOptions,
  ProxyStreamDownloadResult,
} from './types.js';
import { safeDecodeComponent, unbracketHost } from './url.js';
import { isMandatoryLoopbackHost, shouldBypassProxy } from './bypass.js';
import { getRuntimeProxyConfig, resolveEffectiveProxy } from './config.js';

const MAX_REDIRECT_HOPS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_PROXY_TIMEOUT_MS = 30_000;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const DEFAULT_STREAM_DOWNLOAD_MAX_BYTES = 128 * 1024 * 1024;
const DEFAULT_STREAM_DOWNLOAD_TIMEOUT_MS = 180_000;
const DEFAULT_STREAM_DOWNLOAD_MAX_REDIRECTS = 5;

function getAbortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

function headersToRecord(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  const h = new Headers(initHeaders);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers).some(k => k.toLowerCase() === target);
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      delete headers[key];
    }
  }
}

async function serializeRequestBody(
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

function buildProxyAuthHeader(proxyUrl: URL): string | null {
  if (!proxyUrl.username && !proxyUrl.password) return null;
  const decodedUser = safeDecodeComponent(proxyUrl.username);
  const decodedPass = safeDecodeComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${decodedUser}:${decodedPass}`).toString('base64')}`;
}

function buildWebResponse(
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

async function openConnectTunnel(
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
    const cleanupTimeout = () => {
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

async function sendSingleProxiedHttpRequest(params: {
  targetUrl: URL;
  proxyUrl: URL;
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
  signal?: AbortSignal;
  tlsCa?: string | Buffer | Array<string | Buffer>;
  maxResponseBytes?: number;
  timeoutMs?: number;
}): Promise<Response> {
  const {
    targetUrl,
    proxyUrl,
    method,
    headers,
    body,
    signal,
    tlsCa,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    timeoutMs = DEFAULT_PROXY_TIMEOUT_MS,
  } = params;
  if (signal?.aborted) {
    throw getAbortReason(signal);
  }

  const reqHeaders: Record<string, string> = { ...headers };
  if (!hasHeaderCaseInsensitive(reqHeaders, 'host')) {
    reqHeaders['Host'] = targetUrl.host;
  }
  if (body !== null && !hasHeaderCaseInsensitive(reqHeaders, 'content-length')) {
    reqHeaders['Content-Length'] = String(body.byteLength);
  }

  const isHttpsTarget = targetUrl.protocol === 'https:';
  let tlsSocket: tls.TLSSocket | null = null;
  if (isHttpsTarget) {
    if (!hasHeaderCaseInsensitive(reqHeaders, 'connection')) {
      reqHeaders['Connection'] = 'close';
    }
    tlsSocket = await openConnectTunnel(proxyUrl, targetUrl, signal, tlsCa, timeoutMs);
    if (tlsSocket.destroyed) {
      throw new Error('Proxied TLS tunnel socket closed before HTTP request');
    }
  } else {
    const proxyAuth = buildProxyAuthHeader(proxyUrl);
    if (proxyAuth && !hasHeaderCaseInsensitive(reqHeaders, 'proxy-authorization')) {
      reqHeaders['Proxy-Authorization'] = proxyAuth;
    }
  }

  const label = isHttpsTarget ? 'HTTPS' : 'HTTP';
  const targetPort = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 443;
  const targetHost = unbracketHost(targetUrl.hostname);
  const proxyPort = proxyUrl.port
    ? Number.parseInt(proxyUrl.port, 10)
    : proxyUrl.protocol === 'https:'
      ? 443
      : 80;
  const proxyHost = unbracketHost(proxyUrl.hostname);

  return await new Promise<Response>((resolveResp, rejectResp) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    const cleanupSignal = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onTimeout = () => {
      finishReject(new Error(`Proxied ${label} request timed out after ${timeoutMs}ms`));
    };
    const onTlsSocketError = (err: Error) => {
      finishReject(err);
    };
    const cleanupTimeout = () => {
      req?.setTimeout(0);
      req?.off('timeout', onTimeout);
      if (tlsSocket) {
        tlsSocket.setTimeout(0);
        tlsSocket.off('timeout', onTimeout);
        tlsSocket.off('error', onTlsSocketError);
      }
    };
    const finishResolve = (value: Response) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      cleanupTimeout();
      resolveResp(value);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      cleanupTimeout();
      req?.destroy();
      tlsSocket?.destroy();
      rejectResp(err);
    };

    const handleResponse = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxResponseBytes) {
          finishReject(new Error(`Proxied ${label} response exceeded maxResponseBytes (${maxResponseBytes} bytes)`));
          return;
        }
        chunks.push(buf);
      });
      res.on('error', err => finishReject(err));
      res.on('close', () => {
        if (!settled && !res.complete) {
          finishReject(new Error(`Proxied ${label} response closed prematurely`));
        }
      });
      res.on('end', () => {
        if (settled) return;
        const bodyBuf = Buffer.concat(chunks, totalBytes);
        tlsSocket?.destroy();
        finishResolve(buildWebResponse(targetUrl, res, bodyBuf));
      });
    };

    if (tlsSocket) {
      tlsSocket.on('error', onTlsSocketError);
      req = http.request(
        {
          host: targetHost,
          port: targetPort,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: reqHeaders,
          // Keep `agent` omitted: Node.js `http.request` constructs a fresh `http.Agent`
          // when `agent: false` is set and ignores custom `createConnection`.
          createConnection: () => tlsSocket!,
        },
        handleResponse,
      );
    } else {
      const transport = proxyUrl.protocol === 'https:' ? https : http;
      req = transport.request(
        {
          host: proxyHost,
          port: proxyPort,
          method,
          path: targetUrl.href,
          headers: reqHeaders,
          agent: false,
          ...(proxyUrl.protocol === 'https:' && tlsCa ? { ca: tlsCa } : {}),
        },
        handleResponse,
      );
    }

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

    req.setTimeout(timeoutMs, onTimeout);
    tlsSocket?.setTimeout(timeoutMs, onTimeout);
    req.on('error', err => finishReject(err));
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Create a zero-dependency proxy-aware fetch function.
 * Production callers should use the exported `fetchWithProxy` (which enforces strict TLS verification).
 */
export function createProxyFetch(options?: ProxyFetchFactoryOptions): typeof globalThis.fetch {
  const getDirectFetch = () => options?.directFetch ?? globalThis.fetch;
  const resolveProxyFn = options?.resolveProxy ?? (() => resolveEffectiveProxy());
  const tlsCa = options?.tlsCa;
  const maxResponseBytes =
    typeof options?.maxResponseBytes === 'number' &&
    Number.isFinite(options.maxResponseBytes) &&
    options.maxResponseBytes > 0
      ? options.maxResponseBytes
      : DEFAULT_MAX_RESPONSE_BYTES;
  const timeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_PROXY_TIMEOUT_MS;

  return async function proxyAwareFetch(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    let rawUrl: string;
    let method: string;
    let headers: Record<string, string>;
    let bodyInit: BodyInit | null | undefined;
    let signal: AbortSignal | undefined;
    let redirectMode: RequestRedirect;

    if (typeof Request !== 'undefined' && input instanceof Request) {
      rawUrl = input.url;
      method = (init?.method ?? input.method ?? 'GET').toUpperCase();
      headers = headersToRecord(init?.headers ?? input.headers);
      bodyInit = init?.body !== undefined ? init.body : (input.body ?? null);
      signal = init?.signal ?? input.signal ?? undefined;
      redirectMode = init?.redirect ?? input.redirect ?? 'follow';
    } else {
      rawUrl = input instanceof URL ? input.href : String(input);
      method = (init?.method ?? 'GET').toUpperCase();
      headers = headersToRecord(init?.headers);
      bodyInit = init?.body;
      signal = init?.signal ?? undefined;
      redirectMode = init?.redirect ?? 'follow';
    }

    let currentUrl: URL;
    try {
      currentUrl = new URL(rawUrl);
    } catch {
      return await getDirectFetch()(input, init);
    }

    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
      return await getDirectFetch()(input, init);
    }

    const withDirectTimeout = (reqInit?: RequestInit, fallbackSignal?: AbortSignal): RequestInit | undefined => {
      const baseSignal = reqInit?.signal ?? fallbackSignal;
      if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return baseSignal && !reqInit?.signal ? { ...(reqInit ?? {}), signal: baseSignal } : reqInit;
      }
      const timeoutSig = AbortSignal.timeout(timeoutMs);
      const mergedSig = baseSignal ? AbortSignal.any([baseSignal, timeoutSig]) : timeoutSig;
      return { ...(reqInit ?? {}), signal: mergedSig };
    };

    const enforceDirectMaxBytes = (resp: Response): Response => {
      if (!Number.isFinite(maxResponseBytes) || maxResponseBytes <= 0) return resp;
      const contentLen = Number(resp.headers.get('content-length') ?? '');
      if (Number.isFinite(contentLen) && contentLen > maxResponseBytes) {
        void resp.body?.cancel?.().catch(() => {});
        throw new Error(`HTTP response exceeds ${maxResponseBytes} bytes`);
      }
      if (!resp.body) return resp;
      let total = 0;
      const reader = resp.body.getReader();
      const limitedBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          total += value.byteLength;
          if (total > maxResponseBytes) {
            void reader.cancel().catch(() => {});
            controller.error(new Error(`HTTP response exceeds ${maxResponseBytes} bytes`));
            return;
          }
          controller.enqueue(value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      const wrapped = new Response(limitedBody, {
        status: resp.status,
        statusText: resp.statusText,
        headers: resp.headers,
      });
      Object.defineProperties(wrapped, {
        url: { value: resp.url, configurable: true },
        redirected: { value: resp.redirected, configurable: true },
      });
      return wrapped;
    };

    const resolved = await resolveProxyFn();
    const initialProxyStr = currentUrl.protocol === 'https:' ? resolved.httpsUrl : resolved.httpUrl;
    if (
      resolved.mode === 'off' ||
      !initialProxyStr ||
      shouldBypassProxy(currentUrl, resolved.exceptions)
    ) {
      return enforceDirectMaxBytes(await getDirectFetch()(input, withDirectTimeout(init, signal)));
    }

    const initialIsLoopback = isMandatoryLoopbackHost(unbracketHost(currentUrl.hostname.toLowerCase()));

    let currentMethod = method;
    let currentHeaders = { ...headers };
    let currentBody = await serializeRequestBody(bodyInit, currentHeaders);

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      if (signal?.aborted) {
        throw getAbortReason(signal);
      }

      const hopProxyStr = currentUrl.protocol === 'https:' ? resolved.httpsUrl : resolved.httpUrl;
      let response: Response;

      if (!hopProxyStr || shouldBypassProxy(currentUrl, resolved.exceptions)) {
        const directInit: RequestInit = {
          method: currentMethod,
          headers: currentHeaders,
          redirect: 'manual',
          ...(signal ? { signal } : {}),
          ...(currentBody !== null ? { body: new Uint8Array(currentBody) } : {}),
        };
        response = enforceDirectMaxBytes(
          await getDirectFetch()(currentUrl.href, withDirectTimeout(directInit, signal)),
        );
      } else {
        const proxyUrl = new URL(hopProxyStr);
        response = await sendSingleProxiedHttpRequest({
          targetUrl: currentUrl,
          proxyUrl,
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          signal,
          tlsCa,
          maxResponseBytes,
          timeoutMs,
        });
      }

      if (!isRedirectStatus(response.status)) {
        return response;
      }

      if (redirectMode === 'manual') {
        return response;
      }
      if (redirectMode === 'error') {
        throw new TypeError('Failed to fetch: unexpected redirect');
      }

      const location = response.headers.get('location');
      if (!location) {
        return response;
      }
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new Error(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
      }

      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new TypeError(`Unsupported redirect protocol: ${nextUrl.protocol}`);
      }
      const nextHostUnbracketed = unbracketHost(nextUrl.hostname.toLowerCase());
      if (!initialIsLoopback && isMandatoryLoopbackHost(nextHostUnbracketed)) {
        throw new TypeError(`Blocked redirect to loopback host: ${nextUrl.hostname}`);
      }
      if (nextUrl.origin !== currentUrl.origin) {
        deleteHeaderCaseInsensitive(currentHeaders, 'authorization');
        deleteHeaderCaseInsensitive(currentHeaders, 'cookie');
        deleteHeaderCaseInsensitive(currentHeaders, 'proxy-authorization');
      }
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = null;
        deleteHeaderCaseInsensitive(currentHeaders, 'content-length');
        deleteHeaderCaseInsensitive(currentHeaders, 'content-type');
      }
      deleteHeaderCaseInsensitive(currentHeaders, 'host');
      currentUrl = nextUrl;
    }

    throw new Error(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
  };
}

export const fetchWithProxy: typeof globalThis.fetch = createProxyFetch();

/**
 * Returns `fetchWithProxy` ONLY when `fetchImpl === globalThis.fetch` AND runtime proxy mode is enabled.
 * Preserves injected test mocks and all `fetchImpl === globalThis.fetch` identity checks in callers.
 */
export function resolveOutboundFetch(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  if (fetchImpl === globalThis.fetch && getRuntimeProxyConfig().mode !== 'off') {
    return fetchWithProxy;
  }
  return fetchImpl;
}

function isAllowedStreamDownloadUrl(
  url: URL,
  allowedHosts: ReadonlySet<string>,
  allowCustomPort: boolean,
): boolean {
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (!allowCustomPort && url.port && url.port !== '443') return false;
  return allowedHosts.has(unbracketHost(url.hostname.toLowerCase()));
}

/**
 * 零依赖代理感知 HTTPS 流式下载：
 * 严格 HTTPS-only、每跳重定向强制域名白名单、跨源剥离敏感头、背压落盘并同步计算 SHA-256，
 * 避免将数十 MB 安装包缓冲到内存中。
 */
export async function downloadFileWithProxy(
  options: ProxyStreamDownloadOptions,
): Promise<ProxyStreamDownloadResult> {
  const {
    destinationPath,
    allowedHosts,
    signal,
    tlsCa,
    onProgress,
    allowCustomPort = false,
  } = options;
  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_STREAM_DOWNLOAD_MAX_BYTES;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_STREAM_DOWNLOAD_TIMEOUT_MS;
  const maxRedirects =
    typeof options.maxRedirects === 'number' && Number.isInteger(options.maxRedirects) && options.maxRedirects >= 0
      ? Math.min(options.maxRedirects, MAX_REDIRECT_HOPS)
      : DEFAULT_STREAM_DOWNLOAD_MAX_REDIRECTS;
  const resolveProxyFn = options.resolveProxy ?? (() => resolveEffectiveProxy());

  let currentUrl: URL;
  try {
    currentUrl = new URL(options.url);
  } catch {
    throw new Error('Invalid download URL');
  }
  if (!isAllowedStreamDownloadUrl(currentUrl, allowedHosts, allowCustomPort)) {
    throw new Error('HTTPS allowlisted download URL required');
  }

  const initialIsLoopback = isMandatoryLoopbackHost(unbracketHost(currentUrl.hostname.toLowerCase()));
  const resolved = await resolveProxyFn();
  const currentHeaders: Record<string, string> = { ...(options.headers ?? {}) };

  const sendHop = async (
    targetUrl: URL,
    headers: Record<string, string>,
  ): Promise<{ redirectLocation?: string; result?: ProxyStreamDownloadResult }> => {
    if (signal?.aborted) {
      throw getAbortReason(signal);
    }
    const hopProxyStr = resolved.mode === 'off' ? null : resolved.httpsUrl;
    const useProxy = Boolean(hopProxyStr && !shouldBypassProxy(targetUrl, resolved.exceptions));
    const reqHeaders: Record<string, string> = { ...headers };
    if (!hasHeaderCaseInsensitive(reqHeaders, 'host')) {
      reqHeaders['Host'] = targetUrl.host;
    }
    if (!hasHeaderCaseInsensitive(reqHeaders, 'connection')) {
      reqHeaders['Connection'] = 'close';
    }

    const targetPort = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 443;
    const targetHost = unbracketHost(targetUrl.hostname.toLowerCase());

    let tlsSocket: tls.TLSSocket | null = null;
    if (useProxy && hopProxyStr) {
      tlsSocket = await openConnectTunnel(
        new URL(hopProxyStr),
        targetUrl,
        signal,
        tlsCa,
        Math.min(timeoutMs, DEFAULT_PROXY_TIMEOUT_MS),
      );
      if (tlsSocket.destroyed) {
        throw new Error('Proxied TLS tunnel socket closed before download request');
      }
    }

    return await new Promise((resolveHop, rejectHop) => {
      let settled = false;
      let req: http.ClientRequest | null = null;
      let writeStream: ReturnType<typeof createWriteStream> | null = null;
      let cleanupFile = false;

      const cleanupListeners = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        req?.setTimeout(0);
        tlsSocket?.setTimeout(0);
      };
      const finishResolve = (value: { redirectLocation?: string; result?: ProxyStreamDownloadResult }) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolveHop(value);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        try {
          req?.destroy();
        } catch {}
        try {
          tlsSocket?.destroy();
        } catch {}
        const ws = writeStream;
        writeStream = null;
        if (ws) {
          try {
            ws.destroy();
          } catch {}
        }
        if (cleanupFile) {
          cleanupFile = false;
          void unlink(destinationPath).catch(() => {});
        }
        rejectHop(err);
      };

      const onAbort = () => finishReject(getAbortReason(signal!));
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const handleResponse = (res: http.IncomingMessage) => {
        const status = res.statusCode ?? 0;
        if (isRedirectStatus(status)) {
          const loc = typeof res.headers.location === 'string' ? res.headers.location.trim() : '';
          res.resume();
          tlsSocket?.destroy();
          if (!loc) {
            finishReject(new Error(`HTTP ${status}`));
            return;
          }
          finishResolve({ redirectLocation: loc });
          return;
        }
        if (status !== 200) {
          res.resume();
          tlsSocket?.destroy();
          const err = new Error(`HTTP ${status}`) as Error & { statusCode?: number };
          err.statusCode = status;
          finishReject(err);
          return;
        }

        const rawContentLength = typeof res.headers['content-length'] === 'string'
          ? res.headers['content-length'].trim()
          : '';
        const declaredTotal = /^\d+$/.test(rawContentLength) ? Number(rawContentLength) : null;
        const totalBytes = declaredTotal !== null && Number.isFinite(declaredTotal) && declaredTotal > 0
          ? declaredTotal
          : null;
        if (totalBytes !== null && totalBytes > maxBytes) {
          res.resume();
          finishReject(new Error('RESPONSE_TOO_LARGE'));
          return;
        }

        cleanupFile = true;
        const ws = createWriteStream(destinationPath, { flags: 'w', mode: 0o600 });
        writeStream = ws;
        const hash = createHash('sha256');
        let bytesWritten = 0;
        let lastProgressAt = 0;
        let lastReportedPct = -1;

        const emitProgress = (force: boolean) => {
          if (!onProgress) return;
          const pct = totalBytes ? Math.max(0, Math.min(100, Math.floor((bytesWritten * 100) / totalBytes))) : null;
          const now = Date.now();
          if (force || (pct !== null && pct !== lastReportedPct) || now - lastProgressAt >= 150) {
            lastProgressAt = now;
            if (pct !== null) lastReportedPct = pct;
            try {
              onProgress({ downloadedBytes: bytesWritten, totalBytes, percent: pct });
            } catch {}
          }
        };

        ws.on('error', err => finishReject(err));
        res.on('error', err => finishReject(err));
        res.on('close', () => {
          if (!settled && !res.complete) {
            finishReject(new Error('Download response closed prematurely'));
          }
        });
        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buf.length === 0) return;
          bytesWritten += buf.length;
          if (bytesWritten > maxBytes) {
            finishReject(new Error('RESPONSE_TOO_LARGE'));
            return;
          }
          hash.update(buf);
          const ok = ws.write(buf);
          emitProgress(false);
          if (!ok) {
            res.pause();
            ws.once('drain', () => {
              if (!settled) res.resume();
            });
          }
        });
        res.on('end', () => {
          if (settled) return;
          if (!res.complete) {
            finishReject(new Error('Download response closed prematurely'));
            return;
          }
          if (totalBytes !== null && bytesWritten !== totalBytes) {
            finishReject(new Error('Download content length mismatch'));
            return;
          }
          emitProgress(true);
          ws.end(() => {
            if (settled) return;
            cleanupFile = false;
            tlsSocket?.destroy();
            finishResolve({
              result: {
                finalUrl: targetUrl.href,
                bytesWritten,
                sha256: hash.digest('hex'),
              },
            });
          });
        });
      };

      if (tlsSocket) {
        tlsSocket.on('error', err => finishReject(err));
        req = http.request(
          {
            host: targetHost,
            port: targetPort,
            method: 'GET',
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: reqHeaders,
            createConnection: () => tlsSocket!,
          },
          handleResponse,
        );
      } else {
        req = https.request(
          {
            host: targetHost,
            port: targetPort,
            method: 'GET',
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: reqHeaders,
            rejectUnauthorized: true,
            agent: false,
            ...(tlsCa ? { ca: tlsCa } : {}),
          },
          handleResponse,
        );
      }

      req.setTimeout(timeoutMs, () => {
        finishReject(new Error(`Download request timed out after ${timeoutMs}ms`));
      });
      tlsSocket?.setTimeout(timeoutMs, () => {
        finishReject(new Error(`Download tunnel timed out after ${timeoutMs}ms`));
      });
      req.on('error', err => finishReject(err));
      req.end();
    });
  };

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const outcome = await sendHop(currentUrl, currentHeaders);
    if (outcome.result) {
      return outcome.result;
    }
    if (hop >= maxRedirects) {
      throw new Error(`Too many redirects (exceeded ${maxRedirects} hops)`);
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(outcome.redirectLocation!, currentUrl);
    } catch {
      throw new Error('Invalid redirect URL');
    }
    if (!isAllowedStreamDownloadUrl(nextUrl, allowedHosts, allowCustomPort)) {
      throw new Error('HTTPS allowlisted redirect required');
    }
    if (!initialIsLoopback && isMandatoryLoopbackHost(unbracketHost(nextUrl.hostname.toLowerCase()))) {
      throw new Error(`Blocked redirect to loopback host: ${nextUrl.hostname}`);
    }
    if (nextUrl.origin !== currentUrl.origin) {
      deleteHeaderCaseInsensitive(currentHeaders, 'authorization');
      deleteHeaderCaseInsensitive(currentHeaders, 'cookie');
      deleteHeaderCaseInsensitive(currentHeaders, 'proxy-authorization');
    }
    deleteHeaderCaseInsensitive(currentHeaders, 'host');
    currentUrl = nextUrl;
  }

  throw new Error(`Too many redirects (exceeded ${maxRedirects} hops)`);
}
