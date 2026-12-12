import type { AnnualReport, AnnualSlideId } from '../annual-report.js';
import type { ModelVisual, PosterTheme, SlideAtmosphere } from './types.js';

export const SANS_FONT =
  "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', 'Segoe UI', 'Microsoft YaHei', sans-serif";
export const MONO_FONT = "'SF Mono', ui-monospace, 'Cascadia Mono', Menlo, Consolas, monospace";
export const SERIF_FONT = "Georgia, 'Songti SC', 'STSong', 'Noto Serif SC', serif";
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
    dark: { bg: ['#0F0E15', '#0D0C12', '#0A090E'], accent: '#A29BFA', alt: '#C4B5FD', soft: 'rgba(162,155,250,0.14)', g1: '#4F46B5', g2: '#7C3AED' },
    light: { accent: '#312E81', alt: '#4338CA', soft: 'rgba(49,46,129,0.10)', g1: '#4338CA', g2: '#6366F1' },
  },
  marathon_debugger: {
    fallbackTitleZh: '长线程攻坚者',
    fallbackTitleEn: 'Marathon Debugger',
    fallbackTaglineZh: '不揪出根因绝不离席，能在一条长线程里硬刚到底。',
    fallbackTaglineEn: 'Refuses to let go until root cause is cracked—no matter how deep the thread.',
    dark: { bg: ['#0D1016', '#0B0E14', '#080A0F'], accent: '#7CA8F8', alt: '#5FD1D8', soft: 'rgba(124,168,248,0.14)', g1: '#2563EB', g2: '#0891B2' },
    light: { accent: '#1E40AF', alt: '#0E7490', soft: 'rgba(30,64,175,0.10)', g1: '#2563EB', g2: '#0891B2' },
  },
  night_builder: {
    fallbackTitleZh: '午夜星轨建筑师',
    fallbackTitleEn: 'Midnight Architect',
    fallbackTaglineZh: '当整座城市沉入夜色，恰是你灵感最锋利、交付最快的时候。',
    fallbackTaglineEn: 'Does their sharpest engineering after the rest of the world goes quiet.',
    dark: { bg: ['#120F0B', '#0F0D09', '#0B0907'], accent: '#EDAD58', alt: '#C4B5FD', soft: 'rgba(237,173,88,0.14)', g1: '#B86614', g2: '#6D28D9' },
    light: { accent: '#A84E10', alt: '#6D28D9', soft: 'rgba(168,78,16,0.10)', g1: '#C96A1C', g2: '#7C3AED' },
  },
  cache_architect: {
    fallbackTitleZh: '上下文炼金师',
    fallbackTitleEn: 'Context Alchemist',
    fallbackTaglineZh: '每一轮上下文都精打细算，把缓存复用化为惊人算力复利。',
    fallbackTaglineEn: 'Turns disciplined context reuse into extraordinary compounding compute leverage.',
    dark: { bg: ['#0B1211', '#09100F', '#080D0C'], accent: '#5FD1AD', alt: '#5EEAD4', soft: 'rgba(95,209,173,0.14)', g1: '#157A5E', g2: '#0F766E' },
    light: { accent: '#0F6B54', alt: '#0F766E', soft: 'rgba(15,107,84,0.10)', g1: '#148468', g2: '#0F766E' },
  },
  high_velocity_shipper: {
    fallbackTitleZh: '高频冲刺手',
    fallbackTitleEn: 'Velocity Shipper',
    fallbackTaglineZh: '极速验证、小步快跑，用高密度对话把想法火速落成代码。',
    fallbackTaglineEn: 'Turns ideas into shipped code through rapid-fire daily feedback loops.',
    dark: { bg: ['#130E0B', '#100C09', '#0B0907'], accent: '#E89B58', alt: '#F2C96B', soft: 'rgba(232,155,88,0.14)', g1: '#C25B20', g2: '#B45309' },
    light: { accent: '#A44A18', alt: '#B45309', soft: 'rgba(164,74,24,0.10)', g1: '#C25B20', g2: '#D97706' },
  },
  polyglot_orchestrator: {
    fallbackTitleZh: '多模调度官',
    fallbackTitleEn: 'Model Orchestrator',
    fallbackTaglineZh: '轻重任务各派其将，在不同模型梯队间游刃有余地切换。',
    fallbackTaglineEn: 'Dispatches the right model tier for every problem, balancing speed and depth.',
    dark: { bg: ['#130D10', '#100B0E', '#0B080A'], accent: '#E87A90', alt: '#A29BFA', soft: 'rgba(232,122,144,0.14)', g1: '#9F2242', g2: '#4F46B5' },
    light: { accent: '#9B1D3B', alt: '#3730A3', soft: 'rgba(155,29,59,0.10)', g1: '#B8294B', g2: '#4338CA' },
  },
  loyal_craftsman: {
    fallbackTitleZh: '单核精耕匠',
    fallbackTitleEn: 'Single-Engine Purist',
    fallbackTaglineZh: '认准最契合的主力引擎一路深耕，越磨合越有心领神会的默契。',
    fallbackTaglineEn: 'Finds one trusted primary engine and builds deep mastery with it.',
    dark: { bg: ['#0E0F14', '#0C0D12', '#0A0B0F'], accent: '#82A6FF', alt: '#64A8EC', soft: 'rgba(130,166,255,0.14)', g1: '#3B63D6', g2: '#2264A8' },
    light: { accent: '#1E40AF', alt: '#2264A8', soft: 'rgba(30,64,175,0.10)', g1: '#2563EB', g2: '#2264A8' },
  },
  multi_host_engineer: {
    fallbackTitleZh: '多端远征工程师',
    fallbackTitleEn: 'Multi-Host Voyager',
    fallbackTaglineZh: '在本机工作区与远端 SSH 集群间自由穿梭，工程疆域不受边界所限。',
    fallbackTaglineEn: 'Moves fluidly between local workspaces and remote SSH hosts without breaking flow.',
    dark: { bg: ['#0B1115', '#090F13', '#070B0E'], accent: '#5FD1D8', alt: '#5FD1AD', soft: 'rgba(95,209,216,0.14)', g1: '#0E7490', g2: '#157A5E' },
    light: { accent: '#0E6B7E', alt: '#0F6B54', soft: 'rgba(14,107,126,0.10)', g1: '#0E7490', g2: '#0F6B54' },
  },
  steady_craftsman: {
    fallbackTitleZh: '常青工匠',
    fallbackTitleEn: 'Steady Craftsman',
    fallbackTaglineZh: '不疾不徐、日日精进，用最稳定克制的节拍写出可靠工程。',
    fallbackTaglineEn: 'Shows up with calm, reliable engineering cadence day after day.',
    dark: { bg: ['#0C1112', '#0A0E10', '#080B0C'], accent: '#6BD4C0', alt: '#82A6FF', soft: 'rgba(107,212,192,0.14)', g1: '#0F766E', g2: '#2563EB' },
    light: { accent: '#0F6B54', alt: '#1E40AF', soft: 'rgba(15,107,84,0.10)', g1: '#0F766E', g2: '#2563EB' },
  },
  calibrating: {
    fallbackTitleZh: '画像校准中',
    fallbackTitleEn: 'Calibrating Profile',
    fallbackTaglineZh: '样本仍在积累中，达到 15 次调用且覆盖 3 个活跃日后解锁专属工程原型。',
    fallbackTaglineEn: 'Still gathering signal — unlocks your engineering archetype after 15 calls across 3 active days.',
    dark: { bg: ['#0E0F14', '#0C0D12', '#0A0B0F'], accent: '#82A6FF', alt: '#9E96B8', soft: 'rgba(130,166,255,0.14)', g1: '#3B63D6', g2: '#64748B' },
    light: { accent: '#1E40AF', alt: '#475569', soft: 'rgba(30,64,175,0.10)', g1: '#2563EB', g2: '#64748B' },
  },
  uncalibrated: {
    fallbackTitleZh: '待记录样本',
    fallbackTitleEn: 'Awaiting Records',
    fallbackTaglineZh: '当前筛选范围内尚无本地用量记录，开始编码后自动生成画像。',
    fallbackTaglineEn: 'No local usage records in this filter yet. Start coding to build your profile.',
    dark: { bg: ['#0E0F14', '#0C0D12', '#0A0B0F'], accent: '#9E96B8', alt: '#7E7870', soft: 'rgba(158,150,184,0.14)', g1: '#475569', g2: '#334155' },
    light: { accent: '#475569', alt: '#736C62', soft: 'rgba(71,85,105,0.10)', g1: '#64748B', g2: '#94A3B8' },
  },
};

/**
 * Unified Editorial Model Family Visual Dictionary — rich printed-ink palette across Ch.02, Ch.06, and Long Scroll.
 */
export function getModelVisual(name: string, isDark: boolean, idx = 0): ModelVisual {
  const l = String(name || '').toLowerCase();
  if (l.includes('claude')) {
    if (l.includes('opus')) {
      return {
        family: 'claude',
        color: isDark ? '#E59F4E' : '#A44A18',
        alt: isDark ? '#F0B870' : '#C25B20',
        soft: isDark ? 'rgba(229,159,78,0.15)' : 'rgba(164,74,24,0.10)',
        bg: ['#120F0D', '#0F0C0A', '#0B0908'],
        g1: '#C25B20',
        g2: '#B45309',
      };
    }
    if (l.includes('sonnet')) {
      return {
        family: 'claude_hollow',
        color: isDark ? '#DF6E86' : '#B83353',
        alt: isDark ? '#EE94A6' : '#9B1D3B',
        soft: isDark ? 'rgba(223,110,134,0.15)' : 'rgba(184,51,83,0.10)',
        bg: ['#130D10', '#100B0D', '#0B080A'],
        g1: '#B83353',
        g2: '#9F2242',
      };
    }
    return {
      family: 'claude',
      color: isDark ? '#E8A55C' : '#B45309',
      alt: isDark ? '#F3C082' : '#9E4716',
      soft: isDark ? 'rgba(232,165,92,0.15)' : 'rgba(180,83,9,0.10)',
      bg: ['#120F0C', '#0F0C0A', '#0B0907'],
      g1: '#C25B20',
      g2: '#B45309',
    };
  }
  if (l.includes('gemini')) {
    if (l.includes('flash')) {
      return {
        family: 'gemini',
        color: isDark ? '#5FD1AD' : '#0F6B54',
        alt: isDark ? '#7CE0C1' : '#0F766E',
        soft: isDark ? 'rgba(95,209,173,0.15)' : 'rgba(15,107,84,0.10)',
        bg: ['#0B1211', '#09100F', '#080D0C'],
        g1: '#148468',
        g2: '#2264A8',
      };
    }
    return {
      family: 'gemini',
      color: isDark ? '#64A8EC' : '#2264A8',
      alt: isDark ? '#8AC0F5' : '#1E40AF',
      soft: isDark ? 'rgba(100,168,236,0.15)' : 'rgba(34,100,168,0.10)',
      bg: ['#0D1016', '#0B0E14', '#080A0F'],
      g1: '#2264A8',
      g2: '#3B63D6',
    };
  }
  if (/(gpt|openai|codex|\bo[134]\b)/.test(l)) {
    return {
      family: 'gpt',
      color: isDark ? '#5FD1AD' : '#0F6B54',
      alt: isDark ? '#7EE0C2' : '#047857',
      soft: isDark ? 'rgba(95,209,173,0.15)' : 'rgba(15,107,84,0.10)',
      bg: ['#0B1211', '#09100F', '#080D0C'],
      g1: '#157A5E',
      g2: '#0F766E',
    };
  }
  const fallbacks = isDark ? ['#9E96B8', '#82A6FF', '#DF6E86'] : ['#5B5478', '#2264A8', '#9B1D3B'];
  // Deterministic name-based index so the same custom/other model always keeps one consistent color across bars, eras, and hero.
  let nameHash = 0;
  for (let i = 0; i < l.length; i++) nameHash = (nameHash * 31 + l.charCodeAt(i)) >>> 0;
  const pickIdx = l.length > 0 ? nameHash % fallbacks.length : Math.abs(idx) % fallbacks.length;
  const c = fallbacks[pickIdx] ?? (isDark ? '#9E96B8' : '#5B5478');
  return {
    family: 'other',
    color: c,
    alt: c,
    soft: isDark ? 'rgba(158,150,184,0.15)' : 'rgba(91,84,120,0.10)',
    bg: ['#0F0E15', '#0D0C12', '#0A090E'],
    g1: '#6C6478',
    g2: '#4F46B5',
  };
}

/**
 * Derive a refined 5-level ink scale from any hex accent color for Editorial heatmaps.
 */
export function buildHeatmapLevels(hex: string, isDark: boolean): [string, string, string, string, string] {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  const r = m ? parseInt(m[1]!, 16) : (isDark ? 162 : 49);
  const g = m ? parseInt(m[2]!, 16) : (isDark ? 155 : 46);
  const b = m ? parseInt(m[3]!, 16) : (isDark ? 250 : 129);
  if (isDark) {
    return [
      'rgba(244,240,232,0.065)',
      `rgba(${r},${g},${b},0.25)`,
      `rgba(${r},${g},${b},0.48)`,
      `rgba(${r},${g},${b},0.74)`,
      `rgb(${Math.min(255, r + 16)},${Math.min(255, g + 16)},${Math.min(255, b + 16)})`,
    ];
  }
  return [
    'rgba(24,23,21,0.055)',
    `rgba(${r},${g},${b},0.21)`,
    `rgba(${r},${g},${b},0.44)`,
    `rgba(${r},${g},${b},0.70)`,
    `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`,
  ];
}

function makeAtmosphere(palette: AtmospherePaletteInput, isDark: boolean): SlideAtmosphere {
  if (isDark) {
    const bg = palette.bg ?? ['#0E0F14', '#0C0D12', '#0A0B0F'];
    return {
      bgTop: bg[0],
      bgMid: bg[1],
      bgBottom: bg[2],
      g1: palette.g1,
      g2: palette.g2,
      g1Cx: palette.g1Cx ?? '82%',
      g1Cy: palette.g1Cy ?? '18%',
      g1Op: palette.g1Op ?? 0.16,
      g2Cx: palette.g2Cx ?? '18%',
      g2Cy: palette.g2Cy ?? '84%',
      g2Op: palette.g2Op ?? 0.09,
      accent: palette.accent,
      alt: palette.alt,
      soft: palette.soft,
      textPrimary: '#F4F0E8',
      textSecondary: '#C9C2B6',
      textMuted: '#8E887E',
      surface: 'rgba(244,240,232,0.038)',
      surfaceAlt: 'rgba(244,240,232,0.062)',
      border: 'rgba(244,240,232,0.12)',
      borderStrong: 'rgba(244,240,232,0.24)',
      rimStart: 'rgba(244,240,232,0.18)',
      rimEnd: 'rgba(244,240,232,0.03)',
      track: 'rgba(244,240,232,0.11)',
      isDark: true,
    };
  }
  const lightBg = palette.lightBg ?? ['#F7F4EE', '#F3EFE6', '#EFECE3'];
  return {
    bgTop: lightBg[0],
    bgMid: lightBg[1],
    bgBottom: lightBg[2],
    g1: palette.g1,
    g2: palette.g2,
    g1Cx: palette.g1Cx ?? '82%',
    g1Cy: palette.g1Cy ?? '18%',
    g1Op: palette.g1Op ?? 0.085,
    g2Cx: palette.g2Cx ?? '18%',
    g2Cy: palette.g2Cy ?? '84%',
    g2Op: palette.g2Op ?? 0.05,
    accent: palette.accent,
    alt: palette.alt,
    soft: palette.soft,
    textPrimary: '#181715',
    textSecondary: '#46413A',
    textMuted: '#736C62',
    surface: 'rgba(255,253,248,0.50)',
    surfaceAlt: 'rgba(255,253,248,0.62)',
    border: 'rgba(24,23,21,0.11)',
    borderStrong: 'rgba(24,23,21,0.24)',
    rimStart: 'rgba(24,23,21,0.11)',
    rimEnd: 'rgba(24,23,21,0.03)',
    track: 'rgba(24,23,21,0.09)',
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
            bg: ['#0E0F14', '#0C0D12', '#0A0B0F'],
            accent: '#82A6FF',
            alt: '#64A8EC',
            soft: 'rgba(130,166,255,0.14)',
            g1: '#3B63D6',
            g2: '#2264A8',
            g1Cx: '84%',
            g1Cy: '20%',
          }
        : {
            lightBg: ['#F7F4EE', '#F3EFE7', '#EFECE3'],
            accent: '#1E40AF',
            alt: '#2264A8',
            soft: 'rgba(30,64,175,0.10)',
            g1: '#2563EB',
            g2: '#1E40AF',
            g1Cx: '84%',
            g1Cy: '20%',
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
        lightBg: ['#F8F4EC', '#F4EEE4', '#F0E9DD'],
        accent: mv.color,
        alt: mv.alt,
        soft: mv.soft,
        g1: mv.g1,
        g2: mv.g2,
        g1Cx: '82%',
        g1Cy: '24%',
      },
      isDark,
    );
  }
  if (slideId === 'compute_alchemy') {
    return makeAtmosphere(
      isDark
        ? {
            bg: ['#0B1211', '#09100F', '#080D0C'],
            accent: '#5FD1AD',
            alt: '#7CE0C1',
            soft: 'rgba(95,209,173,0.14)',
            g1: '#157A5E',
            g2: '#0F766E',
            g1Cx: '32%',
            g1Cy: '40%',
          }
        : {
            lightBg: ['#F3F5F1', '#EEF2ED', '#E9EFEA'],
            accent: '#0F6B54',
            alt: '#148468',
            soft: 'rgba(15,107,84,0.10)',
            g1: '#148468',
            g2: '#0F6B54',
            g1Cx: '32%',
            g1Cy: '40%',
          },
      isDark,
    );
  }
  if (slideId === 'rhythm_and_depth') {
    return makeAtmosphere(
      isDark
        ? {
            bg: ['#120F0B', '#0F0D09', '#0B0907'],
            accent: '#EDAD58',
            alt: '#F0B870',
            soft: 'rgba(237,173,88,0.14)',
            g1: '#B86614',
            g2: '#C25B20',
            g1Cx: '50%',
            g1Cy: '44%',
          }
        : {
            lightBg: ['#F8F3E9', '#F4EDE0', '#EFE7D6'],
            accent: '#A84E10',
            alt: '#C96A1C',
            soft: 'rgba(168,78,16,0.10)',
            g1: '#C96A1C',
            g2: '#A84E10',
            g1Cx: '50%',
            g1Cy: '44%',
          },
      isDark,
    );
  }
  if (slideId === 'memorable_moments') {
    return makeAtmosphere(
      isDark
        ? {
            bg: ['#130D10', '#100B0D', '#0B080A'],
            accent: '#E87A90',
            alt: '#F098AA',
            soft: 'rgba(232,122,144,0.14)',
            g1: '#9F2242',
            g2: '#B83353',
            g1Cx: '18%',
            g1Cy: '30%',
          }
        : {
            lightBg: ['#F8F2EF', '#F4ECE8', '#F0E6E2'],
            accent: '#9B1D3B',
            alt: '#B8294B',
            soft: 'rgba(155,29,59,0.10)',
            g1: '#B8294B',
            g2: '#9B1D3B',
            g1Cx: '18%',
            g1Cy: '30%',
          },
      isDark,
    );
  }
  const archId = annual.profile?.archetype_id || 'steady_craftsman';
  const spec = ARCHETYPE_THEMES[archId] ?? ARCHETYPE_THEMES.steady_craftsman!;
  return makeAtmosphere(
    isDark
      ? { ...spec.dark, g1Cx: '84%', g1Cy: '18%' }
      : { ...spec.light, lightBg: ['#F5F4F0', '#F1EFE9', '#ECEAE3'], g1Cx: '84%', g1Cy: '18%' },
    isDark,
  );
}

export function getLongScrollAtmosphere(annual: AnnualReport, theme?: PosterTheme): SlideAtmosphere {
  const isDark = theme !== 'light';
  const top1Name = annual.model_bond?.top_model_display_name
    || annual.model_bond?.top_model
    || 'Claude Opus 4.6';
  const mv = getModelVisual(top1Name, isDark, 0);
  return makeAtmosphere(
    {
      bg: isDark ? ['#100F12', '#0D0C0F', '#0A0A0D'] : undefined,
      lightBg: ['#F7F3EB', '#F3EFE6', '#EFEAE0'],
      accent: mv.color,
      alt: mv.alt,
      soft: mv.soft,
      g1: mv.g1,
      g2: mv.g2,
      g1Cx: '86%',
      g1Cy: '10%',
      g2Cx: '14%',
      g2Cy: '90%',
    },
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
  switch (chronotypeId) {
    case 'midnight_owl':
    case 'night_owl':
      return isEn ? 'Night Architect' : '深夜星轨建筑师';
    case 'early_riser':
    case 'early_bird':
      return isEn ? 'Early Bird' : '晨光早鸟流';
    case 'evening_flow':
    case 'evening_sprinter':
      return isEn ? 'Evening Sprinter' : '晚间黄金冲刺';
    case 'split_shift':
      return isEn ? 'Dual-Peak Rhythm' : '双峰分段节律';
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
    if (peakHour >= 13 && peakHour <= 17) return isEn ? 'Afternoon Focus' : '午后深潜工匠';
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
