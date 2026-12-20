import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { Rnd } from 'react-rnd';
import { Trash2 } from 'lucide-react';
import {
  clampImageBox,
  MIN_IMAGE_SIZE_FRAC,
  type DocImagePlacement,
  type UploadedDocImage,
} from '../lib/documentImageEditor';
import {
  computeClampedCanvasBackingScale,
  type PdfPageGeometry,
} from '../lib/pdfEditor';

interface EditDocumentCanvasProps {
  pdfDocument: PDFDocumentProxy;
  pageGeom: PdfPageGeometry;
  zoom: number;
  placements: DocImagePlacement[];
  imageMap: Map<string, UploadedDocImage>;
  selectedPlacementId: string | null;
  showBorder: boolean;
  onSelectPlacement: (id: string) => void;
  onDeselectAll: () => void;
  onUpdatePlacement: (id: string, next: Pick<DocImagePlacement, 'x' | 'y' | 'w' | 'h'>) => void;
  onDeletePlacement: (id: string) => void;
  onLiveBoxChange?: (
    id: string,
    liveBox: Pick<DocImagePlacement, 'x' | 'y' | 'w' | 'h'> | null
  ) => void;
}

const CORNER_HANDLE_BASE = {
  width: '18px',
  height: '18px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  touchAction: 'none' as const,
  zIndex: 30,
};

const EDGE_HANDLE_BASE = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  touchAction: 'none' as const,
  zIndex: 25,
};

function HandleDot({ ariaLabel }: { ariaLabel: string }) {
  return (
    <span
      aria-label={ariaLabel}
      className="w-3 h-3 rounded-full bg-[#E5A93B] border-2 border-white dark:border-[#12100C] shadow-sm pointer-events-none block ring-1 ring-[#7E5700]/30"
    />
  );
}

export function EditDocumentCanvas({
  pdfDocument,
  pageGeom,
  zoom,
  placements,
  imageMap,
  selectedPlacementId,
  showBorder,
  onSelectPlacement,
  onDeselectAll,
  onUpdatePlacement,
  onDeletePlacement,
  onLiveBoxChange,
}: EditDocumentCanvasProps) {
  const outerRef = useRef<HTMLDivElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [containerWidth, setContainerWidth] = useState(560);
  const [viewportHeight, setViewportHeight] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerHeight : 768
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewportHeight(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const el = outerRef.current;
    if (!el) return;
    const updateWidth = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rawScaleAt100 = 96 / 72;
  const maxFitHeightPx = Math.max(280, Math.min(620, Math.round(viewportHeight * 0.62)));
  const fitCapWidth = Math.max(220, Math.min(600, containerWidth - 4));
  const fitScaleByW = fitCapWidth / Math.max(1, pageGeom.displayedWidthPt);
  const fitScaleByH = maxFitHeightPx / Math.max(1, pageGeom.displayedHeightPt);
  const baseScale = Math.min(rawScaleAt100, fitScaleByW, fitScaleByH);
  const cssScale = baseScale * zoom;
  const cssWidth = Math.max(140, Math.round(pageGeom.displayedWidthPt * cssScale));
  const cssHeight = Math.max(140, Math.round(pageGeom.displayedHeightPt * cssScale));

  const [measuredSize, setMeasuredSize] = useState({ width: cssWidth, height: cssHeight });

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const syncRect = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setMeasuredSize({ width: rect.width, height: rect.height });
      }
    };
    syncRect();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncRect);
    ro.observe(el);
    return () => ro.disconnect();
  }, [cssWidth, cssHeight]);

  // Render the active PDF page offscreen then blit onto the display canvas to prevent flicker
  useEffect(() => {
    const displayCanvas = canvasRef.current;
    if (!displayCanvas) return;

    let cancelled = false;
    let renderTask: RenderTask | null = null;
    let loadedPage: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null = null;

    const renderPage = async (dpr: number, isLowRes: boolean) => {
      if (cancelled) return;
      try {
        if (!loadedPage) {
          loadedPage = await pdfDocument.getPage(pageGeom.pageIndex + 1);
        }
        if (cancelled) return;

        const baseViewport = loadedPage.getViewport({ scale: 1 });
        const backingDpr = computeClampedCanvasBackingScale({
          cssWidth,
          cssHeight,
          desiredDpr: dpr,
          maxDpr: 2,
        });
        const scaleFactor = cssWidth / Math.max(1, baseViewport.width);
        const renderViewport = loadedPage.getViewport({ scale: scaleFactor * backingDpr });

        const offscreen = document.createElement('canvas');
        offscreen.width = Math.max(1, Math.floor(renderViewport.width));
        offscreen.height = Math.max(1, Math.floor(renderViewport.height));
        const offCtx = offscreen.getContext('2d');
        if (!offCtx) return;

        renderTask = loadedPage.render({
          canvasContext: offCtx,
          viewport: renderViewport,
          canvas: offscreen,
        });
        await renderTask.promise;
        if (cancelled) {
          offscreen.width = 0;
          offscreen.height = 0;
          return;
        }

        const displayCtx = displayCanvas.getContext('2d');
        if (displayCtx) {
          displayCanvas.width = offscreen.width;
          displayCanvas.height = offscreen.height;
          displayCtx.clearRect(0, 0, displayCanvas.width, displayCanvas.height);
          displayCtx.drawImage(offscreen, 0, 0);
        }
        offscreen.width = 0;
        offscreen.height = 0;

        if (isLowRes && !cancelled) {
          const fullDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
          if (fullDpr > 1.1) {
            await new Promise<void>((r) => setTimeout(r, 60));
            if (!cancelled) await renderPage(fullDpr, false);
          }
        }
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'name' in err &&
          (err as { name?: string }).name === 'RenderingCancelledException'
        ) {
          return;
        }
      }
    };

    void renderPage(1, true);

    return () => {
      cancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [pdfDocument, pageGeom.pageIndex, cssWidth, cssHeight]);

  const pageW = Math.max(1, measuredSize.width);
  const pageH = Math.max(1, measuredSize.height);
  const minWidthPx = Math.max(20, Math.round(pageW * MIN_IMAGE_SIZE_FRAC));
  const minHeightPx = Math.max(20, Math.round(pageH * MIN_IMAGE_SIZE_FRAC));

  return (
    <div ref={outerRef} className="w-full flex items-center justify-center">
      <div
        ref={wrapperRef}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget || e.target === canvasRef.current) {
            onDeselectAll();
          }
        }}
        style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
        className="relative bg-white rounded-sm shadow-lg border ck-border-hairline select-none shrink-0"
      >
        <canvas
          ref={canvasRef}
          className="block w-full h-full rounded-sm pointer-events-none"
          aria-label={`Document page ${pageGeom.pageIndex + 1} preview`}
        />

        {placements.map((placement) => {
          const img = imageMap.get(placement.imageId);
          if (!img) return null;

          const isSelected = placement.id === selectedPlacementId;
          const xPx = placement.x * pageW;
          const yPx = placement.y * pageH;
          const wPx = placement.w * pageW;
          const hPx = placement.h * pageH;

          const showActiveChrome = isSelected && showBorder;
          const enableHandles = isSelected && showBorder;

          const computeNormalized = (
            rawX: number,
            rawY: number,
            rawW: number,
            rawH: number,
            lock: boolean
          ) =>
            clampImageBox(
              {
                x: rawX / pageW,
                y: rawY / pageH,
                w: rawW / pageW,
                h: rawH / pageH,
              },
              pageGeom,
              {
                lockAspect: lock,
                aspectRatio: placement.aspectRatio,
              }
            );

          return (
            <Rnd
              key={placement.id}
              bounds="parent"
              position={{ x: xPx, y: yPx }}
              size={{ width: wPx, height: hPx }}
              minWidth={minWidthPx}
              minHeight={minHeightPx}
              lockAspectRatio={placement.lockAspect ? placement.aspectRatio : false}
              enableResizing={
                enableHandles
                  ? {
                      top: true,
                      right: true,
                      bottom: true,
                      left: true,
                      topRight: true,
                      bottomRight: true,
                      bottomLeft: true,
                      topLeft: true,
                    }
                  : false
              }
              resizeHandleComponent={
                showActiveChrome
                  ? {
                      topLeft: <HandleDot ariaLabel="Resize top-left corner" />,
                      topRight: <HandleDot ariaLabel="Resize top-right corner" />,
                      bottomLeft: <HandleDot ariaLabel="Resize bottom-left corner" />,
                      bottomRight: <HandleDot ariaLabel="Resize bottom-right corner" />,
                      top: <HandleDot ariaLabel="Resize top edge" />,
                      bottom: <HandleDot ariaLabel="Resize bottom edge" />,
                      left: <HandleDot ariaLabel="Resize left edge" />,
                      right: <HandleDot ariaLabel="Resize right edge" />,
                    }
                  : undefined
              }
              resizeHandleStyles={{
                topLeft: { ...CORNER_HANDLE_BASE, top: '-9px', left: '-9px', cursor: 'nwse-resize' },
                topRight: { ...CORNER_HANDLE_BASE, top: '-9px', right: '-9px', cursor: 'nesw-resize' },
                bottomLeft: { ...CORNER_HANDLE_BASE, bottom: '-9px', left: '-9px', cursor: 'nesw-resize' },
                bottomRight: { ...CORNER_HANDLE_BASE, bottom: '-9px', right: '-9px', cursor: 'nwse-resize' },
                top: {
                  ...EDGE_HANDLE_BASE,
                  width: '20px',
                  height: '16px',
                  top: '-8px',
                  left: '50%',
                  marginLeft: '-10px',
                  cursor: 'ns-resize',
                },
                bottom: {
                  ...EDGE_HANDLE_BASE,
                  width: '20px',
                  height: '16px',
                  bottom: '-8px',
                  left: '50%',
                  marginLeft: '-10px',
                  cursor: 'ns-resize',
                },
                left: {
                  ...EDGE_HANDLE_BASE,
                  width: '16px',
                  height: '20px',
                  left: '-8px',
                  top: '50%',
                  marginTop: '-10px',
                  cursor: 'ew-resize',
                },
                right: {
                  ...EDGE_HANDLE_BASE,
                  width: '16px',
                  height: '20px',
                  right: '-8px',
                  top: '50%',
                  marginTop: '-10px',
                  cursor: 'ew-resize',
                },
              }}
              onDragStart={() => onSelectPlacement(placement.id)}
              onDrag={(_e, d) => {
                onLiveBoxChange?.(
                  placement.id,
                  computeNormalized(d.x, d.y, wPx, hPx, placement.lockAspect)
                );
              }}
              onDragStop={(_e, d) => {
                onLiveBoxChange?.(placement.id, null);
                onUpdatePlacement(
                  placement.id,
                  computeNormalized(d.x, d.y, wPx, hPx, placement.lockAspect)
                );
              }}
              onResizeStart={() => onSelectPlacement(placement.id)}
              onResize={(_e, _dir, ref, _delta, pos) => {
                const nextW = ref.offsetWidth;
                const nextH = ref.offsetHeight;
                // When dragging a single edge while aspect lock is off, allow free resize
                onLiveBoxChange?.(
                  placement.id,
                  computeNormalized(pos.x, pos.y, nextW, nextH, placement.lockAspect)
                );
              }}
              onResizeStop={(_e, _dir, ref, _delta, pos) => {
                const nextW = ref.offsetWidth;
                const nextH = ref.offsetHeight;
                onLiveBoxChange?.(placement.id, null);
                onUpdatePlacement(
                  placement.id,
                  computeNormalized(pos.x, pos.y, nextW, nextH, placement.lockAspect)
                );
              }}
              style={{
                zIndex: isSelected ? 20 : 10,
                cursor: 'move',
              }}
              className={`group ${
                showActiveChrome
                  ? 'border-2 border-[#E5A93B] bg-[#E5A93B]/10'
                  : isSelected
                  ? 'border border-transparent'
                  : 'border border-transparent hover:border-[#E5A93B]/50'
              }`}
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                onSelectPlacement(placement.id);
              }}
            >
              <img
                src={img.objectUrl}
                alt={img.name}
                draggable={false}
                className="w-full h-full pointer-events-none select-none block"
                style={{
                  objectFit: placement.lockAspect ? 'contain' : 'fill',
                }}
              />

              {showActiveChrome && (
                <button
                  type="button"
                  aria-label={`Delete placed image ${img.name}`}
                  title="Remove from page"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeletePlacement(placement.id);
                  }}
                  className="absolute -top-3.5 -right-3.5 translate-x-1/2 -translate-y-1/2 w-6 h-6 rounded-full bg-rose-600 text-white shadow-md flex items-center justify-center hover:bg-rose-700 transition-colors cursor-pointer z-40"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </Rnd>
          );
        })}
      </div>
    </div>
  );
}
