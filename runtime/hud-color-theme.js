/**
 * HUD 色彩解析、WCAG 对比度核算与原生 Antigravity 主题同步工具。
 * 供 runtime/hud-instance.js 与 dist/hud-runtime.js 复用，保持纯函数/无实例化状态。
 */

/**
 * 上下文进度条同色系渐进演进配色（0% → 100%）：
 * 浅色模式由清透天蓝渐深至深钴蓝；深色模式由柔和冰蓝过渡至饱满电光蓝（避免深底吞色）。
 */
export function computeContextProgressColor(ratio, isDark = false) {
  const r = Math.min(1, Math.max(0, Number(ratio) || 0));
  const stops = isDark
    ? [
        [147, 197, 253], // #93C5FD
        [88, 155, 255],  // #589BFF
        [37, 99, 235],   // #2563EB
      ]
    : [
        [132, 186, 255], // #84BAFF
        [49, 134, 255],  // #3186FF
        [20, 73, 196],   // #1449C4
      ];
  const [start, end, t] =
    r <= 0.5 ? [stops[0], stops[1], r * 2] : [stops[1], stops[2], (r - 0.5) * 2];
  const ch = (idx) => Math.round(start[idx] + (end[idx] - start[idx]) * t);
  return `rgb(${ch(0)}, ${ch(1)}, ${ch(2)})`;
}

function clampColorByte(value) {
  return Math.min(255, Math.max(0, value));
}

function clampUnit(value) {
  return Math.min(1, Math.max(0, value));
}

function linearUnitToSrgbByte(c) {
  const clamped = clampUnit(c);
  const srgb =
    clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return clampColorByte(srgb * 255);
}

function srgbByteToLinearUnit(c255) {
  const cs = clampUnit(c255 / 255);
  return cs <= 0.04045 ? cs / 12.92 : Math.pow((cs + 0.055) / 1.055, 2.4);
}

function parseColorAlphaToken(token) {
  if (token === undefined || token === null) return 1;
  const trimmed = String(token).trim();
  if (!trimmed) return NaN;
  if (trimmed.toLowerCase() === 'none') return 0;
  if (trimmed.endsWith('%')) {
    const pct = parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? clampUnit(pct / 100) : NaN;
  }
  const num = parseFloat(trimmed);
  return Number.isFinite(num) ? clampUnit(num) : NaN;
}

function parseRgbChannelToken(token) {
  const trimmed = String(token || '').trim();
  if (!trimmed) return NaN;
  if (trimmed.toLowerCase() === 'none') return 0;
  if (trimmed.endsWith('%')) {
    const pct = parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? clampColorByte((pct / 100) * 255) : NaN;
  }
  const num = parseFloat(trimmed);
  return Number.isFinite(num) ? clampColorByte(num) : NaN;
}

function parseUnitOrPercent(token, percentScale = 1) {
  const trimmed = String(token || '').trim();
  if (!trimmed) return NaN;
  if (trimmed.toLowerCase() === 'none') return 0;
  if (trimmed.endsWith('%')) {
    const pct = parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? (pct / 100) * percentScale : NaN;
  }
  const num = parseFloat(trimmed);
  return Number.isFinite(num) ? num : NaN;
}

function parseHslPercentUnit(token) {
  const trimmed = String(token || '').trim();
  if (!trimmed) return NaN;
  if (trimmed.toLowerCase() === 'none') return 0;
  const rawNum = trimmed.endsWith('%') ? trimmed.slice(0, -1) : trimmed;
  const pct = parseFloat(rawNum);
  return Number.isFinite(pct) ? pct / 100 : NaN;
}

function parseHueDegrees(token) {
  const trimmed = String(token || '').trim().toLowerCase();
  if (!trimmed) return NaN;
  if (trimmed === 'none') return 0;
  const match = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|grad|turn)?$/i);
  if (!match) return NaN;
  const val = Number(match[1]);
  if (!Number.isFinite(val)) return NaN;
  const unit = match[2] || 'deg';
  if (unit === 'rad') return (val * 180) / Math.PI;
  if (unit === 'grad') return val * 0.9;
  if (unit === 'turn') return val * 360;
  return val;
}

function hslToRgbBytes(hDeg, sUnit, lUnit) {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = clampUnit(sUnit);
  const l = clampUnit(lUnit);
  if (s === 0) {
    const gray = clampColorByte(l * 255);
    return { r: gray, g: gray, b: gray };
  }
  const hueToRgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return {
    r: clampColorByte(hueToRgb(p, q, h + 1 / 3) * 255),
    g: clampColorByte(hueToRgb(p, q, h) * 255),
    b: clampColorByte(hueToRgb(p, q, h - 1 / 3) * 255),
  };
}

/**
 * 解析 CSS 颜色字符串（Hex / rgb / rgba / hsl / hsla / color(srgb...) / color(srgb-linear...) / oklab / oklch）
 * @param {string} raw
 * @returns {{ r: number, g: number, b: number, a: number } | null}
 */
export function parseCssColor(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === 'none' || s === 'inherit' || s === 'initial' || s === 'unset') return null;
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };

  const hexMatch = s.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hexMatch) {
    const h = hexMatch[1];
    if (h.length === 3 || h.length === 4) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
        a: h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1,
      };
    }
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }

  const rgbMatch = s.match(/^rgba?\(\s*([^)]+)\s*\)$/);
  if (rgbMatch) {
    const body = rgbMatch[1].trim();
    const slashParts = body.split('/');
    if (slashParts.length > 2) return null;
    const rgbPart = slashParts[0].trim();
    const alphaToken = slashParts.length === 2 ? slashParts[1] : undefined;
    const channels = rgbPart.includes(',')
      ? rgbPart.split(',').map((t) => t.trim())
      : rgbPart.split(/\s+/);
    if (channels.length === 4 && alphaToken === undefined) {
      const r = parseRgbChannelToken(channels[0]);
      const g = parseRgbChannelToken(channels[1]);
      const b = parseRgbChannelToken(channels[2]);
      const a = parseColorAlphaToken(channels[3]);
      if (![r, g, b, a].every(Number.isFinite)) return null;
      return { r, g, b, a };
    }
    if (channels.length !== 3) return null;
    const r = parseRgbChannelToken(channels[0]);
    const g = parseRgbChannelToken(channels[1]);
    const b = parseRgbChannelToken(channels[2]);
    const a = parseColorAlphaToken(alphaToken);
    if (![r, g, b, a].every(Number.isFinite)) return null;
    return { r, g, b, a };
  }

  const hslMatch = s.match(/^hsla?\(\s*([^)]+)\s*\)$/);
  if (hslMatch) {
    const body = hslMatch[1].trim();
    const slashParts = body.split('/');
    if (slashParts.length > 2) return null;
    const hslPart = slashParts[0].trim();
    const alphaToken = slashParts.length === 2 ? slashParts[1] : undefined;
    const channels = hslPart.includes(',')
      ? hslPart.split(',').map((t) => t.trim())
      : hslPart.split(/\s+/);
    if (channels.length !== 3 && !(channels.length === 4 && alphaToken === undefined)) return null;
    const hDeg = parseHueDegrees(channels[0]);
    const sUnit = parseHslPercentUnit(channels[1]);
    const lUnit = parseHslPercentUnit(channels[2]);
    const a = parseColorAlphaToken(channels.length === 4 ? channels[3] : alphaToken);
    if (![hDeg, sUnit, lUnit, a].every(Number.isFinite)) return null;
    const { r, g, b } = hslToRgbBytes(hDeg, sUnit, lUnit);
    return { r, g, b, a };
  }

  const colorSpaceMatch = s.match(/^color\(\s*(srgb|srgb-linear)\s+([^)]+)\s*\)$/);
  if (colorSpaceMatch) {
    const space = colorSpaceMatch[1];
    const slashParts = colorSpaceMatch[2].trim().split('/');
    if (slashParts.length > 2) return null;
    const channels = slashParts[0].trim().split(/\s+/);
    if (channels.length !== 3) return null;
    const c0 = parseUnitOrPercent(channels[0], 1);
    const c1 = parseUnitOrPercent(channels[1], 1);
    const c2 = parseUnitOrPercent(channels[2], 1);
    const a = parseColorAlphaToken(slashParts.length === 2 ? slashParts[1] : undefined);
    if (![c0, c1, c2, a].every(Number.isFinite)) return null;
    if (space === 'srgb-linear') {
      return {
        r: linearUnitToSrgbByte(c0),
        g: linearUnitToSrgbByte(c1),
        b: linearUnitToSrgbByte(c2),
        a,
      };
    }
    return {
      r: clampColorByte(clampUnit(c0) * 255),
      g: clampColorByte(clampUnit(c1) * 255),
      b: clampColorByte(clampUnit(c2) * 255),
      a,
    };
  }

  const oklabMatch = s.match(/^(oklab|oklch)\(\s*([^)]+)\s*\)$/);
  if (oklabMatch) {
    const fn = oklabMatch[1];
    const slashParts = oklabMatch[2].trim().split('/');
    if (slashParts.length > 2) return null;
    const parts = slashParts[0].trim().split(/\s+/);
    if (parts.length !== 3) return null;
    const L = parseUnitOrPercent(parts[0], 1);
    let aLab;
    let bLab;
    if (fn === 'oklab') {
      aLab = parseUnitOrPercent(parts[1], 0.4);
      bLab = parseUnitOrPercent(parts[2], 0.4);
    } else {
      const C = parseUnitOrPercent(parts[1], 0.4);
      const hDeg = parseHueDegrees(parts[2]);
      const rad = (hDeg * Math.PI) / 180;
      aLab = C * Math.cos(rad);
      bLab = C * Math.sin(rad);
    }
    const alpha = parseColorAlphaToken(slashParts.length === 2 ? slashParts[1] : undefined);
    if (![L, aLab, bLab, alpha].every(Number.isFinite)) return null;
    const l_ = L + 0.3963377774 * aLab + 0.2158037573 * bLab;
    const m_ = L - 0.1055613458 * aLab - 0.0638541728 * bLab;
    const s_ = L - 0.0894841775 * aLab - 1.291485548 * bLab;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s3 = s_ * s_ * s_;
    const lr = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s3;
    const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s3;
    const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s3;
    return {
      r: linearUnitToSrgbByte(lr),
      g: linearUnitToSrgbByte(lg),
      b: linearUnitToSrgbByte(lb),
      a: alpha,
    };
  }

  return null;
}

export function perceivedLuminance(rgba) {
  return 0.2126 * rgba.r + 0.7152 * rgba.g + 0.0722 * rgba.b;
}

export function wcagRelativeLuminance(rgba) {
  return (
    0.2126 * srgbByteToLinearUnit(rgba.r) +
    0.7152 * srgbByteToLinearUnit(rgba.g) +
    0.0722 * srgbByteToLinearUnit(rgba.b)
  );
}

export function alphaCompositeColor(fg, bg) {
  if (!fg || !bg || fg.a >= 0.999) return fg;
  const a = clampUnit(fg.a);
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

/**
 * 计算两种颜色之间的 WCAG 2.x 相对对比度 (1.0 ~ 21.0)
 * @param {{ r: number, g: number, b: number, a: number }} c1
 * @param {{ r: number, g: number, b: number, a: number }} c2
 * @returns {number}
 */
export function computeContrastRatio(c1, c2) {
  if (!c1 || !c2) return 0;
  const l1 = wcagRelativeLuminance(c1);
  const l2 = wcagRelativeLuminance(c2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function readRootCssVarFromHost(host, name) {
  if (typeof document === 'undefined' || !document.documentElement) return '';
  const targets = [host, document.body, document.documentElement].filter(Boolean);
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    for (const el of targets) {
      try {
        const cs = window.getComputedStyle(el);
        if (cs && typeof cs.getPropertyValue === 'function') {
          const val = String(cs.getPropertyValue(name) || '').trim();
          if (val) return val;
        }
      } catch {}
    }
  }
  for (const el of targets) {
    if (el.style && typeof el.style.getPropertyValue === 'function') {
      try {
        const inlineVal = String(el.style.getPropertyValue(name) || '').trim();
        if (inlineVal) return inlineVal;
      } catch {}
    }
  }
  return '';
}

export function readThemeProbeStylesFromHost(host, probe) {
  if (
    !probe ||
    !host?.isConnected ||
    typeof window === 'undefined' ||
    typeof window.getComputedStyle !== 'function'
  ) {
    return null;
  }
  try {
    return window.getComputedStyle(probe) || null;
  } catch {
    return null;
  }
}

export function evaluateNativeThemeSyncState({ isDark, readCssVar, readProbeStyles }) {
  if (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    !CSS.supports('color', 'color-mix(in srgb, #ffffff 50%, #000000)')
  ) {
    return { useNativeSync: false, isOled: false };
  }
  const rawBg = readCssVar('--background');
  const rawCard = readCssVar('--onyx-raised') || readCssVar('--card');
  if (isDark ? !rawCard : !rawBg && !rawCard) {
    return { useNativeSync: false, isOled: false };
  }

  const probeCs = readProbeStyles();
  let cardRgba;
  if (probeCs) {
    cardRgba = parseCssColor(probeCs.backgroundColor);
  } else if (!isDark) {
    const bgFallback = rawBg ? parseCssColor(rawBg) : null;
    const raisedFallback = rawCard ? parseCssColor(rawCard) : null;
    if (bgFallback && raisedFallback && bgFallback.a >= 0.98 && raisedFallback.a >= 0.98) {
      cardRgba = {
        r: bgFallback.r * 0.9 + raisedFallback.r * 0.1,
        g: bgFallback.g * 0.9 + raisedFallback.g * 0.1,
        b: bgFallback.b * 0.9 + raisedFallback.b * 0.1,
        a: 1,
      };
    } else {
      cardRgba = bgFallback || raisedFallback;
    }
  } else {
    cardRgba = parseCssColor(rawCard);
  }
  if (!cardRgba || cardRgba.a < 0.98) {
    return { useNativeSync: false, isOled: false };
  }

  if (!isDark) {
    const bgRgba = probeCs
      ? parseCssColor(probeCs.borderTopColor)
      : (rawBg ? parseCssColor(rawBg) : null);
    if (bgRgba && bgRgba.a > 0) {
      if (bgRgba.a < 0.98 || perceivedLuminance(bgRgba) < 128) {
        return { useNativeSync: false, isOled: false };
      }
    } else if (rawBg) {
      return { useNativeSync: false, isOled: false };
    }
  }

  const lum = perceivedLuminance(cardRgba);
  if (isDark ? lum >= 128 : lum < 128) {
    return { useNativeSync: false, isOled: false };
  }

  const rawFg = readCssVar('--foreground');
  const fgRgba = probeCs
    ? parseCssColor(probeCs.color)
    : (rawFg ? parseCssColor(rawFg) : null);
  if ((rawFg || (fgRgba && fgRgba.a > 0)) && (!fgRgba || fgRgba.a < 0.7)) {
    return { useNativeSync: false, isOled: false };
  }

  const fallbackFg = isDark
    ? { r: 244, g: 244, b: 246, a: 1 }
    : { r: 10, g: 10, b: 12, a: 1 };
  const resolvedFg = fgRgba && fgRgba.a >= 0.7 ? alphaCompositeColor(fgRgba, cardRgba) : fallbackFg;
  if (computeContrastRatio(cardRgba, resolvedFg) < 4.5) {
    return { useNativeSync: false, isOled: false };
  }

  const rawSecFg = readCssVar('--secondary-foreground') || readCssVar('--muted-foreground');
  const probeSecRgba = probeCs ? parseCssColor(probeCs.borderBottomColor) : null;
  if (rawSecFg || (probeSecRgba && probeSecRgba.a > 0)) {
    const secRgba = probeCs ? probeSecRgba : parseCssColor(rawSecFg);
    if (!secRgba || secRgba.a <= 0) {
      return { useNativeSync: false, isOled: false };
    }
    const resolvedSec = alphaCompositeColor(secRgba, cardRgba);
    if (computeContrastRatio(cardRgba, resolvedSec) < 4.0) {
      return { useNativeSync: false, isOled: false };
    }
  } else {
    const fallbackSec = isDark
      ? { r: 161, g: 161, b: 170, a: 1 }
      : { r: 82, g: 82, b: 91, a: 1 };
    if (computeContrastRatio(cardRgba, fallbackSec) < 4.0) {
      return { useNativeSync: false, isOled: false };
    }
  }

  const rawMutedFg = readCssVar('--muted-foreground');
  const probeMutedRgba = probeCs ? parseCssColor(probeCs.borderLeftColor) : null;
  if (rawMutedFg || (probeMutedRgba && probeMutedRgba.a > 0)) {
    const mutedRgba = probeCs ? probeMutedRgba : parseCssColor(rawMutedFg);
    if (!mutedRgba || mutedRgba.a <= 0) {
      return { useNativeSync: false, isOled: false };
    }
    const resolvedMuted = alphaCompositeColor(mutedRgba, cardRgba);
    if (computeContrastRatio(cardRgba, resolvedMuted) < 2.5) {
      return { useNativeSync: false, isOled: false };
    }
  } else {
    const fallbackMutedBase = isDark
      ? { r: 142, g: 142, b: 152, a: 1 }
      : { r: 113, g: 113, b: 122, a: 1 };
    const effectiveFallbackMuted = {
      r: fallbackMutedBase.r * 0.8 + resolvedFg.r * 0.2,
      g: fallbackMutedBase.g * 0.8 + resolvedFg.g * 0.2,
      b: fallbackMutedBase.b * 0.8 + resolvedFg.b * 0.2,
      a: 1,
    };
    if (computeContrastRatio(cardRgba, effectiveFallbackMuted) < 2.5) {
      return { useNativeSync: false, isOled: false };
    }
  }
  return { useNativeSync: true, isOled: Boolean(isDark && lum < 12) };
}

export function createBatchedCssVarReader(host) {
  if (typeof document === 'undefined' || !document.documentElement) {
    return () => '';
  }
  const targets = [host, document.body, document.documentElement].filter(Boolean);
  const styles = [];
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    for (const el of targets) {
      try {
        const cs = window.getComputedStyle(el);
        if (cs && typeof cs.getPropertyValue === 'function') {
          styles.push(cs);
        }
      } catch {}
    }
  }
  return (name) => {
    for (const cs of styles) {
      try {
        const val = String(cs.getPropertyValue(name) || '').trim();
        if (val) return val;
      } catch {}
    }
    for (const el of targets) {
      if (el.style && typeof el.style.getPropertyValue === 'function') {
        try {
          const inlineVal = String(el.style.getPropertyValue(name) || '').trim();
          if (inlineVal) return inlineVal;
        } catch {}
      }
    }
    return '';
  };
}

export function computeDocumentThemeSignature(readCssVar) {
  if (typeof document === 'undefined') return '';
  const bodyCls = document.body?.className || '';
  const htmlCls = document.documentElement?.className || '';
  const bodyStyle = document.body?.getAttribute?.('style') || '';
  const htmlStyle = document.documentElement?.getAttribute?.('style') || '';
  const bodyDataTheme = document.body?.getAttribute?.('data-theme') || '';
  const htmlDataTheme = document.documentElement?.getAttribute?.('data-theme') || '';
  const sysDark =
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches
      ? '1'
      : '0';
  const rootOnyxRaised = readCssVar('--onyx-raised');
  const rootCard = readCssVar('--card');
  const rootBg = readCssVar('--background');
  const rootFg = readCssVar('--foreground');
  const rootSecFg = readCssVar('--secondary-foreground');
  const rootMutedFg = readCssVar('--muted-foreground');
  const rootCardBorder = readCssVar('--card-border');
  const rootBorder = readCssVar('--border');
  return `${bodyCls}|${htmlCls}|${bodyStyle}|${htmlStyle}|${bodyDataTheme}|${htmlDataTheme}|${sysDark}|${rootOnyxRaised}|${rootCard}|${rootBg}|${rootFg}|${rootSecFg}|${rootMutedFg}|${rootCardBorder}|${rootBorder}`;
}

export function detectHostDarkTheme({ readCssVar, readProbeStyles }) {
  if (typeof document === 'undefined') return false;
  const bodyCls = document.body?.classList;
  const htmlCls = document.documentElement?.classList;
  const bodyDataTheme = (document.body?.getAttribute?.('data-theme') || '').toLowerCase();
  const htmlDataTheme = (document.documentElement?.getAttribute?.('data-theme') || '').toLowerCase();

  const bodyExplicitDark = Boolean(
    bodyCls?.contains('theme-dark') ||
    bodyCls?.contains('dark') ||
    bodyCls?.contains('dark-theme') ||
    bodyCls?.contains('vs-dark') ||
    bodyDataTheme.includes('dark')
  );
  const bodyExplicitLight = Boolean(
    bodyCls?.contains('theme-light') ||
    bodyCls?.contains('light') ||
    bodyCls?.contains('light-theme') ||
    bodyDataTheme.includes('light')
  );
  const htmlExplicitDark = Boolean(
    htmlCls?.contains('dark') ||
    htmlCls?.contains('theme-dark') ||
    htmlDataTheme.includes('dark')
  );
  const htmlExplicitLight = Boolean(
    htmlCls?.contains('light') ||
    htmlCls?.contains('theme-light') ||
    htmlDataTheme.includes('light')
  );

  let isDark = false;
  // 优先级：body 显式声明 > html 显式声明 > computedStyle (colorScheme/backgroundColor alpha>0.05) > :root 主题变量亮度 > 系统 matchMedia
  if (bodyExplicitLight && !bodyExplicitDark) {
    isDark = false;
  } else if (bodyExplicitDark) {
    isDark = true;
  } else if (htmlExplicitLight && !htmlExplicitDark) {
    isDark = false;
  } else if (htmlExplicitDark) {
    isDark = true;
  } else {
    let resolvedByComputed = false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        const bodyScheme = document.body
          ? (window.getComputedStyle(document.body).colorScheme || '').toLowerCase()
          : '';
        const htmlScheme = (window.getComputedStyle(document.documentElement).colorScheme || '').toLowerCase();
        const csScheme = bodyScheme === 'dark' || bodyScheme === 'light' ? bodyScheme : htmlScheme;
        if (csScheme === 'dark') {
          isDark = true;
          resolvedByComputed = true;
        } else if (csScheme === 'light') {
          isDark = false;
          resolvedByComputed = true;
        } else if (document.body) {
          const bg = window.getComputedStyle(document.body).backgroundColor || '';
          const rgb = bg.match(
            /rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d*\.?\d+))?/i
          );
          if (rgb) {
            const alpha = rgb[4] !== undefined ? Number(rgb[4]) : 1;
            if (Number.isFinite(alpha) && alpha > 0.05) {
              const lum = 0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3]);
              isDark = lum < 128;
              resolvedByComputed = true;
            }
          }
        }
      } catch {}
    }
    if (!resolvedByComputed) {
      const hasHostThemeTokens = Boolean(
        readCssVar('--background') ||
        readCssVar('--onyx-raised') ||
        readCssVar('--card')
      );
      const probeCs = hasHostThemeTokens ? readProbeStyles() : null;
      let probeBg = null;
      if (probeCs) {
        for (const candidate of [probeCs.borderTopColor, probeCs.borderColor, probeCs.backgroundColor]) {
          const parsed = parseCssColor(candidate);
          if (parsed && parsed.a >= 0.98) {
            probeBg = parsed;
            break;
          }
        }
      }
      const rootTokenColor =
        probeBg ||
        parseCssColor(readCssVar('--background') || readCssVar('--card'));
      if (rootTokenColor && rootTokenColor.a >= 0.98) {
        isDark = perceivedLuminance(rootTokenColor) < 128;
        resolvedByComputed = true;
      }
    }
    if (!resolvedByComputed) {
      isDark = Boolean(
        typeof window !== 'undefined' &&
          window.matchMedia?.('(prefers-color-scheme: dark)')?.matches
      );
    }
  }
  return isDark;
}
