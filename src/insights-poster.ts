import { translate } from './i18n.js';
import {
  formatHumanDate,
  formatHumanDateRange,
  formatHumanMonth,
  type AnnualDailyActivityCell,
  type AnnualMilestone,
  type AnnualMonthlyTopModel,
  type AnnualReport,
  type AnnualReportSlide,
  type AnnualSlideId,
  type AnnualWeeklyRhythm,
  type AnnualYoYComparison,
} from './annual-report.js';
import { renderQrSvgGroup } from './qr-svg.js';
import {
  containsUnsafePublicPii,
  type CacheHitCardData,
  type CodingRhythmCardData,
  type ComputeValueCardData,
  type DevProfileCardData,
  type InsightCardId,
  type InsightsReport,
  type ModelMixCardData,
  type QuotaValueCardData,
  type SessionDepthCardData,
  type TokenVelocityCardData,
} from './usage-insights.js';

export type PosterTheme = 'dark' | 'light';
export type PosterAspect = '3:4' | '4:5' | '9:16';
export type PosterKind = 'card' | 'annual_slide' | 'annual_summary' | 'annual_long' | 'annual_pdf_pages';

export interface PosterRenderOptions {
  theme?: PosterTheme;
  showQrCode?: boolean;
  nickname?: string | null;
  aspect?: PosterAspect;
  subMode?: number;
  seriesId?: string;
  /** Preview mode: when true, renderAnnualPdfPageSvgs shows QR code on all pages per showQrCode */
  qrOnAllPages?: boolean;
}

export interface PosterRenderResult {
  kind: PosterKind;
  width: number;
  height: number;
  svg?: string;
  pages?: string[];
  suggestedFilename: string;
}

export const GRAVITYBOX_REPO_URL = 'https://github.com/Enzoo404/gravitybox';
export const GRAVITYBOX_REPO_SHORT = 'github.com/Enzoo404/gravitybox';

// ============================================================================
// Official GravityBox Dual-Arch Vector Geometry (extracted from master-1024.png)
// Normalized in 0..100 coordinate space, symmetric around x = 50
// ============================================================================

const GRAVITY_ARCH_OUTER_PATH =
  'M50 13.2 C38.6 13.2 33.4 24.4 29.8 36.2 C25.6 50.4 22.8 63.8 16.8 74.8 C14.0 79.8 11.4 82.6 10.2 84.8 C9.4 86.3 11.2 87.8 13.5 86.8 C21.8 83.2 28.4 72.8 33.6 63.2 C38.0 55.2 42.8 52.8 50.0 52.8 C57.2 52.8 62.0 55.2 66.4 63.2 C71.6 72.8 78.2 83.2 86.5 86.8 C88.8 87.8 90.6 86.3 89.8 84.8 C88.6 82.6 86.0 79.8 83.2 74.8 C77.2 63.8 74.4 50.4 70.2 36.2 C66.6 24.4 61.4 13.2 50 13.2 Z';

const GRAVITY_ARCH_INNER_PATH =
  'M50 54.6 C44.2 54.6 41.6 61.4 39.6 69.2 C38.0 75.5 35.8 80.5 33.4 83.8 C32.8 84.9 34.0 85.9 35.4 85.4 C39.4 83.8 42.4 78.5 44.5 74.6 C46.2 71.5 47.9 70.8 50.0 70.8 C52.1 70.8 53.8 71.5 55.5 74.6 C57.6 78.5 60.6 83.8 64.6 85.4 C66.0 85.9 67.2 84.9 66.6 83.8 C64.2 80.5 62.0 75.5 60.4 69.2 C58.4 61.4 55.8 54.6 50 54.6 Z';

interface Palette {
  bgTop: string;
  bgBottom: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  borderStrong: string;
  grid: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentSoft: string;
  emerald: string;
  emeraldSoft: string;
  amber: string;
  amberSoft: string;
  violet: string;
  chipBg: string;
  qrBg: string;
  qrFg: string;
}

const SANS_FONT = "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', 'Segoe UI', 'Microsoft YaHei', sans-serif";
const MONO_FONT = "'SF Mono', ui-monospace, 'Cascadia Mono', Menlo, Consolas, monospace";

const DEEP_THINKING_EFFORTS = new Set(['high', 'xhigh', 'max']);

export function escapeXml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function charVisualUnits(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  return code > 0x2e80 ? 2 : 1;
}

function visualWidthOf(str: string): number {
  let u = 0;
  for (const ch of str) u += charVisualUnits(ch);
  return u;
}

function sanitizePosterPublicLabel(raw: unknown, fallback = 'Custom Model'): string {
  const s = String(raw ?? '').trim();
  if (!s || containsUnsafePublicPii(s)) return fallback;
  return s;
}

/**
 * 清洗用户可选手填署名：去除控制字符、按子串拦截任意邮箱（含无点号内网邮箱）与本机路径，并限制视觉宽度 ≤ 20 units（约 10 汉字或 20 英文字母）。
 */
export function sanitizePosterNickname(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned) return '';
  // Reject any embedded email substring (including intranet forms like user@corp) or filesystem path patterns
  if (/[^\s@]+@[^\s@]+/.test(cleaned)) return '';
  if (/[/\\]/.test(cleaned) || /^~(?=$|[\s/\\])/.test(cleaned)) return '';

  let units = 0;
  let out = '';
  for (const ch of cleaned) {
    const u = charVisualUnits(ch);
    if (units + u > 20) break;
    units += u;
    out += ch;
  }
  return out.trim();
}

/**
 * 跨平台分权像素宽度估算（兼容 macOS SF Pro / PingFang SC 与 Windows Segoe UI / Microsoft YaHei）。
 */
function estimateTextWidthPx(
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

function truncateVisual(text: string, maxUnits: number): string {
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

const NO_LINE_START_PUNCT_RE = /^[。，、；：！？）》】」』”’.,!?:;)\]}%]$/;
const NO_LINE_END_PUNCT_RE = /^[（【《「『(“‘\[{]$/;
const CJK_PHRASE_RE = /^(?:一锤定音|硬骨头|从不凑合|高思考档|零点后|零点|连击|缓存|算力|吞吐|模型|会话|深潜|马拉松|活跃日|开发者|里程碑|深度思考|标准思考|思考|延迟|速率|本地|远端|代码|省下|峰值|占比|主力|切换|记录|演进|年度|工作流|架构师|构建者|工程师|压缩|等效|习惯|窗口|黄金|深夜|晨光|多端|主机|勋章|解锁|护照|伴侣|账本|输出|调用|平均|累计|最高|最长|单日|巅峰|节律|协作|全量|免费|开源|复杂|架构|稳步|攻克|持续|稳定|推演|杠杆|复用|高命中|上下文|专注|长会话|凌晨|清晨|高阶|深度|高效|极致|完整|关键|换挡|核心|自主|精简|流式|书写|等待|响应|加速|减免|突破|点亮|专属|协同|独立|覆盖|陪伴|擅长|撬动|工程|问题|进行|实时|自动|生成|数据|未计价|推理步)/;
const NUMBER_WITH_ZH_UNIT_RE = /^[\d,.]+(?:[KMBkmb%]|×|x)?\s*(?:天|轮|步|次|月起|月|年|小时|分钟|分|个|台|枚|行|倍|日|周)/;

function pt(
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
    .replace(/(\d+)\s*年\s*(\d+)\s*月\s*起/g, '$1 年 $2 月起')
    .replace(/(\d+)\s*月\s+起/g, '$1 月起')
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
    // Keep numbers glued to adjacent Chinese measure words (e.g. "26 天", "68 轮", "1 月起")
    const numUnit = rest.match(NUMBER_WITH_ZH_UNIT_RE);
    if (numUnit && numUnit[0]) {
      tokens.push(numUnit[0]);
      i += numUnit[0].length;
      continue;
    }
    // Keep high-frequency 2-4 char Chinese metric phrases together
    const zhPhrase = rest.match(CJK_PHRASE_RE);
    if (zhPhrase && zhPhrase[0]) {
      tokens.push(zhPhrase[0]);
      i += zhPhrase[0].length;
      continue;
    }
    // Keep English parenthetical plurals like "host(s)", "model(s)" glued as one atomic token
    const parenPlural = rest.match(/^[A-Za-z0-9_-]+\([A-Za-z]{1,3}\)/);
    if (parenPlural && parenPlural[0]) {
      tokens.push(parenPlural[0]);
      i += parenPlural[0].length;
      continue;
    }
    // Keep ASCII words/numbers together, splitting opening/closing punctuation
    if (charVisualUnits(ch) === 1 && !NO_LINE_START_PUNCT_RE.test(ch) && !NO_LINE_END_PUNCT_RE.test(ch)) {
      let j = i + 1;
      while (
        j < text.length
        && charVisualUnits(text[j]!) === 1
        && !/\s/.test(text[j]!)
        && !NO_LINE_END_PUNCT_RE.test(text[j]!)
        && !(NO_LINE_START_PUNCT_RE.test(text[j]!) && text[j] !== '.' && text[j] !== ':' && text[j] !== '%' && text[j] !== ',')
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

function wrapVisualLines(text: string, maxUnitsPerLine: number, maxLines = 3): string[] {
  const clean = normalizeProseSpacing(text);
  if (!clean) return [];
  const rawTokens = tokenizeForWrap(clean);
  // Glue opening punctuation to its following token so it never hangs at line end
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
    // Avoid orphan closing punctuation at the start of a new line
    if (NO_LINE_START_PUNCT_RE.test(tok) && cur.length > 0) {
      cur += tok;
      curUnits += w;
      continue;
    }
    if (curUnits + w > maxUnitsPerLine && cur.length > 0) {
      // Pull trailing opening punctuation onto the new line if any slipped in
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
  // Anti-widow balancing for CJK prose: if the final line is a tiny orphan (< 8 visual units, i.e. < 4 Han chars)
  // and didn't truncate with ellipsis, pull 1-2 tokens from the previous line for balanced typography.
  if (out.length >= 2) {
    const lastIdx = out.length - 1;
    const prev = out[lastIdx - 1]!;
    const last = out[lastIdx]!;
    const hasCjk = /[\u4e00-\u9fff]/.test(last) || /[\u4e00-\u9fff]/.test(prev);
    if (hasCjk && !last.endsWith('…') && visualWidthOf(last) < 8) {
      const prevToks = tokenizeForWrap(prev).filter(t => t !== ' ');
      if (prevToks.length >= 3) {
        let moved = '';
        let movedToks = 0;
        for (let k = prevToks.length - 1; k >= 2 && movedToks < 2; k--) {
          const cand = prevToks[k]!;
          if (NO_LINE_END_PUNCT_RE.test(cand)) break;
          const nextLast = cand + moved + last;
          const nextPrev = prevToks.slice(0, k).join('').trimEnd();
          if (visualWidthOf(nextLast) > maxUnitsPerLine) break;
          if (visualWidthOf(nextPrev) < 10) break;
          moved = cand + moved;
          movedToks++;
          if (visualWidthOf(nextLast) >= 8) break;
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
 * 并与同元素上已存在的 *-opacity 相乘合并（杜绝非法重复 XML 属性），
 * 确保除 Chromium/WebKit 外，macOS CoreSVG / QuickLook / Figma / Illustrator 也能 100% 保真渲染透明度。
 */
function normalizeSvgRgbaAttributes(svg: string): string {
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

/**
 * 构建零隐私开发者护照 MRZ 码，避免把“本地零上传核算”误写成与 SSH 远端足迹冲突的 LOCAL-ONLY。
 */
function buildPassportMrzCode(annual: AnnualReport, verbose = false): string {
  const yrCode = annual.year ? String(annual.year).slice(-2) : (annual.is_rolling_365 ? '365D' : 'ALL');
  const archetypeCode = String(annual.profile.archetype_id || 'BUILDER').toUpperCase().replace(/[^A-Z0-9]+/g, '-');
  const sessSlide = annual.slides.find(s => s.id === 'session_depth');
  const envData = (sessSlide?.data as Record<string, unknown> | undefined)?.environment_share as
    | { has_ssh?: boolean; ssh_share_pct?: number }
    | undefined;
  const hasSsh = Boolean(envData?.has_ssh || (typeof envData?.ssh_share_pct === 'number' && envData.ssh_share_pct > 0));
  const envTag = hasSsh ? 'HYBRID-SSH' : 'LOCAL-WS';
  const daysTag = verbose ? `${annual.coverage.active_days}D ACTIVE` : `${annual.coverage.active_days}D`;
  return `GBX-${yrCode} // ${archetypeCode} // ${daysTag} // ${annual.totals.overall_cache_hit_pct}% CACHE // ${envTag} // ZERO-UPLOAD`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

/**
 * 统一海报金额格式化（与 annual-report.ts 完全一致；compact 模式仅用于紧凑坐标轴）。
 */
function formatPosterUsd(usd: number, compact = false): string {
  if (!Number.isFinite(usd) || usd === 0) return compact ? '$0' : '$0.00';
  const sign = usd < 0 ? '-' : '';
  const abs = Math.abs(usd);
  if (compact && abs >= 1000) {
    const k = abs / 1000;
    return Math.abs(k - Math.round(k)) < 0.05 ? `${sign}$${Math.round(k)}K` : `${sign}$${k.toFixed(1)}K`;
  }
  if (abs >= 1000) {
    return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
  }
  if (abs >= 100) {
    return `${sign}$${Math.round(abs)}`;
  }
  return `${sign}$${abs.toFixed(2)}`;
}

function formatDurationCompact(seconds: number, isEn: boolean): string {
  const sec = Math.max(0, Math.round(seconds));
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (hours > 0) return isEn ? `${hours}h ${mins}m` : `${hours}h ${mins}m`;
  return isEn ? `${Math.max(1, mins)}m` : `${Math.max(1, mins)} 分钟`;
}

function formatDateSpanShort(start: string | null | undefined, end: string | null | undefined, fallback: string): string {
  const fmt = (d: string) => {
    const parts = d.split('-');
    if (parts.length >= 2) return `${parts[0]}.${parts[1]}`;
    return d;
  };
  if (start && end) {
    const s = fmt(start);
    const e = fmt(end);
    return s === e ? s : `${s} – ${e}`;
  }
  return fallback;
}

/**
 * Compute an Apple Health / Stocks style "nice" Y-axis ceiling that divides cleanly by `steps`.
 */
function computeNiceAxisMax(rawMax: number, steps = 2): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return steps;
  const padded = rawMax * 1.06;
  const stepRough = padded / steps;
  const mag = Math.pow(10, Math.floor(Math.log10(stepRough)));
  const norm = stepRough / mag;
  let niceNorm = 1;
  if (norm <= 1) niceNorm = 1;
  else if (norm <= 1.5) niceNorm = 1.5;
  else if (norm <= 2) niceNorm = 2;
  else if (norm <= 2.5) niceNorm = 2.5;
  else if (norm <= 3) niceNorm = 3;
  else if (norm <= 4) niceNorm = 4;
  else if (norm <= 5) niceNorm = 5;
  else if (norm <= 6) niceNorm = 6;
  else if (norm <= 7.5) niceNorm = 7.5;
  else if (norm <= 8) niceNorm = 8;
  else niceNorm = 10;
  return niceNorm * mag * steps;
}

// ============================================================================
// GravityBox Brand Visual Signature System (Dual-Arch Mark, Textures, Colophon)
// ============================================================================

function buildGravityArchDefs(uid: string): string {
  return [
    `<linearGradient id="gb-arch-outer-${uid}" x1="0.10" y1="0.72" x2="0.88" y2="0.14">`,
    `<stop offset="0%" stop-color="#3588FD" />`,
    `<stop offset="28%" stop-color="#38BDF8" />`,
    `<stop offset="48%" stop-color="#4ECB71" />`,
    `<stop offset="66%" stop-color="#F59E0B" />`,
    `<stop offset="84%" stop-color="#FF5252" />`,
    `<stop offset="100%" stop-color="#7B61FF" />`,
    `</linearGradient>`,
    `<linearGradient id="gb-arch-inner-${uid}" x1="0.5" y1="0" x2="0.5" y2="1">`,
    `<stop offset="0%" stop-color="#8B72C8" />`,
    `<stop offset="42%" stop-color="#458EF5" />`,
    `<stop offset="100%" stop-color="#3B82F6" />`,
    `</linearGradient>`,
    `<linearGradient id="gb-squircle-bg-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="#FFFFFF" />`,
    `<stop offset="82%" stop-color="#FFFFFF" />`,
    `<stop offset="100%" stop-color="#F1F4F9" />`,
    `</linearGradient>`,
  ].join('');
}

/**
 * 渲染 GravityBox 官方双拱门矢量标志（彩色瓷白底托版 / 极简单色剪影版）。
 */
function renderGravityArchMark(options: {
  x: number;
  y: number;
  size: number;
  variant: 'color' | 'mono';
  uid: string;
  monoColor?: string;
  monoOpacity?: number;
  isDarkSurface?: boolean;
}): string {
  const { x, y, size, variant, uid, monoColor = '#FFFFFF', monoOpacity = 0.85, isDarkSurface = true } = options;
  if (variant === 'mono') {
    const scale = size / 100;
    return [
      `<g transform="translate(${x.toFixed(1)}, ${y.toFixed(1)}) scale(${scale.toFixed(4)})" opacity="${monoOpacity}" aria-label="GravityBox Mark">`,
      `<path d="${GRAVITY_ARCH_OUTER_PATH}" fill="${monoColor}" />`,
      `<path d="${GRAVITY_ARCH_INNER_PATH}" fill="${monoColor}" opacity="0.82" />`,
      `</g>`,
    ].join('');
  }

  const r = Math.round(size * 0.24);
  const inset = size * 0.10;
  const innerSize = size - inset * 2;
  const scale = innerSize / 100;
  const strokeCol = isDarkSurface ? 'rgba(255,255,255,0.28)' : 'rgba(15,23,42,0.12)';
  return [
    `<g aria-label="GravityBox Icon">`,
    `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${size}" height="${size}" rx="${r}" fill="url(#gb-squircle-bg-${uid})" stroke="${strokeCol}" stroke-width="1.2" />`,
    `<g transform="translate(${(x + inset).toFixed(1)}, ${(y + inset).toFixed(1)}) scale(${scale.toFixed(4)})">`,
    `<path d="${GRAVITY_ARCH_OUTER_PATH}" fill="url(#gb-arch-outer-${uid})" />`,
    `<path d="${GRAVITY_ARCH_INNER_PATH}" fill="url(#gb-arch-inner-${uid})" />`,
    `</g>`,
    `</g>`,
  ].join('');
}

/**
 * 极微弱重力场同心弧线与双拱门抽象暗纹（用于封面、勋章、护照等核心页的背景品牌识别 DNA）。
 */
function renderGravityFieldTexture(
  width: number,
  height: number,
  cx: number,
  cy: number,
  strokeColor: string,
  opacity: number,
): string {
  const radii = [210, 320, 440, 580, 740];
  const arcs = radii.map((r, i) =>
    `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${strokeColor}" stroke-width="${i % 2 === 0 ? 1.2 : 0.8}" stroke-dasharray="${i === 2 ? '6 10' : 'none'}" opacity="${(opacity * (1 - i * 0.14)).toFixed(3)}" />`,
  );
  // Subtle monumental dual-arch silhouette in background
  const archScale = (width * 0.72) / 100;
  const archX = width - width * 0.56;
  const archY = height * 0.18;
  arcs.push(
    `<g transform="translate(${archX.toFixed(1)}, ${archY.toFixed(1)}) scale(${archScale.toFixed(3)})" opacity="${(opacity * 0.55).toFixed(3)}">`,
    `<path d="${GRAVITY_ARCH_OUTER_PATH}" fill="none" stroke="${strokeColor}" stroke-width="0.45" />`,
    `<path d="${GRAVITY_ARCH_INNER_PATH}" fill="none" stroke="${strokeColor}" stroke-width="0.45" />`,
    `</g>`,
  );
  return `<g aria-hidden="true">${arcs.join('')}</g>`;
}

/**
 * 模型家族专属几何图腾微标（替代粗糙单字母圆圈）。
 */
function renderModelFamilyGlyph(
  modelName: string,
  cx: number,
  cy: number,
  r: number,
  color: string,
  isDarkSurface: boolean,
): string {
  const lower = modelName.toLowerCase();
  const bgAlpha = isDarkSurface ? '0.18' : '0.13';
  const ring = `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${color}" fill-opacity="${bgAlpha}" stroke="${color}" stroke-opacity="0.45" stroke-width="1.2" />`;

  if (lower.includes('claude')) {
    // 8-ray starburst crystalline emblem
    const rays: string[] = [];
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      const r1 = r * 0.18;
      const r2 = i % 2 === 0 ? r * 0.62 : r * 0.44;
      rays.push(
        `<line x1="${(cx + Math.cos(a) * r1).toFixed(1)}" y1="${(cy + Math.sin(a) * r1).toFixed(1)}" x2="${(cx + Math.cos(a) * r2).toFixed(1)}" y2="${(cy + Math.sin(a) * r2).toFixed(1)}" stroke="${color}" stroke-width="${i % 2 === 0 ? 2.4 : 1.8}" stroke-linecap="round" />`,
      );
    }
    return `${ring}<g>${rays.join('')}<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.14).toFixed(1)}" fill="${color}" /></g>`;
  }

  if (lower.includes('gemini')) {
    // Classic 4-point curved star
    const s = r * 0.60;
    const c = s * 0.24;
    const d = `M${cx} ${cy - s} Q${cx + c} ${cy - c} ${cx + s} ${cy} Q${cx + c} ${cy + c} ${cx} ${cy + s} Q${cx - c} ${cy + c} ${cx - s} ${cy} Q${cx - c} ${cy - c} ${cx} ${cy - s} Z`;
    return `${ring}<path d="${d}" fill="${color}" />`;
  }

  if (/(gpt|openai|\bo1\b|\bo3\b|\bo4\b|codex)/.test(lower)) {
    // Hexagonal precision knot
    const pts = Array.from({ length: 6 }, (_, i) => {
      const a = ((i * 60 - 30) * Math.PI) / 180;
      return `${(cx + Math.cos(a) * r * 0.56).toFixed(1)},${(cy + Math.sin(a) * r * 0.56).toFixed(1)}`;
    }).join(' ');
    return `${ring}<polygon points="${pts}" fill="none" stroke="${color}" stroke-width="2.1" stroke-linejoin="round" /><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.18).toFixed(1)}" fill="${color}" />`;
  }

  // Faceted diamond crystal for other families
  const s = r * 0.56;
  const pts = `${cx},${(cy - s).toFixed(1)} ${(cx + s * 0.85).toFixed(1)},${cy} ${cx},${(cy + s).toFixed(1)} ${(cx - s * 0.85).toFixed(1)},${cy}`;
  return `${ring}<polygon points="${pts}" fill="${color}" fill-opacity="0.88" />`;
}

function resolveModelFamilyColor(modelName: string, fallbackIndex: number, isDarkSurface: boolean): string {
  const lower = modelName.toLowerCase();
  if (lower.includes('claude')) {
    if (lower.includes('opus')) return isDarkSurface ? '#A78BFA' : '#6D28D9';
    if (lower.includes('sonnet')) return isDarkSurface ? '#60A5FA' : '#2563EB';
    if (lower.includes('haiku')) return isDarkSurface ? '#38BDF8' : '#0284C7';
    return isDarkSurface ? '#F59E0B' : '#D97706';
  }
  if (lower.includes('gemini')) {
    return lower.includes('flash')
      ? (isDarkSurface ? '#2DD4BF' : '#0D9488')
      : (isDarkSurface ? '#38BDF8' : '#0284C7');
  }
  if (/(gpt|openai|\bo1\b|\bo3\b|\bo4\b)/.test(lower)) {
    return isDarkSurface ? '#34D399' : '#059669';
  }
  const pool = isDarkSurface
    ? ['#60A5FA', '#34D399', '#A78BFA', '#FB7185', '#FBBF24', '#38BDF8']
    : ['#2563EB', '#0D9488', '#6D28D9', '#E11D48', '#D97706', '#0284C7'];
  return pool[fallbackIndex % pool.length]!;
}

// ============================================================================
// Card-specific high-craft SVG charts (Single Insight Card Export 1200 x 760)
// ============================================================================

function renderLineChartSvg(options: {
  x: number;
  y: number;
  w: number;
  h: number;
  p: Palette;
  points: Array<{ label: string; value: number; rough?: boolean; secondaryLabel?: string }>;
  stroke: string;
  areaGradId: string;
  valueFormatter: (v: number) => string;
  referenceLine?: { value: number; label: string };
  targetZoneMin?: number;
  forcePercent?: boolean;
  minValOverride?: number;
}): string {
  const { x, y, w, h, p, points, stroke, areaGradId, valueFormatter, referenceLine, targetZoneMin, forcePercent, minValOverride } = options;
  if (points.length === 0) {
    return `<text x="${x + w / 2}" y="${y + h / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" fill="${p.textMuted}">—</text>`;
  }

  const padL = 66;
  const padR = 20;
  const padT = 18;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const rawMax = Math.max(
    0.01,
    ...points.map(pt => pt.value),
    referenceLine ? referenceLine.value : 0,
  );
  const minVal = minValOverride ?? 0;
  const maxVal = forcePercent ? 100 : computeNiceAxisMax(rawMax, 2);
  const span = Math.max(0.01, maxVal - minVal);

  const zoneSvg = targetZoneMin !== undefined && targetZoneMin < maxVal
    ? (() => {
        const clampedMin = Math.max(minVal, targetZoneMin);
        const zy = y + padT + plotH * (1 - (clampedMin - minVal) / span);
        const zh = Math.max(0, zy - (y + padT));
        return `<rect x="${x + padL}" y="${y + padT}" width="${plotW}" height="${zh.toFixed(1)}" fill="${p.emerald}" fill-opacity="0.075" />`;
      })()
    : '';

  const coords = points.map((pt, idx) => {
    const px = points.length === 1 ? x + padL + plotW / 2 : x + padL + (idx / (points.length - 1)) * plotW;
    const py = y + padT + plotH - (Math.max(0, Math.min(span, pt.value - minVal)) / span) * plotH;
    return { ...pt, px, py };
  });

  const gridLines: string[] = [];
  for (let i = 0; i <= 2; i++) {
    const gy = y + padT + (plotH * i) / 2;
    const gv = maxVal - (span * i) / 2;
    const isBase = i === 2;
    // Avoid overlapping a grey dashed gridline directly on top of the green reference line (e.g. 75% when min=50)
    const collidesRef = !isBase && referenceLine && Math.abs(gv - referenceLine.value) <= span * 0.04;
    if (!collidesRef) {
      gridLines.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
    }
    gridLines.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(valueFormatter(gv))}</text>`);
  }

  const smoothCurvePath = (pts: Array<{ px: number; py: number }>): string => {
    if (pts.length === 0) return '';
    if (pts.length === 1) return `M${pts[0]!.px.toFixed(1)} ${pts[0]!.py.toFixed(1)}`;
    let d = `M${pts[0]!.px.toFixed(1)} ${pts[0]!.py.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)]!;
      const p1 = pts[i]!;
      const p2 = pts[i + 1]!;
      const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
      const cp1x = p1.px + (p2.px - p0.px) / 6;
      const cp1y = Math.max(y + padT, Math.min(y + padT + plotH, p1.py + (p2.py - p0.py) / 6));
      const cp2x = p2.px - (p3.px - p1.px) / 6;
      const cp2y = Math.max(y + padT, Math.min(y + padT + plotH, p2.py - (p3.py - p1.py) / 6));
      d += ` C${cp1x.toFixed(1)} ${cp1y.toFixed(1)} ${cp2x.toFixed(1)} ${cp2y.toFixed(1)} ${p2.px.toFixed(1)} ${p2.py.toFixed(1)}`;
    }
    return d;
  };
  const lineD = smoothCurvePath(coords);
  const areaD = coords.length >= 2 && minVal <= 0
    ? `${lineD} L${coords[coords.length - 1]!.px.toFixed(1)} ${(y + padT + plotH).toFixed(1)} L${coords[0]!.px.toFixed(1)} ${(y + padT + plotH).toFixed(1)} Z`
    : '';

  const refSvg = referenceLine
    ? (() => {
        const clamped = Math.max(minVal, Math.min(maxVal, referenceLine.value));
        const ry = y + padT + plotH - ((clamped - minVal) / span) * plotH;
        return [
          `<line x1="${x + padL}" y1="${ry.toFixed(1)}" x2="${x + padL + plotW}" y2="${ry.toFixed(1)}" stroke="${p.emerald}" stroke-width="1.5" stroke-dasharray="6 5" opacity="0.86" />`,
          `<text x="${x + padL + plotW}" y="${(ry - 7).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${p.emerald}">${escapeXml(referenceLine.label)}</text>`,
        ].join('');
      })()
    : '';

  const labelStep = Math.max(1, Math.ceil(coords.length / 6));
  const xLabels = coords
    .filter((_, i) => i === 0 || i === coords.length - 1 || i % labelStep === 0)
    .map(pt => `<text x="${pt.px.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(pt.label)}</text>`)
    .join('');

  const dots = coords.length <= 24
    ? coords.map(pt => {
        const isDip = targetZoneMin !== undefined && pt.value < targetZoneMin;
        return pt.rough || isDip
          ? `<circle cx="${pt.px.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="5" fill="${p.surface}" stroke="${p.amber}" stroke-width="2.2" />`
          : `<circle cx="${pt.px.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="4.5" fill="${stroke}" stroke="${p.surface}" stroke-width="1.8" />`;
      }).join('')
    : '';

  return [
    zoneSvg,
    ...gridLines,
    refSvg,
    areaD ? `<path d="${areaD}" fill="url(#${areaGradId})" />` : '',
    coords.length >= 2 ? `<path d="${lineD}" fill="none" stroke="${stroke}" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" />` : '',
    dots,
    xLabels,
  ].join('');
}

interface CardExportSpec {
  heroValue: string;
  heroPill: string;
  heroTint: string;
  heroPillBg: string;
  modeTag?: string;
  legendItems: Array<{ label: string; color: string; hollow?: boolean }>;
  heatmapScale?: { tint: string; lowLabel: string; highLabel: string };
  fallbackLegendText?: string;
  chartSvg: string;
}

function buildMinimalistCardVisual(
  cardId: InsightCardId,
  report: InsightsReport,
  subMode: number,
  x: number,
  y: number,
  w: number,
  h: number,
  p: Palette,
  isDark: boolean,
  uid: string,
): CardExportSpec {
  const isEn = report.meta.locale === 'en';
  const card = report.cards[cardId];
  const blue = isDark ? '#5AA9FF' : '#256FE0';
  const emerald = isDark ? '#4CD495' : '#218C5B';
  const emeraldBar = isDark ? 'rgba(76,212,149,0.76)' : 'rgba(33,140,91,0.74)';
  const indigo = isDark ? '#8A94FF' : '#525EE0';
  const teal = isDark ? '#4CC9C8' : '#16888A';
  const orange = isDark ? '#F0A94B' : '#C07318';
  const purple = isDark ? '#B983FF' : '#7C3AED';
  const mutedGray = isDark ? 'rgba(156,163,175,0.55)' : 'rgba(100,116,139,0.48)';
  const pillBg = (hex: string) => isDark ? `${hex}26` : `${hex}18`;

  const renderDonutBreakdownSvg = (
    centerValue: string,
    centerLabel: string,
    items: Array<{ label: string; sharePct: number; rightText: string; color: string }>,
    showOtherSlice = false,
  ): string => {
    if (items.length === 0) return '';
    const leftW = Math.min(340, w * 0.36);
    const cx = x + leftW * 0.48;
    const cy = y + h * 0.50;
    const midR = Math.min(leftW * 0.36, h * 0.39);
    const strokeW = Math.max(18, Math.min(26, midR * 0.30));
    const sumPct = items.reduce((acc, it) => acc + Math.max(0, it.sharePct), 0);
    const denom = showOtherSlice ? Math.max(100, sumPct) : Math.max(0.001, sumPct);
    const visibleCount = items.filter(it => it.sharePct > 0.2).length + (showOtherSlice && sumPct < 99.4 ? 1 : 0);
    const gapDeg = visibleCount > 1 ? 2.0 : 0;
    const polar = (deg: number) => {
      const rad = ((deg - 90) * Math.PI) / 180;
      return { px: cx + Math.cos(rad) * midR, py: cy + Math.sin(rad) * midR };
    };
    const arcD = (sDeg: number, eDeg: number) => {
      const span = Math.max(0.5, Math.min(359.4, eDeg - sDeg));
      const p1 = polar(sDeg);
      const p2 = polar(sDeg + span);
      return `M ${p1.px.toFixed(1)} ${p1.py.toFixed(1)} A ${midR.toFixed(1)} ${midR.toFixed(1)} 0 ${span > 180 ? 1 : 0} 1 ${p2.px.toFixed(1)} ${p2.py.toFixed(1)}`;
    };

    const parts: string[] = [
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${midR.toFixed(1)}" fill="none" stroke="${p.grid}" stroke-width="${strokeW.toFixed(1)}" />`,
    ];
    let curDeg = 0;
    for (const it of items) {
      const rawDeg = (Math.max(0, it.sharePct) / denom) * 360;
      if (rawDeg <= 0.4) continue;
      const sDeg = curDeg + gapDeg / 2;
      const eDeg = sDeg + Math.max(0.8, rawDeg - gapDeg);
      curDeg += rawDeg;
      parts.push(`<path d="${arcD(sDeg, eDeg)}" fill="none" stroke="${it.color}" stroke-width="${strokeW.toFixed(1)}" stroke-linecap="butt" />`);
    }
    if (showOtherSlice && sumPct < 99.4) {
      const remDeg = ((100 - sumPct) / denom) * 360;
      if (remDeg > 1.2) {
        parts.push(`<path d="${arcD(curDeg + gapDeg / 2, curDeg + remDeg - gapDeg / 2)}" fill="none" stroke="${mutedGray}" stroke-width="${strokeW.toFixed(1)}" stroke-opacity="0.45" stroke-linecap="butt" />`);
      }
    }
    parts.push(`<text x="${cx.toFixed(1)}" y="${(cy - 3).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="${centerValue.length > 7 ? 20 : 25}" font-weight="700" fill="${p.textPrimary}">${escapeXml(centerValue)}</text>`);
    parts.push(`<text x="${cx.toFixed(1)}" y="${(cy + 20).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textSecondary}">${escapeXml(centerLabel)}</text>`);

    const rightX = x + leftW + 24;
    const rightW = w - leftW - 28;
    const rowH = Math.min(50, Math.floor((h - 8) / Math.max(1, items.length)));
    const startY = y + Math.max(4, Math.floor((h - rowH * items.length) / 2));
    items.forEach((it, idx) => {
      const ry = startY + idx * rowH;
      const midY = ry + rowH / 2;
      if (idx > 0) {
        parts.push(`<line x1="${rightX}" y1="${ry}" x2="${rightX + rightW}" y2="${ry}" stroke="${p.grid}" stroke-width="1" stroke-opacity="0.65" />`);
      }
      parts.push(`<circle cx="${rightX + 5}" cy="${midY.toFixed(1)}" r="4.8" fill="${it.color}" />`);
      parts.push(`<text x="${rightX + 18}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="15.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(it.label, 28))}</text>`);
      parts.push(`<text x="${rightX + rightW}" y="${(midY + 5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="14.5" font-weight="600" fill="${p.textSecondary}">${escapeXml(it.rightText)}</text>`);
    });
    return parts.join('');
  };

  const renderHandoffFlowSvg = (
    items: Array<{ fromName: string; toName: string; fromColor: string; toColor: string; count: number; sharePct: number }>,
  ): string => {
    if (items.length === 0) return '';
    const padX = 8;
    const usableW = w - padX * 2;
    const maxCount = Math.max(1, ...items.map(it => it.count));
    const rowH = Math.min(58, Math.floor((h - 8) / items.length));
    const startY = y + Math.max(4, Math.floor((h - rowH * items.length) / 2));
    const statW = 104;
    const nodeW = Math.min(280, Math.floor((usableW - statW - 44) * 0.36));
    const flowW = Math.max(80, usableW - nodeW * 2 - statW - 36);
    const pillH = 34;
    const parts: string[] = [];

    items.forEach((it, idx) => {
      const midY = startY + idx * rowH + rowH / 2;
      const leftX = x + padX;
      const flowX = leftX + nodeW + 12;
      const flowEndX = flowX + flowW;
      const rightX = flowEndX + 12;
      const gradId = `gb-flow-${uid}-${idx}`;

      parts.push(`<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${it.fromColor}" stop-opacity="0.78" /><stop offset="100%" stop-color="${it.toColor}" stop-opacity="0.96" /></linearGradient></defs>`);
      parts.push(`<rect x="${leftX}" y="${(midY - pillH / 2).toFixed(1)}" width="${nodeW}" height="${pillH}" rx="10" fill="${p.surfaceAlt}" stroke="${p.border}" stroke-width="1" />`);
      parts.push(`<circle cx="${leftX + 14}" cy="${midY.toFixed(1)}" r="4.5" fill="${it.fromColor}" />`);
      parts.push(`<text x="${leftX + 26}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="14" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(it.fromName, 20))}</text>`);

      const trackW = flowW - 12;
      const fillW = Math.max(18, trackW * Math.max(0.16, it.count / maxCount));
      parts.push(`<rect x="${flowX}" y="${(midY - 3.5).toFixed(1)}" width="${trackW}" height="7" rx="3.5" fill="${p.grid}" />`);
      parts.push(`<rect x="${flowX}" y="${(midY - 4).toFixed(1)}" width="${fillW.toFixed(1)}" height="8" rx="4" fill="url(#${gradId})" />`);
      parts.push(`<path d="M${(flowEndX - 9).toFixed(1)} ${(midY - 5.5).toFixed(1)} L${flowEndX.toFixed(1)} ${midY.toFixed(1)} L${(flowEndX - 9).toFixed(1)} ${(midY + 5.5).toFixed(1)} Z" fill="${it.toColor}" />`);

      parts.push(`<rect x="${rightX}" y="${(midY - pillH / 2).toFixed(1)}" width="${nodeW}" height="${pillH}" rx="10" fill="${p.surfaceAlt}" stroke="${p.border}" stroke-width="1" />`);
      parts.push(`<circle cx="${rightX + 14}" cy="${midY.toFixed(1)}" r="4.5" fill="${it.toColor}" />`);
      parts.push(`<text x="${rightX + 26}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="14" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(it.toName, 20))}</text>`);

      const rightEdge = x + w - padX;
      parts.push(`<text x="${rightEdge}" y="${(it.sharePct > 0.5 ? midY - 1 : midY + 5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="15.5" font-weight="700" fill="${p.textPrimary}">${it.count}×</text>`);
      if (it.sharePct > 0.5) {
        parts.push(`<text x="${rightEdge}" y="${(midY + 16).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${Math.round(it.sharePct)}%</text>`);
      }
    });
    return parts.join('');
  };

  const renderHorizontalRows = (
    items: Array<{ label: string; sharePct: number; rightText: string; color: string }>,
    verticalRefPct?: { value: number; label: string },
    footerRail?: { leftLabel: string; rightLabel: string; leftPct: number; leftColor: string; rightColor: string },
  ): string => {
    if (items.length === 0) return '';
    const padX = 8;
    const barW = w - padX * 2;
    const topReserve = verticalRefPct ? 22 : 4;
    const footerReserve = footerRail ? 52 : 6;
    const rowH = Math.min(52, Math.floor((h - topReserve - footerReserve) / Math.max(1, items.length)));
    const parts: string[] = [];

    items.forEach((item, idx) => {
      const ry = y + topReserve + idx * rowH;
      parts.push(`<circle cx="${x + padX + 5}" cy="${ry + 12}" r="4.5" fill="${item.color}" />`);
      parts.push(`<text x="${x + padX + 18}" y="${ry + 17}" font-family="${SANS_FONT}" font-size="15.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(item.label, 38))}</text>`);
      parts.push(`<text x="${x + padX + barW}" y="${ry + 17}" text-anchor="end" font-family="${MONO_FONT}" font-size="14" font-weight="600" fill="${p.textSecondary}">${escapeXml(item.rightText)}</text>`);
      const trackY = ry + 26;
      const fillW = item.sharePct > 0 ? Math.max(6, barW * (Math.max(0, Math.min(100, item.sharePct)) / 100)) : 0;
      parts.push(`<rect x="${x + padX}" y="${trackY}" width="${barW}" height="9" rx="4.5" fill="${p.grid}" />`);
      if (fillW > 0) {
        parts.push(`<rect x="${x + padX}" y="${trackY}" width="${fillW.toFixed(1)}" height="9" rx="4.5" fill="${item.color}" />`);
      }
    });

    if (verticalRefPct && verticalRefPct.value > 0 && verticalRefPct.value < 100) {
      const rx = x + padX + barW * (verticalRefPct.value / 100);
      const bottomY = y + topReserve + items.length * rowH - 8;
      parts.push(`<line x1="${rx.toFixed(1)}" y1="${y + 18}" x2="${rx.toFixed(1)}" y2="${bottomY}" stroke="${emerald}" stroke-width="1.4" stroke-dasharray="4 4" stroke-opacity="0.80" />`);
      parts.push(`<text x="${Math.min(x + padX + barW - 4, Math.max(x + padX + 4, rx)).toFixed(1)}" y="${y + 13}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${emerald}">${escapeXml(verticalRefPct.label)}</text>`);
    }

    if (footerRail) {
      const fy = y + h - 40;
      const lw = barW * (Math.max(0, Math.min(100, footerRail.leftPct)) / 100);
      parts.push(`<text x="${x + padX}" y="${fy + 12}" font-family="${MONO_FONT}" font-size="13" font-weight="600" fill="${p.textSecondary}">${escapeXml(footerRail.leftLabel)}</text>`);
      parts.push(`<text x="${x + padX + barW}" y="${fy + 12}" text-anchor="end" font-family="${MONO_FONT}" font-size="13" font-weight="600" fill="${footerRail.rightColor}">${escapeXml(footerRail.rightLabel)}</text>`);
      parts.push(`<rect x="${x + padX}" y="${fy + 22}" width="${barW}" height="9.5" rx="4.75" fill="${footerRail.rightColor}" fill-opacity="0.24" />`);
      if (lw > 0) {
        parts.push(`<rect x="${x + padX}" y="${fy + 22}" width="${lw.toFixed(1)}" height="9.5" rx="4.75" fill="${footerRail.leftColor}" />`);
      }
    }
    return parts.join('');
  };

  if (cardId === 'compute_value') {
    const data: ComputeValueCardData = report.cards.compute_value.data;
    const pricingCoverage = (data as { pricing_coverage?: string }).pricing_coverage;
    if (pricingCoverage === 'unpriced' || pricingCoverage === 'empty') {
      const cx = x + w / 2;
      const cy = y + h / 2;
      const msgTitle = pricingCoverage === 'unpriced'
        ? (isEn ? 'Unpriced Model(s) — Token Volume Only' : '当前模型未配置定价 · 仅统计 Token 吞吐')
        : (isEn ? 'No Compute Cost Records Yet' : '暂无算力消费记录');
      const msgSub = pricingCoverage === 'unpriced'
        ? (isEn ? 'GravityBox never fabricates $0.00 cost when model pricing is unavailable.' : '本地账本绝不伪造 $0.00 账单，待定价表同步后自动重算。')
        : (isEn ? 'Start coding in Antigravity to populate local compute telemetry.' : '开始使用 Antigravity 后将自动在本地记录等效算力消费。');
      return {
        heroValue: card.headline_value || (isEn ? 'Unpriced' : '未计价'),
        heroPill: card.badge || card.headline_unit || '',
        heroTint: orange,
        heroPillBg: pillBg(orange),
        modeTag: isEn ? 'Unpriced' : '未计价',
        legendItems: [],
        fallbackLegendText: isEn ? 'Honest pricing guard · Zero synthetic cost' : '诚实计价保护 · 绝不伪造 $0.00 费用',
        chartSvg: [
          `<rect x="${x + 12}" y="${y + 18}" width="${w - 24}" height="${h - 36}" rx="18" fill="${p.surfaceAlt}" stroke="${p.border}" stroke-dasharray="6 6" />`,
          `<text x="${cx}" y="${cy - 14}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="19" font-weight="700" fill="${p.textPrimary}">${escapeXml(msgTitle)}</text>`,
          `<text x="${cx}" y="${cy + 20}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="14.5" fill="${p.textSecondary}">${escapeXml(msgSub)}</text>`,
        ].join(''),
      };
    }

    const buckets = data.buckets.slice(-18);
    const computeSlicedNote = data.buckets.length > 18 ? (isEn ? ' · Last 18' : ' · 近 18 期') : '';
    const isPartialPricing = pricingCoverage === 'partial';
    const pricedTokenPct = typeof data.priced_token_pct === 'number' && Number.isFinite(data.priced_token_pct)
      ? Math.round(data.priced_token_pct)
      : 0;
    const partialTag = isPartialPricing
      ? (isEn ? `${pricedTokenPct}% priced` : `已计价 ${pricedTokenPct}%`)
      : '';
    const savePct = data.cache_save_pct;
    if (subMode === 2 && data.cost_breakdown?.has_breakdown) {
      const cb = data.cost_breakdown;
      const rows = [
        { label: isEn ? 'Output' : '模型输出', usd: Math.max(0, cb.output_usd), color: indigo },
        { label: isEn ? 'Uncached Input' : '新增输入', usd: Math.max(0, cb.input_usd), color: blue },
        { label: isEn ? 'Cache Write' : '缓存写入', usd: Math.max(0, cb.cache_write_usd), color: orange },
        { label: isEn ? 'Cached Read' : '缓存命中', usd: Math.max(0, cb.cache_read_usd), color: teal },
      ];
      const totalUsd = Math.max(0.0001, rows.reduce((acc, r) => acc + r.usd, 0));
      const basePill = card.headline_unit || '';
      return {
        heroValue: card.headline_value || '—',
        heroPill: partialTag ? (basePill ? `${basePill} · ${partialTag}` : partialTag) : basePill,
        heroTint: emerald,
        heroPillBg: pillBg(emerald),
        modeTag: isEn ? 'Cost Anatomy' : '成本解剖',
        legendItems: [],
        fallbackLegendText: isPartialPricing
          ? (isEn ? `Priced portion only (${pricedTokenPct}% token coverage)` : `仅统计已计价部分（覆盖 ${pricedTokenPct}% Token）`)
          : (isEn ? 'Net spend composition across output, input & prompt cache' : '按净等效花费构成拆解 · 环形呈现四项占比'),
        chartSvg: renderDonutBreakdownSvg(
          formatPosterUsd(totalUsd),
          isEn ? 'Net Spend' : '净花费',
          rows.map(r => {
            const pct = (r.usd / totalUsd) * 100;
            return {
              label: r.label,
              sharePct: pct,
              rightText: `${formatPosterUsd(r.usd)} · ${pct.toFixed(1)}%`,
              color: r.color,
            };
          }),
          false,
        ),
      };
    }

    if (subMode === 1) {
      const pts = buckets
        .filter(b => b.pricing_status !== 'unpriced' && b.pricing_status !== 'empty' && b.save_pct !== null)
        .map(b => {
          const gross = b.gross_usd ?? Math.max(0, b.usd + b.cache_saved_usd);
          const pct = typeof b.save_pct === 'number' ? b.save_pct : (gross > 0 ? (b.cache_saved_usd / gross) * 100 : 0);
          return { label: b.label, value: pct };
        });
      const minPct = pts.length > 0 ? Math.min(0, ...pts.map(pt => pt.value)) : 0;
      const minValOverride = minPct < 0 ? Math.floor(minPct / 20) * 20 : 0;
      const hasSavePct = data.pricing_coverage !== 'unpriced' && data.pricing_coverage !== 'empty' && pts.length > 0;
      const basePill = card.headline_unit || '';
      return {
        heroValue: hasSavePct ? `${savePct.toFixed(1)}%` : '—',
        heroPill: partialTag ? (basePill ? `${basePill} · ${partialTag}` : partialTag) : basePill,
        heroTint: emerald,
        heroPillBg: pillBg(emerald),
        modeTag: `${isEn ? 'Cost-Cut Rate' : '降本率'}${computeSlicedNote}`,
        legendItems: [
          {
            label: isPartialPricing
              ? (isEn ? `Cache Cost-Cut Rate · ${pricedTokenPct}% priced` : `每期缓存降本率 · 已计价 ${pricedTokenPct}%`)
              : (isEn ? 'Cache Cost-Cut Rate (%)' : '每期缓存降本率（%）'),
            color: emerald,
          },
        ],
        chartSvg: renderLineChartSvg({
          x, y, w, h, p,
          points: pts,
          stroke: emerald,
          areaGradId: `gb-area-emerald-${uid}`,
          valueFormatter: v => `${Math.round(v)}%`,
          referenceLine: hasSavePct ? { value: savePct, label: `${isEn ? 'Overall' : '综合'} ${savePct.toFixed(1)}%` } : undefined,
          forcePercent: true,
          minValOverride,
        }),
      };
    }

    const baseHeroPill = savePct > 0 && card.headline_unit
      ? `${card.headline_unit} · ${isEn ? `-${savePct.toFixed(1)}%` : `降本 ${savePct.toFixed(1)}%`}`
      : (card.headline_unit || '');
    const heroPill = partialTag
      ? (baseHeroPill ? `${baseHeroPill} · ${partialTag}` : partialTag)
      : baseHeroPill;
    const padL = 68;
    const padR = 20;
    const padT = 16;
    const padB = 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const rawMax = Math.max(
      0.01,
      ...buckets.map(b => b.pricing_status === 'unpriced' ? 0 : Math.max(b.usd, b.gross_usd ?? (b.usd + Math.max(0, b.cache_saved_usd)))),
    );
    const maxVal = computeNiceAxisMax(rawMax, 2);
    const parts: string[] = [];

    for (let i = 0; i <= 2; i++) {
      const gy = y + padT + (plotH * i) / 2;
      const gv = maxVal * (1 - i / 2);
      const isBase = i === 2;
      parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
      parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(formatPosterUsd(gv, true))}</text>`);
    }

    let hasUnpricedBucket = false;
    if (buckets.length > 0) {
      const slotW = plotW / buckets.length;
      const barW = Math.max(12, Math.min(64, slotW * 0.56));
      const cr = Math.min(7, barW / 2);
      const step = Math.max(1, Math.ceil(buckets.length / 6));
      const baseBottom = y + padT + plotH;
      buckets.forEach((b, idx) => {
        const bx = x + padL + idx * slotW + (slotW - barW) / 2;
        if (b.pricing_status === 'unpriced') {
          hasUnpricedBucket = true;
          const gapH = Math.max(12, plotH * 0.16);
          parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - gapH).toFixed(1)}" width="${barW.toFixed(1)}" height="${gapH.toFixed(1)}" rx="${cr.toFixed(1)}" fill="${p.surfaceAlt}" stroke="${p.borderStrong}" stroke-width="1.2" stroke-dasharray="3 3" />`);
        } else {
          const spendH = b.usd > 0 ? Math.max(5, (b.usd / maxVal) * plotH) : 0;
          const savedH = b.cache_saved_usd > 0 ? Math.max(5, (b.cache_saved_usd / maxVal) * plotH) : 0;
          if (spendH > 0) {
            parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - spendH).toFixed(1)}" width="${barW.toFixed(1)}" height="${spendH.toFixed(1)}" rx="${cr.toFixed(1)}" fill="${blue}" />`);
          }
          if (savedH > 0) {
            const gapY = spendH > 0 ? 3 : 0;
            const topY = Math.max(y + padT, baseBottom - spendH - gapY - savedH);
            const clampedH = Math.max(0, baseBottom - spendH - gapY - topY);
            if (clampedH > 1) {
              parts.push(`<rect x="${bx.toFixed(1)}" y="${topY.toFixed(1)}" width="${barW.toFixed(1)}" height="${clampedH.toFixed(1)}" rx="${cr.toFixed(1)}" fill="${emeraldBar}" />`);
            }
          }
        }
        if (idx === 0 || idx === buckets.length - 1 || idx % step === 0) {
          parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(b.label)}</text>`);
        }
      });
    }

    const computeLegendItems: Array<{ label: string; color: string; hollow?: boolean }> = [
      {
        label: isPartialPricing
          ? (isEn ? `Actual Cost (${pricedTokenPct}% priced)` : `已计价花费（${pricedTokenPct}%）`)
          : (isEn ? 'Actual Cost' : '实际花费'),
        color: blue,
      },
      { label: isEn ? 'Cache Savings' : '缓存节省', color: emeraldBar },
    ];
    if (hasUnpricedBucket || isPartialPricing) {
      computeLegendItems.push({ label: isEn ? 'Unpriced Gap' : '未计价缺口', color: p.textMuted, hollow: true });
    }

    return {
      heroValue: card.headline_value || '—',
      heroPill,
      heroTint: emerald,
      heroPillBg: pillBg(emerald),
      modeTag: `${isEn ? 'Bill Comparison' : '账单对比'}${computeSlicedNote}`,
      legendItems: computeLegendItems,
      chartSvg: parts.join(''),
    };
  }

  if (cardId === 'model_mix') {
    const data: ModelMixCardData = report.cards.model_mix.data;
    const palette = [indigo, emerald, purple, orange, teal, mutedGray];
    if (subMode === 0 && Array.isArray(data.trend_buckets) && data.trend_buckets.length > 0 && Array.isArray(data.trend_models) && data.trend_models.length > 0) {
      const nonEmptyBuckets = data.trend_buckets.filter(b => !(b as { is_empty?: boolean }).is_empty && (b.total_tokens ?? 0) > 0);
      const sourceBuckets = nonEmptyBuckets.length > 0 ? nonEmptyBuckets : data.trend_buckets;
      const buckets = sourceBuckets.slice(-14);
      const modelMixSlicedNote = sourceBuckets.length > 14 ? (isEn ? ' · Last 14' : ' · 近 14 期') : '';
      const keys = data.trend_models.slice(0, 3);
      const labelMap = data.trend_model_labels ?? {};
      const seriesList: Array<{ name: string; color: string; dashed?: boolean; values: number[] }> = keys.map((k, idx) => ({
        name: sanitizePosterPublicLabel(labelMap[k] || k, 'Custom Model'),
        color: palette[idx % palette.length]!,
        values: buckets.map(b => Math.max(0, Math.min(100, Number(b.shares[k] ?? 0)))),
      }));
      const otherValues = buckets.map(b => {
        if ((b.total_tokens ?? 0) <= 0) return 0;
        const sum = keys.reduce((acc, k) => acc + Math.max(0, Number(b.shares[k] ?? 0)), 0);
        return Math.max(0, 100 - sum);
      });
      if (Math.max(...otherValues) > 2.5) {
        seriesList.push({
          name: isEn ? 'Others' : '其他',
          color: mutedGray,
          dashed: true,
          values: otherValues,
        });
      }
      const legendItems = seriesList.map(s => ({ label: s.name, color: s.color }));

      const padL = 58;
      const padR = 20;
      const padT = 16;
      const padB = 34;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const peakShare = Math.max(10, ...seriesList.flatMap(s => s.values));
      const maxVal = peakShare <= 50 ? 60 : peakShare <= 75 ? 80 : 100;
      const parts: string[] = [];

      for (let i = 0; i <= 2; i++) {
        const gy = y + padT + (plotH * i) / 2;
        const gv = Math.round(maxVal * (1 - i / 2));
        const isBase = i === 2;
        parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
        parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
      }

      const stepX = buckets.length === 1 ? 0 : plotW / (buckets.length - 1);
      const buildSmooth = (pts: Array<{ px: number; py: number }>) => {
        if (pts.length === 0) return '';
        let d = `M${pts[0]!.px.toFixed(1)} ${pts[0]!.py.toFixed(1)}`;
        for (let i = 0; i < pts.length - 1; i++) {
          const p0 = pts[Math.max(0, i - 1)]!;
          const p1 = pts[i]!;
          const p2 = pts[i + 1]!;
          const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
          const cp1x = p1.px + (p2.px - p0.px) / 6;
          const cp1y = Math.max(y + padT, Math.min(y + padT + plotH, p1.py + (p2.py - p0.py) / 6));
          const cp2x = p2.px - (p3.px - p1.px) / 6;
          const cp2y = Math.max(y + padT, Math.min(y + padT + plotH, p2.py - (p3.py - p1.py) / 6));
          d += ` C${cp1x.toFixed(1)} ${cp1y.toFixed(1)} ${cp2x.toFixed(1)} ${cp2y.toFixed(1)} ${p2.px.toFixed(1)} ${p2.py.toFixed(1)}`;
        }
        return d;
      };

      for (const s of [...seriesList].reverse()) {
        const coords = s.values.map((val, idx) => ({
          px: buckets.length === 1 ? x + padL + plotW / 2 : x + padL + idx * stepX,
          py: y + padT + plotH - (Math.min(maxVal, Math.max(0, val)) / maxVal) * plotH,
        }));
        if (coords.length >= 2) {
          parts.push(`<path d="${buildSmooth(coords)}" fill="none" stroke="${s.color}" stroke-width="${s.dashed ? 1.8 : 2.8}" stroke-linecap="round" stroke-linejoin="round"${s.dashed ? ' stroke-dasharray="5 5"' : ''} />`);
        }
        for (const pt of coords) {
          parts.push(`<circle cx="${pt.px.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="${s.dashed ? 3.2 : 4.2}" fill="${s.color}" stroke="${p.surface}" stroke-width="1.6" />`);
        }
      }

      const labelStep = Math.max(1, Math.ceil(buckets.length / 6));
      buckets.forEach((b, idx) => {
        if (idx === 0 || idx === buckets.length - 1 || idx % labelStep === 0) {
          const lx = buckets.length === 1 ? x + padL + plotW / 2 : x + padL + idx * stepX;
          parts.push(`<text x="${lx.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(b.label)}</text>`);
        }
      });

      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: indigo,
        heroPillBg: pillBg(indigo),
        modeTag: `${isEn ? 'Trend' : '趋势演变'}${modelMixSlicedNote}`,
        legendItems,
        chartSvg: parts.join(''),
      };
    }

    if (subMode === 2 && Array.isArray(data.handoff_pairs) && data.handoff_pairs.length > 0) {
      const colorByModel = new Map<string, string>();
      data.top_models.slice(0, 5).forEach((m, idx) => {
        const c = palette[idx % palette.length]!;
        colorByModel.set(m.model, c);
        colorByModel.set(m.display_name, c);
      });
      const flowRows = data.handoff_pairs.slice(0, 4).filter(h => h.count > 0).map(h => {
        const fName = sanitizePosterPublicLabel(h.from_display_name || h.from_model, 'Custom Model');
        const tName = sanitizePosterPublicLabel(h.to_display_name || h.to_model, 'Custom Model');
        return {
          fromName: fName,
          toName: tName,
          fromColor: colorByModel.get(h.from_model) ?? colorByModel.get(fName) ?? indigo,
          toColor: colorByModel.get(h.to_model) ?? colorByModel.get(tName) ?? emerald,
          count: h.count,
          sharePct: h.share_pct,
        };
      });
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: indigo,
        heroPillBg: pillBg(indigo),
        modeTag: isEn ? 'Handoffs' : '模型接力',
        legendItems: [],
        fallbackLegendText: isEn ? 'Top In-Session Model Handoffs' : '常见会话内模型接力',
        chartSvg: renderHandoffFlowSvg(flowRows),
      };
    }

    const topRows = data.top_models.slice(0, 5).map((m, idx) => ({
      label: m.display_name,
      sharePct: m.share_pct,
      rightText: isEn ? `${m.share_pct.toFixed(1)}% · ${m.requests} calls` : `${m.share_pct.toFixed(1)}% · ${m.requests} 次`,
      color: palette[idx % palette.length]!,
    }));
    const topShareText = topRows.length > 0 ? `${Math.round(topRows[0]!.sharePct)}%` : '—';
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: indigo,
      heroPillBg: pillBg(indigo),
      modeTag: isEn ? 'Model Share' : '模型占比',
      legendItems: [],
      fallbackLegendText: isEn ? 'Ranked by token share across active models' : '按模型消耗占比排序 · 环形呈现主力分布',
      chartSvg: renderDonutBreakdownSvg(
        topShareText,
        isEn ? 'Top Share' : '主力占比',
        topRows,
        true,
      ),
    };
  }

  if (cardId === 'cache_hit') {
    const data: CacheHitCardData = report.cards.cache_hit.data;
    const freshMint = isDark ? '#36D3BA' : '#12A594';
    const softAmber = isDark ? '#F5B95B' : '#E59A3B';
    if (subMode === 2 && Array.isArray(data.prompt_size_buckets) && data.prompt_size_buckets.length > 0) {
      const psLabels: Record<string, string> = { le_32k: '≤32K', '32k_100k': '32–100K', '100k_200k': '100–200K', gt_200k: '>200K' };
      const psOpacities = [0.60, 0.74, 0.87, 0.98];
      const padL = 54;
      const padR = 20;
      const padT = 26;
      const padB = 46;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const parts: string[] = [];
      for (let i = 0; i <= 2; i++) {
        const gy = y + padT + (plotH * i) / 2;
        const gv = Math.round(100 * (1 - i / 2));
        const isBase = i === 2;
        parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.1 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
        parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
      }
      const slotW = plotW / data.prompt_size_buckets.length;
      const barW = Math.min(82, slotW * 0.42);
      const baseBottom = y + padT + plotH;
      data.prompt_size_buckets.forEach((b, idx) => {
        const bx = x + padL + idx * slotW + (slotW - barW) / 2;
        const hitVal = typeof b.hit_rate_pct === 'number' ? Math.max(0, Math.min(100, b.hit_rate_pct)) : 0;
        const bh = b.requests > 0 && hitVal > 0 ? Math.max(6, (hitVal / 100) * plotH) : 0;
        parts.push(`<rect x="${bx.toFixed(1)}" y="${(y + padT).toFixed(1)}" width="${barW.toFixed(1)}" height="${plotH.toFixed(1)}" rx="10" fill="${p.grid}" fill-opacity="0.55" />`);
        if (bh > 0) {
          parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="10" fill="${freshMint}" fill-opacity="${psOpacities[idx % psOpacities.length]}" />`);
        }
        const topText = typeof b.hit_rate_pct === 'number' ? `${hitVal.toFixed(1)}%` : '—';
        const subText = b.requests > 0 ? (isEn ? `${Math.round(b.share_pct)}% calls` : `占 ${Math.round(b.share_pct)}%`) : '0%';
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + padT - 9).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textPrimary}">${topText}</text>`);
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 19).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textSecondary}">${escapeXml(psLabels[b.id] ?? b.id)}</text>`);
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 36).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="11.5" fill="${p.textMuted}">${escapeXml(subText)}</text>`);
      });
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: freshMint,
        heroPillBg: pillBg(freshMint),
        modeTag: isEn ? 'Context Size' : '上下文长度',
        legendItems: [{ label: isEn ? 'Cache hit rate by single-request context size' : '按单次上下文输入长度统计缓存命中率', color: freshMint }],
        chartSvg: parts.join(''),
      };
    }

    if (subMode === 1 && Array.isArray(data.by_model) && data.by_model.length > 0) {
      const models = data.by_model.slice(0, 5);
      const hasAnyWrite = models.some(m => (m.write_share_pct ?? 0) >= 0.5);
      const padL = 54;
      const padR = 20;
      const padT = 26;
      const padB = 34;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const slotW = plotW / models.length;
      const barW = Math.min(68, Math.max(30, slotW * 0.38));
      const baseBottom = y + padT + plotH;
      const mintGradId = `gb-cache-mint-${uid}`;
      const parts: string[] = [
        `<defs><linearGradient id="${mintGradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${freshMint}" stop-opacity="0.90" /><stop offset="100%" stop-color="${freshMint}" stop-opacity="0.66" /></linearGradient></defs>`,
      ];

      for (let i = 0; i <= 2; i++) {
        const gy = y + padT + (plotH * i) / 2;
        const gv = Math.round(100 * (1 - i / 2));
        const isBase = i === 2;
        parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.1 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
        parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
      }

      models.forEach((m, idx) => {
        const bx = x + padL + idx * slotW + (slotW - barW) / 2;
        const clipId = `gb-cache-col-${uid}-${idx}`;
        const rate = Math.max(0, Math.min(100, m.hit_rate_pct));
        const writePct = Math.max(0, Math.min(100 - rate, m.write_share_pct ?? 0));
        parts.push(`<defs><clipPath id="${clipId}"><rect x="${bx.toFixed(1)}" y="${(y + padT).toFixed(1)}" width="${barW.toFixed(1)}" height="${plotH.toFixed(1)}" rx="10" /></clipPath></defs>`);
        parts.push(`<rect x="${bx.toFixed(1)}" y="${(y + padT).toFixed(1)}" width="${barW.toFixed(1)}" height="${plotH.toFixed(1)}" rx="10" fill="${p.grid}" fill-opacity="0.62" stroke="${p.border}" stroke-width="0.8" />`);
        let curBottom = baseBottom;
        const segParts: string[] = [];
        if (rate > 0.1) {
          const sh = (rate / 100) * plotH;
          const sy = curBottom - sh;
          segParts.push(`<rect x="${bx.toFixed(1)}" y="${sy.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, sh).toFixed(1)}" fill="url(#${mintGradId})" />`);
          curBottom = sy;
        }
        if (writePct >= 0.5) {
          const sh = (writePct / 100) * plotH;
          const sy = curBottom - sh;
          segParts.push(`<rect x="${bx.toFixed(1)}" y="${sy.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, sh - 2).toFixed(1)}" fill="${softAmber}" fill-opacity="0.86" />`);
        }
        parts.push(`<g clip-path="url(#${clipId})">${segParts.join('')}</g>`);
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + padT - 9).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="700" fill="${p.textPrimary}">${rate.toFixed(1)}%</text>`);
        const shortLbl = m.short_name || m.display_name;
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 22).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="12.5" font-weight="500" fill="${p.textSecondary}">${escapeXml(truncateVisual(shortLbl, 15))}</text>`);
      });

      const legendItems: Array<{ label: string; color: string }> = [
        { label: isEn ? 'Cached Read' : '缓存命中', color: freshMint },
      ];
      if (hasAnyWrite) {
        legendItems.push({ label: isEn ? 'Cache Write' : '缓存写入', color: softAmber });
      }
      legendItems.push({ label: isEn ? 'Uncached Input' : '未命中输入', color: p.grid });

      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: freshMint,
        heroPillBg: pillBg(freshMint),
        modeTag: isEn ? 'By Model' : '模型对比',
        legendItems,
        chartSvg: parts.join(''),
      };
    }
    const minRate = data.buckets.length > 0 ? Math.min(...data.buckets.map(b => b.hit_rate_pct)) : 0;
    const adaptiveMin = minRate >= 50 ? 50 : 0;
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: teal,
      heroPillBg: pillBg(teal),
      modeTag: isEn ? 'Stability Trend' : '稳定性趋势',
      legendItems: [
        { label: isEn ? 'Hit Rate Trend' : '命中率走势', color: teal },
        { label: isEn ? '≥75% Healthy Zone' : '≥75% 高复用区', color: emeraldBar },
      ],
      chartSvg: renderLineChartSvg({
        x, y, w, h, p,
        points: data.buckets.map(b => ({ label: b.label, value: b.hit_rate_pct })),
        stroke: teal,
        areaGradId: `gb-area-emerald-${uid}`,
        valueFormatter: v => `${Math.round(v)}%`,
        referenceLine: { value: 75, label: isEn ? '75% Target' : '75% 基线' },
        targetZoneMin: 75,
        forcePercent: true,
        minValOverride: adaptiveMin,
      }),
    };
  }

  if (cardId === 'coding_rhythm') {
    const data: CodingRhythmCardData = report.cards.coding_rhythm.data;
    const peakHour = data.peak_hour;
    if (subMode === 2 && Array.isArray(data.daily) && data.daily.length > 0) {
      const dayLabels = isEn ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] : ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
      const byDate = new Map<string, { requests: number; tokens: number }>();
      const positives: number[] = [];
      const parsed: Date[] = [];
      for (const d of data.daily) {
        if (!d.date) continue;
        byDate.set(d.date, { requests: d.requests, tokens: d.tokens });
        if (d.requests > 0) positives.push(d.requests);
        const dt = new Date(`${d.date}T00:00:00`);
        if (!Number.isNaN(dt.getTime())) parsed.push(dt);
      }
      positives.sort((a, b) => a - b);
      parsed.sort((a, b) => a.getTime() - b.getTime());
      const q = (frac: number) => positives.length > 0 ? positives[Math.min(positives.length - 1, Math.floor((positives.length - 1) * frac))]! : 1;
      const th = [q(0.25), q(0.5), q(0.75)];
      const lvlOp = (v: number) => v <= 0 ? 0 : (v <= th[0]! ? 0.26 : v <= th[1]! ? 0.48 : v <= th[2]! ? 0.72 : 0.96);
      const fmtIso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const parts: string[] = [];
      if (parsed.length > 0) {
        const minDate = parsed[0]!;
        const maxDate = parsed[parsed.length - 1]!;
        const spanDays = Math.max(1, Math.round((maxDate.getTime() - minDate.getTime()) / 86_400_000));
        if (spanDays <= 35) {
          const minDowMon = (minDate.getDay() + 6) % 7;
          const maxDowMon = (maxDate.getDay() + 6) % 7;
          const gStart = new Date(minDate);
          gStart.setDate(minDate.getDate() - minDowMon);
          const gEnd = new Date(maxDate);
          gEnd.setDate(maxDate.getDate() + (6 - maxDowMon));
          const rows = Math.max(1, Math.min(6, Math.ceil((Math.round((gEnd.getTime() - gStart.getTime()) / 86_400_000) + 1) / 7)));
          const gap = 8;
          const headerH = 26;
          const cellW = (w - gap * 6) / 7;
          const cellH = Math.min(44, (h - headerH - gap * (rows - 1)) / rows);
          for (let c = 0; c < 7; c++) {
            const cx = x + c * (cellW + gap) + cellW / 2;
            parts.push(`<text x="${cx.toFixed(1)}" y="${(y + 16).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textMuted}">${dayLabels[c]}</text>`);
          }
          let seenFirst = false;
          for (let r = 0; r < rows; r++) {
            const cy = y + headerH + r * (cellH + gap);
            for (let c = 0; c < 7; c++) {
              const dt = new Date(gStart);
              dt.setDate(gStart.getDate() + r * 7 + c);
              if (dt.getTime() < minDate.getTime() || dt.getTime() > maxDate.getTime()) continue;
              const iso = fmtIso(dt);
              const reqs = byDate.get(iso)?.requests ?? 0;
              const op = lvlOp(reqs);
              const cx = x + c * (cellW + gap);
              parts.push(`<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="8" fill="${op > 0 ? blue : p.grid}" fill-opacity="${op > 0 ? op.toFixed(2) : '1'}" />`);
              const dn = dt.getDate();
              const lbl = (!seenFirst || dn === 1) ? `${dt.getMonth() + 1}/${dn}` : String(dn);
              seenFirst = true;
              const textFill = op >= 0.7 ? '#FFFFFF' : (reqs > 0 ? p.textPrimary : p.textMuted);
              parts.push(`<text x="${(cx + cellW / 2).toFixed(1)}" y="${(cy + cellH / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="13.5" font-weight="${reqs > 0 ? '600' : '400'}" fill="${textFill}">${lbl}</text>`);
            }
          }
        } else {
          const minDowMon = (minDate.getDay() + 6) % 7;
          const endDowMon = (maxDate.getDay() + 6) % 7;
          const minMon = new Date(minDate); minMon.setDate(minDate.getDate() - minDowMon);
          const endMon = new Date(maxDate); endMon.setDate(maxDate.getDate() - endDowMon);
          const weeks = Math.max(6, Math.min(26, Math.round((endMon.getTime() - minMon.getTime()) / (7 * 86_400_000)) + 1));
          const gStart = new Date(endMon); gStart.setDate(endMon.getDate() - (weeks - 1) * 7);
          const padL = 50;
          const gap = 5;
          const cellW = (w - padL - gap * (weeks - 1)) / weeks;
          const cellH = Math.min(28, (h - 24 - gap * 6) / 7);
          for (const r of [0, 2, 4, 6]) {
            const cy = y + 6 + r * (cellH + gap);
            parts.push(`<text x="${x + 2}" y="${(cy + cellH * 0.68).toFixed(1)}" font-family="${SANS_FONT}" font-size="12.5" fill="${p.textMuted}">${dayLabels[r]}</text>`);
          }
          for (let wk = 0; wk < weeks; wk++) {
            const cx = x + padL + wk * (cellW + gap);
            for (let r = 0; r < 7; r++) {
              const dt = new Date(gStart); dt.setDate(gStart.getDate() + wk * 7 + r);
              if (dt.getTime() > maxDate.getTime()) continue;
              const reqs = byDate.get(fmtIso(dt))?.requests ?? 0;
              const op = lvlOp(reqs);
              const cy = y + 6 + r * (cellH + gap);
              parts.push(`<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="5" fill="${op > 0 ? blue : p.grid}" fill-opacity="${op > 0 ? op.toFixed(2) : '1'}" />`);
            }
          }
        }
      }
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.badge || card.headline_unit || '',
        heroTint: blue,
        heroPillBg: pillBg(blue),
        modeTag: isEn ? 'Calendar' : '活跃日历',
        legendItems: [],
        heatmapScale: { tint: blue, lowLabel: isEn ? 'Less' : '低活跃', highLabel: isEn ? 'More' : '高活跃' },
        chartSvg: parts.join(''),
      };
    }
    if (subMode === 1) {
      const hourly = data.hourly_requests ?? [];
      const padL = 56;
      const padR = 16;
      const padT = 16;
      const padB = 34;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const maxVal = computeNiceAxisMax(Math.max(1, ...hourly), 2);
      const parts: string[] = [];
      for (let i = 0; i <= 2; i++) {
        const gy = y + padT + (plotH * i) / 2;
        const gv = maxVal * (1 - i / 2);
        const isBase = i === 2;
        parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
        parts.push(`<text x="${x + padL - 10}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${Math.round(gv)}</text>`);
      }
      const slotW = plotW / Math.max(1, hourly.length);
      const barW = Math.max(8, Math.min(28, slotW * 0.62));
      const baseBottom = y + padT + plotH;
      const softBlue = isDark ? 'rgba(90,169,255,0.34)' : 'rgba(37,111,224,0.30)';
      hourly.forEach((val, hr) => {
        const bx = x + padL + hr * slotW + (slotW - barW) / 2;
        const bh = val > 0 ? Math.max(4, (val / maxVal) * plotH) : 0;
        const dist = peakHour !== null ? Math.min(Math.abs(hr - peakHour), 24 - Math.abs(hr - peakHour)) : 99;
        const isPeak = val > 0 && dist <= 1;
        if (bh > 0) {
          parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="5" fill="${isPeak ? blue : softBlue}" />`);
        }
        if (hr === 0 || hr === 23 || hr % 4 === 0) {
          parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${String(hr).padStart(2, '0')}</text>`);
        }
      });
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.badge || card.headline_unit || '',
        heroTint: blue,
        heroPillBg: pillBg(blue),
        modeTag: isEn ? '24h Spectrum' : '24h 节律',
        legendItems: [
          { label: isEn ? 'Peak Golden Hours' : '黄金高峰时段', color: blue },
          { label: isEn ? 'Regular Hours' : '常规活跃时段', color: softBlue },
        ],
        chartSvg: parts.join(''),
      };
    }

    // Unified Monday -> Sunday row order across macOS, Windows, and Posters
    const dowOrder = [1, 2, 3, 4, 5, 6, 0];
    const dayLabels = isEn ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] : ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
    const padL = 52;
    const padR = 8;
    const padT = 8;
    const padB = 28;
    const cellGap = 5;
    const cellW = (w - padL - padR - cellGap * 23) / 24;
    const cellH = Math.min(26, (h - padT - padB - cellGap * 6) / 7);
    let maxCell = 1;
    for (const row of data.heatmap_requests) {
      for (const v of row) if (v > maxCell) maxCell = v;
    }
    const parts: string[] = [];
    for (let rowIdx = 0; rowIdx < 7; rowIdx++) {
      const dow = dowOrder[rowIdx]!;
      const cy = y + padT + rowIdx * (cellH + cellGap);
      parts.push(`<text x="${x + 2}" y="${(cy + cellH * 0.68).toFixed(1)}" font-family="${SANS_FONT}" font-size="13" fill="${p.textMuted}">${dayLabels[rowIdx]}</text>`);
      for (let hr = 0; hr < 24; hr++) {
        const cx = x + padL + hr * (cellW + cellGap);
        const val = data.heatmap_requests[dow]?.[hr] ?? 0;
        const ratio = val > 0 ? Math.min(1, val / maxCell) : 0;
        const fill = ratio === 0 ? p.grid : blue;
        const opacity = ratio === 0 ? 1 : (0.22 + ratio * 0.78);
        parts.push(`<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="5" fill="${fill}" fill-opacity="${opacity.toFixed(2)}" />`);
      }
    }
    for (const hr of [0, 4, 8, 12, 16, 20, 23]) {
      const cx = x + padL + hr * (cellW + cellGap) + cellW / 2;
      const ly = y + padT + 7 * (cellH + cellGap) + 16;
      parts.push(`<text x="${cx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${String(hr).padStart(2, '0')}</text>`);
    }
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.badge || card.headline_unit || '',
      heroTint: blue,
      heroPillBg: pillBg(blue),
      modeTag: isEn ? 'Heatmap' : '作息热力',
      legendItems: [],
      heatmapScale: { tint: blue, lowLabel: isEn ? 'Less' : '低活跃', highLabel: isEn ? 'More' : '高活跃' },
      chartSvg: parts.join(''),
    };
  }

  if (cardId === 'token_velocity') {
    const data: TokenVelocityCardData = report.cards.token_velocity.data;
    const isTtft = subMode === 2;
    if (subMode === 0 && Array.isArray(data.by_model) && data.by_model.length > 0) {
      const freshMint = isDark ? '#36D3BA' : '#12A594';
      const rose = isDark ? '#F47B97' : '#D95B7A';
      const scatterPalette = [blue, indigo, emerald, freshMint, orange, purple, rose, mutedGray];
      const scatterPts = data.by_model
        .slice(0, 8)
        .filter(m => m.avg_tps !== null && m.median_ttft_sec !== null && m.avg_tps > 0 && m.median_ttft_sec > 0)
        .map((m, idx) => ({
          label: m.short_name || m.display_name,
          tps: m.avg_tps!,
          ttft: m.median_ttft_sec!,
          samples: Math.max(1, m.sample_count || 1),
          color: scatterPalette[idx % scatterPalette.length]!,
        }));
      if (scatterPts.length >= 2) {
        const padL = 56;
        const padR = 24;
        const padT = 18;
        const padB = 34;
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;
        const maxTtft = computeNiceAxisMax(Math.max(0.6, Math.max(...scatterPts.map(pt => pt.ttft)) * 1.12), 2);
        const maxTps = computeNiceAxisMax(Math.max(10, Math.max(...scatterPts.map(pt => pt.tps)) * 1.10), 2);
        const maxSamples = Math.max(1, ...scatterPts.map(pt => pt.samples));
        const logMax = Math.log10(maxSamples + 9);
        const parts: string[] = [
          `<rect x="${x + padL}" y="${y + padT}" width="${(plotW / 2).toFixed(1)}" height="${(plotH / 2).toFixed(1)}" rx="10" fill="${emerald}" fill-opacity="0.06" />`,
          `<text x="${x + padL + 10}" y="${y + padT + 18}" font-family="${SANS_FONT}" font-size="12" font-weight="600" fill="${emerald}" fill-opacity="0.82">${escapeXml(isEn ? 'Fast & Snappy' : '快响高速')}</text>`,
        ];
        for (let i = 0; i <= 2; i++) {
          const gy = y + padT + (plotH * i) / 2;
          const gv = Math.round(maxTps * (1 - i / 2));
          const isBase = i === 2;
          parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.1 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
          parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}</text>`);
          const gx = x + padL + (plotW * i) / 2;
          if (i > 0) {
            parts.push(`<line x1="${gx.toFixed(1)}" y1="${y + padT}" x2="${gx.toFixed(1)}" y2="${y + padT + plotH}" stroke="${p.grid}" stroke-width="1" stroke-dasharray="4 5" />`);
          }
          const xLbl = i === 0 ? '0s' : `${(maxTtft * (i / 2)).toFixed(1)}s`;
          parts.push(`<text x="${gx.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="${i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${xLbl}</text>`);
        }
        const bubbles = scatterPts.map((pt, idx) => {
          const px = x + padL + Math.max(0.04, Math.min(0.96, pt.ttft / maxTtft)) * plotW;
          const py = y + padT + plotH - Math.max(0.10, Math.min(0.91, pt.tps / maxTps)) * plotH;
          const norm = logMax > 1 ? Math.max(0, Math.min(1, (Math.log10(pt.samples + 9) - 1) / (logMax - 1))) : 0.5;
          const r = 10 + 13 * norm;
          return { ...pt, idx, px, py, r };
        });
        [...bubbles].sort((a, b) => b.r - a.r).forEach(b => {
          parts.push(`<circle cx="${b.px.toFixed(1)}" cy="${b.py.toFixed(1)}" r="${b.r.toFixed(1)}" fill="${b.color}" fill-opacity="0.20" stroke="${b.color}" stroke-opacity="0.85" stroke-width="1.8" />`);
        });
        const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
        const dirs: Array<[number, number]> = [[1, 0], [-1, 0], [0, -1], [0, 1], [0.85, -0.85], [-0.85, -0.85], [0.85, 0.85], [-0.85, 0.85]];
        [...bubbles].sort((a, b) => b.samples - a.samples).forEach(b => {
          const lbl = truncateVisual(b.label, 16);
          const pillW = Math.ceil(estimateTextWidthPx(lbl, 12.5, 600) + 24);
          const pillH = 22;
          let best: { x: number; y: number; w: number; h: number } | null = null;
          let bestPen = Infinity;
          for (const [ri, dist] of [b.r + 7, b.r + 20, b.r + 34].entries()) {
            for (const [dx, dy] of dirs) {
              const ax = b.px + dx * dist;
              const ay = b.py + dy * dist;
              const rx = dx > 0.2 ? ax : dx < -0.2 ? ax - pillW : ax - pillW / 2;
              const ry = dy > 0.2 ? ay : dy < -0.2 ? ay - pillH : ay - pillH / 2;
              const cx = Math.max(x + padL + 2, Math.min(x + padL + plotW - pillW - 2, rx));
              const cy = Math.max(y + padT + 2, Math.min(y + padT + plotH - pillH - 2, ry));
              let pen = ri * 14;
              for (const prev of placed) {
                const ox = Math.min(cx + pillW, prev.x + prev.w + 3) - Math.max(cx, prev.x - 3);
                const oy = Math.min(cy + pillH, prev.y + prev.h + 3) - Math.max(cy, prev.y - 3);
                if (ox > 0 && oy > 0) pen += 2000 + ox * oy;
              }
              for (const ob of bubbles) {
                const ox = Math.min(cx + pillW, ob.px + ob.r + 2) - Math.max(cx, ob.px - ob.r - 2);
                const oy = Math.min(cy + pillH, ob.py + ob.r + 2) - Math.max(cy, ob.py - ob.r - 2);
                if (ox > 0 && oy > 0) pen += (ob.idx === b.idx ? 900 : 480) + ox * oy;
              }
              if (pen < bestPen) { bestPen = pen; best = { x: cx, y: cy, w: pillW, h: pillH }; if (pen === 0) break; }
            }
            if (bestPen === 0) break;
          }
          if (!best) return;
          placed.push(best);
          const nx = Math.max(best.x, Math.min(best.x + best.w, b.px));
          const ny = Math.max(best.y, Math.min(best.y + best.h, b.py));
          const d = Math.hypot(nx - b.px, ny - b.py);
          if (d - b.r > 5 && d > 0.01) {
            const x1 = b.px + ((nx - b.px) / d) * (b.r + 2);
            const y1 = b.py + ((ny - b.py) / d) * (b.r + 2);
            parts.push(`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" stroke="${b.color}" stroke-opacity="0.45" stroke-width="1.1" />`);
          }
          parts.push(`<rect x="${best.x.toFixed(1)}" y="${best.y.toFixed(1)}" width="${best.w}" height="${best.h}" rx="${best.h / 2}" fill="${p.surface}" fill-opacity="0.92" stroke="${p.border}" stroke-width="1" />`);
          parts.push(`<circle cx="${(best.x + 10).toFixed(1)}" cy="${(best.y + best.h / 2).toFixed(1)}" r="3.2" fill="${b.color}" />`);
          parts.push(`<text x="${(best.x + 18).toFixed(1)}" y="${(best.y + best.h / 2).toFixed(1)}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="12.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(lbl)}</text>`);
        });
        return {
          heroValue: card.headline_value || '—',
          heroPill: card.headline_unit || '',
          heroTint: orange,
          heroPillBg: pillBg(orange),
          modeTag: isEn ? 'By Model' : '模型测速',
          legendItems: [],
          fallbackLegendText: isEn ? 'X: Median TTFT (left is faster) · Y: Throughput (higher is faster) · Size: samples' : '横轴：首字延迟（越左越快） · 纵轴：输出速率（越高越快） · 气泡大小：样本量',
          chartSvg: parts.join(''),
        };
      }
      const maxTps = Math.max(1, ...data.by_model.map(m => m.avg_tps ?? 0));
      const orangeAlphas = [1.0, 0.76, 0.58, 0.44, 0.34];
      const items = data.by_model.slice(0, 5).filter(m => m.avg_tps !== null).map((m, idx) => {
        const a = orangeAlphas[idx] ?? 0.34;
        const barColor = isDark ? `rgba(240,169,75,${a})` : `rgba(192,115,24,${a})`;
        return {
          label: m.display_name,
          sharePct: ((m.avg_tps ?? 0) / maxTps) * 100,
          rightText: `${m.avg_tps!.toFixed(1)} tok/s`,
          color: barColor,
        };
      });
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: orange,
        heroPillBg: pillBg(orange),
        modeTag: isEn ? 'By Model' : '模型测速',
        legendItems: [{ label: isEn ? 'Output Throughput (tok/s)' : '输出速率排行（tok/s）', color: orange }],
        chartSvg: renderHorizontalRows(items),
      };
    }
    const pts = data.buckets
      .filter(b => (isTtft ? b.median_ttft_sec !== null : b.avg_tps !== null))
      .map(b => ({ label: b.label, value: (isTtft ? b.median_ttft_sec : b.avg_tps)! }));
    return {
      heroValue: isTtft && data.median_ttft_sec !== null ? `${data.median_ttft_sec.toFixed(2)}s` : (card.headline_value || '—'),
      heroPill: isTtft ? (isEn ? 'Median TTFT' : '中位首字延迟') : (card.headline_unit || ''),
      heroTint: orange,
      heroPillBg: pillBg(orange),
      modeTag: isTtft ? (isEn ? 'TTFT Trend' : '首字延迟') : (isEn ? 'Throughput' : '速率走势'),
      legendItems: [{
        label: isTtft
          ? (isEn ? 'Median TTFT Trend (s · Lower is faster)' : '首字延迟走势（秒 · 越低响应越快）')
          : (isEn ? 'Output Throughput Trend (tok/s)' : '加权输出速率走势（tok/s）'),
        color: isTtft ? orange : blue,
      }],
      chartSvg: renderLineChartSvg({
        x, y, w, h, p,
        points: pts,
        stroke: isTtft ? orange : blue,
        // Fix: TTFT orange curve now uses matching amber area gradient instead of blue
        areaGradId: isTtft ? `gb-area-amber-${uid}` : `gb-area-blue-${uid}`,
        valueFormatter: v => isTtft ? `${v.toFixed(1)}s` : `${Math.round(v)}`,
        referenceLine: isTtft
          ? (data.median_ttft_sec !== null ? { value: data.median_ttft_sec, label: `${isEn ? 'Median' : '中位'} ${data.median_ttft_sec.toFixed(2)}s` } : undefined)
          : (data.avg_tps !== null ? { value: data.avg_tps, label: `${isEn ? 'Avg' : '均值'} ${data.avg_tps.toFixed(1)}` } : undefined),
      }),
    };
  }

  if (cardId === 'session_depth') {
    const data: SessionDepthCardData = report.cards.session_depth.data;
    if (subMode === 1 && Array.isArray(data.by_model) && data.by_model.length > 0) {
      const models = data.by_model.slice(0, 5);
      const padL = 220;
      const padR = 148;
      const padT = 12;
      const padB = 30;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const maxP90 = computeNiceAxisMax(Math.max(1, ...models.map(m => Math.max(m.p90_turns, m.median_turns, m.avg_turns))), 2);
      const rowH = Math.min(46, Math.floor(plotH / models.length));
      const startY = y + padT + Math.max(0, Math.floor((plotH - rowH * models.length) / 2));
      const parts: string[] = [];

      for (let i = 0; i <= 2; i++) {
        const gx = x + padL + (plotW * i) / 2;
        const val = Math.round(maxP90 * (i / 2));
        parts.push(`<line x1="${gx.toFixed(1)}" y1="${y + padT}" x2="${gx.toFixed(1)}" y2="${y + padT + plotH}" stroke="${i === 0 ? p.borderStrong : p.grid}" stroke-width="${i === 0 ? 1.2 : 1}"${i === 0 ? '' : ' stroke-dasharray="4 5"'} />`);
        const suffix = i === 2 && !isEn ? '步' : '';
        parts.push(`<text x="${gx.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="${i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${val}${suffix}</text>`);
      }

      models.forEach((m, idx) => {
        const midY = startY + idx * rowH + rowH / 2;
        const p50 = m.median_turns > 0 ? m.median_turns : m.avg_turns;
        const p90 = Math.max(p50, m.p90_turns);
        const x50 = x + padL + Math.max(0, Math.min(1, p50 / maxP90)) * plotW;
        const x90 = x + padL + Math.max(0, Math.min(1, p90 / maxP90)) * plotW;
        parts.push(`<text x="${x + 6}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="14.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(m.display_name || m.model, 22))}</text>`);
        parts.push(`<rect x="${x + padL}" y="${(midY - 0.75).toFixed(1)}" width="${plotW}" height="1.5" rx="0.75" fill="${p.grid}" />`);
        if (x90 - x50 > 2) {
          parts.push(`<rect x="${x50.toFixed(1)}" y="${(midY - 4).toFixed(1)}" width="${(x90 - x50).toFixed(1)}" height="8" rx="4" fill="${p.surface}" />`);
          parts.push(`<rect x="${x50.toFixed(1)}" y="${(midY - 4).toFixed(1)}" width="${(x90 - x50).toFixed(1)}" height="8" rx="4" fill="${purple}" fill-opacity="0.36" />`);
          parts.push(`<circle cx="${x90.toFixed(1)}" cy="${midY.toFixed(1)}" r="5.5" fill="${p.surface}" stroke="${purple}" stroke-width="2.4" />`);
        }
        parts.push(`<circle cx="${x50.toFixed(1)}" cy="${midY.toFixed(1)}" r="6" fill="${purple}" stroke="${p.surface}" stroke-width="1.8" />`);
        const rightText = p90 > p50 + 0.4 ? `P50 ${Math.round(p50)} · P90 ${Math.round(p90)}` : `${Math.round(p50)}`;
        parts.push(`<text x="${x + w - 6}" y="${(midY + 5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textSecondary}">${escapeXml(rightText)}</text>`);
      });

      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: purple,
        heroPillBg: pillBg(purple),
        modeTag: isEn ? 'By Model' : '按模型深潜',
        legendItems: [
          { label: isEn ? 'Median (P50)' : '中位步数 (P50)', color: purple },
          { label: isEn ? 'Deep Ceiling (P90)' : '深潜上限 (P90)', color: purple, hollow: true },
        ],
        chartSvg: parts.join(''),
      };
    }

    const labels: Record<string, string> = isEn
      ? { short: 'Quick (1–5)', medium: 'Standard (6–20)', long: 'Deep (21–60)', deep: 'Extended (61+)' }
      : { short: '短问 1–5 步', medium: '常规 6–20 步', long: '深谈 21–60 步', deep: '深潜 61+ 步' };
    const purpleRamp = isDark
      ? ['rgba(185,131,255,0.34)', 'rgba(185,131,255,0.56)', 'rgba(185,131,255,0.78)', 'rgba(185,131,255,0.96)']
      : ['rgba(124,58,237,0.28)', 'rgba(124,58,237,0.52)', 'rgba(124,58,237,0.76)', 'rgba(124,58,237,0.95)'];
    const env = data.environment_share;
    const activeSsh = env.has_ssh && env.ssh_share_pct > 0.05;
    const padL = 54;
    const padR = 20;
    const padT = 24;
    const padB = activeSsh ? 72 : 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const maxPct = computeNiceAxisMax(Math.max(10, ...data.distribution.map(d => d.share_pct)), 2);
    const parts: string[] = [];

    for (let i = 0; i <= 2; i++) {
      const gy = y + padT + (plotH * i) / 2;
      const gv = Math.round(maxPct * (1 - i / 2));
      const isBase = i === 2;
      parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
      parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
    }

    const hasAnyDist = data.distribution.some(d => d.sessions > 0 || d.share_pct > 0);
    if (hasAnyDist) {
      const count = Math.max(1, data.distribution.length);
      const slotW = plotW / count;
      const barW = Math.min(96, slotW * 0.48);
      const baseBottom = y + padT + plotH;
      data.distribution.forEach((d, idx) => {
        const bx = x + padL + idx * slotW + (slotW - barW) / 2;
        const bh = d.share_pct > 0 ? Math.max(6, (d.share_pct / maxPct) * plotH) : 0;
        const fill = purpleRamp[idx % purpleRamp.length]!;
        if (bh > 0) {
          parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="9" fill="${fill}" />`);
        }
        const valText = `${d.share_pct.toFixed(1)}%`;
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom - bh - 9).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textPrimary}">${valText}</text>`);
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 22).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textSecondary}">${escapeXml(labels[d.id] ?? d.id)}</text>`);
      });
    } else {
      parts.push(`<text x="${x + padL + plotW / 2}" y="${y + padT + plotH / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="15" fill="${p.textMuted}">${escapeXml(isEn ? 'No session data yet' : '暂无会话深度记录')}</text>`);
    }

    if (activeSsh) {
      const fy = y + h - 36;
      const barWFull = w - padL - padR;
      const sshPct = Math.round(Math.max(0, Math.min(100, env.ssh_share_pct)) * 10) / 10;
      const localPct = Math.round(Math.max(0, 100 - sshPct) * 10) / 10;
      const lw = barWFull * (localPct / 100);
      parts.push(`<text x="${x + padL}" y="${fy + 10}" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${p.textSecondary}">${escapeXml(isEn ? `Local ${localPct.toFixed(1)}%` : `本机 Local ${localPct.toFixed(1)}%`)}</text>`);
      parts.push(`<text x="${x + padL + barWFull}" y="${fy + 10}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${purple}">${escapeXml(isEn ? `SSH Remote ${sshPct.toFixed(1)}%` : `SSH 远端 ${sshPct.toFixed(1)}%`)}</text>`);
      parts.push(`<rect x="${x + padL}" y="${fy + 18}" width="${barWFull}" height="9" rx="4.5" fill="${purple}" fill-opacity="0.28" />`);
      if (lw > 0) {
        parts.push(`<rect x="${x + padL}" y="${fy + 18}" width="${lw.toFixed(1)}" height="9" rx="4.5" fill="${blue}" />`);
      }
    }

    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: purple,
      heroPillBg: pillBg(purple),
      legendItems: [{ label: isEn ? 'Session Depth Distribution (Shallow → Deep)' : '对话深度分布（从短问到深潜递进）', color: purple }],
      chartSvg: parts.join(''),
    };
  }

  if (cardId === 'quota_value') {
    const data: QuotaValueCardData = report.cards.quota_value.data;
    const targetIdx = Math.min(Math.max(0, subMode), Math.max(0, data.series.length - 1));
    const series = data.series[targetIdx];
    const summary = Array.isArray(data.series_summaries) ? data.series_summaries[targetIdx] : undefined;
    if (data.status === 'ready' && series && series.points.length > 0) {
      // E08: Exclude null and severely partial (<50% priced) USD points; fall back to implied_full_tokens when unpriced
      const usdPts = series.points.filter(
        pt => pt.implied_full_usd !== null && (!pt.is_partial_pricing || pt.priced_token_pct >= 50),
      );
      const useUsdSeries = usdPts.length > 0;
      const tokPts = useUsdSeries ? [] : series.points.filter(pt => pt.implied_full_tokens > 0);
      const activePts = useUsdSeries ? usdPts : tokPts;
      const hasRough = activePts.some(pt => pt.is_rough || (useUsdSeries && pt.is_partial_pricing));
      const legendItems: Array<{ label: string; color: string; hollow?: boolean }> = [
        {
          label: useUsdSeries
            ? (isEn ? 'Implied Full Quota Value (USD)' : '满额等效 API 价值（USD）')
            : (isEn ? 'Implied Full Quota (Tokens)' : '满额等效容量（Tokens）'),
          color: blue,
        },
      ];
      if (hasRough) {
        legendItems.push({ label: isEn ? 'Early Sample Estimate' : '轻样本粗估', color: orange, hollow: true });
      }
      const safePoolName = sanitizePosterPublicLabel(series.pool_display_name, 'Quota Pool');
      const safeTier = series.subscription_tier ? sanitizePosterPublicLabel(series.subscription_tier, 'CUSTOM') : '';
      const modeTier = safeTier ? ` · ${safeTier}` : '';
      return {
        heroValue: summary?.headline_value
          || (series.avg_implied_full_usd !== null ? formatPosterUsd(series.avg_implied_full_usd) : (card.headline_value || '—')),
        heroPill: summary?.badge || summary?.headline_unit || card.badge || card.headline_unit || '',
        heroTint: blue,
        heroPillBg: pillBg(blue),
        modeTag: data.series.length > 1 ? `${safePoolName} · ${series.window_kind}${modeTier}` : undefined,
        legendItems,
        chartSvg: renderLineChartSvg({
          x, y, w, h, p,
          points: useUsdSeries
            ? usdPts.map(pt => ({
                label: pt.date_label,
                value: pt.implied_full_usd!,
                rough: pt.is_rough || pt.is_partial_pricing,
              }))
            : tokPts.map(pt => ({
                label: pt.date_label,
                value: pt.implied_full_tokens,
                rough: pt.is_rough,
              })),
          stroke: blue,
          areaGradId: `gb-area-blue-${uid}`,
          valueFormatter: useUsdSeries ? (v => formatPosterUsd(v, true)) : (v => formatCompactTokens(v)),
          referenceLine: useUsdSeries && series.avg_implied_full_usd !== null
            ? { value: series.avg_implied_full_usd, label: `${isEn ? 'Avg' : '均值'} ${formatPosterUsd(series.avg_implied_full_usd)}` }
            : undefined,
        }),
      };
    }
    const valid = data.valid_cycle_count;
    const cx = x + w / 2;
    const trackW = Math.min(460, w - 120);
    const trackX = cx - trackW / 2;
    const trackY = y + h / 2 - 4;
    const segW = (trackW - 14) / 2;
    const progSvg = [
      `<text x="${cx}" y="${y + 62}" text-anchor="middle" font-family="${SANS_FONT}" font-size="20" font-weight="700" fill="${p.textPrimary}">${escapeXml(isEn ? 'Auto-calibrating quota value' : '自动校准周期价值中')}</text>`,
      ...[0, 1].map(idx => {
        const sx = trackX + idx * (segW + 14);
        const filled = idx < valid;
        return [
          `<rect x="${sx}" y="${trackY}" width="${segW}" height="12" rx="6" fill="${filled ? blue : p.grid}" />`,
          `<text x="${sx + segW / 2}" y="${trackY + 34}" text-anchor="middle" font-family="${MONO_FONT}" font-size="14" font-weight="600" fill="${p.textSecondary}">${escapeXml(isEn ? `Cycle ${idx + 1}` : `周期 ${idx + 1}`)}</text>`,
        ].join('');
      }),
      `<text x="${cx}" y="${y + h - 34}" text-anchor="middle" font-family="${SANS_FONT}" font-size="14" fill="${p.textSecondary}">${escapeXml(isEn ? 'Passively snapshots cycles ≥ 10% usage; unlocks curve at 2 cycles.' : '单周期配额消耗满 10% 时自动静默记录快照；满 2 个有效周期后解锁曲线。')}</text>`,
    ].join('');
    return {
      heroValue: `${valid} / 2`,
      heroPill: isEn ? 'cycles' : '个周期',
      heroTint: blue,
      heroPillBg: pillBg(blue),
      legendItems: [],
      fallbackLegendText: isEn ? 'Passive local calibration · Zero extra requests' : '被动本地校准 · 零额外请求',
      chartSvg: progSvg,
    };
  }

  // dev_profile: 5-axis minimalist pentagon Radar Chart (left) + 5-dimension summary rows (right)
  const profile: DevProfileCardData = report.cards.dev_profile.data;
  const dims = (profile.dimensions ?? []).slice(0, 5);
  const dimColors = [teal, indigo, purple, blue, emerald];
  const parts: string[] = [];
  if (dims.length >= 3) {
    const leftW = w * 0.46;
    const cx = x + leftW * 0.50;
    const cy = y + h * 0.52;
    const radius = Math.min(leftW * 0.29, h * 0.35);
    const n = dims.length;
    const angleFor = (idx: number) => -Math.PI / 2 + (idx * 2 * Math.PI) / n;

    for (const frac of [0.33, 0.66, 1.0]) {
      const pts = Array.from({ length: n }, (_, i) => {
        const a = angleFor(i);
        return `${(cx + Math.cos(a) * radius * frac).toFixed(1)},${(cy + Math.sin(a) * radius * frac).toFixed(1)}`;
      }).join(' ');
      parts.push(`<polygon points="${pts}" fill="none" stroke="${p.grid}" stroke-width="${frac === 1 ? 1.2 : 1}" />`);
    }
    dims.forEach((d, i) => {
      const a = angleFor(i);
      const ex = cx + Math.cos(a) * radius;
      const ey = cy + Math.sin(a) * radius;
      parts.push(`<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="${p.grid}" stroke-width="1" />`);
      const lx = cx + Math.cos(a) * (radius + 18);
      const ly = cy + Math.sin(a) * (radius + 17) + 4;
      const anchor = Math.abs(Math.cos(a)) < 0.2 ? 'middle' : (Math.cos(a) > 0 ? 'start' : 'end');
      const axisLabel = (d as { axis_short_label?: string }).axis_short_label || d.label;
      parts.push(`<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" font-family="${SANS_FONT}" font-size="12" font-weight="500" fill="${p.textSecondary}">${escapeXml(truncateVisual(axisLabel, 18))}</text>`);
    });
    const dataCoords = dims.map((d, i) => {
      const a = angleFor(i);
      const clampedScore = d.score_pct <= 0 ? 0 : Math.max(4, Math.min(100, d.score_pct));
      const r = radius * (clampedScore / 100);
      return { px: cx + Math.cos(a) * r, py: cy + Math.sin(a) * r, color: dimColors[i % dimColors.length]! };
    });
    const polyPts = dataCoords.map(c => `${c.px.toFixed(1)},${c.py.toFixed(1)}`).join(' ');
    parts.push(`<polygon points="${polyPts}" fill="${emerald}" fill-opacity="${isDark ? '0.20' : '0.16'}" stroke="${emerald}" stroke-width="2.4" stroke-linejoin="round" />`);
    for (const c of dataCoords) {
      parts.push(`<circle cx="${c.px.toFixed(1)}" cy="${c.py.toFixed(1)}" r="4.5" fill="${c.color}" stroke="${p.surface}" stroke-width="1.8" />`);
    }

    const rightX = x + leftW + 22;
    const rightW = w - leftW - 26;
    const rowH = Math.min(52, Math.floor((h - 8) / dims.length));
    const startY = y + Math.max(4, Math.floor((h - rowH * dims.length) / 2));
    dims.forEach((d, idx) => {
      const ry = startY + idx * rowH;
      const col = dimColors[idx % dimColors.length]!;
      if (idx > 0) {
        parts.push(`<line x1="${rightX}" y1="${ry - 2}" x2="${rightX + rightW}" y2="${ry - 2}" stroke="${p.grid}" stroke-width="1" stroke-opacity="0.65" />`);
      }
      parts.push(`<circle cx="${rightX + 5}" cy="${ry + 16}" r="4.2" fill="${col}" />`);
      parts.push(`<text x="${rightX + 18}" y="${ry + 21}" font-family="${SANS_FONT}" font-size="15" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(d.label, 22))}</text>`);
      parts.push(`<text x="${rightX + rightW}" y="${ry + 21}" text-anchor="end" font-family="${MONO_FONT}" font-size="15" font-weight="700" fill="${p.textPrimary}">${escapeXml(d.value_label)}</text>`);
      parts.push(`<text x="${rightX + 18}" y="${ry + 40}" font-family="${SANS_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(truncateVisual(d.detail, 44))}</text>`);
    });
  }
  return {
    heroValue: card.headline_value || '—',
    heroPill: card.badge || '',
    heroTint: emerald,
    heroPillBg: pillBg(emerald),
    legendItems: [],
    fallbackLegendText: profile.archetype_tagline || card.summary_line || '',
    chartSvg: parts.join(''),
  };
}

// ============================================================================
// 1. Single Insight Card Export (1200 x 760, Apple-Minimalist Single-Canvas)
// ============================================================================

export function renderInsightCardPosterSvg(
  report: InsightsReport,
  cardId: InsightCardId,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const width = 1200;
  const height = 760;
  const isDark = options.theme !== 'light';
  const showQrCode = options.showQrCode === true;
  const nickname = sanitizePosterNickname(options.nickname);
  const subMode = typeof options.subMode === 'number' && Number.isFinite(options.subMode)
    ? Math.max(0, Math.trunc(options.subMode))
    : 0;
  const card = report.cards[cardId];
  const isEn = report.meta.locale === 'en';
  const uid = `card-${cardId}-${isDark ? 'd' : 'l'}`;
  const rangeMap: Record<string, string> = isEn
    ? { '30d': '30D', '90d': '90D', '365d': '1Y', all: 'All Time' }
    : { '30d': '30 天', '90d': '90 天', '365d': '1 年', all: '全部' };
  const rangeLabel = rangeMap[report.meta.range] ?? report.meta.range.toUpperCase();

  const canvasBg = isDark ? '#11141B' : '#F4F5F8';
  const cardFill = isDark ? '#191D26' : '#FFFFFF';
  const cardBorder = isDark ? 'rgba(255,255,255,0.09)' : 'rgba(15,23,42,0.08)';
  const hairline = isDark ? 'rgba(255,255,255,0.075)' : 'rgba(15,23,42,0.07)';
  const chipBg = isDark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.05)';
  const p: Palette = {
    bgTop: canvasBg,
    bgBottom: canvasBg,
    surface: cardFill,
    surfaceAlt: isDark ? '#212633' : '#F8FAFC',
    border: cardBorder,
    borderStrong: isDark ? 'rgba(255,255,255,0.15)' : 'rgba(15,23,42,0.14)',
    grid: isDark ? 'rgba(255,255,255,0.085)' : 'rgba(15,23,42,0.085)',
    textPrimary: isDark ? '#F3F5F9' : '#16181D',
    textSecondary: isDark ? '#A2A9B8' : '#505664',
    textMuted: isDark ? '#7B8394' : '#6E7484',
    accent: isDark ? '#5AA9FF' : '#256FE0',
    accentSoft: isDark ? 'rgba(90,169,255,0.16)' : 'rgba(37,111,224,0.12)',
    emerald: isDark ? '#4CD495' : '#218C5B',
    emeraldSoft: isDark ? 'rgba(76,212,149,0.16)' : 'rgba(33,140,91,0.12)',
    amber: isDark ? '#F0A94B' : '#C07318',
    amberSoft: isDark ? 'rgba(240,169,75,0.16)' : 'rgba(192,115,24,0.12)',
    violet: isDark ? '#8A94FF' : '#525EE0',
    chipBg,
    qrBg: isDark ? '#FAFAFC' : '#FFFFFF',
    qrFg: '#11141B',
  };

  const padX = 44;
  const cardX = padX;
  const cardY = 100;
  const cardW = width - padX * 2;
  // Balanced card height (524px) gives generous footer clearance for an 80x80 social-compression-proof QR code
  const cardH = 524;
  const innerPadX = 32;
  const innerX = cardX + innerPadX;
  const innerW = cardW - innerPadX * 2;

  // Restore 3-column highlights strip for dev_profile & resolve quota_value series by stable seriesId or subMode index
  const quotaData = report.cards.quota_value?.data;
  const resolvedQuotaIdx = (() => {
    if (cardId !== 'quota_value' || !Array.isArray(quotaData?.series) || quotaData.series.length === 0) return subMode;
    if (typeof options.seriesId === 'string' && options.seriesId.trim().length > 0) {
      const targetSeriesId = options.seriesId.trim();
      const found = quotaData.series.findIndex(s => s.series_id === targetSeriesId);
      if (found < 0) {
        throw new Error(`INVALID_SERIES_ID: quota series "${targetSeriesId}" not found`);
      }
      return found;
    }
    return Math.min(Math.max(0, subMode), quotaData.series.length - 1);
  })();
  const effectiveSubMode = cardId === 'quota_value' ? resolvedQuotaIdx : subMode;
  const quotaSummary = cardId === 'quota_value' && Array.isArray(quotaData?.series_summaries) && quotaData.series_summaries.length > 0
    ? quotaData.series_summaries[Math.min(effectiveSubMode, quotaData.series_summaries.length - 1)]
    : undefined;
  const stripItems: Array<{ label: string; value: string; detail: string }> = cardId === 'dev_profile'
    ? (report.cards.dev_profile.data.highlights ?? []).slice(0, 3).map(hl => ({
        label: hl.label,
        value: hl.value,
        detail: hl.detail,
      }))
    : quotaSummary && Array.isArray(quotaSummary.metrics) && quotaSummary.metrics.length > 0
      ? quotaSummary.metrics.slice(0, 3)
      : (Array.isArray(card.metrics) ? card.metrics.slice(0, 3) : []);
  const hasMetrics = stripItems.length > 0;
  const chartY = 228;
  const chartH = hasMetrics ? 260 : 366;

  const visual = buildMinimalistCardVisual(cardId, report, effectiveSubMode, innerX, chartY, innerW, chartH, p, isDark, uid);

  // Header right tags: optional @nickname + range pill (using precise cross-OS width estimate)
  const headerPills: string[] = [];
  let rightCursor = width - padX;
  const rangePillW = Math.max(66, Math.ceil(estimateTextWidthPx(rangeLabel, 14, 600) + 28));
  rightCursor -= rangePillW;
  headerPills.push(
    `<rect x="${rightCursor.toFixed(1)}" y="42" width="${rangePillW.toFixed(1)}" height="32" rx="16" fill="${chipBg}" stroke="${cardBorder}" stroke-width="1" />`,
    `<text x="${(rightCursor + rangePillW / 2).toFixed(1)}" y="58" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="14" font-weight="600" fill="${p.textSecondary}">${escapeXml(rangeLabel)}</text>`,
  );
  if (nickname) {
    const nickLabel = `@${nickname}`;
    const nickW = Math.min(250, Math.ceil(estimateTextWidthPx(nickLabel, 14, 600, true) + 28));
    rightCursor -= nickW + 10;
    headerPills.push(
      `<rect x="${rightCursor.toFixed(1)}" y="42" width="${nickW.toFixed(1)}" height="32" rx="16" fill="${chipBg}" stroke="${cardBorder}" stroke-width="1" />`,
      `<text x="${(rightCursor + nickW / 2).toFixed(1)}" y="58" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textSecondary}">${escapeXml(nickLabel)}</text>`,
    );
  }

  // Hero KPI + pill + optional mode tag (includes en-dash `–` + tabular-nums width so coding_rhythm NEVER overlaps!)
  const heroFontSize = cardId === 'dev_profile' ? 35 : 43;
  const heroValText = truncateVisual(visual.heroValue, 22);
  const heroIsMono = /^[\d$€¥%.,+\-–—~/:×xKMBkmb\s]+$/.test(heroValText);
  const heroValW = estimateTextWidthPx(heroValText, heroFontSize, 700, heroIsMono, true);
  const heroPillText = truncateVisual(visual.heroPill, 34);
  const heroPillX = innerX + Math.ceil(heroValW) + 22;
  const heroPillW = heroPillText ? Math.min(360, Math.ceil(estimateTextWidthPx(heroPillText, 14.5, 600, false, true) + 28)) : 0;
  const modeTagW = visual.modeTag ? Math.max(76, Math.ceil(estimateTextWidthPx(visual.modeTag, 13.5, 600) + 28)) : 0;
  const maxPillRight = innerX + innerW - (modeTagW > 0 ? modeTagW + 16 : 0);
  const clampedHeroPillW = heroPillText ? Math.max(0, Math.min(heroPillW, maxPillRight - heroPillX)) : 0;

  const heroPillSvg = heroPillText && clampedHeroPillW >= 48
    ? [
        `<rect x="${heroPillX.toFixed(1)}" y="142" width="${clampedHeroPillW.toFixed(1)}" height="30" rx="15" fill="${visual.heroPillBg}" />`,
        `<text x="${(heroPillX + clampedHeroPillW / 2).toFixed(1)}" y="157" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="14" font-weight="600" style="font-variant-numeric:tabular-nums" fill="${visual.heroTint}">${escapeXml(heroPillText)}</text>`,
      ].join('')
    : '';
  const modeTagSvg = visual.modeTag
    ? (() => {
        const mx = innerX + innerW - modeTagW;
        return [
          `<rect x="${mx.toFixed(1)}" y="142" width="${modeTagW.toFixed(1)}" height="30" rx="10" fill="${chipBg}" stroke="${cardBorder}" stroke-width="1" />`,
          `<text x="${(mx + modeTagW / 2).toFixed(1)}" y="157" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="13.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(visual.modeTag)}</text>`,
        ].join('');
      })()
    : '';

  // Persistent circular-dot Legend Row (single legend gets generous 76-unit allowance to prevent premature truncation)
  const legendParts: string[] = [];
  if (visual.heatmapScale) {
    const hs = visual.heatmapScale;
    let lx = innerX;
    legendParts.push(`<text x="${lx}" y="206" font-family="${SANS_FONT}" font-size="13.5" font-weight="500" fill="${p.textMuted}">${escapeXml(hs.lowLabel)}</text>`);
    lx += estimateTextWidthPx(hs.lowLabel, 13.5, 500) + 10;
    const opacities = [0, 0.28, 0.50, 0.74, 1.0];
    for (const op of opacities) {
      legendParts.push(`<rect x="${lx.toFixed(1)}" y="194" width="13" height="13" rx="3.5" fill="${op === 0 ? p.grid : hs.tint}" fill-opacity="${op === 0 ? 1 : op}" />`);
      lx += 17;
    }
    legendParts.push(`<text x="${(lx + 4).toFixed(1)}" y="206" font-family="${SANS_FONT}" font-size="13.5" font-weight="500" fill="${p.textMuted}">${escapeXml(hs.highLabel)}</text>`);
  } else if (visual.legendItems.length > 0) {
    let lx = innerX;
    const legendLimit = visual.legendItems.length === 1 ? 76 : 42;
    for (const item of visual.legendItems) {
      const lbl = truncateVisual(item.label, legendLimit);
      if (item.hollow) {
        legendParts.push(`<circle cx="${(lx + 5).toFixed(1)}" cy="201" r="4.5" fill="${p.surface}" stroke="${item.color}" stroke-width="2" />`);
      } else {
        legendParts.push(`<circle cx="${(lx + 5).toFixed(1)}" cy="201" r="5" fill="${item.color}" />`);
      }
      legendParts.push(`<text x="${(lx + 16).toFixed(1)}" y="206" font-family="${SANS_FONT}" font-size="14.5" font-weight="500" fill="${p.textSecondary}">${escapeXml(lbl)}</text>`);
      lx += 16 + estimateTextWidthPx(lbl, 14.5, 500) + 22;
    }
  } else if (visual.fallbackLegendText) {
    legendParts.push(`<text x="${innerX}" y="206" font-family="${SANS_FONT}" font-size="14.5" font-weight="500" fill="${p.textSecondary}">${escapeXml(truncateVisual(visual.fallbackLegendText, 110))}</text>`);
  }

  // Orthogonal 3-column metrics / highlights strip
  let metricsStripSvg = '';
  if (hasMetrics) {
    const stripDivY = 504;
    const colW = innerW / stripItems.length;
    const stripParts: string[] = [
      `<line x1="${innerX}" y1="${stripDivY}" x2="${innerX + innerW}" y2="${stripDivY}" stroke="${hairline}" stroke-width="1" />`,
    ];
    stripItems.forEach((m, idx) => {
      const cx = innerX + idx * colW;
      const textX = idx === 0 ? cx : cx + 22;
      if (idx > 0) {
        stripParts.push(`<line x1="${cx.toFixed(1)}" y1="${stripDivY + 18}" x2="${cx.toFixed(1)}" y2="${stripDivY + 98}" stroke="${hairline}" stroke-width="1" />`);
      }
      stripParts.push(`<text x="${textX.toFixed(1)}" y="${stripDivY + 34}" font-family="${SANS_FONT}" font-size="14.5" font-weight="500" fill="${p.textSecondary}">${escapeXml(truncateVisual(m.label, 24))}</text>`);
      stripParts.push(`<text x="${textX.toFixed(1)}" y="${stripDivY + 68}" font-family="${SANS_FONT}" font-size="${m.value.length > 14 ? 20 : 24}" font-weight="700" style="font-variant-numeric:tabular-nums" fill="${p.textPrimary}">${escapeXml(truncateVisual(m.value, 22))}</text>`);
      stripParts.push(`<text x="${textX.toFixed(1)}" y="${stripDivY + 94}" font-family="${SANS_FONT}" font-size="13.5" fill="${p.textMuted}">${escapeXml(truncateVisual(m.detail, 36))}</text>`);
    });
    metricsStripSvg = stripParts.join('');
  }

  // Upgraded Brand Footer (Dual-Arch Color Mark + 80x80 social-compression-proof QR quiet=3 + i18n trust note)
  const footerLineY = 644;
  const footerNote = pt(
    report.meta.locale,
    'insights.poster.card_trust_line',
    isEn ? 'Computed locally by open-source GravityBox · Zero upload' : '由开源伴侣 GravityBox 纯本地核算 · 零上传',
  );
  const qrSize = 80;
  const qrX = width - padX - qrSize;
  const qrY = footerLineY + 18;
  const rightMetaX = showQrCode ? qrX - 20 : width - padX;
  const footerMeta = GRAVITYBOX_REPO_SHORT;

  const svg = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<defs>`,
    buildGravityArchDefs(uid),
    `<filter id="gb-card-shadow-${uid}" x="-4%" y="-4%" width="108%" height="114%">`,
    `<feDropShadow dx="0" dy="6" stdDeviation="14" flood-color="#000000" flood-opacity="${isDark ? '0.30' : '0.06'}" />`,
    `</filter>`,
    `<linearGradient id="gb-area-blue-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${p.accent}" stop-opacity="0.24" />`,
    `<stop offset="100%" stop-color="${p.accent}" stop-opacity="0.01" />`,
    `</linearGradient>`,
    `<linearGradient id="gb-area-emerald-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${p.emerald}" stop-opacity="0.24" />`,
    `<stop offset="100%" stop-color="${p.emerald}" stop-opacity="0.01" />`,
    `</linearGradient>`,
    `<linearGradient id="gb-area-amber-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${p.amber}" stop-opacity="0.26" />`,
    `<stop offset="100%" stop-color="${p.amber}" stop-opacity="0.01" />`,
    `</linearGradient>`,
    `</defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${canvasBg}" />`,

    // Header
    `<text x="${padX}" y="56" font-family="${SANS_FONT}" font-size="29" font-weight="700" fill="${p.textPrimary}">${escapeXml(card.title)}</text>`,
    `<text x="${padX}" y="83" font-family="${SANS_FONT}" font-size="15.5" font-weight="400" fill="${p.textSecondary}">${escapeXml(truncateVisual(card.subtitle, 66))}</text>`,
    ...headerPills,

    // Single Unified Hero Card
    `<rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="22" fill="${cardFill}" stroke="${cardBorder}" stroke-width="1.2" filter="url(#gb-card-shadow-${uid})" />`,
    `<text x="${innerX}" y="170" font-family="${heroIsMono ? MONO_FONT : SANS_FONT}" font-size="${heroFontSize}" font-weight="700" style="font-variant-numeric:tabular-nums" fill="${p.textPrimary}">${escapeXml(heroValText)}</text>`,
    heroPillSvg,
    modeTagSvg,
    ...legendParts,
    visual.chartSvg,
    metricsStripSvg,

    // Refined Minimalist Colophon Footer (vertically centered against 80x80 QR)
    `<line x1="${padX}" y1="${footerLineY}" x2="${width - padX}" y2="${footerLineY}" stroke="${hairline}" stroke-width="1" />`,
    renderGravityArchMark({ x: padX, y: footerLineY + 34, size: 46, variant: 'color', uid, isDarkSurface: isDark }),
    `<text x="${padX + 58}" y="${footerLineY + 52}" font-family="${SANS_FONT}" font-size="17" font-weight="700" fill="${p.textPrimary}">GravityBox</text>`,
    `<circle cx="${padX + 62}" cy="${footerLineY + 72}" r="3.5" fill="${p.emerald}" />`,
    `<text x="${padX + 72}" y="${footerLineY + 76}" font-family="${SANS_FONT}" font-size="13.5" font-weight="500" fill="${p.textMuted}">${escapeXml(footerNote)}</text>`,
    `<text x="${rightMetaX}" y="${footerLineY + 62}" text-anchor="end" font-family="${MONO_FONT}" font-size="13" fill="${p.textMuted}">${escapeXml(footerMeta)}</text>`,
    showQrCode
      ? renderQrSvgGroup(GRAVITYBOX_REPO_URL, {
          x: qrX,
          y: qrY,
          boxSize: qrSize,
          bgColor: p.qrBg,
          fgColor: '#141923',
          accentColor: p.accent,
          radius: 13,
          quiet: 3,
          borderColor: isDark ? 'rgba(255,255,255,0.20)' : 'rgba(15,23,42,0.10)',
          isDarkSurface: isDark,
          uid,
        })
      : '',
    `</svg>`,
  ].join('');

  return {
    kind: 'card',
    width,
    height,
    svg,
    suggestedFilename: `gravitybox-insight-${cardId}-${report.meta.range}.png`,
  };
}

// ============================================================================
// 2. Gravity Replay 3.0: Obsidian Optical Glass & Editorial Porcelain Engine
// ============================================================================

interface SlideAtmosphere {
  bgTop: string;
  bgMid: string;
  bgBottom: string;
  glow1Color: string;
  glow1Cx: string;
  glow1Cy: string;
  glow1Opacity: number;
  glow2Color: string;
  glow2Cx: string;
  glow2Cy: string;
  glow2Opacity: number;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentAlt: string;
  accentSoft: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  borderStrong: string;
  rimStart: string;
  rimEnd: string;
  track: string;
  isDarkSurface: boolean;
}

function getSlideAtmosphere(slideId: AnnualSlideId, theme?: PosterTheme): SlideAtmosphere {
  const isLight = theme === 'light';
  const darkMap: Record<AnnualSlideId, SlideAtmosphere> = {
    cover: {
      bgTop: '#080C18', bgMid: '#0D162C', bgBottom: '#060912',
      glow1Color: '#3B82F6', glow1Cx: '78%', glow1Cy: '22%', glow1Opacity: 0.28,
      glow2Color: '#06B6D4', glow2Cx: '20%', glow2Cy: '82%', glow2Opacity: 0.20,
      textPrimary: '#F8FAFC', textSecondary: '#CBD5E1', textMuted: '#889AB5',
      accent: '#60A5FA', accentAlt: '#38BDF8', accentSoft: 'rgba(96,165,250,0.16)',
      surface: 'rgba(255,255,255,0.055)', surfaceAlt: 'rgba(7,12,24,0.74)',
      border: 'rgba(255,255,255,0.10)', borderStrong: 'rgba(255,255,255,0.18)',
      rimStart: 'rgba(255,255,255,0.28)', rimEnd: 'rgba(255,255,255,0.04)',
      track: 'rgba(255,255,255,0.10)', isDarkSurface: true,
    },
    model_mix: {
      bgTop: '#0E0B1D', bgMid: '#15122B', bgBottom: '#080912',
      glow1Color: '#818CF8', glow1Cx: '76%', glow1Cy: '26%', glow1Opacity: 0.28,
      glow2Color: '#C084FC', glow2Cx: '22%', glow2Cy: '76%', glow2Opacity: 0.18,
      textPrimary: '#F8FAFC', textSecondary: '#CBD5E1', textMuted: '#92A0BA',
      accent: '#A5B4FC', accentAlt: '#C4B5FD', accentSoft: 'rgba(165,180,252,0.16)',
      surface: 'rgba(255,255,255,0.055)', surfaceAlt: 'rgba(129,140,248,0.13)',
      border: 'rgba(255,255,255,0.10)', borderStrong: 'rgba(165,180,252,0.28)',
      rimStart: 'rgba(255,255,255,0.28)', rimEnd: 'rgba(165,180,252,0.05)',
      track: 'rgba(255,255,255,0.10)', isDarkSurface: true,
    },
    monthly_models: {
      bgTop: '#190B12', bgMid: '#150C15', bgBottom: '#09070C',
      glow1Color: '#FB7185', glow1Cx: '78%', glow1Cy: '20%', glow1Opacity: 0.24,
      glow2Color: '#F59E0B', glow2Cx: '18%', glow2Cy: '80%', glow2Opacity: 0.16,
      textPrimary: '#FFF1F2', textSecondary: '#F8C6CE', textMuted: '#C98A96',
      accent: '#FB7185', accentAlt: '#FBBF24', accentSoft: 'rgba(251,113,133,0.18)',
      surface: 'rgba(255,255,255,0.055)', surfaceAlt: 'rgba(251,113,133,0.11)',
      border: 'rgba(255,255,255,0.10)', borderStrong: 'rgba(251,113,133,0.26)',
      rimStart: 'rgba(255,220,226,0.26)', rimEnd: 'rgba(255,255,255,0.04)',
      track: 'rgba(255,255,255,0.11)', isDarkSurface: true,
    },
    compute_value: {
      bgTop: '#071718', bgMid: '#0A1C21', bgBottom: '#060B10',
      glow1Color: '#2DD4BF', glow1Cx: '24%', glow1Cy: '24%', glow1Opacity: 0.25,
      glow2Color: '#3B82F6', glow2Cx: '82%', glow2Cy: '80%', glow2Opacity: 0.20,
      textPrimary: '#F0FDFA', textSecondary: '#BFEDE6', textMuted: '#7BB8B1',
      accent: '#2DD4BF', accentAlt: '#60A5FA', accentSoft: 'rgba(45,212,191,0.16)',
      surface: 'rgba(255,255,255,0.055)', surfaceAlt: 'rgba(45,212,191,0.11)',
      border: 'rgba(45,212,191,0.17)', borderStrong: 'rgba(45,212,191,0.32)',
      rimStart: 'rgba(153,246,228,0.28)', rimEnd: 'rgba(255,255,255,0.04)',
      track: 'rgba(255,255,255,0.10)', isDarkSurface: true,
    },
    coding_rhythm: {
      bgTop: '#161009', bgMid: '#120E0B', bgBottom: '#080707',
      glow1Color: '#F59E0B', glow1Cx: '50%', glow1Cy: '44%', glow1Opacity: 0.24,
      glow2Color: '#FB923C', glow2Cx: '82%', glow2Cy: '82%', glow2Opacity: 0.16,
      textPrimary: '#FFFBEB', textSecondary: '#F6DFB0', textMuted: '#BA9B65',
      accent: '#FBBF24', accentAlt: '#FB923C', accentSoft: 'rgba(251,191,36,0.17)',
      surface: 'rgba(255,255,255,0.055)', surfaceAlt: 'rgba(245,158,11,0.11)',
      border: 'rgba(251,191,36,0.16)', borderStrong: 'rgba(251,191,36,0.30)',
      rimStart: 'rgba(254,243,199,0.26)', rimEnd: 'rgba(255,255,255,0.04)',
      track: 'rgba(255,255,255,0.11)', isDarkSurface: true,
    },
    // Refined deep midnight cyan + electric ice-cyan (replaces muddy olive green)
    session_depth: {
      bgTop: '#07131B', bgMid: '#0B1C28', bgBottom: '#060C12',
      glow1Color: '#22D3EE', glow1Cx: '78%', glow1Cy: '24%', glow1Opacity: 0.24,
      glow2Color: '#3B82F6', glow2Cx: '22%', glow2Cy: '82%', glow2Opacity: 0.20,
      textPrimary: '#F0F9FF', textSecondary: '#BAE6FD', textMuted: '#7DAAC7',
      accent: '#22D3EE', accentAlt: '#60A5FA', accentSoft: 'rgba(34,211,238,0.16)',
      surface: 'rgba(255,255,255,0.055)', surfaceAlt: 'rgba(34,211,238,0.11)',
      border: 'rgba(34,211,238,0.17)', borderStrong: 'rgba(34,211,238,0.32)',
      rimStart: 'rgba(165,243,252,0.28)', rimEnd: 'rgba(255,255,255,0.04)',
      track: 'rgba(255,255,255,0.10)', isDarkSurface: true,
    },
    milestones: {
      bgTop: '#071428', bgMid: '#0C2142', bgBottom: '#050B16',
      glow1Color: '#38BDF8', glow1Cx: '30%', glow1Cy: '30%', glow1Opacity: 0.26,
      glow2Color: '#F59E0B', glow2Cx: '76%', glow2Cy: '74%', glow2Opacity: 0.18,
      textPrimary: '#F8FAFC', textSecondary: '#D6EBFA', textMuted: '#89B0D0',
      accent: '#7DD3FC', accentAlt: '#FBBF24', accentSoft: 'rgba(125,211,252,0.16)',
      surface: 'rgba(255,255,255,0.06)', surfaceAlt: 'rgba(255,255,255,0.09)',
      border: 'rgba(255,255,255,0.12)', borderStrong: 'rgba(255,255,255,0.24)',
      rimStart: 'rgba(255,255,255,0.28)', rimEnd: 'rgba(255,255,255,0.05)',
      track: 'rgba(255,255,255,0.12)', isDarkSurface: true,
    },
    dev_profile: {
      bgTop: '#0B0E17', bgMid: '#101524', bgBottom: '#07090F',
      glow1Color: '#3B82F6', glow1Cx: '82%', glow1Cy: '18%', glow1Opacity: 0.24,
      glow2Color: '#10B981', glow2Cx: '18%', glow2Cy: '78%', glow2Opacity: 0.18,
      textPrimary: '#F8FAFC', textSecondary: '#CBD5E1', textMuted: '#8695AF',
      accent: '#60A5FA', accentAlt: '#34D399', accentSoft: 'rgba(96,165,250,0.16)',
      surface: 'rgba(255,255,255,0.055)', surfaceAlt: 'rgba(255,255,255,0.085)',
      border: 'rgba(255,255,255,0.11)', borderStrong: 'rgba(255,255,255,0.22)',
      rimStart: 'rgba(255,255,255,0.28)', rimEnd: 'rgba(255,255,255,0.04)',
      track: 'rgba(255,255,255,0.10)', isDarkSurface: true,
    },
  };

  if (!isLight) return darkMap[slideId];

  // Unified Apple Editorial Porcelain gallery across ALL 8 chapters (including milestones!)
  const makePorcelain = (
    accent: string,
    accentAlt: string,
    accentSoft: string,
    glow1Color: string,
    glow1Cx: string,
    glow1Cy: string,
    glow2Color: string,
    glow2Cx: string,
    glow2Cy: string,
  ): SlideAtmosphere => ({
    bgTop: '#FAF9F6',
    bgMid: '#F5F6FA',
    bgBottom: '#EFF2F7',
    glow1Color,
    glow1Cx,
    glow1Cy,
    glow1Opacity: 0.16,
    glow2Color,
    glow2Cx,
    glow2Cy,
    glow2Opacity: 0.10,
    textPrimary: '#111318',
    textSecondary: '#475569',
    textMuted: '#7A869A',
    accent,
    accentAlt,
    accentSoft,
    surface: '#FFFFFF',
    surfaceAlt: '#F6F8FC',
    border: 'rgba(15,23,42,0.08)',
    borderStrong: 'rgba(15,23,42,0.15)',
    rimStart: 'rgba(15,23,42,0.11)',
    rimEnd: 'rgba(15,23,42,0.05)',
    track: 'rgba(15,23,42,0.08)',
    isDarkSurface: false,
  });

  const lightMap: Record<AnnualSlideId, SlideAtmosphere> = {
    cover: makePorcelain('#1D4ED8', '#0284C7', 'rgba(29,78,216,0.10)', '#3B82F6', '82%', '18%', '#06B6D4', '16%', '84%'),
    model_mix: makePorcelain('#4F46E5', '#7C3AED', 'rgba(79,70,229,0.10)', '#6366F1', '82%', '20%', '#A855F7', '18%', '80%'),
    monthly_models: makePorcelain('#E11D48', '#D97706', 'rgba(225,29,72,0.10)', '#FB7185', '84%', '16%', '#F59E0B', '14%', '82%'),
    compute_value: makePorcelain('#047857', '#1D4ED8', 'rgba(4,120,87,0.10)', '#10B981', '18%', '22%', '#3B82F6', '84%', '80%'),
    coding_rhythm: makePorcelain('#B45309', '#C2410C', 'rgba(180,83,9,0.11)', '#F59E0B', '50%', '38%', '#FB923C', '84%', '82%'),
    session_depth: makePorcelain('#0369A1', '#1D4ED8', 'rgba(3,105,161,0.10)', '#0EA5E9', '82%', '20%', '#3B82F6', '18%', '82%'),
    milestones: makePorcelain('#0369A1', '#B45309', 'rgba(3,105,161,0.10)', '#38BDF8', '24%', '24%', '#F59E0B', '80%', '76%'),
    dev_profile: makePorcelain('#1D4ED8', '#047857', 'rgba(29,78,216,0.10)', '#3B82F6', '84%', '16%', '#10B981', '16%', '82%'),
  };
  return lightMap[slideId];
}

/**
 * Gravity Replay 4.0: 9 大开发者人格专属双主题签名氛围（Dark Cinema / Porcelain Gallery）。
 * 社媒一眼靠配色与光学图腾辨识身份，浅色版严格保障 WCAG AA 对比度。
 */
function getArchetypeAtmosphere(archetypeId: string | null | undefined, theme: PosterTheme = 'dark'): SlideAtmosphere {
  const id = String(archetypeId || 'steady_craftsman');
  if (theme === 'dark') {
    const base = {
      textPrimary: '#F8FAFC',
      textSecondary: '#C8D4E6',
      textMuted: '#899BB5',
      surface: 'rgba(255,255,255,0.056)',
      surfaceAlt: 'rgba(255,255,255,0.092)',
      border: 'rgba(255,255,255,0.115)',
      borderStrong: 'rgba(255,255,255,0.22)',
      rimStart: 'rgba(255,255,255,0.28)',
      rimEnd: 'rgba(255,255,255,0.05)',
      track: 'rgba(255,255,255,0.10)',
      isDarkSurface: true,
    };
    const darkPalette: Record<string, { bg: [string, string, string]; accent: string; alt: string; soft: string; g1: string; g2: string }> = {
      marathon_debugger: { bg: ['#061124', '#0A1C36', '#040914'], accent: '#60A5FA', alt: '#22D3EE', soft: 'rgba(96,165,250,0.18)', g1: '#2563EB', g2: '#06B6D4' },
      night_builder: { bg: ['#160D21', '#1E1426', '#0A0710'], accent: '#FBBF24', alt: '#A78BFA', soft: 'rgba(251,191,36,0.18)', g1: '#D97706', g2: '#7C3AED' },
      cache_architect: { bg: ['#041B19', '#072724', '#030E0F'], accent: '#34D399', alt: '#2DD4BF', soft: 'rgba(52,211,153,0.18)', g1: '#10B981', g2: '#0D9488' },
      deep_reasoner: { bg: ['#0F0A26', '#18103A', '#070514'], accent: '#818CF8', alt: '#C084FC', soft: 'rgba(129,140,248,0.18)', g1: '#6366F1', g2: '#A855F7' },
      high_velocity_shipper: { bg: ['#1C0E08', '#29150B', '#0D0704'], accent: '#FB923C', alt: '#FACC15', soft: 'rgba(251,146,60,0.18)', g1: '#EA580C', g2: '#EAB308' },
      polyglot_orchestrator: { bg: ['#1D0A1A', '#260F24', '#0E0610'], accent: '#F472B6', alt: '#818CF8', soft: 'rgba(244,114,182,0.18)', g1: '#EC4899', g2: '#6366F1' },
      loyal_craftsman: { bg: ['#071324', '#0C1E38', '#050B16'], accent: '#93C5FD', alt: '#38BDF8', soft: 'rgba(147,197,253,0.18)', g1: '#3B82F6', g2: '#0EA5E9' },
      multi_host_engineer: { bg: ['#051822', '#082532', '#040D13'], accent: '#22D3EE', alt: '#34D399', soft: 'rgba(34,211,238,0.18)', g1: '#06B6D4', g2: '#10B981' },
      steady_craftsman: { bg: ['#071A1E', '#0B2429', '#050F13'], accent: '#5EEAD4', alt: '#93C5FD', soft: 'rgba(94,234,212,0.17)', g1: '#14B8A6', g2: '#3B82F6' },
      calibrating: { bg: ['#0D1320', '#121A2B', '#080C15'], accent: '#94A3B8', alt: '#60A5FA', soft: 'rgba(148,163,184,0.16)', g1: '#475569', g2: '#3B82F6' },
      uncalibrated: { bg: ['#0D1320', '#121A2B', '#080C15'], accent: '#94A3B8', alt: '#60A5FA', soft: 'rgba(148,163,184,0.16)', g1: '#475569', g2: '#3B82F6' },
    };
    const p = darkPalette[id] ?? darkPalette.steady_craftsman!;
    return {
      ...base,
      bgTop: p.bg[0],
      bgMid: p.bg[1],
      bgBottom: p.bg[2],
      glow1Color: p.g1,
      glow1Cx: '84%',
      glow1Cy: '14%',
      glow1Opacity: 0.44,
      glow2Color: p.g2,
      glow2Cx: '14%',
      glow2Cy: '82%',
      glow2Opacity: 0.28,
      accent: p.accent,
      accentAlt: p.alt,
      accentSoft: p.soft,
    };
  }
  const lightPalette: Record<string, { accent: string; alt: string; soft: string; g1: string; g2: string }> = {
    marathon_debugger: { accent: '#1D4ED8', alt: '#0E7490', soft: 'rgba(29,78,216,0.10)', g1: '#3B82F6', g2: '#06B6D4' },
    night_builder: { accent: '#B45309', alt: '#6D28D9', soft: 'rgba(180,83,9,0.11)', g1: '#F59E0B', g2: '#8B5CF6' },
    cache_architect: { accent: '#047857', alt: '#0F766E', soft: 'rgba(4,120,87,0.10)', g1: '#10B981', g2: '#14B8A6' },
    deep_reasoner: { accent: '#4338CA', alt: '#7E22CE', soft: 'rgba(67,56,202,0.10)', g1: '#6366F1', g2: '#A855F7' },
    high_velocity_shipper: { accent: '#C2410C', alt: '#A16207', soft: 'rgba(194,65,12,0.10)', g1: '#F97316', g2: '#EAB308' },
    polyglot_orchestrator: { accent: '#BE185D', alt: '#3730A3', soft: 'rgba(190,24,93,0.10)', g1: '#EC4899', g2: '#6366F1' },
    loyal_craftsman: { accent: '#1E40AF', alt: '#0369A1', soft: 'rgba(30,64,175,0.10)', g1: '#3B82F6', g2: '#0EA5E9' },
    multi_host_engineer: { accent: '#0E7490', alt: '#047857', soft: 'rgba(14,116,144,0.10)', g1: '#06B6D4', g2: '#10B981' },
    steady_craftsman: { accent: '#0F766E', alt: '#1D4ED8', soft: 'rgba(15,118,110,0.10)', g1: '#14B8A6', g2: '#3B82F6' },
    calibrating: { accent: '#475569', alt: '#1D4ED8', soft: 'rgba(71,85,105,0.10)', g1: '#64748B', g2: '#3B82F6' },
    uncalibrated: { accent: '#475569', alt: '#1D4ED8', soft: 'rgba(71,85,105,0.10)', g1: '#64748B', g2: '#3B82F6' },
  };
  const p = lightPalette[id] ?? lightPalette.steady_craftsman!;
  return {
    bgTop: '#FAF9F6',
    bgMid: '#F4F5F8',
    bgBottom: '#ECEFF5',
    glow1Color: p.g1,
    glow1Cx: '84%',
    glow1Cy: '14%',
    glow1Opacity: 0.14,
    glow2Color: p.g2,
    glow2Cx: '14%',
    glow2Cy: '84%',
    glow2Opacity: 0.10,
    accent: p.accent,
    accentAlt: p.alt,
    accentSoft: p.soft,
    textPrimary: '#0F172A',
    textSecondary: '#334155',
    textMuted: '#64748B',
    surface: 'rgba(255,255,255,0.88)',
    surfaceAlt: 'rgba(255,255,255,0.96)',
    border: 'rgba(15,23,42,0.085)',
    borderStrong: 'rgba(15,23,42,0.15)',
    rimStart: 'rgba(15,23,42,0.11)',
    rimEnd: 'rgba(15,23,42,0.05)',
    track: 'rgba(15,23,42,0.08)',
    isDarkSurface: false,
  };
}

/**
 * 将主力模型全名拆分为「厂商小标 + 大字型号」以便在双行排版中保持高体量与零截断。
 */
function splitModelBrandAndName(displayName: string): { brand: string | null; model: string } {
  const raw = String(displayName || '').trim();
  if (!raw || raw === '—') return { brand: null, model: '—' };
  const claudeMatch = raw.match(/^Claude\s+(.+)$/i);
  if (claudeMatch && claudeMatch[1] && claudeMatch[1].trim().length >= 3) {
    return { brand: 'Anthropic · Claude', model: claudeMatch[1].trim() };
  }
  if (/^Gemini\b/i.test(raw)) {
    return { brand: 'Google', model: raw };
  }
  if (/^(?:GPT|o[134]\b|ChatGPT)/i.test(raw)) {
    return { brand: 'OpenAI', model: raw };
  }
  const deepseekMatch = raw.match(/^DeepSeek[\s-]+(.+)$/i);
  if (deepseekMatch && deepseekMatch[1]) {
    return { brand: 'DeepSeek', model: deepseekMatch[1].trim() };
  }
  if (/^Qwen\b/i.test(raw)) {
    return { brand: 'Alibaba', model: raw };
  }
  if (/^Llama\b/i.test(raw)) {
    return { brand: 'Meta', model: raw };
  }
  return { brand: null, model: raw };
}

/**
 * 在主模型卡片内渲染双行大字型号（厂商灰小字 + 醒目型号主字，超长型号自动两行换行不硬截断）。
 */
function renderPrimaryModelHeroText(options: {
  displayName: string;
  x: number;
  centerY: number;
  maxWidthUnits: number;
  atm: SlideAtmosphere;
  large?: boolean;
}): string {
  const { displayName, x, centerY, maxWidthUnits, atm, large = false } = options;
  const { brand, model } = splitModelBrandAndName(displayName);
  const wUnits = visualWidthOf(model);
  if (brand) {
    const baseSize = large ? 44 : 40;
    if (wUnits <= maxWidthUnits) {
      const fontSize = wUnits > maxWidthUnits - 4
        ? Math.max(30, Math.round(baseSize * ((maxWidthUnits - 3) / Math.max(1, wUnits))))
        : baseSize;
      return [
        `<text x="${x}" y="${centerY - 24}" font-family="${MONO_FONT}" font-size="14.5" font-weight="700" letter-spacing="0.8" fill="${atm.textMuted}">${escapeXml(brand.toUpperCase())}</text>`,
        `<text x="${x}" y="${centerY + 11}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${fontSize}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(model)}</text>`,
      ].join('');
    }
    const wrapped = wrapVisualLines(model, maxWidthUnits, 2);
    const fontSize = large ? 32 : 29;
    return [
      `<text x="${x}" y="${centerY - 30}" font-family="${MONO_FONT}" font-size="13.5" font-weight="700" letter-spacing="0.8" fill="${atm.textMuted}">${escapeXml(brand.toUpperCase())}</text>`,
      ...wrapped.map((ln, idx) =>
        `<text x="${x}" y="${centerY - 2 + idx * (fontSize + 4)}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${fontSize}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(ln)}</text>`,
      ),
    ].join('');
  }
  if (wUnits <= maxWidthUnits) {
    const fontSize = wUnits > maxWidthUnits - 3 ? 32 : (large ? 40 : 36);
    return `<text x="${x}" y="${centerY}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${fontSize}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(model)}</text>`;
  }
  const wrapped = wrapVisualLines(model, maxWidthUnits, 2);
  const fontSize = large ? 30 : 28;
  return wrapped.map((ln, idx) =>
    `<text x="${x}" y="${centerY - 14 + idx * (fontSize + 5)}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${fontSize}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(ln)}</text>`,
  ).join('');
}

/**
 * 解析副人格的本地化标题（若与主原型不同且已校准就绪）。
 */
function resolveSecondaryArchetypeTitle(annual: AnnualReport): string | null {
  if (!annual.has_data || annual.profile.status !== 'ready') return null;
  const secId = annual.profile.secondary_archetype_id;
  if (!secId || secId === annual.profile.archetype_id || secId === 'calibrating') return null;
  const isEn = annual.locale === 'en';
  const fallbackMap: Record<string, [string, string]> = {
    marathon_debugger: ['深度会话攻坚者', 'Marathon Debugger'],
    night_builder: ['深夜构建者', 'Night Builder'],
    cache_architect: ['缓存架构师', 'Cache Architect'],
    deep_reasoner: ['深度推理派', 'Deep Reasoner'],
    high_velocity_shipper: ['高频推进派', 'High-Velocity Shipper'],
    polyglot_orchestrator: ['多模调度官', 'Polyglot Orchestrator'],
    loyal_craftsman: ['专一精耕派', 'Loyal Craftsman'],
    multi_host_engineer: ['多端协作架构师', 'Multi-Host Engineer'],
    steady_craftsman: ['稳健工匠', 'Steady Craftsman'],
  };
  const fb = fallbackMap[secId];
  if (!fb) return null;
  return pt(annual.locale, `insights.archetype.${secId}.title`, isEn ? fb[1] : fb[0]);
}

/**
 * 渲染微缩三色金属勋章叠放胶囊（Medal Stack Pill），用于 9:16 分享卡高光卡片右上角。
 */
function renderMedalStackPill(options: {
  count: number;
  rightX: number;
  centerY: number;
  atm: SlideAtmosphere;
  isEn: boolean;
}): string {
  const { count, rightX, centerY, atm, isEn } = options;
  const label = isEn ? `${count} ${count === 1 ? 'MEDAL' : 'MEDALS'}` : `${count} 枚勋章`;
  const textW = estimateTextWidthPx(label, 15.5, 700, isEn);
  const showIcons = count > 0;
  const iconClusterW = showIcons ? (Math.min(3, count) * 11 + 14) : 0;
  const pillW = Math.ceil(iconClusterW + textW + 26);
  const pillX = rightX - pillW;
  const pillH = 32;
  const pillY = centerY - pillH / 2;
  const palette = atm.isDarkSurface
    ? ['#FBBF24', '#38BDF8', '#A78BFA']
    : ['#D97706', '#0284C7', '#7C3AED'];
  const discs = showIcons
    ? Array.from({ length: Math.min(3, count) }, (_, idx) => {
        const cx = pillX + 16 + idx * 10;
        return `<circle cx="${cx}" cy="${centerY}" r="6.8" fill="${palette[idx]}" stroke="${atm.isDarkSurface ? '#0F172A' : '#FFFFFF'}" stroke-width="1.6" />`;
      }).join('')
    : '';
  return [
    `<rect x="${pillX}" y="${pillY}" width="${pillW}" height="${pillH}" rx="16" fill="${atm.accentSoft}" stroke="${atm.border}" stroke-width="1" />`,
    discs,
    `<text x="${rightX - 13}" y="${centerY}" text-anchor="end" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="15.5" font-weight="700" fill="${atm.accent}">${escapeXml(label)}</text>`,
  ].join('');
}

/**
 * Gravity Replay 4.0: 9 大开发者人格专属几何光学图腾（纯矢量 SVG，深浅色自适应 + 可选 5 维数据驱动星轨）。
 */
function renderArchetypeTotemSvg(options: {
  archetypeId: string | null | undefined;
  cx: number;
  cy: number;
  radius: number;
  atm: SlideAtmosphere;
  uid: string;
  dimensions?: Array<{ score_pct: number }>;
  withOrbitalBackdrop?: boolean;
}): { defs: string; body: string } {
  const { archetypeId, cx, cy, radius: r, atm, uid, dimensions, withOrbitalBackdrop = false } = options;
  const id = String(archetypeId || 'steady_craftsman');
  const isLight = !atm.isDarkSurface;
  const defs = [
    `<radialGradient id="totem-glow-${uid}" cx="50%" cy="50%" r="55%">`,
    `<stop offset="0%" stop-color="${atm.accent}" stop-opacity="${atm.isDarkSurface ? '0.34' : '0.20'}" />`,
    `<stop offset="65%" stop-color="${atm.accentAlt}" stop-opacity="${atm.isDarkSurface ? '0.12' : '0.07'}" />`,
    `<stop offset="100%" stop-color="${atm.accent}" stop-opacity="0" />`,
    `</radialGradient>`,
    `<linearGradient id="totem-stroke-${uid}" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0%" stop-color="${atm.accent}" />`,
    `<stop offset="100%" stop-color="${atm.accentAlt}" />`,
    `</linearGradient>`,
  ].join('');

  // Optional subtle concentric orbital rings radiating from the totem (replaces floating mid-poster arch watermark)
  const backdropRings = withOrbitalBackdrop
    ? [
        [r * 3.4, 1.1, 'none', atm.isDarkSurface ? 0.065 : 0.06],
        [r * 5.2, 1.0, '7 11', atm.isDarkSurface ? 0.05 : 0.048],
        [r * 7.2, 0.9, 'none', atm.isDarkSurface ? 0.035 : 0.032],
      ].map(([rad, w, dash, op]) =>
        `<circle cx="${cx}" cy="${cy}" r="${Number(rad).toFixed(1)}" fill="none" stroke="${atm.accent}" stroke-width="${w}" stroke-dasharray="${dash}" opacity="${op}" />`,
      ).join('')
    : '';

  // Data-driven 5-vertex outer constellation driven by real 5D profile scores
  let dataOrbit = '';
  if (Array.isArray(dimensions) && dimensions.length >= 3) {
    const pts = dimensions.slice(0, 5).map((d, idx) => {
      const angle = ((-90 + idx * (360 / Math.min(5, dimensions.length))) * Math.PI) / 180;
      const norm = Math.max(0.25, Math.min(1, (d.score_pct || 0) / 100));
      const rad = r * (0.94 + norm * 0.24);
      return [cx + Math.cos(angle) * rad, cy + Math.sin(angle) * rad, norm] as const;
    });
    const polyPts = pts.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(' ');
    const dots = pts.map(([px, py, norm]) =>
      `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${(2.3 + norm * 1.8).toFixed(1)}" fill="${atm.accent}" opacity="${(isLight ? 0.88 : 0.82).toFixed(2)}" />`,
    ).join('');
    dataOrbit = [
      `<g class="gb-totem-orbit" style="transform-origin:${cx}px ${cy}px">`,
      `<polygon points="${polyPts}" fill="none" stroke="${atm.accent}" stroke-width="${isLight ? '1.3' : '1.1'}" stroke-dasharray="3 4" opacity="${isLight ? '0.42' : '0.36'}" />`,
      dots,
      `</g>`,
    ].join('');
  }

  const halo = [
    backdropRings,
    `<circle cx="${cx}" cy="${cy}" r="${(r * 1.18).toFixed(1)}" fill="url(#totem-glow-${uid})" />`,
    `<circle cx="${cx}" cy="${cy}" r="${(r * 0.96).toFixed(1)}" fill="${atm.isDarkSurface ? 'rgba(255,255,255,0.045)' : 'rgba(255,255,255,0.88)'}" stroke="url(#totem-stroke-${uid})" stroke-width="${Math.max(isLight ? 2.4 : 1.9, r * (isLight ? 0.04 : 0.032)).toFixed(1)}" opacity="${isLight ? '0.96' : '0.92'}" />`,
    dataOrbit,
  ];

  let glyph = '';
  const sw = Math.max(isLight ? 2.6 : 2.2, r * (isLight ? 0.052 : 0.045)).toFixed(1);
  if (id === 'marathon_debugger') {
    // 同心递归迷宫环（3 层断弧轨道 + 核心高亮焦点）
    const arc = (rad: number, deg0: number, deg1: number, col: string, w: number) => {
      const a0 = (deg0 * Math.PI) / 180;
      const a1 = (deg1 * Math.PI) / 180;
      const x1 = cx + Math.cos(a0) * rad;
      const y1 = cy + Math.sin(a0) * rad;
      const x2 = cx + Math.cos(a1) * rad;
      const y2 = cy + Math.sin(a1) * rad;
      const large = deg1 - deg0 > 180 ? 1 : 0;
      return `<path d="M${x1.toFixed(1)} ${y1.toFixed(1)} A${rad.toFixed(1)} ${rad.toFixed(1)} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="${col}" stroke-width="${w.toFixed(1)}" stroke-linecap="round" />`;
    };
    glyph = [
      arc(r * 0.72, -65, 210, atm.accent, Number(sw) * 1.15),
      arc(r * 0.50, 45, 310, atm.accentAlt, Number(sw)),
      arc(r * 0.29, -150, 115, atm.accent, Number(sw) * 0.9),
      `<circle cx="${cx}" cy="${cy}" r="${(r * 0.11).toFixed(1)}" fill="${atm.accent}" />`,
      `<circle cx="${(cx + Math.cos(-65 * Math.PI / 180) * r * 0.72).toFixed(1)}" cy="${(cy + Math.sin(-65 * Math.PI / 180) * r * 0.72).toFixed(1)}" r="${(r * 0.06).toFixed(1)}" fill="${atm.accentAlt}" />`,
    ].join('');
  } else if (id === 'night_builder') {
    // 弦月星轨罗盘（几何合法的饱满月牙外大弧 + 内小弧，浅色模式加强琥珀与星轨对比度）
    const mx = cx + r * 0.14;
    const myTop = cy - r * 0.44;
    const myBot = cy + r * 0.44;
    glyph = [
      `<circle cx="${cx}" cy="${cy}" r="${(r * 0.72).toFixed(1)}" fill="none" stroke="${atm.accentAlt}" stroke-width="${isLight ? '2.1' : '1.6'}" stroke-dasharray="5 5" opacity="${isLight ? '0.86' : '0.70'}" />`,
      `<path d="M${mx.toFixed(1)} ${myTop.toFixed(1)} A${(r * 0.48).toFixed(1)} ${(r * 0.48).toFixed(1)} 0 1 0 ${mx.toFixed(1)} ${myBot.toFixed(1)} A${(r * 0.56).toFixed(1)} ${(r * 0.56).toFixed(1)} 0 0 1 ${mx.toFixed(1)} ${myTop.toFixed(1)} Z" fill="url(#totem-stroke-${uid})" />`,
      `<path d="M${(cx + r * 0.34).toFixed(1)} ${(cy - r * 0.34).toFixed(1)} L${(cx + r * 0.40).toFixed(1)} ${(cy - r * 0.20).toFixed(1)} L${(cx + r * 0.54).toFixed(1)} ${(cy - r * 0.14).toFixed(1)} L${(cx + r * 0.40).toFixed(1)} ${(cy - r * 0.08).toFixed(1)} L${(cx + r * 0.34).toFixed(1)} ${(cy + r * 0.06).toFixed(1)} L${(cx + r * 0.28).toFixed(1)} ${(cy - r * 0.08).toFixed(1)} L${(cx + r * 0.14).toFixed(1)} ${(cy - r * 0.14).toFixed(1)} L${(cx + r * 0.28).toFixed(1)} ${(cy - r * 0.20).toFixed(1)} Z" fill="${atm.accent}" />`,
    ].join('');
  } else if (id === 'cache_architect') {
    // 折射棱镜晶体（六边形切面 + 双折射内晶）
    const hex = (rad: number, rotDeg = -90) =>
      Array.from({ length: 6 }, (_, i) => {
        const a = ((rotDeg + i * 60) * Math.PI) / 180;
        return `${(cx + Math.cos(a) * rad).toFixed(1)},${(cy + Math.sin(a) * rad).toFixed(1)}`;
      }).join(' ');
    glyph = [
      `<polygon points="${hex(r * 0.72)}" fill="${atm.accentSoft}" stroke="url(#totem-stroke-${uid})" stroke-width="${sw}" stroke-linejoin="round" />`,
      `<polygon points="${hex(r * 0.42, -60)}" fill="none" stroke="${atm.accentAlt}" stroke-width="${(Number(sw) * 0.85).toFixed(1)}" stroke-linejoin="round" />`,
      `<circle cx="${cx}" cy="${cy}" r="${(r * 0.11).toFixed(1)}" fill="${atm.accent}" />`,
    ].join('');
  } else if (id === 'deep_reasoner') {
    // 三环思维干涉仪
    glyph = [0, 60, 120].map((deg, idx) =>
      `<ellipse cx="${cx}" cy="${cy}" rx="${(r * 0.72).toFixed(1)}" ry="${(r * 0.30).toFixed(1)}" transform="rotate(${deg} ${cx} ${cy})" fill="none" stroke="${idx === 1 ? atm.accentAlt : atm.accent}" stroke-width="${sw}" opacity="${idx === 0 ? '0.95' : '0.76'}" />`,
    ).join('') + `<circle cx="${cx}" cy="${cy}" r="${(r * 0.12).toFixed(1)}" fill="${atm.accent}" />`;
  } else if (id === 'high_velocity_shipper') {
    // 音爆矢量箭翼
    glyph = [-0.26, 0.02, 0.30].map((off, idx) => {
      const oy = cy + r * off;
      const span = r * (0.42 + idx * 0.11);
      return `<path d="M${(cx - span).toFixed(1)} ${(oy + r * 0.16).toFixed(1)} L${cx.toFixed(1)} ${(oy - r * 0.22).toFixed(1)} L${(cx + span).toFixed(1)} ${(oy + r * 0.16).toFixed(1)}" fill="none" stroke="${idx === 0 ? atm.accent : atm.accentAlt}" stroke-width="${(Number(sw) * 1.1).toFixed(1)}" stroke-linecap="round" stroke-linejoin="round" opacity="${(1 - idx * 0.22).toFixed(2)}" />`;
    }).join('');
  } else if (id === 'polyglot_orchestrator') {
    // 四象限星系星座
    const nodes: Array<[number, number, number]> = [
      [cx - r * 0.44, cy - r * 0.26, r * 0.12],
      [cx + r * 0.38, cy - r * 0.36, r * 0.15],
      [cx + r * 0.44, cy + r * 0.30, r * 0.11],
      [cx - r * 0.32, cy + r * 0.40, r * 0.13],
    ];
    const links = `<path d="M${nodes[0]![0].toFixed(1)} ${nodes[0]![1].toFixed(1)} L${nodes[1]![0].toFixed(1)} ${nodes[1]![1].toFixed(1)} L${nodes[2]![0].toFixed(1)} ${nodes[2]![1].toFixed(1)} L${nodes[3]![0].toFixed(1)} ${nodes[3]![1].toFixed(1)} Z M${nodes[0]![0].toFixed(1)} ${nodes[0]![1].toFixed(1)} L${nodes[2]![0].toFixed(1)} ${nodes[2]![1].toFixed(1)}" fill="none" stroke="url(#totem-stroke-${uid})" stroke-width="${(Number(sw) * 0.8).toFixed(1)}" opacity="0.72" />`;
    glyph = links + nodes.map(([nx, ny, nr], idx) =>
      `<circle cx="${nx.toFixed(1)}" cy="${ny.toFixed(1)}" r="${nr.toFixed(1)}" fill="${idx % 2 === 0 ? atm.accent : atm.accentAlt}" />`,
    ).join('');
  } else if (id === 'loyal_craftsman') {
    // 单核精密光圈
    const blades = Array.from({ length: 6 }, (_, i) => {
      const a = ((i * 60) * Math.PI) / 180;
      const x1 = cx + Math.cos(a) * r * 0.26;
      const y1 = cy + Math.sin(a) * r * 0.26;
      const x2 = cx + Math.cos(a + 0.55) * r * 0.68;
      const y2 = cy + Math.sin(a + 0.55) * r * 0.68;
      return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${atm.accent}" stroke-width="${sw}" stroke-linecap="round" opacity="0.88" />`;
    }).join('');
    glyph = `${blades}<circle cx="${cx}" cy="${cy}" r="${(r * 0.24).toFixed(1)}" fill="none" stroke="${atm.accentAlt}" stroke-width="${sw}" /><circle cx="${cx}" cy="${cy}" r="${(r * 0.09).toFixed(1)}" fill="${atm.accent}" />`;
  } else if (id === 'multi_host_engineer') {
    // 双星桥接拓扑
    const lx = cx - r * 0.40;
    const rx = cx + r * 0.40;
    glyph = [
      `<path d="M${lx.toFixed(1)} ${cy.toFixed(1)} Q${cx.toFixed(1)} ${(cy - r * 0.48).toFixed(1)} ${rx.toFixed(1)} ${cy.toFixed(1)}" fill="none" stroke="${atm.accent}" stroke-width="${sw}" stroke-linecap="round" />`,
      `<path d="M${lx.toFixed(1)} ${cy.toFixed(1)} Q${cx.toFixed(1)} ${(cy + r * 0.48).toFixed(1)} ${rx.toFixed(1)} ${cy.toFixed(1)}" fill="none" stroke="${atm.accentAlt}" stroke-width="${sw}" stroke-dasharray="6 5" stroke-linecap="round" />`,
      `<circle cx="${lx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.16).toFixed(1)}" fill="${atm.accent}" />`,
      `<circle cx="${rx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.16).toFixed(1)}" fill="${atm.accentAlt}" />`,
    ].join('');
  } else {
    // steady_craftsman / calibrating: 等距年轮节拍环
    const ticks = Array.from({ length: 12 }, (_, i) => {
      const a = ((i * 30 - 90) * Math.PI) / 180;
      const r1 = r * (i % 3 === 0 ? 0.50 : 0.58);
      const r2 = r * 0.74;
      return `<line x1="${(cx + Math.cos(a) * r1).toFixed(1)}" y1="${(cy + Math.sin(a) * r1).toFixed(1)}" x2="${(cx + Math.cos(a) * r2).toFixed(1)}" y2="${(cy + Math.sin(a) * r2).toFixed(1)}" stroke="${i % 3 === 0 ? atm.accent : atm.accentAlt}" stroke-width="${(i % 3 === 0 ? Number(sw) : Number(sw) * 0.7).toFixed(1)}" stroke-linecap="round" opacity="${i % 3 === 0 ? '0.95' : '0.62'}" />`;
    }).join('');
    glyph = `${ticks}<circle cx="${cx}" cy="${cy}" r="${(r * 0.24).toFixed(1)}" fill="${atm.accentSoft}" stroke="${atm.accent}" stroke-width="${sw}" />`;
  }

  return { defs, body: `<g aria-label="Archetype Totem">${halo.join('')}${glyph}</g>` };
}

/**
 * 严谨直觉尺度换算（零虚假排名、零高估代码行数）：
 * - 输出 Token → 公开可验算的技术专著 / 深度长文尺度（1 本技术专著 ≈ 150,000 Output Tokens；1 篇长文 ≈ 15,000 Output Tokens）
 * - 累计流式生成耗时 → 标准 2 小时电影放映部数（7,200 秒/部）
 */
function formatIntuitiveOutputScale(outputTokens: number, isEn: boolean): string {
  if (!Number.isFinite(outputTokens) || outputTokens < 30_000) return '';
  if (outputTokens >= 300_000) {
    const books = Math.max(2, Math.round(outputTokens / 150_000));
    return isEn
      ? `≈ ${books.toLocaleString('en-US')} technical books`
      : `约等于 ${books.toLocaleString('en-US')} 本技术专著`;
  }
  const essays = Math.max(2, Math.round(outputTokens / 15_000));
  return isEn
    ? `≈ ${essays.toLocaleString('en-US')} deep-dive essays`
    : `约等于 ${essays.toLocaleString('en-US')} 篇深度技术长文`;
}

function formatIntuitiveDurationScale(seconds: number, isEn: boolean): string {
  if (!Number.isFinite(seconds) || seconds < 7_200) return '';
  const films = Math.max(1, Math.round(seconds / 7_200));
  return isEn
    ? `≈ ${films.toLocaleString('en-US')} feature films`
    : `约 ${films.toLocaleString('en-US')} 部电影时长`;
}

function resolveAnnualFilenameSlug(annual: AnnualReport): string {
  if (annual.is_all_time) return 'all-time';
  if (annual.is_rolling_365) return '365d';
  if (annual.year !== null) return String(annual.year);
  return 'report';
}

function resolveReplayMastheadLabel(annual: AnnualReport): string {
  const base = pt(annual.locale, 'insights.poster.replay_masthead', 'ANTIGRAVITY REPLAY');
  if (annual.is_all_time) return `${base} · ALL-TIME`;
  if (annual.is_rolling_365) return `${base} · 365D`;
  if (annual.year !== null) return `${base} ’${String(annual.year).slice(-2)}`;
  return base;
}

function renderAtmosphereShell(
  width: number,
  height: number,
  atm: SlideAtmosphere,
  uid: string,
  body: string,
  extraDefs = '',
  withGravityTexture = false,
): string {
  const texture = withGravityTexture
    ? renderGravityFieldTexture(
        width,
        height,
        Math.round(width * 0.78),
        Math.round(height * 0.36),
        atm.isDarkSurface ? '#FFFFFF' : '#0F172A',
        atm.isDarkSurface ? 0.05 : 0.045,
      )
    : '';

  return normalizeSvgRgbaAttributes([
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<defs>`,
    buildGravityArchDefs(uid),
    `<linearGradient id="bg-${uid}" x1="0.08" y1="0" x2="0.88" y2="1">`,
    `<stop offset="0%" stop-color="${atm.bgTop}" />`,
    `<stop offset="52%" stop-color="${atm.bgMid}" />`,
    `<stop offset="100%" stop-color="${atm.bgBottom}" />`,
    `</linearGradient>`,
    `<radialGradient id="glow1-${uid}" cx="${atm.glow1Cx}" cy="${atm.glow1Cy}" r="58%">`,
    `<stop offset="0%" stop-color="${atm.glow1Color}" stop-opacity="${atm.glow1Opacity}" />`,
    `<stop offset="100%" stop-color="${atm.glow1Color}" stop-opacity="0" />`,
    `</radialGradient>`,
    `<radialGradient id="glow2-${uid}" cx="${atm.glow2Cx}" cy="${atm.glow2Cy}" r="54%">`,
    `<stop offset="0%" stop-color="${atm.glow2Color}" stop-opacity="${atm.glow2Opacity}" />`,
    `<stop offset="100%" stop-color="${atm.glow2Color}" stop-opacity="0" />`,
    `</radialGradient>`,
    `<linearGradient id="rim-glass-${uid}" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0%" stop-color="${atm.rimStart}" />`,
    `<stop offset="48%" stop-color="${atm.border}" />`,
    `<stop offset="100%" stop-color="${atm.rimEnd}" />`,
    `</linearGradient>`,
    `<filter id="card-shadow-${uid}" x="-8%" y="-8%" width="116%" height="120%">`,
    `<feDropShadow dx="0" dy="8" stdDeviation="16" flood-color="#0F172A" flood-opacity="${atm.isDarkSurface ? '0.26' : '0.055'}" />`,
    `</filter>`,
    extraDefs,
    `</defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="url(#bg-${uid})" />`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="url(#glow1-${uid})" />`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="url(#glow2-${uid})" />`,
    texture,
    body,
    `</svg>`,
  ].join(''));
}

/**
 * 顶底分工页眉：左侧 ANTIGRAVITY REPLAY '26 + 8 点连载进度微珠；
 * 右侧匿名态仅放 22px 单色双拱门微标（不写文字），署名态放独立磨砂胶囊 @handle（严格防撞）。
 */
function renderEditorialMasthead(options: {
  width: number;
  padX: number;
  y: number;
  tag: string;
  slideIndex: number;
  totalSlides: number;
  nickname: string;
  atm: SlideAtmosphere;
  uid: string;
}): string {
  const { width, padX, y, tag, slideIndex, totalSlides, nickname, atm, uid } = options;
  const tagWidth = estimateTextWidthPx(tag, 20, 700, true) + tag.length * 1.5;
  const dotsStartX = padX + Math.round(tagWidth) + 24;
  const dotY = y - 6;

  // 8-bead serialized story progress dots (omitted when totalSlides <= 1, e.g. standalone share card)
  let dx = dotsStartX;
  const beads: string[] = [];
  if (totalSlides > 1) {
    for (let i = 0; i < totalSlides; i++) {
      const active = i === slideIndex;
      const bw = active ? 24 : 7;
      beads.push(
        `<rect x="${dx}" y="${dotY - 3.5}" width="${bw}" height="7" rx="3.5" fill="${active ? atm.accent : atm.textPrimary}" opacity="${active ? '0.96' : '0.24'}" />`,
      );
      dx += bw + 7;
    }
  }
  const leftEnd = dx;

  // Place @Nickname beside the left masthead (safe from Xiaohongshu top-right 1/8 badge occlusion)
  // while keeping the compact brand arch mark anchored cleanly at the top-right corner.
  let nickPillEl = '';
  if (nickname) {
    const nickLabel = `@${nickname}`;
    const pillX = leftEnd + 16;
    const maxPillW = Math.max(120, width - padX - 44 - pillX);
    if (maxPillW >= 110) {
      const pillW = Math.min(maxPillW, Math.ceil(estimateTextWidthPx(nickLabel, 17.5, 600, true) + 30));
      const pillY = y - 22;
      nickPillEl = [
        `<rect x="${pillX.toFixed(1)}" y="${pillY}" width="${pillW.toFixed(1)}" height="34" rx="17" fill="${atm.accentSoft}" stroke="${atm.borderStrong}" stroke-width="1.1" />`,
        `<text x="${(pillX + pillW / 2).toFixed(1)}" y="${pillY + 17}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="17.5" font-weight="700" fill="${atm.accent}">${escapeXml(truncateVisual(nickLabel, Math.max(10, Math.floor((pillW - 24) / 10.5))))}</text>`,
      ].join('');
    }
  }
  const rightEl = renderGravityArchMark({
    x: width - padX - 28,
    y: y - 20,
    size: 28,
    variant: 'mono',
    uid,
    monoColor: atm.textPrimary,
    monoOpacity: atm.isDarkSurface ? 0.62 : 0.50,
  });

  return [
    `<g aria-label="Replay Header">`,
    `<text x="${padX}" y="${y}" font-family="${MONO_FONT}" font-size="20" font-weight="700" letter-spacing="1.6" fill="${atm.textPrimary}" opacity="0.92">${escapeXml(tag)}</text>`,
    ...beads,
    nickPillEl,
    rightEl,
    `</g>`,
  ].join('');
}

/**
 * 极简印刷级品牌页脚（与海报四周安全边距和水平中轴严格对齐）。
 * 左：双拱门彩标 + GravityBox · 开源 Antigravity 伴侣 + 纯净仓库短链（无冗余本地账本行与歧义日期）；
 * 右：页码角标 + 强制常驻的纯方无字「精致圆点卡片风」高可扫二维码徽章。
 */
function renderColophonFooter(options: {
  width: number;
  y: number;
  padX: number;
  atm: SlideAtmosphere;
  locale: string;
  showQrCode?: boolean;
  dateCaption?: string;
  yearLabel?: string;
  uid: string;
  pageBadge?: string;
  qrSize?: number;
}): string {
  const { width, y, padX, atm, locale, uid, pageBadge } = options;
  const showQr = options.showQrCode !== false;
  const isEn = locale === 'en';
  const qrSize = options.qrSize ?? 66;
  const qrX = width - padX - qrSize;
  const qrY = y + 16;
  const centerY = qrY + qrSize / 2;

  const tagline = pt(
    locale,
    'insights.poster.brand_subtitle',
    isEn ? 'Open-Source Antigravity Companion' : '开源 Antigravity 伴侣',
  );

  // Frosted-glass fused QR palette: eliminates harsh white sticker on dark cinema posters while keeping crisp scanner contrast
  const qrBg = atm.isDarkSurface ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.92)';
  const qrFg = atm.isDarkSurface ? '#EEF4FF' : '#0F172A';
  const qrEyeAccent = atm.accent;

  const leftBlock = [
    renderGravityArchMark({ x: padX, y: Math.round(centerY - 21), size: 42, variant: 'color', uid, isDarkSurface: atm.isDarkSurface }),
    `<text x="${padX + 56}" y="${Math.round(centerY - 6)}" font-family="${SANS_FONT}" font-size="22" font-weight="700" fill="${atm.textPrimary}">GravityBox<tspan font-weight="500" font-size="17" fill="${atm.textMuted}">  ·  </tspan><tspan font-weight="600" font-size="17" fill="${atm.textSecondary}">${escapeXml(tagline)}</tspan></text>`,
    `<text x="${padX + 56}" y="${Math.round(centerY + 21)}" font-family="${MONO_FONT}" font-size="17" font-weight="600" fill="${atm.textSecondary}">${escapeXml(GRAVITYBOX_REPO_SHORT)}</text>`,
  ].join('');

  const rightBlock = showQr
    ? [
        pageBadge
          ? `<text x="${qrX - 20}" y="${centerY}" text-anchor="end" dominant-baseline="central" font-family="${MONO_FONT}" font-size="17" font-weight="700" fill="${atm.textMuted}">${escapeXml(pageBadge)}</text>`
          : '',
        renderQrSvgGroup(GRAVITYBOX_REPO_URL, {
          x: qrX,
          y: qrY,
          boxSize: qrSize,
          bgColor: qrBg,
          fgColor: qrFg,
          accentColor: qrEyeAccent,
          radius: 13,
          quiet: 3,
          borderColor: atm.isDarkSurface ? 'rgba(255,255,255,0.20)' : 'rgba(15,23,42,0.12)',
          isDarkSurface: atm.isDarkSurface,
          uid,
        }),
      ].join('')
    : [
        pageBadge
          ? `<text x="${width - padX}" y="${centerY}" text-anchor="end" dominant-baseline="central" font-family="${MONO_FONT}" font-size="18" font-weight="700" fill="${atm.textMuted}">${escapeXml(pageBadge)}</text>`
          : `<text x="${width - padX}" y="${centerY}" text-anchor="end" dominant-baseline="central" font-family="${MONO_FONT}" font-size="16.5" font-weight="600" letter-spacing="1.2" fill="${atm.textMuted}" opacity="0.78">${escapeXml(isEn ? 'LOCAL REPLAY' : '本地真实足迹')}</text>`,
      ].join('');

  return [
    `<g aria-label="GravityBox Watermark">`,
    `<line x1="${padX}" y1="${y}" x2="${width - padX}" y2="${y}" stroke="${atm.borderStrong}" stroke-width="1.2" opacity="0.78" />`,
    leftBlock,
    rightBlock,
    `</g>`,
  ].join('');
}

// ============================================================================
// Reusable High-Craft Visual Sculptures (Odometer, Polar Clock, Optical Medals)
// ============================================================================

function renderMechanicalOdometer(options: {
  valStr: string;
  x: number;
  y: number;
  w: number;
  h: number;
  atm: SlideAtmosphere;
  uid: string;
}): { defs: string; body: string } {
  const { valStr, x, y, w, h, atm, uid } = options;
  const chars = [...truncateVisual(valStr || '0', 9)];
  const tileGap = 10;
  const dotW = 18;
  const nonDotCount = chars.filter(c => c !== '.').length;
  const dotCount = chars.length - nonDotCount;
  const maxTileW = Math.min(106, Math.floor((w - 52 - tileGap * Math.max(0, chars.length - 1) - dotCount * dotW) / Math.max(1, nonDotCount)));
  const tileH = Math.min(164, h - 32);
  const tileY = y + Math.round((h - tileH) / 2);
  const totalRowW = nonDotCount * maxTileW + dotCount * dotW + tileGap * Math.max(0, chars.length - 1);
  let curX = x + Math.round((w - totalRowW) / 2);

  // Braun / Teenage Engineering inspired hardware precision:
  // Porcelain Light uses a recessed cold-titanium tray holding crisp dark-graphite flip blades
  // so digits pop with unmistakable tactile depth instead of white-on-white flat inputs.
  const isDark = atm.isDarkSurface;
  const defs = [
    `<linearGradient id="odo-top-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${isDark ? '#243554' : '#263449'}" />`,
    `<stop offset="100%" stop-color="${isDark ? '#162238' : '#182436'}" />`,
    `</linearGradient>`,
    `<linearGradient id="odo-bot-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${isDark ? '#0D1627' : '#111A2B'}" />`,
    `<stop offset="100%" stop-color="${isDark ? '#182640' : '#1E2C42'}" />`,
    `</linearGradient>`,
    `<linearGradient id="odo-unit-top-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${atm.accent}" stop-opacity="${isDark ? '0.28' : '0.96'}" />`,
    `<stop offset="100%" stop-color="${atm.accent}" stop-opacity="${isDark ? '0.16' : '0.84'}" />`,
    `</linearGradient>`,
  ].join('');

  const trayFill = isDark ? atm.surfaceAlt : '#E6ECF4';
  const trayStroke = isDark ? atm.border : 'rgba(15,23,42,0.14)';
  const bladeStroke = isDark ? atm.borderStrong : 'rgba(15,23,42,0.45)';
  const digitFill = '#F8FAFC';
  const unitFill = isDark ? atm.accent : '#FFFFFF';

  const tiles = chars.map(ch => {
    const isDot = ch === '.';
    const cw = isDot ? dotW : maxTileW;
    const isUnit = /[A-Za-z]/.test(ch);
    const midY = tileY + Math.round(tileH / 2);
    const fontSize = cw >= 88 ? 78 : (cw >= 74 ? 66 : 56);
    const tile = isDot
      ? [
          // Compact precision decimal slot (tight rhythm, zero gap-tooth break)
          `<rect x="${curX + 2}" y="${tileY + tileH - 30}" width="${cw - 4}" height="26" rx="7" fill="${isDark ? 'rgba(255,255,255,0.08)' : '#CBD5E1'}" stroke="${isDark ? atm.border : 'rgba(15,23,42,0.16)'}" stroke-width="1" />`,
          `<circle cx="${curX + cw / 2}" cy="${tileY + tileH - 17}" r="5.5" fill="${atm.accent}" />`,
        ].join('')
      : [
          `<rect x="${curX}" y="${tileY}" width="${cw}" height="${tileH}" rx="18" fill="${isUnit ? `url(#odo-unit-top-${uid})` : `url(#odo-bot-${uid})`}" stroke="${isUnit ? atm.accent : bladeStroke}" stroke-width="${isUnit ? '1.6' : '1.4'}" />`,
          !isUnit
            ? `<path d="M${curX + 1} ${tileY + 18} Q${curX + 1} ${tileY + 1} ${curX + 18} ${tileY + 1} L${curX + cw - 18} ${tileY + 1} Q${curX + cw - 1} ${tileY + 1} ${curX + cw - 1} ${tileY + 18} L${curX + cw - 1} ${midY} L${curX + 1} ${midY} Z" fill="url(#odo-top-${uid})" />`
            : `<path d="M${curX + 1} ${tileY + 18} Q${curX + 1} ${tileY + 1} ${curX + 18} ${tileY + 1} L${curX + cw - 18} ${tileY + 1} Q${curX + cw - 1} ${tileY + 1} ${curX + cw - 1} ${tileY + 18} L${curX + cw - 1} ${midY} L${curX + 1} ${midY} Z" fill="#FFFFFF" fill-opacity="0.08" />`,
          `<line x1="${curX + 4}" y1="${midY}" x2="${curX + cw - 4}" y2="${midY}" stroke="rgba(0,0,0,0.58)" stroke-width="2" />`,
          `<line x1="${curX + 4}" y1="${midY + 1.5}" x2="${curX + cw - 4}" y2="${midY + 1.5}" stroke="rgba(255,255,255,0.14)" stroke-width="1" />`,
          `<circle cx="${curX + 8}" cy="${midY}" r="2.2" fill="#94A3B8" opacity="0.55" />`,
          `<circle cx="${curX + cw - 8}" cy="${midY}" r="2.2" fill="#94A3B8" opacity="0.55" />`,
          `<text x="${curX + cw / 2}" y="${midY + 2}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${fontSize}" font-weight="800" fill="${isUnit ? unitFill : digitFill}">${escapeXml(ch)}</text>`,
        ].join('');
    curX += cw + tileGap;
    return tile;
  }).join('');

  const body = [
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="24" fill="${trayFill}" stroke="${trayStroke}" stroke-width="1.3" />`,
    tiles,
  ].join('');
  return { defs, body };
}

function formatYoYDeltaBadge(yoy: AnnualYoYComparison, isEn: boolean): string {
  const pct = yoy.tokens_delta_pct ?? 0;
  if (pct >= 200) {
    const mult = (pct + 100) / 100;
    const multStr = mult >= 10 ? String(Math.round(mult)) : mult.toFixed(1);
    return isEn ? `${multStr}× vs ${yoy.prev_year}` : `较 ${yoy.prev_year} 达 ${multStr}×`;
  }
  const sign = pct > 0 ? '+' : '';
  return isEn ? `${sign}${pct}% vs ${yoy.prev_year}` : `较 ${yoy.prev_year} ${sign}${pct}%`;
}

function classifyRhythmPersona(peakHour: number | null, isEn: boolean, chronotypeId?: string | null): string {
  // E09/D16: Honor backend chronotype_id (including suppressed daylight_cadence on sparse late/early samples)
  if (chronotypeId === 'split_shift') return isEn ? 'Dual-Peak Flow' : '双峰节奏';
  if (chronotypeId === 'midnight_owl') return isEn ? 'Night Architect' : '深夜建筑师';
  if (chronotypeId === 'early_riser') return isEn ? 'Early Bird Builder' : '晨光早鸟流';
  if (chronotypeId === 'evening_flow') return isEn ? 'Evening Sprinter' : '晚间黄金冲刺';
  if (chronotypeId === 'daylight_cadence') {
    if (peakHour === null || peakHour < 9 || peakHour > 17) {
      return isEn ? 'Steady Flow' : '稳态编码流';
    }
  }
  if (peakHour === null) return isEn ? 'Steady Flow' : '稳态编码流';
  if (peakHour >= 23 || peakHour <= 4) return isEn ? 'Night Architect' : '深夜建筑师';
  if (peakHour >= 5 && peakHour <= 8) return isEn ? 'Early Bird Builder' : '晨光早鸟流';
  if (peakHour >= 9 && peakHour <= 11) return isEn ? 'Morning Focus' : '上午专注型';
  if (peakHour >= 12 && peakHour <= 13) return isEn ? 'Midday Driver' : '午间稳步流';
  if (peakHour >= 14 && peakHour <= 17) return isEn ? 'Afternoon Deep Dive' : '午后深潜工匠';
  return isEn ? 'Evening Sprinter' : '晚间黄金冲刺';
}

function localizedMedalSub(medal: AnnualMilestone, isEn: boolean): string {
  if (isEn) return medal.badge_sub;
  const zhMap: Record<AnnualMilestone['category'], string> = {
    tokens: '吞吐',
    streak: '连击',
    cache_saved: '省下',
    active_days: '活跃',
    session_depth: '深潜',
    ssh: '远端',
  };
  return zhMap[medal.category] ?? medal.badge_sub;
}

/**
 * 自适应真实编码热力图（V05 修复）：
 * - 当实际覆盖不足 9 个月（<270 天）时，自动从首次活跃所在月 1 日绘制至末次活跃/截止日，格子饱满居中，彻底消灭左侧大块死灰；
 * - 精准对齐各自然月起始周列输出月份刻度（6月 · 7月 … / Jun · Jul …），零日期错位。
 */
function renderActivityHeatmapSvg(options: {
  annual: AnnualReport;
  cells: AnnualDailyActivityCell[];
  x: number;
  y: number;
  w: number;
  h: number;
  atm: SlideAtmosphere;
  showMonthTicks?: boolean;
}): string {
  const { annual, cells, x, y, w, h, atm, showMonthTicks = true } = options;
  const isEn = annual.locale === 'en';
  const map = new Map<string, 0 | 1 | 2 | 3 | 4>();
  for (const c of cells) map.set(c.date, c.level);

  const parseIso = (iso: string | null | undefined): Date | null => {
    if (!iso) return null;
    const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  };

  const actualStart = parseIso(annual.coverage.start_date);
  const actualEnd = parseIso(annual.coverage.end_date);
  const coveredSpanDays = actualStart && actualEnd
    ? Math.max(1, Math.round((actualEnd.getTime() - actualStart.getTime()) / 86_400_000) + 1)
    : 365;

  const useAdaptiveSpan = Boolean(actualStart && actualEnd && coveredSpanDays < 270);
  const endDate = (() => {
    if (useAdaptiveSpan && actualEnd) {
      // Extend to end of active end month for tidy visual alignment (capped at Dec 31 if same year)
      return new Date(actualEnd.getFullYear(), actualEnd.getMonth() + 1, 0);
    }
    if (annual.year && !annual.is_all_time && !annual.is_rolling_365) {
      return new Date(annual.year, 11, 31);
    }
    return actualEnd ?? new Date();
  })();
  const startDate = (() => {
    if (useAdaptiveSpan && actualStart) {
      const firstOfMonth = new Date(actualStart.getFullYear(), actualStart.getMonth(), 1);
      // Guarantee at least ~16 weeks so very short windows still look composed and balanced
      const minStart = new Date(endDate.getTime());
      minStart.setDate(minStart.getDate() - 111);
      const minMonthStart = new Date(minStart.getFullYear(), minStart.getMonth(), 1);
      if (firstOfMonth > minMonthStart) {
        if (annual.year && !annual.is_all_time && !annual.is_rolling_365) {
          const jan1 = new Date(annual.year, 0, 1);
          return minMonthStart < jan1 ? jan1 : minMonthStart;
        }
        return minMonthStart;
      }
      return firstOfMonth;
    }
    if (annual.year && !annual.is_all_time && !annual.is_rolling_365) {
      return new Date(annual.year, 0, 1);
    }
    // D22: Rolling 365-day window spans endDate - 364 through endDate inclusive (365 calendar days, matching backend)
    const d = new Date(endDate.getTime());
    d.setDate(d.getDate() - 364);
    return d;
  })();

  // Align start to Monday (0 = Mon ... 6 = Sun)
  const startMon = new Date(startDate.getTime());
  const startDow = (startMon.getDay() + 6) % 7;
  startMon.setDate(startMon.getDate() - startDow);

  const totalDays = Math.max(7, Math.round((endDate.getTime() - startMon.getTime()) / 86_400_000) + 1);
  const cols = Math.min(54, Math.max(12, Math.ceil(totalDays / 7)));
  const rows = 7;
  const tickReserve = showMonthTicks ? 24 : 0;
  const gridAvailH = Math.max(70, h - tickReserve);
  const gap = cols <= 32 ? 5 : 4;
  const cellSize = Math.max(8, Math.min(22, Math.floor((w - gap * (cols - 1)) / cols), Math.floor((gridAvailH - gap * (rows - 1)) / rows)));
  const gridW = cols * cellSize + (cols - 1) * gap;
  const gridH = rows * cellSize + (rows - 1) * gap;
  const gx = x + Math.round((w - gridW) / 2);
  const gy = y + Math.round((gridAvailH - gridH) / 2);
  const rx = Math.max(2.5, Math.round(cellSize * 0.26));

  const levelFills = atm.isDarkSurface
    ? [atm.track, `${atm.accent}44`, `${atm.accent}80`, `${atm.accent}C2`, atm.accent]
    : [atm.track, `${atm.accent}2E`, `${atm.accent}66`, `${atm.accent}AD`, atm.accent];

  const monthNamesEn = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthCols: Array<{ col: number; label: string }> = [];
  let lastLabeledMonth = -1;

  const rects: string[] = [];
  const cur = new Date(startMon.getTime());
  for (let col = 0; col < cols; col++) {
    let firstInRangeDate: Date | null = null;
    for (let row = 0; row < rows; row++) {
      if (cur >= startDate && cur <= endDate) {
        if (!firstInRangeDate) firstInRangeDate = new Date(cur.getTime());
        const key = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(cur.getDate()).padStart(2, '0')}`;
        const lv = map.get(key) ?? 0;
        const cx = gx + col * (cellSize + gap);
        const cy = gy + row * (cellSize + gap);
        rects.push(`<rect x="${cx}" y="${cy}" width="${cellSize}" height="${cellSize}" rx="${rx}" fill="${levelFills[lv]}" />`);
      }
      cur.setDate(cur.getDate() + 1);
    }
    if (showMonthTicks && firstInRangeDate) {
      const mIdx = firstInRangeDate.getMonth();
      if (mIdx !== lastLabeledMonth && (firstInRangeDate.getDate() <= 7 || lastLabeledMonth === -1)) {
        const lastEntry = monthCols[monthCols.length - 1];
        if (!lastEntry || col - lastEntry.col >= (cols > 36 ? 3 : 2)) {
          monthCols.push({
            col,
            label: isEn ? monthNamesEn[mIdx]! : `${mIdx + 1}月`,
          });
          lastLabeledMonth = mIdx;
        }
      }
    }
  }

  const tickSvg = showMonthTicks
    ? monthCols.map(mc => {
        const tx = gx + mc.col * (cellSize + gap);
        return `<text x="${tx}" y="${gy + gridH + 20}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="14.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(mc.label)}</text>`;
      }).join('')
    : '';

  return `${rects.join('')}${tickSvg}`;
}

/**
 * GravityBox 标志性视觉图腾：24 小时圆形极坐标编码星盘（Polar Activity Dial）。
 */
function renderPolarClockSvg(options: {
  hourly: number[];
  peakHour: number | null;
  peakWindow: string;
  chronotypeId?: string | null;
  cx: number;
  cy: number;
  radius: number;
  atm: SlideAtmosphere;
  isEn: boolean;
  uid: string;
  compact?: boolean;
}): { defs: string; body: string } {
  const { hourly, peakHour, peakWindow, chronotypeId, cx, cy, radius, atm, isEn, uid, compact = false } = options;
  const hours = hourly.length === 24 ? hourly : new Array<number>(24).fill(0);
  const maxHr = Math.max(1, ...hours);
  const innerR = radius * 0.49;
  const outerMaxR = radius * 0.87;
  const ringR = radius * 0.93;
  // V08: Generous cardinal radial clearance so 06:00 / 18:00 never visually touch outer tick dots
  const labelR = radius * (compact ? 1.24 : 1.22);

  const defs = [
    `<radialGradient id="dial-core-${uid}" cx="50%" cy="45%" r="55%">`,
    `<stop offset="0%" stop-color="${atm.accent}" stop-opacity="${atm.isDarkSurface ? '0.16' : '0.11'}" />`,
    `<stop offset="100%" stop-color="${atm.accent}" stop-opacity="0" />`,
    `</radialGradient>`,
  ].join('');

  const parts: string[] = [];
  // Soft ambient halo inside dial
  parts.push(`<circle cx="${cx}" cy="${cy}" r="${(radius * 0.96).toFixed(1)}" fill="url(#dial-core-${uid})" />`);
  // Concentric calibration rings
  for (const frac of [0.49, 0.69, 0.89]) {
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${(radius * frac).toFixed(1)}" fill="none" stroke="${atm.border}" stroke-width="${frac === 0.89 ? 1.2 : 1}"${frac === 0.69 ? ' stroke-dasharray="4 6"' : ''} opacity="${frac === 0.89 ? 0.9 : 0.65}" />`);
  }

  // Golden peak arc highlight along outer ring
  if (peakHour !== null && hours[peakHour]! > 0) {
    const startAng = -Math.PI / 2 + ((peakHour - 1.3) / 24) * Math.PI * 2;
    const endAng = -Math.PI / 2 + ((peakHour + 1.3) / 24) * Math.PI * 2;
    const x1 = cx + Math.cos(startAng) * ringR;
    const y1 = cy + Math.sin(startAng) * ringR;
    const x2 = cx + Math.cos(endAng) * ringR;
    const y2 = cy + Math.sin(endAng) * ringR;
    parts.push(`<path d="M${x1.toFixed(1)} ${y1.toFixed(1)} A${ringR.toFixed(1)} ${ringR.toFixed(1)} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="${atm.accent}" stroke-width="${compact ? 4.5 : 6}" stroke-linecap="round" opacity="0.92" />`);
  }

  // 24 radial rays + subtle outer clock dots
  const rayStroke = compact ? Math.max(5.5, radius * 0.056) : Math.max(10, radius * 0.052);
  for (let hr = 0; hr < 24; hr++) {
    const val = hours[hr] ?? 0;
    const ang = -Math.PI / 2 + (hr / 24) * Math.PI * 2;
    const cos = Math.cos(ang);
    const sin = Math.sin(ang);
    const ratio = val > 0 ? val / maxHr : 0;
    const dist = peakHour !== null ? Math.min(Math.abs(hr - peakHour), 24 - Math.abs(hr - peakHour)) : 99;
    const isPeak = val > 0 && dist <= 1;

    // Outer calibration tick dot
    const tx = cx + cos * ringR;
    const ty = cy + sin * ringR;
    parts.push(`<circle cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="${hr % 6 === 0 ? (compact ? 2.5 : 3.4) : (compact ? 1.4 : 1.8)}" fill="${hr % 6 === 0 ? atm.textSecondary : atm.textMuted}" opacity="${hr % 6 === 0 ? 0.85 : 0.4}" />`);

    const rStart = innerR + (compact ? 6 : 9);
    const len = val > 0 ? Math.max(compact ? 8 : 14, ratio * (outerMaxR - rStart)) : (compact ? 4 : 6);
    const rEnd = rStart + len;
    const x1 = cx + cos * rStart;
    const y1 = cy + sin * rStart;
    const x2 = cx + cos * rEnd;
    const y2 = cy + sin * rEnd;

    const rayColor = isPeak
      ? atm.accent
      : (val > 0 ? (atm.isDarkSurface ? '#FDE68A' : '#F59E0B') : atm.textMuted);
    const rayOpacity = val > 0 ? (isPeak ? 1.0 : (0.28 + ratio * 0.56)) : 0.16;

    parts.push(
      `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${rayColor}" stroke-width="${rayStroke.toFixed(1)}" stroke-linecap="round" opacity="${rayOpacity.toFixed(2)}" />`,
    );
  }

  // Cardinal clock labels (00, 06, 12, 18)
  const cardinals: Array<[number, string]> = [
    [0, '00:00'],
    [6, '06:00'],
    [12, '12:00'],
    [18, '18:00'],
  ];
  const labelFontSize = compact ? 15 : 20;
  for (const [hr, text] of cardinals) {
    const ang = -Math.PI / 2 + (hr / 24) * Math.PI * 2;
    const lx = cx + Math.cos(ang) * labelR;
    const ly = cy + Math.sin(ang) * labelR;
    parts.push(`<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${labelFontSize}" font-weight="700" fill="${atm.textMuted}">${text}</text>`);
  }

  // Center core medallion displaying peak window & chronotype persona
  parts.push(`<circle cx="${cx}" cy="${cy}" r="${(innerR - 4).toFixed(1)}" fill="${atm.isDarkSurface ? '#120F0B' : '#FFFFFF'}" stroke="${atm.borderStrong}" stroke-width="1.5" />`);
  const persona = classifyRhythmPersona(peakHour, isEn, chronotypeId);
  const winSize = compact ? Math.round(radius * 0.118) : Math.round(radius * 0.114);
  const subSize = compact ? 15 : 20;
  parts.push(`<text x="${cx}" y="${(cy - (compact ? 11 : 15)).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${winSize}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(truncateVisual(peakWindow || '—', 13))}</text>`);
  parts.push(`<text x="${cx}" y="${(cy + (compact ? 15 : 22)).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${subSize}" font-weight="700" fill="${atm.accent}">${escapeXml(persona)}</text>`);

  return { defs, body: parts.join('') };
}

/**
 * 三材质独立光学勋章（钛蓝 dial / 熔金 rings / 祖母绿 star），
 * 保留 `rim-${uid}` 渐变 ID 命名约定并确保内字永不压线。
 */
function renderOpticalMedalSvg(
  medal: AnnualMilestone,
  cx: number,
  cy: number,
  radius: number,
  uid: string,
  isDarkSurface = true,
  isEn = true,
): { defs: string; body: string } {
  const style = medal.medal_style;

  // V04: Dual-theme porcelain metallic materials — brushed champagne gold / titanium silver-blue / jade crystal in light mode
  const mat = isDarkSurface
    ? (style === 'rings'
        ? {
            rim: ['#FEF3C7', '#FBBF24', '#D97706', '#FDE68A'],
            face: ['#3B280D', '#1C1308', '#0D0905'],
            engrave1: '#FBBF24',
            engrave2: '#F59E0B',
            valFill: '#FFFBEB',
            subFill: '#FCD34D',
          }
        : style === 'star'
          ? {
              rim: ['#D1FAE5', '#34D399', '#0D9488', '#6EE7B7'],
              face: ['#0B342E', '#071E1C', '#041010'],
              engrave1: '#34D399',
              engrave2: '#2DD4BF',
              valFill: '#ECFDF5',
              subFill: '#6EE7B7',
            }
          : {
              rim: ['#E0F2FE', '#60A5FA', '#2563EB', '#7DD3FC'],
              face: ['#1A355C', '#0B162C', '#060A15'],
              engrave1: '#60A5FA',
              engrave2: '#38BDF8',
              valFill: '#F0F9FF',
              subFill: '#7DD3FC',
            })
    : (style === 'rings'
        ? {
            rim: ['#FDE68A', '#D97706', '#B45309', '#F59E0B'],
            face: ['#FFFDF5', '#FEF3C7', '#FDE68A'],
            engrave1: '#B45309',
            engrave2: '#D97706',
            valFill: '#78350F',
            subFill: '#92400E',
          }
        : style === 'star'
          ? {
              rim: ['#A7F3D0', '#059669', '#047857', '#34D399'],
              face: ['#F5FDF9', '#D1FAE5', '#A7F3D0'],
              engrave1: '#047857',
              engrave2: '#0F766E',
              valFill: '#064E3B',
              subFill: '#047857',
            }
          : {
              rim: ['#BFDBFE', '#2563EB', '#1D4ED8', '#60A5FA'],
              face: ['#F7FAFF', '#DBEAFE', '#BFDBFE'],
              engrave1: '#1D4ED8',
              engrave2: '#0284C7',
              valFill: '#1E3A8A',
              subFill: '#1D4ED8',
            });

  let engraving = '';
  if (style === 'dial') {
    const ticks: string[] = [];
    for (let i = 0; i < 24; i++) {
      const ang = (i * 15 * Math.PI) / 180;
      const r1 = radius * 0.72;
      const r2 = radius * 0.84;
      ticks.push(
        `<line x1="${(cx + Math.cos(ang) * r1).toFixed(1)}" y1="${(cy + Math.sin(ang) * r1).toFixed(1)}" x2="${(cx + Math.cos(ang) * r2).toFixed(1)}" y2="${(cy + Math.sin(ang) * r2).toFixed(1)}" stroke="${mat.engrave1}" stroke-width="${i % 6 === 0 ? Math.max(2.4, radius * 0.032) : Math.max(1.4, radius * 0.018)}" stroke-linecap="round" opacity="${i % 6 === 0 ? 0.95 : 0.58}" />`,
      );
    }
    engraving = ticks.join('');
  } else if (style === 'rings') {
    engraving = [
      `<circle cx="${cx}" cy="${cy}" r="${(radius * 0.80).toFixed(1)}" fill="none" stroke="${mat.engrave1}" stroke-width="${Math.max(2, radius * 0.025).toFixed(1)}" opacity="0.78" />`,
      `<circle cx="${cx}" cy="${cy}" r="${(radius * 0.68).toFixed(1)}" fill="none" stroke="${mat.engrave2}" stroke-width="${Math.max(1.4, radius * 0.018).toFixed(1)}" stroke-dasharray="6 5" opacity="0.74" />`,
    ].join('');
  } else {
    const pts: string[] = [];
    for (let i = 0; i < 16; i++) {
      const ang = ((i * 22.5 - 90) * Math.PI) / 180;
      const rad = i % 2 === 0 ? radius * 0.82 : radius * 0.69;
      pts.push(`${(cx + Math.cos(ang) * rad).toFixed(1)},${(cy + Math.sin(ang) * rad).toFixed(1)}`);
    }
    engraving = `<polygon points="${pts.join(' ')}" fill="none" stroke="${mat.engrave1}" stroke-width="${Math.max(1.8, radius * 0.024).toFixed(1)}" stroke-linejoin="round" opacity="0.82" />`;
  }

  const defs = [
    `<linearGradient id="rim-${uid}" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0%" stop-color="${mat.rim[0]}" />`,
    `<stop offset="35%" stop-color="${mat.rim[1]}" />`,
    `<stop offset="72%" stop-color="${mat.rim[2]}" />`,
    `<stop offset="100%" stop-color="${mat.rim[3]}" />`,
    `</linearGradient>`,
    `<radialGradient id="face-${uid}" cx="34%" cy="26%" r="74%">`,
    `<stop offset="0%" stop-color="${mat.face[0]}" />`,
    `<stop offset="56%" stop-color="${mat.face[1]}" />`,
    `<stop offset="100%" stop-color="${mat.face[2]}" />`,
    `</radialGradient>`,
    `<linearGradient id="sheen-${uid}" x1="0" y1="0" x2="0.8" y2="0.9">`,
    `<stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.34" />`,
    `<stop offset="44%" stop-color="#FFFFFF" stop-opacity="0.04" />`,
    `<stop offset="100%" stop-color="#FFFFFF" stop-opacity="0" />`,
    `</linearGradient>`,
  ].join('');

  const rimThickness = Math.max(5, Math.round(radius * 0.075));
  const rawBadgeVal = !isEn && /^\d+d$/i.test(medal.badge_value)
    ? `${medal.badge_value.slice(0, -1)}天`
    : medal.badge_value;
  const valStr = truncateVisual(rawBadgeVal, 7);
  const valFontSize = Math.round(radius * (valStr.length > 5 ? 0.28 : 0.35));
  const subFontSize = Math.max(10, Math.round(radius * 0.135));
  const shadowOpacity = isDarkSurface ? '0.42' : '0.12';

  const body = [
    `<g>`,
    `<circle cx="${cx}" cy="${(cy + radius * 0.12).toFixed(1)}" r="${(radius * 0.96).toFixed(1)}" fill="#020817" opacity="${shadowOpacity}" />`,
    `<circle cx="${cx}" cy="${cy}" r="${radius.toFixed(1)}" fill="url(#rim-${uid})" />`,
    `<circle cx="${cx}" cy="${cy}" r="${(radius - rimThickness).toFixed(1)}" fill="url(#face-${uid})" />`,
    engraving,
    `<circle cx="${cx}" cy="${cy}" r="${(radius - rimThickness).toFixed(1)}" fill="url(#sheen-${uid})" />`,
    `<text x="${cx}" y="${(cy - radius * 0.06).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${valFontSize}" font-weight="800" fill="${mat.valFill}">${escapeXml(valStr)}</text>`,
    `<text x="${cx}" y="${(cy + radius * 0.30).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${subFontSize}" font-weight="700" letter-spacing="${isEn ? '1.6' : '1.0'}" fill="${mat.subFill}">${escapeXml(truncateVisual(localizedMedalSub(medal, isEn), 10))}</text>`,
    `</g>`,
  ].join('');
  return { defs, body };
}

function renderGlassCardRect(
  x: number,
  y: number,
  w: number,
  h: number,
  rx: number,
  atm: SlideAtmosphere,
  uid: string,
  options: { alt?: boolean; strong?: boolean; shadow?: boolean } = {},
): string {
  const fill = options.alt ? atm.surfaceAlt : atm.surface;
  const stroke = options.strong ? `url(#rim-glass-${uid})` : atm.border;
  const sw = options.strong ? 1.5 : 1.1;
  const filterAttr = options.shadow && !atm.isDarkSurface ? ` filter="url(#card-shadow-${uid})"` : '';
  return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${filterAttr} />`;
}

// ============================================================================
// Dual-Composition Visual Engine (3:4 Card & 9:16 Story — Zero Black Holes)
// ============================================================================

function renderAnnualSlideVisual(
  annual: AnnualReport,
  slide: AnnualReportSlide,
  atm: SlideAtmosphere,
  box: { x: number; y: number; w: number; h: number },
  uid: string,
  _aspect: PosterAspect,
): { defs: string; body: string } {
  const { x, y, w, h } = box;
  const isEn = annual.locale === 'en';
  const data = (slide.data ?? {}) as Record<string, unknown>;
  const extraDefs: string[] = [];

  // Graceful empty-data state across all slides (wired to insights.poster.empty_state_*)
  if (!annual.has_data) {
    const cardH = Math.min(420, h - 40);
    const cy = y + Math.round((h - cardH) / 2);
    const emptyTitle = pt(
      annual.locale,
      'insights.poster.empty_state_title',
      isEn ? 'Waiting for Local Records' : '等待你的第一笔本地记录',
    );
    const emptyHintLines = wrapVisualLines(
      pt(
        annual.locale,
        'insights.poster.empty_state_hint',
        isEn
          ? 'Start coding in Antigravity and GravityBox will automatically build your local replay.'
          : '打开 Antigravity 开始编码后，GravityBox 将自动在本地记录你的年度足迹。',
      ),
      isEn ? 56 : 42,
      2,
    );
    const body = [
      renderGlassCardRect(x, cy, w, cardH, 32, atm, uid, { strong: true, shadow: true }),
      renderGravityArchMark({
        x: x + w / 2 - 36,
        y: cy + 84,
        size: 72,
        variant: 'mono',
        uid,
        monoColor: atm.accent,
        monoOpacity: 0.42,
      }),
      `<text x="${x + w / 2}" y="${cy + 210}" text-anchor="middle" font-family="${SANS_FONT}" font-size="28" font-weight="700" fill="${atm.textPrimary}">${escapeXml(emptyTitle)}</text>`,
      ...emptyHintLines.map((ln, idx) =>
        `<text x="${x + w / 2}" y="${cy + 256 + idx * 30}" text-anchor="middle" font-family="${SANS_FONT}" font-size="18" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
      ),
    ].join('');
    return { defs: '', body };
  }

  // --------------------------------------------------------------------------
  // Chapter 01: Opening Cover (Editorial Odometer + Frameless 3-Col KPI + Large Active Span)
  // --------------------------------------------------------------------------
  if (slide.id === 'cover') {
    const gap = 24;
    const orbitH = 312;
    const odoCardH = Math.max(500, h - orbitH - gap);
    const topY = y;
    const odoH = Math.min(256, Math.max(204, Math.round(odoCardH * 0.45)));
    const odo = renderMechanicalOdometer({
      valStr: slide.headline_value || '0',
      x: x + 36,
      y: topY + 94,
      w: w - 72,
      h: odoH,
      atm,
      uid: `${uid}-odo`,
    });
    extraDefs.push(odo.defs);

    // Frameless 3-column big metrics strip (eliminates cramped nested white boxes)
    const statsDivY = topY + 94 + odoH + 36;
    const statsAvailH = Math.max(132, topY + odoCardH - statsDivY - 24);
    const colW = Math.floor((w - 72) / 3);
    const stats: Array<[string, string, string?]> = [
      [String(annual.coverage.active_days), isEn ? 'Active Days' : '活跃开发日'],
      [annual.totals.total_requests.toLocaleString('en-US'), isEn ? 'Total Calls' : '累计调用次数'],
      [
        formatCompactTokens(annual.totals.total_output_tokens),
        isEn ? 'Output Tokens' : '输出生成量',
        formatIntuitiveOutputScale(annual.totals.total_output_tokens, isEn),
      ],
    ];
    const statItems = [
      `<line x1="${x + 36}" y1="${statsDivY}" x2="${x + w - 36}" y2="${statsDivY}" stroke="${atm.border}" stroke-width="1.2" />`,
      ...stats.map(([val, lbl, subScale], i) => {
        const sx = x + 36 + i * colW;
        const cx = sx + colW / 2;
        const sep = i > 0
          ? `<line x1="${sx}" y1="${statsDivY + 24}" x2="${sx}" y2="${statsDivY + statsAvailH - 12}" stroke="${atm.border}" stroke-width="1.2" />`
          : '';
        return [
          sep,
          `<text x="${cx}" y="${statsDivY + Math.round(statsAvailH * 0.36)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${val.length > 7 ? 42 : 52}" font-weight="800" fill="${i === 2 ? atm.accent : atm.textPrimary}">${escapeXml(val)}</text>`,
          `<text x="${cx}" y="${statsDivY + Math.round(statsAvailH * 0.68)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="21" font-weight="600" fill="${atm.textSecondary}">${escapeXml(lbl)}</text>`,
          subScale
            ? `<text x="${cx}" y="${statsDivY + Math.round(statsAvailH * 0.90)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="15.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(subScale)}</text>`
            : '',
        ].join('');
      }),
    ].join('');

    const isInProgress = Boolean(data.is_year_in_progress ?? (annual.coverage as Record<string, unknown>).is_year_in_progress);
    const yoy = (data.yoy_comparison ?? annual.yoy_comparison) as AnnualYoYComparison | null | undefined;
    const odometerHeading = isEn ? 'TOTAL COMPUTE ODOMETER' : '年度总算力里程表';
    let topRightBadge = `<circle cx="${x + w - 42}" cy="${topY + 47}" r="7" fill="#34D399" />`;
    if (yoy && typeof yoy.tokens_delta_pct === 'number') {
      const yoyTxt = formatYoYDeltaBadge(yoy, isEn);
      const pillW = Math.max(150, Math.ceil(estimateTextWidthPx(yoyTxt, 18.5, 700, isEn) + 34));
      const isUp = yoy.tokens_delta_pct >= 0;
      const pillFill = isUp
        ? (atm.isDarkSurface ? 'rgba(52,211,153,0.18)' : 'rgba(5,150,105,0.12)')
        : atm.accentSoft;
      const pillText = isUp ? (atm.isDarkSurface ? '#34D399' : '#047857') : atm.accent;
      topRightBadge = [
        `<rect x="${x + w - 40 - pillW}" y="${topY + 26}" width="${pillW}" height="38" rx="19" fill="${pillFill}" />`,
        `<text x="${x + w - 40 - pillW / 2}" y="${topY + 45}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18.5" font-weight="700" fill="${pillText}">${escapeXml(yoyTxt)}</text>`,
      ].join('');
    } else if (isInProgress) {
      const statusLabel = isEn ? 'LIVE · IN PROGRESS' : '进行中 · 实时累计';
      topRightBadge = [
        `<text x="${x + w - 66}" y="${topY + 54}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18.5" font-weight="700" fill="${atm.accent}">${escapeXml(statusLabel)}</text>`,
        `<circle cx="${x + w - 42}" cy="${topY + 47}" r="7" fill="#34D399" />`,
      ].join('');
    }

    const mainSlab = [
      renderGlassCardRect(x, topY, w, odoCardH, 32, atm, uid, { strong: true, shadow: true }),
      `<text x="${x + 40}" y="${topY + 54}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2' : '0.8'}" fill="${atm.textMuted}">${escapeXml(odometerHeading)}</text>`,
      topRightBadge,
      odo.body,
      statItems,
    ].join('');

    // Annual Activity Heatmap Card (replaces misleading 68% dot on a 01..12 timeline!)
    const railY = topY + odoCardH + gap;
    const dailyCells = (Array.isArray(data.daily_activity)
      ? data.daily_activity
      : annual.daily_activity ?? []) as AnnualDailyActivityCell[];
    const covRatio = annual.coverage.covered_days > 0
      ? Math.min(100, Math.round((annual.coverage.active_days / Math.max(1, annual.coverage.covered_days)) * 100))
      : 100;
    const dailyAvg = annual.totals.daily_avg_tokens;
    const startHuman = formatHumanDate(annual.coverage.start_date, annual.locale, annual.is_all_time);
    const endHuman = formatHumanDate(annual.coverage.end_date, annual.locale, annual.is_all_time);

    const heatmapTitle = pt(annual.locale, 'insights.poster.annual_heatmap', isEn ? 'ANNUAL ACTIVITY HEATMAP' : '年度编码热力图');
    const heatmapStat = isEn
      ? `${annual.coverage.active_days} / ${Math.max(annual.coverage.active_days, annual.coverage.covered_days)} DAYS · ${covRatio}% ACTIVE`
      : `${annual.coverage.active_days} / ${Math.max(annual.coverage.active_days, annual.coverage.covered_days)} 天 · 出勤 ${covRatio}%`;
    const heatmapGridSvg = renderActivityHeatmapSvg({
      annual,
      cells: dailyCells,
      x: x + 38,
      y: railY + 68,
      w: w - 76,
      h: orbitH - 128,
      atm,
      showMonthTicks: true,
    });
    const spanFootnote = startHuman && endHuman
      ? (isEn
          ? `${startHuman} – ${endHuman}  ·  AVG ${formatCompactTokens(dailyAvg)} / ACTIVE DAY`
          : `${startHuman} – ${endHuman}  ·  活跃日均 ${formatCompactTokens(dailyAvg)} Tokens`)
      : (isEn ? `AVG ${formatCompactTokens(dailyAvg)} / ACTIVE DAY` : `活跃日均 ${formatCompactTokens(dailyAvg)} Tokens`);
    const orbitCard = [
      renderGlassCardRect(x, railY, w, orbitH, 30, atm, uid, { strong: true, shadow: true }),
      `<text x="${x + 40}" y="${railY + 46}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '1.8' : '0.6'}" fill="${atm.textMuted}">${escapeXml(isEn ? heatmapTitle.toUpperCase() : heatmapTitle)}</text>`,
      `<text x="${x + w - 40}" y="${railY + 46}" text-anchor="end" font-family="${MONO_FONT}" font-size="20" font-weight="800" fill="${atm.accent}">${escapeXml(heatmapStat)}</text>`,
      heatmapGridSvg,
      `<line x1="${x + 40}" y1="${railY + orbitH - 48}" x2="${x + w - 40}" y2="${railY + orbitH - 48}" stroke="${atm.border}" stroke-width="1" />`,
      `<text x="${x + w / 2}" y="${railY + orbitH - 20}" text-anchor="middle" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="600" fill="${atm.textSecondary}">${escapeXml(spanFootnote)}</text>`,
    ].join('');

    return { defs: extraDefs.join(''), body: `${mainSlab}${orbitCard}` };
  }

  // --------------------------------------------------------------------------
  // Chapter 02: Model Mix (Bold Top 1 Card + 2x2 Runner-Up Grid + Clean Deep/Standard Dual Rail)
  // --------------------------------------------------------------------------
  if (slide.id === 'model_mix') {
    const topModels = Array.isArray(data.top_models)
      ? (data.top_models as Array<{ model?: string; display_name: string; share_pct: number; tokens: number; requests: number }>)
      : [];
    const rawEfforts = Array.isArray(data.effort_breakdown)
      ? (data.effort_breakdown as Array<{ effort: string; share_pct: number }>)
      : [];
    const efforts = rawEfforts.filter(e => e.effort && e.effort.toLowerCase() !== 'none' && e.effort.toLowerCase() !== 'unknown' && e.share_pct > 0);
    const modelBond = (data.model_bond ?? (annual as unknown as Record<string, unknown>).model_bond) as
      | { era_archetype?: string; transition_moment?: { month: string; from_model: string; to_model: string } }
      | undefined;

    const top1 = topModels[0];
    if (!top1) {
      return {
        defs: '',
        body: `<text x="${x + w / 2}" y="${y + h / 2}" text-anchor="middle" font-family="${SANS_FONT}" font-size="28" fill="${atm.textMuted}">${escapeXml(isEn ? 'No model data yet' : '暂无模型记录')}</text>`,
      };
    }

    const top1Color = resolveModelFamilyColor(top1.display_name, 0, atm.isDarkSurface);
    const rest = topModels.slice(1, 5);
    const isSolo = rest.length === 0;

    // Bottom Thinking Depth Dual-Segment Card (replaces cluttered 5-tag 1% micro-legend)
    const spectrumH = 166;
    const spectrumY = y + h - spectrumH;
    const deepShare = Math.round(
      efforts
        .filter(e => DEEP_THINKING_EFFORTS.has(e.effort.toLowerCase()))
        .reduce((acc, e) => acc + e.share_pct, 0),
    );
    const stdShare = Math.max(0, 100 - deepShare);

    let spectrumSvg = '';
    if (efforts.length > 0) {
      const barX = x + 38;
      const barW = w - 76;
      const barY = spectrumY + 76;
      const barH = 20;
      const deepW = deepShare > 0 ? Math.max(24, Math.round((barW * Math.min(100, deepShare)) / 100)) : 0;
      const stdX = barX + (deepW > 0 ? deepW + 6 : 0);
      const stdW = Math.max(0, barX + barW - stdX);
      const deepColor = atm.accent;
      const stdColor = atm.isDarkSurface ? 'rgba(148,163,184,0.38)' : 'rgba(100,116,139,0.28)';
      const spectrumHeading = pt(
        annual.locale,
        'insights.poster.thinking_spectrum',
        isEn ? 'Thinking Depth' : '深度思考占比',
      );
      spectrumSvg = [
        renderGlassCardRect(x, spectrumY, w, spectrumH, 28, atm, uid, { strong: true, shadow: true }),
        `<text x="${barX}" y="${spectrumY + 48}" font-family="${SANS_FONT}" font-size="22" font-weight="700" fill="${atm.textPrimary}">${escapeXml(spectrumHeading)}</text>`,
        `<text x="${x + w - 38}" y="${spectrumY + 50}" text-anchor="end" font-family="${MONO_FONT}" font-size="34" font-weight="800" fill="${deepColor}">${deepShare}%</text>`,
        `<rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="10" fill="${atm.track}" />`,
        deepW > 0 ? `<rect x="${barX}" y="${barY}" width="${deepW}" height="${barH}" rx="10" fill="${deepColor}" />` : '',
        stdW > 10 ? `<rect x="${stdX}" y="${barY}" width="${stdW}" height="${barH}" rx="10" fill="${stdColor}" />` : '',
        `<circle cx="${barX + 7}" cy="${barY + barH + 34}" r="6" fill="${deepColor}" />`,
        `<text x="${barX + 22}" y="${barY + barH + 41}" font-family="${SANS_FONT}" font-size="21" font-weight="600" fill="${atm.textSecondary}">${escapeXml(isEn ? `Deep Thinking (HIGH+) ${deepShare}%` : `深度思考 (HIGH+) ${deepShare}%`)}</text>`,
        `<text x="${x + w - 38}" y="${barY + barH + 41}" text-anchor="end" font-family="${SANS_FONT}" font-size="21" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? `Standard ${stdShare}%` : `常规思考 ${stdShare}%`)}</text>`,
      ].join('');
    } else {
      const modelCount = typeof data.model_count === 'number' ? data.model_count : topModels.length;
      const bondText = modelBond?.transition_moment
        ? (isEn
            ? `Pivot in ${modelBond.transition_moment.month}: ${modelBond.transition_moment.from_model} → ${modelBond.transition_moment.to_model}`
            : `${modelBond.transition_moment.month} 主力换挡：${modelBond.transition_moment.from_model} → ${modelBond.transition_moment.to_model}`)
        : (isEn
            ? `Explored ${modelCount} distinct models across your local ledger`
            : `本地账本共记录 ${modelCount} 款主力与协作模型`);
      spectrumSvg = [
        renderGlassCardRect(x, spectrumY, w, spectrumH, 28, atm, uid, { shadow: true }),
        `<text x="${x + 38}" y="${spectrumY + 52}" font-family="${MONO_FONT}" font-size="19" font-weight="700" letter-spacing="1.6" fill="${atm.textMuted}">${isEn ? 'MODEL COLLABORATION FOOTPRINT' : '模型协作足迹'}</text>`,
        `<text x="${x + 38}" y="${spectrumY + 114}" font-family="${SANS_FONT}" font-size="26" font-weight="700" fill="${atm.textPrimary}">${escapeXml(truncateVisual(bondText, 40))}</text>`,
      ].join('');
    }

    if (isSolo) {
      const soloH = Math.min(580, spectrumY - y - 24);
      const soloY = y + Math.round((spectrumY - y - 24 - soloH) / 2);
      const soloCard = [
        renderGlassCardRect(x, soloY, w, soloH, 34, atm, uid, { alt: atm.isDarkSurface, strong: true, shadow: true }),
        renderModelFamilyGlyph(top1.display_name, x + w / 2, soloY + 122, 54, top1Color, atm.isDarkSurface),
        `<text x="${x + w / 2}" y="${soloY + 234}" text-anchor="middle" font-family="${SANS_FONT}" font-size="54" font-weight="800" fill="${atm.textPrimary}">${escapeXml(truncateVisual(top1.display_name, 22))}</text>`,
        `<text x="${x + w / 2}" y="${soloY + 330}" text-anchor="middle" font-family="${MONO_FONT}" font-size="88" font-weight="800" fill="${atm.accent}">${top1.share_pct}%</text>`,
        `<text x="${x + w / 2}" y="${soloY + 412}" text-anchor="middle" font-family="${MONO_FONT}" font-size="26" font-weight="600" fill="${atm.textSecondary}">${escapeXml(`${formatCompactTokens(top1.tokens)} Tokens  ·  ${top1.requests.toLocaleString('en-US')} ${isEn ? 'calls' : '次调用'}`)}</text>`,
        `<text x="${x + w / 2}" y="${soloY + 468}" text-anchor="middle" font-family="${SANS_FONT}" font-size="22" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? 'Exclusive Primary Engine' : '年度唯一绝对主力引擎')}</text>`,
      ].join('');
      return { defs: '', body: `${soloCard}${spectrumSvg}` };
    }

    // Clean Editorial Top 1 Focal Card (zero fake back ledge, frameless 3-col big metrics)
    const heroH = 344;
    const heroY = y;
    const metricsDivY = heroY + 232;
    const colW = Math.floor((w - 80) / 3);
    // 第三格只展示 Top1 模型自身的速率；无可靠速率样本时改为调用占比，绝不借用全局速率。
    const top1Tps = typeof data.top_model_avg_tps === 'number' && data.top_model_avg_tps > 0 ? data.top_model_avg_tps : null;
    const top1ReqShare = typeof data.top_model_request_share_pct === 'number' ? data.top_model_request_share_pct : null;
    const heroMetrics: Array<[string, string]> = [
      [formatCompactTokens(top1.tokens), isEn ? 'TOKENS' : '吞吐总量'],
      [top1.requests.toLocaleString('en-US'), isEn ? 'CALLS' : '调用次数'],
      top1Tps !== null
        ? [`${top1Tps} tok/s`, isEn ? 'AVG SPEED' : '平均速率']
        : [top1ReqShare !== null ? `${top1ReqShare}%` : '—', isEn ? 'CALL SHARE' : '调用占比'],
    ];
    const heroSubStrip = [
      `<line x1="${x + 40}" y1="${metricsDivY}" x2="${x + w - 40}" y2="${metricsDivY}" stroke="${atm.border}" stroke-width="1.2" />`,
      ...heroMetrics.map(([v, l], i) => {
        const cx = x + 40 + i * colW;
        const tx = i === 0 ? cx : cx + 22;
        const sep = i > 0
          ? `<line x1="${cx}" y1="${metricsDivY + 20}" x2="${cx}" y2="${heroY + heroH - 22}" stroke="${atm.border}" stroke-width="1.2" />`
          : '';
        return [
          sep,
          `<text x="${tx}" y="${metricsDivY + 38}" font-family="${SANS_FONT}" font-size="19" font-weight="600" fill="${atm.textMuted}">${escapeXml(l)}</text>`,
          `<text x="${tx}" y="${metricsDivY + 80}" font-family="${MONO_FONT}" font-size="${v.length > 11 ? 28 : 34}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(v)}</text>`,
        ].join('');
      }),
    ].join('');

    const primaryPillLabel = isEn ? '#01 PRIMARY' : '#01 本命主力';
    const primaryPillW = isEn ? 152 : 148;
    const heroCard = [
      renderGlassCardRect(x, heroY, w, heroH, 32, atm, uid, { alt: atm.isDarkSurface, strong: true, shadow: true }),
      `<rect x="${x + 40}" y="${heroY + 28}" width="${primaryPillW}" height="38" rx="19" fill="${atm.accentSoft}" />`,
      `<text x="${x + 40 + primaryPillW / 2}" y="${heroY + 47}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="800" letter-spacing="${isEn ? '1.2' : '0.4'}" fill="${atm.accent}">${escapeXml(primaryPillLabel)}</text>`,
      renderModelFamilyGlyph(top1.display_name, x + w - 66, heroY + 47, 28, top1Color, atm.isDarkSurface),
      `<text x="${x + 40}" y="${heroY + 138}" font-family="${SANS_FONT}" font-size="${top1.display_name.length > 18 ? 44 : 52}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(truncateVisual(top1.display_name, 20))}</text>`,
      `<text x="${x + w - 40}" y="${heroY + 142}" text-anchor="end" font-family="${MONO_FONT}" font-size="76" font-weight="800" fill="${atm.accent}">${top1.share_pct}%</text>`,
      `<rect x="${x + 40}" y="${heroY + 168}" width="${w - 80}" height="12" rx="6" fill="${atm.track}" />`,
      `<rect x="${x + 40}" y="${heroY + 168}" width="${Math.max(28, Math.round(((w - 80) * Math.min(100, top1.share_pct)) / 100))}" height="12" rx="6" fill="${top1Color}" />`,
      `<text x="${x + 40}" y="${heroY + 212}" font-family="${SANS_FONT}" font-size="21" font-weight="500" fill="${atm.textSecondary}">${escapeXml(modelBond?.era_archetype ? `${modelBond.era_archetype}` : (isEn ? 'Your go-to reasoning companion this period' : '陪伴你最久的年度核心主力模型'))}</text>`,
      heroSubStrip,
    ].join('');

    // 2x2 Compact Editorial Runner-Up Grid (replaces 4 sparse full-width thin bars!)
    const gridTop = heroY + heroH + 22;
    const gridAvailH = Math.max(160, spectrumY - gridTop - 22);
    const cols = rest.length === 1 ? 1 : 2;
    const rows = Math.ceil(rest.length / cols);
    const gGap = 18;
    const tileW = Math.floor((w - gGap * (cols - 1)) / cols);
    const tileH = Math.min(204, Math.floor((gridAvailH - gGap * (rows - 1)) / rows));
    const totalGridH = rows * tileH + (rows - 1) * gGap;
    const gridStartY = gridTop + Math.max(0, Math.round((gridAvailH - totalGridH) / 2));

    const runnerCards = rest.map((m, idx) => {
      const colIdx = idx % cols;
      const rowIdx = Math.floor(idx / cols);
      const isLastOdd = cols === 2 && idx === rest.length - 1 && rest.length % 2 === 1;
      const cw = isLastOdd ? w : tileW;
      const tx = x + (isLastOdd ? 0 : colIdx * (tileW + gGap));
      const ty = gridStartY + rowIdx * (tileH + gGap);
      const mCol = resolveModelFamilyColor(m.display_name, idx + 1, atm.isDarkSurface);
      const barW = Math.max(80, cw - 64 - 116);
      const barFillW = Math.max(12, Math.round((barW * Math.min(100, m.share_pct)) / 100));
      const tokStr = formatCompactTokens(m.tokens);

      return [
        renderGlassCardRect(tx, ty, cw, tileH, 26, atm, uid, { shadow: true }),
        `<text x="${tx + 32}" y="${ty + 46}" dominant-baseline="central" font-family="${MONO_FONT}" font-size="21" font-weight="800" fill="${atm.textMuted}">0${idx + 2}</text>`,
        renderModelFamilyGlyph(m.display_name, tx + 86, ty + 46, 19, mCol, atm.isDarkSurface),
        `<text x="${tx + cw - 32}" y="${ty + 48}" text-anchor="end" dominant-baseline="central" font-family="${MONO_FONT}" font-size="42" font-weight="800" fill="${atm.textPrimary}">${m.share_pct.toFixed(1)}%</text>`,
        `<text x="${tx + 32}" y="${ty + Math.round(tileH * 0.59)}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${m.display_name.length > 18 ? 24 : 27}" font-weight="700" fill="${atm.textPrimary}">${escapeXml(truncateVisual(m.display_name, isLastOdd ? 34 : 20))}</text>`,
        `<rect x="${tx + 32}" y="${ty + tileH - 36}" width="${barW}" height="9" rx="4.5" fill="${atm.track}" />`,
        `<rect x="${tx + 32}" y="${ty + tileH - 36}" width="${barFillW}" height="9" rx="4.5" fill="${mCol}" />`,
        `<text x="${tx + cw - 32}" y="${ty + tileH - 31}" text-anchor="end" dominant-baseline="central" font-family="${MONO_FONT}" font-size="20" font-weight="600" fill="${atm.textSecondary}">${escapeXml(tokStr)}</text>`,
      ].join('');
    }).join('');

    return { defs: extraDefs.join(''), body: `${heroCard}${runnerCards}${spectrumSvg}` };
  }

  // --------------------------------------------------------------------------
  // Chapter 03: Monthly Models (Era Ribbon + Intensity Bars for >= 6 months; Centered Big-Type Cards for sparse <= 5 months)
  // --------------------------------------------------------------------------
  if (slide.id === 'monthly_models') {
    const rawMonths = Array.isArray(data.months)
      ? (data.months as AnnualMonthlyTopModel[])
      : annual.monthly_top_models;
    const activeMonths = rawMonths.slice(-12);
    if (activeMonths.length === 0) {
      return {
        defs: '',
        body: `<text x="${x + w / 2}" y="${y + h / 2}" text-anchor="middle" font-family="${SANS_FONT}" font-size="28" fill="${atm.textMuted}">${escapeXml(isEn ? 'No monthly data yet' : '暂无月度记录')}</text>`,
      };
    }

    const peakObj = (data.peak_month as AnnualMonthlyTopModel | null | undefined)
      ?? [...activeMonths].sort((a, b) => b.month_tokens - a.month_tokens)[0]
      ?? null;
    const peakMonthKey = peakObj?.month ?? '';
    const transitionObj = (data.transition_moment ?? annual.model_bond.transition_moment) as
      | { month: string; from_display_name?: string; to_display_name?: string; from_model: string; to_model: string }
      | null
      | undefined;
    const switchCount = typeof data.switch_count === 'number' ? data.switch_count : 0;
    const monthShortEn = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const goldBorder = atm.isDarkSurface ? '#FBBF24' : '#D97706';

    const formatMonthTag = (ym: string): string => {
      const mNum = Number(ym.slice(5, 7));
      if (annual.is_all_time) return `${ym.slice(2, 4)}.${ym.slice(5, 7)}`;
      if (mNum >= 1 && mNum <= 12) return isEn ? monthShortEn[mNum - 1]! : `${String(mNum).padStart(2, '0')}月`;
      return ym;
    };

    // V01: Assign distinct high-contrast editorial colors per unique leading model so variants of the same family never collide
    const eraDistinctPalette = atm.isDarkSurface
      ? ['#38BDF8', '#34D399', '#A78BFA', '#F472B6', '#FB923C', '#60A5FA', '#FBBF24', '#2DD4BF']
      : ['#0284C7', '#059669', '#7C3AED', '#DB2777', '#EA580C', '#1D4ED8', '#D97706', '#0D9488'];
    const modelColorMap = new Map<string, string>();
    let mColorIdx = 0;
    for (const row of activeMonths) {
      if (!modelColorMap.has(row.model)) {
        modelColorMap.set(row.model, eraDistinctPalette[mColorIdx % eraDistinctPalette.length]!);
        mColorIdx += 1;
      }
    }

    // Sparse (< 6 active months): vertically centered generous single-column editorial cards (zero bottom void!)
    if (activeMonths.length < 6) {
      const footerH = 88;
      const footerY = y + h - footerH;
      const availH = footerY - y - 22;
      const count = activeMonths.length;
      const rowGap = 20;
      const rowH = Math.min(200, Math.floor((availH - rowGap * (count - 1)) / Math.max(1, count)));
      const totalCardsH = count * rowH + (count - 1) * rowGap;
      const startY = y + Math.max(0, Math.round((availH - totalCardsH) / 2));

      let prevMod: string | null = null;
      const cardsSvg = activeMonths.map((r, idx) => {
        const switched = Boolean(prevMod && r.model !== prevMod);
        prevMod = r.model;
        const ry = startY + idx * (rowH + rowGap);
        const isPeak = r.month === peakMonthKey;
        const mColor = modelColorMap.get(r.model) ?? atm.accent;
        const padIn = 30;
        const badgeH = 30;
        const badgeY = ry + 22;
        const peakBadgeLabel = isEn ? 'PEAK' : '巅峰';
        let rightBadge = '';
        if (isPeak) {
          const bw = isEn ? 78 : 70;
          rightBadge = `<rect x="${x + w - padIn - bw}" y="${badgeY}" width="${bw}" height="${badgeH}" rx="15" fill="${goldBorder}" /><text x="${x + w - padIn - bw / 2}" y="${badgeY + badgeH / 2}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16" font-weight="800" fill="#0B0E14">${escapeXml(peakBadgeLabel)}</text>`;
        } else if (switched) {
          const bw = isEn ? 80 : 72;
          rightBadge = `<rect x="${x + w - padIn - bw}" y="${badgeY}" width="${bw}" height="${badgeH}" rx="15" fill="${atm.accentSoft}" /><text x="${x + w - padIn - bw / 2}" y="${badgeY + badgeH / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" font-weight="700" fill="${atm.accent}">${isEn ? 'SHIFT' : '换挡'}</text>`;
        }
        const barY = ry + rowH - 32;
        const statStr = `${formatCompactTokens(r.month_tokens)} · ${r.share_pct.toFixed(1)}%`;
        const statReserve = Math.max(190, Math.ceil(estimateTextWidthPx(statStr, 20, 700, true)) + 26);
        const barTrackW = Math.max(120, w - padIn * 2 - statReserve);
        const barFillW = Math.max(16, Math.round((barTrackW * Math.min(100, r.intensity_pct)) / 100));
        const midY = ry + Math.round(rowH * 0.54);
        return [
          `<rect x="${x}" y="${ry}" width="${w}" height="${rowH}" rx="26" fill="${isPeak ? (atm.isDarkSurface ? 'rgba(251,191,36,0.12)' : '#FFFBEB') : atm.surface}" stroke="${isPeak ? goldBorder : atm.border}" stroke-width="${isPeak ? 2 : 1.1}"${!atm.isDarkSurface ? ` filter="url(#card-shadow-${uid})"` : ''} />`,
          `<text x="${x + padIn}" y="${badgeY + badgeH / 2}" dominant-baseline="central" font-family="${MONO_FONT}" font-size="22" font-weight="800" fill="${isPeak ? goldBorder : atm.textSecondary}">${escapeXml(formatMonthTag(r.month))}</text>`,
          rightBadge,
          renderModelFamilyGlyph(r.display_name, x + padIn + 18, midY, 18, mColor, atm.isDarkSurface),
          `<text x="${x + padIn + 46}" y="${midY}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="28" font-weight="800" fill="${atm.textPrimary}">${escapeXml(truncateVisual(r.display_name, 30))}</text>`,
          `<rect x="${x + padIn}" y="${barY}" width="${barTrackW}" height="10" rx="5" fill="${atm.track}" />`,
          `<rect x="${x + padIn}" y="${barY}" width="${barFillW}" height="10" rx="5" fill="${isPeak ? goldBorder : mColor}" />`,
          `<text x="${x + w - padIn}" y="${barY + 5}" text-anchor="end" dominant-baseline="central" font-family="${MONO_FONT}" font-size="20" font-weight="700" fill="${atm.textSecondary}">${escapeXml(statStr)}</text>`,
        ].join('');
      }).join('');

      const switchPill = switchCount > 0
        ? (isEn ? `${switchCount} shifts` : `${switchCount} 次换挡`)
        : (isEn ? 'Steady' : '一以贯之');
      const pillW = Math.max(120, Math.ceil(estimateTextWidthPx(switchPill, 18, 700) + 34));
      const peakHuman = peakObj ? formatHumanMonth(peakObj.month, annual.locale, annual.is_all_time) : '—';
      const footerText = peakObj
        ? (isEn
            ? `Peak ${peakHuman} · ${formatCompactTokens(peakObj.month_tokens)} · ${peakObj.display_name}`
            : `巅峰 ${peakHuman} · ${formatCompactTokens(peakObj.month_tokens)} · ${peakObj.display_name}`)
        : '';
      const footerBar = footerText
        ? [
            renderGlassCardRect(x, footerY, w, footerH, 24, atm, uid, { alt: true, strong: true }),
            `<text x="${x + 30}" y="${footerY + footerH / 2}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="22" font-weight="700" fill="${atm.textPrimary}">${escapeXml(truncateVisual(footerText, 46))}</text>`,
            `<rect x="${x + w - 26 - pillW}" y="${footerY + 23}" width="${pillW}" height="42" rx="21" fill="${atm.accentSoft}" />`,
            `<text x="${x + w - 26 - pillW / 2}" y="${footerY + 44}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="18" font-weight="700" fill="${atm.accent}">${escapeXml(switchPill)}</text>`,
          ].join('')
        : '';
      return { defs: extraDefs.join(''), body: `${cardsSvg}${footerBar}` };
    }

    // >= 6 active months: Editorial Era Ribbon + 12-Month Intensity Chart + Twin Story Cards (zero repeated model grid!)
    const eras: Array<{ model: string; displayName: string; startMonth: string; endMonth: string; count: number; color: string }> = [];
    for (const row of activeMonths) {
      const last = eras[eras.length - 1];
      if (last && last.model === row.model) {
        last.endMonth = row.month;
        last.count += 1;
      } else {
        eras.push({
          model: row.model,
          displayName: row.display_name,
          startMonth: row.month,
          endMonth: row.month,
          count: 1,
          color: modelColorMap.get(row.model) ?? atm.accent,
        });
      }
    }

    const eraH = 264;
    const twinH = 180;
    const gap = 20;
    const chartY = y + eraH + gap;
    const chartH = Math.max(280, h - eraH - twinH - gap * 2);
    const twinY = chartY + chartH + gap;

    // 1) Era Ribbon Card (V01: labeled every segment with month range + 2-row wrapped full model legend, zero empty blocks!)
    const ribbonX = x + 36;
    const ribbonW = w - 72;
    const ribbonY = y + 74;
    const ribbonH = 52;
    const segGap = 6;
    const availRibbonW = ribbonW - segGap * Math.max(0, eras.length - 1);
    let rx = ribbonX;
    const compactMonthSpan = (startYm: string, endYm: string): string => {
      const m1 = Number(startYm.slice(5, 7));
      const m2 = Number(endYm.slice(5, 7));
      if (isEn) {
        const s1 = monthShortEn[Math.max(0, Math.min(11, m1 - 1))]!;
        const s2 = monthShortEn[Math.max(0, Math.min(11, m2 - 1))]!;
        return m1 === m2 ? s1 : `${s1}–${s2}`;
      }
      return m1 === m2 ? `${m1}月` : `${m1}–${m2}月`;
    };
    const eraSegs = eras.map((era, idx) => {
      const isLast = idx === eras.length - 1;
      const segW = isLast
        ? Math.max(46, ribbonX + ribbonW - rx)
        : Math.max(46, Math.round((availRibbonW * era.count) / activeMonths.length));
      const shortSpan = compactMonthSpan(era.startMonth, era.endMonth);
      const insideLbl = segW >= 240
        ? `${truncateVisual(era.displayName, 16)} · ${shortSpan}`
        : (segW >= 62 ? shortSpan : '');
      const segSvg = [
        `<rect x="${rx}" y="${ribbonY}" width="${segW}" height="${ribbonH}" rx="14" fill="${era.color}" opacity="${atm.isDarkSurface ? '0.92' : '0.90'}" />`,
        insideLbl
          ? `<text x="${rx + segW / 2}" y="${ribbonY + ribbonH / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${segW >= 180 ? 17.5 : 16.5}" font-weight="800" fill="#FFFFFF">${escapeXml(insideLbl)}</text>`
          : '',
      ].join('');
      rx += segW + segGap;
      return segSvg;
    }).join('');

    // Complete 2-row grid legend covering up to 6 distinct leading models (never drops primary engine!)
    const uniqueModels: Array<{ name: string; color: string; months: number }> = [];
    for (const [mKey, color] of modelColorMap.entries()) {
      const mRows = activeMonths.filter(r => r.model === mKey);
      if (mRows.length > 0) {
        uniqueModels.push({ name: mRows[0]!.display_name, color, months: mRows.length });
      }
    }
    const legendList = uniqueModels.slice(0, 6);
    const legendCols = legendList.length <= 2 ? Math.max(1, legendList.length) : (legendList.length <= 4 ? 2 : 3);
    const legendCellW = Math.floor(ribbonW / legendCols);
    const legendStartY = ribbonY + ribbonH + 38;
    const legendRowH = 38;
    const legendItems = legendList.map((u, idx) => {
      const col = idx % legendCols;
      const row = Math.floor(idx / legendCols);
      const cx = ribbonX + col * legendCellW;
      const cy = legendStartY + row * legendRowH;
      const maxUnits = legendCols === 3 ? 28 : (legendCols === 2 ? 36 : 48);
      const suffix = isEn ? ` (${u.months}mo)` : ` (${u.months} 个月)`;
      const nameStr = truncateVisual(u.name, Math.max(14, maxUnits - visualWidthOf(suffix)));
      return [
        `<circle cx="${cx + 7}" cy="${cy - 5}" r="6" fill="${u.color}" />`,
        `<text x="${cx + 20}" y="${cy}" font-family="${SANS_FONT}" font-size="${legendCols === 3 ? 16 : 18}" font-weight="700" fill="${atm.textSecondary}">${escapeXml(nameStr)}<tspan font-weight="500" fill="${atm.textMuted}">${escapeXml(suffix)}</tspan></text>`,
      ].join('');
    }).join('');

    const eraTitle = pt(annual.locale, 'insights.poster.era_ribbon', isEn ? 'MODEL ERA RIBBON' : '主力模型时代色带');
    const switchPill = switchCount > 0
      ? (isEn ? `${switchCount} SHIFTS` : `${switchCount} 次换挡`)
      : (isEn ? 'STEADY' : '一以贯之');
    const switchPillW = Math.max(114, Math.ceil(estimateTextWidthPx(switchPill, 17.5, 700, isEn) + 30));
    const eraCard = [
      renderGlassCardRect(x, y, w, eraH, 30, atm, uid, { strong: true, shadow: true }),
      `<text x="${ribbonX}" y="${y + 46}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '1.8' : '0.6'}" fill="${atm.textMuted}">${escapeXml(eraTitle)}</text>`,
      `<rect x="${x + w - 36 - switchPillW}" y="${y + 22}" width="${switchPillW}" height="36" rx="18" fill="${atm.accentSoft}" />`,
      `<text x="${x + w - 36 - switchPillW / 2}" y="${y + 40}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" fill="${atm.accent}">${escapeXml(switchPill)}</text>`,
      eraSegs,
      legendItems,
    ].join('');

    // 2) Monthly Intensity Bar Chart (preserves each month's leading engine color even on Peak month!)
    const plotL = x + 42;
    const plotR = x + w - 42;
    const plotW = plotR - plotL;
    const plotT = chartY + 104;
    const plotB = chartY + chartH - 60;
    const plotH = Math.max(130, plotB - plotT);
    const barGap = Math.max(10, Math.floor((plotW / activeMonths.length) * 0.22));
    const barW = Math.min(56, Math.max(20, Math.floor((plotW - barGap * (activeMonths.length - 1)) / activeMonths.length)));
    const totalBarsW = activeMonths.length * barW + (activeMonths.length - 1) * barGap;
    const startBarX = plotL + Math.round((plotW - totalBarsW) / 2);

    const barsSvg = activeMonths.map((r, i) => {
      const bx = startBarX + i * (barW + barGap);
      const bh = Math.max(16, Math.round((Math.min(100, r.intensity_pct) / 100) * plotH));
      const by = plotB - bh;
      const isPeak = r.month === peakMonthKey;
      const isShift = Boolean(transitionObj && r.month === transitionObj.month);
      const col = modelColorMap.get(r.model) ?? atm.accent;
      const topTag = isPeak
        ? (() => {
            const lbl = isEn ? '★ PEAK' : '★ 巅峰';
            const bw = isEn ? 88 : 80;
            const bCx = Math.max(plotL + bw / 2, Math.min(plotR - bw / 2, bx + barW / 2));
            const tagY = Math.max(chartY + 58, by - 40);
            return `<rect x="${(bCx - bw / 2).toFixed(1)}" y="${tagY}" width="${bw}" height="30" rx="15" fill="${goldBorder}" /><text x="${bCx.toFixed(1)}" y="${tagY + 15}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="15.5" font-weight="800" fill="#0B0E14">${escapeXml(lbl)}</text>`;
          })()
        : (isShift
            ? `<circle cx="${(bx + barW / 2).toFixed(1)}" cy="${Math.max(chartY + 70, by - 16)}" r="6" fill="${atm.accent}" />`
            : '');
      return [
        `<rect x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="10" fill="${col}" opacity="${isPeak ? '1' : '0.86'}"${isPeak ? ` stroke="${goldBorder}" stroke-width="2.4"` : ''} />`,
        topTag,
        `<text x="${(bx + barW / 2).toFixed(1)}" y="${plotB + 32}" text-anchor="middle" font-family="${MONO_FONT}" font-size="17" font-weight="${isPeak ? 800 : 600}" fill="${isPeak ? goldBorder : atm.textMuted}">${escapeXml(formatMonthTag(r.month))}</text>`,
      ].join('');
    }).join('');

    const chartCard = [
      renderGlassCardRect(x, chartY, w, chartH, 30, atm, uid, { shadow: true }),
      `<text x="${x + 38}" y="${chartY + 46}" font-family="${SANS_FONT}" font-size="21" font-weight="700" fill="${atm.textPrimary}">${isEn ? 'Monthly Volume by Leading Engine' : '逐月吞吐强度（按主力模型着色）'}</text>`,
      `<line x1="${plotL}" y1="${plotB}" x2="${plotR}" y2="${plotB}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
      barsSvg,
    ].join('');

    // 3) Bottom Equal-Width Twin Story Cards (Key Shift + Peak Month, wider text budget to avoid awkward ellipsis)
    const halfW = Math.floor((w - gap) / 2);
    const rightX = x + halfW + gap;
    const shiftTitle = transitionObj
      ? (isEn ? `KEY SHIFT · ${formatHumanMonth(transitionObj.month, 'en', annual.is_all_time).toUpperCase()}` : `关键换挡 · ${formatHumanMonth(transitionObj.month, 'zh-Hans', annual.is_all_time)}`)
      : (isEn ? 'YEAR-LONG CONSISTENCY' : '全年稳态领跑');
    const shiftMain = transitionObj
      ? (transitionObj.to_display_name ?? transitionObj.to_model)
      : (activeMonths[activeMonths.length - 1]?.display_name ?? '—');
    const shiftSub = transitionObj
      ? (isEn ? `From ${transitionObj.from_display_name ?? transitionObj.from_model}` : `前任主力：${transitionObj.from_display_name ?? transitionObj.from_model}`)
      : (isEn ? `#1 across all ${activeMonths.length} active months` : `连续领跑全部 ${activeMonths.length} 个活跃月`);

    const peakTitle = peakObj
      ? (isEn ? `PEAK MONTH · ${formatHumanMonth(peakObj.month, 'en', annual.is_all_time).toUpperCase()}` : `年度巅峰 · ${formatHumanMonth(peakObj.month, 'zh-Hans', annual.is_all_time)}`)
      : (isEn ? 'PEAK MONTH' : '年度巅峰月');
    const peakMain = peakObj ? formatCompactTokens(peakObj.month_tokens) : '—';
    const peakSub = peakObj
      ? `${peakObj.display_name} · ${peakObj.share_pct.toFixed(1)}%`
      : '—';

    const twinCards = [
      renderGlassCardRect(x, twinY, halfW, twinH, 28, atm, uid, { strong: true, shadow: true }),
      `<text x="${x + 30}" y="${twinY + 44}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.2' : '0.4'}" fill="${atm.accent}">${escapeXml(shiftTitle)}</text>`,
      `<text x="${x + 30}" y="${twinY + 102}" font-family="${SANS_FONT}" font-size="${shiftMain.length > 16 ? 28 : 34}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(truncateVisual(shiftMain, 22))}</text>`,
      `<text x="${x + 30}" y="${twinY + twinH - 26}" font-family="${SANS_FONT}" font-size="18" font-weight="600" fill="${atm.textSecondary}">${escapeXml(truncateVisual(shiftSub, 34))}</text>`,

      renderGlassCardRect(rightX, twinY, halfW, twinH, 28, atm, uid, { strong: true, shadow: true }),
      `<text x="${rightX + 30}" y="${twinY + 44}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.2' : '0.4'}" fill="${goldBorder}">${escapeXml(peakTitle)}</text>`,
      `<text x="${rightX + 30}" y="${twinY + 106}" font-family="${MONO_FONT}" font-size="48" font-weight="800" fill="${goldBorder}">${escapeXml(peakMain)}</text>`,
      `<text x="${rightX + 30}" y="${twinY + twinH - 26}" font-family="${SANS_FONT}" font-size="18" font-weight="600" fill="${atm.textSecondary}">${escapeXml(truncateVisual(peakSub, 34))}</text>`,
    ].join('');

    return { defs: extraDefs.join(''), body: `${eraCard}${chartCard}${twinCards}` };
  }

  // --------------------------------------------------------------------------
  // Chapter 04: Compute Value (Bold Savings Hero + Crisp Monthly Stacked Bars + Frameless 3-Col Velocity Strip)
  // --------------------------------------------------------------------------
  if (slide.id === 'compute_value') {
    const monthly = Array.isArray(data.monthly)
      ? (data.monthly as Array<{ month: string; usd: number; cache_saved_usd?: number; gross_usd?: number; tokens: number; pricing_status?: string }>)
      : [];
    const pricingCoverage = annual.totals.pricing_coverage;
    const isUnpriced = pricingCoverage === 'unpriced' || pricingCoverage === 'empty';
    const isPartialPricing = pricingCoverage === 'partial';
    const annualPricedPct = Math.round(annual.totals.priced_token_pct ?? 0);
    const unpricedLabel = pt(annual.locale, 'insights.compute_value.unpriced', isEn ? 'Unpriced' : '未计价');
    const totalNet = annual.totals.total_usd;
    const totalSaved = annual.totals.total_cache_saved_usd;
    const totalGross = annual.totals.total_gross_usd;
    const savePct = annual.totals.cache_save_pct;
    const ratio = typeof data.cache_compression_ratio === 'number'
      ? data.cache_compression_ratio
      : annual.totals.cache_compression_ratio;
    const avgTps = typeof data.avg_tps === 'number' ? data.avg_tps : annual.totals.avg_tps;
    const ttft = typeof data.median_ttft_sec === 'number' ? data.median_ttft_sec : annual.totals.median_ttft_sec;
    const streamSec = typeof data.total_streaming_seconds === 'number'
      ? data.total_streaming_seconds
      : annual.totals.total_streaming_seconds;

    const heroH = 296;
    const savedAccent = atm.accent;
    const netColor = atm.isDarkSurface ? '#60A5FA' : '#2563EB';
    const netShare = !isUnpriced && totalGross > 0 ? Math.max(0.08, Math.min(1, totalNet / totalGross)) : 1;
    const barW = w - 76;
    const netBarW = isUnpriced ? 0 : Math.round(barW * netShare);

    // V06: Remove 7x redundant "API 等效价" disclaimers; keep crisp consumer hero copy + 1 clean footnote under chart
    const heroLeftLabel = isUnpriced
      ? (isEn ? 'PRICING STATUS' : '费率状态')
      : totalSaved > 0
        ? (isEn ? 'SAVED BY PROMPT CACHE' : '缓存累计省下')
        : totalSaved < 0
          ? (isEn ? 'NET CACHE WRITE PREMIUM' : '缓存写入净溢价')
          : (isEn ? 'EQUIVALENT COMPUTE' : '缓存后等效花费');
    const netSpendLabel = isUnpriced
      ? (isEn ? 'CACHE HIT RATE' : '缓存命中率')
      : (isEn ? 'After Cache' : '缓存后');
    const grossLabel = isEn ? 'Before Cache' : '缓存前原价';
    const heroMainUsd = isUnpriced
      ? unpricedLabel
      : totalSaved < 0
        ? `+${formatPosterUsd(Math.abs(totalSaved))}`
        : totalSaved > 0
          ? formatPosterUsd(totalSaved)
          : formatPosterUsd(totalNet);
    const rightHeroText = isUnpriced
      ? `${annual.totals.overall_cache_hit_pct}%`
      : formatPosterUsd(totalNet);
    const ratioPill = !isUnpriced && ratio && ratio >= 1.15
      ? pt(annual.locale, 'insights.poster.compression_ratio', isEn ? `≈ 1/${ratio} of list price` : `约为原价 1/${ratio}`, { ratio: String(ratio) })
      : `${annual.totals.overall_cache_hit_pct}% ${isEn ? 'Cache Hit' : '缓存命中'}`;
    const ratioPillW = Math.max(180, Math.ceil(estimateTextWidthPx(ratioPill, 19, 700) + 40));

    const grossLineText = isUnpriced
      ? (isEn ? 'Public API rates unavailable for active models' : '当前活跃模型暂缺公开 API 费率')
      : isPartialPricing
        ? (isEn ? `${grossLabel}: ${formatPosterUsd(totalGross)} (${annualPricedPct}% priced)` : `${grossLabel}：${formatPosterUsd(totalGross)}（已计价 ${annualPricedPct}%）`)
        : `${grossLabel}：${formatPosterUsd(totalGross)}`.replace('：', isEn ? ': ' : '：');
    const bottomLeftText = isUnpriced
      ? (isEn ? 'PRICING COVERAGE 0%' : '计价覆盖率 0%')
      : isPartialPricing
        ? (isEn ? `PRICED COVERAGE ${annualPricedPct}%` : `计价覆盖率 ${annualPricedPct}%`)
        : (isEn ? `AFTER CACHE ${Math.round(netShare * 100)}%` : `缓存后占比 ${Math.round(netShare * 100)}%`);
    const bottomRightText = isUnpriced
      ? unpricedLabel
      : savePct > 0
        ? (isEn ? `SAVED -${Math.round(savePct)}%` : `缓存降本 ${Math.round(savePct)}%`)
        : savePct < 0
          ? (isEn ? `WRITE PREMIUM +${Math.round(Math.abs(savePct))}%` : `写入净溢价 +${Math.round(Math.abs(savePct))}%`)
          : (isEn ? 'SAVED 0%' : '缓存降本 0%');

    const heroCard = [
      renderGlassCardRect(x, y, w, heroH, 30, atm, uid, { strong: true, shadow: true }),
      `<text x="${x + 38}" y="${y + 48}" font-family="${SANS_FONT}" font-size="21" font-weight="700" fill="${savedAccent}">${escapeXml(heroLeftLabel)}</text>`,
      `<rect x="${x + w - 38 - ratioPillW}" y="${y + 22}" width="${ratioPillW}" height="40" rx="20" fill="${atm.accentSoft}" />`,
      `<text x="${x + w - 38 - ratioPillW / 2}" y="${y + 42}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="18.5" font-weight="700" fill="${savedAccent}">${escapeXml(ratioPill)}</text>`,

      `<text x="${x + 38}" y="${y + 132}" font-family="${isUnpriced ? SANS_FONT : MONO_FONT}" font-size="${isUnpriced ? 56 : 78}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(heroMainUsd)}</text>`,
      `<text x="${x + w - 38}" y="${y + 98}" text-anchor="end" font-family="${SANS_FONT}" font-size="19" font-weight="600" fill="${atm.textMuted}">${escapeXml(netSpendLabel)}</text>`,
      `<text x="${x + w - 38}" y="${y + 138}" text-anchor="end" font-family="${MONO_FONT}" font-size="40" font-weight="800" fill="${netColor}">${escapeXml(rightHeroText)}</text>`,

      `<text x="${x + 38}" y="${y + heroH - 96}" font-family="${SANS_FONT}" font-size="20" font-weight="600" fill="${atm.textSecondary}">${escapeXml(grossLineText)}</text>`,
      `<text x="${x + w - 38}" y="${y + heroH - 96}" text-anchor="end" font-family="${MONO_FONT}" font-size="20" font-weight="700" fill="${savedAccent}">${escapeXml(isEn ? `Hit Rate ${annual.totals.overall_cache_hit_pct}%` : `综合命中率 ${annual.totals.overall_cache_hit_pct}%`)}</text>`,

      `<rect x="${x + 38}" y="${y + heroH - 72}" width="${barW}" height="18" rx="9" fill="${atm.track}" />`,
      !isUnpriced && totalSaved > 0 ? `<rect x="${x + 38}" y="${y + heroH - 72}" width="${barW}" height="18" rx="9" fill="${savedAccent}" fill-opacity="0.34" />` : '',
      netBarW > 0 ? `<rect x="${x + 38}" y="${y + heroH - 72}" width="${netBarW}" height="18" rx="9" fill="${netColor}" />` : '',

      `<text x="${x + 38}" y="${y + heroH - 26}" font-family="${MONO_FONT}" font-size="19" font-weight="600" fill="${atm.textMuted}">${escapeXml(bottomLeftText)}</text>`,
      `<text x="${x + w - 38}" y="${y + heroH - 26}" text-anchor="end" font-family="${MONO_FONT}" font-size="19.5" font-weight="700" fill="${savedAccent}">${escapeXml(bottomRightText)}</text>`,
    ].join('');

    const velH = 186;
    const chartY = y + heroH + 22;
    const chartH = Math.max(300, h - heroH - velH - 44);
    const plotL = x + 112;
    const plotR = x + w - 38;
    const plotW = plotR - plotL;
    const plotT = chartY + 106;
    const plotB = chartY + chartH - 64;
    const plotH = Math.max(140, plotB - plotT);

    const pricedMonthly = monthly.filter(m => m.pricing_status !== 'unpriced' && m.pricing_status !== 'empty');
    const monthVisualHeight = (m: { usd: number; cache_saved_usd?: number; gross_usd?: number }) => {
      const gross = typeof m.gross_usd === 'number' ? m.gross_usd : Math.max(0, (m.usd || 0) + (m.cache_saved_usd || 0));
      return Math.max(m.usd || 0, gross);
    };
    const rawPeak = Math.max(0.01, ...pricedMonthly.map(monthVisualHeight));
    const axisMax = computeNiceAxisMax(rawPeak, 2);

    const gridSvg: string[] = [];
    if (!isUnpriced && pricedMonthly.length > 0) {
      for (let i = 0; i <= 2; i++) {
        const gy = plotT + (plotH * i) / 2;
        const gv = axisMax * (1 - i / 2);
        const isBase = i === 2;
        gridSvg.push(
          `<line x1="${plotL}" y1="${gy.toFixed(1)}" x2="${plotR}" y2="${gy.toFixed(1)}" stroke="${isBase ? atm.borderStrong : atm.border}" stroke-width="${isBase ? 1.4 : 1}"${isBase ? '' : ' stroke-dasharray="5 6"'} />`,
          `<text x="${plotL - 16}" y="${(gy + 6).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="18.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(formatPosterUsd(gv, true))}</text>`,
        );
      }
    }

    let peakIdx = -1;
    let peakSum = -1;
    monthly.forEach((m, idx) => {
      if (m.pricing_status === 'unpriced' || m.pricing_status === 'empty') return;
      const s = monthVisualHeight(m);
      if (s > peakSum) {
        peakSum = s;
        peakIdx = idx;
      }
    });

    const gap = Math.max(10, Math.floor((plotW / Math.max(1, monthly.length)) * 0.24));
    const barColW = Math.min(54, Math.max(18, Math.floor((plotW - gap * Math.max(0, monthly.length - 1)) / Math.max(1, monthly.length))));
    const totalBarsW = monthly.length * barColW + Math.max(0, monthly.length - 1) * gap;
    const startBarX = plotL + Math.round((plotW - totalBarsW) / 2);

    const bars = monthly.map((m, i) => {
      const bx = startBarX + i * (barColW + gap);
      const monLabel = m.month.slice(-2);
      if (m.pricing_status === 'unpriced' || m.pricing_status === 'empty') {
        const gapH = Math.max(12, Math.round(plotH * 0.14));
        return [
          `<rect x="${bx}" y="${plotB - gapH}" width="${barColW}" height="${gapH}" rx="8" fill="${atm.surfaceAlt}" stroke="${atm.borderStrong}" stroke-width="1.2" stroke-dasharray="4 4" />`,
          `<text x="${bx + barColW / 2}" y="${plotB + 32}" text-anchor="middle" font-family="${MONO_FONT}" font-size="19" font-weight="600" fill="${atm.textMuted}">${escapeXml(monLabel)}</text>`,
        ].join('');
      }
      const netH = m.usd > 0 ? Math.max(7, Math.round((m.usd / axisMax) * plotH)) : 0;
      const savH = (m.cache_saved_usd ?? 0) > 0 ? Math.max(7, Math.round(((m.cache_saved_usd ?? 0) / axisMax) * plotH)) : 0;
      const topBarY = Math.max(plotT, plotB - netH - savH - (netH > 0 && savH > 0 ? 3 : 0));
      const isPeak = i === peakIdx && peakSum > 0;
      const bubble = isPeak
        ? (() => {
            const bTxt = formatPosterUsd(peakSum);
            const bw = Math.max(92, Math.ceil(estimateTextWidthPx(bTxt, 18, 800, true) + 26));
            const bCenterX = Math.max(plotL + bw / 2, Math.min(plotR - bw / 2, bx + barColW / 2));
            const by = Math.max(chartY + 64, topBarY - 40);
            return [
              `<rect x="${(bCenterX - bw / 2).toFixed(1)}" y="${by}" width="${bw}" height="32" rx="16" fill="${savedAccent}" />`,
              `<text x="${bCenterX.toFixed(1)}" y="${by + 16}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="18" font-weight="800" fill="${atm.isDarkSurface ? '#061414' : '#FFFFFF'}">${escapeXml(bTxt)}</text>`,
            ].join('');
          })()
        : '';

      return [
        netH > 0 ? `<rect x="${bx}" y="${plotB - netH}" width="${barColW}" height="${netH}" rx="8" fill="${netColor}" />` : '',
        savH > 0 ? `<rect x="${bx}" y="${topBarY}" width="${barColW}" height="${Math.max(4, plotB - netH - (netH > 0 ? 3 : 0) - topBarY)}" rx="8" fill="${savedAccent}" opacity="${isPeak ? '1' : '0.84'}" />` : '',
        bubble,
        `<text x="${bx + barColW / 2}" y="${plotB + 32}" text-anchor="middle" font-family="${MONO_FONT}" font-size="19" font-weight="${isPeak ? 800 : 600}" fill="${isPeak ? atm.textPrimary : atm.textMuted}">${escapeXml(monLabel)}</text>`,
      ].join('');
    }).join('');

    const apiFootnote = isUnpriced
      ? unpricedLabel
      : isPartialPricing
        ? (isEn
            ? `Priced portion only (${annualPricedPct}% token coverage) · Estimated at public API list rates`
            : `仅计入已配置费率部分（覆盖 ${annualPricedPct}% Token）· 按 API 公开费率折算，非实际账单`)
        : pt(annual.locale, 'insights.poster.api_equiv_footnote', isEn ? 'Estimated at public API list rates · not an actual bill' : '按各模型 API 公开费率折算的等效价，仅供参考，并非实际账单');
    const legendNetLabel = isEn ? 'After cache' : '缓存后';
    const legendSavedLabel = isEn ? 'Saved' : '省下';
    const legendSavedX = Math.round(x + w - 38 - estimateTextWidthPx(legendSavedLabel, 19, 600) - 22);
    const legendNetX = Math.round(legendSavedX - 30 - estimateTextWidthPx(legendNetLabel, 19, 600) - 22);
    const chartBox = [
      renderGlassCardRect(x, chartY, w, chartH, 30, atm, uid, { shadow: true }),
      `<text x="${x + 38}" y="${chartY + 48}" font-family="${SANS_FONT}" font-size="21" font-weight="700" fill="${atm.textPrimary}">${isEn ? 'Monthly Compute &amp; Savings' : '月度算力与缓存省下'}</text>`,
      `<text x="${x + 38}" y="${chartY + 80}" font-family="${SANS_FONT}" font-size="15.5" font-weight="500" fill="${atm.textMuted}">${escapeXml(apiFootnote)}</text>`,
      !isUnpriced ? `<rect x="${legendNetX}" y="${chartY + 34}" width="14" height="14" rx="4" fill="${netColor}" />` : '',
      !isUnpriced ? `<text x="${legendNetX + 22}" y="${chartY + 47}" font-family="${SANS_FONT}" font-size="19" font-weight="600" fill="${atm.textSecondary}">${escapeXml(legendNetLabel)}</text>` : '',
      !isUnpriced ? `<rect x="${legendSavedX}" y="${chartY + 34}" width="14" height="14" rx="4" fill="${savedAccent}" />` : '',
      !isUnpriced ? `<text x="${legendSavedX + 22}" y="${chartY + 47}" font-family="${SANS_FONT}" font-size="19" font-weight="600" fill="${atm.textSecondary}">${escapeXml(legendSavedLabel)}</text>` : '',
      ...gridSvg,
      !isUnpriced && pricedMonthly.length > 0
        ? bars
        : `<text x="${x + w / 2}" y="${plotT + plotH / 2}" text-anchor="middle" font-family="${SANS_FONT}" font-size="24" fill="${atm.textMuted}">${escapeXml(isUnpriced ? unpricedLabel : '—')}</text>`,
    ].join('');

    // Frameless 3-column big-number velocity telemetry strip + intuitive film-length scale
    const velY = chartY + chartH + 22;
    const actualVelH = Math.max(176, y + h - velY);
    const colW = Math.floor((w - 76) / 3);
    const durationScale = formatIntuitiveDurationScale(streamSec, isEn);
    const velMetrics: Array<[string, string, string, string?]> = [
      [
        isEn ? 'Output Speed' : '加权输出速率',
        avgTps !== null ? `${avgTps}` : '—',
        avgTps !== null ? 'tok/s' : '',
      ],
      [
        isEn ? 'Median TTFT' : '中位首字延迟',
        ttft !== null ? `${ttft}s` : '—',
        'P50',
      ],
      [
        isEn ? 'Streaming Time' : '累计流式生成',
        streamSec > 0 ? formatDurationCompact(streamSec, isEn) : '—',
        '',
        durationScale,
      ],
    ];
    const velCols = velMetrics.map(([lbl, val, unit, subScale], i) => {
      const vx = x + 38 + i * colW;
      const tx = i === 0 ? vx : vx + 24;
      const sep = i > 0
        ? `<line x1="${vx}" y1="${velY + 60}" x2="${vx}" y2="${velY + actualVelH - 22}" stroke="${atm.border}" stroke-width="1.2" />`
        : '';
      return [
        sep,
        `<text x="${tx}" y="${velY + 84}" font-family="${SANS_FONT}" font-size="19.5" font-weight="600" fill="${atm.textSecondary}">${escapeXml(lbl)}</text>`,
        `<text x="${tx}" y="${velY + actualVelH - (subScale ? 46 : 34)}" font-family="${MONO_FONT}" font-size="${val.length > 7 ? 34 : 42}" font-weight="800" fill="${i === 0 ? savedAccent : atm.textPrimary}">${escapeXml(val)}${unit ? `<tspan dx="6" font-family="${SANS_FONT}" font-size="19" font-weight="600" fill="${atm.textMuted}">${escapeXml(unit)}</tspan>` : ''}</text>`,
        subScale
          ? `<text x="${tx}" y="${velY + actualVelH - 18}" font-family="${SANS_FONT}" font-size="15.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(subScale)}</text>`
          : '',
      ].join('');
    }).join('');

    const velCard = [
      renderGlassCardRect(x, velY, w, actualVelH, 28, atm, uid, { strong: true, shadow: true }),
      `<text x="${x + 38}" y="${velY + 42}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '1.4' : '0.6'}" fill="${atm.accent}">${isEn ? 'RESPONSE VELOCITY' : '响应速度表现'}</text>`,
      `<line x1="${x + 38}" y1="${velY + 56}" x2="${x + w - 38}" y2="${velY + 56}" stroke="${atm.border}" stroke-width="1" />`,
      velCols,
    ].join('');

    return { defs: extraDefs.join(''), body: `${heroCard}${chartBox}${velCard}` };
  }

  // --------------------------------------------------------------------------
  // Chapter 05: Coding Rhythm (Signature 24h Polar Clock + Big-Type Twin Plaques + Memory Anchor)
  // --------------------------------------------------------------------------
  if (slide.id === 'coding_rhythm') {
    const hourly = Array.isArray(data.hourly_requests)
      ? (data.hourly_requests as number[])
      : new Array<number>(24).fill(0);
    const peakHour = typeof data.peak_hour === 'number' ? data.peak_hour : null;
    const annualRec = annual as unknown as Record<string, unknown>;
    const streak = typeof data.longest_streak_days === 'number' ? data.longest_streak_days : 0;
    const streakRange = (data.longest_streak_range ?? annualRec.longest_streak_range) as { start?: string; end?: string } | null | undefined;
    const nightMoment = (data.night_moment ?? annualRec.night_moment) as { date?: string; time?: string; model?: string } | null | undefined;
    const earlyBird = (data.early_bird_moment ?? annualRec.early_bird_moment) as { date?: string; time?: string; model?: string } | null | undefined;
    const latestNight = nightMoment?.time ?? (typeof data.latest_night_time === 'string' ? data.latest_night_time : null);
    const peakDayStory = (data.peak_day_story ?? annualRec.peak_day_story) as { date?: string; tokens?: number; requests?: number; top_model?: string; multiplier?: number } | null | undefined;
    const peakDay = (peakDayStory && typeof peakDayStory.tokens === 'number'
      ? { date: peakDayStory.date ?? '', tokens: peakDayStory.tokens, requests: peakDayStory.requests ?? 0, top_model: peakDayStory.top_model }
      : data.peak_day as { date: string; tokens: number; requests: number; top_model?: string } | null | undefined);
    const mult = typeof peakDayStory?.multiplier === 'number'
      ? peakDayStory.multiplier
      : (typeof data.peak_day_multiplier === 'number' ? data.peak_day_multiplier : null);

    const bottomStripH = 122;
    const plaqueH = 248;
    const dialBoxH = h - plaqueH - bottomStripH - 42;
    const dialRadius = Math.min(208, Math.round(dialBoxH * 0.37), Math.round(w * 0.30));
    const dialCx = x + Math.round(w / 2);
    const dialCy = y + Math.round(dialBoxH * 0.55);

    const dial = renderPolarClockSvg({
      hourly,
      peakHour,
      peakWindow: slide.headline_value || '—',
      chronotypeId: typeof data.chronotype_id === 'string' ? data.chronotype_id : null,
      cx: dialCx,
      cy: dialCy,
      radius: dialRadius,
      atm,
      isEn,
      uid: `${uid}-polar`,
    });
    extraDefs.push(dial.defs);

    const weeklyRhythm = (data.weekly_rhythm ?? annual.weekly_rhythm) as AnnualWeeklyRhythm | undefined;
    const weekdayNames = isEn
      ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      : ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
    const hasWeeklySplit = Boolean(weeklyRhythm && (weeklyRhythm.weekday_requests + weeklyRhythm.weekend_requests) > 0);
    const busiestLabel = hasWeeklySplit && weeklyRhythm?.busiest_weekday !== null && weeklyRhythm?.busiest_weekday !== undefined
      ? (isEn ? `Busiest: ${weekdayNames[weeklyRhythm.busiest_weekday]!}` : `最忙：${weekdayNames[weeklyRhythm.busiest_weekday]!}`)
      : '';
    const dialRightText = hasWeeklySplit && weeklyRhythm
      ? (isEn
          ? `WEEKDAYS ${Math.round(weeklyRhythm.weekday_share_pct)}% · WEEKENDS ${Math.round(weeklyRhythm.weekend_share_pct)}%`
          : `工作日 ${Math.round(weeklyRhythm.weekday_share_pct)}% · 周末 ${Math.round(weeklyRhythm.weekend_share_pct)}%${busiestLabel ? ` · ${busiestLabel}` : ''}`)
      : `${isEn ? 'GOLDEN WINDOW' : '黄金窗口'} · ${slide.headline_value}`;

    const dialCard = [
      renderGlassCardRect(x, y, w, dialBoxH, 34, atm, uid, { strong: true, shadow: true }),
      `<text x="${x + 38}" y="${y + 48}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '1.8' : '0.6'}" fill="${atm.textMuted}">${isEn ? '24H CODING CLOCK' : '24 小时编码生物钟'}</text>`,
      `<text x="${x + w - 38}" y="${y + 48}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="19" font-weight="700" fill="${atm.accent}">${escapeXml(dialRightText)}</text>`,
      dial.body,
    ].join('');

    const plaqueY = y + dialBoxH + 22;
    const halfW = Math.floor((w - 22) / 2);

    // V08: Replace saturated 20-dot row with proportional calendar-span highlight bar + daily-avg vs peak dual comparison
    const trackW = halfW - 72;
    const covSpan = Math.max(streak, annual.coverage.covered_days || 30);
    const streakFrac = Math.max(0.14, Math.min(1, streak / covSpan));
    const streakSpanW = Math.round(trackW * streakFrac);
    const streakPosRatio = (() => {
      if (!streakRange?.start || !annual.coverage.start_date || !annual.coverage.end_date) return 0.5;
      const t0 = Date.parse(annual.coverage.start_date);
      const t1 = Date.parse(annual.coverage.end_date);
      const ts = Date.parse(streakRange.start);
      if (!Number.isFinite(t0) || !Number.isFinite(t1) || !Number.isFinite(ts) || t1 <= t0) return 0.5;
      return Math.max(0, Math.min(1, (ts - t0) / (t1 - t0)));
    })();
    const streakBandX = x + 36 + Math.round((trackW - streakSpanW) * streakPosRatio);
    const streakBarSvg = [
      `<rect x="${x + 36}" y="${plaqueY + 164}" width="${trackW}" height="14" rx="7" fill="${atm.track}" />`,
      `<rect x="${streakBandX}" y="${plaqueY + 164}" width="${streakSpanW}" height="14" rx="7" fill="${atm.accent}" />`,
    ].join('');

    const streakSub = streakRange?.start && streakRange?.end
      ? formatHumanDateRange(streakRange.start, streakRange.end, annual.locale)
      : (latestNight
          ? (isEn ? `Late-night: ${latestNight}` : `深夜守夜：${latestNight}`)
          : (earlyBird?.time
              ? (isEn ? `Early bird: ${earlyBird.time}` : `晨光早起：${earlyBird.time}`)
              : (isEn ? 'Steady daily cadence' : '保持稳定开发节奏')));

    const peakRightX = x + halfW + 22;
    const avgRatio = mult && mult > 1 ? Math.max(0.08, Math.min(0.85, 1 / mult)) : 0.5;
    const avgBarW = Math.max(18, Math.round(trackW * avgRatio));
    const peakSub = mult && mult >= 1.2
      ? (isEn ? `${mult}× active daily avg (${formatCompactTokens(annual.totals.daily_avg_tokens)})` : `活跃日均的 ${mult}×（日均 ${formatCompactTokens(annual.totals.daily_avg_tokens)}）`)
      : (peakDay ? `${peakDay.requests} ${isEn ? 'calls' : '次调用'}` : '—');

    const streakTitle = pt(annual.locale, 'insights.poster.longest_streak_label', isEn ? 'Longest Streak' : '最长连续活跃');
    const peakDayTitle = pt(annual.locale, 'insights.poster.peak_day_label', isEn ? 'Peak Single Day' : '单日吞吐巅峰');
    const peakDateHuman = peakDay ? formatHumanDate(peakDay.date, annual.locale, annual.is_all_time) : '';

    const plaques = [
      renderGlassCardRect(x, plaqueY, halfW, plaqueH, 28, atm, uid, { shadow: true }),
      `<text x="${x + 36}" y="${plaqueY + 50}" font-family="${SANS_FONT}" font-size="22" font-weight="700" fill="${atm.textSecondary}">${escapeXml(streakTitle)}</text>`,
      `<text x="${x + 36}" y="${plaqueY + 126}" font-family="${MONO_FONT}" font-size="72" font-weight="800" fill="${atm.textPrimary}">${streak}<tspan dx="10" font-family="${SANS_FONT}" font-size="28" font-weight="700" fill="${atm.textSecondary}">${isEn ? 'days' : '天'}</tspan></text>`,
      streakBarSvg,
      `<text x="${x + 36}" y="${plaqueY + plaqueH - 26}" font-family="${SANS_FONT}" font-size="19.5" font-weight="600" fill="${atm.textSecondary}">${escapeXml(truncateVisual(streakSub, 28))}</text>`,

      renderGlassCardRect(peakRightX, plaqueY, halfW, plaqueH, 28, atm, uid, { shadow: true }),
      `<text x="${peakRightX + 36}" y="${plaqueY + 50}" font-family="${SANS_FONT}" font-size="21" font-weight="700" fill="${atm.textSecondary}">${escapeXml(peakDateHuman ? `${peakDayTitle} · ${peakDateHuman}` : peakDayTitle)}</text>`,
      `<text x="${peakRightX + 36}" y="${plaqueY + 126}" font-family="${MONO_FONT}" font-size="66" font-weight="800" fill="${atm.accent}">${escapeXml(peakDay ? formatCompactTokens(peakDay.tokens) : '—')}</text>`,
      // Dual baseline-vs-peak comparison bars (top: daily avg baseline, bottom: peak burst)
      `<rect x="${peakRightX + 36}" y="${plaqueY + 156}" width="${trackW}" height="8" rx="4" fill="${atm.track}" />`,
      `<rect x="${peakRightX + 36}" y="${plaqueY + 156}" width="${avgBarW}" height="8" rx="4" fill="${atm.textMuted}" opacity="0.65" />`,
      `<rect x="${peakRightX + 36}" y="${plaqueY + 170}" width="${trackW}" height="10" rx="5" fill="${atm.accent}" />`,
      `<text x="${peakRightX + 36}" y="${plaqueY + plaqueH - 26}" font-family="${SANS_FONT}" font-size="19.5" font-weight="600" fill="${atm.textSecondary}">${escapeXml(truncateVisual(peakSub, 30))}</text>`,
    ].join('');

    const sy = plaqueY + plaqueH + 20;
    const nightDateHuman = nightMoment?.date ? formatHumanDate(nightMoment.date, annual.locale, annual.is_all_time) : '';
    const earlyDateHuman = earlyBird?.date ? formatHumanDate(earlyBird.date, annual.locale, annual.is_all_time) : '';
    const momentText = nightMoment?.time
      ? (isEn
          ? `Late-night flow ${nightMoment.time}${nightDateHuman ? ` (${nightDateHuman})` : ''}${nightMoment.model ? ` · ${nightMoment.model}` : ''}`
          : `深夜守夜瞬间：${nightDateHuman ? `${nightDateHuman} ` : ''}${nightMoment.time}${nightMoment.model ? ` · ${nightMoment.model}` : ''}`)
      : (earlyBird?.time
          ? (isEn
              ? `Earliest dawn session: ${earlyBird.time}${earlyDateHuman ? ` (${earlyDateHuman})` : ''}`
              : `最早晨光开篇：${earlyDateHuman ? `${earlyDateHuman} ` : ''}${earlyBird.time}`)
          : (isEn
              ? `${annual.coverage.active_days} active days · ${annual.totals.total_requests.toLocaleString('en-US')} AI exchanges`
              : `全年 ${annual.coverage.active_days} 个活跃日，累计 ${annual.totals.total_requests.toLocaleString('en-US')} 次深度对话`));
    const storyStrip = [
      renderGlassCardRect(x, sy, w, bottomStripH, 24, atm, uid, { alt: true }),
      `<text x="${x + 36}" y="${sy + 42}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '1.4' : '0.6'}" fill="${atm.accent}">${isEn ? 'MEMORABLE MOMENT' : '年度高光记忆'}</text>`,
      `<text x="${x + 36}" y="${sy + 88}" font-family="${SANS_FONT}" font-size="24" font-weight="700" fill="${atm.textPrimary}">${escapeXml(truncateVisual(momentText, isEn ? 68 : 62))}</text>`,
    ].join('');

    return { defs: extraDefs.join(''), body: `${dialCard}${plaques}${storyStrip}` };
  }

  // --------------------------------------------------------------------------
  // Chapter 06: Session Depth (Marathon Hero + 4 Vertical Stepped Columns + Big Local/SSH Strip)
  // --------------------------------------------------------------------------
  if (slide.id === 'session_depth') {
    const longest = data.longest_session as { turns: number; tokens: number; date: string; top_model: string; env_kind: string } | null | undefined;
    const dist = Array.isArray(data.distribution)
      ? (data.distribution as Array<{ id: string; sessions: number; share_pct: number }>)
      : [];
    const env = (data.environment_share as { has_ssh: boolean; local_share_pct: number; ssh_share_pct: number; ssh_host_count: number } | undefined) ?? {
      has_ssh: false, local_share_pct: 100, ssh_share_pct: 0, ssh_host_count: 0,
    };
    const showSsh = Boolean(env.has_ssh && env.ssh_share_pct > 0.05);
    const totalSessions = typeof data.total_sessions === 'number' ? data.total_sessions : dist.reduce((a, b) => a + b.sessions, 0);
    const avgTurns = typeof data.avg_turns_per_session === 'number' ? data.avg_turns_per_session : 0;

    const cardH = 276;
    // 真实步级 Token 累积曲线（替代写死的装饰伪曲线；少于 2 步时不画假趋势线）
    const rawCurve = (Array.isArray(data.longest_session_curve)
      ? data.longest_session_curve
      : annual.longest_session_curve ?? []) as number[];
    let curveSvg = '';
    if (rawCurve.length >= 2) {
      const pulseX = x + Math.round(w * 0.62);
      const pulseW = Math.round(w * 0.33);
      const pulseBaseY = y + cardH - 94;
      const pulseH = 88;
      const maxVal = Math.max(1, rawCurve[rawCurve.length - 1] ?? 1);
      const pts = rawCurve.map((val, idx) => {
        const px = pulseX + (pulseW * idx) / (rawCurve.length - 1);
        const py = pulseBaseY - (Math.max(0, val) / maxVal) * pulseH;
        return [px, py] as const;
      });
      const lineD = pts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)} ${py.toFixed(1)}`).join(' ');
      const areaD = `${lineD} L${pts[pts.length - 1]![0].toFixed(1)} ${pulseBaseY} L${pts[0]![0].toFixed(1)} ${pulseBaseY} Z`;
      const startPt = pts[0]!;
      const endPt = pts[pts.length - 1]!;
      extraDefs.push(
        `<linearGradient id="curve-fill-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${atm.accent}" stop-opacity="${atm.isDarkSurface ? '0.28' : '0.20'}" /><stop offset="100%" stop-color="${atm.accent}" stop-opacity="0.01" /></linearGradient>`,
      );
      curveSvg = [
        `<line x1="${pulseX}" y1="${pulseBaseY}" x2="${pulseX + pulseW}" y2="${pulseBaseY}" stroke="${atm.border}" stroke-width="1" stroke-dasharray="4 4" />`,
        `<path d="${areaD}" fill="url(#curve-fill-${uid})" />`,
        `<path d="${lineD}" fill="none" stroke="${atm.accent}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" />`,
        `<circle cx="${startPt[0].toFixed(1)}" cy="${startPt[1].toFixed(1)}" r="4" fill="${atm.textMuted}" />`,
        `<circle cx="${endPt[0].toFixed(1)}" cy="${endPt[1].toFixed(1)}" r="12" fill="${atm.accent}" opacity="0.22" />`,
        `<circle cx="${endPt[0].toFixed(1)}" cy="${endPt[1].toFixed(1)}" r="5.5" fill="${atm.accent}" />`,
        `<text x="${pulseX}" y="${pulseBaseY + 18}" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${atm.textMuted}">#1</text>`,
        `<text x="${pulseX + pulseW}" y="${pulseBaseY + 18}" text-anchor="end" font-family="${MONO_FONT}" font-size="13.5" font-weight="700" fill="${atm.accent}">${escapeXml(longest ? formatCompactTokens(longest.tokens) : '')}</text>`,
      ].join('');
    }

    const modelText = longest?.top_model ? truncateVisual(longest.top_model, 24) : '';
    const modelPillW = modelText ? Math.min(480, Math.ceil(estimateTextWidthPx(modelText, 20, 600, true) + 46)) : 0;
    const envPillText = longest
      ? (longest.env_kind === 'ssh' ? (isEn ? 'SSH REMOTE' : 'SSH 远端') : (isEn ? 'LOCAL WORKSPACE' : '本机工作区'))
      : '';
    const envPillW = envPillText ? Math.max(isEn ? 180 : 146, Math.ceil(estimateTextWidthPx(envPillText, 18.5, 700, isEn) + 40)) : 0;

    const marathonTitle = isEn ? 'DEEPEST SESSION' : '最长深潜纪录';
    const longestDateHuman = longest?.date ? formatHumanDate(longest.date, annual.locale, annual.is_all_time) : '—';
    const formattedTurns = longest ? longest.turns.toLocaleString('en-US') : '—';
    const marathonCard = [
      renderGlassCardRect(x, y, w, cardH, 32, atm, uid, { alt: atm.isDarkSurface, strong: true, shadow: true }),
      curveSvg,
      `<text x="${x + 38}" y="${y + 50}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '1.8' : '0.6'}" fill="${atm.accent}">${escapeXml(marathonTitle)}</text>`,
      `<text x="${x + w - 38}" y="${y + 50}" text-anchor="end" font-family="${SANS_FONT}" font-size="20" font-weight="600" fill="${atm.textMuted}">${escapeXml(longestDateHuman)}</text>`,
      `<text x="${x + 38}" y="${y + 158}" font-family="${MONO_FONT}" font-size="${formattedTurns.length > 4 ? 78 : 92}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(formattedTurns)}<tspan dx="10" font-family="${SANS_FONT}" font-size="24" font-weight="700" fill="${atm.textSecondary}">${escapeXml(longest ? `${isEn ? 'steps' : '步深潜'} · ${formatCompactTokens(longest.tokens)}` : (isEn ? 'No threads yet' : '暂无会话记录'))}</tspan></text>`,
      modelText
        ? `<rect x="${x + 38}" y="${y + cardH - 72}" width="${modelPillW}" height="46" rx="23" fill="${atm.surface}" stroke="${atm.borderStrong}" /><text x="${x + 38 + modelPillW / 2}" y="${y + cardH - 49}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="19.5" font-weight="600" fill="${atm.textPrimary}">${escapeXml(modelText)}</text>`
        : '',
      envPillText
        ? `<rect x="${x + w - 38 - envPillW}" y="${y + cardH - 72}" width="${envPillW}" height="46" rx="23" fill="${atm.accentSoft}" /><text x="${x + w - 38 - envPillW / 2}" y="${y + cardH - 49}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18.5" font-weight="700" fill="${atm.accent}">${escapeXml(envPillText)}</text>`
        : '',
    ].join('');

    // Middle: 4 Vertical Stepped Distribution Columns (replaces repetitive full-width horizontal bars!)
    const tierTitles: Record<string, [string, string]> = isEn
      ? { short: ['Quick', '1–5 steps'], medium: ['Standard', '6–20 steps'], long: ['Deep Dive', '21–60 steps'], deep: ['Marathon', '61+ steps'] }
      : { short: ['短问快答', '1–5 步'], medium: ['常规协作', '6–20 步'], long: ['深度推演', '21–60 步'], deep: ['马拉松', '61+ 步'] };
    const tierColors = atm.isDarkSurface
      ? ['#64748B', '#38BDF8', '#60A5FA', '#22D3EE']
      : ['#94A3B8', '#0EA5E9', '#2563EB', '#0284C7'];

    const bottomCardH = 176;
    const distY = y + cardH + 22;
    const distH = h - cardH - bottomCardH - 44;
    const hasDist = dist.length > 0 && dist.some(b => b.sessions > 0 || b.share_pct > 0);
    const barAreaL = x + 48;
    const barAreaW = w - 96;
    const barAreaTop = distY + 124;
    const barAreaBottom = distY + distH - 86;
    const barAreaH = Math.max(120, barAreaBottom - barAreaTop);
    const maxShare = Math.max(20, ...dist.map(d => d.share_pct));

    const distCols = hasDist
      ? (() => {
          const items = dist.slice(0, 4);
          const slotW = barAreaW / Math.max(1, items.length);
          const colW = Math.min(136, Math.round(slotW * 0.56));
          return [
            `<line x1="${barAreaL}" y1="${barAreaBottom}" x2="${barAreaL + barAreaW}" y2="${barAreaBottom}" stroke="${atm.borderStrong}" stroke-width="1.4" />`,
            ...items.map((b, i) => {
              const cx = barAreaL + slotW * (i + 0.5);
              const bx = cx - colW / 2;
              const bh = b.share_pct > 0 ? Math.max(16, Math.round((b.share_pct / maxShare) * barAreaH)) : 0;
              const [tName, tRange] = tierTitles[b.id] ?? [b.id, ''];
              return [
                bh > 0
                  ? `<rect x="${bx.toFixed(1)}" y="${(barAreaBottom - bh).toFixed(1)}" width="${colW}" height="${bh}" rx="14" fill="${tierColors[i % tierColors.length]}" />`
                  : '',
                `<text x="${cx.toFixed(1)}" y="${(barAreaBottom - bh - 16).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="30" font-weight="800" fill="${atm.textPrimary}">${b.share_pct.toFixed(1)}%</text>`,
                `<text x="${cx.toFixed(1)}" y="${barAreaBottom + 34}" text-anchor="middle" font-family="${SANS_FONT}" font-size="22" font-weight="700" fill="${atm.textPrimary}">${escapeXml(tName)}</text>`,
                `<text x="${cx.toFixed(1)}" y="${barAreaBottom + 64}" text-anchor="middle" font-family="${MONO_FONT}" font-size="19" font-weight="600" fill="${atm.textMuted}">${escapeXml(tRange)}</text>`,
              ].join('');
            }),
          ].join('');
        })()
      : `<text x="${x + w / 2}" y="${distY + distH / 2 + 12}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="24" fill="${atm.textMuted}">${escapeXml(isEn ? 'No session depth distribution yet' : '暂无会话深度分布记录')}</text>`;

    const distCard = [
      renderGlassCardRect(x, distY, w, distH, 30, atm, uid, { shadow: true }),
      `<text x="${x + 38}" y="${distY + 50}" font-family="${SANS_FONT}" font-size="22" font-weight="700" fill="${atm.textPrimary}">${isEn ? 'Session Depth Distribution' : '会话推演深度分布'}</text>`,
      `<text x="${x + w - 38}" y="${distY + 50}" text-anchor="end" font-family="${MONO_FONT}" font-size="20" font-weight="700" fill="${atm.accent}">${totalSessions.toLocaleString('en-US')} ${isEn ? 'SESSIONS' : '场会话'} · ${isEn ? `AVG ${avgTurns}` : `均 ${avgTurns} 步`}</text>`,
      distCols,
    ].join('');

    const barW = w - 76;
    let envCard = '';
    if (showSsh) {
      const ey = distY + distH + 22;
      const localW = Math.round((barW * Math.min(100, env.local_share_pct)) / 100);
      const hostCount = Math.max(1, env.ssh_host_count || 1);
      const localColor = atm.isDarkSurface ? '#60A5FA' : '#2563EB';
      const sshColor = atm.accent;
      const hostNodes = Array.from({ length: Math.min(5, hostCount) }, (_, idx) => {
        const nx = x + w - 48 - idx * 32;
        const ny = ey + 44;
        return `<circle cx="${nx}" cy="${ny}" r="9" fill="${sshColor}" fill-opacity="0.22" stroke="${sshColor}" stroke-width="1.6" /><circle cx="${nx}" cy="${ny}" r="3.5" fill="${sshColor}" />`;
      }).join('');

      const multiHostTitle = pt(annual.locale, 'insights.poster.local_vs_ssh', isEn ? 'Local & SSH Footprint' : '本机与远端足迹');
      envCard = [
        renderGlassCardRect(x, ey, w, bottomCardH, 28, atm, uid, { strong: true, shadow: true }),
        `<text x="${x + 38}" y="${ey + 48}" font-family="${MONO_FONT}" font-size="19" font-weight="700" letter-spacing="1.4" fill="${atm.textMuted}">${escapeXml(multiHostTitle.toUpperCase())}</text>`,
        hostNodes,
        `<circle cx="${x + 45}" cy="${ey + 92}" r="6" fill="${localColor}" />`,
        `<text x="${x + 60}" y="${ey + 99}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="22" font-weight="700" fill="${atm.textPrimary}">${escapeXml(isEn ? `LOCAL ${env.local_share_pct}%` : `本机 ${env.local_share_pct}%`)}</text>`,
        `<text x="${x + w - 38}" y="${ey + 99}" text-anchor="end" font-family="${MONO_FONT}" font-size="22" font-weight="700" fill="${sshColor}">${escapeXml(isEn ? `SSH ${env.ssh_share_pct}% (${hostCount} hosts)` : `SSH 远端 ${env.ssh_share_pct}%（${hostCount} 台）`)}</text>`,
        `<rect x="${x + 38}" y="${ey + 122}" width="${barW}" height="20" rx="10" fill="${sshColor}" fill-opacity="0.82" />`,
        localW > 0 ? `<rect x="${x + 38}" y="${ey + 122}" width="${localW}" height="20" rx="10" fill="${localColor}" />` : '',
      ].join('');
    } else {
      const ey = distY + distH + 22;
      const deepBuckets = dist.filter(d => d.id === 'long' || d.id === 'deep');
      const deepSessionPct = Math.round(deepBuckets.reduce((a, b) => a + b.share_pct, 0));
      envCard = [
        renderGlassCardRect(x, ey, w, bottomCardH, 28, atm, uid, { alt: true, shadow: true }),
        `<text x="${x + 38}" y="${ey + 46}" font-family="${MONO_FONT}" font-size="19" font-weight="700" letter-spacing="1.4" fill="${atm.accent}">${isEn ? 'LOCAL DEEP-WORK CADENCE' : '本机专注深潜节奏'}</text>`,
        `<text x="${x + 38}" y="${ey + 108}" font-family="${MONO_FONT}" font-size="48" font-weight="800" fill="${atm.textPrimary}">${avgTurns}<tspan dx="12" font-family="${SANS_FONT}" font-size="24" font-weight="700" fill="${atm.textSecondary}">${isEn ? 'avg steps / session' : '步平均对话深度'}</tspan></text>`,
        `<text x="${x + 38}" y="${ey + 148}" font-family="${SANS_FONT}" font-size="21" font-weight="500" fill="${atm.textSecondary}">${escapeXml(isEn ? `${deepSessionPct}% of sessions ran 21+ steps of sustained flow` : `${deepSessionPct}% 的会话超过 21 步连续推演，专注攻克复杂工程`)}</text>`,
      ].join('');
    }

    return { defs: extraDefs.join(''), body: `${marathonCard}${distCard}${envCard}` };
  }

  // --------------------------------------------------------------------------
  // Chapter 07: Milestones (Tri-Material Zero-Overlap Optical Medal Gallery + Big Plaques)
  // --------------------------------------------------------------------------
  if (slide.id === 'milestones') {
    const allMilestones = Array.isArray(data.milestones)
      ? (data.milestones as AnnualMilestone[])
      : annual.milestones;
    const featured = allMilestones.slice(0, 3);
    const extras = allMilestones.slice(3, 6);

    if (featured.length === 0) {
      const r = 116;
      const ghosts = [
        [x + Math.round(w * 0.24), y + Math.round(h * 0.44)],
        [x + Math.round(w * 0.50), y + Math.round(h * 0.44)],
        [x + Math.round(w * 0.76), y + Math.round(h * 0.44)],
      ].map(([cx, cy]) => [
        `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${atm.surface}" stroke="${atm.borderStrong}" stroke-width="2.5" stroke-dasharray="10 10" />`,
        `<text x="${cx}" cy="${cy}" y="${cy}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="42" font-weight="700" fill="${atm.textMuted}">?</text>`,
      ].join('')).join('');
      return { defs: '', body: ghosts };
    }

    // V10: Full-width symmetrical 3-column optical pedestal gallery (eliminates 60% right-side dead void!)
    const extraBarH = extras.length > 0 ? 172 : 0;
    const gapY = extras.length > 0 ? 24 : 0;
    const pedestalAreaH = Math.max(520, h - extraBarH - gapY);
    const colGap = 20;
    const count = featured.length;
    const colW = Math.floor((w - colGap * Math.max(0, count - 1)) / Math.max(1, count));
    const totalW = count * colW + Math.max(0, count - 1) * colGap;
    const startX = x + Math.round((w - totalW) / 2);
    const pedestalH = Math.min(606, pedestalAreaH);
    const pedestalY = y + Math.round((pedestalAreaH - pedestalH) / 2);
    const r = Math.min(114, Math.floor(colW * 0.37));

    const catMap: Record<string, string> = isEn
      ? { tokens: 'COMPUTE SCALE', active_days: 'CONSISTENCY', cache_saved: 'CACHE ALCHEMY', streak: 'STREAK RECORD', session_depth: 'MARATHON DEPTH', ssh: 'MULTI-HOST' }
      : { tokens: '算力吞吐', active_days: '持续出勤', cache_saved: '缓存炼金', streak: '连击耐力', session_depth: '深潜攻坚', ssh: '多端协同' };

    const resolveMilestoneContext = (m: AnnualMilestone): string => {
      if (m.category === 'tokens') {
        return isEn
          ? `Avg ${formatCompactTokens(annual.totals.daily_avg_tokens)} / active day`
          : `活跃日均 ${formatCompactTokens(annual.totals.daily_avg_tokens)} Tokens`;
      }
      if (m.category === 'streak' && annual.longest_streak_range) {
        return formatHumanDateRange(annual.longest_streak_range.start, annual.longest_streak_range.end, annual.locale);
      }
      if (m.category === 'cache_saved') {
        return isEn
          ? `${annual.totals.overall_cache_hit_pct}% cache hit · -${annual.totals.cache_save_pct}%`
          : `命中率 ${annual.totals.overall_cache_hit_pct}% · 降本 ${annual.totals.cache_save_pct}%`;
      }
      if (m.category === 'active_days') {
        const ratio = annual.coverage.covered_days > 0
          ? Math.min(100, Math.round((annual.coverage.active_days / annual.coverage.covered_days) * 100))
          : 100;
        return isEn ? `${ratio}% attendance rate` : `周期出勤率 ${ratio}%`;
      }
      return isEn ? 'Verified local ledger' : '本地账本真实记录';
    };

    const gallerySvg = featured.map((m, i) => {
      const px = startX + i * (colW + colGap);
      const cx = px + Math.round(colW / 2);
      const cy = pedestalY + 90 + r;
      const rendered = renderOpticalMedalSvg(m, cx, cy, r, `${uid}-m${i}`, atm.isDarkSurface, isEn);
      extraDefs.push(rendered.defs);

      const cleanLabel = m.label.replace(/（API 等效价）|\s*\(API-equiv\.\)/gi, '').trim();
      const titleLines = wrapVisualLines(cleanLabel, count === 3 ? (isEn ? 18 : 16) : (isEn ? 26 : 22), 2);
      const ctxNote = resolveMilestoneContext(m);
      const subFooter = m.next_gap_label || (isEn ? 'Top Tier Achieved' : '已达成最高荣誉档');
      const isMaxTier = !m.next_threshold;
      const pillW = Math.min(colW - 36, Math.max(146, Math.ceil(estimateTextWidthPx(truncateVisual(subFooter, 22), 16.5, 700) + 32)));
      const textTopY = cy + r + 48;
      const ctxY = textTopY + titleLines.length * 36 + 10;

      return [
        renderGlassCardRect(px, pedestalY, colW, pedestalH, 30, atm, uid, { strong: true, shadow: true }),
        `<text x="${cx}" y="${pedestalY + 46}" text-anchor="middle" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17" font-weight="700" letter-spacing="${isEn ? '1.4' : '0.8'}" fill="${atm.accent}">0${i + 1} · ${escapeXml(catMap[m.category] ?? m.category.toUpperCase())}</text>`,
        rendered.body,
        ...titleLines.map((ln, li) =>
          `<text x="${cx}" y="${textTopY + li * 36}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${count === 3 ? 25 : 30}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(ln)}</text>`,
        ),
        `<text x="${cx}" y="${ctxY}" text-anchor="middle" font-family="${SANS_FONT}" font-size="16" font-weight="500" fill="${atm.textMuted}">${escapeXml(truncateVisual(ctxNote, 28))}</text>`,
        `<rect x="${(cx - pillW / 2).toFixed(1)}" y="${pedestalY + pedestalH - 64}" width="${pillW}" height="38" rx="19" fill="${isMaxTier ? atm.accentSoft : atm.surfaceAlt}" stroke="${atm.border}" />`,
        `<text x="${cx}" y="${pedestalY + pedestalH - 45}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" font-weight="700" fill="${isMaxTier ? atm.accent : atm.textSecondary}">${escapeXml(truncateVisual(subFooter, 22))}</text>`,
      ].join('');
    }).join('');

    let extrasSvg = '';
    if (extras.length > 0) {
      const exY = pedestalY + pedestalH + gapY;
      const exGap = 18;
      const exW = Math.floor((w - exGap * (extras.length - 1)) / extras.length);
      extrasSvg = extras.map((ex, idx) => {
        const exX = x + idx * (exW + exGap);
        const cleanEx = ex.label.replace(/（API 等效价）|\s*\(API-equiv\.\)/gi, '').trim();
        const exSub = ex.next_gap_label || (isEn ? 'Verified local milestone' : '本地账本真实点亮');
        const exTitleMax = extras.length === 1 ? 36 : (extras.length === 2 ? 26 : 24);
        const exTitleSize = extras.length >= 3 ? (visualWidthOf(cleanEx) > 20 ? 19.5 : 21) : 24;
        const exSubMax = extras.length === 1 ? 42 : (extras.length === 2 ? 30 : 26);
        return [
          renderGlassCardRect(exX, exY, exW, extraBarH, 26, atm, uid, { alt: true, shadow: true }),
          `<text x="${exX + 26}" y="${exY + 42}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16" font-weight="700" letter-spacing="${isEn ? '1.1' : '0.6'}" fill="${atm.accent}">✦ 0${featured.length + idx + 1} · ${escapeXml(catMap[ex.category] ?? ex.category.toUpperCase())}</text>`,
          `<text x="${exX + 26}" y="${exY + 90}" font-family="${SANS_FONT}" font-size="${exTitleSize}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(truncateVisual(cleanEx, exTitleMax))}</text>`,
          `<text x="${exX + 26}" y="${exY + extraBarH - 24}" font-family="${SANS_FONT}" font-size="16" font-weight="600" fill="${atm.textSecondary}">${escapeXml(truncateVisual(exSub, exSubMax))}</text>`,
        ].join('');
      }).join('');
    }

    return { defs: extraDefs.join(''), body: `${gallerySvg}${extrasSvg}` };
  }

  // --------------------------------------------------------------------------
  // Chapter 08: Developer Passport (Streamlined 4-Layer Editorial Bento — Zero Micro-Text!)
  // --------------------------------------------------------------------------
  const topModelName = typeof data.top_model_name === 'string' && data.top_model_name ? data.top_model_name : '—';
  const topModelShare = typeof data.top_model_share_pct === 'number' ? `${data.top_model_share_pct}%` : '';
  const hourly = Array.isArray(data.hourly_requests)
    ? (data.hourly_requests as number[])
    : new Array<number>(24).fill(0);
  const maxHr = Math.max(1, ...hourly);
  const topModelColor = resolveModelFamilyColor(topModelName, 0, atm.isDarkSurface);

  // Layer 1: Composable Identity Pills — prioritize rare contextual modifiers & secondary archetype, then traits
  const modifiers = Array.isArray(annual.profile.modifiers) ? annual.profile.modifiers : [];
  const secondaryTitle = resolveSecondaryArchetypeTitle(annual);
  const pillEntries: Array<{ text: string; highlight: boolean }> = [];
  for (const mod of modifiers.slice(0, 2)) {
    if (mod?.label) pillEntries.push({ text: `✦ ${mod.label}`, highlight: true });
  }
  if (secondaryTitle && pillEntries.length < 3) {
    pillEntries.push({
      text: isEn ? `Dual · ${secondaryTitle}` : `兼修 · ${secondaryTitle}`,
      highlight: true,
    });
  }
  for (const tr of annual.profile.traits) {
    if (pillEntries.length >= 3) break;
    pillEntries.push({ text: tr, highlight: false });
  }
  let pillX = x;
  const pillY = y;
  const traitPills = pillEntries.map(entry => {
    const label = truncateVisual(entry.text, 22);
    const pw = Math.min(340, Math.ceil(estimateTextWidthPx(label, 19.5, 700) + 42));
    if (pillX + pw > x + w) return '';
    const s = [
      `<rect x="${pillX}" y="${pillY}" width="${pw}" height="46" rx="23" fill="${entry.highlight ? atm.accentSoft : atm.surface}" stroke="${entry.highlight ? atm.accent : atm.border}" stroke-opacity="${entry.highlight ? '0.45' : '1'}" />`,
      `<text x="${pillX + pw / 2}" y="${pillY + 23}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="19.5" font-weight="700" fill="${entry.highlight ? atm.accent : atm.textSecondary}">${escapeXml(label)}</text>`,
    ].join('');
    pillX += pw + 12;
    return s;
  }).join('');

  // Bottom anchored crisp 152px 24h Rhythm Strip + Enlarged Zero-PII MRZ Line (no duplicate mini medal cabinet)
  const mrzH = 34;
  const stripBoxH = 152;
  const mrzY = y + h - 8;
  const stripBoxY = mrzY - mrzH - stripBoxH;

  // Layer 2: Strict Equal-Width 2-Column Editorial Bento Grid (aligned vertical center gutter across all 3 rows!)
  const bentoTop = y + 66;
  const bentoAvailH = stripBoxY - bentoTop - 20;
  const gap = 18;
  const row1H = Math.min(232, Math.round(bentoAvailH * 0.39));
  const row2TotalH = Math.max(240, bentoAvailH - row1H - gap);
  const subRowH = Math.floor((row2TotalH - gap) / 2);

  const halfW = Math.floor((w - gap) / 2);
  const rightHeroX = x + halfW + gap;

  const row1Svg = [
    renderGlassCardRect(x, bentoTop, halfW, row1H, 28, atm, uid, { alt: atm.isDarkSurface, strong: true, shadow: true }),
    `<text x="${x + 30}" y="${bentoTop + 44}" font-family="${SANS_FONT}" font-size="20" font-weight="700" fill="${atm.accent}">${isEn ? 'Total Tokens' : '年度总算力吞吐'}</text>`,
    `<text x="${x + 30}" y="${bentoTop + Math.round(row1H * 0.56)}" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${formatCompactTokens(annual.totals.total_tokens).length > 6 ? 62 : 70}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(formatCompactTokens(annual.totals.total_tokens))}</text>`,
    `<text x="${x + 30}" y="${bentoTop + row1H - 28}" font-family="${SANS_FONT}" font-size="20" font-weight="600" fill="${atm.textSecondary}">${escapeXml(isEn ? `${annual.coverage.active_days} days · ${annual.totals.total_requests.toLocaleString('en-US')} calls` : `${annual.coverage.active_days} 活跃日 · ${annual.totals.total_requests.toLocaleString('en-US')} 次调用`)}</text>`,

    renderGlassCardRect(rightHeroX, bentoTop, halfW, row1H, 28, atm, uid, { strong: true, shadow: true }),
    `<text x="${rightHeroX + 30}" y="${bentoTop + 44}" font-family="${SANS_FONT}" font-size="20" font-weight="700" fill="${atm.textSecondary}">${isEn ? 'Primary Engine' : '年度本命引擎'}</text>`,
    renderModelFamilyGlyph(topModelName, rightHeroX + halfW - 44, bentoTop + 44, 22, topModelColor, atm.isDarkSurface),
    renderPrimaryModelHeroText({
      displayName: topModelName,
      x: rightHeroX + 30,
      centerY: bentoTop + Math.round(row1H * 0.56),
      maxWidthUnits: 16,
      atm,
      large: true,
    }),
    `<text x="${rightHeroX + 30}" y="${bentoTop + row1H - 28}" font-family="${MONO_FONT}" font-size="21" font-weight="700" fill="${atm.accent}">${escapeXml(topModelShare ? (isEn ? `${topModelShare} Token Share` : `Token 份额 ${topModelShare}`) : '—')}</text>`,
  ].join('');

  // Row 2: 2x2 Balanced High-Contrast Passport Tiles (strictly shares halfW + rightHeroX!)
  const streakHl = annual.profile.highlights.find(hl => hl.id === 'longest_streak')?.value;
  const streakDaysVal = streakHl ? `${streakHl}${isEn ? 'd' : ' 天'}` : '0';
  const row2Y = bentoTop + row1H + gap;
  const passportUnpriced = annual.totals.pricing_coverage === 'unpriced' || annual.totals.pricing_coverage === 'empty';
  const passportPartial = annual.totals.pricing_coverage === 'partial';
  const passportPricedPct = Math.round(annual.totals.priced_token_pct ?? 0);
  const passportUnpricedLabel = pt(annual.locale, 'insights.compute_value.unpriced', isEn ? 'Unpriced' : '未计价');
  const totalGrossUsd = annual.totals.total_gross_usd;
  const passportSavePct = annual.totals.cache_save_pct;
  const passportSaveTag = passportSavePct > 0
    ? `-${Math.round(passportSavePct)}%`
    : passportSavePct < 0
      ? `+${Math.round(Math.abs(passportSavePct))}%`
      : '0%';
  const passportNetPremium = !passportUnpriced && annual.totals.total_cache_saved_usd < 0;
  const quadTiles: Array<[string, string, string, boolean]> = [
    [
      passportNetPremium
        ? (isEn ? 'Cache Write Premium' : '缓存净溢价')
        : (isEn ? 'Cache Saved' : '缓存省下'),
      passportUnpriced
        ? passportUnpricedLabel
        : passportNetPremium
          ? `+${formatPosterUsd(Math.abs(annual.totals.total_cache_saved_usd))}`
          : formatPosterUsd(annual.totals.total_cache_saved_usd),
      passportUnpriced
        ? (isEn ? `${annual.totals.overall_cache_hit_pct}% cache hit` : `缓存命中 ${annual.totals.overall_cache_hit_pct}%`)
        : passportPartial
          ? (isEn
              ? `${passportPricedPct}% priced · ${annual.totals.overall_cache_hit_pct}% hit · ${passportSaveTag}`
              : `已计价 ${passportPricedPct}% · 命中 ${annual.totals.overall_cache_hit_pct}%`)
          : (isEn
              ? `API-equiv. · ${annual.totals.overall_cache_hit_pct}% hit · ${passportSaveTag}`
              : `API 等效价 · 命中 ${annual.totals.overall_cache_hit_pct}%`),
      !passportNetPremium,
    ],
    [
      isEn ? 'After Cache (Equiv.)' : '缓存后等效',
      passportUnpriced ? passportUnpricedLabel : formatPosterUsd(annual.totals.total_usd),
      passportUnpriced
        ? (isEn ? 'Public rates unavailable' : '暂无公开费率')
        : passportPartial
          ? (isEn ? `Priced coverage ${passportPricedPct}%` : `已计价覆盖 ${passportPricedPct}% Token`)
          : (totalGrossUsd > annual.totals.total_usd
              ? (isEn ? `Before cache ${formatPosterUsd(totalGrossUsd)}` : `缓存前原价 ${formatPosterUsd(totalGrossUsd)}`)
              : (isEn ? 'Public API list rates' : '按公开 API 费率估算')),
      false,
    ],
    [
      isEn ? 'Longest Streak' : '最长连续编码',
      streakDaysVal,
      isEn
        ? `${annual.milestones.length} annual ${annual.milestones.length === 1 ? 'medal' : 'medals'} unlocked`
        : `点亮 ${annual.milestones.length} 枚年度勋章`,
      false,
    ],
    [
      // 以真实输出 Token + 严谨文献尺度类比替代容易高估的等效代码行数
      isEn ? 'Output Tokens' : '输出生成',
      formatCompactTokens(annual.totals.total_output_tokens),
      formatIntuitiveOutputScale(annual.totals.total_output_tokens, isEn)
        || (annual.totals.total_requests > 0
          ? (isEn
              ? `${Math.round(annual.totals.total_output_tokens / annual.totals.total_requests).toLocaleString('en-US')} per call on average`
              : `平均每次 ${Math.round(annual.totals.total_output_tokens / annual.totals.total_requests).toLocaleString('en-US')} Token`)
          : '—'),
      false,
    ],
  ];

  const row2Svg = quadTiles.map(([k, v, sub, highlight], i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const tx = x + col * (halfW + gap);
    const ty = row2Y + row * (subRowH + gap);
    return [
      renderGlassCardRect(tx, ty, halfW, subRowH, 26, atm, uid, { shadow: true }),
      `<text x="${tx + 30}" y="${ty + 42}" font-family="${SANS_FONT}" font-size="20" font-weight="700" fill="${atm.textSecondary}">${escapeXml(truncateVisual(k, isEn ? 28 : 20))}</text>`,
      `<text x="${tx + 30}" y="${ty + Math.round(subRowH * 0.56)}" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${v.length > 9 ? 44 : 54}" font-weight="800" fill="${highlight ? atm.accentAlt : atm.textPrimary}">${escapeXml(v)}</text>`,
      `<text x="${tx + 30}" y="${ty + subRowH - 24}" font-family="${SANS_FONT}" font-size="18.5" font-weight="500" fill="${atm.textMuted}">${escapeXml(truncateVisual(sub, isEn ? 34 : 26))}</text>`,
    ].join('');
  }).join('');

  // Layer 3: 5-Axis Engineering Spectrum (activates usage-insights 5D dimensions without repeating Slide 05 rhythm;
  // gracefully falls back to 24h rhythm strip when dimensions are absent)
  const dims = (Array.isArray(annual.profile.dimensions) ? annual.profile.dimensions : []).slice(0, 5);
  let bottomBandBox = '';
  if (dims.length >= 3) {
    const dimPadX = 32;
    const dimGap = 14;
    const dimColW = Math.floor((w - dimPadX * 2 - dimGap * (dims.length - 1)) / dims.length);
    const dimItems = dims.map((d, idx) => {
      const dx = x + dimPadX + idx * (dimColW + dimGap);
      const score = Math.max(0, Math.min(100, Math.round(d.score_pct || 0)));
      const barY = stripBoxY + 96;
      const fillW = score > 0 ? Math.max(10, Math.round((dimColW * score) / 100)) : 0;
      const isTop = score === Math.max(...dims.map(it => Math.round(it.score_pct || 0))) && score > 0;
      return [
        `<text x="${dx}" y="${stripBoxY + 78}" font-family="${SANS_FONT}" font-size="16" font-weight="600" fill="${atm.textSecondary}">${escapeXml(truncateVisual(d.label, isEn ? 14 : 10))}</text>`,
        `<text x="${dx + dimColW}" y="${stripBoxY + 78}" text-anchor="end" font-family="${MONO_FONT}" font-size="17" font-weight="800" fill="${isTop ? atm.accent : atm.textPrimary}">${score}</text>`,
        `<rect x="${dx}" y="${barY}" width="${dimColW}" height="10" rx="5" fill="${atm.track}" />`,
        fillW > 0 ? `<rect x="${dx}" y="${barY}" width="${fillW}" height="10" rx="5" fill="${isTop ? atm.accent : atm.accentAlt}" opacity="${isTop ? '1' : '0.72'}" />` : '',
      ].join('');
    }).join('');
    bottomBandBox = [
      renderGlassCardRect(x, stripBoxY, w, stripBoxH, 26, atm, uid, { shadow: true }),
      `<text x="${x + dimPadX}" y="${stripBoxY + 38}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18.5" font-weight="700" letter-spacing="${isEn ? '1.4' : '0.6'}" fill="${atm.accent}">${isEn ? '5-AXIS ENGINEERING SPECTRUM' : '五维工程能力光谱'}</text>`,
      `<text x="${x + w - dimPadX}" y="${stripBoxY + 38}" text-anchor="end" font-family="${MONO_FONT}" font-size="18" font-weight="700" fill="${atm.textMuted}">${escapeXml(String(data.peak_hour_window ?? '—'))}</text>`,
      dimItems,
      `<text x="${x + dimPadX}" y="${stripBoxY + stripBoxH - 16}" font-family="${SANS_FONT}" font-size="14.5" font-weight="500" fill="${atm.textMuted}">${escapeXml(isEn ? 'Derived strictly from your local annual ledger · 0–100 normalized' : '完全由本地年度账本行为量化归一化 · 0–100 工程指数')}</text>`,
    ].join('');
  } else {
    const stripX = x + 34;
    const stripW = w - 68;
    const barAreaTop = stripBoxY + 54;
    const barAreaH = 56;
    const bGap = 8;
    const bW = Math.floor((stripW - bGap * 23) / 24);
    const peakHour = typeof data.peak_hour === 'number' ? data.peak_hour : null;
    const hourBars = hourly.map((val, hr) => {
      const bh = val > 0 ? Math.max(10, Math.round((val / maxHr) * barAreaH)) : 6;
      const bx = stripX + hr * (bW + bGap);
      const by = barAreaTop + barAreaH - bh;
      const isPeak = peakHour !== null ? hr === peakHour && val > 0 : (val === maxHr && val > 0);
      return `<rect x="${bx}" y="${by}" width="${bW}" height="${bh}" rx="5" fill="${isPeak ? atm.accent : atm.textSecondary}" opacity="${val > 0 ? (isPeak ? '1' : '0.46') : '0.16'}" />`;
    }).join('');
    const hourTicks = [0, 6, 12, 18, 23].map(hr => {
      const tx = stripX + hr * (bW + bGap) + bW / 2;
      return `<text x="${tx.toFixed(1)}" y="${stripBoxY + stripBoxH - 14}" text-anchor="middle" font-family="${MONO_FONT}" font-size="18" font-weight="600" fill="${atm.textMuted}">${String(hr).padStart(2, '0')}</text>`;
    }).join('');
    bottomBandBox = [
      renderGlassCardRect(x, stripBoxY, w, stripBoxH, 26, atm, uid, { shadow: true }),
      `<text x="${stripX}" y="${stripBoxY + 38}" font-family="${SANS_FONT}" font-size="20" font-weight="700" fill="${atm.textSecondary}">${isEn ? '24h Coding Rhythm' : '24 小时编码节律'}</text>`,
      `<text x="${x + w - 34}" y="${stripBoxY + 38}" text-anchor="end" font-family="${MONO_FONT}" font-size="20" font-weight="800" fill="${atm.accent}">${escapeXml(String(data.peak_hour_window ?? '—'))}</text>`,
      hourBars,
      hourTicks,
    ].join('');
  }

  // Layer 4: Enlarged Zero-PII Geek Passport MRZ Line
  const mrzCode = buildPassportMrzCode(annual, false);
  const mrzSvg = `<text x="${x + w / 2}" y="${mrzY}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16" font-weight="700" letter-spacing="1.4" fill="${atm.textMuted}" opacity="0.80">${escapeXml(mrzCode)}</text>`;

  return { defs: extraDefs.join(''), body: `${traitPills}${row1Svg}${row2Svg}${bottomBandBox}${mrzSvg}` };
}

/**
 * 渲染任意单章高定年度海报（支持 3:4 1080×1440、4:5 1080×1350、9:16 1080×1920 杂志级字阶画册）。
 */
export function renderAnnualSlidePosterSvg(
  annual: AnnualReport,
  slideId: AnnualSlideId,
  options: PosterRenderOptions & { pageBadge?: string } = {},
): PosterRenderResult {
  const aspect: PosterAspect = options.aspect === '9:16' ? '9:16' : (options.aspect === '4:5' ? '4:5' : '3:4');
  const width = 1080;
  const height = aspect === '9:16' ? 1920 : (aspect === '4:5' ? 1350 : 1440);
  const padX = 60;
  const innerW = width - padX * 2;
  const slide = annual.slides.find(s => s.id === slideId) ?? annual.slides[0]!;
  const isProfile = slide.id === 'dev_profile';
  // Gravity Replay 4.0: Slide 8 uses the developer's signature archetype atmosphere & optical totem
  const atm = isProfile && annual.has_data
    ? getArchetypeAtmosphere(annual.profile.archetype_id, options.theme)
    : getSlideAtmosphere(slide.id, options.theme);
  const nickname = sanitizePosterNickname(options.nickname);
  const isEn = annual.locale === 'en';

  const uid = `${slide.id}-c-${atm.isDarkSurface ? 'd' : 'l'}`;

  const mastheadY = aspect === '9:16' ? 92 : 64;
  const eyebrowY = aspect === '9:16' ? 164 : 128;
  const titleText = isProfile
    ? (annual.has_data ? annual.profile.archetype_title : (isEn ? 'Annual Summary' : '年度总览卡'))
    : slide.title;
  const proseText = isProfile
    ? (annual.has_data ? annual.profile.archetype_tagline : slide.caption)
    : slide.caption;

  const proseUnits = visualWidthOf(proseText);
  // Reserve clean right lane for the Archetype Optical Totem on Slide 8 across both ZH & EN (fixes V11)
  const proseMaxUnits = isProfile
    ? (isEn ? 46 : 44)
    : (isEn ? 76 : 76);
  const proseLines = wrapVisualLines(proseText, proseMaxUnits, 2);
  const proseFontSize = proseLines.length === 1
    ? (proseUnits > 64 ? 25 : (proseUnits > 52 ? 27 : 29))
    : (proseUnits > 68 ? 24 : 26);
  const proseLineH = proseLines.length === 1 ? 36 : 36;

  const baseTitleFontSize = isProfile ? 62 : 62;
  const titleUnits = visualWidthOf(titleText);
  const maxTitleUnits = isProfile ? 20 : 22;
  const titleFontSize = titleUnits > maxTitleUnits
    ? Math.max(40, Math.round(baseTitleFontSize * (maxTitleUnits / Math.min(34, titleUnits))))
    : baseTitleFontSize;
  const renderedTitle = truncateVisual(titleText, isProfile ? 28 : 34);
  const yearLabel = annual.year ? String(annual.year) : (annual.is_rolling_365 ? '365D' : 'ALL');
  const totemRendered = isProfile && annual.has_data
    ? renderArchetypeTotemSvg({
        archetypeId: annual.profile.archetype_id,
        cx: width - padX - 66,
        cy: eyebrowY + 62,
        radius: 62,
        atm,
        uid: `${uid}-totem`,
        dimensions: annual.profile.dimensions,
        withOrbitalBackdrop: true,
      })
    : { defs: '', body: '' };

  const eyebrowRendered = isEn ? slide.eyebrow.toUpperCase() : slide.eyebrow;
  const headerSvg = [
    totemRendered.body,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="21" font-weight="700" letter-spacing="${isEn ? '2' : '0.8'}" fill="${atm.accent}">${escapeXml(eyebrowRendered)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 70}" font-family="${SANS_FONT}" font-size="${titleFontSize}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(renderedTitle)}</text>`,
    ...proseLines.map((ln, idx) =>
      `<text x="${padX}" y="${eyebrowY + 118 + idx * proseLineH}" font-family="${SANS_FONT}" font-size="${proseFontSize}" font-weight="500" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
  ].join('');

  // Tight, harmonious Apple editorial rhythm (extra breathing room below 2-line EN subtitles)
  const visualTop = eyebrowY + 118 + (proseLines.length - 1) * proseLineH + (proseLines.length > 1 ? 36 : 30);
  const footerY = height - (aspect === '9:16' ? 124 : 102);
  const visualH = Math.max(580, footerY - visualTop - 22);

  const visual = renderAnnualSlideVisual(
    annual,
    slide,
    atm,
    { x: padX, y: visualTop, w: innerW, h: visualH },
    uid,
    aspect,
  );

  // V07: Default QR only on closing chapter (dev_profile), honoring explicit showQrCode / qrOnAllPages override
  const slideShowQr = options.qrOnAllPages === true
    || options.showQrCode === true
    || (options.showQrCode !== false && slide.id === 'dev_profile');

  const body = [
    renderEditorialMasthead({
      width,
      padX,
      y: mastheadY,
      tag: resolveReplayMastheadLabel(annual),
      slideIndex: slide.index,
      totalSlides: annual.slides.length,
      nickname,
      atm,
      uid,
    }),
    headerSvg,
    visual.body,
    renderColophonFooter({
      width,
      y: footerY,
      padX,
      atm,
      locale: annual.locale,
      showQrCode: slideShowQr,
      yearLabel,
      uid,
      pageBadge: options.pageBadge,
    }),
  ].join('');

  const slug = resolveAnnualFilenameSlug(annual);
  const withTexture = slide.id === 'cover' || slide.id === 'milestones';
  const combinedDefs = `${totemRendered.defs}${visual.defs}`;
  return {
    kind: 'annual_slide',
    width,
    height,
    svg: renderAtmosphereShell(width, height, atm, uid, body, combinedDefs, withTexture),
    suggestedFilename: `gravitybox-replay-${slug}-${slide.id}.png`,
  };
}

/**
 * 专属 9:16 竖屏年度分享卡（1080×1920，独立构图而非第 8 页复用，适配微信朋友圈 / 小红书 / Instagram Story）。
 * 也可通过 `aspect: '3:4'` 回退渲染为 3:4 总览卡。
 */
export function renderAnnualSummaryPosterSvg(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  if (options.aspect === '3:4' || options.aspect === '4:5') {
    const rendered = renderAnnualSlidePosterSvg(annual, 'dev_profile', {
      ...options,
      aspect: options.aspect,
    });
    return {
      ...rendered,
      kind: 'annual_summary',
      suggestedFilename: `gravitybox-annual-${resolveAnnualFilenameSlug(annual)}-passport.png`,
    };
  }

  const width = 1080;
  const height = 1920;
  const padX = 64;
  const innerW = width - padX * 2;
  const atm = annual.has_data
    ? getArchetypeAtmosphere(annual.profile.archetype_id, options.theme)
    : getSlideAtmosphere('dev_profile', options.theme);
  const nickname = sanitizePosterNickname(options.nickname);
  const isEn = annual.locale === 'en';
  const uid = `summary-916-${atm.isDarkSurface ? 'd' : 'l'}`;
  const slug = resolveAnnualFilenameSlug(annual);
  const extraDefs: string[] = [];

  if (!annual.has_data) {
    const rendered = renderAnnualSlidePosterSvg(annual, 'dev_profile', { ...options, aspect: '9:16' });
    return {
      ...rendered,
      kind: 'annual_summary',
      suggestedFilename: `gravitybox-annual-${slug}-share-9x16.png`,
    };
  }

  const profileSlide = annual.slides.find(s => s.id === 'dev_profile');
  const rhythmSlideForShare = annual.slides.find(s => s.id === 'coding_rhythm');
  const sessionSlideForShare = annual.slides.find(s => s.id === 'session_depth');
  const computeSlideForShare = annual.slides.find(s => s.id === 'compute_value');
  const rhythmChronotypeId = typeof (rhythmSlideForShare?.data as Record<string, unknown> | undefined)?.chronotype_id === 'string'
    ? String((rhythmSlideForShare?.data as Record<string, unknown>).chronotype_id)
    : null;
  const pData = (profileSlide?.data ?? {}) as Record<string, unknown>;
  const sData = (sessionSlideForShare?.data ?? {}) as Record<string, unknown>;
  const cData = (computeSlideForShare?.data ?? {}) as Record<string, unknown>;
  const topModelName = typeof pData.top_model_name === 'string' && pData.top_model_name ? pData.top_model_name : '—';
  const topModelShare = typeof pData.top_model_share_pct === 'number' ? `${pData.top_model_share_pct.toFixed(1)}%` : '';
  const peakWindow = typeof pData.peak_hour_window === 'string' ? pData.peak_hour_window : '—';
  const peakHour = typeof pData.peak_hour === 'number' ? pData.peak_hour : null;
  const streakDays = annual.longest_streak_range?.days ?? Number(annual.profile.highlights.find(h => h.id === 'longest_streak')?.value ?? 0);
  const yoy = annual.yoy_comparison;
  const topModelColor = resolveModelFamilyColor(topModelName, 0, atm.isDarkSurface);

  // Safe top masthead (9:16 Story safe margin) + Enlarged Archetype Hero & Composable Modifier Chips
  const mastheadY = 86;
  const eyebrowY = 160;
  const eyebrowTxt = pt(
    annual.locale,
    'insights.poster.share_card_eyebrow',
    isEn ? `${annual.period_label} DEVELOPER PASSPORT` : `${annual.period_label} 开发者年度护照`,
    { period: annual.period_label },
  );
  const shareModifiers = Array.isArray(annual.profile.modifiers) ? annual.profile.modifiers : [];
  const shareSecondary = resolveSecondaryArchetypeTitle(annual);
  const shareBadgeParts: string[] = [];
  for (const mod of shareModifiers.slice(0, 2)) {
    if (mod?.label) shareBadgeParts.push(mod.label);
  }
  if (shareSecondary && shareBadgeParts.length < 2) {
    shareBadgeParts.push(isEn ? `Dual: ${shareSecondary}` : `兼修 · ${shareSecondary}`);
  }
  const titleText = truncateVisual(annual.profile.archetype_title, 26);
  const titleUnits = visualWidthOf(titleText);
  const titleFontSize = titleUnits > 17 ? Math.max(48, Math.round(76 * (17 / Math.min(30, titleUnits)))) : 76;
  const taglineLines = wrapVisualLines(annual.profile.archetype_tagline, isEn ? 44 : 42, 2);

  const shareTotem = renderArchetypeTotemSvg({
    archetypeId: annual.profile.archetype_id,
    cx: width - padX - 72,
    cy: eyebrowY + 74,
    radius: 68,
    atm,
    uid: `${uid}-totem`,
    dimensions: annual.profile.dimensions,
    withOrbitalBackdrop: true,
  });
  extraDefs.push(shareTotem.defs);

  const hasShareChips = shareBadgeParts.length > 0;
  let shareChipX = padX;
  const shareChipY = eyebrowY + 104;
  const shareChipsSvg = hasShareChips
    ? shareBadgeParts.map(lbl => {
        const txt = `✦ ${truncateVisual(lbl, 20)}`;
        const cw = Math.min(330, Math.ceil(estimateTextWidthPx(txt, 17.5, 700, isEn) + 34));
        if (shareChipX + cw > width - padX - 156) return '';
        const chip = [
          `<rect x="${shareChipX}" y="${shareChipY}" width="${cw}" height="34" rx="17" fill="${atm.accentSoft}" stroke="${atm.accent}" stroke-opacity="0.40" stroke-width="1.1" />`,
          `<text x="${shareChipX + cw / 2}" y="${shareChipY + 17}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="17.5" font-weight="700" fill="${atm.accent}">${escapeXml(txt)}</text>`,
        ].join('');
        shareChipX += cw + 10;
        return chip;
      }).join('')
    : '';
  const taglineStartY = hasShareChips ? shareChipY + 62 : eyebrowY + 126;

  const headerSvg = [
    shareTotem.body,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="21" font-weight="700" letter-spacing="${isEn ? '2' : '0.8'}" fill="${atm.accent}">${escapeXml(isEn ? eyebrowTxt.toUpperCase() : eyebrowTxt)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 78}" font-family="${SANS_FONT}" font-size="${titleFontSize}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(titleText)}</text>`,
    shareChipsSvg,
    ...taglineLines.map((ln, idx) =>
      `<text x="${padX}" y="${taglineStartY + idx * 36}" font-family="${SANS_FONT}" font-size="25" font-weight="500" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
  ].join('');

  // Hero Token Odometer Slab + Intuitive Output Scale (enlarged 3-second thumbnail anchor)
  let curY = taglineStartY + (taglineLines.length - 1) * 36 + 34;
  const heroH = 328;
  const odo = renderMechanicalOdometer({
    valStr: formatCompactTokens(annual.totals.total_tokens),
    x: padX + 34,
    y: curY + 78,
    w: innerW - 68,
    h: 168,
    atm,
    uid: `${uid}-odo`,
  });
  extraDefs.push(odo.defs);

  let yoyPillSvg = '';
  if (yoy && typeof yoy.tokens_delta_pct === 'number') {
    const txt = formatYoYDeltaBadge(yoy, isEn);
    const pw = Math.max(150, Math.ceil(estimateTextWidthPx(txt, 18, 700, isEn) + 32));
    const isUp = yoy.tokens_delta_pct >= 0;
    yoyPillSvg = [
      `<rect x="${padX + innerW - 36 - pw}" y="${curY + 22}" width="${pw}" height="36" rx="18" fill="${isUp ? (atm.isDarkSurface ? 'rgba(52,211,153,0.18)' : 'rgba(5,150,105,0.12)') : atm.accentSoft}" />`,
      `<text x="${padX + innerW - 36 - pw / 2}" y="${curY + 40}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" fill="${isUp ? (atm.isDarkSurface ? '#34D399' : '#047857') : atm.accent}">${escapeXml(txt)}</text>`,
    ].join('');
  }
  const outScale = formatIntuitiveOutputScale(annual.totals.total_output_tokens, isEn);
  const heroFooterLine = isEn
    ? `${annual.coverage.active_days} Active Days  ·  ${annual.totals.total_requests.toLocaleString('en-US')} Calls  ·  ${formatCompactTokens(annual.totals.total_output_tokens)} Out${outScale ? ` (${outScale.replace('technical books', 'books')})` : ''}`
    : `${annual.coverage.active_days} 个活跃日  ·  ${annual.totals.total_requests.toLocaleString('en-US')} 次对话  ·  输出 ${formatCompactTokens(annual.totals.total_output_tokens)}${outScale ? `（${outScale.replace('约等于 ', '≈ ')}）` : ''}`;
  const heroSlab = [
    renderGlassCardRect(padX, curY, innerW, heroH, 30, atm, uid, { alt: atm.isDarkSurface, strong: true, shadow: true }),
    `<text x="${padX + 36}" y="${curY + 46}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="19.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '0.6'}" fill="${atm.accent}">${isEn ? 'TOTAL TOKENS PROCESSED' : '年度总算力吞吐'}</text>`,
    yoyPillSvg,
    odo.body,
    `<text x="${padX + innerW / 2}" y="${curY + heroH - 28}" text-anchor="middle" font-family="${SANS_FONT}" font-size="19" font-weight="600" fill="${atm.textSecondary}">${escapeXml(truncateVisual(heroFooterLine, isEn ? 84 : 78))}</text>`,
  ].join('');
  curY += heroH + 22;

  // 2x2 Curated Highlight Bento (enlarged typography + two-line brand/model hero tile)
  const gap = 18;
  const tileW = Math.floor((innerW - gap) / 2);
  const tileH = 216;
  const shareIsUnpriced = annual.totals.pricing_coverage === 'unpriced' || annual.totals.pricing_coverage === 'empty';
  const shareIsPartial = annual.totals.pricing_coverage === 'partial';
  const sharePricedPct = Math.round(annual.totals.priced_token_pct ?? 0);
  const shareNetPremium = !shareIsUnpriced && annual.totals.total_cache_saved_usd < 0;
  const savedColor = shareNetPremium
    ? atm.textPrimary
    : (atm.isDarkSurface ? atm.accentAlt : '#047857');
  const tiles: Array<{ label: string; value: string; sub: string; accent?: string; glyph?: string; isModel?: boolean }> = [
    {
      label: isEn ? 'Primary Engine' : '年度本命引擎',
      value: topModelName,
      sub: topModelShare ? (isEn ? `${topModelShare} Token Share` : `Token 份额 ${topModelShare}`) : '—',
      accent: atm.accent,
      glyph: renderModelFamilyGlyph(topModelName, padX + tileW - 42, curY + 44, 22, topModelColor, atm.isDarkSurface),
      isModel: true,
    },
    {
      label: shareNetPremium
        ? (isEn ? 'Cache Write Premium' : '缓存净溢价')
        : (isEn ? 'Cache Saved' : '缓存省下'),
      value: shareIsUnpriced
        ? pt(annual.locale, 'insights.compute_value.unpriced', isEn ? 'Unpriced' : '未计价')
        : shareNetPremium
          ? `+${formatPosterUsd(Math.abs(annual.totals.total_cache_saved_usd))}`
          : formatPosterUsd(annual.totals.total_cache_saved_usd),
      sub: shareIsUnpriced
        ? (isEn ? `${annual.totals.overall_cache_hit_pct}% cache hit` : `缓存命中 ${annual.totals.overall_cache_hit_pct}%`)
        : shareIsPartial
          ? (isEn ? `${sharePricedPct}% priced · ${annual.totals.overall_cache_hit_pct}% hit` : `已计价 ${sharePricedPct}% · 命中 ${annual.totals.overall_cache_hit_pct}%`)
          : (isEn ? `API-equiv. · ${annual.totals.overall_cache_hit_pct}% hit` : `API 等效价 · 命中 ${annual.totals.overall_cache_hit_pct}%`),
      accent: savedColor,
    },
    {
      label: isEn ? 'Longest Streak' : '最长连续活跃',
      value: `${streakDays}${isEn ? 'd' : ' 天'}`,
      sub: annual.longest_streak_range
        ? formatHumanDateRange(annual.longest_streak_range.start, annual.longest_streak_range.end, annual.locale)
        : (isEn
            ? `${annual.milestones.length} ${annual.milestones.length === 1 ? 'medal' : 'medals'} unlocked`
            : `点亮 ${annual.milestones.length} 枚年度勋章`),
    },
    {
      label: isEn ? 'Peak Coding Hour' : '黄金编码时段',
      value: peakWindow,
      sub: classifyRhythmPersona(peakHour, isEn, rhythmChronotypeId),
    },
  ];
  const bentoSvg = tiles.map((item, i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const tx = padX + col * (tileW + gap);
    const ty = curY + row * (tileH + gap);
    const vFont = item.value.length > 8 ? 42 : 56;
    const valueSvg = item.isModel
      ? renderPrimaryModelHeroText({
          displayName: item.value,
          x: tx + 30,
          centerY: ty + Math.round(tileH * 0.55),
          maxWidthUnits: 15,
          atm,
          large: true,
        })
      : `<text x="${tx + 30}" y="${ty + Math.round(tileH * 0.55)}" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${vFont}" font-weight="800" fill="${item.accent ?? atm.textPrimary}">${escapeXml(item.value)}</text>`;
    return [
      renderGlassCardRect(tx, ty, tileW, tileH, 28, atm, uid, { strong: i < 2, shadow: true }),
      `<text x="${tx + 30}" y="${ty + 44}" font-family="${SANS_FONT}" font-size="20" font-weight="700" fill="${atm.textSecondary}">${escapeXml(item.label)}</text>`,
      item.glyph ?? '',
      valueSvg,
      `<text x="${tx + 30}" y="${ty + tileH - 26}" font-family="${SANS_FONT}" font-size="18.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(truncateVisual(item.sub, 28))}</text>`,
    ].join('');
  }).join('');
  curY += tileH * 2 + gap + 22;

  // Curated 3 Memorable Extreme Moments Card (Spotify-style real local story hooks, zero fabricated rankings!)
  const stories: Array<{ tag: string; text: string }> = [];
  const nightMoment = annual.highlights_story.late_night_moment;
  const earlyBird = annual.highlights_story.early_bird_moment;
  if (nightMoment?.time) {
    const dStr = formatHumanDate(nightMoment.date, annual.locale, annual.is_all_time);
    stories.push({
      tag: isEn ? 'LATE NIGHT' : '深夜守夜',
      text: isEn
        ? `${dStr} at ${nightMoment.time}${nightMoment.model ? ` · ${nightMoment.model}` : ''}`
        : `${dStr} ${nightMoment.time}${nightMoment.model ? ` · ${nightMoment.model}` : ''}`,
    });
  } else if (earlyBird?.time) {
    const dStr = formatHumanDate(earlyBird.date, annual.locale, annual.is_all_time);
    stories.push({
      tag: isEn ? 'EARLY BIRD' : '最早晨光',
      text: isEn
        ? `${dStr} at ${earlyBird.time}${earlyBird.model ? ` · ${earlyBird.model}` : ''}`
        : `${dStr} ${earlyBird.time}${earlyBird.model ? ` · ${earlyBird.model}` : ''}`,
    });
  }
  const longestSessShare = sData.longest_session as { turns: number; tokens: number; top_model?: string } | null | undefined;
  if (longestSessShare && longestSessShare.turns >= 5) {
    stories.push({
      tag: isEn ? 'DEEPEST RUN' : '最长深潜',
      text: isEn
        ? `${longestSessShare.turns.toLocaleString('en-US')} steps (${formatCompactTokens(longestSessShare.tokens)})${longestSessShare.top_model ? ` · ${longestSessShare.top_model}` : ''}`
        : `单场 ${longestSessShare.turns.toLocaleString('en-US')} 步（${formatCompactTokens(longestSessShare.tokens)}）${longestSessShare.top_model ? ` · ${longestSessShare.top_model}` : ''}`,
    });
  }
  const peakDayStory = annual.peak_day_story;
  if (peakDayStory && peakDayStory.tokens > 0) {
    const pdStr = formatHumanDate(peakDayStory.date, annual.locale, annual.is_all_time);
    const multStr = peakDayStory.multiplier && peakDayStory.multiplier >= 1.5
      ? (isEn ? ` (${peakDayStory.multiplier}× avg)` : `（活跃日均 ${peakDayStory.multiplier}×）`)
      : '';
    stories.push({
      tag: isEn ? 'PEAK DAY' : '单日巅峰',
      text: isEn
        ? `${pdStr} · ${formatCompactTokens(peakDayStory.tokens)}${multStr}`
        : `${pdStr} · ${formatCompactTokens(peakDayStory.tokens)}${multStr}`,
    });
  }
  if (stories.length < 3) {
    const streamSec = typeof cData.total_streaming_seconds === 'number'
      ? cData.total_streaming_seconds
      : annual.totals.total_streaming_seconds;
    const durScale = formatIntuitiveDurationScale(streamSec, isEn);
    if (streamSec >= 1800) {
      stories.push({
        tag: isEn ? 'STREAM TIME' : '流式陪伴',
        text: isEn
          ? `${formatDurationCompact(streamSec, true)} generated${durScale ? ` (${durScale})` : ''}`
          : `累计流式生成 ${formatDurationCompact(streamSec, false)}${durScale ? `（${durScale}）` : ''}`,
      });
    }
  }
  const topStories = stories.slice(0, 3);
  let shareStoriesCardSvg = '';
  if (topStories.length > 0) {
    const storyCardH = 74 + topStories.length * 46;
    const storyRows = topStories.map((st, idx) => {
      const ry = curY + 72 + idx * 46;
      const tagW = isEn ? 132 : 104;
      return [
        `<rect x="${padX + 32}" y="${ry - 14}" width="${tagW}" height="28" rx="14" fill="${atm.accentSoft}" />`,
        `<text x="${padX + 32 + tagW / 2}" y="${ry}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="14.5" font-weight="700" fill="${atm.accent}">${escapeXml(st.tag)}</text>`,
        `<text x="${padX + 32 + tagW + 16}" y="${ry}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="19.5" font-weight="600" fill="${atm.textPrimary}">${escapeXml(truncateVisual(st.text, isEn ? 60 : 56))}</text>`,
      ].join('');
    }).join('');
    shareStoriesCardSvg = [
      renderGlassCardRect(padX, curY, innerW, storyCardH, 26, atm, uid, { alt: true, shadow: true }),
      `<text x="${padX + 32}" y="${curY + 38}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.accent}">${isEn ? 'MEMORABLE MOMENTS' : '年度高光瞬间'}</text>`,
      renderMedalStackPill({
        count: annual.milestones.length,
        rightX: padX + innerW - 32,
        centerY: curY + 33,
        atm,
        isEn,
      }),
      storyRows,
    ].join('');
    curY += storyCardH + 22;
  }

  // Enlarged Adaptive Activity Heatmap Card (replaces redundant bottom 24h bar strip so 9:16 thumbnails stay crisp!)
  const footerY = height - 122;
  const hmH = Math.max(248, Math.min(340, footerY - 50 - curY));
  const hmTitle = pt(annual.locale, 'insights.poster.annual_heatmap', isEn ? 'ANNUAL ACTIVITY HEATMAP' : '年度编码热力图');
  const covRatio = annual.coverage.covered_days > 0
    ? Math.min(100, Math.round((annual.coverage.active_days / Math.max(1, annual.coverage.covered_days)) * 100))
    : 100;
  const hmCard = [
    renderGlassCardRect(padX, curY, innerW, hmH, 28, atm, uid, { strong: true, shadow: true }),
    `<text x="${padX + 34}" y="${curY + 44}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="19.5" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.6'}" fill="${atm.textMuted}">${escapeXml(hmTitle)}</text>`,
    `<text x="${padX + innerW - 34}" y="${curY + 44}" text-anchor="end" font-family="${MONO_FONT}" font-size="19.5" font-weight="800" fill="${atm.accent}">${escapeXml(isEn ? `${annual.coverage.active_days} DAYS · ${covRatio}%` : `${annual.coverage.active_days} 天 · 出勤 ${covRatio}%`)}</text>`,
    renderActivityHeatmapSvg({
      annual,
      cells: annual.daily_activity ?? [],
      x: padX + 34,
      y: curY + 66,
      w: innerW - 68,
      h: hmH - 92,
      atm,
      showMonthTicks: true,
    }),
  ].join('');

  const mrzCode = buildPassportMrzCode(annual, false);
  const mrzSvg = `<text x="${width / 2}" y="${footerY - 18}" text-anchor="middle" font-family="${MONO_FONT}" font-size="15.5" font-weight="700" letter-spacing="1.3" fill="${atm.textMuted}" opacity="0.82">${escapeXml(mrzCode)}</text>`;

  const body = [
    renderEditorialMasthead({
      width,
      padX,
      y: mastheadY,
      tag: resolveReplayMastheadLabel(annual),
      slideIndex: 7,
      totalSlides: 1,
      nickname,
      atm,
      uid,
    }),
    headerSvg,
    heroSlab,
    bentoSvg,
    shareStoriesCardSvg,
    hmCard,
    mrzSvg,
    renderColophonFooter({
      width,
      y: footerY,
      padX,
      atm,
      locale: annual.locale,
      showQrCode: options.showQrCode !== false,
      uid,
      qrSize: 72,
    }),
  ].join('');

  return {
    kind: 'annual_summary',
    width,
    height,
    svg: renderAtmosphereShell(width, height, atm, uid, body, extraDefs.join(''), false),
    suggestedFilename: `gravitybox-annual-${slug}-share-9x16.png`,
  };
}

// ============================================================================
// 3. Four-Act Editorial Long Scroll (1080 x ~3600–3950px) & 4. 8-Page Booklet
// ============================================================================

export function renderAnnualLongPosterSvg(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const width = 1080;
  const padX = 60;
  const innerW = width - padX * 2;
  const isDark = options.theme !== 'light';
  const atm = annual.has_data
    ? getArchetypeAtmosphere(annual.profile.archetype_id, options.theme)
    : getSlideAtmosphere('cover', options.theme);
  const showQrCode = options.showQrCode !== false;
  const nickname = sanitizePosterNickname(options.nickname);
  const isEn = annual.locale === 'en';
  const uid = `long-${isDark ? 'd' : 'l'}`;
  const dateCaption = formatDateSpanShort(annual.coverage.start_date, annual.coverage.end_date, annual.period_label);
  const extraDefs: string[] = [];

  const slideOf = (id: AnnualSlideId) => annual.slides.find(s => s.id === id);
  const coverSlide = slideOf('cover');
  const modelSlide = slideOf('model_mix');
  const monthlySlide = slideOf('monthly_models');
  const computeSlide = slideOf('compute_value');
  const rhythmSlide = slideOf('coding_rhythm');
  const sessionSlide = slideOf('session_depth');
  const profileSlide = slideOf('dev_profile');

  // --------------------------------------------------------------------------
  // ACT I: Full-Bleed Editorial Hero Cover (Mechanical Odometer + 4 KPI Tiles)
  // --------------------------------------------------------------------------
  let curY = 72;
  const act1Parts: string[] = [];
  act1Parts.push(
    renderEditorialMasthead({
      width,
      padX,
      y: curY,
      tag: resolveReplayMastheadLabel(annual),
      slideIndex: 0,
      totalSlides: 1, // V03: Continuous chronicle has no misleading 8-page slide indicator dots
      nickname,
      atm,
      uid,
    }),
  );

  curY += 68;
  const coverTitle = isEn ? `${annual.period_label} Antigravity Replay` : `${annual.period_label} · Antigravity 年度长卷`;
  const coverCaptionLines = wrapVisualLines(coverSlide?.caption ?? '', isEn ? 68 : 66, 2);
  act1Parts.push(
    `<text x="${padX}" y="${curY}" font-family="${MONO_FONT}" font-size="18" font-weight="700" letter-spacing="2" fill="${atm.accent}">ACT I  ·  ${isEn ? 'ANNUAL ARCHIVE OVERVIEW' : '年度算力全景'}</text>`,
    `<text x="${padX}" y="${curY + 66}" font-family="${SANS_FONT}" font-size="58" font-weight="800" fill="${atm.textPrimary}">${escapeXml(coverTitle)}</text>`,
    ...coverCaptionLines.map((ln, idx) =>
      `<text x="${padX}" y="${curY + 114 + idx * 36}" font-family="${SANS_FONT}" font-size="24" font-weight="500" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
  );
  curY += 126 + coverCaptionLines.length * 36;

  const longOdo = renderMechanicalOdometer({
    valStr: coverSlide?.headline_value || formatCompactTokens(annual.totals.total_tokens),
    x: padX,
    y: curY,
    w: innerW,
    h: 210,
    atm,
    uid: `${uid}-odo`,
  });
  extraDefs.push(longOdo.defs);
  act1Parts.push(longOdo.body);
  curY += 232;

  // 4 top-line KPI cards across full width (V02: WCAG AA emerald contrast on light mode!)
  const kpiGap = 16;
  const kpiW = Math.floor((innerW - kpiGap * 3) / 4);
  const longIsUnpriced = annual.totals.pricing_coverage === 'unpriced' || annual.totals.pricing_coverage === 'empty';
  const longIsPartial = annual.totals.pricing_coverage === 'partial';
  const longPricedPct = Math.round(annual.totals.priced_token_pct ?? 0);
  const longUnpricedLabel = pt(annual.locale, 'insights.compute_value.unpriced', isEn ? 'Unpriced' : '未计价');
  const longNetPremium = !longIsUnpriced && annual.totals.total_cache_saved_usd < 0;
  const kpiEmerald = atm.isDarkSurface ? '#34D399' : '#047857';
  const kpiRow: Array<[string, string]> = [
    [String(annual.coverage.active_days), isEn ? 'Active Days' : '活跃开发日'],
    [annual.totals.total_requests.toLocaleString('en-US'), isEn ? 'Total Calls' : '累计调用'],
    [
      longIsUnpriced ? longUnpricedLabel : formatPosterUsd(annual.totals.total_usd),
      longIsPartial
        ? (isEn ? `After Cache (${longPricedPct}% priced)` : `缓存后等效（${longPricedPct}% 已计价）`)
        : (isEn ? 'After Cache' : '缓存后等效'),
    ],
    [
      longIsUnpriced
        ? `${annual.totals.overall_cache_hit_pct}%`
        : longNetPremium
          ? `+${formatPosterUsd(Math.abs(annual.totals.total_cache_saved_usd))}`
          : formatPosterUsd(annual.totals.total_cache_saved_usd),
      longIsUnpriced
        ? (isEn ? 'Cache Hit' : '缓存命中')
        : longNetPremium
          ? (isEn ? 'Cache Write Premium' : '缓存净溢价')
          : (isEn ? 'Cache Saved' : '缓存省下'),
    ],
  ];
  kpiRow.forEach(([v, l], i) => {
    const kx = padX + i * (kpiW + kpiGap);
    const kpiColor = i === 3 && (longIsUnpriced || annual.totals.total_cache_saved_usd > 0) ? kpiEmerald : atm.textPrimary;
    act1Parts.push(
      renderGlassCardRect(kx, curY, kpiW, 126, 24, atm, uid, { shadow: false }),
      `<text x="${kx + kpiW / 2}" y="${curY + 52}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${v.length > 7 ? 30 : 38}" font-weight="800" fill="${kpiColor}">${escapeXml(v)}</text>`,
      `<text x="${kx + kpiW / 2}" y="${curY + 96}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="18" font-weight="600" fill="${atm.textMuted}">${escapeXml(l)}</text>`,
    );
  });
  curY += 156;

  // --------------------------------------------------------------------------
  // ACT II-A: Model Stack + Complete 12-Month Chronicle (Distinct Colors + 2-Row Full Legend!)
  // --------------------------------------------------------------------------
  const act2Parts: string[] = [];
  const modelData = (modelSlide?.data ?? {}) as Record<string, unknown>;
  const topModels = (Array.isArray(modelData.top_models) ? modelData.top_models : []) as Array<{ display_name: string; share_pct: number; tokens: number; requests: number }>;
  const monthsAll = (Array.isArray((monthlySlide?.data as Record<string, unknown>)?.months)
    ? ((monthlySlide?.data as Record<string, unknown>).months as AnnualMonthlyTopModel[])
    : annual.monthly_top_models).slice(-12);

  // V01: Distinct editorial palette per unique monthly leading engine
  const longEraPalette = atm.isDarkSurface
    ? ['#38BDF8', '#34D399', '#A78BFA', '#F472B6', '#FB923C', '#60A5FA', '#FBBF24', '#2DD4BF']
    : ['#0284C7', '#059669', '#7C3AED', '#DB2777', '#EA580C', '#1D4ED8', '#D97706', '#0D9488'];
  const longModelColorMap = new Map<string, string>();
  let lci = 0;
  for (const m of monthsAll) {
    if (!longModelColorMap.has(m.model)) {
      longModelColorMap.set(m.model, longEraPalette[lci % longEraPalette.length]!);
      lci += 1;
    }
  }

  const uniqueLongLegends: Array<{ name: string; color: string; months: number }> = [];
  for (const [mKey, color] of longModelColorMap.entries()) {
    const matched = monthsAll.filter(r => r.model === mKey);
    if (matched.length > 0) uniqueLongLegends.push({ name: matched[0]!.display_name, color, months: matched.length });
  }
  const hasTwoLegendRows = uniqueLongLegends.length > 3;
  const modelCardH = hasTwoLegendRows ? 662 : 628;
  act2Parts.push(
    renderGlassCardRect(padX, curY, innerW, modelCardH, 32, atm, uid, { strong: true }),
    `<text x="${padX + 34}" y="${curY + 46}" font-family="${MONO_FONT}" font-size="17" font-weight="700" letter-spacing="1.6" fill="${atm.accent}">02 &amp; 03  ·  ${isEn ? 'MODEL MATRIX &amp; MONTHLY CHRONICLE' : '主力模型矩阵与逐月演进'}</text>`,
    `<text x="${padX + 34}" y="${curY + 96}" font-family="${SANS_FONT}" font-size="36" font-weight="800" fill="${atm.textPrimary}">${escapeXml(truncateVisual(topModels[0]?.display_name ?? (isEn ? 'Model Evolution' : '模型演进'), 26))}</text>`,
    topModels[0]
      ? `<text x="${padX + innerW - 34}" y="${curY + 96}" text-anchor="end" font-family="${MONO_FONT}" font-size="36" font-weight="800" fill="${atm.accent}">${topModels[0].share_pct}%</text>`
      : '',
  );

  // Top 3 model bars (graceful empty hint when ledger has 0 records)
  if (topModels.length === 0) {
    act2Parts.push(
      `<text x="${padX + innerW / 2}" y="${curY + 224}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="22" fill="${atm.textMuted}">${escapeXml(isEn ? 'No model usage recorded yet' : '当前周期暂无模型调用记录')}</text>`,
    );
  } else {
    topModels.slice(0, 3).forEach((m, i) => {
      const ry = curY + 128 + i * 66;
      const col = resolveModelFamilyColor(m.display_name, i, atm.isDarkSurface);
      const barW = innerW - 114;
      const fillW = Math.max(14, Math.round((barW * Math.min(100, m.share_pct)) / 100));
      act2Parts.push(
        renderModelFamilyGlyph(m.display_name, padX + 50, ry + 22, 16, col, atm.isDarkSurface),
        `<text x="${padX + 80}" y="${ry + 22}" font-family="${SANS_FONT}" font-size="22" font-weight="700" fill="${atm.textPrimary}">${escapeXml(truncateVisual(m.display_name, 26))}</text>`,
        `<text x="${padX + innerW - 34}" y="${ry + 22}" text-anchor="end" font-family="${MONO_FONT}" font-size="20" font-weight="700" fill="${atm.textSecondary}">${m.share_pct}% · ${formatCompactTokens(m.tokens)}</text>`,
        `<rect x="${padX + 80}" y="${ry + 36}" width="${barW}" height="11" rx="5.5" fill="${atm.track}" />`,
        `<rect x="${padX + 80}" y="${ry + 36}" width="${fillW}" height="11" rx="5.5" fill="${col}" />`,
      );
    });
  }

  // Divider + Full 12-Month bar chronicle (ZERO slice(-6)!)
  const monSecY = curY + 338;
  act2Parts.push(
    `<line x1="${padX + 34}" y1="${monSecY}" x2="${padX + innerW - 34}" y2="${monSecY}" stroke="${atm.border}" stroke-width="1" />`,
    `<text x="${padX + 34}" y="${monSecY + 38}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17" font-weight="700" letter-spacing="${isEn ? '1.4' : '0.6'}" fill="${atm.textMuted}">${isEn ? `MONTHLY TOP ENGINE (${monthsAll.length} ACTIVE MONTHS)` : `逐月主力演进（完整展示 ${monthsAll.length} 个活跃月）`}</text>`,
  );

  if (monthsAll.length > 0) {
    const plotX = padX + 34;
    const plotW = innerW - 68;
    const plotTop = monSecY + 72;
    const plotH = 136;
    const mGap = 10;
    const colW = Math.floor((plotW - mGap * (monthsAll.length - 1)) / monthsAll.length);
    const peakMon = [...monthsAll].sort((a, b) => b.month_tokens - a.month_tokens)[0]?.month;
    const goldCol = atm.isDarkSurface ? '#FBBF24' : '#D97706';
    // V03: Strictly localize peak badge (never leak English "PEAK" onto Chinese long scroll!)
    const peakBadgeLabel = isEn ? '★ PEAK' : '★ 巅峰';

    monthsAll.forEach((m, i) => {
      const col = longModelColorMap.get(m.model) ?? resolveModelFamilyColor(m.display_name, i, atm.isDarkSurface);
      const mx = plotX + i * (colW + mGap);
      const bh = Math.max(16, Math.round((plotH * Math.min(100, m.intensity_pct)) / 100));
      const isPeak = m.month === peakMon;
      act2Parts.push(
        `<rect x="${mx}" y="${plotTop + plotH - bh}" width="${colW}" height="${bh}" rx="9" fill="${col}" opacity="${isPeak ? '1' : '0.86'}"${isPeak ? ` stroke="${goldCol}" stroke-width="2.5"` : ''} />`,
        isPeak
          ? `<text x="${mx + colW / 2}" y="${plotTop + plotH - bh - 10}" text-anchor="middle" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="15.5" font-weight="800" fill="${goldCol}">${escapeXml(peakBadgeLabel)}</text>`
          : '',
        `<text x="${mx + colW / 2}" y="${plotTop + plotH + 24}" text-anchor="middle" font-family="${MONO_FONT}" font-size="17" font-weight="${isPeak ? 800 : 500}" fill="${isPeak ? goldCol : atm.textMuted}">${escapeXml(isEn ? m.month.slice(-2) : `${Number(m.month.slice(-2))}月`)}</text>`,
      );
    });

    // Complete 2-row wrapped legend covering up to 6 distinct monthly engines (zero truncation!)
    const lgList = uniqueLongLegends.slice(0, 6);
    const lgCols = lgList.length <= 2 ? Math.max(1, lgList.length) : (lgList.length <= 4 ? 2 : 3);
    const lgCellW = Math.floor(plotW / lgCols);
    const lgStartY = plotTop + plotH + 60;
    lgList.forEach((lg, idx) => {
      const col = idx % lgCols;
      const row = Math.floor(idx / lgCols);
      const lx = plotX + col * lgCellW;
      const ly = lgStartY + row * 34;
      const suffix = isEn ? ` (${lg.months}mo)` : ` (${lg.months} 个月)`;
      const maxUnits = lgCols === 3 ? 28 : 38;
      const shortNm = truncateVisual(lg.name, Math.max(14, maxUnits - visualWidthOf(suffix)));
      act2Parts.push(
        `<circle cx="${lx + 6}" cy="${ly - 5}" r="5.5" fill="${lg.color}" />`,
        `<text x="${lx + 18}" y="${ly}" font-family="${SANS_FONT}" font-size="16" font-weight="700" fill="${atm.textSecondary}">${escapeXml(shortNm)}<tspan font-weight="500" fill="${atm.textMuted}">${escapeXml(suffix)}</tspan></text>`,
      );
    });
  }
  curY += modelCardH + 28;

  // --------------------------------------------------------------------------
  // ACT II-B: Compute Value & Cache Alchemy (Asymmetric Left-Hero + Right Stacked Bars)
  // --------------------------------------------------------------------------
  const compCardH = 442;
  const compMonthly = (Array.isArray((computeSlide?.data as Record<string, unknown>)?.monthly)
    ? ((computeSlide?.data as Record<string, unknown>).monthly as Array<{ month: string; usd: number; cache_saved_usd?: number; gross_usd?: number; pricing_status?: string }>)
    : []);
  const compPricedMonthly = compMonthly.filter(m => m.pricing_status !== 'unpriced' && m.pricing_status !== 'empty');
  const compCaptionLines = wrapVisualLines(computeSlide?.caption ?? '', isEn ? 42 : 36, 2);
  const compAccent = atm.isDarkSurface ? '#2DD4BF' : '#047857';
  const netBlue = atm.isDarkSurface ? '#60A5FA' : '#2563EB';
  const leftZoneW = Math.round(innerW * 0.45);
  const rightPlotX = padX + leftZoneW + 20;
  const rightPlotW = innerW - leftZoneW - 54;
  const rightPlotT = curY + 84;
  const rightPlotH = 278;

  const compBars: string[] = [];
  if (!longIsUnpriced && compPricedMonthly.length > 0 && compPricedMonthly.some(m => Math.max(m.usd || 0, m.gross_usd ?? ((m.usd || 0) + (m.cache_saved_usd || 0))) > 0)) {
    const compRawPeak = Math.max(0.01, ...compPricedMonthly.map(m => Math.max(m.usd || 0, m.gross_usd ?? ((m.usd || 0) + (m.cache_saved_usd || 0)))));
    const compAxisMax = computeNiceAxisMax(compRawPeak, 2);
    for (let i = 0; i <= 2; i++) {
      const gy = rightPlotT + (rightPlotH * i) / 2;
      const gv = compAxisMax * (1 - i / 2);
      compBars.push(
        `<line x1="${rightPlotX + 68}" y1="${gy.toFixed(1)}" x2="${rightPlotX + rightPlotW}" y2="${gy.toFixed(1)}" stroke="${i === 2 ? atm.borderStrong : atm.border}" stroke-width="1"${i === 2 ? '' : ' stroke-dasharray="4 5"'} />`,
        `<text x="${rightPlotX + 60}" y="${(gy + 5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="16" fill="${atm.textMuted}">${escapeXml(formatPosterUsd(gv, true))}</text>`,
      );
    }
    const chartInnerW = rightPlotW - 74;
    const g = 7;
    const bw = Math.max(12, Math.min(34, Math.floor((chartInnerW - g * (compMonthly.length - 1)) / compMonthly.length)));
    const totW = compMonthly.length * bw + (compMonthly.length - 1) * g;
    const sx = rightPlotX + 70 + Math.round((chartInnerW - totW) / 2);
    compMonthly.forEach((m, i) => {
      const bx = sx + i * (bw + g);
      const base = rightPlotT + rightPlotH;
      if (m.pricing_status === 'unpriced' || m.pricing_status === 'empty') {
        const gh = Math.max(10, Math.round(rightPlotH * 0.14));
        compBars.push(
          `<rect x="${bx}" y="${base - gh}" width="${bw}" height="${gh}" rx="5" fill="${atm.surfaceAlt}" stroke="${atm.borderStrong}" stroke-dasharray="3 3" />`,
          `<text x="${bx + bw / 2}" y="${base + 28}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16" fill="${atm.textMuted}">${escapeXml(m.month.slice(-2))}</text>`,
        );
        return;
      }
      const nh = m.usd > 0 ? Math.max(6, Math.round((m.usd / compAxisMax) * rightPlotH)) : 0;
      const sh = (m.cache_saved_usd ?? 0) > 0 ? Math.max(6, Math.round(((m.cache_saved_usd ?? 0) / compAxisMax) * rightPlotH)) : 0;
      compBars.push(
        nh > 0 ? `<rect x="${bx}" y="${base - nh}" width="${bw}" height="${nh}" rx="5" fill="${netBlue}" />` : '',
        sh > 0 ? `<rect x="${bx}" y="${Math.max(rightPlotT, base - nh - sh - 2)}" width="${bw}" height="${sh}" rx="5" fill="${compAccent}" opacity="0.88" />` : '',
        `<text x="${bx + bw / 2}" y="${base + 28}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16" fill="${atm.textMuted}">${escapeXml(m.month.slice(-2))}</text>`,
      );
    });
  } else {
    compBars.push(
      `<rect x="${rightPlotX + 16}" y="${rightPlotT + 16}" width="${rightPlotW - 24}" height="${rightPlotH - 32}" rx="20" fill="${atm.surfaceAlt}" stroke="${atm.border}" stroke-dasharray="5 5" opacity="0.72" />`,
      `<text x="${rightPlotX + 16 + (rightPlotW - 24) / 2}" y="${rightPlotT + rightPlotH / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="19" fill="${atm.textMuted}">${escapeXml(longIsUnpriced ? longUnpricedLabel : (isEn ? 'No monthly compute data yet' : '暂无月度算力曲线'))}</text>`,
    );
  }

  const compHeroVal = longIsUnpriced
    ? longUnpricedLabel
    : annual.totals.total_cache_saved_usd < 0
      ? `+${formatPosterUsd(Math.abs(annual.totals.total_cache_saved_usd))}`
      : formatPosterUsd(annual.totals.total_cache_saved_usd > 0 ? annual.totals.total_cache_saved_usd : annual.totals.total_usd);
  const compSubText = longIsUnpriced
    ? (isEn ? `Cache Hit ${annual.totals.overall_cache_hit_pct}% · Public rates unavailable` : `缓存命中 ${annual.totals.overall_cache_hit_pct}% · 暂无公开费率`)
    : annual.totals.total_cache_saved_usd > 0
      ? (isEn ? `Saved by ${annual.totals.overall_cache_hit_pct}% cache hit` : `由 ${annual.totals.overall_cache_hit_pct}% 缓存命中累计省下`)
      : annual.totals.total_cache_saved_usd < 0
        ? (isEn ? `Net cache write premium · ${annual.totals.overall_cache_hit_pct}% hit` : `缓存写入净溢价 · 命中 ${annual.totals.overall_cache_hit_pct}%`)
        : (isEn ? 'Estimated at public API rates' : '按公开费率折算');
  const compFooterText = longIsUnpriced
    ? (isEn ? 'PRICING COVERAGE 0% · UNPRICED' : '计价覆盖率 0% · 未计价')
    : longIsPartial
      ? (isEn
          ? `Priced portion only (${longPricedPct}% coverage: ${formatPosterUsd(annual.totals.total_gross_usd)} → ${formatPosterUsd(annual.totals.total_usd)})`
          : `仅含已计价部分（覆盖 ${longPricedPct}%：${formatPosterUsd(annual.totals.total_gross_usd)} → ${formatPosterUsd(annual.totals.total_usd)}）`)
      : (isEn ? `Public API-rate equiv. (${formatPosterUsd(annual.totals.total_gross_usd)} → ${formatPosterUsd(annual.totals.total_usd)}), not actual billing` : `按 API 公开费率折算（${formatPosterUsd(annual.totals.total_gross_usd)} → ${formatPosterUsd(annual.totals.total_usd)}），非实际账单`);
  act2Parts.push(
    renderGlassCardRect(padX, curY, innerW, compCardH, 32, atm, uid, { strong: true }),
    `<text x="${padX + 34}" y="${curY + 46}" font-family="${MONO_FONT}" font-size="17" font-weight="700" letter-spacing="1.6" fill="${compAccent}">04  ·  ${isEn ? 'CACHE ALCHEMY &amp; COMPUTE' : '缓存炼金与算力账单'}</text>`,
    `<text x="${padX + 34}" y="${curY + 128}" font-family="${longIsUnpriced ? SANS_FONT : MONO_FONT}" font-size="${compHeroVal.length > 7 ? 52 : 68}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(compHeroVal)}</text>`,
    `<text x="${padX + 34}" y="${curY + 174}" font-family="${SANS_FONT}" font-size="21" font-weight="700" fill="${compAccent}">${escapeXml(compSubText)}</text>`,
    ...compCaptionLines.map((ln, idx) =>
      `<text x="${padX + 34}" y="${curY + 220 + idx * 32}" font-family="${SANS_FONT}" font-size="19" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    `<text x="${padX + 34}" y="${curY + compCardH - 34}" font-family="${SANS_FONT}" font-size="15.5" fill="${atm.textMuted}">${escapeXml(truncateVisual(compFooterText, isEn ? 68 : 62))}</text>`,
    ...compBars,
  );
  curY += compCardH + 28;

  // --------------------------------------------------------------------------
  // ACT II-C: 50% / 50% Side-by-Side Split! (Left: Polar Coding Dial | Right: Session Depth)
  // --------------------------------------------------------------------------
  const splitH = 568;
  const colGap = 22;
  const halfW = Math.floor((innerW - colGap) / 2);
  const rightColX = padX + halfW + colGap;

  const rData = (rhythmSlide?.data ?? {}) as Record<string, unknown>;
  const hourly = Array.isArray(rData.hourly_requests) ? (rData.hourly_requests as number[]) : new Array<number>(24).fill(0);
  const peakHour = typeof rData.peak_hour === 'number' ? rData.peak_hour : null;
  const streak = typeof rData.longest_streak_days === 'number' ? rData.longest_streak_days : 0;
  const rAtm = getSlideAtmosphere('coding_rhythm', options.theme);
  const miniPolar = renderPolarClockSvg({
    hourly,
    peakHour,
    peakWindow: rhythmSlide?.headline_value ?? '—',
    chronotypeId: typeof rData.chronotype_id === 'string' ? rData.chronotype_id : null,
    cx: padX + Math.round(halfW / 2),
    cy: curY + 278,
    radius: 152,
    atm: { ...atm, accent: rAtm.accent },
    isEn,
    uid: `${uid}-polar`,
    compact: true,
  });
  extraDefs.push(miniPolar.defs);

  const sData = (sessionSlide?.data ?? {}) as Record<string, unknown>;
  const longestSess = sData.longest_session as { turns: number; tokens: number; top_model?: string; env_kind?: string } | null | undefined;
  const sessDist = (Array.isArray(sData.distribution) ? sData.distribution : []) as Array<{ id: string; sessions: number; share_pct: number }>;
  const sessEnv = (sData.environment_share as { has_ssh: boolean; local_share_pct: number; ssh_share_pct: number } | undefined);
  const showLongSsh = Boolean(sessEnv?.has_ssh && sessEnv.ssh_share_pct > 0.05);
  const cyanCol = atm.isDarkSurface ? '#22D3EE' : '#0284C7';
  const distLabels: Record<string, string> = isEn
    ? { short: '1–5', medium: '6–20', long: '21–60', deep: '61+' }
    : { short: '1–5 步', medium: '6–20 步', long: '21–60 步', deep: '61+ 步' };
  const hasLongDist = sessDist.length > 0 && sessDist.some(d => d.sessions > 0 || d.share_pct > 0);

  const miniDistBars = hasLongDist
    ? sessDist.slice(0, 4).map((d, idx) => {
        const ry = curY + 252 + idx * 54;
        const barX = rightColX + 118;
        const bw = halfW - 224;
        const fw = d.share_pct > 0 ? Math.max(10, Math.round((bw * Math.min(100, d.share_pct)) / 100)) : 0;
        return [
          `<text x="${rightColX + 30}" y="${ry + 18}" font-family="${SANS_FONT}" font-size="18" font-weight="600" fill="${atm.textSecondary}">${escapeXml(distLabels[d.id] ?? d.id)}</text>`,
          `<rect x="${barX}" y="${ry + 6}" width="${bw}" height="14" rx="7" fill="${atm.track}" />`,
          fw > 0 ? `<rect x="${barX}" y="${ry + 6}" width="${fw}" height="14" rx="7" fill="${cyanCol}" opacity="${(0.42 + idx * 0.19).toFixed(2)}" />` : '',
          `<text x="${rightColX + halfW - 28}" y="${ry + 18}" text-anchor="end" font-family="${MONO_FONT}" font-size="18" font-weight="700" fill="${atm.textPrimary}">${d.share_pct.toFixed(1)}%</text>`,
        ].join('');
      }).join('')
    : `<text x="${rightColX + halfW / 2}" y="${curY + 354}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="19" fill="${atm.textMuted}">${escapeXml(isEn ? 'No session depth distribution yet' : '暂无会话深度分布记录')}</text>`;

  const totalLongSessions = typeof sData.total_sessions === 'number'
    ? sData.total_sessions
    : sessDist.reduce((a, b) => a + b.sessions, 0);
  const longEnvStrip = showLongSsh && sessEnv
    ? [
        `<text x="${rightColX + 30}" y="${curY + splitH - 60}" font-family="${MONO_FONT}" font-size="17" font-weight="600" fill="${atm.textSecondary}">LOCAL ${sessEnv.local_share_pct}%</text>`,
        `<text x="${rightColX + halfW - 28}" y="${curY + splitH - 60}" text-anchor="end" font-family="${MONO_FONT}" font-size="17" font-weight="700" fill="${cyanCol}">SSH ${sessEnv.ssh_share_pct}%</text>`,
        `<rect x="${rightColX + 30}" y="${curY + splitH - 42}" width="${halfW - 58}" height="12" rx="6" fill="${cyanCol}" fill-opacity="0.82" />`,
        `<rect x="${rightColX + 30}" y="${curY + splitH - 42}" width="${Math.round(((halfW - 58) * Math.min(100, sessEnv.local_share_pct)) / 100)}" height="12" rx="6" fill="${netBlue}" />`,
      ].join('')
    : totalLongSessions > 0
      ? `<text x="${rightColX + 30}" y="${curY + splitH - 36}" font-family="${MONO_FONT}" font-size="17" fill="${atm.textMuted}">${escapeXml(isEn ? '100% Local Workspace Collaboration' : '100% 本机工作区独立完成')}</text>`
      : `<text x="${rightColX + 30}" y="${curY + splitH - 36}" font-family="${MONO_FONT}" font-size="17" fill="${atm.textMuted}">${escapeXml(isEn ? 'No session footprint yet' : '暂无会话足迹记录')}</text>`;

  const longTurnsStr = longestSess ? longestSess.turns.toLocaleString('en-US') : '—';
  act2Parts.push(
    // Left Half: Polar Coding Clock
    renderGlassCardRect(padX, curY, halfW, splitH, 32, atm, uid, { strong: true }),
    `<text x="${padX + 30}" y="${curY + 46}" font-family="${MONO_FONT}" font-size="17" font-weight="700" letter-spacing="1.4" fill="${rAtm.accent}">05  ·  ${isEn ? 'CODING RHYTHM' : '编码生物钟'}</text>`,
    miniPolar.body,
    `<text x="${padX + 30}" y="${curY + splitH - 36}" font-family="${SANS_FONT}" font-size="20" font-weight="700" fill="${atm.textPrimary}">${escapeXml(isEn ? `Longest Streak: ${streak} days` : `最长连击：${streak} 天`)}</text>`,
    `<text x="${padX + halfW - 30}" y="${curY + splitH - 36}" text-anchor="end" font-family="${MONO_FONT}" font-size="18" fill="${atm.textMuted}">${escapeXml(rhythmSlide?.headline_value ?? '—')}</text>`,

    // Right Half: Marathon Session Depth
    renderGlassCardRect(rightColX, curY, halfW, splitH, 32, atm, uid, { strong: true }),
    `<text x="${rightColX + 30}" y="${curY + 46}" font-family="${MONO_FONT}" font-size="17" font-weight="700" letter-spacing="1.4" fill="${cyanCol}">06  ·  ${isEn ? 'SESSION DEPTH' : '深度长谈攻坚'}</text>`,
    `<text x="${rightColX + 30}" y="${curY + 138}" font-family="${MONO_FONT}" font-size="${longTurnsStr.length > 4 ? 60 : 74}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(longTurnsStr)}<tspan dx="10" font-family="${SANS_FONT}" font-size="22" font-weight="600" fill="${atm.textSecondary}">${isEn ? 'steps max' : '步最长马拉松'}</tspan></text>`,
    `<text x="${rightColX + 30}" y="${curY + 188}" font-family="${MONO_FONT}" font-size="18" fill="${atm.textMuted}">${escapeXml(longestSess ? `${formatCompactTokens(longestSess.tokens)} Tokens${longestSess.top_model ? ` · ${truncateVisual(longestSess.top_model, 18)}` : ''}` : '—')}</text>`,
    `<line x1="${rightColX + 30}" y1="${curY + 224}" x2="${rightColX + halfW - 30}" y2="${curY + 224}" stroke="${atm.border}" stroke-width="1" />`,
    miniDistBars,
    longEnvStrip,
  );
  curY += splitH + 28;

  // --------------------------------------------------------------------------
  // ACT III: Optical Medal Gallery (Top 3 Optical Medals + Extras Pill Strip for 4–6!)
  // --------------------------------------------------------------------------
  const featuredMedals = annual.milestones.slice(0, 3);
  const extraMedals = annual.milestones.slice(3, 6);
  const act3H = extraMedals.length > 0 ? 482 : 408;
  const medalColW = Math.floor((innerW - 64) / 3);
  const medalR = 84;
  const act3MedalsSvg = featuredMedals.length > 0
    ? featuredMedals.map((m, i) => {
        const mcx = padX + 32 + Math.round(medalColW * (i + 0.5));
        const mcy = curY + 190;
        const rendered = renderOpticalMedalSvg(m, mcx, mcy, medalR, `${uid}-lm${i}`, atm.isDarkSurface, isEn);
        extraDefs.push(rendered.defs);
        const cleanLabel = m.label.replace(/（API 等效价）|\s*\(API-equiv\.\)/gi, '').trim();
        const tierNote = m.next_gap_label || (isEn ? 'Top Tier Achieved' : '已达成最高荣誉档');
        return [
          rendered.body,
          `<text x="${mcx}" y="${mcy + medalR + 40}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${visualWidthOf(cleanLabel) > 22 ? 18 : 20}" font-weight="700" fill="${atm.textPrimary}">${escapeXml(truncateVisual(cleanLabel, 26))}</text>`,
          `<text x="${mcx}" y="${mcy + medalR + 72}" text-anchor="middle" font-family="${SANS_FONT}" font-size="16" font-weight="600" fill="${atm.textMuted}">${escapeXml(truncateVisual(tierNote, 24))}</text>`,
        ].join('');
      }).join('')
    : `<text x="${padX + innerW / 2}" y="${curY + 216}" text-anchor="middle" font-family="${SANS_FONT}" font-size="22" fill="${atm.textMuted}">${escapeXml(isEn ? 'Unlock milestones as your local ledger grows' : '随着本地账本增长，将自动点亮光学玻璃里程碑')}</text>`;

  const extraMedalsStripSvg = extraMedals.length > 0
    ? (() => {
        const stripY = curY + 392;
        const gapEx = 14;
        const colW = Math.floor((innerW - 68 - gapEx * (extraMedals.length - 1)) / extraMedals.length);
        return [
          `<line x1="${padX + 34}" y1="${stripY - 14}" x2="${padX + innerW - 34}" y2="${stripY - 14}" stroke="${atm.border}" stroke-width="1" />`,
          ...extraMedals.map((em, idx) => {
            const ex = padX + 34 + idx * (colW + gapEx);
            const cleanEx = em.label.replace(/（API 等效价）|\s*\(API-equiv\.\)/gi, '').trim();
            const maxU = extraMedals.length === 1 ? 40 : (extraMedals.length === 2 ? 28 : 22);
            return [
              `<rect x="${ex}" y="${stripY}" width="${colW}" height="56" rx="28" fill="${atm.surfaceAlt}" stroke="${atm.border}" stroke-width="1.1" />`,
              `<text x="${ex + 22}" y="${stripY + 28}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${extraMedals.length >= 3 ? 16.5 : 18}" font-weight="700" fill="${atm.accent}">✦</text>`,
              `<text x="${ex + 44}" y="${stripY + 28}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${extraMedals.length >= 3 ? 16.5 : 18}" font-weight="700" fill="${atm.textPrimary}">${escapeXml(truncateVisual(cleanEx, maxU))}</text>`,
            ].join('');
          }),
        ].join('');
      })()
    : '';

  const act3Svg = [
    renderGlassCardRect(padX, curY, innerW, act3H, 32, atm, uid, { strong: true }),
    `<text x="${padX + 34}" y="${curY + 46}" font-family="${MONO_FONT}" font-size="17" font-weight="700" letter-spacing="1.6" fill="${atm.accent}">07  ·  ${isEn ? 'OPTICAL MILESTONE GALLERY' : '光学里程碑勋章展廊'}</text>`,
    `<text x="${padX + innerW - 34}" y="${curY + 46}" text-anchor="end" font-family="${MONO_FONT}" font-size="18" font-weight="700" fill="${atm.textSecondary}">${annual.milestones.length} ${isEn ? 'UNLOCKED' : '枚已解锁'}</text>`,
    act3MedalsSvg,
    extraMedalsStripSvg,
  ].join('');
  curY += act3H + 28;

  // --------------------------------------------------------------------------
  // ACT IV: Finale Developer Passport Seal Card (Archetype Optical Totem + Composable Modifiers!)
  // --------------------------------------------------------------------------
  const act4H = 408;
  const finaleTitle = annual.has_data
    ? annual.profile.archetype_title
    : (isEn ? 'Awaiting First Session' : '等待首条记录解锁');
  const finaleTaglineLines = wrapVisualLines(
    annual.has_data ? annual.profile.archetype_tagline : (profileSlide?.caption ?? ''),
    isEn ? 48 : 44,
    2,
  );
  const longTotem = annual.has_data
    ? renderArchetypeTotemSvg({
        archetypeId: annual.profile.archetype_id,
        cx: padX + innerW - 96,
        cy: curY + 132,
        radius: 64,
        atm,
        uid: `${uid}-totem`,
        dimensions: annual.profile.dimensions,
      })
    : { defs: '', body: '' };
  extraDefs.push(longTotem.defs);

  let fpX = padX + 34;
  const fpY = curY + 250;
  const longModifiers = Array.isArray(annual.profile.modifiers) ? annual.profile.modifiers : [];
  const longSecondary = resolveSecondaryArchetypeTitle(annual);
  const finaleEntries: Array<{ text: string; highlight: boolean }> = [];
  for (const mod of longModifiers.slice(0, 2)) {
    if (mod?.label) finaleEntries.push({ text: `✦ ${mod.label}`, highlight: true });
  }
  if (longSecondary && finaleEntries.length < 3) {
    finaleEntries.push({
      text: isEn ? `Dual · ${longSecondary}` : `兼修 · ${longSecondary}`,
      highlight: true,
    });
  }
  for (const tr of annual.profile.traits) {
    if (finaleEntries.length >= 4) break;
    finaleEntries.push({ text: tr, highlight: false });
  }
  const finalePills = finaleEntries.map(entry => {
    const lbl = truncateVisual(entry.text, 22);
    const pw = Math.min(290, Math.ceil(estimateTextWidthPx(lbl, 18, 600) + 38));
    if (fpX + pw > padX + innerW - 34) return '';
    const el = [
      `<rect x="${fpX}" y="${fpY}" width="${pw}" height="44" rx="22" fill="${entry.highlight ? atm.accentSoft : atm.surface}" stroke="${entry.highlight ? atm.accent : atm.border}" stroke-opacity="${entry.highlight ? '0.42' : '1'}" />`,
      `<text x="${fpX + pw / 2}" y="${fpY + 22}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="18" font-weight="600" fill="${entry.highlight ? atm.accent : atm.textSecondary}">${escapeXml(lbl)}</text>`,
    ].join('');
    fpX += pw + 12;
    return el;
  }).join('');

  const mrzCode = buildPassportMrzCode(annual, true);

  const act4Svg = [
    renderGlassCardRect(padX, curY, innerW, act4H, 32, atm, uid, { alt: atm.isDarkSurface, strong: true }),
    longTotem.body,
    // Eyebrow strictly says "08 · Annual Summary" while big title prints archetype_title ONCE
    `<text x="${padX + 34}" y="${curY + 48}" font-family="${MONO_FONT}" font-size="18" font-weight="700" letter-spacing="1.6" fill="${atm.accent}">08  ·  ${escapeXml(isEn ? `${annual.period_label} ANNUAL SUMMARY` : `${annual.period_label} 年度总结与开发者人格`)}</text>`,
    `<text x="${padX + 34}" y="${curY + 124}" font-family="${SANS_FONT}" font-size="56" font-weight="800" fill="${atm.textPrimary}">${escapeXml(truncateVisual(finaleTitle, 22))}</text>`,
    ...finaleTaglineLines.map((ln, idx) =>
      `<text x="${padX + 34}" y="${curY + 174 + idx * 34}" font-family="${SANS_FONT}" font-size="23" font-weight="500" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    finalePills,
    `<line x1="${padX + 34}" y1="${curY + act4H - 68}" x2="${padX + innerW - 34}" y2="${curY + act4H - 68}" stroke="${atm.border}" stroke-width="1" />`,
    `<text x="${padX + 34}" y="${curY + act4H - 32}" font-family="${MONO_FONT}" font-size="16" font-weight="600" letter-spacing="1.4" fill="${atm.textMuted}">${escapeXml(mrzCode)}</text>`,
  ].join('');
  curY += act4H + 34;

  const footerY = curY;
  const height = footerY + 112;

  const body = [
    ...act1Parts,
    ...act2Parts,
    act3Svg,
    act4Svg,
    renderColophonFooter({
      width,
      y: footerY,
      padX,
      atm,
      locale: annual.locale,
      showQrCode,
      dateCaption,
      yearLabel: annual.period_label,
      uid,
      qrSize: 70,
    }),
  ].join('');

  return {
    kind: 'annual_long',
    width,
    height,
    svg: renderAtmosphereShell(width, height, atm, uid, body, extraDefs.join(''), true),
    suggestedFilename: `gravitybox-annual-${resolveAnnualFilenameSlug(annual)}-full.png`,
  };
}

export function renderAnnualPdfPageSvgs(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const aspect: PosterAspect = '3:4';
  const width = 1080;
  const height = 1440;
  const totalPages = annual.slides.length;
  const pages = annual.slides.map((slide, idx) => {
    const pageBadge = `${String(idx + 1).padStart(2, '0')} / ${String(totalPages).padStart(2, '0')}`;
    const pageQr = options.qrOnAllPages === true
      ? true
      : (options.showQrCode === false ? false : slide.id === 'dev_profile');
    return renderAnnualSlidePosterSvg(annual, slide.id, {
      ...options,
      aspect,
      showQrCode: pageQr,
      pageBadge,
    }).svg!;
  });

  return {
    kind: 'annual_pdf_pages',
    width,
    height,
    pages,
    suggestedFilename: `gravitybox-annual-${resolveAnnualFilenameSlug(annual)}.pdf`,
  };
}
