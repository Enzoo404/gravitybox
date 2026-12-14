import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Controller } from '../controller.js';
import {
  DictionaryStore,
  dictionaryFromEntries,
  loadDictionary,
  resolveDictionaryForLocale,
  validateEntries,
  validateTemplateRules,
} from '../dictionary.js';
import { DictionaryFeedManager } from '../dictionary-feed.js';
import { atomicJson, readOptionalJson, sanitizeError } from '../files.js';
import { bt, resolveInitialRuntimeLanguage, resolveLocale, setActiveLocale } from '../i18n.js';
import { isOwnedByCurrentUser } from '../platform/index.js';
import { withProcessLease } from '../process-lock.js';
import type { UsageStatsManager } from '../usage.js';

export interface LocalizationRuntimeInitOptions {
  stateDir: string;
  channelStateDir: string;
  baseDir: string;
  explicitLocaleArg: string | undefined;
  effectiveInitialSystemLocales: string[] | undefined;
  configuredAppLanguage: unknown;
  configuredTranslationEnabled: unknown;
  configuredHudEnabled: unknown;
  configuredAutoDictionarySync: unknown;
  getController: () => Controller | undefined;
  awaitWriteChain: () => Promise<void>;
}

export interface RuntimePreferencesPatch {
  language?: string;
  translationEnabled?: boolean;
  hudEnabled?: boolean;
  persistTranslationPreference?: boolean;
}

export interface LocalizationRuntime {
  store: DictionaryStore;
  dictionaryFeed: DictionaryFeedManager;
  initialLang: { configuredLanguage: string; resolvedLocale: ReturnType<typeof resolveLocale> };
  initialDictInfo: { baseDir: string; hasTargetDictionary: boolean };
  initiallyPaused: boolean;
  hudEnabled: boolean;
  ensureDictionaryFeedHydrated: () => Promise<void>;
  getApplyChain: () => Promise<void>;
  setExplicitTranslationPreference: (enabled: boolean) => void;
  saveRuntimePreferences: (patch: RuntimePreferencesPatch) => Promise<void>;
  bindController: (deps: {
    controller: Controller;
    usageManager: UsageStatsManager;
    cancelRunningDeepScan: () => void;
  }) => {
    ensureDictionaryReady: () => Promise<void>;
    applyLocalePreference: (
      requested: string,
      resolved: ReturnType<typeof resolveLocale>,
      options?: { persistTranslationPreference?: boolean }
    ) => Promise<boolean>;
  };
  awaitCacheChain: () => Promise<void>;
}

export async function createLocalizationRuntime(
  options: LocalizationRuntimeInitOptions
): Promise<LocalizationRuntime> {
  const {
    stateDir,
    channelStateDir,
    baseDir,
    explicitLocaleArg,
    effectiveInitialSystemLocales,
    configuredAppLanguage,
    configuredTranslationEnabled,
    configuredHudEnabled,
    configuredAutoDictionarySync,
    getController,
    awaitWriteChain,
  } = options;

  await mkdir(channelStateDir, { recursive: true, mode: 0o700 });
  const userDir = join(stateDir, '词典');
  await mkdir(userDir, { recursive: true, mode: 0o700 });
  const userInfo = await lstat(userDir);
  if (userInfo.isSymbolicLink() || !userInfo.isDirectory() || !isOwnedByCurrentUser(userInfo)) {
    throw new Error(bt('main.dict_dir_mismatch'));
  }
  const personalPath = join(userDir, '个人覆盖.json');
  try {
    await lstat(personalPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') await atomicJson(personalPath, {});
    else throw error;
  }

  const runtimePrefs = await readOptionalJson<{ language?: string; translationEnabled?: boolean; hudEnabled?: boolean }>(
    join(stateDir, 'runtime-preferences.json'),
    'runtime-preferences.json'
  );
  const preferredConfiguredLanguage =
    explicitLocaleArg ??
    (typeof configuredAppLanguage === 'string' && configuredAppLanguage.trim()
      ? configuredAppLanguage
      : typeof runtimePrefs?.language === 'string' && runtimePrefs.language.trim()
      ? runtimePrefs.language
      : effectiveInitialSystemLocales || process.env.GRAVITYBOX_SYSTEM_LOCALES
      ? 'system'
      : undefined);
  const initialLang: { configuredLanguage: string; resolvedLocale: ReturnType<typeof resolveLocale> } =
    preferredConfiguredLanguage !== undefined || runtimePrefs?.translationEnabled !== undefined
      ? resolveInitialRuntimeLanguage({
          configuredLanguage: preferredConfiguredLanguage,
          legacyTranslationEnabled: runtimePrefs?.translationEnabled,
          systemLocales: effectiveInitialSystemLocales,
        })
      : { configuredLanguage: 'zh-Hans', resolvedLocale: 'zh-Hans' };
  setActiveLocale(initialLang.resolvedLocale);

  const initialDictInfo = await resolveDictionaryForLocale(baseDir, initialLang.resolvedLocale);
  let explicitTranslationDisabled =
    configuredTranslationEnabled === false ||
    (configuredTranslationEnabled === undefined &&
      runtimePrefs?.translationEnabled === false &&
      initialLang.resolvedLocale !== 'en');
  const initiallyPaused =
    explicitTranslationDisabled ||
    initialLang.resolvedLocale === 'en' ||
    !initialDictInfo.hasTargetDictionary;

  let hudEnabled = typeof configuredHudEnabled === 'boolean' ? configuredHudEnabled : true;
  if (runtimePrefs && typeof configuredHudEnabled !== 'boolean' && typeof runtimePrefs.hudEnabled === 'boolean') {
    hudEnabled = runtimePrefs.hudEnabled;
  }

  const store = new DictionaryStore(initialDictInfo.baseDir, userDir);
  let applyChain = Promise.resolve();
  let cacheChain = Promise.resolve();
  let latestRemoteDictEntries: Record<string, string> | null = null;

  const dictionaryFeed = new DictionaryFeedManager({
    stateDir,
    baseDir,
    testBaseUrl: process.env.GRAVITYBOX_DICTIONARY_FEED_TEST_BASE_URL,
    onApplied: async (entries) => {
      await store.setRemoteLayer(store.baseDir === baseDir ? entries : null);
      latestRemoteDictEntries = entries;
      await applyChain;
      await getController()?.refreshBundleVerification();
      await awaitWriteChain();
    },
  });

  let dictionaryFeedHydratePromise: Promise<void> | null = null;
  const ensureDictionaryFeedHydrated = async (): Promise<void> => {
    if (!dictionaryFeedHydratePromise) {
      dictionaryFeedHydratePromise = (async () => {
        const hydratedRemoteDict = await dictionaryFeed.hydrateOnStartup(
          typeof configuredAutoDictionarySync === 'boolean' ? configuredAutoDictionarySync : false
        );
        latestRemoteDictEntries = hydratedRemoteDict.entries;
        if (hydratedRemoteDict.entries && store.baseDir === baseDir) {
          if (store.isLoaded) {
            await store.setRemoteLayer(hydratedRemoteDict.entries);
          } else {
            store.setInitialRemoteLayer(hydratedRemoteDict.entries);
          }
        }
      })().catch((err) => {
        dictionaryFeedHydratePromise = null;
        throw err;
      });
    }
    await dictionaryFeedHydratePromise;
  };

  const loadFallbackDictionary = async () => {
    try {
      const cachedRaw = JSON.parse(await readFile(join(channelStateDir, 'last-valid-dictionary.json'), 'utf8')) as {
        entries?: unknown;
        templateRules?: unknown;
      };
      return dictionaryFromEntries(
        validateEntries(cachedRaw.entries),
        cachedRaw.templateRules ? validateTemplateRules(cachedRaw.templateRules) : undefined
      );
    } catch {
      return await loadDictionary(store.baseDir);
    }
  };

  if (initiallyPaused) {
    // 零词典冷启动：关汉化或英文模式启动不解析 dict/base.json、不建目录 fs.watch、不水合远端词典缓存
    store.startDeferred(loadFallbackDictionary);
  } else {
    await ensureDictionaryFeedHydrated();
    const fallback = await loadFallbackDictionary();
    await store.start(fallback);
  }

  const saveRuntimePreferences = async (patch: RuntimePreferencesPatch) => {
    const currentPrefs =
      (await readOptionalJson<Record<string, unknown>>(
        join(stateDir, 'runtime-preferences.json'),
        'runtime-preferences.json'
      )) ?? {};
    const { persistTranslationPreference, ...persistedPatch } = patch;
    const nextPrefs = {
      ...currentPrefs,
      translationEnabled: getController()?.snapshot().translationEnabled !== false,
      hudEnabled,
      ...persistedPatch,
    };
    if (
      typeof patch.hudEnabled === 'boolean' ||
      typeof patch.language === 'string' ||
      (persistTranslationPreference && typeof patch.translationEnabled === 'boolean')
    ) {
      if (typeof patch.hudEnabled === 'boolean') hudEnabled = patch.hudEnabled;
      const configPath = join(stateDir, 'config.json');
      try {
        await withProcessLease(
          join(stateDir, 'config.json.lock'),
          async () => {
            let cfg: Record<string, unknown> = { schema: 2 };
            try {
              const parsed = JSON.parse(await readFile(configPath, 'utf8'));
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                cfg = parsed as Record<string, unknown>;
              }
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
            }
            if (cfg.schema === undefined || cfg.schema === 2) {
              await atomicJson(configPath, {
                ...cfg,
                ...(typeof patch.hudEnabled === 'boolean' ? { hudEnabled } : {}),
                ...(typeof patch.language === 'string' ? { appLanguage: patch.language } : {}),
                ...(persistTranslationPreference && typeof patch.translationEnabled === 'boolean'
                  ? { translationEnabled: patch.translationEnabled }
                  : {}),
              });
            }
          },
          { timeoutMs: 5000 }
        );
      } catch (err) {
        console.error(
          `[GravityBox] saveRuntimePreferences(config.json) failed: ${sanitizeError((err as Error)?.message ?? String(err))}`
        );
      }
    }
    await atomicJson(join(stateDir, 'runtime-preferences.json'), nextPrefs);
  };

  const cache = () => {
    if (!store.isLoaded) return;
    const value = store.current;
    cacheChain = cacheChain
      .catch(() => {})
      .then(() => atomicJson(join(channelStateDir, 'last-valid-dictionary.json'), value));
    cacheChain.catch(() => {});
  };

  const bindController = (deps: {
    controller: Controller;
    usageManager: UsageStatsManager;
    cancelRunningDeepScan: () => void;
  }) => {
    const { controller, usageManager, cancelRunningDeepScan } = deps;
    const ensureDictionaryReady = async (): Promise<void> => {
      await ensureDictionaryFeedHydrated();
      const wasLoaded = store.isLoaded;
      const dictionary = await store.ensureLoaded();
      if (!wasLoaded) {
        cache();
        if (store.lastError) controller.dictionaryError(store.lastError);
        else controller.dictionaryError();
        await controller.update(dictionary);
      }
    };
    const applyLocalePreference = async (
      requested: string,
      resolved: ReturnType<typeof resolveLocale>,
      opts?: { persistTranslationPreference?: boolean }
    ) => {
      setActiveLocale(resolved);
      usageManager.invalidateCache();
      const nextDictInfo = await resolveDictionaryForLocale(baseDir, resolved);
      const shouldTranslate = !explicitTranslationDisabled && resolved !== 'en' && nextDictInfo.hasTargetDictionary;
      if (shouldTranslate) {
        await ensureDictionaryFeedHydrated();
        await store.setBaseDir(
          nextDictInfo.baseDir,
          nextDictInfo.baseDir === baseDir ? latestRemoteDictEntries : null
        );
        if (!store.isLoaded) {
          await store.ensureLoaded();
          cache();
        }
      } else if (store.isLoaded) {
        await store.setBaseDir(
          nextDictInfo.baseDir,
          nextDictInfo.baseDir === baseDir ? latestRemoteDictEntries : null
        );
      }
      await saveRuntimePreferences({
        language: requested,
        translationEnabled: shouldTranslate,
        ...(opts?.persistTranslationPreference ? { persistTranslationPreference: true } : {}),
      });
      if (!shouldTranslate) cancelRunningDeepScan();
      await controller.setLocale(resolved, requested, {
        ...(store.isLoaded && store.current ? { dictionary: store.current } : {}),
        hasTargetDictionary: nextDictInfo.hasTargetDictionary,
        translationEnabled: shouldTranslate,
      });
      return shouldTranslate;
    };

    cache();
    if (store.lastError) controller.dictionaryError(store.lastError);
    store.on('updated', dictionary => {
      cache();
      applyChain = controller.update(dictionary);
      applyChain.catch(() => controller.dictionaryError(bt('main.dict_partial_update')));
    });
    store.on('invalid', message => controller.dictionaryError(String(message)));
    store.on('valid', () => controller.dictionaryError());

    return { ensureDictionaryReady, applyLocalePreference };
  };

  return {
    store,
    dictionaryFeed,
    initialLang,
    initialDictInfo,
    initiallyPaused,
    hudEnabled,
    ensureDictionaryFeedHydrated,
    getApplyChain: () => applyChain,
    setExplicitTranslationPreference: (enabled: boolean) => {
      explicitTranslationDisabled = !enabled;
    },
    saveRuntimePreferences,
    bindController,
    awaitCacheChain: async () => {
      await cacheChain.catch(() => {});
    },
  };
}
