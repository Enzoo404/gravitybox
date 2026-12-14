import { LS_RPC_METHODS } from './upstream/ls-protocol.js';
import { normalizeModelEnum, normalizePositiveInt } from './upstream/connect-codec.js';
import type { ParsedExecutorMetadata } from './hud/types.js';

export interface RawExecutorMetadataPayload {
  planModel?: string | number;
  executionModel?: string | number;
  plannerModelName?: string;
  maxContextTokens?: number | string;
  checkpointMaxTokenLimit?: number | string;
}

export function extractRemoteProjectId(rawUserStatus: Record<string, unknown> | undefined): string | null {
  if (!rawUserStatus) return null;
  const projectObj = rawUserStatus.cloudaicompanionProject as { id?: unknown } | string | undefined;
  if (typeof rawUserStatus.projectId === 'string' && rawUserStatus.projectId.trim()) {
    return rawUserStatus.projectId.trim();
  }
  if (typeof projectObj === 'string' && projectObj.trim()) {
    return projectObj.trim();
  }
  if (projectObj && typeof projectObj === 'object' && typeof projectObj.id === 'string' && projectObj.id.trim()) {
    return projectObj.id.trim();
  }
  return null;
}

export function normalizeExecutorMetadataPayload(
  raw: RawExecutorMetadataPayload | null
): ParsedExecutorMetadata | null {
  if (!raw) return null;
  const planModelEnum = normalizeModelEnum(raw.planModel);
  const executionModelEnum = normalizeModelEnum(raw.executionModel);
  const maxContextTokens = normalizePositiveInt(raw.maxContextTokens);
  const checkpointMaxTokenLimit = normalizePositiveInt(raw.checkpointMaxTokenLimit);
  const plannerModelName =
    typeof raw.plannerModelName === 'string' && raw.plannerModelName.trim()
      ? raw.plannerModelName.trim()
      : undefined;
  if (!planModelEnum && !executionModelEnum && !maxContextTokens && !checkpointMaxTokenLimit && !plannerModelName) {
    return null;
  }
  return {
    ...(planModelEnum ? { planModelEnum } : {}),
    ...(executionModelEnum ? { executionModelEnum } : {}),
    ...(plannerModelName ? { plannerModelName } : {}),
    ...(maxContextTokens ? { maxContextTokens } : {}),
    ...(checkpointMaxTokenLimit ? { checkpointMaxTokenLimit } : {}),
  };
}

export function buildAllCascadeTrajectoriesScript(): string {
  return `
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
}

export function buildTrajectoryStepsScript(
  cascadeId: string,
  safeOffset: number,
  safeExpectedTotal: number,
  effectiveEvalBudgetMs: number
): string {
  const cidJson = JSON.stringify(cascadeId);
  return `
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
}
