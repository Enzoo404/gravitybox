import { NAVIGATION_VERSION } from './navigation';
import type { UiConfig } from './types';

export const DEFAULT_UI_CONFIG: UiConfig = {
  schema: 2,
  lastPage: 0,
  lastPageKey: 'overview',
  navigationVersion: NAVIGATION_VERSION,
  quotaRefreshMinutes: 0,
  hudEnabled: true,
  translationEnabled: true,
  autoPricingSyncEnabled: false,
  autoDictionarySyncEnabled: false,
  launchAntigravityOnStart: false,
  syncAntigravityLifecycle: false,
  autoUpdateEnabled: false,
  accountsCollapsed: false,
  menuSelectedTab: 0,
  menuUsagePeriod: 0,
  menuUsageEnvironmentId: 'all',
  menuTrendMetric: 'tokens',
  applicationChannel: 'stable',
  appLanguage: 'system',
  themeMode: 'system',
  antigravityProxyMode: 'off',
  antigravityProxyManualUrl: '',
  privacyMaskAccounts: false,
};

export function createDefaultUiConfig(): UiConfig {
  return { ...DEFAULT_UI_CONFIG };
}
