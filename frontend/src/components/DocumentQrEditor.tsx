import { useCallback, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  FilePenLine,
  FileText,
  Info,
  Loader2,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import {
  deleteUploadedItem,
  fetchApiCapabilities,
  reserveUploadSlot,
  type CreatedQrRecord,
  type ReservedUploadSlot,
} from '../lib/api';
import {
  handleChangeFileForUpload,
  hasPendingDownloadedUploads,
  markManagedUploadDownloaded,
  startManagedReservedUpload,
  subscribeBackgroundUploads,
} from '../lib/uploadManager';
import {
  generateDocumentWithOriginalQr,
} from '../lib/documentQrFlow';
import {
  EDITABLE_DOC_RULES,
  formatBytes,
  validateEditableDocFile,
  type EditableDocKind,
} from '../lib/fileCheck';
import {
  inspectPdfForEditing,
  type PdfInspectionResult,
  type PdfPlacement,
} from '../lib/pdfEditor';
import { generateVerifiedQr } from '../lib/qrEngine';
import { createTimingLog } from '../lib/timingLog';
import { PdfQrPlacementPanel } from './PdfQrPlacementPanel';

// ─── Shared pdf.js worker (warm on app-load, reused for every PDF) ───────────
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

function triggerBlobDownload(blobUrl: string, filename: string) {
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ─── Step-status model ────────────────────────────────────────────────────────
type StepId =
  | 'reading'
  | 'inspecting'
  | 'loading-pdfjs'
  | 'qr'
  | 'uploading'
  | 'done';

type StepStatus = 'idle' | 'running' | 'done' | 'error';

interface StepState {
  id: StepId;
  label: string;
  status: StepStatus;
}

const INITIAL_STEPS: StepState[] = [
  { id: 'reading', label: 'Reading file', status: 'idle' },
  { id: 'inspecting', label: 'Checking PDF', status: 'idle' },
  { id: 'loading-pdfjs', label: 'Loading preview', status: 'idle' },
  { id: 'qr', label: 'Creating QR', status: 'idle' },
  { id: 'uploading', label: 'Uploading', status: 'idle' },
];

function StepStatusBar({ steps, uploadPct }: { steps: StepState[]; uploadPct: number }) {
  const active = steps.find((s) => s.status === 'running');
  const hasError = steps.some((s) => s.status === 'error');
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {steps.map((s) => {
          const isActive = s.status === 'running';
          const isDone = s.status === 'done';
          const isError = s.status === 'error';
          return (
            <span
              key={s.id}
              className={`inline-flex items-center gap-1 text-[11px] font-semibold font-mono transition-colors ${
                isActive
                  ? 'ck-gold-text'
                  : isDone
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : isError
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'ck-text-muted opacity-50'
              }`}
            >
              {isActive && <Loader2 className="w-3 h-3 animate-spin shrink-0" />}
              {isDone && <CheckCircle2 className="w-3 h-3 shrink-0" />}
              {isError && <AlertCircle className="w-3 h-3 shrink-0" />}
              {!isActive && !isDone && !isError && (
                <span className="w-3 h-3 rounded-full border border-current shrink-0" />
              )}
              {s.label}
            </span>
          );
        })}
      </div>

      {/* Only show progress bar when uploading and not done */}
      {active?.id === 'uploading' && uploadPct < 100 && (
        <div className="h-2 w-full bg-[var(--ck-surface-2)] rounded-full overflow-hidden border ck-border-hairline">
          <div
            className="h-full bg-[#D9A441] dark:bg-[#E8B94F] transition-all duration-150"
            style={{ width: `${uploadPct}%` }}
          />
        </div>
      )}

      {hasError && (
        <p className="text-[11px] text-rose-600 dark:text-rose-400 font-semibold">
          A step failed — see error message below.
        </p>
      )}
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────
export function DocumentQrEditor() {
  const [wordToPdfEnabled, setWordToPdfEnabled] = useState<boolean | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [selectedKind, setSelectedKind] = useState<EditableDocKind | null>(null);
  const [dragActive, setDragActive] = useState(false);

  // ── Preparation state ──
  const [preparing, setPreparing] = useState(false);
  const [steps, setSteps] = useState<StepState[]>(INITIAL_STEPS);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // ── Editor session state ──
  const [originalRecord, setOriginalRecord] = useState<CreatedQrRecord | null>(null);
  /** True while background upload is still in flight */
  const [uploadPending, setUploadPending] = useState(false);
  const [uploadSaved, setUploadSaved] = useState(false);
  const [waitingForUpload, setWaitingForUpload] = useState(false);
  const [bgToast, setBgToast] = useState<string | null>(null);
  const [sourceKind, setSourceKind] = useState<EditableDocKind | null>(null);
  const [workingPdfBytes, setWorkingPdfBytes] = useState<Uint8Array | null>(null);
  const [pdfDocument, setPdfDocument] = useState<PDFDocumentProxy | null>(null);
  const [inspection, setInspection] = useState<PdfInspectionResult | null>(null);

  // ── Final generated state ──
  const [safeMargin, setSafeMargin] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [generatedQrDataUrl, setGeneratedQrDataUrl] = useState<string | null>(null);
  const [qrModuleCount, setQrModuleCount] = useState<number>(33);
  const [savedPdfReady, setSavedPdfReady] = useState(false);
  const [finalPdfUrl, setFinalPdfUrl] = useState<string | null>(null);
  const [finalPdfFilename, setFinalPdfFilename] = useState('document.pdf');
  const [deletingOriginal, setDeletingOriginal] = useState(false);
  const [deletedMessage, setDeletedMessage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const openReqIdRef = useRef(0);
  const reservedSlotRef = useRef<ReservedUploadSlot | null>(null);
  const uploadPromiseRef = useRef<Promise<CreatedQrRecord> | null>(null);

  // ── Timing log ref ──
  const timingRef = useRef<ReturnType<typeof createTimingLog> | null>(null);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasPendingDownloadedUploads()) {
        e.preventDefault();
        e.returnValue =
          'Your QR link is not ready yet, leaving now will break the QR in the downloaded file';
        return e.returnValue;
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    const unsubscribe = subscribeBackgroundUploads(() => {
      if (!hasPendingDownloadedUploads()) {
        setBgToast(null);
      }
    });
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    let mounted = true;
    fetchApiCapabilities().then((caps) => {
      if (mounted) setWordToPdfEnabled(caps.wordToPdfEnabled);
    });
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (pdfDocument) {
        pdfDocument.loadingTask.destroy().catch(() => {});
      }
    };
  }, [pdfDocument]);

  useEffect(() => {
    return () => {
      if (finalPdfUrl) {
        URL.revokeObjectURL(finalPdfUrl);
      }
    };
  }, [finalPdfUrl]);

  const setStep = useCallback((id: StepId, status: StepStatus) => {
    setSteps((prev) =>
      prev.map((s) => (s.id === id ? { ...s, status } : s))
    );
  }, []);

  const resetEditorSession = () => {
    openReqIdRef.current += 1;
    if (reservedSlotRef.current) {
      const bg = handleChangeFileForUpload(reservedSlotRef.current.id);
      if (bg.keptInBackground && bg.stillUploading) {
        setBgToast('Finishing upload in background...');
      }
      reservedSlotRef.current = null;
    }
    uploadPromiseRef.current = null;
    if (pdfDocument) {
      pdfDocument.loadingTask.destroy().catch(() => {});
    }
    if (finalPdfUrl) {
      URL.revokeObjectURL(finalPdfUrl);
    }
    setOriginalRecord(null);
    setUploadPending(false);
    setUploadSaved(false);
    setWaitingForUpload(false);
    setSourceKind(null);
    setWorkingPdfBytes(null);
    setPdfDocument(null);
    setInspection(null);
    setGeneratedQrDataUrl(null);
    setSavedPdfReady(false);
    setFinalPdfUrl(null);
    setDeletedMessage(null);
    setError(null);
    setUploadError(null);
    setUploadProgress(0);
    setSteps(INITIAL_STEPS.map((s) => ({ ...s, status: 'idle' })));
    timingRef.current = null;
  };

  /**
   * Reserve-first parallel open flow for PDFs:
   *   1. Reserve short ID + uploadToken (<1s)
   *   2. Build real QR immediately from reserved shortUrl (no placeholder QR)
   *   3. Run in parallel:
   *      (a) Local file bytes + pdf-lib inspection + pdf.js preview
   *      (b) Background upload to reserved ID (PUT /api/upload/:id)
   *   4. Editor & Download button are active as soon as local preview is ready;
   *      Download waits only if user clicks it before upload confirms 'ready'.
   */
  const openDocumentSession = useCallback(
    async (file: File, kind: EditableDocKind, _token: string) => {
      const reqId = ++openReqIdRef.current;
      setError(null);
      setUploadError(null);

      if (kind === 'word' && wordToPdfEnabled === false) {
        setError(
          'Word-to-PDF conversion is coming soon on this server. Please export your Word document as a PDF first and upload the PDF here.'
        );
        return;
      }

      setPreparing(true);
      setUploadProgress(0);
      setUploadSaved(false);
      setWaitingForUpload(false);
      setSteps(INITIAL_STEPS.map((s) => ({ ...s, status: 'idle' })));

      const timing = createTimingLog(`PDF open: ${file.name} (${formatBytes(file.size)})`);
      timingRef.current = timing;

      // ── STEP 1: Reserve short ID first (<1s) ────────────────────────────
      timing.mark('reserve start');
      let reserved: ReservedUploadSlot;
      try {
        reserved = await reserveUploadSlot({
          fileName: file.name,
          sizeBytes: file.size,
          category: 'document',
          sourceTab: 'edit_qr',
          mimeType: file.type || 'application/pdf',
        });
        timing.mark('reserve done');
      } catch (err) {
        timing.mark('reserve FAILED');
        timing.report();
        if (openReqIdRef.current === reqId) {
          setError(err instanceof Error ? err.message : 'Could not reserve upload slot. Please retry.');
          setPreparing(false);
        }
        return;
      }

      if (openReqIdRef.current !== reqId) {
        void handleChangeFileForUpload(reserved.id);
        return;
      }

      reservedSlotRef.current = reserved;
      const initialRecord: CreatedQrRecord = {
        id: reserved.id,
        type: 'document',
        shortUrl: reserved.shortUrl,
        deleteToken: reserved.deleteToken,
        originalName: file.name,
        sizeBytes: file.size,
        createdAt: Date.now(),
      };
      setOriginalRecord(initialRecord);

      // ── STEP 2: Build real QR immediately from reserved shortUrl ────────
      setStep('qr', 'running');
      timing.mark('QR generation');
      try {
        const verifiedQr = generateVerifiedQr({
          shortUrl: reserved.shortUrl,
          sizePx: 1000,
          errorCorrection: 'M',
          fgColor: '#0A1832',
          bgColor: '#FFFFFF',
          safeMargin,
          strictMargin: true,
        });
        setGeneratedQrDataUrl(verifiedQr.pngDataUrl);
        setQrModuleCount(verifiedQr.moduleCount);
        setStep('qr', 'done');
        timing.mark('QR done');
      } catch (err) {
        setStep('qr', 'error');
        if (openReqIdRef.current === reqId) {
          setError(err instanceof Error ? err.message : 'QR generation failed.');
          setPreparing(false);
        }
        return;
      }

      // ── STEP 3: Start upload RIGHT AWAY in parallel with local parsing ──
      setStep('uploading', 'running');
      setUploadPending(true);
      timing.mark('upload start');

      const managed = startManagedReservedUpload({
        reserved,
        file,
        category: 'document',
        sourceTab: 'edit_qr',
        onProgress: (pct) => {
          if (openReqIdRef.current === reqId) setUploadProgress(pct);
        },
      });
      uploadPromiseRef.current = managed.promise;

      const uploadWatcher = managed.promise
        .then((confirmedRecord) => {
          timing.mark('upload done');
          if (openReqIdRef.current === reqId) {
            setOriginalRecord((prev) => ({
              ...confirmedRecord,
              deleteToken: confirmedRecord.deleteToken || prev?.deleteToken || reserved.deleteToken,
            }));
            setUploadPending(false);
            setUploadSaved(true);
            setStep('uploading', 'done');
            timing.report();
          }
        })
        .catch((err) => {
          if ((err as Error)?.name === 'AbortError') return;
          timing.mark('upload FAILED');
          timing.report();
          if (openReqIdRef.current === reqId) {
            setStep('uploading', 'error');
            setUploadError(err instanceof Error ? err.message : 'Upload failed. Please retry.');
            setUploadPending(false);
            setWaitingForUpload(false);
          }
        });

      const parseLocalPdf = async () => {
        // (a) Read file bytes
        setStep('reading', 'running');
        timing.mark('reading file');
        const pdfBytes = new Uint8Array(await file.arrayBuffer());
        timing.mark('reading done');
        if (openReqIdRef.current !== reqId) return;
        setStep('reading', 'done');

        // (b) Inspect PDF (pdf-lib)
        setStep('inspecting', 'running');
        timing.mark('inspecting PDF');
        const pdfInspection = await inspectPdfForEditing(pdfBytes);
        timing.mark('inspection done');
        if (openReqIdRef.current !== reqId) return;
        setStep('inspecting', 'done');

        // (c) Load pdf.js preview
        setStep('loading-pdfjs', 'running');
        timing.mark('getDocument');
        const loadingTask = pdfjsLib.getDocument({ data: pdfBytes.slice() });
        const loadedPdf = await loadingTask.promise;
        timing.mark('getDocument done');
        if (openReqIdRef.current !== reqId) {
          loadedPdf.loadingTask.destroy().catch(() => {});
          return;
        }
        setStep('loading-pdfjs', 'done');

        setWorkingPdfBytes(pdfBytes);
        setPdfDocument(loadedPdf);
        setInspection(pdfInspection);
        setSourceKind(kind);
        setPreparing(false);

        timing.mark('editor visible');
        console.info(
          '[CK] First paint + real QR ready in',
          Math.round(performance.now() - (timing.report()[0]?.startMs ?? 0)),
          'ms (upload running in parallel)'
        );
      };

      try {
        await Promise.all([parseLocalPdf(), uploadWatcher.catch(() => {})]);
      } catch (err) {
        timing.mark('parse FAILED');
        timing.report();
        if (openReqIdRef.current === reqId) {
          setError(err instanceof Error ? err.message : 'Could not open PDF.');
          setPreparing(false);
          // Clean up reservation if local parsing failed before editor opened
          handleChangeFileForUpload(reserved.id);
          reservedSlotRef.current = null;
          uploadPromiseRef.current = null;
        }
      }
    },
    [safeMargin, wordToPdfEnabled, setStep]
  );

  // ── Retry upload if it failed ─────────────────────────────────────────────
  const handleRetryUpload = useCallback(async () => {
    if (!selectedFile || !workingPdfBytes || !inspection || !pdfDocument) return;
    const prevError = uploadError ?? '';
    const shouldReReserve = /HTTP 40[39]|expired|cancelled|already used/i.test(prevError);
    if (shouldReReserve) {
      reservedSlotRef.current = null;
    }
    setUploadError(null);
    setUploadProgress(0);
    setUploadSaved(false);
    setStep('uploading', 'running');
    setUploadPending(true);

    const reqId = openReqIdRef.current;
    let reserved = reservedSlotRef.current;

    if (!reserved || Date.now() >= reserved.expiresAt - 10_000) {
      try {
        reserved = await reserveUploadSlot({
          fileName: selectedFile.name,
          sizeBytes: selectedFile.size,
          category: 'document',
          sourceTab: 'edit_qr',
          mimeType: selectedFile.type || 'application/pdf',
        });
        if (openReqIdRef.current !== reqId) {
          void handleChangeFileForUpload(reserved.id);
          return;
        }
        reservedSlotRef.current = reserved;
        const verifiedQr = generateVerifiedQr({
          shortUrl: reserved.shortUrl,
          sizePx: 1000,
          errorCorrection: 'M',
          fgColor: '#0A1832',
          bgColor: '#FFFFFF',
          safeMargin,
          strictMargin: true,
        });
        setGeneratedQrDataUrl(verifiedQr.pngDataUrl);
        setQrModuleCount(verifiedQr.moduleCount);
        setOriginalRecord({
          id: reserved.id,
          type: 'document',
          shortUrl: reserved.shortUrl,
          deleteToken: reserved.deleteToken,
          originalName: selectedFile.name,
          sizeBytes: selectedFile.size,
          createdAt: Date.now(),
        });
      } catch (err) {
        if (openReqIdRef.current === reqId) {
          setStep('uploading', 'error');
          setUploadError(err instanceof Error ? err.message : 'Could not reserve upload slot.');
          setUploadPending(false);
        }
        return;
      }
    }

    const managed = startManagedReservedUpload({
      reserved,
      file: selectedFile,
      category: 'document',
      sourceTab: 'edit_qr',
      onProgress: (pct) => {
        if (openReqIdRef.current === reqId) setUploadProgress(pct);
      },
    });
    uploadPromiseRef.current = managed.promise;

    try {
      const confirmedRecord = await managed.promise;
      if (openReqIdRef.current !== reqId) return;
      setOriginalRecord((prev) => ({
        ...confirmedRecord,
        deleteToken: confirmedRecord.deleteToken || prev?.deleteToken || reserved!.deleteToken,
      }));
      setUploadPending(false);
      setUploadSaved(true);
      setStep('uploading', 'done');
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return;
      if (openReqIdRef.current === reqId) {
        setStep('uploading', 'error');
        setUploadError(err instanceof Error ? err.message : 'Upload failed. Please retry.');
        setUploadPending(false);
      }
    }
  }, [selectedFile, workingPdfBytes, inspection, pdfDocument, safeMargin, uploadError, setStep]);

  // Re-render editor preview QR whenever the safe quiet margin checkbox changes
  useEffect(() => {
    if (!originalRecord || deletedMessage) return;
    try {
      const updated = generateVerifiedQr({
        shortUrl: originalRecord.shortUrl,
        sizePx: 1000,
        errorCorrection: 'M',
        fgColor: '#0A1832',
        bgColor: '#FFFFFF',
        safeMargin,
        strictMargin: true,
      });
      setGeneratedQrDataUrl(updated.pngDataUrl);
      setQrModuleCount(updated.moduleCount);
    } catch {
      // Keep current preview if regeneration fails
    }
  }, [originalRecord, safeMargin, deletedMessage]);

  const handleFilePicked = async (file: File | undefined) => {
    if (!file) return;
    resetEditorSession();
    const check = validateEditableDocFile(file);
    if (!check.ok) {
      setSelectedFile(null);
      setSelectedKind(null);
      setError(check.error);
      return;
    }

    setError(null);
    setSelectedFile(file);
    setSelectedKind(check.kind);

    if (check.kind === 'pdf') {
      void openDocumentSession(file, 'pdf', '');
    }
  };

  const handleOpenDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile || !selectedKind) return;
    await openDocumentSession(selectedFile, selectedKind, '');
  };

  const handleDownloadPdfWithQr = async (placements: PdfPlacement[]) => {
    if (
      !workingPdfBytes ||
      !originalRecord ||
      !selectedFile ||
      placements.length === 0 ||
      deletedMessage ||
      uploadError
    ) {
      return;
    }

    setError(null);
    setGenerating(true);

    try {
      // Build the final PDF in the browser right away
      const generated = await generateDocumentWithOriginalQr({
        workingPdfBytes,
        originalRecord,
        originalFilename: selectedFile.name,
        placements,
        qrStyle: { safeMargin },
      });

      const outBuffer = new ArrayBuffer(generated.outputPdfBytes.byteLength);
      new Uint8Array(outBuffer).set(generated.outputPdfBytes);

      const blobUrl = URL.createObjectURL(new Blob([outBuffer], { type: 'application/pdf' }));
      if (finalPdfUrl) URL.revokeObjectURL(finalPdfUrl);

      setGeneratedQrDataUrl(generated.qrPngDataUrl);
      setFinalPdfUrl(blobUrl);
      setFinalPdfFilename(generated.outputFilename);

      // Never hand over a PDF whose QR points to an unconfirmed file:
      // if upload is still in flight, wait for server confirmation first.
      if (uploadPending && uploadPromiseRef.current) {
        setWaitingForUpload(true);
        try {
          const confirmed = await uploadPromiseRef.current;
          setOriginalRecord((prev) => ({
            ...confirmed,
            deleteToken: confirmed.deleteToken || prev?.deleteToken || originalRecord.deleteToken,
          }));
        } finally {
          setWaitingForUpload(false);
        }
      }

      markManagedUploadDownloaded(originalRecord.id);
      setSavedPdfReady(true);
      triggerBlobDownload(blobUrl, generated.outputFilename);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to embed QR code into PDF.');
    } finally {
      setWaitingForUpload(false);
      setGenerating(false);
    }
  };

  const handleDeleteOriginal = async () => {
    if (!originalRecord) return;
    setDeletingOriginal(true);
    try {
      await deleteUploadedItem(originalRecord.id, originalRecord.deleteToken);
      setDeletedMessage(
        'Original file removed from server. Scanning the QR code in your PDF will no longer open it.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete file.');
    } finally {
      setDeletingOriginal(false);
    }
  };

  const isEditorOpen = Boolean(pdfDocument && inspection && workingPdfBytes);
  const wordBlockedByServer = selectedKind === 'word' && wordToPdfEnabled === false;

  // ── Loading view (upload card with step status) ────────────────────────────
  if (preparing || (isEditorOpen && preparing)) {
    // This block is unreachable once setPreparing(false) is called right after
    // the editor transitions, but kept for safety.
  }

  if (!isEditorOpen) {
    return (
      <section className="max-w-2xl mx-auto px-4 sm:px-6 pt-8 pb-4 space-y-5">
        {/* Session Protocol Bar */}
        <div className="ck-card-compact px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 font-mono text-[11px] ck-text-muted">
            <span className="font-bold uppercase tracking-wider ck-text-main">Edit QR in File</span>
            <ChevronRight className="w-3.5 h-3.5 opacity-60" />
            <span>Document Stamping</span>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 font-mono text-[11px]">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#0A1832] text-white dark:bg-[#E8B94F] dark:text-[#0B0B0F] font-semibold">
              <span className="w-1.5 h-1.5 rounded-full bg-[#D9A441] dark:bg-[#0B0B0F] animate-pulse" />
              <span>1. Upload</span>
            </span>
            <ArrowRight className="w-3 h-3 ck-text-muted opacity-50" />
            <span className="ck-text-muted">2. Place QR</span>
            <ArrowRight className="w-3 h-3 ck-text-muted opacity-50" />
            <span className="ck-text-muted">3. Download</span>
          </div>
        </div>

        {/* Section Heading */}
        <div className="text-center space-y-2">
          <h1 className="font-display text-2xl sm:text-3xl font-extrabold ck-text-main tracking-tight">
            Place a scannable QR code inside{' '}
            <span className="ck-gold-text">any PDF or Word file</span>
          </h1>
          <p className="text-xs sm:text-sm ck-text-muted max-w-xl mx-auto">
            Upload your document, drag and resize the vector QR on any page, and download a crisp
            print-ready PDF.
          </p>
        </div>

        {/* Upload Card */}
        <form onSubmit={handleOpenDocument} className="ck-card p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <span className="w-10 h-10 rounded-xl ck-gold-tint flex items-center justify-center shrink-0">
                <FilePenLine className="w-5 h-5" />
              </span>
              <div>
                <h2 className="font-display text-base font-bold ck-text-main">
                  Add QR to Document
                </h2>
                <p className="text-xs ck-text-muted">
                  Place a QR code on any page and download the PDF.
                </p>
              </div>
            </div>

            {wordToPdfEnabled !== null && (
              <span
                className={`font-mono text-[10px] font-bold px-2.5 py-1 rounded-full border ${
                  wordToPdfEnabled
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border-emerald-500/25'
                    : 'ck-gold-tint'
                }`}
              >
                {wordToPdfEnabled ? 'PDF & Word Ready' : 'PDF Ready · Word Coming Soon'}
              </span>
            )}
          </div>

          <div className="rounded-xl px-3.5 py-2.5 text-xs ck-text-muted bg-[var(--ck-surface-2)] border border-[var(--ck-border)] leading-relaxed">
            <strong className="ck-text-main">Stored for 7 to 15 days.</strong>{' '}
            The embedded QR link stops working after deletion, and the admin may delete files earlier.
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept={EDITABLE_DOC_RULES.accept}
            onChange={(e) => {
              const picked = e.target.files?.[0];
              e.target.value = '';
              void handleFilePicked(picked);
            }}
            className="hidden"
          />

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
              void handleFilePicked(e.dataTransfer.files?.[0]);
            }}
            className={`border-2 border-dashed rounded-2xl p-6 text-center transition cursor-pointer ${
              dragActive
                ? 'border-[#D9A441] dark:border-[#E8B94F] bg-[var(--brand-gold-soft)]'
                : 'border-[var(--brand-gold-border)] hover:border-[#D9A441] dark:hover:border-[#E8B94F] bg-[var(--ck-surface-2)]/70 hover:bg-[var(--ck-surface-2)]'
            }`}
          >
            {selectedFile ? (
              <div className="flex items-center justify-between gap-3 bg-[var(--ck-surface)] border ck-border-hairline rounded-xl px-4 py-3 text-left shadow-xs">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl ck-gold-tint flex items-center justify-center shrink-0">
                    <FileText className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs sm:text-sm font-bold ck-text-main truncate">
                      {selectedFile.name}
                    </div>
                    <div className="font-mono text-[11px] ck-text-muted mt-0.5">
                      {formatBytes(selectedFile.size)} &middot;{' '}
                      {selectedKind === 'word' ? 'Word Document' : 'PDF Document'}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedFile(null);
                    setSelectedKind(null);
                    setError(null);
                    setSteps(INITIAL_STEPS.map((s) => ({ ...s, status: 'idle' })));
                  }}
                  aria-label="Remove selected document"
                  className="p-1.5 rounded-full ck-text-muted hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <div className="space-y-2 py-2">
                <div className="w-12 h-12 rounded-2xl ck-gold-tint flex items-center justify-center mx-auto">
                  <Upload className="w-5 h-5" />
                </div>
                <div className="font-display text-sm font-bold ck-text-main">
                  Click to choose a PDF or Word document
                </div>
                <div className="text-xs ck-text-muted">
                  or drag &amp; drop here &middot; up to {EDITABLE_DOC_RULES.maxLabel}
                </div>
                <div className="font-mono text-[11px] ck-text-muted opacity-80">
                  Allowed: PDF, DOC, DOCX (PDF opens directly; Word converts to PDF)
                </div>
              </div>
            )}
          </div>

          {selectedKind === 'word' && wordToPdfEnabled === false && (
            <div className="flex items-start gap-2.5 ck-gold-tint rounded-xl p-3 text-xs leading-relaxed">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <strong>Word conversion coming soon:</strong> The live server does not have the
                Word-to-PDF converter enabled yet. Please export or save your Word file as a{' '}
                <strong>PDF</strong> first and upload the PDF here.
              </div>
            </div>
          )}

          {selectedKind === 'word' && wordToPdfEnabled !== false && (
            <div className="flex items-start gap-2.5 ck-gold-tint rounded-xl p-3 text-xs leading-relaxed">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                Your Word file will be converted to PDF. Fonts, tables or spacing may shift slightly,
                and you will download a PDF.
              </div>
            </div>
          )}

          <div className="flex items-start gap-2.5 ck-surface-recessed rounded-xl p-3 text-xs ck-text-muted leading-relaxed">
            <Info className="w-4 h-4 text-[#D9A441] dark:text-[#E8B94F] shrink-0 mt-0.5" />
            <div>
              <p>
                Files are kept as long as storage is available; the oldest files may be removed when
                the storage limit is reached.
              </p>
              <p className="mt-0.5">
                Anyone who has the short link can open the file. Do not upload private or illegal
                material.
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <label className="flex items-center gap-2.5 text-xs ck-text-muted cursor-pointer select-none">
              <input
                type="checkbox"
                checked={safeMargin}
                onChange={(e) => setSafeMargin(e.target.checked)}
                className="w-4 h-4 accent-[#D9A441] dark:accent-[#E8B94F] rounded shrink-0"
              />
              <span>Add a safe quiet margin (recommended for printing and scanning)</span>
            </label>
            {!safeMargin && (
              <div className="flex items-center gap-2 text-[11px] ck-gold-tint rounded-xl px-3 py-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Disabling the quiet margin can make some phone cameras struggle to detect the QR code.
                </span>
              </div>
            )}
          </div>

          {/* Step-by-step status (shown while preparing) */}
          {preparing && (
            <StepStatusBar steps={steps} uploadPct={uploadProgress} />
          )}

          {bgToast && (
            <div className="flex items-center gap-2 bg-amber-500/10 border border-amber-500/25 rounded-xl p-3 text-xs text-amber-800 dark:text-amber-300">
              <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
              <span>{bgToast}</span>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2 bg-rose-500/10 border border-rose-500/25 rounded-xl p-3 text-xs text-rose-700 dark:text-rose-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span className="flex-1">{error}</span>
              {selectedFile && selectedKind && (
                <button
                  type="button"
                  onClick={() => void openDocumentSession(selectedFile, selectedKind, '')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 font-semibold text-[11px] cursor-pointer shrink-0"
                >
                  <RefreshCw className="w-3 h-3" />
                  Retry
                </button>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={preparing || !selectedFile || wordBlockedByServer}
            className="ck-btn-primary w-full h-[52px] px-4 rounded-[14px] font-bold text-sm flex items-center justify-center gap-2 cursor-pointer"
          >
            {preparing ? (
              <>
                <Loader2 className="w-4 h-4 text-[#D9A441] dark:text-[#0B0B0F] animate-spin" />
                <span>Opening Editor…</span>
              </>
            ) : selectedKind === 'word' ? (
              <>
                <FilePenLine className="w-4 h-4 text-[#D9A441] dark:text-[#0B0B0F]" />
                <span>Upload &amp; Convert to PDF</span>
              </>
            ) : (
              <>
                <FilePenLine className="w-4 h-4 text-[#D9A441] dark:text-[#0B0B0F]" />
                <span>Open PDF in Editor</span>
              </>
            )}
          </button>
        </form>
      </section>
    );
  }

  // ── Editor view ────────────────────────────────────────────────────────────
  return (
    <div className="max-w-[1360px] mx-auto px-4 sm:px-6 lg:px-8 pt-2.5 space-y-2">
      {/* Background upload status chip */}
      {(uploadPending || uploadSaved) && !uploadError && (
        <div className="ck-card-compact px-3 py-1.5 flex flex-wrap items-center gap-2">
          <StepStatusBar steps={steps} uploadPct={uploadProgress} />
          <span
            className={`ml-auto inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
              uploadPending
                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {uploadPending ? (
              <>
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>Saving {uploadProgress}%…</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-3 h-3" />
                <span>Saved</span>
              </>
            )}
          </span>
        </div>
      )}

      {/* Upload error with retry button */}
      {uploadError && (
        <div className="flex items-start gap-2.5 bg-rose-500/10 border border-rose-500/30 rounded-xl px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="flex-1">
            <strong className="block font-bold">Upload failed</strong>
            <span>{uploadError}</span>
          </div>
          <button
            type="button"
            onClick={() => void handleRetryUpload()}
            className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-700 dark:text-rose-300 font-semibold text-[11px] transition cursor-pointer shrink-0"
          >
            <RefreshCw className="w-3 h-3" />
            Retry upload
          </button>
        </div>
      )}

      <PdfQrPlacementPanel
        pdfDocument={pdfDocument!}
        inspection={inspection!}
        qrPngDataUrl={generatedQrDataUrl}
        qrModuleCount={qrModuleCount}
        documentName={selectedFile?.name || 'Place the QR on your PDF'}
        sourceKindLabel={sourceKind === 'word' ? 'Converted from Word' : null}
        isGeneratingQr={false}
        safeMargin={safeMargin}
        onSafeMarginChange={setSafeMargin}
        downloading={generating}
        waitingForUpload={waitingForUpload}
        uploadProgress={uploadProgress}
        uploadBlocked={Boolean(uploadError)}
        downloadSuccess={savedPdfReady}
        downloadError={error}
        onDownloadAgain={
          finalPdfUrl ? () => triggerBlobDownload(finalPdfUrl, finalPdfFilename) : undefined
        }
        onChangeFile={() => {
          resetEditorSession();
          setSelectedFile(null);
          setSelectedKind(null);
        }}
        onDownloadPdfWithQr={handleDownloadPdfWithQr}
        originalRecord={originalRecord}
        uploadPending={uploadPending}
        deletingOriginal={deletingOriginal}
        deletedMessage={deletedMessage}
        onDeleteOriginal={handleDeleteOriginal}
        onUploadAnotherAfterDelete={() => {
          resetEditorSession();
          setSelectedFile(null);
          setSelectedKind(null);
        }}
      />
    </div>
  );
}
