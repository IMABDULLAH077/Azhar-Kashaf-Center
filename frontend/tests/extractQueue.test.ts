import { zipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import type { ExtractTableRow } from '../src/lib/extractHelpers';
import {
  applyVerifiedExtractionResult,
  buildExtractionCacheKey,
  computeBytesSha256Hex,
  createConcurrencyLimiter,
  DEFAULT_EXTRACTION_CONCURRENCY,
  groupRowsByDocumentNumber,
  JobIdMismatchError,
  MAX_EXTRACTION_CONCURRENCY,
  mergeExtractRows,
  resolveExtractionConcurrency,
  runSingleJobWithRetry,
  runWithConcurrencyPool,
  verifyBatchIntegrity,
  verifyJobIdMatch,
} from '../src/lib/extractQueue';
import { preparePdfExtractionPages } from '../src/lib/pdfClient';
import { unpackZipInBrowser } from '../src/lib/zipClient';

function makeQueuedRow(index: number, fileName = `doc_${index}.jpg`): ExtractTableRow {
  const jobId = `job-uuid-${index}`;
  return {
    rowId: jobId,
    jobId,
    displayOrder: index,
    parentFileId: `file-${index}`,
    parentFileName: fileName,
    archivePath: null,
    contentSha256: `sha-${index}`,
    fileId: `f-${index}`,
    accessToken: `tok-${index}`,
    fileName,
    mimeType: 'image/jpeg',
    sizeBytes: 1024,
    kind: 'image',
    pageNumber: null,
    thumbnailUrl: null,
    status: 'queued',
    uploadProgress: 0,
    name: null,
    idNumber: null,
    idType: null,
    nationality: null,
    confidence: null,
    modelUsed: null,
    triedModels: [],
    errorMessage: null,
    startedAt: null,
    elapsedMs: 0,
    manuallyEdited: false,
  };
}

describe('Extract Queue Reliability, Job ID Isolation, Retries, Caching & Stress Tests', () => {
  it('enforces bounded concurrency (default 4, max 4) and independent settlement', async () => {
    expect(DEFAULT_EXTRACTION_CONCURRENCY).toBe(4);
    expect(MAX_EXTRACTION_CONCURRENCY).toBe(4);
    expect(resolveExtractionConcurrency()).toBe(4);
    expect(resolveExtractionConcurrency(25)).toBe(4);

    let active = 0;
    let maxObserved = 0;
    const jobs = Array.from({ length: 16 }, (_, i) => i);

    const settled = await runWithConcurrencyPool(jobs, 4, async (id) => {
      active += 1;
      maxObserved = Math.max(maxObserved, active);
      await new Promise((r) => setTimeout(r, 8 + ((id * 7) % 15)));
      active -= 1;
      if (id === 5) throw new Error('Simulated failure on job 5 only');
      return id * 10;
    });

    expect(maxObserved).toBeLessThanOrEqual(4);
    expect(maxObserved).toBeGreaterThan(1);
    expect(settled).toHaveLength(16);
    expect(settled[5].status).toBe('rejected');
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(15);

    // Also verify createConcurrencyLimiter enforces strict cap <= 4
    const limiter = createConcurrencyLimiter(4);
    let activeLim = 0;
    let maxLim = 0;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        limiter(async () => {
          activeLim += 1;
          maxLim = Math.max(maxLim, activeLim);
          await new Promise((r) => setTimeout(r, 10));
          activeLim -= 1;
        })
      )
    );
    expect(maxLim).toBeLessThanOrEqual(4);
    expect(maxLim).toBeGreaterThan(1);
  });

  it('verifies jobId round-trip, rejects mismatched IDs, and passes nationality verbatim', () => {
    const initialRows = [makeQueuedRow(1, 'a.jpg'), makeQueuedRow(2, 'b.jpg')];

    expect(() => verifyJobIdMatch('job-uuid-1', 'job-uuid-2')).toThrow(JobIdMismatchError);
    expect(() => verifyJobIdMatch('job-uuid-1', undefined)).toThrow(JobIdMismatchError);

    // Mismatched response must throw and never overwrite the row
    expect(() =>
      applyVerifiedExtractionResult(initialRows, {
        requestedJobId: 'job-uuid-1',
        elapsedMs: 120,
        response: {
          ok: true,
          jobId: 'job-uuid-2',
          fileId: 'f-2',
          modelUsed: 'gemini-3.6-flash',
          durationMs: 120,
          documents: [
            {
              pageNumber: 1,
              name: 'Wrong Person',
              idNumber: 'WRONG999',
              idType: 'passport',
              nationality: 'Wrongland',
              confidence: 0.99,
            },
          ],
          attempts: [],
        },
      })
    ).toThrow(JobIdMismatchError);

    // Matching jobId writes exact values verbatim into the matching row
    const samples = ['Pakistan', 'Pakistani', 'USA', 'United States'] as const;
    for (const nat of samples) {
      const updated = applyVerifiedExtractionResult(initialRows, {
        requestedJobId: 'job-uuid-2',
        elapsedMs: 95,
        response: {
          ok: true,
          jobId: 'job-uuid-2',
          fileId: 'f-2',
          modelUsed: 'gemini-3.6-flash',
          durationMs: 95,
          documents: [
            {
              pageNumber: 1,
              name: 'Jane Doe',
              idNumber: 'AB123456',
              idType: 'passport',
              nationality: nat,
              confidence: 0.98,
            },
          ],
          attempts: [],
        },
      });
      expect(updated[0].status).toBe('queued');
      expect(updated[1].status).toBe('done');
      expect(updated[1].nationality).toBe(nat);
      expect(updated[1].name).toBe('Jane Doe');
    }
  });

  it('retries only the failed job with exponential backoff and switches only that job on 429/503 when fallback is enabled', async () => {
    const models = [
      { id: 'gemini-3.6-flash', priority: 1 },
      { id: 'gemini-3.5-flash-lite', priority: 2 },
      { id: 'gemini-3.8-flash', priority: 3 },
    ];
    const seenModelsByJob = new Map<string, string[]>();
    const backoffs: number[] = [];

    // Job A succeeds immediately on 3.6-flash; Job B hits 429 on 3.6-flash and 503 once before succeeding on fallback
    const results = await runWithConcurrencyPool(['job-A', 'job-B'], 8, async (jobId) => {
      return await runSingleJobWithRetry({
        jobId,
        initialModel: 'gemini-3.6-flash',
        allowFallback: true,
        availableModels: models,
        baseBackoffMs: 100,
        jitterRatio: () => 0.5,
        sleepImpl: async (ms) => {
          if (jobId === 'job-B') backoffs.push(ms);
        },
        executeAttempt: async ({ jobId: reqId, model, attempt }) => {
          const list = seenModelsByJob.get(reqId) ?? [];
          list.push(model);
          seenModelsByJob.set(reqId, list);

          if (reqId === 'job-B' && attempt === 0) {
            const err = new Error('Rate limit (429)') as Error & { status?: number };
            err.status = 429;
            throw err;
          }
          if (reqId === 'job-B' && attempt === 1) {
            const err = new Error('Service unavailable (503)') as Error & { status?: number };
            err.status = 503;
            throw err;
          }

          return {
            ok: true,
            jobId: reqId,
            fileId: `file-${reqId}`,
            modelUsed: model,
            durationMs: 50,
            documents: [
              {
                pageNumber: 1,
                name: reqId === 'job-A' ? 'Alpha' : 'Beta',
                idNumber: reqId === 'job-A' ? 'P1001' : 'P1002',
                idType: 'passport',
                nationality: 'Pakistan',
                confidence: 0.95,
              },
            ],
            attempts: [],
          };
        },
      });
    });

    expect(results[0].status).toBe('fulfilled');
    expect(results[1].status).toBe('fulfilled');
    expect(seenModelsByJob.get('job-A')).toEqual(['gemini-3.6-flash']);
    expect(seenModelsByJob.get('job-B')).toEqual([
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
    ]);
    expect(backoffs).toHaveLength(2);
    expect(backoffs[1]).toBeGreaterThan(backoffs[0]); // exponential backoff grew
  });

  it('verifies set-equality integrity (not just count) and catches missing/duplicate/unexpected IDs', () => {
    const submitted = ['job-1', 'job-2', 'job-3'];
    expect(verifyBatchIntegrity(submitted, ['job-3', 'job-1', 'job-2']).ok).toBe(true);

    // Same count (3 === 3) MUST still fail if job-2 is missing and job-1 is duplicated!
    const deceptiveSameCount = verifyBatchIntegrity(submitted, ['job-1', 'job-1', 'job-3']);
    expect(deceptiveSameCount.ok).toBe(false);
    expect(deceptiveSameCount.missingIds).toEqual(['job-2']);
    expect(deceptiveSameCount.duplicateIds).toEqual(['job-1']);

    const withUnexpected = verifyBatchIntegrity(submitted, ['job-1', 'job-2', 'job-3', 'job-99']);
    expect(withUnexpected.ok).toBe(false);
    expect(withUnexpected.unexpectedIds).toEqual(['job-99']);
  });

  it('generates distinct SHA-256 cache keys for two different files with the same filename "image.jpg"', async () => {
    const file1Bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const file2Bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6]);
    const file1 = new File([file1Bytes], 'image.jpg', { type: 'image/jpeg' });
    const file2 = new File([file2Bytes], 'image.jpg', { type: 'image/jpeg' });

    expect(file1.name).toBe(file2.name);
    const sha1 = await computeBytesSha256Hex(new Uint8Array(await file1.arrayBuffer()));
    const sha2 = await computeBytesSha256Hex(new Uint8Array(await file2.arrayBuffer()));
    expect(sha1).not.toBe(sha2);

    const key1 = buildExtractionCacheKey({
      contentSha256: sha1,
      model: 'gemini-3.6-flash',
      allowFallback: true,
    });
    const key2 = buildExtractionCacheKey({
      contentSha256: sha2,
      model: 'gemini-3.6-flash',
      allowFallback: true,
    });
    expect(key1).not.toBe(key2);
  });

  it('unpacks nested ZIPs deterministically by archive path and splits multi-page PDFs into 1 job per page', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const innerZip = zipSync({
      'b_folder/doc_10.png': pngBytes,
      'b_folder/doc_2.png': pngBytes,
    });
    const outerZip = zipSync({
      'z_last.png': pngBytes,
      'a_first.png': pngBytes,
      'nested.zip': innerZip,
    });

    const zipFile = new File([outerZip.slice().buffer as ArrayBuffer], 'passengers.zip', {
      type: 'application/zip',
    });
    const unpacked = await unpackZipInBrowser(zipFile, 50);
    expect(unpacked.entries.map((e) => e.archivePath)).toEqual([
      'a_first.png',
      'nested.zip/b_folder/doc_2.png',
      'nested.zip/b_folder/doc_10.png',
      'z_last.png',
    ]);

    // 3-page PDF stays untouched in 1 batch; 7-page PDF splits into batches of up to 5 pages (1-5, 6-7)
    const doc3 = await PDFDocument.create();
    doc3.addPage([400, 600]);
    doc3.addPage([400, 600]);
    doc3.addPage([400, 600]);
    const bytes3 = new Uint8Array(await doc3.save());
    const pdf3 = new File([bytes3.slice().buffer as ArrayBuffer], 'family.pdf', {
      type: 'application/pdf',
    });
    const pages3 = await preparePdfExtractionPages({
      file: pdf3,
      pdfSha256: await computeBytesSha256Hex(bytes3),
    });
    expect(pages3).toHaveLength(1);
    expect(pages3[0].pageNumber).toBe(1);
    expect(pages3[0].pageEnd).toBe(3);
    expect(pages3[0].file).toBe(pdf3);

    const doc7 = await PDFDocument.create();
    for (let i = 0; i < 7; i++) doc7.addPage([400, 600]);
    const bytes7 = new Uint8Array(await doc7.save());
    const pdf7 = new File([bytes7.slice().buffer as ArrayBuffer], 'manifest7.pdf', {
      type: 'application/pdf',
    });
    const pages7 = await preparePdfExtractionPages({
      file: pdf7,
      pdfSha256: await computeBytesSha256Hex(bytes7),
    });
    expect(pages7).toHaveLength(2);
    expect(pages7.map((p) => [p.pageNumber, p.pageEnd])).toEqual([
      [1, 5],
      [6, 7],
    ]);
    const parsedBatch1 = await PDFDocument.load(new Uint8Array(await pages7[0].file.arrayBuffer()));
    const parsedBatch2 = await PDFDocument.load(new Uint8Array(await pages7[1].file.arrayBuffer()));
    expect(parsedBatch1.getPageCount()).toBe(5);
    expect(parsedBatch2.getPageCount()).toBe(2);

    const doc1 = await PDFDocument.create();
    doc1.addPage([400, 600]);
    const bytes1 = new Uint8Array(await doc1.save());
    const pdf1 = new File([bytes1.slice().buffer as ArrayBuffer], 'single.pdf', {
      type: 'application/pdf',
    });
    const pages1 = await preparePdfExtractionPages({
      file: pdf1,
      pdfSha256: await computeBytesSha256Hex(bytes1),
    });
    expect(pages1).toHaveLength(1);
    expect(pages1[0].file).toBe(pdf1); // Untouched original 1-page PDF
  });

  it('groups rows strictly by explicit matching document number and supports manual merge', () => {
    const r1 = { ...makeQueuedRow(1, 'passport.jpg'), status: 'done' as const, name: 'Ali Khan', idNumber: 'AB-12345', idType: 'passport' as const, nationality: 'Pakistan' };
    const r2 = { ...makeQueuedRow(2, 'other.jpg'), status: 'done' as const, name: 'Sara Ahmed', idNumber: 'CD998877', idType: 'passport' as const, nationality: 'USA' };
    const r3 = { ...makeQueuedRow(3, 'iqama.jpg'), status: 'done' as const, name: 'Ali Khan', idNumber: 'AB 12345', idType: 'passport' as const, nationality: '' };

    const groups = groupRowsByDocumentNumber([r1, r2, r3]);
    expect(groups.get('AB12345')).toEqual(['job-uuid-1', 'job-uuid-3']);
    expect(groups.has('CD998877')).toBe(false);

    const merged = mergeExtractRows([r1, r2, r3], new Set(['job-uuid-1', 'job-uuid-3']));
    expect(merged).toHaveLength(2);
    expect(merged[0].fileName).toBe('passport.jpg + iqama.jpg');
    expect(merged[0].nationality).toBe('Pakistan');
    expect(merged[1].rowId).toBe('job-uuid-2');
  });

  it('STRESS TEST: 20 jobs finishing in random order across 25 trials always populate the exact right rows', async () => {
    const nationalities = ['Pakistan', 'Pakistani', 'USA', 'United States', 'Bangladesh'];

    for (let trial = 0; trial < 25; trial++) {
      const initialRows = Array.from({ length: 20 }, (_, i) =>
        makeQueuedRow(i + 1, `passenger_${i + 1}.jpg`)
      );
      let stateRows = [...initialRows];

      const expectedByJobId = new Map<
        string,
        { name: string; idNumber: string; nationality: string; displayOrder: number }
      >();
      for (let i = 0; i < 20; i++) {
        const jobId = initialRows[i].jobId;
        expectedByJobId.set(jobId, {
          name: `Passenger ${trial}-${i + 1}`,
          idNumber: `ID-${trial}-${1000 + i}`,
          nationality: nationalities[(i + trial) % nationalities.length],
          displayOrder: i + 1,
        });
      }

      const submittedIds = initialRows.map((r) => r.jobId);
      const settledIds: string[] = [];

      await runWithConcurrencyPool(initialRows, 8, async (row) => {
        // Random out-of-order delay (0..18ms)
        const delay = Math.floor(Math.random() * 19);
        await new Promise((r) => setTimeout(r, delay));

        const expected = expectedByJobId.get(row.jobId)!;
        const response = {
          ok: true,
          jobId: row.jobId,
          fileId: row.fileId!,
          modelUsed: 'gemini-3.6-flash',
          durationMs: Math.max(1, delay),
          documents: [
            {
              pageNumber: 1,
              name: expected.name,
              idNumber: expected.idNumber,
              idType: 'passport' as const,
              nationality: expected.nationality,
              confidence: 0.99,
            },
          ],
          attempts: [],
        };

        stateRows = applyVerifiedExtractionResult(stateRows, {
          requestedJobId: row.jobId,
          response,
          elapsedMs: Math.max(1, delay),
        });
        settledIds.push(row.jobId);
      });

      const integrity = verifyBatchIntegrity(submittedIds, settledIds);
      expect(integrity.ok).toBe(true);
      expect(stateRows).toHaveLength(20);

      for (let i = 0; i < 20; i++) {
        const row = stateRows[i];
        const expected = expectedByJobId.get(row.jobId)!;
        expect(row.displayOrder).toBe(i + 1);
        expect(row.status).toBe('done');
        expect(row.name).toBe(expected.name);
        expect(row.idNumber).toBe(expected.idNumber);
        expect(row.nationality).toBe(expected.nationality);
      }
    }
  });

  it('propagates Arabic document metadata, unclear flags, and review warnings onto matching jobId rows', () => {
    const initialRows = [makeQueuedRow(1, 'iqama_ar.jpg')];
    const updated = applyVerifiedExtractionResult(initialRows, {
      requestedJobId: 'job-uuid-1',
      elapsedMs: 140,
      response: {
        ok: true,
        jobId: 'job-uuid-1',
        fileId: 'f-1',
        modelUsed: 'gemini-3.6-flash',
        durationMs: 140,
        documents: [
          {
            pageNumber: 1,
            isArabicDocument: true,
            name: 'Ahmad Siyab Rahman',
            originalScriptName: 'أحمد سياب رحمن',
            idNumber: '2627571971',
            idType: 'iqama',
            nationality: 'جزيرة غير معروفة',
            dates: ['1448/05/12'],
            needsReview: true,
            unclearFields: ['id_number'],
            unknownNationality: true,
            warnings: ['Nationality "جزيرة غير معروفة" is not in the country lookup table — please review.'],
            confidence: 0.85,
          },
        ],
        attempts: [],
      },
    });

    expect(updated[0]).toMatchObject({
      isArabicDocument: true,
      name: 'Ahmad Siyab Rahman',
      originalScriptName: 'أحمد سياب رحمن',
      idNumber: '2627571971',
      nationality: 'جزيرة غير معروفة',
      dates: ['1448/05/12'],
      needsReview: true,
      unclearFields: ['id_number'],
      unknownNationality: true,
    });
  });

  it('recomputes mrzMismatch and needsReview cleanly during manual row merge', () => {
    const passportRow: ExtractTableRow = {
      ...makeQueuedRow(1, 'passport.jpg'),
      status: 'done',
      name: 'Ali Khan',
      idNumber: 'P98765432',
      idType: 'passport',
      nationality: '',
      mrzDocumentNumber: 'P98765432',
      mrzMismatch: false,
      needsReview: false,
    };
    const staleMismatchedIdRow: ExtractTableRow = {
      ...makeQueuedRow(2, 'id.jpg'),
      status: 'done',
      name: 'Ali Khan',
      idNumber: '',
      idType: 'national_id',
      nationality: 'Pakistan',
      mrzDocumentNumber: '131349956',
      mrzMismatch: true,
      needsReview: true,
    };

    const merged = mergeExtractRows(
      [passportRow, staleMismatchedIdRow],
      new Set(['job-uuid-1', 'job-uuid-2'])
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].idType).toBe('passport');
    expect(merged[0].idNumber).toBe('P98765432');
    expect(merged[0].mrzMismatch).toBe(false);
    expect(merged[0].needsReview).toBe(false);
  });

  it('preserves upload order (fileSeq, pageNumber, rowIndex) when 3 files finish in reverse order, removes empty PDF pages, and isolates failed files', async () => {
    const file1: ExtractTableRow = {
      ...makeQueuedRow(1, 'file1_manifest.pdf'),
      fileSeq: 0,
      kind: 'pdf',
      pageNumber: 1,
      rowIndex: 0,
    };
    const file2: ExtractTableRow = {
      ...makeQueuedRow(2, 'file2_fail.jpg'),
      fileSeq: 1,
      kind: 'image',
      pageNumber: null,
      rowIndex: 0,
    };
    const file3: ExtractTableRow = {
      ...makeQueuedRow(3, 'file3_pass.pdf'),
      fileSeq: 2,
      kind: 'pdf',
      pageNumber: 1,
      rowIndex: 0,
    };

    let rows: ExtractTableRow[] = [file1, file2, file3];

    // Simulate parallel completion in reverse order: file3 finishes first, file2 fails, file1 finishes last
    // file1 is a multi-page PDF with an empty first page (driver/destination) and 4 passengers on page 2
    const jobs = [
      { idx: 2, delayMs: 5 },
      { idx: 1, delayMs: 15 },
      { idx: 0, delayMs: 30 },
    ];

    await Promise.allSettled(
      jobs.map(async ({ idx, delayMs }) => {
        await new Promise((r) => setTimeout(r, delayMs));
        if (idx === 2) {
          rows = applyVerifiedExtractionResult(rows, {
            requestedJobId: file3.jobId,
            elapsedMs: delayMs,
            response: {
              ok: true,
              jobId: file3.jobId,
              fileId: 'f-3',
              modelUsed: 'gemini-3.6-flash',
              durationMs: delayMs,
              documents: [
                {
                  pageNumber: 1,
                  rowIndex: 1,
                  name: 'ZAINAB HASSAN',
                  idNumber: 'P555111',
                  idType: 'passport',
                  nationality: 'Saudi Arabia',
                  confidence: 0.96,
                },
              ],
              attempts: [],
            },
          });
        } else if (idx === 1) {
          rows = rows.map((r) =>
            r.jobId === file2.jobId
              ? { ...r, status: 'failed' as const, errorMessage: 'Model 503 No capacity' }
              : r
          );
        } else {
          // file1: page 1 has NO passenger rows (only driver/destination); page 2 has 4 passengers in exact table order
          rows = applyVerifiedExtractionResult(rows, {
            requestedJobId: file1.jobId,
            elapsedMs: delayMs,
            response: {
              ok: true,
              jobId: file1.jobId,
              fileId: 'f-1',
              modelUsed: 'gemini-3.6-flash',
              durationMs: delayMs,
              documents: [
                {
                  pageNumber: 2,
                  rowIndex: 1,
                  name: 'BADER KASEB M ALANAZI',
                  idNumber: '1090199728',
                  idType: 'national_id',
                  nationality: 'Saudi Arabia',
                  confidence: 0.95,
                },
                {
                  pageNumber: 2,
                  rowIndex: 2,
                  name: 'AMANI KHUWAYTIM S ALBAAJ',
                  idNumber: '1001724887',
                  idType: 'national_id',
                  nationality: 'Saudi Arabia',
                  confidence: 0.95,
                },
                {
                  pageNumber: 2,
                  rowIndex: 3,
                  name: 'FATIMAH MOHAMMED A',
                  idNumber: '1059384762',
                  idType: 'national_id',
                  nationality: 'Saudi Arabia',
                  checkIdWarning: true,
                  warnings: ['check ID'],
                  confidence: 0.95,
                },
                {
                  pageNumber: 2,
                  rowIndex: 4,
                  name: 'MUHANNAD ABDUL AZIZ',
                  idNumber: '2505890935',
                  idType: 'iqama',
                  nationality: 'Sudan',
                  confidence: 0.95,
                },
              ],
              attempts: [],
            },
          });
        }
      })
    );

    // Order must be: file1's 4 passengers in table order, then failed file2, then file3
    expect(rows.map((r) => (r.status === 'failed' ? 'FAILED:file2' : r.name))).toEqual([
      'BADER KASEB M ALANAZI',
      'AMANI KHUWAYTIM S ALBAAJ',
      'FATIMAH MOHAMMED A',
      'MUHANNAD ABDUL AZIZ',
      'FAILED:file2',
      'ZAINAB HASSAN',
    ]);
    expect(rows[2].checkIdWarning).toBe(true);

    // Also verify an empty non-passenger PDF page creates NO blank row
    const emptyPdfRow: ExtractTableRow = {
      ...makeQueuedRow(99, 'empty-driver-page.pdf'),
      fileSeq: 3,
      kind: 'pdf',
      pageNumber: 1,
      rowIndex: 0,
    };
    const afterEmptyPage = applyVerifiedExtractionResult([...rows, emptyPdfRow], {
      requestedJobId: emptyPdfRow.jobId,
      elapsedMs: 10,
      response: {
        ok: true,
        jobId: emptyPdfRow.jobId,
        fileId: 'f-99',
        modelUsed: 'gemini-3.6-flash',
        durationMs: 10,
        documents: [],
        attempts: [],
      },
    });
    expect(afterEmptyPage).toHaveLength(rows.length);
  });

  it('retries up to 4 attempts on mocked 503 with 10-30% jitter backoff before falling back', async () => {
    const sleepCalls: number[] = [];
    const triedModels: string[] = [];

    const res = await runSingleJobWithRetry({
      jobId: 'job-503-fe',
      initialModel: 'gemini-3.6-flash',
      allowFallback: true,
      availableModels: [
        { id: 'gemini-3.6-flash', priority: 1 },
        { id: 'gemini-3.5-flash-lite', priority: 2 },
      ],
      maxRetries: 3, // 4 total attempts
      baseBackoffMs: 1000,
      jitterRatio: () => 0.5, // 20% jitter
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
      executeAttempt: async ({ model, attempt }) => {
        triedModels.push(model);
        if (attempt < 3) {
          const err = new Error('503 Service Unavailable') as Error & { status?: number };
          err.status = 503;
          throw err;
        }
        return {
          ok: true,
          jobId: 'job-503-fe',
          fileId: 'f-503',
          modelUsed: model,
          durationMs: 50,
          documents: [],
          attempts: [],
        };
      },
    });

    expect(triedModels).toEqual(['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'auto', 'auto']);
    expect(sleepCalls).toEqual([1200, 2400, 4800]); // 1s, 2s, 4s with 20% jitter
    expect(res.ok).toBe(true);
  });
});
