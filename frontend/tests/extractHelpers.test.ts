import React from 'react';
import { PDFDocument } from 'pdf-lib';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ExtractNameCell, ExtractNationalityCell } from '../src/components/AllFilesDataSection';
import {
  applyManualEditNormalization,
  buildExtractDedupSummary,
  clampPreviewPage,
  deduplicateRowsById,
  findDuplicateIdNumbers,
  formatCellCopyValue,
  formatColumnCopyText,
  formatCompactTokenCount,
  formatElapsedTimer,
  formatRowCopyText,
  getQuotaTubeTone,
  loadExtractModelPrefs,
  resolveInitialSourcePreview,
  resolvePreviewImageSiblings,
  saveExtractModelPrefs,
  shouldHandlePreviewArrowKey,
  type ExtractTableRow,
} from '../src/lib/extractHelpers';
import { validateExtractFile } from '../src/lib/fileCheck';
import { renderPdfPagePreviewUrl } from '../src/lib/pdfClient';

describe('Phase 2-4 Frontend Extract Helpers & Validation', () => {
  it('validates supported file formats and size limits cleanly', () => {
    const okImg = new File([new Uint8Array(100)], 'passport.jpg', { type: 'image/jpeg' });
    expect(validateExtractFile(okImg, 50)).toEqual({ ok: true, ext: 'jpg' });

    const okHeic = new File([new Uint8Array(100)], 'id.heic', { type: 'image/heic' });
    expect(validateExtractFile(okHeic, 50)).toEqual({ ok: true, ext: 'heic' });

    const okZip = new File([new Uint8Array(100)], 'docs.zip', { type: 'application/zip' });
    expect(validateExtractFile(okZip, 50)).toEqual({ ok: true, ext: 'zip' });

    const okDocx = new File([new Uint8Array(100)], 'list.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    expect(validateExtractFile(okDocx, 50)).toEqual({ ok: true, ext: 'docx' });

    const badExe = new File([new Uint8Array(100)], 'virus.exe', { type: 'application/octet-stream' });
    expect(validateExtractFile(badExe, 50).ok).toBe(false);

    const bigPdf = new File([new Uint8Array(10)], 'huge.pdf', { type: 'application/pdf' });
    Object.defineProperty(bigPdf, 'size', { value: 55 * 1024 * 1024 });
    expect(validateExtractFile(bigPdf, 50).ok).toBe(false);
  });

  it('formats live timer, vertical column copy, horizontal row copy, and duplicate IDs', () => {
    expect(formatElapsedTimer(0)).toBe('0:00');
    expect(formatElapsedTimer(9400)).toBe('0:09');
    expect(formatElapsedTimer(125000)).toBe('2:05');

    const rows = [
      { name: 'Ali Khan', idNumber: 'AB-123 456', nationality: 'Pakistan' },
      { name: '', idNumber: 'CD998877', nationality: 'United States' },
      { name: 'Zainab', idNumber: 'AB123456', nationality: 'Pakistani' },
    ];

    expect(formatColumnCopyText(rows, 'name')).toBe('Ali Khan\n-\nZainab');
    expect(formatColumnCopyText(rows, 'idNumber')).toBe('AB-123 456\nCD998877\nAB123456');
    expect(formatColumnCopyText(rows, 'nationality')).toBe('Pakistan\nUnited States\nPakistani');

    expect(formatRowCopyText(rows[0])).toBe('Ali Khan\tAB-123 456\tPakistan');
    expect(formatRowCopyText(rows[1])).toBe('-\tCD998877\tUnited States');

    const dups = findDuplicateIdNumbers(rows);
    expect(dups.has('AB123456')).toBe(true);
    expect(dups.has('CD998877')).toBe(false);
  });

  it('persists and restores model preferences cleanly', () => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
      configurable: true,
    });

    expect(loadExtractModelPrefs()).toEqual({ selectedModel: 'auto', allowFallback: false });
    saveExtractModelPrefs({ selectedModel: 'gemini-3.6-flash', allowFallback: true });
    expect(loadExtractModelPrefs()).toEqual({
      selectedModel: 'gemini-3.6-flash',
      allowFallback: true,
    });

    // Falls back to sessionStorage when localStorage throws
    const sessionMap = new Map<string, string>();
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: {
        getItem: (k: string) => sessionMap.get(k) ?? null,
        setItem: (k: string, v: string) => sessionMap.set(k, v),
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: () => {
          throw new Error('Blocked');
        },
        setItem: () => {
          throw new Error('Blocked');
        },
      },
      configurable: true,
    });
    saveExtractModelPrefs({ selectedModel: 'gemini-3.5-flash-lite', allowFallback: false });
    expect(loadExtractModelPrefs()).toEqual({
      selectedModel: 'gemini-3.5-flash-lite',
      allowFallback: false,
    });
  });

  it('formats compact token counts and computes green/yellow/red quota tube colors', () => {
    expect(formatCompactTokenCount(0)).toBe('0');
    expect(formatCompactTokenCount(850)).toBe('850');
    expect(formatCompactTokenCount(1520)).toBe('1.5K');
    expect(formatCompactTokenCount(998500)).toBe('999K');
    expect(formatCompactTokenCount(1000000)).toBe('1M');

    expect(getQuotaTubeTone(100, 'ready').tone).toBe('green');
    expect(getQuotaTubeTone(51, 'ready').tone).toBe('green');
    expect(getQuotaTubeTone(50, 'ready').tone).toBe('yellow');
    expect(getQuotaTubeTone(21, 'ready').tone).toBe('yellow');
    expect(getQuotaTubeTone(20, 'ready').tone).toBe('red');
    expect(getQuotaTubeTone(0, 'cooldown').tone).toBe('red');
  });

  it('applies Arabic document rules identically to copy buttons and edit/save', () => {
    const baseRow: ExtractTableRow = {
      rowId: 'job-ar-1',
      jobId: 'job-ar-1',
      displayOrder: 1,
      parentFileId: 'f-ar-1',
      parentFileName: 'iqama.jpg',
      archivePath: null,
      contentSha256: 'sha-ar',
      fileId: 'f-ar-1',
      accessToken: 'tok-ar',
      fileName: 'iqama.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 2048,
      kind: 'image',
      pageNumber: null,
      thumbnailUrl: null,
      status: 'done',
      uploadProgress: 100,
      isArabicDocument: true,
      name: 'محمد علي',
      originalScriptName: 'محمد علي',
      idNumber: '٢٤٥٦٧٨٩٠١٢',
      idType: 'iqama',
      nationality: 'الهند',
      originalScriptNationality: 'الهند',
      confidence: 0.92,
      modelUsed: 'gemini-3.6-flash',
      triedModels: ['gemini-3.6-flash'],
      errorMessage: null,
      startedAt: null,
      elapsedMs: 300,
      manuallyEdited: false,
    };

    // Copy buttons convert Name to English transliteration, ID to ASCII digits, Nationality to country name ("India")
    expect(formatCellCopyValue(baseRow, 'name')).toBe('Muhammad Ali');
    expect(formatCellCopyValue(baseRow, 'idNumber')).toBe('2456789012');
    expect(formatCellCopyValue(baseRow, 'nationality')).toBe('India');
    expect(formatRowCopyText(baseRow)).toBe('Muhammad Ali\t2456789012\tIndia');
    expect(formatColumnCopyText([baseRow], 'nationality')).toBe('India');

    // Bilingual printed English name is preserved with original Arabic line below
    const bilingualSaved = applyManualEditNormalization(baseRow, {
      name: 'MUHAMMAD ALI KHAN',
      idNumber: '٠١٢٣٤٥٦٧٨٩',
      idType: 'iqama',
      nationality: 'بنجلاديش',
    });
    expect(bilingualSaved.name).toBe('MUHAMMAD ALI KHAN');
    expect(bilingualSaved.originalScriptName).toBe('محمد علي');
    expect(bilingualSaved.idNumber).toBe('0123456789');
    expect(bilingualSaved.nationality).toBe('Bangladesh');
    expect(bilingualSaved.originalScriptNationality).toBe('بنجلاديش');
    expect(bilingualSaved.unknownNationality).toBe(false);

    // Editing an Arabic row with an Arabic name & English demonym normalizes to English transliteration & country name
    const demonymEdit = applyManualEditNormalization(baseRow, {
      name: 'أحمد سياب',
      idNumber: '٢٦٢٧٥٧١٩٧١',
      idType: 'iqama',
      nationality: 'Indian',
    });
    expect(demonymEdit.name).toBe('Ahmad Siyab');
    expect(demonymEdit.originalScriptName).toBe('أحمد سياب');
    expect(demonymEdit.idNumber).toBe('2627571971');
    expect(demonymEdit.nationality).toBe('India');

    // Editing with an unknown Arabic nationality preserves original Arabic text and flags for review
    const unknownEdit = applyManualEditNormalization(baseRow, {
      name: 'Ali',
      idNumber: '2456789012',
      idType: 'iqama',
      nationality: 'دولة غير معروفة',
    });
    expect(unknownEdit.nationality).toBe('دولة غير معروفة');
    expect(unknownEdit.unknownNationality).toBe(true);
    expect(unknownEdit.needsReview).toBe(true);
    expect(unknownEdit.warnings?.some((w) => w.includes('not in the country lookup table'))).toBe(true);

    // Non-Arabic US passport edit preserves USA verbatim
    const nonArabicRow: ExtractTableRow = {
      ...baseRow,
      isArabicDocument: false,
      originalScriptName: undefined,
      originalScriptNationality: undefined,
      name: 'Jane Doe',
      idNumber: 'AB123456',
      idType: 'passport',
      nationality: 'USA',
    };
    const usSaved = applyManualEditNormalization(nonArabicRow, {
      name: 'Jane Doe',
      idNumber: 'AB123456',
      idType: 'passport',
      nationality: 'USA',
    });
    expect(usSaved.nationality).toBe('USA');
    expect(formatRowCopyText(usSaved)).toBe('Jane Doe\tAB123456\tUSA');
  });

  it('keeps only the first row per ID by displayOrder, removes repeated rows, and builds dedup summary', () => {
    const makeRow = (order: number, fileName: string, idNumber: string | null): ExtractTableRow => ({
      rowId: `row-${order}`,
      jobId: `job-${order}`,
      displayOrder: order,
      parentFileId: `pf-${order}`,
      parentFileName: fileName,
      archivePath: null,
      contentSha256: `sha-${order}`,
      fileId: `f-${order}`,
      accessToken: `tok-${order}`,
      fileName,
      mimeType: 'image/jpeg',
      sizeBytes: 1000,
      kind: 'image',
      pageNumber: null,
      thumbnailUrl: null,
      status: idNumber === null ? 'extracting' : 'done',
      uploadProgress: 100,
      name: `Person ${order}`,
      idNumber,
      idType: 'passport',
      nationality: 'Pakistan',
      confidence: 0.95,
      modelUsed: 'gemini-3.6-flash',
      triedModels: ['gemini-3.6-flash'],
      errorMessage: null,
      startedAt: null,
      elapsedMs: 100,
      manuallyEdited: false,
    });

    // Out-of-order array still keeps lowest displayOrder row for each ID
    const rows = [
      makeRow(3, 'dup1.jpg', 'A1B2C3D4E'),
      makeRow(1, 'first.jpg', 'A1B2C3D4E'),
      makeRow(2, 'second.jpg', 'P98765432'),
      makeRow(4, 'dup2.jpg', 'P-98765432'),
      makeRow(5, 'dup3.jpg', 'A1B2C3D4E'),
      makeRow(6, 'pending.jpg', null),
      makeRow(7, 'empty.jpg', ''),
    ];

    const { keptRows, removedDuplicates } = deduplicateRowsById(rows);
    expect(keptRows.map((r) => r.fileName)).toEqual([
      'first.jpg',
      'second.jpg',
      'pending.jpg',
      'empty.jpg',
    ]);
    expect(removedDuplicates.map((d) => d.fileName)).toEqual(['dup1.jpg', 'dup2.jpg', 'dup3.jpg']);

    const summary = buildExtractDedupSummary({
      rows: keptRows,
      totalUploadedCount: 7,
      removedDuplicates,
    });
    expect(summary).toEqual({
      totalFilesUploaded: 7,
      uniqueIdCount: 2,
      duplicateIdsRemovedCount: 3,
      repeatedIdValues: ['A1B2C3D4E', 'P98765432'],
    });
  });

  it('restricts mrzMismatch to passport rows and keeps needsReview for unclear fields', () => {
    const iqamaRow: ExtractTableRow = {
      rowId: 'iqama-1',
      jobId: 'job-iqama-1',
      displayOrder: 1,
      parentFileId: 'pf-iqama-1',
      parentFileName: 'iqama.jpg',
      archivePath: null,
      contentSha256: 'sha-1',
      fileId: 'f-1',
      accessToken: 'tok-1',
      fileName: 'iqama.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1000,
      kind: 'image',
      pageNumber: null,
      thumbnailUrl: null,
      status: 'done',
      uploadProgress: 100,
      name: 'Omar Farooq',
      idNumber: '2456789012',
      idType: 'iqama',
      nationality: 'Pakistan',
      mrzDocumentNumber: '131349956',
      mrzMismatch: true,
      unclearFields: [],
      confidence: 0.95,
      modelUsed: 'gemini-3.6-flash',
      triedModels: ['gemini-3.6-flash'],
      errorMessage: null,
      startedAt: null,
      elapsedMs: 100,
      manuallyEdited: false,
    };

    const editedIqama = applyManualEditNormalization(iqamaRow, {
      name: 'Omar Farooq',
      idNumber: '2456789012',
      idType: 'iqama',
      nationality: 'Pakistan',
    });
    expect(editedIqama.mrzMismatch).toBe(false);
    expect(editedIqama.needsReview).toBe(false);

    const unclearPassport = applyManualEditNormalization(
      { ...iqamaRow, idType: 'passport', unclearFields: ['name'] },
      { name: 'Omar', idNumber: 'P98765432', idType: 'passport', nationality: 'Pakistan' }
    );
    expect(unclearPassport.needsReview).toBe(true);
  });

  it('renders only English nationality in ExtractNationalityCell without Arabic script line', () => {
    const pkHtml = renderToStaticMarkup(
      React.createElement(ExtractNationalityCell, {
        row: {
          rowId: 'row-pk',
          status: 'done',
          nationality: 'Pakistan',
          originalScriptNationality: 'باكستان',
          unknownNationality: false,
          unclearFields: [],
          warnings: [],
        },
        copiedKey: null,
        onCopy: () => {},
      })
    );
    expect(pkHtml).toContain('Pakistan');
    expect(pkHtml).not.toContain('باكستان');
    expect(pkHtml).toContain('aria-label="Copy nationality"');

    const inHtml = renderToStaticMarkup(
      React.createElement(ExtractNationalityCell, {
        row: {
          rowId: 'row-in',
          status: 'done',
          nationality: 'India',
          originalScriptNationality: 'الهند',
          unknownNationality: false,
          unclearFields: [],
          warnings: [],
        },
        copiedKey: null,
        onCopy: () => {},
      })
    );
    expect(inHtml).toContain('India');
    expect(inHtml).not.toContain('الهند');
  });

  it('renders only English name in ExtractNameCell without Arabic script line', () => {
    const html1 = renderToStaticMarkup(
      React.createElement(ExtractNameCell, {
        row: {
          rowId: 'row-name-1',
          status: 'done',
          uploadProgress: 100,
          name: 'Muhammad Ali Ahmad',
          originalScriptName: 'محمد علي أحمد',
          unclearFields: [],
        } as Parameters<typeof ExtractNameCell>[0]['row'] & { originalScriptName: string },
        copiedKey: null,
        onCopy: () => {},
      })
    );
    expect(html1).toContain('Muhammad Ali Ahmad');
    expect(html1).not.toContain('محمد علي أحمد');
    expect(html1).toContain('aria-label="Copy name"');

    const html2 = renderToStaticMarkup(
      React.createElement(ExtractNameCell, {
        row: {
          rowId: 'row-name-2',
          status: 'done',
          uploadProgress: 100,
          name: 'KHALID ABDELRAHMAN ALI',
          originalScriptName: 'خالد عبد الرحمن العلي',
          unclearFields: [],
        } as Parameters<typeof ExtractNameCell>[0]['row'] & { originalScriptName: string },
        copiedKey: null,
        onCopy: () => {},
      })
    );
    expect(html2).toContain('KHALID ABDELRAHMAN ALI');
    expect(html2).not.toContain('خالد عبد الرحمن العلي');
  });

  it('clamps preview pages, resolves multi-image ZIP/DOCX siblings, and detects multi-page PDF count', async () => {
    expect(clampPreviewPage(0, 4)).toBe(1);
    expect(clampPreviewPage(2, 4)).toBe(2);
    expect(clampPreviewPage(9, 4)).toBe(4);

    // Multi-image ZIP/DOCX siblings sharing parentFileId (deduped per fileId)
    const zipRows = [
      { rowId: 'r1', jobId: 'j1', fileId: 'f1', parentFileId: 'zip-1', thumbnailUrl: 'blob:img1' },
      { rowId: 'r2', jobId: 'j2', fileId: 'f2', parentFileId: 'zip-1', thumbnailUrl: 'blob:img2' },
      { rowId: 'r2#1', jobId: 'j2', fileId: 'f2', parentFileId: 'zip-1', thumbnailUrl: 'blob:img2' },
      { rowId: 'r3', jobId: 'j3', fileId: 'f3', parentFileId: 'other', thumbnailUrl: 'blob:img3' },
    ];
    expect(resolvePreviewImageSiblings(zipRows, zipRows[1])).toEqual({
      urls: ['blob:img1', 'blob:img2'],
      initialIndex: 1,
    });

    // Multi-page PDF page count detection & page clamping in renderPdfPagePreviewUrl
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    doc.addPage([400, 600]);
    doc.addPage([400, 600]);
    doc.addPage([400, 600]);
    const pdfBytes = new Uint8Array(await doc.save());
    const pdfFile = new File([pdfBytes.slice().buffer as ArrayBuffer], 'manifest.pdf', {
      type: 'application/pdf',
    });

    const preview = await renderPdfPagePreviewUrl({
      file: pdfFile,
      pdfSha256: 'sha-manifest-4p',
      pageNumber: 2,
    });
    expect(preview.pageCount).toBe(4);
    expect(preview.pageNumber).toBe(2);

    const clamped = await renderPdfPagePreviewUrl({
      file: pdfFile,
      pdfSha256: 'sha-manifest-4p',
      pageNumber: 10,
    });
    expect(clamped.pageCount).toBe(4);
    expect(clamped.pageNumber).toBe(4);
  });

  it('resolves edit modal initial source preview for PDF pages, ZIP/DOCX siblings, single images, missing sources, and arrow key guard', () => {
    const pdfFile = new File([new Uint8Array(8)], 'manifest.pdf', { type: 'application/pdf' });
    const pdfPreview = resolveInitialSourcePreview({
      row: {
        rowId: 'r-pdf-2',
        jobId: 'j-pdf-2',
        fileId: 'f-pdf-2',
        parentFileId: 'p-pdf',
        parentFileName: 'manifest.pdf',
        fileName: 'manifest.pdf',
        thumbnailUrl: 'blob:thumb-2',
        kind: 'pdf',
        pageNumber: 2,
      },
      allRows: [],
      pdfSource: { file: pdfFile, sha256: 'sha-pdf' },
    });
    expect(pdfPreview.currentPage).toBe(2);
    expect(pdfPreview.pageTag).toBe('p.2');
    expect(pdfPreview.loadingPage).toBe(true);
    expect(pdfPreview.pdfSource?.sha256).toBe('sha-pdf');

    // ZIP/DOCX multi-image siblings: opens the sibling matching the edited row
    const zipRows = [
      { rowId: 'r1', jobId: 'j1', fileId: 'f1', parentFileId: 'zip-1', thumbnailUrl: 'blob:img1' },
      { rowId: 'r2', jobId: 'j2', fileId: 'f2', parentFileId: 'zip-1', thumbnailUrl: 'blob:img2' },
      { rowId: 'r3', jobId: 'j3', fileId: 'f3', parentFileId: 'zip-1', thumbnailUrl: 'blob:img3' },
    ];
    const zipPreview = resolveInitialSourcePreview({
      row: {
        ...zipRows[1],
        parentFileName: 'bundle.zip',
        fileName: 'page2.jpg',
        kind: 'image',
        pageNumber: null,
      },
      allRows: zipRows,
    });
    expect(zipPreview.currentPage).toBe(2);
    expect(zipPreview.totalPages).toBe(3);
    expect(zipPreview.url).toBe('blob:img2');

    // Single-page image: totalPages === 1 (arrows hidden)
    const singlePreview = resolveInitialSourcePreview({
      row: {
        rowId: 'r-single',
        jobId: 'j-single',
        fileId: 'f-single',
        parentFileId: 'p-single',
        parentFileName: 'id.jpg',
        fileName: 'id.jpg',
        thumbnailUrl: 'blob:single',
        kind: 'image',
        pageNumber: null,
      },
      allRows: [],
    });
    expect(singlePreview.totalPages).toBe(1);
    expect(singlePreview.currentPage).toBe(1);
    expect(singlePreview.url).toBe('blob:single');

    // Missing source (e.g. after page refresh): url is null, totalPages is 1, not loading
    const missingPreview = resolveInitialSourcePreview({
      row: {
        rowId: 'r-missing',
        jobId: 'j-missing',
        fileId: 'f-missing',
        parentFileId: 'p-missing',
        parentFileName: 'refreshed.pdf',
        fileName: 'refreshed.pdf',
        thumbnailUrl: null,
        kind: 'pdf',
        pageNumber: 3,
      },
      allRows: [],
      pdfSource: undefined,
    });
    expect(missingPreview.url).toBeNull();
    expect(missingPreview.totalPages).toBe(1);
    expect(missingPreview.loadingPage).toBe(false);

    // Arrow key guard: never steal arrow keys while cursor is inside text inputs
    expect(shouldHandlePreviewArrowKey({ tagName: 'INPUT' })).toBe(false);
    expect(shouldHandlePreviewArrowKey({ tagName: 'textarea' })).toBe(false);
    expect(shouldHandlePreviewArrowKey({ tagName: 'SELECT' })).toBe(false);
    expect(shouldHandlePreviewArrowKey({ tagName: 'DIV', isContentEditable: true })).toBe(false);
    expect(shouldHandlePreviewArrowKey({ tagName: 'DIV' })).toBe(true);
    expect(shouldHandlePreviewArrowKey(null)).toBe(true);
  });
});
