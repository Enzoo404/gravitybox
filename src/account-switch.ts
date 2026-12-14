/**
 * 账号切换与事务回滚兼容出口（薄 barrel）。
 *
 * 实际实现按职责拆分至 `src/accounts/switch-{db,journal,cli-and-reconcile,purges,service}.ts`。
 */

export { removeTopicRow, replaceTopicRow } from './upstream/state-vscdb-schema.js';
export { DatabaseTransaction } from './accounts/switch-db.js';
export { journalReferencesAccount } from './accounts/switch-journal.js';
export { AccountSwitchService } from './accounts/switch-service.js';
