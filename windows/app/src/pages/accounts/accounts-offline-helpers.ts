export type AccountsOfflineMode = 'none' | 'offline_empty' | 'offline_cached';

export function resolveAccountsOfflineMode(params: { reachable: boolean; accountCount: number }): AccountsOfflineMode {
  if (params.reachable) return 'none';
  return params.accountCount > 0 ? 'offline_cached' : 'offline_empty';
}

export function canOpenConfigDirOffline(params: { reachable: boolean; busy: boolean; hasStateDir: boolean }): boolean {
  if (params.busy) return false;
  return params.reachable || params.hasStateDir;
}
