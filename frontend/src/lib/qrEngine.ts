import jsQR from 'jsqr';
import {
  buildQrPayload,
  QR_ALPHANUMERIC_RE,
  type BuiltQrPayload,
  type QrErrorCorrection,
  type QrPayloadStrategy,
  type QrSegmentInfo,
} from './qrPayload';

export {
  buildQrPayload,
  QR_ALPHANUMERIC_RE,
  type BuiltQrPayload,
  type QrErrorCorrection,
  type QrPayloadStrategy,
  type QrSegmentInfo,
};

export type QrSizeOption = 200 | 300 | 500 | 700 | 1000 | 1500 | 2100;

export const QR_SIZE_OPTIONS: Array<{ value: QrSizeOption; label: string }> = [
  { value: 200, label: '200 × 200 px — Small' },
  { value: 300, label: '300 × 300 px — Medium' },
  { value: 500, label: '500 × 500 px — Large' },
  { value: 700, label: '700 × 700 px — Extra Large' },
  { value: 1000, label: '1000 × 1000 px — High Res' },
  { value: 1500, label: '1500 × 1500 px — Poster' },
  { value: 2100, label: '2100 × 2100 px — Print Ultra' },
];

export const QR_ECL_OPTIONS: Array<{ value: QrErrorCorrection; label: string }> = [
  { value: 'L', label: 'Low (L) — 7% recovery' },
  { value: 'M', label: 'Medium (M) — recommended' },
  { value: 'Q', label: 'Quartile (Q) — 25% recovery' },
  { value: 'H', label: 'High (H) — 30% recovery' },
];

export interface ContrastCheckResult {
  ratio: number;
  isLightOnDark: boolean;
  isBlocked: boolean;
  isWarning: boolean;
  message: string;
}

function parseHexRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim();
  const match = clean.match(/^#([0-9a-fA-F]{6})$/);
  if (!match) return null;
  const num = Number.parseInt(match[1], 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function srgbChannelLuminance(c8: number): number {
  const c = c8 / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function getRelativeLuminance(hex: string): number | null {
  const rgb = parseHexRgb(hex);
  if (!rgb) return null;
  const [r, g, b] = rgb;
  return (
    0.2126 * srgbChannelLuminance(r) +
    0.7152 * srgbChannelLuminance(g) +
    0.0722 * srgbChannelLuminance(b)
  );
}

export function evaluateQrContrast(fgHex: string, bgHex: string): ContrastCheckResult {
  const lFg = getRelativeLuminance(fgHex);
  const lBg = getRelativeLuminance(bgHex);

  if (lFg === null || lBg === null) {
    return {
      ratio: 1,
      isLightOnDark: false,
      isBlocked: true,
      isWarning: false,
      message: 'Please enter valid 6-digit hex colors (e.g. #0A1832 and #FFFFFF).',
    };
  }

  const isLightOnDark = lFg >= lBg;
  const lighter = Math.max(lFg, lBg);
  const darker = Math.min(lFg, lBg);
  const ratio = Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));

  if (isLightOnDark) {
    return {
      ratio,
      isLightOnDark: true,
      isBlocked: true,
      isWarning: false,
      message: 'Foreground must be darker than background so phone cameras can scan reliably.',
    };
  }

  if (ratio < 4.0) {
    return {
      ratio,
      isLightOnDark: false,
      isBlocked: false,
      isWarning: true,
      message: `Low contrast (${ratio}:1, below 4.0:1) — some cameras may struggle to scan reliably.`,
    };
  }

  if (ratio < 4.5) {
    return {
      ratio,
      isLightOnDark: false,
      isBlocked: false,
      isWarning: true,
      message: `Contrast ratio (${ratio}:1) is borderline. Darker foreground on white is recommended.`,
    };
  }

  return {
    ratio,
    isLightOnDark: false,
    isBlocked: false,
    isWarning: false,
    message: `Great contrast (${ratio}:1) — easy to scan on all phones.`,
  };
}

export const MIN_EXPORT_PNG_PX = 1000;
export const MIN_EXPORT_MODULE_PX = 10;

export interface GeneratedQrAssets {
  shortUrl: string;
  payload: string;
  version: number;
  mode: BuiltQrPayload['mode'];
  totalBits: number;
  segments: QrSegmentInfo[];
  sizePx: QrSizeOption;
  exportPngSizePx: number;
  modulePx: number;
  requestedEcl: QrErrorCorrection;
  effectiveEcl: QrErrorCorrection;
  effectiveMargin: boolean;
  autoAdjusted: boolean;
  verified: boolean;
  transparentVerified: boolean;
  moduleCount: number;
  pngDataUrl: string;
  transparentPngDataUrl: string;
  jpgDataUrl: string;
  svgString: string;
  matrix: boolean[][];
  fgColor: string;
  bgColor: string;
}

/**
 * Computes integer pixels per module (`floor(targetPixels / (modules + 2 * quietZone))`)
 * so PNG outputs have crisp edges without fractional scaling artifacts.
 */
export function computeWholePixelScale(
  targetPixels: number,
  moduleCount: number,
  quietZoneModules = 4
): { scale: number; totalModules: number; imagePx: number } {
  const totalModules = moduleCount + quietZoneModules * 2;
  const scale = Math.max(1, Math.floor(targetPixels / totalModules));
  return {
    scale,
    totalModules,
    imagePx: scale * totalModules,
  };
}

/**
 * Ensures exported PNG dimensions are always >= 1000 px and >= 10 px per module,
 * aligned strictly to whole pixels per module.
 */
export function computeExportPngDimensions(
  requestedSizePx: number,
  moduleCount: number,
  quietZoneModules = 4
): { scale: number; totalModules: number; imagePx: number } {
  const totalModules = moduleCount + quietZoneModules * 2;
  const targetPx = Math.max(requestedSizePx, MIN_EXPORT_PNG_PX);
  let scale = Math.max(MIN_EXPORT_MODULE_PX, Math.floor(targetPx / totalModules));
  if (scale * totalModules < MIN_EXPORT_PNG_PX) {
    scale = Math.max(MIN_EXPORT_MODULE_PX, Math.ceil(MIN_EXPORT_PNG_PX / totalModules));
  }
  return {
    scale,
    totalModules,
    imagePx: scale * totalModules,
  };
}

export function matrixFromQrData(qr: BuiltQrPayload['qr']): boolean[][] {
  const size = qr.modules.size;
  const grid: boolean[][] = [];
  for (let r = 0; r < size; r++) {
    const row: boolean[] = [];
    for (let c = 0; c < size; c++) {
      row.push(Boolean(qr.modules.get(r, c)));
    }
    grid.push(row);
  }
  return grid;
}

export function buildMatrixGrid(
  text: string,
  ecl: QrErrorCorrection,
  ownHosts?: string[]
): boolean[][] {
  const built = buildQrPayload(text, { errorCorrection: ecl, ownHosts });
  return matrixFromQrData(built.qr);
}

/**
 * Pure RGBA pixel buffer generator with exact whole pixels per module (`scale * totalModules`).
 * When `bgColor` is null, background pixels are fully transparent (alpha = 0).
 */
export function buildQrPixelBuffer(params: {
  matrix: boolean[][];
  targetSizePx: number;
  quietZoneModules: number;
  fgColor: string;
  bgColor: string | null;
  tightTransparent?: boolean;
}): { width: number; height: number; scale: number; data: Uint8ClampedArray } {
  const { matrix, targetSizePx, quietZoneModules, fgColor, bgColor } = params;
  const fgRgb = parseHexRgb(fgColor) ?? [10, 24, 50];
  const bgRgb = bgColor ? (parseHexRgb(bgColor) ?? [255, 255, 255]) : null;

  const n = matrix.length;
  const { scale: modulePx, imagePx: canvasSize } = computeWholePixelScale(
    targetSizePx,
    n,
    quietZoneModules
  );

  const data = new Uint8ClampedArray(canvasSize * canvasSize * 4);
  if (bgRgb) {
    for (let i = 0; i < data.length; i += 4) {
      data[i] = bgRgb[0];
      data[i + 1] = bgRgb[1];
      data[i + 2] = bgRgb[2];
      data[i + 3] = 255;
    }
  }

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!matrix[r][c]) continue;
      const x0 = (c + quietZoneModules) * modulePx;
      const y0 = (r + quietZoneModules) * modulePx;
      for (let dy = 0; dy < modulePx; dy++) {
        for (let dx = 0; dx < modulePx; dx++) {
          const idx = ((y0 + dy) * canvasSize + (x0 + dx)) * 4;
          data[idx] = fgRgb[0];
          data[idx + 1] = fgRgb[1];
          data[idx + 2] = fgRgb[2];
          data[idx + 3] = 255;
        }
      }
    }
  }

  return { width: canvasSize, height: canvasSize, scale: modulePx, data };
}

/**
 * Composites a transparent QR RGBA buffer onto a white document background with light quiet margin
 * and runs jsQR decode to confirm it scans cleanly when placed on light documents.
 */
export function verifyTransparentBufferOnLightBg(
  transparentBuf: { width: number; height: number; data: Uint8ClampedArray },
  expectedText: string,
  padPx = 24
): boolean {
  const outW = transparentBuf.width + padPx * 2;
  const outH = transparentBuf.height + padPx * 2;
  const composited = new Uint8ClampedArray(outW * outH * 4);
  composited.fill(255); // solid white background + alpha 255

  for (let y = 0; y < transparentBuf.height; y++) {
    for (let x = 0; x < transparentBuf.width; x++) {
      const srcIdx = (y * transparentBuf.width + x) * 4;
      const alpha = transparentBuf.data[srcIdx + 3];
      if (alpha === 0) continue;
      const dstIdx = ((y + padPx) * outW + (x + padPx)) * 4;
      const a = alpha / 255;
      composited[dstIdx] = Math.round(transparentBuf.data[srcIdx] * a + 255 * (1 - a));
      composited[dstIdx + 1] = Math.round(transparentBuf.data[srcIdx + 1] * a + 255 * (1 - a));
      composited[dstIdx + 2] = Math.round(transparentBuf.data[srcIdx + 2] * a + 255 * (1 - a));
      composited[dstIdx + 3] = 255;
    }
  }

  const decoded = jsQR(composited, outW, outH, { inversionAttempts: 'dontInvert' });
  return Boolean(decoded && decoded.data === expectedText);
}

function renderMatrixToCanvas(params: {
  matrix: boolean[][];
  targetSizePx: number;
  quietZoneModules: number;
  fgColor: string;
  bgColor: string | null;
  tightTransparent?: boolean;
}): HTMLCanvasElement {
  const buf = buildQrPixelBuffer(params);
  const canvas = document.createElement('canvas');
  canvas.width = buf.width;
  canvas.height = buf.height;

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable.');

  ctx.imageSmoothingEnabled = false;
  const imgData = new ImageData(new Uint8ClampedArray(buf.data), buf.width, buf.height);
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

/**
 * Merges consecutive dark modules on each row into horizontal runs so SVG and PDF
 * vector paths stay compact and free of internal vertical seam artifacts.
 */
export function collectMergedHorizontalRuns(
  matrix: boolean[][]
): Array<{ row: number; col: number; len: number }> {
  const n = matrix.length;
  const runs: Array<{ row: number; col: number; len: number }> = [];
  for (let r = 0; r < n; r++) {
    let runStart = -1;
    for (let c = 0; c <= n; c++) {
      const dark = c < n && matrix[r][c];
      if (dark && runStart === -1) {
        runStart = c;
      } else if (!dark && runStart !== -1) {
        runs.push({ row: r, col: runStart, len: c - runStart });
        runStart = -1;
      }
    }
  }
  return runs;
}

export function buildCrispSvg(params: {
  matrix: boolean[][];
  sizePx: number;
  quietZoneModules: number;
  fgColor: string;
  bgColor: string;
}): string {
  const { matrix, sizePx, quietZoneModules, fgColor, bgColor } = params;
  const n = matrix.length;
  const total = n + quietZoneModules * 2;
  const runs = collectMergedHorizontalRuns(matrix);
  const paths = runs.map(({ row, col, len }) => {
    const x = col + quietZoneModules;
    const y = row + quietZoneModules;
    return `M${x},${y}h${len}v1h-${len}z`;
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${sizePx}" height="${sizePx}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">`,
    `<rect width="${total}" height="${total}" fill="${bgColor}"/>`,
    `<path d="${paths.join('')}" fill="${fgColor}"/>`,
    `</svg>`,
  ].join('');
}

function verifyCanvasWithJsQr(canvas: HTMLCanvasElement, expectedText: string): { ok: boolean; decodedText: string | null } {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { ok: false, decodedText: null };
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const decoded = jsQR(imgData.data, imgData.width, imgData.height, {
    inversionAttempts: 'dontInvert',
  });
  return {
    ok: Boolean(decoded && decoded.data === expectedText),
    decodedText: decoded?.data ?? null,
  };
}

/**
 * Generates crisp pixel-aligned QR PNG, JPG, and SVG using the shared payload builder,
 * keeps the requested error correction level (never silently raising M to H),
 * and runs a strict jsQR decode check that throws if the decoded text differs from payload.
 */
export function generateVerifiedQr(params: {
  shortUrl: string;
  sizePx: QrSizeOption;
  errorCorrection: QrErrorCorrection;
  fgColor: string;
  bgColor: string;
  safeMargin: boolean;
  strictMargin?: boolean;
  ownHosts?: string[];
}): GeneratedQrAssets {
  const contrast = evaluateQrContrast(params.fgColor, params.bgColor);
  if (contrast.isBlocked) {
    throw new Error(contrast.message);
  }

  let built: BuiltQrPayload;
  try {
    built = buildQrPayload(params.shortUrl, {
      errorCorrection: params.errorCorrection,
      ownHosts: params.ownHosts,
    });
  } catch (err) {
    if (err instanceof Error && err.message.includes('non-alphanumeric')) {
      throw err;
    }
    throw new Error('Content exceeds maximum QR code capacity for this error correction level.');
  }

  const matrix = matrixFromQrData(built.qr);
  const qz = params.safeMargin ? 4 : 0;
  const exportDims = computeExportPngDimensions(params.sizePx, matrix.length, qz);
  const transparentDims = computeExportPngDimensions(params.sizePx, matrix.length, 0);

  const checkTargetPx = Math.min(exportDims.imagePx, 1200);
  const checkCanvas = renderMatrixToCanvas({
    matrix,
    targetSizePx: checkTargetPx,
    quietZoneModules: qz,
    fgColor: params.fgColor,
    bgColor: params.bgColor,
    tightTransparent: !params.safeMargin && Boolean(params.strictMargin),
  });

  const directCheck = verifyCanvasWithJsQr(checkCanvas, built.payload);
  let verified = directCheck.ok;

  if (!verified && !params.safeMargin && params.strictMargin) {
    verified = verifyTransparentBufferOnLightBg(
      buildQrPixelBuffer({
        matrix,
        targetSizePx: checkTargetPx,
        quietZoneModules: 0,
        fgColor: params.fgColor,
        bgColor: params.bgColor,
        tightTransparent: true,
      }),
      built.payload,
      exportDims.scale * 4
    );
  }

  if (!verified) {
    const mismatchDetail =
      directCheck.decodedText !== null
        ? `decoded text did not match payload`
        : 'jsQR could not decode the generated QR code';
    throw new Error(`QR scan verification failed: ${mismatchDetail}.`);
  }

  const chosenCanvas =
    checkCanvas.width === exportDims.imagePx
      ? checkCanvas
      : renderMatrixToCanvas({
          matrix,
          targetSizePx: exportDims.imagePx,
          quietZoneModules: qz,
          fgColor: params.fgColor,
          bgColor: params.bgColor,
          tightTransparent: !params.safeMargin && Boolean(params.strictMargin),
        });

  const pngDataUrl = chosenCanvas.toDataURL('image/png');
  const jpgDataUrl = chosenCanvas.toDataURL('image/jpeg', 0.96);

  // Transparent PNG: zero white margin, transparent background (only foreground QR dots), >= 1000 px & >= 10 px/module
  const transparentCanvas = renderMatrixToCanvas({
    matrix,
    targetSizePx: transparentDims.imagePx,
    quietZoneModules: 0,
    fgColor: params.fgColor,
    bgColor: null,
    tightTransparent: true,
  });
  const transparentPngDataUrl = transparentCanvas.toDataURL('image/png');

  const transparentCheckBuf = buildQrPixelBuffer({
    matrix,
    targetSizePx: Math.min(transparentDims.imagePx, 1000),
    quietZoneModules: 0,
    fgColor: params.fgColor,
    bgColor: null,
    tightTransparent: true,
  });
  const transparentVerified = verifyTransparentBufferOnLightBg(
    transparentCheckBuf,
    built.payload,
    transparentCheckBuf.scale * 4
  );

  const svgString = buildCrispSvg({
    matrix,
    sizePx: exportDims.imagePx,
    quietZoneModules: qz,
    fgColor: params.fgColor,
    bgColor: params.bgColor,
  });

  return {
    shortUrl: built.payload,
    payload: built.payload,
    version: built.version,
    mode: built.mode,
    totalBits: built.totalBits,
    segments: built.segments,
    sizePx: params.sizePx,
    exportPngSizePx: exportDims.imagePx,
    modulePx: exportDims.scale,
    requestedEcl: params.errorCorrection,
    effectiveEcl: params.errorCorrection,
    effectiveMargin: params.safeMargin,
    autoAdjusted: false,
    verified: true,
    transparentVerified,
    moduleCount: built.moduleCount,
    pngDataUrl,
    transparentPngDataUrl,
    jpgDataUrl,
    svgString,
    matrix,
    fgColor: params.fgColor,
    bgColor: params.bgColor,
  };
}

/** Exports the QR code as an infinite-resolution vector PDF. */
export async function downloadQrAsPdf(
  assets: GeneratedQrAssets,
  filenameBase = 'azhar-kashaf-qr'
): Promise<void> {
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const qrBlockMm = 120;
  const quietZone = assets.effectiveMargin ? 4 : 0;
  const totalModules = assets.moduleCount + quietZone * 2;
  const modMm = qrBlockMm / totalModules;
  const startX = (pageWidth - qrBlockMm) / 2;
  const startY = 42;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.setTextColor('#0A1832');
  doc.text('Azhar Kashaf Center — QR Code Service', pageWidth / 2, 24, { align: 'center' });

  doc.setFillColor(assets.bgColor);
  doc.rect(startX, startY, qrBlockMm, qrBlockMm, 'F');

  doc.setFillColor(assets.fgColor);
  for (const { row, col, len } of collectMergedHorizontalRuns(assets.matrix)) {
    doc.rect(
      startX + (col + quietZone) * modMm,
      startY + (row + quietZone) * modMm,
      len * modMm,
      modMm + 0.005,
      'F'
    );
  }

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.setTextColor('#475569');
  const isHttpLink = /^https?:\/\//i.test(assets.shortUrl);
  const rawLabel = isHttpLink
    ? `Scan Link: ${assets.shortUrl}`
    : `Encoded Text: ${assets.shortUrl.replace(/\s+/g, ' ').slice(0, 120)}${assets.shortUrl.length > 120 ? '...' : ''}`;
  const wrappedLines = doc.splitTextToSize(rawLabel, pageWidth - 30) as string[];
  doc.text(wrappedLines.slice(0, 2), pageWidth / 2, startY + qrBlockMm + 14, {
    align: 'center',
  });
  doc.text(
    `Resolution preset: ${assets.sizePx} × ${assets.sizePx} px  |  Error Correction: ${assets.effectiveEcl}`,
    pageWidth / 2,
    startY + qrBlockMm + 21 + (wrappedLines.length > 1 ? 5 : 0),
    { align: 'center' }
  );

  doc.save(`${filenameBase}-${assets.sizePx}px.pdf`);
}
