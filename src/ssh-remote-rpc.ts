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
  normalizeModelEnum,
  normalizePositiveInt,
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
    const res = await this.evaluateInWorld<{ userStatusData: any; quotaSummaryData: any; quotaSummaryError?: string }>(
      this.buildInPageFetchExpression(script, options?.budgetMs),
      options?.budgetMs,
    );
    if (!res.ok) return res;
    const rawUserStatus = res.data.userStatusData?.userStatus ?? {};
    const projectObj = rawUserStatus.cloudaicompanionProject;
    const remoteProjectId =
      typeof rawUserStatus.projectId === 'string' && rawUserStatus.projectId.trim()
        ? rawUserStatus.projectId.trim()
        : typeof projectObj === 'string' && projectObj.trim()
        ? projectObj.trim()
        : typeof projectObj?.id === 'string' && projectObj.id.trim()
        ? projectObj.id.trim()
        : null;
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
    const script = `
      const res = await invoke('GetAllCascadeTrajectories', {});
      if (!res.ok) {
        return { ok: false, reason: res.reason, authExpired: Boolean(res.authExpired), status: res.status, latencyMs: Date.now() - startedAt };
      }
      const raw = res.data && res.data.trajectorySummaries;
      const out = [];
      const MAX_VALID_FORK_STEP_INDEX = 10000000;
      const pickId = (...vals) => {
        for (const v of vals) {
          if (typeof v === 'string') {
            const t = v.trim();
            if (t) return t;
          }
        }
        return undefined;
      };
      const parseValidForkStepIndex = (val) => {
        if (val === undefined || val === null || val === '') return undefined;
        if (typeof val === 'number') {
          return Number.isSafeInteger(val) && val >= 0 && val < MAX_VALID_FORK_STEP_INDEX ? val : undefined;
        }
        if (typeof val === 'string') {
          const t = val.trim();
          if (!/^[0-9]+$/.test(t)) return undefined;
          const n = Number(t);
          return Number.isSafeInteger(n) && n >= 0 && n < MAX_VALID_FORK_STEP_INDEX ? n : undefined;
        }
        return undefined;
      };
      const pushEntry = (cid, s) => {
        if (!cid || !s || typeof s !== 'object') return;
        const tm = s.trajectoryMetadata && typeof s.trajectoryMetadata === 'object' ? s.trajectoryMetadata : {};
        const rawTrajectoryType =
          s.trajectoryType !== undefined
            ? s.trajectoryType
            : tm.trajectoryType !== undefined
            ? tm.trajectoryType
            : s.trajectory_type !== undefined
            ? s.trajectory_type
            : tm.trajectory_type;
        const trajectoryId = pickId(s.trajectoryId, s.trajectory_id, tm.trajectoryId, tm.trajectory_id);
        const parentConversationId = pickId(
          tm.parentConversationId,
          s.parentConversationId,
          tm.parent_conversation_id,
          s.parent_conversation_id
        );
        const rootConversationId = pickId(
          tm.rootConversationId,
          s.rootConversationId,
          tm.root_conversation_id,
          s.root_conversation_id
        );
        const selfIds = new Set();
        const cidNorm = String(cid).trim().toLowerCase();
        if (cidNorm) selfIds.add(cidNorm);
        if (trajectoryId) selfIds.add(trajectoryId.toLowerCase());

        const rawRefsCandidate =
          s.parentReferences !== undefined
            ? s.parentReferences
            : s.parent_references !== undefined
            ? s.parent_references
            : tm.parentReferences !== undefined
            ? tm.parentReferences
            : tm.parent_references !== undefined
            ? tm.parent_references
            : s.parentReference !== undefined
            ? s.parentReference
            : s.parent_reference !== undefined
            ? s.parent_reference
            : tm.parentReference !== undefined
            ? tm.parentReference
            : tm.parent_reference;
        const rawRefsList = Array.isArray(rawRefsCandidate)
          ? rawRefsCandidate
          : rawRefsCandidate && typeof rawRefsCandidate === 'object'
          ? [rawRefsCandidate]
          : [];
        const parentReferences = [];
        let bestForkStepIndex;
        let bestForkParentCascadeId;
        for (const ref of rawRefsList) {
          if (!ref || typeof ref !== 'object') continue;
          const parentCascadeId = pickId(
            ref.parentCascadeId,
            ref.parent_cascade_id,
            ref.parentConversationId,
            ref.parent_conversation_id,
            ref.cascadeId,
            ref.cascade_id,
            ref.parentId,
            ref.parent_id
          );
          const parentTrajectoryId = pickId(
            ref.parentTrajectoryId,
            ref.parent_trajectory_id,
            ref.trajectoryId,
            ref.trajectory_id
          );
          const refForkStepIndex = parseValidForkStepIndex(
            ref.forkStepIndex !== undefined
              ? ref.forkStepIndex
              : ref.fork_step_index !== undefined
              ? ref.fork_step_index
              : ref.stepIndex !== undefined
              ? ref.stepIndex
              : ref.step_index !== undefined
              ? ref.step_index
              : ref.parentStepIndex !== undefined
              ? ref.parentStepIndex
              : ref.parent_step_index !== undefined
              ? ref.parent_step_index
              : ref.forkedAtStepIndex !== undefined
              ? ref.forkedAtStepIndex
              : ref.forked_at_step_index
          );
          const rawRefType = ref.referenceType !== undefined ? ref.referenceType : ref.reference_type;
          const referenceType =
            typeof rawRefType === 'number' || typeof rawRefType === 'string' ? rawRefType : undefined;
          if (!parentCascadeId && !parentTrajectoryId && refForkStepIndex === undefined) continue;
          parentReferences.push({
            ...(parentTrajectoryId ? { parentTrajectoryId } : {}),
            ...(parentCascadeId ? { parentCascadeId } : {}),
            ...(refForkStepIndex !== undefined ? { forkStepIndex: refForkStepIndex } : {}),
            ...(referenceType !== undefined ? { referenceType } : {}),
          });
          const effectiveParentId = parentCascadeId || parentTrajectoryId;
          if (
            effectiveParentId &&
            !selfIds.has(effectiveParentId.toLowerCase()) &&
            refForkStepIndex !== undefined
          ) {
            if (bestForkStepIndex === undefined || refForkStepIndex > bestForkStepIndex) {
              bestForkStepIndex = refForkStepIndex;
              bestForkParentCascadeId = effectiveParentId;
            }
          }
        }
        if (bestForkStepIndex === undefined) {
          const directForkStepIndex = parseValidForkStepIndex(
            s.forkStepIndex !== undefined
              ? s.forkStepIndex
              : s.fork_step_index !== undefined
              ? s.fork_step_index
              : tm.forkStepIndex !== undefined
              ? tm.forkStepIndex
              : tm.fork_step_index !== undefined
              ? tm.fork_step_index
              : s.parentStepIndex !== undefined
              ? s.parentStepIndex
              : s.parent_step_index !== undefined
              ? s.parent_step_index
              : tm.parentStepIndex !== undefined
              ? tm.parentStepIndex
              : tm.parent_step_index !== undefined
              ? tm.parent_step_index
              : s.forkedAtStepIndex !== undefined
              ? s.forkedAtStepIndex
              : s.forked_at_step_index !== undefined
              ? s.forked_at_step_index
              : tm.forkedAtStepIndex !== undefined
              ? tm.forkedAtStepIndex
              : tm.forked_at_step_index
          );
          const directParentId = pickId(
            s.forkParentCascadeId,
            s.fork_parent_cascade_id,
            tm.forkParentCascadeId,
            tm.fork_parent_cascade_id,
            parentConversationId,
            rootConversationId
          );
          if (
            directForkStepIndex !== undefined &&
            directParentId &&
            !selfIds.has(directParentId.toLowerCase())
          ) {
            bestForkStepIndex = directForkStepIndex;
            bestForkParentCascadeId = directParentId;
          }
        }
        out.push({
          cascadeId: String(cid),
          ...(trajectoryId ? { trajectoryId } : {}),
          ...(rawTrajectoryType !== undefined && rawTrajectoryType !== null ? { trajectoryType: rawTrajectoryType } : {}),
          ...(s.status !== undefined ? { status: s.status } : {}),
          stepCount: typeof s.stepCount === 'number' ? s.stepCount : (Number(s.stepCount) || 0),
          ...(parentConversationId ? { parentConversationId } : {}),
          ...(rootConversationId ? { rootConversationId } : {}),
          ...(parentReferences.length > 0 ? { parentReferences } : {}),
          ...(bestForkStepIndex !== undefined ? { forkStepIndex: bestForkStepIndex } : {}),
          ...(bestForkParentCascadeId ? { forkParentCascadeId: bestForkParentCascadeId } : {}),
          ...(s.lastModifiedTime !== undefined ? { lastModifiedTime: s.lastModifiedTime } : {}),
          ...(typeof (s.requestedModel || tm.model) === 'string' ? { requestedModel: s.requestedModel || tm.model } : {}),
        });
      };
      if (Array.isArray(raw)) {
        for (const item of raw) pushEntry(item && (item.cascadeId || item.id), item);
      } else if (raw && typeof raw === 'object') {
        for (const [cid, s] of Object.entries(raw)) pushEntry(cid, s);
      }
      return { ok: true, data: out, latencyMs: Date.now() - startedAt };
    `;
    return this.evaluateInWorld<RemoteTrajectorySummary[]>(
      this.buildInPageFetchExpression(script, options?.budgetMs),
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
    const res = await this.evaluateInWorld<{
      planModel?: string | number;
      executionModel?: string | number;
      plannerModelName?: string;
      maxContextTokens?: number | string;
      checkpointMaxTokenLimit?: number | string;
    } | null>(this.buildInPageFetchExpression(script));
    if (!res.ok) return res;
    if (!res.data) return { ok: true, data: null, latencyMs: res.latencyMs };
    const planModelEnum = normalizeModelEnum(res.data.planModel);
    const executionModelEnum = normalizeModelEnum(res.data.executionModel);
    const maxContextTokens = normalizePositiveInt(res.data.maxContextTokens);
    const checkpointMaxTokenLimit = normalizePositiveInt(res.data.checkpointMaxTokenLimit);
    const plannerModelName =
      typeof res.data.plannerModelName === 'string' && res.data.plannerModelName.trim()
        ? res.data.plannerModelName.trim()
        : undefined;
    if (!planModelEnum && !executionModelEnum && !maxContextTokens && !checkpointMaxTokenLimit && !plannerModelName) {
      return { ok: true, data: null, latencyMs: res.latencyMs };
    }
    return {
      ok: true,
      latencyMs: res.latencyMs,
      data: {
        ...(planModelEnum ? { planModelEnum } : {}),
        ...(executionModelEnum ? { executionModelEnum } : {}),
        ...(plannerModelName ? { plannerModelName } : {}),
        ...(maxContextTokens ? { maxContextTokens } : {}),
        ...(checkpointMaxTokenLimit ? { checkpointMaxTokenLimit } : {}),
      },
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
    const cidJson = JSON.stringify(cascadeId);
    const effectiveEvalBudgetMs = this.clampBudgetMs(options?.budgetMs, this.evalBudgetMs);
    const script = `
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const collectIds = (step) => {
        const ids = [];
        const add = (val) => {
          if (typeof val === 'string' && uuidRe.test(val.trim())) ids.push(val.trim().toLowerCase());
        };
        if (Array.isArray(step && step.childConversationIds)) step.childConversationIds.forEach(add);
        if (step && step.subagent) add(step.subagent.conversationId || step.subagent.cascadeId);
        if (step && step.invokeSubagent) add(step.invokeSubagent.conversationId || step.invokeSubagent.cascadeId);
        return ids;
      };
      const allOut = [];
      const seenIdx = new Set();
      let curOffset = ${safeOffset};
      const expectedTotal = ${safeExpectedTotal};
      const MAX_PAGES = 40;
      const PAGE_THRESHOLD = 100;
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
        const res = await invoke(${JSON.stringify(LS_RPC_METHODS.GET_TRAJECTORY_STEPS)}, {
          cascadeId: ${cidJson},
          stepOffset: curOffset,
          disableRehydration: true,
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
        const sd = res.data;
        const isPlainObj = Boolean(sd && typeof sd === 'object' && !Array.isArray(sd));
        const hasStepsField = isPlainObj && Object.prototype.hasOwnProperty.call(sd, 'steps') && sd.steps !== undefined;
        const validStepsField = hasStepsField ? Array.isArray(sd.steps) : false;
        const allowedEmptyStepKeys = new Set(['hasMore', 'nextStepOffset', 'nextOffset', 'totalSteps', 'stepCount', 'totalCount', 'cascadeId', 'trajectoryId']);
        const hasUnexpectedStepFieldWhenEmpty = isPlainObj && !hasStepsField && Object.keys(sd).some((k) => !allowedEmptyStepKeys.has(k));
        const hasValidSchema = isPlainObj && (hasStepsField ? validStepsField : !hasUnexpectedStepFieldWhenEmpty);
        if (!hasValidSchema) {
          if (page === 0) {
            return { ok: false, reason: 'schema_mismatch', status: res.status, latencyMs: Date.now() - startedAt };
          }
          complete = false;
          partialReason = 'schema_mismatch';
          partialStatus = res.status;
          break;
        }
        const list = hasStepsField ? sd.steps : [];
        if (list.length === 0) {
          const emptyTotal = Number(sd.totalCount ?? sd.totalSteps ?? 0) || 0;
          const emptyNextStepOffset = typeof sd.nextStepOffset === 'number' && Number.isFinite(sd.nextStepOffset)
            ? sd.nextStepOffset
            : (typeof sd.nextOffset === 'number' && Number.isFinite(sd.nextOffset) ? sd.nextOffset : 0);
          const emptyClaimsMore = Boolean(sd.hasMore === true) || (emptyTotal > 0 && curOffset < emptyTotal) || emptyNextStepOffset > curOffset;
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
        const hasInvalidStepItem = list.some((item) => !item || typeof item !== 'object' || Array.isArray(item));
        const allEmptyStepItems = !hasInvalidStepItem && list.every((item) => Object.keys(item).length === 0);
        const rawNextStepOffset = typeof sd.nextStepOffset === 'number' && Number.isFinite(sd.nextStepOffset)
          ? sd.nextStepOffset
          : (typeof sd.nextOffset === 'number' && Number.isFinite(sd.nextOffset) ? sd.nextOffset : null);
        const hasContradictoryNextStepOffset = rawNextStepOffset !== null && rawNextStepOffset > curOffset && rawNextStepOffset !== curOffset + list.length;
        if (hasInvalidStepItem || allEmptyStepItems || hasContradictoryNextStepOffset) {
          if (page === 0) {
            return { ok: false, reason: 'schema_mismatch', status: res.status, latencyMs: Date.now() - startedAt };
          }
          complete = false;
          partialReason = 'schema_mismatch';
          partialStatus = res.status;
          break;
        }
        let added = 0;
        for (let i = 0; i < list.length; i++) {
          const s = list[i];
          const meta = s && s.metadata && typeof s.metadata === 'object' ? s.metadata : null;
          const toolCallName = meta && meta.toolCall && typeof meta.toolCall.name === 'string'
            ? meta.toolCall.name
            : (meta && typeof meta.toolCallName === 'string' ? meta.toolCallName : undefined);
          const childConversationIds = collectIds(s);
          const idx = typeof (s && s.idx) === 'number' && Number.isSafeInteger(s.idx) ? s.idx : (curOffset + i);
          if (seenIdx.has(idx)) continue;
          seenIdx.add(idx);
          added++;
          const u = meta && meta.modelUsage && typeof meta.modelUsage === 'object' ? meta.modelUsage : null;
          allOut.push({
            idx,
            ...(s && s.type !== undefined ? { type: s.type } : {}),
            ...(s && s.status !== undefined ? { status: s.status } : {}),
            ...(meta ? {
              metadata: {
                ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
                ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
                ...(meta.viewableAt !== undefined ? { viewableAt: meta.viewableAt } : {}),
                ...(meta.completedAt !== undefined ? { completedAt: meta.completedAt } : {}),
                ...(meta.finishedGeneratingAt !== undefined ? { finishedGeneratingAt: meta.finishedGeneratingAt } : {}),
                ...(typeof meta.generatorModel === 'string' ? { generatorModel: meta.generatorModel } : {}),
                ...(typeof meta.requestedModel === 'string' ? { requestedModel: meta.requestedModel } : {}),
                ...(toolCallName ? { toolCallName } : {}),
                ...(typeof meta.executionId === 'string' ? { executionId: meta.executionId } : {}),
                ...(u ? {
                  modelUsage: {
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
              }
            } : {}),
            ...(childConversationIds.length > 0 ? { childConversationIds } : {}),
          });
        }
        if (added === 0) {
          complete = false;
          partialReason = 'duplicate_page';
          break;
        }
        const nextOffset = typeof (res.data && res.data.nextStepOffset) === 'number' && res.data.nextStepOffset > curOffset
          ? res.data.nextStepOffset
          : curOffset + list.length;
        const totalSteps = Number(res.data && (res.data.totalSteps ?? res.data.stepCount ?? 0)) || expectedTotal;
        const hasMore = Boolean(res.data && res.data.hasMore === true) || (totalSteps > 0 && nextOffset < totalSteps) || list.length >= PAGE_THRESHOLD;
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
    return this.evaluateInWorld<RemoteStepRecord[]>(
      this.buildInPageFetchExpression(script, effectiveEvalBudgetMs),
      effectiveEvalBudgetMs,
    );
  }
}
