import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  FileCheck2,
  FileText,
  FolderOpen,
  ImagePlus,
  Loader2,
  Lock,
  Minus,
  Move,
  Plus,
  RotateCcw,
  ScanEye,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { convertWordToPdf, fetchApiCapabilities } from '../lib/api';
import {
  buildEditedOutputPdfName,
  EDIT_DOC_ACCEPT,
  EDIT_IMAGE_ACCEPT,
  probeImageDimensions,
  validateEditDocFile,
  validateEditImageBytes,
  type EditDocFileKind,
} from '../lib/editDocValidation';
import {
  createDefaultImagePlacement,
  DOC_IMAGE_ANCHORS,
  duplicatePlacementToPages,
  embedImagesIntoPdf,
  getPlacementMetricsCm,
  MAX_IMAGE_SLIDER_PCT,
  MIN_IMAGE_SLIDER_PCT,
  resetPlacementPosition,
  resizePlacementToWidthPct,
  snapPlacementToAnchor,
  type DocImageAnchor,
  type DocImagePlacement,
  type UploadedDocImage,
} from '../lib/documentImageEditor';
import { inspectPdfForEditing, type PdfInspectionResult } from '../lib/pdfEditor';
import { EditDocumentCanvas } from './EditDocumentCanvas';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

type StageId = 'reading' | 'checking' | 'preview' | 'ready';
type StageStatus = 'idle' | 'running' | 'done' | 'error';

interface StageItem {
  id: StageId;
  label: string;
  status: StageStatus;
}

const INITIAL_STAGES: StageItem[] = [
  { id: 'reading', label: 'Reading file', status: 'idle' },
  { id: 'checking', label: 'Checking file', status: 'idle' },
  { id: 'preview', label: 'Loading preview', status: 'idle' },
  { id: 'ready', label: 'Ready', status: 'idle' },
];

const ZOOM_STEPS = [0.6, 0.75, 1, 1.25, 1.5, 2] as const;

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function EditDocumentSection() {
  const [wordToPdfEnabled, setWordToPdfEnabled] = useState<boolean | null>(null);

  // Upload screen state
  const [docDragActive, setDocDragActive] = useState(false);
  const [stages, setStages] = useState<StageItem[]>(INITIAL_STAGES);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);

  // Active document session state
  const [sourceName, setSourceName] = useState<string>('');
  const [sourceKind, setSourceKind] = useState<EditDocFileKind | null>(null);
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [pdfDocument, setPdfDocument] = useState<PDFDocumentProxy | null>(null);
  const [inspection, setInspection] = useState<PdfInspectionResult | null>(null);

  // Editor state
  const [currentPageIndex, setCurrentPageIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [images, setImages] = useState<UploadedDocImage[]>([]);
  const [placements, setPlacements] = useState<DocImagePlacement[]>([]);
  const [selectedPlacementId, setSelectedPlacementId] = useState<string | null>(null);
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [liveBoxOverride, setLiveBoxOverride] = useState<{
    id: string;
    box: Pick<DocImagePlacement, 'x' | 'y' | 'w' | 'h'>;
  } | null>(null);
  const [showBorder, setShowBorder] = useState(true);
  const [imageDragActive, setImageDragActive] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [exportFormat, setExportFormat] = useState<'pdf' | 'docx'>('pdf');
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportedOnce, setExportedOnce] = useState(false);

  const docInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const imagesRef = useRef<UploadedDocImage[]>([]);
  const openReqIdRef = useRef(0);

  imagesRef.current = images;

  useEffect(() => {
    let mounted = true;
    fetchApiCapabilities().then((caps) => {
      if (mounted) setWordToPdfEnabled(caps.wordToPdfEnabled);
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Clean up object URLs on unmount
  useEffect(() => {
    return () => {
      for (const img of imagesRef.current) {
        URL.revokeObjectURL(img.objectUrl);
      }
    };
  }, []);

  // Destroy pdf.js loading task when document changes/unmounts
  useEffect(() => {
    return () => {
      if (pdfDocument) {
        pdfDocument.loadingTask.destroy().catch(() => {});
      }
    };
  }, [pdfDocument]);

  const setStageStatus = useCallback((id: StageId, status: StageStatus) => {
    setStages((prev) => prev.map((s) => (s.id === id ? { ...s, status } : s)));
  }, []);

  const resetSession = useCallback(() => {
    openReqIdRef.current += 1;
    if (pdfDocument) {
      pdfDocument.loadingTask.destroy().catch(() => {});
    }
    for (const img of imagesRef.current) {
      URL.revokeObjectURL(img.objectUrl);
    }
    setPdfDocument(null);
    setPdfBytes(null);
    setInspection(null);
    setSourceName('');
    setSourceKind(null);
    setCurrentPageIndex(0);
    setZoom(1);
    setImages([]);
    setPlacements([]);
    setSelectedPlacementId(null);
    setSelectedImageId(null);
    setLiveBoxOverride(null);
    setImageError(null);
    setDocError(null);
    setExportNotice(null);
    setExportedOnce(false);
    setExportFormat('pdf');
    setLoadingDoc(false);
    setStages(INITIAL_STAGES.map((s) => ({ ...s, status: 'idle' })));
    if (docInputRef.current) docInputRef.current.value = '';
    if (imageInputRef.current) imageInputRef.current.value = '';
  }, [pdfDocument]);

  const handleDocumentFile = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      const reqId = ++openReqIdRef.current;
      setDocError(null);
      setExportNotice(null);
      setStages(INITIAL_STAGES.map((s) => ({ ...s, status: 'idle' })));
      setLoadingDoc(true);

      try {
        setStageStatus('reading', 'running');
        const validation = await validateEditDocFile(file);
        if (openReqIdRef.current !== reqId) return;

        if (!validation.ok) {
          setStageStatus('reading', 'error');
          setDocError(validation.error);
          setLoadingDoc(false);
          return;
        }
        setStageStatus('reading', 'done');

        setStageStatus('checking', 'running');
        let workingPdfBytes: Uint8Array;

        if (validation.kind === 'docx') {
          if (wordToPdfEnabled === false) {
            setStageStatus('checking', 'error');
            setDocError(
              'DOCX-to-PDF preview conversion is not enabled on this server. Please export your DOCX as a PDF and upload the PDF instead.'
            );
            setLoadingDoc(false);
            return;
          }
          const converted = await convertWordToPdf({ file });
          if (openReqIdRef.current !== reqId) return;
          workingPdfBytes = converted.pdfBytes;
        } else {
          workingPdfBytes = validation.bytes;
        }

        const inspected = await inspectPdfForEditing(workingPdfBytes);
        if (openReqIdRef.current !== reqId) return;
        setStageStatus('checking', 'done');

        setStageStatus('preview', 'running');
        // Pass a copy to pdf.js because pdf.js may transfer/detach the buffer to its worker
        const pdfCopy = workingPdfBytes.slice();
        const loadingTask = pdfjsLib.getDocument({ data: pdfCopy });
        const loadedDoc = await loadingTask.promise;
        if (openReqIdRef.current !== reqId) {
          loadedDoc.loadingTask.destroy().catch(() => {});
          return;
        }
        setStageStatus('preview', 'done');
        setStageStatus('ready', 'done');

        // Commit new editor session
        setSourceName(validation.safeName);
        setSourceKind(validation.kind);
        setPdfBytes(workingPdfBytes);
        setInspection(inspected);
        setPdfDocument(loadedDoc);
        setCurrentPageIndex(0);
        setZoom(1);
        setPlacements([]);
        setSelectedPlacementId(null);
        setSelectedImageId(null);
        setExportedOnce(false);
        setExportFormat('pdf');
        setLoadingDoc(false);
      } catch (err) {
        if (openReqIdRef.current !== reqId) return;
        setStages((prev) =>
          prev.map((s) => (s.status === 'running' ? { ...s, status: 'error' } : s))
        );
        setDocError(
          err instanceof Error
            ? err.message
            : 'Could not open this document. Please try a different DOCX or PDF file.'
        );
        setLoadingDoc(false);
      }
    },
    [setStageStatus, wordToPdfEnabled]
  );

  const imageMap = useMemo(() => {
    const map = new Map<string, UploadedDocImage>();
    for (const img of images) map.set(img.id, img);
    return map;
  }, [images]);

  const currentPageGeom = inspection?.pages[currentPageIndex] ?? null;

  const currentPagePlacements = useMemo(
    () => placements.filter((p) => p.pageIndex === currentPageIndex),
    [placements, currentPageIndex]
  );

  const selectedPlacement = useMemo(() => {
    if (!selectedPlacementId) return null;
    return placements.find((p) => p.id === selectedPlacementId) ?? null;
  }, [placements, selectedPlacementId]);

  const activeMetrics = useMemo(() => {
    if (!selectedPlacement || !currentPageGeom) return null;
    const effective =
      liveBoxOverride && liveBoxOverride.id === selectedPlacement.id
        ? liveBoxOverride.box
        : selectedPlacement;
    return getPlacementMetricsCm(effective, currentPageGeom);
  }, [selectedPlacement, currentPageGeom, liveBoxOverride]);

  const handleDeletePlacement = useCallback((id: string) => {
    setPlacements((prev) => prev.filter((p) => p.id !== id));
    setSelectedPlacementId((curr) => (curr === id ? null : curr));
    setLiveBoxOverride((curr) => (curr?.id === id ? null : curr));
  }, []);

  // Keyboard Delete/Backspace removes the selected placed image
  useEffect(() => {
    if (!pdfDocument || !selectedPlacementId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        handleDeletePlacement(selectedPlacementId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pdfDocument, selectedPlacementId, handleDeletePlacement]);

  const handleImageFiles = useCallback(
    async (fileList: FileList | File[] | null) => {
      if (!fileList || fileList.length === 0) return;
      setImageError(null);
      const files = Array.from(fileList);
      const errors: string[] = [];
      const added: UploadedDocImage[] = [];

      for (const file of files) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const checked = validateEditImageBytes({
            filename: file.name,
            sizeBytes: file.size,
            bytes,
          });
          if (!checked.ok) {
            errors.push(checked.error);
            continue;
          }
          const blobBuffer = new ArrayBuffer(checked.bytes.byteLength);
          new Uint8Array(blobBuffer).set(checked.bytes);
          const blob = new Blob([blobBuffer], { type: checked.mimeType });
          const objectUrl = URL.createObjectURL(blob);
          const dims = await probeImageDimensions(objectUrl);
          if (!dims.ok) {
            URL.revokeObjectURL(objectUrl);
            errors.push(`"${checked.safeName}": ${dims.error}`);
            continue;
          }
          added.push({
            id: `img-${crypto.randomUUID()}`,
            name: checked.safeName,
            mimeType: checked.mimeType,
            bytes: checked.bytes,
            objectUrl,
            naturalWidth: dims.width,
            naturalHeight: dims.height,
            sizeBytes: file.size,
          });
        } catch {
          errors.push(`Could not read "${file.name}".`);
        }
      }

      if (added.length > 0) {
        setImages((prev) => [...prev, ...added]);
        if (currentPageGeom) {
          const baseOffset = currentPagePlacements.length;
          const newPlacements = added.map((img, idx) =>
            createDefaultImagePlacement({
              id: `place-${crypto.randomUUID()}`,
              image: img,
              pageGeom: currentPageGeom,
              offsetIndex: baseOffset + idx,
            })
          );
          const lastPlacement = newPlacements[newPlacements.length - 1];
          setPlacements((prev) => [...prev, ...newPlacements]);
          setSelectedPlacementId(lastPlacement.id);
          setSelectedImageId(lastPlacement.imageId);
        } else {
          setSelectedImageId(added[added.length - 1].id);
        }
      }
      if (errors.length > 0) {
        setImageError(errors.join(' '));
      }
    },
    [currentPageGeom, currentPagePlacements.length]
  );

  const handleSelectAndPlaceImage = useCallback(
    (image: UploadedDocImage) => {
      setSelectedImageId(image.id);
      const existing = placements.find((p) => p.imageId === image.id);
      if (existing) {
        if (existing.pageIndex !== currentPageIndex) {
          setCurrentPageIndex(existing.pageIndex);
        }
        setSelectedPlacementId(existing.id);
        return;
      }
      if (!currentPageGeom) return;
      const newPlacement = createDefaultImagePlacement({
        id: `place-${crypto.randomUUID()}`,
        image,
        pageGeom: currentPageGeom,
        offsetIndex: currentPagePlacements.length,
      });
      setPlacements((prev) => [...prev, newPlacement]);
      setSelectedPlacementId(newPlacement.id);
    },
    [placements, currentPageIndex, currentPageGeom, currentPagePlacements.length]
  );

  const handleRemoveUploadedImage = useCallback((imageId: string) => {
    setImages((prev) => {
      const target = prev.find((i) => i.id === imageId);
      if (target) URL.revokeObjectURL(target.objectUrl);
      return prev.filter((i) => i.id !== imageId);
    });
    setPlacements((prev) => prev.filter((p) => p.imageId !== imageId));
    setSelectedImageId((curr) => (curr === imageId ? null : curr));
    setSelectedPlacementId((curr) => {
      if (!curr) return null;
      return placements.some((p) => p.id === curr && p.imageId === imageId) ? null : curr;
    });
  }, [placements]);

  const handleUpdatePlacement = useCallback(
    (id: string, next: Pick<DocImagePlacement, 'x' | 'y' | 'w' | 'h'>) => {
      setPlacements((prev) => prev.map((p) => (p.id === id ? { ...p, ...next } : p)));
    },
    []
  );

  const handleSliderChange = (nextPct: number) => {
    if (!selectedPlacement || !currentPageGeom) return;
    const updated = resizePlacementToWidthPct(selectedPlacement, nextPct, currentPageGeom);
    handleUpdatePlacement(selectedPlacement.id, updated);
  };

  const handleSnap = (anchor: DocImageAnchor) => {
    if (!selectedPlacement || !currentPageGeom) return;
    const updated = snapPlacementToAnchor(selectedPlacement, anchor, currentPageGeom);
    handleUpdatePlacement(selectedPlacement.id, updated);
  };

  const handleResetPosition = () => {
    if (!selectedPlacement || !currentPageGeom) return;
    const updated = resetPlacementPosition(selectedPlacement, currentPageGeom);
    handleUpdatePlacement(selectedPlacement.id, updated);
  };

  const handleToggleAspect = (checked: boolean) => {
    if (!selectedPlacement) return;
    setPlacements((prev) =>
      prev.map((p) => (p.id === selectedPlacement.id ? { ...p, lockAspect: checked } : p))
    );
  };

  const handleApplyToPages = (mode: 'all' | 'odd' | 'even') => {
    if (!selectedPlacement || !inspection) return;
    const targets = inspection.pages
      .map((p) => p.pageIndex)
      .filter((idx) => {
        if (idx === selectedPlacement.pageIndex) return false;
        if (mode === 'all') return true;
        const pageNum = idx + 1;
        return mode === 'odd' ? pageNum % 2 === 1 : pageNum % 2 === 0;
      });
    if (targets.length === 0) return;
    const added = duplicatePlacementToPages({
      source: selectedPlacement,
      targetPageIndices: targets,
      pages: inspection.pages,
    });
    setPlacements((prev) => [...prev, ...added]);
  };

  const handleZoomStep = (delta: number) => {
    const idx = ZOOM_STEPS.findIndex((z) => z >= zoom - 0.01);
    const currentIdx = idx >= 0 ? idx : 2;
    const nextIdx = Math.max(0, Math.min(ZOOM_STEPS.length - 1, currentIdx + delta));
    setZoom(ZOOM_STEPS[nextIdx]);
  };

  const handleDownload = async () => {
    if (!pdfBytes || !inspection) return;
    setExportErrorOrNotice(null);
    setExporting(true);
    try {
      const outputBytes = await embedImagesIntoPdf({
        pdfBytes,
        pages: inspection.pages,
        images,
        placements,
      });
      const outBuffer = new ArrayBuffer(outputBytes.byteLength);
      new Uint8Array(outBuffer).set(outputBytes);
      const blob = new Blob([outBuffer], { type: 'application/pdf' });
      const filename = buildEditedOutputPdfName(sourceName);
      triggerBlobDownload(blob, filename);
      setExportedOnce(true);
      if (exportFormat === 'docx' || sourceKind === 'docx') {
        setExportNotice(
          'Exported as PDF to preserve exact image coordinates and dimensions across every page. Direct DOCX re-export is not used because Word reflows positioned overlays.'
        );
      } else {
        setExportNotice(null);
      }
    } catch (err) {
      setExportNotice(
        err instanceof Error ? err.message : 'Failed to export the edited PDF document.'
      );
    } finally {
      setExporting(false);
    }
  };

  const setExportErrorOrNotice = (msg: string | null) => setExportNotice(msg);

  const isEditorOpen = Boolean(pdfDocument && inspection && pdfBytes);
  const activeStep: 1 | 2 | 3 = !isEditorOpen ? 1 : exportedOnce ? 3 : 2;

  return (
    <div className="min-h-[calc(100vh-140px)] flex flex-col">
      {/* Breadcrumb & Stepper Strip */}
      <div className="border-b ck-border-hairline bg-[color-mix(in_srgb,var(--ck-surface)_80%,transparent)]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-mono text-xs">
            <span className="uppercase tracking-wider font-semibold ck-gold-text">
              DOC WORKSPACE
            </span>
            <span className="ck-text-muted">&gt;</span>
            <span className="ck-text-main font-medium">Image Placement</span>
          </div>

          <ol
            aria-label="Document workflow steps"
            className="flex flex-wrap items-center gap-2 font-mono text-xs"
          >
            {[
              { step: 1, label: 'Upload' },
              { step: 2, label: 'Place Images' },
              { step: 3, label: 'Download' },
            ].map((item, idx) => {
              const isDone = activeStep > item.step;
              const isActive = activeStep === item.step;
              return (
                <li key={item.step} className="inline-flex items-center gap-2">
                  {idx > 0 && <span className="ck-text-muted">&gt;</span>}
                  <span
                    className={`inline-flex items-center gap-1.5 ${
                      isActive ? 'ck-gold-text font-semibold' : 'ck-text-muted'
                    }`}
                  >
                    <span
                      className={`w-5 h-5 rounded-full inline-flex items-center justify-center tabular-nums text-[11px] font-bold ${
                        isActive
                          ? 'bg-[#E5A93B] text-[#281900]'
                          : isDone
                          ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                          : 'ck-surface-recessed ck-text-muted'
                      }`}
                    >
                      {isDone ? <Check className="w-3 h-3" /> : item.step}
                    </span>
                    <span>{item.label}</span>
                  </span>
                </li>
              );
            })}
          </ol>
        </div>
      </div>

      {/* UPLOAD SCREEN */}
      {!isEditorOpen ? (
        <div className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-10 sm:py-14 flex flex-col items-center justify-center gap-8">
          <section className="w-full max-w-2xl ck-card p-6 sm:p-8">
            <input
              ref={docInputRef}
              type="file"
              accept={EDIT_DOC_ACCEPT}
              onChange={(e) => {
                const picked = e.target.files?.[0];
                e.target.value = '';
                void handleDocumentFile(picked);
              }}
              className="hidden"
            />

            <div className="flex flex-col items-center text-center gap-5">
              <div
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (!loadingDoc) docInputRef.current?.click();
                }}
                onKeyDown={(e) => {
                  if (!loadingDoc && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    docInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDocDragActive(true);
                }}
                onDragLeave={() => setDocDragActive(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDocDragActive(false);
                  if (!loadingDoc) void handleDocumentFile(e.dataTransfer.files?.[0]);
                }}
                className={`w-full rounded-xl border-2 border-dashed px-6 py-10 flex flex-col items-center gap-4 transition-colors cursor-pointer ${
                  docDragActive
                    ? 'border-[#E5A93B] bg-[var(--brand-gold-soft)]'
                    : 'ck-border-hairline bg-[var(--ck-surface-2)]/60 hover:border-[#E5A93B]'
                }`}
              >
                <div className="w-14 h-14 rounded-full ck-gold-tint flex items-center justify-center">
                  {loadingDoc ? (
                    <Loader2 className="w-6 h-6 animate-spin" />
                  ) : (
                    <Upload className="w-6 h-6" />
                  )}
                </div>

                <div className="flex flex-col items-center gap-1 max-w-md text-center">
                  <h1 className="font-display text-lg sm:text-[19px] font-semibold leading-snug ck-text-main text-center">
                    Drop your DOCX or PDF here or click to browse
                  </h1>
                  <p className="text-xs ck-text-muted text-center">
                    Only DOCX and PDF. Max 25 MB.
                  </p>
                </div>

                <button
                  type="button"
                  disabled={loadingDoc}
                  onClick={(e) => {
                    e.stopPropagation();
                    docInputRef.current?.click();
                  }}
                  className="inline-flex items-center justify-center gap-2 rounded-full bg-[#E5A93B] hover:bg-[#d99d2f] text-[#281900] px-6 py-2.5 text-sm font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  <FolderOpen className="w-4 h-4" />
                  <span>{loadingDoc ? 'Processing...' : 'Choose File'}</span>
                </button>
              </div>

              {/* Progress Status Chips */}
              <div
                className="w-full flex flex-wrap items-center justify-center gap-2"
                aria-label="Upload processing stages"
              >
                {stages.map((stage) => {
                  const Icon =
                    stage.id === 'reading'
                      ? FileText
                      : stage.id === 'checking'
                      ? FileCheck2
                      : stage.id === 'preview'
                      ? ScanEye
                      : CheckCircle2;
                  const toneClass =
                    stage.status === 'running'
                      ? 'border-[#E5A93B] bg-[var(--brand-gold-soft)] ck-gold-text'
                      : stage.status === 'done'
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                      : stage.status === 'error'
                      ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-400'
                      : 'ck-border-hairline ck-surface-recessed ck-text-muted';
                  return (
                    <span
                      key={stage.id}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-[11px] font-medium transition-colors ${toneClass}`}
                    >
                      {stage.status === 'running' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                      ) : stage.status === 'error' ? (
                        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <Icon
                          className={`w-3.5 h-3.5 shrink-0 ${
                            stage.id === 'ready' && stage.status === 'idle'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : ''
                          }`}
                        />
                      )}
                      <span>{stage.label}</span>
                    </span>
                  );
                })}
              </div>

              {docError && (
                <div
                  role="alert"
                  className="w-full rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-left flex items-start gap-2.5 text-xs sm:text-sm text-rose-700 dark:text-rose-300"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{docError}</span>
                </div>
              )}
            </div>
          </section>

          {/* 3-Column Feature Strip */}
          <section
            aria-label="Service highlights"
            className="w-full max-w-4xl grid grid-cols-1 md:grid-cols-3 gap-4 items-stretch"
          >
            <article className="h-full ck-card-compact p-4 flex items-start gap-3">
              <div className="w-10 h-10 rounded-lg ck-gold-tint flex items-center justify-center shrink-0">
                <Zap className="w-4 h-4" />
              </div>
              <div className="flex flex-col gap-1">
                <h2 className="text-sm font-bold ck-text-main">Instant &amp; Fast</h2>
                <p className="text-xs ck-text-muted leading-relaxed">
                  Place seals, signatures, and logos directly on any page in seconds.
                </p>
              </div>
            </article>

            <article className="h-full ck-card-compact p-4 flex items-start gap-3">
              <div className="w-10 h-10 rounded-lg ck-gold-tint flex items-center justify-center shrink-0">
                <Lock className="w-4 h-4" />
              </div>
              <div className="flex flex-col gap-1">
                <h2 className="text-sm font-bold ck-text-main">Secure Links</h2>
                <p className="text-xs ck-text-muted leading-relaxed">
                  Private document processing with zero third-party file sharing.
                </p>
              </div>
            </article>

            <article className="h-full ck-card-compact p-4 flex items-start gap-3">
              <div className="w-10 h-10 rounded-lg ck-gold-tint flex items-center justify-center shrink-0">
                <ShieldCheck className="w-4 h-4" />
              </div>
              <div className="flex flex-col gap-1">
                <h2 className="text-sm font-bold ck-text-main">Long-Lasting</h2>
                <p className="text-xs ck-text-muted leading-relaxed">
                  Crisp coordinate-accurate PDF exports built for archiving.
                </p>
              </div>
            </article>
          </section>
        </div>
      ) : (
        /* EDITOR SCREEN */
        <div className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 flex flex-col gap-4">
          {/* File Header Card */}
          <section className="ck-card-compact px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-lg ck-gold-tint flex items-center justify-center shrink-0">
                <FileText className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h1 className="text-sm sm:text-base font-bold ck-text-main truncate">
                  {sourceName}
                </h1>
                <p className="font-mono text-xs ck-text-muted tabular-nums">
                  {inspection!.pageCount} {inspection!.pageCount === 1 ? 'page' : 'pages'} ·{' '}
                  {placements.length} {placements.length === 1 ? 'image' : 'images'} placed
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {/* Zoom Controls */}
              <div className="inline-flex items-center gap-1 rounded-full ck-surface-recessed p-1">
                <button
                  type="button"
                  onClick={() => handleZoomStep(-1)}
                  aria-label="Zoom out"
                  className="w-7 h-7 rounded-full inline-flex items-center justify-center ck-text-main hover:bg-[var(--ck-surface)] cursor-pointer"
                >
                  <Minus className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setZoom(1)}
                  className="px-2.5 py-1 rounded-full font-mono text-xs ck-text-main hover:bg-[var(--ck-surface)] tabular-nums cursor-pointer"
                >
                  {zoom === 1 ? 'Fit' : `${Math.round(zoom * 100)}%`}
                </button>
                <button
                  type="button"
                  onClick={() => handleZoomStep(1)}
                  aria-label="Zoom in"
                  className="w-7 h-7 rounded-full inline-flex items-center justify-center ck-text-main hover:bg-[var(--ck-surface)] cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>

              <button
                type="button"
                onClick={resetSession}
                className="ck-btn-secondary inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold cursor-pointer"
              >
                <ArrowLeftRight className="w-3.5 h-3.5" />
                <span>Change File</span>
              </button>
            </div>
          </section>

          {inspection!.isSigned && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-300">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                {inspection!.signatureDetails ??
                  'This PDF appears to be digitally signed. Exporting changes will invalidate existing signatures.'}
              </span>
            </div>
          )}

          {/* Workspace Grid: Main Canvas (8 cols) + Right Panel (4 cols) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            {/* Left / Main Document Canvas Card */}
            <section className="lg:col-span-8 ck-card overflow-hidden flex flex-col">
              {/* Canvas Top Bar */}
              <div className="px-4 py-3 border-b ck-border-hairline bg-[var(--ck-surface-2)]/50 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center rounded-full ck-surface-recessed px-3 py-1 font-mono text-xs ck-text-main tabular-nums">
                    Page {currentPageIndex + 1} of {inspection!.pageCount}
                  </span>
                  {activeMetrics ? (
                    <span className="inline-flex items-center rounded-full ck-gold-tint px-3 py-1 font-mono text-xs tabular-nums">
                      X: {activeMetrics.xCm.toFixed(1)}cm · Y: {activeMetrics.yCm.toFixed(1)}cm
                    </span>
                  ) : (
                    <span className="inline-flex items-center rounded-full ck-surface-recessed px-3 py-1 font-mono text-xs ck-text-muted">
                      Select an image to view coordinates
                    </span>
                  )}
                </div>

                <span className="inline-flex items-center gap-1.5 rounded-full ck-surface-recessed px-3 py-1 font-mono text-[11px] ck-text-muted">
                  <Move className="w-3.5 h-3.5" />
                  <span>Drag · Bottom-right resize</span>
                </span>
              </div>

              {/* Dotted Drafting Canvas */}
              <div className="p-4 sm:p-6 ck-canvas-desk flex items-center justify-center overflow-auto min-h-[420px]">
                {currentPageGeom && (
                  <EditDocumentCanvas
                    pdfDocument={pdfDocument!}
                    pageGeom={currentPageGeom}
                    zoom={zoom}
                    placements={currentPagePlacements}
                    imageMap={imageMap}
                    selectedPlacementId={selectedPlacementId}
                    showBorder={showBorder}
                    onSelectPlacement={(id) => {
                      setSelectedPlacementId(id);
                      const placed = placements.find((p) => p.id === id);
                      if (placed) setSelectedImageId(placed.imageId);
                    }}
                    onDeselectAll={() => setSelectedPlacementId(null)}
                    onUpdatePlacement={handleUpdatePlacement}
                    onDeletePlacement={handleDeletePlacement}
                    onLiveBoxChange={(id, box) =>
                      setLiveBoxOverride(box ? { id, box } : null)
                    }
                  />
                )}
              </div>

              {/* Bottom Snap Bar */}
              <div className="px-4 py-3 border-t ck-border-hairline bg-[var(--ck-surface-2)]/50 flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs ck-text-muted">Snap position</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {DOC_IMAGE_ANCHORS.map((anchor) => (
                    <button
                      key={anchor.id}
                      type="button"
                      disabled={!selectedPlacement}
                      onClick={() => handleSnap(anchor.id)}
                      className="rounded-full ck-btn-secondary px-3 py-1 font-mono text-xs cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      {anchor.label}
                    </button>
                  ))}
                </div>
              </div>
            </section>

            {/* Right Control Panel (stacks under canvas on mobile) */}
            <aside
              aria-label="Image placement controls"
              className="lg:col-span-4 flex flex-col gap-3"
            >
              {/* 1. Page Navigator */}
              <div className="ck-card-compact px-3 py-2.5 flex items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={currentPageIndex <= 0}
                  onClick={() => {
                    setCurrentPageIndex((p) => Math.max(0, p - 1));
                    setSelectedPlacementId(null);
                  }}
                  aria-label="Previous page"
                  className="w-8 h-8 rounded-full ck-btn-secondary inline-flex items-center justify-center cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className="font-mono text-xs font-medium ck-text-main tabular-nums">
                  Page {currentPageIndex + 1} of {inspection!.pageCount}
                </span>
                <button
                  type="button"
                  disabled={currentPageIndex >= inspection!.pageCount - 1}
                  onClick={() => {
                    setCurrentPageIndex((p) => Math.min(inspection!.pageCount - 1, p + 1));
                    setSelectedPlacementId(null);
                  }}
                  aria-label="Next page"
                  className="w-8 h-8 rounded-full ck-btn-secondary inline-flex items-center justify-center cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>

              {/* 2. Upload Images Card */}
              <section className="ck-card-compact p-4 flex flex-col gap-2.5">
                <h2 className="text-sm font-bold ck-text-main">Upload Images</h2>
                <label
                  onDragOver={(e) => {
                    e.preventDefault();
                    setImageDragActive(true);
                  }}
                  onDragLeave={() => setImageDragActive(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setImageDragActive(false);
                    void handleImageFiles(e.dataTransfer.files);
                  }}
                  className={`rounded-xl border border-dashed px-4 py-5 flex flex-col items-center text-center gap-1 cursor-pointer transition-colors ${
                    imageDragActive
                      ? 'border-[#E5A93B] bg-[var(--brand-gold-soft)]'
                      : 'ck-border-hairline bg-[var(--ck-surface-2)]/60 hover:border-[#E5A93B]'
                  }`}
                >
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept={EDIT_IMAGE_ACCEPT}
                    multiple
                    onChange={(e) => {
                      const files = e.target.files ? Array.from(e.target.files) : [];
                      e.target.value = '';
                      void handleImageFiles(files);
                    }}
                    className="sr-only"
                  />
                  <ImagePlus className="w-5 h-5 ck-gold-text" />
                  <span className="text-xs font-medium ck-text-main">
                    Drop PNG or JPG images here
                  </span>
                  <span className="font-mono text-[11px] ck-text-muted">
                    Multiple files allowed · Max 10 MB each
                  </span>
                </label>

                {imageError && (
                  <p role="alert" className="text-xs text-rose-600 dark:text-rose-400 font-medium">
                    {imageError}
                  </p>
                )}
              </section>

              {/* 3. Uploaded Images List */}
              <section className="ck-card-compact p-4 flex flex-col gap-2.5">
                <h2 className="text-sm font-bold ck-text-main">
                  Uploaded Images ({images.length})
                </h2>
                {images.length === 0 ? (
                  <p className="text-xs ck-text-muted">
                    Upload a PNG or JPG above, then click it to place on this page.
                  </p>
                ) : (
                  <div
                    className="flex flex-col gap-1.5 max-h-52 overflow-y-auto pr-0.5"
                    role="listbox"
                    aria-label="Uploaded images"
                  >
                    {images.map((img) => {
                      const isSelected = img.id === selectedImageId;
                      return (
                        <div
                          key={img.id}
                          role="option"
                          tabIndex={0}
                          aria-selected={isSelected}
                          onClick={() => handleSelectAndPlaceImage(img)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleSelectAndPlaceImage(img);
                            }
                          }}
                          className={`flex items-center justify-between gap-2 rounded-lg border p-2 cursor-pointer transition-colors ${
                            isSelected
                              ? 'border-[#E5A93B] bg-[var(--brand-gold-soft)]'
                              : 'ck-border-hairline bg-[var(--ck-surface-2)]/50 hover:border-[#E5A93B]/60'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <img
                              src={img.objectUrl}
                              alt={img.name}
                              className="w-9 h-9 rounded-md object-cover shrink-0 border ck-border-hairline bg-white"
                            />
                            <span
                              className={`text-xs truncate ${
                                isSelected ? 'font-semibold ck-text-main' : 'ck-text-main'
                              }`}
                            >
                              {img.name}
                            </span>
                          </div>
                          <button
                            type="button"
                            aria-label={`Remove ${img.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRemoveUploadedImage(img.id);
                            }}
                            className="w-6 h-6 rounded-full inline-flex items-center justify-center ck-text-muted hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 shrink-0 cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* 4. Image Size on the Page */}
              <section className="ck-card-compact p-4 flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-bold ck-text-main">Image size on the page</h2>
                  <span className="rounded-full ck-gold-tint px-2.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums">
                    {activeMetrics
                      ? `${activeMetrics.widthCm.toFixed(1)} cm · ${activeMetrics.widthPct}%`
                      : '—'}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={!selectedPlacement}
                    onClick={() =>
                      activeMetrics && handleSliderChange(activeMetrics.widthPct - 2)
                    }
                    aria-label="Decrease image size"
                    className="w-7 h-7 rounded-full ck-btn-secondary inline-flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>
                  <input
                    type="range"
                    min={MIN_IMAGE_SLIDER_PCT}
                    max={MAX_IMAGE_SLIDER_PCT}
                    value={
                      activeMetrics
                        ? Math.max(
                            MIN_IMAGE_SLIDER_PCT,
                            Math.min(MAX_IMAGE_SLIDER_PCT, activeMetrics.widthPct)
                          )
                        : 25
                    }
                    disabled={!selectedPlacement}
                    onChange={(e) => handleSliderChange(Number(e.target.value))}
                    aria-label="Image size percentage"
                    className="w-full accent-[#E5A93B] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  />
                  <button
                    type="button"
                    disabled={!selectedPlacement}
                    onClick={() =>
                      activeMetrics && handleSliderChange(activeMetrics.widthPct + 2)
                    }
                    aria-label="Increase image size"
                    className="w-7 h-7 rounded-full ck-btn-secondary inline-flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={!selectedPlacement}
                    onClick={handleResetPosition}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-full ck-btn-secondary py-1.5 px-3 text-xs font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset position</span>
                  </button>
                  {selectedPlacement && (
                    <button
                      type="button"
                      onClick={() => handleDeletePlacement(selectedPlacement.id)}
                      aria-label="Delete selected placed image"
                      className="inline-flex items-center justify-center gap-1 rounded-full border border-rose-500/35 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 py-1.5 px-3 text-xs font-semibold cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete</span>
                    </button>
                  )}
                </div>

                <div className="flex flex-col gap-2 pt-2 border-t ck-border-hairline">
                  <label className="inline-flex items-center gap-2.5 cursor-pointer text-xs ck-text-main select-none">
                    <span className="relative inline-flex items-center justify-center shrink-0">
                      <input
                        type="checkbox"
                        checked={showBorder}
                        onChange={(e) => setShowBorder(e.target.checked)}
                        className="peer sr-only"
                      />
                      <span
                        aria-hidden="true"
                        className={`w-4 h-4 rounded border flex items-center justify-center transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-[#E5A93B]/60 peer-focus-visible:ring-offset-1 ${
                          showBorder
                            ? 'bg-[#E5A93B] border-[#E5A93B] text-[#281900]'
                            : 'bg-[var(--ck-surface)] border-[var(--ck-border-strong)] text-transparent'
                        }`}
                      >
                        <Check className="w-3 h-3 stroke-[3]" />
                      </span>
                    </span>
                    <span>Show border &amp; handle in preview</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer text-xs ck-text-main">
                    <input
                      type="checkbox"
                      checked={selectedPlacement ? selectedPlacement.lockAspect : true}
                      disabled={!selectedPlacement}
                      onChange={(e) => handleToggleAspect(e.target.checked)}
                      className="rounded border-[var(--ck-border-strong)] accent-[#E5A93B] disabled:opacity-40"
                    />
                    <span>Keep aspect ratio (recommended)</span>
                  </label>
                </div>
              </section>

              {/* 5. Big Gold Download Button with Format Selector */}
              <div className="flex flex-col gap-2">
                <div className="flex items-stretch rounded-full bg-[#E5A93B] text-[#281900] overflow-hidden shadow-sm">
                  <button
                    type="button"
                    disabled={exporting}
                    onClick={() => void handleDownload()}
                    className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-bold hover:bg-[#d99d2f] transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {exporting ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Download className="w-4 h-4" />
                    )}
                    <span>{exporting ? 'Exporting...' : 'Download Edited Document'}</span>
                  </button>
                  <div className="border-l border-[#281900]/20 flex items-center">
                    <select
                      aria-label="Export format"
                      value={exportFormat}
                      onChange={(e) => {
                        const next = e.target.value as 'pdf' | 'docx';
                        setExportFormat(next);
                        if (next === 'docx') {
                          setExportNotice(
                            'DOCX exports as PDF to guarantee exact image positions and sizes match the preview without Word layout reflow.'
                          );
                        } else {
                          setExportNotice(null);
                        }
                      }}
                      className="bg-transparent border-0 py-3 pl-2.5 pr-4 font-mono text-xs font-semibold text-[#281900] focus:outline-none cursor-pointer"
                    >
                      <option value="pdf">PDF</option>
                      <option value="docx">DOCX → PDF</option>
                    </select>
                  </div>
                </div>

                {sourceKind === 'docx' && !exportNotice && (
                  <p className="text-[11px] ck-text-muted px-1">
                    Source is DOCX — exported output is a PDF so every placed image stays at the exact position shown above.
                  </p>
                )}

                {exportNotice && (
                  <p className="text-[11px] ck-gold-text px-1 font-medium">
                    {exportNotice}
                  </p>
                )}
              </div>

              {/* 6. Collapsible Rows */}
              <div className="flex flex-col gap-2">
                <details className="ck-card-compact overflow-hidden group">
                  <summary className="px-4 py-3 text-sm font-semibold ck-text-main cursor-pointer flex items-center justify-between list-none">
                    <span>Multi-page options</span>
                    <ChevronDown className="w-4 h-4 ck-text-muted transition-transform group-open:rotate-180" />
                  </summary>
                  <div className="px-4 pb-3 pt-2 border-t ck-border-hairline flex flex-col gap-2 text-xs ck-text-muted">
                    <p>Duplicate the selected image to other pages at the same position:</p>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={!selectedPlacement || inspection!.pageCount < 2}
                        onClick={() => handleApplyToPages('all')}
                        className="ck-btn-secondary rounded-full px-3 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                      >
                        All pages
                      </button>
                      <button
                        type="button"
                        disabled={!selectedPlacement || inspection!.pageCount < 2}
                        onClick={() => handleApplyToPages('odd')}
                        className="ck-btn-secondary rounded-full px-3 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                      >
                        Odd pages
                      </button>
                      <button
                        type="button"
                        disabled={!selectedPlacement || inspection!.pageCount < 2}
                        onClick={() => handleApplyToPages('even')}
                        className="ck-btn-secondary rounded-full px-3 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                      >
                        Even pages
                      </button>
                    </div>
                  </div>
                </details>

                <details className="ck-card-compact overflow-hidden group">
                  <summary className="px-4 py-3 text-sm font-semibold ck-text-main cursor-pointer flex items-center justify-between list-none">
                    <span>Placed images ({placements.length})</span>
                    <ChevronDown className="w-4 h-4 ck-text-muted transition-transform group-open:rotate-180" />
                  </summary>
                  <div className="px-4 pb-3 pt-2 border-t ck-border-hairline flex flex-col gap-1.5 max-h-44 overflow-y-auto">
                    {placements.length === 0 ? (
                      <span className="text-xs ck-text-muted">No images placed yet.</span>
                    ) : (
                      placements.map((p, idx) => {
                        const asset = imageMap.get(p.imageId);
                        const isSelected = p.id === selectedPlacementId;
                        return (
                          <div
                            key={p.id}
                            className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs ${
                              isSelected
                                ? 'bg-[var(--brand-gold-soft)] ck-text-main font-semibold'
                                : 'ck-text-muted hover:bg-[var(--ck-surface-2)]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setCurrentPageIndex(p.pageIndex);
                                setSelectedPlacementId(p.id);
                                setSelectedImageId(p.imageId);
                              }}
                              className="flex-1 text-left font-mono text-[11px] truncate cursor-pointer"
                            >
                              {idx + 1}. {asset?.name ?? 'image'} · Page {p.pageIndex + 1}
                            </button>
                            <button
                              type="button"
                              aria-label={`Delete placement ${idx + 1}`}
                              onClick={() => handleDeletePlacement(p.id)}
                              className="text-rose-500 hover:text-rose-600 cursor-pointer shrink-0"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                </details>
              </div>
            </aside>
          </div>
        </div>
      )}
    </div>
  );
}
