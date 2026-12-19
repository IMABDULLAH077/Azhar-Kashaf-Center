import type { ExtractedDocumentRecord, GeminiModelOption, PublicKeyQuotaSnapshot, RunExtractResponse } from './api';
import { compareExtractRows, normalizeIdKeyForGrouping, type ExtractTableRow } from './extractHelpers';

export const DEFAULT_EXTRACTION_CONCURRENCY = 4;
export const MAX_EXTRACTION_CONCURRENCY = 4;
export const EXTRACTION_MAX_RETRIES = 3;
export const EXTRACT_PROMPT_VERSION = 'v7-table-order-speed';

export function resolveExtractionConcurrency(requested?: number): number {
  const base =
    typeof requested === 'number' && Number.isFinite(requested) && requested > 0
      ? Math.floor(requested)
      : DEFAULT_EXTRACTION_CONCURRENCY;
  return Math.min(MAX_EXTRACTION_CONCURRENCY, Math.max(1, base));
}

export class JobIdMismatchError extends Error {
  readonly expectedJobId: string;
  readonly receivedJobId: string | undefined;

  constructor(expectedJobId: string, receivedJobId: string | undefined) {
    super(
      `Extraction response job ID mismatch (expected ${expectedJobId}, received ${receivedJobId ?? 'none'}).`
    );
    this.name = 'JobIdMismatchError';
    this.expectedJobId = expectedJobId;
    this.receivedJobId = receivedJobId;
  }
}

export function verifyJobIdMatch(requestedJobId: string, returnedJobId: string | undefined): void {
  if (!returnedJobId || returnedJobId.trim() !== requestedJobId) {
    throw new JobIdMismatchError(requestedJobId, returnedJobId);
  }
}

export async function computeBytesSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer as ArrayBuffer);
  const out = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < out.length; i++) {
    hex += out[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function computeFileSha256Hex(file: Blob): Promise<string> {
  const buf = await file.arrayBuffer();
  return computeBytesSha256Hex(new Uint8Array(buf));
}

/**
 * Builds a content-addressed cache key using SHA-256 of the file bytes (never filename alone).
 */
export function buildExtractionCacheKey(params: {
  contentSha256: string;
  model: string;
  allowFallback: boolean;
  promptVersion?: string;
}): string {
  const version = params.promptVersion ?? EXTRACT_PROMPT_VERSION;
  return `${version}:${params.contentSha256}:${params.model}:${params.allowFallback ? 'fb1' : 'fb0'}`;
}

export interface IntegrityCheckResult {
  ok: boolean;
  submittedCount: number;
  settledCount: number;
  missingIds: string[];
  unexpectedIds: string[];
  duplicateIds: string[];
}

/**
 * Verifies exact set equality between submitted job IDs and settled (completed or failed) job IDs,
 * flagging both missing jobs and duplicate settlements.
 */
export function verifyBatchIntegrity(
  submittedIds: Iterable<string>,
  settledIds: ReadonlyArray<string>
): IntegrityCheckResult {
  const submittedSet = new Set(submittedIds);
  const settledCounts = new Map<string, number>();

  for (const id of settledIds) {
    settledCounts.set(id, (settledCounts.get(id) ?? 0) + 1);
  }

  const missingIds: string[] = [];
  for (const id of submittedSet) {
    if (!settledCounts.has(id)) {
      missingIds.push(id);
    }
  }

  const unexpectedIds: string[] = [];
  const duplicateIds: string[] = [];
  for (const [id, count] of settledCounts.entries()) {
    if (!submittedSet.has(id)) {
      unexpectedIds.push(id);
    }
    if (count > 1) {
      duplicateIds.push(id);
    }
  }

  return {
    ok: missingIds.length === 0 && unexpectedIds.length === 0 && duplicateIds.length === 0,
    submittedCount: submittedSet.size,
    settledCount: settledCounts.size,
    missingIds,
    unexpectedIds,
    duplicateIds,
  };
}

/**
 * Runs work items across a bounded worker pool (up to MAX_EXTRACTION_CONCURRENCY = 10),
 * settling each item independently (Promise.allSettled style) so one failure never cancels others.
 */
export async function runWithConcurrencyPool<TItem, TResult>(
  items: ReadonlyArray<TItem>,
  concurrency: number,
  workerFn: (item: TItem) => Promise<TResult>
): Promise<Array<PromiseSettledResult<TResult>>> {
  if (items.length === 0) return [];
  const limit = resolveExtractionConcurrency(concurrency);
  const workerCount = Math.min(limit, items.length);
  const results = new Array<PromiseSettledResult<TResult>>(items.length);
  let nextIndex = 0;

  const worker = async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) break;
      try {
        const value = await workerFn(items[idx]);
        results[idx] = { status: 'fulfilled', value };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/**
 * Creates a bounded concurrency gate (capped at MAX_EXTRACTION_CONCURRENCY = 10)
 * so upload and extraction stages can overlap cleanly without throttling one another.
 */
export function createConcurrencyLimiter(
  concurrency: number
): <T>(task: () => Promise<T>) => Promise<T> {
  const limit = resolveExtractionConcurrency(concurrency);
  let active = 0;
  const waiters: Array<() => void> = [];

  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

export interface RetryableErrorInfo {
  isTransient: boolean;
  isRateOrBusy: boolean;
  statusCode?: number;
  message: string;
}

export function classifyExtractionError(err: unknown): RetryableErrorInfo {
  const statusCode = (err as { status?: number } | null)?.status;
  const message = err instanceof Error ? err.message : 'Extraction failed.';
  const lower = message.toLowerCase();

  if (err instanceof JobIdMismatchError) {
    return { isTransient: true, isRateOrBusy: false, statusCode, message };
  }

  const isRateOrBusy =
    statusCode === 429 ||
    statusCode === 503 ||
    lower.includes('429') ||
    lower.includes('503') ||
    lower.includes('rate') ||
    lower.includes('quota') ||
    lower.includes('overloaded') ||
    lower.includes('unavailable') ||
    lower.includes('busy');

  const isTransient =
    isRateOrBusy ||
    statusCode === 502 ||
    statusCode === 504 ||
    statusCode === 408 ||
    lower.includes('502') ||
    lower.includes('504') ||
    lower.includes('timeout') ||
    lower.includes('network');

  return { isTransient, isRateOrBusy, statusCode, message };
}

export async function runSingleJobWithRetry(params: {
  jobId: string;
  initialModel: string;
  allowFallback: boolean;
  availableModels: ReadonlyArray<Pick<GeminiModelOption, 'id' | 'priority'>>;
  initialExcludeModels?: string[];
  maxRetries?: number;
  baseBackoffMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
  jitterRatio?: () => number;
  executeAttempt: (opts: {
    jobId: string;
    model: string;
    allowFallback: boolean;
    excludeModels: string[];
    attempt: number;
  }) => Promise<RunExtractResponse>;
}): Promise<RunExtractResponse> {
  const {
    jobId,
    initialModel,
    allowFallback,
    availableModels,
    initialExcludeModels = [],
    maxRetries = EXTRACTION_MAX_RETRIES,
    baseBackoffMs = 1000,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
    jitterRatio = () => Math.random(),
    executeAttempt,
  } = params;

  let currentModel = initialModel || 'auto';
  const excludeModels = new Set(initialExcludeModels);
  const sortedModels = [...availableModels].sort((a, b) => a.priority - b.priority).map((m) => m.id);

  let lastError: unknown = new Error('Extraction failed.');

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await executeAttempt({
        jobId,
        model: currentModel,
        allowFallback,
        excludeModels: Array.from(excludeModels),
        attempt,
      });
      verifyJobIdMatch(jobId, response.jobId);
      return response;
    } catch (err) {
      lastError = err;
      const info = classifyExtractionError(err);

      if (attempt >= maxRetries || !info.isTransient) {
        throw err;
      }

      // Exponential backoff (1s, 2s, 4s, 8s) with 10% to 30% jitter
      const jitterRatioClamped = Math.min(1, Math.max(0, jitterRatio()));
      const jitterFactor = 0.1 + jitterRatioClamped * 0.2;
      const backoffMs = Math.round(baseBackoffMs * Math.pow(2, attempt) * (1 + jitterFactor));

      // On 429 or 503 with Allow fallback enabled, switch ONLY this job to the next fallback model
      if (info.isRateOrBusy && allowFallback) {
        if (currentModel !== 'auto') {
          excludeModels.add(currentModel);
        }
        const nextFallback = sortedModels.find((m) => !excludeModels.has(m));
        if (nextFallback) {
          currentModel = nextFallback;
        } else {
          currentModel = 'auto';
        }
      }

      await sleepImpl(backoffMs);
    }
  }

  throw lastError;
}

/**
 * Applies a verified extraction response strictly to the row(s) matching `jobId`,
 * rejecting any mismatched jobId and preserving fixed `displayOrder`.
 */
export function applyVerifiedExtractionResult(
  prevRows: ReadonlyArray<ExtractTableRow>,
  params: {
    requestedJobId: string;
    response: RunExtractResponse;
    elapsedMs: number;
    replaceExistingRowOnly?: boolean;
  }
): ExtractTableRow[] {
  verifyJobIdMatch(params.requestedJobId, params.response.jobId);

  const targetIdx = prevRows.findIndex((r) => r.jobId === params.requestedJobId);
  if (targetIdx === -1) return [...prevRows];

  const existing = prevRows[targetIdx];
  const rawDocs = params.response.documents;

  // Non-passenger PDF/text pages returning 0 records create NO blank row.
  if (rawDocs.length === 0 && existing.kind !== 'image' && !params.replaceExistingRowOnly) {
    return prevRows.filter((r) => r.jobId !== params.requestedJobId);
  }

  const docs: ExtractedDocumentRecord[] =
    rawDocs.length > 0
      ? rawDocs
      : [
          {
            pageNumber: existing.pageNumber,
            rowIndex: 0,
            name: '',
            idNumber: '',
            idType: null,
            nationality: '',
            confidence: null,
          },
        ];

  const nextTried = Array.from(new Set([...existing.triedModels, params.response.modelUsed]));

  const resolvePageNum = (doc: ExtractedDocumentRecord): number | null => {
    if (existing.kind === 'pdf' && existing.pageNumber != null && doc.pageNumber != null) {
      return existing.pageNumber - 1 + doc.pageNumber;
    }
    return doc.pageNumber ?? existing.pageNumber;
  };

  const resolveRowIdx = (doc: ExtractedDocumentRecord, fallbackIdx: number): number =>
    typeof doc.rowIndex === 'number' && Number.isFinite(doc.rowIndex) && doc.rowIndex >= 0
      ? doc.rowIndex
      : fallbackIdx;

  if (params.replaceExistingRowOnly || docs.length === 1) {
    const doc = docs[0];
    const updated: ExtractTableRow = {
      ...existing,
      status: 'done',
      isArabicDocument: doc.isArabicDocument,
      name: doc.name ?? '',
      originalScriptName: doc.originalScriptName,
      idNumber: doc.idNumber ?? '',
      idType: doc.idType,
      nationality: doc.nationality ?? '',
      originalScriptNationality: doc.originalScriptNationality,
      dates: doc.dates,
      mrzMismatch: Boolean(doc.mrzMismatch),
      mrzDocumentNumber: doc.mrzDocumentNumber,
      nameOrderUnverified: Boolean(doc.nameOrderUnverified),
      autoTransliterated: Boolean(doc.autoTransliterated),
      needsReview: Boolean(doc.needsReview),
      unclearFields: doc.unclearFields,
      unknownNationality: Boolean(doc.unknownNationality),
      checkIdWarning: Boolean(doc.checkIdWarning),
      warnings: doc.warnings,
      confidence: doc.confidence,
      pageNumber: resolvePageNum(doc),
      rowIndex: resolveRowIdx(doc, 0),
      modelUsed: params.response.modelUsed,
      triedModels: nextTried,
      errorMessage: null,
      startedAt: null,
      elapsedMs: params.elapsedMs,
      manuallyEdited: false,
    };
    const next = [...prevRows];
    next[targetIdx] = updated;
    return next.sort(compareExtractRows);
  }

  // Multi-row table/PDF batch from a single job: expand strictly within that job's slot using (fileSeq, pageNumber, rowIndex)
  const expanded: ExtractTableRow[] = docs.map((doc, docIdx) => ({
    ...existing,
    rowId: docIdx === 0 ? existing.rowId : `${existing.jobId}#${docIdx}`,
    displayOrder: existing.displayOrder,
    status: 'done',
    isArabicDocument: doc.isArabicDocument,
    name: doc.name ?? '',
    originalScriptName: doc.originalScriptName,
    idNumber: doc.idNumber ?? '',
    idType: doc.idType,
    nationality: doc.nationality ?? '',
    originalScriptNationality: doc.originalScriptNationality,
    dates: doc.dates,
    mrzMismatch: Boolean(doc.mrzMismatch),
    mrzDocumentNumber: doc.mrzDocumentNumber,
    nameOrderUnverified: Boolean(doc.nameOrderUnverified),
    autoTransliterated: Boolean(doc.autoTransliterated),
    needsReview: Boolean(doc.needsReview),
    unclearFields: doc.unclearFields,
    unknownNationality: Boolean(doc.unknownNationality),
    checkIdWarning: Boolean(doc.checkIdWarning),
    warnings: doc.warnings,
    confidence: doc.confidence,
    pageNumber: resolvePageNum(doc),
    rowIndex: resolveRowIdx(doc, docIdx),
    modelUsed: params.response.modelUsed,
    triedModels: nextTried,
    errorMessage: null,
    startedAt: null,
    elapsedMs: params.elapsedMs,
    manuallyEdited: false,
  }));

  const rest = prevRows.filter((r) => r.jobId !== params.requestedJobId);
  return [...rest.slice(0, targetIdx), ...expanded, ...rest.slice(targetIdx)].sort(compareExtractRows);
}

/**
 * Groups row IDs ONLY by explicit identical normalized document number (never arrival order).
 */
export function groupRowsByDocumentNumber(
  rows: ReadonlyArray<Pick<ExtractTableRow, 'rowId' | 'idNumber'>>
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const key = normalizeIdKeyForGrouping(row.idNumber);
    if (!key) continue;
    const list = groups.get(key);
    if (list) {
      list.push(row.rowId);
    } else {
      groups.set(key, [row.rowId]);
    }
  }
  for (const [key, list] of groups.entries()) {
    if (list.length < 2) {
      groups.delete(key);
    }
  }
  return groups;
}

/**
 * Explicitly merges user-selected rows (or matching-ID rows) into a single row at the
 * earliest selected row's position, preserving non-empty fields and combining source filenames.
 */
export function mergeExtractRows(
  rows: ReadonlyArray<ExtractTableRow>,
  selectedRowIds: ReadonlySet<string>
): ExtractTableRow[] {
  const toMerge = rows.filter((r) => selectedRowIds.has(r.rowId));
  if (toMerge.length < 2) return [...rows];

  const sortedByOrder = [...toMerge].sort(compareExtractRows);
  const primary = sortedByOrder[0];

  const pickFirstNonEmpty = (vals: Array<string | null | undefined>): string => {
    for (const v of vals) {
      if (v && v.trim()) return v.trim();
    }
    return '';
  };

  const mergedWarnings = Array.from(
    new Set(sortedByOrder.flatMap((r) => r.warnings ?? []))
  );
  const mergedUnclear = Array.from(
    new Set(sortedByOrder.flatMap((r) => r.unclearFields ?? []))
  );
  const mergedName = pickFirstNonEmpty(sortedByOrder.map((r) => r.name));
  const mergedId = pickFirstNonEmpty(sortedByOrder.map((r) => r.idNumber));
  const mergedNat = pickFirstNonEmpty(sortedByOrder.map((r) => r.nationality));
  const mergedOrigName = pickFirstNonEmpty(sortedByOrder.map((r) => r.originalScriptName));
  const mergedOrigNat = pickFirstNonEmpty(sortedByOrder.map((r) => r.originalScriptNationality));
  const mergedIdType = sortedByOrder.find((r) => r.idType)?.idType ?? null;
  const mergedSources = Array.from(new Set(sortedByOrder.map((r) => r.fileName))).join(' + ');
  const passportMrzRow =
    mergedIdType === 'passport'
      ? sortedByOrder.find((r) => r.idType === 'passport' && r.mrzDocumentNumber)
      : undefined;
  const keepMrzMismatch = Boolean(
    passportMrzRow?.mrzMismatch &&
      passportMrzRow.mrzDocumentNumber &&
      mergedId &&
      normalizeIdKeyForGrouping(passportMrzRow.mrzDocumentNumber) !==
        normalizeIdKeyForGrouping(mergedId)
  );
  const filteredWarnings = keepMrzMismatch
    ? mergedWarnings
    : mergedWarnings.filter((w) => !w.includes('disagrees with MRZ'));
  const needsReview = Boolean(
    mergedUnclear.length > 0 ||
      sortedByOrder.some((r) => r.unknownNationality) ||
      keepMrzMismatch ||
      filteredWarnings.length > 0
  );

  const mergedRow: ExtractTableRow = {
    ...primary,
    isArabicDocument: sortedByOrder.some((r) => r.isArabicDocument),
    fileName: mergedSources,
    name: mergedName,
    originalScriptName: mergedOrigName || undefined,
    idNumber: mergedId,
    idType: mergedIdType,
    nationality: mergedNat,
    originalScriptNationality: mergedOrigNat || undefined,
    mrzMismatch: keepMrzMismatch,
    mrzDocumentNumber: passportMrzRow?.mrzDocumentNumber || undefined,
    unknownNationality: sortedByOrder.some((r) => r.unknownNationality),
    unclearFields: mergedUnclear.length > 0 ? mergedUnclear : undefined,
    needsReview,
    warnings: filteredWarnings.length > 0 ? filteredWarnings : undefined,
    manuallyEdited: true,
  };

  const result: ExtractTableRow[] = [];
  let inserted = false;
  for (const row of rows) {
    if (selectedRowIds.has(row.rowId)) {
      if (!inserted) {
        result.push(mergedRow);
        inserted = true;
      }
    } else {
      result.push(row);
    }
  }
  return result;
}

export type SessionExtractionCache = Map<
  string,
  {
    modelUsed: string;
    documents: ExtractedDocumentRecord[];
    quota?: PublicKeyQuotaSnapshot;
  }
>;
