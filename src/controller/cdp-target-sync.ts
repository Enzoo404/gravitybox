import { HUD_BRIDGE_BINDING_NAME } from '../hud.js';
import { CDP, assertLoopback, isValidExecutionContextId } from '../cdp.js';
import { allowedTarget, type Endpoint } from '../discovery.js';
import {
  cleanHostLabel,
  supportsSshRemoteBridge,
  type WindowSourceKind,
} from '../ssh-context.js';
import { SshRemoteRpcClient } from '../ssh-remote-rpc.js';
import { resolveSessionRemoteEnvironmentId } from '../remote-usage-sync.js';
import {
  LEGACY_WORLD,
  WORLD,
  type AssistantStatus,
  type PageSession,
  type TranslateFn,
} from './types.js';
import {
  enforceRemoteBundleCorroboration,
  invalidateRemoteSessionIdentity,
  reverifyRemoteOriginChange,
  verifyRemoteWindowTarget,
  type CdpRemoteVerifyHost,
} from './cdp-remote-verify.js';

export interface CdpTargetSyncHost extends CdpRemoteVerifyHost {
  readonly browser: CDP;
  readonly endpoint: Endpoint;
  readonly localBrowserContextIds: Set<string>;
  readonly unverifiedLocalRetries: Map<string, number>;
  readonly pendingRemoteTargets: Map<string, { url: string; tries: number; exhausted: boolean }>;
  getStatus(): AssistantStatus;
  isHudEnabled(): boolean;
  refreshRegistration(session: PageSession): Promise<void>;
  onTargetAttached(session: PageSession): Promise<void>;
  onTargetDetached(targetId: string): void;
  onHudBridgeBinding(targetId: string, payload: string): void;
  onQueueBootstrap(session: PageSession, reportUnhandledError?: boolean): Promise<void>;
  onSyncCompleted(): void;
  scheduleFocusPublish(forceImmediate?: boolean): void;
  t: TranslateFn;
}

export async function syncBrowserTargets(host: CdpTargetSyncHost): Promise<void> {
  const status = host.getStatus();
  const [response, targetInfosRes] = await Promise.all([
    fetch(`http://127.0.0.1:${host.endpoint.port}/json/list`, { signal: AbortSignal.timeout(2000), redirect: 'error' }),
    typeof host.browser.send === 'function'
      ? host.browser.send('Target.getTargets').catch(() => ({ targetInfos: [] }))
      : Promise.resolve({ targetInfos: [] }),
  ]);
  const targets = (await response.json()) as { id: string; type: string; url: string; webSocketDebuggerUrl: string }[];
  const browserContextByTargetId = new Map<string, string>();
  const rawTargetInfos = (targetInfosRes as { targetInfos?: Array<{ targetId?: string; browserContextId?: string }> })?.targetInfos;
  if (Array.isArray(rawTargetInfos)) {
    for (const info of rawTargetInfos) {
      if (typeof info?.targetId === 'string' && typeof info?.browserContextId === 'string' && info.browserContextId) {
        browserContextByTargetId.set(info.targetId, info.browserContextId);
      }
    }
  }

  const permitted = targets.filter(target => allowedTarget(target, host.fixtureOrigin));
  const permittedIds = new Set(permitted.map(t => t.id));
  for (const pendingId of [...host.pendingRemoteTargets.keys()]) {
    if (!permittedIds.has(pendingId)) host.pendingRemoteTargets.delete(pendingId);
  }
  for (const retryId of [...host.unverifiedLocalRetries.keys()]) {
    if (!permittedIds.has(retryId)) host.unverifiedLocalRetries.delete(retryId);
  }

  await Promise.all(
    [...host.pages.entries()].map(async ([id, session]) => {
      const target = permitted.find(t => t.id === id);
      if (!target) {
        host.remoteRegistry.markRemoteSessionDisconnected(session);
        await host.detach(session);
        host.pages.delete(id);
        return;
      }
      let prevOrigin = '';
      let nextOrigin = '';
      let prevIsFixture = false;
      let nextIsFixture = false;
      try {
        const prevU = new URL(session.url);
        const nextU = new URL(target.url);
        prevOrigin = prevU.origin;
        nextOrigin = nextU.origin;
        prevIsFixture = prevU.pathname === '/fixture';
        nextIsFixture = nextU.pathname === '/fixture';
      } catch {}
      const remoteOriginChanged =
        session.sourceKind === 'remote' &&
        Boolean(nextOrigin) &&
        nextOrigin !== 'null' &&
        nextOrigin !== session.verifiedOrigin;
      if (target.url !== session.url || remoteOriginChanged || (session.contextId === undefined && !session.detaching)) {
        try {
          if (remoteOriginChanged) {
            const originCheck = session.updateChain
              .catch(() => {})
              .then(() => reverifyRemoteOriginChange(host, session, target.url));
            session.updateChain = originCheck.then(
              () => {},
              () => {}
            );
            const reverified = await originCheck;
            if (!reverified) {
              return;
            }
          } else if (target.url !== session.url) {
            session.url = target.url;
            // 生产环境 SPA 同 origin 切换对话路径无需经 CDP WS 重传 HUD 启动脚本
            if (!host.isObserveOnly() && (prevOrigin !== nextOrigin || prevIsFixture !== nextIsFixture)) {
              await host.refreshRegistration(session);
            }
          }
          await host.onQueueBootstrap(session, false);
        } catch {
          host.remoteRegistry.markRemoteSessionDisconnected(session);
          await host.detach(session);
          host.pages.delete(id);
        }
      }
    })
  );

  status.errors = [];
  const activeApp = host.activeAppPath();
  let hasPendingRemoteProbe = false;
  await Promise.all(
    permitted.map(async target => {
      if (host.pages.has(target.id)) return;
      if (host.stopped) return;
      let tempCdp: CDP | undefined;
      try {
        const browserContextId = browserContextByTargetId.get(target.id);
        let sourceKind: WindowSourceKind = 'local';
        let remoteKey: string | undefined;
        let hostLabel: string | undefined;
        let machineId: string | undefined;

        if (host.hasFixture) {
          sourceKind = 'local';
        } else {
          const serviceKind = await host.inspectPageState(target.url, activeApp);
          if (serviceKind === 'local') {
            sourceKind = 'local';
            if (browserContextId) host.localBrowserContextIds.add(browserContextId);
          } else if (serviceKind === 'foreign') {
            status.errors.push(host.t('controller.err.window_unverified'));
            return;
          } else {
            if (!host.verifyRemoteWindow && !supportsSshRemoteBridge(host.endpoint.appVersion)) {
              status.errors.push(host.t('controller.err.window_unverified'));
              return;
            }
            const prevPending = host.pendingRemoteTargets.get(target.id);
            if (prevPending && prevPending.url === target.url && prevPending.exhausted) {
              status.errors.push(host.t('controller.err.window_unverified'));
              return;
            }
            const socketURL = assertLoopback(target.webSocketDebuggerUrl);
            if (Number(socketURL.port) !== host.endpoint.port) {
              throw new Error(host.t('controller.err.window_port_mismatch'));
            }
            tempCdp = new CDP(socketURL.href);
            await tempCdp.connect();
            if (host.stopped) {
              tempCdp.close();
              tempCdp = undefined;
              return;
            }
            const verification = await verifyRemoteWindowTarget(host, {
              appVersion: host.endpoint.appVersion,
              antigravityPid: host.endpoint.pid,
              url: target.url,
              cdp: tempCdp,
              browserContextId,
            });
            let targetOrigin: string | undefined;
            try {
              const parsed = new URL(target.url).origin;
              if (parsed && parsed !== 'null') targetOrigin = parsed;
            } catch {}
            const effectiveVerification = await enforceRemoteBundleCorroboration(
              host,
              verification,
              tempCdp,
              host.endpoint.appVersion,
              targetOrigin
            );
            if (effectiveVerification.status === 'verified') {
              sourceKind = 'remote';
              remoteKey = effectiveVerification.identity.remoteKey;
              hostLabel = cleanHostLabel(effectiveVerification.identity.hostLabel) || effectiveVerification.identity.hostLabel;
              machineId = effectiveVerification.identity.machineId;
              host.pendingRemoteTargets.delete(target.id);
            } else {
              tempCdp.close();
              tempCdp = undefined;
              if (effectiveVerification.status === 'pending') {
                const tries = (prevPending && prevPending.url === target.url ? prevPending.tries : 0) + 1;
                const exhausted = tries >= 30;
                host.pendingRemoteTargets.set(target.id, { url: target.url, tries, exhausted });
                if (!exhausted) {
                  hasPendingRemoteProbe = true;
                  return;
                }
                status.errors.push(host.t('controller.err.window_unverified'));
                return;
              }
              host.pendingRemoteTargets.delete(target.id);
              status.errors.push(host.t('controller.err.window_unverified'));
              return;
            }
          }
        }

        if (host.stopped) {
          tempCdp?.close();
          return;
        }
        const socketURL = assertLoopback(target.webSocketDebuggerUrl);
        if (Number(socketURL.port) !== host.endpoint.port) {
          tempCdp?.close();
          throw new Error(host.t('controller.err.window_port_mismatch'));
        }
        const cdp = tempCdp ?? new CDP(socketURL.href);
        if (!tempCdp) await cdp.connect();
        tempCdp = undefined;
        if (host.stopped) {
          cdp.close();
          return;
        }
        const environmentId = sourceKind === 'remote'
          ? resolveSessionRemoteEnvironmentId({ hostLabel, machineId, remoteKey })
          : 'local';
        let initialOrigin: string | undefined;
        try {
          const parsedOrigin = new URL(target.url).origin;
          if (parsedOrigin && parsedOrigin !== 'null') initialOrigin = parsedOrigin;
        } catch {}
        const session: PageSession = {
          cdp,
          targetId: target.id,
          navigationGeneration: 0,
          url: target.url,
          updateChain: Promise.resolve(),
          sourceKind,
          verifiedOrigin: initialOrigin,
          remoteKey,
          environmentId,
          machineId,
          hostLabel,
          browserContextId,
          lastFocusedAt: Date.now(),
        };
        if (sourceKind === 'remote') {
          session.rpcClient = new SshRemoteRpcClient({
            cdp,
            getContextId: () => session.contextId,
          });
          host.remoteRegistry.upsertConnectedRemoteSession(session);
        } else {
          host.remoteRegistry.recordLocalFocus(session.lastFocusedAt ?? 0);
        }
        host.pages.set(target.id, session);
        cdp.on('disconnected', () => {
          host.onTargetDetached(target.id);
          if (!session.detaching && host.pages.get(target.id) === session) {
            host.pages.delete(target.id);
            host.remoteRegistry.markRemoteSessionDisconnected(session);
            host.scheduleSync();
          }
        });
        cdp.on('Page.frameNavigated', event => {
          if (!event.frame?.parentId) {
            host.onTargetContextCleared(target.id);
            session.navigationGeneration = (session.navigationGeneration ?? 0) + 1;
            session.contextId = undefined;
            if (session.sourceKind === 'remote' && event.frame?.url) {
              let nextOrigin = '';
              try {
                nextOrigin = new URL(event.frame.url).origin;
              } catch {}
              if (nextOrigin && nextOrigin !== 'null' && nextOrigin !== session.verifiedOrigin) {
                invalidateRemoteSessionIdentity(host, session, nextOrigin);
                const nextUrl = event.frame.url;
                const reverifyPromise = session.updateChain
                  .catch(() => {})
                  .then(async () => {
                    if (host.stopped || session.detaching || host.pages.get(target.id) !== session) {
                      return false;
                    }
                    return reverifyRemoteOriginChange(host, session, nextUrl);
                  });
                session.updateChain = reverifyPromise.then(
                  () => {},
                  () => {}
                );
                void reverifyPromise
                  .then(verified => {
                    if (!verified || host.stopped || session.detaching || host.pages.get(target.id) !== session) {
                      return;
                    }
                    return host.onQueueBootstrap(session);
                  })
                  .catch(() => host.scheduleSync(1500));
                return;
              }
            }
            void host.onQueueBootstrap(session).catch(() => {
              if (!session.detaching && !host.stopped) {
                session.contextId = undefined;
                host.scheduleSync(300);
              }
            });
          }
        });
        cdp.on('Page.navigatedWithinDocument', () => host.scheduleSync());
        cdp.on('Runtime.executionContextsCleared', () => {
          host.onTargetContextCleared(target.id);
          session.navigationGeneration = (session.navigationGeneration ?? 0) + 1;
          session.contextId = undefined;
          if (!session.detaching && !host.stopped) host.scheduleSync(300);
        });
        cdp.on('Runtime.executionContextCreated', event => {
          const ctx = event?.context as { id?: unknown; name?: unknown } | undefined;
          if (ctx?.name === LEGACY_WORLD && isValidExecutionContextId(ctx.id)) {
            void cdp
              .evaluateIsolated('globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.()', ctx.id)
              .catch(() => {});
          }
        });
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Runtime.addBinding', { name: '__gravityboxWindowFocus', executionContextName: WORLD });
        await host.onTargetAttached(session);
        cdp.on('Runtime.bindingCalled', event => {
          if (event.name === '__gravityboxWindowFocus' && event.executionContextId === session.contextId) {
            const focusChanged = host.remoteRegistry.recordWindowFocus(session, Date.now());
            host.scheduleFocusPublish(focusChanged);
          } else if (event.name === HUD_BRIDGE_BINDING_NAME && host.isHudEnabled() && event.executionContextId === session.contextId) {
            host.onHudBridgeBinding(target.id, event.payload);
          }
        });
        await host.onQueueBootstrap(session, false);
        if (!host.isObserveOnly() && !session.detaching && !host.stopped && !session.registration && host.pages.get(target.id) === session) {
          await host.refreshRegistration(session);
        }
      } catch (error) {
        tempCdp?.close();
        const failed = host.pages.get(target.id);
        if (failed) {
          await host.detach(failed);
          host.pages.delete(target.id);
        }
        status.errors.push(
          (error as Error).message === host.t('controller.err.unrecognized_structure')
            ? (error as Error).message
            : host.t('controller.err.window_inject_failed')
        );
      }
    })
  );

  const localRetryTargetIds: string[] = [];
  for (const target of permitted) {
    const session = host.pages.get(target.id);
    if (session) {
      if (!session.detaching && session.contextId === undefined) {
        localRetryTargetIds.push(target.id);
      } else {
        host.unverifiedLocalRetries.delete(target.id);
      }
      continue;
    }
    const pendingInfo = host.pendingRemoteTargets.get(target.id);
    if (pendingInfo && pendingInfo.url === target.url) {
      continue;
    }
    localRetryTargetIds.push(target.id);
  }
  if (!host.stopped && hasPendingRemoteProbe) {
    host.scheduleSync(300);
  } else if (!host.stopped && localRetryTargetIds.length > 0) {
    let shouldScheduleLocalRetry = false;
    for (const retryId of localRetryTargetIds) {
      const tries = host.unverifiedLocalRetries.get(retryId) ?? 0;
      if (tries < 20) {
        host.unverifiedLocalRetries.set(retryId, tries + 1);
        shouldScheduleLocalRetry = true;
      }
    }
    if (shouldScheduleLocalRetry) {
      host.scheduleSync(1500);
    }
  }

  host.onSyncCompleted();
}
