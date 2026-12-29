import { useEffect, useRef } from 'react';
import type { AnnualReportPayload, PosterSvgPage } from '../../lib/types';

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
