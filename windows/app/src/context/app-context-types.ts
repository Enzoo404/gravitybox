import type {
  AccountRecord,
  AccountsListReply,
  AppInfo,
  AutoSwitchConfig,
  AutoSwitchPreview,
  DashboardSummaryReply,
  EnvironmentNode,
  FixedUsagePeriodKey,
  LanguageSetting,
  LiveStatus,
  MaintenanceScanReply,
  PageKey,
  ProxyInfo,
  ProxyMode,
  ReleaseUpdateCheckReply,
  ThemeMode,
  UiConfig,
  UsagePeriodKey,
  UsageSummaryReply,
} from '../lib/types';
import type { ResolvedLocale } from '../lib/i18n';
import type { ToastMessage } from '../components/Toast';

export type { ToastMessage };

export interface ConfirmDialogState {
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  resolve: (confirmed: boolean) => void;
}

export interface UpdateCheckState {
  status:
    | 'idle'
    | 'checking'
    | 'upToDate'
    | 'available'
    | 'downloading'
    | 'verifying'
    | 'readyToInstall'
    | 'installing'
    | 'failed';
  currentVersion?: string;
  latestVersion?: string | null;
  tagName?: string | null;
  releaseUrl?: string | null;
  publishedAt?: string | null;
  changelog?: string | null;
  windowsInstallerAvailable?: boolean;
  installerUrl?: string | null;
  sha256Url?: string | null;
  downloadProgressPercent?: number | null;
  downloadedBytes?: number;
  totalBytes?: number | null;
  downloadSilent?: boolean;
  error?: string;
  errorCode?: string;
  retryAt?: number | null;
  checkedAt?: number;
}

export type ExactUsageRange = {
  startSec: number;
  endExclusiveSec: number;
  cycleWindow?: '5h' | 'weekly';
  cycleFamily?: string;
  cycleResetTime?: string;
};

export interface AppShellContextValue {
  windowRole: 'main' | 'tray';
  config: UiConfig;
  locale: ResolvedLocale;
  languageSetting: LanguageSetting;
  themeMode: ThemeMode;
  isDark: boolean;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  maskText: (raw: string | undefined | null) => string;
  activePage: PageKey;
  appInfo: AppInfo | null;
  updateCheck: UpdateCheckState;
  updateModalOpen: boolean;
  starPromptDismissed: boolean;
  toast: ToastMessage | null;
  confirmDialog: ConfirmDialogState | null;
}

export interface LiveStatusContextValue {
  reachable: boolean;
  status: LiveStatus;
  dashboard: DashboardSummaryReply | null;
  maintenanceScan: MaintenanceScanReply | null;
  proxyInfo: ProxyInfo | null;
  environments: EnvironmentNode[];
  sshEnvironments: EnvironmentNode[];
  sshWindowsCount: number;
  activeSshHosts: string[];
  remoteSyncing: boolean;
  relaunching: boolean;
  reconnecting: boolean;
}

export interface AccountsContextValue {
  accountsPayload: AccountsListReply | null;
  accounts: AccountRecord[];
  activeAccountId: string;
  hasPendingSwitch: boolean;
  autoSwitchConfig: AutoSwitchConfig;
  autoSwitchPreview: AutoSwitchPreview | null;
  quotaRefreshing: boolean;
  refreshingAccountIds: Set<string>;
  switchingAccount: boolean;
}

export interface UsageContextValue {
  usageByPeriod: Partial<Record<FixedUsagePeriodKey, UsageSummaryReply>>;
  usageLoading: Partial<Record<UsagePeriodKey, boolean>>;
  usageErrors: Partial<Record<string, string>>;
}

export interface AppActionsContextValue {
  updateConfig: (patch: Partial<UiConfig>) => Promise<void>;
  setLanguage: (lang: LanguageSetting) => Promise<void>;
  setThemeMode: (mode: ThemeMode) => Promise<void>;
  setActivePage: (page: PageKey) => void;
  openUpdateModal: () => void;
  closeUpdateModal: () => void;
  markStarClicked: () => void;
  checkForUpdates: (opts?: { silent?: boolean }) => Promise<ReleaseUpdateCheckReply | null>;
  startUpdateDownload: (opts?: { silent?: boolean }) => Promise<void>;
  cancelUpdateDownload: () => Promise<void>;
  demoteUpdateDownloadToBackground: () => void;
  installDownloadedUpdate: () => Promise<void>;
  refreshAll: (force?: boolean) => Promise<boolean | void>;
  fetchDashboard: (force?: boolean, environmentId?: string) => Promise<DashboardSummaryReply | null>;
  fetchAccounts: () => Promise<void>;
  fetchAutoSwitch: () => Promise<void>;
  fetchUsage: (
    period: UsagePeriodKey,
    force?: boolean,
    environmentId?: string,
    accountId?: string,
    startDate?: string,
    endDate?: string,
    exactRange?: ExactUsageRange,
  ) => Promise<UsageSummaryReply | null>;
  fetchMaintenanceScan: (retentionDays?: number, force?: boolean) => Promise<MaintenanceScanReply | null>;
  fetchProxy: (force?: boolean) => Promise<ProxyInfo | null>;
  applyProxy: (mode: ProxyMode, manualUrl?: string) => Promise<ProxyInfo>;
  refreshRemoteEnvironments: (environmentId?: string, opts?: { rethrow?: boolean }) => Promise<void>;
  refreshAllQuotas: (opts?: { silent?: boolean; rethrow?: boolean }) => Promise<void>;
  refreshSingleAccountQuota: (id: string, opts?: { rethrow?: boolean }) => Promise<void>;
  toggleLocalization: (enable: boolean) => Promise<void>;
  toggleHud: (enable: boolean) => Promise<void>;
  openAntigravity: () => Promise<void>;
  triggerSafeRelaunch: () => Promise<boolean | void>;
  closeAntigravitySafely: (
    timeoutMs?: number,
    purpose?: 'switch' | 'maintenance',
    preConfirmedBackgroundExit?: boolean,
  ) => Promise<{ closed: boolean; reason?: string }>;
  interactiveSwitchAccount: (acc: { id: string; email: string; name?: string }) => Promise<void>;
  reconnectBackend: () => Promise<void>;
  showToast: (message: string, error?: boolean) => void;
  clearToast: () => void;
  askConfirm: (opts: Omit<ConfirmDialogState, 'resolve'>) => Promise<boolean>;
}

export type AppContextValue = AppShellContextValue &
  LiveStatusContextValue &
  AccountsContextValue &
  UsageContextValue &
  AppActionsContextValue;
