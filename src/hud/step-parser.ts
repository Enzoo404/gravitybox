import { compactNumber, compactRate, compactUsd, durationText, formatTurnDurationCompact } from '../metric-format.js';
export { formatTurnDurationCompact };
import type {
  ParsedConversationStep,
  ParsedGenMetadata,
} from './types.js';
import { decodeVarint64, skipProtobufField } from '../protobuf.js';
import {
  isPositiveSafeInt,
  mergeExecutorMetadataHistory,
  parseExecutorMetadataBlob,
  parseLatestGenMetadataBlob,
  parseModelInfoBlob,
  parseModelUsageStatsField9,
  parseProtobufTimestamp,
} from './step-gen-metadata.js';

export {
  isPositiveSafeInt,
  mergeExecutorMetadataHistory,
  parseExecutorMetadataBlob,
  parseLatestGenMetadataBlob,
  parseModelUsageStatsField9,
  parseProtobufTimestamp,
};

export const UUID_REGEX_GLOBAL = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
export const TRANSPARENT_HANDOFF_STEP_TYPES = new Set([81, 98, 99, 101, 102, 104]);

export function findLastSubstantiveStep<T extends { stepType?: number; step_type?: number }>(
  steps: readonly T[]
): T | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
    const candidate = steps[i]!;
    const st = candidate.step_type ?? candidate.stepType ?? 0;
    if (!TRANSPARENT_HANDOFF_STEP_TYPES.has(st)) return candidate;
  }
  return steps[steps.length - 1];
}
export const SUBAGENT_TOOL_NAMES = new Set([
  'invoke_subagent',
  'default_api:invoke_subagent',
  'browser_subagent',
  'start_subagent',
  'spawn_subagent',
]);
export const SUBAGENT_WAITING_TOOL_NAMES = new Set([
  'swarm_wait',
  'default_api:swarm_wait',
]);

export function isWaitingSubagentToolName(toolCallName: string | undefined): boolean {
  if (!toolCallName) return false;
  return SUBAGENT_WAITING_TOOL_NAMES.has(toolCallName.trim().toLowerCase());
}

const UTF8_DECODER = new TextDecoder('utf-8');

/**
 * 解析 ChatToolCall (CortexStepMetadata.field 4)
 * subfield 2: name (e.g. "invoke_subagent", "browser_subagent", "send_message")
 * subfield 3: arguments_json
 */
function parseChatToolCallBlob(buf: Uint8Array): { name?: string; childIds: string[] } {
  const cursor = { pos: 0 };
  let name: string | undefined;
  const candidateSlices: Array<{ start: number; end: number }> = [];

  while (cursor.pos < buf.length) {
    const tag = Number(decodeVarint64(buf, cursor));
    if (!tag) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 2) {
      const len = Number(decodeVarint64(buf, cursor));
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) break;
      if (fieldNum === 2 && len > 0 && len < 256) {
        name = UTF8_DECODER.decode(buf.subarray(cursor.pos, cursor.pos + len)).trim();
      } else if ((fieldNum === 3 || fieldNum === 8) && len > 0 && len < 65536) {
        candidateSlices.push({ start: cursor.pos, end: cursor.pos + len });
      }
      cursor.pos += len;
    } else {
      if (!skipProtobufField(buf, cursor, wireType)) break;
    }
  }

  // 仅当工具确实为子智能体调度工具时才提取参数/结果中的子会话 UUID，杜绝 run_command / read_file 参数中的无关 UUID 串号污染
  const childIds = new Set<string>();
  if (name && SUBAGENT_TOOL_NAMES.has(name)) {
    for (const slice of candidateSlices) {
      const jsonStr = UTF8_DECODER.decode(buf.subarray(slice.start, slice.end));
      for (const m of jsonStr.matchAll(UUID_REGEX_GLOBAL)) {
        if (m[0]) childIds.add(m[0].toLowerCase());
      }
    }
  }
  return { name, childIds: [...childIds] };
}

/**
 * 从二进制切片中提取 UUID 字符串（用于 step_type = 127 INVOKE_SUBAGENT 等载荷提取子会话 ID）
 */
function extractUuidsFromBlob(buf: Uint8Array | null | undefined, maxBytes = 65536): string[] {
  if (!buf || buf.length === 0) return [];
  const slice = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
  const text = UTF8_DECODER.decode(slice);
  const found = new Set<string>();
  for (const m of text.matchAll(UUID_REGEX_GLOBAL)) {
    if (m[0]) found.add(m[0].toLowerCase());
  }
  return [...found];
}

export const EXACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function walkStrictProtobufFields(
  buf: Uint8Array,
  onLengthDelimited: (fieldNum: number, subBuf: Uint8Array) => void
): boolean {
  if (!buf || buf.length === 0) return false;
  const cursor = { pos: 0 };
  const pending: Array<{ fieldNum: number; subBuf: Uint8Array }> = [];
  while (cursor.pos < buf.length) {
    let tagNum: number;
    try {
      tagNum = Number(decodeVarint64(buf, cursor));
    } catch {
      return false;
    }
    if (!tagNum) return false;
    const fieldNum = tagNum >>> 3;
    const wireType = tagNum & 0x07;
    if (fieldNum < 1 || fieldNum > 16384) return false;
    if (wireType === 2) {
      let len: number;
      try {
        len = Number(decodeVarint64(buf, cursor));
      } catch {
        return false;
      }
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > buf.length) return false;
      pending.push({ fieldNum, subBuf: buf.subarray(cursor.pos, cursor.pos + len) });
      cursor.pos += len;
    } else if (wireType === 0 || wireType === 1 || wireType === 5) {
      if (!skipProtobufField(buf, cursor, wireType)) return false;
    } else {
      return false;
    }
  }
  if (cursor.pos !== buf.length) return false;
  for (const item of pending) {
    onLengthDelimited(item.fieldNum, item.subBuf);
  }
  return true;
}

function extractAgentRefConversationId(agentRefBuf: Uint8Array): string | null {
  let foundUuid: string | null = null;
  const valid = walkStrictProtobufFields(agentRefBuf, (fieldNum, subBuf) => {
    if (fieldNum === 1 && subBuf.length === 36 && !foundUuid) {
      const candidate = UTF8_DECODER.decode(subBuf);
      if (EXACT_UUID_RE.test(candidate)) {
        foundUuid = candidate.toLowerCase();
      }
    }
  });
  return valid ? foundUuid : null;
}

/**
 * 从 StepRenderInfo (exa.cortex_pb.StepRenderInfo) 中结构化提取并行子智能体 AgentRef.conversation_id：
 * - field 9: title_parts (TitlePart.field 5 -> AgentRef.field 1)
 * - field 10: content_blocks (ContentBlock.field 4 -> AgentRef.field 1, ContentBlock.field 5 -> StepBlock.field 1 -> StepRenderInfo)
 * 严格验证完整 Protobuf 边界与精确 36 字节 UUID，对 run_command 等普通工具的纯文本/JSON 载荷零误判。
 */
function collectAgentRefsFromStepRenderInfo(
  renderInfoBuf: Uint8Array,
  out: Set<string>,
  depth = 0
): void {
  if (depth > 4 || !renderInfoBuf || renderInfoBuf.length === 0) return;
  walkStrictProtobufFields(renderInfoBuf, (fieldNum, subBuf) => {
    if (fieldNum === 9) {
      walkStrictProtobufFields(subBuf, (partField, partSub) => {
        if (partField === 5) {
          const uuid = extractAgentRefConversationId(partSub);
          if (uuid) out.add(uuid);
        }
      });
    } else if (fieldNum === 10) {
      walkStrictProtobufFields(subBuf, (blockField, blockSub) => {
        if (blockField === 4) {
          const uuid = extractAgentRefConversationId(blockSub);
          if (uuid) out.add(uuid);
        } else if (blockField === 5) {
          walkStrictProtobufFields(blockSub, (stepBlockField, nestedRenderInfo) => {
            if (stepBlockField === 1) {
              collectAgentRefsFromStepRenderInfo(nestedRenderInfo, out, depth + 1);
            }
          });
        }
      });
    }
  });
}

function collectAgentRefsFromStepPayloadOrData(blob: Uint8Array, out: Set<string>): void {
  if (!blob || blob.length === 0) return;
  const beforeSize = out.size;
  collectAgentRefsFromStepRenderInfo(blob, out, 0);
  if (out.size > beforeSize) return;
  // CortexStepGeneric: field 2 (GenericStepResult) -> field 3 (StepRenderInfo)，或外层 oneof 包装
  walkStrictProtobufFields(blob, (outerField, outerSub) => {
    if (outerField === 3) {
      collectAgentRefsFromStepRenderInfo(outerSub, out, 0);
    } else if (outerField === 2 || outerField >= 10) {
      walkStrictProtobufFields(outerSub, (innerField, innerSub) => {
        if (innerField === 3) {
          collectAgentRefsFromStepRenderInfo(innerSub, out, 0);
        } else if (innerField === 2) {
          walkStrictProtobufFields(innerSub, (resField, resSub) => {
            if (resField === 3) {
              collectAgentRefsFromStepRenderInfo(resSub, out, 0);
            }
          });
        }
      });
    }
  });
}

export function parentReferences(buf: Uint8Array): Set<string> {
  const references = new Set<string>();
  const cursor = { pos: 0 };
  while (cursor.pos < buf.length) {
    const tag = Number(decodeVarint64(buf, cursor));
    const field = tag >>> 3;
    const wire = tag & 7;
    if ((field === 5 || field === 6) && wire === 2) {
      const length = Number(decodeVarint64(buf, cursor));
      if (!Number.isSafeInteger(length) || cursor.pos + length > buf.length) break;
      if (length === 36) {
        const value = Buffer.from(buf.subarray(cursor.pos, cursor.pos + length)).toString('utf8');
        if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) references.add(value.toLowerCase());
      }
      cursor.pos += length;
    } else if (!skipProtobufField(buf, cursor, wire)) {
      break;
    }
  }
  return references;
}

/**
 * 解析单行 steps.metadata BLOB (CortexStepMetadata)：
 * - field 1: created_at (Timestamp)
 * - field 4: tool_call (ChatToolCall -> field 2: name, field 3: arguments_json)
 * - field 6: viewable_at (Timestamp)
 * - field 7: finished_generating_at (Timestamp)
 * - field 8: completed_at (Timestamp)
 * - field 9: model_usage (ModelUsageStats)
 * - field 22: last_completed_chunk_at (Timestamp)
 * - field 24: model_info (ModelInfo)
 * - field 32: started_at (Timestamp)
 */
export function parseStepMetadataBlob(
  idx: number,
  stepType: number,
  status: number,
  metadataBlob: Uint8Array | Buffer | null | undefined,
  dataBlob?: Uint8Array | Buffer | null | undefined,
  extraSubagentBlobs?: Array<Uint8Array | Buffer | null | undefined>
): ParsedConversationStep {
  const result: ParsedConversationStep = {
    idx,
    stepType,
    status,
    createdAtSeconds: null,
    startedAtSeconds: null,
    startTimeSeconds: null,
    firstTokenSeconds: null,
    finishedGeneratingSeconds: null,
    completedAtSeconds: null,
    endTimeSeconds: null,
    rawInputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cachedReadTokens: 0,
    reasoningTokens: 0,
    candidateTokens: 0,
    hasUsage: false,
    isSubagentStep: stepType === 85 || stepType === 127,
  };

  const childIds = new Set<string>();

  if (metadataBlob && metadataBlob.length > 0) {
    const buf: Uint8Array = metadataBlob;
    const cursor = { pos: 0 };
    let field1CreatedTs: number | null = null;
    let field6ViewableTs: number | null = null;
    let field7FinishedGenTs: number | null = null;
    let field8CompletedTs: number | null = null;
    let field22LastChunkTs: number | null = null;
    let field32StartedTs: number | null = null;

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

        if (fieldNum === 1) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field1CreatedTs = ts;
        } else if (fieldNum === 4) {
          const toolInfo = parseChatToolCallBlob(subBuf);
          if (toolInfo.name) {
            result.toolCallName = toolInfo.name;
            if (SUBAGENT_TOOL_NAMES.has(toolInfo.name)) {
              result.isSubagentStep = true;
            }
          }
          for (const cid of toolInfo.childIds) childIds.add(cid);
        } else if (fieldNum === 6 && stepType === 15) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field6ViewableTs = ts;
        } else if (fieldNum === 7) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field7FinishedGenTs = ts;
        } else if (fieldNum === 8) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field8CompletedTs = ts;
        } else if (fieldNum === 9 && stepType === 15) {
          const usage = parseModelUsageStatsField9(subBuf);
          const totalUsageTokens =
            usage.rawInputTokens +
            usage.outputTokens +
            usage.cacheWriteTokens +
            usage.cachedReadTokens;
          if (totalUsageTokens > 0) {
            result.hasUsage = true;
            result.rawInputTokens = usage.rawInputTokens;
            result.outputTokens = usage.outputTokens;
            result.cacheWriteTokens = usage.cacheWriteTokens;
            result.cachedReadTokens = usage.cachedReadTokens;
            result.reasoningTokens = usage.reasoningTokens;
            result.candidateTokens = usage.candidateTokens;
          }
        } else if (fieldNum === 12) {
          result.executionId = Buffer.from(subBuf).toString('hex');
        } else if (fieldNum === 22 && stepType === 15) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field22LastChunkTs = ts;
        } else if (fieldNum === 24) {
          const info = parseModelInfoBlob(subBuf);
          if (info.maxTokens) result.modelMaxTokens = info.maxTokens;
          if (info.modelName) result.modelName = info.modelName;
        } else if (fieldNum === 32) {
          const ts = parseProtobufTimestamp(subBuf);
          if (ts > 0) field32StartedTs = ts;
        }
      } else {
        if (!skipProtobufField(buf, cursor, wireType)) break;
      }
    }

    result.createdAtSeconds = field1CreatedTs;
    result.startedAtSeconds = field32StartedTs;
    result.firstTokenSeconds = field6ViewableTs;
    result.finishedGeneratingSeconds = field7FinishedGenTs;
    result.completedAtSeconds = field8CompletedTs;

    if (stepType === 15) {
      // 模型响应步骤 (PLANNER_RESPONSE):
      // 起始时间取 created_at (field 1)；生成结束时间优先取 finished_generating_at (field 7) 或 last_completed_chunk_at (field 22)，回退 completed_at (field 8)
      result.startTimeSeconds = field1CreatedTs ?? field32StartedTs;
      result.endTimeSeconds = field7FinishedGenTs ?? field22LastChunkTs ?? field8CompletedTs;
    } else {
      // 工具调用步骤:
      // 结束时间取 completed_at (field 8) ?? finished_generating_at (field 7)
      // 起始时间若存在有效的 started_at (field 32，代表工具实际开始执行时刻，不含前置排队/审批等待)，优先采用 started_at
      const toolEnd = field8CompletedTs ?? field7FinishedGenTs;
      result.endTimeSeconds = toolEnd;
      if (
        field32StartedTs !== null &&
        (field1CreatedTs === null || field32StartedTs >= field1CreatedTs) &&
        (toolEnd === null || field32StartedTs <= toolEnd)
      ) {
        result.startTimeSeconds = field32StartedTs;
      } else {
        result.startTimeSeconds = field1CreatedTs ?? field32StartedTs;
      }
    }
  }

  // 对 step_type = 85 / 127 / 132（含并行子智能体审计团队 GENERIC 步骤）结构化提取 StepRenderInfo.AgentRef
  if (stepType === 85 || stepType === 127 || stepType === 132) {
    const agentRefIds = new Set<string>();
    if (extraSubagentBlobs && extraSubagentBlobs.length > 0) {
      for (const extra of extraSubagentBlobs) {
        if (!extra || extra.length === 0) continue;
        collectAgentRefsFromStepPayloadOrData(extra, agentRefIds);
      }
    }
    if (dataBlob && dataBlob.length > 0) {
      collectAgentRefsFromStepPayloadOrData(dataBlob, agentRefIds);
    }
    if (agentRefIds.size > 0) {
      result.isSubagentStep = true;
      for (const cid of agentRefIds) {
        childIds.add(cid);
      }
    }
  }

  if (result.isSubagentStep && dataBlob && dataBlob.length > 0) {
    for (const cid of extractUuidsFromBlob(dataBlob)) {
      childIds.add(cid);
    }
  }
  if (result.isSubagentStep && extraSubagentBlobs && extraSubagentBlobs.length > 0) {
    for (const extra of extraSubagentBlobs) {
      if (!extra || extra.length === 0) continue;
      for (const cid of extractUuidsFromBlob(extra)) {
        childIds.add(cid);
      }
    }
  }

  if (childIds.size > 0) {
    result.childConversationIds = [...childIds];
  }

  return result;
}

/**
 * 有效输出速度：只对匹配的 Token 与完整正耗时计算，保留未舍入结果。
 */
export function computeTps(
  activeSec: number,
  totalOutputTokens: number,
  minWindow: number = 0
): {
  status: 'pending_or_fallback' | 'calculated';
  rawTps: number | null;
  outputTps: number;
  formatted: string;
} {
  if (!Number.isFinite(activeSec) || activeSec <= 0 || activeSec < minWindow || !Number.isFinite(totalOutputTokens) || totalOutputTokens < 0) {
    return {
      status: 'pending_or_fallback',
      rawTps: null,
      outputTps: 0,
      formatted: '—',
    };
  }
  const rawTps = totalOutputTokens / activeSec;
  return {
    status: 'calculated',
    rawTps,
    outputTps: rawTps,
    formatted: `${compactRate(rawTps)} tok/s`,
  };
}

/**
 * 格式化紧凑 Token 读数 (如 23196078 -> "23.2M", 226412 -> "226K", 8312 -> "8.3K", 999600 -> "1M")
 */
export function formatCompactTokenNumber(tokens: number, prefixTilde = false): string {
  return `${prefixTilde && tokens > 0 ? '~' : ''}${compactNumber(tokens)}`;
}

/**
 * 格式化千分位 Token 读数 (如 "23,196,078 tok")
 */
export function formatThousandsTokens(tokens: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(tokens) ? tokens : 0));
  return `${safe.toLocaleString('en-US')} tok`;
}

/**
 * 格式化用时 (如 1348 秒 -> "22分28秒", 360 秒 -> "6分", 3600 秒 -> "1小时", 0 秒 -> "0秒")
 */
export function formatDurationSeconds(seconds: number, lang: 'zh' | 'en' = 'zh'): string { return durationText(seconds, lang); }

/**
 * 格式化本轮用时展开卡片展示 (整数秒，省略零分/零秒；中文使用汉字时分秒，英文使用 h/m/s)
 */
export function formatTurnDurationCard(seconds: number, lang: 'zh' | 'en' = 'zh'): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  return durationText(seconds, lang);
}

/**
 * 格式化 HUD 卡片美元估算金额（0 显示 $0；微额至多 4/6 位小数去尾零；常规至多 2 位小数去尾零；>= $1000 进位）
 */
export function formatHudUsd(usd: number): string {
  return compactUsd(usd);
}



export function validSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function safeTokens(value: number | undefined): number {
  return Number.isSafeInteger(value) && value! >= 0 ? value! : 0;
}

export function isStepCompleted(step: {
  status?: number;
  generation?: ParsedGenMetadata;
  finishedGeneratingSeconds?: number | null;
  completedAtSeconds?: number | null;
  t_end?: number | null;
}): boolean {
  const rawStatus = step.status ?? 3;
  return (
    rawStatus === 3 ||
    (rawStatus === 5 &&
      (step.generation !== undefined ||
        step.finishedGeneratingSeconds != null ||
        step.completedAtSeconds != null ||
        step.t_end != null))
  );
}
