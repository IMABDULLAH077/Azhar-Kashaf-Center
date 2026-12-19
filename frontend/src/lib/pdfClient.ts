import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PDFDocument } from 'pdf-lib';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const IMAGE_OPTIMIZE_MIN_BYTES = 500 * 1024;
const IMAGE_OPTIMIZE_MAX_DIM = 2000;
const PDF_THUMBNAIL_MAX_DIM = 900;
export const PDF_BATCH_MAX_PAGES = 5;

export interface PreparedPdfPage {
  pageNumber: number;
  pageEnd?: number;
  pageCount: number;
  file: File;
  kind: 'pdf' | 'image';
  thumbnailUrl: string | null;
}

const pdfPageThumbCache = new Map<string, string>();
const pdfPageCountCache = new Map<string, number>();
let pdfRenderCountForMetrics = 0;

export function getPdfPageRenderCount(): number {
  return pdfRenderCountForMetrics;
}

export function resetPdfPageRenderMetrics(): void {
  pdfRenderCountForMetrics = 0;
}

export function clearPdfRenderCache(): void {
  for (const url of pdfPageThumbCache.values()) {
    if (url.startsWith('blob:')) {
      URL.revokeObjectURL(url);
    }
  }
  pdfPageThumbCache.clear();
  pdfPageCountCache.clear();
}

/**
 * Renders only the requested 1-based page of an already-loaded PDF file to a cached blob URL.
 * Never re-uploads or re-renders pages that are already cached.
 */
export async function renderPdfPagePreviewUrl(params: {
  file: File;
  pdfSha256: string;
  pageNumber: number;
  maxDim?: number;
}): Promise<{ url: string | null; pageCount: number; pageNumber: number }> {
  const { file, pdfSha256, maxDim = 1200 } = params;
  const requestedPage = Math.max(1, Math.floor(params.pageNumber || 1));

  const cachedCount = pdfPageCountCache.get(pdfSha256);
  const clampedCachedPage = cachedCount ? Math.min(cachedCount, requestedPage) : requestedPage;
  const cachedUrl = pdfPageThumbCache.get(buildPdfPageCacheKey(pdfSha256, clampedCachedPage));
  if (cachedCount && cachedUrl) {
    return { url: cachedUrl, pageCount: cachedCount, pageNumber: clampedCachedPage };
  }

  const rawBytes = new Uint8Array(await file.arrayBuffer());
  let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
  try {
    loadingTask = pdfjsLib.getDocument({ data: rawBytes.slice() });
    const pdfProxy = await loadingTask.promise;
    const pageCount = Math.max(1, pdfProxy.numPages || 1);
    pdfPageCountCache.set(pdfSha256, pageCount);

    const targetPage = Math.min(pageCount, requestedPage);
    const key = buildPdfPageCacheKey(pdfSha256, targetPage);
    const existing = pdfPageThumbCache.get(key);
    if (existing) {
      return { url: existing, pageCount, pageNumber: targetPage };
    }

    const blob = await renderPdfPageOnceToBlob(pdfProxy, targetPage, maxDim, 0.9);
    if (!blob) {
      return { url: null, pageCount, pageNumber: targetPage };
    }
    const url = URL.createObjectURL(blob);
    pdfPageThumbCache.set(key, url);
    return { url, pageCount, pageNumber: targetPage };
  } catch {
    try {
      const doc = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
      const pageCount = Math.max(1, doc.getPageCount());
      pdfPageCountCache.set(pdfSha256, pageCount);
      return { url: null, pageCount, pageNumber: Math.min(pageCount, requestedPage) };
    } catch {
      return { url: null, pageCount: 1, pageNumber: 1 };
    }
  } finally {
    if (loadingTask) {
      await loadingTask.destroy().catch(() => {});
    }
  }
}

export function buildPdfPageCacheKey(pdfSha256: string, pageNumber: number): string {
  return `${pdfSha256}:page:${pageNumber}`;
}

export function isDisplayableImageMime(mimeType: string): boolean {
  return mimeType === 'image/jpeg' || mimeType === 'image/png' || mimeType === 'image/webp';
}

/**
 * Downscales very large camera photos before upload (~2000 px long edge, q=0.90)
 * to reduce upload and vision latency while keeping passport/ID text sharp.
 */
export async function optimizeImageForExtraction(file: File): Promise<File> {
  if (!isDisplayableImageMime(file.type)) return file;
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file;

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const maxSide = Math.max(bitmap.width, bitmap.height);
    if (maxSide <= 0) return file;

    const needsResize = maxSide > IMAGE_OPTIMIZE_MAX_DIM;
    const needsCompress = file.size > IMAGE_OPTIMIZE_MIN_BYTES;
    if (!needsResize && !needsCompress) return file;

    const scale = needsResize ? IMAGE_OPTIMIZE_MAX_DIM / maxSide : 1;
    const targetW = Math.max(1, Math.round(bitmap.width * scale));
    const targetH = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.9)
    );
    if (!blob) return file;
    if (!needsResize && blob.size >= file.size * 0.92) return file;

    const lower = file.name.toLowerCase();
    const outName =
      lower.endsWith('.jpg') || lower.endsWith('.jpeg')
        ? file.name
        : file.name.replace(/\.[^.]+$/, '') + '.jpg';

    return new File([blob], outName, {
      type: 'image/jpeg',
      lastModified: file.lastModified,
    });
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}

async function renderPdfPageOnceToBlob(
  pdf: PDFDocumentProxy,
  pageNumber: number,
  maxLongEdge: number,
  quality: number
): Promise<Blob | null> {
  if (typeof document === 'undefined') return null;
  try {
    const page = await pdf.getPage(pageNumber);
    const baseViewport = page.getViewport({ scale: 1 });
    const baseMax = Math.max(baseViewport.width, baseViewport.height, 1);
    const scale = Math.min(2.5, Math.max(0.5, maxLongEdge / baseMax));
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(48, Math.floor(viewport.width));
    canvas.height = Math.max(48, Math.floor(viewport.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport, canvas }).promise;
    page.cleanup();
    pdfRenderCountForMetrics += 1;

    return await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', quality)
    );
  } catch {
    return null;
  }
}

/**
 * Prepares a PDF into 1 job per page without recompressing PDFs that already work:
 * - Single-page PDFs keep their exact original File untouched.
 * - Multi-page PDFs split losslessly into 1-page PDFs via pdf-lib (with render-to-JPEG fallback only if pdf-lib fails).
 * - Each PDF page is rendered to a thumbnail image at most ONCE and cached by content SHA-256 + pageNumber.
 */
export async function preparePdfExtractionPages(params: {
  file: File;
  pdfSha256: string;
}): Promise<PreparedPdfPage[]> {
  const { file, pdfSha256 } = params;
  const rawBytes = new Uint8Array(await file.arrayBuffer());

  let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
  let pdfProxy: PDFDocumentProxy | null = null;
  let pageCount = 1;

  try {
    loadingTask = pdfjsLib.getDocument({ data: rawBytes.slice() });
    pdfProxy = await loadingTask.promise;
    pageCount = Math.max(1, pdfProxy.numPages || 1);
    pdfPageCountCache.set(pdfSha256, pageCount);
  } catch {
    // Fallback page count detection via pdf-lib if pdfjs worker cannot load (e.g. headless Node test)
    try {
      const doc = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
      pageCount = Math.max(1, doc.getPageCount());
      pdfPageCountCache.set(pdfSha256, pageCount);
    } catch {
      pageCount = 1;
    }
  }

  const renderCachedPageThumb = async (
    pageNum: number,
    maxDim = PDF_THUMBNAIL_MAX_DIM,
    needBlob = false
  ): Promise<{ url: string | null; blob: Blob | null }> => {
    const key = buildPdfPageCacheKey(pdfSha256, pageNum);
    const cached = pdfPageThumbCache.get(key);
    if (cached) {
      if (needBlob) {
        const reusedBlob = await fetch(cached).then((r) => r.blob()).catch(() => null);
        return { url: cached, blob: reusedBlob };
      }
      return { url: cached, blob: null };
    }
    if (!pdfProxy) return { url: null, blob: null };
    const blob = await renderPdfPageOnceToBlob(pdfProxy, pageNum, maxDim, 0.88);
    if (!blob) return { url: null, blob: null };
    const url = URL.createObjectURL(blob);
    pdfPageThumbCache.set(key, url);
    return { url, blob };
  };

  try {
    if (pageCount <= PDF_BATCH_MAX_PAGES) {
      const { url } = await renderCachedPageThumb(1);
      return [
        {
          pageNumber: 1,
          pageEnd: pageCount,
          pageCount,
          file, // Untouched original PDF (<= 5 pages) — single request, no recompression
          kind: 'pdf',
          thumbnailUrl: url,
        },
      ];
    }

    // Multi-page PDF (> 5 pages): split into page-range batches of up to 5 pages per request
    const baseName = file.name.replace(/\.pdf$/i, '');
    let srcPdf: PDFDocument | null = null;
    try {
      srcPdf = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
    } catch {
      srcPdf = null;
    }

    const pages: PreparedPdfPage[] = [];
    for (let startPage = 1; startPage <= pageCount; startPage += PDF_BATCH_MAX_PAGES) {
      const endPage = Math.min(pageCount, startPage + PDF_BATCH_MAX_PAGES - 1);
      if (srcPdf && endPage <= srcPdf.getPageCount()) {
        try {
          const batchDoc = await PDFDocument.create();
          const indices: number[] = [];
          for (let p = startPage; p <= endPage; p++) {
            indices.push(p - 1);
          }
          const copiedPages = await batchDoc.copyPages(srcPdf, indices);
          for (const cp of copiedPages) {
            batchDoc.addPage(cp);
          }
          const batchBytes = await batchDoc.save();
          const rangeLabel = startPage === endPage ? `p.${startPage}` : `p.${startPage}-${endPage}`;
          const batchFile = new File(
            [batchBytes.slice().buffer as ArrayBuffer],
            `${baseName} (${rangeLabel}).pdf`,
            { type: 'application/pdf', lastModified: file.lastModified }
          );
          const { url } = await renderCachedPageThumb(startPage);
          pages.push({
            pageNumber: startPage,
            pageEnd: endPage,
            pageCount,
            file: batchFile,
            kind: 'pdf',
            thumbnailUrl: url,
          });
          continue;
        } catch {
          // Fall through to single-render JPEG fallback below for this range
        }
      }

      // Fallback only if pdf-lib could not split this range: render pages individually
      for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
        const { url, blob } = await renderCachedPageThumb(pageNum, IMAGE_OPTIMIZE_MAX_DIM, true);
        if (blob) {
          const imgFile = new File([blob], `${baseName}-p${pageNum}.jpg`, {
            type: 'image/jpeg',
            lastModified: file.lastModified,
          });
          pages.push({
            pageNumber: pageNum,
            pageEnd: pageNum,
            pageCount,
            file: imgFile,
            kind: 'image',
            thumbnailUrl: url,
          });
        } else {
          pages.push({
            pageNumber: pageNum,
            pageEnd: pageNum,
            pageCount,
            file,
            kind: 'pdf',
            thumbnailUrl: url,
          });
        }
      }
    }

    return pages;
  } finally {
    if (loadingTask) {
      await loadingTask.destroy().catch(() => {});
    }
  }
}
