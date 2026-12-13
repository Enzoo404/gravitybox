export type PosterTheme = 'dark' | 'light';
export type PosterAspect = '3:4' | '4:5' | '9:16';
export type PosterKind = 'card' | 'annual_slide' | 'annual_summary' | 'annual_long' | 'annual_pdf_pages';

export interface PosterRenderOptions {
  /** Shared annual artwork. Keep the editorial renderer available for existing library consumers. */
  annualStyle?: 'orbit' | 'editorial';
  theme?: PosterTheme;
  /** Applies to single-card Insight posters (annual posters use a clean 48px colophon without QR). */
  showQrCode?: boolean;
  nickname?: string | null;
  aspect?: PosterAspect;
  subMode?: number;
  seriesId?: string;
  /** Legacy compatibility option (annual 5.0 posters always omit QR for clean editorial framing). */
  qrOnAllPages?: boolean;
  /** In-app preview mode: hide SVG masthead progress dots when native window renders top progress bars. */
  hideProgressDots?: boolean;
  /** Hide all API-equivalent dollar figures across annual posters, replacing them with reuse/hit-rate metrics. */
  hideEquivalentCost?: boolean;
  /** Disable subtle raster film-grain overlay when generating multi-page vector PDF exports. */
  forPdf?: boolean;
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

// Official GravityBox Dual-Arch Vector Geometry (normalized in 0..100 space, symmetric around x = 50)
export const GRAVITY_ARCH_OUTER_PATH =
  'M50 13.2 C38.6 13.2 33.4 24.4 29.8 36.2 C25.6 50.4 22.8 63.8 16.8 74.8 C14.0 79.8 11.4 82.6 10.2 84.8 C9.4 86.3 11.2 87.8 13.5 86.8 C21.8 83.2 28.4 72.8 33.6 63.2 C38.0 55.2 42.8 52.8 50.0 52.8 C57.2 52.8 62.0 55.2 66.4 63.2 C71.6 72.8 78.2 83.2 86.5 86.8 C88.8 87.8 90.6 86.3 89.8 84.8 C88.6 82.6 86.0 79.8 83.2 74.8 C77.2 63.8 74.4 50.4 70.2 36.2 C66.6 24.4 61.4 13.2 50 13.2 Z';

export const GRAVITY_ARCH_INNER_PATH =
  'M50 54.6 C44.2 54.6 41.6 61.4 39.6 69.2 C38.0 75.5 35.8 80.5 33.4 83.8 C32.8 84.9 34.0 85.9 35.4 85.4 C39.4 83.8 42.4 78.5 44.5 74.6 C46.2 71.5 47.9 70.8 50.0 70.8 C52.1 70.8 53.8 71.5 55.5 74.6 C57.6 78.5 60.6 83.8 64.6 85.4 C66.0 85.9 67.2 84.9 66.6 83.8 C64.2 80.5 62.0 75.5 60.4 69.2 C58.4 61.4 55.8 54.6 50 54.6 Z';

export interface SlideAtmosphere {
  bgTop: string;
  bgMid: string;
  bgBottom: string;
  g1: string;
  g2: string;
  g1Cx: string;
  g1Cy: string;
  g1Op: number;
  g2Cx: string;
  g2Cy: string;
  g2Op: number;
  accent: string;
  alt: string;
  soft: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  borderStrong: string;
  rimStart: string;
  rimEnd: string;
  track: string;
  isDark: boolean;
}

export interface ModelVisual {
  family: 'claude' | 'claude_hollow' | 'gemini' | 'gpt' | 'other';
  color: string;
  alt: string;
  soft: string;
  bg: [string, string, string];
  g1: string;
  g2: string;
}

export interface AnnualSlideRenderContext {
  width: number;
  height: number;
  padX: number;
  innerW: number;
  isEn: boolean;
  hideCost: boolean;
  atm: SlideAtmosphere;
  uid: string;
  footerY: number;
  extraDefs: string[];
}
