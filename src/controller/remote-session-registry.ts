import { cleanHostLabel } from '../ssh-context.js';
import type { RemoteRpcClientLike } from '../ssh-remote-rpc.js';
import { resolveSessionRemoteEnvironmentId } from '../remote-usage-sync.js';
import { mergeLiveQuotaWithSaved } from '../ipc-projections.js';
import type { LiveLanguageServerStatus, QuotaData } from '../accounts.js';
import type { ConnectedRemoteRpcTarget, PageSession, RemoteQuotaOverview, RemoteSessionState } from './types.js';

export class RemoteSessionRegistry {
  public readonly remoteSessions = new Map<string, RemoteSessionState>();
  private readonly remoteProbeInFlight = new Map<
    string,
    { promise: Promise<void>; includeQuota: boolean; force: boolean; completed: boolean }
  >();
  private remoteObservedVersion = 0;
  private localFocusedAt = 0;
  private readonly REMOTE_SESSION_CACHE_TTL_MS = 30_000;
  private readonly REMOTE_DISCONNECTED_RETENTION_MS = 10 * 60 * 1000;

  constructor(private readonly getPages: () => Map<string, PageSession>) {}

  public recordLocalFocus(focusTs: number): void {
    this.localFocusedAt = Math.max(this.localFocusedAt, focusTs);
  }

  public recordWindowFocus(session: PageSession, focusTs: number): boolean {
    const prevFocusedEnv = this.getFocusedEnvironmentId();
    const prevFocusedCtx = this.getFocusedContextKey();
    session.lastFocusedAt = focusTs;
    if (session.sourceKind === 'remote' && session.remoteKey) {
      const entry = this.remoteSessions.get(session.remoteKey);
      if (entry) {
        entry.lastFocusedAt = focusTs;
        this.remoteObservedVersion++;
      }
    } else if (session.sourceKind !== 'remote') {
      this.localFocusedAt = focusTs;
    }
    const nextFocusedEnv = this.getFocusedEnvironmentId();
    const nextFocusedCtx = this.getFocusedContextKey();
    const changed = nextFocusedEnv !== prevFocusedEnv || nextFocusedCtx !== prevFocusedCtx;
    if (changed) {
      this.remoteObservedVersion++;
    }
    return changed;
  }

  private resolveCanonicalEnvironmentId(opts: {
    hostLabel: string;
    machineId?: string;
    remoteKey: string;
    explicitEnvironmentId?: string;
  }): { environmentId: string; machineId?: string; identityVerified: boolean } {
    const cleanMachineId = (opts.machineId ?? '').trim() || undefined;
    if (cleanMachineId) {
      return {
        environmentId: resolveSessionRemoteEnvironmentId({
          hostLabel: opts.hostLabel,
          machineId: cleanMachineId,
          remoteKey: opts.remoteKey,
        }),
        machineId: cleanMachineId,
        identityVerified: true,
      };
    }
    const explicit = (opts.explicitEnvironmentId ?? '').trim();
    if (explicit) {
      let conflictsWithAnotherUnverified = false;
      for (const [otherKey, otherEntry] of this.remoteSessions.entries()) {
        if (otherKey !== opts.remoteKey && !otherEntry.machineId && otherEntry.environmentId === explicit) {
          conflictsWithAnotherUnverified = true;
          break;
        }
      }
      if (!conflictsWithAnotherUnverified) {
        return {
          environmentId: explicit,
          identityVerified: false,
        };
      }
    }
    return {
      environmentId: resolveSessionRemoteEnvironmentId({
        hostLabel: opts.hostLabel,
        remoteKey: opts.remoteKey,
      }),
      identityVerified: false,
    };
  }

  public upsertConnectedRemoteSession(session: PageSession): void {
    if (session.sourceKind !== 'remote' || !session.remoteKey) return;
    let origin = '';
    try {
      origin = new URL(session.url).origin;
    } catch {}
    const hostLabel = cleanHostLabel(session.hostLabel) || session.hostLabel || 'ssh-host';
    const existing = this.remoteSessions.get(session.remoteKey);
    const { environmentId, machineId, identityVerified } = this.resolveCanonicalEnvironmentId({
      hostLabel,
      machineId: session.machineId ?? existing?.machineId,
      remoteKey: session.remoteKey,
      explicitEnvironmentId: session.environmentId || existing?.environmentId,
    });
    session.hostLabel = hostLabel;
    session.environmentId = environmentId;
    if (machineId) session.machineId = machineId;

    if (existing) {
      const originChanged = Boolean(origin && existing.origin && existing.origin !== origin);
      const changed =
        existing.state === 'disconnected' ||
        existing.targetId !== session.targetId ||
        existing.environmentId !== environmentId ||
        originChanged;
      existing.targetId = session.targetId;
      existing.hostLabel = hostLabel;
      existing.environmentId = environmentId;
      existing.identityVerified = identityVerified;
      if (machineId) existing.machineId = machineId;
      if (origin) existing.origin = origin;
      if (existing.state === 'disconnected' || originChanged) {
        existing.state = 'connected';
        existing.probing = true;
        existing.disconnectedAt = null;
        existing.lastError = '';
        existing.needsIdentityVerify = true;
        existing.initialProbeAttempted = false;
        existing.observedAt = null;
        existing.lastIdentityVerifiedAt = null;
      }
      existing.lastFocusedAt = Math.max(existing.lastFocusedAt, session.lastFocusedAt ?? 0);
      if (changed) this.remoteObservedVersion++;
      return;
    }

    // Reconnected under a new dynamic port (different remoteKey): only retire stale disconnected
    // entries when backed by a verified identical machineId — never by unverified hostLabel.
    let inheritedFocus = session.lastFocusedAt ?? Date.now();
    let reconnectedFromOffline = false;
    if (identityVerified && machineId) {
      for (const [prevKey, prevEntry] of this.remoteSessions.entries()) {
        if (prevEntry.machineId === machineId && prevEntry.state === 'disconnected') {
          inheritedFocus = Math.max(inheritedFocus, prevEntry.lastFocusedAt);
          reconnectedFromOffline = true;
          this.remoteSessions.delete(prevKey);
        }
      }
    }

    this.remoteSessions.set(session.remoteKey, {
      remoteKey: session.remoteKey,
      environmentId,
      ...(machineId ? { machineId } : {}),
      identityVerified,
      hostLabel,
      targetId: session.targetId,
      origin,
      state: 'connected',
      probing: true,
      email: '',
      name: null,
      tier: '',
      accountType: 'unknown',
      matchedLocalAccountId: null,
      quota: null,
      quotaOverview: null,
      observedAt: null,
      lastIdentityVerifiedAt: null,
      needsIdentityVerify: reconnectedFromOffline,
      disconnectedAt: null,
      lastError: '',
      lastFocusedAt: inheritedFocus,
    });
    this.remoteObservedVersion++;
  }

  public markRemoteSessionDisconnected(session: PageSession, nowMs = Date.now()): void {
    if (session.sourceKind !== 'remote' || !session.remoteKey) return;
    const pages = this.getPages();
    const replacement = [...pages.values()].find(
      p => p !== session && !p.detaching && p.sourceKind === 'remote' && p.remoteKey === session.remoteKey
    );
    const entry = this.remoteSessions.get(session.remoteKey);
    if (!entry) return;
    if (replacement) {
      entry.targetId = replacement.targetId;
      entry.hostLabel = cleanHostLabel(replacement.hostLabel) || entry.hostLabel;
      try {
        const nextOrigin = new URL(replacement.url).origin;
        if (nextOrigin) entry.origin = nextOrigin;
      } catch {}
      this.remoteObservedVersion++;
      return;
    }
    if (entry.state !== 'disconnected') {
      entry.state = 'disconnected';
      entry.probing = false;
      entry.disconnectedAt = nowMs;
      this.remoteObservedVersion++;
    }
  }

  public pruneExpiredRemoteSessions(nowMs = Date.now()): void {
    const pages = this.getPages();
    for (const [key, entry] of this.remoteSessions.entries()) {
      if (entry.state !== 'disconnected' || entry.disconnectedAt === null) continue;
      const stillOpen = [...pages.values()].some(
        p => !p.detaching && p.sourceKind === 'remote' && p.remoteKey === key
      );
      if (stillOpen) continue;
      if (nowMs - entry.disconnectedAt >= this.REMOTE_DISCONNECTED_RETENTION_MS) {
        this.remoteSessions.delete(key);
        this.remoteObservedVersion++;
      }
    }
  }

  public getEnvironmentWindowCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    counts.set('local', 0);
    for (const session of this.getPages().values()) {
      if (session.detaching) continue;
      if (session.sourceKind === 'remote') {
        const host = cleanHostLabel(session.hostLabel) || session.hostLabel || 'ssh-host';
        const envId =
          session.environmentId ||
          resolveSessionRemoteEnvironmentId({
            hostLabel: host,
            remoteKey: session.remoteKey,
            machineId: session.machineId,
          });
        counts.set(envId, (counts.get(envId) ?? 0) + 1);
      } else {
        counts.set('local', (counts.get('local') ?? 0) + 1);
      }
    }
    return counts;
  }

  public getLocalWindowsCount(): number {
    return this.getEnvironmentWindowCounts().get('local') ?? 0;
  }

  public getLocalFocusedAt(): number {
    let localFocus = this.localFocusedAt;
    for (const session of this.getPages().values()) {
      if (!session.detaching && session.sourceKind !== 'remote') {
        localFocus = Math.max(localFocus, session.lastFocusedAt ?? 0);
      }
    }
    return localFocus;
  }

  public getRemoteObservedVersion(): number {
    return this.remoteObservedVersion;
  }

  public getActiveSshWindowsSummary(): { count: number; hosts: string[] } {
    const remotePages = [...this.getPages().values()].filter(p => !p.detaching && p.sourceKind === 'remote');
    const hosts = [...new Set(remotePages.map(p => cleanHostLabel(p.hostLabel) || (p.hostLabel || '').trim()).filter(Boolean))];
    return { count: remotePages.length, hosts };
  }

  private pickFocusedRemoteEntry(): (RemoteSessionState & { lastFocusedAt: number }) | null {
    const pages = this.getPages();
    const localFocus = this.getLocalFocusedAt();
    let bestRemote: (RemoteSessionState & { lastFocusedAt: number }) | null = null;
    for (const entry of this.remoteSessions.values()) {
      if (entry.state === 'disconnected') continue;
      const livePages = [...pages.values()].filter(
        p => !p.detaching && p.sourceKind === 'remote' && (p.remoteKey === entry.remoteKey || p.targetId === entry.targetId)
      );
      if (livePages.length === 0) continue;
      const pageMaxFocus = Math.max(...livePages.map(p => p.lastFocusedAt ?? 0));
      const entryFocus = Math.max(entry.lastFocusedAt, pageMaxFocus);
      if (!bestRemote || entryFocus > bestRemote.lastFocusedAt) {
        bestRemote = { ...entry, lastFocusedAt: entryFocus };
      }
    }
    if (bestRemote && bestRemote.lastFocusedAt > localFocus) {
      return bestRemote;
    }
    return null;
  }

  public getFocusedEnvironmentId(): string {
    const best = this.pickFocusedRemoteEntry();
    return best ? best.environmentId : 'local';
  }

  public getFocusedContextKey(): string {
    const best = this.pickFocusedRemoteEntry();
    if (best) {
      return `remote:${best.remoteKey}`;
    }
    return 'local';
  }

  public getRemoteSessionsSnapshot(nowMs = Date.now()): RemoteSessionState[] {
    this.pruneExpiredRemoteSessions(nowMs);
    const windowCounts = this.getEnvironmentWindowCounts();
    return [...this.remoteSessions.values()]
      .map(entry => ({
        ...entry,
        windowCount: entry.state === 'disconnected' ? 0 : (windowCounts.get(entry.environmentId) ?? 0),
      }))
      .sort((a, b) => {
        const aConn = a.state === 'disconnected' ? 0 : 1;
        const bConn = b.state === 'disconnected' ? 0 : 1;
        if (aConn !== bConn) return bConn - aConn;
        return b.lastFocusedAt - a.lastFocusedAt;
      });
  }

  public getConnectedRemoteRpcTargets(): ConnectedRemoteRpcTarget[] {
    const pages = this.getPages();
    const windowCounts = this.getEnvironmentWindowCounts();
    const remoteKeyCounts = new Map<string, number>();
    for (const session of pages.values()) {
      if (!session.detaching && session.sourceKind === 'remote' && session.remoteKey) {
        remoteKeyCounts.set(session.remoteKey, (remoteKeyCounts.get(session.remoteKey) ?? 0) + 1);
      }
    }
    const bestByMergeKey = new Map<
      string,
      {
        session: PageSession;
        entry?: RemoteSessionState;
        rpcClient: RemoteRpcClientLike;
        hostLabel: string;
        environmentId: string;
        machineId?: string;
        identityVerified: boolean;
        hasContext: number;
        healthyAuth: number;
        lastFocusedAt: number;
      }
    >();

    for (const session of pages.values()) {
      if (session.detaching || session.sourceKind !== 'remote' || !session.remoteKey || !session.rpcClient) {
        continue;
      }
      const entry = this.remoteSessions.get(session.remoteKey);
      if (entry?.state === 'disconnected') continue;
      const hostLabel = cleanHostLabel(entry?.hostLabel || session.hostLabel || 'ssh-host') || 'ssh-host';
      const { environmentId, machineId, identityVerified } = this.resolveCanonicalEnvironmentId({
        hostLabel,
        machineId: session.machineId ?? entry?.machineId,
        remoteKey: session.remoteKey,
        explicitEnvironmentId: entry?.environmentId || session.environmentId,
      });
      // Only collapse distinct remoteKeys when backed by a verified machineId; unverified connections
      // keep their stable remoteKey-scoped identity across registration, snapshots, probes, and sync.
      const mergeKey = identityVerified ? environmentId : session.remoteKey;
      const hasContext = session.contextId !== undefined ? 1 : 0;
      const healthyAuth = entry?.state !== 'auth_expired' ? 1 : 0;
      const lastFocusedAt = Math.max(entry?.lastFocusedAt ?? 0, session.lastFocusedAt ?? 0);
      const existing = bestByMergeKey.get(mergeKey);
      const shouldReplace =
        !existing ||
        hasContext > existing.hasContext ||
        (hasContext === existing.hasContext && healthyAuth > existing.healthyAuth) ||
        (hasContext === existing.hasContext && healthyAuth === existing.healthyAuth && lastFocusedAt > existing.lastFocusedAt);
      if (shouldReplace) {
        bestByMergeKey.set(mergeKey, {
          session,
          entry,
          rpcClient: session.rpcClient,
          hostLabel,
          environmentId,
          machineId,
          identityVerified,
          hasContext,
          healthyAuth,
          lastFocusedAt,
        });
      }
    }

    const targets: Array<{ target: ConnectedRemoteRpcTarget; lastFocusedAt: number }> = [];
    for (const picked of bestByMergeKey.values()) {
      const { session, entry, rpcClient, hostLabel, environmentId, machineId, identityVerified, lastFocusedAt } = picked;
      let origin = entry?.origin ?? '';
      if (!origin) {
        try {
          origin = new URL(session.url).origin;
        } catch {
          origin = '';
        }
      }
      targets.push({
        lastFocusedAt,
        target: {
          remoteKey: session.remoteKey!,
          hostLabel,
          environmentId,
          ...(machineId ? { machineId } : {}),
          identityVerified,
          origin,
          rpcClient,
          email: entry?.needsIdentityVerify ? '' : (entry?.email ?? ''),
          name: entry?.needsIdentityVerify ? null : (entry?.name ?? null),
          accountType: entry?.needsIdentityVerify ? 'unknown' : (entry?.accountType ?? 'unknown'),
          matchedLocalAccountId: entry?.needsIdentityVerify ? null : (entry?.matchedLocalAccountId ?? null),
          state: entry?.state ?? 'connected',
          windowCount: identityVerified
            ? (windowCounts.get(environmentId) ?? 1)
            : (remoteKeyCounts.get(session.remoteKey!) ?? 1),
          lastIdentityVerifiedAt: entry?.needsIdentityVerify ? 0 : (entry?.lastIdentityVerifiedAt ?? 0),
          reconnected: Boolean(entry?.needsIdentityVerify),
        },
      });
    }

    targets.sort((a, b) => b.lastFocusedAt - a.lastFocusedAt);
    return targets.map(item => item.target);
  }

  public applyObservedRemoteIdentity(params: {
    environmentId: string;
    remoteKey?: string;
    live: LiveLanguageServerStatus;
    observedAtMs?: number;
    quotaIncluded?: boolean;
    matchAccountId?: (email: string) => string | null;
    getQuotaOverview?: (quota: QuotaData, nowMs: number) => RemoteQuotaOverview;
  }): boolean {
    const observedAtMs = params.observedAtMs ?? Date.now();
    const quotaIncluded = params.quotaIncluded !== false;
    let updated = false;
    let versionDirty = false;
    const primaryByKey = params.remoteKey ? this.remoteSessions.get(params.remoteKey) : undefined;
    const verifiedMachineId = primaryByKey?.machineId?.trim() || undefined;
    for (const entry of this.remoteSessions.values()) {
      if (entry.state === 'disconnected') continue;
      if (params.remoteKey) {
        const sameKey = entry.remoteKey === params.remoteKey;
        const sameVerifiedMachine = Boolean(verifiedMachineId && entry.machineId === verifiedMachineId);
        if (!sameKey && !sameVerifiedMachine) {
          continue;
        }
      } else if (entry.environmentId !== params.environmentId) {
        continue;
      }
      const prevState = entry.state;
      const prevEmail = entry.email;
      const prevName = entry.name;
      const prevTier = entry.tier;
      const prevAccountType = entry.accountType;
      const prevLastError = entry.lastError;
      const prevMatchedLocal = entry.matchedLocalAccountId;
      const nextEmail = params.live.email || '';
      const identityChanged = Boolean(
        prevEmail && nextEmail && prevEmail.trim().toLowerCase() !== nextEmail.trim().toLowerCase()
      );
      const prevQuotaSig = quotaIncluded || identityChanged ? JSON.stringify(entry.quota ?? null) : '';

      if (identityChanged) {
        // H-55: Clear previous account's quota state immediately on remote identity switch so
        // account A's quota can never bleed into account B's session, account file, or SQLite cycle ledger.
        entry.quota = null;
        entry.quotaOverview = null;
        entry.observedAt = null;
        entry.matchedLocalAccountId = null;
      }

      entry.state = 'connected';
      entry.probing = false;
      entry.disconnectedAt = null;
      entry.lastError = '';
      entry.email = nextEmail;
      entry.name = params.live.name ?? null;
      entry.tier = params.live.tier || '';
      entry.accountType = params.live.accountType ?? 'unknown';
      if (quotaIncluded) {
        const baseQuota = identityChanged ? null : entry.quota;
        entry.quota = mergeLiveQuotaWithSaved(baseQuota, params.live.quota, observedAtMs) ?? params.live.quota ?? baseQuota;
        entry.observedAt = entry.quota ? observedAtMs : null;
      }
      entry.lastIdentityVerifiedAt = observedAtMs;
      entry.needsIdentityVerify = false;
      if (params.matchAccountId) {
        entry.matchedLocalAccountId = params.matchAccountId(entry.email);
      }
      if (quotaIncluded && entry.quota && params.getQuotaOverview) {
        entry.quotaOverview = params.getQuotaOverview(entry.quota, observedAtMs);
      }
      updated = true;
      const nextQuotaSig = quotaIncluded || identityChanged ? JSON.stringify(entry.quota ?? null) : '';
      if (
        prevState !== entry.state ||
        prevEmail !== entry.email ||
        prevName !== entry.name ||
        prevTier !== entry.tier ||
        prevAccountType !== entry.accountType ||
        prevLastError !== entry.lastError ||
        prevMatchedLocal !== entry.matchedLocalAccountId ||
        prevQuotaSig !== nextQuotaSig
      ) {
        versionDirty = true;
      }
    }
    if (versionDirty) {
      this.remoteObservedVersion++;
    }
    return updated;
  }

  public async probeRemoteSessions(options?: {
    force?: boolean;
    onlyUnobserved?: boolean;
    includeQuota?: boolean;
    cacheTtlMs?: number;
    remoteKey?: string;
    environmentId?: string;
    nowMs?: number;
    matchAccountId?: (email: string) => string | null;
    getQuotaOverview?: (quota: QuotaData, nowMs: number) => RemoteQuotaOverview;
    shouldContinue?: () => boolean;
  }): Promise<RemoteSessionState[]> {
    const pages = this.getPages();
    const nowMs = options?.nowMs ?? Date.now();
    const includeQuota = options?.includeQuota !== false;
    this.pruneExpiredRemoteSessions(nowMs);
    for (const session of pages.values()) {
      if (!session.detaching && session.sourceKind === 'remote') {
        this.upsertConnectedRemoteSession(session);
      }
    }

    const candidates = [...this.remoteSessions.values()].filter(entry => {
      if (options?.remoteKey && entry.remoteKey !== options.remoteKey) return false;
      if (options?.environmentId && entry.environmentId !== options.environmentId) return false;
      return entry.state !== 'disconnected';
    });

    await Promise.all(
      candidates.map(async entry => {
        const entryMachineId = entry.machineId?.trim() || '';
        const livePage = [...pages.values()]
          .filter(p => {
            if (p.detaching || p.sourceKind !== 'remote') return false;
            if (p.remoteKey === entry.remoteKey) return true;
            // Only reuse another connection's RPC page when both carry an identical verified machineId.
            return Boolean(entryMachineId && p.machineId?.trim() === entryMachineId);
          })
          .sort(
            (a, b) =>
              (b.remoteKey === entry.remoteKey ? 1 : 0) - (a.remoteKey === entry.remoteKey ? 1 : 0) ||
              (b.contextId !== undefined ? 1 : 0) - (a.contextId !== undefined ? 1 : 0) ||
              (b.lastFocusedAt ?? 0) - (a.lastFocusedAt ?? 0)
          )[0];
        if (!livePage?.rpcClient) {
          return;
        }
        if (!options?.force && options?.onlyUnobserved && (entry.initialProbeAttempted || entry.observedAt !== null)) return;
        const quotaCacheTtlMs =
          typeof options?.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs > 0
            ? options.cacheTtlMs
            : this.REMOTE_SESSION_CACHE_TTL_MS;
        const cacheFresh =
          !options?.force &&
          entry.state === 'connected' &&
          !entry.probing &&
          Boolean(entry.email) &&
          (includeQuota
            ? entry.observedAt !== null && nowMs - entry.observedAt < quotaCacheTtlMs
            : entry.lastIdentityVerifiedAt !== null && entry.lastIdentityVerifiedAt > 0 && nowMs - entry.lastIdentityVerifiedAt < this.REMOTE_SESSION_CACHE_TTL_MS);
        if (cacheFresh) {
          if (entry.email && options?.matchAccountId) {
            entry.matchedLocalAccountId = options.matchAccountId(entry.email);
          }
          if (entry.quota && options?.getQuotaOverview) {
            entry.quotaOverview = options.getQuotaOverview(entry.quota, nowMs);
          }
          return;
        }

        const forceRequested = options?.force === true;
        while (true) {
          const existingInFlight = this.remoteProbeInFlight.get(entry.remoteKey);
          if (!existingInFlight) break;
          await existingInFlight.promise;
          if (
            existingInFlight.completed &&
            (!includeQuota || existingInFlight.includeQuota) &&
            (!forceRequested || existingInFlight.force)
          ) {
            return;
          }
          if (options?.shouldContinue && !options.shouldContinue()) {
            return;
          }
          if (this.remoteProbeInFlight.get(entry.remoteKey) === existingInFlight) {
            break;
          }
        }
        if (options?.shouldContinue && !options.shouldContinue()) {
          return;
        }

        const probeOrigin = entry.origin;
        const currentConnection = () => {
          const current = this.remoteSessions.get(entry.remoteKey);
          return current === entry && current.origin === probeOrigin &&
            current.state !== 'disconnected' && pages.get(livePage.targetId) === livePage && !livePage.detaching
            ? current : undefined;
        };
        if (!currentConnection()) return;
        let inFlightEntry!: { promise: Promise<void>; includeQuota: boolean; force: boolean; completed: boolean };
        const probeTask = (async () => {
          try {
            if (options?.shouldContinue && !options.shouldContinue()) return;
            const probeNowMs = options?.nowMs ?? Date.now();
            const res = await livePage.rpcClient!.probeUserAndQuota({ includeQuota });
            const current = currentConnection();
            if (!current) return;
            if (res.ok || res.reason !== 'context_unavailable') current.initialProbeAttempted = true;
            if (res.ok) {
              const prevEmail = current.email;
              const nextEmail = res.data.email || '';
              const identityChanged = Boolean(
                prevEmail && nextEmail && prevEmail.trim().toLowerCase() !== nextEmail.trim().toLowerCase()
              );
              if (identityChanged) {
                current.quota = null;
                current.quotaOverview = null;
                current.observedAt = null;
                current.matchedLocalAccountId = null;
              }
              current.state = 'connected';
              current.probing = false;
              current.disconnectedAt = null;
              current.lastError = '';
              current.email = nextEmail;
              current.name = res.data.name ?? null;
              current.tier = identityChanged ? (res.data.tier || '') : (res.data.tier || current.tier || '');
              current.accountType = identityChanged
                ? (res.data.accountType ?? 'unknown')
                : (res.data.accountType ?? current.accountType ?? 'unknown');
              if (includeQuota) {
                const baseQuota = identityChanged ? null : current.quota;
                current.quota = mergeLiveQuotaWithSaved(baseQuota, res.data.quota, probeNowMs) ?? res.data.quota ?? baseQuota;
                current.observedAt = probeNowMs;
              }
              current.lastIdentityVerifiedAt = probeNowMs;
              current.needsIdentityVerify = false;
              current.matchedLocalAccountId = options?.matchAccountId
                ? options.matchAccountId(current.email)
                : (identityChanged ? null : current.matchedLocalAccountId);
              if (includeQuota) {
                current.quotaOverview = current.quota && options?.getQuotaOverview
                  ? options.getQuotaOverview(current.quota, probeNowMs)
                  : (identityChanged ? null : current.quotaOverview);
              }
              this.remoteObservedVersion++;
              inFlightEntry.completed = true;
              return;
            }
            if (res.authExpired) {
              current.state = 'auth_expired';
              current.probing = false;
              current.lastError = 'auth_expired';
              this.remoteObservedVersion++;
              inFlightEntry.completed = true;
            } else if (res.reason !== 'context_unavailable') {
              current.probing = false;
              current.lastError = res.reason || 'rpc_error';
              this.remoteObservedVersion++;
              inFlightEntry.completed = true;
            }
          } catch {
            const current = currentConnection();
            if (current) {
              current.initialProbeAttempted = true;
              current.probing = false;
              current.lastError = 'rpc_error';
              this.remoteObservedVersion++;
            }
          }
        })().finally(() => {
          const current = currentConnection();
          if (current && current.probing && current.lastError) {
            current.probing = false;
          }
          if (this.remoteProbeInFlight.get(entry.remoteKey) === inFlightEntry) {
            this.remoteProbeInFlight.delete(entry.remoteKey);
          }
        });

        inFlightEntry = { promise: probeTask, includeQuota, force: forceRequested, completed: false };
        this.remoteProbeInFlight.set(entry.remoteKey, inFlightEntry);
        await probeTask;
      })
    );

    if (options?.matchAccountId || options?.getQuotaOverview) {
      for (const entry of this.remoteSessions.values()) {
        if (entry.email && options?.matchAccountId) {
          entry.matchedLocalAccountId = options.matchAccountId(entry.email);
        }
        if (entry.quota && options?.getQuotaOverview) {
          entry.quotaOverview = options.getQuotaOverview(entry.quota, nowMs);
        }
      }
    }

    return this.getRemoteSessionsSnapshot(nowMs);
  }
}
