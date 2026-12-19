import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  FileArchive,
  FileText,
  GitMerge,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import {
  extractApi,
  type ExtractConfigResponse,
  type ExtractedIdType,
  type GeminiModelOption,
  type PublicKeyQuotaSnapshot,
} from '../lib/api';
import {
  applyManualEditNormalization,
  buildExtractCsvContent,
  buildExtractDedupSummary,
  clampPreviewPage,
  compareExtractRows,
  deduplicateRowsById,
  DEFAULT_GEMINI_MODELS,
  formatCellCopyValue,
  formatColumnCopyText,
  formatCompactTokenCount,
  formatElapsedTimer,
  formatRowCopyText,
  getQuotaTubeTone,
  getShortModelBadge,
  loadExtractModelPrefs,
  resolveInitialSourcePreview,
  saveExtractModelPrefs,
  shouldHandlePreviewArrowKey,
  type DuplicateIdRemoval,
  type ExtractTableRow,
  type SourcePreviewState,
} from '../lib/extractHelpers';
import { useHomeSection } from '../lib/homeSectionContext';
import {
  applyVerifiedExtractionResult,
  buildExtractionCacheKey,
  computeFileSha256Hex,
  createConcurrencyLimiter,
  DEFAULT_EXTRACTION_CONCURRENCY,
  mergeExtractRows,
  resolveExtractionConcurrency,
  runSingleJobWithRetry,
  verifyBatchIntegrity,
  type IntegrityCheckResult,
  type SessionExtractionCache,
} from '../lib/extractQueue';
import { EXTRACT_UPLOAD_RULES, formatBytes, validateExtractFile } from '../lib/fileCheck';
import {
  clearPdfRenderCache,
  isDisplayableImageMime,
  optimizeImageForExtraction,
  preparePdfExtractionPages,
  renderPdfPagePreviewUrl,
} from '../lib/pdfClient';
import { unpackZipInBrowser } from '../lib/zipClient';

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

interface PreparedJob {
  jobId: string;
  fileSeq: number;
  displayOrder: number;
  parentFileId: string;
  parentFileName: string;
  archivePath: string | null;
  sourceArchive?: string;
  pageNumber: number | null;
  kind: 'image' | 'pdf' | 'text';
  file: File;
  contentSha256: string;
  thumbnailUrl: string | null;
}

interface ExtractTableState {
  rows: ExtractTableRow[];
  totalUploadedCount: number;
  removedDuplicates: DuplicateIdRemoval[];
}

const EMPTY_TABLE_STATE: ExtractTableState = {
  rows: [],
  totalUploadedCount: 0,
  removedDuplicates: [],
};

function applyRowsUpdateWithDedup(
  prev: ExtractTableState,
  nextRows: ExtractTableRow[],
  extraUploadedDelta = 0
): ExtractTableState {
  const { keptRows, removedDuplicates: newlyRemoved } = deduplicateRowsById(nextRows);
  if (newlyRemoved.length === 0) {
    return {
      rows: keptRows,
      totalUploadedCount: prev.totalUploadedCount + extraUploadedDelta,
      removedDuplicates: prev.removedDuplicates,
    };
  }
  const seenRemovedIds = new Set(prev.removedDuplicates.map((d) => d.rowId));
  const appended = newlyRemoved.filter((d) => !seenRemovedIds.has(d.rowId));
  return {
    rows: keptRows,
    totalUploadedCount: prev.totalUploadedCount + extraUploadedDelta,
    removedDuplicates: appended.length > 0 ? [...prev.removedDuplicates, ...appended] : prev.removedDuplicates,
  };
}

/**
 * Renders the Name cell for the Data Extract table without displaying secondary Arabic script text.
 */
export function ExtractNameCell({
  row,
  copiedKey,
  onCopy,
}: {
  row: Pick<
    ExtractTableRow,
    | 'rowId'
    | 'status'
    | 'uploadProgress'
    | 'name'
    | 'unclearFields'
    | 'nameOrderUnverified'
    | 'autoTransliterated'
  >;
  copiedKey: string | null;
  onCopy: () => void;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <span className="font-semibold ck-text-main">
          {row.status === 'queued'
            ? 'Queued...'
            : row.status === 'uploading'
            ? `Uploading ${row.uploadProgress}%`
            : row.status === 'extracting'
            ? 'Processing...'
            : row.name || '-'}
        </span>
        {row.name && (
          <button
            type="button"
            onClick={onCopy}
            title="Copy name (English)"
            aria-label="Copy name"
            className="p-1 rounded-md hover:bg-[var(--ck-surface-2)] ck-text-muted hover:text-[var(--ck-text)] transition cursor-pointer shrink-0"
          >
            {copiedKey === `cell:name:${row.rowId}` ? (
              <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </button>
        )}
      </div>
      {row.status === 'done' &&
        (row.unclearFields?.includes('name') ||
          row.nameOrderUnverified ||
          row.autoTransliterated) && (
          <div className="flex flex-wrap items-center gap-1">
            {row.unclearFields?.includes('name') && (
              <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300 dark:border dark:border-amber-500/30">
                <AlertTriangle className="w-2.5 h-2.5" />
                Unclear name — review
              </span>
            )}
            {row.nameOrderUnverified && (
              <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 dark:bg-white/10 dark:text-slate-300">
                name order unverified
              </span>
            )}
            {row.autoTransliterated && (
              <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300 dark:border dark:border-amber-500/30">
                auto-transliterated, please verify
              </span>
            )}
          </div>
        )}
    </div>
  );
}

/**
 * Renders the Nationality cell for the Data Extract table without displaying secondary Arabic script text.
 */
export function ExtractNationalityCell({
  row,
  copiedKey,
  onCopy,
}: {
  row: Pick<
    ExtractTableRow,
    | 'rowId'
    | 'status'
    | 'nationality'
    | 'originalScriptNationality'
    | 'unknownNationality'
    | 'unclearFields'
    | 'warnings'
  >;
  copiedKey: string | null;
  onCopy: () => void;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <span className="font-medium ck-text-main" dir="auto">
          {row.nationality || '-'}
        </span>
        {(row.nationality || row.originalScriptNationality) && (
          <button
            type="button"
            onClick={onCopy}
            title="Copy nationality"
            aria-label="Copy nationality"
            className="p-1 rounded-md hover:bg-[var(--ck-surface-2)] ck-text-muted hover:text-[var(--ck-text)] transition cursor-pointer shrink-0"
          >
            {copiedKey === `cell:nat:${row.rowId}` ? (
              <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </button>
        )}
      </div>
      {row.status === 'done' && row.unknownNationality && (
        <div>
          <span
            className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300 dark:border dark:border-amber-500/30"
            title={row.warnings?.join('; ')}
          >
            <AlertTriangle className="w-2.5 h-2.5" />
            Not in country table — review
          </span>
        </div>
      )}
      {row.status === 'done' &&
        !row.unknownNationality &&
        row.unclearFields?.includes('nationality') && (
          <div>
            <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300 dark:border dark:border-amber-500/30">
              <AlertTriangle className="w-2.5 h-2.5" />
              Unclear nationality — review
            </span>
          </div>
        )}
    </div>
  );
}

export function AllFilesDataSection() {
  const { setHomeSection } = useHomeSection();
  const [config, setConfig] = useState<ExtractConfigResponse>({
    ok: true,
    maxPdfMb: 50,
    concurrency: DEFAULT_EXTRACTION_CONCURRENCY,
    effectiveConcurrency: DEFAULT_EXTRACTION_CONCURRENCY,
    inlineThresholdMb: 4,
    activeKeyCount: 0,
    wordToPdfEnabled: false,
    models: [...DEFAULT_GEMINI_MODELS],
  });
  const [configLoaded, setConfigLoaded] = useState(false);
  const [quota, setQuota] = useState<PublicKeyQuotaSnapshot | null>(null);

  const initialPrefs = useMemo(() => loadExtractModelPrefs(), []);
  const [selectedModel, setSelectedModel] = useState<string>(initialPrefs.selectedModel);
  const [allowFallback, setAllowFallback] = useState<boolean>(initialPrefs.allowFallback);

  const [tableState, setTableState] = useState<ExtractTableState>(EMPTY_TABLE_STATE);
  const rows = tableState.rows;
  const [selectedMergeIds, setSelectedMergeIds] = useState<Set<string>>(() => new Set());
  const [preparingBatch, setPreparingBatch] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [integrityWarning, setIntegrityWarning] = useState<string | null>(null);
  const [skippedNotices, setSkippedNotices] = useState<string[]>([]);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [tickNow, setTickNow] = useState<number>(() => Date.now());
  const [batchStartedAt, setBatchStartedAt] = useState<number | null>(null);
  const [batchFinishedAt, setBatchFinishedAt] = useState<number | null>(null);

  // Modals / confirmations
  const [editingRow, setEditingRow] = useState<ExtractTableRow | null>(null);
  const [editName, setEditName] = useState('');
  const [editIdNumber, setEditIdNumber] = useState('');
  const [editIdType, setEditIdType] = useState<ExtractedIdType | ''>('');
  const [editNationality, setEditNationality] = useState('');
  const [editPreview, setEditPreview] = useState<SourcePreviewState | null>(null);
  const [editPreviewZoomed, setEditPreviewZoomed] = useState(false);

  const [deleteConfirmRow, setDeleteConfirmRow] = useState<ExtractTableRow | null>(null);
  const [reextractConfirm, setReextractConfirm] = useState<{
    row: ExtractTableRow;
    tryNextModel: boolean;
  } | null>(null);
  const [previewModal, setPreviewModal] = useState<SourcePreviewState | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const rowsRef = useRef<ExtractTableRow[]>([]);
  rowsRef.current = rows;

  const createdObjectUrlsRef = useRef<Set<string>>(new Set());
  const localFilesByJobIdRef = useRef<Map<string, File>>(new Map());
  const originalPdfSourcesRef = useRef<Map<string, { file: File; sha256: string }>>(new Map());
  const previewReqIdRef = useRef<number>(0);
  const editPreviewReqIdRef = useRef<number>(0);
  const previewTouchStartRef = useRef<{ x: number; y: number } | null>(null);
  const cleanedRemovedRowIdsRef = useRef<Set<string>>(new Set());
  const sessionCacheRef = useRef<SessionExtractionCache>(new Map());
  const nextFileSeqRef = useRef<number>(0);
  const nextDisplayOrderRef = useRef<number>(1);
  const activeRunCountRef = useRef<number>(0);
  const batchTicketRef = useRef<string>('');

  const modelPrefsRef = useRef({ selectedModel, allowFallback });
  modelPrefsRef.current = { selectedModel, allowFallback };

  const activeConcurrency = useMemo(() => {
    const serverEff = config.effectiveConcurrency || DEFAULT_EXTRACTION_CONCURRENCY;
    return resolveExtractionConcurrency(serverEff);
  }, [config.effectiveConcurrency]);

  const modelsList: readonly GeminiModelOption[] = useMemo(
    () => (config.models?.length ? config.models : DEFAULT_GEMINI_MODELS),
    [config.models]
  );

  useEffect(() => {
    saveExtractModelPrefs({ selectedModel, allowFallback });
  }, [selectedModel, allowFallback]);

  useEffect(() => {
    let mounted = true;
    extractApi
      .getConfig()
      .then((cfg) => {
        if (!mounted) return;
        setConfig(cfg);
        if (cfg.quota) setQuota(cfg.quota);
        if (
          cfg.models?.length &&
          modelPrefsRef.current.selectedModel !== 'auto' &&
          !cfg.models.some((m) => m.id === modelPrefsRef.current.selectedModel)
        ) {
          setSelectedModel('auto');
        }
        setConfigLoaded(true);
      })
      .catch(() => {
        if (mounted) setConfigLoaded(true);
      });
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      clearPdfRenderCache();
      for (const u of createdObjectUrlsRef.current) {
        URL.revokeObjectURL(u);
      }
      createdObjectUrlsRef.current.clear();
    };
  }, []);

  const hasActiveWork = useMemo(
    () =>
      preparingBatch ||
      rows.some((r) => r.status === 'queued' || r.status === 'uploading' || r.status === 'extracting'),
    [preparingBatch, rows]
  );

  useEffect(() => {
    if (!hasActiveWork) {
      if (batchStartedAt !== null && rows.length > 0 && batchFinishedAt === null) {
        setBatchFinishedAt(Date.now());
      }
      return;
    }
    setBatchFinishedAt(null);
    const id = window.setInterval(() => {
      setTickNow(Date.now());
    }, 250);
    return () => window.clearInterval(id);
  }, [hasActiveWork, batchStartedAt, batchFinishedAt, rows.length]);

  const dedupSummary = useMemo(
    () =>
      buildExtractDedupSummary({
        rows: tableState.rows,
        totalUploadedCount: tableState.totalUploadedCount,
        removedDuplicates: tableState.removedDuplicates,
      }),
    [tableState]
  );

  // Clean up local file refs, selection checkboxes, and unused server temp files for removed duplicate rows
  useEffect(() => {
    const newlyRemoved = tableState.removedDuplicates.filter(
      (d) => !cleanedRemovedRowIdsRef.current.has(d.rowId)
    );
    if (newlyRemoved.length === 0) return;

    for (const d of newlyRemoved) {
      cleanedRemovedRowIdsRef.current.add(d.rowId);
      localFilesByJobIdRef.current.delete(d.jobId);
      if (d.fileId && d.accessToken) {
        const stillReferenced = rowsRef.current.some((r) => r.fileId === d.fileId);
        if (!stillReferenced) {
          void extractApi.deleteFile(d.fileId, d.accessToken).catch(() => {});
        }
      }
    }

    setSelectedMergeIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const d of newlyRemoved) {
        if (next.delete(d.rowId)) changed = true;
      }
      return changed ? next : prev;
    });
  }, [tableState.removedDuplicates]);

  const progressSummary = useMemo(() => {
    const total = rows.length;
    const done = rows.filter((r) => r.status === 'done').length;
    const failed = rows.filter((r) => r.status === 'failed').length;
    const settled = done + failed;
    return { total, done, failed, settled };
  }, [rows]);

  const markCopied = useCallback((key: string) => {
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1500);
  }, []);

  const applyQuotaFromError = useCallback((err: unknown) => {
    const attachedQuota = (err as { quota?: PublicKeyQuotaSnapshot } | null)?.quota;
    if (attachedQuota) {
      setQuota(attachedQuota);
      return;
    }
    void extractApi
      .getConfig()
      .then((cfg) => {
        if (cfg.quota) setQuota(cfg.quota);
      })
      .catch(() => {});
  }, []);

  const loadThumbnailFromServerIfNeeded = useCallback(
    async (rowId: string, fileId: string, accessToken: string, mimeType: string) => {
      if (!isDisplayableImageMime(mimeType)) return;
      try {
        const blob = await extractApi.fetchFileBlob(fileId, accessToken);
        const objUrl = URL.createObjectURL(blob);
        createdObjectUrlsRef.current.add(objUrl);
        setTableState((prev) => ({
          ...prev,
          rows: prev.rows.map((r) => (r.rowId === rowId ? { ...r, thumbnailUrl: objUrl } : r)),
        }));
      } catch {
        // Icon badge fallback
      }
    },
    []
  );

  /**
   * Executes extraction for a single already-ingested jobId, verifying jobId round-trip,
   * retrying up to 2 times with exponential backoff + jitter and 429/503 per-job fallback.
   */
  const executeIngestedJob = useCallback(
    async (params: {
      jobId: string;
      fileId: string;
      accessToken: string;
      contentSha256: string;
      excludeModels?: string[];
      forceNextModel?: boolean;
      replaceExistingRowOnly?: boolean;
      bypassCache?: boolean;
    }) => {
      const startTs = Date.now();
      const { selectedModel: modelChoice, allowFallback: fallbackEnabled } = modelPrefsRef.current;
      const effectiveModel = params.forceNextModel ? 'auto' : modelChoice;
      const effectiveFallback = params.forceNextModel ? true : fallbackEnabled;
      const cacheKey = buildExtractionCacheKey({
        contentSha256: params.contentSha256,
        model: effectiveModel,
        allowFallback: effectiveFallback,
      });

      if (!params.bypassCache && !params.forceNextModel && params.contentSha256) {
        const cached = sessionCacheRef.current.get(cacheKey);
        if (cached) {
          const elapsed = Math.max(1, Date.now() - startTs);
          setTableState((prev) =>
            applyRowsUpdateWithDedup(
              prev,
              applyVerifiedExtractionResult(prev.rows, {
                requestedJobId: params.jobId,
                response: {
                  ok: true,
                  jobId: params.jobId,
                  fileId: params.fileId,
                  modelUsed: cached.modelUsed,
                  durationMs: elapsed,
                  quota: cached.quota,
                  documents: cached.documents,
                  attempts: [],
                },
                elapsedMs: elapsed,
                replaceExistingRowOnly: params.replaceExistingRowOnly,
              })
            )
          );
          return;
        }
      }

      setTableState((prev) => ({
        ...prev,
        rows: prev.rows.map((r) =>
          r.jobId === params.jobId
            ? {
                ...r,
                fileId: params.fileId,
                accessToken: params.accessToken,
                status: 'extracting',
                uploadProgress: 100,
                errorMessage: null,
                startedAt: r.startedAt ?? startTs,
              }
            : r
        ),
      }));

      try {
        const res = await runSingleJobWithRetry({
          jobId: params.jobId,
          initialModel: effectiveModel,
          allowFallback: effectiveFallback,
          availableModels: modelsList,
          initialExcludeModels: params.excludeModels,
          executeAttempt: ({ jobId, model, allowFallback: fb, excludeModels }) =>
            extractApi.runExtraction({
              jobId,
              fileId: params.fileId,
              accessToken: params.accessToken,
              model,
              allowFallback: fb,
              excludeModels,
            }),
        });

        if (res.quota) setQuota(res.quota);

        if (params.contentSha256) {
          sessionCacheRef.current.set(cacheKey, {
            modelUsed: res.modelUsed,
            documents: res.documents,
            quota: res.quota,
          });
        }

        const elapsed = Math.max(1, Date.now() - startTs);
        setTableState((prev) =>
          applyRowsUpdateWithDedup(
            prev,
            applyVerifiedExtractionResult(prev.rows, {
              requestedJobId: params.jobId,
              response: res,
              elapsedMs: elapsed,
              replaceExistingRowOnly: params.replaceExistingRowOnly,
            })
          )
        );
      } catch (err) {
        const elapsed = Math.max(1, Date.now() - startTs);
        const message = err instanceof Error ? err.message : 'Extraction failed.';
        applyQuotaFromError(err);
        setTableState((prev) => ({
          ...prev,
          rows: prev.rows.map((r) =>
            r.jobId === params.jobId
              ? {
                  ...r,
                  status: 'failed',
                  errorMessage: message,
                  startedAt: null,
                  elapsedMs: elapsed,
                }
              : r
          ),
        }));
      }
    },
    [applyQuotaFromError, modelsList]
  );

  /**
   * Processes one prepared job end-to-end (upload -> extract) using pipelined upload/extract limiters
   * so uploads for wave 2 overlap with Gemini extraction for wave 1 while bounding both at concurrency 8.
   */
  const processPreparedJob = useCallback(
    async (
      job: PreparedJob,
      batchTicket: string,
      submittedIds: Set<string>,
      runUploadSlot: <T>(task: () => Promise<T>) => Promise<T>,
      runExtractSlot: <T>(task: () => Promise<T>) => Promise<T>
    ): Promise<string[]> => {
      const startTs = Date.now();
      const { selectedModel: modelChoice, allowFallback: fallbackEnabled } = modelPrefsRef.current;
      const cacheKey = buildExtractionCacheKey({
        contentSha256: job.contentSha256,
        model: modelChoice,
        allowFallback: fallbackEnabled,
      });

      // Fast SHA-256 session cache hit (skip upload + Gemini call if identical bytes already extracted)
      const cached = sessionCacheRef.current.get(cacheKey);
      if (cached) {
        const elapsed = Math.max(1, Date.now() - startTs);
        setTableState((prev) =>
          applyRowsUpdateWithDedup(
            prev,
            applyVerifiedExtractionResult(prev.rows, {
              requestedJobId: job.jobId,
              response: {
                ok: true,
                jobId: job.jobId,
                fileId: 'cached',
                modelUsed: cached.modelUsed,
                durationMs: elapsed,
                quota: cached.quota,
                documents: cached.documents,
                attempts: [],
              },
              elapsedMs: elapsed,
            })
          )
        );
        return [job.jobId];
      }

      try {
        const ingestRes = await runUploadSlot(async () => {
          setTableState((prev) => ({
            ...prev,
            rows: prev.rows.map((r) =>
              r.jobId === job.jobId
                ? { ...r, status: 'uploading', uploadProgress: 0, errorMessage: null, startedAt: startTs }
                : r
            ),
          }));
          return await extractApi.ingestFileWithProgress({
            file: job.file,
            turnstileToken: '',
            batchTicket,
            onProgress: (pct) => {
              setTableState((prev) => ({
                ...prev,
                rows: prev.rows.map((r) => (r.jobId === job.jobId ? { ...r, uploadProgress: pct } : r)),
              }));
            },
          });
        });

        if (ingestRes.skipped?.length) {
          setSkippedNotices((prev) => [
            ...prev,
            ...ingestRes.skipped.map((s) => `${s.fileName}: ${s.reason}`),
          ]);
        }

        const items = ingestRes.items ?? [];
        if (items.length === 0) {
          setTableState((prev) => ({
            ...prev,
            rows: prev.rows.map((r) =>
              r.jobId === job.jobId
                ? {
                    ...r,
                    status: 'failed',
                    errorMessage: 'No supported content found.',
                    startedAt: null,
                    elapsedMs: Math.max(1, Date.now() - startTs),
                  }
                : r
            ),
          }));
          return [job.jobId];
        }

        if (items.length === 1) {
          const item = items[0];
          await runExtractSlot(() =>
            executeIngestedJob({
              jobId: job.jobId,
              fileId: item.fileId,
              accessToken: item.accessToken,
              contentSha256: job.contentSha256,
            })
          );
          return [job.jobId];
        }

        // Rare multi-item server unpack (e.g., DOCX containing text + embedded images):
        // Create distinct UUID jobIds for extra sub-items and extract each independently.
        const subJobs = items.map((item, idx) => {
          const subJobId = idx === 0 ? job.jobId : `job-${crypto.randomUUID()}`;
          if (idx > 0) submittedIds.add(subJobId);
          return { subJobId, idx, item };
        });

        setTableState((prev) => {
          const targetIdx = prev.rows.findIndex((r) => r.jobId === job.jobId);
          if (targetIdx === -1) return prev;
          const baseRow = prev.rows[targetIdx];
          const expanded: ExtractTableRow[] = subJobs.map(({ subJobId, idx, item }) => ({
            ...baseRow,
            rowId: subJobId,
            jobId: subJobId,
            displayOrder: baseRow.displayOrder + idx * 0.01,
            fileId: item.fileId,
            accessToken: item.accessToken,
            fileName: item.fileName,
            mimeType: item.mimeType,
            sizeBytes: item.sizeBytes,
            kind: item.kind,
            thumbnailUrl: idx === 0 ? baseRow.thumbnailUrl : null,
            status: 'extracting',
            uploadProgress: 100,
          }));
          return {
            ...prev,
            totalUploadedCount: prev.totalUploadedCount + Math.max(0, subJobs.length - 1),
            rows: [...prev.rows.slice(0, targetIdx), ...expanded, ...prev.rows.slice(targetIdx + 1)],
          };
        });

        const settledIds: string[] = [];
        await Promise.allSettled(
          subJobs.map(async ({ subJobId, idx, item }) => {
            if (idx > 0 && item.kind === 'image') {
              void loadThumbnailFromServerIfNeeded(subJobId, item.fileId, item.accessToken, item.mimeType);
            }
            await runExtractSlot(() =>
              executeIngestedJob({
                jobId: subJobId,
                fileId: item.fileId,
                accessToken: item.accessToken,
                contentSha256: idx === 0 ? job.contentSha256 : '',
              })
            );
            settledIds.push(subJobId);
          })
        );
        return settledIds;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Upload failed.';
        setTableState((prev) => ({
          ...prev,
          rows: prev.rows.map((r) =>
            r.jobId === job.jobId
              ? {
                  ...r,
                  status: 'failed',
                  errorMessage: message,
                  startedAt: null,
                  elapsedMs: Math.max(1, Date.now() - startTs),
                }
              : r
          ),
        }));
        return [job.jobId];
      }
    },
    [executeIngestedJob, loadThumbnailFromServerIfNeeded]
  );

  const prepareFilesToJobs = useCallback(
    async (validFiles: File[]): Promise<{ jobs: PreparedJob[]; skipped: string[] }> => {
      const jobs: PreparedJob[] = [];
      const skipped: string[] = [];

      for (const topFile of validFiles) {
        const parentFileId = `file-${crypto.randomUUID()}`;
        const ext = topFile.name.split('.').pop()?.toLowerCase() ?? '';

        if (ext === 'zip') {
          try {
            const unpacked = await unpackZipInBrowser(topFile, config.maxPdfMb);
            for (const notice of unpacked.skipped) {
              skipped.push(`${notice.fileName}: ${notice.reason}`);
            }

            for (const entry of unpacked.entries) {
              const entrySeq = nextFileSeqRef.current++;
              if (entry.kind === 'pdf') {
                const pdfSha256 = await computeFileSha256Hex(entry.file);
                originalPdfSourcesRef.current.set(`${parentFileId}::${entry.archivePath}`, {
                  file: entry.file,
                  sha256: pdfSha256,
                });
                const pages = await preparePdfExtractionPages({ file: entry.file, pdfSha256 });
                for (const pg of pages) {
                  const jobId = `job-${crypto.randomUUID()}`;
                  const pageSha256 =
                    pages.length === 1 ? pdfSha256 : await computeFileSha256Hex(pg.file);
                  if (pg.thumbnailUrl) createdObjectUrlsRef.current.add(pg.thumbnailUrl);
                  jobs.push({
                    jobId,
                    fileSeq: entrySeq,
                    displayOrder: nextDisplayOrderRef.current++,
                    parentFileId,
                    parentFileName: topFile.name,
                    archivePath: entry.archivePath,
                    sourceArchive: entry.sourceArchive,
                    pageNumber: pg.pageCount > 1 || pg.pageNumber === 1 ? pg.pageNumber : null,
                    kind: pg.kind,
                    file: pg.file,
                    contentSha256: pageSha256,
                    thumbnailUrl: pg.thumbnailUrl,
                  });
                }
              } else if (entry.kind === 'image') {
                const optimized = await optimizeImageForExtraction(entry.file);
                const contentSha256 = await computeFileSha256Hex(optimized);
                let thumb: string | null = null;
                if (isDisplayableImageMime(optimized.type)) {
                  thumb = URL.createObjectURL(optimized);
                  createdObjectUrlsRef.current.add(thumb);
                }
                jobs.push({
                  jobId: `job-${crypto.randomUUID()}`,
                  fileSeq: entrySeq,
                  displayOrder: nextDisplayOrderRef.current++,
                  parentFileId,
                  parentFileName: topFile.name,
                  archivePath: entry.archivePath,
                  sourceArchive: entry.sourceArchive,
                  pageNumber: null,
                  kind: 'image',
                  file: optimized,
                  contentSha256,
                  thumbnailUrl: thumb,
                });
              } else {
                const contentSha256 = await computeFileSha256Hex(entry.file);
                jobs.push({
                  jobId: `job-${crypto.randomUUID()}`,
                  fileSeq: entrySeq,
                  displayOrder: nextDisplayOrderRef.current++,
                  parentFileId,
                  parentFileName: topFile.name,
                  archivePath: entry.archivePath,
                  sourceArchive: entry.sourceArchive,
                  pageNumber: null,
                  kind: 'text',
                  file: entry.file,
                  contentSha256,
                  thumbnailUrl: null,
                });
              }
            }
          } catch (err) {
            skipped.push(
              `${topFile.name}: ${err instanceof Error ? err.message : 'Unable to unpack ZIP archive.'}`
            );
          }
          continue;
        }

        if (ext === 'pdf') {
          const fileSeq = nextFileSeqRef.current++;
          const pdfSha256 = await computeFileSha256Hex(topFile);
          originalPdfSourcesRef.current.set(`${parentFileId}::`, {
            file: topFile,
            sha256: pdfSha256,
          });
          const pages = await preparePdfExtractionPages({ file: topFile, pdfSha256 });
          for (const pg of pages) {
            const jobId = `job-${crypto.randomUUID()}`;
            const pageSha256 =
              pages.length === 1 ? pdfSha256 : await computeFileSha256Hex(pg.file);
            if (pg.thumbnailUrl) createdObjectUrlsRef.current.add(pg.thumbnailUrl);
            jobs.push({
              jobId,
              fileSeq,
              displayOrder: nextDisplayOrderRef.current++,
              parentFileId,
              parentFileName: topFile.name,
              archivePath: null,
              pageNumber: pg.pageNumber,
              kind: pg.kind,
              file: pg.file,
              contentSha256: pageSha256,
              thumbnailUrl: pg.thumbnailUrl,
            });
          }
          continue;
        }

        if (
          ext === 'jpg' ||
          ext === 'jpeg' ||
          ext === 'png' ||
          ext === 'webp' ||
          ext === 'heic' ||
          ext === 'heif'
        ) {
          const fileSeq = nextFileSeqRef.current++;
          const optimized = await optimizeImageForExtraction(topFile);
          const contentSha256 = await computeFileSha256Hex(optimized);
          let thumb: string | null = null;
          if (isDisplayableImageMime(optimized.type)) {
            thumb = URL.createObjectURL(optimized);
            createdObjectUrlsRef.current.add(thumb);
          }
          jobs.push({
            jobId: `job-${crypto.randomUUID()}`,
            fileSeq,
            displayOrder: nextDisplayOrderRef.current++,
            parentFileId,
            parentFileName: topFile.name,
            archivePath: null,
            pageNumber: null,
            kind: 'image',
            file: optimized,
            contentSha256,
            thumbnailUrl: thumb,
          });
          continue;
        }

        // DOCX / DOC / XLSX / CSV / TXT
        const fileSeq = nextFileSeqRef.current++;
        const contentSha256 = await computeFileSha256Hex(topFile);
        jobs.push({
          jobId: `job-${crypto.randomUUID()}`,
          fileSeq,
          displayOrder: nextDisplayOrderRef.current++,
          parentFileId,
          parentFileName: topFile.name,
          archivePath: null,
          pageNumber: null,
          kind: 'text',
          file: topFile,
          contentSha256,
          thumbnailUrl: null,
        });
      }

      return { jobs, skipped };
    },
    [config.maxPdfMb]
  );

  const handleFilesSelected = async (fileList: FileList | File[]) => {
    const picked = Array.from(fileList);
    if (picked.length === 0) return;

    setBannerError(null);
    setIntegrityWarning(null);
    setSkippedNotices([]);

    const validFiles: File[] = [];
    const validationErrors: string[] = [];
    for (const f of picked) {
      const check = validateExtractFile(f, config.maxPdfMb);
      if (!check.ok) {
        validationErrors.push(check.error);
      } else {
        validFiles.push(f);
      }
    }
    if (validationErrors.length > 0) {
      setBannerError(validationErrors[0]);
    }
    if (validFiles.length === 0) return;

    if (configLoaded && config.activeKeyCount === 0) {
      setBannerError(
        'No Gemini API keys are configured on the server yet. Please add at least one key in the Admin Dashboard.'
      );
      return;
    }

    let batchTicket = '';

    const batchStart = Date.now();
    setBatchStartedAt((prev) => prev ?? batchStart);
    setBatchFinishedAt(null);
    setPreparingBatch(true);

    let prepared: { jobs: PreparedJob[]; skipped: string[] };
    try {
      prepared = await prepareFilesToJobs(validFiles);
    } finally {
      setPreparingBatch(false);
    }

    if (prepared.skipped.length > 0) {
      setSkippedNotices((prev) => [...prev, ...prepared.skipped]);
    }
    if (prepared.jobs.length === 0) {
      if (validationErrors.length === 0) {
        setBannerError('No supported images, PDF pages, or readable documents were found.');
      }
      return;
    }

    // Store local files keyed by jobId so failed uploads can also be retried cleanly
    for (const j of prepared.jobs) {
      localFilesByJobIdRef.current.set(j.jobId, j.file);
    }

    // Create all rows immediately in Queued status, keyed by stable jobId and ordered by (fileSeq, pageNumber, rowIndex)
    const queuedRows: ExtractTableRow[] = prepared.jobs.map((job) => ({
      rowId: job.jobId,
      jobId: job.jobId,
      fileSeq: job.fileSeq,
      displayOrder: job.displayOrder,
      parentFileId: job.parentFileId,
      parentFileName: job.parentFileName,
      archivePath: job.archivePath,
      contentSha256: job.contentSha256,
      fileId: null,
      accessToken: null,
      fileName: job.file.name,
      mimeType: job.file.type || 'application/octet-stream',
      sizeBytes: job.file.size,
      kind: job.kind,
      sourceArchive: job.sourceArchive,
      pageNumber: job.pageNumber,
      rowIndex: 0,
      thumbnailUrl: job.thumbnailUrl,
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
    }));

    setTableState((prev) =>
      applyRowsUpdateWithDedup(
        prev,
        [...prev.rows, ...queuedRows].sort(compareExtractRows),
        queuedRows.length
      )
    );

    const submittedIds = new Set(prepared.jobs.map((j) => j.jobId));
    const settledIds: string[] = [];
    const runUploadSlot = createConcurrencyLimiter(activeConcurrency);
    const runExtractSlot = createConcurrencyLimiter(activeConcurrency);
    activeRunCountRef.current += 1;

    try {
      await Promise.allSettled(
        prepared.jobs.map(async (job) => {
          const doneIds = await processPreparedJob(
            job,
            batchTicket,
            submittedIds,
            runUploadSlot,
            runExtractSlot
          );
          settledIds.push(...doneIds);
        })
      );

      // Integrity check: verify set of submitted job IDs === set of settled job IDs
      const integrity: IntegrityCheckResult = verifyBatchIntegrity(submittedIds, settledIds);
      if (!integrity.ok) {
        const parts: string[] = [];
        if (integrity.missingIds.length > 0) {
          parts.push(`${integrity.missingIds.length} missing (${integrity.missingIds.join(', ')})`);
        }
        if (integrity.duplicateIds.length > 0) {
          parts.push(`${integrity.duplicateIds.length} duplicate (${integrity.duplicateIds.join(', ')})`);
        }
        if (integrity.unexpectedIds.length > 0) {
          parts.push(`${integrity.unexpectedIds.length} unexpected`);
        }
        setIntegrityWarning(
          `Batch integrity check detected mismatched job results: ${parts.join('; ')}. Please retry any failed rows.`
        );
      }
    } finally {
      activeRunCountRef.current = Math.max(0, activeRunCountRef.current - 1);
    }
  };

  const triggerReextract = async (row: ExtractTableRow, tryNextModel: boolean) => {
    // If the file never finished uploading (no fileId yet), retry upload + extraction using stored local File
    if (!row.fileId || !row.accessToken) {
      const localFile = localFilesByJobIdRef.current.get(row.jobId);
      if (!localFile) {
        setBannerError('Original local file is no longer in memory; please re-upload it.');
        return;
      }
      const syntheticJob: PreparedJob = {
        jobId: row.jobId,
        fileSeq: row.fileSeq ?? row.displayOrder,
        displayOrder: row.displayOrder,
        parentFileId: row.parentFileId,
        parentFileName: row.parentFileName,
        archivePath: row.archivePath,
        sourceArchive: row.sourceArchive,
        pageNumber: row.pageNumber,
        kind: row.kind,
        file: localFile,
        contentSha256: row.contentSha256,
        thumbnailUrl: row.thumbnailUrl,
      };
      // Clear cache entry for this content so retry re-runs extraction freshly
      const { selectedModel: modelChoice, allowFallback: fallbackEnabled } = modelPrefsRef.current;
      sessionCacheRef.current.delete(
        buildExtractionCacheKey({
          contentSha256: row.contentSha256,
          model: modelChoice,
          allowFallback: fallbackEnabled,
        })
      );
      await processPreparedJob(
        syntheticJob,
        batchTicketRef.current,
        new Set([row.jobId]),
        createConcurrencyLimiter(1),
        createConcurrencyLimiter(1)
      );
      return;
    }

    const excludeModels = tryNextModel ? row.triedModels : [];
    await executeIngestedJob({
      jobId: row.jobId,
      fileId: row.fileId,
      accessToken: row.accessToken,
      contentSha256: row.contentSha256,
      excludeModels,
      forceNextModel: tryNextModel,
      replaceExistingRowOnly: true,
      bypassCache: true,
    });
  };

  const handleRequestReextract = (row: ExtractTableRow, tryNextModel = false) => {
    if (row.manuallyEdited) {
      setReextractConfirm({ row, tryNextModel });
      return;
    }
    void triggerReextract(row, tryNextModel);
  };

  const openSourcePreviewForState = useCallback(
    (
      row: ExtractTableRow,
      setState: React.Dispatch<React.SetStateAction<SourcePreviewState | null>>,
      reqIdRef: React.MutableRefObject<number>
    ) => {
      const sourceKey = `${row.parentFileId}::${row.archivePath ?? ''}`;
      const pdfSource = row.kind === 'pdf' ? originalPdfSourcesRef.current.get(sourceKey) : undefined;
      const initial = resolveInitialSourcePreview({
        row,
        allRows: rowsRef.current,
        pdfSource,
      });
      setState(initial);

      if (initial.pdfSource) {
        const reqId = ++reqIdRef.current;
        const activePdfSource = initial.pdfSource;
        void renderPdfPagePreviewUrl({
          file: activePdfSource.file,
          pdfSha256: activePdfSource.sha256,
          pageNumber: initial.currentPage,
        }).then((rendered) => {
          if (reqIdRef.current !== reqId) return;
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  url: rendered.url ?? prev.url,
                  currentPage: rendered.pageNumber,
                  totalPages: rendered.pageCount,
                  loadingPage: false,
                }
              : null
          );
        });
      }
    },
    []
  );

  const navigateSourcePreviewState = useCallback(
    (
      setState: React.Dispatch<React.SetStateAction<SourcePreviewState | null>>,
      reqIdRef: React.MutableRefObject<number>,
      targetPage: number
    ) => {
      setState((prev) => {
        if (!prev || prev.totalPages <= 1) return prev;
        const nextPage = clampPreviewPage(targetPage, prev.totalPages);
        if (nextPage === prev.currentPage) return prev;

        if (prev.imageUrls) {
          return {
            ...prev,
            currentPage: nextPage,
            url: prev.imageUrls[nextPage - 1] ?? prev.url,
            loadingPage: false,
          };
        }

        if (prev.pdfSource) {
          const reqId = ++reqIdRef.current;
          const pdfSource = prev.pdfSource;
          void renderPdfPagePreviewUrl({
            file: pdfSource.file,
            pdfSha256: pdfSource.sha256,
            pageNumber: nextPage,
          }).then((rendered) => {
            if (reqIdRef.current !== reqId) return;
            setState((curr) =>
              curr
                ? {
                    ...curr,
                    url: rendered.url ?? curr.url,
                    currentPage: rendered.pageNumber,
                    totalPages: rendered.pageCount,
                    loadingPage: false,
                  }
                : null
            );
          });
          return {
            ...prev,
            currentPage: nextPage,
            loadingPage: true,
          };
        }

        return prev;
      });
    },
    []
  );

  const closeEditModal = useCallback(() => {
    setEditingRow(null);
    setEditPreview(null);
    setEditPreviewZoomed(false);
  }, []);

  const openEditModal = (row: ExtractTableRow) => {
    setEditingRow(row);
    setEditName(row.name ?? '');
    setEditIdNumber(row.idNumber ?? '');
    setEditIdType(row.idType ?? '');
    setEditNationality(row.nationality ?? '');
    setEditPreviewZoomed(false);
    openSourcePreviewForState(row, setEditPreview, editPreviewReqIdRef);
  };

  const handleSaveEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRow) return;
    const updatedRow = applyManualEditNormalization(editingRow, {
      name: editName,
      idNumber: editIdNumber,
      idType: editIdType,
      nationality: editNationality,
    });

    setTableState((prev) =>
      applyRowsUpdateWithDedup(
        prev,
        prev.rows.map((r) => (r.rowId === editingRow.rowId ? updatedRow : r))
      )
    );
    closeEditModal();
  };

  const handleConfirmDeleteRow = async () => {
    if (!deleteConfirmRow) return;
    const target = deleteConfirmRow;
    setDeleteConfirmRow(null);
    localFilesByJobIdRef.current.delete(target.jobId);
    setSelectedMergeIds((prev) => {
      if (!prev.has(target.rowId)) return prev;
      const next = new Set(prev);
      next.delete(target.rowId);
      return next;
    });

    const remainingWithSameFile = rowsRef.current.filter(
      (r) => r.rowId !== target.rowId && r.fileId && r.fileId === target.fileId
    );

    setTableState((prev) => {
      const nextRows = prev.rows.filter((r) => r.rowId !== target.rowId);
      if (nextRows.length === 0) {
        return EMPTY_TABLE_STATE;
      }
      return {
        ...prev,
        rows: nextRows,
      };
    });

    if (target.fileId && target.accessToken && remainingWithSameFile.length === 0) {
      await extractApi.deleteFile(target.fileId, target.accessToken).catch(() => {});
    }
  };

  const handleClearAll = async () => {
    const current = rowsRef.current;
    localFilesByJobIdRef.current.clear();
    originalPdfSourcesRef.current.clear();
    cleanedRemovedRowIdsRef.current.clear();
    sessionCacheRef.current.clear();
    nextFileSeqRef.current = 0;
    nextDisplayOrderRef.current = 1;
    clearPdfRenderCache();
    setSelectedMergeIds(new Set());
    setIntegrityWarning(null);
    setTableState(EMPTY_TABLE_STATE);
    setBatchStartedAt(null);
    setBatchFinishedAt(null);
    setSkippedNotices([]);
    setBannerError(null);
    if (current.length === 0) return;

    const uniqueFiles = new Map<string, string>();
    for (const r of current) {
      if (r.fileId && r.accessToken) uniqueFiles.set(r.fileId, r.accessToken);
    }
    await Promise.all(
      Array.from(uniqueFiles.entries()).map(([fId, tok]) =>
        extractApi.deleteFile(fId, tok).catch(() => {})
      )
    );
  };

  const toggleMergeSelection = (rowId: string) => {
    setSelectedMergeIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) {
        next.delete(rowId);
      } else {
        next.add(rowId);
      }
      return next;
    });
  };

  const handleMergeSelectedRows = () => {
    if (selectedMergeIds.size < 2) return;
    setTableState((prev) =>
      applyRowsUpdateWithDedup(prev, mergeExtractRows(prev.rows, selectedMergeIds))
    );
    setSelectedMergeIds(new Set());
  };

  const handleCopyColumn = async (col: 'name' | 'idNumber' | 'nationality') => {
    const text = formatColumnCopyText(rows, col);
    if (!text) return;
    if (await copyTextToClipboard(text)) {
      markCopied(`col:${col}`);
    }
  };

  const handleCopyRow = async (row: ExtractTableRow) => {
    const text = formatRowCopyText(row);
    if (await copyTextToClipboard(text)) {
      markCopied(`row:${row.rowId}`);
    }
  };

  const handleCopyCellValue = async (
    key: string,
    row: ExtractTableRow,
    col: 'name' | 'idNumber' | 'nationality'
  ) => {
    const value = formatCellCopyValue(row, col);
    if (!value || value === '-') return;
    if (await copyTextToClipboard(value)) {
      markCopied(key);
    }
  };

  const handleCopyAllRows = async () => {
    if (rows.length === 0) return;
    const text = rows.map((r) => formatRowCopyText(r)).join('\n');
    if (await copyTextToClipboard(text)) {
      markCopied('all-rows');
    }
  };

  const handleExportCsv = () => {
    if (rows.length === 0) return;
    const csv = `\uFEFF${buildExtractCsvContent(rows)}`;
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `azhar-kashaf-extracted-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const totalBatchMs = useMemo(() => {
    if (batchStartedAt === null || rows.length === 0) return 0;
    const end = hasActiveWork ? tickNow : batchFinishedAt ?? tickNow;
    return Math.max(0, end - batchStartedAt);
  }, [batchStartedAt, batchFinishedAt, hasActiveWork, rows.length, tickNow]);

  const averagePerFileMs = useMemo(() => {
    const finished = rows.filter((r) => r.status === 'done' || r.status === 'failed');
    if (finished.length === 0) return 0;
    const sum = finished.reduce((acc, r) => acc + r.elapsedMs, 0);
    return Math.round(sum / finished.length);
  }, [rows]);

  const canTryAnotherModel = (row: ExtractTableRow) => {
    return row.triedModels.length < modelsList.length;
  };

  const getStatusLabel = (row: ExtractTableRow): { text: string; badgeClass: string } => {
    if (row.status === 'queued') {
      return {
        text: 'Queued',
        badgeClass:
          'bg-[var(--ck-surface-2)] border border-[var(--ck-border)] ck-text-muted',
      };
    }
    if (row.status === 'uploading' || row.status === 'extracting') {
      return {
        text: 'Processing',
        badgeClass: 'ck-gold-tint',
      };
    }
    if (row.status === 'failed') {
      return {
        text: 'Failed',
        badgeClass:
          'bg-rose-100 text-rose-700 border border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/30',
      };
    }
    return {
      text: 'Done',
      badgeClass:
        'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30',
    };
  };

  const batchCompletionPct =
    progressSummary.total > 0
      ? Math.round(((progressSummary.done + progressSummary.failed) / progressSummary.total) * 100)
      : 0;

  const openRowPreview = useCallback(
    (row: ExtractTableRow) => {
      openSourcePreviewForState(row, setPreviewModal, previewReqIdRef);
    },
    [openSourcePreviewForState]
  );

  const goToPreviewPage = useCallback(
    (targetPage: number) => {
      navigateSourcePreviewState(setPreviewModal, previewReqIdRef, targetPage);
    },
    [navigateSourcePreviewState]
  );

  const goToEditPreviewPage = useCallback(
    (targetPage: number) => {
      navigateSourcePreviewState(setEditPreview, editPreviewReqIdRef, targetPage);
    },
    [navigateSourcePreviewState]
  );

  useEffect(() => {
    if (!editingRow) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeEditModal();
      } else if (
        e.key === 'ArrowLeft' &&
        editPreview &&
        editPreview.totalPages > 1 &&
        shouldHandlePreviewArrowKey(e.target as HTMLElement | null)
      ) {
        e.preventDefault();
        goToEditPreviewPage(editPreview.currentPage - 1);
      } else if (
        e.key === 'ArrowRight' &&
        editPreview &&
        editPreview.totalPages > 1 &&
        shouldHandlePreviewArrowKey(e.target as HTMLElement | null)
      ) {
        e.preventDefault();
        goToEditPreviewPage(editPreview.currentPage + 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingRow, editPreview, closeEditModal, goToEditPreviewPage]);

  useEffect(() => {
    if (!previewModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPreviewModal(null);
      } else if (e.key === 'ArrowLeft' && previewModal.totalPages > 1) {
        e.preventDefault();
        goToPreviewPage(previewModal.currentPage - 1);
      } else if (e.key === 'ArrowRight' && previewModal.totalPages > 1) {
        e.preventDefault();
        goToPreviewPage(previewModal.currentPage + 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewModal, goToPreviewPage]);

  const handlePreviewTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    if (!t) return;
    previewTouchStartRef.current = { x: t.clientX, y: t.clientY };
  };

  const handlePreviewTouchEnd = (e: React.TouchEvent) => {
    const start = previewTouchStartRef.current;
    previewTouchStartRef.current = null;
    if (!start || !previewModal || previewModal.totalPages <= 1) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) {
      if (dx < 0) {
        goToPreviewPage(previewModal.currentPage + 1);
      } else {
        goToPreviewPage(previewModal.currentPage - 1);
      }
    }
  };

  return (
    <section className="max-w-[1200px] mx-auto px-4 sm:px-6 space-y-6 pb-6">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 pt-1">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full ck-gold-tint text-[11px] font-bold uppercase tracking-wider">
            <Sparkles className="w-3 h-3" />
            <span>AI Document Intelligence</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-extrabold font-display tracking-tight ck-text-main">
            Extract Identity &amp; Document Data
          </h1>
          <p className="text-xs sm:text-sm ck-text-muted max-w-2xl">
            Upload passports, Iqamas, national IDs, multi-page PDFs, or ZIP archives to extract structured Name, ID Number, and Nationality columns cleanly.
          </p>
        </div>

        <div className="flex items-center gap-2 text-xs ck-text-muted shrink-0">
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl ck-surface-recessed font-semibold">
            <ShieldCheck className="w-3.5 h-3.5 text-[#D9A441]" />
            <span>Auto-deduplicates repeated IDs</span>
          </span>
        </div>
      </div>

      {/* Engine Config & Telemetry Card */}
      <div className="ck-card relative p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4">
        {hasActiveWork && (
          <div
            className="absolute inset-x-0 top-0 h-0.5 rounded-t-[20px] overflow-hidden bg-gradient-to-r from-[#D9A441] via-[#F2CA6B] to-[#D9A441] animate-pulse"
            aria-hidden="true"
          />
        )}

        <div className="flex flex-wrap items-end gap-3.5">
          <div>
            <label
              htmlFor="extract-model-select"
              className="block text-[10px] font-bold uppercase tracking-widest ck-text-muted mb-1.5"
            >
              AI Vision Model
            </label>
            <select
              id="extract-model-select"
              value={selectedModel}
              onChange={(e) => {
                const nextModel = e.target.value;
                setSelectedModel(nextModel);
                saveExtractModelPrefs({ selectedModel: nextModel, allowFallback });
              }}
              className="ck-input px-3.5 py-2 text-xs sm:text-sm font-semibold cursor-pointer bg-[var(--ck-surface-2)]"
            >
              <option value="auto">Auto (recommended)</option>
              {modelsList.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          {selectedModel !== 'auto' && (
            <label className="inline-flex items-center gap-2.5 text-xs font-semibold ck-text-main ck-surface-recessed px-3 py-2 rounded-xl cursor-pointer select-none">
              <input
                type="checkbox"
                checked={allowFallback}
                onChange={(e) => {
                  const nextFallback = e.target.checked;
                  setAllowFallback(nextFallback);
                  saveExtractModelPrefs({ selectedModel, allowFallback: nextFallback });
                }}
                className="sr-only peer"
              />
              <span
                aria-hidden="true"
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                  allowFallback
                    ? 'bg-[#D9A441] border-[#D9A441]'
                    : 'bg-[var(--ck-surface-3)] border-[var(--ck-border-strong)]'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                    allowFallback ? 'translate-x-4' : 'translate-x-0.5'
                  }`}
                />
              </span>
              <span>Allow fallback</span>
            </label>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full ck-surface-recessed ck-text-muted font-semibold">
            <Sparkles className="w-3.5 h-3.5 text-[#D9A441]" />
            <span>Source: AI Vision Extraction</span>
          </span>
          <span
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 dark:bg-emerald-500/12 dark:border-emerald-500/30 dark:text-emerald-300 font-bold tabular-nums"
            data-testid="extract-progress-count"
          >
            {progressSummary.total === 0
              ? '0 Jobs'
              : `${progressSummary.done} of ${progressSummary.total} done`}
            {progressSummary.failed > 0 && (
              <span className="text-rose-700 dark:text-rose-300">
                &middot; {progressSummary.failed} failed
              </span>
            )}
          </span>
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full ck-gold-tint font-bold tabular-nums font-mono">
            <Clock className="w-3.5 h-3.5" />
            <span>{formatElapsedTimer(totalBatchMs)}</span>
            {averagePerFileMs > 0 && (
              <span className="font-sans font-semibold opacity-85">
                &middot; Avg {formatElapsedTimer(averagePerFileMs)}/job
              </span>
            )}
          </span>
        </div>
      </div>

      {/* Active API Key Usage & Quota Ribbon */}
      {quota && (
        <div className="ck-card-compact px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-bold ck-text-main">
              <KeyRound className="w-3.5 h-3.5 text-[#D9A441]" />
              {quota.totalKeys === 0
                ? 'No API Keys Configured'
                : quota.totalKeys === 1
                ? 'API Key 1 of 1'
                : `Active Key ${quota.activeKeyNumber} of ${quota.totalKeys}`}
            </span>

            {quota.totalKeys > 1 && (
              <span className="px-2 py-0.5 rounded-full ck-surface-recessed ck-text-muted font-semibold">
                {quota.keysUsedToday}/{quota.totalKeys} Keys Used
              </span>
            )}

            {quota.exhaustedKeysCount > 0 && (
              <span className="px-2 py-0.5 rounded-full bg-rose-50 border border-rose-200 text-rose-700 dark:bg-rose-500/15 dark:border-rose-500/30 dark:text-rose-300 font-semibold">
                {quota.exhaustedKeysCount} Cooldown / Exhausted
              </span>
            )}

            {quota.activeKeyStatus === 'cooldown' && (
              <span className="px-2 py-0.5 rounded-full ck-gold-tint font-semibold">
                Cooldown
              </span>
            )}

            {quota.activeKeyStatus === 'ready' && (quota.cooledDownModels?.length ?? 0) > 0 && (
              <span className="px-2 py-0.5 rounded-full ck-gold-tint font-semibold">
                {quota.cooledDownModels!.map((m) => getShortModelBadge(m)).join(', ')} Cooldown &middot; Fallback Ready
              </span>
            )}
          </div>

          {quota.totalKeys > 0 &&
            (() => {
              const tube = getQuotaTubeTone(quota.remainingPct, quota.activeKeyStatus);
              return (
                <div
                  className="flex flex-wrap items-center gap-2.5 ml-auto"
                  title={`Key #${quota.activeKeyNumber}: ${quota.tokensUsedToday.toLocaleString()} tokens used today, ${quota.tokensRemaining.toLocaleString()} left out of ${quota.dailyTokenBudget.toLocaleString()} daily token budget (${quota.requestsToday} requests).`}
                >
                  <span className="text-[11px] font-semibold ck-text-muted tabular-nums">
                    Used:{' '}
                    <strong className="ck-text-main font-mono">
                      {formatCompactTokenCount(quota.tokensUsedToday)}
                    </strong>{' '}
                    &middot; Left:{' '}
                    <strong className={`${tube.textClass} font-mono`}>
                      {formatCompactTokenCount(quota.tokensRemaining)}
                    </strong>{' '}
                    <span className="opacity-75 font-mono">
                      / {formatCompactTokenCount(quota.dailyTokenBudget)} tokens
                    </span>
                  </span>

                  <div className="flex items-center gap-1.5">
                    <div
                      className="h-2.5 w-28 sm:w-36 rounded-full bg-[var(--ck-surface-3)] overflow-hidden border ck-border-hairline"
                      role="progressbar"
                      aria-valuenow={quota.remainingPct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label="Active API key remaining token quota"
                    >
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${tube.barClass}`}
                        style={{ width: `${quota.remainingPct}%` }}
                      />
                    </div>
                    <span
                      className={`px-1.5 py-0.5 rounded-md border text-[10px] font-extrabold font-mono tabular-nums ${tube.badgeClass}`}
                    >
                      {quota.remainingPct}%
                    </span>
                  </div>
                </div>
              );
            })()}
        </div>
      )}

      {/* Adaptive Upload Dropzone Card */}
      <div className="ck-card p-4 sm:p-5 space-y-3.5">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={EXTRACT_UPLOAD_RULES.accept}
          onChange={(e) => {
            if (e.target.files) {
              void handleFilesSelected(e.target.files);
            }
            e.target.value = '';
          }}
          className="hidden"
        />

        {rows.length === 0 ? (
          <div
            role="button"
            tabIndex={0}
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragActive(false);
              if (e.dataTransfer.files?.length) {
                void handleFilesSelected(e.dataTransfer.files);
              }
            }}
            className={`border-2 border-dashed rounded-2xl p-6 sm:p-8 text-center transition cursor-pointer ${
              dragActive
                ? 'border-[#D9A441] bg-[#FBF3DE]/60 dark:bg-[rgba(232,185,79,0.08)]'
                : 'border-[var(--ck-border-strong)] hover:border-[#D9A441] bg-[var(--ck-surface-2)]/60'
            }`}
          >
            <div className="space-y-3 max-w-2xl mx-auto">
              <div className="w-12 h-12 rounded-2xl ck-surface-recessed shadow-xs flex items-center justify-center mx-auto text-[#D9A441]">
                {preparingBatch ? (
                  <Loader2 className="w-5 h-5 animate-spin" />
                ) : (
                  <Upload className="w-5 h-5" />
                )}
              </div>
              <div className="space-y-1">
                <div className="text-sm sm:text-base font-extrabold font-display ck-text-main">
                  {preparingBatch
                    ? 'Unpacking archives & preparing PDF pages...'
                    : 'Drop images, PDFs, ZIP archives, Word, or Excel/CSV documents here'}
                </div>
                <div className="text-xs ck-text-muted">
                  or click to select multiple files &middot; up to {config.maxPdfMb} MB per PDF/ZIP
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1">
                {['PASSPORTS', 'IQAMA ID', 'NATIONAL CARDS', 'VISAS', 'PDF / ZIP / DOCX'].map(
                  (tag) => (
                    <span
                      key={tag}
                      className="px-2.5 py-0.5 rounded-full text-[10px] font-bold tracking-wider uppercase ck-surface-recessed ck-text-muted"
                    >
                      {tag}
                    </span>
                  )
                )}
              </div>

              <div className="text-[11px] ck-text-muted opacity-80">
                Accepted: JPG, JPEG, PNG, WEBP, HEIC, PDF (1 job/page), ZIP (nested supported), DOCX, DOC, XLSX, CSV, TXT
                {` · Parallel concurrency: ${activeConcurrency}`}
              </div>
            </div>
          </div>
        ) : (
          <div
            role="button"
            tabIndex={0}
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragActive(false);
              if (e.dataTransfer.files?.length) {
                void handleFilesSelected(e.dataTransfer.files);
              }
            }}
            className={`border border-dashed rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 transition cursor-pointer ${
              dragActive
                ? 'border-[#D9A441] bg-[#FBF3DE]/60 dark:bg-[rgba(232,185,79,0.08)]'
                : 'border-[var(--ck-border-strong)] hover:border-[#D9A441] bg-[var(--ck-surface-2)]/50'
            }`}
          >
            <div className="flex items-center gap-2.5 text-xs sm:text-sm">
              <div className="w-7 h-7 rounded-lg ck-gold-tint flex items-center justify-center shrink-0">
                {preparingBatch ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Plus className="w-4 h-4" />
                )}
              </div>
              <span className="font-bold ck-text-main">
                {preparingBatch
                  ? 'Unpacking archives & preparing PDF pages...'
                  : 'Add more files (PDF, images, ZIP, DOCX)'}
              </span>
              <span className="hidden md:inline text-xs ck-text-muted">
                &middot; Max {config.maxPdfMb} MB per archive &middot; Concurrency {activeConcurrency}
              </span>
            </div>
            <span className="ck-btn-secondary px-3 py-1.5 rounded-lg text-xs font-bold">
              Browse Files
            </span>
          </div>
        )}

        {bannerError && (
          <div className="flex items-start gap-2.5 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 text-rose-800 dark:text-rose-300 rounded-xl px-4 py-3 text-xs sm:text-sm">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
            <span className="flex-1">{bannerError}</span>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              aria-label="Dismiss error"
              className="text-rose-500 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {integrityWarning && (
          <div className="flex items-start gap-2.5 bg-amber-50 dark:bg-amber-500/10 border border-amber-300 dark:border-amber-500/30 text-amber-900 dark:text-amber-200 rounded-xl px-4 py-3 text-xs sm:text-sm">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-400" />
            <span className="flex-1">{integrityWarning}</span>
            <button
              type="button"
              onClick={() => setIntegrityWarning(null)}
              aria-label="Dismiss integrity warning"
              className="text-amber-700 hover:text-amber-900 dark:text-amber-400 dark:hover:text-amber-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {skippedNotices.length > 0 && (
          <div className="bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 text-amber-900 dark:text-amber-200 rounded-xl px-4 py-3 text-xs space-y-1">
            <div className="font-bold">Some archive items were skipped:</div>
            <ul className="list-disc list-inside space-y-0.5">
              {skippedNotices.slice(0, 6).map((msg, i) => (
                <li key={i}>{msg}</li>
              ))}
              {skippedNotices.length > 6 && (
                <li>...and {skippedNotices.length - 6} more skipped file(s).</li>
              )}
            </ul>
          </div>
        )}
      </div>

      {/* ALL FILES DATA Card */}
      <div className="ck-card relative p-4 sm:p-5 space-y-3.5">
        {hasActiveWork && (
          <div className="absolute inset-x-0 top-0 h-1 rounded-t-[20px] overflow-hidden bg-[var(--ck-surface-3)]" aria-hidden="true">
            <div
              className="h-full bg-gradient-to-r from-[#D9A441] via-[#E8B94F] to-emerald-500 transition-all duration-300"
              style={{ width: `${Math.max(8, batchCompletionPct)}%` }}
            />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-lg bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 flex items-center justify-center text-emerald-600 dark:text-emerald-400">
              <Users className="w-4 h-4" />
            </div>
            <h2 className="text-sm font-extrabold font-display tracking-wide uppercase ck-text-main">
              ALL FILES DATA
            </h2>
            {hasActiveWork && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full ck-gold-tint text-[10px] font-bold">
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>Processing batch...</span>
              </span>
            )}
          </div>

          {rows.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {selectedMergeIds.size >= 2 && (
                <button
                  type="button"
                  onClick={handleMergeSelectedRows}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 dark:border-amber-500/35 dark:bg-amber-500/15 dark:hover:bg-amber-500/25 text-xs font-bold text-amber-900 dark:text-amber-200 transition cursor-pointer"
                >
                  <GitMerge className="w-3.5 h-3.5" />
                  <span>Merge Selected ({selectedMergeIds.size})</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleExportCsv}
                className="ck-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[#D9A441]" />
                <span>Export CSV</span>
              </button>
              <button
                type="button"
                onClick={handleCopyAllRows}
                className="ck-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer"
              >
                {copiedKey === 'all-rows' ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Copied All</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 ck-text-muted" />
                    <span>Copy All Rows</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={handleClearAll}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold ck-text-muted hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 transition cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
                <span>CLEAR</span>
              </button>
            </div>
          )}
        </div>

        {(tableState.totalUploadedCount > 0 || rows.length > 0) && (
          <div
            data-testid="extract-dedup-summary"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2 rounded-xl ck-surface-recessed text-xs ck-text-muted"
          >
            <span>
              Total files uploaded:{' '}
              <strong className="ck-text-main font-mono">{dedupSummary.totalFilesUploaded}</strong>
            </span>
            <span className="opacity-40" aria-hidden="true">
              &middot;
            </span>
            <span>
              Unique IDs:{' '}
              <strong className="text-emerald-700 dark:text-emerald-400 font-mono">
                {dedupSummary.uniqueIdCount}
              </strong>
            </span>
            <span className="opacity-40" aria-hidden="true">
              &middot;
            </span>
            <span>
              Duplicate IDs removed:{' '}
              <strong
                className={`font-mono ${
                  dedupSummary.duplicateIdsRemovedCount > 0
                    ? 'ck-gold-text'
                    : 'ck-text-main'
                }`}
              >
                {dedupSummary.duplicateIdsRemovedCount}
              </strong>
            </span>
            <span className="opacity-40" aria-hidden="true">
              &middot;
            </span>
            <span className="min-w-0 break-all">
              Repeated IDs:{' '}
              {dedupSummary.repeatedIdValues.length > 0 ? (
                <strong className="font-mono ck-text-main">
                  {dedupSummary.repeatedIdValues.join(', ')}
                </strong>
              ) : (
                <span className="opacity-75">None</span>
              )}
            </span>
          </div>
        )}

        <div className="border ck-border-hairline rounded-xl overflow-hidden bg-[var(--ck-surface)]">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse min-w-[820px]">
              <thead>
                <tr className="border-b ck-border-hairline bg-[var(--ck-surface-2)] text-[10px] font-bold uppercase tracking-widest ck-text-muted">
                  <th className="py-3 px-4 w-[225px]">IMAGE / FILE</th>
                  <th className="py-3 px-4">
                    <div className="inline-flex items-center gap-1.5">
                      <span>NAME</span>
                      <button
                        type="button"
                        onClick={() => handleCopyColumn('name')}
                        title="Copy all names (vertical)"
                        aria-label="Copy all names"
                        className="p-1 rounded hover:bg-[var(--ck-surface-3)] ck-text-muted hover:text-[var(--ck-text)] transition cursor-pointer"
                      >
                        {copiedKey === 'col:name' ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </th>
                  <th className="py-3 px-4">
                    <div className="inline-flex items-center gap-1.5">
                      <span>PASSPORT / IQAMA / NATIONAL ID</span>
                      <button
                        type="button"
                        onClick={() => handleCopyColumn('idNumber')}
                        title="Copy all ID numbers (vertical)"
                        aria-label="Copy all ID numbers"
                        className="p-1 rounded hover:bg-[var(--ck-surface-3)] ck-text-muted hover:text-[var(--ck-text)] transition cursor-pointer"
                      >
                        {copiedKey === 'col:idNumber' ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </th>
                  <th className="py-3 px-4">
                    <div className="inline-flex items-center gap-1.5">
                      <span>NATIONALITY</span>
                      <button
                        type="button"
                        onClick={() => handleCopyColumn('nationality')}
                        title="Copy all nationalities (vertical)"
                        aria-label="Copy all nationalities"
                        className="p-1 rounded hover:bg-[var(--ck-surface-3)] ck-text-muted hover:text-[var(--ck-text)] transition cursor-pointer"
                      >
                        {copiedKey === 'col:nationality' ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </th>
                  <th className="py-3 px-4 text-right">ACTIONS</th>
                </tr>
              </thead>
              {rows.length > 0 && (
                <tbody className="divide-y divide-[var(--ck-border)] text-xs sm:text-sm">
                  {rows.map((row) => {
                  const isBusy =
                    row.status === 'queued' || row.status === 'uploading' || row.status === 'extracting';
                  const liveMs =
                    (row.status === 'uploading' || row.status === 'extracting') && row.startedAt
                      ? Math.max(0, tickNow - row.startedAt)
                      : row.elapsedMs;
                  const statusInfo = getStatusLabel(row);

                  return (
                    <tr
                      key={row.rowId}
                      data-job-id={row.jobId}
                      className={`group transition ${
                        row.status === 'failed'
                          ? 'bg-rose-50/40 dark:bg-rose-500/8'
                          : 'hover:bg-[var(--ck-surface-2)]/60'
                      }`}
                    >
                      {/* Col 1: IMAGE / FILE */}
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2.5">
                          <input
                            type="checkbox"
                            checked={selectedMergeIds.has(row.rowId)}
                            onChange={() => toggleMergeSelection(row.rowId)}
                            disabled={isBusy}
                            title="Select row to merge manually"
                            aria-label={`Select ${row.fileName} to merge`}
                            className="w-3.5 h-3.5 accent-[#D9A441] rounded shrink-0 cursor-pointer disabled:opacity-40"
                          />
                          <button
                            type="button"
                            onClick={() => openRowPreview(row)}
                            title="Preview file"
                            className="w-10 h-10 rounded-lg border ck-border-hairline bg-[var(--ck-surface-2)] overflow-hidden flex items-center justify-center shrink-0 cursor-pointer hover:border-[#D9A441] transition"
                          >
                            {row.thumbnailUrl ? (
                              <img
                                src={row.thumbnailUrl}
                                alt={row.fileName}
                                className="w-full h-full object-cover"
                              />
                            ) : row.kind === 'pdf' ? (
                              <FileText className="w-5 h-5 text-rose-500 dark:text-rose-400" />
                            ) : row.sourceArchive ? (
                              <FileArchive className="w-5 h-5 text-[#D9A441]" />
                            ) : (
                              <FileText className="w-5 h-5 ck-text-muted" />
                            )}
                          </button>
                          <div className="min-w-0 max-w-[130px]">
                            <div
                              className="text-xs font-semibold ck-text-main truncate"
                              title={row.archivePath ? `${row.parentFileName} / ${row.archivePath}` : row.fileName}
                            >
                              {row.fileName}
                            </div>
                            <div className="text-[10px] ck-text-muted flex items-center gap-1 flex-wrap">
                              <span>{formatBytes(row.sizeBytes)}</span>
                              {row.pageNumber !== null && (
                                <span className="px-1 rounded bg-[var(--ck-surface-2)] border ck-border-hairline ck-text-main font-mono font-semibold">
                                  p.{row.pageNumber}
                                </span>
                              )}
                            </div>
                            {row.status === 'uploading' && (
                              <div className="mt-1 w-full h-1.5 bg-[var(--ck-surface-3)] rounded-full overflow-hidden">
                                <div
                                  className="h-full bg-[#D9A441] transition-all duration-150"
                                  style={{ width: `${row.uploadProgress}%` }}
                                />
                              </div>
                            )}
                          </div>
                        </div>
                      </td>

                      {/* Col 2: NAME */}
                      <td className="py-3 px-4">
                        <ExtractNameCell
                          row={row}
                          copiedKey={copiedKey}
                          onCopy={() =>
                            handleCopyCellValue(`cell:name:${row.rowId}`, row, 'name')
                          }
                        />
                      </td>

                      {/* Col 3: PASSPORT / IQAMA / NATIONAL ID */}
                      <td className="py-3 px-4">
                        {isBusy && !row.idNumber ? (
                          <div
                            className="h-6 w-28 rounded-md bg-[var(--ck-surface-3)] animate-pulse"
                            aria-label="Extracting ID number"
                          />
                        ) : (
                          <div className="space-y-1">
                            <div className="inline-flex items-center gap-1.5">
                              <span
                                className={`inline-flex items-center px-2.5 py-1 rounded-md font-mono text-xs font-semibold ${
                                  row.idNumber
                                    ? 'ck-gold-tint'
                                    : 'ck-surface-recessed ck-text-muted'
                                }`}
                              >
                                {row.idNumber || '-'}
                              </span>
                              {row.idNumber && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleCopyCellValue(`cell:id:${row.rowId}`, row, 'idNumber')
                                  }
                                  title="Copy ID number"
                                  aria-label="Copy ID number"
                                  className="p-1 rounded-md hover:bg-[var(--ck-surface-2)] ck-text-muted hover:text-[var(--ck-text)] transition cursor-pointer"
                                >
                                  {copiedKey === `cell:id:${row.rowId}` ? (
                                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                  ) : (
                                    <Copy className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              )}
                            </div>

                            {row.idType === 'passport' && row.mrzMismatch && row.mrzDocumentNumber && (
                              <div className="flex items-center gap-1 flex-wrap">
                                <span
                                  className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300 dark:border dark:border-rose-500/30"
                                  title={row.warnings?.join('; ')}
                                >
                                  <AlertTriangle className="w-2.5 h-2.5" />
                                  MRZ mismatch ({row.mrzDocumentNumber})
                                </span>
                              </div>
                            )}

                            {row.status === 'done' &&
                              (row.checkIdWarning || row.warnings?.includes('check ID')) && (
                                <div>
                                  <span
                                    className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300 dark:border dark:border-amber-500/30"
                                    title="10-digit ID failed Luhn checksum — verify digits"
                                  >
                                    <AlertTriangle className="w-2.5 h-2.5" />
                                    check ID
                                  </span>
                                </div>
                              )}

                            {row.status === 'done' && row.unclearFields?.includes('id_number') && (
                              <div>
                                <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300 dark:border dark:border-amber-500/30">
                                  <AlertTriangle className="w-2.5 h-2.5" />
                                  Unclear ID — review
                                </span>
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      {/* Col 4: NATIONALITY */}
                      <td className="py-3 px-4">
                        {isBusy && !row.nationality ? (
                          <div
                            className="h-5 w-24 rounded-md bg-[var(--ck-surface-3)] animate-pulse"
                            aria-label="Extracting nationality"
                          />
                        ) : (
                          <ExtractNationalityCell
                            row={row}
                            copiedKey={copiedKey}
                            onCopy={() =>
                              handleCopyCellValue(
                                `cell:nat:${row.rowId}`,
                                row,
                                'nationality'
                              )
                            }
                          />
                        )}
                      </td>

                      {/* Col 5: ACTIONS */}
                      <td className="py-3 px-4 text-right">
                        <div className="flex flex-col items-end gap-1.5">
                          <div className="inline-flex items-center gap-1.5">
                            {/* Per-row status + timer */}
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold font-mono tabular-nums ${statusInfo.badgeClass}`}
                              title={row.errorMessage ?? undefined}
                            >
                              {(row.status === 'uploading' || row.status === 'extracting') && (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              )}
                              <span>{statusInfo.text}</span>
                              {liveMs > 0 && <span>({formatElapsedTimer(liveMs)})</span>}
                            </span>

                            {row.status === 'failed' && (
                              <button
                                type="button"
                                onClick={() => handleRequestReextract(row, false)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 dark:border-rose-500/35 dark:bg-rose-500/15 dark:hover:bg-rose-500/25 text-rose-800 dark:text-rose-200 text-xs font-bold cursor-pointer"
                              >
                                <RefreshCw className="w-3 h-3" />
                                <span>Retry</span>
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => handleCopyRow(row)}
                              disabled={isBusy}
                              className="ck-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer disabled:opacity-40"
                            >
                              {copiedKey === `row:${row.rowId}` ? (
                                <>
                                  <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                  <span>Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3.5 h-3.5 ck-text-muted" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>

                            <button
                              type="button"
                              onClick={() => handleRequestReextract(row, false)}
                              disabled={isBusy || (!row.fileId && !localFilesByJobIdRef.current.has(row.jobId))}
                              title="Re-extract this file"
                              aria-label="Re-extract file"
                              className="p-1.5 rounded-lg ck-text-muted hover:text-[var(--ck-text)] hover:bg-[var(--ck-surface-2)] transition cursor-pointer disabled:opacity-40"
                            >
                              <RefreshCw className={`w-4 h-4 ${isBusy ? 'animate-spin' : ''}`} />
                            </button>

                            <button
                              type="button"
                              onClick={() => openEditModal(row)}
                              disabled={isBusy}
                              title="Edit extracted fields"
                              aria-label="Edit row"
                              className="p-1.5 rounded-lg ck-text-muted hover:text-[var(--ck-text)] hover:bg-[var(--ck-surface-2)] transition cursor-pointer disabled:opacity-40"
                            >
                              <Pencil className="w-4 h-4" />
                            </button>

                            <button
                              type="button"
                              onClick={() => setDeleteConfirmRow(row)}
                              title="Delete row and file"
                              aria-label="Delete row"
                              className="p-1.5 rounded-lg text-rose-500 dark:text-rose-400 hover:text-rose-700 dark:hover:text-rose-200 hover:bg-rose-50 dark:hover:bg-rose-500/15 transition cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>

                          <div className="flex items-center gap-2 text-[10px] ck-text-muted">
                            {row.modelUsed && (
                              <span className="font-mono">{getShortModelBadge(row.modelUsed)}</span>
                            )}
                            {row.manuallyEdited && (
                              <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300 font-semibold">
                                Edited
                              </span>
                            )}
                            {row.status === 'done' && row.needsReview && (
                              <span
                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 dark:bg-amber-500/15 dark:text-amber-300 font-semibold"
                                title={row.warnings?.join('\n') || 'Flagged for manual review'}
                              >
                                <AlertTriangle className="w-2.5 h-2.5" />
                                Review
                              </span>
                            )}
                            {row.status === 'failed' && row.errorMessage && (
                              <span
                                className="text-rose-600 dark:text-rose-400 max-w-[180px] truncate"
                                title={row.errorMessage}
                              >
                                {row.errorMessage}
                              </span>
                            )}
                            {(row.status === 'failed' || row.status === 'done') &&
                              row.fileId &&
                              canTryAnotherModel(row) && (
                                <button
                                  type="button"
                                  onClick={() => handleRequestReextract(row, true)}
                                  className={`underline font-semibold cursor-pointer ${
                                    row.status === 'failed' || !row.name || !row.idNumber
                                      ? 'text-rose-700 hover:text-rose-900 dark:text-rose-400 dark:hover:text-rose-200'
                                      : 'ck-text-muted hover:text-[var(--ck-text)]'
                                  }`}
                                >
                                  Try next model
                                </button>
                              )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                </tbody>
              )}
            </table>
          </div>

          {rows.length === 0 && (
            <div className="py-12 px-4 text-center">
              <div className="max-w-md mx-auto space-y-3">
                <div className="w-11 h-11 rounded-2xl ck-surface-recessed flex items-center justify-center mx-auto text-[#D9A441]">
                  <FileText className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <div className="text-sm font-extrabold font-display ck-text-main">
                    No documents processed yet
                  </div>
                  <p className="text-xs ck-text-muted">
                    Upload images, PDFs, ZIP archives, or Office files above to extract Name, ID Number, and Nationality automatically.
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="ck-btn-primary inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Choose Documents</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setHomeSection('generate');
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    }}
                    className="ck-btn-secondary inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold cursor-pointer"
                  >
                    <QrCode className="w-3.5 h-3.5 text-[#D9A441]" />
                    <span>Switch to QR Pass</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {rows.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] ck-text-muted">
            <span>
              Showing <strong className="ck-text-main font-mono">{rows.length}</strong> extracted record(s) &middot;{' '}
              <strong className="ck-text-main font-mono">{dedupSummary.uniqueIdCount}</strong> unique IDs
            </span>
            <span>Click any thumbnail to inspect the source image or column icon to copy vertically.</span>
          </div>
        )}
      </div>

      {/* Inline Edit Modal (Two-Panel: Source Preview + Edit Form) */}
      {editingRow && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={closeEditModal}
        >
          <div
            className="ck-card w-full max-w-4xl max-h-[90vh] overflow-y-auto grid grid-cols-1 md:grid-cols-2"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Left Panel: Source Preview */}
            <div className="p-5 border-b md:border-b-0 md:border-r ck-border-hairline flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold ck-text-muted truncate">
                  {editPreview?.title || editingRow.fileName}
                </span>
                {editPreview?.pageTag && (
                  <span className="text-xs font-bold text-[#D9A441] shrink-0">
                    {editPreview.pageTag}
                  </span>
                )}
              </div>

              <div className="relative ck-surface-recessed rounded-xl p-3 flex-1 flex items-center justify-center min-h-[240px] md:min-h-[320px] select-none">
                {editPreview && editPreview.totalPages > 1 && (
                  <button
                    type="button"
                    onClick={() => goToEditPreviewPage(editPreview.currentPage - 1)}
                    disabled={editPreview.currentPage <= 1}
                    aria-label="Previous page"
                    title="Previous page (Left arrow)"
                    className="absolute left-3 top-1/2 -translate-y-1/2 z-10 w-9 h-9 rounded-full bg-slate-950/75 hover:bg-slate-950/90 border border-[#D9A441]/50 text-[#D9A441] flex items-center justify-center shadow-lg transition cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                  >
                    <ChevronLeft className="w-5 h-5" />
                  </button>
                )}

                {editPreview?.url ? (
                  <img
                    src={editPreview.url}
                    alt={editPreview.title}
                    onClick={() => setEditPreviewZoomed((z) => !z)}
                    title="Click to zoom"
                    className={`max-h-[380px] w-auto object-contain rounded-lg transition-opacity cursor-zoom-in ${
                      editPreview.loadingPage ? 'opacity-60' : 'opacity-100'
                    }`}
                  />
                ) : editPreview?.loadingPage ? (
                  <div className="text-xs ck-text-muted text-center py-8">Loading preview...</div>
                ) : (
                  <div className="text-xs ck-text-muted text-center space-y-2 py-8 px-4">
                    <FileText className="w-8 h-8 mx-auto opacity-50" />
                    <div>Source preview not available</div>
                  </div>
                )}

                {editPreview && editPreview.totalPages > 1 && (
                  <button
                    type="button"
                    onClick={() => goToEditPreviewPage(editPreview.currentPage + 1)}
                    disabled={editPreview.currentPage >= editPreview.totalPages}
                    aria-label="Next page"
                    title="Next page (Right arrow)"
                    className="absolute right-3 top-1/2 -translate-y-1/2 z-10 w-9 h-9 rounded-full bg-slate-950/75 hover:bg-slate-950/90 border border-[#D9A441]/50 text-[#D9A441] flex items-center justify-center shadow-lg transition cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                  >
                    <ChevronRight className="w-5 h-5" />
                  </button>
                )}
              </div>

              {editPreview && editPreview.totalPages > 1 && (
                <div className="flex items-center justify-center">
                  <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-[var(--ck-surface-2)] ck-text-muted border ck-border-hairline">
                    {editPreview.currentPage} / {editPreview.totalPages}
                  </span>
                </div>
              )}
            </div>

            {/* Right Panel: Edit Form */}
            <form onSubmit={handleSaveEdit} className="p-5 flex flex-col justify-between gap-4">
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-base font-extrabold font-display ck-text-main">Edit Extracted Data</h3>
                  <button
                    type="button"
                    onClick={closeEditModal}
                    className="p-1 rounded-lg ck-text-muted hover:text-[var(--ck-text)] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-semibold ck-text-muted mb-1">
                      Full Name
                    </label>
                    <input
                      type="text"
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      placeholder="e.g. Muhammad Ali Khan"
                      className="ck-input w-full px-3 py-2 text-sm"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold ck-text-muted mb-1">
                        ID Number
                      </label>
                      <input
                        type="text"
                        value={editIdNumber}
                        onChange={(e) => setEditIdNumber(e.target.value)}
                        placeholder="e.g. AB1234567"
                        className="ck-input w-full px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold ck-text-muted mb-1">
                        ID Type
                      </label>
                      <select
                        value={editIdType}
                        onChange={(e) => setEditIdType(e.target.value as ExtractedIdType | '')}
                        className="ck-input w-full px-3 py-2 text-sm bg-[var(--ck-surface-2)]"
                      >
                        <option value="">Auto / None</option>
                        <option value="passport">Passport</option>
                        <option value="iqama">Iqama</option>
                        <option value="national_id">National ID</option>
                        <option value="visa">Visa</option>
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold ck-text-muted mb-1">
                      Nationality / Country
                    </label>
                    <input
                      type="text"
                      value={editNationality}
                      onChange={(e) => setEditNationality(e.target.value)}
                      placeholder="e.g. Pakistan"
                      className="ck-input w-full px-3 py-2 text-sm"
                    />
                  </div>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={closeEditModal}
                  className="ck-btn-secondary px-4 py-2 rounded-xl text-xs font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="ck-btn-primary px-4 py-2 rounded-xl text-xs font-bold cursor-pointer"
                >
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Zoomed Source Lightbox for Edit Modal */}
      {editingRow && editPreviewZoomed && editPreview?.url && (
        <div
          className="fixed inset-0 z-[60] bg-slate-950/85 backdrop-blur-xs flex items-center justify-center p-4 cursor-zoom-out"
          onClick={() => setEditPreviewZoomed(false)}
        >
          <img
            src={editPreview.url}
            alt={editPreview.title}
            className="max-h-[92vh] max-w-[94vw] object-contain rounded-xl shadow-2xl"
          />
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteConfirmRow && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="ck-card w-full max-w-sm p-5 space-y-4">
            <h3 className="text-base font-extrabold font-display ck-text-main">
              Delete File &amp; Row?
            </h3>
            <p className="text-xs ck-text-muted leading-relaxed">
              This will remove <strong className="ck-text-main">{deleteConfirmRow.fileName}</strong> from the table and delete
              its temporary uploaded file.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteConfirmRow(null)}
                className="ck-btn-secondary px-4 py-2 rounded-xl text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteRow}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manual Edit Overwrite Confirmation on Re-extract */}
      {reextractConfirm && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="ck-card w-full max-w-sm p-5 space-y-4">
            <h3 className="text-base font-extrabold font-display ck-text-main">
              Overwrite Manual Edits?
            </h3>
            <p className="text-xs ck-text-muted leading-relaxed">
              You manually edited <strong className="ck-text-main">{reextractConfirm.row.fileName}</strong>. Re-extracting
              with AI will replace your manual changes. Continue?
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReextractConfirm(null)}
                className="ck-btn-secondary px-4 py-2 rounded-xl text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = reextractConfirm;
                  setReextractConfirm(null);
                  void triggerReextract(target.row, target.tryNextModel);
                }}
                className="ck-btn-primary px-4 py-2 rounded-xl text-xs font-bold cursor-pointer"
              >
                Re-extract
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Quick Thumbnail Preview Modal */}
      {previewModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setPreviewModal(null)}
        >
          <div
            className="ck-card max-w-xl w-full p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-bold ck-text-main truncate">{previewModal.title}</span>
              <button
                type="button"
                onClick={() => setPreviewModal(null)}
                className="p-1 rounded-lg ck-text-muted hover:text-[var(--ck-text)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div
              className="relative ck-surface-recessed rounded-xl p-4 flex items-center justify-center min-h-[220px] select-none"
              onTouchStart={handlePreviewTouchStart}
              onTouchEnd={handlePreviewTouchEnd}
            >
              {previewModal.totalPages > 1 && (
                <button
                  type="button"
                  onClick={() => goToPreviewPage(previewModal.currentPage - 1)}
                  disabled={previewModal.currentPage <= 1}
                  aria-label="Previous page"
                  title="Previous page (Left arrow)"
                  className="absolute left-3 top-1/2 -translate-y-1/2 z-10 w-9 h-9 rounded-full bg-slate-950/75 hover:bg-slate-950/90 border border-[#D9A441]/50 text-[#D9A441] flex items-center justify-center shadow-lg transition cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
              )}

              {previewModal.url ? (
                <img
                  src={previewModal.url}
                  alt={previewModal.title}
                  className={`max-h-[70vh] w-auto object-contain rounded-lg transition-opacity ${
                    previewModal.loadingPage ? 'opacity-60' : 'opacity-100'
                  }`}
                />
              ) : (
                <div className="text-xs ck-text-muted text-center space-y-2">
                  <FileText className="w-8 h-8 mx-auto opacity-60" />
                  <div>Preview thumbnail unavailable for this document format.</div>
                </div>
              )}

              {previewModal.totalPages > 1 && (
                <button
                  type="button"
                  onClick={() => goToPreviewPage(previewModal.currentPage + 1)}
                  disabled={previewModal.currentPage >= previewModal.totalPages}
                  aria-label="Next page"
                  title="Next page (Right arrow)"
                  className="absolute right-3 top-1/2 -translate-y-1/2 z-10 w-9 h-9 rounded-full bg-slate-950/75 hover:bg-slate-950/90 border border-[#D9A441]/50 text-[#D9A441] flex items-center justify-center shadow-lg transition cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                >
                  <ChevronRight className="w-5 h-5" />
                </button>
              )}
            </div>
            {previewModal.totalPages > 1 && (
              <div className="flex items-center justify-center">
                <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-[var(--ck-surface-2)] ck-text-muted border ck-border-hairline">
                  {previewModal.currentPage} / {previewModal.totalPages}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
