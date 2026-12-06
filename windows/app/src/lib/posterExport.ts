import { isTauriRuntime, pickSavePdfPath, pickSavePngPath, saveBinaryFile } from './tauri';
import type { PosterSvgPage } from './types';

function loadSvgImage(svg: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('SVG 渲染失败'));
    const encoded = encodeURIComponent(svg);
    img.src = `data:image/svg+xml;charset=utf-8,${encoded}`;
  });
}

async function renderSvgToCanvas(svg: string, width: number, height: number, scale = 2): Promise<HTMLCanvasElement> {
  const safeW = Math.max(100, Math.round(width));
  const safeH = Math.max(100, Math.round(height));
  // Clamp mega-tall long posters so canvas memory stays well within WebView2 GPU limits.
  const effectiveScale = safeH * scale > 12000 ? Math.max(1, 12000 / safeH) : scale;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(safeW * effectiveScale);
  canvas.height = Math.round(safeH * effectiveScale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D 上下文不可用');
  ctx.scale(effectiveScale, effectiveScale);
  const img = await loadSvgImage(svg);
  ctx.drawImage(img, 0, 0, safeW, safeH);
  return canvas;
}

export async function renderSvgToPngBytes(svg: string, width: number, height: number, scale = 2): Promise<Uint8Array> {
  const canvas = await renderSvgToCanvas(svg, width, height, scale);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 编码失败'))), 'image/png');
  });
  const buf = await blob.arrayBuffer();
  return new Uint8Array(buf);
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
 * /DCTDecode stream matching exact point dimensions (widthPt x heightPt).
 */
export async function renderSvgPagesToPdfBytes(pages: PosterSvgPage[], scale = 2): Promise<Uint8Array> {
  if (pages.length === 0) throw new Error('无可导出的 PDF 页面');
  const encoder = new TextEncoder();
  const rendered: Array<{ wPt: number; hPt: number; pxW: number; pxH: number; jpeg: Uint8Array }> = [];

  for (const p of pages) {
    const canvas = await renderSvgToCanvas(p.svg, p.width, p.height, scale);
    const jpegUrl = canvas.toDataURL('image/jpeg', 0.94);
    const jpeg = dataUrlToBytes(jpegUrl);
    // Scale 1080px poster width to a crisp 540pt (7.5in) page width so PDFs view cleanly at 100% zoom.
    const wPt = Math.round((p.width * 0.5) * 100) / 100;
    const hPt = Math.round((p.height * 0.5) * 100) / 100;
    rendered.push({ wPt, hPt, pxW: canvas.width, pxH: canvas.height, jpeg });
  }

  // Object layout:
  // 1: Catalog
  // 2: Pages
  // For each page i (0..n-1):
  //   pageObj = 3 + i*3
  //   contentObj = 4 + i*3
  //   imgObj = 5 + i*3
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
}): Promise<{ saved: boolean; canceled?: boolean; path?: string }> {
  const bytes = await renderSvgToPngBytes(options.svg, options.width, options.height, 2);
  if (!isTauriRuntime()) {
    triggerBrowserDownload(bytes, options.defaultFileName, 'image/png');
    return { saved: true, path: options.defaultFileName };
  }
  const chosen = await pickSavePngPath(options.dialogTitle, options.defaultFileName);
  if (!chosen) return { saved: false, canceled: true };
  await saveBinaryFile(chosen, bytes, 'png');
  return { saved: true, path: chosen };
}

export async function exportPosterPdf(options: {
  pages: PosterSvgPage[];
  defaultFileName: string;
  dialogTitle: string;
}): Promise<{ saved: boolean; canceled?: boolean; path?: string }> {
  const bytes = await renderSvgPagesToPdfBytes(options.pages, 2);
  if (!isTauriRuntime()) {
    triggerBrowserDownload(bytes, options.defaultFileName, 'application/pdf');
    return { saved: true, path: options.defaultFileName };
  }
  const chosen = await pickSavePdfPath(options.dialogTitle, options.defaultFileName);
  if (!chosen) return { saved: false, canceled: true };
  await saveBinaryFile(chosen, bytes, 'pdf');
  return { saved: true, path: chosen };
}

export function looksLikeEmail(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}
