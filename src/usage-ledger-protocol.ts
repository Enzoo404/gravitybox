import type { LedgerEvent } from './usage-types.js';

/**
 * UsageLedger 主进程 ↔ Worker 强类型协议契约，消除散落的裸字符串操作名与未类型化消息载荷。
 */
export type UsageLedgerReadOperation =
  | 'load'
  | 'review'
  | 'locks'
  | 'receipts'
  | 'local-source-receipts'
  | 'load-quota-snapshots'
  | 'query-insights'
  | 'query-annual-report'
  | 'ledger-state'
  | 'version'
  | 'events'
  | 'conversations'
  | 'aggregate'
  | 'count';

export type UsageLedgerWriteOperation =
  | 'save'
  | 'save-locks'
  | 'revalue'
  | 'renew'
  | 'prune'
  | 'compact'
  | 'purge-forked-clones'
  | 'import-legacy-baseline'
  | 'backfill-index-step'
  | 'record-quota-snapshots';

export type UsageLedgerOperation = UsageLedgerReadOperation | UsageLedgerWriteOperation;

export const USAGE_LEDGER_CANCELLABLE_READ_OPERATIONS: ReadonlySet<UsageLedgerOperation> = new Set<UsageLedgerReadOperation>([
  'load',
  'review',
  'locks',
  'receipts',
  'local-source-receipts',
  'load-quota-snapshots',
  'query-insights',
  'query-annual-report',
  'ledger-state',
  'version',
  'events',
  'conversations',
  'aggregate',
  'count',
]);

export const USAGE_LEDGER_LONG_TIMEOUT_OPERATIONS: ReadonlySet<UsageLedgerOperation> = new Set<UsageLedgerOperation>([
  'save',
  'aggregate',
  'revalue',
  'compact',
  'prune',
  'purge-forked-clones',
  'query-insights',
  'query-annual-report',
  'import-legacy-baseline',
]);

export const USAGE_LEDGER_LEASELESS_READ_OPERATIONS: ReadonlySet<UsageLedgerOperation> = new Set<UsageLedgerOperation>([
  'load',
  'review',
  'locks',
  'receipts',
  'local-source-receipts',
  'load-quota-snapshots',
  'query-insights',
  'query-annual-report',
  'ledger-state',
  'version',
]);

export interface UsageLedgerWorkerRequestPayload {
  locale?: string;
  path: string;
  legacyPath: string;
  operation: UsageLedgerOperation;
  events?: LedgerEvent[];
  options?: unknown;
  /** True when caller holds the cross-process ledger lease (`path + '.lock'`). */
  hasProcessLease?: boolean;
}

export interface UsageLedgerWorkerMessage extends UsageLedgerWorkerRequestPayload {
  id: string;
}

export type UsageLedgerWorkerResponse =
  | { id?: string; ok: true; value: unknown; schemaVersion?: number }
  | { id?: string; ok: false; error: string };
