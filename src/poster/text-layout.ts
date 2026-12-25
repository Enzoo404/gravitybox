import { translate } from '../i18n.js';
import type { AnnualReport } from '../annual-report.js';
import { getCanonicalTrustedPublicDisplayValue, getTrustedPublicModelDisplayName } from '../model-catalog.js';
import { containsUnsafePublicPii } from '../usage-insights.js';

export function escapeXml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function charVisualUnits(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  return code > 0x2e80 ? 2 : 1;
}

export function visualWidthOf(str: string): number {
  let u = 0;
  for (const ch of str) u += charVisualUnits(ch);
  return u;
}

export function sanitizePosterPublicLabel(raw: unknown, fallback = 'Custom Model'): string {
  const s = String(raw ?? '').trim();
  if (!s || containsUnsafePublicPii(s)) return fallback;
  return s;
}

const ANONYMOUS_CUSTOM_MODEL_RE = /^(?:Custom Model(?:\s+\d+)?|AI)$/;

/**
 * 海报模型标签安全兜底：仅允许受信任公开目录展示名或匿名占位（Custom Model / AI）通过，
 * 拦截任意私有模型 ID 或自定义显示名直接落盘至 SVG。
 */
export function sanitizePosterPublicModelLabel(raw: unknown, fallback = 'Custom Model'): string {
  const s = String(raw ?? '').trim();
  if (!s || containsUnsafePublicPii(s)) return fallback;
  if (ANONYMOUS_CUSTOM_MODEL_RE.test(s)) return s;
  const trusted = getTrustedPublicModelDisplayName(s);
  if (trusted && !containsUnsafePublicPii(trusted)) return trusted;
  const canonicalDisplay = getCanonicalTrustedPublicDisplayValue(s);
  if (canonicalDisplay && !containsUnsafePublicPii(canonicalDisplay)) return canonicalDisplay;
  return fallback;
}

export const MAX_POSTER_NICKNAME_CHARS = 128;

/**
 * 清洗用户可选手填署名：去除控制字符、限制输入长度 ≤ 128、拦截任意邮箱与本机路径/私网地址、
 * 统一剥离前导 `@`（消除 `@@alice`），并限制视觉宽度 ≤ 20 units（约 10 汉字或 20 英文字母）。
 */
export function sanitizePosterNickname(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  if (raw.length > MAX_POSTER_NICKNAME_CHARS) return '';
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned || cleaned.length > MAX_POSTER_NICKNAME_CHARS) return '';
  if (containsUnsafePublicPii(cleaned)) return '';
  if (cleaned.includes('/') || cleaned.includes('\\') || /^~(?=$|[\s/\\])/.test(cleaned)) return '';
  const stripped = cleaned.replace(/^@+/, '').trim();
  if (!stripped) return '';

  let units = 0;
  let out = '';
  for (const ch of stripped) {
    const u = charVisualUnits(ch);
    if (units + u > 20) break;
    units += u;
    out += ch;
  }
  return out.trim();
}

export function estimateTextWidthPx(
  str: string,
  fontSize: number,
  weight = 500,
  isMono = false,
  tabularNums = false,
): number {
  let em = 0;
  for (const ch of str) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x2e80) {
      em += isMono ? 1.02 : 1.03;
    } else if (isMono) {
      em += 0.635;
    } else if (tabularNums && /[0-9]/.test(ch)) {
      em += 0.65;
    } else if (/[WMGOQDH]/.test(ch)) {
      em += 0.78;
    } else if (/[–—~]/.test(ch)) {
      em += 0.64;
    } else if (/[ilI1tfj.,:;·| !'`]/.test(ch)) {
      em += 0.34;
    } else if (/[A-Z]/.test(ch)) {
      em += 0.68;
    } else if (/[0-9a-z]/.test(ch)) {
      em += 0.58;
    } else {
      em += 0.52;
    }
  }
  const weightScale = weight >= 700 ? (isMono ? 1.02 : 1.06) : 1.0;
  return em * fontSize * weightScale;
}

export function fitFontSize(
  str: string,
  maxPx: number,
  baseSize: number,
  minSize: number,
  weight = 700,
  isMono = false,
): number {
  const clean = String(str ?? '').trim();
  if (!clean) return baseSize;
  const est = estimateTextWidthPx(clean, baseSize, weight, isMono);
  if (est <= maxPx) return baseSize;
  return Math.max(minSize, Math.floor(baseSize * (maxPx / Math.max(1, est))));
}

export function truncateVisual(text: string, maxUnits: number): string {
  let units = 0;
  let out = '';
  for (const ch of text) {
    const u = charVisualUnits(ch);
    if (units + u > maxUnits) return `${out.trimEnd()}…`;
    units += u;
    out += ch;
  }
  return out;
}

/** Shrink font size down to minSize, and if still wider than maxPx, truncate cleanly to prevent G3 overflow. */
export function fitAndTruncate(
  text: string,
  maxPx: number,
  maxSize: number,
  minSize: number,
  weight = 700,
  isMono = false,
): { text: string; fs: number } {
  const clean = String(text ?? '').trim();
  const fs = fitFontSize(clean, maxPx, maxSize, minSize, weight, isMono);
  if (estimateTextWidthPx(clean, fs, weight, isMono) <= maxPx) {
    return { text: clean, fs };
  }
  let budget = Math.max(6, Math.floor((maxPx / Math.max(1, fs * 0.58)) * 2));
  let out = truncateVisual(clean, budget);
  while (budget > 6 && estimateTextWidthPx(out, fs, weight, isMono) > maxPx) {
    budget -= 2;
    out = truncateVisual(clean, budget);
  }
  return { text: out, fs };
}

const NO_LINE_START_PUNCT_RE = /^[。，、；：！？）》】」』”’.,!?:;)\]}%]$/;
const NO_LINE_END_PUNCT_RE = /^[（【《「『(“‘\[{]$/;
const CJK_PHRASE_RE =
  /^(?:一锤定音|硬骨头|从不凑合|高思考档|草率落笔|零点后|零点|并在|连击|缓存|算力|吞吐|模型|会话|深潜|马拉松|活跃日|开发者|里程碑|深度思考|标准思考|思考|延迟|速率|本地|远端|代码|省下|峰值|占比|主力|切换|记录|演进|年度|工作流|架构师|构建者|工程师|压缩|等效|习惯|窗口|黄金|深夜|晨光|多端|主机|勋章|解锁|护照|伴侣|账本|输出|调用|平均|累计|最高|最长|单日|巅峰|节律|协作|全量|免费|开源|复杂|架构|稳步|攻克|持续|稳定|推演|杠杆|复用|高命中|上下文|专注|长会话|凌晨|清晨|高阶|深度|高效|极致|完整|关键|换挡|核心|自主|精简|流式|书写|等待|响应|加速|减免|突破|点亮|专属|协同|独立|覆盖|陪伴|擅长|撬动|工程|问题|进行|实时|自动|生成|数据|未计价|推理步|硬刚到底|冲刺|提交|韧性|并肩调试|精打细算|一场|酣畅|停笔|并肩)/;
const NUMBER_WITH_ZH_UNIT_RE =
  /^[\d,.]+(?:[KMBkmb%]|×|x)?\s*(?:天|轮|步|次|月起|月|年|小时|分钟|分|个|台|枚|行|倍|日|周)/;

export function pt(
  locale: string | undefined,
  key: string,
  fallback: string,
  params?: Record<string, string | number | boolean | null | undefined>,
): string {
  const out = translate(locale, key, params, { namespace: 'backend', fallback });
  return out && out !== key ? out : fallback;
}

function normalizeProseSpacing(raw: string): string {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .replace(/(\d+)\s*年\s*(\d+)\s*月\s*(\d+)\s*日/g, '$1年$2月$3日')
    .replace(/(\d+)\s*年\s*(\d+)\s*月/g, '$1年$2月')
    .replace(/(\d+)\s*月\s*(\d+)\s*日/g, '$1月$2日')
    .replace(/(\d+)\s*月\s+起/g, '$1月起')
    .trim();
}

function tokenizeForWrap(text: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      tokens.push(' ');
      i++;
      continue;
    }
    const rest = text.slice(i);
    const numUnit = rest.match(NUMBER_WITH_ZH_UNIT_RE);
    if (numUnit && numUnit[0]) {
      tokens.push(numUnit[0]);
      i += numUnit[0].length;
      continue;
    }
    const zhPhrase = rest.match(CJK_PHRASE_RE);
    if (zhPhrase && zhPhrase[0]) {
      tokens.push(zhPhrase[0]);
      i += zhPhrase[0].length;
      continue;
    }
    const parenPlural = rest.match(/^[A-Za-z0-9_-]+\([A-Za-z]{1,3}\)/);
    if (parenPlural && parenPlural[0]) {
      tokens.push(parenPlural[0]);
      i += parenPlural[0].length;
      continue;
    }
    if (charVisualUnits(ch) === 1 && !NO_LINE_START_PUNCT_RE.test(ch) && !NO_LINE_END_PUNCT_RE.test(ch)) {
      let j = i + 1;
      while (
        j < text.length
        && charVisualUnits(text[j]!) === 1
        && !/\s/.test(text[j]!)
        && !NO_LINE_END_PUNCT_RE.test(text[j]!)
        && !(
          NO_LINE_START_PUNCT_RE.test(text[j]!)
          && text[j] !== '.'
          && text[j] !== ':'
          && text[j] !== '%'
          && text[j] !== ','
        )
      ) {
        j++;
      }
      tokens.push(text.slice(i, j));
      i = j;
      continue;
    }
    tokens.push(ch);
    i++;
  }
  return tokens;
}

export function wrapVisualLines(text: string, maxUnitsPerLine: number, maxLines = 3): string[] {
  const clean = normalizeProseSpacing(text);
  if (!clean) return [];
  const rawTokens = tokenizeForWrap(clean);
  const tokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i]!;
    if (NO_LINE_END_PUNCT_RE.test(tok) && i + 1 < rawTokens.length && rawTokens[i + 1] !== ' ') {
      tokens.push(tok + rawTokens[i + 1]!);
      i++;
    } else {
      tokens.push(tok);
    }
  }

  const lines: string[] = [];
  let cur = '';
  let curUnits = 0;

  for (const tok of tokens) {
    if (tok === ' ') {
      if (cur.length > 0 && curUnits + 1 <= maxUnitsPerLine) {
        cur += ' ';
        curUnits += 1;
      }
      continue;
    }
    const w = visualWidthOf(tok);
    if (NO_LINE_START_PUNCT_RE.test(tok) && cur.length > 0) {
      cur += tok;
      curUnits += w;
      continue;
    }
    if (curUnits + w > maxUnitsPerLine && cur.length > 0) {
      let pushed = cur.trimEnd();
      let carry = '';
      if (pushed.length > 1 && NO_LINE_END_PUNCT_RE.test(pushed[pushed.length - 1]!)) {
        carry = pushed[pushed.length - 1]!;
        pushed = pushed.slice(0, -1).trimEnd();
      }
      lines.push(pushed);
      if (lines.length >= maxLines) {
        const last = lines[maxLines - 1]!;
        lines[maxLines - 1] = last.endsWith('…')
          ? last
          : `${truncateVisual(last, Math.max(4, maxUnitsPerLine - 2)).replace(/…$/, '')}…`;
        return lines;
      }
      cur = carry + tok;
      curUnits = visualWidthOf(cur);
    } else {
      cur += tok;
      curUnits += w;
    }
  }
  if (cur.trim()) lines.push(cur.trim());
  const out = lines.slice(0, maxLines);

  // Anti-widow balancing for CJK prose
  if (out.length >= 2) {
    const lastIdx = out.length - 1;
    const prev = out[lastIdx - 1]!;
    const last = out[lastIdx]!;
    const hasCjk = /[\u4e00-\u9fff]/.test(last) || /[\u4e00-\u9fff]/.test(prev);
    if (hasCjk && !last.endsWith('…') && visualWidthOf(last) <= 8) {
      const prevToks = tokenizeForWrap(prev).filter(t => t !== ' ');
      if (prevToks.length >= 3) {
        let moved = '';
        let movedToks = 0;
        for (let k = prevToks.length - 1; k >= 2 && movedToks < 3; k--) {
          const cand = prevToks[k]!;
          if (NO_LINE_END_PUNCT_RE.test(cand)) break;
          const nextLast = cand + moved + last;
          const nextPrev = prevToks.slice(0, k).join('').trimEnd();
          if (visualWidthOf(nextLast) > maxUnitsPerLine) break;
          if (visualWidthOf(nextPrev) < 10) break;
          moved = cand + moved;
          movedToks++;
          if (visualWidthOf(nextLast) >= 10) break;
        }
        if (movedToks > 0) {
          out[lastIdx - 1] = prevToks.slice(0, prevToks.length - movedToks).join('').trimEnd();
          out[lastIdx] = moved + last;
        }
      }
    }
  }
  return out;
}

/**
 * 将 SVG 中的 rgba(r,g,b,a) 拆分为十六进制色值 + 标准 *-opacity 属性，
 * 确保 Chromium/WebKit、macOS CoreSVG / QuickLook / PDF 100% 保真渲染透明度。
 */
export function normalizeSvgRgbaAttributes(svg: string): string {
  const toHex2 = (v: number): string => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0').toUpperCase();
  const fmtAlpha = (n: number): string => {
    if (!Number.isFinite(n)) return '1';
    return String(Number(Math.max(0, Math.min(1, n)).toFixed(3)));
  };
  return svg.replace(/<[^!?][^>]*>/g, tag => {
    if (!tag.includes('rgba(')) return tag;
    let out = tag;
    const attrs: Array<[string, string]> = [
      ['fill', 'fill-opacity'],
      ['stroke', 'stroke-opacity'],
      ['stop-color', 'stop-opacity'],
    ];
    for (const [colorAttr, opAttr] of attrs) {
      const re = new RegExp(`\\b${colorAttr}="rgba\\(\\s*(\\d{1,3})\\s*,\\s*(\\d{1,3})\\s*,\\s*(\\d{1,3})\\s*,\\s*([0-9]*\\.?[0-9]+)\\s*\\)"`, 'i');
      const m = out.match(re);
      if (!m) continue;
      const hex = `#${toHex2(Number(m[1]))}${toHex2(Number(m[2]))}${toHex2(Number(m[3]))}`;
      const alpha = Number(m[4]);
      const opRe = new RegExp(`\\b${opAttr}="([0-9]*\\.?[0-9]+)"`, 'i');
      const existingOp = out.match(opRe);
      if (existingOp) {
        const merged = fmtAlpha(alpha * Number(existingOp[1]));
        out = out.replace(re, `${colorAttr}="${hex}"`).replace(opRe, `${opAttr}="${merged}"`);
      } else {
        out = out.replace(re, `${colorAttr}="${hex}" ${opAttr}="${fmtAlpha(alpha)}"`);
      }
    }
    return out;
  });
}

export function annualHasSshFootprint(annual: AnnualReport): boolean {
  const fromRhythm = annual.slides.find(s => s.id === 'rhythm_and_depth')?.data as Record<string, unknown> | undefined;
  const fromProfile = annual.slides.find(s => s.id === 'dev_profile')?.data as Record<string, unknown> | undefined;
  const env = (fromRhythm?.environment_share ?? fromProfile?.environment_share) as
    | { has_ssh?: boolean; ssh_share_pct?: number }
    | undefined;
  if (env) {
    return Boolean(env.has_ssh && (typeof env.ssh_share_pct !== 'number' || env.ssh_share_pct > 0.05));
  }
  return annual.milestones.some(m => m.category === 'ssh');
}

export function buildPassportMrzCode(annual: AnnualReport, verbose = false): string {
  const yrCode = annual.year ? String(annual.year).slice(-2) : (annual.is_rolling_365 ? '365D' : 'ALL');
  const archetypeCode = String(annual.profile.archetype_id || 'BUILDER').toUpperCase().replace(/[^A-Z0-9]+/g, '-');
  const envTag = annualHasSshFootprint(annual) ? 'HYBRID-SSH' : 'LOCAL-WS';
  const daysTag = verbose ? `${annual.coverage.active_days}D ACTIVE` : `${annual.coverage.active_days}D`;
  return `GBX-${yrCode} // ${archetypeCode} // ${daysTag} // ${annual.totals.overall_cache_hit_pct}% CACHE // ${envTag} // ZERO-UPLOAD`;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

export function formatUsd(usd: number, compact = false): string {
  if (!Number.isFinite(usd) || usd === 0) return '$0.00';
  const sign = usd < 0 ? '-' : '';
  const abs = Math.abs(usd);
  if (compact && abs >= 1000) {
    const k = abs / 1000;
    return `${sign}$${k >= 10 ? Math.round(k) : k.toFixed(1)}K`;
  }
  if (abs >= 100) return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
  return `${sign}$${abs.toFixed(2)}`;
}

export function formatDurationHuman(seconds: number, isEn: boolean): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return isEn ? '0m' : '0 分钟';
  const totalMins = Math.round(seconds / 60);
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h > 0) return `${h}h ${m}m`;
  return isEn ? `${Math.max(1, m)}m` : `${Math.max(1, m)} 分钟`;
}

export function formatShortMonthLabel(yyyyMm: string, isEn: boolean, compactLetter = false): string {
  const m = Number(String(yyyyMm || '').slice(5, 7));
  if (!Number.isFinite(m) || m < 1 || m > 12) return String(yyyyMm || '').slice(5, 7) || '—';
  const enFull = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const enShort = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
  if (isEn) return compactLetter ? enShort[m - 1]! : enFull[m - 1]!;
  return `${m}月`;
}

export function resolveAnnualSpanTone(annual: AnnualReport): 'all_time' | 'rolling_365' | 'full_year' | 'partial_span' {
  if (annual.is_all_time) return 'all_time';
  if (annual.is_rolling_365) return 'rolling_365';
  const fullYearDays =
    typeof annual.year === 'number' && ((annual.year % 4 === 0 && annual.year % 100 !== 0) || annual.year % 400 === 0)
      ? 366
      : 365;
  const coveredDays = annual.coverage.covered_days ?? 0;
  const isEndSeason = Boolean(annual.coverage.is_year_end_review_season);
  if (
    !annual.coverage.is_partial_coverage &&
    coveredDays >= fullYearDays &&
    (!annual.coverage.is_year_in_progress || isEndSeason)
  ) {
    return 'full_year';
  }
  return 'partial_span';
}

export function buildReplayTag(annual: AnnualReport, isEn = true): string {
  if (annual.year) return `ANTIGRAVITY REPLAY ’${String(annual.year).slice(-2)}`;
  if (annual.is_rolling_365) return 'ANTIGRAVITY REPLAY · 365D';
  return isEn ? 'ANTIGRAVITY ALL-TIME' : '全历史算力档案';
}

export function formatCompactTokensParts(tokens: number): { value: string; unit: string } {
  if (!Number.isFinite(tokens) || tokens <= 0) return { value: '0', unit: '' };
  if (tokens >= 1_000_000_000) return { value: (tokens / 1_000_000_000).toFixed(2), unit: 'B' };
  if (tokens >= 1_000_000) return { value: (tokens / 1_000_000).toFixed(2), unit: 'M' };
  if (tokens >= 1_000) return { value: (tokens / 1_000).toFixed(1), unit: 'K' };
  return { value: String(Math.round(tokens)), unit: '' };
}

export function formatShortDateLabel(isoDate: string | null | undefined, isEn: boolean, includeYear = false): string {
  const s = String(isoDate || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return s || '—';
  const yr = m[1]!;
  const mon = Number(m[2]!);
  const day = Number(m[3]!);
  if (isEn) {
    const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const base = `${names[Math.max(0, Math.min(11, mon - 1))]!} ${day}`;
    return includeYear ? `${base}, ${yr}` : base;
  }
  const base = `${mon} 月 ${day} 日`;
  return includeYear ? `${yr} 年 ${base}` : base;
}

export function formatDotDateRange(
  startIso: string | null | undefined,
  endIso: string | null | undefined,
  isEn: boolean,
): string {
  const s = String(startIso || '').trim();
  const e = String(endIso || '').trim();
  if (!s || !e) return '';
  if (isEn) {
    const sm = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    const em = /^(\d{4})-(\d{2})-(\d{2})/.exec(e);
    if (!sm || !em) return `${s} — ${e}`;
    const names = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const sLabel = `${names[Number(sm[2]) - 1] ?? sm[2]} ${Number(sm[3])}`;
    const eLabel = `${names[Number(em[2]) - 1] ?? em[2]} ${Number(em[3])}`;
    return sm[1] === em[1] ? `${sLabel} — ${eLabel}, ${em[1]}` : `${sLabel}, ${sm[1]} — ${eLabel}, ${em[1]}`;
  }
  return `${s.replace(/-/g, '.')} — ${e.replace(/-/g, '.')}`;
}

/**
 * Editorial prose wrapper: wraps by visual units without ever splitting ASCII numbers/words,
 * avoids orphan punctuation at line start, and balances short Chinese orphan tails at commas.
 */
export function wrapEditorialLines(text: string, maxVisualUnits: number, isEn: boolean, maxLines = 3): string[] {
  const clean = String(text ?? '').trim();
  if (!clean) return [];
  const lines = wrapVisualLines(clean, maxVisualUnits, maxLines);
  if (!isEn && lines.length === 2 && !lines[1]!.endsWith('…') && visualWidthOf(lines[1]!) <= 12) {
    const commaIdx = clean.indexOf('，');
    if (commaIdx > 4 && commaIdx < clean.length - 4) {
      const a = clean.slice(0, commaIdx + 1).trim();
      const b = clean.slice(commaIdx + 1).trim();
      if (visualWidthOf(a) <= maxVisualUnits && visualWidthOf(b) <= maxVisualUnits) {
        return [a, b];
      }
    }
  }
  return lines;
}
