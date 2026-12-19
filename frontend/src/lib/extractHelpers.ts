import {
  containsArabicScript,
  containsEasternArabicDigits,
  convertEasternArabicDigitsChecked,
  lookupArabicCountryName,
  lookupEnglishCountryName,
  normalizeEasternArabicDigits,
  stripBidiControlChars,
  transliterateArabicNameToLatin,
} from '../../../worker/src/services/arabicNormalization';
import type { ExtractedIdType } from './api';

export type ExtractRowStatus = 'queued' | 'uploading' | 'extracting' | 'done' | 'failed';

export interface ExtractTableRow {
  rowId: string;
  jobId: string;
  fileSeq?: number;
  displayOrder: number;
  parentFileId: string;
  parentFileName: string;
  archivePath: string | null;
  contentSha256: string;
  fileId: string | null;
  accessToken: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'image' | 'pdf' | 'text';
  sourceArchive?: string;
  pageNumber: number | null;
  rowIndex?: number;
  thumbnailUrl: string | null;
  status: ExtractRowStatus;
  uploadProgress: number;
  isArabicDocument?: boolean;
  name: string | null;
  originalScriptName?: string;
  idNumber: string | null;
  idType: ExtractedIdType | null;
  nationality: string | null;
  originalScriptNationality?: string;
  dates?: string[];
  mrzMismatch?: boolean;
  mrzDocumentNumber?: string;
  nameOrderUnverified?: boolean;
  autoTransliterated?: boolean;
  needsReview?: boolean;
  unclearFields?: string[];
  unknownNationality?: boolean;
  checkIdWarning?: boolean;
  warnings?: string[];
  confidence: number | null;
  modelUsed: string | null;
  triedModels: string[];
  errorMessage: string | null;
  startedAt: number | null;
  elapsedMs: number;
  manuallyEdited: boolean;
}

/**
 * Deterministic ascending comparator: (fileSeq, pageNumber, rowIndex),
 * falling back to displayOrder when fileSeq is not set.
 */
export function compareExtractRows(
  a: Pick<ExtractTableRow, 'fileSeq' | 'pageNumber' | 'rowIndex' | 'displayOrder'>,
  b: Pick<ExtractTableRow, 'fileSeq' | 'pageNumber' | 'rowIndex' | 'displayOrder'>
): number {
  const aSeq = typeof a.fileSeq === 'number' ? a.fileSeq : a.displayOrder;
  const bSeq = typeof b.fileSeq === 'number' ? b.fileSeq : b.displayOrder;
  if (aSeq !== bSeq) return aSeq - bSeq;

  const aPage = typeof a.pageNumber === 'number' ? a.pageNumber : 1;
  const bPage = typeof b.pageNumber === 'number' ? b.pageNumber : 1;
  if (aPage !== bPage) return aPage - bPage;

  const aRow = typeof a.rowIndex === 'number' ? a.rowIndex : 0;
  const bRow = typeof b.rowIndex === 'number' ? b.rowIndex : 0;
  if (aRow !== bRow) return aRow - bRow;

  return a.displayOrder - b.displayOrder;
}

export const ID_TYPE_LABELS: Record<ExtractedIdType, string> = {
  passport: 'Passport',
  iqama: 'Iqama',
  national_id: 'National ID',
  visa: 'Visa',
};

export const MODEL_PREFS_STORAGE_KEY = 'cac_extract_model_prefs_v1';

export interface ExtractModelPrefs {
  selectedModel: string;
  allowFallback: boolean;
}

export const DEFAULT_GEMINI_MODELS = [
  { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', priority: 1, description: 'Primary fast vision model' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', priority: 2, description: 'Lightweight fallback' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', priority: 3, description: 'Secondary fallback' },
] as const;

function readPrefsStorage(key: string): string | null {
  try {
    const val = localStorage.getItem(key);
    if (val !== null) return val;
  } catch {
    // Ignore localStorage read errors
  }
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function loadExtractModelPrefs(): ExtractModelPrefs {
  try {
    const raw = readPrefsStorage(MODEL_PREFS_STORAGE_KEY);
    if (!raw) return { selectedModel: 'auto', allowFallback: false };
    const parsed = JSON.parse(raw) as Partial<ExtractModelPrefs>;
    return {
      selectedModel:
        typeof parsed.selectedModel === 'string' && parsed.selectedModel.trim()
          ? parsed.selectedModel.trim()
          : 'auto',
      allowFallback: Boolean(parsed.allowFallback),
    };
  } catch {
    return { selectedModel: 'auto', allowFallback: false };
  }
}

export function saveExtractModelPrefs(prefs: ExtractModelPrefs): void {
  const payload = JSON.stringify({
    selectedModel: prefs.selectedModel.trim() || 'auto',
    allowFallback: Boolean(parsedModel(prefs.allowFallback)),
  });
  try {
    localStorage.setItem(MODEL_PREFS_STORAGE_KEY, payload);
  } catch {
    // Ignore storage errors
  }
  try {
    sessionStorage.setItem(MODEL_PREFS_STORAGE_KEY, payload);
  } catch {
    // Ignore storage errors
  }
}

function parsedModel(flag: boolean): boolean {
  return Boolean(flag);
}

/**
 * Formats milliseconds into `M:SS` live timer style (e.g., `0:09`, `1:45`).
 */
export function formatElapsedTimer(ms: number): string {
  const safeSeconds = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(safeSeconds / 60);
  const secs = safeSeconds % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export type CopyableRowShape = Pick<
  ExtractTableRow,
  | 'name'
  | 'idNumber'
  | 'nationality'
  | 'isArabicDocument'
  | 'originalScriptName'
  | 'originalScriptNationality'
>;

function isArabicRowContext(row: Partial<CopyableRowShape>): boolean {
  return Boolean(
    row.isArabicDocument ||
      (row.originalScriptName && containsArabicScript(row.originalScriptName)) ||
      (row.originalScriptNationality && containsArabicScript(row.originalScriptNationality)) ||
      (row.name && containsArabicScript(row.name)) ||
      (row.nationality && containsArabicScript(row.nationality))
  );
}

export function normalizeNameValueForDisplayOrEdit(
  rawName: string | null | undefined,
  existingOriginalScriptName?: string
): { name: string; originalScriptName?: string } {
  const cleaned = stripBidiControlChars(rawName ?? '').trim();
  if (!cleaned) {
    return { name: '', originalScriptName: existingOriginalScriptName };
  }

  if (containsArabicScript(cleaned)) {
    const arabicClean = cleaned;
    const translit = transliterateArabicNameToLatin(arabicClean);
    return {
      name: translit || normalizeEasternArabicDigits(arabicClean),
      originalScriptName: arabicClean,
    };
  }

  return {
    name: normalizeEasternArabicDigits(cleaned),
    originalScriptName: existingOriginalScriptName,
  };
}

export function normalizeIdValueForDisplayOrEdit(rawId: string | null | undefined): {
  idNumber: string;
  integrityOk: boolean;
  reason?: string;
} {
  const cleaned = stripBidiControlChars(rawId ?? '').trim();
  if (!cleaned) return { idNumber: '', integrityOk: true };
  const conv = convertEasternArabicDigitsChecked(cleaned);
  return {
    idNumber: conv.converted,
    integrityOk: conv.integrityOk,
    ...(conv.reason ? { reason: conv.reason } : {}),
  };
}

export function normalizeNationalityValueForDisplayOrEdit(
  rawNationality: string | null | undefined,
  options?: { isArabicContext?: boolean; existingOriginalScriptNationality?: string }
): {
  nationality: string;
  originalScriptNationality?: string;
  unknownNationality: boolean;
  warning?: string;
} {
  const cleaned = normalizeEasternArabicDigits(stripBidiControlChars(rawNationality ?? '').trim());
  if (!cleaned) {
    return { nationality: '', unknownNationality: false };
  }

  if (containsArabicScript(cleaned)) {
    const ar = lookupArabicCountryName(cleaned);
    if (ar.matched) {
      return {
        nationality: ar.country,
        originalScriptNationality: ar.originalArabic,
        unknownNationality: false,
      };
    }
    if (!ar.isDistractor && ar.originalArabic) {
      return {
        nationality: ar.originalArabic,
        unknownNationality: true,
        warning: `Nationality "${ar.originalArabic}" is not in the country lookup table — please review.`,
      };
    }
    return {
      nationality: '',
      unknownNationality: true,
      warning: 'Nationality value is invalid or unclear — please review.',
    };
  }

  if (options?.isArabicContext) {
    const enMapped = lookupEnglishCountryName(cleaned);
    if (enMapped) {
      return {
        nationality: enMapped,
        originalScriptNationality:
          options.existingOriginalScriptNationality &&
          options.existingOriginalScriptNationality !== enMapped
            ? options.existingOriginalScriptNationality
            : undefined,
        unknownNationality: false,
      };
    }
    return {
      nationality: cleaned,
      originalScriptNationality: options.existingOriginalScriptNationality,
      unknownNationality: true,
      warning: `Nationality "${cleaned}" is not in the country lookup table — please review.`,
    };
  }

  return {
    nationality: cleaned,
    originalScriptNationality: options?.existingOriginalScriptNationality,
    unknownNationality: false,
  };
}

/**
 * Formats a single field value for clipboard copy, enforcing Arabic document rules:
 * English letters for names (or Arabic-script transliteration), ASCII 0-9 digits for IDs/numbers,
 * and English country name (never demonym) for known Arabic nationalities.
 */
export function formatCellCopyValue(
  row: CopyableRowShape,
  column: 'name' | 'idNumber' | 'nationality'
): string {
  if (column === 'name') {
    const val = normalizeNameValueForDisplayOrEdit(row.name, row.originalScriptName).name.trim();
    return val || '';
  }
  if (column === 'idNumber') {
    const val = normalizeIdValueForDisplayOrEdit(row.idNumber).idNumber.trim();
    return val || '';
  }

  const arabicContext = isArabicRowContext(row);
  if (row.nationality && row.nationality.trim()) {
    const norm = normalizeNationalityValueForDisplayOrEdit(row.nationality, {
      isArabicContext: arabicContext,
      existingOriginalScriptNationality: row.originalScriptNationality,
    });
    return norm.nationality.trim();
  }
  if (row.originalScriptNationality && row.originalScriptNationality.trim()) {
    const norm = normalizeNationalityValueForDisplayOrEdit(row.originalScriptNationality, {
      isArabicContext: true,
    });
    return norm.nationality.trim();
  }
  return '';
}

/**
 * Applies the same Arabic-document normalization rules when saving manual edits in the Edit modal.
 */
export function applyManualEditNormalization(
  row: ExtractTableRow,
  edits: {
    name: string;
    idNumber: string;
    idType: ExtractedIdType | '';
    nationality: string;
  }
): ExtractTableRow {
  const arabicContext =
    isArabicRowContext(row) ||
    containsArabicScript(edits.name) ||
    containsArabicScript(edits.nationality) ||
    containsEasternArabicDigits(edits.idNumber);

  const nameNorm = normalizeNameValueForDisplayOrEdit(edits.name, row.originalScriptName);
  const idNorm = normalizeIdValueForDisplayOrEdit(edits.idNumber);
  const natNorm = normalizeNationalityValueForDisplayOrEdit(edits.nationality, {
    isArabicContext: arabicContext,
    existingOriginalScriptNationality: row.originalScriptNationality,
  });

  const cleanType = idNorm.idNumber ? edits.idType || row.idType || 'national_id' : null;

  // Rebuild unclearFields & warnings cleanly around edited fields
  const unclearSet = new Set(row.unclearFields ?? []);
  if (nameNorm.name) unclearSet.delete('name');
  else unclearSet.add('name');

  if (idNorm.idNumber) unclearSet.delete('id_number');
  else unclearSet.add('id_number');

  if (natNorm.nationality) unclearSet.delete('nationality');
  else unclearSet.add('nationality');

  const warnings: string[] = [];
  if (!idNorm.integrityOk && idNorm.reason) {
    warnings.push(`ID digit check warning: ${idNorm.reason}.`);
  }
  if (natNorm.warning) {
    warnings.push(natNorm.warning);
  }
  const keepMrzMismatch = Boolean(
    cleanType === 'passport' &&
      row.mrzMismatch &&
      row.mrzDocumentNumber &&
      idNorm.idNumber &&
      normalizeIdKeyForGrouping(row.mrzDocumentNumber) !== normalizeIdKeyForGrouping(idNorm.idNumber)
  );
  if (keepMrzMismatch && row.mrzDocumentNumber) {
    warnings.push(`Printed ID (${idNorm.idNumber}) disagrees with MRZ (${row.mrzDocumentNumber})`);
  }

  const unclearFields = Array.from(unclearSet);
  const needsReview = Boolean(
    unclearFields.length > 0 ||
      natNorm.unknownNationality ||
      !idNorm.integrityOk ||
      keepMrzMismatch ||
      warnings.length > 0
  );

  return {
    ...row,
    isArabicDocument: arabicContext || undefined,
    name: nameNorm.name,
    originalScriptName: nameNorm.originalScriptName,
    idNumber: idNorm.idNumber,
    idType: cleanType,
    nationality: natNorm.nationality,
    originalScriptNationality: natNorm.originalScriptNationality,
    mrzMismatch: keepMrzMismatch,
    unknownNationality: natNorm.unknownNationality,
    unclearFields,
    warnings,
    needsReview,
    manuallyEdited: true,
  };
}

/**
 * Computes vertical newline-separated values for a given table data column.
 */
export function formatColumnCopyText(
  rows: ReadonlyArray<CopyableRowShape>,
  column: 'name' | 'idNumber' | 'nationality'
): string {
  return rows
    .map((row) => {
      const val = formatCellCopyValue(row, column);
      return val || '-';
    })
    .join('\n');
}

/**
 * Formats a single row horizontally (`NAME\tID\tNATIONALITY`) for spreadsheet/Word paste.
 */
export function formatRowCopyText(row: CopyableRowShape): string {
  return [
    formatCellCopyValue(row, 'name') || '-',
    formatCellCopyValue(row, 'idNumber') || '-',
    formatCellCopyValue(row, 'nationality') || '-',
  ].join('\t');
}

export function normalizeIdKeyForGrouping(idNumber: string | null | undefined): string {
  const raw = normalizeEasternArabicDigits(idNumber?.trim() ?? '');
  if (!raw || raw === '-') return '';
  return raw.replace(/[\s\-–—_.]+/g, '').toUpperCase();
}

/**
 * Returns the set of normalized ID numbers that appear in two or more rows.
 */
export function findDuplicateIdNumbers(
  rows: ReadonlyArray<Pick<ExtractTableRow, 'idNumber'>>
): Set<string> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const val = normalizeIdKeyForGrouping(row.idNumber);
    if (!val) continue;
    counts.set(val, (counts.get(val) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [idVal, count] of counts.entries()) {
    if (count > 1) duplicates.add(idVal);
  }
  return duplicates;
}

export interface DuplicateIdRemoval {
  rowId: string;
  jobId: string;
  fileId: string | null;
  accessToken: string | null;
  idKey: string;
  idDisplay: string;
  fileName: string;
}

/**
 * Keeps only the first row (by ascending displayOrder) for each non-empty normalized ID
 * and removes subsequent repeated rows. Rows without an ID yet are always preserved.
 */
export function deduplicateRowsById(rows: ReadonlyArray<ExtractTableRow>): {
  keptRows: ExtractTableRow[];
  removedDuplicates: DuplicateIdRemoval[];
} {
  const ordered = [...rows].sort(compareExtractRows);
  const seenIds = new Map<string, string>();
  const keptRows: ExtractTableRow[] = [];
  const removedDuplicates: DuplicateIdRemoval[] = [];

  for (const row of ordered) {
    const idKey = normalizeIdKeyForGrouping(row.idNumber);
    if (!idKey) {
      keptRows.push(row);
      continue;
    }

    const existingDisplay = seenIds.get(idKey);
    if (!existingDisplay) {
      const displayVal = (row.idNumber ?? '').trim() || idKey;
      seenIds.set(idKey, displayVal);
      keptRows.push(row);
    } else {
      removedDuplicates.push({
        rowId: row.rowId,
        jobId: row.jobId,
        fileId: row.fileId,
        accessToken: row.accessToken,
        idKey,
        idDisplay: existingDisplay,
        fileName: row.fileName,
      });
    }
  }

  return { keptRows, removedDuplicates };
}

export interface ExtractDedupSummary {
  totalFilesUploaded: number;
  uniqueIdCount: number;
  duplicateIdsRemovedCount: number;
  repeatedIdValues: string[];
}

export function buildExtractDedupSummary(params: {
  rows: ReadonlyArray<Pick<ExtractTableRow, 'idNumber'>>;
  totalUploadedCount: number;
  removedDuplicates: ReadonlyArray<Pick<DuplicateIdRemoval, 'idKey' | 'idDisplay'>>;
}): ExtractDedupSummary {
  const uniqueKeys = new Set<string>();
  for (const row of params.rows) {
    const key = normalizeIdKeyForGrouping(row.idNumber);
    if (key) uniqueKeys.add(key);
  }

  const repeatedValues: string[] = [];
  const seenRepeatedKeys = new Set<string>();
  for (const dup of params.removedDuplicates) {
    if (!seenRepeatedKeys.has(dup.idKey)) {
      seenRepeatedKeys.add(dup.idKey);
      repeatedValues.push(dup.idDisplay);
    }
  }

  return {
    totalFilesUploaded: Math.max(
      params.totalUploadedCount,
      params.rows.length + params.removedDuplicates.length
    ),
    uniqueIdCount: uniqueKeys.size,
    duplicateIdsRemovedCount: params.removedDuplicates.length,
    repeatedIdValues: repeatedValues,
  };
}

export function getShortModelBadge(modelId: string | null): string {
  if (!modelId) return '';
  const map: Record<string, string> = {
    'gemini-3.6-flash': '3.6 Flash',
    'gemini-3.5-flash-lite': '3.5 Lite',
    'gemini-3.8-flash': '3.8 Flash',
  };
  return map[modelId] ?? modelId;
}

export function formatCompactTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1_000_000) {
    const m = safe / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (safe >= 1_000) {
    const k = safe / 1_000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
  }
  return String(safe);
}

export function getQuotaTubeTone(
  remainingPct: number,
  status: 'ready' | 'cooldown' | 'exhausted' | 'none'
): {
  tone: 'green' | 'yellow' | 'red';
  barClass: string;
  textClass: string;
  badgeClass: string;
} {
  if (status === 'cooldown' || status === 'exhausted' || status === 'none' || remainingPct <= 20) {
    return {
      tone: 'red',
      barClass: 'bg-rose-500 dark:bg-rose-400',
      textClass: 'text-rose-700 dark:text-rose-300',
      badgeClass:
        'bg-rose-50 border-rose-200 text-rose-700 dark:bg-rose-500/15 dark:border-rose-500/30 dark:text-rose-300',
    };
  }
  if (remainingPct <= 50) {
    return {
      tone: 'yellow',
      barClass: 'bg-amber-400 dark:bg-amber-400',
      textClass: 'text-amber-800 dark:text-amber-300',
      badgeClass:
        'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-500/15 dark:border-amber-500/30 dark:text-amber-300',
    };
  }
  return {
    tone: 'green',
    barClass: 'bg-emerald-500 dark:bg-emerald-400',
    textClass: 'text-emerald-700 dark:text-emerald-300',
    badgeClass:
      'bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-500/15 dark:border-emerald-500/30 dark:text-emerald-300',
  };
}

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

/**
 * Escapes a single CSV field using RFC 4180 quoting and neutralizes leading
 * spreadsheet formula characters so exported tables open safely in Excel/Sheets.
 */
export function escapeExtractCsvCell(value: unknown): string {
  const raw = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  const safe = CSV_FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
  if (/[",\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Serializes extracted document rows to UTF-8 CSV for Section 3 downloads.
 */
export function buildExtractCsvContent(
  rows: ReadonlyArray<
    Pick<ExtractTableRow, 'fileName' | 'name' | 'idNumber' | 'nationality' | 'status'>
  >
): string {
  const header = ['File Name', 'Name', 'Passport / Iqama / National ID', 'Nationality', 'Status'];
  const lines = [header.map(escapeExtractCsvCell).join(',')];
  for (const row of rows) {
    lines.push(
      [
        row.fileName,
        row.name,
        row.idNumber,
        row.nationality,
        row.status,
      ]
        .map(escapeExtractCsvCell)
        .join(',')
    );
  }
  return lines.join('\r\n');
}

export interface PdfSourceRef {
  file: File;
  sha256: string;
}

export interface SourcePreviewState {
  title: string;
  pageTag?: string;
  url: string | null;
  kind: 'image' | 'pdf' | 'text';
  currentPage: number;
  totalPages: number;
  loadingPage: boolean;
  pdfSource?: PdfSourceRef;
  imageUrls?: string[];
}

export function clampPreviewPage(page: number, totalPages: number): number {
  const safeTotal = Math.max(1, Math.floor(totalPages || 1));
  const safePage = Number.isFinite(page) ? Math.floor(page) : 1;
  return Math.min(safeTotal, Math.max(1, safePage));
}

/**
 * Collects distinct previewable image URLs sharing the same parentFileId (e.g. multi-image ZIP or DOCX).
 */
export function resolvePreviewImageSiblings(
  rows: ReadonlyArray<Pick<ExtractTableRow, 'rowId' | 'jobId' | 'fileId' | 'parentFileId' | 'thumbnailUrl'>>,
  targetRow: Pick<ExtractTableRow, 'rowId' | 'jobId' | 'fileId' | 'parentFileId' | 'thumbnailUrl'>
): { urls: string[]; initialIndex: number } {
  const urls: string[] = [];
  const seenSources = new Set<string>();
  let initialIndex = 0;

  for (const r of rows) {
    if (r.parentFileId !== targetRow.parentFileId || !r.thumbnailUrl) continue;
    const sourceKey = r.fileId || r.jobId;
    if (seenSources.has(sourceKey)) continue;
    seenSources.add(sourceKey);
    if (r.rowId === targetRow.rowId || sourceKey === (targetRow.fileId || targetRow.jobId)) {
      initialIndex = urls.length;
    }
    urls.push(r.thumbnailUrl);
  }

  return { urls, initialIndex };
}

/**
 * Resolves the initial source preview state for a table row (used by both the
 * standalone preview modal and the Edit Extracted Data modal's left panel).
 */
export function resolveInitialSourcePreview(params: {
  row: Pick<
    ExtractTableRow,
    | 'rowId'
    | 'jobId'
    | 'fileId'
    | 'parentFileId'
    | 'parentFileName'
    | 'fileName'
    | 'thumbnailUrl'
    | 'kind'
    | 'pageNumber'
  >;
  allRows: ReadonlyArray<
    Pick<ExtractTableRow, 'rowId' | 'jobId' | 'fileId' | 'parentFileId' | 'thumbnailUrl'>
  >;
  pdfSource?: PdfSourceRef;
}): SourcePreviewState {
  const { row, allRows, pdfSource } = params;
  const pageTag = row.pageNumber ? `p.${row.pageNumber}` : undefined;

  if (pdfSource) {
    const initialPage = Math.max(1, row.pageNumber ?? 1);
    return {
      title: row.fileName,
      pageTag,
      url: row.thumbnailUrl,
      kind: row.kind,
      currentPage: initialPage,
      totalPages: 1,
      loadingPage: true,
      pdfSource,
    };
  }

  const siblings = resolvePreviewImageSiblings(allRows, row);
  if (siblings.urls.length > 1) {
    return {
      title: row.parentFileName || row.fileName,
      pageTag,
      url: siblings.urls[siblings.initialIndex] ?? row.thumbnailUrl,
      kind: row.kind,
      currentPage: siblings.initialIndex + 1,
      totalPages: siblings.urls.length,
      loadingPage: false,
      imageUrls: siblings.urls,
    };
  }

  return {
    title: row.fileName,
    pageTag,
    url: row.thumbnailUrl,
    kind: row.kind,
    currentPage: 1,
    totalPages: 1,
    loadingPage: false,
  };
}

/**
 * Returns false when focus is inside an editable form control so Left/Right
 * arrow keys continue to move the text cursor instead of flipping preview pages.
 */
export function shouldHandlePreviewArrowKey(
  target: { tagName?: string; isContentEditable?: boolean } | null
): boolean {
  if (!target) return true;
  if (target.isContentEditable) return false;
  const tag = (target.tagName || '').toUpperCase();
  return tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT';
}
