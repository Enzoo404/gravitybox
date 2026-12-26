import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { warnThrottled } from './diag-log.js';
import { sanitizeErrorMessage } from './errors.js';
import { getActiveLocale, translate } from './i18n.js';
import { atomicRenameWithRetry, isOwnedByCurrentUser } from './platform/fs.js';

function appText(
  key: string,
  params?: Record<string, string | number | boolean | null | undefined>,
  fallback?: string
): string {
  return translate(getActiveLocale(), key, params, { namespace: 'app', fallback });
}
import {
  createProxyFetch,
  downloadFileWithProxy,
  isRedirectStatus,
  type ProxyStreamDownloadOptions,
  type ProxyStreamDownloadResult,
} from './proxy.js';
import {
  buildFallbackWinReleaseAssetUrl,
  buildWindowsInstallerAssetNames,
  GITHUB_RELEASE_DOWNLOAD_HOSTS,
  isAllowedInitialWinReleaseAssetUrl,
} from './release-update-checker.js';
import { APP_VERSION } from './version.js';

export type ReleaseUpdateDownloadPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'failed'
  | 'cancelled';

export interface ReleaseUpdateDownloadStatus {
  phase: ReleaseUpdateDownloadPhase;
  version: string | null;
  tagName: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  silent: boolean;
  cached: boolean;
  expectedSha256: string | null;
  error: string | null;
  errorCode: string | null;
}

export interface StartReleaseUpdateDownloadParams {
  version: string;
  tagName?: string | null;
  installerUrl?: string | null;
  sha256Url?: string | null;
  silent?: boolean;
}

export interface ReleaseUpdateDownloaderOptions {
  currentVersion?: string;
  cacheDir?: string;
  fetchImpl?: typeof globalThis.fetch;
  streamDownloadImpl?: (opts: ProxyStreamDownloadOptions) => Promise<ProxyStreamDownloadResult>;
  allowedDownloadHosts?: ReadonlySet<string>;
  allowCustomPort?: boolean;
  maxInstallerBytes?: number;
  minInstallerBytes?: number;
  requirePeHeader?: boolean;
}

const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_TAG_RE = /^[A-Za-z0-9._-]+$/;
const SHA256_LINE_RE = /^([0-9a-fA-F]{64})[ \t]+\*?(.+?)$/;
const MAX_SIDECAR_BYTES = 64 * 1024;
const DEFAULT_MAX_INSTALLER_BYTES = 128 * 1024 * 1024;
const DEFAULT_MIN_INSTALLER_BYTES = 64 * 1024;
const STALE_PART_MAX_AGE_MS = 60 * 60 * 1000;
const MAX_SIDECAR_REDIRECTS = 5;

function compareStrictSemver(remoteVer: string, currentVer: string): number {
  const r = remoteVer.split('.').map(n => Number.parseInt(n, 10) || 0);
  const c = currentVer.split('.').map(n => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const diff = (r[i] ?? 0) - (c[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function resolveWindowsUpdateCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    return join(localAppData, 'GravityBox', 'updates');
  }
  return join(homedir(), 'AppData', 'Local', 'GravityBox', 'updates');
}

export function parseSha256SidecarText(rawText: string, expectedFileName: string): string {
  const lines = String(rawText ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length !== 1) {
    throw Object.assign(new Error(appText('update.error.sha_format_invalid')), { code: 'sha_format_invalid' });
  }
  const match = lines[0]!.match(SHA256_LINE_RE);
  if (!match) {
    throw Object.assign(new Error(appText('update.error.sha_format_invalid')), { code: 'sha_format_invalid' });
  }
  const hash = match[1]!.toLowerCase();
  const fileName = match[2]!.trim();
  if (fileName !== expectedFileName) {
    throw Object.assign(new Error(appText('update.error.sha_name_mismatch')), { code: 'sha_name_mismatch' });
  }
  return hash;
}

async function computeFileSha256(
  filePath: string,
  maxBytes?: number,
): Promise<{ sha256: string; size: number }> {
  const st = await lstat(filePath);
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    !isOwnedByCurrentUser(st) ||
    (maxBytes !== undefined && st.size > maxBytes)
  ) {
    throw Object.assign(new Error(appText('update.error.save_failed')), { code: 'invalid_cache_file' });
  }
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let size = 0;
    const rs = createReadStream(filePath);
    rs.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      hash.update(buf);
    });
    rs.on('error', reject);
    rs.on('end', () => resolve({ sha256: hash.digest('hex'), size }));
  });
}

async function hasPeHeader(filePath: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(filePath, 'r');
    const dos = Buffer.alloc(64);
    const { bytesRead } = await fh.read(dos, 0, 64, 0);
    if (bytesRead < 64 || dos[0] !== 0x4d || dos[1] !== 0x5a) return false;
    const peOffset = dos.readUInt32LE(60);
    if (peOffset < 64 || peOffset > 1024 * 1024) return false;
    const sig = Buffer.alloc(4);
    const sigRead = await fh.read(sig, 0, 4, peOffset);
    return sigRead.bytesRead === 4 && sig[0] === 0x50 && sig[1] === 0x45 && sig[2] === 0x00 && sig[3] === 0x00;
  } catch {
    return false;
  } finally {
    try {
      await fh?.close();
    } catch {}
  }
}

async function atomicWriteUtf8(targetPath: string, content: string, signal?: AbortSignal): Promise<void> {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await atomicRenameWithRetry(tmpPath, targetPath, { signal });
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function fetchSidecarText(
  shaUrl: string,
  fetchFn: typeof globalThis.fetch,
  allowedHosts: ReadonlySet<string>,
  allowCustomPort: boolean,
  signal: AbortSignal,
): Promise<string> {
  let currentUrl = new URL(shaUrl);
  for (let hop = 0; hop <= MAX_SIDECAR_REDIRECTS; hop += 1) {
    if (
      currentUrl.protocol !== 'https:' ||
      currentUrl.username ||
      currentUrl.password ||
      (!allowCustomPort && currentUrl.port && currentUrl.port !== '443') ||
      !allowedHosts.has(currentUrl.hostname.toLowerCase())
    ) {
      throw Object.assign(new Error(appText('update.error.sha_read_failed')), { code: 'sha_untrusted_host' });
    }
    const hopSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const response = await fetchFn(currentUrl.href, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': 'GravityBox' },
      signal: hopSignal,
    });
    if (response.url) {
      let finalUrl: URL;
      try {
        finalUrl = new URL(response.url);
      } catch {
        void response.body?.cancel?.().catch(() => {});
        throw Object.assign(new Error(appText('update.error.sha_read_failed')), { code: 'sha_untrusted_host' });
      }
      if (
        finalUrl.protocol !== 'https:' ||
        finalUrl.username ||
        finalUrl.password ||
        (!allowCustomPort && finalUrl.port && finalUrl.port !== '443') ||
        !allowedHosts.has(finalUrl.hostname.toLowerCase())
      ) {
        void response.body?.cancel?.().catch(() => {});
        throw Object.assign(new Error(appText('update.error.sha_read_failed')), { code: 'sha_untrusted_host' });
      }
    }
    if (isRedirectStatus(response.status)) {
      const location = response.headers.get('location')?.trim() ?? '';
      void response.body?.cancel?.().catch(() => {});
      if (!location || hop >= MAX_SIDECAR_REDIRECTS) {
        throw Object.assign(new Error(appText('update.error.sha_read_failed')), { code: 'sha_redirect_failed' });
      }
      try {
        currentUrl = new URL(location, currentUrl);
      } catch {
        throw Object.assign(new Error(appText('update.error.sha_read_failed')), { code: 'sha_redirect_failed' });
      }
      continue;
    }
    if (!response.ok) {
      void response.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(appText('update.error.sha_read_failed')), {
        code: response.status === 404 ? 'missing_assets' : 'sha_read_failed',
      });
    }
    let text: string;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > MAX_SIDECAR_BYTES) {
            void reader.cancel().catch(() => {});
            throw Object.assign(new Error(appText('update.error.sha_read_failed')), { code: 'sha_too_large' });
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      text = Buffer.concat(chunks, total).toString('utf8');
    } else {
      text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_SIDECAR_BYTES) {
        throw Object.assign(new Error(appText('update.error.sha_read_failed')), { code: 'sha_too_large' });
      }
    }
    return text;
  }
  throw Object.assign(new Error(appText('update.error.sha_read_failed')), { code: 'sha_read_failed' });
}

/**
 * Windows NSIS 安装包受控下载器：
 * - 单飞任务隔离（同版本重入共享在途任务，支持显式升级 silent -> false）
 * - 严格 HTTPS-only + GitHub 资产域名白名单 + SHA-256 强制校验 + PE 魔数校验
 * - 缓存命中快路径（本地已有同哈希安装包秒进 ready）
 * - 随时可取消并清理 .part 临时文件
 */
export class ReleaseUpdateDownloader {
  private readonly currentVersion: string;
  private readonly cacheDir: string;
  private readonly fetchImpl?: typeof globalThis.fetch;
  private readonly streamDownloadImpl: (opts: ProxyStreamDownloadOptions) => Promise<ProxyStreamDownloadResult>;
  private readonly allowedDownloadHosts: ReadonlySet<string>;
  private readonly allowCustomPort: boolean;
  private readonly maxInstallerBytes: number;
  private readonly minInstallerBytes: number;
  private readonly requirePeHeader: boolean;

  private status: ReleaseUpdateDownloadStatus = {
    phase: 'idle',
    version: null,
    tagName: null,
    downloadedBytes: 0,
    totalBytes: null,
    percent: null,
    silent: false,
    cached: false,
    expectedSha256: null,
    error: null,
    errorCode: null,
  };
  private abortController: AbortController | null = null;
  private generation = 0;
  private activeJob: Promise<void> | null = null;

  constructor(options: ReleaseUpdateDownloaderOptions = {}) {
    this.currentVersion = options.currentVersion ?? APP_VERSION;
    this.cacheDir = options.cacheDir ?? resolveWindowsUpdateCacheDir();
    this.fetchImpl = options.fetchImpl;
    this.streamDownloadImpl = options.streamDownloadImpl ?? downloadFileWithProxy;
    this.allowedDownloadHosts = options.allowedDownloadHosts ?? GITHUB_RELEASE_DOWNLOAD_HOSTS;
    this.allowCustomPort = options.allowCustomPort ?? false;
    this.maxInstallerBytes = options.maxInstallerBytes ?? DEFAULT_MAX_INSTALLER_BYTES;
    this.minInstallerBytes = options.minInstallerBytes ?? DEFAULT_MIN_INSTALLER_BYTES;
    this.requirePeHeader = options.requirePeHeader ?? true;
  }

  getStatus(): ReleaseUpdateDownloadStatus {
    return { ...this.status };
  }

  /** 仅用于测试等待当前后台下载任务落稳。 */
  async waitForIdle(): Promise<void> {
    if (this.activeJob) {
      await this.activeJob;
    }
  }

  cancelDownload(): { ok: true; state: ReleaseUpdateDownloadStatus } {
    this.generation += 1;
    const ac = this.abortController;
    this.abortController = null;
    if (ac) {
      try {
        ac.abort(new Error('CANCELLED'));
      } catch {}
    }
    if (this.status.phase === 'downloading' || this.status.phase === 'verifying') {
      this.status = {
        ...this.status,
        phase: 'cancelled',
        silent: false,
        expectedSha256: null,
        error: null,
        errorCode: null,
      };
    }
    return { ok: true, state: this.getStatus() };
  }

  startDownload(params: StartReleaseUpdateDownloadParams): {
    ok: boolean;
    state: ReleaseUpdateDownloadStatus;
    error?: string;
  } {
    const cleanVersion = String(params.version ?? '').trim().replace(/^v/i, '');
    if (!STRICT_SEMVER_RE.test(cleanVersion)) {
      return { ok: false, state: this.getStatus(), error: appText('update.error.invalid_version') };
    }
    if (compareStrictSemver(cleanVersion, this.currentVersion.replace(/^v/i, '')) <= 0) {
      return { ok: false, state: this.getStatus(), error: appText('update.error.invalid_version') };
    }
    const tagName = (typeof params.tagName === 'string' && params.tagName.trim()) || `v${cleanVersion}`;
    if (!RELEASE_TAG_RE.test(tagName)) {
      return { ok: false, state: this.getStatus(), error: appText('update.error.invalid_version') };
    }

    const { setup: setupName, sha256: shaName } = buildWindowsInstallerAssetNames(cleanVersion);
    const installerUrl =
      (typeof params.installerUrl === 'string' && params.installerUrl.trim()) ||
      buildFallbackWinReleaseAssetUrl(tagName, setupName) ||
      '';
    const sha256Url =
      (typeof params.sha256Url === 'string' && params.sha256Url.trim()) ||
      buildFallbackWinReleaseAssetUrl(tagName, shaName) ||
      '';

    if (
      !this.allowCustomPort &&
      (!isAllowedInitialWinReleaseAssetUrl(installerUrl, tagName, setupName) ||
        !isAllowedInitialWinReleaseAssetUrl(sha256Url, tagName, shaName))
    ) {
      return { ok: false, state: this.getStatus(), error: appText('update.error.missing_assets') };
    }

    const silent = params.silent === true;

    // 同版本已在下载/校验：复用在途任务；若本次为显式触发则取消静默标记。
    if (
      (this.status.phase === 'downloading' || this.status.phase === 'verifying') &&
      this.status.version === cleanVersion &&
      this.activeJob
    ) {
      if (!silent) {
        this.status.silent = false;
      }
      return { ok: true, state: this.getStatus() };
    }

    // 取消任何旧版本在途下载
    if (this.abortController) {
      try {
        this.abortController.abort(new Error('SUPERSEDED'));
      } catch {}
    }

    this.generation += 1;
    const gen = this.generation;
    const ac = new AbortController();
    this.abortController = ac;
    this.status = {
      phase: 'downloading',
      version: cleanVersion,
      tagName,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      silent,
      cached: false,
      expectedSha256: null,
      error: null,
      errorCode: null,
    };

    const job = this.runDownload({
      gen,
      signal: ac.signal,
      version: cleanVersion,
      tagName,
      setupName,
      shaName,
      installerUrl,
      sha256Url,
    });
    this.activeJob = job;
    void job.finally(() => {
      if (this.activeJob === job) this.activeJob = null;
      if (this.abortController === ac) this.abortController = null;
    });

    return { ok: true, state: this.getStatus() };
  }

  private async cleanupStaleParts(): Promise<void> {
    try {
      const entries = await readdir(this.cacheDir);
      const now = Date.now();
      for (const name of entries) {
        if (!name.endsWith('.part') && !name.endsWith('.tmp')) continue;
        const full = join(this.cacheDir, name);
        try {
          const st = await lstat(full);
          if (st.isFile() && !st.isSymbolicLink() && now - st.mtimeMs > STALE_PART_MAX_AGE_MS) {
            await unlink(full).catch((error) => {
              warnThrottled('updater', 'cleanup stale download part failed', error, { ignoreMissing: true });
            });
          }
        } catch (error) {
          warnThrottled('updater', 'inspect stale download part failed', error, { ignoreMissing: true });
        }
      }
    } catch (error) {
      warnThrottled('updater', 'scan download cache dir failed', error, { ignoreMissing: true });
    }
  }

  private async runDownload(ctx: {
    gen: number;
    signal: AbortSignal;
    version: string;
    tagName: string;
    setupName: string;
    shaName: string;
    installerUrl: string;
    sha256Url: string;
  }): Promise<void> {
    const isCurrent = () => this.generation === ctx.gen && !ctx.signal.aborted;
    const targetExe = join(this.cacheDir, ctx.setupName);
    const targetSha = join(this.cacheDir, ctx.shaName);
    const verifiedMeta = join(this.cacheDir, 'verified-cache.json');
    const tempPart = join(this.cacheDir, `download-${randomUUID()}.exe.part`);
    let ownsTempPart = false;

    try {
      await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
      const dirStat = await lstat(this.cacheDir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || !isOwnedByCurrentUser(dirStat)) {
        throw Object.assign(new Error(appText('update.error.save_failed')), { code: 'cache_dir_invalid' });
      }
      await this.cleanupStaleParts();
      if (!isCurrent()) return;

      const fetchFn =
        this.fetchImpl ?? createProxyFetch({ timeoutMs: 20_000, maxResponseBytes: MAX_SIDECAR_BYTES });
      const shaText = await fetchSidecarText(
        ctx.sha256Url,
        fetchFn,
        this.allowedDownloadHosts,
        this.allowCustomPort,
        ctx.signal,
      );
      if (!isCurrent()) return;
      const expectedSha = parseSha256SidecarText(shaText, ctx.setupName);

      // 缓存命中快路径：已存在的本地安装包复核 SHA-256 与 PE 头通过即直接就绪。
      try {
        const cached = await computeFileSha256(targetExe, this.maxInstallerBytes);
        if (
          cached.sha256 === expectedSha &&
          cached.size >= this.minInstallerBytes &&
          cached.size <= this.maxInstallerBytes &&
          (!this.requirePeHeader || (await hasPeHeader(targetExe)))
        ) {
          if (!isCurrent()) return;
          await atomicWriteUtf8(targetSha, `${expectedSha}  ${ctx.setupName}\n`, ctx.signal);
          await atomicWriteUtf8(
            verifiedMeta,
            JSON.stringify(
              {
                schema: 1,
                version: ctx.version,
                tagName: ctx.tagName,
                fileName: ctx.setupName,
                sha256: expectedSha,
                fileSize: cached.size,
                installerUrl: ctx.installerUrl,
                sha256Url: ctx.sha256Url,
                verifiedAt: new Date().toISOString(),
              },
              null,
              2,
            ),
            ctx.signal,
          );
          if (!isCurrent()) return;
          this.status = {
            ...this.status,
            phase: 'ready',
            downloadedBytes: cached.size,
            totalBytes: cached.size,
            percent: 100,
            cached: true,
            expectedSha256: expectedSha,
            error: null,
            errorCode: null,
          };
          return;
        }
      } catch (err) {
        if (ctx.signal.aborted || !isCurrent()) {
          throw err;
        }
        // 缓存不存在或校验未通过，继续重新下载
      }

      // Stream implementation owns exclusive creation and failure cleanup of tempPart;
      // ownership transfers to ReleaseUpdateDownloader only after a successful return.
      const dlResult = await this.streamDownloadImpl({
        url: ctx.installerUrl,
        destinationPath: tempPart,
        allowedHosts: this.allowedDownloadHosts,
        headers: { 'User-Agent': 'GravityBox' },
        signal: ctx.signal,
        timeoutMs: 180_000,
        maxBytes: this.maxInstallerBytes,
        allowCustomPort: this.allowCustomPort,
        onProgress: ({ downloadedBytes, totalBytes, percent }) => {
          if (!isCurrent()) return;
          this.status = {
            ...this.status,
            phase: 'downloading',
            downloadedBytes,
            totalBytes,
            percent,
          };
        },
      });
      ownsTempPart = dlResult.fileOwned !== false;
      if (!isCurrent()) {
        if (ownsTempPart) {
          ownsTempPart = false;
          await unlink(tempPart).catch(() => {});
        }
        return;
      }

      this.status = {
        ...this.status,
        phase: 'verifying',
        downloadedBytes: dlResult.bytesWritten,
        totalBytes: dlResult.bytesWritten,
        percent: 100,
      };

      if (dlResult.bytesWritten < this.minInstallerBytes || dlResult.bytesWritten > this.maxInstallerBytes) {
        throw Object.assign(new Error(appText('update.error.sha_mismatch')), { code: 'invalid_size' });
      }
      if (dlResult.sha256.toLowerCase() !== expectedSha) {
        throw Object.assign(new Error(appText('update.error.sha_mismatch')), { code: 'sha_mismatch' });
      }
      if (this.requirePeHeader && !(await hasPeHeader(tempPart))) {
        throw Object.assign(new Error(appText('update.error.sha_mismatch')), { code: 'invalid_pe_header' });
      }
      if (!isCurrent()) {
        if (ownsTempPart) {
          ownsTempPart = false;
          await unlink(tempPart).catch(() => {});
        }
        return;
      }

      // 原子落盘：Windows 上刚写完并校验 PE 头的 .exe 易被 Defender 实时扫描短时锁定，统一走带重试的原子重命名。
      await atomicRenameWithRetry(tempPart, targetExe, { signal: ctx.signal });
      ownsTempPart = false;
      await atomicWriteUtf8(targetSha, `${expectedSha}  ${ctx.setupName}\n`, ctx.signal);
      await atomicWriteUtf8(
        verifiedMeta,
        JSON.stringify(
          {
            schema: 1,
            version: ctx.version,
            tagName: ctx.tagName,
            fileName: ctx.setupName,
            sha256: expectedSha,
            fileSize: dlResult.bytesWritten,
            installerUrl: ctx.installerUrl,
            sha256Url: ctx.sha256Url,
            verifiedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        ctx.signal,
      );
      if (!isCurrent()) return;

      this.status = {
        ...this.status,
        phase: 'ready',
        downloadedBytes: dlResult.bytesWritten,
        totalBytes: dlResult.bytesWritten,
        percent: 100,
        cached: false,
        expectedSha256: expectedSha,
        error: null,
        errorCode: null,
      };
    } catch (error) {
      if (ownsTempPart) {
        ownsTempPart = false;
        await unlink(tempPart).catch((cleanupErr) => {
          warnThrottled('updater', 'cleanup download temp part failed', cleanupErr, { ignoreMissing: true });
        });
      }
      if (this.generation !== ctx.gen) return;
      if (ctx.signal.aborted) {
        if (this.status.phase !== 'cancelled') {
          this.status = {
            ...this.status,
            phase: 'cancelled',
            silent: false,
            expectedSha256: null,
            error: null,
            errorCode: null,
          };
        }
        return;
      }
      const errCode =
        error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : 'download_failed';
      warnThrottled('updater', `release download failed (${errCode})`, error);
      this.status = {
        ...this.status,
        phase: 'failed',
        silent: false,
        expectedSha256: null,
        error: sanitizeErrorMessage(error),
        errorCode: errCode,
      };
    }
  }
}

export const defaultReleaseUpdateDownloader = new ReleaseUpdateDownloader();
