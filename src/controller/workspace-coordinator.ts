import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isValidExecutionContextId } from '../cdp.js';
import { CdpWorkspaceBridge } from '../workspace-bridge.js';
import type { WorkspaceLayoutPreferences } from '../workspace-prefs.js';
import type { WorkspaceService } from '../workspace-service.js';
import {
  StaleExecutionContextError,
  WORLD,
  type PageSession,
} from './types.js';

export interface WorkspaceCoordinatorDeps {
  workspaceService: WorkspaceService;
  getPrefs: () => WorkspaceLayoutPreferences;
  savePrefs: (patch: Partial<WorkspaceLayoutPreferences>) => Promise<WorkspaceLayoutPreferences>;
  getEffectiveLocale: () => string;
  isStopped: () => boolean;
  evaluateInIsolatedWorld: (
    session: PageSession,
    contextId: number,
    navGeneration: number,
    expression: string
  ) => Promise<any>;
}

/**
 * 协调三栏工作台与会话字体设置的生命周期与 CDP 挂载。
 */
export class WorkspaceCoordinator {
  public workspaceRuntime = '';
  public workspaceRuntimeId = '';
  public readonly workspaceBridge: CdpWorkspaceBridge;
  private readonly bootCache = new Map<string, string>();

  constructor(private readonly deps: WorkspaceCoordinatorDeps) {
    this.workspaceBridge = new CdpWorkspaceBridge({
      workspaceService: deps.workspaceService,
      getPrefs: deps.getPrefs,
      savePrefs: deps.savePrefs,
      getLocale: deps.getEffectiveLocale,
    });
  }

  public async loadRuntime(): Promise<void> {
    this.workspaceRuntime = await readFile(new URL('../workspace-runtime.js', import.meta.url), 'utf8');
    this.workspaceRuntimeId = createHash('sha256').update(this.workspaceRuntime).digest('hex');
    this.bootCache.clear();
  }

  public clearBootCache(): void {
    this.bootCache.clear();
  }

  public bootWorkspace(url: string): string {
    const page = new URL(url);
    const locale = this.deps.getEffectiveLocale();
    const prefs = this.deps.getPrefs();
    const key = `${page.origin}${page.pathname}:${this.workspaceRuntimeId}:${locale}:${JSON.stringify(prefs)}`;
    const cached = this.bootCache.get(key);
    if (cached) return cached;
    const bootPayload = {
      origin: page.origin,
      path: page.pathname,
      runtimeId: this.workspaceRuntimeId,
      locale,
      prefs,
    };
    const source = `globalThis.__GRAVITYBOX_WORKSPACE_BOOT__=${JSON.stringify(bootPayload)};\n${this.workspaceRuntime}`;
    if (this.bootCache.size < 32) this.bootCache.set(key, source);
    return source;
  }

  public async attachBridge(session: PageSession): Promise<void> {
    if (session.sourceKind === 'remote') return;
    await this.workspaceBridge.attachToTarget(
      session.targetId,
      session.cdp,
      () => session.contextId,
      WORLD
    );
  }

  public detachTarget(targetId: string): void {
    this.workspaceBridge.detachTarget(targetId);
  }

  public handleRawBindingPayload(targetId: string, payload: string): void {
    this.workspaceBridge.handleRawBindingPayload(targetId, payload);
  }

  public async broadcastPrefs(prefs: WorkspaceLayoutPreferences): Promise<void> {
    this.clearBootCache();
    await this.workspaceBridge.broadcastPrefs(prefs);
  }

  public async broadcastLocale(locale: string): Promise<void> {
    this.clearBootCache();
    await this.workspaceBridge.broadcastLocale(locale);
  }

  public async ensureMounted(
    session: PageSession,
    contextId: number,
    navGeneration: number,
    opts?: { swallowNonStaleError?: boolean }
  ): Promise<void> {
    if (this.deps.isStopped() || session.sourceKind === 'remote') return;
    if (!this.workspaceRuntime) return;
    if (!isValidExecutionContextId(contextId)) return;

    await this.attachBridge(session);
    const evalIsolated = (expression: string) =>
      this.deps.evaluateInIsolatedWorld(session, contextId, navGeneration, expression);

    const expectedRuntimeId = this.workspaceRuntimeId || 'runtime';
    const current = await evalIsolated(
      'globalThis.__GRAVITYBOX_WORKSPACE_V1__ ? { active: Boolean(globalThis.__GRAVITYBOX_WORKSPACE_V1__.active), runtimeId: globalThis.__GRAVITYBOX_WORKSPACE_V1__.runtimeId } : null'
    ).catch((err) => {
      if (err instanceof StaleExecutionContextError) throw err;
      return null;
    });

    if (!current?.active || current.runtimeId !== expectedRuntimeId) {
      const injectPromise = evalIsolated(this.bootWorkspace(session.url));
      if (opts?.swallowNonStaleError) {
        await injectPromise.catch((err) => {
          if (err instanceof StaleExecutionContextError) throw err;
        });
      } else {
        await injectPromise;
      }
    }

    const prefsJson = JSON.stringify(this.deps.getPrefs());
    const localeJson = JSON.stringify(this.deps.getEffectiveLocale());
    const syncExpr = `(globalThis.__GRAVITYBOX_WORKSPACE_V1__?.setLocale?.(${localeJson}), globalThis.__GRAVITYBOX_WORKSPACE_V1__?.setPrefs?.(${prefsJson}), globalThis.__GRAVITYBOX_WORKSPACE_V1__?.sync?.())`;
    const syncPromise = evalIsolated(syncExpr);
    if (opts?.swallowNonStaleError) {
      await syncPromise.catch((err) => {
        if (err instanceof StaleExecutionContextError) throw err;
      });
    } else {
      await syncPromise;
    }
  }

  public dispose(): void {
    this.workspaceBridge.dispose();
    this.bootCache.clear();
  }
}
