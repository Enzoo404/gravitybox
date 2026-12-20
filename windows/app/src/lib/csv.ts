import type { ModelUsageRaw, UsageEventRow, UsageSummaryReply } from './types';

const UTF8_BOM = '\uFEFF';
const FORMULA_PREFIX_RE = /^[=+\-@]/;
const FORMULA_RAW_CONTROL_RE = /^[\t\r\n]/;
const LEADING_WS_RE = /^[\s\u00A0\uFEFF]+/;

const EMAIL_PATTERN_SRC = String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`;
const EMAIL_ONLY_RE = new RegExp(EMAIL_PATTERN_SRC, 'gi');
const EMAIL_TEST_RE = new RegExp(EMAIL_PATTERN_SRC, 'i');
const PATH_OR_PRIVATE_HOST_RE = /(?:https?:\/\/\S+|file:\/\/\S+|(?:~|\/)[A-Za-z0-9._@/-]{2,}|[A-Za-z]:\\[^\s]+|\bssh:[^\s]+|(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9][A-Za-z0-9._-]*|\b[A-Za-z0-9.-]+\.(?:local|internal|corp|lan|home|test|invalid|localhost)\b|(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.]))/gi;
const PATH_OR_PRIVATE_HOST_TEST_RE = new RegExp(PATH_OR_PRIVATE_HOST_RE.source, 'i');
const PUBLIC_EXPORT_MODEL_RE = /^(?:gemini|claude|gpt|o1|o3|o4|deepseek|qwen|llama|mistral|mixtral|codestral|grok|command|sonnet|opus|haiku|imagen|veo|palm|bison|unicorn|text-embedding|embedding|whisper|tts|dall-e|sora|model_placeholder_m\d+|unknown|total|custom\s+model(?:\s+\d+)?|custom-model-\d+)(?:[-_\s.][a-z0-9.]+)*(?:\s*[（(]\s*(?:low|medium|high|minimal|xhigh|max)\s*[)）])?$/i;
const PRIVATE_ACCOUNT_FIELDS = new Set([
  'accountId', 'account_id', 'selectedAccountId', 'selected_account_id', 'matchedLocalAccountId',
  'accountEmail', 'account_email', 'email', 'accountName', 'account_name', 'accountNickname', 'account_nickname', 'ownerEmail',
]);
const ACCOUNT_OBJECT_MARKERS = new Set([
  'email', 'accountEmail', 'account_email', 'accountName', 'account_name',
  'accountNickname', 'account_nickname', 'ownerEmail',
]);
const ACCOUNT_EXTRA_KEYS = new Set(['id', 'name', 'nickname', 'displayName', 'label']);
const ENV_ID_FIELDS = new Set(['environmentId', 'environment_id', 'selectedEnvironmentId', 'selected_environment_id']);
const ENV_LABEL_FIELDS = new Set(['environmentLabel', 'environment_label', 'hostLabel', 'host_label', 'remoteHostLabel', 'remote_host_label']);
const OFFLINE_HOST_LIST_FIELDS = new Set(['offlineSshHosts', 'offline_ssh_hosts']);
const AVAILABLE_ENV_LIST_FIELDS = new Set(['availableEnvironments', 'available_environments']);
const MODEL_ID_FIELDS = new Set(['model', 'modelId', 'model_id', 'rawModel', 'raw_model']);
const MODEL_DISPLAY_FIELDS = new Set(['displayName', 'display_name']);
const SCOPE_OR_PATH_FIELDS = new Set([
  'scope', 'scanScopeDescription', 'scan_scope_description',
  'sourceId', 'source_id', 'dbFile', 'db_file', 'trajectoryId', 'trajectory_id', 'conversationId', 'conversation_id',
]);
const TECHNICAL_EXPORT_FIELDS = new Set([
  'timestamp', 'createdAt', 'created_at', 'timeLabel', 'period',
  'startDate', 'endDate', 'start_date', 'end_date', 'startUtc', 'endExclusiveUtc', 'cycleWindow',
  'snapshotId', 'snapshot_id', 'thinkingEffort', 'thinking_effort', 'pricingKey', 'pricing_key',
  'pricingStatus', 'pricingProvenance', 'availability', 'view_mode',
]);
const ACCOUNT_SENTINELS = new Set(['', 'all', 'unattributed', 'local']);
const ENV_SENTINELS = new Set(['', 'all', 'local', 'ssh']);
const REDACTED = '•••';

export interface UsageExportRedactionState {
  envAliases: Map<string, string>;
  envLabelAliases: Map<string, string>;
  customModelAliases: Map<string, number>;
}

export function createUsageExportRedactionState(): UsageExportRedactionState {
  return {
    envAliases: new Map(),
    envLabelAliases: new Map(),
    customModelAliases: new Map(),
  };
}

function scrubScopeOrPathText(raw: string, mask: (text: string) => string): string {
  return mask(raw).replace(PATH_OR_PRIVATE_HOST_RE, REDACTED);
}

function redactExportEnvironmentId(raw: string, state: UsageExportRedactionState): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (ENV_SENTINELS.has(lower)) return lower || trimmed;
  const existing = state.envAliases.get(lower);
  if (existing) return existing;
  const next = `ssh-${state.envAliases.size + 1}`;
  state.envAliases.set(lower, next);
  return next;
}

function redactExportEnvironmentLabel(raw: string, state: UsageExportRedactionState, linkedEnvId?: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed) return trimmed;
  if (lower === 'local' || trimmed === '本机' || trimmed === 'Local') return 'local';
  if (lower === 'all') return 'all';
  if (linkedEnvId && !ENV_SENTINELS.has(linkedEnvId.trim().toLowerCase())) {
    const safeEnv = redactExportEnvironmentId(linkedEnvId, state);
    if (safeEnv.startsWith('ssh-')) return `SSH Remote ${safeEnv.slice(4)}`;
  }
  const existing = state.envLabelAliases.get(lower);
  if (existing) return existing;
  const next = `SSH Remote ${state.envLabelAliases.size + 1}`;
  state.envLabelAliases.set(lower, next);
  return next;
}

function isSafePublicExportModel(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('~') || trimmed.includes(':') || trimmed.includes('@')) {
    return false;
  }
  if (EMAIL_TEST_RE.test(trimmed)) return false;
  if (PATH_OR_PRIVATE_HOST_TEST_RE.test(trimmed)) return false;
  return PUBLIC_EXPORT_MODEL_RE.test(trimmed);
}

function customModelOrdinal(raw: string, state: UsageExportRedactionState): number {
  const key = raw.trim().toLowerCase();
  const existing = state.customModelAliases.get(key);
  if (existing !== undefined) return existing;
  const next = state.customModelAliases.size + 1;
  state.customModelAliases.set(key, next);
  return next;
}

function redactExportModelId(raw: string, mask: (text: string) => string, state: UsageExportRedactionState): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (mask(trimmed) !== trimmed || !isSafePublicExportModel(trimmed)) {
    return `custom-model-${customModelOrdinal(trimmed, state)}`;
  }
  return trimmed;
}

function redactExportModelDisplayName(raw: string, mask: (text: string) => string, state: UsageExportRedactionState): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (mask(trimmed) !== trimmed || !isSafePublicExportModel(trimmed)) {
    return `Custom Model ${customModelOrdinal(trimmed, state)}`;
  }
  return trimmed;
}

function redactAccount(raw: string): string {
  return ACCOUNT_SENTINELS.has(raw) ? raw : REDACTED;
}

export function createUsageExportMask(accounts: readonly object[], accountId: string): (text: string) => string {
  const keys = ['id', 'email', 'name', 'label', 'accountId', 'accountEmail', 'accountName', 'displayName', 'nickname', 'account_id', 'account_email', 'account_name'];
  const values = accounts.flatMap((account) => {
    const rec = account as Record<string, unknown>;
    const typeLower = typeof rec.type === 'string' ? rec.type.trim().toLowerCase() : '';
    const idLower = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
    if (typeLower === 'all' || idLower === 'all') return [];
    return keys.map((key) => rec[key]);
  });
  const tokens = [...new Set([accountId, ...values].filter((value): value is string => typeof value === 'string').map((value) => value.trim()))]
    .filter((value) => {
      if (ACCOUNT_SENTINELS.has(value.toLowerCase())) return false;
      const isAscii = /^[\x00-\x7F]+$/.test(value);
      return isAscii ? value.length >= 3 : value.length >= 2;
    })
    .sort((a, b) => b.length - a.length)
    .map((value) => {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return /^[A-Za-z0-9._-]+$/.test(value) ? `(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])` : escaped;
    });
  const pattern = new RegExp([EMAIL_PATTERN_SRC, ...tokens].join('|'), 'gi');
  return (text) => text.replace(pattern, REDACTED);
}

export function redactUsageExport<T>(
  value: T,
  maskText?: (text: string) => string,
  state?: UsageExportRedactionState,
): T {
  if (!maskText) return value;
  const mask = maskText;
  const aliasState = state ?? createUsageExportRedactionState();
  function redact(item: unknown, inAvailableAccounts = false, inAvailableEnvironments = false): unknown {
    if (typeof item === 'string') return scrubScopeOrPathText(item, mask);
    if (Array.isArray(item)) return item.map((entry) => redact(entry, inAvailableAccounts, inAvailableEnvironments));
    if (item && typeof item === 'object') {
      const fields = Object.entries(item);
      const record = item as Record<string, unknown>;
      const typeLower = typeof record.type === 'string' ? record.type.trim().toLowerCase() : '';
      const hasEventOrModelFields = fields.some(([key]) => (
        MODEL_ID_FIELDS.has(key) ||
        key === 'total_tokens' ||
        key === 'totalTokens' ||
        key === 'timestamp' ||
        key === 'created_at' ||
        key === 'createdAt'
      ));
      const isAccountObject =
        typeLower === 'account' ||
        (inAvailableAccounts && typeLower !== 'all') ||
        (!hasEventOrModelFields && fields.some(([key]) => ACCOUNT_OBJECT_MARKERS.has(key)));
      const rowEnvId = typeof record.environmentId === 'string'
        ? record.environmentId
        : typeof record.environment_id === 'string'
          ? record.environment_id
          : typeof record.id === 'string'
            ? record.id
            : undefined;
      const isEnvObject = inAvailableEnvironments || (typeof record.kind === 'string' && record.kind.toLowerCase() === 'ssh');
      return Object.fromEntries(fields.map(([key, field]) => {
        const nextInAccounts = key === 'availableAccounts' || key === 'available_accounts';
        const nextInEnvs = AVAILABLE_ENV_LIST_FIELDS.has(key);
        let mapped: unknown;
        if (typeof field === 'string' && (PRIVATE_ACCOUNT_FIELDS.has(key) || (isAccountObject && ACCOUNT_EXTRA_KEYS.has(key)))) {
          mapped = redactAccount(field);
        } else if (key === 'query' && typeof field === 'string' && field) {
          mapped = REDACTED;
        } else if (typeof field === 'string' && (ENV_ID_FIELDS.has(key) || (isEnvObject && key === 'id'))) {
          mapped = redactExportEnvironmentId(field, aliasState);
        } else if (typeof field === 'string' && (ENV_LABEL_FIELDS.has(key) || (isEnvObject && key === 'label'))) {
          mapped = redactExportEnvironmentLabel(field, aliasState, rowEnvId);
        } else if (Array.isArray(field) && OFFLINE_HOST_LIST_FIELDS.has(key)) {
          mapped = field.map((entry) =>
            typeof entry === 'string' ? redactExportEnvironmentLabel(entry, aliasState) : redact(entry, false, false),
          );
        } else if (typeof field === 'string' && !isAccountObject && MODEL_ID_FIELDS.has(key)) {
          mapped = redactExportModelId(field, mask, aliasState);
        } else if (typeof field === 'string' && !isAccountObject && MODEL_DISPLAY_FIELDS.has(key)) {
          mapped = redactExportModelDisplayName(field, mask, aliasState);
        } else if (typeof field === 'string' && SCOPE_OR_PATH_FIELDS.has(key)) {
          mapped = scrubScopeOrPathText(field, mask);
        } else if (typeof field === 'string' && TECHNICAL_EXPORT_FIELDS.has(key)) {
          mapped = field.replace(EMAIL_ONLY_RE, REDACTED);
        } else {
          mapped = redact(field, nextInAccounts, nextInEnvs);
        }
        return [key, mapped];
      }));
    }
    return item;
  }
  return redact(value, false, false) as T;
}

/** RFC 4180 escaping with spreadsheet formula-injection neutralization for text cells. */
export function escapeCsvCell(raw: string | number | null | undefined, numeric = false): string {
  let value = raw === null || raw === undefined ? '' : String(raw);
  if (!numeric) {
    const trimmed = value.replace(LEADING_WS_RE, '');
    if (FORMULA_RAW_CONTROL_RE.test(value) || (trimmed.length > 0 && FORMULA_PREFIX_RE.test(trimmed))) {
      value = `'${value}`;
    }
  }
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function formatDecimal(value: unknown, places: number): string {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(num)) return '';
  return num.toFixed(places);
}

function intField(obj: Record<string, unknown> | undefined, keys: string[]): number {
  if (!obj) return 0;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) return Math.round(n);
    }
  }
  return 0;
}

function strField(obj: Record<string, unknown> | undefined, keys: string[]): string {
  if (!obj) return '';
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return '';
}

function numFieldOpt(obj: Record<string, unknown> | undefined, keys: string[]): number | null {
  if (!obj) return null;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

export function buildUsageSummaryCsv(params: {
  report: UsageSummaryReply;
  period: string;
  startDate: string;
  endDate: string;
  startSec?: number;
  endExclusiveSec?: number;
  cycleWindow?: '5h' | 'weekly';
  environmentId: string;
  accountId: string;
  effortSplit: boolean;
  maskAccountText?: (value: string) => string;
}): string {
  const { period, startDate, endDate, startSec, endExclusiveSec, cycleWindow, accountId, effortSplit, maskAccountText } = params;
  const periodCell = formatExactPeriodCsvCell({ period, startSec, endExclusiveSec, cycleWindow });
  const aliasState = maskAccountText ? createUsageExportRedactionState() : undefined;
  const report = redactUsageExport(params.report, maskAccountText, aliasState);
  const environmentId = aliasState ? redactExportEnvironmentId(params.environmentId, aliasState) : params.environmentId;
  const summary = (report.summary ?? {}) as unknown as Record<string, unknown>;
  const reportRec = report as unknown as Record<string, unknown>;
  const rawByEffort: ModelUsageRaw[] = Array.isArray(report.byModelEffort)
    ? report.byModelEffort
    : Array.isArray(report.by_model_effort)
      ? report.by_model_effort
      : [];
  const rawFolded: ModelUsageRaw[] = Array.isArray(report.byModel)
    ? report.byModel
    : Array.isArray(report.models)
      ? report.models
      : [];
  const useEffort = effortSplit && rawByEffort.length > 0;
  const rows = useEffort ? rawByEffort : rawFolded;
  const viewMode = useEffort ? 'by_effort' : 'folded';
  const safeAccount = maskAccountText ? redactAccount(accountId) : accountId;

  const header = [
    'period',
    'start_date',
    'end_date',
    'environment_id',
    'account_id',
    'view_mode',
    'model_id',
    'model_name',
    'thinking_effort',
    'requests',
    'input_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'output_tokens',
    'total_tokens',
    'cache_hit_rate_pct',
    'output_tok_per_sec',
    'estimated_usd',
    'pricing_status',
  ].join(',');

  const lines: string[] = [header];
  for (const item of rows) {
    const rec = item as unknown as Record<string, unknown>;
    const modelId = strField(rec, ['modelId', 'model_id', 'model']);
    const modelName = strField(rec, ['displayName', 'display_name', 'model']) || modelId;
    const effort = strField(rec, ['thinkingEffort', 'thinking_effort']);
    const requests = intField(rec, ['requestCount', 'request_count', 'requests', 'count']);
    const inputTokens = intField(rec, ['promptTokens', 'input_tokens', 'inputTokens']);
    const cacheRead = intField(rec, ['cachedTokens', 'cached_tokens', 'cacheReadTokens', 'cache_read_tokens']);
    const cacheWrite = intField(rec, ['cacheWriteTokens', 'cache_write_tokens']);
    const outputTokens = intField(rec, ['candidatesTokens', 'output_tokens', 'outputTokens']);
    const totalTokens = intField(rec, ['totalTokens', 'total_tokens']);
    const hitDenom = inputTokens + cacheRead + cacheWrite;
    const hitRate = hitDenom > 0 ? (cacheRead * 100) / hitDenom : null;
    const tps = numFieldOpt(rec, ['avgOutputTps', 'avg_output_tps', 'outputTps', 'output_tps', 'medianOutputTps', 'median_output_tps']);
    const usd = numFieldOpt(rec, ['estimatedUsd', 'estimated_usd']);
    let pricingStatus = strField(rec, ['pricingStatus', 'pricing_status']);
    if (!pricingStatus) {
      if (rec.partiallyPriced === true) pricingStatus = 'partial';
      else if (rec.priced === false) pricingStatus = 'unpriced';
      else if (rec.priced === true) pricingStatus = 'priced';
    }

    lines.push(
      [
        escapeCsvCell(periodCell),
        escapeCsvCell(startDate),
        escapeCsvCell(endDate),
        escapeCsvCell(environmentId),
        escapeCsvCell(safeAccount),
        escapeCsvCell(viewMode),
        escapeCsvCell(modelId),
        escapeCsvCell(modelName),
        escapeCsvCell(effort),
        escapeCsvCell(requests, true),
        escapeCsvCell(inputTokens, true),
        escapeCsvCell(cacheRead, true),
        escapeCsvCell(cacheWrite, true),
        escapeCsvCell(outputTokens, true),
        escapeCsvCell(totalTokens, true),
        escapeCsvCell(formatDecimal(hitRate, 1), true),
        escapeCsvCell(formatDecimal(tps, 1), true),
        escapeCsvCell(formatDecimal(usd, 6), true),
        escapeCsvCell(pricingStatus),
      ].join(','),
    );
  }

  const totalRequests = intField(summary, ['requestCount', 'request_count', 'requests', 'totalRequests', 'total_requests']);
  const totalInput = intField(summary, ['promptTokens', 'input_tokens', 'inputTokens']);
  const totalCacheRead = intField(summary, ['cachedTokens', 'cached_tokens', 'cacheReadTokens', 'cache_read_tokens']);
  const totalCacheWrite = intField(summary, ['cacheWriteTokens', 'cache_write_tokens']);
  const totalOutput = intField(summary, ['candidatesTokens', 'output_tokens', 'outputTokens']);
  const totalAll = intField(summary, ['totalTokens', 'total_tokens']);
  const totalHitDenom = totalInput + totalCacheRead + totalCacheWrite;
  const totalHitRate = totalHitDenom > 0 ? (totalCacheRead * 100) / totalHitDenom : null;
  const totalTps =
    numFieldOpt(summary, ['avgOutputTps', 'avg_output_tps', 'outputTps', 'output_tps', 'medianOutputTps', 'median_output_tps']) ??
    numFieldOpt(reportRec, ['avgOutputTps', 'avg_output_tps', 'medianOutputTps', 'median_output_tps']);
  const totalUsd = numFieldOpt(summary, ['estimatedUsd', 'estimated_usd']);
  const totalStatus = strField(summary, ['availability']);

  lines.push(
    [
      escapeCsvCell(periodCell),
      escapeCsvCell(startDate),
      escapeCsvCell(endDate),
      escapeCsvCell(environmentId),
      escapeCsvCell(safeAccount),
      escapeCsvCell(viewMode),
      escapeCsvCell('TOTAL'),
      escapeCsvCell('TOTAL'),
      escapeCsvCell(''),
      escapeCsvCell(totalRequests, true),
      escapeCsvCell(totalInput, true),
      escapeCsvCell(totalCacheRead, true),
      escapeCsvCell(totalCacheWrite, true),
      escapeCsvCell(totalOutput, true),
      escapeCsvCell(totalAll, true),
      escapeCsvCell(formatDecimal(totalHitRate, 1), true),
      escapeCsvCell(formatDecimal(totalTps, 1), true),
      escapeCsvCell(formatDecimal(totalUsd, 6), true),
      escapeCsvCell(totalStatus),
    ].join(','),
  );

  return `${UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export const USAGE_EVENTS_CSV_BOM = UTF8_BOM;

export const USAGE_EVENTS_CSV_HEADER = [
  'timestamp',
  'period',
  'environment_id',
  'environment_label',
  'account_id',
  'model_id',
  'model_name',
  'thinking_effort',
  'input_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'output_tokens',
  'total_tokens',
  'output_tok_per_sec',
  'estimated_usd',
  'pricing_status',
  'trajectory_id',
].join(',');

export function inferCycleWindow(startSec?: number, endExclusiveSec?: number): '5h' | 'weekly' | undefined {
  if (typeof startSec !== 'number' || typeof endExclusiveSec !== 'number' || !Number.isFinite(startSec) || !Number.isFinite(endExclusiveSec) || endExclusiveSec <= startSec) {
    return undefined;
  }
  const span = endExclusiveSec - startSec;
  if (Math.abs(span - 5 * 3600) <= 60) return '5h';
  if (Math.abs(span - 7 * 86400) <= 3600) return 'weekly';
  return undefined;
}

export function formatExactPeriodCsvCell(params: {
  period: string;
  startSec?: number;
  endExclusiveSec?: number;
  cycleWindow?: '5h' | 'weekly';
}): string {
  const { period, startSec, endExclusiveSec, cycleWindow } = params;
  if (
    period === 'custom' &&
    typeof startSec === 'number' &&
    typeof endExclusiveSec === 'number' &&
    Number.isFinite(startSec) &&
    Number.isFinite(endExclusiveSec) &&
    endExclusiveSec > startSec
  ) {
    const startUtc = new Date(startSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const endUtc = new Date(endExclusiveSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const win = cycleWindow ?? inferCycleWindow(startSec, endExclusiveSec);
    return win ? `custom:${startUtc}..${endUtc}|${win}` : `custom:${startUtc}..${endUtc}`;
  }
  return period;
}

export function formatUsageEventCsvRow(params: {
  row: UsageEventRow;
  period: string;
  environmentId: string;
  accountId: string;
  maskAccountText?: (value: string) => string;
  redactionState?: UsageExportRedactionState;
  startSec?: number;
  endExclusiveSec?: number;
  cycleWindow?: '5h' | 'weekly';
}): string {
  const { period, accountId, maskAccountText, redactionState, startSec, endExclusiveSec, cycleWindow } = params;
  const aliasState = maskAccountText ? (redactionState ?? createUsageExportRedactionState()) : undefined;
  const effectivePeriod = formatExactPeriodCsvCell({ period, startSec, endExclusiveSec, cycleWindow });
  const rec = params.row as unknown as Record<string, unknown>;
  let ts = strField(rec, ['timestamp', 'createdAt', 'created_at', 'timeLabel']);
  if (!ts) {
    const rawTs = numFieldOpt(rec, ['timestamp', 'timestamp_seconds', 'timestampMs', 'timestamp_ms', 'createdAtMs', 'created_at_ms', 'time']);
    if (rawTs !== null && rawTs > 0) {
      const epochMs = rawTs > 1e11 ? rawTs : rawTs * 1000;
      ts = new Date(epochMs).toISOString();
    }
  }
  if (ts && maskAccountText) {
    ts = ts.replace(EMAIL_ONLY_RE, REDACTED);
  }
  const rawRowEnv = strField(rec, ['environmentId', 'environment_id']);
  const effectiveRawEnv = rawRowEnv || params.environmentId;
  const rowEnv = aliasState ? redactExportEnvironmentId(effectiveRawEnv, aliasState) : effectiveRawEnv;
  const rawEnvLabel = strField(rec, ['environmentLabel', 'environment_label', 'hostLabel', 'host_label', 'remoteHostLabel', 'remote_host_label']);
  const rowEnvLabel = rawEnvLabel && aliasState ? redactExportEnvironmentLabel(rawEnvLabel, aliasState, effectiveRawEnv) : rawEnvLabel;
  const rawAcc = strField(rec, ['accountEmail', 'account_email', 'accountId', 'account_id']) || accountId;
  const safeAcc = maskAccountText ? redactAccount(rawAcc) : rawAcc;
  const rawModelId = strField(rec, ['modelId', 'model_id', 'model', 'rawModel', 'raw_model']);
  const modelId = rawModelId && maskAccountText && aliasState ? redactExportModelId(rawModelId, maskAccountText, aliasState) : rawModelId;
  const rawModelName = strField(rec, ['displayName', 'display_name', 'model']);
  const modelName = rawModelName
    ? (maskAccountText && aliasState ? redactExportModelDisplayName(rawModelName, maskAccountText, aliasState) : rawModelName)
    : modelId;
  const rawEffort = strField(rec, ['thinkingEffort', 'thinking_effort']);
  const effort = rawEffort && maskAccountText ? rawEffort.replace(EMAIL_ONLY_RE, REDACTED) : rawEffort;
  const inputTokens = intField(rec, ['inputTokens', 'input_tokens', 'promptTokens']);
  const cacheRead = intField(rec, ['cachedTokens', 'cached_tokens', 'cacheReadTokens', 'cache_read_tokens']);
  const cacheWrite = intField(rec, ['cacheWriteTokens', 'cache_write_tokens']);
  const outputTokens = intField(rec, ['outputTokens', 'output_tokens', 'candidatesTokens']);
  const totalTokens = intField(rec, ['totalTokens', 'total_tokens']);
  const tps = numFieldOpt(rec, ['outputTps', 'output_tps', 'tokensPerSecond', 'tokens_per_second']);
  const usd = numFieldOpt(rec, ['estimatedUsd', 'estimated_usd', 'costUsd', 'cost_usd']);
  let pricingStatus = strField(rec, ['pricingStatus', 'pricing_status']);
  if (!pricingStatus) {
    if (rec.priced === false) pricingStatus = 'unpriced';
    else if (rec.priced === true) pricingStatus = 'priced';
  }
  if (pricingStatus && maskAccountText) {
    pricingStatus = scrubScopeOrPathText(pricingStatus, maskAccountText);
  }
  const rawTrajectoryId = strField(rec, ['trajectoryId', 'trajectory_id', 'conversationId', 'conversation_id', 'id']);
  const trajectoryId = rawTrajectoryId && maskAccountText ? scrubScopeOrPathText(rawTrajectoryId, maskAccountText) : rawTrajectoryId;

  return [
    escapeCsvCell(ts),
    escapeCsvCell(effectivePeriod),
    escapeCsvCell(rowEnv),
    escapeCsvCell(rowEnvLabel),
    escapeCsvCell(safeAcc),
    escapeCsvCell(modelId),
    escapeCsvCell(modelName),
    escapeCsvCell(effort),
    escapeCsvCell(inputTokens, true),
    escapeCsvCell(cacheRead, true),
    escapeCsvCell(cacheWrite, true),
    escapeCsvCell(outputTokens, true),
    escapeCsvCell(totalTokens, true),
    escapeCsvCell(formatDecimal(tps, 1), true),
    escapeCsvCell(formatDecimal(usd, 6), true),
    escapeCsvCell(pricingStatus),
    escapeCsvCell(trajectoryId),
  ].join(',');
}

export function formatUsageEventsCsvChunk(params: {
  rows: UsageEventRow[];
  period: string;
  environmentId: string;
  accountId: string;
  maskAccountText?: (value: string) => string;
  redactionState?: UsageExportRedactionState;
  startSec?: number;
  endExclusiveSec?: number;
  cycleWindow?: '5h' | 'weekly';
}): string {
  const { rows, period, environmentId, accountId, maskAccountText, redactionState, startSec, endExclusiveSec, cycleWindow } = params;
  if (rows.length === 0) return '';
  const aliasState = maskAccountText ? (redactionState ?? createUsageExportRedactionState()) : undefined;
  const lines: string[] = [];
  for (const row of rows) {
    lines.push(
      formatUsageEventCsvRow({
        row,
        period,
        environmentId,
        accountId,
        maskAccountText,
        redactionState: aliasState,
        startSec,
        endExclusiveSec,
        cycleWindow,
      }),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function buildUsageEventsCsv(params: {
  rows: UsageEventRow[];
  period: string;
  environmentId: string;
  accountId: string;
  maskAccountText?: (value: string) => string;
}): string {
  const body = formatUsageEventsCsvChunk(params);
  return `${UTF8_BOM}${USAGE_EVENTS_CSV_HEADER}\r\n${body}`;
}
