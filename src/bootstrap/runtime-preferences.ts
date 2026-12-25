import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Controller } from '../controller.js';
import { atomicJson, readOptionalJson, sanitizeError } from '../files.js';
import { resolveInitialRuntimeLanguage, resolveLocale, setActiveLocale } from '../i18n.js';
import { withProcessLease } from '../process-lock.js';
import type { UsageStatsManager } from '../usage.js';

export interface RuntimePreferencesInitOptions {
  stateDir: string;
  channelStateDir: string;
  explicitLocaleArg: string | undefined;
  effectiveInitialSystemLocales: string[] | undefined;
  configuredAppLanguage: unknown;
  configuredHudEnabled: unknown;
}

export interface RuntimePreferencesPatch {
  language?: string;
  hudEnabled?: boolean;
}

export interface RuntimePreferencesHandle {
  initialLang: { configuredLanguage: string; resolvedLocale: ReturnType<typeof resolveLocale> };
  hudEnabled: boolean;
  saveRuntimePreferences: (patch: RuntimePreferencesPatch) => Promise<void>;
  bindController: (deps: { controller: Controller; usageManager: UsageStatsManager }) => {
    applyLocalePreference: (requested: string, resolved: ReturnType<typeof resolveLocale>) => Promise<boolean>;
  };
}

export async function createRuntimePreferences(
  options: RuntimePreferencesInitOptions,
): Promise<RuntimePreferencesHandle> {
  const {
    stateDir,
    channelStateDir,
    explicitLocaleArg,
    effectiveInitialSystemLocales,
    configuredAppLanguage,
    configuredHudEnabled,
  } = options;

  await mkdir(channelStateDir, { recursive: true, mode: 0o700 });

  const runtimePrefs = await readOptionalJson<{
    language?: string;
    translationEnabled?: boolean;
    hudEnabled?: boolean;
  }>(join(stateDir, 'runtime-preferences.json'), 'runtime-preferences.json');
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

  let hudEnabled = typeof configuredHudEnabled === 'boolean' ? configuredHudEnabled : true;
  if (runtimePrefs && typeof configuredHudEnabled !== 'boolean' && typeof runtimePrefs.hudEnabled === 'boolean') {
    hudEnabled = runtimePrefs.hudEnabled;
  }

  const saveRuntimePreferences = async (patch: RuntimePreferencesPatch) => {
    const currentPrefs =
      (await readOptionalJson<Record<string, unknown>>(
        join(stateDir, 'runtime-preferences.json'),
        'runtime-preferences.json',
      )) ?? {};
    const nextPrefs: Record<string, unknown> = { ...currentPrefs };
    delete nextPrefs.translationEnabled;
    if (patch.language !== undefined) nextPrefs.language = patch.language;
    if (patch.hudEnabled !== undefined) nextPrefs.hudEnabled = patch.hudEnabled;
    await atomicJson(join(stateDir, 'runtime-preferences.json'), nextPrefs);

    const configPath = join(stateDir, 'config.json');
    try {
      await withProcessLease(
        join(stateDir, 'config.json.lock'),
        async () => {
          const currentConfig = (await readOptionalJson<Record<string, unknown>>(configPath, 'config.json')) ?? {};
          if (currentConfig.schema === undefined || currentConfig.schema === 2) {
            const nextConfig: Record<string, unknown> = { ...currentConfig };
            delete nextConfig.translationEnabled;
            delete nextConfig.autoDictionarySyncEnabled;
            if (patch.language !== undefined) nextConfig.appLanguage = patch.language;
            if (patch.hudEnabled !== undefined) nextConfig.hudEnabled = patch.hudEnabled;
            await atomicJson(configPath, nextConfig);
          }
        },
        { timeoutMs: 5000 },
      );
    } catch (err) {
      console.error(
        `[GravityBox] saveRuntimePreferences(config.json) failed: ${sanitizeError((err as Error)?.message ?? String(err))}`,
      );
    }
  };

  const bindController = ({
    controller,
    usageManager,
  }: {
    controller: Controller;
    usageManager: UsageStatsManager;
  }) => {
    const applyLocalePreference = async (
      requested: string,
      resolved: ReturnType<typeof resolveLocale>,
    ): Promise<boolean> => {
      setActiveLocale(resolved);
      usageManager.invalidateCache();
      await saveRuntimePreferences({ language: requested });
      await controller.setLocale(resolved, requested);
      return true;
    };
    return { applyLocalePreference };
  };

  return {
    initialLang,
    hudEnabled,
    saveRuntimePreferences,
    bindController,
  };
}
