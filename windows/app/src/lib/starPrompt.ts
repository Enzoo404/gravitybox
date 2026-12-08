const STAR_DISMISSED_KEY = 'gb.starPromptDismissed';
const STAR_SHOWN_VERSIONS_KEY = 'gb.starPromptShownVersions';
const STAR_STORAGE_PROBE_KEY = 'gb.starPromptStorageProbe';
export const MAX_STAR_PROMPT_VERSIONS = 3;
let starPromptWriteFailedInSession = false;

export function isStarPromptStorageAvailable(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(STAR_STORAGE_PROBE_KEY, '1');
    const ok = localStorage.getItem(STAR_STORAGE_PROBE_KEY) === '1';
    localStorage.removeItem(STAR_STORAGE_PROBE_KEY);
    return ok;
  } catch {
    return false;
  }
}

function normalizeVersionKey(raw: string | null | undefined): string {
  if (!raw) return '';
  let cleaned = raw.trim();
  if (/^v/i.test(cleaned)) cleaned = cleaned.slice(1).trim();
  return cleaned;
}

export function readStarPromptDismissed(): boolean {
  try {
    return localStorage.getItem(STAR_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeStarPromptDismissed(): void {
  try {
    localStorage.setItem(STAR_DISMISSED_KEY, '1');
    if (localStorage.getItem(STAR_DISMISSED_KEY) !== '1') {
      starPromptWriteFailedInSession = true;
    }
  } catch {
    starPromptWriteFailedInSession = true;
  }
}

export function isStarPromptRecordCorrupted(): boolean {
  try {
    const rawDismissed = localStorage.getItem(STAR_DISMISSED_KEY);
    if (rawDismissed !== null && rawDismissed !== '' && rawDismissed !== '0' && rawDismissed !== '1') {
      return true;
    }
    const raw = localStorage.getItem(STAR_SHOWN_VERSIONS_KEY);
    if (raw === null || raw === '') return false;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return true;
    return parsed.some((item) => typeof item !== 'string');
  } catch {
    return true;
  }
}

export function readStarPromptShownVersions(): string[] {
  try {
    const raw = localStorage.getItem(STAR_SHOWN_VERSIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const key = normalizeVersionKey(item);
      if (key && !out.includes(key)) out.push(key);
      if (out.length >= MAX_STAR_PROMPT_VERSIONS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function shouldShowUpdateModalStar(version: string | null | undefined, dismissed = readStarPromptDismissed()): boolean {
  if (dismissed || !isStarPromptStorageAvailable()) return false;
  if (starPromptWriteFailedInSession || isStarPromptRecordCorrupted()) return false;
  const key = normalizeVersionKey(version);
  if (!key) return false;
  const shown = readStarPromptShownVersions();
  if (shown.includes(key)) return true;
  return shown.length < MAX_STAR_PROMPT_VERSIONS;
}

export function recordUpdateModalStarShown(version: string | null | undefined): boolean {
  if (!shouldShowUpdateModalStar(version)) return false;
  const key = normalizeVersionKey(version);
  if (!key) return false;
  const shown = readStarPromptShownVersions();
  if (shown.includes(key)) return true;
  const next = [...shown, key].slice(0, MAX_STAR_PROMPT_VERSIONS);
  const serialized = JSON.stringify(next);
  try {
    localStorage.setItem(STAR_SHOWN_VERSIONS_KEY, serialized);
    if (localStorage.getItem(STAR_SHOWN_VERSIONS_KEY) !== serialized) {
      starPromptWriteFailedInSession = true;
      return false;
    }
    return true;
  } catch {
    starPromptWriteFailedInSession = true;
    return false;
  }
}

function isBoilerplateHeading(heading: string): boolean {
  const lower = heading.toLowerCase();
  return (
    lower.includes('sha-256') ||
    lower.includes('sha256') ||
    lower.includes('checksum') ||
    lower.includes('verification') ||
    lower === 'installation' ||
    lower === 'install' ||
    lower.startsWith('installation ') ||
    lower.startsWith('install ') ||
    lower.includes('installation &') ||
    lower.includes('installation and') ||
    lower.includes('manual installation') ||
    lower.includes('manual install') ||
    lower.includes('first launch') ||
    heading.includes('附件校验') ||
    heading.includes('安装与校验') ||
    heading.includes('安装与首次打开') ||
    heading.includes('安装说明') ||
    heading.includes('手动安装') ||
    heading === '安装'
  );
}

function cleanInlineMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)\s]+\)/g, '$1')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/`/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function isBoilerplateLine(line: string): boolean {
  const lower = line.toLowerCase();
  if (
    lower.startsWith('full changelog') ||
    lower.includes('com.apple.quarantine') ||
    lower.startsWith('sudo xattr') ||
    lower.startsWith('xattr ')
  ) {
    return true;
  }
  const firstToken = line.split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{64}$/i.test(firstToken);
}

function extractCommentBlock(source: string, tag: string): Array<{ bullet: boolean; text: string }> | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<!--\\s*${escaped}[ \\t]*\\n([\\s\\S]*?)-->`, 'i');
  const match = source.match(re);
  if (!match?.[1]) return null;
  const items: Array<{ bullet: boolean; text: string }> = [];
  for (const rawLine of match[1].split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const body = cleanInlineMarkdown(trimmed.replace(/^[-*•]\s+/, ''));
    if (body) {
      items.push({ bullet: true, text: body });
      if (items.length >= 12) break;
    }
  }
  return items.length > 0 ? items : null;
}

function extractChineseDetailsBody(source: string): string | null {
  const match = source.match(/<details[^>]*>\s*<summary[^>]*>[^<]*(?:简体中文|中文)[^<]*<\/summary>([\s\S]*?)<\/details>/i);
  return match?.[1] ?? null;
}

function stripHtmlBlocks(source: string, stripDetails: boolean): string {
  let s = source;
  const tags = stripDetails ? ['table', 'picture', 'div', 'details'] : ['table', 'picture', 'div'];
  for (const tag of tags) {
    s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), '\n');
  }
  return s.replace(/<!--[\s\S]*?-->/g, '\n');
}

function extractGenericBullets(source: string, stripDetails: boolean): Array<{ bullet: boolean; text: string }> {
  const stripped = stripHtmlBlocks(source, stripDetails);
  const bullets: Array<{ bullet: boolean; text: string }> = [];
  const fallbackParagraphs: Array<{ bullet: boolean; text: string }> = [];
  let inCodeBlock = false;
  let skipSectionLevel: number | null = null;

  for (const rawLine of stripped.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock || !trimmed) continue;

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      if (skipSectionLevel !== null) {
        if (level > skipSectionLevel) continue;
        skipSectionLevel = null;
      }
      if (isBoilerplateHeading(title)) {
        skipSectionLevel = level;
      }
      continue;
    }
    if (skipSectionLevel !== null) continue;

    if (trimmed.startsWith('>') || trimmed === '---' || trimmed === '***' || trimmed === '___') {
      continue;
    }
    if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
      continue;
    }

    const isListItem = trimmed.startsWith('- ') || trimmed.startsWith('* ') || trimmed.startsWith('• ');
    const body = cleanInlineMarkdown(isListItem ? trimmed.replace(/^[-*•]\s+/, '') : trimmed);
    if (!body || isBoilerplateLine(body)) continue;

    if (isListItem) {
      bullets.push({ bullet: true, text: body });
      if (bullets.length >= 12) break;
    } else if (fallbackParagraphs.length < 12) {
      fallbackParagraphs.push({ bullet: true, text: body });
    }
  }

  return bullets.length > 0 ? bullets : fallbackParagraphs;
}

export function formatReleaseNoteLines(
  raw: string | null | undefined,
  fallbackBullet: string,
  locale?: 'en' | 'zh-Hans',
): Array<{ bullet: boolean; text: string }> {
  if (!raw || !raw.trim()) {
    return [{ bullet: true, text: fallbackBullet.replace(/^•\s*/, '') }];
  }
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const isEnglish = locale === 'en';

  if (isEnglish) {
    const enItems = extractCommentBlock(normalized, 'app-update-en');
    if (enItems) return enItems;
    const genericEn = extractGenericBullets(normalized, true);
    if (genericEn.length > 0) return genericEn;
  } else {
    const zhItems = extractCommentBlock(normalized, 'app-update-zh');
    if (zhItems) return zhItems;
    const zhDetails = extractChineseDetailsBody(normalized);
    if (zhDetails) {
      const zhBullets = extractGenericBullets(zhDetails, false);
      if (zhBullets.length > 0) return zhBullets;
    }
    const enFallback = extractCommentBlock(normalized, 'app-update-en');
    if (enFallback) return enFallback;
    const generic = extractGenericBullets(normalized, true);
    if (generic.length > 0) return generic;
  }

  return [{ bullet: true, text: fallbackBullet.replace(/^•\s*/, '') }];
}
