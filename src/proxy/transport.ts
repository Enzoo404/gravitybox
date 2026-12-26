import * as http from 'node:http';
import * as https from 'node:https';
import type * as tls from 'node:tls';
import type { ProxyFetchFactoryOptions } from './types.js';
import { unbracketHost } from './url.js';
import { isMandatoryLoopbackHost } from './bypass.js';
import {
  ProxyConfigurationError,
  decideProxyRoute,
  resolveEffectiveProxy,
} from './config.js';
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_PROXY_TIMEOUT_MS,
  MAX_REDIRECT_HOPS,
  buildProxyAuthHeader,
  buildWebResponse,
  deleteHeaderCaseInsensitive,
  getAbortReason,
  hasHeaderCaseInsensitive,
  headersToRecord,
  isRedirectStatus,
  openConnectTunnel,
  serializeRequestBody,
} from './http-helpers.js';
import { downloadFileWithProxy } from './stream-download.js';

export { isRedirectStatus, downloadFileWithProxy };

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
    let wallTimer: NodeJS.Timeout | undefined;
    const cleanupTimeout = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = undefined;
      }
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

    wallTimer = setTimeout(onTimeout, timeoutMs);
    wallTimer.unref?.();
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
    const initialDecision = decideProxyRoute(currentUrl, resolved);
    if (initialDecision.action === 'block') {
      throw new ProxyConfigurationError(initialDecision.code, initialDecision.message);
    }

    const initialIsLoopback = isMandatoryLoopbackHost(unbracketHost(currentUrl.hostname.toLowerCase()));

    let currentMethod = method;
    let currentHeaders = { ...headers };
    let currentBody = await serializeRequestBody(bodyInit, currentHeaders);

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      if (signal?.aborted) {
        throw getAbortReason(signal);
      }

      const hopDecision = decideProxyRoute(currentUrl, resolved);
      if (hopDecision.action === 'block') {
        throw new ProxyConfigurationError(hopDecision.code, hopDecision.message);
      }
      let response: Response;

      if (hopDecision.action === 'direct') {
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
        const proxyUrl = new URL(hopDecision.proxyUrl);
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
        await response.body?.cancel?.().catch(() => {});
        throw new TypeError('Failed to fetch: unexpected redirect');
      }

      const location = response.headers.get('location');
      if (!location) {
        return response;
      }
      await response.body?.cancel?.().catch(() => {});
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new Error(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
      }

      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new TypeError(`Unsupported redirect protocol: ${nextUrl.protocol}`);
      }
      if (currentUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
        throw new TypeError(`Blocked HTTPS to ${nextUrl.protocol} redirect downgrade`);
      }
      const nextHostUnbracketed = unbracketHost(nextUrl.hostname.toLowerCase());
      if (!initialIsLoopback && isMandatoryLoopbackHost(nextHostUnbracketed)) {
        throw new TypeError(`Blocked redirect to loopback host: ${nextUrl.hostname}`);
      }
      if (nextUrl.origin !== currentUrl.origin) {
        if ((response.status === 307 || response.status === 308) && currentBody !== null) {
          throw new TypeError('Blocked cross-origin 307/308 redirect with request body');
        }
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
  if (fetchImpl === globalThis.fetch) {
    return fetchWithProxy;
  }
  return fetchImpl;
}
