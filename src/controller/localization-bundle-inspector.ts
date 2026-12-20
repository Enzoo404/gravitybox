import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { PendingItem } from '../candidates.js';
import { atomicJson } from '../files.js';
import { pruneReportsDirectory } from '../state-dir-retention.js';
import type { Dictionary } from '../dictionary.js';
import {
  ADAPTIVE_FULL_TRANSLATION_MIN_COVERAGE,
  ADAPTIVE_FULL_TRANSLATION_MIN_STRINGS,
  computeBundleDictionaryCoverage,
  computeBundleSha256,
  createPendingList,
  extractedKind,
  extractUiStringsFromI18nCatalog,
  fetchBundleFromOrigin,
  fetchI18nCatalogFromOrigin,
  hasChromeI18nCatalog,
  isEnglishSource,
  mergeExtractedUiStrings,
  type ExtractedString,
} from '../bundle.js';
import { resolveBaseExtractedStrings } from './bundle-extract-cache.js';
import type { UpstreamI18nOverlayStore } from './upstream-i18n-overlay.js';
import type { AssistantStatus, PageSession, TranslateFn } from './types.js';

function isSafeCandidate(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    isEnglishSource(key) &&
    key.length <= 400 &&
    !/(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:^|\s)(?:\/|~\/|[A-Za-z]:\\)|\b(?:sk-|AIza)[A-Za-z0-9_-]{12,})/.test(
      key,
    )
  );
}

export interface BundleInspectorDeps {
  getPages: () => Map<string, PageSession>;
  getStatus: () => AssistantStatus;
  getDictionary: () => Dictionary;
  getLocale: () => string;
  isPaused: () => boolean;
  isDormant: () => boolean;
  isStopped: () => boolean;
  getStateDir: () => string | undefined;
  refreshRegistration: (session: PageSession) => Promise<void>;
  queueBootstrap: (session: PageSession, reportUnhandledError?: boolean) => Promise<void>;
  clearSharedBootCache: () => void;
  publish: (mode?: string, message?: string) => void;
  t: TranslateFn;
}

export interface BundleInspectorState {
  upstreamI18n: UpstreamI18nOverlayStore;
  lastInspectedSha?: string;
  lastInspectedAppVersion?: string;
  lastInspectedDictVersion?: string;
  lastInspectedBundle?: { sha: string; extracted: ExtractedString[] };
  inspectingBundle: boolean;
  adaptiveFullTranslationByBundle: Map<string, boolean>;
  trustedCandidates: PendingItem[];
  clearBootCache: () => void;
  verifiedBundle: (session?: PageSession) => boolean;
  effectiveDictionary: (session?: PageSession, bundleSha?: string) => Dictionary;
}

/** 后台异步对比界面包指纹，提取界面串并检测未译新词，不阻塞前台窗口注入与翻译。 */
export async function runBackgroundBundleInspection(
  deps: BundleInspectorDeps,
  state: BundleInspectorState,
  origin: string,
  appVersion: string,
  initialSource?: string,
): Promise<void> {
  if (state.inspectingBundle || deps.isStopped()) return;
  state.inspectingBundle = true;
  try {
    const status = deps.getStatus();
    const dictionary = deps.getDictionary();
    const source = initialSource ?? (await fetchBundleFromOrigin(origin, 8000));
    const sha = computeBundleSha256(source);
    status.bundleSha256 = sha;
    state.lastInspectedAppVersion = appVersion;
    if (state.lastInspectedSha === sha && state.lastInspectedDictVersion === dictionary.version) return;
    state.lastInspectedSha = sha;

    let extracted: ExtractedString[];
    if (state.lastInspectedBundle?.sha === sha) {
      extracted = state.lastInspectedBundle.extracted;
    } else {
      const baseExtracted = await resolveBaseExtractedStrings(deps.getStateDir(), sha, source);
      if (hasChromeI18nCatalog(source)) {
        const i18nCatalogText = await fetchI18nCatalogFromOrigin(origin, 'en', 6000);
        extracted = i18nCatalogText
          ? mergeExtractedUiStrings(baseExtracted, extractUiStringsFromI18nCatalog(i18nCatalogText))
          : baseExtracted;
      } else {
        extracted = baseExtracted;
      }
    }
    state.lastInspectedBundle = { sha, extracted };
    state.lastInspectedDictVersion = dictionary.version;
    if (hasChromeI18nCatalog(source) && !deps.isPaused() && deps.getLocale() === 'zh-Hans') {
      const updated = await state.upstreamI18n.ensureForOrigin(origin, sha, { bundleSource: source, appVersion });
      if (updated) {
        state.clearBootCache();
        deps.clearSharedBootCache();
        // 后台补拉官中叠层成功后，向已挂载且匹配该 bundleSha 的活跃会话热推更新，避免需重启才生效。
        for (const session of deps.getPages().values()) {
          if (session.detaching || session.upstreamNativeLocalized) continue;
          if (session.bundleSha256 && session.bundleSha256 !== sha) continue;
          void deps
            .refreshRegistration(session)
            .then(() => deps.queueBootstrap(session, false))
            .catch(() => {});
        }
      }
    }
    const effectiveDict = state.effectiveDictionary(undefined, sha);
    const bundleCoverage = computeBundleDictionaryCoverage(extracted, effectiveDict);
    const missing = bundleCoverage.missing;
    const highConfidenceAdaptive =
      bundleCoverage.total >= ADAPTIVE_FULL_TRANSLATION_MIN_STRINGS &&
      bundleCoverage.coverage >= ADAPTIVE_FULL_TRANSLATION_MIN_COVERAGE;
    state.adaptiveFullTranslationByBundle.set(`${sha}:${dictionary.version}`, highConfidenceAdaptive);
    const kindsByText = new Map(extracted.map((e) => [e.text.replace(/\s+/g, ' ').trim(), e.kinds] as const));
    state.trustedCandidates = missing
      .filter(isSafeCandidate)
      .map((key) => ({ key, kind: extractedKind(kindsByText.get(key)), source: 'static' }));
    status.newStringsCount = state.trustedCandidates.length;

    const stateDir = deps.getStateDir();
    if (stateDir) {
      const reportsDir = join(stateDir, 'reports');
      await mkdir(reportsDir, { recursive: true });
      if (!state.verifiedBundle()) {
        const byKind: Record<string, number> = {};
        for (const entry of extracted) for (const kind of entry.kinds) byKind[kind] = (byKind[kind] ?? 0) + 1;
        await atomicJson(
          join(reportsDir, `ui-strings-${appVersion}.json`),
          {
            schema: 1,
            appVersion,
            source: 'runtime-loopback',
            bundleSha256: sha,
            bundleBytes: Buffer.byteLength(source),
            extractedAt: new Date().toISOString(),
            counts: { total: extracted.length, ...byKind },
            strings: extracted,
          },
          undefined,
          { compact: true },
        ).catch(() => {});
      }
      if (state.trustedCandidates.length > 0) {
        const pendingPath = join(reportsDir, `pending-${appVersion}.json`);
        const pendingPayload = createPendingList(
          appVersion,
          sha,
          state.trustedCandidates.map((e) => e.key),
        );
        await atomicJson(pendingPath, pendingPayload);
        status.pendingListPath = pendingPath;
      }
      await pruneReportsDirectory(reportsDir, { currentVersion: appVersion }).catch(() => {});
    }

    if (deps.isStopped() || deps.isPaused()) return;
    const isVerified = state.verifiedBundle();
    if (!isVerified && highConfidenceAdaptive && !deps.isDormant()) {
      const upgradeTargets = [...deps.getPages().values()].filter(
        (s) =>
          !s.detaching &&
          s.sourceKind !== 'remote' &&
          s.bundleSha256 === sha &&
          s.domContractPassed &&
          s.bootedConservative === true,
      );
      if (upgradeTargets.length > 0) {
        state.clearBootCache();
        deps.clearSharedBootCache();
        await Promise.allSettled(
          upgradeTargets.map(async (session) => {
            await deps.refreshRegistration(session);
            await deps.queueBootstrap(session, false);
          }),
        );
      }
    }
    const candidateCount = state.trustedCandidates.length;
    if (!isVerified) {
      const msg =
        candidateCount > 0
          ? deps.t('status.adaptive_candidates', { version: appVersion, count: candidateCount })
          : deps.t('status.adaptive_matched', { version: appVersion });
      deps.publish('adaptive', msg);
    } else if (candidateCount > 0) {
      deps.publish('connected', deps.t('status.connected_candidates', { count: candidateCount }));
    }
  } catch {
    // 后台探测异常不影响前台窗口注入与翻译
  } finally {
    state.inspectingBundle = false;
  }
}
