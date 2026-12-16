import { translate, type ResolvedLocale } from './i18n';
import {
  isTauriRuntime,
  pickSaveFolderPath,
  pickSavePngPath,
  pngBatchAbort,
  pngBatchCommit,
  pngBatchOpen,
  pngBatchWrite,
  saveBinaryFile,
} from './tauri';
import type { PosterSvgPage } from './types';

function errMsg(locale: ResolvedLocale, key: string): string {
  return translate(locale, key);
}

function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/** Extract safe display basename so toasts never leak local user directories. */
export function extractFileName(filePath: string | undefined | null, fallback = ''): string {
  const raw = String(filePath ?? '').trim();
  if (!raw) return fallback;
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || fallback;
}

function loadSvgImage(svg: string, locale: ResolvedLocale): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(errMsg(locale, 'insights.ui.export.err_render')));
    const encoded = encodeURIComponent(svg);
    img.src = `data:image/svg+xml;charset=utf-8,${encoded}`;
  });
}

async function renderSvgToCanvas(
  svg: string,
  width: number,
  height: number,
  scale = 2,
  locale: ResolvedLocale = 'en',
): Promise<HTMLCanvasElement> {
  const safeW = Math.max(100, Math.round(width));
  const safeH = Math.max(100, Math.round(height));
  // Clamp mega-tall long posters to <= 10000px to match macOS and stay within WebView2 GPU limits.
  const effectiveScale = safeH * scale > 10000 ? Math.max(1, 10000 / safeH) : scale;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(safeW * effectiveScale);
  canvas.height = Math.round(safeH * effectiveScale);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    releaseCanvas(canvas);
    throw new Error(errMsg(locale, 'insights.ui.export.err_canvas'));
  }
  try {
    ctx.scale(effectiveScale, effectiveScale);
    const img = await loadSvgImage(svg, locale);
    ctx.drawImage(img, 0, 0, safeW, safeH);
    return canvas;
  } catch (err) {
    releaseCanvas(canvas);
    throw err;
  }
}

async function renderSvgToPngBlob(
  svg: string,
  width: number,
  height: number,
  scale = 2,
  locale: ResolvedLocale = 'en',
): Promise<Blob> {
  const canvas = await renderSvgToCanvas(svg, width, height, scale, locale);
  try {
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error(errMsg(locale, 'insights.ui.export.err_png')))),
        'image/png',
      );
    });
  } finally {
    releaseCanvas(canvas);
  }
}

export async function renderSvgToPngBytes(
  svg: string,
  width: number,
  height: number,
  scale = 2,
  locale: ResolvedLocale = 'en',
): Promise<Uint8Array> {
  const blob = await renderSvgToPngBlob(svg, width, height, scale, locale);
  const buf = await blob.arrayBuffer();
  return new Uint8Array(buf);
}

export async function copyPosterPngToClipboard(
  svg: string,
  width: number,
  height: number,
  locale: ResolvedLocale = 'en',
): Promise<void> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.clipboard ||
    typeof navigator.clipboard.write !== 'function' ||
    typeof ClipboardItem === 'undefined'
  ) {
    throw new Error(errMsg(locale, 'insights.ui.export.copy_failed'));
  }
  const blob = await renderSvgToPngBlob(svg, width, height, 2, locale);
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  } catch {
    throw new Error(errMsg(locale, 'insights.ui.export.copy_failed'));
  }
}

function triggerBrowserDownload(bytes: Uint8Array, fileName: string, mime: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 500);
}

export async function exportPosterPng(options: {
  svg: string;
  width: number;
  height: number;
  defaultFileName: string;
  dialogTitle: string;
  locale?: ResolvedLocale;
}): Promise<{ saved: boolean; canceled?: boolean; path?: string; fileName?: string }> {
  const locale = options.locale ?? 'en';
  const bytes = await renderSvgToPngBytes(options.svg, options.width, options.height, 2, locale);
  if (!isTauriRuntime()) {
    triggerBrowserDownload(bytes, options.defaultFileName, 'image/png');
    return {
      saved: true,
      path: options.defaultFileName,
      fileName: extractFileName(options.defaultFileName, options.defaultFileName),
    };
  }
  const chosen = await pickSavePngPath(options.dialogTitle, options.defaultFileName);
  if (!chosen) return { saved: false, canceled: true };
  await saveBinaryFile(chosen, bytes, 'png');
  return {
    saved: true,
    path: chosen,
    fileName: extractFileName(chosen, options.defaultFileName),
  };
}

export async function exportPosterPngBatch(options: {
  pages: Array<PosterSvgPage & { fileName: string }>;
  folderBaseName?: string;
  dialogTitle: string;
  locale?: ResolvedLocale;
  onProgress?: (current: number, total: number) => void;
}): Promise<{ saved: boolean; canceled?: boolean; dirName?: string; count: number }> {
  const locale = options.locale ?? 'en';
  if (options.pages.length === 0) return { saved: false, count: 0 };
  if (!isTauriRuntime()) {
    for (let i = 0; i < options.pages.length; i++) {
      const p = options.pages[i]!;
      const bytes = await renderSvgToPngBytes(p.svg, p.width, p.height, 2, locale);
      triggerBrowserDownload(bytes, p.fileName, 'image/png');
      options.onProgress?.(i + 1, options.pages.length);
    }
    return { saved: true, dirName: 'Downloads', count: options.pages.length };
  }
  const folder = await pickSaveFolderPath(options.dialogTitle);
  if (!folder) return { saved: false, canceled: true, count: 0 };
  // Preserve Windows drive-root slash (e.g. `D:\`) while trimming redundant trailing separators on subdirectories.
  const trimmedFolder = folder.trim();
  const driveRootMatch = /^([A-Za-z]:)[/\\]+$/.exec(trimmedFolder);
  const cleanFolder = driveRootMatch ? `${driveRootMatch[1]}\\` : trimmedFolder.replace(/[/\\]+$/, '');
  const rawBase = (options.folderBaseName || 'GravityBox-Replay').trim();
  const safeBase = rawBase.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'GravityBox-Replay';
  const sessionId = await pngBatchOpen(cleanFolder, safeBase);
  try {
    for (let i = 0; i < options.pages.length; i++) {
      const p = options.pages[i]!;
      const bytes = await renderSvgToPngBytes(p.svg, p.width, p.height, 2, locale);
      await pngBatchWrite(sessionId, p.fileName, bytes);
      options.onProgress?.(i + 1, options.pages.length);
    }
    const dirName = await pngBatchCommit(sessionId);
    return {
      saved: true,
      dirName: dirName || safeBase,
      count: options.pages.length,
    };
  } catch (err) {
    await pngBatchAbort(sessionId);
    throw err;
  }
}

export function looksLikeEmail(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return /[^\s@]+@[^\s@]+\.[^\s@]+/.test(trimmed);
}
