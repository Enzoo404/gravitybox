import type { DailyTrendRaw, TrendBarPoint } from './types';
import { translate, type ResolvedLocale } from './i18n';
export * from './format-models';

const INT_FORMATTERS: Record<ResolvedLocale, Intl.NumberFormat> = {
  'zh-Hans': new Intl.NumberFormat('zh-CN'),
  en: new Intl.NumberFormat('en-US'),
};
const USD_LARGE_FORMATTER = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatInteger(value: number, locale: ResolvedLocale): string {
  const n = Number.isFinite(value) ? Math.round(value) : 0;
  return (INT_FORMATTERS[locale] ?? INT_FORMATTERS['zh-Hans']).format(n);
}

export function formatCompactTokens(count: number, locale: ResolvedLocale, formatSmallWithLocale = false): string {
  const value = Math.max(0, Math.round(Number.isFinite(count) ? count : 0));
  if (value < 1000) {
    return formatSmallWithLocale ? formatInteger(value, locale) : String(value);
  }
  const scale = Math.pow(10, Math.floor(Math.log10(value)) - 2);
  const rounded = Math.round(value / scale) * scale;
  const divisor = rounded >= 1e9 ? 1e9 : rounded >= 1e6 ? 1e6 : 1e3;
  const unit = divisor === 1e9 ? 'B' : divisor === 1e6 ? 'M' : 'K';
  const scaled = rounded / divisor;
  const decimals = Math.max(0, 2 - Math.floor(Math.log10(scaled)));
  let num = scaled.toFixed(decimals);
  if (num.includes('.')) {
    num = num.replace(/0+$/, '').replace(/\.$/, '');
  }
  return num + unit;
}

export function formatCompactCount(
  count: number,
  locale: ResolvedLocale,
  compactThreshold = 10_000,
): string {
  const value = Math.max(0, Math.round(Number.isFinite(count) ? count : 0));
  if (value < Math.max(1000, compactThreshold)) {
    return formatInteger(value, locale);
  }
  return formatCompactTokens(value, locale);
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0.00';
  if (value < 0.001) return '<$0.001';
  if (value < 0.01) return `$${value.toFixed(3)}`;
  if (value >= 1000) {
    return '$' + USD_LARGE_FORMATTER.format(value);
  }
  return `$${value.toFixed(2)}`;
}

export function formatCompactUsd(value: number): string {
  if (!Number.isFinite(value) || value < 1000) {
    return formatUsd(value);
  }
  const scale = Math.pow(10, Math.floor(Math.log10(value)) - 2);
  const rounded = Math.round(value / scale) * scale;
  const divisor = rounded >= 1e9 ? 1e9 : rounded >= 1e6 ? 1e6 : 1e3;
  const unit = divisor === 1e9 ? 'B' : divisor === 1e6 ? 'M' : 'K';
  const scaled = rounded / divisor;
  const decimals = Math.max(0, 2 - Math.floor(Math.log10(scaled)));
  let num = scaled.toFixed(decimals);
  if (num.includes('.')) {
    num = num.replace(/0+$/, '').replace(/\.$/, '');
  }
  return `$${num}${unit}`;
}

export function formatBytes(bytes: number): string {
  const b = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (b === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = b;
  let idx = 0;
  while (val >= 1000 && idx < units.length - 1) {
    val /= 1000;
    idx++;
  }
  const decimals = idx === 0 ? 0 : val >= 100 ? 0 : val >= 10 ? 1 : 2;
  const s = val.toFixed(decimals).replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1');
  return `${s} ${units[idx]}`;
}

export function formatShortDateTime(timestampSecOrMs: number | Date): string {
  if (typeof timestampSecOrMs === 'number' && (!Number.isFinite(timestampSecOrMs) || timestampSecOrMs <= 0)) {
    return '';
  }
  const d = timestampSecOrMs instanceof Date
    ? timestampSecOrMs
    : new Date(timestampSecOrMs < 1e11 ? timestampSecOrMs * 1000 : timestampSecOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

export function formatFullDateTime(timestampSecOrMs: number | Date): string {
  if (typeof timestampSecOrMs === 'number' && (!Number.isFinite(timestampSecOrMs) || timestampSecOrMs <= 0)) {
    return '';
  }
  const d = timestampSecOrMs instanceof Date
    ? timestampSecOrMs
    : new Date(timestampSecOrMs < 1e11 ? timestampSecOrMs * 1000 : timestampSecOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const sec = String(d.getSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${sec}`;
}

export function bucketDailyTrends(
  daily: DailyTrendRaw[],
  metric: 'tokens' | 'requests' | 'cost',
): TrendBarPoint[] {
  const valOf = (d: DailyTrendRaw): number =>
    metric === 'requests'
      ? Number(d.requestCount ?? d.request_count ?? 0) || 0
      : metric === 'cost'
      ? Number(d.estimatedUsd ?? d.estimated_usd ?? 0) || 0
      : Number(d.totalTokens ?? d.total_tokens ?? 0) || 0;

  if (daily.length > 270) {
    const map = new Map<string, number>();
    const order: string[] = [];
    for (const d of daily) {
      const monthKey = d.date.slice(0, 7);
      if (!map.has(monthKey)) order.push(monthKey);
      map.set(monthKey, (map.get(monthKey) ?? 0) + valOf(d));
    }
    return order.map((m) => ({
      label: m.length >= 7 ? m.slice(2) : m,
      tooltipLabel: m,
      value: map.get(m) ?? 0,
    }));
  }

  if (daily.length > 60) {
    const buckets = new Map<string, { firstShort: string; lastShort: string; value: number }>();
    const order: string[] = [];
    const isoWeekKey = (dateStr: string): string => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
      if (!m) return dateStr;
      const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      const dayNum = dt.getUTCDay() || 7;
      dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
      const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
      const weekNo = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
      return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
    };
    for (const item of daily) {
      const shortDate = item.date.length >= 10 ? item.date.slice(5) : item.date;
      const key = isoWeekKey(item.date);
      const existing = buckets.get(key);
      if (existing) {
        existing.lastShort = shortDate;
        existing.value += valOf(item);
      } else {
        order.push(key);
        buckets.set(key, { firstShort: shortDate, lastShort: shortDate, value: valOf(item) });
      }
    }
    return order.map((k) => {
      const b = buckets.get(k)!;
      return {
        label: b.firstShort,
        tooltipLabel: b.firstShort === b.lastShort ? b.firstShort : `${b.firstShort} ~ ${b.lastShort}`,
        value: b.value,
      };
    });
  }

  return daily.map((d) => ({
    label: d.date.length >= 10 ? d.date.slice(5) : d.date,
    tooltipLabel: d.date,
    value: valOf(d),
  }));
}

export function formatShortTime(timestampSecOrMs: number | Date): string {
  const d = timestampSecOrMs instanceof Date
    ? timestampSecOrMs
    : new Date(timestampSecOrMs < 1e11 ? timestampSecOrMs * 1000 : timestampSecOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${min}`;
}

export function maskLocalSegment(segment: string | undefined | null): string {
  const trimmed = (segment ?? '').trim();
  if (!trimmed) return '';
  const chars = Array.from(trimmed);
  if (chars.length === 1) return '•••';
  if (chars.length <= 3) return `${chars[0]}•••`;
  return `${chars[0]}${chars[1]}•••${chars[chars.length - 1]}`;
}

export function maskEmail(email: string | undefined | null): string {
  const trimmed = (email ?? '').trim();
  if (!trimmed) return '';
  const at = trimmed.indexOf('@');
  if (at <= 0) {
    return maskLocalSegment(trimmed);
  }
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const maskedLocal = maskLocalSegment(local);
  if (!domain) return `${maskedLocal}@•••`;
  const parts = domain.split('.').filter((p) => p.length > 0);
  let maskedDomain: string;
  if (parts.length >= 2) {
    const firstChars = Array.from(parts[0] ?? '');
    const tld = parts[parts.length - 1] ?? '';
    maskedDomain = `${firstChars[0] ?? '•'}•••.${tld}`;
  } else {
    const dChars = Array.from(domain);
    maskedDomain = dChars.length <= 1 ? '•' : `${dChars[0]}•••`;
  }
  return `${maskedLocal}@${maskedDomain}`;
}

export function maskDisplayName(name: string | undefined | null): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('@')) return maskEmail(trimmed);
  const chars = Array.from(trimmed);
  if (chars.length === 1) return '••••';
  return `${chars[0]}•••`;
}

export function displayAccountIdentity(
  name: string | undefined | null,
  email: string | undefined | null,
  locale: ResolvedLocale,
  masked: boolean,
): { name: string; email: string } {
  const cleanName = (name ?? '').trim();
  const cleanEmail = (email ?? '').trim();
  let resolvedName: string;
  if (cleanName) {
    resolvedName = masked ? maskDisplayName(cleanName) : cleanName;
  } else if (cleanEmail) {
    const at = cleanEmail.indexOf('@');
    const local = at > 0 ? cleanEmail.slice(0, at) : cleanEmail;
    resolvedName = masked ? maskLocalSegment(local) : local;
  } else {
    resolvedName = translate(locale, 'accounts.unnamed');
  }
  return {
    name: resolvedName,
    email: cleanEmail ? (masked ? maskEmail(cleanEmail) : cleanEmail) : '',
  };
}

export function formatAccountOptionLabel(
  opt: { label?: string; email?: string; name?: string | null; id: string },
  masked: boolean,
): string {
  const rawLabel = (opt.label ?? '').trim();
  const rawEmail = (opt.email ?? '').trim();
  const rawName = (opt.name ?? '').trim();
  if (!masked) {
    return rawLabel || rawEmail || rawName || opt.id;
  }
  if (rawName && rawEmail && rawName.toLowerCase() !== rawEmail.toLowerCase()) {
    return `${maskDisplayName(rawName)} (${maskEmail(rawEmail)})`;
  }
  if (rawEmail) return maskEmail(rawEmail);
  if (rawName) return maskDisplayName(rawName);
  if (rawLabel) {
    return rawLabel.includes('@') ? maskEmailsInText(rawLabel, [], true) : maskDisplayName(rawLabel);
  }
  return opt.id.includes('@') ? maskEmail(opt.id) : maskDisplayName(opt.id);
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function maskUserPathsInText(text: string | undefined | null): string {
  const raw = text ?? '';
  if (!raw) return raw;
  return raw
    .replace(/([A-Za-z]:\\Users\\)([^\\/\s"'<>()[\]{},;:]+)/gi, '$1***')
    .replace(/(\/(?:Users|home)\/)([^/\s"'<>()[\]{},;:]+)/g, '$1***');
}

export function maskKnownHostsInText(
  text: string | undefined | null,
  hostReplacements: Array<{ token: string; replacement: string }> = [],
  masked = true,
): string {
  const raw = text ?? '';
  if (!masked || !raw || hostReplacements.length === 0) return raw;
  const seen = new Set<string>();
  const unique = hostReplacements
    .map((item) => ({ token: item.token.trim(), replacement: item.replacement }))
    .filter((item) => {
      if (item.token.length < 2) return false;
      const lower = item.token.toLowerCase();
      if (lower === 'local' || lower === 'ssh' || lower.startsWith('ssh 环境 ') || lower.startsWith('ssh host ')) {
        return false;
      }
      if (seen.has(lower)) return false;
      seen.add(lower);
      return true;
    })
    .sort((a, b) => b.token.length - a.token.length);
  let output = raw;
  for (const item of unique) {
    const escaped = escapeRegExp(item.token);
    output = output.replace(
      new RegExp(`(?<![A-Za-z0-9._-])${escaped}(?![A-Za-z0-9._-])`, 'gi'),
      item.replacement,
    );
  }
  return output;
}

export function maskEmailsInText(
  text: string | undefined | null,
  knownEmails: Array<string | undefined | null> = [],
  masked = true,
): string {
  const raw = text ?? '';
  if (!masked || !raw) return raw;
  let output = raw;
  const uniqueKnown = Array.from(
    new Set(knownEmails.map((e) => (e ?? '').trim()).filter((e) => e.length > 0)),
  ).sort((a, b) => b.length - a.length);
  for (const email of uniqueKnown) {
    output = output.replace(new RegExp(escapeRegExp(email), 'gi'), maskEmail(email));
  }
  const emailMasked = output.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => maskEmail(m));
  return maskUserPathsInText(emailMasked);
}

export function normalizeTier(raw: string | undefined | null, locale: ResolvedLocale): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const upper = trimmed.toUpperCase();
  if (trimmed === '待确认' || upper === 'PENDING') {
    return translate(locale, 'overview.tier_pending');
  }
  const tokenized = trimmed.replace(/[_-]+/g, ' ');
  if (/\bULTRA\b/i.test(tokenized)) return 'ULTRA';
  if (/\bMAX\b/i.test(tokenized)) return 'MAX';
  if (/\bENTERPRISE\b/i.test(tokenized)) return 'ENTERPRISE';
  if (/\b(?:TEAM|TEAMS|BUSINESS|WORKSPACE)\b/i.test(tokenized)) return 'TEAM';
  if (/\bPLUS\b/i.test(tokenized)) return 'PLUS';
  if (/\b(?:PRO|AI\s+PREMIUM)\b/i.test(tokenized)) return 'PRO';
  if (/\b(?:FREE|STARTER|TRIAL)\b/i.test(tokenized)) return 'FREE';
  return upper;
}

export function localizeCountdown(raw: string, locale: ResolvedLocale): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (locale === 'en') {
    if (trimmed === '即将重置') return translate(locale, 'quota.countdown.soon');
    if (trimmed === '已过' || trimmed === '重置时间已过') return translate(locale, 'quota.countdown.passed');
    const re = /([0-9]+)\s*(天|小时|分钟|分|秒)/g;
    const parts: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(trimmed)) !== null) {
      const unitMap: Record<string, string> = { 天: 'd', 小时: 'h', 分钟: 'm', 分: 'm', 秒: 's' };
      parts.push(`${m[1]}${unitMap[m[2]] ?? m[2]}`);
    }
    if (parts.length > 0) {
      const dur = parts.join(' ');
      return trimmed.includes('后重置') ? translate(locale, 'quota.countdown.resets_in', { duration: dur }) : dur;
    }
    return trimmed;
  }
  if (/resetting soon/i.test(trimmed)) return translate(locale, 'quota.countdown.soon');
  if (/^passed$/i.test(trimmed) || /time passed/i.test(trimmed)) return translate(locale, 'quota.countdown.passed');
  if (!/[天小时分钟秒]/.test(trimmed)) {
    const enRe = /([0-9]+)\s*(d|h|m|s)\b/gi;
    const parts: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = enRe.exec(trimmed)) !== null) {
      const unitMap: Record<string, string> = { d: '天', h: '小时', m: '分钟', s: '秒' };
      parts.push(`${m[1]} ${unitMap[m[2].toLowerCase()] ?? m[2]}`);
    }
    if (parts.length > 0) {
      const dur = parts.join(' ');
      return /reset/i.test(trimmed) ? translate(locale, 'quota.countdown.resets_in', { duration: dur }) : dur;
    }
  }
  return trimmed;
}


export function formatLocalIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function defaultCustomDateRange(now: Date = new Date()): { startDate: string; endDate: string } {
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
  return {
    startDate: formatLocalIsoDate(start),
    endDate: formatLocalIsoDate(end),
  };
}


export function usageScopeText(
  scanned: number,
  discovered: number,
  failed: number,
  skipped: number,
  unknown: number,
  locale: ResolvedLocale,
): string {
  const parts: string[] = [
    discovered > scanned
      ? translate(locale, 'usage.scope.dbs_fraction', { scanned, discovered })
      : translate(locale, 'usage.scope.dbs_count', { scanned }),
  ];
  if (failed > 0) parts.push(translate(locale, 'usage.scope.failed_dbs', { count: failed }));
  if (skipped > 0) parts.push(translate(locale, 'usage.scope.skipped_records', { count: skipped }));
  if (unknown > 0) parts.push(translate(locale, 'usage.scope.unknown_time', { count: unknown }));
  return parts.join(' · ');
}

/**
 * Parse an hourly bucket index (0..23) from backend `todayHourly` rows.
 * Backend emits `hour: "YYYY-MM-DD HH:00"`, while tests/mocks may pass integer `hour` or `"00:00"`/`"00时"`.
 */
export function parseHourIndex(item: { hour?: number | string; label?: string }): number | null {
  if (typeof item.hour === 'number' && Number.isInteger(item.hour) && item.hour >= 0 && item.hour < 24) {
    return item.hour;
  }
  const raw = String(item.hour ?? item.label ?? '').trim();
  if (!raw) return null;
  const match = raw.match(/(?:^|[\sT])(\d{1,2})(?::\d{2}|时|h|$)/i);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed < 24 ? parsed : null;
}

export interface HourlyTrendRaw {
  hour?: number | string;
  label?: string;
  totalTokens?: number;
  total_tokens?: number;
  requestCount?: number;
  request_count?: number;
}

export function bucketHourlyTrends(
  hourly: ReadonlyArray<HourlyTrendRaw>,
  metric: 'tokens' | 'requests' | 'cost',
  locale: ResolvedLocale,
  options: {
    formatTooltip: (hh: string) => string;
    markFuture?: boolean;
    nowHour?: number;
  },
): TrendBarPoint[] {
  const byHour = new Map<number, { tokens: number; requests: number }>();
  for (const item of hourly) {
    const h = parseHourIndex(item);
    if (h !== null) {
      const prev = byHour.get(h) ?? { tokens: 0, requests: 0 };
      byHour.set(h, {
        tokens: prev.tokens + (Number(item.totalTokens ?? item.total_tokens ?? 0) || 0),
        requests: prev.requests + (Number(item.requestCount ?? item.request_count ?? 0) || 0),
      });
    }
  }
  const markFuture = options.markFuture ?? true;
  const nowHour = options.nowHour ?? new Date().getHours();
  return Array.from({ length: 24 }, (_, hour) => {
    const hh = String(hour).padStart(2, '0');
    const row = byHour.get(hour);
    const val = metric === 'requests' ? (row?.requests ?? 0) : (row?.tokens ?? 0);
    return {
      label: locale === 'en' ? `${hh}h` : `${hh}时`,
      tooltipLabel: options.formatTooltip(hh),
      value: val,
      isFuture: markFuture && val === 0 && hour > nowHour,
    };
  });
}

export function formatDetachedDaemonKinds(
  kinds: string[] | undefined,
  t: (key: string) => string,
  locale: ResolvedLocale,
): string {
  const unique = Array.from(new Set((kinds ?? []).map((k) => k.trim()).filter(Boolean)));
  const labels = (unique.length > 0 ? unique : ['language_server']).map((kind) =>
    t(`process.daemon_kind.${kind}`),
  );
  return labels.join(locale === 'en' ? ', ' : '、');
}
