import type { IpcHandlerContext, IpcReplyFn, WriteCommandOutcome } from './context.js';
import type { IpcCommandPayload } from './protocol.js';
import { tryHandleSyncSystemCommand, handleSystemReadCommand } from './handlers/read-system.js';

type ReadHandlerModule = typeof import('./handlers/read-accounts.js')
  | typeof import('./handlers/read-usage.js')
  | typeof import('./handlers/read-insights.js');

const SYSTEM_READ_COMMANDS = new Set<string>([
  'status',
  'dashboard_summary',
  'proxy_get',
  'maintenance_scan',
  'maintenance_history',
  'release_update_check',
  'release_update_download_start',
  'release_update_download_status',
  'release_update_download_cancel',
]);

const ACCOUNTS_READ_COMMANDS = new Set<string>([
  'account_list',
  'account_get',
  'account_switch_preflight',
  'account_recovery_info',
  'auto_switch_get',
  'auto_switch_best',
  'quota_refresh',
  'quota_refresh_start',
  'remote_quota_refresh',
]);

const USAGE_READ_COMMANDS = new Set<string>([
  'usage_snapshot_release',
  'usage_events',
  'usage_summary',
  'usage_ledger_review',
  'api_pricing_get',
  'pricing_sync_status',
  'dictionary_sync_status',
]);

const INSIGHTS_READ_COMMANDS = new Set<string>([
  'insights_summary',
  'annual_report',
  'insights_poster_svg',
]);

const SYSTEM_WRITE_COMMANDS = new Set<string>([
  'proxy_set',
  'hud_set',
  'privacy_mask_set',
  'maintenance_smart_clear',
  'maintenance_clear',
  'maintenance_restore',
  'maintenance_preflight',
  'stop',
]);

const USAGE_WRITE_COMMANDS = new Set<string>([
  'api_pricing_revalue_preview',
  'api_pricing_revalue',
  'api_pricing_revalue_rollback',
  'pricing_sync_set',
  'pricing_sync_check',
]);

const LOCALIZATION_WRITE_COMMANDS = new Set<string>([
  'shortcut_set',
  'dictionary_sync_set',
  'dictionary_sync_check',
  'dictionary_sync_clear',
  'metadata_scan_start',
  'language_set',
  'translation_set',
  'pause',
  'restore',
  'resume',
  'reapply',
  'toggle',
  'reload',
]);

const ACCOUNTS_WRITE_COMMANDS = new Set<string>([
  'account_save_current',
  'account_import_json',
  'account_import_local_scan',
  'account_import_cockpit',
  'account_export_backup',
  'account_upsert',
  'account_rename',
  'account_reorder',
  'account_delete',
  'account_switch',
  'account_recovery_clear',
  'account_switch_rollback',
  'account_oauth_begin',
  'account_oauth_status',
  'account_oauth_cancel',
  'account_add_token_start',
  'auto_switch_set',
  'auto_switch_best',
  'auto_switch_execute',
  'quota_refresh_all',
]);

let readAccountsMod: Promise<typeof import('./handlers/read-accounts.js')> | null = null;
let readUsageMod: Promise<typeof import('./handlers/read-usage.js')> | null = null;
let readInsightsMod: Promise<typeof import('./handlers/read-insights.js')> | null = null;
let writeSystemMod: Promise<typeof import('./handlers/write-system.js')> | null = null;
let writeUsageMod: Promise<typeof import('./handlers/write-usage.js')> | null = null;
let writeLocalizationMod: Promise<typeof import('./handlers/write-localization.js')> | null = null;
let writeAccountsMod: Promise<typeof import('./handlers/write-accounts.js')> | null = null;

function loadCached<T extends ReadHandlerModule | Record<string, unknown>>(
  slot: Promise<T> | null,
  assign: (next: Promise<T> | null) => void,
  loader: () => Promise<T>
): Promise<T> {
  if (slot) return slot;
  const p = loader().catch(err => {
    assign(null);
    throw err;
  });
  assign(p);
  return p;
}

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
  if (SYSTEM_READ_COMMANDS.has(command)) {
    return handleSystemReadCommand(command, parsed, reply, ctx);
  }
  if (ACCOUNTS_READ_COMMANDS.has(command)) {
    const mod = await loadCached(readAccountsMod, v => { readAccountsMod = v; }, () => import('./handlers/read-accounts.js'));
    return mod.handleAccountsReadCommand(command, parsed, reply, ctx);
  }
  if (USAGE_READ_COMMANDS.has(command)) {
    const mod = await loadCached(readUsageMod, v => { readUsageMod = v; }, () => import('./handlers/read-usage.js'));
    return mod.handleUsageReadCommand(command, parsed, reply, ctx);
  }
  if (INSIGHTS_READ_COMMANDS.has(command)) {
    const mod = await loadCached(readInsightsMod, v => { readInsightsMod = v; }, () => import('./handlers/read-insights.js'));
    return mod.handleInsightsReadCommand(command, parsed, reply, ctx);
  }
  return false;
}

export async function dispatchSerializedWriteCommand(
  command: string,
  parsed: IpcCommandPayload,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<WriteCommandOutcome> {
  if (SYSTEM_WRITE_COMMANDS.has(command)) {
    const mod = await loadCached(writeSystemMod, v => { writeSystemMod = v; }, () => import('./handlers/write-system.js'));
    return mod.handleSystemWriteCommand(command, parsed, reply, ctx);
  }
  if (USAGE_WRITE_COMMANDS.has(command)) {
    const mod = await loadCached(writeUsageMod, v => { writeUsageMod = v; }, () => import('./handlers/write-usage.js'));
    return mod.handleUsageWriteCommand(command, parsed, reply, ctx);
  }
  if (LOCALIZATION_WRITE_COMMANDS.has(command)) {
    const mod = await loadCached(writeLocalizationMod, v => { writeLocalizationMod = v; }, () => import('./handlers/write-localization.js'));
    return mod.handleLocalizationWriteCommand(command, parsed, reply, ctx);
  }
  if (ACCOUNTS_WRITE_COMMANDS.has(command)) {
    const mod = await loadCached(writeAccountsMod, v => { writeAccountsMod = v; }, () => import('./handlers/write-accounts.js'));
    return mod.handleAccountsWriteCommand(command, parsed, reply, ctx);
  }
  return 'unhandled';
}
