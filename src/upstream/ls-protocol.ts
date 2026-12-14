import type { LiveLanguageServerStatus } from '../account-quota.js';
import type { ParsedExecutorMetadata } from '../hud/types.js';

/**
 * Antigravity 官方 Language Server Connect-RPC 协议契约层。
 * 统一本机回环探测 (src/account-probe.ts) 与 SSH 远端页内传输 (src/ssh-remote-rpc.ts)
 * 消费的官方服务路径、请求头与响应数据结构。
 */

export const LANGUAGE_SERVER_SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService';
export const LS_CSRF_HEADER = 'x-codeium-csrf-token';
export const LS_SESSION_CSRF_STORAGE_KEY = 'agy_session_csrf_token';

export const LS_RPC_METHODS = {
  GET_USER_STATUS: 'GetUserStatus',
  RETRIEVE_USER_QUOTA_SUMMARY: 'RetrieveUserQuotaSummary',
  GET_ALL_CASCADE_TRAJECTORIES: 'GetAllCascadeTrajectories',
  GET_GENERATOR_METADATA: 'GetCascadeTrajectoryGeneratorMetadata',
  GET_EXECUTOR_METADATAS: 'GetCascadeTrajectoryExecutorMetadatas',
  GET_TRAJECTORY_STEPS: 'GetCascadeTrajectorySteps',
} as const;

export type LsRpcMethod = (typeof LS_RPC_METHODS)[keyof typeof LS_RPC_METHODS];

export function lsRpcPath(method: LsRpcMethod): string {
  return `${LANGUAGE_SERVER_SERVICE_PREFIX}/${method}`;
}

export type RemoteRpcFailureReason =
  | 'auth_expired'
  | 'context_unavailable'
  | 'timeout'
  | 'http_error'
  | 'rpc_error'
  | 'schema_mismatch';

export type RemoteRpcPartialReason =
  | 'http_error'
  | 'timeout'
  | 'rpc_error'
  | 'auth_expired'
  | 'page_limit'
  | 'duplicate_page'
  | 'schema_mismatch';

export type RemoteRpcCallResult<T> =
  | {
      ok: true;
      data: T;
      latencyMs: number;
      complete?: boolean;
      nextOffset?: number;
      partialReason?: RemoteRpcPartialReason;
      status?: number;
      authExpired?: boolean;
    }
  | {
      ok: false;
      reason: RemoteRpcFailureReason;
      authExpired: boolean;
      status?: number;
      error?: string;
      latencyMs?: number;
    };

export interface RemoteParentReference {
  parentTrajectoryId?: string;
  parentCascadeId?: string;
  forkStepIndex?: number;
  referenceType?: number | string;
}

export interface RemoteTrajectorySummary {
  cascadeId: string;
  trajectoryId?: string;
  trajectoryType?: number | string;
  status?: string | number;
  stepCount: number;
  parentConversationId?: string;
  rootConversationId?: string;
  parentReferences?: RemoteParentReference[];
  forkStepIndex?: number;
  forkParentCascadeId?: string;
  lastModifiedTime?: unknown;
  requestedModel?: string;
}

export interface RemoteGenMetadataUsage {
  model?: string | number;
  inputTokens?: number | string;
  rawInputTokens?: number | string;
  outputTokens?: number | string;
  cacheReadTokens?: number | string;
  cachedReadTokens?: number | string;
  cacheCreationInputTokens?: number | string;
  cacheWriteTokens?: number | string;
  thinkingOutputTokens?: number | string;
  reasoningTokens?: number | string;
  responseOutputTokens?: number | string;
  candidateTokens?: number | string;
}

export interface RemoteGenMetadataRecord {
  stepIndices: number[];
  executionId?: string;
  usage?: RemoteGenMetadataUsage;
  model?: string | number;
  responseModel?: string;
  modelDisplayName?: string;
  timeToFirstToken?: unknown;
  streamingDuration?: unknown;
  createdAt?: unknown;
  chatStartMetadata?: {
    createdAt?: unknown;
    startTime?: unknown;
    startedAt?: unknown;
    timestamp?: unknown;
  };
  contextWindowMetadata?: {
    estimatedTokensUsed?: number | string;
    maxContextTokens?: number | string;
  };
  plannerModel?: {
    modelName?: string;
    maxTokens?: number | string;
    planModel?: string | number;
    executionModel?: string | number;
  };
}

export interface RemoteStepRecord {
  idx: number;
  type?: string | number;
  status?: string | number;
  metadata?: {
    createdAt?: unknown;
    startedAt?: unknown;
    viewableAt?: unknown;
    completedAt?: unknown;
    finishedGeneratingAt?: unknown;
    generatorModel?: string;
    requestedModel?: string;
    toolCallName?: string;
    executionId?: string;
    modelUsage?: RemoteGenMetadataUsage;
  };
  childConversationIds?: string[];
}

export interface RemoteRpcCallOptions {
  budgetMs?: number;
}

export interface RemoteRpcClientLike {
  probeUserAndQuota(options?: { includeQuota?: boolean; budgetMs?: number }): Promise<RemoteRpcCallResult<LiveLanguageServerStatus>>;
  getAllCascadeTrajectories(options?: RemoteRpcCallOptions): Promise<RemoteRpcCallResult<RemoteTrajectorySummary[]>>;
  getGeneratorMetadata(cascadeId: string, offset?: number, options?: RemoteRpcCallOptions): Promise<RemoteRpcCallResult<RemoteGenMetadataRecord[]>>;
  getTrajectorySteps(cascadeId: string, stepOffset?: number, expectedTotal?: number, options?: RemoteRpcCallOptions): Promise<RemoteRpcCallResult<RemoteStepRecord[]>>;
  getExecutorMetadata?(cascadeId: string, options?: RemoteRpcCallOptions): Promise<RemoteRpcCallResult<ParsedExecutorMetadata | null>>;
}
