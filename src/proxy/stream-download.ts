import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import type * as tls from 'node:tls';
import type {
  ProxyStreamDownloadOptions,
  ProxyStreamDownloadResult,
} from './types.js';
import { unbracketHost } from './url.js';
import { isMandatoryLoopbackHost } from './bypass.js';
import { ProxyConfigurationError, decideProxyRoute, resolveEffectiveProxy } from './config.js';
import {
  DEFAULT_PROXY_TIMEOUT_MS,
  MAX_REDIRECT_HOPS,
  deleteHeaderCaseInsensitive,
  getAbortReason,
  hasHeaderCaseInsensitive,
  isRedirectStatus,
  openConnectTunnel,
} from './http-helpers.js';

const DEFAULT_STREAM_DOWNLOAD_MAX_BYTES = 128 * 1024 * 1024;
const DEFAULT_STREAM_DOWNLOAD_TIMEOUT_MS = 180_000;
const DEFAULT_STREAM_DOWNLOAD_MAX_REDIRECTS = 5;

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
    const hopDecision = decideProxyRoute(targetUrl, resolved);
    if (hopDecision.action === 'block') {
      throw new ProxyConfigurationError(hopDecision.code, hopDecision.message);
    }
    const useProxy = hopDecision.action === 'proxy';
    const hopProxyStr = hopDecision.action === 'proxy' ? hopDecision.proxyUrl : null;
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
        const shouldCleanup = cleanupFile;
        cleanupFile = false;
        const removeLeftover = () => {
          void unlink(destinationPath).catch(() => {});
        };
        if (ws) {
          if (shouldCleanup) {
            if (ws.closed) removeLeftover();
            else ws.once('close', removeLeftover);
          }
          try {
            ws.destroy();
          } catch {}
        } else if (shouldCleanup) {
          removeLeftover();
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
        const ws = createWriteStream(destinationPath, { flags: 'wx', mode: 0o600 });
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
