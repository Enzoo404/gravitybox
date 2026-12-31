import { isValidExecutionContextId, type CDP } from '../cdp.js';
import { allowedTarget, type Endpoint, type PageServiceKind } from '../discovery.js';
import {
  cleanHostLabel,
  resolveProcessStartTimeMs,
  supportsSshRemoteBridge,
  verifyRemotePageWindow,
  type RemoteWindowVerification,
} from '../ssh-context.js';
import { SshRemoteRpcClient } from '../ssh-remote-rpc.js';
import { resolveSessionRemoteEnvironmentId } from '../remote-usage-sync.js';
import type { RemoteSessionRegistry } from './remote-session-registry.js';
import { WORLD, type PageSession } from './types.js';

export interface CdpRemoteVerifyHost {
  readonly endpoint?: Endpoint;
  readonly stopped: boolean;
  readonly pages: Map<string, PageSession>;
  readonly remoteRegistry: RemoteSessionRegistry;
  readonly localBrowserContextIds: ReadonlySet<string>;
  readonly fixtureOrigin?: string;
  readonly hasFixture: boolean;
  readonly verifyRemoteWindow?: (params: {
    appVersion: string;
    antigravityPid: number;
    url: string;
    cdp: CDP;
    browserContextId?: string;
    localBrowserContextIds: ReadonlySet<string>;
  }) => Promise<RemoteWindowVerification>;
  readonly verifyRemoteBundle?: (
    cdp: Pick<CDP, 'evaluate'>,
    contextId: number,
    appVersion: string,
    expectedOrigin?: string,
  ) => Promise<boolean>;
  isObserveOnly(): boolean;
  activeAppPath(): string;
  inspectPageState(url: string, appPath: string): Promise<PageServiceKind>;
  onTargetContextCleared(targetId: string): void;
  onTargetOriginChanged(targetId: string, origin: string): void;
  detach(session: PageSession): Promise<void>;
  scheduleSync(delayMs?: number): void;
  applyDocumentRegistration(session: PageSession): Promise<void>;
}

export async function verifyRemoteWindowTarget(
  host: CdpRemoteVerifyHost,
  params: {
    appVersion: string;
    antigravityPid: number;
    url: string;
    cdp: CDP;
    browserContextId?: string;
  }
): Promise<RemoteWindowVerification> {
  if (host.verifyRemoteWindow) {
    return host.verifyRemoteWindow({
      ...params,
      localBrowserContextIds: host.localBrowserContextIds,
    });
  }
  const mainLogSinceMs = await resolveProcessStartTimeMs(params.antigravityPid);
  return verifyRemotePageWindow({
    ...params,
    localBrowserContextIds: host.localBrowserContextIds,
    deps: mainLogSinceMs !== undefined ? { mainLogSinceMs } : undefined,
  });
}

export async function enforceRemoteBundleCorroboration(
  host: CdpRemoteVerifyHost,
  verification: RemoteWindowVerification,
  cdp: CDP,
  appVersion: string,
  expectedOrigin?: string,
): Promise<RemoteWindowVerification> {
  // BIH-01: Always enforce isolated-world /main.js SHA-256 corroboration for all verified
  // remote windows (never short-circuit on `process+log`), because main.log entries can
  // match reused loopback ports and cannot substitute for runtime bundle authenticity.
  if (
    verification.status !== 'verified' ||
    host.verifyRemoteWindow
  ) {
    return verification;
  }
  let verifiedOfficialBundle = false;
  try {
    const frameTree = await cdp.send<{ frameTree?: { frame?: { id?: string; url?: string } } }>('Page.getFrameTree');
    const frameId = frameTree?.frameTree?.frame?.id;
    const frameUrl = frameTree?.frameTree?.frame?.url;
    let originMatches = true;
    let effectiveOrigin = expectedOrigin;
    if (typeof frameUrl === 'string' && frameUrl) {
      try {
        const liveOrigin = new URL(frameUrl).origin;
        if (!liveOrigin || liveOrigin === 'null') {
          originMatches = false;
        } else if (expectedOrigin && liveOrigin !== expectedOrigin) {
          originMatches = false;
        } else if (!effectiveOrigin) {
          effectiveOrigin = liveOrigin;
        }
      } catch {
        originMatches = false;
      }
    }
    if (originMatches && typeof frameId === 'string' && frameId) {
      const world = await cdp.send<{ executionContextId?: number }>('Page.createIsolatedWorld', {
        frameId,
        worldName: WORLD,
        grantUniveralAccess: false,
      });
      const ctxId = world?.executionContextId;
      if (isValidExecutionContextId(ctxId) && host.verifyRemoteBundle) {
        verifiedOfficialBundle = await host.verifyRemoteBundle(cdp, ctxId, appVersion, effectiveOrigin);
      }
    }
  } catch {
    verifiedOfficialBundle = false;
  }
  if (!verifiedOfficialBundle) {
    return { status: 'pending', reason: 'bridge_not_ready' };
  }
  return verification;
}

export function invalidateRemoteSessionIdentity(
  host: CdpRemoteVerifyHost,
  session: PageSession,
  nextOrigin?: string
): void {
  if (session.sourceKind !== 'remote') return;
  host.remoteRegistry.markRemoteSessionDisconnected(session);
  session.contextId = undefined;
  session.rpcClient = undefined;
  session.bundleSha256 = undefined;
  session.remoteKey = undefined;
  session.hostLabel = undefined;
  session.environmentId = undefined;
  session.machineId = undefined;
  session.verifiedOrigin = undefined;
  host.onTargetContextCleared(session.targetId);
  if (nextOrigin && nextOrigin !== 'null') {
    host.onTargetOriginChanged(session.targetId, nextOrigin);
  }
}

export async function reverifyRemoteOriginChange(
  host: CdpRemoteVerifyHost,
  session: PageSession,
  nextUrl: string
): Promise<boolean> {
  if (session.sourceKind !== 'remote') return true;
  if (session.detaching || host.stopped || host.pages.get(session.targetId) !== session) {
    return false;
  }
  let nextOrigin = '';
  try {
    nextOrigin = new URL(nextUrl).origin;
  } catch {}
  if (!nextOrigin || nextOrigin === 'null' || !allowedTarget({ type: 'page', url: nextUrl }, host.fixtureOrigin)) {
    invalidateRemoteSessionIdentity(host, session);
    await host.detach(session);
    host.pages.delete(session.targetId);
    return false;
  }
  if (session.verifiedOrigin === nextOrigin) {
    session.url = nextUrl;
    return true;
  }
  invalidateRemoteSessionIdentity(host, session, nextOrigin);
  const endpoint = host.endpoint;
  if ((!endpoint && !host.verifyRemoteWindow) || (!host.verifyRemoteWindow && endpoint && !supportsSshRemoteBridge(endpoint.appVersion))) {
    await host.detach(session);
    host.pages.delete(session.targetId);
    return false;
  }
  if (!host.hasFixture && !host.verifyRemoteWindow) {
    const serviceKind = await host.inspectPageState(nextUrl, host.activeAppPath());
    if (serviceKind !== 'unlisted') {
      await host.detach(session);
      host.pages.delete(session.targetId);
      return false;
    }
  }
  const rawVerification = await verifyRemoteWindowTarget(host, {
    appVersion: endpoint?.appVersion ?? '',
    antigravityPid: endpoint?.pid ?? 0,
    url: nextUrl,
    cdp: session.cdp,
    browserContextId: session.browserContextId,
  });
  const verification = await enforceRemoteBundleCorroboration(
    host,
    rawVerification,
    session.cdp,
    endpoint?.appVersion ?? '',
    nextOrigin,
  );
  if (session.detaching || host.stopped || host.pages.get(session.targetId) !== session) {
    return false;
  }
  if (verification.status !== 'verified') {
    await host.detach(session);
    host.pages.delete(session.targetId);
    if (verification.status === 'pending') {
      host.scheduleSync(500);
    }
    return false;
  }
  const nextHostLabel = cleanHostLabel(verification.identity.hostLabel) || verification.identity.hostLabel;
  session.url = nextUrl;
  session.verifiedOrigin = nextOrigin;
  session.remoteKey = verification.identity.remoteKey;
  session.hostLabel = nextHostLabel;
  session.machineId = verification.identity.machineId;
  session.environmentId = resolveSessionRemoteEnvironmentId({
    hostLabel: nextHostLabel,
    machineId: verification.identity.machineId,
    remoteKey: verification.identity.remoteKey,
  });
  session.rpcClient = new SshRemoteRpcClient({
    cdp: session.cdp,
    getContextId: () => session.contextId,
  });
  host.remoteRegistry.upsertConnectedRemoteSession(session);
  if (!host.isObserveOnly()) {
    await host.applyDocumentRegistration(session);
  }
  return true;
}
