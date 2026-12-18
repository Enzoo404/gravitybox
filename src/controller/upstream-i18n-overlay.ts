import { createHash } from 'node:crypto';
import {
  fetchUpstreamI18nDictionaryFromOrigin,
  hasChromeI18nCatalog,
} from '../bundle.js';
import { compareAppVersions } from '../semver.js';
import { decodeScopedKey } from '../candidates.js';
import { dictionaryFromEntries } from '../dictionary.js';
import type { Dictionary } from '../dictionary.js';

interface CachedUpstreamOverlay {
  entries: Record<string, string>;
  versionSuffix: string;
  failedAtMs?: number;
}

const MAX_OVERLAY_CACHE = 8;
const MAX_MERGED_DICT_CACHE = 16;
/** 瞬时回环超时/读取失败的负缓存冷却时长（45s），避免单次启动繁忙永久锁死官中叠层。 */
const NEGATIVE_CACHE_TTL_MS = 45_000;

/**
 * 运行期官方本地语言包（/i18n/en.json + /i18n/zh-CN.json）按 bundleSha256 缓存与叠合器。
 *
 * 契约：
 * - 仅针对 Antigravity 2.41.0+ 或含 chrome.i18n.getMessage() 的界面包探测，2.23.0~2.40.0 零请求、零影响；
 * - 官方中文仅存在于内存中，不落盘、不污染仓库词典；
 * - 叠合优先级：官方本地静态译文 > GravityBox 自研 base.json（保留官方未译兜底、@ui: 场景键与 templateRules）；
 * - 若本机回环读取失败/404/超时，静默降级回 base.json，不阻塞前台注入。
 */
export class UpstreamI18nOverlayStore {
  private readonly overlayBySha = new Map<string, CachedUpstreamOverlay>();
  private readonly mergedByKey = new Map<string, Dictionary>();
  private readonly inflightBySha = new Map<string, Promise<boolean>>();

  private shouldProbe(bundleSource?: string, appVersion?: string): boolean {
    if (typeof bundleSource === 'string' && bundleSource.length > 0) {
      return hasChromeI18nCatalog(bundleSource);
    }
    if (typeof appVersion === 'string' && /^\d+\.\d+\.\d+/.test(appVersion)) {
      return compareAppVersions(appVersion, '2.41.0') >= 0;
    }
    return false;
  }

  public async ensureForOrigin(
    origin: string,
    bundleSha: string,
    opts?: {
      bundleSource?: string;
      appVersion?: string;
      fetcher?: (origin: string) => Promise<Record<string, string> | undefined>;
    }
  ): Promise<boolean> {
    if (!origin || !bundleSha) return false;
    const cached = this.overlayBySha.get(bundleSha);
    if (cached) {
      if (cached.versionSuffix.length > 0) return false;
      if (cached.failedAtMs !== undefined && Date.now() - cached.failedAtMs < NEGATIVE_CACHE_TTL_MS) {
        return false;
      }
      this.overlayBySha.delete(bundleSha);
    }
    if (!this.shouldProbe(opts?.bundleSource, opts?.appVersion)) return false;

    const existing = this.inflightBySha.get(bundleSha);
    if (existing) return existing;

    const fetcher = opts?.fetcher ?? ((o: string) => fetchUpstreamI18nDictionaryFromOrigin(o, 4000));
    const task = (async () => {
      try {
        const entries = await fetcher(origin);
        const normalized = entries && Object.keys(entries).length > 0 ? entries : {};
        const versionSuffix =
          Object.keys(normalized).length > 0
            ? createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 8)
            : '';
        if (this.overlayBySha.size >= MAX_OVERLAY_CACHE) {
          const oldest = this.overlayBySha.keys().next().value;
          if (oldest !== undefined) this.overlayBySha.delete(oldest);
        }
        this.overlayBySha.set(
          bundleSha,
          versionSuffix.length > 0
            ? { entries: normalized, versionSuffix }
            : { entries: {}, versionSuffix: '', failedAtMs: Date.now() }
        );
        return versionSuffix.length > 0;
      } catch {
        this.overlayBySha.set(bundleSha, { entries: {}, versionSuffix: '', failedAtMs: Date.now() });
        return false;
      } finally {
        this.inflightBySha.delete(bundleSha);
      }
    })();

    this.inflightBySha.set(bundleSha, task);
    return task;
  }

  public resolveEffectiveDictionary(base: Dictionary, bundleSha?: string, enabled = true): Dictionary {
    if (!enabled || !bundleSha) return base;
    const overlay = this.overlayBySha.get(bundleSha);
    if (!overlay || !overlay.versionSuffix) return base;

    const cacheKey = `${base.version}:${overlay.versionSuffix}`;
    const cached = this.mergedByKey.get(cacheKey);
    if (cached) return cached;

    const combined: Record<string, string> = {
      ...base.entries,
      ...overlay.entries,
      ...(base.userOverrideEntries ?? {}),
    };
    if (base.personalGlobalKeys && base.personalGlobalKeys.length > 0) {
      const personalGlobals = new Set(base.personalGlobalKeys);
      const userOverrides = base.userOverrideEntries ?? {};
      for (const key of Object.keys(combined)) {
        const ctx = decodeScopedKey(key);
        if (ctx && personalGlobals.has(ctx.key.toLowerCase()) && !(key in userOverrides)) {
          delete combined[key];
        }
      }
    }
    const merged = dictionaryFromEntries(combined, base.templateRules);
    if (base.userOverrideEntries) merged.userOverrideEntries = base.userOverrideEntries;
    if (base.personalGlobalKeys) merged.personalGlobalKeys = base.personalGlobalKeys;
    if (this.mergedByKey.size >= MAX_MERGED_DICT_CACHE) {
      const oldest = this.mergedByKey.keys().next().value;
      if (oldest !== undefined) this.mergedByKey.delete(oldest);
    }
    this.mergedByKey.set(cacheKey, merged);
    return merged;
  }

  public getOverlayCount(bundleSha?: string): number {
    if (!bundleSha) return 0;
    const overlay = this.overlayBySha.get(bundleSha);
    return overlay ? Object.keys(overlay.entries).length : 0;
  }

  public clear(): void {
    this.overlayBySha.clear();
    this.mergedByKey.clear();
    this.inflightBySha.clear();
  }
}
