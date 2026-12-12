import { sanitizeError } from '../files.js';
import { bt } from '../i18n.js';

export function cliOption(argv: string[], name: string, fallback: string): string;
export function cliOption(argv: string[], name: string, fallback?: undefined): string | undefined;
export function cliOption(argv: string[], name: string, fallback?: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (typeof value !== 'string' || value.trim() === '' || /^--[a-z][a-z0-9-]*$/i.test(value)) {
    throw new Error(`Missing value for CLI option ${name}`);
  }
  return value;
}

export function sanitizeErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return bt('common.action_incomplete');
  const msg = err.message || '';
  const redacted = sanitizeError(msg);
  const sanitized = redacted
    .replace(/\/(?:Users|private|var|tmp|Volumes)\/[^\s'"]+/g, bt('common.path_token'))
    .replace(/[A-Za-z]:\\(?:Users|ProgramData|Windows\\Temp)\\[^\s'"]+/gi, bt('common.path_token'));
  return sanitized.slice(0, 200);
}

export function formatResetTime(resetTime: number | null | undefined): string {
  if (!resetTime) return '';
  const tsMs = typeof resetTime === 'number' && resetTime < 1e11 ? resetTime * 1000 : Number(resetTime);
  const date = new Date(tsMs);
  return !isNaN(date.getTime())
    ? `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    : String(resetTime);
}
