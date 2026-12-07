import { bt } from '../../i18n.js';
import { redactProxyUrl, resolveEffectiveProxy, setRuntimeProxyConfig } from '../../proxy.js';
import { extractWorkspacePrefsPatch } from '../../workspace-prefs.js';
import type { IpcHandlerContext, IpcReplyFn } from '../context.js';
import type { WriteCommandOutcome } from './write-accounts.js';

export async function handleSystemWriteCommand(
  command: string,
  parsed: any,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<WriteCommandOutcome> {
  if (command === 'proxy_set') {
    setRuntimeProxyConfig({
      mode: parsed.mode,
      ...(parsed.manualUrl !== undefined ? { manualUrl: parsed.manualUrl } : {}),
    });
    const resolved = await resolveEffectiveProxy({ forceRefreshSystem: true });
    if (ctx.dictionaryFeed.resetFailureCooldown() && ctx.dictionaryFeed.isAutoSyncEnabled()) {
      ctx.maybeScheduleAutoDictionarySync('proxy_updated');
    }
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
      },
    });
    return 'replied';
  }

  if (command === 'hud_set') {
    const nextHud = parsed.enabled !== false;
    await ctx.saveRuntimePreferences({ hudEnabled: nextHud });
    await ctx.controller.configureHud(nextHud);
    await ctx.awaitWriteChain();
    reply({ ok: true, status: ctx.controller.snapshot() });
    return 'replied';
  }

  if (command === 'workspace_prefs_set') {
    const patch = extractWorkspacePrefsPatch(parsed?.prefs ?? parsed);
    const prefs = await ctx.controller.setWorkspacePrefs(patch);
    await ctx.awaitWriteChain();
    reply({ ok: true, prefs });
    return 'replied';
  }

  if (command === 'workspace_conversation_create') {
    const conversation = await ctx.controller.getWorkspaceService().createConversation({
      projectId: typeof parsed.projectId === 'string' ? parsed.projectId : '',
      title: typeof parsed.title === 'string' ? parsed.title : undefined,
      model: typeof parsed.model === 'string' ? parsed.model : undefined,
    });
    reply({ ok: true, conversation });
    return 'replied';
  }

  if (command === 'workspace_conversation_update') {
    const annotationsRaw = parsed?.annotations && typeof parsed.annotations === 'object' ? parsed.annotations : {};
    const conversation = await ctx.controller.getWorkspaceService().updateConversation({
      conversationId: typeof parsed.conversationId === 'string' ? parsed.conversationId : '',
      annotations: {
        ...(typeof annotationsRaw.title === 'string' ? { title: annotationsRaw.title } : {}),
        ...(typeof annotationsRaw.pinned === 'boolean' ? { pinned: annotationsRaw.pinned } : {}),
        ...(typeof annotationsRaw.archived === 'boolean' ? { archived: annotationsRaw.archived } : {}),
        ...(typeof annotationsRaw.starred === 'boolean' ? { starred: annotationsRaw.starred } : {}),
      },
    });
    reply({ ok: true, conversation });
    return 'replied';
  }

  if (command === 'maintenance_smart_clear') {
    reply(
      await ctx.cacheMaintenance.smartClear({
        scopes: parsed.scopes,
        retentionDays: parsed.retentionDays,
        keepLocalSnapshots: parsed.keepLocalSnapshots,
      })
    );
    return 'replied';
  }

  if (command === 'maintenance_clear') {
    reply(await ctx.cacheMaintenance.clear(parsed.token, parsed.selectedNames));
    return 'replied';
  }

  if (command === 'maintenance_restore') {
    reply(await ctx.cacheMaintenance.restore(parsed.snapshotId ?? parsed.id));
    return 'replied';
  }

  if (command === 'maintenance_preflight') {
    if (ctx.tasks.list().some(t => t.state === 'running')) throw new Error(bt('main.preflight_task_running'));
    if (await ctx.cacheMaintenance.hasRunningConversation()) throw new Error(bt('main.preflight_agent_running'));
    reply(await ctx.controller.maintenancePreflight());
    return 'replied';
  }

  if (command === 'stop') {
    await ctx.runShutdownCleanup({ releaseLease: false });
    let finalized = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const finalizeExit = async () => {
      if (finalized) return;
      finalized = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      await ctx.getBackendLease()?.release().catch(() => {});
      process.exit(0);
    };
    fallbackTimer = setTimeout(() => {
      void finalizeExit();
    }, 500);
    reply({ ok: true, status: ctx.controller.snapshot() }, () => {
      void finalizeExit();
    });
    return 'replied';
  }

  return 'unhandled';
}
