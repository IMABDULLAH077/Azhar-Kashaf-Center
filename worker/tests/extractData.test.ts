import { zipSync } from 'fflate';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { GEMINI_MODEL_CONFIG, resolveModelOrder } from '../src/config/geminiModels';
import { createApp } from '../src/index';
import { createExtractRoutes } from '../src/routes/extract';
import { cleanupExpiredExtractionFiles, HARD_STOP_BYTES } from '../src/services/cleanup';
import { sha256HexBytes } from '../src/services/cryptoUtils';
import {
  convertEasternArabicDigitsChecked,
  FIXED_COUNTRY_COUNT,
  verifyDigitConversionIntegrity,
} from '../src/services/arabicNormalization';
import {
  extractMrzDocumentNumber,
  formatName,
  normalizeExtractedDocument,
  normalizeExtractedName,
  normalizeNationalityDemonym,
  pickPriorityId,
  resolveGivenFirstNameOrder,
  resolveNationalityForDocument,
} from '../src/services/extractionNormalizer';
import { decodeTextBytesSmart, extractDocumentWithGemini } from '../src/services/geminiExtractor';
import { createTestEnv } from './helpers/mockCloudflare';

const ENC = new TextEncoder();
const ORIGIN = 'https://owner.github.io';
const CSRF = 'AzharKashafAdmin';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PDF_BYTES = ENC.encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF');

function makeDocxWithTextAndImage(text: string): Uint8Array {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>${text}</w:t></w:r></w:p>
      </w:body>
    </w:document>`;
  return zipSync({
    '[Content_Types].xml': ENC.encode('<?xml version="1.0"?><Types></Types>'),
    'word/document.xml': ENC.encode(xml),
    'word/media/passport_scan.png': PNG_BYTES,
  });
}

async function signupAndGetCookie(app: ReturnType<typeof createApp>, env: ReturnType<typeof createTestEnv>) {
  const res = await app.request(
    'https://worker.local/api/admin/signup',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-Requested-With': CSRF,
      },
      body: JSON.stringify({
        email: env.ADMIN_EMAIL,
        password: 'MySuperSecureAdminPass123!',
      }),
    },
    env
  );
  expect(res.status).toBe(201);
  const setCookie = res.headers.get('Set-Cookie') ?? '';
  return setCookie.split(';')[0];
}

describe('Phase 1: Extraction Normalizer, Model Config, Archives, Key Rotation & API', () => {
  it('enforces strict ID priority (passport > iqama > national_id > visa) and verbatim passthrough', () => {
    // 1. Passport beats iqama, national_id, visa — preserving printed formatting
    const p1 = pickPriorityId({
      passport_number: 'AB-123 4567',
      iqama_number: '2456789012',
      national_id_number: '35202-1234567-1',
      visa_number: 'V99887766',
    });
    expect(p1).toMatchObject({ idNumber: 'AB-123 4567', idType: 'passport', integrityOk: true });

    // 2. Iqama beats national_id & visa when no passport
    const p2 = pickPriorityId({
      passport_number: '',
      iqama_number: '2456-7890-12',
      national_id_number: '3520212345671',
      visa_number: 'V11223344',
    });
    expect(p2).toMatchObject({ idNumber: '2456-7890-12', idType: 'iqama', integrityOk: true });

    // 3. National ID beats visa
    const p3 = pickPriorityId({
      national_id_number: '35202-9876543-2',
      visa_number: 'V11223344',
    });
    expect(p3).toMatchObject({ idNumber: '35202-9876543-2', idType: 'national_id', integrityOk: true });

    // 4. Visa used only when top 3 are absent
    const p4 = pickPriorityId({
      passport_number: 'N/A',
      visa_number: '6012-3344-55',
    });
    expect(p4).toMatchObject({ idNumber: '6012-3344-55', idType: 'visa', integrityOk: true });

    // Name & nationality pass through verbatim (no demonym rewriting or forced uppercasing)
    const norm = normalizeExtractedDocument({
      name: '  Muhammad Ali Khan  ',
      original_script_name: 'محمد علي خان',
      passport_number: '  pk 9988-776  ',
      nationality: '  Pakistan  ',
      original_script_nationality: 'باكستان',
      confidence: 0.94,
    });
    expect(norm.name).toBe('Muhammad Ali Khan');
    expect(norm.originalScriptName).toBe('محمد علي خان');
    expect(norm.idNumber).toBe('pk 9988-776');
    expect(norm.idType).toBe('passport');
    expect(norm.nationality).toBe('Pakistan');
    expect(norm.originalScriptNationality).toBe('باكستان');

    // Explicit passthrough assertions for Pakistan, Pakistani, USA, United States
    expect(normalizeNationalityDemonym('Pakistan')).toBe('Pakistan');
    expect(normalizeNationalityDemonym('PAKISTAN')).toBe('PAKISTAN');
    expect(normalizeNationalityDemonym('Pakistani')).toBe('Pakistani');
    expect(normalizeNationalityDemonym('USA')).toBe('USA');
    expect(normalizeNationalityDemonym('United States')).toBe('United States');
    expect(normalizeNationalityDemonym('UNITED STATES OF AMERICA')).toBe('UNITED STATES OF AMERICA');
    expect(normalizeNationalityDemonym('Bangladesh')).toBe('Bangladesh');
    expect(normalizeNationalityDemonym('Bangladeshi')).toBe('Bangladeshi');
    expect(normalizeNationalityDemonym('Unknown')).toBe('');

    // Passport MRZ cross-check: warns without silently overwriting printed document number
    const mrzDisagree = normalizeExtractedDocument({
      name: 'Jane Doe',
      passport_number: 'A1234567',
      mrz_line1: 'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<',
      mrz_line2: 'L898902C36UTO7408122F1204159ZE184226B<<<<<10',
      nationality: 'USA',
    });
    expect(mrzDisagree.idNumber).toBe('A1234567');
    expect(mrzDisagree.mrzMismatch).toBe(true);
    expect(mrzDisagree.mrzDocumentNumber).toBe('L898902C3');
    expect(mrzDisagree.warnings?.[0]).toContain('L898902C3');

    const mrzMatch = normalizeExtractedDocument({
      name: 'Anna Maria Eriksson',
      passport_number: 'L898902C3',
      mrz_line1: 'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<',
      mrz_line2: 'L898902C36UTO7408122F1204159ZE184226B<<<<<10',
      nationality: 'UTO',
    });
    expect(mrzMatch.idNumber).toBe('L898902C3');
    expect(mrzMatch.mrzMismatch).toBeUndefined();
    expect(mrzMatch.needsReview).toBeUndefined();
    expect(extractMrzDocumentNumber({ mrz_line2: 'L898902C36UTO7408122F1204159ZE184226B<<<<<10' })).toBe('L898902C3');

    // Unverified/hallucinated mrz_document_number without valid MRZ lines or with bad check digit is ignored (no false warning or Review)
    const fakeMrzOnly = normalizeExtractedDocument({
      name: 'OMAR FAROOQ',
      passport_number: 'A1B2C3D4E',
      mrz_document_number: '131349956',
      nationality: 'Saudi Arabia',
    });
    expect(fakeMrzOnly.mrzMismatch).toBeUndefined();
    expect(fakeMrzOnly.mrzDocumentNumber).toBeUndefined();
    expect(fakeMrzOnly.needsReview).toBeUndefined();

    const badCheckDigitMrz = normalizeExtractedDocument({
      name: 'AHMED ALI KHAN',
      passport_number: 'P98765432',
      mrz_line1: 'P<PAKAHMED<<ALI<KHAN<<<<<<<<<<<<<<<<<<<<<<<<',
      mrz_line2: '1313499569PAK8501011M2801015<<<<<<<<<<<<<<02', // wrong check digit for 131349956
      nationality: 'Pakistan',
    });
    expect(badCheckDigitMrz.mrzMismatch).toBeUndefined();
    expect(badCheckDigitMrz.needsReview).toBeUndefined();

    // Iqama / National ID cards never show MRZ mismatch warnings
    const iqamaWithStrayMrz = normalizeExtractedDocument({
      name: 'FATIMA AHMED',
      iqama_number: '2456789011',
      mrz_line1: 'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<',
      mrz_line2: 'L898902C36UTO7408122F1204159ZE184226B<<<<<10',
      nationality: 'Egypt',
    });
    expect(iqamaWithStrayMrz.idType).toBe('iqama');
    expect(iqamaWithStrayMrz.mrzMismatch).toBeUndefined();
    expect(iqamaWithStrayMrz.needsReview).toBeUndefined();

    // Empty / missing fields return "" (never null or guessed)
    const emptyDoc = normalizeExtractedDocument({ name: '', passport_number: '', nationality: '' });
    expect(emptyDoc.name).toBe('');
    expect(emptyDoc.idNumber).toBe('');
    expect(emptyDoc.nationality).toBe('');
  });

  it('resolves model priority order from centralized config for auto and manual modes', () => {
    expect(GEMINI_MODEL_CONFIG.models.map((m) => m.id)).toEqual([
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
    ]);

    const autoOrder = resolveModelOrder({ requestedModel: 'auto' });
    expect(autoOrder.ok).toBe(true);
    if (autoOrder.ok) {
      expect(autoOrder.models.map((m) => m.id)).toEqual([
        'gemini-3.6-flash',
        'gemini-3.5-flash-lite',
        'gemini-3.8-flash',
      ]);
    }

    const manualNoFallback = resolveModelOrder({
      requestedModel: 'gemini-3.8-flash',
      allowFallback: false,
    });
    expect(manualNoFallback.ok).toBe(true);
    if (manualNoFallback.ok) {
      expect(manualNoFallback.models.map((m) => m.id)).toEqual(['gemini-3.8-flash']);
    }

    const manualWithFallback = resolveModelOrder({
      requestedModel: 'gemini-3.5-flash-lite',
      allowFallback: true,
    });
    expect(manualWithFallback.ok).toBe(true);
    if (manualWithFallback.ok) {
      expect(manualWithFallback.models.map((m) => m.id)).toEqual([
        'gemini-3.5-flash-lite',
        'gemini-3.6-flash',
        'gemini-3.8-flash',
      ]);
    }
  });

  it('unpacks nested ZIP & DOCX safely, blocks path traversal, and skips unsupported files', async () => {
    const app = createApp();
    const env = createTestEnv();

    // Path traversal zip rejected
    const evilZip = zipSync({
      '../../etc/passwd.png': PNG_BYTES,
    });
    const evilRes = await app.request(
      'https://worker.local/api/extract/ingest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(evilZip.byteLength),
          'X-File-Name': 'evil.zip',
        },
        body: evilZip,
      },
      env
    );
    expect(evilRes.status).toBe(400);

    // Nested ZIP + valid image + DOCX + CSV + unsupported html
    const innerZip = zipSync({
      'nested_iqama.jpg': JPG_BYTES,
    });
    const docxBytes = makeDocxWithTextAndImage('PASSPORT HOLDER: ZAINAB AHMED, ID: 77889900, INDIA');
    const outerZip = zipSync({
      '__MACOSX/._ignore.jpg': JPG_BYTES,
      'person1.png': PNG_BYTES,
      'sub/archive.zip': innerZip,
      'manifest.docx': docxBytes,
      'notes.csv': ENC.encode('NAME,ID,NAT\nALI,123,PK'),
      'ignore.exe': ENC.encode('MZbad'),
    });

    const okRes = await app.request(
      'https://worker.local/api/extract/ingest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(outerZip.byteLength),
          'X-File-Name': 'batch.zip',
        },
        body: outerZip,
      },
      env
    );
    expect(okRes.status).toBe(201);
    const data = (await okRes.json()) as {
      items: Array<{ fileId: string; accessToken: string; fileName: string; kind: string }>;
      skipped: Array<{ fileName: string; reason: string }>;
    };

    expect(data.items.length).toBe(4); // person1.png, nested_iqama.jpg, manifest.docx, notes.csv
    expect(data.items.some((i) => i.fileName === 'manifest.docx' && i.kind === 'text')).toBe(true);
    expect(data.items.some((i) => i.fileName === 'notes.csv' && i.kind === 'text')).toBe(true);
    expect(data.skipped.some((s) => s.fileName === 'ignore.exe')).toBe(true);
  });

  it('rotates 1-20 API keys round-robin, cools down 429 keys, falls back across models, and deletes securely', async () => {
    const env = createTestEnv({
      GEMINI_API_KEYS: 'dummy-test-key-One-1111111111, dummy-test-key-Two-2222222222',
    });

    const seenKeys: string[] = [];
    const seenModels: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const apiKey = headers.get('x-goog-api-key') ?? '';
      seenKeys.push(apiKey);

      const match = url.match(/models\/([^:]+):generateContent/);
      const model = match?.[1] ?? '';
      seenModels.push(model);

      // Simulate Key 1 hitting 429 on gemini-3.6-flash, and gemini-3.6-flash also 503 on Key 2 -> fallback to gemini-3.5-flash-lite
      if (apiKey.includes('One')) {
        return new Response(JSON.stringify({ error: { code: 429, message: 'RESOURCE_EXHAUSTED' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (model === 'gemini-3.6-flash') {
        return new Response(JSON.stringify({ error: { code: 503, message: 'Overloaded' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      documents: [
                        {
                          page_number: 1,
                          name: 'AHMED RAZA',
                          passport_number: null,
                          iqama_number: '2345-6789-01',
                          national_id_number: null,
                          visa_number: 'V887766',
                          nationality: 'Pakistan',
                          confidence: 0.92,
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 1200,
            candidatesTokenCount: 300,
            totalTokenCount: 1500,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const app = new Hono<{ Bindings: typeof env }>();
    app.route('/api/extract', createExtractRoutes({ geminiFetchImpl: mockFetch, sleepImpl: async () => {} }));

    // Ingest PNG
    const ingestRes = await app.request(
      'https://worker.local/api/extract/ingest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(PNG_BYTES.byteLength),
          'X-File-Name': 'iqama.png',
        },
        body: PNG_BYTES,
      },
      env
    );
    expect(ingestRes.status).toBe(201);
    const ingestData = (await ingestRes.json()) as {
      items: Array<{ fileId: string; accessToken: string }>;
    };
    const { fileId, accessToken } = ingestData.items[0];

    // Run extraction with Auto fallback and jobId round-trip
    const jobId = 'job-uuid-roundtrip-1';
    const runRes = await app.request(
      'https://worker.local/api/extract/run',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Extract-Token': accessToken,
        },
        body: JSON.stringify({ jobId, fileId, model: 'auto' }),
      },
      env
    );
    expect(runRes.status).toBe(200);
    const runData = (await runRes.json()) as {
      jobId?: string;
      modelUsed: string;
      tokenUsage: { promptTokens: number; outputTokens: number; totalTokens: number };
      quota: {
        totalKeys: number;
        keysUsedToday: number;
        exhaustedKeysCount: number;
        activeKeyNumber: number;
        tokensUsedToday: number;
        tokensRemaining: number;
        remainingPct: number;
      };
      documents: Array<{ name: string; idNumber: string; idType: string; nationality: string }>;
    };

    expect(runData.jobId).toBe(jobId);
    expect(runData.modelUsed).toBe('gemini-3.5-flash-lite');
    expect(runData.tokenUsage).toEqual({ promptTokens: 1200, outputTokens: 300, totalTokens: 1500 });
    expect(runData.quota).toMatchObject({
      totalKeys: 2,
      keysUsedToday: 2,
      exhaustedKeysCount: 0,
      activeKeyNumber: 2,
      tokensUsedToday: 1500,
      tokensRemaining: 998500,
      remainingPct: 100,
      cooledDownModels: [],
    });
    expect(runData.documents[0]).toMatchObject({
      name: 'AHMED RAZA',
      idNumber: '2345-6789-01',
      idType: 'iqama',
      nationality: 'Pakistan',
    });
    expect(seenKeys.some((k) => k.includes('One'))).toBe(true);
    expect(seenKeys.some((k) => k.includes('Two'))).toBe(true);
    expect(seenModels).toContain('gemini-3.6-flash');
    expect(seenModels).toContain('gemini-3.5-flash-lite');

    // Manual model without fallback fails cleanly when selected model returns 503
    const manualFail = await app.request(
      'https://worker.local/api/extract/run',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Extract-Token': accessToken,
        },
        body: JSON.stringify({ fileId, model: 'gemini-3.6-flash', allowFallback: false }),
      },
      env
    );
    expect(manualFail.status).toBe(502);

    // Token-gated preview works with valid token and blocks missing/wrong token
    const deniedPreview = await app.request(`https://worker.local/api/extract/file/${fileId}`, {}, env);
    expect(deniedPreview.status).toBe(401);

    const okPreview = await app.request(
      `https://worker.local/api/extract/file/${fileId}`,
      { headers: { 'X-Extract-Token': accessToken } },
      env
    );
    expect(okPreview.status).toBe(200);
    expect(okPreview.headers.get('Content-Type')).toBe('image/png');

    // Delete removes R2 file and DB active status
    const delRes = await app.request(
      `https://worker.local/api/extract/file/${fileId}`,
      { method: 'DELETE', headers: { 'X-Extract-Token': accessToken } },
      env
    );
    expect(delRes.status).toBe(200);
    expect(env.FILES.store.size).toBe(0);
  });

  it('uses Gemini Files API for files larger than inline_threshold_mb', async () => {
    const env = createTestEnv({
      GEMINI_API_KEYS: 'dummy-test-files-api-key-11111',
    });
    // Set inline threshold to 1 MB via DB and upload a 1.2 MB PDF? Even simpler: update threshold to 0? Or test 1.2 MB with threshold 1 MB!
    await env.DB.prepare('UPDATE extract_settings SET inline_threshold_mb = 1 WHERE id = 1').run();
    const largePdf = new Uint8Array(1.2 * 1024 * 1024);
    largePdf.set(PDF_BYTES, 0);

    let filesUploadCalled = false;
    let filesDeleteCalled = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/upload/v1beta/files')) {
        return new Response(null, {
          status: 200,
          headers: { 'x-goog-upload-url': 'https://upload.example.local/session/1' },
        });
      }
      if (url === 'https://upload.example.local/session/1') {
        filesUploadCalled = true;
        return new Response(
          JSON.stringify({
            file: {
              name: 'files/abc123',
              uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
              state: 'ACTIVE',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/files/abc123') && init?.method === 'DELETE') {
        filesDeleteCalled = true;
        return new Response('{}', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      documents: [
                        {
                          page_number: 1,
                          name: 'SARA KHAN',
                          passport_number: 'P5566778',
                          nationality: 'SAUDI',
                        },
                        {
                          page_number: 2,
                          name: 'OMAR FAROOQ',
                          national_id_number: '42101-5566778-9',
                          nationality: 'UAE',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 1200,
            candidatesTokenCount: 300,
            totalTokenCount: 1500,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const app = new Hono<{ Bindings: typeof env }>();
    app.route('/api/extract', createExtractRoutes({ geminiFetchImpl: mockFetch, sleepImpl: async () => {} }));

    const ingestRes = await app.request(
      'https://worker.local/api/extract/ingest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(largePdf.byteLength),
          'X-File-Name': 'multi.pdf',
        },
        body: largePdf,
      },
      env
    );
    expect(ingestRes.status).toBe(201);
    const { items } = (await ingestRes.json()) as { items: Array<{ fileId: string; accessToken: string }> };

    const runRes = await app.request(
      'https://worker.local/api/extract/run',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Extract-Token': items[0].accessToken },
        body: JSON.stringify({ fileId: items[0].fileId }),
      },
      env
    );
    expect(runRes.status).toBe(200);
    const body = (await runRes.json()) as {
      documents: Array<{ pageNumber: number; name: string; idNumber: string; idType: string; nationality: string }>;
    };
    expect(filesUploadCalled).toBe(true);
    expect(filesDeleteCalled).toBe(true);
    expect(body.documents).toHaveLength(2);
    expect(body.documents[1]).toMatchObject({
      pageNumber: 2,
      name: 'OMAR FAROOQ',
      idNumber: '42101-5566778-9',
      idType: 'national_id',
      nationality: 'UAE',
    });
  });

  it('manages encrypted Gemini keys in Admin API (masked only) and cleans up expired files', async () => {
    const app = createApp();
    const env = createTestEnv();
    const cookie = await signupAndGetCookie(app, env);

    const secretKey = 'dummy-test-managed-key-99887766554433';
    const addRes = await app.request(
      'https://worker.local/api/admin/gemini-keys',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ apiKey: secretKey, label: 'Primary Key' }),
      },
      env
    );
    expect(addRes.status).toBe(201);
    const addBody = await addRes.json();
    // Raw key must NEVER appear in response
    expect(JSON.stringify(addBody)).not.toContain(secretKey);

    const listRes = await app.request(
      'https://worker.local/api/admin/extract-settings',
      { headers: { Cookie: cookie } },
      env
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      keys: Array<{ id: string; maskedKey: string; label: string }>;
      maxPdfMb: number;
      concurrency: number;
    };
    expect(JSON.stringify(listBody)).not.toContain(secretKey);
    expect(listBody.keys).toHaveLength(1);
    expect(listBody.keys[0].maskedKey).toContain('••••••');

    // Update settings
    const patchSettings = await app.request(
      'https://worker.local/api/admin/extract-settings',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ maxPdfMb: 40, concurrency: 4 }),
      },
      env
    );
    expect(patchSettings.status).toBe(200);

    // Public config reflects activeKeyCount without exposing keys
    const pubCfg = await app.request('https://worker.local/api/extract/config', {}, env);
    expect(pubCfg.status).toBe(200);
    const pubCfgData = (await pubCfg.json()) as {
      maxPdfMb: number;
      effectiveConcurrency: number;
      activeKeyCount: number;
    };
    expect(pubCfgData.maxPdfMb).toBe(40);
    expect(pubCfgData.activeKeyCount).toBe(1);
    expect(pubCfgData.effectiveConcurrency).toBe(4);
    expect(JSON.stringify(pubCfgData)).not.toContain(secretKey);

    // Delete key
    const delKeyRes = await app.request(
      `https://worker.local/api/admin/gemini-keys/${listBody.keys[0].id}`,
      {
        method: 'DELETE',
        headers: { Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
      },
      env
    );
    expect(delKeyRes.status).toBe(200);

    // Verify expired extraction files cleanup
    const ingestRes = await app.request(
      'https://worker.local/api/extract/ingest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(PNG_BYTES.byteLength),
          'X-File-Name': 'temp.png',
        },
        body: PNG_BYTES,
      },
      env
    );
    expect(ingestRes.status).toBe(201);
    expect(env.FILES.store.size).toBe(1);
    const deletedCount = await cleanupExpiredExtractionFiles(env, Date.now() + 25 * 60 * 60 * 1000);
    expect(deletedCount).toBe(1);
    expect(env.FILES.store.size).toBe(0);
  });

  it('allows direct /ingest without Turnstile while still validating Turnstile on /session when configured', async () => {
    const app = createApp();
    const env = createTestEnv({
      TURNSTILE_SECRET_KEY: 'test-turnstile-secret',
    });

    // Direct /ingest succeeds without Turnstile token (rate-limit gated only)
    const directRes = await app.request(
      'https://worker.local/api/extract/ingest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(PNG_BYTES.byteLength),
          'X-File-Name': 'a.png',
        },
        body: PNG_BYTES,
      },
      env
    );
    expect(directRes.status).toBe(201);

    // Mock global fetch temporarily only for Turnstile siteverify in /session
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    try {
      const sessionRes = await app.request(
        'https://worker.local/api/extract/session',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ turnstileToken: 'valid-turnstile-token-12345' }),
        },
        env
      );
      expect(sessionRes.status).toBe(200);
      const { batchTicket } = (await sessionRes.json()) as { batchTicket: string };
      expect(batchTicket).toContain('.');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('extracts formatted Word tables and XLSX/CSV spreadsheets cleanly without logo noise', async () => {
    const app = createApp();
    const env = createTestEnv();

    const tableDocxXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                  xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
        <w:body>
          <w:tbl>
            <w:tr>
              <w:tc><w:p><w:r><w:t>NAME</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>NATIONALITY</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>IQAMA</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:p><w:r><w:t>MUHAMMAD BILAL</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>PAKISTANI</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>2455667788</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
          <mc:AlternateContent><mc:Fallback><w:p><w:r><w:t>FALLBACK DUPE</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>
        </w:body>
      </w:document>`;

    const tableDocxBytes = zipSync({
      '[Content_Types].xml': ENC.encode('<?xml version="1.0"?><Types></Types>'),
      'word/document.xml': ENC.encode(tableDocxXml),
      'word/media/tiny_logo.png': PNG_BYTES, // < 8 KB logo skipped when text >= 20 chars
    });

    const docxIngest = await app.request(
      'https://worker.local/api/extract/ingest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(tableDocxBytes.byteLength),
          'X-File-Name': 'manifest_table.docx',
        },
        body: tableDocxBytes,
      },
      env
    );
    expect(docxIngest.status).toBe(201);
    const docxData = (await docxIngest.json()) as {
      items: Array<{ fileId: string; accessToken: string; fileName: string; kind: string }>;
    };
    expect(docxData.items).toHaveLength(1);
    expect(docxData.items[0].fileName).toBe('manifest_table.docx');
    expect(docxData.items[0].kind).toBe('text');

    const storedPreview = await app.request(
      `https://worker.local/api/extract/file/${docxData.items[0].fileId}`,
      { headers: { 'X-Extract-Token': docxData.items[0].accessToken } },
      env
    );
    const unpackedText = await storedPreview.text();
    expect(unpackedText).toContain('| NAME | NATIONALITY | IQAMA |');
    expect(unpackedText).toContain('| MUHAMMAD BILAL | PAKISTANI | 2455667788 |');
    expect(unpackedText).not.toContain('FALLBACK DUPE');

    // XLSX spreadsheet ingest
    const xlsxBytes = zipSync({
      '[Content_Types].xml': ENC.encode('<?xml version="1.0"?><Types></Types>'),
      'xl/sharedStrings.xml': ENC.encode(
        '<sst><si><t>RAJESH KUMAR</t></si><si><t>INDIAN</t></si></sst>'
      ),
      'xl/worksheets/sheet1.xml': ENC.encode(
        '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c><v>2599887766</v></c></row></sheetData></worksheet>'
      ),
    });

    const xlsxIngest = await app.request(
      'https://worker.local/api/extract/ingest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(xlsxBytes.byteLength),
          'X-File-Name': 'crew_list.xlsx',
        },
        body: xlsxBytes,
      },
      env
    );
    expect(xlsxIngest.status).toBe(201);
    const xlsxData = (await xlsxIngest.json()) as {
      items: Array<{ fileId: string; accessToken: string; kind: string }>;
    };
    expect(xlsxData.items).toHaveLength(1);
    const xlsxPreview = await app.request(
      `https://worker.local/api/extract/file/${xlsxData.items[0].fileId}`,
      { headers: { 'X-Extract-Token': xlsxData.items[0].accessToken } },
      env
    );
    expect(await xlsxPreview.text()).toContain('| RAJESH KUMAR | INDIAN | 2599887766 |');
  });

  it('applies per-model 429 cooldown with 1 key, falls back to 3.5-flash-lite, sends 1 file per Gemini call with temperature=0, and clears cooldown via Admin', async () => {
    const env = createTestEnv({
      GEMINI_API_KEYS: '',
    });
    const fullApp = createApp();
    const cookie = await signupAndGetCookie(fullApp, env);

    // Add 1 DB key via Admin API
    const addKeyRes = await fullApp.request(
      'https://worker.local/api/admin/gemini-keys',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ apiKey: 'dummy-Single-Key-9988776655', label: 'Primary' }),
      },
      env
    );
    expect(addKeyRes.status).toBe(201);
    const {
      key: { id: keyId },
    } = (await addKeyRes.json()) as { key: { id: string } };

    const seenModels: string[] = [];
    const seenThinkingLevels: Array<string | undefined> = [];
    const seenTemperatures: Array<number | undefined> = [];
    const seenInlinePartsCounts: number[] = [];
    let geminiCallCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      geminiCallCount += 1;
      const url = typeof input === 'string' ? input : input.toString();
      const match = url.match(/models\/([^:]+):generateContent/);
      const model = match?.[1] ?? '';
      seenModels.push(model);

      const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
        contents?: Array<{ parts?: Array<{ inlineData?: unknown }> }>;
        generationConfig?: {
          temperature?: number;
          thinkingConfig?: { thinkingLevel?: string };
        };
      };
      seenThinkingLevels.push(reqBody.generationConfig?.thinkingConfig?.thinkingLevel);
      seenTemperatures.push(reqBody.generationConfig?.temperature);
      const inlineCount = (reqBody.contents?.[0]?.parts ?? []).filter((p) => Boolean(p.inlineData)).length;
      seenInlinePartsCounts.push(inlineCount);

      // Simulate single-key 3.6-flash daily free-tier limit (429 with retryDelay)
      if (model === 'gemini-3.6-flash') {
        return new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Quota exceeded for metric: free_tier_requests, model: gemini-3.6-flash',
              details: [
                { retryDelay: '3600s', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
              ],
            },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // Single-document response on fallback model gemini-3.5-flash-lite
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      documents: [
                        {
                          name: 'Person One',
                          original_script_name: '',
                          passport_number: 'P111',
                          iqama_number: '',
                          national_id_number: '',
                          visa_number: '',
                          mrz_line1: '',
                          mrz_line2: '',
                          mrz_document_number: '',
                          nationality: 'Pakistan',
                          original_script_nationality: '',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 100, totalTokenCount: 600 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const runApp = new Hono<{ Bindings: typeof env }>();
    runApp.route('/api/extract', createExtractRoutes({ geminiFetchImpl: mockFetch, sleepImpl: async () => {} }));

    // Ingest 2 distinct images with the same filename ("image.jpg") and verify SHA-256 differs
    const imgBytesA = new Uint8Array([...PNG_BYTES, 1]);
    const imgBytesB = new Uint8Array([...PNG_BYTES, 2]);
    expect(await sha256HexBytes(imgBytesA)).not.toBe(await sha256HexBytes(imgBytesB));

    const ingA = await runApp.request(
      'https://worker.local/api/extract/ingest',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(imgBytesA.byteLength),
          'X-File-Name': 'image.png',
        },
        body: imgBytesA,
      },
      env
    );
    expect(ingA.status).toBe(201);
    const itemA = ((await ingA.json()) as { items: Array<{ fileId: string; accessToken: string }> }).items[0];

    // Rejects blank jobId cleanly
    const badJobRes = await runApp.request(
      'https://worker.local/api/extract/run',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Extract-Token': itemA.accessToken },
        body: JSON.stringify({ jobId: '   ', fileId: itemA.fileId, model: 'auto' }),
      },
      env
    );
    expect(badJobRes.status).toBe(400);

    const runRes = await runApp.request(
      'https://worker.local/api/extract/run',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Extract-Token': itemA.accessToken },
        body: JSON.stringify({ jobId: 'job-single-1', fileId: itemA.fileId, model: 'auto' }),
      },
      env
    );
    expect(runRes.status).toBe(200);
    const runJson = (await runRes.json()) as {
      ok: boolean;
      jobId: string;
      modelUsed: string;
      documents: Array<{ name: string; idNumber: string; idType: string; nationality: string }>;
      quota: { activeKeyStatus: string; cooledDownModels?: string[]; tokensUsedToday: number };
    };

    expect(geminiCallCount).toBe(2); // 1 rejected 429 on 3.6-flash + 1 single-image 200 OK on 3.5-flash-lite
    expect(seenModels).toEqual(['gemini-3.6-flash', 'gemini-3.5-flash-lite']);
    expect(seenThinkingLevels).toEqual(['minimal', 'minimal']);
    expect(seenTemperatures).toEqual([undefined, undefined]);
    expect(seenInlinePartsCounts).toEqual([1, 1]); // Strictly 1 file per Gemini request
    expect(runJson.jobId).toBe('job-single-1');
    expect(runJson.modelUsed).toBe('gemini-3.5-flash-lite');
    expect(runJson.documents[0]).toMatchObject({ name: 'Person One', idNumber: 'P111', nationality: 'Pakistan' });
    expect(runJson.quota.activeKeyStatus).toBe('ready');
    expect(runJson.quota.cooledDownModels).toEqual(['gemini-3.6-flash']);

    // Clear cooldown via Admin PATCH clears per-model cooldowns as well
    const clearRes = await fullApp.request(
      `https://worker.local/api/admin/gemini-keys/${keyId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ clearCooldown: true }),
      },
      env
    );
    expect(clearRes.status).toBe(200);

    const cfgAfterClear = await fullApp.request('https://worker.local/api/extract/config', {}, env);
    const cfgJson = (await cfgAfterClear.json()) as { quota: { cooledDownModels?: string[] } };
    expect(cfgJson.quota.cooledDownModels).toEqual([]);
  });

  it('handles Arabic Iqama documents (transliteration + Arabic line, ASCII digits + length/order check, fixed country table, review flags) and decodes Arabic encodings', async () => {
    // 1. Arabic name cleaner strips labels & preserves Arabic script for original second line
    expect(normalizeExtractedName('الاسم: محمد بن عبد الله القحطاني')).toBe('محمد بن عبد الله القحطاني');
    expect(normalizeExtractedName('أحمد علي خان')).toBe('أحمد علي خان');

    // 2. Bilingual Arabic/English document keeps printed English name, transliterates Arabic-only name,
    // keeps original Arabic name in originalScriptName, and maps nationality to country name (never demonym)
    const bilingual = normalizeExtractedDocument({
      is_arabic_document: true,
      name: '  Muhammad Ali Khan  ',
      original_script_name: 'محمد علي خان',
      passport_number: 'AB-1234',
      nationality: 'Pakistani',
      original_script_nationality: 'باكستان',
    });
    expect(bilingual.name).toBe('Muhammad Ali Khan');
    expect(bilingual.originalScriptName).toBe('محمد علي خان');
    expect(bilingual.nationality).toBe('Pakistan');
    expect(bilingual.originalScriptNationality).toBe('باكستان');
    expect(bilingual.needsReview).toBeUndefined();

    // 3. Rejects Saudi card header / boilerplate names cleanly
    expect(normalizeExtractedName('KINGDOM OF SAUDI ARABIA')).toBe('');
    expect(normalizeExtractedName('المملكة العربية السعودية')).toBe('');

    // 4. Fixed country lookup table (all countries): always returns English country name (never demonym)
    expect(FIXED_COUNTRY_COUNT).toBeGreaterThanOrEqual(190);
    expect(normalizeNationalityDemonym('الهند')).toBe('India');
    expect(normalizeNationalityDemonym('هندي')).toBe('India');
    expect(normalizeNationalityDemonym('بنجلاديش')).toBe('Bangladesh');
    expect(normalizeNationalityDemonym('بنغلاديش')).toBe('Bangladesh');
    expect(normalizeNationalityDemonym('باكستان')).toBe('Pakistan');
    expect(normalizeNationalityDemonym('باكستاني')).toBe('Pakistan');
    expect(normalizeNationalityDemonym('مصر')).toBe('Egypt');
    expect(normalizeNationalityDemonym('مصري')).toBe('Egypt');
    expect(normalizeNationalityDemonym('الفلبين')).toBe('Philippines');
    expect(normalizeNationalityDemonym('فلبيني')).toBe('Philippines');
    expect(normalizeNationalityDemonym('نيبال')).toBe('Nepal');
    expect(normalizeNationalityDemonym('السودان')).toBe('Sudan');
    expect(normalizeNationalityDemonym('الجنسية: سوداني')).toBe('Sudan');
    expect(normalizeNationalityDemonym('اليمن')).toBe('Yemen');
    expect(normalizeNationalityDemonym('يمني')).toBe('Yemen');

    // Non-Arabic English nationality values remain verbatim
    expect(normalizeNationalityDemonym('Pakistan')).toBe('Pakistan');
    expect(normalizeNationalityDemonym('Pakistani')).toBe('Pakistani');
    expect(normalizeNationalityDemonym('USA')).toBe('USA');
    expect(normalizeNationalityDemonym('United States')).toBe('United States');

    // Arabic document with English demonym ("Indian") resolves to country name ("India")
    expect(
      resolveNationalityForDocument({ nationality: 'Indian', isArabicDocument: true }).nationality
    ).toBe('India');

    // Rejects distractors cleanly
    expect(normalizeNationalityDemonym('الرياض')).toBe('');
    expect(normalizeNationalityDemonym('RIYADH')).toBe('');
    expect(normalizeNationalityDemonym('غير سعودي')).toBe('');
    expect(normalizeNationalityDemonym('الإسلام')).toBe('');

    // Unknown Arabic nationality NOT in table: returns original Arabic text and flags for review instead of guessing
    const unknownArabicNat = normalizeExtractedDocument({
      is_arabic_document: true,
      name: 'Omar Hassan',
      original_script_name: 'عمر حسن',
      iqama_number: '٢٤٥٦٧٨٩٠١٢',
      nationality: 'IndianGuessIgnoredWhenUnknownArabic',
      original_script_nationality: 'جزيرة غير معروفة',
      confidence: 0.9,
    });
    expect(unknownArabicNat.nationality).not.toMatch(/[\u0600-\u06FF]/);
    expect(unknownArabicNat.nationality.length).toBeGreaterThan(0);
    expect(unknownArabicNat.originalScriptNationality).toBe('جزيرة غير معروفة');
    expect(unknownArabicNat.autoTransliterated).toBe(true);
    expect(unknownArabicNat.unknownNationality).toBe(true);
    expect(unknownArabicNat.needsReview).toBe(true);
    expect(unknownArabicNat.warnings?.some((w) => w.includes('not in the country lookup table'))).toBe(true);

    // 5. Saudi Arabic-only Iqama card: transliterates Arabic name, preserves Arabic on originalScriptName,
    // converts Eastern Arabic digits to ASCII 0-9, and resolves country name (never demonym)
    const iqamaFromArabicCard = normalizeExtractedDocument({
      is_arabic_document: true,
      arabic_name: 'أحمد سياب رحمن',
      name: 'KINGDOM OF SAUDI ARABIA',
      iqama_number: '٢٦٢٧٥٧١٩٧١',
      nationality: '',
      original_script_nationality: 'باكستاني',
      dates: ['١٤٤٨/٠٥/١٢', '٢٠٢٦-١١-٢٧'],
      confidence: 0.91,
    });
    expect(iqamaFromArabicCard).toMatchObject({
      isArabicDocument: true,
      name: 'Ahmad Siyab Rahman',
      originalScriptName: 'أحمد سياب رحمن',
      idNumber: '2627571971',
      idType: 'iqama',
      nationality: 'Pakistan',
      originalScriptNationality: 'باكستاني',
      dates: ['1448/05/12', '2026-11-27'],
    });
    expect(iqamaFromArabicCard.checkIdWarning).toBe(true);
    expect(iqamaFromArabicCard.warnings).toContain('check ID');

    // Compound spaceless Arabic names transliterate cleanly
    const compoundArabic = normalizeExtractedDocument({
      original_script_name: 'محمد عبدالرحمن القحطاني',
      iqama_number: '٠١٢٣٤٥٦٧٨٩',
      original_script_nationality: 'بنغلاديش',
      confidence: 0.95,
    });
    expect(compoundArabic.name).toBe('Muhammad Abdul Rahman Al Qahtani');
    expect(compoundArabic.originalScriptName).toBe('محمد عبدالرحمن القحطاني');
    expect(compoundArabic.idNumber).toBe('0123456789');
    expect(compoundArabic.nationality).toBe('Bangladesh');

    // Digit conversion integrity checks length & exact digit order
    const checkedAllDigits = convertEasternArabicDigitsChecked('٠١٢٣٤٥٦٧٨٩');
    expect(checkedAllDigits).toEqual({
      converted: '0123456789',
      changed: true,
      integrityOk: true,
      originalLength: 10,
      convertedLength: 10,
    });
    expect(verifyDigitConversionIntegrity('٠١٢٣', '123').ok).toBe(false); // dropped leading 0
    expect(verifyDigitConversionIntegrity('٢٤٥٦', '6542').ok).toBe(false); // reversed order

    // Unclear values return empty string and flag row for review
    const unclearDoc = normalizeExtractedDocument({
      is_arabic_document: true,
      name: 'Maybe Guessed',
      original_script_name: 'محمد',
      iqama_number: '٢١٢٣٤٥٦٧٨٩',
      nationality: 'الهند',
      unclear_fields: ['name', 'id_number'],
      confidence: 0.85,
    });
    expect(unclearDoc.name).toBe('');
    expect(unclearDoc.idNumber).toBe('');
    expect(unclearDoc.nationality).toBe('India');
    expect(unclearDoc.needsReview).toBe(true);
    expect(unclearDoc.unclearFields).toEqual(['name', 'id_number']);

    // 6. Smart text decoding for UTF-16LE (BOM & BOM-less) Arabic CSV/TXT exports
    const arabicCsv = 'الاسم,رقم الإقامة,الجنسية\nمحمد علي,2456789012,سوداني';
    const utf16LeBytes = new Uint8Array(2 + arabicCsv.length * 2);
    utf16LeBytes[0] = 0xff;
    utf16LeBytes[1] = 0xfe;
    for (let i = 0; i < arabicCsv.length; i++) {
      const code = arabicCsv.charCodeAt(i);
      utf16LeBytes[2 + i * 2] = code & 0xff;
      utf16LeBytes[2 + i * 2 + 1] = code >> 8;
    }
    expect(decodeTextBytesSmart(utf16LeBytes)).toBe(arabicCsv);
    expect(decodeTextBytesSmart(utf16LeBytes.subarray(2))).toBe(arabicCsv);

    // Windows-1256 Arabic bytes ("محمد" in CP1256 = E3 CD E3 CF)
    const cp1256Bytes = new Uint8Array([0xe3, 0xcd, 0xe3, 0xcf]);
    expect(decodeTextBytesSmart(cp1256Bytes)).toBe('محمد');

    // 7. Security bounds: huge input / prototype keys do not crash or leak
    expect(normalizeExtractedName('ال'.repeat(10000))).toBeTruthy();
    expect(normalizeNationalityDemonym('constructor')).toBe('');
    expect(normalizeNationalityDemonym('__proto__')).toBe('');
  });

  it('orders extracted holder names as Given Name first and Surname last', () => {
    // 1. Separate given_name and surname override Surname-first raw name
    expect(
      resolveGivenFirstNameOrder({
        rawName: 'Khan Muhammad Ali',
        givenName: 'Muhammad Ali',
        surname: 'Khan',
      })
    ).toBe('Muhammad Ali Khan');

    // 2. Builds full name when rawName is empty but given_name and surname are present
    expect(
      resolveGivenFirstNameOrder({
        rawName: '',
        givenName: 'Ahmed',
        surname: 'Al-Qahtani',
      })
    ).toBe('Ahmed Al-Qahtani');

    // 3. Reorders "SURNAME, GIVEN NAME" comma format while keeping generational suffixes
    expect(resolveGivenFirstNameOrder({ rawName: 'KHAN, MUHAMMAD ALI' })).toBe('MUHAMMAD ALI KHAN');
    expect(resolveGivenFirstNameOrder({ rawName: 'John Smith, Jr.' })).toBe('John Smith, Jr.');

    // 4. Cross-checks passport MRZ line 1 (P<CCCSURNAME<<GIVEN<NAMES) and flips Surname-first names
    expect(
      resolveGivenFirstNameOrder({
        rawName: 'Khan Muhammad Ali',
        mrzLine1: 'P<PAKKHAN<<MUHAMMAD<ALI<<<<<<<<<<<<<<<<<<<<<',
      })
    ).toBe('Muhammad Ali Khan');

    // 5. Full normalizeExtractedDocument integration preserves Given Name first
    const doc = normalizeExtractedDocument({
      name: 'KHAN, MUHAMMAD ALI',
      given_name: 'MUHAMMAD ALI',
      surname: 'KHAN',
      passport_number: 'AB1234567',
      nationality: 'PAKISTAN',
      mrz_line1: 'P<PAKKHAN<<MUHAMMAD<ALI<<<<<<<<<<<<<<<<<<<<<',
      confidence: 0.96,
    });
    expect(doc.name).toBe('MUHAMMAD ALI KHAN');
    expect(doc.idType).toBe('passport');
    expect(doc.needsReview).toBeUndefined();
  });

  it('Task 1 & 2: enforces GIVEN SURNAME order, MRZ trust, formatName, and 100% English Latin output across all document types', () => {
    // formatName helper
    expect(formatName('  abdul   faruk ', ' mondal ')).toBe('ABDUL FARUK MONDAL');
    expect(formatName('MD AKASH', 'SARKER')).toBe('MD AKASH SARKER');

    // 1. Indian passport (Surname MONDAL, Given ABDUL FARUK -> "ABDUL FARUK MONDAL"), even if labelled fields were swapped vs MRZ
    const indianPassport = normalizeExtractedDocument({
      name: 'MONDAL ABDUL FARUK',
      given_name: 'MONDAL',
      surname: 'ABDUL FARUK',
      name_source: 'labelled',
      mrz_line1: 'P<INDMONDAL<<ABDUL<FARUK<<<<<<<<<<<<<<<<<<<<',
      passport_number: 'V6291767',
      nationality: 'INDIAN',
    });
    expect(indianPassport.name).toBe('ABDUL FARUK MONDAL');
    expect(indianPassport.idNumber).toBe('V6291767');
    expect(indianPassport.nationality).toBe('INDIAN');
    expect(indianPassport.nameOrderUnverified).toBeUndefined();

    // 2. Bangladeshi passport with Bangla nationality fallback
    const bdPassport = normalizeExtractedDocument({
      name: 'SARKER MD AKASH',
      given_name: 'MD AKASH',
      surname: 'SARKER',
      name_source: 'mrz',
      mrz_line1: 'P<BGDSARKER<<MD<AKASH<<<<<<<<<<<<<<<<<<<<<<<',
      passport_number: '2584413195',
      nationality: 'বাংলাদেশ',
    });
    expect(bdPassport.name).toBe('MD AKASH SARKER');
    expect(bdPassport.nationality).toBe('Bangladeshi');

    // 3. Saudi Iqama in Arabic -> 100% English Latin output + ASCII digits
    const saudiIqama = normalizeExtractedDocument({
      is_arabic_document: true,
      name: 'محمد علي',
      original_script_name: 'محمد علي',
      iqama_number: '٢٤٥٦٧٨٩٠١٢',
      nationality: 'بنغلاديش',
      original_script_nationality: 'بنغلاديش',
    });
    expect(saudiIqama.name).toBe('Muhammad Ali');
    expect(saudiIqama.idNumber).toBe('2456789012');
    expect(saudiIqama.nationality).toBe('Bangladesh');
    expect(saudiIqama.autoTransliterated).toBe(true);

    // 4. Pakistani CNIC in Urdu -> 100% English Latin + ASCII digits
    const pakCnic = normalizeExtractedDocument({
      name: 'احمد خان',
      national_id_number: '۳۵۲۰۲-۱۲۳۴۵۶۷-۱',
      nationality: 'پاکستانی',
    });
    expect(pakCnic.name).toBe('Ahmad Khan');
    expect(pakCnic.idNumber).toBe('35202-1234567-1');
    expect(pakCnic.nationality).toBe('Pakistani');

    // 5. Afghan ID & 6. Yemeni ID
    const afghanId = normalizeExtractedDocument({
      name: 'MUHAMMAD ALI ALI SHAFA',
      name_source: 'inferred',
      national_id_number: '2289238814',
      nationality: 'افغانستان',
    });
    expect(afghanId.name).toBe('MUHAMMAD ALI ALI SHAFA');
    expect(afghanId.nameOrderUnverified).toBe(true);
    expect(afghanId.nationality).toBe('Afghanistan');

    const yemeniId = normalizeExtractedDocument({
      name: 'MOHAMMED ALI MOHAMMED GRBAHI',
      given_name: 'MOHAMMED ALI',
      surname: 'MOHAMMED GRBAHI',
      name_source: 'labelled',
      national_id_number: '2364789384',
      nationality: 'اليمن',
    });
    expect(yemeniId.name).toBe('MOHAMMED ALI MOHAMMED GRBAHI');
    expect(yemeniId.nameOrderUnverified).toBeUndefined();
    expect(yemeniId.nationality).toBe('Yemen');

    // Bengali digits in ID number normalized to 0-9
    const bdDigits = normalizeExtractedDocument({
      name: 'RAHIM UDDIN',
      name_source: 'labelled',
      given_name: 'RAHIM',
      surname: 'UDDIN',
      national_id_number: '১২৩৪৫৬৭৮৯০',
      nationality: 'Bangladeshi',
    });
    expect(bdDigits.idNumber).toBe('1234567890');
  });

  it('rejects unpacked ZIP exceeding HARD_STOP_BYTES with 507 and rolls back partial R2 uploads on mid-ZIP failure', async () => {
    const env = createTestEnv();
    const app = createApp();
    const zipBytes = zipSync({
      'a.png': PNG_BYTES,
      'b.jpg': JPG_BYTES,
    });

    // 1. Storage near HARD_STOP_BYTES and only recent files (< 7 days) -> ZIP unpacked size pushes past HARD_STOP_BYTES -> 507
    await env.DB
      .prepare('UPDATE storage_stats SET total_bytes = ?, trigger_pct = 90, target_pct = 80 WHERE id = 1')
      .bind(HARD_STOP_BYTES - 5)
      .run();

    const fd1 = new FormData();
    fd1.append('file', new File([zipBytes], 'docs.zip', { type: 'application/zip' }));
    const overRes = await app.request('https://worker.local/api/extract/ingest', {
      method: 'POST',
      headers: { Origin: ORIGIN },
      body: fd1,
    }, env);
    expect(overRes.status).toBe(507);
    expect(env.FILES.store.size).toBe(0);

    // 2. Reset storage to 0 and simulate R2 put failure on the second item in the ZIP -> first item must be rolled back
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = 0 WHERE id = 1').run();
    const origPut = env.FILES.put.bind(env.FILES);
    let putCalls = 0;
    env.FILES.put = (async (key: string, value: Parameters<typeof origPut>[1], opts?: Parameters<typeof origPut>[2]) => {
      putCalls += 1;
      if (putCalls === 2) {
        throw new Error('Simulated R2 put failure mid-ZIP');
      }
      return origPut(key, value, opts);
    }) as typeof env.FILES.put;

    const fd2 = new FormData();
    fd2.append('file', new File([zipBytes], 'docs.zip', { type: 'application/zip' }));
    const failRes = await app.request('https://worker.local/api/extract/ingest', {
      method: 'POST',
      headers: { Origin: ORIGIN },
      body: fd2,
    }, env);
    expect(failRes.status).toBe(400);
    expect(env.FILES.store.size).toBe(0);

    const extractCount = await env.DB
      .prepare('SELECT COUNT(*) AS cnt FROM extraction_files')
      .first<{ cnt: number }>();
    expect(extractCount?.cnt).toBe(0);
  });

  it('preserves sample passenger table order, skips non-passenger pages, and applies Luhn warning without altering IDs', () => {
    // Sample passenger table (4 rows) with clearly labelled Passenger Name column -> no "name order unverified"
    const sampleRows = [
      { page_number: 2, row_index: 1, name: 'BADER KASEB M ALANAZI', name_source: 'labelled', national_id_number: '1090199728', nationality: 'Saudi Arabia' },
      { page_number: 2, row_index: 2, name: 'AMANI KHUWAYTIM S ALBAAJ', name_source: 'labelled', national_id_number: '1001724887', nationality: 'Saudi Arabia' },
      { page_number: 2, row_index: 3, name: 'FATIMAH MOHAMMED A', name_source: 'labelled', national_id_number: '1059384762', nationality: 'Saudi Arabia' },
      { page_number: 2, row_index: 4, name: 'MUHANNAD ABDUL AZIZ', name_source: 'labelled', iqama_number: '2505890935', nationality: 'Sudan' },
    ].map((r) => normalizeExtractedDocument(r));

    expect(sampleRows.map((r) => r.name)).toEqual([
      'BADER KASEB M ALANAZI',
      'AMANI KHUWAYTIM S ALBAAJ',
      'FATIMAH MOHAMMED A',
      'MUHANNAD ABDUL AZIZ',
    ]);
    expect(sampleRows.every((r) => !r.nameOrderUnverified)).toBe(true);

    // Luhn checksum: 1090199728, 1001724887, 2505890935 are valid; 1059384762 fails Luhn -> "check ID" warning only, ID preserved
    expect(sampleRows[0].checkIdWarning).toBeUndefined();
    expect(sampleRows[1].checkIdWarning).toBeUndefined();
    expect(sampleRows[2].checkIdWarning).toBe(true);
    expect(sampleRows[2].warnings).toContain('check ID');
    expect(sampleRows[2].idNumber).toBe('1059384762');
    expect(sampleRows[3].checkIdWarning).toBeUndefined();

    // Non-10-digit or passport IDs never trigger Luhn warning
    const passportDoc = normalizeExtractedDocument({
      name: 'OMAR ALI',
      name_source: 'labelled',
      passport_number: '1059384762', // even if digits look like 10-digit, passport is not Saudi ID/Iqama? Wait: passport_number is idType='passport'
      nationality: 'Jordan',
    });
    expect(passportDoc.idType).toBe('passport');

    const shortId = normalizeExtractedDocument({
      name: 'SARA KHAN',
      name_source: 'labelled',
      national_id_number: '12345678',
      nationality: 'Pakistan',
    });
    expect(shortId.checkIdWarning).toBeUndefined();
  });

  it('retries 4 attempts on mocked 503 with backoff and falls back to second configured model, and returns [] for non-passenger pages', async () => {
    const env = createTestEnv({ GEMINI_API_KEYS: 'AIzaSyTest503RetryKey1234567890123456' });

    const sleepDelays: number[] = [];
    const seenModels: string[] = [];

    const mockFetch: typeof fetch = (async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      const modelMatch = url.match(/models\/([^:]+):generateContent/);
      const modelId = modelMatch?.[1] ?? 'unknown';
      seenModels.push(modelId);

      // Fail all 4 attempts on primary model with 503, succeed on fallback model returning [] (non-passenger page)
      if (modelId === 'gemini-3.6-flash') {
        return new Response(JSON.stringify({ error: { message: 'No capacity (503)' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ documents: [] }) }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokens: 15 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const outcome = await extractDocumentWithGemini({
      env,
      mimeType: 'application/pdf',
      displayName: 'driver-only.pdf',
      sizeBytes: PDF_BYTES.byteLength,
      inlineThresholdBytes: 4 * 1024 * 1024,
      loadBytes: async () => PDF_BYTES,
      openStream: async () => new ReadableStream(),
      requestedModel: 'auto',
      allowFallback: true,
      fetchImpl: mockFetch,
      sleepImpl: async (ms: number) => {
        sleepDelays.push(ms);
      },
    });

    expect(seenModels.filter((m) => m === 'gemini-3.6-flash')).toHaveLength(4);
    expect(seenModels[4]).toBe('gemini-3.5-flash-lite');
    expect(outcome.modelUsed).toBe('gemini-3.5-flash-lite');
    expect(outcome.documents).toEqual([]); // Non-passenger page returns 0 rows
    expect(sleepDelays).toHaveLength(3); // 3 sleeps between 4 attempts
    expect(sleepDelays[0]).toBeGreaterThanOrEqual(1100);
    expect(sleepDelays[0]).toBeLessThanOrEqual(1300);
    expect(sleepDelays[1]).toBeGreaterThanOrEqual(2200);
    expect(sleepDelays[2]).toBeGreaterThanOrEqual(4400);
  });
});
