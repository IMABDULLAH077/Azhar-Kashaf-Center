import { describe, expect, it } from 'vitest';
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import {
  buildEditedOutputPdfName,
  detectImageMagic,
  EDIT_DOC_MAX_BYTES,
  EDIT_IMAGE_MAX_BYTES,
  sanitizeFileName,
  validateEditDocBytes,
  validateEditImageBytes,
} from '../src/lib/editDocValidation';
import {
  clampImageBox,
  createDefaultImagePlacement,
  duplicatePlacementToPages,
  embedImagesIntoPdf,
  getPlacementMetricsCm,
  resetPlacementPosition,
  resizePlacementToWidthPct,
  snapPlacementToAnchor,
  type UploadedDocImage,
} from '../src/lib/documentImageEditor';
import { inspectPdfForEditing, PT_PER_CM } from '../src/lib/pdfEditor';

// Minimal valid 1x1 transparent PNG
const TINY_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

// Minimal JPEG header bytes (for magic-byte validation tests)
const FAKE_VALID_JPG_HEADER = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

// Minimal OOXML ZIP header containing [Content_Types].xml marker
function buildDocxLikeBytes(): Uint8Array {
  const prefix = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  const marker = new TextEncoder().encode('[Content_Types].xml word/document.xml');
  const out = new Uint8Array(prefix.length + marker.length);
  out.set(prefix, 0);
  out.set(marker, prefix.length);
  return out;
}

describe('editDocValidation — security & magic bytes', () => {
  it('sanitizes filenames against path traversal and HTML characters', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('C:\\Users\\test\\<script>.pdf')).toBe('script.pdf');
    expect(sanitizeFileName('report..final.pdf')).toBe('report.final.pdf');
    expect(buildEditedOutputPdfName('../../contract.docx')).toBe('contract-edited.pdf');
  });

  it('accepts a valid PDF and valid DOCX header', () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\n%test');
    const pdfRes = validateEditDocBytes({
      filename: 'agreement.pdf',
      sizeBytes: pdfBytes.byteLength,
      bytes: pdfBytes,
    });
    expect(pdfRes.ok).toBe(true);
    if (pdfRes.ok) expect(pdfRes.kind).toBe('pdf');

    const docxBytes = buildDocxLikeBytes();
    const docxRes = validateEditDocBytes({
      filename: 'contract.docx',
      sizeBytes: docxBytes.byteLength,
      bytes: docxBytes,
    });
    expect(docxRes.ok).toBe(true);
    if (docxRes.ok) expect(docxRes.kind).toBe('docx');
  });

  it('rejects a fake file renamed to .pdf (magic-byte check)', () => {
    const fakeBytes = new TextEncoder().encode('Hello, I am just plain text pretending to be PDF');
    const res = validateEditDocBytes({
      filename: 'fake.pdf',
      sizeBytes: fakeBytes.byteLength,
      bytes: fakeBytes,
    });
    expect(res.ok).toBe(false);
  });

  it('rejects HTML/script/executable payloads renamed to .pdf', () => {
    const htmlBytes = new TextEncoder().encode('<!DOCTYPE html><script>alert(1)</script>');
    expect(
      validateEditDocBytes({ filename: 'xss.pdf', sizeBytes: htmlBytes.byteLength, bytes: htmlBytes }).ok
    ).toBe(false);

    const exeBytes = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
    expect(
      validateEditDocBytes({ filename: 'malware.pdf', sizeBytes: exeBytes.byteLength, bytes: exeBytes }).ok
    ).toBe(false);
  });

  it('rejects wrong document extensions and legacy .doc', () => {
    const bytes = new TextEncoder().encode('%PDF-1.7\n');
    expect(validateEditDocBytes({ filename: 'notes.txt', sizeBytes: bytes.byteLength, bytes }).ok).toBe(false);
    expect(validateEditDocBytes({ filename: 'old.doc', sizeBytes: bytes.byteLength, bytes }).ok).toBe(false);
  });

  it('enforces 25 MB document size limit', () => {
    const bytes = new TextEncoder().encode('%PDF-1.7\n');
    expect(
      validateEditDocBytes({ filename: 'huge.pdf', sizeBytes: EDIT_DOC_MAX_BYTES + 1, bytes }).ok
    ).toBe(false);
  });

  it('validates PNG and JPG images by magic bytes and rejects SVG/mismatched types', () => {
    expect(detectImageMagic(TINY_PNG_BYTES)).toBe('image/png');
    expect(detectImageMagic(FAKE_VALID_JPG_HEADER)).toBe('image/jpeg');

    expect(
      validateEditImageBytes({ filename: 'seal.png', sizeBytes: TINY_PNG_BYTES.byteLength, bytes: TINY_PNG_BYTES }).ok
    ).toBe(true);
    expect(
      validateEditImageBytes({ filename: 'photo.jpg', sizeBytes: FAKE_VALID_JPG_HEADER.byteLength, bytes: FAKE_VALID_JPG_HEADER }).ok
    ).toBe(true);
    // Mismatched extension (.png containing JPEG bytes)
    expect(
      validateEditImageBytes({ filename: 'wrong.png', sizeBytes: FAKE_VALID_JPG_HEADER.byteLength, bytes: FAKE_VALID_JPG_HEADER }).ok
    ).toBe(false);
    // SVG rejected
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(
      validateEditImageBytes({ filename: 'logo.svg', sizeBytes: svgBytes.byteLength, bytes: svgBytes }).ok
    ).toBe(false);
    // Oversized image rejected
    expect(
      validateEditImageBytes({ filename: 'big.png', sizeBytes: EDIT_IMAGE_MAX_BYTES + 1, bytes: TINY_PNG_BYTES }).ok
    ).toBe(false);
  });
});

describe('documentImageEditor — placement math & multi-page PDF embedding', () => {
  const a4Page = {
    pageIndex: 0,
    cropX: 0,
    cropY: 0,
    cropWidth: 595.28,
    cropHeight: 841.89,
    rotation: 0 as const,
    userUnit: 1,
    displayedWidthPt: 595.28,
    displayedHeightPt: 841.89,
  };

  const sampleImage: UploadedDocImage = {
    id: 'img-1',
    name: 'seal.png',
    mimeType: 'image/png',
    bytes: TINY_PNG_BYTES,
    objectUrl: 'blob:mock',
    naturalWidth: 400,
    naturalHeight: 200, // 2:1 aspect ratio
    sizeBytes: TINY_PNG_BYTES.byteLength,
  };

  it('preserves aspect ratio when locked and allows free resize when unlocked', () => {
    const locked = clampImageBox(
      { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
      a4Page,
      { lockAspect: true, aspectRatio: 2 }
    );
    const widthPt = locked.w * a4Page.displayedWidthPt;
    const heightPt = locked.h * a4Page.displayedHeightPt;
    expect(widthPt / heightPt).toBeCloseTo(2, 2);

    const unlocked = clampImageBox(
      { x: 0.1, y: 0.1, w: 0.4, h: 0.5 },
      a4Page,
      { lockAspect: false, aspectRatio: 2 }
    );
    expect(unlocked.w).toBeCloseTo(0.4, 3);
    expect(unlocked.h).toBeCloseTo(0.5, 3);
  });

  it('snaps to all 6 anchor positions inside page bounds', () => {
    const initial = createDefaultImagePlacement({
      id: 'p-1',
      image: sampleImage,
      pageGeom: a4Page,
    });
    const tl = snapPlacementToAnchor(initial, 'top-left', a4Page);
    const tr = snapPlacementToAnchor(initial, 'top-right', a4Page);
    const bl = snapPlacementToAnchor(initial, 'bottom-left', a4Page);
    const br = snapPlacementToAnchor(initial, 'bottom-right', a4Page);
    const tc = snapPlacementToAnchor(initial, 'top-center', a4Page);
    const bc = snapPlacementToAnchor(initial, 'bottom-center', a4Page);

    expect(tl.x).toBeLessThan(tr.x);
    expect(tl.y).toBeLessThan(bl.y);
    expect(br.x).toBeCloseTo(tr.x, 4);
    expect(br.y).toBeCloseTo(bl.y, 4);
    expect(tc.x).toBeCloseTo((1 - tc.w) / 2, 4);
    expect(bc.x).toBeCloseTo((1 - bc.w) / 2, 4);
  });

  it('resizes via slider, computes cm metrics, and resets position', () => {
    const p = createDefaultImagePlacement({ id: 'p-1', image: sampleImage, pageGeom: a4Page });
    const resized = resizePlacementToWidthPct(p, 50, a4Page);
    expect(resized.w).toBeCloseTo(0.5, 3);
    const metrics = getPlacementMetricsCm(resized, a4Page);
    expect(metrics.widthPct).toBe(50);
    expect(metrics.widthCm).toBeCloseTo((0.5 * a4Page.displayedWidthPt) / PT_PER_CM, 1);

    const reset = resetPlacementPosition(resized, a4Page);
    expect(reset.x).toBeCloseTo((1 - reset.w) / 2, 4);
    expect(reset.y).toBeCloseTo((1 - reset.h) / 2, 4);
  });

  it('duplicates placement across target pages', () => {
    const pages = [
      a4Page,
      { ...a4Page, pageIndex: 1 },
      { ...a4Page, pageIndex: 2 },
    ];
    const source = createDefaultImagePlacement({ id: 'p-0', image: sampleImage, pageGeom: pages[0] });
    const copies = duplicatePlacementToPages({
      source,
      targetPageIndices: [0, 1, 2],
      pages,
    });
    expect(copies.length).toBe(2);
    expect(copies.map((c) => c.pageIndex)).toEqual([1, 2]);
  });

  it('embeds real PNG images into a multi-page PDF on the exact specified pages', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595.28, 841.89]);
    doc.addPage([595.28, 841.89]);
    doc.addPage([595.28, 841.89]);
    const originalBytes = await doc.save();

    const inspection = await inspectPdfForEditing(originalBytes);
    expect(inspection.pageCount).toBe(3);

    const p1 = createDefaultImagePlacement({
      id: 'place-p1',
      image: sampleImage,
      pageGeom: inspection.pages[0],
    });
    const p3 = snapPlacementToAnchor(
      createDefaultImagePlacement({
        id: 'place-p3',
        image: sampleImage,
        pageGeom: inspection.pages[2],
      }),
      'bottom-right',
      inspection.pages[2]
    );

    const editedBytes = await embedImagesIntoPdf({
      pdfBytes: originalBytes,
      pages: inspection.pages,
      images: [sampleImage],
      placements: [p1, p3],
    });

    const reloaded = await PDFDocument.load(editedBytes);
    expect(reloaded.getPageCount()).toBe(3);

    const countXObjects = (pageIdx: number): number => {
      const resources = reloaded.getPage(pageIdx).node.Resources();
      const xObjects = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
      if (!xObjects) return 0;
      return xObjects.keys().length;
    };

    // Pages 1 and 3 have the embedded image XObject; Page 2 has none
    expect(countXObjects(0)).toBeGreaterThanOrEqual(1);
    expect(countXObjects(1)).toBe(0);
    expect(countXObjects(2)).toBeGreaterThanOrEqual(1);
  });
});
