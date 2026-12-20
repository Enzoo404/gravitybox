import { redactLocalErrorText } from './errors.js';

export interface WarnThrottledOptions {
  /** 同一 (scope, detail, code) 的节流时间窗（毫秒），默认 60 秒。 */
  windowMs?: number;
  /** 是否忽略预期的文件/目录不存在错误（ENOENT / ENOTDIR）。 */
  ignoreMissing?: boolean;
  /** 额外需要脱敏的敏感值（如 token/密钥）。 */
  secrets?: (string | undefined | null)[];
  /** 可选自定义时钟（仅测试注入）。 */
  nowMs?: number;
}

interface ThrottleBucket {
  lastLoggedAt: number;
  suppressed: number;
}

const DEFAULT_WINDOW_MS = 60_000;
const MAX_THROTTLE_BUCKETS = 256;

const throttleBuckets = new Map<string, ThrottleBucket>();

export function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) return code.trim().slice(0, 48);
    if (typeof code === 'number' && Number.isFinite(code)) return String(code);
    const errstr = (error as { errstr?: unknown }).errstr;
    if (typeof errstr === 'string' && errstr.trim()) return errstr.trim().slice(0, 48);
  }
  if (error instanceof Error && error.name && error.name !== 'Error') {
    return error.name.slice(0, 48);
  }
  return 'ERR';
}

export function isExpectedMissingError(error: unknown): boolean {
  const code = extractErrorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function formatSanitizedDiagError(
  error: unknown,
  secrets: (string | undefined | null)[] = [],
): { code: string; message: string } {
  const code = extractErrorCode(error);
  const raw =
    error instanceof Error
      ? error.message || error.name || 'unknown error'
      : typeof error === 'string'
        ? error
        : 'unknown error';
  const message = redactLocalErrorText(raw, {
    secrets,
    pathToken: '<path>',
    maxLength: 200,
    ellipsis: true,
    fallback: 'unknown error',
  });
  return { code, message };
}

/**
 * 面向关键路径静默异常分支的节流脱敏告警：
 * - 自动剥离 API Key / Token / JWT / 代理账密 / 邮箱 / 本机用户路径；
 * - 按 (scope, detail, code) 做滑动窗口去重，防止后台循环刷屏；
 * - 窗口再次放行时带出期间抑制次数 (+N suppressed)。
 */
export function warnThrottled(
  scope: string,
  detail: string,
  error: unknown,
  options: WarnThrottledOptions = {},
): boolean {
  if (options.ignoreMissing && isExpectedMissingError(error)) {
    return false;
  }
  const { code, message } = formatSanitizedDiagError(error, options.secrets);
  const windowMs = Math.max(0, options.windowMs ?? DEFAULT_WINDOW_MS);
  const now = options.nowMs ?? Date.now();
  const key = `${scope}|${detail}|${code}`;
  const existing = throttleBuckets.get(key);
  let suppressed = 0;

  if (existing && windowMs > 0 && now - existing.lastLoggedAt < windowMs) {
    existing.suppressed += 1;
    return false;
  }
  if (existing) {
    suppressed = existing.suppressed;
    throttleBuckets.delete(key);
  } else if (throttleBuckets.size >= MAX_THROTTLE_BUCKETS) {
    const oldestKey = throttleBuckets.keys().next().value;
    if (oldestKey !== undefined) throttleBuckets.delete(oldestKey);
  }
  throttleBuckets.set(key, { lastLoggedAt: now, suppressed: 0 });

  const suffix = suppressed > 0 ? ` (+${suppressed} suppressed)` : '';
  console.warn(`[GravityBox:diag][${scope}] ${detail} (${code}): ${message}${suffix}`);
  return true;
}

export function resetDiagLogThrottleForTest(): void {
  throttleBuckets.clear();
}
