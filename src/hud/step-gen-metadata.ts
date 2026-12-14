import type { ParsedExecutorMetadata, ParsedGenMetadata } from './types.js';
import { decodeVarint64, skipProtobufField } from '../protobuf.js';

const UTF8_DECODER = new TextDecoder('utf-8');

export function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * 解析 Protobuf Timestamp / Duration (field 1: 秒数 int64/uint64, field 2: 纳秒数 int32)
 * 完整支持 wireType 0 / 1 / 2 / 5 安全跳过
 */
export function parseProtobufTimestamp(fieldBuf: Uint8Array): number {
  const cursor = { pos: 0 };
  let seconds = 0n;
  let nanos = 0n;
  while (cursor.pos < fieldBuf.length) {
    const tag = Number(decodeVarint64(fieldBuf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      const val = decodeVarint64(fieldBuf, cursor);
      if (fieldNum === 1) seconds = val;
      else if (fieldNum === 2) nanos = val;
    } else {
      if (!skipProtobufField(fieldBuf, cursor, wireType)) break;
    }
  }
  return Number(seconds) + Number(nanos) / 1e9;
}

/**
 * 解析 steps.metadata 中的 ModelUsageStats (field 9)
 * subfield 2: input_tokens (uncached input tokens)
 * subfield 3: output_tokens (total completion tokens)
 * subfield 4: cache_write_tokens
 * subfield 5: cache_read_tokens (cached read tokens)
 * subfield 9: thinking_output_tokens (reasoning output tokens)
 * subfield 10: response_output_tokens (candidate output tokens)
 */
export function parseModelUsageStatsField9(usageBuf: Uint8Array): {
  rawInputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cachedReadTokens: number;
  reasoningTokens: number;
  candidateTokens: number;
} {
  const cursor = { pos: 0 };
  let rawInputTokens = 0;
  let outputTokens = 0;
  let cacheWriteTokens = 0;
  let cachedReadTokens = 0;
  let reasoningTokens = 0;
  let candidateTokens = 0;

  while (cursor.pos < usageBuf.length) {
    const tag = Number(decodeVarint64(usageBuf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      const val = Number(decodeVarint64(usageBuf, cursor));
      const safeVal = Number.isFinite(val) && val >= 0 ? val : 0;
      if (fieldNum === 2) rawInputTokens = safeVal;
      else if (fieldNum === 3) outputTokens = safeVal;
      else if (fieldNum === 4) cacheWriteTokens = safeVal;
      else if (fieldNum === 5) cachedReadTokens = safeVal;
      else if (fieldNum === 9) reasoningTokens = safeVal;
      else if (fieldNum === 10) candidateTokens = safeVal;
    } else {
      if (!skipProtobufField(usageBuf, cursor, wireType)) break;
    }
  }

  return {
    rawInputTokens,
    outputTokens,
    cacheWriteTokens,
    cachedReadTokens,
    reasoningTokens,
    candidateTokens,
  };
}

/**
 * 解析 ModelInfo (steps.metadata field 24 或 planner_config field 27)
 * subfield 4: max_tokens
 * subfield 8: model_name
 * subfield 12: chat_model_name
 * subfield 20: display_name
 */
export function parseModelInfoBlob(buf: Uint8Array): { maxTokens?: number; modelName?: string } {
  const cursor = { pos: 0 };
  let maxTokens: number | undefined;
  let modelName: string | undefined;

  while (cursor.pos < buf.length) {
    const tag = Number(decodeVarint64(buf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      const val = Number(decodeVarint64(buf, cursor));
      if (fieldNum === 4 && val > 0) maxTokens = val;
    } else if (wireType === 2) {
      const len = Number(decodeVarint64(buf, cursor));
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) break;
      if ((fieldNum === 8 || fieldNum === 12 || fieldNum === 20) && len > 0 && len < 256) {
        const str = UTF8_DECODER.decode(buf.subarray(cursor.pos, cursor.pos + len)).trim();
        if (str && (!modelName || fieldNum === 20)) modelName = str;
      }
      cursor.pos += len;
    } else {
      if (!skipProtobufField(buf, cursor, wireType)) break;
    }
  }
  return { maxTokens, modelName };
}

/**
 * 解析 gen_metadata.data 的真实模型、权威流式耗时与上下文窗口配置 (零大块拷贝，O(fields) 游标跳跃)
 * CortexStepGeneratorMetadata:
 * - field 1: chat_model (ChatModelMetadata)
 *   - field 9: chat_start_metadata -> field 10: context_window_metadata
 *     - field 1: estimated_tokens_used
 *     - field 3: token_breakdown -> field 1: groups (TopLevelTokenGroup: field 2 type, field 4 num_tokens)
 *     - field 4: max_context_tokens
 *   - field 11: time_to_first_token (google.protobuf.Duration)
 *   - field 12: streaming_duration (google.protobuf.Duration)
 *   - field 19: response_model
 *   - field 21: model_display_name
 * - field 3: planner_config (CascadePlannerConfig)
 *   - field 14: truncation_threshold_tokens
 *   - field 27: custom_model_info_override -> field 4: max_tokens
 *   - field 28: model_name
 */
export function parseLatestGenMetadataBlob(
  dataBlob: Uint8Array | Buffer | null | undefined
): ParsedGenMetadata {
  const out: ParsedGenMetadata = {};
  if (!dataBlob || dataBlob.length === 0) return out;

  const buf: Uint8Array = dataBlob;
  const decoder = UTF8_DECODER;
  const cursor = { pos: 0 };

  while (cursor.pos < buf.length) {
    const tag = Number(decodeVarint64(buf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;

    if (wireType === 2) {
      const len = Number(decodeVarint64(buf, cursor));
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) break;
      const subBuf = buf.subarray(cursor.pos, cursor.pos + len);
      cursor.pos += len;

      if (fieldNum === 2) {
        const packed = { pos: 0 };
        out.stepIndices ??= [];
        while (packed.pos < subBuf.length && out.stepIndices.length < 10000) {
          const value = Number(decodeVarint64(subBuf, packed));
          if (Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff) {
            out.stepIndices.push(value);
          }
        }
      } else if (fieldNum === 4) {
        out.executionId = Buffer.from(subBuf).toString('hex');
      } else if (fieldNum === 1) {
        // ChatModelMetadata
        const c1 = { pos: 0 };
        while (c1.pos < subBuf.length) {
          const t1 = Number(decodeVarint64(subBuf, c1));
          if (!t1) break;
          const fn1 = t1 >>> 3;
          const wt1 = t1 & 0x07;
          if (wt1 === 0) {
            const v1 = Number(decodeVarint64(subBuf, c1));
            if (fn1 === 3 && Number.isSafeInteger(v1) && v1 > 0) {
              out.modelEnum = v1;
            }
          } else if (wt1 === 2) {
            const l1 = Number(decodeVarint64(subBuf, c1));
            if (!Number.isSafeInteger(l1) || l1 < 0 || c1.pos + l1 > subBuf.length) break;
            const fieldSlice = subBuf.subarray(c1.pos, c1.pos + l1);
            if (fn1 === 4) {
              out.usage = parseModelUsageStatsField9(fieldSlice);
              if (!out.modelEnum) {
                const cu = { pos: 0 };
                while (cu.pos < fieldSlice.length) {
                  const tu = Number(decodeVarint64(fieldSlice, cu));
                  if (!tu) break;
                  if ((tu & 0x07) === 0) {
                    const vu = Number(decodeVarint64(fieldSlice, cu));
                    if ((tu >>> 3) === 1 && Number.isSafeInteger(vu) && vu > 0) out.modelEnum = vu;
                  } else if (!skipProtobufField(fieldSlice, cu, tu & 0x07)) {
                    break;
                  }
                }
              }
            } else if ((fn1 === 19 || fn1 === 21) && l1 > 0 && l1 < 256) {
              const str = decoder.decode(fieldSlice).trim();
              if (str) {
                if (fn1 === 19) out.responseModel = str;
                else if (fn1 === 21) out.modelDisplayName = str;
              }
            } else if (fn1 === 11 && l1 <= 32) {
              // field 11: time_to_first_token (google.protobuf.Duration)
              const ttftSec = parseProtobufTimestamp(fieldSlice);
              if (ttftSec >= 0 && Number.isFinite(ttftSec)) {
                out.timeToFirstTokenSeconds = ttftSec;
              }
            } else if (fn1 === 12 && l1 <= 32) {
              // field 12: streaming_duration (google.protobuf.Duration)
              const streamSec = parseProtobufTimestamp(fieldSlice);
              if (streamSec >= 0 && Number.isFinite(streamSec)) {
                out.streamingDurationSeconds = streamSec;
              }
            } else if (fn1 === 9) {
              // ChatStartMetadata -> field 4: started_at (Timestamp), field 10: ContextWindowMetadata
              const startBuf = fieldSlice;
              const cStart = { pos: 0 };
              while (cStart.pos < startBuf.length) {
                const tS = Number(decodeVarint64(startBuf, cStart));
                if (!tS) break;
                const fnS = tS >>> 3;
                const wtS = tS & 0x07;
                if (wtS === 2 && fnS === 4) {
                  const lTs = Number(decodeVarint64(startBuf, cStart));
                  if (!Number.isSafeInteger(lTs) || lTs < 0 || cStart.pos + lTs > startBuf.length) break;
                  const tsSec = parseProtobufTimestamp(startBuf.subarray(cStart.pos, cStart.pos + lTs));
                  if (tsSec >= 946684800 && Number.isFinite(tsSec)) {
                    out.startedAtSeconds = tsSec;
                  }
                  cStart.pos += lTs;
                } else if (wtS === 2 && fnS === 10) {
                  const lS = Number(decodeVarint64(startBuf, cStart));
                  if (!Number.isSafeInteger(lS) || lS < 0 || cStart.pos + lS > startBuf.length) break;
                  const cwBuf = startBuf.subarray(cStart.pos, cStart.pos + lS);
                  cStart.pos += lS;
                  const cCw = { pos: 0 };
                  while (cCw.pos < cwBuf.length) {
                    const tCw = Number(decodeVarint64(cwBuf, cCw));
                    if (!tCw) break;
                    const fnCw = tCw >>> 3;
                    const wtCw = tCw & 0x07;
                    if (wtCw === 0) {
                      const val = Number(decodeVarint64(cwBuf, cCw));
                      if (fnCw === 1 && val > 0) out.estimatedTokensUsed = val;
                      else if (fnCw === 4 && val > 0) out.maxContextTokens = val;
                    } else {
                      if (!skipProtobufField(cwBuf, cCw, wtCw)) break;
                    }
                  }
                } else {
                  if (!skipProtobufField(startBuf, cStart, wtS)) break;
                }
              }
            }
            c1.pos += l1;
          } else {
            if (!skipProtobufField(subBuf, c1, wt1)) break;
          }
        }
      } else if (fieldNum === 3) {
        // CascadePlannerConfig
        const parsedPlanner = parseCascadePlannerConfigBlob(subBuf);
        if (parsedPlanner.planModelEnum) out.planModelEnum = parsedPlanner.planModelEnum;
        if (parsedPlanner.executionModelEnum) out.executionModelEnum = parsedPlanner.executionModelEnum;
        if (parsedPlanner.plannerModelName) out.plannerModelName = parsedPlanner.plannerModelName;
        if (parsedPlanner.maxContextTokens && !out.maxContextTokens) {
          out.maxContextTokens = parsedPlanner.maxContextTokens;
        }
      }
    } else if (fieldNum === 2 && wireType === 0) {
      const value = Number(decodeVarint64(buf, cursor));
      if (Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff) {
        (out.stepIndices ??= []).push(value);
      }
    } else {
      if (!skipProtobufField(buf, cursor, wireType)) break;
    }
  }

  return out;
}

export function parseCascadePlannerConfigBlob(subBuf: Uint8Array): {
  planModelEnum?: number;
  executionModelEnum?: number;
  plannerModelName?: string;
  maxContextTokens?: number;
} {
  const out: {
    planModelEnum?: number;
    executionModelEnum?: number;
    plannerModelName?: string;
    maxContextTokens?: number;
  } = {};
  const decoder = UTF8_DECODER;
  const c3 = { pos: 0 };
  while (c3.pos < subBuf.length) {
    const t3 = Number(decodeVarint64(subBuf, c3));
    if (!t3) break;
    const fn3 = t3 >>> 3;
    const wt3 = t3 & 0x07;
    if (wt3 === 0) {
      const val = Number(decodeVarint64(subBuf, c3));
      if (fn3 === 1 && Number.isSafeInteger(val) && val > 0) {
        out.planModelEnum = val;
      } else if (fn3 === 14 && val > 0 && !out.maxContextTokens) {
        out.maxContextTokens = val;
      }
    } else if (wt3 === 2) {
      const l3 = Number(decodeVarint64(subBuf, c3));
      if (!Number.isSafeInteger(l3) || l3 < 0 || c3.pos + l3 > subBuf.length) break;
      const fieldSlice = subBuf.subarray(c3.pos, c3.pos + l3);
      if (fn3 === 28 && l3 > 0 && l3 < 256) {
        const str = decoder.decode(fieldSlice).trim();
        if (str) out.plannerModelName = str;
      } else if (fn3 === 27) {
        const info = parseModelInfoBlob(fieldSlice);
        if (info.maxTokens && !out.maxContextTokens) out.maxContextTokens = info.maxTokens;
        if (info.modelName && !out.plannerModelName) out.plannerModelName = info.modelName;
      } else if (fn3 === 60) {
        // plan_execute_config -> field 1: execution_model
        const c60 = { pos: 0 };
        while (c60.pos < fieldSlice.length) {
          const t60 = Number(decodeVarint64(fieldSlice, c60));
          if (!t60) break;
          const fn60 = t60 >>> 3;
          const wt60 = t60 & 0x07;
          if (wt60 === 0) {
            const v60 = Number(decodeVarint64(fieldSlice, c60));
            if (fn60 === 1 && Number.isSafeInteger(v60) && v60 > 0) {
              out.executionModelEnum = v60;
            }
          } else if (!skipProtobufField(fieldSlice, c60, wt60)) {
            break;
          }
        }
      }
      c3.pos += l3;
    } else {
      if (!skipProtobufField(subBuf, c3, wt3)) break;
    }
  }
  return out;
}

/**
 * 解析 executor_metadata.data 的会话级 Plan&Execute 配置与压缩阈值上限：
 * - field 10: cascade_config
 *   - field 1: planner_config (f1: plan_model, f14/f27/f28, f60.1: execution_model)
 *   - field 2: checkpoint_config (f5: max_token_limit)
 */
export function parseExecutorMetadataBlob(
  dataBlob: Uint8Array | Buffer | null | undefined
): ParsedExecutorMetadata {
  const out: ParsedExecutorMetadata = {};
  if (!dataBlob || dataBlob.length === 0) return out;
  const buf: Uint8Array = dataBlob;
  const cursor = { pos: 0 };
  while (cursor.pos < buf.length) {
    const tag = Number(decodeVarint64(buf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 2 && fieldNum === 10) {
      const len = Number(decodeVarint64(buf, cursor));
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) break;
      const ccBuf = buf.subarray(cursor.pos, cursor.pos + len);
      cursor.pos += len;
      const cCc = { pos: 0 };
      while (cCc.pos < ccBuf.length) {
        const tCc = Number(decodeVarint64(ccBuf, cCc));
        if (!tCc) break;
        const fnCc = tCc >>> 3;
        const wtCc = tCc & 0x07;
        if (wtCc === 2) {
          const lCc = Number(decodeVarint64(ccBuf, cCc));
          if (!Number.isSafeInteger(lCc) || lCc < 0 || cCc.pos + lCc > ccBuf.length) break;
          const sub = ccBuf.subarray(cCc.pos, cCc.pos + lCc);
          cCc.pos += lCc;
          if (fnCc === 1) {
            const planner = parseCascadePlannerConfigBlob(sub);
            if (planner.planModelEnum) out.planModelEnum = planner.planModelEnum;
            if (planner.executionModelEnum) out.executionModelEnum = planner.executionModelEnum;
            if (planner.plannerModelName) out.plannerModelName = planner.plannerModelName;
            if (planner.maxContextTokens) out.maxContextTokens = planner.maxContextTokens;
          } else if (fnCc === 2) {
            // checkpoint_config -> field 5: max_token_limit
            const cCp = { pos: 0 };
            while (cCp.pos < sub.length) {
              const tCp = Number(decodeVarint64(sub, cCp));
              if (!tCp) break;
              const fnCp = tCp >>> 3;
              const wtCp = tCp & 0x07;
              if (wtCp === 0) {
                const vCp = Number(decodeVarint64(sub, cCp));
                if (fnCp === 5 && Number.isSafeInteger(vCp) && vCp > 0) {
                  out.checkpointMaxTokenLimit = vCp;
                }
              } else if (!skipProtobufField(sub, cCp, wtCp)) {
                break;
              }
            }
          }
        } else if (!skipProtobufField(ccBuf, cCc, wtCc)) {
          break;
        }
      }
    } else if (!skipProtobufField(buf, cursor, wireType)) {
      break;
    }
  }
  return out;
}

const MAX_HISTORICAL_EXECUTOR_ITEMS = 32;

export function mergeExecutorMetadataHistory(
  latest: ParsedExecutorMetadata,
  previous: ParsedExecutorMetadata | undefined,
  rows: ReadonlyArray<ParsedExecutorMetadata>
): ParsedExecutorMetadata {
  const planEnumSet = new Set<number>();
  const plannerNameSet = new Set<string>();
  const execEnumSet = new Set<number>();

  const pushPlanEnum = (val: unknown) => {
    if (isPositiveSafeInt(val) && !planEnumSet.has(val) && planEnumSet.size < MAX_HISTORICAL_EXECUTOR_ITEMS) {
      planEnumSet.add(val);
    }
  };
  const pushPlannerName = (val: unknown) => {
    const trimmed = typeof val === 'string' ? val.trim() : '';
    if (trimmed && !plannerNameSet.has(trimmed) && plannerNameSet.size < MAX_HISTORICAL_EXECUTOR_ITEMS) {
      plannerNameSet.add(trimmed);
    }
  };
  const pushExecEnum = (val: unknown) => {
    if (isPositiveSafeInt(val) && !execEnumSet.has(val) && execEnumSet.size < MAX_HISTORICAL_EXECUTOR_ITEMS) {
      execEnumSet.add(val);
    }
  };

  if (previous) {
    for (const v of previous.historicalPlanModelEnums ?? []) pushPlanEnum(v);
    for (const v of previous.historicalPlannerModelNames ?? []) pushPlannerName(v);
    for (const v of previous.historicalExecutionModelEnums ?? []) pushExecEnum(v);
  }

  const ingestRow = (row: ParsedExecutorMetadata) => {
    const plan = row.planModelEnum;
    const exec = row.executionModelEnum;
    if (isPositiveSafeInt(plan) && isPositiveSafeInt(exec) && plan !== exec) {
      pushPlanEnum(plan);
      pushPlannerName(row.plannerModelName);
    }
    if (isPositiveSafeInt(exec)) {
      pushExecEnum(exec);
    }
  };

  for (const row of rows) ingestRow(row);
  ingestRow(latest);

  return {
    ...latest,
    ...(planEnumSet.size > 0 ? { historicalPlanModelEnums: [...planEnumSet] } : {}),
    ...(plannerNameSet.size > 0 ? { historicalPlannerModelNames: [...plannerNameSet] } : {}),
    ...(execEnumSet.size > 0 ? { historicalExecutionModelEnums: [...execEnumSet] } : {}),
  };
}
