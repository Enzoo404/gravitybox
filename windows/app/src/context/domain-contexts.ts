import { createContext, useContext } from 'react';
import type {
  AccountsContextValue,
  AppActionsContextValue,
  AppContextValue,
  AppShellContextValue,
  LiveStatusContextValue,
  UsageContextValue,
} from './app-context-types';

export const AppShellContext = createContext<AppShellContextValue | null>(null);
export const LiveStatusContext = createContext<LiveStatusContextValue | null>(null);
export const AccountsContext = createContext<AccountsContextValue | null>(null);
export const UsageContext = createContext<UsageContextValue | null>(null);
export const AppActionsContext = createContext<AppActionsContextValue | null>(null);
export const AppContext = createContext<AppContextValue | null>(null);

export function useAppShell(): AppShellContextValue {
  const ctx = useContext(AppShellContext);
  if (!ctx) throw new Error('useAppShell must be used within AppProvider');
  return ctx;
}

export function useLiveStatus(): LiveStatusContextValue {
  const ctx = useContext(LiveStatusContext);
  if (!ctx) throw new Error('useLiveStatus must be used within AppProvider');
  return ctx;
}

export function useAccountsState(): AccountsContextValue {
  const ctx = useContext(AccountsContext);
  if (!ctx) throw new Error('useAccountsState must be used within AppProvider');
  return ctx;
}

export function useUsageState(): UsageContextValue {
  const ctx = useContext(UsageContext);
  if (!ctx) throw new Error('useUsageState must be used within AppProvider');
  return ctx;
}

export function useAppActions(): AppActionsContextValue {
  const ctx = useContext(AppActionsContext);
  if (!ctx) throw new Error('useAppActions must be used within AppProvider');
  return ctx;
}
