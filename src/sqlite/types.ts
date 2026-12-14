import type { SQLInputValue as NodeSqlInputValue } from 'node:sqlite';
import type { NormalizedTurnStep } from '../turn-task.js';

export type SQLInputValue = NodeSqlInputValue;

export const EXACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SqliteQueryRow = Record<string, unknown>;

export interface SqliteQueryResult {
  ok: boolean;
  rows: SqliteQueryRow[];
  error?: string;
}

export interface HudWorkerScanRequest {
  dbPath: string;
  inlineBlobLimitBytes: number;
  selfCascadeIdHint?: string;
  knownColumns?: {
    hasDataColumn: boolean;
    hasRenderInfoColumn: boolean;
    hasStepPayloadColumn: boolean;
  };
  cachedTrajectoryId?: string;
  prevParentMetaDigest?: string;
  prevExecutorMetaDigest?: string;
  prevExecutorHistoryMaxIdx?: number;
  prevStepPrefixCutoffIdx?: number;
  prevStepPrefixDigest?: string;
  prevGenDigest?: string;
  prevGenPrefixCutoffIdx?: number;
  prevGenPrefixDigest?: string;
}

export interface HudWorkerRawStepRow {
  idx: number;
  step_type: number;
  status: number;
  metadata: Uint8Array | null;
  metadata_len: number;
  data?: Uint8Array | null;
  render_info?: Uint8Array | null;
  render_info_len?: number;
  step_payload?: Uint8Array | null;
}

export interface HudWorkerScanResult {
  hasDataColumn: boolean;
  hasRenderInfoColumn: boolean;
  hasStepPayloadColumn: boolean;
  hasTrajectoryMeta: boolean;
  hasParentMetadataBlob: boolean;
  parentMetaReadError: boolean;
  parentMetaUnchanged: boolean;
  parentMetaDigest: string;
  executorMetaUnchanged?: boolean;
  executorMetaDigest?: string;
  executorMetaBlob?: Uint8Array | null;
  executorMetaHistoryBlobs?: Uint8Array[];
  executorMetaHistoryMaxIdx?: number;
  executorMetaHistoryMode?: 'full' | 'append';
  trajectoryId?: string;
  cascadeId?: string;
  trajectoryType?: number;
  forkStepIndex?: number;
  forkParentCascadeId?: string;
  metaBlobProjectedSlices: Uint8Array[];
  maxIdx: number;
  stepsMode: 'full' | 'append';
  stepPrefixCutoffIdx: number;
  stepPrefixDigest: string;
  appendedSteps: HudWorkerRawStepRow[];
  genMode: 'full' | 'append' | 'unchanged';
  lastGenIdx: number;
  genDigest: string;
  genPrefixCutoffIdx: number;
  genPrefixDigest: string;
  genBlobs: Array<{ idx: number; data: Uint8Array }>;
}

export interface RawHudStepSqlRow {
  idx: number | bigint;
  step_type: number | bigint;
  status: number | bigint;
  metadata?: Uint8Array | null;
  metadata_len?: number | bigint | null;
  metadata_head?: Uint8Array | null;
  metadata_tail?: Uint8Array | null;
  data?: Uint8Array | null;
  render_info?: Uint8Array | null;
  render_info_len?: number | bigint | null;
  render_info_head?: Uint8Array | null;
  render_info_tail?: Uint8Array | null;
  step_payload?: Uint8Array | null;
}

export interface RawGenMetaSqlRow {
  idx: number | bigint;
  dataLen?: number | bigint | null;
  inlineData?: Uint8Array | null;
  dataHead?: Uint8Array | null;
  dataTail?: Uint8Array | null;
}

export interface ForkParentMetadata {
  trajectoryId?: string;
  cascadeId?: string;
  trajectoryType?: number;
  forkStepIndex?: number;
  forkParentCascadeId?: string;
}

export interface UsageWorkerScanRequest {
  dbPath: string;
  inlineBlobLimitBytes?: number;
}

export interface UsageWorkerScanRow {
  idx: number;
  size: number;
  data_blob?: Uint8Array | null;
  projected?: boolean;
}

export interface UsageWorkerScanResult {
  ok: boolean;
  error?: string;
  changedDuringRead?: boolean;
  countExceeded?: number;
  trajectoryId?: string;
  cascadeId?: string;
  trajectoryType?: number;
  forkStepIndex?: number;
  forkParentCascadeId?: string;
  genRows: UsageWorkerScanRow[];
  stepSchemaOk: boolean;
  stepError?: string;
  stepRows: UsageWorkerScanRow[];
  turnSteps?: NormalizedTurnStep[];
}

export interface UsageGenSqlRow {
  idx: number | bigint;
  size?: number | bigint | null;
  data_blob?: Uint8Array | null;
}

export interface UsageStepSqlRow {
  idx: number | bigint;
  step_type?: number | bigint | null;
  status?: number | bigint | null;
  size?: number | bigint | null;
  data_blob?: Uint8Array | null;
}

export interface SummariesLookupRequest {
  dbPath: string;
  parentIds: string[];
  selfIds?: string[];
}

export interface SummariesLookupResult {
  foundTable: boolean;
  childIds: string[];
  terminalChildIds: string[];
  runningChildIds: string[];
  selfRunning: boolean;
}
