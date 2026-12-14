import type { IpcHandlerContext, IpcReplyFn, WriteCommandOutcome } from './context.js';
import type { IpcCommandPayload } from './protocol.js';
import { tryHandleSyncSystemCommand, handleSystemReadCommand } from './handlers/read-system.js';
import { handleAccountsReadCommand } from './handlers/read-accounts.js';
import { handleUsageReadCommand } from './handlers/read-usage.js';
import { handleInsightsReadCommand } from './handlers/read-insights.js';
import { handleAccountsWriteCommand } from './handlers/write-accounts.js';
import { handleUsageWriteCommand } from './handlers/write-usage.js';
import { handleLocalizationWriteCommand } from './handlers/write-localization.js';
import { handleSystemWriteCommand } from './handlers/write-system.js';

export const CONCURRENT_ASYNC_READ_COMMANDS = new Set<string>([
  'status',
  'dashboard_summary',
  'account_list',
  'account_get',
  'account_switch_preflight',
  'proxy_get',
  'maintenance_scan',
  'maintenance_history',
  'account_recovery_info',
  'auto_switch_get',
  'usage_snapshot_release',
  'usage_events',
  'usage_summary',
  'insights_summary',
  'annual_report',
  'insights_poster_svg',
  'usage_ledger_review',
  'api_pricing_get',
  'pricing_sync_status',
  'dictionary_sync_status',
  'quota_refresh',
  'quota_refresh_start',
  'remote_quota_refresh',
  'release_update_check',
  'release_update_download_start',
  'release_update_download_status',
  'release_update_download_cancel',
]);

export function isConcurrentReadCommand(command: string, parsed: IpcCommandPayload): boolean {
  return CONCURRENT_ASYNC_READ_COMMANDS.has(command) || (command === 'auto_switch_best' && parsed?.execute !== true);
}

export { tryHandleSyncSystemCommand };

export async function dispatchConcurrentReadCommand(
  command: string,
  parsed: IpcCommandPayload,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<boolean> {
  if (await handleSystemReadCommand(command, parsed, reply, ctx)) return true;
  if (await handleAccountsReadCommand(command, parsed, reply, ctx)) return true;
  if (await handleUsageReadCommand(command, parsed, reply, ctx)) return true;
  if (await handleInsightsReadCommand(command, parsed, reply, ctx)) return true;
  return false;
}

export async function dispatchSerializedWriteCommand(
  command: string,
  parsed: IpcCommandPayload,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<WriteCommandOutcome> {
  const sysRes = await handleSystemWriteCommand(command, parsed, reply, ctx);
  if (sysRes !== 'unhandled') return sysRes;
  const usageRes = await handleUsageWriteCommand(command, parsed, reply, ctx);
  if (usageRes !== 'unhandled') return usageRes;
  const l10nRes = await handleLocalizationWriteCommand(command, parsed, reply, ctx);
  if (l10nRes !== 'unhandled') return l10nRes;
  const accRes = await handleAccountsWriteCommand(command, parsed, reply, ctx);
  if (accRes !== 'unhandled') return accRes;
  return 'unhandled';
}
