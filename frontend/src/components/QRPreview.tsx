import { useEffect, useState, type CSSProperties } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  Layers,
  Loader2,
  QrCode,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { downloadQrAsPdf, type GeneratedQrAssets } from '../lib/qrEngine';
import type { CreatedQrRecord } from '../lib/api';

interface QRPreviewProps {
  loading: boolean;
  progress: number;
  error: string | null;
  assets: GeneratedQrAssets | null;
  record: CreatedQrRecord | null;
  textPayload?: string | null;
  onDeleteCurrent: () => Promise<void>;
  deleting: boolean;
  deletedMessage: string | null;
}

const CHECKERBOARD_STYLE: CSSProperties = {
  backgroundImage:
    'linear-gradient(45deg, #e2e8f0 25%, transparent 25%), linear-gradient(-45deg, #e2e8f0 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #e2e8f0 75%), linear-gradient(-45deg, transparent 75%, #e2e8f0 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0',
  backgroundColor: '#ffffff',
};

function triggerDownload(url: string, filename: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function QRPreview({
  loading,
  progress,
  error,
  assets,
  record,
  textPayload,
  onDeleteCurrent,
  deleting,
  deletedMessage,
}: QRPreviewProps) {
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tokenPanelOpen, setTokenPanelOpen] = useState(true);
  const [previewMode, setPreviewMode] = useState<'normal' | 'transparent'>('normal');

  useEffect(() => {
    setPreviewMode('normal');
    setConfirmDelete(false);
    setCopiedLink(false);
    setCopiedToken(false);
    setTokenPanelOpen(true);
  }, [record?.id, textPayload]);

  const handleCopy = async (text: string, which: 'link' | 'token') => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'link') {
        setCopiedLink(true);
        setTimeout(() => setCopiedLink(false), 2000);
      } else {
        setCopiedToken(true);
        setTimeout(() => setCopiedToken(false), 2000);
      }
    } catch {
      // Clipboard fallback ignored
    }
  };

  const fileSlug = record?.id ?? 'text';

  const handleDownloadSvg = () => {
    if (!assets || (!record && !textPayload)) return;
    const blob = new Blob([assets.svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    triggerDownload(url, `azhar-kashaf-qr-${fileSlug}-${assets.sizePx}px.svg`);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const isTransparentPreview = Boolean(assets && previewMode === 'transparent');

  return (
    <div className="ck-card p-5 sm:p-6 space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="w-7 h-7 rounded-full bg-[#0A1832] dark:bg-[#E8B94F] text-white dark:text-[#0B0B0F] text-xs font-extrabold flex items-center justify-center shrink-0">
            3
          </span>
          <h2 className="font-display text-lg font-bold ck-text-main">Your QR Code</h2>
        </div>

        {assets?.verified && (
          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border border-emerald-500/25">
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>Scan-Verified</span>
          </span>
        )}
      </div>

      {/* Preview Mode Switcher */}
      {assets && !loading && !error && (
        <div className="grid grid-cols-2 gap-1 p-1 rounded-full ck-surface-recessed text-xs font-semibold">
          <button
            type="button"
            onClick={() => setPreviewMode('normal')}
            className={`py-1.5 rounded-full transition cursor-pointer ${
              previewMode === 'normal'
                ? 'bg-[var(--ck-surface)] ck-text-main shadow-xs border border-[var(--ck-border)]'
                : 'ck-text-muted hover:text-[var(--ck-text)]'
            }`}
          >
            Standard Preview
          </button>
          <button
            type="button"
            onClick={() => setPreviewMode('transparent')}
            className={`py-1.5 rounded-full transition cursor-pointer ${
              previewMode === 'transparent'
                ? 'bg-[var(--ck-surface)] ck-text-main shadow-xs border border-[var(--ck-border)]'
                : 'ck-text-muted hover:text-[var(--ck-text)]'
            }`}
          >
            Transparent Canvas
          </button>
        </div>
      )}

      {/* Gold-framed QR Stage (always white behind QR matrix for optical scan fidelity) */}
      <div className="relative rounded-2xl ck-gold-tint p-4 sm:p-5">
        {/* Subtle Gold Corner Reticles */}
        <span
          aria-hidden="true"
          className="absolute top-2.5 left-2.5 w-2.5 h-2.5 rounded-[2px] bg-[#D9A441] dark:bg-[#E8B94F]"
        />
        <span
          aria-hidden="true"
          className="absolute top-2.5 right-2.5 w-2.5 h-2.5 rounded-[2px] bg-[#D9A441] dark:bg-[#E8B94F]"
        />
        <span
          aria-hidden="true"
          className="absolute bottom-2.5 left-2.5 w-2.5 h-2.5 rounded-[2px] bg-[#D9A441] dark:bg-[#E8B94F]"
        />
        <span
          aria-hidden="true"
          className="absolute bottom-2.5 right-2.5 w-2.5 h-2.5 rounded-[2px] bg-[#D9A441] dark:bg-[#E8B94F]"
        />

        <div
          style={isTransparentPreview ? CHECKERBOARD_STYLE : undefined}
          className={`${
            isTransparentPreview ? '' : 'bg-white'
          } rounded-xl border border-slate-200/80 aspect-square w-full flex flex-col items-center justify-center p-4 overflow-hidden shadow-xs`}
        >
          {loading ? (
            <div className="flex flex-col items-center text-center gap-3 text-[#0F1B33]">
              <Loader2 className="w-9 h-9 text-[#D9A441] animate-spin" />
              <div className="text-sm font-bold">
                {progress > 0 && progress < 100
                  ? `Uploading... ${progress}%`
                  : 'Generating & verifying QR...'}
              </div>
              <p className="text-xs text-slate-500">Checking scan readability with jsQR</p>
            </div>
          ) : error ? (
            <div className="flex flex-col items-center text-center gap-2 px-3">
              <AlertCircle className="w-9 h-9 text-rose-500" />
              <p className="text-sm font-bold text-rose-700">Could not generate QR</p>
              <p className="text-xs text-rose-600 leading-relaxed">{error}</p>
            </div>
          ) : assets ? (
            <img
              key={`${record?.id ?? 'qr'}-${previewMode}`}
              src={isTransparentPreview ? assets.transparentPngDataUrl : assets.pngDataUrl}
              alt={isTransparentPreview ? 'Transparent QR Code Preview' : 'Generated QR Code'}
              className="w-full h-full object-contain"
              style={{ imageRendering: 'pixelated' }}
            />
          ) : (
            <div className="flex flex-col items-center text-center gap-2.5 px-4">
              <div className="w-16 h-16 rounded-2xl bg-slate-100 flex items-center justify-center text-[#0A1832]/45">
                <QrCode className="w-9 h-9" />
              </div>
              <p className="font-display text-sm font-bold text-[#0F1B33]">
                Ready to generate your QR
              </p>
              <p className="text-xs text-slate-500 max-w-[230px] leading-relaxed">
                Choose a file or enter a link or text on the left, then click Generate.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Active QR Controls & Downloads */}
      {assets && (record || textPayload) && (
        <div className="space-y-3.5">
          {assets.autoAdjusted && (
            <div className="text-xs ck-gold-tint rounded-xl px-3 py-2">
              Scan self-check upgraded settings to Error Correction{' '}
              <strong>{assets.effectiveEcl}</strong>
              {assets.effectiveMargin ? ' with Safe Margin' : ''} for reliable camera scanning.
            </div>
          )}

          {record ? (
            <>
              {/* Active target metadata */}
              <div className="text-[11px] font-medium ck-surface-recessed rounded-xl px-3 py-2 flex items-center justify-between gap-2">
                <span className="truncate ck-text-muted">
                  Target:{' '}
                  <strong className="ck-text-main">
                    {record.originalName || record.targetUrl || record.id}
                  </strong>{' '}
                  <span className="font-mono opacity-80">({record.id})</span>
                </span>
                <span className="shrink-0 font-mono text-[10px] ck-gold-text font-semibold">
                  V{assets.version} · {assets.moduleCount}×{assets.moduleCount} · {assets.effectiveEcl}
                </span>
              </div>

              {/* Short URL Bar */}
              <div className="ck-surface-recessed rounded-xl p-2 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 ml-1" />
                <input
                  type="text"
                  readOnly
                  value={record.shortUrl}
                  aria-label="Generated short link"
                  className="flex-1 bg-transparent text-xs font-mono ck-text-main focus:outline-none truncate"
                />
                <button
                  type="button"
                  onClick={() => handleCopy(record.shortUrl, 'link')}
                  className="ck-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer shrink-0"
                >
                  {copiedLink ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{copiedLink ? 'Copied' : 'Copy'}</span>
                </button>
                <a
                  href={record.shortUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open short link"
                  aria-label="Open short link"
                  className="ck-btn-secondary p-1.5 rounded-lg shrink-0"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            </>
          ) : (
            <>
              <div className="text-[11px] font-medium ck-surface-recessed rounded-xl px-3 py-2 flex items-center justify-between gap-2">
                <span className="truncate ck-text-muted">
                  Target: <strong className="ck-text-main">Plain Text</strong>{' '}
                  <span>({textPayload!.length} chars)</span>
                </span>
                <span className="shrink-0 font-mono text-[10px] ck-gold-text font-semibold">
                  V{assets.version} · {assets.moduleCount}×{assets.moduleCount} · {assets.effectiveEcl}
                </span>
              </div>

              <div className="ck-surface-recessed rounded-xl p-2 flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={textPayload!}
                  aria-label="Encoded QR text"
                  className="flex-1 bg-transparent text-xs font-mono ck-text-main focus:outline-none truncate px-1.5"
                />
                <button
                  type="button"
                  onClick={() => handleCopy(textPayload!, 'link')}
                  className="ck-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer shrink-0"
                >
                  {copiedLink ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{copiedLink ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </>
          )}

          {/* 4 Instant Vector & Raster Download Cards */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[11px] font-semibold ck-text-muted">
              <span>Instant Vector &amp; Raster Downloads</span>
              <span className="font-mono text-[10px] ck-gold-text">
                {assets.exportPngSizePx}px verified
              </span>
            </div>

            <div className="grid grid-cols-4 gap-2">
              <button
                type="button"
                onClick={() =>
                  triggerDownload(
                    assets.pngDataUrl,
                    `azhar-kashaf-qr-${fileSlug}-${assets.sizePx}px.png`
                  )
                }
                title={`Download PNG (${assets.exportPngSizePx} × ${assets.exportPngSizePx} px, ${assets.modulePx} px/module)`}
                className="ck-btn-primary py-2 px-1.5 rounded-xl flex flex-col items-center justify-center gap-0.5 cursor-pointer"
              >
                <span className="text-xs font-bold inline-flex items-center gap-1">
                  <Download className="w-3 h-3 text-[#D9A441] dark:text-[#0B0B0F]" />
                  PNG
                </span>
                <span className="font-mono text-[10px] opacity-80">{assets.sizePx}px</span>
              </button>

              <button
                type="button"
                onClick={handleDownloadSvg}
                title="Download Vector SVG"
                className="ck-btn-secondary py-2 px-1.5 rounded-xl flex flex-col items-center justify-center gap-0.5 cursor-pointer"
              >
                <span className="text-xs font-bold">SVG</span>
                <span className="font-mono text-[10px] ck-text-muted">Vector</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  triggerDownload(
                    assets.jpgDataUrl,
                    `azhar-kashaf-qr-${fileSlug}-${assets.sizePx}px.jpg`
                  )
                }
                title={`Download JPG (${assets.sizePx} × ${assets.sizePx} px)`}
                className="ck-btn-secondary py-2 px-1.5 rounded-xl flex flex-col items-center justify-center gap-0.5 cursor-pointer"
              >
                <span className="text-xs font-bold">JPG</span>
                <span className="font-mono text-[10px] ck-text-muted">Print</span>
              </button>

              <button
                type="button"
                onClick={() => downloadQrAsPdf(assets, `azhar-kashaf-qr-${fileSlug}`)}
                title="Download Print PDF"
                className="ck-btn-secondary py-2 px-1.5 rounded-xl flex flex-col items-center justify-center gap-0.5 cursor-pointer"
              >
                <span className="text-xs font-bold">PDF</span>
                <span className="font-mono text-[10px] ck-text-muted">A4 Sheet</span>
              </button>
            </div>

            {/* Transparent PNG Background Card */}
            <div className="ck-surface-recessed rounded-xl p-3 space-y-2">
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setPreviewMode('transparent')}
                  title="Preview Transparent QR on checkerboard"
                  style={CHECKERBOARD_STYLE}
                  className="w-11 h-11 rounded-lg border border-slate-300 dark:border-[#323744] p-1 shrink-0 overflow-hidden cursor-pointer hover:border-[#D9A441] transition"
                >
                  <img
                    key={`thumb-${fileSlug}`}
                    src={assets.transparentPngDataUrl}
                    alt="Transparent QR checkerboard thumbnail"
                    className="w-full h-full object-contain"
                    style={{ imageRendering: 'pixelated' }}
                  />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    triggerDownload(
                      assets.transparentPngDataUrl,
                      `azhar-kashaf-qr-transparent-${fileSlug}-${assets.sizePx}px.png`
                    )
                  }
                  className="ck-btn-secondary flex-1 py-2.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Layers className="w-3.5 h-3.5 text-[#D9A441] dark:text-[#E8B94F]" />
                  <span>Export Transparent PNG</span>
                </button>
              </div>
              <p className="text-[11px] ck-text-muted leading-snug">
                No background or white margin — place directly on designs. Scans reliably on{' '}
                <strong className="ck-text-main">light backgrounds only</strong>.
              </p>
            </div>
          </div>

          {/* Delete Token & File Management */}
          {record ? (
            deletedMessage ? (
              <div className="text-xs bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 rounded-xl p-3">
                {deletedMessage}
              </div>
            ) : (
              <div className="rounded-xl border border-rose-500/20 bg-rose-500/[0.04] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setTokenPanelOpen((v) => !v)}
                  aria-expanded={tokenPanelOpen}
                  className="w-full px-3 py-2.5 flex items-center justify-between text-left text-xs font-bold text-rose-700 dark:text-rose-400 hover:bg-rose-500/[0.06] transition cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                    <span>File Management &amp; Delete Token</span>
                  </span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 transition-transform ${
                      tokenPanelOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {tokenPanelOpen && (
                  <div className="px-3 pb-3 space-y-2.5 border-t border-rose-500/15 pt-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium ck-text-muted">
                        Save Delete Token (to remove later):
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopy(record.deleteToken, 'token')}
                        className="text-[11px] font-semibold ck-text-main hover:text-[#D9A441] dark:hover:text-[#E8B94F] inline-flex items-center gap-1 cursor-pointer"
                      >
                        {copiedToken ? (
                          <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                        <span>{copiedToken ? 'Token Copied' : 'Copy Token'}</span>
                      </button>
                    </div>
                    <div className="text-[11px] font-mono ck-text-main truncate bg-[var(--ck-surface)] px-2.5 py-1.5 rounded-lg border ck-border-hairline">
                      {record.deleteToken}
                    </div>

                    {!confirmDelete ? (
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(true)}
                        className="w-full py-2 px-3 rounded-lg border border-rose-500/30 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Delete This Uploaded Item</span>
                      </button>
                    ) : (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={deleting}
                          onClick={async () => {
                            await onDeleteCurrent();
                            setConfirmDelete(false);
                          }}
                          className="flex-1 py-2 px-3 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition cursor-pointer disabled:opacity-60"
                        >
                          {deleting ? 'Deleting...' : 'Confirm Delete'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(false)}
                          className="ck-btn-secondary py-2 px-3 rounded-lg text-xs font-semibold cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          ) : (
            <div className="text-xs bg-emerald-500/10 border border-emerald-500/25 text-emerald-800 dark:text-emerald-300 rounded-xl p-3">
              <strong>Direct Text QR:</strong> Your text is encoded directly inside this QR code — it
              works offline and never expires.
            </div>
          )}
        </div>
      )}

      {/* Pre-Print Notice */}
      <div className="ck-surface-recessed rounded-xl p-3 text-xs ck-text-muted leading-relaxed">
        <strong className="ck-gold-text">Before printing:</strong> scan the code once with your
        phone to confirm it opens properly before printing.
      </div>
    </div>
  );
}
