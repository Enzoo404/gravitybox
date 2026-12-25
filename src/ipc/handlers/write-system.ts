import { bt, resolveLocale } from '../../i18n.js';
import {
  proxyUrlHasCredentials,
  redactProxyUrl,
  resolveEffectiveProxy,
  setRuntimeProxyConfig,
} from '../../proxy.js';
import type { IpcHandlerContext, IpcReplyFn, WriteCommandOutcome } from '../context.js';
import type { IpcCommandPayload } from '../protocol.js';

export async function handleSystemWriteCommand(
  command: string,
  parsed: IpcCommandPayload,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<WriteCommandOutcome> {
  if (command === 'proxy_set') {
    setRuntimeProxyConfig({
      mode: parsed.mode,
      ...(parsed.manualUrl !== undefined ? { manualUrl: parsed.manualUrl } : {}),
    });
    const resolved = await resolveEffectiveProxy({ forceRefreshSystem: true });
    if (ctx.usageManager.resetRemotePricingFailureCooldown() && ctx.usageManager.isAutoRemotePricingSyncEnabled()) {
      ctx.maybeScheduleAutoPricingSync('proxy_updated');
    }
    reply({
      ok: true,
      proxy: {
        mode: resolved.mode,
        manualUrl: redactProxyUrl(resolved.manualUrl) ?? '',
        effectiveUrl: redactProxyUrl(resolved.effectiveUrl),
        source: resolved.source,
        hasCredentials: proxyUrlHasCredentials(resolved.manualUrl),
      },
    });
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

  if (command === 'hud_set') {
    const nextHud = parsed.enabled !== false;
    await ctx.saveRuntimePreferences({ hudEnabled: nextHud });
    await ctx.controller.configureHud(nextHud);
    await ctx.awaitWriteChain();
    reply({ ok: true, status: ctx.controller.snapshot() });
    return 'replied';
  }

  if (command === 'privacy_mask_set') {
    const masked = parsed.enabled === true;
    await ctx.controller.setPrivacyMaskAccounts(masked);
    reply({ ok: true, privacyMaskAccounts: masked });
    return 'replied';
  }

  if (command === 'maintenance_smart_clear') {
    const cacheMaintenance = await ctx.getCacheMaintenance();
    reply(
      await cacheMaintenance.smartClear({
        scopes: parsed.scopes,
        retentionDays: parsed.retentionDays,
        keepLocalSnapshots: parsed.keepLocalSnapshots,
      })
    );
    return 'replied';
  }

  if (command === 'maintenance_clear') {
    const cacheMaintenance = await ctx.getCacheMaintenance();
    reply(await cacheMaintenance.clear(parsed.token, parsed.selectedNames));
    return 'replied';
  }

  if (command === 'maintenance_restore') {
    const cacheMaintenance = await ctx.getCacheMaintenance();
    reply(await cacheMaintenance.restore(parsed.snapshotId ?? parsed.id));
    return 'replied';
  }

  if (command === 'maintenance_preflight') {
    if (ctx.tasks.list().some(t => t.state === 'running')) throw new Error(bt('main.preflight_task_running'));
    const cacheMaintenance = await ctx.getCacheMaintenance();
    if (await cacheMaintenance.hasRunningConversation()) throw new Error(bt('main.preflight_agent_running'));
    reply(await ctx.controller.maintenancePreflight());
    return 'replied';
  }

  if (command === 'stop') {
    await ctx.runShutdownCleanup({ releaseLease: true });
    let finalized = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const finalizeExit = () => {
      if (finalized) return;
      finalized = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      process.exit(0);
    };
    fallbackTimer = setTimeout(() => {
      finalizeExit();
    }, 500);
    reply({ ok: true, status: ctx.controller.snapshot() }, () => {
      finalizeExit();
    });
    return 'replied';
  }

  return 'unhandled';
}
