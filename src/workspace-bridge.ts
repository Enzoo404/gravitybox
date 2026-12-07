import type { CDP } from './cdp.js';
import { isValidExecutionContextId } from './cdp.js';
import type { WorkspaceLayoutPreferences } from './workspace-prefs.js';
import { extractWorkspacePrefsPatch } from './workspace-prefs.js';
import type { WorkspaceService } from './workspace-service.js';

export const WORKSPACE_BRIDGE_BINDING_NAME = '__gravityboxWorkspaceBridge';

export interface WorkspaceBridgeTargetEntry {
  cdp: CDP;
  getContextId: () => number | undefined;
  worldName: string;
}

export interface WorkspaceBridgeDeps {
  workspaceService: WorkspaceService;
  getPrefs: () => WorkspaceLayoutPreferences;
  savePrefs: (patch: Partial<WorkspaceLayoutPreferences>) => Promise<WorkspaceLayoutPreferences>;
  getLocale: () => string;
}

interface WorkspaceBridgeRequest {
  reqId?: string;
  action?: string;
  payload?: Record<string, unknown>;
}

/**
 * CDP 隔离世界三栏工作台与字体设置双向桥。
 * 独立于 CdpHudBridge，确保即使关闭 HUD 也能独立支撑三栏布局与字体设置。
 */
export class CdpWorkspaceBridge {
  private readonly targets = new Map<string, WorkspaceBridgeTargetEntry>();
  private disposed = false;

  constructor(private readonly deps: WorkspaceBridgeDeps) {}

  public async attachToTarget(
    targetId: string,
    cdp?: CDP,
    getContextId?: () => number | undefined,
    worldName = 'GRAVITYBOX-localization-v1'
  ): Promise<void> {
    if (this.disposed || !cdp || !getContextId) return;
    this.targets.set(targetId, { cdp, getContextId, worldName });
    try {
      await cdp.send('Runtime.addBinding', {
        name: WORKSPACE_BRIDGE_BINDING_NAME,
        executionContextName: worldName,
      });
    } catch {
      // 忽略重复绑定
    }
  }

  public detachTarget(targetId: string): void {
    this.targets.delete(targetId);
  }

  private async evaluateTarget(target: WorkspaceBridgeTargetEntry, expression: string): Promise<void> {
    if (this.disposed) return;
    const contextId = target.getContextId();
    if (!isValidExecutionContextId(contextId)) return;
    try {
      if (typeof target.cdp.evaluateIsolated === 'function') {
        await target.cdp.evaluateIsolated(expression, contextId);
      } else {
        await target.cdp.evaluate(expression, contextId);
      }
    } catch {
      // 忽略页面跳转或销毁期间的瞬时求值错误
    }
  }

  private async pushBridgeResponse(targetId: string, reqId: string, ok: boolean, data?: unknown, error?: string): Promise<void> {
    const target = this.targets.get(targetId);
    if (!target || this.disposed) return;
    const msg = JSON.stringify({ reqId, ok, ...(data !== undefined ? { data } : {}), ...(error ? { error } : {}) });
    await this.evaluateTarget(
      target,
      `globalThis.__GRAVITYBOX_WORKSPACE_V1__?.onBridgeResponse?.(${msg})`
    );
  }

  public async broadcastPrefs(prefs: WorkspaceLayoutPreferences): Promise<void> {
    if (this.disposed || this.targets.size === 0) return;
    const expr = `globalThis.__GRAVITYBOX_WORKSPACE_V1__?.setPrefs?.(${JSON.stringify(prefs)})`;
    await Promise.allSettled([...this.targets.values()].map((target) => this.evaluateTarget(target, expr)));
  }

  public async broadcastLocale(locale: string): Promise<void> {
    if (this.disposed || this.targets.size === 0) return;
    const expr = `globalThis.__GRAVITYBOX_WORKSPACE_V1__?.setLocale?.(${JSON.stringify(locale)})`;
    await Promise.allSettled([...this.targets.values()].map((target) => this.evaluateTarget(target, expr)));
  }

  public handleRawBindingPayload(targetId: string, rawPayload: string): void {
    if (this.disposed || typeof rawPayload !== 'string') return;
    let parsed: WorkspaceBridgeRequest;
    try {
      parsed = JSON.parse(rawPayload) as WorkspaceBridgeRequest;
    } catch {
      return;
    }
    const reqId = typeof parsed?.reqId === 'string' ? parsed.reqId : '';
    const action = typeof parsed?.action === 'string' ? parsed.action : '';
    const payload = parsed?.payload && typeof parsed.payload === 'object' ? parsed.payload : {};
    if (!reqId || !action) return;

    void this.dispatchAction(targetId, reqId, action, payload);
  }

  private async dispatchAction(
    targetId: string,
    reqId: string,
    action: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    try {
      if (action === 'WORKSPACE_INIT') {
        const prefs = this.deps.getPrefs();
        const projects = await this.deps.workspaceService.listProjects(prefs.projectSortOrder);
        await this.pushBridgeResponse(targetId, reqId, true, {
          prefs,
          locale: this.deps.getLocale(),
          projects,
        });
        return;
      }

      if (action === 'LIST_PROJECTS') {
        const sortOrder =
          typeof payload.sortOrder === 'string'
            ? (payload.sortOrder as WorkspaceLayoutPreferences['projectSortOrder'])
            : this.deps.getPrefs().projectSortOrder;
        const projects = await this.deps.workspaceService.listProjects(sortOrder);
        await this.pushBridgeResponse(targetId, reqId, true, { projects });
        return;
      }

      if (action === 'LIST_CONVERSATIONS') {
        const rawProjectIds = Array.isArray(payload.projectIds)
          ? payload.projectIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : undefined;
        const page = await this.deps.workspaceService.listConversationsPage({
          projectId: typeof payload.projectId === 'string' ? payload.projectId : '',
          projectIds: rawProjectIds,
          pageSize: typeof payload.pageSize === 'number' ? payload.pageSize : undefined,
          pageToken: typeof payload.pageToken === 'string' ? payload.pageToken : undefined,
          includeArchived: payload.includeArchived === true,
          onlyArchived: payload.onlyArchived === true,
        });
        await this.pushBridgeResponse(targetId, reqId, true, page);
        return;
      }

      if (action === 'CREATE_CONVERSATION') {
        const conversation = await this.deps.workspaceService.createConversation({
          projectId: typeof payload.projectId === 'string' ? payload.projectId : '',
          title: typeof payload.title === 'string' ? payload.title : undefined,
          model: typeof payload.model === 'string' ? payload.model : undefined,
        });
        await this.pushBridgeResponse(targetId, reqId, true, { conversation });
        return;
      }

      if (action === 'UPDATE_CONVERSATION') {
        const annotationsRaw =
          payload.annotations && typeof payload.annotations === 'object'
            ? (payload.annotations as Record<string, unknown>)
            : {};
        const conversation = await this.deps.workspaceService.updateConversation({
          conversationId: typeof payload.conversationId === 'string' ? payload.conversationId : '',
          annotations: {
            ...(typeof annotationsRaw.title === 'string' ? { title: annotationsRaw.title } : {}),
            ...(typeof annotationsRaw.pinned === 'boolean' ? { pinned: annotationsRaw.pinned } : {}),
            ...(typeof annotationsRaw.archived === 'boolean' ? { archived: annotationsRaw.archived } : {}),
            ...(typeof annotationsRaw.starred === 'boolean' ? { starred: annotationsRaw.starred } : {}),
          },
        });
        await this.pushBridgeResponse(targetId, reqId, true, { conversation });
        return;
      }

      if (action === 'SAVE_PREFS') {
        const patch = extractWorkspacePrefsPatch(payload);
        const nextPrefs = await this.deps.savePrefs(patch);
        await this.pushBridgeResponse(targetId, reqId, true, { prefs: nextPrefs });
        await this.broadcastPrefs(nextPrefs);
        return;
      }

      await this.pushBridgeResponse(targetId, reqId, false, undefined, `Unknown action: ${action}`);
    } catch (error) {
      await this.pushBridgeResponse(
        targetId,
        reqId,
        false,
        undefined,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.targets.clear();
  }
}
