import type { CDP } from './cdp.js';
import type { LiveLanguageServerStatus } from './accounts.js';
import { buildLiveProbeResultFromRpc } from './upstream/user-status-decoder.js';
import {
  LANGUAGE_SERVER_SERVICE_PREFIX,
  LS_CSRF_HEADER,
  LS_RPC_METHODS,
  LS_SESSION_CSRF_STORAGE_KEY,
  type RemoteRpcFailureReason,
  type RemoteRpcPartialReason,
  type RemoteRpcCallResult,
  type RemoteParentReference,
  type RemoteTrajectorySummary,
  type RemoteGenMetadataUsage,
  type RemoteGenMetadataRecord,
  type RemoteStepRecord,
  type RemoteRpcClientLike,
} from './upstream/ls-protocol.js';
import {
  mapCortexStepStatusToNumeric,
  parseConnectDurationSeconds,
  parseConnectTimestampSeconds,
  mapCortexStepTypeToNumeric,
} from './upstream/connect-codec.js';
import {
  isStrictSubagentSummary,
  isRemoteChildTrajectoryTerminal,
  mapRemoteRpcToHudInput,
  computeRemoteConversationHudMetrics,
  type MapRemoteRpcToHudInputParams,
} from './upstream/trajectory-mapper.js';
import type { ParsedExecutorMetadata } from './hud/types.js';
import {
  buildAllCascadeTrajectoriesScript,
  buildTrajectoryStepsScript,
  extractRemoteProjectId,
  normalizeExecutorMetadataPayload,
  type RawExecutorMetadataPayload,
} from './ssh-remote-rpc-normalizers.js';

export type {
  RemoteRpcFailureReason,
  RemoteRpcPartialReason,
  RemoteRpcCallResult,
  RemoteParentReference,
  RemoteTrajectorySummary,
  RemoteGenMetadataUsage,
  RemoteGenMetadataRecord,
  RemoteStepRecord,
  RemoteRpcClientLike,
  MapRemoteRpcToHudInputParams,
};
export {
  mapCortexStepStatusToNumeric,
  parseConnectDurationSeconds,
  parseConnectTimestampSeconds,
  mapCortexStepTypeToNumeric,
  isStrictSubagentSummary,
  isRemoteChildTrajectoryTerminal,
  mapRemoteRpcToHudInput,
  computeRemoteConversationHudMetrics,
};

/**
 * 通过 CDP Isolated World 执行与 SSH 渲染页同源的 Connect JSON RPC 只读查询。
 * 所有凭证均在页面隔离世界内读取与消耗，绝不传出 Node 侧或落盘。
 */
export class SshRemoteRpcClient implements RemoteRpcClientLike {
  private readonly cdp: Pick<CDP, 'evaluate'>;
  private readonly getContextId: () => number | undefined;
  private readonly timeoutMs: number;
  private readonly evalBudgetMs: number;

  constructor(options: { cdp: Pick<CDP, 'evaluate'>; getContextId: () => number | undefined; timeoutMs?: number; evalBudgetMs?: number }) {
    this.cdp = options.cdp;
    this.getContextId = options.getContextId;
    this.timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(200, Math.floor(options.timeoutMs))
      : 8000;
    this.evalBudgetMs = typeof options.evalBudgetMs === 'number' && Number.isFinite(options.evalBudgetMs)
      ? Math.max(300, Math.min(12000, Math.floor(options.evalBudgetMs)))
      : 9000;
  }

  private clampBudgetMs(budgetMs?: number, defaultMaxMs = this.evalBudgetMs): number {
    if (typeof budgetMs === 'number' && Number.isFinite(budgetMs) && budgetMs > 0) {
      return Math.max(200, Math.min(defaultMaxMs, Math.floor(budgetMs)));
    }
    return defaultMaxMs;
  }

  private buildInPageFetchExpression(callsSpecJs: string, budgetOverrideMs?: number): string {
    const effectivePerReqTimeoutMs = this.clampBudgetMs(budgetOverrideMs, Math.max(200, Math.floor(this.timeoutMs)));
    return `(async () => {
      const startedAt = Date.now();
      let token = '';
      try {
        token = typeof localStorage !== 'undefined' ? (localStorage.getItem(${JSON.stringify(LS_SESSION_CSRF_STORAGE_KEY)}) || '') : '';
      } catch {}
      if (!token) {
        return { ok: false, reason: 'auth_expired', authExpired: true, status: 401, latencyMs: Date.now() - startedAt };
      }
      const perReqTimeoutMs = ${effectivePerReqTimeoutMs};
      const invoke = async (method, payload, budgetOverrideMs) => {
        const effectiveTimeoutMs = typeof budgetOverrideMs === 'number' && Number.isFinite(budgetOverrideMs)
          ? Math.max(150, Math.min(perReqTimeoutMs, Math.floor(budgetOverrideMs)))
          : perReqTimeoutMs;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => { try { controller.abort(); } catch {} }, effectiveTimeoutMs) : null;
        try {
          const res = await fetch(${JSON.stringify(`${LANGUAGE_SERVER_SERVICE_PREFIX}/`)} + method, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ${JSON.stringify(LS_CSRF_HEADER)}: token,
            },
            body: JSON.stringify(payload ?? {}),
            signal: controller ? controller.signal : undefined,
          });
          if (res.status === 401 || res.status === 403) {
            return { ok: false, reason: 'auth_expired', authExpired: true, status: res.status };
          }
          if (!res.ok) {
            return { ok: false, reason: 'http_error', authExpired: false, status: res.status };
          }
          const json = await res.json();
          return { ok: true, status: res.status, data: json };
        } catch (err) {
          const name = String(err && err.name || '');
          const isTimeout = /Abort|Timeout/i.test(name);
          return { ok: false, reason: isTimeout ? 'timeout' : 'rpc_error', authExpired: false };
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      ${callsSpecJs}
    })()`;
  }

  private async evaluateInWorld<T>(expression: string, budgetOverrideMs?: number): Promise<RemoteRpcCallResult<T>> {
    const contextId = this.getContextId();
    if (contextId === undefined) {
      return { ok: false, reason: 'context_unavailable', authExpired: false };
    }
    const defaultCdpTimeoutMs = Math.max(6000, Math.max(this.timeoutMs, this.evalBudgetMs) + 2500);
    const cdpTimeoutMs =
      typeof budgetOverrideMs === 'number' && Number.isFinite(budgetOverrideMs) && budgetOverrideMs > 0
        ? Math.max(500, Math.min(defaultCdpTimeoutMs, Math.floor(budgetOverrideMs) + 500))
        : defaultCdpTimeoutMs;
    try {
      const result = await this.cdp.evaluate(expression, contextId, { timeoutMs: cdpTimeoutMs }) as RemoteRpcCallResult<T> | null | undefined;
      if (!result || typeof result !== 'object') {
        return { ok: false, reason: 'rpc_error', authExpired: false };
      }
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isTimeout = /timeout|超时/i.test(msg);
      const isContextUnavailable =
        /-32000|cannot find context|execution context was destroyed|context_unavailable/i.test(msg);
      return {
        ok: false,
        reason: isTimeout ? 'timeout' : isContextUnavailable ? 'context_unavailable' : 'rpc_error',
        authExpired: false,
        error: msg,
      };
    }
  }

  async probeUserAndQuota(options?: { includeQuota?: boolean; budgetMs?: number }): Promise<RemoteRpcCallResult<LiveLanguageServerStatus>> {
    const includeQuota = options?.includeQuota !== false;
    const script = `
      const includeQuota = ${includeQuota ? 'true' : 'false'};
      const [userRes, quotaRes] = includeQuota
        ? await Promise.all([
            invoke('GetUserStatus', {}),
            invoke('RetrieveUserQuotaSummary', {}),
          ])
        : [await invoke('GetUserStatus', {}), { ok: false, skipped: true }];
      if (!userRes.ok) {
        return { ok: false, reason: userRes.reason, authExpired: Boolean(userRes.authExpired), status: userRes.status, latencyMs: Date.now() - startedAt };
      }
      if (includeQuota && !quotaRes.ok && quotaRes.authExpired) {
        return { ok: false, reason: 'auth_expired', authExpired: true, status: quotaRes.status, latencyMs: Date.now() - startedAt };
      }
      const us = (userRes.data && (userRes.data.userStatus || userRes.data)) || {};
      const trimmedUserStatus = {
        email: us.email,
        name: us.name,
        userTier: us.userTier,
        paidTier: us.paidTier,
        planStatus: us.planStatus,
        cascadeModelConfigData: includeQuota ? us.cascadeModelConfigData : undefined,
        g1Tier: us.g1Tier,
        g1_tier: us.g1_tier,
        cloudaicompanionProject: us.cloudaicompanionProject,
        projectId: us.projectId,
      };
      const quotaPayload = includeQuota && quotaRes.ok && quotaRes.data ? (quotaRes.data.response || quotaRes.data) : null;
      const quotaSummaryError = includeQuota && !quotaRes.ok ? (quotaRes.reason || (quotaRes.status ? 'HTTP ' + quotaRes.status : 'rpc_error')) : undefined;
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        data: { userStatusData: { userStatus: trimmedUserStatus }, quotaSummaryData: quotaPayload, quotaSummaryError },
      };
    `;
    const res = await this.evaluateInWorld<{
      userStatusData?: { userStatus?: Record<string, unknown> };
      quotaSummaryData?: unknown;
      quotaSummaryError?: string;
    }>(
      this.buildInPageFetchExpression(script, options?.budgetMs),
      options?.budgetMs,
    );
    if (!res.ok) return res;
    const remoteProjectId = extractRemoteProjectId(res.data.userStatusData?.userStatus);
    const probe = buildLiveProbeResultFromRpc(
      res.data.userStatusData,
      res.data.quotaSummaryData,
      undefined,
      {
        sourcePrefix: 'remote_rpc',
        quotaSummaryError: res.data.quotaSummaryError,
        projectId: remoteProjectId,
      }
    );
    if (!probe) {
      return { ok: false, reason: 'rpc_error', authExpired: false, error: 'missing_user_email', latencyMs: res.latencyMs };
    }
    return { ok: true, data: probe, latencyMs: res.latencyMs };
  }

  async getAllCascadeTrajectories(options?: { budgetMs?: number }): Promise<RemoteRpcCallResult<RemoteTrajectorySummary[]>> {
    return this.evaluateInWorld<RemoteTrajectorySummary[]>(
      this.buildInPageFetchExpression(buildAllCascadeTrajectoriesScript(), options?.budgetMs),
      options?.budgetMs,
    );
  }

  async getGeneratorMetadata(
    cascadeId: string,
    offset = 0,
    options?: { budgetMs?: number },
  ): Promise<RemoteRpcCallResult<RemoteGenMetadataRecord[]>> {
    const safeOffset = Math.max(0, Math.floor(offset));
    const cidJson = JSON.stringify(cascadeId);
    const effectiveEvalBudgetMs = this.clampBudgetMs(options?.budgetMs, this.evalBudgetMs);
    const script = `
      const allOut = [];
      let curOffset = ${safeOffset};
      const MAX_PAGES = 40;
      const PAGE_THRESHOLD = 50;
      let prevPageSig = '';
      let complete = true;
      let partialReason = undefined;
      let partialStatus = undefined;
      let partialAuthExpired = false;
      const MAX_EVAL_BUDGET_MS = ${effectiveEvalBudgetMs};
      for (let page = 0; page < MAX_PAGES; page++) {
        const remainingMs = MAX_EVAL_BUDGET_MS - (Date.now() - startedAt);
        if (remainingMs < 250) {
          if (page === 0) {
            return { ok: false, reason: 'timeout', authExpired: false, latencyMs: Date.now() - startedAt };
          }
          complete = false;
          partialReason = 'timeout';
          break;
        }
        const res = await invoke(${JSON.stringify(LS_RPC_METHODS.GET_GENERATOR_METADATA)}, {
          cascadeId: ${cidJson},
          includeMessages: false,
          generatorMetadataOffset: curOffset,
        }, remainingMs);
        if (!res.ok) {
          if (page === 0) {
            return { ok: false, reason: res.reason, authExpired: Boolean(res.authExpired), status: res.status, latencyMs: Date.now() - startedAt };
          }
          complete = false;
          partialReason = res.authExpired ? 'auth_expired' : (res.reason || 'rpc_error');
          partialStatus = res.status;
          partialAuthExpired = Boolean(res.authExpired);
          break;
        }
        const d = res.data;
        const isPlainObj = Boolean(d && typeof d === 'object' && !Array.isArray(d));
        const hasGenField = isPlainObj && Object.prototype.hasOwnProperty.call(d, 'generatorMetadata') && d.generatorMetadata !== undefined;
        const validGenField = hasGenField ? Array.isArray(d.generatorMetadata) : false;
        // Proto3 JSON legally omits empty repeated fields as {} (or with known pagination metadata only).
        // Reject non-objects, non-array generatorMetadata, or unknown keys/nested payloads when generatorMetadata is absent.
        const allowedEmptyKeys = new Set(['hasMore', 'nextOffset', 'totalCount', 'totalGeneratorMetadata', 'cascadeId', 'trajectoryId']);
        const hasUnexpectedFieldWhenEmpty = isPlainObj && !hasGenField && Object.keys(d).some((k) => !allowedEmptyKeys.has(k));
        const hasValidSchema = isPlainObj && (hasGenField ? validGenField : !hasUnexpectedFieldWhenEmpty);
        if (!hasValidSchema) {
          if (page === 0) {
            return { ok: false, reason: 'schema_mismatch', status: res.status, latencyMs: Date.now() - startedAt };
          }
          complete = false;
          partialReason = 'schema_mismatch';
          partialStatus = res.status;
          break;
        }
        const list = hasGenField ? d.generatorMetadata : [];
        if (list.length === 0) {
          const emptyTotal = Number(d.totalCount ?? d.totalGeneratorMetadata ?? 0) || 0;
          const emptyNextOffset = typeof d.nextOffset === 'number' && Number.isFinite(d.nextOffset) ? d.nextOffset : 0;
          const emptyClaimsMore = Boolean(d.hasMore === true) || (emptyTotal > 0 && curOffset < emptyTotal) || emptyNextOffset > curOffset;
          if (emptyClaimsMore) {
            if (page === 0) {
              return { ok: false, reason: 'schema_mismatch', status: res.status, latencyMs: Date.now() - startedAt };
            }
            complete = false;
            partialReason = 'schema_mismatch';
            partialStatus = res.status;
          }
          break;
        }
        const hasInvalidItem = list.some((item) => !item || typeof item !== 'object' || Array.isArray(item));
        const allEmptyItems = !hasInvalidItem && list.every((item) => Object.keys(item).length === 0);
        const rawNextOffset = typeof d.nextOffset === 'number' && Number.isFinite(d.nextOffset) ? d.nextOffset : null;
        const hasContradictoryNextOffset = rawNextOffset !== null && rawNextOffset > curOffset && rawNextOffset !== curOffset + list.length;
        if (hasInvalidItem || allEmptyItems || hasContradictoryNextOffset) {
          if (page === 0) {
            return { ok: false, reason: 'schema_mismatch', status: res.status, latencyMs: Date.now() - startedAt };
          }
          complete = false;
          partialReason = 'schema_mismatch';
          partialStatus = res.status;
          break;
        }
        const pageMapped = list.map((item) => {
          const cm = item && item.chatModel && typeof item.chatModel === 'object' ? item.chatModel : {};
          const u = cm.usage && typeof cm.usage === 'object' ? cm.usage : null;
          const csm = cm.chatStartMetadata && typeof cm.chatStartMetadata === 'object' ? cm.chatStartMetadata : null;
          const cwm = csm && csm.contextWindowMetadata && typeof csm.contextWindowMetadata === 'object'
            ? csm.contextWindowMetadata
            : null;
          const rawCreatedAt =
            (csm && (
              csm.createdAt !== undefined ? csm.createdAt :
              csm.created_at !== undefined ? csm.created_at :
              csm.startTime !== undefined ? csm.startTime :
              csm.start_time !== undefined ? csm.start_time :
              csm.startedAt !== undefined ? csm.startedAt :
              csm.started_at !== undefined ? csm.started_at :
              csm.timestamp !== undefined ? csm.timestamp :
              csm.chatStartTimestamp
            )) ??
            (cm.createdAt !== undefined ? cm.createdAt : cm.created_at !== undefined ? cm.created_at : cm.timestamp) ??
            (item && (item.createdAt !== undefined ? item.createdAt : item.created_at));
          const pc = item && item.plannerConfig && typeof item.plannerConfig === 'object' ? item.plannerConfig : null;
          const pec = pc && pc.planExecuteConfig && typeof pc.planExecuteConfig === 'object' ? pc.planExecuteConfig : null;
          return {
            stepIndices: Array.isArray(item && item.stepIndices)
              ? item.stepIndices.map(Number).filter((n) => Number.isSafeInteger(n) && n >= 0)
              : [],
            ...(typeof (item && item.executionId) === 'string' ? { executionId: item.executionId } : {}),
            ...(rawCreatedAt !== undefined && rawCreatedAt !== null ? { createdAt: rawCreatedAt } : {}),
            ...(u ? {
              usage: {
                ...(u.model !== undefined ? { model: u.model } : {}),
                ...(u.inputTokens !== undefined ? { inputTokens: u.inputTokens } : {}),
                ...(u.rawInputTokens !== undefined ? { rawInputTokens: u.rawInputTokens } : {}),
                ...(u.outputTokens !== undefined ? { outputTokens: u.outputTokens } : {}),
                ...(u.cacheReadTokens !== undefined ? { cacheReadTokens: u.cacheReadTokens } : {}),
                ...(u.cachedReadTokens !== undefined ? { cachedReadTokens: u.cachedReadTokens } : {}),
                ...(u.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens: u.cacheCreationInputTokens } : {}),
                ...(u.cacheWriteTokens !== undefined ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
                ...(u.thinkingOutputTokens !== undefined ? { thinkingOutputTokens: u.thinkingOutputTokens } : {}),
                ...(u.reasoningTokens !== undefined ? { reasoningTokens: u.reasoningTokens } : {}),
                ...(u.responseOutputTokens !== undefined ? { responseOutputTokens: u.responseOutputTokens } : {}),
                ...(u.candidateTokens !== undefined ? { candidateTokens: u.candidateTokens } : {}),
              }
            } : {}),
            ...(cm.model !== undefined ? { model: cm.model } : {}),
            ...(typeof cm.responseModel === 'string' ? { responseModel: cm.responseModel } : {}),
            ...(typeof cm.modelDisplayName === 'string' ? { modelDisplayName: cm.modelDisplayName } : {}),
            ...(cm.timeToFirstToken !== undefined ? { timeToFirstToken: cm.timeToFirstToken } : {}),
            ...(cm.streamingDuration !== undefined ? { streamingDuration: cm.streamingDuration } : {}),
            ...(cwm ? {
              contextWindowMetadata: {
                ...(cwm.estimatedTokensUsed !== undefined ? { estimatedTokensUsed: cwm.estimatedTokensUsed } : {}),
                ...(cwm.maxContextTokens !== undefined ? { maxContextTokens: cwm.maxContextTokens } : {}),
              }
            } : {}),
            ...(pc ? {
              plannerModel: {
                ...(typeof (pc.modelName || (pc.customModelInfoOverride && pc.customModelInfoOverride.modelName)) === 'string'
                  ? { modelName: pc.modelName || pc.customModelInfoOverride.modelName }
                  : {}),
                ...((pc.customModelInfoOverride && pc.customModelInfoOverride.maxTokens) || pc.truncationThresholdTokens
                  ? { maxTokens: (pc.customModelInfoOverride && pc.customModelInfoOverride.maxTokens) || pc.truncationThresholdTokens }
                  : {}),
                ...(pc.planModel !== undefined ? { planModel: pc.planModel } : {}),
                ...(pec && pec.executionModel !== undefined ? { executionModel: pec.executionModel } : {}),
              }
            } : {}),
          };
        });
        const first = pageMapped[0];
        const last = pageMapped[pageMapped.length - 1];
        const pageSig = JSON.stringify([pageMapped.length, first && first.executionId, first && first.stepIndices, last && last.executionId, last && last.stepIndices]);
        if (page > 0 && pageSig === prevPageSig) {
          complete = false;
          partialReason = 'duplicate_page';
          break;
        }
        prevPageSig = pageSig;
        for (const row of pageMapped) allOut.push(row);
        const nextOffset = typeof (res.data && res.data.nextOffset) === 'number' && res.data.nextOffset > curOffset
          ? res.data.nextOffset
          : curOffset + list.length;
        const totalCount = Number(res.data && (res.data.totalCount ?? res.data.totalGeneratorMetadata ?? 0)) || 0;
        const hasMore = Boolean(res.data && res.data.hasMore === true) || (totalCount > 0 && nextOffset < totalCount) || list.length >= PAGE_THRESHOLD;
        if (nextOffset <= curOffset) {
          complete = false;
          partialReason = 'duplicate_page';
          break;
        }
        curOffset = nextOffset;
        if (!hasMore) break;
        if (page + 1 >= MAX_PAGES) {
          complete = false;
          partialReason = 'page_limit';
          break;
        }
      }
      return {
        ok: true,
        data: allOut,
        complete,
        nextOffset: curOffset,
        ...(partialReason ? { partialReason } : {}),
        ...(partialStatus !== undefined ? { status: partialStatus } : {}),
        ...(partialAuthExpired ? { authExpired: true } : {}),
        latencyMs: Date.now() - startedAt,
      };
    `;
    return this.evaluateInWorld<RemoteGenMetadataRecord[]>(
      this.buildInPageFetchExpression(script, effectiveEvalBudgetMs),
      effectiveEvalBudgetMs,
    );
  }

  async getExecutorMetadata(cascadeId: string): Promise<RemoteRpcCallResult<ParsedExecutorMetadata | null>> {
    const reqJson = JSON.stringify({ cascadeId });
    const script = `
      const res = await invoke('GetCascadeTrajectoryExecutorMetadatas', ${reqJson});
      if (!res.ok) {
        if (res.authExpired) {
          return { ok: false, reason: res.reason, authExpired: true, status: res.status, latencyMs: Date.now() - startedAt };
        }
        // Gracefully degrade when older remote language_server does not support this RPC
        return { ok: true, data: null, latencyMs: Date.now() - startedAt };
      }
      const list = Array.isArray(res.data && res.data.executorMetadatas)
        ? res.data.executorMetadatas
        : Array.isArray(res.data && res.data.metadatas)
        ? res.data.metadatas
        : Array.isArray(res.data && res.data.items)
        ? res.data.items
        : [];
      const tail = list.length > 0 ? list[list.length - 1] : (res.data && res.data.executorMetadata ? res.data.executorMetadata : null);
      if (!tail || typeof tail !== 'object') {
        return { ok: true, data: null, latencyMs: Date.now() - startedAt };
      }
      const cc = tail.cascadeConfig && typeof tail.cascadeConfig === 'object' ? tail.cascadeConfig : {};
      const pc = cc.plannerConfig && typeof cc.plannerConfig === 'object' ? cc.plannerConfig : {};
      const pec = pc.planExecuteConfig && typeof pc.planExecuteConfig === 'object' ? pc.planExecuteConfig : {};
      const cpc = cc.checkpointConfig && typeof cc.checkpointConfig === 'object' ? cc.checkpointConfig : {};
      const rawName = typeof (pc.modelName || (pc.customModelInfoOverride && pc.customModelInfoOverride.modelName)) === 'string'
        ? (pc.modelName || pc.customModelInfoOverride.modelName)
        : undefined;
      const rawMax = (pc.customModelInfoOverride && pc.customModelInfoOverride.maxTokens) || pc.truncationThresholdTokens;
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        data: {
          ...(pc.planModel !== undefined ? { planModel: pc.planModel } : {}),
          ...(pec.executionModel !== undefined ? { executionModel: pec.executionModel } : {}),
          ...(rawName ? { plannerModelName: rawName } : {}),
          ...(rawMax !== undefined ? { maxContextTokens: rawMax } : {}),
          ...(cpc.maxTokenLimit !== undefined ? { checkpointMaxTokenLimit: cpc.maxTokenLimit } : {}),
        },
      };
    `;
    const res = await this.evaluateInWorld<RawExecutorMetadataPayload | null>(this.buildInPageFetchExpression(script));
    if (!res.ok) return res;
    return {
      ok: true,
      latencyMs: res.latencyMs,
      data: normalizeExecutorMetadataPayload(res.data),
    };
  }

  async getTrajectorySteps(
    cascadeId: string,
    stepOffset = 0,
    expectedTotal = 0,
    options?: { budgetMs?: number },
  ): Promise<RemoteRpcCallResult<RemoteStepRecord[]>> {
    const safeOffset = Math.max(0, Math.floor(stepOffset));
    const safeExpectedTotal = Math.max(0, Math.floor(expectedTotal));
    const effectiveEvalBudgetMs = this.clampBudgetMs(options?.budgetMs, this.evalBudgetMs);
    const script = buildTrajectoryStepsScript(cascadeId, safeOffset, safeExpectedTotal, effectiveEvalBudgetMs);
    return this.evaluateInWorld<RemoteStepRecord[]>(
      this.buildInPageFetchExpression(script, effectiveEvalBudgetMs),
      effectiveEvalBudgetMs,
    );
  }
}
