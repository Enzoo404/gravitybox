import { bt } from './i18n.js';
import { createProxyFetch, isRedirectStatus as isRedirectStatusCode } from './proxy.js';
import { APP_VERSION } from './version.js';
import { sanitizeErrorMessage } from './errors.js';

export const GITHUB_LATEST_RELEASE_URL = 'https://api.github.com/repos/Enzoo404/gravitybox/releases/latest';
export const GITHUB_RELEASES_PAGE_URL = 'https://github.com/Enzoo404/gravitybox/releases';
/** 网页端 latest 跳转地址：不计入 REST API 匿名限额，仅用于读取最新正式版标签。 */
export const GITHUB_LATEST_RELEASE_WEB_URL = 'https://github.com/Enzoo404/gravitybox/releases/latest';

/** 失败分类：rate_limited = GitHub 匿名限流；access_denied = 其余 403（网关/代理拦截等）。 */
export type ReleaseUpdateErrorCode = 'rate_limited' | 'access_denied' | 'http' | 'network' | 'invalid';

export interface ReleaseUpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion: string | null;
  tagName?: string | null;
  hasUpdate: boolean;
  releaseUrl: string;
  publishedAt: string | null;
  changelog?: string | null;
  windowsAssetAvailable?: boolean;
  /** Windows NSIS 安装包 (.exe + .sha256) 是否就绪，供应用内全自动更新使用。 */
  windowsInstallerAvailable?: boolean;
  windowsInstallerUrl?: string | null;
  windowsInstallerSha256Url?: string | null;
  /** 结果来源：缺省 = REST API 全量信息；web = 由网页跳转得到的版本号（无更新说明与资产清单）。 */
  source?: 'web';
  errorCode?: ReleaseUpdateErrorCode;
  /** 限流解除时间（Unix 毫秒）；未知时为 null。 */
  retryAt?: number | null;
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
export const GITHUB_RELEASE_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const MAX_RELEASE_CHECK_REDIRECTS = 3;
const RELEASE_TAG_RE = /^[A-Za-z0-9._-]+$/;

export const MAX_RELEASE_CHANGELOG_CHARS = 32_768;

/**
 * 按 UTF-16 代码单元上限安全截断字符串，避免切开非 BMP 字符（如 Emoji）的高低代理对
 * 导致产出孤立代理项、进而被严格 UTF-8/JSON 解析器（如 Rust serde_json）拒绝。
 */
function safeSliceUtf16(str: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  // 若截断点恰好落在高代理项（0xD800..0xDBFF）之后，回退 1 位避开拆散代理对
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

/**
 * 在总长度上限内截断 GitHub Release 说明，优先完整保留文末的
 * `<!-- app-update-en -->` / `<!-- app-update-zh -->` 专用双语要点块，
 * 避免超长正文的头部截断丢失应用内更新弹窗要点。
 */
export function truncateReleaseChangelog(rawChangelog: string, maxChars = MAX_RELEASE_CHANGELOG_CHARS): string {
  if (!rawChangelog || rawChangelog.length <= maxChars) return rawChangelog;
  const enMatch = [...rawChangelog.matchAll(/<!--\s*app-update-en[ \t]*\r?\n[\s\S]*?-->/gi)].at(-1);
  const zhMatch = [...rawChangelog.matchAll(/<!--\s*app-update-zh[ \t]*\r?\n[\s\S]*?-->/gi)].at(-1);
  const preservedBlocks: string[] = [];
  if (enMatch?.[0]) preservedBlocks.push(enMatch[0]);
  if (zhMatch?.[0]) preservedBlocks.push(zhMatch[0]);
  if (preservedBlocks.length === 0) {
    return safeSliceUtf16(rawChangelog, maxChars);
  }
  const suffix = `\n${preservedBlocks.join('\n')}`;
  if (suffix.length >= maxChars) {
    // 极端兜底：仅注释块本身就超过上限时，优先按顺序保留能完整放下的块
    let out = '';
    for (const block of preservedBlocks) {
      const candidate = out ? `${out}\n${block}` : block;
      if (candidate.length <= maxChars) out = candidate;
    }
    return out || safeSliceUtf16(preservedBlocks[0]!, maxChars);
  }
  const firstBlockStart = Math.min(
    enMatch?.index ?? rawChangelog.length,
    zhMatch?.index ?? rawChangelog.length,
  );
  const bodyBudget = maxChars - suffix.length;
  let head = safeSliceUtf16(rawChangelog, Math.min(bodyBudget, firstBlockStart));
  // 清理尾部可能被截残的半个注释起始标签，避免干扰下游解析器
  head = head.replace(/<!--(?:\s*app-update-[a-z-]*)?$/i, '').trimEnd();
  return `${head}${suffix}`;
}

export function buildWindowsInstallerAssetNames(version: string): { setup: string; sha256: string } {
  const setup = `GravityBox-${version}-win-x64-setup.exe`;
  return { setup, sha256: `${setup}.sha256` };
}

export function isAllowedInitialWinReleaseAssetUrl(
  raw: unknown,
  expectedTag: string,
  expectedAssetName: string,
): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || !expectedTag || !expectedAssetName || !RELEASE_TAG_RE.test(expectedTag)) return false;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      (parsed.port && parsed.port !== '443') ||
      parsed.hostname.toLowerCase() !== 'github.com'
    ) {
      return false;
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length !== 6) return false;
    if (
      parts[0]!.toLowerCase() !== 'enzoo404' ||
      parts[1]!.toLowerCase() !== 'gravitybox' ||
      parts[2] !== 'releases' ||
      parts[3] !== 'download'
    ) {
      return false;
    }
    let decodedTag: string;
    let decodedAsset: string;
    try {
      decodedTag = decodeURIComponent(parts[4]!);
      decodedAsset = decodeURIComponent(parts[5]!);
    } catch {
      return false;
    }
    return decodedTag === expectedTag && decodedAsset === expectedAssetName;
  } catch {
    return false;
  }
}

export function buildFallbackWinReleaseAssetUrl(tag: string, assetName: string): string | null {
  if (!tag || tag === '.' || tag === '..' || !RELEASE_TAG_RE.test(tag)) return null;
  const candidate = `https://github.com/Enzoo404/gravitybox/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
  return isAllowedInitialWinReleaseAssetUrl(candidate, tag, assetName) ? candidate : null;
}

function isAllowedHttpsGitHubReleaseEndpoint(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    (!url.port || url.port === '443') &&
    GITHUB_RELEASE_ALLOWED_HOSTS.has(url.hostname.toLowerCase())
  );
}

const MAX_RELEASE_RESPONSE_BYTES = 512 * 1024;
const MAX_ERROR_BODY_BYTES = 16 * 1024;

async function readTextResponseWithLimit(response: Response, maxBytes: number): Promise<string> {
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
    return merged.toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error('RESPONSE_TOO_LARGE');
  }
  return text;
}

async function readJsonResponseWithLimit(response: Response, maxBytes: number): Promise<unknown> {
  return JSON.parse(await readTextResponseWithLimit(response, maxBytes));
}

/** 按 GitHub 限流约定识别 403/429：x-ratelimit-remaining=0、retry-after 或正文含 rate limit。 */
async function classifyApiFailure(
  response: Response,
  nowMs: number,
): Promise<{ errorCode: ReleaseUpdateErrorCode; retryAt: number | null }> {
  const status = response.status;
  if (status !== 403 && status !== 429) {
    void response.body?.cancel?.().catch(() => {});
    return { errorCode: 'http', retryAt: null };
  }
  const headers = response.headers;
  const remaining = headers?.get?.('x-ratelimit-remaining')?.trim() ?? '';
  const resetRaw = headers?.get?.('x-ratelimit-reset')?.trim() ?? '';
  const retryAfterRaw = headers?.get?.('retry-after')?.trim() ?? '';

  let retryAt: number | null = null;
  const retryAfterSec = /^\d{1,6}$/.test(retryAfterRaw) ? Number(retryAfterRaw) : NaN;
  if (Number.isFinite(retryAfterSec)) {
    retryAt = nowMs + retryAfterSec * 1000;
  } else if (/^\d{9,11}$/.test(resetRaw)) {
    const resetMs = Number(resetRaw) * 1000;
    // 仅接受未来 24 小时内的重置时间，防止异常头导致长期禁用重试。
    if (resetMs > nowMs && resetMs - nowMs <= 24 * 60 * 60 * 1000) retryAt = resetMs;
  }

  let rateLimited = status === 429 || remaining === '0' || retryAfterRaw !== '';
  if (!rateLimited) {
    try {
      const text = await readTextResponseWithLimit(response, MAX_ERROR_BODY_BYTES);
      rateLimited = /rate limit/i.test(text);
    } catch {}
  } else {
    void response.body?.cancel?.().catch(() => {});
  }
  return rateLimited ? { errorCode: 'rate_limited', retryAt } : { errorCode: 'access_denied', retryAt: null };
}

type WebProbeResult = { version: string; tagName: string; releaseUrl: string } | null;

/**
 * 读取 github.com/<repo>/releases/latest 的 302 Location（不跟随跳转），从 /releases/tag/<tag> 解析最新正式版版本号。
 * 任何非预期响应均返回 null，由调用方回退到 REST API，绝不因降级通道放宽来源校验。
 */
async function probeLatestReleaseViaWeb(
  fetchFn: typeof globalThis.fetch,
  signal: AbortSignal,
): Promise<WebProbeResult> {
  try {
    const startUrl = new URL(GITHUB_LATEST_RELEASE_WEB_URL);
    const response = await fetchFn(startUrl.href, {
      method: 'HEAD',
      redirect: 'manual',
      headers: {
        Accept: 'text/html',
        'User-Agent': 'GravityBox',
      },
      signal,
    });
    void response.body?.cancel?.().catch(() => {});
    if (response.url) {
      try {
        if (!isAllowedHttpsGitHubReleaseEndpoint(new URL(response.url))) return null;
      } catch {
        return null;
      }
    }
    if (!isRedirectStatusCode(response.status)) return null;
    const location = response.headers.get('location')?.trim() ?? '';
    if (!location) return null;
    const target = new URL(location, startUrl);
    if (
      target.protocol !== 'https:' ||
      target.username ||
      target.password ||
      target.hostname.toLowerCase() !== 'github.com' ||
      (target.port && target.port !== '443')
    ) {
      return null;
    }
    const match = target.pathname.match(/^\/Enzoo404\/gravitybox\/releases\/tag\/([^/]+)\/?$/i);
    if (!match) return null;
    let tag: string;
    try {
      tag = decodeURIComponent(match[1]!);
    } catch {
      return null;
    }
    const version = normalizeReleaseVersion(tag);
    if (!version) return null;
    return { version, tagName: tag, releaseUrl: `${GITHUB_RELEASES_PAGE_URL}/tag/${encodeURIComponent(tag)}` };
  } catch {
    return null;
  }
}

/** 网页降级确认存在新版本但 REST API 不可用时，探测 Windows 安装包 .sha256 是否真实存在（最多 3 跳下载白名单）。 */
async function probeWindowsInstallerSha256Availability(
  fetchFn: typeof globalThis.fetch,
  sha256Url: string,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  try {
    let currentUrl = new URL(sha256Url);
    for (let hop = 0; hop <= MAX_RELEASE_CHECK_REDIRECTS; hop += 1) {
      if (
        currentUrl.protocol !== 'https:' ||
        currentUrl.username ||
        currentUrl.password ||
        (currentUrl.port && currentUrl.port !== '443') ||
        !GITHUB_RELEASE_DOWNLOAD_HOSTS.has(currentUrl.hostname.toLowerCase())
      ) {
        return undefined;
      }
      const response = await fetchFn(currentUrl.href, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': 'GravityBox' },
        signal,
      });
      void response.body?.cancel?.().catch(() => {});
      if (response.url) {
        try {
          const finalUrl = new URL(response.url);
          if (
            finalUrl.protocol !== 'https:' ||
            finalUrl.username ||
            finalUrl.password ||
            (finalUrl.port && finalUrl.port !== '443') ||
            !GITHUB_RELEASE_DOWNLOAD_HOSTS.has(finalUrl.hostname.toLowerCase())
          ) {
            return undefined;
          }
        } catch {
          return undefined;
        }
      }
      if (isRedirectStatusCode(response.status)) {
        const location = response.headers.get('location')?.trim() ?? '';
        if (!location || hop >= MAX_RELEASE_CHECK_REDIRECTS) return undefined;
        currentUrl = new URL(location, currentUrl);
        continue;
      }
      if (response.status === 200) return true;
      if (response.status === 404) return false;
      return undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 受控只读 GitHub Release 更新检查：严格 HTTPS-only、禁止降级重定向、超时 8s、零遥测、自动遵循受控代理配置。
 * 默认先走网页 latest 跳转（不占 REST API 匿名 60 次/小时限额）：已是最新则零 API 调用；
 * 仅当发现新版本时才请求 REST API 补全更新说明与资产清单，API 受限时降级为仅版本号的更新提示。
 */
export async function checkLatestGitHubRelease(options?: {
  currentVersion?: string;
  fetchImpl?: typeof globalThis.fetch;
  /** 网页跳转探测使用的 fetch；缺省时与 fetchImpl 相同。 */
  webFetchImpl?: typeof globalThis.fetch;
  /** 是否先走网页跳转探测，默认 true。 */
  webProbe?: boolean;
  timeoutMs?: number;
  nowMs?: () => number;
}): Promise<ReleaseUpdateCheckResult> {
  const currentVersion = normalizeReleaseVersion(options?.currentVersion ?? APP_VERSION) || APP_VERSION;
  const timeoutMs = Math.max(500, Math.min(8_000, Math.floor(options?.timeoutMs ?? 8_000)));
  const now = options?.nowMs ?? Date.now;
  const buildFailure = (
    error: string,
    errorCode: ReleaseUpdateErrorCode = 'invalid',
    retryAt: number | null = null,
  ): ReleaseUpdateCheckResult => ({
    ok: false,
    currentVersion,
    latestVersion: null,
    hasUpdate: false,
    releaseUrl: GITHUB_RELEASES_PAGE_URL,
    publishedAt: null,
    errorCode,
    retryAt,
    error,
  });

  const fetchFn = options?.fetchImpl ?? createProxyFetch({ timeoutMs, maxResponseBytes: MAX_RELEASE_RESPONSE_BYTES });
  const signal = AbortSignal.timeout(timeoutMs);

  let webResult: WebProbeResult = null;
  if (options?.webProbe !== false) {
    // 网页探测独立限时，保证其超时后 REST API 回退仍有足够预算（总时长仍受 8s 总信号约束）。
    const webSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(3_000, Math.floor(timeoutMs / 2)))]);
    webResult = await probeLatestReleaseViaWeb(options?.webFetchImpl ?? fetchFn, webSignal);
    if (webResult && !isNewerSemver(webResult.version, currentVersion)) {
      return {
        ok: true,
        currentVersion,
        latestVersion: webResult.version,
        hasUpdate: false,
        releaseUrl: webResult.releaseUrl,
        publishedAt: null,
        source: 'web',
        error: null,
      };
    }
  }

  const apiResult = await checkViaRestApi();
  if (!apiResult.ok && webResult) {
    // API 受限或失败但网页已确认存在新版本：探测 Windows .sha256 判断是否存在可用安装包，
    // 存在时照常提供拼装后的安全下载地址，404 时精准标记无 Windows 资产避免误报。
    const { setup, sha256 } = buildWindowsInstallerAssetNames(webResult.version);
    const fallbackSetupUrl = buildFallbackWinReleaseAssetUrl(webResult.tagName, setup);
    const fallbackShaUrl = buildFallbackWinReleaseAssetUrl(webResult.tagName, sha256);
    let installerAvailable: boolean | undefined;
    if (fallbackSetupUrl && fallbackShaUrl) {
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(3_000, Math.floor(timeoutMs / 2)))]);
      installerAvailable = await probeWindowsInstallerSha256Availability(
        options?.webFetchImpl ?? fetchFn,
        fallbackShaUrl,
        probeSignal,
      );
    }
    return {
      ok: true,
      currentVersion,
      latestVersion: webResult.version,
      tagName: webResult.tagName,
      hasUpdate: true,
      releaseUrl: webResult.releaseUrl,
      publishedAt: null,
      ...(installerAvailable !== undefined ? { windowsAssetAvailable: installerAvailable } : {}),
      ...(installerAvailable !== undefined ? { windowsInstallerAvailable: installerAvailable } : {}),
      ...(installerAvailable === true && fallbackSetupUrl && fallbackShaUrl
        ? { windowsInstallerUrl: fallbackSetupUrl, windowsInstallerSha256Url: fallbackShaUrl }
        : {}),
      source: 'web',
      error: null,
    };
  }
  return apiResult;

  async function checkViaRestApi(): Promise<ReleaseUpdateCheckResult> {
    let currentUrl = new URL(GITHUB_LATEST_RELEASE_URL);
    if (!isAllowedHttpsGitHubReleaseEndpoint(currentUrl)) {
      return buildFailure('HTTPS GitHub endpoint required');
    }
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
          return buildFailure(`HTTP ${response.status}`, 'http');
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
        const { errorCode, retryAt } = await classifyApiFailure(response, now());
        return buildFailure(`HTTP ${response.status}`, errorCode, retryAt);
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
      const changelog = rawChangelog ? truncateReleaseChangelog(rawChangelog, MAX_RELEASE_CHANGELOG_CHARS) : undefined;
      const rawTag = typeof body.tag_name === 'string' && body.tag_name.trim() ? body.tag_name.trim() : `v${latestVersion}`;
      let windowsAssetAvailable: boolean | undefined;
      let windowsInstallerAvailable: boolean | undefined;
      let windowsInstallerUrl: string | undefined;
      let windowsInstallerSha256Url: string | undefined;
      if (Array.isArray(body.assets)) {
        const assetUrlByName = new Map<string, string>();
        for (const item of body.assets) {
          if (!item || typeof item !== 'object') continue;
          const name = (item as { name?: unknown }).name;
          const url = (item as { browser_download_url?: unknown }).browser_download_url;
          if (typeof name === 'string' && name.length > 0) {
            assetUrlByName.set(name, typeof url === 'string' ? url.trim() : '');
          }
        }
        const winZip = `GravityBox-${latestVersion}-win-x64.zip`;
        const { setup: winSetup, sha256: winSetupSha } = buildWindowsInstallerAssetNames(latestVersion);
        const hasZipPair = assetUrlByName.has(winZip) && assetUrlByName.has(`${winZip}.sha256`);
        const hasSetupPair = assetUrlByName.has(winSetup) && assetUrlByName.has(winSetupSha);
        windowsAssetAvailable = hasZipPair || hasSetupPair;

        if (hasSetupPair) {
          const rawSetupUrl = assetUrlByName.get(winSetup) || buildFallbackWinReleaseAssetUrl(rawTag, winSetup);
          const rawShaUrl = assetUrlByName.get(winSetupSha) || buildFallbackWinReleaseAssetUrl(rawTag, winSetupSha);
          if (
            isAllowedInitialWinReleaseAssetUrl(rawSetupUrl, rawTag, winSetup) &&
            isAllowedInitialWinReleaseAssetUrl(rawShaUrl, rawTag, winSetupSha)
          ) {
            windowsInstallerAvailable = true;
            windowsInstallerUrl = rawSetupUrl;
            windowsInstallerSha256Url = rawShaUrl;
          } else {
            windowsInstallerAvailable = false;
          }
        } else {
          windowsInstallerAvailable = false;
        }
      }
      return {
        ok: true,
        currentVersion,
        latestVersion,
        ...(rawTag !== `v${latestVersion}` || windowsInstallerUrl ? { tagName: rawTag } : {}),
        hasUpdate: isNewerSemver(latestVersion, currentVersion),
        releaseUrl,
        publishedAt,
        ...(changelog ? { changelog } : {}),
        ...(windowsAssetAvailable !== undefined ? { windowsAssetAvailable } : {}),
        ...(windowsInstallerAvailable !== undefined ? { windowsInstallerAvailable } : {}),
        ...(windowsInstallerUrl ? { windowsInstallerUrl } : {}),
        ...(windowsInstallerSha256Url ? { windowsInstallerSha256Url } : {}),
        error: null,
      };
    } catch (error) {
      const message = sanitizeErrorMessage(error);
      return buildFailure(message, message === 'RESPONSE_TOO_LARGE' ? 'invalid' : 'network');
    }
  }
}
