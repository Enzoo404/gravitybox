/**
 * 账号池管理兼容出口（薄 barrel）。
 *
 * 实际实现按职责拆分至 `src/accounts/manager-{storage,lifecycle,policy,session,refresh}.ts` 与 `src/accounts/manager.ts`。
 */

export {
  AccountsManager,
  type LiveQuotaObservedEvent,
} from './accounts/manager.js';

export {
  MockKeychainAdapter,
  SystemKeychainAdapter,
  WindowsCredentialManagerAdapter,
  buildGoOauthPayload,
  decodeKeychainOauthPayload,
  encodeKeychainOauthPayload,
  syncAccountToKeychain,
  type KeychainAdapter,
  type KeychainPayloadEncoding,
} from './account-keychain.js';

export {
  CloudQuotaAuthorityError,
  cloudOriginFromCommand,
  cloudProviderContextFromCommand,
  isFreeSubscriptionTier,
  isPaidSubscriptionTier,
  localRpcFetch,
  mergeSubscriptionTier,
  validCachedCloudProviderContext,
  type CloudProviderContext,
} from './account-probe.js';

export { resolveQuotaStaleSeconds } from './quota.js';

export {
  accountCredentialReadiness,
  accountErrorCode,
  cleanAndLocalizeRefreshError,
  CodedAccountError,
  computeAccountRevision,
  computeStandbyRefreshStatus,
  evaluateStandbyCandidate,
  familyLabel,
  formatResetCountdown,
  generateDeviceProfile,
  groupToQuotaGroup,
  hasExpiredQuotaWindow,
  localizeStoredQuotaError,
  mergeLiveQuotaSnapshot,
  modelQuotaFromNormalized,
  normalizedModelFromStored,
  pickNextReset,
  projectAccountForIpc,
  quotaSnapshotForRevision,
  refreshResetDescription,
  resolveEffectiveMonitoredModel,
  sanitizeJsonString,
  type Account,
  type AccountErrorCode,
  type AccountIndex,
  type AccountSummary,
  type AutoSwitchConfig,
  type AutoSwitchStrategy,
  type DeviceProfile,
  type LiveLanguageServerStatus,
  type ModelQuota,
  type ProjectedAccountForIpc,
  type QuotaBucket,
  type QuotaData,
  type QuotaGroup,
  type QuotaOverview,
  type QuotaOverviewWindowStatus,
  type QuotaRefreshState,
  type StandbyCandidateEvaluation,
  type StandbyRefreshMode,
  type StandbyRefreshStatus,
  type TokenData,
  type UpsertAccountInput,
} from './account-quota.js';

export {
  getGoogleClientId,
  getGoogleClientSecret,
} from './account-cloud.js';
