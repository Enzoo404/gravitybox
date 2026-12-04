import { join } from 'node:path';
import { atomicJson } from '../../files.js';
import { bt } from '../../i18n.js';
import type { IpcHandlerContext, IpcReplyFn } from '../context.js';
import type { WriteCommandOutcome } from './write-accounts.js';

export async function handleUsageWriteCommand(
  command: string,
  parsed: any,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<WriteCommandOutcome> {
  if (command === 'api_pricing_revalue_preview') {
    reply({
      ok: true,
      preview: await ctx.usageManager.previewRevalueHistory(
        parsed.mode === 'unpriced_only' ? 'unpriced_only' : 'force_all'
      ),
    });
    return 'replied';
  }

  if (command === 'api_pricing_revalue') {
    const mode = parsed.mode === 'unpriced_only' ? 'unpriced_only' : 'force_all';
    reply({
      ok: true,
      ...(await ctx.usageManager.revalueHistory(parsed.confirm === true, {
        mode,
        previewId: typeof parsed.previewId === 'string' ? parsed.previewId : undefined,
      })),
    });
    return 'replied';
  }

  if (command === 'api_pricing_revalue_rollback') {
    reply({
      ok: true,
      ...(await ctx.usageManager.restoreRevalueHistory(String(parsed.previewId ?? ''), parsed.confirm === true)),
    });
    return 'replied';
  }

  if (command === 'pricing_sync_set') {
    await atomicJson(join(ctx.stateDir, 'pricing-preferences.json'), { enabled: parsed.enabled === true });
    ctx.usageManager.setAutoRemotePricingSync(parsed.enabled === true);
    if (parsed.enabled === true) ctx.maybeScheduleAutoPricingSync('enabled');
    reply({ ok: true });
    return 'replied';
  }

  if (command === 'pricing_sync_check') {
    // 安全红线：严禁从 IPC 接受外部 feedUrl，仅允许内置官方白名单源或受控测试环境变量
    if (parsed.feedUrl !== undefined || parsed.url !== undefined) {
      throw new Error(bt('main.pricing_feed_invalid'));
    }
    const res = await ctx.usageManager.syncRemotePricing(undefined, true);
    const catalogPayload = await ctx.buildPricingCatalogPayload();
    reply({ ok: true, ...res, ...catalogPayload, status: await ctx.usageManager.getPricingSyncStatus() });
    return 'replied';
  }

  return 'unhandled';
}
