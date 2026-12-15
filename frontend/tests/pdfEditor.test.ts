import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import jsQR from 'jsqr';
import { degrees, PDFDict, PDFDocument, PDFName, PDFNumber, PDFStream } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  clampSquarePlacement,
  computeClampedCanvasBackingScale,
  computePrintedModuleSizeMm,
  computeQrLabelLayout,
  copyPlacementOntoTargetPage,
  copyPlacementToAllDocumentPages,
  copyPlacementToPage,
  createDefaultPage1Placement,
  createPlacementFromPrefs,
  DEFAULT_MIN_MODULE_MM,
  DEFAULT_QR_PRINT_CM,
  embedQrIntoPdf,
  formatQrPdfLabel,
  getMinQrPrintPt,
  getPlacementPrintCm,
  getQrWidthPctBounds,
  inspectPdfForEditing,
  isRgbaRegionDark,
  MAX_CANVAS_AREA_PX,
  MAX_CANVAS_SIDE_PX,
  MIN_QR_PRINT_CM,
  placementToPdfDrawOptions,
  PT_PER_CM,
  toggleQrOnPage,
  viewportRectToNormalizedPlacement,
  type PdfPlacement,
} from '../src/lib/pdfEditor';
import {
  buildCrispSvg,
  buildMatrixGrid,
  buildQrPayload,
  buildQrPixelBuffer,
  matrixFromQrData,
} from '../src/lib/qrEngine';
import {
  rasterizeSinglePathQrSvgToRgba,
  renderPdfPageViaPdfJsToRgba,
} from './helpers/pdfJsRasterizer';

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + 4 + data.length + 4);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return out;
}

function encodeRgbaToPng(width: number, height: number, rgba: Uint8ClampedArray): Uint8Array {
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter type 0
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * stride + 1);
  }
  const idat = new Uint8Array(deflateSync(raw));

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = makePngChunk('IHDR', ihdr);
  const c2 = makePngChunk('IDAT', idat);
  const c3 = makePngChunk('IEND', new Uint8Array(0));

  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) {
    png.set(part, off);
    off += part.length;
  }
  return png;
}

function makeSampleQrPng(shortUrl = 'https://worker.test/f/TestId123'): {
  pngBytes: Uint8Array;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
} {
  const matrix = buildMatrixGrid(shortUrl, 'M');
  const buf = buildQrPixelBuffer({
    matrix,
    targetSizePx: 400,
    quietZoneModules: 4,
    fgColor: '#0A1832',
    bgColor: '#FFFFFF',
  });
  return {
    pngBytes: encodeRgbaToPng(buf.width, buf.height, buf.data),
    width: buf.width,
    height: buf.height,
    rgba: buf.data,
  };
}

function transformDrawnImageCorner(
  drawOpts: ReturnType<typeof placementToPdfDrawOptions>,
  s: number,
  t: number
): [number, number] {
  const sx = s * drawOpts.width;
  const sy = t * drawOpts.height;
  const rad = (drawOpts.rotateDegrees * Math.PI) / 180;
  const cos = Math.round(Math.cos(rad));
  const sin = Math.round(Math.sin(rad));
  return [
    drawOpts.x + sx * cos - sy * sin,
    drawOpts.y + sx * sin + sy * cos,
  ];
}

describe('PDF Editor Geometry, Coordinates, Security & Deduplication', () => {
  it('maps placements accurately on A4 portrait corners and center via pdf.js viewport', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595.28, 841.89]);
    const pdfBytes = new Uint8Array(await doc.save());
    const { pngBytes } = makeSampleQrPng();

    const inspection = await inspectPdfForEditing(pdfBytes);
    const page0 = inspection.pages[0];

    const targets: Array<{ label: string; x: number; y: number }> = [
      { label: 'top-left', x: 0, y: 0 },
      { label: 'top-right', x: 1 - 0.15, y: 0 },
      { label: 'bottom-left', x: 0, y: 1 - (0.15 * 595.28) / 841.89 },
      { label: 'bottom-right', x: 1 - 0.15, y: 1 - (0.15 * 595.28) / 841.89 },
      { label: 'center', x: 0.425, y: 0.45 },
    ];

    const pdfJsDoc = await pdfjsLib.getDocument({ data: pdfBytes.slice() }).promise;
    const jsPage = await pdfJsDoc.getPage(1);
    const viewport = jsPage.getViewport({ scale: 1 });

    for (const target of targets) {
      const clamped = clampSquarePlacement(
        { x: target.x, y: target.y, w: 0.15, h: (0.15 * 595.28) / 841.89 },
        page0
      );
      const placement: PdfPlacement = { id: target.label, pageIndex: 0, ...clamped };
      const drawOpts = placementToPdfDrawOptions(placement, page0);

      // Verify all 4 image corners map to the exact displayed CSS viewport fractions
      const tlPdf = transformDrawnImageCorner(drawOpts, 0, 1);
      const trPdf = transformDrawnImageCorner(drawOpts, 1, 1);
      const blPdf = transformDrawnImageCorner(drawOpts, 0, 0);
      const brPdf = transformDrawnImageCorner(drawOpts, 1, 0);

      const tlView = viewport.convertToViewportPoint(tlPdf[0], tlPdf[1]);
      const trView = viewport.convertToViewportPoint(trPdf[0], trPdf[1]);
      const blView = viewport.convertToViewportPoint(blPdf[0], blPdf[1]);
      const brView = viewport.convertToViewportPoint(brPdf[0], brPdf[1]);

      expect(tlView[0]).toBeCloseTo(clamped.x * viewport.width, 2);
      expect(tlView[1]).toBeCloseTo(clamped.y * viewport.height, 2);
      expect(trView[0]).toBeCloseTo((clamped.x + clamped.w) * viewport.width, 2);
      expect(trView[1]).toBeCloseTo(clamped.y * viewport.height, 2);
      expect(blView[0]).toBeCloseTo(clamped.x * viewport.width, 2);
      expect(blView[1]).toBeCloseTo((clamped.y + clamped.h) * viewport.height, 2);
      expect(brView[0]).toBeCloseTo((clamped.x + clamped.w) * viewport.width, 2);
      expect(brView[1]).toBeCloseTo((clamped.y + clamped.h) * viewport.height, 2);

      // Confirm physical squareness
      expect(Math.abs((trView[0] - tlView[0]) - (blView[1] - tlView[1]))).toBeLessThan(0.05);

      const out = await embedQrIntoPdf({ pdfBytes, qrPngBytes: pngBytes, placements: [placement] });
      expect(out.byteLength).toBeGreaterThan(pdfBytes.byteLength);
    }

    jsPage.cleanup();
    await pdfJsDoc.loadingTask.destroy();
  });

  it('keeps QR upright and aligned across /Rotate 0, 90, 180, 270 with non-zero CropBox and /UserUnit', async () => {
    const rotations = [0, 90, 180, 270] as const;
    const { pngBytes } = makeSampleQrPng();

    for (const rot of rotations) {
      const doc = await PDFDocument.create();
      const page = doc.addPage([600, 800]);
      page.setCropBox(50, 75, 450, 620); // non-zero CropBox origin!
      page.setRotation(degrees(rot));
      page.node.set(PDFName.of('UserUnit'), PDFNumber.of(2)); // /UserUnit = 2!

      const pdfBytes = new Uint8Array(await doc.save());
      const inspection = await inspectPdfForEditing(pdfBytes);
      const geom = inspection.pages[0];

      expect(geom.rotation).toBe(rot);
      expect(geom.cropX).toBe(50);
      expect(geom.cropY).toBe(75);
      expect(geom.userUnit).toBe(2);

      // Simulate user placing a 160x160 CSS px QR at (40, 60) on a zoomed 2x pdf.js viewport
      const pdfJsDoc = await pdfjsLib.getDocument({ data: pdfBytes.slice() }).promise;
      const jsPage = await pdfJsDoc.getPage(1);
      const viewport = jsPage.getViewport({ scale: 1 });

      const placement = viewportRectToNormalizedPlacement({
        rectCss: { x: 40, y: 60, width: 160, height: 160 },
        pageCssSize: { width: viewport.width, height: viewport.height },
        userUnit: geom.userUnit,
        pageGeom: geom,
        id: `rot-${rot}`,
      });

      const drawOpts = placementToPdfDrawOptions(placement, geom);
      const tlPdf = transformDrawnImageCorner(drawOpts, 0, 1);
      const trPdf = transformDrawnImageCorner(drawOpts, 1, 1);
      const blPdf = transformDrawnImageCorner(drawOpts, 0, 0);
      const brPdf = transformDrawnImageCorner(drawOpts, 1, 0);

      const tlView = viewport.convertToViewportPoint(tlPdf[0], tlPdf[1]);
      const trView = viewport.convertToViewportPoint(trPdf[0], trPdf[1]);
      const blView = viewport.convertToViewportPoint(blPdf[0], blPdf[1]);
      const brView = viewport.convertToViewportPoint(brPdf[0], brPdf[1]);

      // Verify upright orientation in pdf.js viewport:
      // top-left is left & above bottom-right, top-right is to the right of top-left!
      expect(tlView[0]).toBeCloseTo(placement.x * viewport.width, 2);
      expect(tlView[1]).toBeCloseTo(placement.y * viewport.height, 2);
      expect(trView[0]).toBeCloseTo((placement.x + placement.w) * viewport.width, 2);
      expect(trView[1]).toBeCloseTo(placement.y * viewport.height, 2);
      expect(blView[0]).toBeCloseTo(placement.x * viewport.width, 2);
      expect(blView[1]).toBeCloseTo((placement.y + placement.h) * viewport.height, 2);
      expect(brView[0]).toBeCloseTo((placement.x + placement.w) * viewport.width, 2);
      expect(brView[1]).toBeCloseTo((placement.y + placement.h) * viewport.height, 2);

      // Export & verify saved PDF loads cleanly
      const saved = await embedQrIntoPdf({ pdfBytes, qrPngBytes: pngBytes, placements: [placement] });
      const reloaded = await PDFDocument.load(saved);
      expect(reloaded.getPageCount()).toBe(1);

      jsPage.cleanup();
      await pdfJsDoc.loadingTask.destroy();
    }
  });

  it('produces identical PDF coordinates across 50%, 100%, and 300% zoom levels', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595.28, 841.89]);
    const pdfBytes = new Uint8Array(await doc.save());
    const geom = (await inspectPdfForEditing(pdfBytes)).pages[0];

    const coordsByZoom = [0.5, 1, 3].map((zoom) => {
      const pageW = geom.displayedWidthPt * (96 / 72) * zoom;
      const pageH = geom.displayedHeightPt * (96 / 72) * zoom;
      const placed = viewportRectToNormalizedPlacement({
        rectCss: { x: 0.2 * pageW, y: 0.3 * pageH, width: 0.25 * pageW, height: 0.25 * pageW },
        pageCssSize: { width: pageW, height: pageH },
        userUnit: geom.userUnit,
        pageGeom: geom,
        id: `zoom-${zoom}`,
      });
      return placementToPdfDrawOptions(placed, geom);
    });

    expect(coordsByZoom[0].x).toBeCloseTo(coordsByZoom[1].x, 4);
    expect(coordsByZoom[0].y).toBeCloseTo(coordsByZoom[1].y, 4);
    expect(coordsByZoom[0].width).toBeCloseTo(coordsByZoom[1].width, 4);
    expect(coordsByZoom[2].x).toBeCloseTo(coordsByZoom[1].x, 4);
    expect(coordsByZoom[2].y).toBeCloseTo(coordsByZoom[1].y, 4);
    expect(coordsByZoom[2].width).toBeCloseTo(coordsByZoom[1].width, 4);
  });

  it('embeds the QR image ONCE when copied to multiple pages without multiplying file size', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 4; i++) doc.addPage([595.28, 841.89]);
    const pdfBytes = new Uint8Array(await doc.save());
    const { pngBytes } = makeSampleQrPng();
    const inspection = await inspectPdfForEditing(pdfBytes);

    const p1 = createDefaultPage1Placement(inspection.pages[0], 'p1');
    const p2 = copyPlacementToPage(p1, inspection.pages[0], inspection.pages[1], 'p2');
    const p3 = copyPlacementToPage(p1, inspection.pages[0], inspection.pages[2], 'p3');
    const p4 = copyPlacementToPage(p1, inspection.pages[0], inspection.pages[3], 'p4');

    const onePagePdf = await embedQrIntoPdf({ pdfBytes, qrPngBytes: pngBytes, placements: [p1] });
    const fourPagePdf = await embedQrIntoPdf({
      pdfBytes,
      qrPngBytes: pngBytes,
      placements: [p1, p2, p3, p4],
    });

    // Extra 3 pages only add tiny content stream commands, NOT 3 copies of the PNG!
    expect(fourPagePdf.byteLength - onePagePdf.byteLength).toBeLessThan(1500);

    const reloaded = await PDFDocument.load(fourPagePdf);
    let imageXObjects = 0;
    for (const [, obj] of reloaded.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFStream && obj.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) {
        imageXObjects++;
      }
    }
    expect(imageXObjects).toBe(1);
  });

  it('rejects encrypted/locked PDFs cleanly and warns on digitally signed PDFs', async () => {
    // 1. Encrypted PDF (with /Encrypt dictionary in trailer)
    const encryptedStub = new TextEncoder().encode(
      '%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj\n4 0 obj<</Filter/Standard/V 2/R 3/Length 128/P -4>>endobj\nxref\n0 5\n0000000000 65535 f \ntrailer<</Size 5/Root 1 0 R/Encrypt 4 0 R>>\nstartxref\n0\n%%EOF'
    );
    await expect(inspectPdfForEditing(encryptedStub)).rejects.toThrow(/encrypted|permission-locked/i);

    // 2. Digitally signed PDF (/AcroForm /SigFlags 3 + /ByteRange)
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    const sigDict = doc.context.obj({
      Type: PDFName.of('Sig'),
      Filter: PDFName.of('Adobe.PPKLite'),
      SubFilter: PDFName.of('adbe.pkcs7.detached'),
      ByteRange: [0, 100, 200, 300],
    });
    const sigField = doc.context.obj({
      FT: PDFName.of('Sig'),
      T: 'Signature1',
      V: doc.context.register(sigDict),
    });
    const acroForm = doc.context.obj({
      SigFlags: PDFNumber.of(3),
      Fields: [doc.context.register(sigField)],
    });
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.register(acroForm));
    const signedBytes = new Uint8Array(await doc.save());

    const inspected = await inspectPdfForEditing(signedBytes);
    expect(inspected.isSigned).toBe(true);
    expect(inspected.signatureDetails).toMatch(/SigFlags|ByteRange|Signature/i);
  });

  it('handles 120-page PDFs, enforces print minimum size, and clamps CAD sheet canvas scale', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 120; i++) {
      doc.addPage([595.28, 841.89]);
    }
    const bigBytes = new Uint8Array(await doc.save());
    const inspection = await inspectPdfForEditing(bigBytes);
    expect(inspection.pageCount).toBe(120);

    const p1 = createDefaultPage1Placement(inspection.pages[0], 'p1');
    const tinyAttempt = clampSquarePlacement({ x: 0.9, y: 0.9, w: 0.005, h: 0.005 }, inspection.pages[0]);
    const printCm = getPlacementPrintCm({ id: 'tiny', pageIndex: 0, ...tinyAttempt }, inspection.pages[0]);
    expect(printCm.widthCm).toBeGreaterThanOrEqual(0.5);
    expect(printCm.widthCm).toBeLessThanOrEqual(0.6);
    expect(tinyAttempt.x + tinyAttempt.w).toBeLessThanOrEqual(1.0001);
    expect(tinyAttempt.y + tinyAttempt.h).toBeLessThanOrEqual(1.0001);

    const { pngBytes } = makeSampleQrPng();
    const out120 = await embedQrIntoPdf({ pdfBytes: bigBytes, qrPngBytes: pngBytes, placements: [p1] });
    expect(out120.byteLength).toBeGreaterThan(bigBytes.byteLength);

    // Huge CAD sheet (14400 x 14400 pt) at 300% zoom and 3x DPR
    const cssW = 14400 * (96 / 72) * 3;
    const cssH = 14400 * (96 / 72) * 3;
    const scale = computeClampedCanvasBackingScale({ cssWidth: cssW, cssHeight: cssH, desiredDpr: 3 });
    expect(cssW * scale).toBeLessThanOrEqual(MAX_CANVAS_SIDE_PX + 1);
    expect(cssH * scale).toBeLessThanOrEqual(MAX_CANVAS_SIDE_PX + 1);
    expect(cssW * scale * (cssH * scale)).toBeLessThanOrEqual(MAX_CANVAS_AREA_PX + 100);
  });

  it('verifies generated QR PNG embedded into PDF decodes back to the uppercase short link payload', async () => {
    const originalShortUrl = 'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/OrigUrl99';
    const qr = makeSampleQrPng(originalShortUrl);
    const decoded = jsQR(qr.rgba, qr.width, qr.height, { inversionAttempts: 'dontInvert' });
    expect(decoded?.data).toBe('HTTPS://AZHAR-KASHAF-CENTER.CAPTAIN-KASHAF-WORKER.WORKERS.DEV/F/ORIGURL99');

    const doc = await PDFDocument.create();
    doc.addPage([595.28, 841.89]);
    const pdfBytes = new Uint8Array(await doc.save());
    const inspection = await inspectPdfForEditing(pdfBytes);
    const p1 = createDefaultPage1Placement(inspection.pages[0], 'p1');

    const finalBytes = await embedQrIntoPdf({ pdfBytes, qrPngBytes: qr.pngBytes, placements: [p1] });
    const reloaded = await PDFDocument.load(finalBytes);
    let embeddedStream: PDFDict | null = null;
    for (const [, obj] of reloaded.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFStream && obj.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) {
        embeddedStream = obj.dict;
      }
    }
    expect(embeddedStream).not.toBeNull();
  });

  it('keeps original PDF bytes clean (no QR) when embedding QR and when regenerating a new version', async () => {
    const originalShortUrl = 'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/OrigDoc01';
    const qr = makeSampleQrPng(originalShortUrl);
    const decoded = jsQR(qr.rgba, qr.width, qr.height, { inversionAttempts: 'dontInvert' });
    expect(decoded?.data).toBe('HTTPS://AZHAR-KASHAF-CENTER.CAPTAIN-KASHAF-WORKER.WORKERS.DEV/F/ORIGDOC01');

    const doc = await PDFDocument.create();
    doc.addPage([595.28, 841.89]);
    const originalPdfBytes = new Uint8Array(await doc.save());
    const originalSnapshot = originalPdfBytes.slice();

    const inspection = await inspectPdfForEditing(originalPdfBytes);
    const p1 = createDefaultPage1Placement(inspection.pages[0], 'v1');
    const v1Bytes = await embedQrIntoPdf({
      pdfBytes: originalPdfBytes,
      qrPngBytes: qr.pngBytes,
      placements: [p1],
    });

    // Re-generating from originalPdfBytes at a moved placement must never retain v1's QR
    const movedPlacement: PdfPlacement = {
      ...p1,
      id: 'v2',
      x: 0.1,
      y: 0.1,
    };
    const v2Bytes = await embedQrIntoPdf({
      pdfBytes: originalPdfBytes,
      qrPngBytes: qr.pngBytes,
      placements: [movedPlacement],
    });

    expect(originalPdfBytes).toEqual(originalSnapshot);

    const countImages = async (bytes: Uint8Array) => {
      const parsed = await PDFDocument.load(bytes);
      let count = 0;
      for (const [, obj] of parsed.context.enumerateIndirectObjects()) {
        if (obj instanceof PDFStream && obj.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) {
          count++;
        }
      }
      return count;
    };

    expect(await countImages(originalPdfBytes)).toBe(0);
    expect(await countImages(v1Bytes)).toBe(1);
    expect(await countImages(v2Bytes)).toBe(1);
  });
});

describe('placementToPdfDrawOptions – all four /Rotate angles', () => {
  const A4_W = 595.28;
  const A4_H = 841.89;

  for (const rotation of [0, 90, 180, 270] as const) {
    it(`Rotate ${rotation} – maps all four corners accurately to pdf.js viewport inside page bounds`, async () => {
      const doc = await PDFDocument.create();
      const page = doc.addPage([A4_W, A4_H]);
      page.node.set(PDFName.of('Rotate'), PDFNumber.of(rotation));
      const pdfBytes = new Uint8Array(await doc.save());

      const inspection = await inspectPdfForEditing(pdfBytes);
      const pageGeom = inspection.pages[0];
      expect(pageGeom.rotation).toBe(rotation);

      // Test both top-left corner and bottom-right corner placements
      const testPrefs = [
        { xFrac: 0.04, yFrac: 0.05, wFrac: 0.16 },
        { xFrac: 0.78, yFrac: 0.75, wFrac: 0.18 },
      ];

      const pdfJsDoc = await pdfjsLib.getDocument({ data: pdfBytes.slice() }).promise;
      const jsPage = await pdfJsDoc.getPage(1);
      const viewport = jsPage.getViewport({ scale: 1 });

      for (const prefs of testPrefs) {
        const placement = createPlacementFromPrefs(pageGeom, prefs, `rot-${rotation}`);
        const drawOpts = placementToPdfDrawOptions(placement, pageGeom);

        expect(drawOpts.rotateDegrees).toBe(rotation);
        expect(drawOpts.width).toBeGreaterThan(0);
        expect(drawOpts.height).toBeGreaterThan(0);

        const tlPdf = transformDrawnImageCorner(drawOpts, 0, 1);
        const trPdf = transformDrawnImageCorner(drawOpts, 1, 1);
        const blPdf = transformDrawnImageCorner(drawOpts, 0, 0);
        const brPdf = transformDrawnImageCorner(drawOpts, 1, 0);

        // Every transformed corner must lie strictly inside raw CropBox
        for (const [px, py] of [tlPdf, trPdf, blPdf, brPdf]) {
          expect(px).toBeGreaterThanOrEqual(pageGeom.cropX - 0.5);
          expect(px).toBeLessThanOrEqual(pageGeom.cropX + pageGeom.cropWidth + 0.5);
          expect(py).toBeGreaterThanOrEqual(pageGeom.cropY - 0.5);
          expect(py).toBeLessThanOrEqual(pageGeom.cropY + pageGeom.cropHeight + 0.5);
        }

        // Verify exact correspondence with pdf.js viewport coordinates
        const tlView = viewport.convertToViewportPoint(tlPdf[0], tlPdf[1]);
        const trView = viewport.convertToViewportPoint(trPdf[0], trPdf[1]);
        const blView = viewport.convertToViewportPoint(blPdf[0], blPdf[1]);
        const brView = viewport.convertToViewportPoint(brPdf[0], brPdf[1]);

        expect(tlView[0]).toBeCloseTo(placement.x * viewport.width, 1);
        expect(tlView[1]).toBeCloseTo(placement.y * viewport.height, 1);
        expect(trView[0]).toBeCloseTo((placement.x + placement.w) * viewport.width, 1);
        expect(trView[1]).toBeCloseTo(placement.y * viewport.height, 1);
        expect(blView[0]).toBeCloseTo(placement.x * viewport.width, 1);
        expect(blView[1]).toBeCloseTo((placement.y + placement.h) * viewport.height, 1);
        expect(brView[0]).toBeCloseTo((placement.x + placement.w) * viewport.width, 1);
        expect(brView[1]).toBeCloseTo((placement.y + placement.h) * viewport.height, 1);
      }

      jsPage.cleanup();
      await pdfJsDoc.loadingTask.destroy();
    });
  }

  it('CropBox offset – maps QR accurately inside CropBox and intersects CropBox with MediaBox', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([595, 842]);
    // CropBox [50, 100, 545, 742] means x=50, y=100, width=495, height=642
    page.setCropBox(50, 100, 495, 642);
    const pdfBytes = new Uint8Array(await doc.save());

    const inspection = await inspectPdfForEditing(pdfBytes);
    const pageGeom = inspection.pages[0];

    const placement = createPlacementFromPrefs(
      pageGeom,
      { xFrac: 0, yFrac: 0, wFrac: 0.18 },
      'cropbox'
    );
    const drawOpts = placementToPdfDrawOptions(placement, pageGeom);

    expect(drawOpts.width).toBeGreaterThan(0);
    expect(drawOpts.height).toBeGreaterThan(0);
    expect(drawOpts.x).toBeGreaterThanOrEqual(pageGeom.cropX - 0.5);
    expect(drawOpts.y).toBeGreaterThanOrEqual(pageGeom.cropY - 0.5);
    expect(drawOpts.y + drawOpts.height).toBeLessThanOrEqual(pageGeom.cropY + pageGeom.cropHeight + 0.5);
    expect(drawOpts.x + drawOpts.width).toBeLessThanOrEqual(pageGeom.cropX + pageGeom.cropWidth + 0.5);

    const pdfJsDoc = await pdfjsLib.getDocument({ data: pdfBytes.slice() }).promise;
    const jsPage = await pdfJsDoc.getPage(1);
    const viewport = jsPage.getViewport({ scale: 1 });
    const tlView = viewport.convertToViewportPoint(drawOpts.x, drawOpts.y + drawOpts.height);
    expect(tlView[0]).toBeCloseTo(placement.x * viewport.width, 1);
    expect(tlView[1]).toBeCloseTo(placement.y * viewport.height, 1);

    jsPage.cleanup();
    await pdfJsDoc.loadingTask.destroy();
  });
});

describe('Arabic/Scanned, Cropped, Multi-Page, Large PDFs & Dark Content Detection', () => {
  function makeSyntheticScanPng(width: number, height: number, fillShade = 245): Uint8Array {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        // Dark header band at top 15% + light paper below (simulating scanned Arabic form)
        const v = y < height * 0.15 ? 25 : fillShade;
        rgba[i] = v;
        rgba[i + 1] = v;
        rgba[i + 2] = v;
        rgba[i + 3] = 255;
      }
    }
    return encodeRgbaToPng(width, height, rgba);
  }

  it('places QR accurately on rotated scanned PDFs (90° & 270°) without re-rendering scan image', async () => {
    const scanPng = makeSyntheticScanPng(600, 800);
    const qr = makeSampleQrPng('https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/ScanAr99');

    for (const rot of [90, 270] as const) {
      const doc = await PDFDocument.create();
      const page = doc.addPage([600, 800]);
      const embeddedScan = await doc.embedPng(scanPng);
      page.drawImage(embeddedScan, { x: 0, y: 0, width: 600, height: 800 });
      page.setRotation(degrees(rot));

      const rawBytes = new Uint8Array(await doc.save());
      const inspection = await inspectPdfForEditing(rawBytes);
      const geom = inspection.pages[0];
      expect(geom.rotation).toBe(rot);
      expect(geom.displayedWidthPt).toBe(800);
      expect(geom.displayedHeightPt).toBe(600);

      // Left-corner placement saved from prefs
      const placement = createPlacementFromPrefs(
        geom,
        { xFrac: 0.05, yFrac: 0.72, wFrac: 0.18 },
        `scan-${rot}`
      );
      const outBytes = await embedQrIntoPdf({
        pdfBytes: rawBytes,
        qrPngBytes: qr.pngBytes,
        placements: [placement],
      });

      // Verify original scan image + 1 QR image (2 images total, pages NOT re-rendered)
      const reloaded = await PDFDocument.load(outBytes);
      let imageCount = 0;
      for (const [, obj] of reloaded.context.enumerateIndirectObjects()) {
        if (obj instanceof PDFStream && obj.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) {
          imageCount++;
        }
      }
      expect(imageCount).toBe(2);

      // Verify QR lands at exact preview position in pdf.js viewport
      const drawOpts = placementToPdfDrawOptions(placement, geom);
      const pdfJsDoc = await pdfjsLib.getDocument({ data: outBytes.slice() }).promise;
      const jsPage = await pdfJsDoc.getPage(1);
      const viewport = jsPage.getViewport({ scale: 1 });
      const tlPdf = transformDrawnImageCorner(drawOpts, 0, 1);
      const brPdf = transformDrawnImageCorner(drawOpts, 1, 0);
      const tlView = viewport.convertToViewportPoint(tlPdf[0], tlPdf[1]);
      const brView = viewport.convertToViewportPoint(brPdf[0], brPdf[1]);

      expect(tlView[0]).toBeCloseTo(placement.x * viewport.width, 1);
      expect(tlView[1]).toBeCloseTo(placement.y * viewport.height, 1);
      expect(brView[0]).toBeCloseTo((placement.x + placement.w) * viewport.width, 1);
      expect(brView[1]).toBeCloseTo((placement.y + placement.h) * viewport.height, 1);

      jsPage.cleanup();
      await pdfJsDoc.loadingTask.destroy();
    }
  });

  it('places QR on any chosen page of a multi-page PDF and restores saved corner/size across PDFs', async () => {
    const qr = makeSampleQrPng('https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/Multi5Pg');
    const doc = await PDFDocument.create();
    // Mix of portrait, rotated landscape, cropped, and letter pages
    doc.addPage([595.28, 841.89]);
    const p2 = doc.addPage([595.28, 841.89]);
    p2.setRotation(degrees(90));
    const p3 = doc.addPage([612, 792]);
    p3.setCropBox(40, 60, 520, 660);
    p3.setRotation(degrees(180));
    doc.addPage([595.28, 841.89]);
    doc.addPage([595.28, 841.89]);

    const pdfBytes = new Uint8Array(await doc.save());
    const inspection = await inspectPdfForEditing(pdfBytes);
    expect(inspection.pageCount).toBe(5);

    // Saved position from previous PDF: bottom-left corner, 20% width
    const savedPrefs = { xFrac: 0.04, yFrac: 0.74, wFrac: 0.2 };
    const page3Placement = createPlacementFromPrefs(inspection.pages[2], savedPrefs, 'p3-qr');
    expect(page3Placement.pageIndex).toBe(2);

    const outBytes = await embedQrIntoPdf({
      pdfBytes,
      qrPngBytes: qr.pngBytes,
      placements: [page3Placement],
    });

    const reloaded = await PDFDocument.load(outBytes);
    expect(reloaded.getPageCount()).toBe(5);

    const pdfJsDoc = await pdfjsLib.getDocument({ data: outBytes.slice() }).promise;
    const jsPage3 = await pdfJsDoc.getPage(3);
    const viewport = jsPage3.getViewport({ scale: 1 });
    const drawOpts = placementToPdfDrawOptions(page3Placement, inspection.pages[2]);
    const tlPdf = transformDrawnImageCorner(drawOpts, 0, 1);
    const tlView = viewport.convertToViewportPoint(tlPdf[0], tlPdf[1]);

    expect(tlView[0]).toBeCloseTo(page3Placement.x * viewport.width, 1);
    expect(tlView[1]).toBeCloseTo(page3Placement.y * viewport.height, 1);

    jsPage3.cleanup();
    await pdfJsDoc.loadingTask.destroy();
  });

  it('enforces safe minimum size on high-DPI large scanned pages and keeps large PDF payload intact', async () => {
    const largeScanPng = makeSyntheticScanPng(1200, 1600, 250);
    const qr = makeSampleQrPng('https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/LargeScan');

    const doc = await PDFDocument.create();
    // High-DPI scanned page (2480 x 3508 pt) + 20 extra pages
    const bigPage = doc.addPage([2480, 3508]);
    const scanImg = await doc.embedPng(largeScanPng);
    bigPage.drawImage(scanImg, { x: 0, y: 0, width: 2480, height: 3508 });
    for (let i = 0; i < 20; i++) {
      doc.addPage([595.28, 841.89]);
    }

    const pdfBytes = new Uint8Array(await doc.save());
    const inspection = await inspectPdfForEditing(pdfBytes);
    const geom0 = inspection.pages[0];

    // On 2480pt wide scan, min QR size stays >= 0.5 cm in PDF points and allows small placement without blocking
    const minPt = getMinQrPrintPt(geom0);
    expect(minPt / (72 / 2.54)).toBeCloseTo(0.5, 2);
    const bounds = getQrWidthPctBounds(geom0);
    expect(bounds.minPct).toBeGreaterThanOrEqual(0.1);
    expect(bounds.minPct).toBeLessThan(2);
    expect(bounds.maxPct).toBeGreaterThan(bounds.minPct);

    const tinyAttempt = clampSquarePlacement({ x: 0.95, y: 0.95, w: 0.001, h: 0.001 }, geom0);
    expect(tinyAttempt.w * geom0.displayedWidthPt).toBeCloseTo(minPt, 2);
    expect(tinyAttempt.x + tinyAttempt.w).toBeLessThanOrEqual(1.0001);

    const outBytes = await embedQrIntoPdf({
      pdfBytes,
      qrPngBytes: qr.pngBytes,
      placements: [{ id: 'big', pageIndex: 0, ...tinyAttempt }],
    });
    expect(outBytes.byteLength).toBeGreaterThan(pdfBytes.byteLength);
  });

  it('detects dark content under QR while allowing light paper margins and sparse text', () => {
    const w = 100;
    const h = 100;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        // Top 30px: dark navy banner (#0A1832); middle: sparse text stripes; bottom: clean white margin
        if (y < 30) {
          rgba[i] = 10;
          rgba[i + 1] = 24;
          rgba[i + 2] = 50;
        } else if (y >= 40 && y < 60 && y % 5 === 0) {
          rgba[i] = 20;
          rgba[i + 1] = 20;
          rgba[i + 2] = 20;
        } else {
          rgba[i] = 255;
          rgba[i + 1] = 255;
          rgba[i + 2] = 255;
        }
        rgba[i + 3] = 255;
      }
    }

    expect(isRgbaRegionDark(rgba, w, h, { x: 0.1, y: 0.05, w: 0.2, h: 0.2 })).toBe(true);
    expect(isRgbaRegionDark(rgba, w, h, { x: 0.1, y: 0.4, w: 0.2, h: 0.2 })).toBe(false);
    expect(isRgbaRegionDark(rgba, w, h, { x: 0.7, y: 0.7, w: 0.2, h: 0.2 })).toBe(false);
  });
});

describe('Multi-Page Toggles, Copy Actions, Saved Placement Reuse & Small-Page Clamping', () => {
  it('defaults to top-right placement on page 1 and reuses saved placement across next document', async () => {
    const doc1 = await PDFDocument.create();
    doc1.addPage([595.28, 841.89]); // A4 portrait
    const geom1 = (await inspectPdfForEditing(new Uint8Array(await doc1.save()))).pages[0];

    const def1 = createDefaultPage1Placement(geom1, 'def-1');
    // Default must be top-right corner
    expect(def1.x).toBeGreaterThan(0.65);
    expect(def1.y).toBeLessThan(0.1);
    expect(def1.x + def1.w).toBeLessThanOrEqual(1);

    // User places QR near bottom-left corner of A4 portrait (595.28 x 841.89)
    const savedPrefs = {
      xFrac: 0.05,
      yFrac: 0.80,
      wFrac: 0.18,
      hFrac: (0.18 * 595.28) / 841.89,
      anchor: 'bottom-left' as const,
      referenceWidthPt: 595.28,
    };

    // Next document is Landscape A4 (841.89 x 595.28)
    const doc2 = await PDFDocument.create();
    doc2.addPage([841.89, 595.28]);
    const geom2 = (await inspectPdfForEditing(new Uint8Array(await doc2.save()))).pages[0];

    const restored2 = createPlacementFromPrefs(geom2, savedPrefs, 'doc2-p1');
    // Same physical width (~0.18 * 595.28 = 107.15 pt) and anchored at bottom-left cleanly inside page
    expect(restored2.w * geom2.displayedWidthPt).toBeCloseTo(0.18 * 595.28, 1);
    expect(restored2.x).toBeCloseTo(0.05, 3);
    expect(restored2.y + restored2.h).toBeCloseTo(savedPrefs.yFrac + savedPrefs.hFrac, 2);
    expect(restored2.y).toBeGreaterThanOrEqual(0);
    expect(restored2.y + restored2.h).toBeLessThanOrEqual(1.0001);
  });

  it('clamps saved placement safely inside a smaller next document page', async () => {
    // Saved huge placement near bottom-right of A4 (595.28 x 841.89)
    const savedPrefs = {
      xFrac: 0.65,
      yFrac: 0.72,
      wFrac: 0.30, // ~178.6 pt
      hFrac: (0.30 * 595.28) / 841.89,
      anchor: 'bottom-right' as const,
      referenceWidthPt: 595.28,
    };

    // Smaller receipt-sized PDF (200 x 260 pt)
    const smallDoc = await PDFDocument.create();
    smallDoc.addPage([200, 260]);
    const smallGeom = (await inspectPdfForEditing(new Uint8Array(await smallDoc.save()))).pages[0];

    const restored = createPlacementFromPrefs(smallGeom, savedPrefs, 'small-p1');
    expect(restored.x).toBeGreaterThanOrEqual(0);
    expect(restored.y).toBeGreaterThanOrEqual(0);
    expect(restored.w).toBeGreaterThan(0);
    expect(restored.h).toBeGreaterThan(0);
    expect(restored.x + restored.w).toBeLessThanOrEqual(1.0001);
    expect(restored.y + restored.h).toBeLessThanOrEqual(1.0001);
  });

  it('supports per-page toggle, copy to next/all pages, and embeds QR on every active page across mixed rotations', async () => {
    const qr = makeSampleQrPng('https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/Mixed4');
    const doc = await PDFDocument.create();
    doc.addPage([595.28, 841.89]); // Page 1: Portrait A4
    const p2 = doc.addPage([595.28, 841.89]);
    p2.setRotation(degrees(90)); // Page 2: Landscape via /Rotate 90
    const p3 = doc.addPage([841.89, 595.28]);
    p3.setRotation(degrees(180)); // Page 3: Landscape via dims + /Rotate 180
    const p4 = doc.addPage([595.28, 841.89]);
    p4.setCropBox(40, 60, 500, 700);
    p4.setRotation(degrees(270)); // Page 4: Cropped + /Rotate 270

    const pdfBytes = new Uint8Array(await doc.save());
    const inspection = await inspectPdfForEditing(pdfBytes);
    const pages = inspection.pages;

    // Start with QR on page 1 at top-left
    let placements: PdfPlacement[] = [
      createPlacementFromPrefs(
        pages[0],
        { xFrac: 0.05, yFrac: 0.04, wFrac: 0.16, anchor: 'top-left' },
        'p1'
      ),
    ];

    // Toggle ON page 3 starting from page 1
    placements = toggleQrOnPage({
      placements,
      pages,
      targetPageIndex: 2,
      sourcePageIndex: 0,
      createId: () => 'p3',
    });
    expect(placements.map((p) => p.pageIndex)).toEqual([0, 2]);
    // Page 3 QR stays at top-left and inside bounds
    expect(placements[1].x).toBeCloseTo(0.05, 2);
    expect(placements[1].y).toBeCloseTo(0.04, 2);
    expect(placements[1].x + placements[1].w).toBeLessThanOrEqual(1.0001);

    // Toggle OFF page 1 -> only page 3 remains
    placements = toggleQrOnPage({
      placements,
      pages,
      targetPageIndex: 0,
    });
    expect(placements.map((p) => p.pageIndex)).toEqual([2]);

    // Copy from page 3 to page 4 (Copy to next page)
    placements = copyPlacementOntoTargetPage({
      placements,
      pages,
      source: placements[0],
      targetPageIndex: 3,
      createId: () => 'p4',
    });
    expect(placements.map((p) => p.pageIndex)).toEqual([2, 3]);
    expect(placements[1].x + placements[1].w).toBeLessThanOrEqual(1.0001);
    expect(placements[1].y + placements[1].h).toBeLessThanOrEqual(1.0001);

    // Copy to all pages (should yield exactly 1 QR per page across all 4 pages)
    placements = copyPlacementToAllDocumentPages({
      placements,
      pages,
      source: placements[0],
    });
    expect(placements).toHaveLength(4);
    expect(placements.map((p) => p.pageIndex)).toEqual([0, 1, 2, 3]);
    for (const pl of placements) {
      expect(pl.x).toBeGreaterThanOrEqual(0);
      expect(pl.y).toBeGreaterThanOrEqual(0);
      expect(pl.x + pl.w).toBeLessThanOrEqual(1.0001);
      expect(pl.y + pl.h).toBeLessThanOrEqual(1.0001);
    }

    // Embed into final PDF and confirm single shared QR image XObject + valid pdf.js positions on all 4 pages
    const outBytes = await embedQrIntoPdf({
      pdfBytes,
      qrPngBytes: qr.pngBytes,
      placements,
    });
    const reloaded = await PDFDocument.load(outBytes);
    let imageXObjects = 0;
    for (const [, obj] of reloaded.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFStream && obj.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) {
        imageXObjects++;
      }
    }
    expect(imageXObjects).toBe(1);

    const pdfJsDoc = await pdfjsLib.getDocument({ data: outBytes.slice() }).promise;
    for (let idx = 0; idx < 4; idx++) {
      const jsPage = await pdfJsDoc.getPage(idx + 1);
      const viewport = jsPage.getViewport({ scale: 1 });
      const pl = placements[idx];
      const drawOpts = placementToPdfDrawOptions(pl, pages[idx]);
      const tlPdf = transformDrawnImageCorner(drawOpts, 0, 1);
      const tlView = viewport.convertToViewportPoint(tlPdf[0], tlPdf[1]);
      expect(tlView[0]).toBeCloseTo(pl.x * viewport.width, 1);
      expect(tlView[1]).toBeCloseTo(pl.y * viewport.height, 1);
      jsPage.cleanup();
    }
    await pdfJsDoc.loadingTask.destroy();
  });

  it('formats exact filename labels without .pdf and lays them out below QR without crossing page edges or QR', async () => {
    expect(formatQrPdfLabel('$RA1IY0T - سائق محمد - 4821 ABC.pdf')).toBe(
      '$RA1IY0T - سائق محمد - 4821 ABC'
    );
    expect(formatQrPdfLabel('Driver.v2.REPORT.PDF')).toBe('Driver.v2.REPORT');
    expect(formatQrPdfLabel('driver-note.docx')).toBe('driver-note');

    const pageW = 595.28;
    const pageH = 841.89;

    // 1. Long filename near right edge with tiny 0.5cm QR wraps/shrinks cleanly within bounds
    const longLabel = 'MUHAMMAD AL-QAHTANI - VEHICLE 4821 ABC - $RA1IY0T - سائق محمد القحطاني';
    const tinyRightQr: PdfPlacement = {
      id: 'tiny-right',
      pageIndex: 0,
      x: 0.94,
      y: 0.1,
      w: 0.024,
      h: 0.024 * (pageW / pageH),
    };
    const layout = computeQrLabelLayout({
      text: longLabel,
      placement: tinyRightQr,
      pageWidthPt: pageW,
      pageHeightPt: pageH,
    });
    expect(layout).not.toBeNull();
    // Preserves every character/word without dropping or truncating
    expect(layout!.lines.join(' ')).toBe(longLabel);
    // Strictly below QR (never crosses/overlaps QR)
    const qrBottomPt = (tinyRightQr.y + tinyRightQr.h) * pageH;
    expect(layout!.boxTopPt).toBeGreaterThan(qrBottomPt);
    // Strictly inside page margins
    expect(layout!.boxLeftPt).toBeGreaterThan(0);
    expect(layout!.boxLeftPt + layout!.boxWidthPt).toBeLessThan(pageW);
    expect(layout!.boxTopPt + layout!.boxHeightPt).toBeLessThan(pageH);

    // 2. Embed PNG-rendered Arabic + $ label onto rotated (90°) PDF page and verify image XObject reuse
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([595.28, 841.89]);
    page.setRotation(degrees(90));
    const pdfBytes = new Uint8Array(await pdfDoc.save());

    const qr = makeSampleQrPng('https://example.com/q/ArabicLabel');
    const pngBytes = encodeRgbaToPng(4, 2, new Uint8ClampedArray(4 * 2 * 4).fill(255));

    const capturedLayouts: Array<{ lines: string[]; w: number; h: number }> = [];
    const stamped = await embedQrIntoPdf({
      pdfBytes,
      qrPngBytes: qr.pngBytes,
      placements: [{ id: 'p-rot', pageIndex: 0, x: 0.7, y: 0.1, w: 0.12, h: 0.17 }],
      labelText: '$RA1IY0T - سائق محمد.pdf',
      renderLabelPng: (l) => {
        capturedLayouts.push({ lines: l.lines, w: l.boxWidthPt, h: l.boxHeightPt });
        return { pngBytes, widthPt: l.boxWidthPt, heightPt: l.boxHeightPt };
      },
    });

    expect(capturedLayouts).toHaveLength(1);
    expect(capturedLayouts[0].lines.join(' ')).toBe('$RA1IY0T - سائق محمد');

    const reloaded = await PDFDocument.load(stamped);
    let imageCount = 0;
    for (const [, obj] of reloaded.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFStream && obj.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) {
        imageCount++;
      }
    }
    // 1 QR PNG + 1 Label PNG
    expect(imageCount).toBe(2);
  });

  it('stamps vector QR paths at 2.0, 2.5, and 3.0 cm and across rotated/cropped PDFs, decoding at 300 DPI via pdf.js and rasterized SVG', async () => {
    expect(MIN_QR_PRINT_CM).toBe(0.5);
    expect(DEFAULT_QR_PRINT_CM).toBe(2.5);
    expect(DEFAULT_MIN_MODULE_MM).toBe(0.4);

    // Module size check: qrSizeMm / (modules + 8)
    const modMmAt25 = computePrintedModuleSizeMm(2.5, 33, 4);
    expect(modMmAt25).toBeCloseTo(25 / 41, 4); // ~0.61 mm >= 0.4 mm
    const modMmAt05 = computePrintedModuleSizeMm(0.5, 33, 4);
    expect(modMmAt05).toBeCloseTo(5 / 41, 4); // ~0.12 mm < 0.4 mm (triggers warning without blocking)

    const rawUrl = 'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/K8M2P9Q4X1Z';
    const built = buildQrPayload(rawUrl, { errorCorrection: 'M' });
    const matrix = matrixFromQrData(built.qr);
    expect(built.version).toBe(4);
    expect(built.moduleCount).toBe(33);

    // SVG rasterization decode round-trip
    const svg = buildCrispSvg({
      matrix,
      sizePx: 1025,
      quietZoneModules: 4,
      fgColor: '#0A1832',
      bgColor: '#FFFFFF',
    });
    const svgRgba = rasterizeSinglePathQrSvgToRgba(svg, 12);
    const decodedSvg = jsQR(svgRgba.data, svgRgba.width, svgRgba.height, {
      inversionAttempts: 'dontInvert',
    });
    expect(decodedSvg?.data).toBe(built.payload);

    // Vector PDF at 2.0 cm, 2.5 cm (default), and 3.0 cm decoded at 300 DPI via pdfjs-dist
    for (const targetCm of [2.0, 2.5, 3.0]) {
      const doc = await PDFDocument.create();
      doc.addPage([595.28, 841.89]);
      const pdfBytes = new Uint8Array(await doc.save());
      const geom = (await inspectPdfForEditing(pdfBytes)).pages[0];

      const wFrac = (targetCm * PT_PER_CM) / geom.displayedWidthPt;
      const hFrac = (targetCm * PT_PER_CM) / geom.displayedHeightPt;
      const placement: PdfPlacement = {
        id: `vec-${targetCm}`,
        pageIndex: 0,
        x: 0.72,
        y: 0.05,
        w: wFrac,
        h: hFrac,
      };

      const stamped = await embedQrIntoPdf({
        pdfBytes,
        qrVector: {
          matrix,
          quietZoneModules: 4,
          fgColor: '#0A1832',
          bgColor: '#FFFFFF',
        },
        placements: [placement],
      });

      // Zero raster images used for QR
      const reloaded = await PDFDocument.load(stamped);
      let imageCount = 0;
      for (const [, obj] of reloaded.context.enumerateIndirectObjects()) {
        if (obj instanceof PDFStream && obj.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) {
          imageCount++;
        }
      }
      expect(imageCount).toBe(0);

      const rendered = await renderPdfPageViaPdfJsToRgba({
        pdfBytes: stamped,
        pageNumber: 1,
        dpi: 300,
      });
      const decoded = jsQR(rendered.data, rendered.width, rendered.height, {
        inversionAttempts: 'dontInvert',
      });
      expect(decoded?.data).toBe(built.payload);
    }

    // Rotated (0, 90, 180, 270) + cropped (/CropBox) + /UserUnit=2 PDF fixtures decoded at 300 DPI via pdfjs-dist
    for (const rot of [0, 90, 180, 270] as const) {
      const doc = await PDFDocument.create();
      const page = doc.addPage([280, 320]);
      page.setCropBox(20, 30, 180, 220);
      page.setRotation(degrees(rot));
      page.node.set(PDFName.of('UserUnit'), PDFNumber.of(2));

      const pdfBytes = new Uint8Array(await doc.save());
      const geom = (await inspectPdfForEditing(pdfBytes)).pages[0];
      const def = createDefaultPage1Placement(geom, `rot-vec-${rot}`);
      expect(getPlacementPrintCm(def, geom).widthCm).toBeCloseTo(2.5, 1);

      // Stamp at 3.0 cm physical on this rotated/cropped/UserUnit=2 page
      const sidePt = 3.0 * PT_PER_CM;
      const stamped = await embedQrIntoPdf({
        pdfBytes,
        qrVector: {
          matrix,
          quietZoneModules: 4,
          fgColor: '#0A1832',
          bgColor: '#FFFFFF',
        },
        placements: [
          {
            id: `rot-vec-${rot}`,
            pageIndex: 0,
            x: 0.15,
            y: 0.15,
            w: sidePt / geom.displayedWidthPt,
            h: sidePt / geom.displayedHeightPt,
          },
        ],
      });

      const rendered = await renderPdfPageViaPdfJsToRgba({
        pdfBytes: stamped,
        pageNumber: 1,
        dpi: 300,
        userUnit: geom.userUnit,
      });
      const decoded = jsQR(rendered.data, rendered.width, rendered.height, {
        inversionAttempts: 'dontInvert',
      });
      expect(decoded?.data).toBe(built.payload);
    }
  }, 20_000);
});
