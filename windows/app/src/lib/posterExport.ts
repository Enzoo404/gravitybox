import { translate, type ResolvedLocale } from './i18n';
import { isTauriRuntime, pickSaveFolderPath, pickSavePdfPath, pickSavePngPath, saveBinaryFile } from './tauri';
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

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',');
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Zero-dependency standard PDF 1.4 builder that embeds each high-DPI page image as a crisp
 * /DCTDecode stream matching exact point dimensions (widthPt x heightPt, 540x720pt for 1080x1440).
 */
export async function renderSvgPagesToPdfBytes(
  pages: PosterSvgPage[],
  scale = 2,
  locale: ResolvedLocale = 'en',
  onProgress?: (current: number, total: number) => void,
): Promise<Uint8Array> {
  if (pages.length === 0) throw new Error(errMsg(locale, 'insights.ui.export.err_pdf_empty'));
  const encoder = new TextEncoder();
  const rendered: Array<{ wPt: number; hPt: number; pxW: number; pxH: number; jpeg: Uint8Array }> = [];

  for (let idx = 0; idx < pages.length; idx++) {
    const p = pages[idx];
    onProgress?.(idx + 1, pages.length);
    const canvas = await renderSvgToCanvas(p.svg, p.width, p.height, scale, locale);
    try {
      const pxW = canvas.width;
      const pxH = canvas.height;
      const jpegUrl = canvas.toDataURL('image/jpeg', 0.94);
      const jpeg = dataUrlToBytes(jpegUrl);
      // Scale 1080px poster width to a crisp 540pt (7.5in) page width so PDFs match macOS exactly.
      const wPt = Math.round((p.width * 0.5) * 100) / 100;
      const hPt = Math.round((p.height * 0.5) * 100) / 100;
      rendered.push({ wPt, hPt, pxW, pxH, jpeg });
    } finally {
      releaseCanvas(canvas);
    }
  }

  const objects: Uint8Array[] = [];
  const kidsRefs = rendered.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
  objects.push(encoder.encode('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));
  objects.push(encoder.encode(`2 0 obj\n<< /Type /Pages /Count ${rendered.length} /Kids [ ${kidsRefs} ] >>\nendobj\n`));

  rendered.forEach((p, i) => {
    const pageId = 3 + i * 3;
    const contentId = 4 + i * 3;
    const imgId = 5 + i * 3;
    const imgName = `Im${i}`;
    const pageDict =
      `${pageId} 0 obj\n` +
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.wPt} ${p.hPt}] ` +
      `/Resources << /XObject << /${imgName} ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\n` +
      `endobj\n`;
    objects.push(encoder.encode(pageDict));

    const drawCmd = `q\n${p.wPt} 0 0 ${p.hPt} 0 0 cm\n/${imgName} Do\nQ\n`;
    const drawBytes = encoder.encode(drawCmd);
    objects.push(
      concatBytes([
        encoder.encode(`${contentId} 0 obj\n<< /Length ${drawBytes.length} >>\nstream\n`),
        drawBytes,
        encoder.encode('endstream\nendobj\n'),
      ]),
    );

    const imgHeader =
      `${imgId} 0 obj\n` +
      `<< /Type /XObject /Subtype /Image /Width ${p.pxW} /Height ${p.pxH} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`;
    objects.push(
      concatBytes([
        encoder.encode(imgHeader),
        p.jpeg,
        encoder.encode('\nendstream\nendobj\n'),
      ]),
    );
  });

  const header = encoder.encode('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const offsets: number[] = [0];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    cursor += obj.length;
  }

  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer =
    xrefLines.join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`;

  return concatBytes([header, ...objects, encoder.encode(trailer)]);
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

export async function exportPosterPdf(options: {
  pages: PosterSvgPage[];
  defaultFileName: string;
  dialogTitle: string;
  locale?: ResolvedLocale;
  onProgress?: (current: number, total: number) => void;
}): Promise<{ saved: boolean; canceled?: boolean; path?: string; fileName?: string }> {
  const locale = options.locale ?? 'en';
  const bytes = await renderSvgPagesToPdfBytes(options.pages, 2, locale, options.onProgress);
  if (!isTauriRuntime()) {
    triggerBrowserDownload(bytes, options.defaultFileName, 'application/pdf');
    return {
      saved: true,
      path: options.defaultFileName,
      fileName: extractFileName(options.defaultFileName, options.defaultFileName),
    };
  }
  const chosen = await pickSavePdfPath(options.dialogTitle, options.defaultFileName);
  if (!chosen) return { saved: false, canceled: true };
  await saveBinaryFile(chosen, bytes, 'pdf');
  return {
    saved: true,
    path: chosen,
    fileName: extractFileName(chosen, options.defaultFileName),
  };
}

export async function exportPosterPngBatch(options: {
  pages: Array<PosterSvgPage & { fileName: string }>;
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
  const sep = folder.includes('\\') ? '\\' : '/';
  const cleanFolder = folder.replace(/[/\\]+$/, '');
  for (let i = 0; i < options.pages.length; i++) {
    const p = options.pages[i]!;
    const bytes = await renderSvgToPngBytes(p.svg, p.width, p.height, 2, locale);
    await saveBinaryFile(`${cleanFolder}${sep}${p.fileName}`, bytes, 'png');
    options.onProgress?.(i + 1, options.pages.length);
  }
  return {
    saved: true,
    dirName: extractFileName(cleanFolder, cleanFolder),
    count: options.pages.length,
  };
}

export function looksLikeEmail(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return /[^\s@]+@[^\s@]+\.[^\s@]+/.test(trimmed);
}
