import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Info,
  KeyRound,
  Layers,
  Loader2,
  Move,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { CreatedQrRecord } from '../lib/api';
import {
  clearQrPlacementPrefs,
  inferPlacementAnchor,
  loadQrPlacementPrefs,
  saveQrPlacementPrefs,
  type QrPlacementAnchor,
} from '../lib/homePrefs';
import {
  checkQrRegionDark,
  clampSquarePlacement,
  computePrintedModuleSizeMm,
  copyPlacementOntoTargetPage,
  copyPlacementToAllDocumentPages,
  createDefaultPage1Placement,
  createPlacementFromPrefs,
  DEFAULT_MIN_MODULE_MM,
  formatQrPdfLabel,
  getPlacementPrintCm,
  getQrWidthPctBounds,
  PT_PER_CM,
  SMALL_QR_WARNING_CM,
  toggleQrOnPage,
  type PdfInspectionResult,
  type PdfPlacement,
} from '../lib/pdfEditor';
import { ConfirmDialog } from './ConfirmDialog';
import { PdfPageCanvas } from './PdfPageCanvas';

const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

interface PdfQrPlacementPanelProps {
  pdfDocument: PDFDocumentProxy;
  inspection: PdfInspectionResult;
  qrPngDataUrl: string | null;
  qrModuleCount?: number;
  minModuleWarningMm?: number;
  documentName?: string;
  sourceFileName?: string;
  sourceKindLabel?: string | null;
  stepNumber?: number;
  safeMargin?: boolean;
  onSafeMarginChange?: (next: boolean) => void;
  isGeneratingQr?: boolean;
  /** True while the background upload is still in flight (status chip only, does not block Download) */
  uploadPending?: boolean;
  /** True after user clicked Download while upload is still finishing */
  waitingForUpload?: boolean;
  uploadProgress?: number;
  /** True when upload failed and user must retry before downloading */
  uploadBlocked?: boolean;
  downloading?: boolean;
  downloadSuccess?: boolean;
  downloadError?: string | null;
  onDownloadAgain?: () => void;
  onChangeFile?: () => void;
  onDownloadPdfWithQr: (placements: PdfPlacement[]) => Promise<void>;
  /** Optional record + delete handler for the collapsed Short Link & Delete Token section */
  originalRecord?: CreatedQrRecord | null;
  deletingOriginal?: boolean;
  deletedMessage?: string | null;
  onDeleteOriginal?: () => Promise<void>;
  onUploadAnotherAfterDelete?: () => void;
}

const ANCHOR_OPTIONS: Array<{ id: QrPlacementAnchor; label: string }> = [
  { id: 'top-left', label: 'Top-L' },
  { id: 'top-right', label: 'Top-R' },
  { id: 'bottom-left', label: 'Bot-L' },
  { id: 'bottom-right', label: 'Bot-R' },
  { id: 'top-center', label: 'Top-C' },
  { id: 'bottom-center', label: 'Bot-C' },
];

export function PdfQrPlacementPanel({
  pdfDocument,
  inspection,
  qrPngDataUrl,
  qrModuleCount = 33,
  minModuleWarningMm = DEFAULT_MIN_MODULE_MM,
  documentName,
  sourceFileName,
  sourceKindLabel,
  stepNumber,
  safeMargin,
  onSafeMarginChange,
  isGeneratingQr = false,
  uploadPending: _uploadPending = false,
  waitingForUpload = false,
  uploadProgress = 0,
  uploadBlocked = false,
  downloading = false,
  downloadSuccess = false,
  downloadError = null,
  onDownloadAgain,
  onChangeFile,
  onDownloadPdfWithQr,
  originalRecord,
  deletingOriginal = false,
  deletedMessage = null,
  onDeleteOriginal,
  onUploadAnotherAfterDelete,
}: PdfQrPlacementPanelProps) {
  const [zoom, setZoom] = useState<number>(1);
  const [currentPageIndex, setCurrentPageIndex] = useState(0);
  const [placements, setPlacements] = useState<PdfPlacement[]>(() => {
    const page1 = inspection.pages[0];
    return page1
      ? [createPlacementFromPrefs(page1, loadQrPlacementPrefs(), `qr-${crypto.randomUUID()}`)]
      : [];
  });
  const [selectedPlacementId, setSelectedPlacementId] = useState<string | null>(null);
  const [liveSizeOverride, setLiveSizeOverride] = useState<{
    id: string;
    cm: number;
    pct: number;
  } | null>(null);
  const [isDarkRegion, setIsDarkRegion] = useState(false);
  const [showPreviewBorder, setShowPreviewBorder] = useState(true);
  const qrLabelText = useMemo(() => formatQrPdfLabel(sourceFileName), [sourceFileName]);

  // Saved "Copy to all pages" pre-selected offer (never applied silently)
  const [copyAllOfferVisible, setCopyAllOfferVisible] = useState<boolean>(() => {
    const prefs = loadQrPlacementPrefs();
    return inspection.pageCount > 1 && prefs.usedCopyToAllPages;
  });

  // Confirmation states
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  // Collapsed sections (all closed by default)
  const [multiPageOpen, setMultiPageOpen] = useState(false);
  const [placedListOpen, setPlacedListOpen] = useState(false);
  const [linkSectionOpen, setLinkSectionOpen] = useState(false);
  const [copyPageInput, setCopyPageInput] = useState(() =>
    inspection.pageCount > 1 ? '2' : '1'
  );

  // Short link / delete token UI states
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);

  const workspaceRef = useRef<HTMLElement | null>(null);
  const pageCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastScrolledInspectionRef = useRef<PdfInspectionResult | null>(null);
  const lastSourcePageIndexRef = useRef<number>(0);

  // Re-initialize placements from saved localStorage prefs whenever a new PDF loads
  useEffect(() => {
    const page1 = inspection.pages[0];
    if (!page1) return;
    const saved = loadQrPlacementPrefs();
    const initial = createPlacementFromPrefs(page1, saved, `qr-${crypto.randomUUID()}`);
    setZoom(1);
    setCurrentPageIndex(0);
    lastSourcePageIndexRef.current = 0;
    setPlacements([initial]);
    setSelectedPlacementId(initial.id);
    setLiveSizeOverride(null);
    setIsDarkRegion(false);
    setConfirmingReset(false);
    setDeleteDialogOpen(false);
    setCopyPageInput(inspection.pageCount > 1 ? '2' : '1');
    setCopyAllOfferVisible(inspection.pageCount > 1 && saved.usedCopyToAllPages);
    pageCanvasRef.current = null;
  }, [inspection]);

  // Smoothly scroll workspace into view once per newly loaded PDF
  useEffect(() => {
    if (lastScrolledInspectionRef.current === inspection) return;
    lastScrolledInspectionRef.current = inspection;
    const timer = window.setTimeout(() => {
      workspaceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [inspection]);

  const currentPageGeom = inspection.pages[currentPageIndex] ?? inspection.pages[0];

  const currentPagePlacements = useMemo(
    () => placements.filter((p) => p.pageIndex === currentPageIndex),
    [placements, currentPageIndex]
  );

  const activeOnCurrentPage = useMemo(() => {
    if (currentPagePlacements.length === 0) return null;
    return (
      currentPagePlacements.find((p) => p.id === selectedPlacementId) ?? currentPagePlacements[0]
    );
  }, [currentPagePlacements, selectedPlacementId]);

  const placedPageSet = useMemo(
    () => new Set(placements.map((p) => p.pageIndex)),
    [placements]
  );

  const hasQrOnCurrentPage = currentPagePlacements.length > 0;

  // Remember which page last had an active QR so toggling ON another page starts from it
  useEffect(() => {
    if (hasQrOnCurrentPage) {
      lastSourcePageIndexRef.current = currentPageIndex;
    }
  }, [currentPageIndex, hasQrOnCurrentPage]);

  const evaluateDarkUnderPlacement = useCallback(
    (target: PdfPlacement | null) => {
      const canvas = pageCanvasRef.current;
      if (!canvas || canvas.width <= 0 || canvas.height <= 0 || !target) {
        setIsDarkRegion(false);
        return;
      }
      if (target.pageIndex !== currentPageIndex) {
        setIsDarkRegion(false);
        return;
      }
      setIsDarkRegion(checkQrRegionDark(canvas, target));
    },
    [currentPageIndex]
  );

  useEffect(() => {
    evaluateDarkUnderPlacement(activeOnCurrentPage);
  }, [activeOnCurrentPage, evaluateDarkUnderPlacement]);

  const handleCanvasReady = useCallback(
    (canvas: HTMLCanvasElement) => {
      pageCanvasRef.current = canvas;
      evaluateDarkUnderPlacement(activeOnCurrentPage);
    },
    [activeOnCurrentPage, evaluateDarkUnderPlacement]
  );

  const persistPlacementToPrefs = useCallback(
    (item: Pick<PdfPlacement, 'x' | 'y' | 'w' | 'h'>, pageGeom: (typeof inspection.pages)[number]) => {
      saveQrPlacementPrefs({
        xFrac: item.x,
        yFrac: item.y,
        wFrac: item.w,
        hFrac: item.h,
        anchor: inferPlacementAnchor(item),
        referenceWidthPt: pageGeom.displayedWidthPt,
        referenceHeightPt: pageGeom.displayedHeightPt,
      });
    },
    []
  );

  const handleUpdatePlacement = useCallback(
    (id: string, next: Pick<PdfPlacement, 'x' | 'y' | 'w' | 'h'>) => {
      setLiveSizeOverride(null);
      setPlacements((prev) =>
        prev.map((item) => {
          if (item.id !== id) return item;
          const geom = inspection.pages[item.pageIndex] ?? currentPageGeom;
          if (geom) {
            persistPlacementToPrefs(next, geom);
          }
          return { ...item, ...next };
        })
      );
    },
    [inspection.pages, currentPageGeom, persistPlacementToPrefs]
  );

  const goToPage = (targetIdx: number) => {
    const safeIdx = Math.max(0, Math.min(inspection.pageCount - 1, targetIdx));
    if (safeIdx === currentPageIndex) return;
    pageCanvasRef.current = null;
    setIsDarkRegion(false);
    setLiveSizeOverride(null);
    setConfirmingReset(false);
    setCurrentPageIndex(safeIdx);
    const onTarget = placements.find((p) => p.pageIndex === safeIdx);
    if (onTarget) {
      setSelectedPlacementId(onTarget.id);
    }
  };

  const getSourcePlacementForCopy = useCallback((): {
    source: PdfPlacement;
    sourcePage: (typeof inspection.pages)[number];
  } | null => {
    if (activeOnCurrentPage) {
      return { source: activeOnCurrentPage, sourcePage: currentPageGeom };
    }
    const fromLastPage = placements.find(
      (p) => p.pageIndex === lastSourcePageIndexRef.current
    );
    const fallback = fromLastPage ?? placements[placements.length - 1] ?? null;
    if (!fallback) return null;
    const sourcePage = inspection.pages[fallback.pageIndex] ?? currentPageGeom;
    return { source: fallback, sourcePage };
  }, [activeOnCurrentPage, currentPageGeom, inspection.pages, placements]);

  const handleTogglePageQr = () => {
    const next = toggleQrOnPage({
      placements,
      pages: inspection.pages,
      targetPageIndex: currentPageIndex,
      sourcePageIndex: lastSourcePageIndexRef.current,
      fallbackPrefs: loadQrPlacementPrefs(),
    });
    setPlacements(next);
    if (hasQrOnCurrentPage) {
      setIsDarkRegion(false);
      setLiveSizeOverride(null);
      if (next.length > 0 && !next.some((p) => p.id === selectedPlacementId)) {
        setSelectedPlacementId(next[0].id);
      }
    } else {
      const added = next.find((p) => p.pageIndex === currentPageIndex);
      if (added) setSelectedPlacementId(added.id);
      lastSourcePageIndexRef.current = currentPageIndex;
    }
  };

  const handleSnapToAnchor = (anchor: QrPlacementAnchor) => {
    if (!activeOnCurrentPage || !currentPageGeom) return;
    const minSidePt = Math.min(
      currentPageGeom.displayedWidthPt,
      currentPageGeom.displayedHeightPt
    );
    const marginPt = Math.min(20, minSidePt * 0.06);
    const mx = marginPt / Math.max(1, currentPageGeom.displayedWidthPt);
    const my = marginPt / Math.max(1, currentPageGeom.displayedHeightPt);
    const w = activeOnCurrentPage.w;
    const h = activeOnCurrentPage.h;

    const targetX =
      anchor === 'top-center' || anchor === 'bottom-center'
        ? (1 - w) / 2
        : anchor === 'top-left' || anchor === 'bottom-left'
        ? mx
        : 1 - w - mx;
    const targetY =
      anchor === 'top-left' || anchor === 'top-right' || anchor === 'top-center'
        ? my
        : 1 - h - my;

    const clamped = clampSquarePlacement(
      { x: targetX, y: targetY, w, h },
      currentPageGeom
    );
    handleUpdatePlacement(activeOnCurrentPage.id, clamped);
  };

  const handleCopyToNextPage = () => {
    if (currentPageIndex >= inspection.pageCount - 1) return;
    const srcInfo = getSourcePlacementForCopy();
    if (!srcInfo) return;
    const nextIdx = currentPageIndex + 1;
    const next = copyPlacementOntoTargetPage({
      placements,
      pages: inspection.pages,
      source: srcInfo.source,
      targetPageIndex: nextIdx,
    });
    setPlacements(next);
    const onNext = next.find((p) => p.pageIndex === nextIdx);
    if (onNext) setSelectedPlacementId(onNext.id);
    goToPage(nextIdx);
  };

  const handleCopyToPageNumber = () => {
    const pageNum = Number.parseInt(copyPageInput, 10);
    if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > inspection.pageCount) return;
    const targetIdx = pageNum - 1;
    const srcInfo = getSourcePlacementForCopy();
    if (!srcInfo) return;
    const next = copyPlacementOntoTargetPage({
      placements,
      pages: inspection.pages,
      source: srcInfo.source,
      targetPageIndex: targetIdx,
    });
    setPlacements(next);
    const onTarget = next.find((p) => p.pageIndex === targetIdx);
    if (onTarget) setSelectedPlacementId(onTarget.id);
    goToPage(targetIdx);
  };

  const handleCopyToAllPages = () => {
    if (inspection.pageCount <= 1) return;
    const srcInfo = getSourcePlacementForCopy();
    if (!srcInfo) return;
    const nextPlacements = copyPlacementToAllDocumentPages({
      placements,
      pages: inspection.pages,
      source: srcInfo.source,
    });
    setPlacements(nextPlacements);
    setCopyAllOfferVisible(false);
    saveQrPlacementPrefs({ usedCopyToAllPages: true });
    const currentAfter = nextPlacements.find((p) => p.pageIndex === currentPageIndex);
    if (currentAfter) setSelectedPlacementId(currentAfter.id);
  };

  const handleRemoveFromCurrentPage = () => {
    if (!hasQrOnCurrentPage) return;
    const remaining = placements.filter((p) => p.pageIndex !== currentPageIndex);
    setPlacements(remaining);
    setIsDarkRegion(false);
    setLiveSizeOverride(null);
    setSelectedPlacementId(remaining[0]?.id ?? null);
  };

  const handleRemovePlacementById = (id: string) => {
    const remaining = placements.filter((p) => p.id !== id);
    setPlacements(remaining);
    if (selectedPlacementId === id) {
      setSelectedPlacementId(remaining[0]?.id ?? null);
    }
  };

  const handleConfirmResetPosition = () => {
    clearQrPlacementPrefs();
    setConfirmingReset(false);
    setCopyAllOfferVisible(false);
    setLiveSizeOverride(null);

    if (!currentPageGeom) return;
    const fresh = createDefaultPage1Placement(
      currentPageGeom,
      activeOnCurrentPage?.id ?? `qr-${crypto.randomUUID()}`
    );
    setPlacements((prev) => [
      ...prev.filter((p) => p.pageIndex !== currentPageIndex),
      fresh,
    ]);
    setSelectedPlacementId(fresh.id);
  };

  const handleDownloadClick = async () => {
    if (placements.length === 0 || !qrPngDataUrl || deletedMessage) return;
    const prefTarget = activeOnCurrentPage ?? placements[0];
    if (prefTarget) {
      const geom = inspection.pages[prefTarget.pageIndex] ?? currentPageGeom;
      if (geom) {
        persistPlacementToPrefs(prefTarget, geom);
      }
    }
    await onDownloadPdfWithQr(placements);
  };

  const handleCopyText = async (text: string, which: 'link' | 'token') => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'link') {
        setCopiedLink(true);
        window.setTimeout(() => setCopiedLink(false), 2000);
      } else {
        setCopiedToken(true);
        window.setTimeout(() => setCopiedToken(false), 2000);
      }
    } catch {
      // ignore clipboard errors
    }
  };

  const { minPct, maxPct } = useMemo(
    () => getQrWidthPctBounds(currentPageGeom),
    [currentPageGeom]
  );

  const sliderValuePct = activeOnCurrentPage
    ? Math.max(
        minPct,
        Math.min(maxPct, Number((activeOnCurrentPage.w * 100).toFixed(1)))
      )
    : Math.max(minPct, Math.min(maxPct, 18));

  const displayPct = useMemo(() => {
    if (!activeOnCurrentPage) return null;
    const rawPct =
      liveSizeOverride && liveSizeOverride.id === activeOnCurrentPage.id
        ? liveSizeOverride.pct
        : activeOnCurrentPage.w * 100;
    return rawPct < 10 ? Number(rawPct.toFixed(1)) : Math.round(rawPct);
  }, [activeOnCurrentPage, liveSizeOverride]);

  const sizeDisplayCm = useMemo(() => {
    if (!activeOnCurrentPage) return null;
    if (liveSizeOverride && liveSizeOverride.id === activeOnCurrentPage.id) {
      return liveSizeOverride.cm;
    }
    return getPlacementPrintCm(activeOnCurrentPage, currentPageGeom).widthCm;
  }, [activeOnCurrentPage, liveSizeOverride, currentPageGeom]);

  const coordDisplayCm = useMemo(() => {
    if (!activeOnCurrentPage || !currentPageGeom) return null;
    return {
      xCm: ((activeOnCurrentPage.x * currentPageGeom.displayedWidthPt) / PT_PER_CM).toFixed(1),
      yCm: ((activeOnCurrentPage.y * currentPageGeom.displayedHeightPt) / PT_PER_CM).toFixed(1),
    };
  }, [activeOnCurrentPage, currentPageGeom]);

  const activeAnchor = useMemo(
    () => (activeOnCurrentPage ? inferPlacementAnchor(activeOnCurrentPage) : null),
    [activeOnCurrentPage]
  );

  const quietZoneModules = safeMargin === false ? 0 : 4;
  const moduleSizeMm = useMemo(() => {
    if (sizeDisplayCm === null) return null;
    return computePrintedModuleSizeMm(sizeDisplayCm, qrModuleCount, quietZoneModules);
  }, [sizeDisplayCm, qrModuleCount, quietZoneModules]);

  const isVerySmallQr =
    (sizeDisplayCm !== null && sizeDisplayCm < SMALL_QR_WARNING_CM) ||
    (moduleSizeMm !== null && moduleSizeMm < minModuleWarningMm);

  const handleSliderChange = (nextPct: number) => {
    if (!activeOnCurrentPage || !currentPageGeom) return;
    const wCandidate = nextPct / 100;
    const hCandidate =
      (wCandidate * currentPageGeom.displayedWidthPt) /
      Math.max(1, currentPageGeom.displayedHeightPt);
    const clamped = clampSquarePlacement(
      {
        x: activeOnCurrentPage.x,
        y: activeOnCurrentPage.y,
        w: wCandidate,
        h: hCandidate,
      },
      currentPageGeom
    );
    handleUpdatePlacement(activeOnCurrentPage.id, clamped);
  };

  const canDownload = Boolean(qrPngDataUrl) && placements.length > 0 && !downloading && !deletedMessage && !uploadBlocked;

  return (
    <section
      ref={workspaceRef}
      aria-label="Place the QR on your PDF"
      className="scroll-mt-20 space-y-2 pb-16 lg:pb-0"
    >
      {/* Session Protocol Stepper Strip */}
      <div className="ck-card-compact px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-1.5 font-mono ck-text-muted">
          <span className="font-bold uppercase tracking-wider ck-text-main">PDF Workspace</span>
          <ChevronRight className="w-3 h-3 opacity-60" />
          <span>Vector QR Placement</span>
        </div>

        <div className="flex items-center gap-2 font-mono">
          <span className="inline-flex items-center gap-1 font-semibold ck-text-main">
            <span className="w-3.5 h-3.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 flex items-center justify-center">
              <Check className="w-2.5 h-2.5" />
            </span>
            <span>1. Upload</span>
          </span>
          <ArrowRight className="w-3 h-3 ck-text-muted opacity-50" />
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#0A1832] text-white dark:bg-[#E8B94F] dark:text-[#0B0B0F] font-semibold">
            <span className="w-1.5 h-1.5 rounded-full bg-[#D9A441] dark:bg-[#0B0B0F] animate-pulse" />
            <span>2. Place QR</span>
          </span>
          <ArrowRight className="w-3 h-3 ck-text-muted opacity-50" />
          <span
            className={`inline-flex items-center gap-1 font-semibold ${
              downloadSuccess ? 'text-emerald-700 dark:text-emerald-400' : 'ck-text-muted'
            }`}
          >
            {downloadSuccess && <Check className="w-3 h-3" />}
            <span>3. Download</span>
          </span>
        </div>

        <div className="hidden md:flex items-center gap-1.5 font-mono ck-text-muted">
          <span className="w-1.5 h-1.5 rounded-full bg-[#D9A441] dark:bg-[#E8B94F]" />
          <span>VECTOR · ECL M</span>
        </div>
      </div>

      {/* Top Operational File Bar & Zoom Controls */}
      <div className="ck-card-compact px-3 py-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          {stepNumber ? (
            <span className="w-7 h-7 rounded-lg bg-[#0A1832] dark:bg-[#E8B94F] text-white dark:text-[#0B0B0F] text-xs font-extrabold flex items-center justify-center shrink-0">
              {stepNumber}
            </span>
          ) : (
            <div className="w-8 h-8 rounded-lg bg-rose-500/12 border border-rose-500/20 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
              <FileText className="w-4 h-4" />
            </div>
          )}

          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="font-display text-xs sm:text-sm font-bold ck-text-main truncate">
                {documentName || 'Place the QR on your PDF'}
              </h2>
              {sourceKindLabel && (
                <span className="px-2 py-0.5 rounded-full ck-gold-tint font-mono text-[10px] font-bold uppercase">
                  {sourceKindLabel}
                </span>
              )}
              {isGeneratingQr && (
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full ck-gold-tint shrink-0">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  <span>Generating QR...</span>
                </span>
              )}
            </div>

            <p className="font-mono text-[10px] ck-text-muted truncate">
              {inspection.pageCount} {inspection.pageCount === 1 ? 'page' : 'pages'} &middot;{' '}
              <span className="ck-gold-text font-semibold">
                {placedPageSet.size} of {inspection.pageCount} with QR
              </span>
            </p>
          </div>
        </div>

        {/* Zoom (-, %, +, Fit) & Change File */}
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex items-center ck-surface-recessed rounded-lg p-0.5 gap-0.5">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
              title="Zoom out"
              aria-label="Zoom out"
              className="p-1 rounded-md ck-text-muted hover:text-[var(--ck-text)] hover:bg-[var(--ck-surface)] transition cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <select
              aria-label="Zoom level"
              value={ZOOM_PRESETS.includes(zoom as (typeof ZOOM_PRESETS)[number]) ? zoom : ''}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (v > 0) setZoom(v);
              }}
              className="bg-transparent font-mono text-[11px] font-bold ck-text-main px-1 outline-none cursor-pointer"
            >
              {!ZOOM_PRESETS.includes(zoom as (typeof ZOOM_PRESETS)[number]) && (
                <option value="">{Math.round(zoom * 100)}%</option>
              )}
              {ZOOM_PRESETS.map((z) => (
                <option key={z} value={z}>
                  {z === 1 ? 'Fit' : `${Math.round(z * 100)}%`}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
              title="Zoom in"
              aria-label="Zoom in"
              className="p-1 rounded-md ck-text-muted hover:text-[var(--ck-text)] hover:bg-[var(--ck-surface)] transition cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoom(1)}
              title="Reset zoom to compact fit"
              className={`px-1.5 py-0.5 rounded-md font-mono text-[10px] font-bold transition cursor-pointer ${
                zoom === 1
                  ? 'bg-[var(--ck-surface)] ck-text-main shadow-2xs border ck-border-hairline'
                  : 'ck-text-muted hover:text-[var(--ck-text)]'
              }`}
            >
              Fit
            </button>
          </div>

          {onChangeFile && (
            <button
              type="button"
              onClick={onChangeFile}
              className="ck-btn-secondary px-2.5 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer"
            >
              Change File
            </button>
          )}
        </div>
      </div>

      {/* Contextual Notices */}
      {inspection.isSigned && (
        <div className="flex items-start gap-2.5 ck-gold-tint rounded-xl px-4 py-2.5 text-xs">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <div>
            <strong>Digitally Signed PDF Warning:</strong> {inspection.signatureDetails}
          </div>
        </div>
      )}

      {sourceKindLabel === 'Converted from Word' && (
        <div className="flex items-start gap-2.5 ck-surface-recessed rounded-xl px-4 py-2.5 text-xs ck-text-muted">
          <Info className="w-4 h-4 text-[#D9A441] dark:text-[#E8B94F] shrink-0 mt-0.5" />
          <span>Converted from Word to PDF — review layout before downloading.</span>
        </div>
      )}

      {downloadError && (
        <div
          role="alert"
          className="flex items-start gap-2.5 bg-rose-500/10 border border-rose-500/30 rounded-xl px-4 py-3 text-xs text-rose-700 dark:text-rose-300"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="flex-1">
            <strong className="block font-bold">Could not embed QR code into the PDF</strong>
            <span>{downloadError}</span>
          </div>
        </div>
      )}

      {/* Main Compact Split Workspace: Preview Left (or Top on Mobile) + Narrow Sticky Controls Rail (284px) */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_284px] gap-3 items-start">
        {/* Left: Interactive Document Canvas */}
        <div className="flex flex-col gap-2 min-w-0">
          <div className="ck-card p-2 sm:p-3 flex flex-col gap-2">
            {/* Canvas Status Header */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full ck-surface-recessed font-mono text-[11px] font-semibold ck-text-main">
                <span
                  className={`w-2 h-2 rounded-full ${
                    hasQrOnCurrentPage
                      ? 'bg-[#D9A441] dark:bg-[#E8B94F]'
                      : 'bg-slate-400 dark:bg-slate-600'
                  }`}
                  aria-hidden="true"
                />
                <span>
                  Page {currentPageIndex + 1} of {inspection.pageCount}
                  {currentPageGeom.rotation !== 0 ? ` (${currentPageGeom.rotation}°)` : ''}
                </span>
              </span>

              <div className="flex items-center gap-1.5">
                {coordDisplayCm && (
                  <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-full ck-surface-recessed font-mono text-[10px] ck-text-muted">
                    X: {coordDisplayCm.xCm}cm &middot; Y: {coordDisplayCm.yCm}cm
                  </span>
                )}
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full ck-gold-tint font-mono text-[10px] font-semibold">
                  <Move className="w-3 h-3" />
                  <span>Drag &middot; Corner resize</span>
                </span>
              </div>
            </div>

            {/* Recessed Document Desk Surface */}
            <div className="ck-canvas-desk rounded-xl border ck-border-hairline p-2 sm:p-2.5 overflow-auto max-h-[60vh] flex justify-center">
              <PdfPageCanvas
                key={`preview-page-${currentPageIndex}`}
                pdfDocument={pdfDocument}
                pageGeom={currentPageGeom}
                zoom={zoom}
                scrollRoot={null}
                fitContainerWidth={true}
                maxBaseWidthPx={560}
                showPageLabel={false}
                showBorder={showPreviewBorder}
                placements={currentPagePlacements}
                selectedPlacementId={activeOnCurrentPage?.id ?? null}
                generatedQrDataUrl={qrPngDataUrl}
                qrLabelText={qrLabelText}
                disabled={downloading}
                onSelectPlacement={setSelectedPlacementId}
                onUpdatePlacement={handleUpdatePlacement}
                onLiveSizeChange={(id, liveWidthPx, pageCssWidth) => {
                  if (pageCssWidth <= 0) return;
                  const frac = liveWidthPx / pageCssWidth;
                  const cm = Number(((frac * currentPageGeom.displayedWidthPt) / PT_PER_CM).toFixed(1));
                  const pct = Number((frac * 100).toFixed(1));
                  setLiveSizeOverride({ id, cm, pct });
                }}
                onCanvasReady={handleCanvasReady}
              />
            </div>

            {/* Quick Positioning Anchor Presets & Page Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                <span className="font-mono text-[10px] font-semibold ck-text-muted mr-0.5">
                  Snap:
                </span>
                {ANCHOR_OPTIONS.map((opt) => {
                  const isActiveAnchor = activeAnchor === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={!hasQrOnCurrentPage}
                      onClick={() => handleSnapToAnchor(opt.id)}
                      className={`px-2 py-0.5 rounded-md font-mono text-[10px] font-semibold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                        isActiveAnchor
                          ? 'bg-[#0A1832] text-white dark:bg-[#E8B94F] dark:text-[#0B0B0F]'
                          : 'ck-surface-recessed ck-text-main hover:border-[var(--brand-gold-border)]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              {inspection.pageCount > 1 && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="Previous page"
                    disabled={currentPageIndex <= 0}
                    onClick={() => goToPage(currentPageIndex - 1)}
                    className="ck-btn-secondary p-1 rounded-md disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <span className="font-mono text-[10px] font-bold ck-text-main px-1">
                    {currentPageIndex + 1} / {inspection.pageCount}
                  </span>
                  <button
                    type="button"
                    aria-label="Next page"
                    disabled={currentPageIndex >= inspection.pageCount - 1}
                    onClick={() => goToPage(currentPageIndex + 1)}
                    className="ck-btn-secondary p-1 rounded-md disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Right Narrow Sticky Control Panel (~284px wide on desktop) */}
        <aside className="w-full space-y-2 text-xs lg:sticky lg:top-20">
          <div className="ck-card p-3 space-y-2">
            {/* 1. Target Page Switcher + Gold Dot Indicators + Per-Page Toggle */}
            <div className="ck-surface-recessed rounded-xl p-2 space-y-1.5">
              <div className="flex items-center justify-between gap-1.5">
                <button
                  type="button"
                  aria-label="Previous page"
                  disabled={currentPageIndex <= 0}
                  onClick={() => goToPage(currentPageIndex - 1)}
                  className="ck-btn-secondary p-1 rounded-md disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>

                <span className="text-[11px] font-bold ck-text-main inline-flex items-center gap-1.5">
                  {hasQrOnCurrentPage && (
                    <span
                      className="w-2 h-2 rounded-full bg-[#D9A441] dark:bg-[#E8B94F]"
                      title="This page has a QR code"
                    />
                  )}
                  <span>
                    Page {currentPageIndex + 1} of {inspection.pageCount}
                  </span>
                </span>

                <button
                  type="button"
                  aria-label="Next page"
                  disabled={currentPageIndex >= inspection.pageCount - 1}
                  onClick={() => goToPage(currentPageIndex + 1)}
                  className="ck-btn-secondary p-1 rounded-md disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {inspection.pageCount > 1 && (
                <div
                  aria-label="Pages with QR indicators"
                  className="flex items-center gap-1 overflow-x-auto pb-0.5"
                >
                  {inspection.pages.map((p) => {
                    const hasQr = placedPageSet.has(p.pageIndex);
                    const isCurrent = p.pageIndex === currentPageIndex;
                    return (
                      <button
                        key={p.pageIndex}
                        type="button"
                        onClick={() => goToPage(p.pageIndex)}
                        title={`Page ${p.pageIndex + 1}${hasQr ? ' (has QR)' : ''}`}
                        className={`shrink-0 px-1.5 py-0.5 rounded-md font-mono text-[10px] font-bold inline-flex items-center gap-1 border transition cursor-pointer ${
                          isCurrent
                            ? 'bg-[#0A1832] text-white border-[#0A1832] dark:bg-[#E8B94F] dark:text-[#0B0B0F] dark:border-[#E8B94F]'
                            : 'bg-[var(--ck-surface)] ck-text-muted border-[var(--ck-border)] hover:border-[var(--brand-gold-border)]'
                        }`}
                      >
                        <span>{p.pageIndex + 1}</span>
                        {hasQr && (
                          <span
                            aria-label={`Page ${p.pageIndex + 1} has QR`}
                            className={`w-1.5 h-1.5 rounded-full ${
                              isCurrent
                                ? 'bg-[#D9A441] dark:bg-[#0B0B0F]'
                                : 'bg-[#D9A441] dark:bg-[#E8B94F]'
                            }`}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Per-page switch */}
              <label className="flex items-center justify-between gap-2 pt-1.5 border-t ck-border-hairline cursor-pointer select-none">
                <span className="text-[11px] font-bold ck-text-main">Add QR on this page</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={hasQrOnCurrentPage}
                  aria-label="Add QR on this page"
                  onClick={handleTogglePageQr}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                    hasQrOnCurrentPage
                      ? 'bg-[#0A1832] dark:bg-[#E8B94F]'
                      : 'bg-slate-300 dark:bg-[#323744]'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full shadow-xs transition-transform ${
                      hasQrOnCurrentPage
                        ? 'translate-x-[18px] bg-[#D9A441] dark:bg-[#0B0B0F]'
                        : 'translate-x-1 bg-white'
                    }`}
                  />
                </button>
              </label>
            </div>

            {/* 2. QR Size Slider + Value + Reset Position */}
            <div className="ck-surface-recessed rounded-xl p-2 space-y-1.5">
              <div className="flex items-center justify-between gap-1">
                <label htmlFor="qr-size-slider" className="text-[11px] font-bold ck-text-main">
                  QR size on the page
                </label>
                <span className="px-1.5 py-0.5 rounded-full ck-gold-tint font-mono text-[10px] font-bold">
                  {sizeDisplayCm !== null && displayPct !== null
                    ? `${sizeDisplayCm.toFixed(1)} cm · ${displayPct}%`
                    : 'Off'}
                </span>
              </div>

              <input
                id="qr-size-slider"
                type="range"
                min={minPct}
                max={maxPct}
                step={0.1}
                disabled={!hasQrOnCurrentPage}
                value={sliderValuePct}
                onInput={(e) => handleSliderChange(Number((e.target as HTMLInputElement).value))}
                onChange={(e) => handleSliderChange(Number(e.target.value))}
                className="w-full h-2 accent-[#D9A441] dark:accent-[#E8B94F] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed touch-pan-y"
              />

              {isVerySmallQr && (
                <div role="status" className="flex items-start gap-1.5 ck-gold-tint rounded-lg px-2 py-1 text-[10px] leading-snug">
                  <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                  <span>
                    {moduleSizeMm !== null && moduleSizeMm < minModuleWarningMm
                      ? `Printed module size is ${moduleSizeMm.toFixed(2)} mm (below ${minModuleWarningMm.toFixed(2)} mm recommended) — small QRs may be harder to scan.`
                      : `Very small QR (under ${SMALL_QR_WARNING_CM.toFixed(1)} cm) may be harder to scan.`}
                  </span>
                </div>
              )}

              {!confirmingReset ? (
                <button
                  type="button"
                  onClick={() => setConfirmingReset(true)}
                  className="ck-btn-secondary w-full py-1.5 px-2 rounded-lg text-[11px] font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset position</span>
                </button>
              ) : (
                <div className="bg-[var(--ck-surface)] border border-[var(--brand-gold-border)] rounded-lg p-2 space-y-1.5">
                  <p className="text-[10px] font-semibold ck-text-main leading-snug">
                    Clear saved size &amp; position and reset to top-right?
                  </p>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleConfirmResetPosition}
                      className="ck-btn-primary flex-1 py-1 px-2 rounded-md text-[10px] font-bold cursor-pointer"
                    >
                      Yes, reset
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingReset(false)}
                      className="ck-btn-secondary py-1 px-2 rounded-md text-[10px] font-semibold cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              <div className="pt-1.5 border-t ck-border-hairline space-y-1">
                <label className="flex items-center gap-1.5 text-[10px] ck-text-muted cursor-pointer select-none leading-snug">
                  <input
                    type="checkbox"
                    checked={showPreviewBorder}
                    onChange={(e) => setShowPreviewBorder(e.target.checked)}
                    className="w-3 h-3 accent-[#D9A441] dark:accent-[#E8B94F] rounded shrink-0"
                  />
                  <span>Show border &amp; handle in preview</span>
                </label>

                {typeof safeMargin === 'boolean' && onSafeMarginChange && (
                  <div className="space-y-1">
                    <label className="flex items-start gap-1.5 text-[10px] ck-text-muted cursor-pointer select-none leading-snug">
                      <input
                        type="checkbox"
                        checked={safeMargin}
                        onChange={(e) => onSafeMarginChange(e.target.checked)}
                        className="w-3 h-3 mt-0.5 accent-[#D9A441] dark:accent-[#E8B94F] rounded shrink-0"
                      />
                      <span>Safe quiet margin (recommended)</span>
                    </label>
                    {!safeMargin && (
                      <div className="flex items-start gap-1 text-[10px] ck-gold-tint rounded-md px-1.5 py-1 leading-snug">
                        <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                        <span>No margin can hinder scanning.</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Pre-selected 1-click Copy-to-all prompt */}
            {copyAllOfferVisible && inspection.pageCount > 1 && placedPageSet.size < inspection.pageCount && (
              <div className="ck-gold-tint rounded-lg p-2 flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1 min-w-0">
                  <Sparkles className="w-3 h-3 shrink-0" />
                  <span className="text-[10px] font-semibold truncate">
                    Apply to all {inspection.pageCount} pages?
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={handleCopyToAllPages}
                    className="ck-btn-primary px-2 py-0.5 rounded-md text-[10px] font-bold cursor-pointer"
                  >
                    Apply
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss copy to all suggestion"
                    onClick={() => {
                      setCopyAllOfferVisible(false);
                      saveQrPlacementPrefs({ usedCopyToAllPages: false });
                    }}
                    className="p-0.5 opacity-80 hover:opacity-100 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )}

            {isDarkRegion && (
              <div role="status" className="flex items-start gap-1.5 ck-gold-tint rounded-lg p-2 text-[10px] leading-snug">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>
                  <strong>Dark area:</strong> move QR to a lighter area so phones can scan easily.
                </span>
              </div>
            )}

            {placements.length === 0 && (
              <div className="text-[10px] ck-gold-tint rounded-lg px-2.5 py-1.5">
                Turn on <strong>Add QR on this page</strong> on at least one page to download.
              </div>
            )}

            {/* 3. Primary CTA: Download PDF with QR */}
            <button
              type="button"
              disabled={!canDownload}
              onClick={() => void handleDownloadClick()}
              className="ck-btn-primary w-full h-[40px] px-3 rounded-xl font-bold text-xs flex items-center justify-center gap-2 cursor-pointer"
            >
              {waitingForUpload ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 text-[#D9A441] dark:text-[#0B0B0F] animate-spin" />
                  <span>Finishing upload... {uploadProgress}%</span>
                </>
              ) : downloading ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 text-[#D9A441] dark:text-[#0B0B0F] animate-spin" />
                  <span>Preparing PDF...</span>
                </>
              ) : !qrPngDataUrl ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 text-[#D9A441] dark:text-[#0B0B0F] animate-spin" />
                  <span>Generating QR...</span>
                </>
              ) : (
                <>
                  <Download className="w-3.5 h-3.5 text-[#D9A441] dark:text-[#0B0B0F]" />
                  <span>Download PDF with QR</span>
                </>
              )}
            </button>

            {downloadSuccess && !deletedMessage && (
              <div className="flex items-center justify-between gap-2 text-[10px] font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 rounded-lg px-2.5 py-1.5">
                <span className="inline-flex items-center gap-1">
                  <CheckCircle2 className="w-3 h-3 shrink-0" />
                  <span>PDF downloaded!</span>
                </span>
                {onDownloadAgain && (
                  <button
                    type="button"
                    onClick={onDownloadAgain}
                    className="underline hover:opacity-80 cursor-pointer inline-flex items-center gap-1"
                  >
                    <RefreshCw className="w-2.5 h-2.5" />
                    <span>Save again</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 4. Collapsible Technical Accordions */}
          <div className="space-y-1.5">
            {/* Multi-page options */}
            <div className="ck-card-compact overflow-hidden">
              <button
                type="button"
                aria-expanded={multiPageOpen}
                onClick={() => setMultiPageOpen((v) => !v)}
                className="w-full px-3 py-2 flex items-center justify-between text-[11px] font-bold ck-text-main hover:bg-[var(--ck-surface-2)] transition cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Layers className="w-3 h-3 text-[#D9A441] dark:text-[#E8B94F]" />
                  <span>Multi-page options</span>
                </span>
                {multiPageOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 ck-text-muted" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 ck-text-muted" />
                )}
              </button>

              {multiPageOpen && (
                <div className="p-2.5 space-y-1.5 border-t ck-border-hairline">
                  <div className="grid grid-cols-1 gap-1">
                    <button
                      type="button"
                      disabled={
                        currentPageIndex >= inspection.pageCount - 1 || placements.length === 0
                      }
                      onClick={handleCopyToNextPage}
                      className="ck-btn-secondary w-full py-1.5 px-2.5 rounded-lg text-[11px] font-bold disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer text-left"
                    >
                      Copy to next page
                    </button>
                    <button
                      type="button"
                      disabled={inspection.pageCount <= 1 || placements.length === 0}
                      onClick={handleCopyToAllPages}
                      className="ck-btn-secondary w-full py-1.5 px-2.5 rounded-lg text-[11px] font-bold disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer text-left"
                    >
                      Copy to all pages
                    </button>
                    <button
                      type="button"
                      disabled={!hasQrOnCurrentPage}
                      onClick={handleRemoveFromCurrentPage}
                      className="w-full py-1.5 px-2.5 rounded-lg border border-rose-500/30 hover:bg-rose-500/10 text-[11px] font-bold text-rose-600 dark:text-rose-400 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer text-left transition"
                    >
                      Remove from this page
                    </button>
                  </div>

                  {inspection.pageCount > 2 && (
                    <div className="flex items-center gap-1.5 pt-1.5 border-t ck-border-hairline">
                      <input
                        type="number"
                        min={1}
                        max={inspection.pageCount}
                        value={copyPageInput}
                        onChange={(e) => setCopyPageInput(e.target.value)}
                        aria-label="Copy to page number"
                        className="ck-input w-12 px-1.5 py-1 text-[11px] font-mono font-bold text-center"
                      />
                      <button
                        type="button"
                        disabled={placements.length === 0}
                        onClick={handleCopyToPageNumber}
                        className="ck-btn-secondary flex-1 py-1 px-2 rounded-lg text-[11px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40"
                      >
                        <Plus className="w-3 h-3" />
                        <span>Copy to Page {copyPageInput}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Placed QR codes list */}
            <div className="ck-card-compact overflow-hidden">
              <button
                type="button"
                aria-expanded={placedListOpen}
                onClick={() => setPlacedListOpen((v) => !v)}
                className="w-full px-3 py-2 flex items-center justify-between text-[11px] font-bold ck-text-main hover:bg-[var(--ck-surface-2)] transition cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5">
                  <QrCode className="w-3 h-3 text-[#D9A441] dark:text-[#E8B94F]" />
                  <span>Placed QR codes ({placements.length})</span>
                </span>
                {placedListOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 ck-text-muted" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 ck-text-muted" />
                )}
              </button>

              {placedListOpen && (
                <div className="p-2 border-t ck-border-hairline max-h-36 overflow-y-auto space-y-1">
                  {placements.length === 0 ? (
                    <p className="text-[11px] ck-text-muted py-1.5 text-center">
                      No pages have a QR yet.
                    </p>
                  ) : (
                    placements.map((p, idx) => {
                      const geom = inspection.pages[p.pageIndex];
                      const cm = geom ? getPlacementPrintCm(p, geom) : null;
                      const isSelected = p.pageIndex === currentPageIndex;
                      return (
                        <div
                          key={p.id}
                          className={`flex items-center justify-between gap-1.5 px-2 py-1 rounded-lg border text-[11px] transition ${
                            isSelected
                              ? 'ck-gold-tint'
                              : 'ck-surface-recessed ck-text-muted'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedPlacementId(p.id);
                              goToPage(p.pageIndex);
                            }}
                            className="flex-1 text-left font-mono font-semibold truncate cursor-pointer"
                          >
                            #{idx + 1} &middot; Page {p.pageIndex + 1}
                            {cm ? ` (${cm.widthCm} cm)` : ''}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemovePlacementById(p.id)}
                            aria-label={`Remove QR placement ${idx + 1}`}
                            className="p-0.5 ck-text-muted hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {/* Short link & delete token block */}
            {originalRecord && (
              <div className="ck-card-compact overflow-hidden">
                <button
                  type="button"
                  aria-expanded={linkSectionOpen}
                  onClick={() => setLinkSectionOpen((v) => !v)}
                  className="w-full px-3 py-2 flex items-center justify-between text-[11px] font-bold ck-text-main hover:bg-[var(--ck-surface-2)] transition cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <KeyRound className="w-3 h-3 text-[#D9A441] dark:text-[#E8B94F]" />
                    <span>Short link &amp; delete token</span>
                  </span>
                  {linkSectionOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 ck-text-muted" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 ck-text-muted" />
                  )}
                </button>

                {linkSectionOpen && (
                  <div className="p-3 border-t ck-border-hairline space-y-2.5">
                    <div className="ck-surface-recessed rounded-xl p-1.5 flex items-center gap-1.5">
                      <input
                        type="text"
                        readOnly
                        value={originalRecord.shortUrl}
                        aria-label="Original uploaded file short link"
                        className="flex-1 bg-transparent text-[11px] font-mono ck-text-main focus:outline-none truncate px-1.5"
                      />
                      <button
                        type="button"
                        onClick={() => void handleCopyText(originalRecord.shortUrl, 'link')}
                        className="ck-btn-secondary inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-semibold cursor-pointer shrink-0"
                      >
                        {copiedLink ? (
                          <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                        <span>{copiedLink ? 'Copied' : 'Copy'}</span>
                      </button>
                      <a
                        href={originalRecord.shortUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Open short link"
                        aria-label="Open short link"
                        className="ck-btn-secondary p-1 rounded-lg shrink-0"
                      >
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>

                    {deletedMessage ? (
                      <div className="space-y-2">
                        <div className="text-[11px] bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 rounded-xl p-2.5">
                          {deletedMessage}
                        </div>
                        {onUploadAnotherAfterDelete && (
                          <button
                            type="button"
                            onClick={onUploadAnotherAfterDelete}
                            className="ck-btn-secondary w-full py-2 px-2.5 rounded-xl text-[11px] font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Upload className="w-3.5 h-3.5" />
                            <span>Upload Another Document</span>
                          </button>
                        )}
                      </div>
                    ) : (
                      onDeleteOriginal && (
                        <div className="rounded-xl border border-rose-500/20 bg-rose-500/[0.04] p-2.5 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[10px] font-semibold ck-text-muted">
                              Delete Token:
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleCopyText(originalRecord.deleteToken, 'token')}
                              className="text-[10px] font-semibold ck-text-main hover:text-[#D9A441] dark:hover:text-[#E8B94F] inline-flex items-center gap-1 cursor-pointer"
                            >
                              {copiedToken ? (
                                <Check className="w-2.5 h-2.5 text-emerald-600 dark:text-emerald-400" />
                              ) : (
                                <Copy className="w-2.5 h-2.5" />
                              )}
                              <span>{copiedToken ? 'Copied' : 'Copy Token'}</span>
                            </button>
                          </div>
                          <div className="text-[10px] font-mono ck-text-main truncate bg-[var(--ck-surface)] px-2 py-1 rounded-lg border ck-border-hairline">
                            {originalRecord.deleteToken}
                          </div>
                          <button
                            type="button"
                            disabled={deletingOriginal}
                            onClick={() => setDeleteDialogOpen(true)}
                            className="w-full py-1.5 px-2.5 rounded-lg border border-rose-500/30 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 text-[11px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60 transition"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>{deletingOriginal ? 'Deleting...' : 'Delete Uploaded File'}</span>
                          </button>
                        </div>
                      )
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* Delete Confirmation Modal */}
      {onDeleteOriginal && (
        <ConfirmDialog
          open={deleteDialogOpen}
          title="Delete This Uploaded Item?"
          description={`This will permanently remove "${documentName || 'this document'}" from Azhar Kashaf Center storage. Any QR code printed from this file will stop opening it.`}
          confirmLabel="Permanently Delete"
          cancelLabel="Cancel"
          danger={true}
          loading={deletingOriginal}
          onConfirm={() => {
            setDeleteDialogOpen(false);
            void onDeleteOriginal();
          }}
          onCancel={() => setDeleteDialogOpen(false)}
        />
      )}

      {/* Mobile Sticky Bottom Bar */}
      <div className="fixed bottom-0 inset-x-0 z-40 bg-[color-mix(in_srgb,var(--ck-surface)_94%,transparent)] backdrop-blur-lg border-t ck-border-hairline px-3 py-2.5 shadow-[0_-4px_18px_rgba(10,24,50,0.14)] flex items-center justify-between gap-2 lg:hidden">
        <div className="font-mono text-[11px] font-bold ck-text-main min-w-0 truncate">
          Page {currentPageIndex + 1}/{inspection.pageCount} &middot; {placedPageSet.size} QR
        </div>
        <button
          type="button"
          disabled={!canDownload}
          onClick={() => void handleDownloadClick()}
          className="ck-btn-primary px-4 py-2 rounded-xl font-bold text-xs inline-flex items-center justify-center gap-1.5 shrink-0 cursor-pointer"
        >
          {waitingForUpload || downloading ? (
            <Loader2 className="w-3.5 h-3.5 text-[#D9A441] dark:text-[#0B0B0F] animate-spin" />
          ) : (
            <Download className="w-3.5 h-3.5 text-[#D9A441] dark:text-[#0B0B0F]" />
          )}
          <span>
            {waitingForUpload
              ? `Finishing upload... ${uploadProgress}%`
              : downloading
                ? 'Preparing...'
                : 'Download PDF with QR'}
          </span>
        </button>
      </div>
    </section>
  );
}
