import { bt } from './i18n.js';
import { createProxyFetch } from './proxy.js';
import { APP_VERSION } from './version.js';
import { sanitizeErrorMessage } from './ipc/utils.js';

export const GITHUB_LATEST_RELEASE_URL = 'https://api.github.com/repos/Enzoo404/gravitybox/releases/latest';
export const GITHUB_RELEASES_PAGE_URL = 'https://github.com/Enzoo404/gravitybox/releases';

export interface ReleaseUpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string;
  publishedAt: string | null;
  changelog?: string | null;
  windowsAssetAvailable?: boolean;
  error: string | null;
}

function normalizeReleaseVersion(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let cleaned = raw.trim();
  if (/^v/i.test(cleaned)) cleaned = cleaned.slice(1).trim();
  const dashIdx = cleaned.indexOf('-');
  if (dashIdx >= 0) cleaned = cleaned.slice(0, dashIdx);
  return /^\d+(?:\.\d+){1,3}$/.test(cleaned) ? cleaned : '';
}

function isNewerSemver(remoteVer: string, currentVer: string): boolean {
  const r = remoteVer.split('.').map(n => Number.parseInt(n, 10) || 0);
  const c = currentVer.split('.').map(n => Number.parseInt(n, 10) || 0);
  const len = Math.max(r.length, c.length, 3);
  for (let i = 0; i < len; i++) {
    const rv = r[i] ?? 0;
    const cv = c[i] ?? 0;
    if (rv !== cv) return rv > cv;
  }
  return false;
}

function sanitizeHttpsGitHubReleaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') return GITHUB_RELEASES_PAGE_URL;
  const trimmed = raw.trim();
  if (!trimmed) return GITHUB_RELEASES_PAGE_URL;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      (parsed.hostname === 'github.com' || parsed.hostname.endsWith('.github.com'))
    ) {
      return parsed.href;
    }
  } catch {}
  return GITHUB_RELEASES_PAGE_URL;
}

const GITHUB_RELEASE_ALLOWED_HOSTS = new Set(['api.github.com', 'github.com']);
const MAX_RELEASE_CHECK_REDIRECTS = 3;

function isAllowedHttpsGitHubReleaseEndpoint(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    GITHUB_RELEASE_ALLOWED_HOSTS.has(url.hostname.toLowerCase())
  );
}

function isRedirectStatusCode(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

const MAX_RELEASE_RESPONSE_BYTES = 512 * 1024;

async function readJsonResponseWithLimit(response: Response, maxBytes: number): Promise<unknown> {
  const rawContentLength = response.headers?.get?.('content-length');
  if (rawContentLength) {
    const declared = Number(rawContentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      void response.body?.cancel?.().catch(() => {});
      throw new Error('RESPONSE_TOO_LARGE');
    }
  }
  const reader = response.body?.getReader?.();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => {});
          throw new Error('RESPONSE_TOO_LARGE');
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    const merged = Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total);
    return JSON.parse(merged.toString('utf8'));
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error('RESPONSE_TOO_LARGE');
  }
  return JSON.parse(text);
}

/** 受控只读 GitHub Release 更新检查：严格 HTTPS-only、禁止降级重定向、超时 8s、零遥测、自动遵循受控代理配置。 */
export async function checkLatestGitHubRelease(options?: {
  currentVersion?: string;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
}): Promise<ReleaseUpdateCheckResult> {
  const currentVersion = normalizeReleaseVersion(options?.currentVersion ?? APP_VERSION) || APP_VERSION;
  const timeoutMs = Math.max(500, Math.min(8_000, Math.floor(options?.timeoutMs ?? 8_000)));
  const buildFailure = (error: string): ReleaseUpdateCheckResult => ({
    ok: false,
    currentVersion,
    latestVersion: null,
    hasUpdate: false,
    releaseUrl: GITHUB_RELEASES_PAGE_URL,
    publishedAt: null,
    error,
  });

  let currentUrl = new URL(GITHUB_LATEST_RELEASE_URL);
  if (!isAllowedHttpsGitHubReleaseEndpoint(currentUrl)) {
    return buildFailure('HTTPS GitHub endpoint required');
  }
  const fetchFn = options?.fetchImpl ?? createProxyFetch({ timeoutMs, maxResponseBytes: MAX_RELEASE_RESPONSE_BYTES });
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    let response: Response | undefined;
    for (let hop = 0; hop <= MAX_RELEASE_CHECK_REDIRECTS; hop++) {
      response = await fetchFn(currentUrl.href, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'GravityBox',
        },
        signal,
      });

      if (response.url) {
        let finalUrl: URL;
        try {
          finalUrl = new URL(response.url);
        } catch {
          void response.body?.cancel?.().catch(() => {});
          return buildFailure('HTTPS GitHub endpoint required');
        }
        if (!isAllowedHttpsGitHubReleaseEndpoint(finalUrl)) {
          void response.body?.cancel?.().catch(() => {});
          return buildFailure('HTTPS GitHub endpoint required');
        }
      }

      if (!isRedirectStatusCode(response.status)) {
        break;
      }

      const location = response.headers.get('location')?.trim() ?? '';
      void response.body?.cancel?.().catch(() => {});
      if (!location) {
        return buildFailure(`HTTP ${response.status}`);
      }
      if (hop >= MAX_RELEASE_CHECK_REDIRECTS) {
        return buildFailure('Too many redirects');
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        return buildFailure('Invalid redirect URL');
      }
      if (!isAllowedHttpsGitHubReleaseEndpoint(nextUrl)) {
        return buildFailure('HTTPS GitHub redirect required');
      }
      currentUrl = nextUrl;
    }

    if (!response) {
      return buildFailure('Too many redirects');
    }
    if (!response.ok) {
      void response.body?.cancel?.().catch(() => {});
      return buildFailure(`HTTP ${response.status}`);
    }
    const body = (await readJsonResponseWithLimit(response, MAX_RELEASE_RESPONSE_BYTES)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.draft === true || body.prerelease === true) {
      return buildFailure(bt('main.response_invalid_format'));
    }
    const latestVersion = normalizeReleaseVersion(body.tag_name ?? body.name);
    if (!latestVersion) {
      return buildFailure(bt('main.response_invalid_format'));
    }
    const releaseUrl = sanitizeHttpsGitHubReleaseUrl(body.html_url);
    const publishedAt =
      typeof body.published_at === 'string' && body.published_at.trim() ? body.published_at.trim() : null;
    const rawChangelog = typeof body.body === 'string' ? body.body.trim() : '';
    const changelog = rawChangelog ? rawChangelog.slice(0, 32_768) : undefined;
    let windowsAssetAvailable: boolean | undefined;
    if (Array.isArray(body.assets)) {
      const assetNames = new Set(
        body.assets
          .map((item: unknown) => (item && typeof item === 'object' ? (item as { name?: unknown }).name : null))
          .filter((name): name is string => typeof name === 'string' && name.length > 0)
      );
      const winZip = `GravityBox-${latestVersion}-win-x64.zip`;
      const winSetup = `GravityBox-${latestVersion}-win-x64-setup.exe`;
      windowsAssetAvailable =
        (assetNames.has(winZip) && assetNames.has(`${winZip}.sha256`)) ||
        (assetNames.has(winSetup) && assetNames.has(`${winSetup}.sha256`));
    }
    return {
      ok: true,
      currentVersion,
      latestVersion,
      hasUpdate: isNewerSemver(latestVersion, currentVersion),
      releaseUrl,
      publishedAt,
      ...(changelog ? { changelog } : {}),
      ...(windowsAssetAvailable !== undefined ? { windowsAssetAvailable } : {}),
      error: null,
    };
  } catch (error) {
    return buildFailure(sanitizeErrorMessage(error));
  }
}
