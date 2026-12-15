import { describe, expect, it } from 'vitest';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import {
  buildQrPayload,
  QR_ALPHANUMERIC_RE,
} from '../src/lib/qrPayload';
import { buildQrPixelBuffer, matrixFromQrData } from '../src/lib/qrEngine';

function measureRawQrBits(qr: ReturnType<typeof QRCode.create>): number {
  const bucket = qr.version <= 9 ? 0 : qr.version <= 26 ? 1 : 2;
  let total = 0;
  for (const seg of qr.segments) {
    total += 4 + (seg.mode.ccBits[bucket] ?? 8) + seg.getBitsLength();
  }
  return total;
}

describe('QR Payload Builder & Encoding Strategy (Phase 2)', () => {
  it('encodes own short links (/f/ and /p/) in uppercase alphanumeric mode cleanly inside Version 4 (33x33) at ECL M', () => {
    for (const url of [
      'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/K8M2P9Q4X1Z',
      'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/fN8Bf8EdV',
      'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/p/AbC123xYz90',
    ]) {
      const built = buildQrPayload(url, { errorCorrection: 'M' });
      expect(built.strategy).toBe('own_short_link_alphanumeric');
      expect(built.errorCorrection).toBe('M');
      expect(built.mode).toBe('Alphanumeric');
      expect(QR_ALPHANUMERIC_RE.test(built.payload)).toBe(true);
      expect(built.payload).toBe(url.toUpperCase());
      expect(built.version).toBe(4);
      expect(built.moduleCount).toBe(33);
      expect(built.segments).toHaveLength(1);
      expect(built.segments[0].mode).toBe('Alphanumeric');

      const matrix = matrixFromQrData(built.qr);
      const buf = buildQrPixelBuffer({
        matrix,
        targetSizePx: 410,
        quietZoneModules: 4,
        fgColor: '#0A1832',
        bgColor: '#FFFFFF',
      });
      const decoded = jsQR(buf.data, buf.width, buf.height, { inversionAttempts: 'dontInvert' });
      expect(decoded?.data).toBe(built.payload);
    }
  });

  it('optimizes pasted external links with mixed segments without altering path or query, and keeps userinfo URLs untouched', () => {
    // Mixed segments reduce bits and/or version while keeping mixed-case path/query intact
    const pastedMixed = 'https://very-long-external-domain.example.com/docs/DriverReport?token=AbC123xYz';
    const mixedResult = buildQrPayload(pastedMixed, { errorCorrection: 'M' });
    expect(mixedResult.strategy).toBe('external_url_mixed');
    expect(mixedResult.mode).toBe('Mixed');
    expect(mixedResult.payload).toBe(
      'HTTPS://VERY-LONG-EXTERNAL-DOMAIN.EXAMPLE.COM/docs/DriverReport?token=AbC123xYz'
    );
    expect(mixedResult.segments[0].mode).toBe('Alphanumeric');
    expect(mixedResult.segments[1].mode).toBe('Byte');
    // Verify original path/query substring was never altered
    expect(mixedResult.payload.endsWith('/docs/DriverReport?token=AbC123xYz')).toBe(true);

    // Decode check
    const buf = buildQrPixelBuffer({
      matrix: matrixFromQrData(mixedResult.qr),
      targetSizePx: 450,
      quietZoneModules: 4,
      fgColor: '#0A1832',
      bgColor: '#FFFFFF',
    });
    const decoded = jsQR(buf.data, buf.width, buf.height, { inversionAttempts: 'dontInvert' });
    expect(decoded?.data).toBe(mixedResult.payload);

    // Pasted URL with username/password MUST stay 100% untouched (case of host & path untouched)
    const userinfoUrl = 'https://UserOne:SecRetPass@Example.com/Secret/Path?x=AbC';
    const userinfoResult = buildQrPayload(userinfoUrl, { errorCorrection: 'M' });
    expect(userinfoResult.strategy).toBe('external_url_untouched');
    expect(userinfoResult.payload).toBe(userinfoUrl);

    // Plain text stays untouched
    const plainText = 'Hello Azhar Kashaf Center — Driver #12';
    const textResult = buildQrPayload(plainText, { errorCorrection: 'M' });
    expect(textResult.strategy).toBe('plain_text');
    expect(textResult.payload).toBe(plainText);
  });

  it('throws on invalid non-alphanumeric underscore inside an own short link id', () => {
    expect(() =>
      buildQrPayload('https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/BAD_ID_99', {
        errorCorrection: 'M',
      })
    ).toThrow(/non-alphanumeric/i);
  });

  it('Task 3 Measurement (Test A baseline vs Test B uppercase alphanumeric): logs comparison table and verifies reduced/equal version and bits', () => {
    const samples = [
      'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/fN8Bf8EdV',
      'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/KbZBxfK3z',
      'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/p9QvX2mK8',
      'https://azhar-kashaf-center.captain-kashaf-worker.workers.dev/f/K8M2P9Q4X1Z',
    ];

    const rows: Array<{
      sample: string;
      beforeLen: number;
      beforeMode: string;
      beforeVersion: number;
      beforeModules: number;
      beforeBits: number;
      afterLen: number;
      afterMode: string;
      afterVersion: number;
      afterModules: number;
      afterBits: number;
    }> = [];

    for (const url of samples) {
      // Test A: Baseline exactly as the app encoded before (QRCode.create raw string at ECL M)
      const beforeQr = QRCode.create(url, { errorCorrectionLevel: 'M' });
      const beforeMode =
        beforeQr.segments.length > 1 ? 'Mixed' : beforeQr.segments[0]?.mode.id ?? 'Byte';
      const beforeBits = measureRawQrBits(beforeQr);

      // Test B: After uppercase payload builder
      const after = buildQrPayload(url, { errorCorrection: 'M' });

      expect(after.mode).toBe('Alphanumeric');
      expect(after.version).toBeLessThanOrEqual(beforeQr.version);
      expect(after.moduleCount).toBeLessThanOrEqual(beforeQr.modules.size);
      expect(after.totalBits).toBeLessThan(beforeBits);

      rows.push({
        sample: url.slice(-11),
        beforeLen: url.length,
        beforeMode,
        beforeVersion: beforeQr.version,
        beforeModules: beforeQr.modules.size,
        beforeBits,
        afterLen: after.payload.length,
        afterMode: after.mode,
        afterVersion: after.version,
        afterModules: after.moduleCount,
        afterBits: after.totalBits,
      });
    }

    console.info('\n[Task 3 Before vs After Table]', JSON.stringify(rows, null, 2));
    // First 3 legacy-style mixed links and 11-char ID all fit cleanly in Version 4 (33x33) vs baseline Version 5 (37x37)
    for (const r of rows) {
      expect(r.beforeVersion).toBe(5);
      expect(r.beforeModules).toBe(37);
      expect(r.afterVersion).toBe(4);
      expect(r.afterModules).toBe(33);
    }
  });
});
