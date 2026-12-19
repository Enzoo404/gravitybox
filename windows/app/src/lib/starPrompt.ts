const STAR_DISMISSED_KEY = 'gb.starPromptDismissed';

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
  } catch {
    // Ignore storage errors in restricted environments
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

function findMatchingCloseTagEnd(source: string, tag: string, afterOpenIndex: number): number {
  const tokenRe = new RegExp(`<(\\/)?${tag}\\b[^>]*>`, 'gi');
  tokenRe.lastIndex = afterOpenIndex;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(source)) !== null) {
    if (match[1]) {
      depth -= 1;
      if (depth === 0) {
        return tokenRe.lastIndex;
      }
    } else if (!match[0].endsWith('/>')) {
      depth += 1;
    }
  }
  return -1;
}

function stripBalancedHtmlBlocks(source: string, tag: string): string {
  const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(source)) !== null) {
    if (match.index < cursor) continue;
    out += source.slice(cursor, match.index);
    if (match[0].endsWith('/>')) {
      out += '\n';
      cursor = openRe.lastIndex;
      continue;
    }
    const closeEnd = findMatchingCloseTagEnd(source, tag, openRe.lastIndex);
    if (closeEnd >= 0) {
      out += '\n';
      cursor = closeEnd;
      openRe.lastIndex = closeEnd;
    } else {
      // Unclosed block: drop remainder conservatively to prevent leaking nested Chinese sections into EN UI
      cursor = source.length;
      break;
    }
  }
  out += source.slice(cursor);
  return out;
}

function extractChineseDetailsBody(source: string): string | null {
  const headerRe = /<details\b[^>]*>\s*<summary\b[^>]*>[^<]*(?:简体中文|中文)[^<]*<\/summary>/gi;
  const match = headerRe.exec(source);
  if (!match) return null;
  const bodyStart = headerRe.lastIndex;
  const closeEnd = findMatchingCloseTagEnd(source, 'details', bodyStart);
  if (closeEnd < 0) return source.slice(bodyStart);
  const closeStart = source.lastIndexOf('</', closeEnd);
  return closeStart >= bodyStart ? source.slice(bodyStart, closeStart) : source.slice(bodyStart, closeEnd);
}

function stripHtmlBlocks(source: string, stripDetails: boolean): string {
  let s = source;
  const tags = stripDetails ? ['table', 'picture', 'div', 'details'] : ['table', 'picture', 'div'];
  for (const tag of tags) {
    s = stripBalancedHtmlBlocks(s, tag);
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
