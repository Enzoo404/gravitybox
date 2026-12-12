import { parseCustomTimeRange } from '../../usage-speed.js';
import { projectUsagePeriodSummary } from '../../ipc-projections.js';
import type { IpcHandlerContext, IpcReplyFn } from '../context.js';

export async function handleUsageReadCommand(
  command: string,
  parsed: any,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<boolean> {
  if (command === 'pricing_sync_status') {
    await ctx.syncActiveOfficialModelsToUsageManager();
    reply({ ok: true, status: await ctx.usageManager.getPricingSyncStatus() });
    return true;
  }

  if (command === 'dictionary_sync_status') {
    await ctx.ensureDictionaryFeedHydrated();
    reply({ ok: true, status: ctx.dictionaryFeed.getStatus() });
    return true;
  }

  if (command === 'usage_ledger_review') {
    reply({ ok: true, review: await ctx.usageManager.ledgerReview(ctx.signal) });
    return true;
  }

  if (command === 'usage_snapshot_release') {
    ctx.usageManager.releaseSnapshot(String(parsed.snapshotId ?? ''));
    reply({ ok: true });
    return true;
  }

  if (command === 'usage_events') {
    const period = ['today', '7d', '30d', 'all', 'custom'].includes(String(parsed.period)) ? String(parsed.period) : 'today';
    const hasSnapshotId = typeof parsed.snapshotId === 'string' && parsed.snapshotId.trim().length > 0;
    const hasExplicitDates =
      parsed.startDate !== undefined ||
      parsed.endDate !== undefined ||
      parsed.startSec !== undefined ||
      parsed.endExclusiveSec !== undefined;
    const customRange =
      period === 'custom' && (hasExplicitDates || !hasSnapshotId)
        ? parseCustomTimeRange({
            startDate: parsed.startDate,
            endDate: parsed.endDate,
            startSec: parsed.startSec,
            endExclusiveSec: parsed.endExclusiveSec,
            cycleWindow: parsed.cycleWindow,
            cycleFamily: parsed.cycleFamily,
            cycleResetTime: parsed.cycleResetTime,
          })
        : undefined;
    const force = Boolean(parsed.force);
    const targetAccountId = typeof parsed.accountId === 'string' && parsed.accountId ? parsed.accountId : undefined;
    const targetEnvironmentId =
      typeof parsed.environmentId === 'string' && parsed.environmentId ? parsed.environmentId : undefined;
    if (force || ctx.getAccountSyncedAt() === 0) {
      await ctx.syncActiveAccountToUsageManager().catch(() => {});
    } else {
      void ctx.syncActiveAccountToUsageManager().catch(() => {});
    }
    if (force) {
      await ctx.runBoundedRemoteSyncForDemand(12_000, ctx.signal);
    } else {
      ctx.syncRemoteTargetStateAndMaybeTriggerSync();
    }
    if (ctx.signal?.aborted) { reply({ ok: false, error: 'aborted' }); return true; }
    reply({
      ok: true,
      ...(await ctx.usageManager.getUsageEvents(
        period,
        String(parsed.query ?? ''),
        Number(parsed.offset),
        Number(parsed.limit),
        typeof parsed.snapshotId === 'string' ? parsed.snapshotId : undefined,
        parsed.pinSnapshot === true,
        force,
        targetAccountId,
        targetEnvironmentId,
        customRange,
        typeof parsed.cursor === 'string' && parsed.cursor.trim() ? parsed.cursor.trim() : undefined,
        ctx.signal
      )),
    });
    return true;
  }

  if (command === 'usage_summary') {
    const force = Boolean(parsed.force);
    const rawPeriod = parsed.period;
    const customRange =
      rawPeriod === 'custom'
        ? parseCustomTimeRange({
            startDate: parsed.startDate,
            endDate: parsed.endDate,
            startSec: parsed.startSec,
            endExclusiveSec: parsed.endExclusiveSec,
            cycleWindow: parsed.cycleWindow,
            cycleFamily: parsed.cycleFamily,
            cycleResetTime: parsed.cycleResetTime,
          })
        : undefined;
    const targetAccountId = typeof parsed.accountId === 'string' && parsed.accountId ? parsed.accountId : undefined;
    const targetEnvironmentId =
      typeof parsed.environmentId === 'string' && parsed.environmentId ? parsed.environmentId : undefined;
    if (force || ctx.getAccountSyncedAt() === 0) {
      await ctx.syncActiveAccountToUsageManager().catch(() => {});
    } else {
      void ctx.syncActiveAccountToUsageManager().catch(() => {});
    }
    if (force) {
      await ctx.runBoundedRemoteSyncForDemand(12_000, ctx.signal);
    } else {
      ctx.syncRemoteTargetStateAndMaybeTriggerSync();
    }
    if (ctx.signal?.aborted) { reply({ ok: false, error: 'aborted' }); return true; }
    const usage = await ctx.usageManager.getUsageSummary(force, targetAccountId, targetEnvironmentId, customRange, ctx.signal);
    if (usage.generated_at && usage.generated_at > 0) {
      ctx.setCachedLocalUsageSyncedAtSec(usage.generated_at);
    }
    const envSnapshot = ctx.buildUnifiedEnvironmentSnapshot({
      availableEnvironments: usage.available_environments,
    });
    reply(
      projectUsagePeriodSummary(usage, rawPeriod, {
        includeAllPeriods:
          (!targetAccountId || targetAccountId === 'all') && (!targetEnvironmentId || targetEnvironmentId === 'all'),
        environmentsSnapshot: envSnapshot,
      })
    );
    return true;
  }

  if (command === 'api_pricing_get') {
    const catalogPayload = await ctx.buildPricingCatalogPayload();
    reply({
      ok: true,
      ...catalogPayload,
      status: await ctx.usageManager.getPricingSyncStatus(),
    });
    return true;
  }

  return false;
}
