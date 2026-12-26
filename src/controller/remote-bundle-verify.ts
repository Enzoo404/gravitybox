import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isValidExecutionContextId, type CDP } from '../cdp.js';
import { bt } from '../i18n.js';

const MAX_BUNDLE_BYTES = 20_000_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

/**
 * 仅从本机回环拉取 `/main.js` 字节流并流式计算 SHA-256（不缓存源码、不解析文案）。
 */
export async function fetchLocalBundleSha256(origin: string, timeoutMs = 8_000): Promise<string> {
  const url = new URL('/main.js', origin);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !isLoopbackHost(url.hostname)) {
    throw new Error(bt('cdp.eval_failed'));
  }
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finishResolve = (hash: string) => {
      if (settled) return;
      settled = true;
      resolve(hash);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = transport.get(
      url,
      {
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          finishReject(new Error(`HTTP ${status}`));
          return;
        }
        const hash = createHash('sha256');
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_BUNDLE_BYTES) {
            req.destroy(new Error('bundle_size_exceeded'));
            return;
          }
          hash.update(chunk);
        });
        res.on('end', () => finishResolve(hash.digest('hex').toLowerCase()));
        res.on('error', (err) => finishReject(err));
      },
    );
    req.on('timeout', () => req.destroy(new Error('bundle_fetch_timeout')));
    req.on('error', (err) => finishReject(err));
  });
}

/**
 * 通过 CDP Isolated World 同源缓存计算远端 `/main.js` SHA-256，零重复跨网流量，不传源码回主进程。
 */
export async function fetchRemoteBundleHashViaCdp(
  cdp: Pick<CDP, 'evaluate'>,
  contextId: number,
): Promise<{ hash: string; bytes: number; origin?: string }> {
  if (!isValidExecutionContextId(contextId)) {
    throw new Error(bt('cdp.eval_failed'));
  }
  const res = (await cdp.evaluate(
    `(async () => {
      const ac = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ac ? setTimeout(() => ac.abort(), 16000) : null;
      try {
        const currentOrigin = typeof location !== 'undefined' && typeof location.origin === 'string' ? location.origin : '';
        const resp = await fetch('/main.js', { cache: 'force-cache', ...(ac ? { signal: ac.signal } : {}) });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const buf = await resp.arrayBuffer();
        if (buf.byteLength > ${MAX_BUNDLE_BYTES}) throw new Error('bundle_size_exceeded');
        const digest = await crypto.subtle.digest('SHA-256', buf);
        const hash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
        return { hash, bytes: buf.byteLength, origin: currentOrigin };
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    })()`,
    contextId,
    { timeoutMs: 18_000 },
  )) as { hash?: unknown; bytes?: unknown; origin?: unknown } | null | undefined;
  if (!res || typeof res.hash !== 'string' || !SHA256_HEX_RE.test(res.hash)) {
    throw new Error(bt('cdp.eval_failed'));
  }
  return {
    hash: res.hash.toLowerCase(),
    bytes: Number(res.bytes) || 0,
    ...(typeof res.origin === 'string' && res.origin ? { origin: res.origin } : {}),
  };
}

export interface RemoteBundleVerifierDeps {
  getLocalOrigins: () => string[];
  getLocalCdpSessions?: () => Array<{ origin: string; cdp: Pick<CDP, 'evaluate'>; contextId: number }>;
  getCachedLocalBundleSha?: () => string | undefined;
  setCachedLocalBundleSha?: (sha: string | undefined) => void;
  knownBundleHashes?: ReadonlySet<string>;
  fetchLocalSha?: (origin: string) => Promise<string>;
  fetchRemoteHash?: (cdp: Pick<CDP, 'evaluate'>, contextId: number) => Promise<{ hash: string; bytes: number; origin?: string }>;
}

/**
 * 轻量 SSH 远端窗口防伪哈希校验器：
 * 无 `main.log` 端口佐证（`verifiedBy === 'process'`）时，严格比对远端 `/main.js` SHA-256
 * 与本机已验证 Antigravity 窗口的 `/main.js` SHA-256（绝不回退至可伪造的明文子串启发式）。
 */
export class RemoteBundleVerifier {
  private readonly localShaByOrigin = new Map<string, string>();
  private readonly inflightLocalSha = new Map<string, Promise<string | undefined>>();

  constructor(private readonly deps: RemoteBundleVerifierDeps) {}

  private async resolveLocalBundleSha(): Promise<string | undefined> {
    const existing = this.deps.getCachedLocalBundleSha?.();
    if (existing && SHA256_HEX_RE.test(existing)) return existing.toLowerCase();
    const origins = this.deps.getLocalOrigins();
    for (const origin of origins) {
      const cached = this.localShaByOrigin.get(origin);
      if (cached) return cached;
      let task = this.inflightLocalSha.get(origin);
      if (!task) {
        const fetcher = this.deps.fetchLocalSha ?? fetchLocalBundleSha256;
        const cdpFetcher = this.deps.fetchRemoteHash ?? fetchRemoteBundleHashViaCdp;
        const localCdpMatch = this.deps.getLocalCdpSessions?.().find((s) => s.origin === origin);
        task = fetcher(origin)
          .catch(async (err) => {
            // 兼容 2.33–2.39 自签回环 HTTPS：不放宽 Node TLS 校验，直接经本机已验证窗口的 CDP 隔离世界同源计算哈希
            if (localCdpMatch && isValidExecutionContextId(localCdpMatch.contextId)) {
              const res = await cdpFetcher(localCdpMatch.cdp, localCdpMatch.contextId);
              return res.hash;
            }
            throw err;
          })
          .then((sha) => {
            const normalized = sha.toLowerCase();
            if (SHA256_HEX_RE.test(normalized)) {
              this.localShaByOrigin.set(origin, normalized);
              this.deps.setCachedLocalBundleSha?.(normalized);
              return normalized;
            }
            return undefined;
          })
          .catch(() => undefined)
          .finally(() => {
            this.inflightLocalSha.delete(origin);
          });
        this.inflightLocalSha.set(origin, task);
      }
      const resolved = await task;
      if (resolved) return resolved;
    }
    return undefined;
  }

  public async verifyRemoteBundleHash(
    cdp: Pick<CDP, 'evaluate'>,
    contextId: number,
    expectedOrigin?: string,
  ): Promise<boolean> {
    try {
      const remoteFetcher = this.deps.fetchRemoteHash ?? fetchRemoteBundleHashViaCdp;
      const remoteBundle = await remoteFetcher(cdp, contextId);
      if (expectedOrigin && remoteBundle.origin && remoteBundle.origin !== expectedOrigin) {
        return false;
      }
      const remoteHash = remoteBundle.hash.toLowerCase();
      if (this.deps.knownBundleHashes?.has(remoteHash)) {
        return true;
      }
      const localSha = await this.resolveLocalBundleSha();
      return Boolean(localSha && remoteHash === localSha);
    } catch {
      return false;
    }
  }

  public clear(): void {
    this.localShaByOrigin.clear();
    this.inflightLocalSha.clear();
    this.deps.setCachedLocalBundleSha?.(undefined);
  }
}
