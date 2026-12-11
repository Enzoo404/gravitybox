import type { AnnualReport, AnnualSlideId } from '../annual-report.js';
import type { ModelVisual, PosterTheme, SlideAtmosphere } from './types.js';

export const SANS_FONT =
  "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', 'Segoe UI', 'Microsoft YaHei', sans-serif";
export const MONO_FONT = "'SF Mono', ui-monospace, 'Cascadia Mono', Menlo, Consolas, monospace";
export const SERIF_FONT = "Georgia, 'Songti SC', 'Noto Serif SC', serif";
export const NUM_STYLE = 'font-variant-numeric:tabular-nums';

interface AtmospherePaletteInput {
  bg?: [string, string, string];
  lightBg?: [string, string, string];
  accent: string;
  alt: string;
  soft: string;
  g1: string;
  g2: string;
  g1Cx?: string;
  g1Cy?: string;
  g1Op?: number;
  g2Cx?: string;
  g2Cy?: string;
  g2Op?: number;
}

export interface ArchetypeThemeSpec {
  dark: Required<Pick<AtmospherePaletteInput, 'bg' | 'accent' | 'alt' | 'soft' | 'g1' | 'g2'>>;
  light: Pick<AtmospherePaletteInput, 'accent' | 'alt' | 'soft' | 'g1' | 'g2'>;
  fallbackTitleZh: string;
  fallbackTitleEn: string;
  fallbackTaglineZh: string;
  fallbackTaglineEn: string;
}

export const ARCHETYPE_THEMES: Readonly<Record<string, ArchetypeThemeSpec>> = {
  deep_reasoner: {
    fallbackTitleZh: '深思架构师',
    fallbackTitleEn: 'Deep-Thought Architect',
    fallbackTaglineZh: '面对硬骨头从不草率落笔，习惯把思考拉满再一锤定音。',
    fallbackTaglineEn: 'Turns reasoning all the way up before committing to hard architectural calls.',
    dark: { bg: ['#0B081D', '#130F30', '#060511'], accent: '#818CF8', alt: '#C084FC', soft: 'rgba(129,140,248,0.18)', g1: '#6366F1', g2: '#A855F7' },
    light: { accent: '#4338CA', alt: '#7E22CE', soft: 'rgba(67,56,202,0.10)', g1: '#6366F1', g2: '#A855F7' },
  },
  marathon_debugger: {
    fallbackTitleZh: '长线程攻坚者',
    fallbackTitleEn: 'Marathon Debugger',
    fallbackTaglineZh: '不揪出根因绝不离席，能在一条长线程里硬刚到底。',
    fallbackTaglineEn: 'Refuses to let go until root cause is cracked—no matter how deep the thread.',
    dark: { bg: ['#051022', '#091A34', '#040812'], accent: '#60A5FA', alt: '#22D3EE', soft: 'rgba(96,165,250,0.18)', g1: '#2563EB', g2: '#06B6D4' },
    light: { accent: '#1D4ED8', alt: '#0E7490', soft: 'rgba(29,78,216,0.10)', g1: '#3B82F6', g2: '#06B6D4' },
  },
  night_builder: {
    fallbackTitleZh: '午夜星轨建筑师',
    fallbackTitleEn: 'Midnight Architect',
    fallbackTaglineZh: '当整座城市沉入夜色，恰是你灵感最锋利、交付最快的时候。',
    fallbackTaglineEn: 'Does their sharpest engineering after the rest of the world goes quiet.',
    dark: { bg: ['#140B1E', '#1D1229', '#09060E'], accent: '#FBBF24', alt: '#A78BFA', soft: 'rgba(251,191,36,0.18)', g1: '#D97706', g2: '#7C3AED' },
    light: { accent: '#B45309', alt: '#6D28D9', soft: 'rgba(180,83,9,0.10)', g1: '#F59E0B', g2: '#8B5CF6' },
  },
  cache_architect: {
    fallbackTitleZh: '上下文炼金师',
    fallbackTitleEn: 'Context Alchemist',
    fallbackTaglineZh: '每一轮上下文都精打细算，把缓存复用化为惊人算力复利。',
    fallbackTaglineEn: 'Turns disciplined context reuse into extraordinary compounding compute leverage.',
    dark: { bg: ['#041816', '#072421', '#030C0D'], accent: '#34D399', alt: '#2DD4BF', soft: 'rgba(52,211,153,0.18)', g1: '#10B981', g2: '#0D9488' },
    light: { accent: '#047857', alt: '#0F766E', soft: 'rgba(4,120,87,0.10)', g1: '#10B981', g2: '#14B8A6' },
  },
  high_velocity_shipper: {
    fallbackTitleZh: '高频冲刺手',
    fallbackTitleEn: 'Velocity Shipper',
    fallbackTaglineZh: '极速验证、小步快跑，用高密度对话把想法火速落成代码。',
    fallbackTaglineEn: 'Turns ideas into shipped code through rapid-fire daily feedback loops.',
    dark: { bg: ['#1B0D07', '#27130A', '#0C0603'], accent: '#FB923C', alt: '#FACC15', soft: 'rgba(251,146,60,0.18)', g1: '#EA580C', g2: '#EAB308' },
    light: { accent: '#C2410C', alt: '#A16207', soft: 'rgba(194,65,12,0.10)', g1: '#F97316', g2: '#EAB308' },
  },
  polyglot_orchestrator: {
    fallbackTitleZh: '多模调度官',
    fallbackTitleEn: 'Model Orchestrator',
    fallbackTaglineZh: '轻重任务各派其将，在不同模型梯队间游刃有余地切换。',
    fallbackTaglineEn: 'Dispatches the right model tier for every problem, balancing speed and depth.',
    dark: { bg: ['#1B0919', '#250E23', '#0D050E'], accent: '#F472B6', alt: '#818CF8', soft: 'rgba(244,114,182,0.18)', g1: '#EC4899', g2: '#6366F1' },
    light: { accent: '#BE185D', alt: '#3730A3', soft: 'rgba(190,24,93,0.10)', g1: '#EC4899', g2: '#6366F1' },
  },
  loyal_craftsman: {
    fallbackTitleZh: '单核精耕匠',
    fallbackTitleEn: 'Single-Engine Purist',
    fallbackTaglineZh: '认准最契合的主力引擎一路深耕，越磨合越有心领神会的默契。',
    fallbackTaglineEn: 'Finds one trusted primary engine and builds deep mastery with it.',
    dark: { bg: ['#061223', '#0B1D36', '#040914'], accent: '#93C5FD', alt: '#38BDF8', soft: 'rgba(147,197,253,0.18)', g1: '#3B82F6', g2: '#0EA5E9' },
    light: { accent: '#1E40AF', alt: '#0369A1', soft: 'rgba(30,64,175,0.10)', g1: '#3B82F6', g2: '#0EA5E9' },
  },
  multi_host_engineer: {
    fallbackTitleZh: '多端远征工程师',
    fallbackTitleEn: 'Multi-Host Voyager',
    fallbackTaglineZh: '在本机工作区与远端 SSH 集群间自由穿梭，工程疆域不受边界所限。',
    fallbackTaglineEn: 'Moves fluidly between local workspaces and remote SSH hosts without breaking flow.',
    dark: { bg: ['#051721', '#082433', '#040B11'], accent: '#22D3EE', alt: '#34D399', soft: 'rgba(34,211,238,0.18)', g1: '#06B6D4', g2: '#10B981' },
    light: { accent: '#0E7490', alt: '#047857', soft: 'rgba(14,116,144,0.10)', g1: '#06B6D4', g2: '#10B981' },
  },
  steady_craftsman: {
    fallbackTitleZh: '常青工匠',
    fallbackTitleEn: 'Steady Craftsman',
    fallbackTaglineZh: '不疾不徐、日日精进，用最稳定克制的节拍写出可靠工程。',
    fallbackTaglineEn: 'Shows up with calm, reliable engineering cadence day after day.',
    dark: { bg: ['#06181C', '#0B2328', '#040D11'], accent: '#5EEAD4', alt: '#93C5FD', soft: 'rgba(94,234,212,0.17)', g1: '#14B8A6', g2: '#3B82F6' },
    light: { accent: '#0F766E', alt: '#1D4ED8', soft: 'rgba(15,118,110,0.10)', g1: '#14B8A6', g2: '#3B82F6' },
  },
  calibrating: {
    fallbackTitleZh: '画像校准中',
    fallbackTitleEn: 'Calibrating Profile',
    fallbackTaglineZh: '样本仍在积累中，达到 15 次调用且覆盖 3 个活跃日后解锁专属工程原型。',
    fallbackTaglineEn: 'Still gathering signal — unlocks your engineering archetype after 15 calls across 3 active days.',
    dark: { bg: ['#080C18', '#0F172A', '#050811'], accent: '#60A5FA', alt: '#94A3B8', soft: 'rgba(96,165,250,0.16)', g1: '#3B82F6', g2: '#64748B' },
    light: { accent: '#1D4ED8', alt: '#475569', soft: 'rgba(29,78,216,0.10)', g1: '#3B82F6', g2: '#64748B' },
  },
  uncalibrated: {
    fallbackTitleZh: '待记录样本',
    fallbackTitleEn: 'Awaiting Records',
    fallbackTaglineZh: '当前筛选范围内尚无本地用量记录，开始编码后自动生成画像。',
    fallbackTaglineEn: 'No local usage records in this filter yet. Start coding to build your profile.',
    dark: { bg: ['#080C18', '#0F172A', '#050811'], accent: '#94A3B8', alt: '#64748B', soft: 'rgba(148,163,184,0.14)', g1: '#475569', g2: '#334155' },
    light: { accent: '#475569', alt: '#64748B', soft: 'rgba(71,85,105,0.10)', g1: '#64748B', g2: '#94A3B8' },
  },
};

/**
 * Unified Model Family Visual Dictionary — guarantees every model uses the exact same
 * signature color and glyph across Ch.02, Ch.06, and Long Scroll.
 */
export function getModelVisual(name: string, isDark: boolean, idx = 0): ModelVisual {
  const l = String(name || '').toLowerCase();
  if (l.includes('claude')) {
    if (l.includes('opus')) {
      return {
        family: 'claude',
        color: isDark ? '#F59E0B' : '#B45309',
        alt: isDark ? '#FCD34D' : '#D97706',
        soft: isDark ? 'rgba(245,158,11,0.18)' : 'rgba(180,83,9,0.10)',
        bg: ['#150E06', '#1F150B', '#090705'],
        g1: '#F59E0B',
        g2: '#EA580C',
      };
    }
    if (l.includes('sonnet')) {
      return {
        family: 'claude_hollow',
        color: isDark ? '#FB7185' : '#E11D48',
        alt: isDark ? '#FDA4AF' : '#BE123C',
        soft: isDark ? 'rgba(251,113,133,0.18)' : 'rgba(225,29,72,0.10)',
        bg: ['#180A11', '#220E19', '#0A0609'],
        g1: '#F43F5E',
        g2: '#FB923C',
      };
    }
    return {
      family: 'claude',
      color: isDark ? '#FDBA74' : '#EA580C',
      alt: isDark ? '#FED7AA' : '#C2410C',
      soft: isDark ? 'rgba(253,186,116,0.18)' : 'rgba(234,88,12,0.10)',
      bg: ['#180E08', '#22140B', '#0A0705'],
      g1: '#F97316',
      g2: '#F59E0B',
    };
  }
  if (l.includes('gemini')) {
    if (l.includes('flash')) {
      return {
        family: 'gemini',
        color: isDark ? '#2DD4BF' : '#0D9488',
        alt: isDark ? '#5EEAD4' : '#0F766E',
        soft: isDark ? 'rgba(45,212,191,0.18)' : 'rgba(13,148,136,0.10)',
        bg: ['#061618', '#092226', '#040B0D'],
        g1: '#14B8A6',
        g2: '#38BDF8',
      };
    }
    return {
      family: 'gemini',
      color: isDark ? '#38BDF8' : '#0284C7',
      alt: isDark ? '#7DD3FC' : '#1D4ED8',
      soft: isDark ? 'rgba(56,189,248,0.18)' : 'rgba(2,132,199,0.10)',
      bg: ['#061121', '#0A1B33', '#040912'],
      g1: '#0EA5E9',
      g2: '#6366F1',
    };
  }
  if (/(gpt|openai|codex|\bo[134]\b)/.test(l)) {
    return {
      family: 'gpt',
      color: isDark ? '#34D399' : '#059669',
      alt: isDark ? '#6EE7B7' : '#047857',
      soft: isDark ? 'rgba(52,211,153,0.18)' : 'rgba(5,150,105,0.10)',
      bg: ['#051814', '#08241E', '#040D0B'],
      g1: '#10B981',
      g2: '#2DD4BF',
    };
  }
  const fallbacks = isDark ? ['#A78BFA', '#60A5FA', '#F472B6'] : ['#6D28D9', '#2563EB', '#BE185D'];
  const c = fallbacks[idx % fallbacks.length] ?? (isDark ? '#A78BFA' : '#6D28D9');
  return {
    family: 'other',
    color: c,
    alt: c,
    soft: isDark ? 'rgba(167,139,250,0.18)' : 'rgba(109,40,217,0.10)',
    bg: ['#0E0B1D', '#16112D', '#070610'],
    g1: '#8B5CF6',
    g2: '#3B82F6',
  };
}

function makeAtmosphere(palette: AtmospherePaletteInput, isDark: boolean): SlideAtmosphere {
  if (isDark) {
    const bg = palette.bg ?? ['#060B18', '#0C162D', '#050811'];
    return {
      bgTop: bg[0],
      bgMid: bg[1],
      bgBottom: bg[2],
      g1: palette.g1,
      g2: palette.g2,
      g1Cx: palette.g1Cx ?? '82%',
      g1Cy: palette.g1Cy ?? '16%',
      g1Op: palette.g1Op ?? 0.30,
      g2Cx: palette.g2Cx ?? '16%',
      g2Cy: palette.g2Cy ?? '84%',
      g2Op: palette.g2Op ?? 0.20,
      accent: palette.accent,
      alt: palette.alt,
      soft: palette.soft,
      textPrimary: '#F8FAFC',
      textSecondary: '#CBD5E1',
      textMuted: '#889AB5',
      surface: 'rgba(255,255,255,0.048)',
      surfaceAlt: 'rgba(255,255,255,0.075)',
      border: 'rgba(255,255,255,0.10)',
      borderStrong: 'rgba(255,255,255,0.19)',
      rimStart: 'rgba(255,255,255,0.28)',
      rimEnd: 'rgba(255,255,255,0.03)',
      track: 'rgba(255,255,255,0.10)',
      isDark: true,
    };
  }
  const lightBg = palette.lightBg ?? ['#FAF9F6', '#F4F5F9', '#ECEFF6'];
  return {
    bgTop: lightBg[0],
    bgMid: lightBg[1],
    bgBottom: lightBg[2],
    g1: palette.g1,
    g2: palette.g2,
    g1Cx: palette.g1Cx ?? '84%',
    g1Cy: palette.g1Cy ?? '14%',
    g1Op: 0.13,
    g2Cx: palette.g2Cx ?? '14%',
    g2Cy: palette.g2Cy ?? '84%',
    g2Op: 0.08,
    accent: palette.accent,
    alt: palette.alt,
    soft: palette.soft,
    textPrimary: '#0F172A',
    textSecondary: '#475569',
    textMuted: '#64748B',
    surface: '#FFFFFF',
    surfaceAlt: '#FFFFFF',
    border: 'rgba(15,23,42,0.08)',
    borderStrong: 'rgba(15,23,42,0.14)',
    rimStart: 'rgba(15,23,42,0.12)',
    rimEnd: 'rgba(15,23,42,0.035)',
    track: 'rgba(15,23,42,0.075)',
    isDark: false,
  };
}

export function getChapterAtmosphere(
  slideId: AnnualSlideId,
  annual: AnnualReport,
  theme?: PosterTheme,
): SlideAtmosphere {
  const isDark = theme !== 'light';
  if (slideId === 'cover') {
    return makeAtmosphere(
      isDark
        ? {
            bg: ['#060B18', '#0C162D', '#050811'],
            accent: '#60A5FA',
            alt: '#38BDF8',
            soft: 'rgba(96,165,250,0.18)',
            g1: '#3B82F6',
            g2: '#06B6D4',
            g1Cx: '50%',
            g1Cy: '30%',
            g1Op: 0.30,
          }
        : {
            lightBg: ['#E8F0FC', '#DCE8FA', '#D0E0F7'],
            accent: '#1D4ED8',
            alt: '#0284C7',
            soft: 'rgba(29,78,216,0.10)',
            g1: '#3B82F6',
            g2: '#06B6D4',
            g1Cx: '50%',
            g1Cy: '26%',
          },
      isDark,
    );
  }
  if (slideId === 'model_journey') {
    const top1Name = annual.model_bond?.top_model_display_name
      || annual.model_bond?.top_model
      || 'Claude Opus 4.6';
    const mv = getModelVisual(top1Name, isDark, 0);
    return makeAtmosphere(
      {
        bg: mv.bg,
        lightBg: ['#FCEBE3', '#F9DDD0', '#F4CEBC'],
        accent: mv.color,
        alt: mv.alt,
        soft: mv.soft,
        g1: mv.g1,
        g2: mv.g2,
        g1Cx: '78%',
        g1Cy: '22%',
        g1Op: 0.28,
      },
      isDark,
    );
  }
  if (slideId === 'compute_alchemy') {
    return makeAtmosphere(
      isDark
        ? {
            bg: ['#051516', '#081E21', '#040A0E'],
            accent: '#2DD4BF',
            alt: '#60A5FA',
            soft: 'rgba(45,212,191,0.17)',
            g1: '#10B981',
            g2: '#2563EB',
            g1Cx: '22%',
            g1Cy: '22%',
            g1Op: 0.28,
          }
        : {
            lightBg: ['#E2F5EC', '#D1EEE0', '#C0E6D4'],
            accent: '#047857',
            alt: '#1D4ED8',
            soft: 'rgba(4,120,87,0.10)',
            g1: '#10B981',
            g2: '#3B82F6',
            g1Cx: '22%',
            g1Cy: '20%',
          },
      isDark,
    );
  }
  if (slideId === 'rhythm_and_depth') {
    return makeAtmosphere(
      isDark
        ? {
            bg: ['#130D08', '#17110C', '#070606'],
            accent: '#F59E0B',
            alt: '#FB923C',
            soft: 'rgba(245,158,11,0.18)',
            g1: '#F59E0B',
            g2: '#EA580C',
            g1Cx: '50%',
            g1Cy: '34%',
            g1Op: 0.26,
            g2Cx: '76%',
            g2Cy: '84%',
            g2Op: 0.20,
          }
        : {
            lightBg: ['#FBF0D9', '#F6E4BE', '#F0D8A6'],
            accent: '#B45309',
            alt: '#C2410C',
            soft: 'rgba(180,83,9,0.10)',
            g1: '#F59E0B',
            g2: '#EA580C',
            g1Cx: '50%',
            g1Cy: '32%',
          },
      isDark,
    );
  }
  if (slideId === 'memorable_moments') {
    return makeAtmosphere(
      isDark
        ? {
            bg: ['#0C0815', '#150F22', '#07050C'],
            accent: '#FCD34D',
            alt: '#F472B6',
            soft: 'rgba(252,211,77,0.16)',
            g1: '#D97706',
            g2: '#DB2777',
            g1Cx: '82%',
            g1Cy: '18%',
            g1Op: 0.25,
            g2Cx: '18%',
            g2Cy: '78%',
            g2Op: 0.16,
          }
        : {
            lightBg: ['#FAE6EE', '#F5D6E3', '#EFC6D7'],
            accent: '#B45309',
            alt: '#BE185D',
            soft: 'rgba(180,83,9,0.10)',
            g1: '#F59E0B',
            g2: '#EC4899',
            g1Cx: '82%',
            g1Cy: '18%',
          },
      isDark,
    );
  }
  const archId = annual.profile?.archetype_id || 'steady_craftsman';
  const spec = ARCHETYPE_THEMES[archId] ?? ARCHETYPE_THEMES.steady_craftsman!;
  return makeAtmosphere(
    isDark
      ? { ...spec.dark, g1Cx: '84%', g1Cy: '14%', g1Op: 0.36 }
      : { ...spec.light, lightBg: ['#DEF2F3', '#CBEAEA', '#B8E2E2'], g1Cx: '84%', g1Cy: '14%' },
    isDark,
  );
}

export function splitBrandAndModel(displayName: string): { brand: string | null; model: string } {
  const s = String(displayName || '').trim();
  const cm = s.match(/^Claude\s+(.+)$/i);
  if (cm && cm[1]) return { brand: 'ANTHROPIC · CLAUDE', model: cm[1].trim() };
  if (/^Gemini\b/i.test(s)) return { brand: 'GOOGLE', model: s };
  if (/^(GPT|o[134]\b)/i.test(s)) return { brand: 'OPENAI', model: s };
  if (/^DeepSeek\b/i.test(s)) return { brand: 'DEEPSEEK', model: s };
  if (/^Qwen\b/i.test(s)) return { brand: 'ALIBABA · QWEN', model: s };
  return { brand: null, model: s };
}

export function getChronotypePersonaLabel(
  chronotypeId: string | undefined,
  peakHour: number | null | undefined,
  isEn: boolean,
): string {
  // Respect chronotype_id guardrails from usage-insights (e.g. <5 calls stays daylight_cadence; 22:00 is evening_sprinter)
  switch (chronotypeId) {
    case 'night_owl':
      return isEn ? 'Night Architect' : '深夜星轨建筑师';
    case 'early_bird':
      return isEn ? 'Early Bird' : '晨光早鸟流';
    case 'evening_sprinter':
      return isEn ? 'Evening Sprinter' : '晚间黄金冲刺';
    case 'morning_builder':
      return isEn ? 'Morning Flow' : '上午高效心流';
    case 'afternoon_focus':
      return isEn ? 'Afternoon Focus' : '午后深潜工匠';
    case 'daylight_cadence':
      return isEn ? 'Balanced Cadence' : '稳健日间节拍';
    default:
      break;
  }
  if (typeof peakHour === 'number') {
    if (peakHour >= 23 || peakHour <= 4) return isEn ? 'Night Architect' : '深夜星轨建筑师';
    if (peakHour >= 5 && peakHour <= 8) return isEn ? 'Early Bird' : '晨光早鸟流';
    if (peakHour >= 9 && peakHour <= 12) return isEn ? 'Morning Flow' : '上午高效心流';
    if (peakHour >= 13 && peakHour <= 18) return isEn ? 'Afternoon Focus' : '午后深潜工匠';
    return isEn ? 'Evening Sprinter' : '晚间黄金冲刺';
  }
  return isEn ? 'Balanced Cadence' : '稳健编码节拍';
}

export function getWeekdayLabel(idx: number | null | undefined, isEn: boolean): string {
  const zh = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const en = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  if (typeof idx !== 'number' || idx < 0 || idx > 6) return '—';
  return (isEn ? en[idx] : zh[idx]) ?? '—';
}
