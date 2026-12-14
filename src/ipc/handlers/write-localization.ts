import { bt, getActiveLocale, resolveLocale } from '../../i18n.js';
import type { IpcHandlerContext, IpcReplyFn, WriteCommandOutcome } from '../context.js';
import type { IpcCommandPayload } from '../protocol.js';

export async function handleLocalizationWriteCommand(
  command: string,
  parsed: IpcCommandPayload,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<WriteCommandOutcome> {
  if (command === 'shortcut_set') {
    if (!ctx.fixture) throw new Error(bt('main.shortcut_removed'));
    await ctx.controller.configureShortcut(parsed.enabled === true);
    reply({ ok: true });
    return 'replied';
  }

  if (command === 'dictionary_sync_set') {
    await ctx.ensureDictionaryFeedHydrated();
    const enabled = parsed.enabled === true;
    await ctx.dictionaryFeed.setAutoSyncEnabled(enabled);
    if (enabled) ctx.maybeScheduleAutoDictionarySync('enabled');
    reply({ ok: true, status: ctx.dictionaryFeed.getStatus() });
    return 'replied';
  }

  if (command === 'dictionary_sync_check') {
    await ctx.ensureDictionaryFeedHydrated();
    const res = await ctx.dictionaryFeed.syncNow({ force: true });
    await ctx.awaitWriteAndCacheChains();
    reply({ ok: true, ...res, status: ctx.dictionaryFeed.getStatus() });
    return 'replied';
  }

  if (command === 'dictionary_sync_clear') {
    await ctx.ensureDictionaryFeedHydrated();
    const syncStatus = await ctx.dictionaryFeed.clearRemoteCache();
    await ctx.awaitWriteAndCacheChains();
    reply({ ok: true, status: syncStatus });
    return 'replied';
  }

  if (command === 'metadata_scan_start') {
    await ctx.ensureDictionaryReady();
    const taskId = ctx.tasks.begin('deep-scan', bt('main.task.deep_scan_title'), async (signal, _progress, commit) =>
      ctx.controller.metadataScan(signal, parsed.nativeMenus, commit)
    );
    reply({ ok: true, taskId });
    return 'replied';
  }

  if (command === 'language_set') {
    const requested = typeof parsed.language === 'string' && parsed.language.trim() ? parsed.language.trim() : 'system';
    const systemLocales = Array.isArray(parsed.systemLocales)
      ? parsed.systemLocales.filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0)
      : undefined;
    const resolved = resolveLocale(requested, systemLocales?.length ? systemLocales : undefined);
    await ctx.applyLocalePreference(requested, resolved);
    return 'status';
  }

  if (command === 'translation_set') {
    const enable = parsed.enabled !== false;
    if (!enable) {
      ctx.setExplicitTranslationPreference(false);
      await ctx.saveRuntimePreferences({ translationEnabled: false, persistTranslationPreference: true });
      ctx.cancelRunningDeepScan();
      await ctx.controller.pause();
      return 'status';
    }
    if (getActiveLocale() === 'en') {
      reply({
        ok: false,
        errorCode: 'translation_unavailable_in_english',
        error: bt('main.translation.english_locale'),
      });
      return 'replied';
    }
    ctx.setExplicitTranslationPreference(true);
    await ctx.ensureDictionaryReady();
    await ctx.saveRuntimePreferences({ translationEnabled: true, persistTranslationPreference: true });
    await ctx.controller.resume();
    return 'status';
  }

  if (command === 'pause' || command === 'restore') {
    ctx.setExplicitTranslationPreference(false);
    await ctx.saveRuntimePreferences({ translationEnabled: false, persistTranslationPreference: true });
    ctx.cancelRunningDeepScan();
    await ctx.controller.pause();
    return 'status';
  }

  if (command === 'resume' || command === 'reapply') {
    if (getActiveLocale() === 'en') {
      reply({
        ok: false,
        errorCode: 'translation_unavailable_in_english',
        error: bt('main.translation.english_locale'),
      });
      return 'replied';
    }
    ctx.setExplicitTranslationPreference(true);
    await ctx.ensureDictionaryReady();
    await ctx.saveRuntimePreferences({ translationEnabled: true, persistTranslationPreference: true });
    await ctx.controller.resume();
    return 'status';
  }

  if (command === 'toggle') {
    if (!ctx.fixture) throw new Error(bt('main.shortcut_removed'));
    await ctx.ensureDictionaryReady();
    await ctx.controller.toggleLanguage();
    return 'status';
  }

  if (command === 'reload') {
    await ctx.ensureDictionaryReady();
    await ctx.store.reload();
    return 'status';
  }

  return 'unhandled';
}
