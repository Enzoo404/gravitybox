import { useEffect, useRef } from 'react';
import type { AnnualReportPayload, PosterSvgPage, PosterSvgReply } from '../../lib/types';

export type ExportKind = 'slide' | 'batch' | 'long' | 'copy';

export interface CommittedAnnualGalleryState {
  selectedYear: string;
  posterLocale: 'zh-Hans' | 'en';
  posterTheme: 'dark' | 'light';
  appliedNickname: string;
  slideIdx: number;
  scopeBaseSignature: string;
  report: AnnualReportPayload;
  reportReadyKey: string;
  previewPages: PosterSvgPage[];
  previewReadyKey: string;
}

export function hasCommittedAnnualDeck(
  state: CommittedAnnualGalleryState | null | undefined,
): state is CommittedAnnualGalleryState {
  return Boolean(
    state &&
      state.report &&
      state.report.has_data !== false &&
      Array.isArray(state.previewPages) &&
      state.previewPages.length > 0 &&
      state.previewPages.every((page) => Boolean(page?.svg?.trim())),
  );
}

export function canCommitAnnualDeck(pages: ReadonlyArray<PosterSvgPage>, expectedTotal: number): boolean {
  return (
    expectedTotal > 0 &&
    pages.length === expectedTotal &&
    pages.every((page) => Boolean(page?.svg?.trim()))
  );
}

export function shouldSkipAnnualReportFetch(params: {
  committed: CommittedAnnualGalleryState | null;
  reportReadyKey: string;
  scopeSignature: string;
  reportLoadFailed: boolean;
}): boolean {
  return Boolean(
    !params.reportLoadFailed &&
      params.committed &&
      params.reportReadyKey === params.scopeSignature &&
      params.committed.reportReadyKey === params.scopeSignature,
  );
}

export function shouldSkipAnnualPreviewFetch(params: {
  committed: CommittedAnnualGalleryState | null;
  previewReadyKey: string;
  expectedPreviewKey: string;
  previewFailed: boolean;
}): boolean {
  return Boolean(
    !params.previewFailed &&
      hasCommittedAnnualDeck(params.committed) &&
      params.previewReadyKey === params.expectedPreviewKey &&
      params.committed.previewReadyKey === params.expectedPreviewKey,
  );
}

export function normalizePosterPages(
  rawPages: Array<string | PosterSvgPage> | undefined,
  fallbackSvg: string | undefined,
  defaultWidth = 1080,
  defaultHeight = 1440,
): PosterSvgPage[] {
  if (Array.isArray(rawPages) && rawPages.length > 0) {
    const out: PosterSvgPage[] = [];
    for (const item of rawPages) {
      if (typeof item === 'string' && item.trim()) {
        out.push({ width: defaultWidth, height: defaultHeight, svg: item });
      } else if (item && typeof item === 'object' && typeof item.svg === 'string' && item.svg.trim()) {
        out.push({
          width: item.width || defaultWidth,
          height: item.height || defaultHeight,
          svg: item.svg,
        });
      }
    }
    if (out.length > 0) return out;
  }
  if (typeof fallbackSvg === 'string' && fallbackSvg.trim()) {
    return [{ width: defaultWidth, height: defaultHeight, svg: fallbackSvg }];
  }
  return [];
}

export function buildAnnualYearOptions(params: {
  discoveredYears: ReadonlyArray<number>;
  initialYear?: number;
  currentYear?: number;
  noDataSuffix: string;
  rolling365Label: string;
  allTimeLabel: string;
}): Array<{ id: string; label: string }> {
  const curYear = params.currentYear ?? new Date().getFullYear();
  const list = Array.from(
    new Set([curYear, ...(params.initialYear ? [params.initialYear] : []), ...params.discoveredYears]),
  ).sort((a, b) => b - a);
  const knownSet = new Set(params.discoveredYears);
  return [
    ...list.map((y) => ({
      id: String(y),
      label: knownSet.size > 0 && !knownSet.has(y) ? `${y}${params.noDataSuffix}` : String(y),
    })),
    { id: 'rolling_365', label: params.rolling365Label },
    { id: 'all_time', label: params.allTimeLabel },
  ];
}

export type AnnualStage2Resolution =
  | { kind: 'commit'; pages: PosterSvgPage[] }
  | { kind: 'rollback'; error: string }
  | { kind: 'partial_first_open'; pages: PosterSvgPage[]; error: string }
  | { kind: 'failed_empty'; error: string };

export function resolveAnnualStage2Deck(params: {
  pagesReply: PosterSvgReply | null | undefined;
  longReply: PosterSvgReply | null | undefined;
  totalExpected: number;
  targetIdx: number;
  firstFrameSvg: string | null;
  hasCommittedDeck: boolean;
  fallbackError: string;
}): AnnualStage2Resolution {
  const slideExpected = Math.max(0, params.totalExpected - 1);
  const slidePages = params.pagesReply?.ok
    ? normalizePosterPages(
        params.pagesReply.pages,
        params.pagesReply.svg,
        params.pagesReply.width ?? 1080,
        params.pagesReply.height ?? 1440,
      )
    : [];
  const longPage: PosterSvgPage | null =
    params.longReply?.ok && typeof params.longReply.svg === 'string' && params.longReply.svg.trim()
      ? {
          width: params.longReply.width ?? 1080,
          height: params.longReply.height ?? 2400,
          svg: params.longReply.svg,
        }
      : null;

  const combined: PosterSvgPage[] = [...slidePages];
  if (longPage) combined.push(longPage);

  if (canCommitAnnualDeck(combined, params.totalExpected)) {
    if (
      params.firstFrameSvg &&
      combined[params.targetIdx] &&
      combined[params.targetIdx].svg === params.firstFrameSvg
    ) {
      combined[params.targetIdx] = { ...combined[params.targetIdx], svg: params.firstFrameSvg };
    }
    return { kind: 'commit', pages: combined };
  }

  const errMsg =
    (!params.pagesReply?.ok && params.pagesReply?.error) ||
    (!params.longReply?.ok && params.longReply?.error) ||
    params.pagesReply?.error ||
    params.longReply?.error ||
    params.fallbackError;

  if (params.hasCommittedDeck) {
    return { kind: 'rollback', error: errMsg };
  }

  if (slidePages.length === 0 && !longPage) {
    return { kind: 'failed_empty', error: errMsg };
  }

  // First-open partial render: preserve fixed expected slot alignment so slide/long indices stay accurate
  const slotted: PosterSvgPage[] = Array.from({ length: Math.max(params.totalExpected, combined.length) }, (_, idx) => ({
    width: 1080,
    height: idx === params.totalExpected - 1 ? 2400 : 1440,
    svg: '',
  }));
  for (let i = 0; i < Math.min(slidePages.length, slideExpected); i += 1) {
    slotted[i] = slidePages[i];
  }
  if (longPage && params.totalExpected > 0) {
    slotted[params.totalExpected - 1] = longPage;
  }
  if (
    params.firstFrameSvg &&
    slotted[params.targetIdx] &&
    slotted[params.targetIdx].svg === params.firstFrameSvg
  ) {
    slotted[params.targetIdx] = { ...slotted[params.targetIdx], svg: params.firstFrameSvg };
  }
  return { kind: 'partial_first_open', pages: slotted, error: errMsg };
}

export function canReuseAnnualPreviewPage(options: {
  previewReadyKey: string;
  expectedPreviewKey: string;
  loadingReport: boolean;
  loadingPreview: boolean;
  page: PosterSvgPage | null;
}): boolean {
  return Boolean(
    !options.loadingReport &&
    !options.loadingPreview &&
    options.previewReadyKey &&
    options.previewReadyKey === options.expectedPreviewKey &&
    options.page &&
    options.page.svg,
  );
}

/**
 * Safe inline SVG renderer for the interactive annual poster stage so CSS reveal animations
 * (.gb-anim-* and .gb-totem-orbit) work identically to macOS WKWebView while stripping any
 * untrusted script/event-handler nodes under strict CSP.
 */
export function SafeInlinePosterSvg({
  svg,
  className,
  scrollable = false,
}: {
  svg: string;
  className?: string;
  scrollable?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.replaceChildren();
    if (!svg.trim()) return;
    try {
      const SVG_NS = 'http://www.w3.org/2000/svg';
      const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const root = parsed.documentElement;
      if (!root || root.localName.toLowerCase() !== 'svg' || (root.namespaceURI && root.namespaceURI !== SVG_NS)) {
        return;
      }
      const forbiddenTags = new Set([
        'script',
        'foreignobject',
        'iframe',
        'object',
        'embed',
        'animate',
        'animatetransform',
        'animatemotion',
        'set',
        'style',
        'link',
        'meta',
        'image',
      ]);
      const toRemove: Element[] = [];
      const walker = parsed.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let el = walker.currentNode as Element | null;
      while (el) {
        const tag = (el.localName || el.tagName).toLowerCase();
        if ((el.namespaceURI && el.namespaceURI !== SVG_NS) || forbiddenTags.has(tag)) {
          toRemove.push(el);
        } else {
          for (const attr of Array.from(el.attributes)) {
            const name = attr.name.toLowerCase();
            const localName = (attr.localName || attr.name).toLowerCase();
            const val = attr.value.trim();
            const isHref = localName === 'href' || name === 'href' || name === 'xlink:href';
            const isDangerAttr = localName === 'src' || localName === 'srcdoc' || localName === 'action' || localName === 'formaction';
            const hasExternalStyleUrl =
              localName === 'style' && /(?:@import|url\s*\(\s*['"]?(?!#))/i.test(val);
            if (name.startsWith('on') || isDangerAttr || (isHref && !val.startsWith('#')) || hasExternalStyleUrl) {
              el.removeAttribute(attr.name);
            }
          }
        }
        el = walker.nextNode() as Element | null;
      }
      for (const node of toRemove) node.remove();
      const imported = document.importNode(root, true);
      imported.style.width = '100%';
      imported.style.height = scrollable ? 'auto' : '100%';
      imported.style.display = 'block';
      host.appendChild(imported);
    } catch {
      // Fallback safely leaves host empty on malformed SVG
    }
    return () => {
      host.replaceChildren();
    };
  }, [svg, scrollable]);

  return (
    <div
      ref={hostRef}
      className={className}
      style={{ width: '100%', height: scrollable ? 'auto' : '100%' }}
    />
  );
}
