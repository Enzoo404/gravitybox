import {
  useCallback,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { UsageCacheCoordinator } from '../lib/usage-cache-state';
import { backendRequest } from '../lib/tauri';
import type {
  AccountsListReply,
  AutoSwitchConfig,
  AutoSwitchPreview,
  DashboardSummaryReply,
  FixedUsagePeriodKey,
  LiveStatus,
  MaintenanceScanReply,
  ProxyInfo,
  UsagePeriodKey,
  UsageSummaryReply,
} from '../lib/types';

export interface UseBackendQueriesParams {
  windowRole: 'main' | 'tray';
  mountedRef: MutableRefObject<boolean>;
  quotaRefreshMinutesRef: MutableRefObject<number>;
  remoteSyncRevisionRef: MutableRefObject<string | number>;
}

export function buildUsageCacheKey(
  period: UsagePeriodKey,
  environmentId?: string,
  accountId?: string,
  startDate?: string,
  endDate?: string,
  exactRange?: {
    startSec: number;
    endExclusiveSec: number;
  },
): string {
  const isAllEnv = !environmentId || environmentId === 'all';
  const isAllAcc = !accountId || accountId === 'all';
  const cleanStart = (startDate ?? '').trim();
  const cleanEnd = (endDate ?? '').trim();
  const hasExact =
    period === 'custom' &&
    Boolean(exactRange) &&
    Number.isFinite(exactRange!.startSec) &&
    Number.isFinite(exactRange!.endExclusiveSec) &&
    exactRange!.endExclusiveSec > exactRange!.startSec;
  const resolvedEnv = isAllEnv ? 'all' : environmentId;
  const resolvedAcc = isAllAcc ? 'all' : accountId;
  const periodToken =
    period === 'custom'
      ? hasExact
        ? `custom:ts:${exactRange!.startSec}..${exactRange!.endExclusiveSec}`
        : `custom:${cleanStart}..${cleanEnd}`
      : period;
  return isAllEnv && isAllAcc ? periodToken : `${periodToken}|env=${resolvedEnv}|acc=${resolvedAcc}`;
}

export function useBackendQueries({
  mountedRef,
  quotaRefreshMinutesRef,
  remoteSyncRevisionRef,
}: UseBackendQueriesParams) {
  const [reachable, setReachable] = useState<boolean>(false);
  const [status, setStatus] = useState<LiveStatus>({ mode: 'starting' });
  const [dashboard, setDashboard] = useState<DashboardSummaryReply | null>(null);
  const [accountsPayload, setAccountsPayload] = useState<AccountsListReply | null>(null);
  const [autoSwitchConfig, setAutoSwitchConfig] = useState<AutoSwitchConfig>({
    enabled: false,
    strategy: 'priority',
    monitored_model: 'all',
    reserve_percentage: 10,
    candidate_min_percentage: 30,
  });
  const [autoSwitchPreview, setAutoSwitchPreview] = useState<AutoSwitchPreview | null>(null);
  const [usageByPeriod, setUsageByPeriod] = useState<Partial<Record<FixedUsagePeriodKey, UsageSummaryReply>>>({});
  const [usageLoading, setUsageLoading] = useState<Partial<Record<UsagePeriodKey, boolean>>>({});
  const [usageErrors, setUsageErrors] = useState<Partial<Record<string, string>>>({});
  const [maintenanceScan, setMaintenanceScan] = useState<MaintenanceScanReply | null>(null);
  const [proxyInfo, setProxyInfo] = useState<ProxyInfo | null>(null);

  const statusFingerprintRef = useRef('');
  const statusEtagRef = useRef<{ etag: string; includeAccounts: boolean } | null>(null);
  const statusReqSeqRef = useRef(0);
  const dashboardReqSeqRef = useRef(0);
  const accountsReqSeqRef = useRef(0);
  const autoSwitchReqSeqRef = useRef(0);
  const usageCacheCoordinatorRef = useRef<UsageCacheCoordinator>(
    new UsageCacheCoordinator({ maxEntries: 24, ttlMs: 15_000 }),
  );
  const lastStatusEnvRef = useRef<{
    revision?: string | number;
    instanceId?: string;
    environments?: LiveStatus['environments'];
    remoteSessions?: LiveStatus['remoteSessions'];
  }>({});
  const lastStatusAccountRef = useRef<{
    activeAccountEmail?: LiveStatus['activeAccountEmail'];
    activeFiveHourQuota?: LiveStatus['activeFiveHourQuota'];
    activeSubscriptionTier?: LiveStatus['activeSubscriptionTier'];
    liveAccountEmail?: LiveStatus['liveAccountEmail'];
    accountsRevision?: LiveStatus['accountsRevision'];
  }>({});

  const reachabilityEpochRef = useRef(0);
  const lastReachabilityCommittedRef = useRef(0);
  const commitReachability = useCallback((token: number, next: boolean) => {
    if (!mountedRef.current || token < lastReachabilityCommittedRef.current) return;
    lastReachabilityCommittedRef.current = token;
    setReachable(next);
  }, []);

  const mergePartialStatus = useCallback((patch: Partial<LiveStatus>) => {
    statusFingerprintRef.current = '';
    statusEtagRef.current = null;
    setStatus((prev) => ({ ...prev, ...patch }));
  }, []);

  const fetchStatus = useCallback(async (opts?: { includeAccounts?: boolean }): Promise<boolean> => {
    const reqSeq = ++statusReqSeqRef.current;
    const reachToken = ++reachabilityEpochRef.current;
    try {
      const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
      const includeAccounts = opts?.includeAccounts ?? visible;
      const envMeta = lastStatusEnvRef.current;
      const prevEtag = statusEtagRef.current;
      const res = await backendRequest<{ ok?: boolean; notModified?: boolean; statusEtag?: string; status?: LiveStatus }>({
        command: 'status',
        includeTasks: false,
        includeAccounts,
        skipLiveQuotaProbe: quotaRefreshMinutesRef.current === 0,
        ...(prevEtag && prevEtag.includeAccounts === includeAccounts
          ? { statusEtagSince: prevEtag.etag }
          : {}),
        ...(envMeta.revision !== undefined && envMeta.instanceId
          ? {
              environmentsSince: envMeta.revision,
              environmentsInstanceIdSince: envMeta.instanceId,
            }
          : {}),
      });
      if (!mountedRef.current || reqSeq !== statusReqSeqRef.current) return true;
      commitReachability(reachToken, true);
      if (typeof res?.statusEtag === 'string' && res.statusEtag.length > 0) {
        statusEtagRef.current = { etag: res.statusEtag, includeAccounts };
      }
      if (res?.notModified === true) {
        return true;
      }
      if (res?.status) {
        const incoming = res.status;
        const latestEnvMeta = lastStatusEnvRef.current;
        const nextEnvs = incoming.environments ?? latestEnvMeta.environments;
        const nextRemotes = incoming.remoteSessions ?? latestEnvMeta.remoteSessions;
        if (incoming.environmentsRevision !== undefined && incoming.environmentsInstanceId) {
          lastStatusEnvRef.current = {
            revision: incoming.environmentsRevision,
            instanceId: incoming.environmentsInstanceId,
            environments: nextEnvs,
            remoteSessions: nextRemotes,
          };
        }
        const prevAcc = lastStatusAccountRef.current;
        if (includeAccounts) {
          lastStatusAccountRef.current = {
            activeAccountEmail: incoming.activeAccountEmail,
            activeFiveHourQuota: incoming.activeFiveHourQuota,
            activeSubscriptionTier: incoming.activeSubscriptionTier,
            liveAccountEmail: incoming.liveAccountEmail,
            accountsRevision: incoming.accountsRevision,
          };
        }
        const mergedStatus: LiveStatus = {
          ...incoming,
          ...(!includeAccounts
            ? {
                ...(incoming.activeAccountEmail === undefined && prevAcc.activeAccountEmail !== undefined ? { activeAccountEmail: prevAcc.activeAccountEmail } : {}),
                ...(incoming.activeFiveHourQuota === undefined && prevAcc.activeFiveHourQuota !== undefined ? { activeFiveHourQuota: prevAcc.activeFiveHourQuota } : {}),
                ...(incoming.activeSubscriptionTier === undefined && prevAcc.activeSubscriptionTier !== undefined ? { activeSubscriptionTier: prevAcc.activeSubscriptionTier } : {}),
                ...(incoming.liveAccountEmail === undefined && prevAcc.liveAccountEmail !== undefined ? { liveAccountEmail: prevAcc.liveAccountEmail } : {}),
                ...(incoming.accountsRevision === undefined && prevAcc.accountsRevision !== undefined ? { accountsRevision: prevAcc.accountsRevision } : {}),
              }
            : {}),
          ...(nextEnvs !== undefined ? { environments: nextEnvs } : {}),
          ...(nextRemotes !== undefined ? { remoteSessions: nextRemotes } : {}),
        };
        // 与后端 status.json 一致，指纹比对前剔除每次必变的 updatedAt / rssMB，避免每 4s 全树重渲染
        const { updatedAt: _u, rssMB: _r, ...stableFields } = mergedStatus;
        const fp = JSON.stringify(stableFields);
        if (fp !== statusFingerprintRef.current) {
          statusFingerprintRef.current = fp;
          setStatus(mergedStatus);
        }
      }
      return true;
    } catch {
      if (mountedRef.current && reqSeq === statusReqSeqRef.current) {
        statusEtagRef.current = null;
        commitReachability(reachToken, false);
      }
      return false;
    }
  }, [commitReachability]);

  const fetchDashboard = useCallback(
    async (_force = false, environmentId?: string): Promise<DashboardSummaryReply | null> => {
      const scoped = Boolean(environmentId && environmentId !== 'all');
      const reqSeq = scoped ? 0 : ++dashboardReqSeqRef.current;
      const reachToken = ++reachabilityEpochRef.current;
      try {
        const coordinator = usageCacheCoordinatorRef.current;
        const usageToken = scoped ? null : coordinator.beginDashboardRequest();
        const payload: Record<string, unknown> = {
          command: 'dashboard_summary',
          skipLiveQuotaProbe: !_force && quotaRefreshMinutesRef.current === 0,
        };
        if (scoped) {
          payload.environmentId = environmentId;
        }
        const res = await backendRequest<DashboardSummaryReply>(payload);
        if (!mountedRef.current) return res;
        if (!scoped) {
          if (reqSeq !== dashboardReqSeqRef.current) return res;
          commitReachability(reachToken, true);
          setDashboard(res);
          if (usageToken && res?.usage?.periods) {
            const revision = res.usage.remoteSyncRevision ?? res.remoteSyncRevision ?? remoteSyncRevisionRef.current;
            const acceptedPeriods = coordinator.commitDashboardPeriods(usageToken, res.usage.periods, revision);
            if (Object.keys(acceptedPeriods).length) setUsageByPeriod(prev => ({ ...prev, ...acceptedPeriods }));
          }
        } else {
          commitReachability(reachToken, true);
        }
        return res;
      } catch {
        // Retain previous dashboard snapshot on transient failure
        return null;
      }
    },
    [commitReachability],
  );

  const fetchAccounts = useCallback(async () => {
    const reqSeq = ++accountsReqSeqRef.current;
    const reachToken = ++reachabilityEpochRef.current;
    try {
      const res = await backendRequest<AccountsListReply>({ command: 'account_list' });
      if (!mountedRef.current || reqSeq !== accountsReqSeqRef.current) return;
      commitReachability(reachToken, true);
      setAccountsPayload(res);
    } catch {
      // Keep last known list
    }
  }, [commitReachability]);

  const fetchAutoSwitch = useCallback(async () => {
    const reqSeq = ++autoSwitchReqSeqRef.current;
    try {
      const res = await backendRequest<{ config?: AutoSwitchConfig }>({ command: 'auto_switch_get' });
      if (!mountedRef.current || reqSeq !== autoSwitchReqSeqRef.current) return;
      if (res?.config) {
        setAutoSwitchConfig(res.config);
        if (res.config.enabled) {
          const preview = await backendRequest<AutoSwitchPreview>({
            command: 'auto_switch_best',
            preview: true,
          }).catch(() => null);
          if (!mountedRef.current || reqSeq !== autoSwitchReqSeqRef.current) return;
          setAutoSwitchPreview(preview);
        } else {
          setAutoSwitchPreview(null);
        }
      }
    } catch {
      // Ignore
    }
  }, []);

  const fetchUsage = useCallback(
    async (
      period: UsagePeriodKey,
      force = false,
      environmentId?: string,
      accountId?: string,
      startDate?: string,
      endDate?: string,
      exactRange?: {
        startSec: number;
        endExclusiveSec: number;
        cycleWindow?: '5h' | 'weekly';
        cycleFamily?: string;
        cycleResetTime?: string;
      },
    ): Promise<UsageSummaryReply | null> => {
      const isAllEnv = !environmentId || environmentId === 'all';
      const isAllAcc = !accountId || accountId === 'all';
      const cleanStart = (startDate ?? '').trim();
      const cleanEnd = (endDate ?? '').trim();
      const hasExact =
        period === 'custom' &&
        Boolean(exactRange) &&
        Number.isFinite(exactRange!.startSec) &&
        Number.isFinite(exactRange!.endExclusiveSec) &&
        exactRange!.endExclusiveSec > exactRange!.startSec;
      const cacheKey = buildUsageCacheKey(
        period,
        environmentId,
        accountId,
        cleanStart,
        cleanEnd,
        exactRange,
      );
      const currentRev = remoteSyncRevisionRef.current;

      const coord = usageCacheCoordinatorRef.current;
      if (!force) {
        const fresh = coord.getFreshCache(cacheKey, currentRev);
        if (fresh) {
          setUsageErrors((prev) => (prev[cacheKey] !== undefined ? { ...prev, [cacheKey]: undefined } : prev));
          return fresh;
        }
        const existingFlight = coord.inFlight.get(cacheKey);
        if (existingFlight) {
          return existingFlight;
        }
      }

      const token = coord.beginRequest(cacheKey, period, force);
      const reachToken = ++reachabilityEpochRef.current;
      setUsageLoading((prev) => ({ ...prev, [period]: true }));
      let run!: Promise<UsageSummaryReply | null>;
      run = (async (): Promise<UsageSummaryReply | null> => {
        try {
          const res = await backendRequest<UsageSummaryReply>({
            command: 'usage_summary',
            period,
            ...(hasExact
              ? {
                  startSec: exactRange!.startSec,
                  endExclusiveSec: exactRange!.endExclusiveSec,
                  ...(exactRange!.cycleWindow ? { cycleWindow: exactRange!.cycleWindow } : {}),
                  ...(exactRange!.cycleFamily ? { cycleFamily: exactRange!.cycleFamily } : {}),
                  ...(exactRange!.cycleResetTime ? { cycleResetTime: exactRange!.cycleResetTime } : {}),
                }
              : {
                  ...(period === 'custom' && cleanStart ? { startDate: cleanStart } : {}),
                  ...(period === 'custom' && cleanEnd ? { endDate: cleanEnd } : {}),
                }),
            ...(force ? { force: true } : {}),
            ...(!isAllEnv ? { environmentId } : {}),
            ...(!isAllAcc ? { accountId } : {}),
          });
          commitReachability(reachToken, true);
          const revAfter = res?.remoteSyncRevision ?? res?.remote_sync_revision ?? remoteSyncRevisionRef.current;
          const commit = coord.commitSuccess(token, res, {
            isAllEnv,
            isAllAcc,
            remoteSyncRevision: revAfter,
          });
          if (!commit.accepted) {
            return commit.latestCached;
          }
          if (!mountedRef.current) return commit.latestCached ?? res;
          setUsageErrors((prev) => (prev[cacheKey] !== undefined ? { ...prev, [cacheKey]: undefined } : prev));
          if (Object.keys(commit.acceptedPeriods).length) {
            setUsageByPeriod(prev => ({ ...prev, ...commit.acceptedPeriods }));
          }
          return commit.latestCached ?? res;
        } catch (err) {
          if (mountedRef.current && coord.isTokenCurrent(token)) {
            const msg = err instanceof Error ? err.message : String(err);
            setUsageErrors((prev) => ({ ...prev, [cacheKey]: msg }));
          }
          return null;
        } finally {
          const stillLoading = coord.finishRequest(token, run);
          if (mountedRef.current) {
            setUsageLoading((prev) => ({ ...prev, [period]: stillLoading }));
          }
        }
      })();
      coord.inFlight.set(cacheKey, run);
      return run;
    },
    [commitReachability, mountedRef],
  );

  const maintenanceSeqRef = useRef(0);
  const fetchMaintenanceScan = useCallback(
    async (
      retentionDays = 7,
      _force = false,
      opts?: { rethrow?: boolean },
    ): Promise<MaintenanceScanReply | null> => {
      const seq = ++maintenanceSeqRef.current;
      try {
        const res = await backendRequest<MaintenanceScanReply>({
          command: 'maintenance_scan',
          retentionDays,
        });
        if (mountedRef.current && seq === maintenanceSeqRef.current) {
          setMaintenanceScan(res);
        }
        return seq === maintenanceSeqRef.current ? res : null;
      } catch (err) {
        if (opts?.rethrow) throw err;
        return null;
      }
    },
    [mountedRef],
  );

  const proxySeqRef = useRef(0);
  const fetchProxy = useCallback(async (force = false): Promise<ProxyInfo | null> => {
    const seq = ++proxySeqRef.current;
    try {
      const res = await backendRequest<{ proxy?: ProxyInfo }>({
        command: 'proxy_get',
        ...(force ? { force: true } : {}),
      });
      if (res?.proxy) {
        if (mountedRef.current && seq === proxySeqRef.current) {
          setProxyInfo(res.proxy);
        }
        return res.proxy;
      }
      return null;
    } catch {
      return null;
    }
  }, [mountedRef]);


  return {
    reachable,
    status,
    setStatus,
    dashboard,
    accountsPayload,
    autoSwitchConfig,
    autoSwitchPreview,
    usageByPeriod,
    usageLoading,
    usageErrors,
    maintenanceScan,
    proxyInfo,
    setProxyInfo,
    statusFingerprintRef,
    usageCacheCoordinatorRef,
    mergePartialStatus,
    fetchStatus,
    fetchDashboard,
    fetchAccounts,
    fetchAutoSwitch,
    fetchUsage,
    fetchMaintenanceScan,
    fetchProxy,
  };
}
