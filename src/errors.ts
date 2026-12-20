import { sanitizeError } from './files.js';
import { bt } from './i18n.js';

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const POSIX_USER_PATH_PATTERN = /\/(?:Users|home|private|var|tmp|Volumes)\/[^\s'"`,;)]+/g;
const WIN_USER_PATH_PATTERN = /[A-Za-z]:\\(?:Users|ProgramData|Windows\\Temp)\\[^\s'"`,;)]+/gi;

export interface RedactLocalErrorTextOptions {
  /** 额外需要脱敏的敏感值（如 token/密钥）。 */
  secrets?: (string | undefined | null)[];
  /** 脱敏后替换本机路径的占位符（如本地化路径词条或 `<path>`）。 */
  pathToken: string;
  /** 最大保留长度，默认 200。 */
  maxLength?: number;
  /** 超长截断时是否追加 `...`，默认 false。 */
  ellipsis?: boolean;
  /** 归一化后为空串时的回退文案。 */
  fallback?: string;
}

/**
 * 统一的本地错误文本脱敏通道：剥离凭据/代理账密、裸邮箱、本机用户路径并折叠空白与截断。
 */
export function redactLocalErrorText(raw: string, options: RedactLocalErrorTextOptions): string {
  const maxLength = options.maxLength ?? 200;
  const cleaned = sanitizeError(raw, options.secrets)
    .replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
    .replace(POSIX_USER_PATH_PATTERN, options.pathToken)
    .replace(WIN_USER_PATH_PATTERN, options.pathToken)
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return options.fallback ?? '';
  if (cleaned.length <= maxLength) return cleaned;
  return options.ellipsis ? `${cleaned.slice(0, maxLength)}...` : cleaned.slice(0, maxLength);
}

/**
 * 脱敏错误消息（剥离凭据、代理账密、裸邮箱与本机用户路径并截断），供各业务层与 IPC 共享。
 */
export function sanitizeErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return bt('common.action_incomplete');
  return redactLocalErrorText(err.message || '', {
    pathToken: bt('common.path_token'),
    maxLength: 200,
    ellipsis: false,
  });
}
