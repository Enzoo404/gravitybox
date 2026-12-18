import { compactPercent } from '../metric-format.js';
import type {
  ComputeHudMetricsInput,
  HudCapacitySource,
  HudContextStageRole,
  HudModelContextStage,
} from './types.js';
import {
  resolveModelCapacity,
  resolveObservedModelSpecByEnum,
  stripOrchestratorWrapper,
} from './model-catalog.js';
import {
  formatCompactTokenNumber,
  formatThousandsTokens,
  isPositiveSafeInt,
} from './step-parser.js';

export interface ClassifiedContextSlot {
  slotKey: string;
  role: HudContextStageRole;
  modelId: string;
  displayName: string;
  shortLabel: string;
  compactLabel: string;
  capacityTokens: number;
  isFallbackModel: boolean;
  hasExplicitEvidence: boolean;
}

export interface StageAccumulator {
  slot: ClassifiedContextSlot;
  latestStep?: ComputeHudMetricsInput['steps'][number];
  latestPrompt: number;
  peakContextTokens: number;
  explicitCapacity?: number;
  compactionCount?: number;
}

export interface LiveHudContextInfo {
  latestSessionTurn: number;
  latestTurnRunning: boolean;
  trailingActiveModelStep?: {
    step: ComputeHudMetricsInput['steps'][number];
    turnIndex: number;
  };
}

const COMPACT_MODEL_LABEL_RULES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^gemini-4-carbon/, 'Carbon', 'C'],
  [/^gemini-4-argon/, 'Argon', 'A'],
  [/^gemini-4-neon/, 'Neon', 'N'],
  [/^gemini-4-hydrogen/, 'Hydrogen', 'H'],
  [/^gemini-(?:[\d.]+-)?pro|^gemini-pro/, 'Pro', 'P'],
  [/^gemini-(?:[\d.]+-)?flash|^gemini-flash/, 'Flash', 'F'],
  [/^claude-(?:.*-)?opus/, 'Opus', 'O'],
  [/^claude-(?:.*-)?sonnet/, 'Sonnet', 'S'],
  [/^claude-(?:.*-)?haiku/, 'Haiku', 'H'],
  [/^gpt-oss/, 'GPT-OSS', 'G'],
];

const MODEL_CODENAME_NOISE_WORDS = new Set([
  'orchestrator',
  'worker',
  'coordinator',
  'default',
  'preview',
  'trial',
  'exp',
  'experimental',
  'thinking',
  'latest',
  'high',
  'medium',
  'low',
  'minimal',
  'max',
  'extra',
  'xhigh',
  'xlow',
  'extrahigh',
  'extralow',
  'tiered',
  'control',
  'safety',
  'fast',
  'batch',
  'model',
  'models',
  'placeholder',
]);

const LEADING_PROVIDER_PREFIX_RE = /^(?:models|google|anthropic|openai|meta|xai|mistral|deepseek|alibaba|moonshot|zhipu)\//i;
const TRAILING_EFFORT_PAREN_RE =
  /\s*[（(]\s*(?:extra[\s-]?high|extra[\s-]?low|x[\s-]?high|x[\s-]?low|high|medium|low|minimal|max|extra|thinking|preview|trial|experimental|高|中|低|思考)\s*[）)]$/i;
const TRAILING_EFFORT_WORD_RE =
  /\s+(?:extra[\s-]?high|extra[\s-]?low|x[\s-]?high|x[\s-]?low|high|medium|low|minimal|max|thinking|preview|trial|experimental)$/i;

function titleCaseToken(token: string): string {
  if (!token) return token;
  if (/^(?:gpt|oss|glm|vl|ai|xl)$/i.test(token)) return token.toUpperCase();
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

function cleanDisplayCandidate(raw: string): string {
  let text = raw.trim();
  if (!text) return '';
  text = text
    .replace(/^Orchestrator\s*[（(]\s*([^）)]+?)\s*[）)]$/i, '$1')
    .replace(/^Orchestrator(?:\s*[:·•/-]\s*|\s+)/i, '')
    .replace(/\s*[（(]\s*Orchestrator\s*[）)]$/i, '')
    .trim();
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(TRAILING_EFFORT_PAREN_RE, '').replace(TRAILING_EFFORT_WORD_RE, '').trim();
    if (!next || next === text) break;
    text = next;
  }
  return text;
}

function extractGeminiCodename(rawId: string, cleanedDisplay: string): string | null {
  const fromId = rawId.match(/^gemini-(?:[1-9]\d*(?:\.\d+)?-)?([a-z][a-z0-9]*)/);
  if (fromId?.[1] && !MODEL_CODENAME_NOISE_WORDS.has(fromId[1])) {
    return titleCaseToken(fromId[1]);
  }
  const fromDisplay = cleanedDisplay.match(/^gemini(?:\s+[1-9]\d*(?:\.\d+)?)?\s+([a-z][a-z0-9]*)\b/i);
  if (fromDisplay?.[1] && !MODEL_CODENAME_NOISE_WORDS.has(fromDisplay[1].toLowerCase())) {
    return titleCaseToken(fromDisplay[1]);
  }
  return null;
}

function extractClaudeTier(rawId: string, cleanedDisplay: string): string | null {
  const fromId = rawId.match(/^claude-(?:[\d.]+-)?([a-z]{3,16})(?:-[\d.]+|-|$)/);
  if (fromId?.[1] && !MODEL_CODENAME_NOISE_WORDS.has(fromId[1])) {
    return titleCaseToken(fromId[1]);
  }
  const fromDisplay = cleanedDisplay.match(/^claude(?:\s+[\d.]+)?\s+([a-z]{3,16})\b/i);
  if (fromDisplay?.[1] && !MODEL_CODENAME_NOISE_WORDS.has(fromDisplay[1].toLowerCase())) {
    return titleCaseToken(fromDisplay[1]);
  }
  return null;
}

function fitWholeWords(text: string, maxChars = 14, maxSingleWord = 16): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length <= 1) {
    return trimmed.length <= maxSingleWord ? trimmed : `${trimmed.slice(0, maxSingleWord - 1)}…`;
  }
  let acc = '';
  for (const w of words) {
    const candidate = acc ? `${acc} ${w}` : w;
    if (candidate.length <= maxChars) {
      acc = candidate;
    } else {
      break;
    }
  }
  if (acc) return acc;
  const first = words[0]!;
  return first.length <= maxSingleWord ? first : `${first.slice(0, maxSingleWord - 1)}…`;
}

export function buildCompactModelLabel(modelId: string, displayName: string): { shortLabel: string; compactLabel: string } {
  const lower = modelId.trim().replace(LEADING_PROVIDER_PREFIX_RE, '').toLowerCase();
  for (const [pattern, shortLabel, compactLabel] of COMPACT_MODEL_LABEL_RULES) {
    if (pattern.test(lower)) return { shortLabel, compactLabel };
  }
  const cleanedDisplay = cleanDisplayCandidate(displayName);
  const geminiCode = extractGeminiCodename(lower, cleanedDisplay);
  if (geminiCode) {
    return { shortLabel: geminiCode, compactLabel: geminiCode.charAt(0).toUpperCase() };
  }
  const claudeTier = extractClaudeTier(lower, cleanedDisplay);
  if (claudeTier) {
    return { shortLabel: claudeTier, compactLabel: claudeTier.charAt(0).toUpperCase() };
  }
  const gptSource = lower || cleanedDisplay.toLowerCase();
  const dynamicGpt = gptSource.match(/(?:^|[\s/])gpt-(oss|[4-9]\d*(?:\.\d+)?)/);
  if (dynamicGpt?.[1]) {
    const suffix = dynamicGpt[1] === 'oss' ? 'OSS' : dynamicGpt[1];
    return { shortLabel: `GPT-${suffix}`, compactLabel: 'G' };
  }
  const dynamicOSeries =
    lower.match(/^o([1-9]\d*)(?:-(mini|pro))?(?:-|$)/) ||
    cleanedDisplay.toLowerCase().match(/^(?:openai\s+)?o([1-9]\d*)(?:[\s-]+(mini|pro))?\b/);
  if (dynamicOSeries?.[1]) {
    const variant = dynamicOSeries[2] ? `-${dynamicOSeries[2].toLowerCase()}` : '';
    return { shortLabel: `o${dynamicOSeries[1]}${variant}`, compactLabel: 'O' };
  }

  let fallback = cleanedDisplay;
  if (!fallback && lower) {
    fallback = lower
      .split(/[-_]+/)
      .filter((p) => Boolean(p) && !MODEL_CODENAME_NOISE_WORDS.has(p))
      .map(titleCaseToken)
      .join(' ');
  }
  fallback = fallback
    .replace(/^(?:OpenAI|Anthropic|Google|Meta|xAI|Mistral|Gemini|Claude)\s+(?=\S)/i, '')
    .trim();
  const shortLabel = fitWholeWords(fallback || cleanedDisplay || modelId.trim() || 'Model');
  const compactLabel = shortLabel.match(/[A-Za-z0-9]/)?.[0]?.toUpperCase() || 'M';
  return { shortLabel, compactLabel };
}

export function buildOrchestratorSlotKey(role: 'planner' | 'executor', modelId: string): string {
  const lower = (modelId || '').trim().replace(LEADING_PROVIDER_PREFIX_RE, '').toLowerCase();
  if (lower === 'gemini-3.8-flash' || /^gemini-(?:[\d.]+-)?flash$/.test(lower)) {
    return 'orchestrator:flash';
  }
  const geminiCode = extractGeminiCodename(lower, '');
  if (geminiCode) return `orchestrator:${geminiCode.toLowerCase()}`;
  const slug = lower.replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '');
  return slug ? `orchestrator:${slug}` : `orchestrator:${role}`;
}

export function createPendingPlannerSlot(params: {
  planModelEnum?: number;
  plannerModelName?: string;
  inputPlannerSlot?: ClassifiedContextSlot | null;
  capacityTokens: number;
  isFallbackModel: boolean;
}): ClassifiedContextSlot {
  const fromEnum = resolveObservedModelSpecByEnum(params.planModelEnum);
  if (fromEnum && fromEnum.modelId !== 'unknown-model') {
    const { shortLabel, compactLabel } = buildCompactModelLabel(fromEnum.modelId, fromEnum.displayName);
    return {
      slotKey: buildOrchestratorSlotKey('planner', fromEnum.modelId),
      role: 'planner',
      modelId: fromEnum.modelId,
      displayName: fromEnum.displayName,
      shortLabel,
      compactLabel,
      capacityTokens: fromEnum.capacityTokens,
      isFallbackModel: fromEnum.isFallback,
      hasExplicitEvidence: true,
    };
  }
  if (
    params.inputPlannerSlot &&
    params.inputPlannerSlot.role === 'planner' &&
    params.inputPlannerSlot.hasExplicitEvidence &&
    params.inputPlannerSlot.modelId !== 'pending' &&
    params.inputPlannerSlot.modelId !== 'unknown'
  ) {
    return params.inputPlannerSlot;
  }
  if (params.plannerModelName && params.plannerModelName.trim()) {
    const fromName = resolveModelCapacity(params.plannerModelName);
    if (fromName.modelId !== 'unknown-model') {
      const { shortLabel, compactLabel } = buildCompactModelLabel(fromName.modelId, fromName.displayName);
      return {
        slotKey: buildOrchestratorSlotKey('planner', fromName.modelId),
        role: 'planner',
        modelId: fromName.modelId,
        displayName: fromName.displayName,
        shortLabel,
        compactLabel,
        capacityTokens: fromName.capacityTokens,
        isFallbackModel: fromName.isFallback,
        hasExplicitEvidence: true,
      };
    }
  }
  return {
    slotKey: 'orchestrator:planner_pending',
    role: 'planner',
    modelId: 'pending',
    displayName: '',
    shortLabel: '',
    compactLabel: '',
    capacityTokens: params.capacityTokens,
    isFallbackModel: true,
    hasExplicitEvidence: false,
  };
}

export function createPendingExecutorSlot(params: {
  executionModelEnum?: number;
  capacityTokens: number;
  isFallbackModel: boolean;
}): ClassifiedContextSlot {
  const fromEnum = resolveObservedModelSpecByEnum(params.executionModelEnum);
  if (fromEnum && fromEnum.modelId !== 'unknown-model') {
    const { shortLabel, compactLabel } = buildCompactModelLabel(fromEnum.modelId, fromEnum.displayName);
    return {
      slotKey: buildOrchestratorSlotKey('executor', fromEnum.modelId),
      role: 'executor',
      modelId: fromEnum.modelId,
      displayName: fromEnum.displayName,
      shortLabel,
      compactLabel,
      capacityTokens: fromEnum.capacityTokens,
      isFallbackModel: fromEnum.isFallback,
      hasExplicitEvidence: true,
    };
  }
  return {
    slotKey: 'orchestrator:executor_pending',
    role: 'executor',
    modelId: 'pending',
    displayName: '',
    shortLabel: '',
    compactLabel: '',
    capacityTokens: params.capacityTokens,
    isFallbackModel: params.isFallbackModel,
    hasExplicitEvidence: false,
  };
}

export function sanitizeExecMetaPlannerModelName(
  name: string | undefined,
  executionModelEnum: number | undefined,
  planRewritten: boolean,
): string | undefined {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || planRewritten) return undefined;
  const execSpec = executionModelEnum !== undefined ? resolveObservedModelSpecByEnum(executionModelEnum) : null;
  if (execSpec) {
    const trimmedSlotKey = buildOrchestratorSlotKey('planner', trimmed);
    if (
      trimmedSlotKey === buildOrchestratorSlotKey('executor', execSpec.modelId) ||
      trimmedSlotKey === buildOrchestratorSlotKey('planner', execSpec.modelId)
    ) {
      return undefined;
    }
  }
  return trimmed;
}

export function buildHistoricalSlotKeys(
  enums: ReadonlyArray<number> | undefined,
  names?: ReadonlyArray<string> | undefined
): Set<string> {
  const keys = new Set<string>();
  if (enums) {
    for (const e of enums) {
      if (!isPositiveSafeInt(e)) continue;
      const spec = resolveObservedModelSpecByEnum(e);
      if (spec && spec.modelId !== 'unknown-model') {
        keys.add(buildOrchestratorSlotKey('planner', spec.modelId));
      }
    }
  }
  if (names) {
    for (const name of names) {
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed) continue;
      const spec = resolveModelCapacity(trimmed);
      if (spec.modelId !== 'unknown-model' && spec.modelId !== 'orchestrator') {
        keys.add(buildOrchestratorSlotKey('planner', spec.modelId));
      }
    }
  }
  return keys;
}

export function classifyContextModelSlot(params: {
  responseModel?: string;
  modelDisplayName?: string;
  plannerModelName?: string;
  stepModelName?: string;
  modelEnum?: number;
  planModelEnum?: number;
  executionModelEnum?: number;
  fallbackInputModelId?: string;
  hasPriorOrchestrator?: boolean;
}): ClassifiedContextSlot {
  const responseModel = (params.responseModel || '').trim();
  const modelDisplayName = (params.modelDisplayName || '').trim();
  const plannerModelName = (params.plannerModelName || '').trim();
  const stepModelName = (params.stepModelName || '').trim();
  const modelEnum = isPositiveSafeInt(params.modelEnum) ? params.modelEnum : undefined;
  const planModelEnum = isPositiveSafeInt(params.planModelEnum) ? params.planModelEnum : undefined;
  const executionModelEnum = isPositiveSafeInt(params.executionModelEnum) ? params.executionModelEnum : undefined;
  const fallbackInputModelId = (params.fallbackInputModelId || '').trim();
  const combinedRaw = [responseModel, modelDisplayName, plannerModelName, stepModelName].filter(Boolean).join(' ');
  const hasStepRaw = Boolean(combinedRaw || modelEnum !== undefined);

  const hasPlanExecuteProtocol = Boolean(executionModelEnum && executionModelEnum > 0);
  const matchesProtocolExecutor = Boolean(
    hasPlanExecuteProtocol &&
      modelEnum !== undefined &&
      modelEnum === executionModelEnum &&
      (planModelEnum === undefined || executionModelEnum !== planModelEnum)
  );
  const matchesProtocolPlanner = Boolean(
    hasPlanExecuteProtocol &&
      modelEnum !== undefined &&
      planModelEnum !== undefined &&
      modelEnum === planModelEnum
  );

  const displayOrch = stripOrchestratorWrapper(modelDisplayName);
  const stepOrch = stripOrchestratorWrapper(stepModelName);
  const plannerOrch = stripOrchestratorWrapper(plannerModelName);
  const fallbackOrch = stripOrchestratorWrapper(fallbackInputModelId);

  const isLegacyWorker =
    /^gemini-flash-worker(?:-agy)?$/i.test(responseModel) ||
    /^gemini-flash-worker(?:-agy)?$/i.test(plannerModelName) ||
    /^gemini-flash-worker(?:-agy)?$/i.test(stepModelName) ||
    (!hasStepRaw && /^gemini-flash-worker(?:-agy)?$/i.test(fallbackInputModelId));

  const isTrailingOrchestratorExecutor =
    displayOrch.isTrailingSuffix || stepOrch.isTrailingSuffix;

  const isLegacyPlanner =
    /\bgemini-pro-orchestrator\b/i.test(combinedRaw) ||
    (displayOrch.isOrchestrator && !displayOrch.isTrailingSuffix) ||
    (plannerOrch.isOrchestrator && !plannerOrch.isTrailingSuffix) ||
    (stepOrch.isOrchestrator && !stepOrch.isTrailingSuffix);

  const isFallbackPlanner =
    !hasStepRaw &&
    ((fallbackOrch.isOrchestrator && !fallbackOrch.isTrailingSuffix) ||
      /\bgemini-pro-orchestrator\b/i.test(fallbackInputModelId));

  const isFallbackExecutor =
    !hasStepRaw &&
    (fallbackOrch.isTrailingSuffix || /^gemini-flash-worker(?:-agy)?$/i.test(fallbackInputModelId));

  const enumSpec = resolveObservedModelSpecByEnum(modelEnum);
  const execEnumSpec = hasPlanExecuteProtocol ? resolveObservedModelSpecByEnum(executionModelEnum) : null;
  const planEnumSpec = hasPlanExecuteProtocol ? resolveObservedModelSpecByEnum(planModelEnum) : null;

  // 解析真实底层物理模型（完全消除硬编码 Argon / Carbon / gemini-4-* 拼接）
  const resolveUnderlyingSpec = (): ReturnType<typeof resolveModelCapacity> | null => {
    if (isLegacyWorker || isTrailingOrchestratorExecutor) {
      if (displayOrch.isTrailingSuffix && displayOrch.inner) {
        return resolveModelCapacity(displayOrch.inner);
      }
      if (stepOrch.isTrailingSuffix && stepOrch.inner) {
        return resolveModelCapacity(stepOrch.inner);
      }
      if (modelDisplayName && !/^gemini-flash-worker(?:-agy)?$/i.test(modelDisplayName)) {
        return resolveModelCapacity(modelDisplayName);
      }
      if (enumSpec && enumSpec.modelId !== 'unknown-model') {
        return enumSpec;
      }
      const workerRef = responseModel || plannerModelName || stepModelName || fallbackInputModelId;
      return workerRef ? resolveModelCapacity(workerRef) : null;
    }

    const candidates: Array<string | undefined> = [];
    if (modelDisplayName && (!displayOrch.isOrchestrator || Boolean(displayOrch.inner))) {
      candidates.push(modelDisplayName);
    }
    const isOpaqueOrchestratorId = /^gemini-pro-orchestrator$/i.test(responseModel);
    if (responseModel && !isOpaqueOrchestratorId) {
      candidates.push(responseModel);
    }
    for (const c of candidates) {
      if (!c) continue;
      const spec = resolveModelCapacity(c);
      if (spec.modelId !== 'unknown-model' && spec.modelId !== 'orchestrator') {
        return spec;
      }
    }
    if (enumSpec && enumSpec.modelId !== 'unknown-model') {
      return enumSpec;
    }
    for (const c of [
      isOpaqueOrchestratorId ? responseModel : undefined,
      plannerModelName && (!plannerOrch.isOrchestrator || Boolean(plannerOrch.inner)) ? plannerModelName : undefined,
      stepModelName && (!stepOrch.isOrchestrator || Boolean(stepOrch.inner)) ? stepModelName : undefined,
      !hasStepRaw && fallbackInputModelId && (!fallbackOrch.isOrchestrator || Boolean(fallbackOrch.inner))
        ? fallbackInputModelId
        : undefined,
    ]) {
      if (!c) continue;
      const spec = resolveModelCapacity(c);
      if (spec.modelId !== 'unknown-model' && spec.modelId !== 'orchestrator') {
        return spec;
      }
    }
    return null;
  };

  const spec = resolveUnderlyingSpec();

  // 裸 "Orchestrator" 且无任何模型证据 -> 中性待介入规划槽位（绝不伪造 Argon 或 Carbon）
  if (!spec || spec.modelId === 'unknown-model') {
    const fallbackCap = resolveModelCapacity('');
    if (isLegacyPlanner || isFallbackPlanner || hasPlanExecuteProtocol) {
      return createPendingPlannerSlot({
        planModelEnum,
        plannerModelName,
        capacityTokens: fallbackCap.capacityTokens,
        isFallbackModel: true,
      });
    }
    if (isLegacyWorker || isTrailingOrchestratorExecutor || isFallbackExecutor) {
      return createPendingExecutorSlot({
        executionModelEnum,
        capacityTokens: fallbackCap.capacityTokens,
        isFallbackModel: true,
      });
    }
    return {
      slotKey: 'model:unknown',
      role: 'model',
      modelId: 'unknown',
      displayName: '—',
      shortLabel: '',
      compactLabel: '',
      capacityTokens: fallbackCap.capacityTokens,
      isFallbackModel: true,
      hasExplicitEvidence: false,
    };
  }

  const matchesProtocolExecutorByModelId = Boolean(
    hasPlanExecuteProtocol &&
      !matchesProtocolPlanner &&
      !isLegacyPlanner &&
      execEnumSpec &&
      execEnumSpec.modelId === spec.modelId &&
      (!planEnumSpec || planEnumSpec.modelId !== spec.modelId)
  );

  const isExecutorRole =
    matchesProtocolExecutor ||
    matchesProtocolExecutorByModelId ||
    isLegacyWorker ||
    isTrailingOrchestratorExecutor ||
    isFallbackExecutor ||
    Boolean(
      params.hasPriorOrchestrator &&
        !hasPlanExecuteProtocol &&
        !isLegacyPlanner &&
        !matchesProtocolPlanner &&
        (spec.modelId === 'gemini-4-hydrogen' || spec.modelId === 'gemini-3.8-flash')
    );

  if (isExecutorRole) {
    const resolvedDisplayName = modelDisplayName || stepModelName || spec.displayName;
    const { shortLabel, compactLabel } = buildCompactModelLabel(spec.modelId, resolvedDisplayName);
    return {
      slotKey: buildOrchestratorSlotKey('executor', spec.modelId),
      role: 'executor',
      modelId: spec.modelId,
      displayName: resolvedDisplayName,
      shortLabel,
      compactLabel,
      capacityTokens: spec.capacityTokens,
      isFallbackModel: spec.isFallback,
      hasExplicitEvidence: true,
    };
  }

  const isPlannerRole =
    matchesProtocolPlanner ||
    hasPlanExecuteProtocol ||
    isLegacyPlanner ||
    isFallbackPlanner;

  if (isPlannerRole) {
    const resolvedDisplayName = modelDisplayName || stepModelName || spec.displayName;
    const { shortLabel, compactLabel } = buildCompactModelLabel(spec.modelId, resolvedDisplayName);
    return {
      slotKey: buildOrchestratorSlotKey('planner', spec.modelId),
      role: 'planner',
      modelId: spec.modelId,
      displayName: resolvedDisplayName,
      shortLabel,
      compactLabel,
      capacityTokens: spec.capacityTokens,
      isFallbackModel: spec.isFallback,
      hasExplicitEvidence: true,
    };
  }

  const resolvedDisplayName = modelDisplayName || spec.displayName;
  const { shortLabel, compactLabel } = buildCompactModelLabel(spec.modelId, resolvedDisplayName);
  return {
    slotKey: `model:${spec.modelId}`,
    role: 'model',
    modelId: spec.modelId,
    displayName: resolvedDisplayName,
    shortLabel,
    compactLabel,
    capacityTokens: spec.capacityTokens,
    isFallbackModel: spec.isFallback,
    hasExplicitEvidence: true,
  };
}

export function createStageSnapshot(
  acc: StageAccumulator,
  isActive: boolean,
  inheritedExplicitCapacity?: number,
  section?: 'primary' | 'history'
): HudModelContextStage {
  const hasUsageData = Boolean(acc.latestStep);
  const effectiveExplicitCap = acc.explicitCapacity ?? inheritedExplicitCapacity;
  const capacityTokens = effectiveExplicitCap ?? acc.slot.capacityTokens;
  const capacityTokensCompact = effectiveExplicitCap !== undefined
    ? formatCompactTokenNumber(effectiveExplicitCap)
    : `~${formatCompactTokenNumber(capacityTokens)}`;
  const capacitySource: HudCapacitySource = effectiveExplicitCap !== undefined
    ? 'explicit'
    : acc.slot.isFallbackModel
    ? 'unknown'
    : 'reference';
  const usedTokens = hasUsageData ? acc.latestPrompt : 0;
  const usedRatio = hasUsageData && capacityTokens > 0 ? usedTokens / capacityTokens : 0;
  return {
    slotKey: acc.slot.slotKey,
    role: acc.slot.role,
    ...(section ? { section } : {}),
    modelId: acc.slot.modelId,
    modelDisplayName: acc.slot.displayName,
    shortLabel: acc.slot.shortLabel,
    compactLabel: acc.slot.compactLabel,
    hasUsageData,
    isActive,
    ...(acc.compactionCount && acc.compactionCount > 0 ? { compactionCount: acc.compactionCount } : {}),
    usedTokens,
    usedTokensCompact: formatCompactTokenNumber(usedTokens),
    usedTokensFormatted: formatThousandsTokens(usedTokens),
    peakContextTokens: acc.peakContextTokens,
    peakContextCompact: formatCompactTokenNumber(acc.peakContextTokens),
    peakContextFormatted: formatThousandsTokens(acc.peakContextTokens),
    capacityTokens,
    capacityTokensCompact,
    isFallbackCapacity: effectiveExplicitCap === undefined,
    capacitySource,
    usedRatio,
    usedRatioFormatted: compactPercent(usedRatio),
  };
}
