import { describe, expect, it, vi } from 'vitest';
import { deflateSync } from 'node:zlib';
import jsQR from 'jsqr';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import type { CreatedQrRecord } from '../src/lib/api';
import {
  buildOutputPdfName,
  generateDocumentWithOriginalQr,
  prepareDocumentForEditor,
} from '../src/lib/documentQrFlow';
import {
  createDefaultPage1Placement,
  inspectPdfForEditing,
} from '../src/lib/pdfEditor';
import { buildMatrixGrid, buildQrPixelBuffer } from '../src/lib/qrEngine';
import { renderPdfPageViaPdfJsToRgba } from './helpers/pdfJsRasterizer';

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

function encodeRgbaToPngDataUrl(width: number, height: number, rgba: Uint8ClampedArray): string {
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * stride + 1);
  }
  const idat = new Uint8Array(deflateSync(raw));

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', idat), makePngChunk('IEND', new Uint8Array(0))];
  const png = new Uint8Array(parts.reduce((acc, p) => acc + p.length, 0));
  let off = 0;
  for (const part of parts) {
    png.set(part, off);
    off += part.length;
  }
  return `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
}

function nodeBuildVerifiedQr(params: { shortUrl: string }) {
  const matrix = buildMatrixGrid(params.shortUrl, 'M');
  const buf = buildQrPixelBuffer({
    matrix,
    targetSizePx: 400,
    quietZoneModules: 4,
    fgColor: '#0A1832',
    bgColor: '#FFFFFF',
  });
  const decoded = jsQR(buf.data, buf.width, buf.height, { inversionAttempts: 'dontInvert' });
  return {
    pngDataUrl: encodeRgbaToPngDataUrl(buf.width, buf.height, buf.data),
    verified: Boolean(decoded && decoded.data === params.shortUrl),
    matrix,
  };
}

async function countPdfImages(pdfBytes: Uint8Array): Promise<number> {
  const doc = await PDFDocument.load(pdfBytes);
  let count = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream && obj.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) {
      count++;
    }
  }
  return count;
}

async function decodeEmbeddedQrFromPdfBytes(pdfBytes: Uint8Array): Promise<string | null> {
  const rendered = await renderPdfPageViaPdfJsToRgba({ pdfBytes, pageNumber: 1, dpi: 300 });
  const decoded = jsQR(rendered.data, rendered.width, rendered.height, {
    inversionAttempts: 'dontInvert',
  });
  return decoded ? decoded.data : null;
}

async function extractPdfPage1Text(pdfBytes: Uint8Array): Promise<string> {
  const doc = await pdfjsLib.getDocument({ data: pdfBytes.slice() }).promise;
  try {
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) => ('str' in item ? item.str : ''))
      .join(' ');
    page.cleanup();
    return text;
  } finally {
    await doc.loadingTask.destroy();
  }
}

async function makeCleanPdfBytes(label = 'Clean Document'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  page.drawText(label, { x: 50, y: 780, size: 16 });
  return new Uint8Array(await doc.save());
}

describe('Edit QR in File Flow (QR targets original uploaded file)', () => {
  it('encodes originalId short link in downloaded PDF, keeps stored original bytes clean, and makes zero uploads on Generate', async () => {
    const cleanPdfBytes = await makeCleanPdfBytes('Original Report');
    const cleanPdfFile = new File([cleanPdfBytes.slice()], 'report.pdf', { type: 'application/pdf' });

    const storedFiles = new Map<string, Uint8Array>();
    const uploadSpy = vi.fn(async ({ file }: { file: File }) => {
      const id = 'A7k2Orig';
      storedFiles.set(id, new Uint8Array(await file.arrayBuffer()));
      const record: CreatedQrRecord = {
        id,
        type: 'document',
        shortUrl: `https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/${id}`,
        deleteToken: 'del-token-orig',
        originalName: file.name,
        sizeBytes: file.size,
        createdAt: Date.now(),
      };
      return record;
    });
    const convertSpy = vi.fn();

    const prepared = await prepareDocumentForEditor({
      file: cleanPdfFile,
      kind: 'pdf',
      turnstileToken: 'turnstile-tok-1',
      deps: {
        uploadFile: uploadSpy,
        convertWord: convertSpy,
        inspectPdf: inspectPdfForEditing,
      },
    });

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(convertSpy).not.toHaveBeenCalled();

    const p1 = createDefaultPage1Placement(prepared.inspection.pages[0], 'qr-1');
    const generated = await generateDocumentWithOriginalQr({
      workingPdfBytes: prepared.pdfBytes,
      originalRecord: prepared.originalRecord,
      originalFilename: cleanPdfFile.name,
      placements: [p1],
      deps: { buildQr: nodeBuildVerifiedQr },
    });

    // Generate must NOT upload the finished PDF
    expect(uploadSpy).toHaveBeenCalledTimes(1);

    // The QR inside the downloaded PDF must decode with jsQR to the uppercase alphanumeric payload
    const decodedInPdf = await decodeEmbeddedQrFromPdfBytes(generated.outputPdfBytes);
    expect(decodedInPdf).toBe('HTTPS://AZHAR-KASHAF-CENTER.CAPTAIN-KASHAF-WORKER.WORKERS.DEV/F/A7K2ORIG');
    expect(generated.qrPayload).toBe('HTTPS://AZHAR-KASHAF-CENTER.CAPTAIN-KASHAF-WORKER.WORKERS.DEV/F/A7K2ORIG');
    expect(generated.shortUrl).toBe('https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/A7k2Orig');
    expect(generated.outputFilename).toBe('report.pdf');

    // Stored original bytes stay clean (0 QR images); downloaded PDF uses crisp vector QR path (0 raster QR images)
    const storedBytes = storedFiles.get('A7k2Orig');
    expect(storedBytes).toEqual(cleanPdfBytes);
    expect(await countPdfImages(storedBytes!)).toBe(0);
    expect(await countPdfImages(generated.outputPdfBytes)).toBe(0);
  });

  it('Word flow converts to PDF first, stores converted PDF as clean original, and points QR to that converted PDF', async () => {
    const wordBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
    const wordFile = new File([wordBytes], 'letter.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    const convertedCleanPdfBytes = await makeCleanPdfBytes('Converted From Word');

    const callOrder: string[] = [];
    const storedFiles = new Map<string, { file: File; bytes: Uint8Array; ticket?: string }>();

    const convertSpy = vi.fn(async ({ file }: { file: File }) => {
      callOrder.push(`convert:${file.name}`);
      return {
        pdfBytes: convertedCleanPdfBytes,
        uploadTicket: 'signed-conv-ticket-1',
      };
    });

    const uploadSpy = vi.fn(
      async ({
        file,
        convertedUploadTicket,
      }: {
        file: File;
        convertedUploadTicket?: string;
      }) => {
        callOrder.push(`upload:${file.name}`);
        const id = 'ConvPdf9';
        storedFiles.set(id, {
          file,
          bytes: new Uint8Array(await file.arrayBuffer()),
          ticket: convertedUploadTicket,
        });
        const record: CreatedQrRecord = {
          id,
          type: 'document',
          shortUrl: `https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/${id}`,
          deleteToken: 'del-token-conv',
          originalName: file.name,
          sizeBytes: file.size,
          createdAt: Date.now(),
        };
        return record;
      }
    );

    const prepared = await prepareDocumentForEditor({
      file: wordFile,
      kind: 'word',
      turnstileToken: 'turnstile-tok-word',
      deps: {
        convertWord: convertSpy,
        uploadFile: uploadSpy,
        inspectPdf: inspectPdfForEditing,
      },
    });

    // Must convert first, then upload converted PDF (never store .docx or QR-stamped PDF)
    expect(callOrder).toEqual(['convert:letter.docx', 'upload:letter.pdf']);
    expect(convertSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledTimes(1);

    const stored = storedFiles.get('ConvPdf9');
    expect(stored).toBeDefined();
    expect(stored!.file.name).toBe('letter.pdf');
    expect(stored!.file.type).toBe('application/pdf');
    expect(stored!.ticket).toBe('signed-conv-ticket-1');
    expect(stored!.bytes).toEqual(convertedCleanPdfBytes);
    expect(await countPdfImages(stored!.bytes)).toBe(0);

    const p1 = createDefaultPage1Placement(prepared.inspection.pages[0], 'qr-word-1');
    const generated = await generateDocumentWithOriginalQr({
      workingPdfBytes: prepared.pdfBytes,
      originalRecord: prepared.originalRecord,
      originalFilename: wordFile.name,
      placements: [p1],
      deps: { buildQr: nodeBuildVerifiedQr },
    });

    // Generate makes no upload request
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(generated.outputFilename).toBe('letter.pdf');

    // Embedded QR points directly to the uppercase alphanumeric short link payload
    const decodedInPdf = await decodeEmbeddedQrFromPdfBytes(generated.outputPdfBytes);
    expect(decodedInPdf).toBe('HTTPS://AZHAR-KASHAF-CENTER.CAPTAIN-KASHAF-WORKER.WORKERS.DEV/F/CONVPDF9');
    expect(generated.qrPayload).toBe('HTTPS://AZHAR-KASHAF-CENTER.CAPTAIN-KASHAF-WORKER.WORKERS.DEV/F/CONVPDF9');
    expect(await countPdfImages(generated.outputPdfBytes)).toBe(0);
  });

  it('preserves exact download filenames (no with-qr suffix), omits PDF QR filename labels, and forwards safeMargin=false with strictMargin', async () => {
    expect(buildOutputPdfName('$RA1IY0T.pdf')).toBe('$RA1IY0T.pdf');
    expect(buildOutputPdfName('$RA1IY0T-with-qr.pdf')).toBe('$RA1IY0T-with-qr.pdf');
    expect(buildOutputPdfName('سائق محمد - ABC 123.pdf')).toBe('سائق محمد - ABC 123.pdf');
    expect(buildOutputPdfName('REPORT.PDF')).toBe('REPORT.PDF');
    expect(buildOutputPdfName('driver-form.docx')).toBe('driver-form.pdf');

    const pdfBytes = await makeCleanPdfBytes('Waybill');
    const inspection = await inspectPdfForEditing(pdfBytes);
    const p1 = createDefaultPage1Placement(inspection.pages[0], 'qr-exact-1');

    const seenBuildArgs: Array<{ safeMargin: boolean; strictMargin?: boolean }> = [];
    const seenLabels: Array<string | undefined> = [];

    const record: CreatedQrRecord = {
      id: 'ExactId1',
      type: 'document',
      shortUrl: 'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/ExactId1',
      deleteToken: 'del-1',
      originalName: '$RA1IY0T - سائق محمد.pdf',
      sizeBytes: pdfBytes.byteLength,
      createdAt: Date.now(),
    };

    const result = await generateDocumentWithOriginalQr({
      workingPdfBytes: pdfBytes,
      originalRecord: record,
      originalFilename: '$RA1IY0T - سائق محمد.pdf',
      placements: [p1],
      qrStyle: { safeMargin: false },
      deps: {
        buildQr: (params) => {
          seenBuildArgs.push({
            safeMargin: params.safeMargin,
            strictMargin: params.strictMargin,
          });
          return nodeBuildVerifiedQr(params);
        },
        embedQr: async (params) => {
          seenLabels.push(params.labelText);
          return params.pdfBytes;
        },
      },
    });

    expect(result.outputFilename).toBe('$RA1IY0T - سائق محمد.pdf');
    expect(seenBuildArgs).toEqual([{ safeMargin: false, strictMargin: true }]);
    expect(seenLabels).toEqual([undefined]);

    // Real embed check: filename must NOT be stamped below the QR in the generated PDF
    const stampedResult = await generateDocumentWithOriginalQr({
      workingPdfBytes: pdfBytes,
      originalRecord: {
        ...record,
        originalName: 'M.  NAJAM  3330.pdf',
      },
      originalFilename: 'M.  NAJAM  3330.pdf',
      placements: [p1],
      deps: { buildQr: nodeBuildVerifiedQr },
    });

    expect(stampedResult.outputFilename).toBe('M.  NAJAM  3330.pdf');
    expect(await countPdfImages(stampedResult.outputPdfBytes)).toBe(0);
    const page1Text = await extractPdfPage1Text(stampedResult.outputPdfBytes);
    expect(page1Text).toContain('Waybill');
    expect(page1Text).not.toContain('NAJAM');
    expect(page1Text).not.toContain('3330');
  });
});
