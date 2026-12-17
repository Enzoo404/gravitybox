import { sanitizeError } from './files.js';
import { bt } from './i18n.js';

/**
 * 脱敏错误消息（剥离凭据、代理账密与本机用户路径并截断），供各业务层与 IPC 共享。
 */
export function sanitizeErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return bt('common.action_incomplete');
  const msg = err.message || '';
  const redacted = sanitizeError(msg);
  const sanitized = redacted
    .replace(/\/(?:Users|home|private|var|tmp|Volumes)\/[^\s'"]+/g, bt('common.path_token'))
    .replace(/[A-Za-z]:\\(?:Users|ProgramData|Windows\\Temp)\\[^\s'"]+/gi, bt('common.path_token'));
  return sanitized.slice(0, 200);
}
