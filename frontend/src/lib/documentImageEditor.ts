import { degrees, PDFDocument, type PDFImage } from 'pdf-lib';
import type { EditImageMime } from './editDocValidation';
import {
  placementToPdfDrawOptions,
  PT_PER_CM,
  type PdfPageGeometry,
} from './pdfEditor';

export interface UploadedDocImage {
  id: string;
  name: string;
  mimeType: EditImageMime;
  bytes: Uint8Array;
  objectUrl: string;
  naturalWidth: number;
  naturalHeight: number;
  sizeBytes: number;
}

export interface DocImagePlacement {
  id: string;
  imageId: string;
  pageIndex: number;
  /** Fraction [0..1] of displayed page width from top-left origin */
  x: number;
  /** Fraction [0..1] of displayed page height from top-left origin */
  y: number;
  /** Fraction [0..1] of displayed page width */
  w: number;
  /** Fraction [0..1] of displayed page height */
  h: number;
  /** Keep aspect ratio locked during resize */
  lockAspect: boolean;
  /** Aspect ratio (naturalWidth / naturalHeight) */
  aspectRatio: number;
}

export type DocImageAnchor =
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'
  | 'top-center'
  | 'bottom-center';

export const DOC_IMAGE_ANCHORS: Array<{ id: DocImageAnchor; label: string }> = [
  { id: 'top-left', label: 'Top-L' },
  { id: 'top-right', label: 'Top-R' },
  { id: 'bottom-left', label: 'Bot-L' },
  { id: 'bottom-right', label: 'Bot-R' },
  { id: 'top-center', label: 'Top-C' },
  { id: 'bottom-center', label: 'Bot-C' },
];

export const MIN_IMAGE_SIZE_FRAC = 0.04;
export const MAX_IMAGE_WIDTH_FRAC = 0.95;
export const MIN_IMAGE_SLIDER_PCT = 5;
export const MAX_IMAGE_SLIDER_PCT = 90;
export const DEFAULT_IMAGE_WIDTH_FRAC = 0.24;
export const DEFAULT_SNAP_MARGIN_FRAC = 0.04;

export function clampImageBox(
  raw: { x: number; y: number; w: number; h: number },
  pageGeom: PdfPageGeometry,
  options?: { lockAspect?: boolean; aspectRatio?: number }
): { x: number; y: number; w: number; h: number } {
  const pageW = Math.max(1, pageGeom.displayedWidthPt);
  const pageH = Math.max(1, pageGeom.displayedHeightPt);
  const lockAspect = Boolean(options?.lockAspect);
  const aspect =
    options?.aspectRatio && Number.isFinite(options.aspectRatio) && options.aspectRatio > 0
      ? options.aspectRatio
      : 1;

  let wPt = Math.max(MIN_IMAGE_SIZE_FRAC * pageW, Math.min(pageW, raw.w * pageW));
  let hPt = Math.max(MIN_IMAGE_SIZE_FRAC * pageH, Math.min(pageH, raw.h * pageH));

  if (lockAspect) {
    // Derive height from width while keeping both dimensions within page bounds
    hPt = wPt / aspect;
    if (hPt > pageH) {
      hPt = pageH;
      wPt = hPt * aspect;
    }
    if (wPt > pageW) {
      wPt = pageW;
      hPt = wPt / aspect;
    }
    const minPt = Math.min(pageW, pageH) * MIN_IMAGE_SIZE_FRAC;
    if (wPt < minPt && hPt < minPt) {
      if (aspect >= 1) {
        wPt = minPt;
        hPt = wPt / aspect;
      } else {
        hPt = minPt;
        wPt = hPt * aspect;
      }
    }
  }

  const w = Math.min(1, Math.max(0.005, wPt / pageW));
  const h = Math.min(1, Math.max(0.005, hPt / pageH));
  const x = Math.min(Math.max(0, Number.isFinite(raw.x) ? raw.x : 0), Math.max(0, 1 - w));
  const y = Math.min(Math.max(0, Number.isFinite(raw.y) ? raw.y : 0), Math.max(0, 1 - h));

  return { x, y, w, h };
}

export function createDefaultImagePlacement(params: {
  id: string;
  image: UploadedDocImage;
  pageGeom: PdfPageGeometry;
  offsetIndex?: number;
}): DocImagePlacement {
  const { id, image, pageGeom, offsetIndex = 0 } = params;
  const aspectRatio =
    image.naturalWidth > 0 && image.naturalHeight > 0
      ? image.naturalWidth / image.naturalHeight
      : 1;
  const targetWidthPt = pageGeom.displayedWidthPt * DEFAULT_IMAGE_WIDTH_FRAC;
  const targetHeightPt = targetWidthPt / aspectRatio;
  const rawW = targetWidthPt / pageGeom.displayedWidthPt;
  const rawH = targetHeightPt / pageGeom.displayedHeightPt;

  const stagger = (offsetIndex % 5) * 0.035;
  const rawX = Math.max(0.04, 0.5 - rawW / 2 + stagger);
  const rawY = Math.max(0.04, 0.5 - rawH / 2 + stagger);

  const clamped = clampImageBox(
    { x: rawX, y: rawY, w: rawW, h: rawH },
    pageGeom,
    { lockAspect: true, aspectRatio }
  );

  return {
    id,
    imageId: image.id,
    pageIndex: pageGeom.pageIndex,
    ...clamped,
    lockAspect: true,
    aspectRatio,
  };
}

export function resizePlacementToWidthPct(
  placement: DocImagePlacement,
  widthPct: number,
  pageGeom: PdfPageGeometry
): DocImagePlacement {
  const clampedPct = Math.max(MIN_IMAGE_SLIDER_PCT, Math.min(MAX_IMAGE_SLIDER_PCT, widthPct));
  const nextW = clampedPct / 100;
  let nextH = placement.h;

  if (placement.lockAspect && placement.aspectRatio > 0) {
    const wPt = nextW * pageGeom.displayedWidthPt;
    const hPt = wPt / placement.aspectRatio;
    nextH = hPt / pageGeom.displayedHeightPt;
  }

  // Keep center roughly stable when adjusting from slider
  const cx = placement.x + placement.w / 2;
  const cy = placement.y + placement.h / 2;
  const nextBox = clampImageBox(
    {
      x: cx - nextW / 2,
      y: cy - nextH / 2,
      w: nextW,
      h: nextH,
    },
    pageGeom,
    { lockAspect: placement.lockAspect, aspectRatio: placement.aspectRatio }
  );

  return { ...placement, ...nextBox };
}

export function snapPlacementToAnchor(
  placement: DocImagePlacement,
  anchor: DocImageAnchor,
  pageGeom: PdfPageGeometry,
  marginFrac = DEFAULT_SNAP_MARGIN_FRAC
): DocImagePlacement {
  const mx = Math.min(marginFrac, Math.max(0, (1 - placement.w) / 2));
  const my = Math.min(marginFrac, Math.max(0, (1 - placement.h) / 2));

  let x = placement.x;
  let y = placement.y;

  switch (anchor) {
    case 'top-left':
      x = mx;
      y = my;
      break;
    case 'top-right':
      x = 1 - placement.w - mx;
      y = my;
      break;
    case 'bottom-left':
      x = mx;
      y = 1 - placement.h - my;
      break;
    case 'bottom-right':
      x = 1 - placement.w - mx;
      y = 1 - placement.h - my;
      break;
    case 'top-center':
      x = (1 - placement.w) / 2;
      y = my;
      break;
    case 'bottom-center':
      x = (1 - placement.w) / 2;
      y = 1 - placement.h - my;
      break;
  }

  const clamped = clampImageBox(
    { x, y, w: placement.w, h: placement.h },
    pageGeom,
    { lockAspect: placement.lockAspect, aspectRatio: placement.aspectRatio }
  );

  return { ...placement, ...clamped };
}

export function resetPlacementPosition(
  placement: DocImagePlacement,
  pageGeom: PdfPageGeometry
): DocImagePlacement {
  const targetWidthPt = pageGeom.displayedWidthPt * DEFAULT_IMAGE_WIDTH_FRAC;
  const aspect = placement.aspectRatio > 0 ? placement.aspectRatio : 1;
  const targetHeightPt = targetWidthPt / aspect;
  const w = targetWidthPt / pageGeom.displayedWidthPt;
  const h = targetHeightPt / pageGeom.displayedHeightPt;
  const x = (1 - w) / 2;
  const y = (1 - h) / 2;

  const clamped = clampImageBox({ x, y, w, h }, pageGeom, {
    lockAspect: placement.lockAspect,
    aspectRatio: aspect,
  });
  return { ...placement, ...clamped };
}

export function getPlacementMetricsCm(
  placement: Pick<DocImagePlacement, 'x' | 'y' | 'w' | 'h'>,
  pageGeom: PdfPageGeometry
): {
  xCm: number;
  yCm: number;
  widthCm: number;
  heightCm: number;
  widthPct: number;
} {
  return {
    xCm: Number(((placement.x * pageGeom.displayedWidthPt) / PT_PER_CM).toFixed(1)),
    yCm: Number(((placement.y * pageGeom.displayedHeightPt) / PT_PER_CM).toFixed(1)),
    widthCm: Number(((placement.w * pageGeom.displayedWidthPt) / PT_PER_CM).toFixed(1)),
    heightCm: Number(((placement.h * pageGeom.displayedHeightPt) / PT_PER_CM).toFixed(1)),
    widthPct: Math.round(placement.w * 100),
  };
}

export function duplicatePlacementToPages(params: {
  source: DocImagePlacement;
  targetPageIndices: number[];
  pages: PdfPageGeometry[];
  createId?: () => string;
}): DocImagePlacement[] {
  const {
    source,
    targetPageIndices,
    pages,
    createId = () => `img-place-${crypto.randomUUID()}`,
  } = params;
  const result: DocImagePlacement[] = [];

  for (const idx of targetPageIndices) {
    if (idx === source.pageIndex) continue;
    const geom = pages[idx];
    if (!geom) continue;
    const clamped = clampImageBox(
      { x: source.x, y: source.y, w: source.w, h: source.h },
      geom,
      { lockAspect: source.lockAspect, aspectRatio: source.aspectRatio }
    );
    result.push({
      ...source,
      id: createId(),
      pageIndex: idx,
      ...clamped,
    });
  }
  return result;
}

/**
 * Embeds all placed PNG/JPG images into the PDF at their exact normalized positions and sizes.
 * Reuses `placementToPdfDrawOptions` from `pdfEditor.ts` so output matches the preview canvas
 * across all /Rotate angles (0, 90, 180, 270), non-zero CropBox origins, and /UserUnit values.
 */
export async function embedImagesIntoPdf(params: {
  pdfBytes: Uint8Array;
  pages: PdfPageGeometry[];
  images: UploadedDocImage[];
  placements: DocImagePlacement[];
}): Promise<Uint8Array> {
  const { pdfBytes, pages, images, placements } = params;
  if (placements.length === 0) {
    return new Uint8Array(pdfBytes);
  }

  const pdfDoc = await PDFDocument.load(pdfBytes);
  if (pdfDoc.isEncrypted) {
    throw new Error('This PDF is encrypted and cannot be modified.');
  }

  const imageMap = new Map<string, UploadedDocImage>();
  for (const img of images) {
    imageMap.set(img.id, img);
  }

  // Embed each referenced image once and reuse across pages/duplicates
  const embeddedCache = new Map<string, PDFImage>();

  const pdfPages = pdfDoc.getPages();
  for (const placement of placements) {
    const imgAsset = imageMap.get(placement.imageId);
    const page = pdfPages[placement.pageIndex];
    const pageGeom = pages[placement.pageIndex];
    if (!imgAsset || !page || !pageGeom) continue;

    let pdfImage = embeddedCache.get(imgAsset.id);
    if (!pdfImage) {
      pdfImage =
        imgAsset.mimeType === 'image/png'
          ? await pdfDoc.embedPng(imgAsset.bytes)
          : await pdfDoc.embedJpg(imgAsset.bytes);
      embeddedCache.set(imgAsset.id, pdfImage);
    }

    const drawOpts = placementToPdfDrawOptions(
      {
        id: placement.id,
        pageIndex: placement.pageIndex,
        x: placement.x,
        y: placement.y,
        w: placement.w,
        h: placement.h,
      },
      pageGeom
    );

    page.drawImage(pdfImage, {
      x: drawOpts.x,
      y: drawOpts.y,
      width: drawOpts.width,
      height: drawOpts.height,
      rotate: degrees(drawOpts.rotateDegrees),
    });
  }

  return await pdfDoc.save();
}
