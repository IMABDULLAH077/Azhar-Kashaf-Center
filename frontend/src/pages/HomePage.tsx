import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardPaste,
  FileText,
  GripVertical,
  Image as ImageIcon,
  Info,
  Layers,
  Link2,
  Lock,
  Palette,
  Plus,
  QrCode,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Type,
  Upload,
  X,
} from 'lucide-react';
import { FeatureCards } from '../components/FeatureCards';

const DocumentQrEditor = lazy(() =>
  import('../components/DocumentQrEditor').then((m) => ({ default: m.DocumentQrEditor }))
);
const EditDocumentSection = lazy(() =>
  import('../components/EditDocumentSection').then((m) => ({ default: m.EditDocumentSection }))
);
const AllFilesDataSection = lazy(() =>
  import('../components/AllFilesDataSection').then((m) => ({ default: m.AllFilesDataSection }))
);
import { QRPreview } from '../components/QRPreview';
import {
  createFileBundle,
  createShortLink,
  deleteUploadedItem,
  uploadFileWithProgress,
  warmupApiConnection,
  type CreatedQrRecord,
} from '../lib/api';
import {
  formatBytes,
  MAX_QR_TEXT_BYTES,
  OVERALL_UPLOAD_RULES,
  reorderListItems,
  UPLOAD_RULES,
  validateOverallFilesAddition,
  validateSelectedFile,
  validateTextInput,
  validateUrlInput,
  type InputTab,
} from '../lib/fileCheck';
import {
  evaluateQrContrast,
  generateVerifiedQr,
  QR_ECL_OPTIONS,
  QR_SIZE_OPTIONS,
  type GeneratedQrAssets,
  type QrErrorCorrection,
  type QrSizeOption,
} from '../lib/qrEngine';
import {
  DEFAULT_QR_GENERATOR_PREFS,
  loadQrGeneratorPrefs,
  saveQrGeneratorPrefs,
} from '../lib/homePrefs';
import { useHomeSection } from '../lib/homeSectionContext';

const TABS: Array<{ id: InputTab; label: string; icon: typeof Link2 }> = [
  { id: 'overall', label: 'Overall', icon: Layers },
  { id: 'link', label: 'Link', icon: Link2 },
  { id: 'image', label: 'Image', icon: ImageIcon },
  { id: 'document', label: 'Document', icon: FileText },
  { id: 'text', label: 'Text', icon: Type },
];

interface OverallQueuedFile {
  id: string;
  file: File;
  category: 'image' | 'document';
  previewUrl: string | null;
}

const RECENT_STORAGE_KEY = 'cac_recent_uploads';

function saveRecentRecord(record: CreatedQrRecord) {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    const list: CreatedQrRecord[] = raw ? JSON.parse(raw) : [];
    const updated = [record, ...list.filter((r) => r.id !== record.id)].slice(0, 5);
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(updated));
  } catch {
    // ignore storage errors
  }
}

export function HomePage() {
  const { homeSection } = useHomeSection();
  const initialQrPrefs = useMemo(() => loadQrGeneratorPrefs(), []);
  const [activeTab, setActiveTab] = useState<InputTab>(initialQrPrefs.activeTab);
  const [urlInput, setUrlInput] = useState('');
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [textInput, setTextInput] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [selectedImagePreviewUrl, setSelectedImagePreviewUrl] = useState<string | null>(null);
  const [overallFiles, setOverallFiles] = useState<OverallQueuedFile[]>([]);
  const [overallNotice, setOverallNotice] = useState<string | null>(null);
  const [draggedOverallIndex, setDraggedOverallIndex] = useState<number | null>(null);
  const [dragOverOverallIndex, setDragOverOverallIndex] = useState<number | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const [sizePx, setSizePx] = useState<QrSizeOption>(initialQrPrefs.sizePx);
  const [ecl, setEcl] = useState<QrErrorCorrection>(initialQrPrefs.ecl);
  const [fgColor, setFgColor] = useState(initialQrPrefs.fgColor);
  const [bgColor, setBgColor] = useState(initialQrPrefs.bgColor);
  const [safeMargin, setSafeMargin] = useState(initialQrPrefs.safeMargin);

  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [assets, setAssets] = useState<GeneratedQrAssets | null>(null);
  const [record, setRecord] = useState<CreatedQrRecord | null>(null);
  const [generatedText, setGeneratedText] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deletedMessage, setDeletedMessage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const overallInputRef = useRef<HTMLInputElement>(null);
  const overallFilesRef = useRef<OverallQueuedFile[]>([]);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const generateReqIdRef = useRef(0);

  overallFilesRef.current = overallFiles;

  // Revoke any remaining Overall thumbnail object URLs on unmount
  useEffect(() => {
    return () => {
      for (const item of overallFilesRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const contrast = useMemo(() => evaluateQrContrast(fgColor, bgColor), [fgColor, bgColor]);

  // Create and revoke local thumbnail preview URL when an image is picked
  useEffect(() => {
    if (!selectedFile || activeTab !== 'image') {
      setSelectedImagePreviewUrl(null);
      return;
    }
    const objUrl = URL.createObjectURL(selectedFile);
    setSelectedImagePreviewUrl(objUrl);
    return () => {
      URL.revokeObjectURL(objUrl);
    };
  }, [selectedFile, activeTab]);

  // Persist Section 1 input tab and QR customization settings across reloads
  useEffect(() => {
    saveQrGeneratorPrefs({ activeTab, sizePx, ecl, fgColor, bgColor, safeMargin });
  }, [activeTab, sizePx, ecl, fgColor, bgColor, safeMargin]);

  // Warm API connection on mount so HTTP/2 fallback settles before user uploads
  useEffect(() => {
    warmupApiConnection();
  }, []);

  const textByteCount = useMemo(() => new TextEncoder().encode(textInput.trim()).length, [textInput]);

  // Live re-render of QR preview & download presets when customization changes for an active generated QR
  useEffect(() => {
    const payload = deletedMessage ? null : record?.shortUrl ?? generatedText;
    if (!payload || contrast.isBlocked) return;
    try {
      const updated = generateVerifiedQr({
        shortUrl: payload,
        sizePx,
        errorCorrection: ecl,
        fgColor,
        bgColor,
        safeMargin,
      });
      setAssets(updated);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update QR preview.');
    }
  }, [record, generatedText, deletedMessage, contrast.isBlocked, sizePx, ecl, fgColor, bgColor, safeMargin]);

  const runUploadAndGenerate = useCallback(
    async (params: {
      mode: 'link' | 'image' | 'document';
      url?: string;
      file?: File | null;
    }) => {
      const reqId = ++generateReqIdRef.current;
      setError(null);
      setDeletedMessage(null);
      setRecord(null);
      setGeneratedText(null);
      setAssets(null);
      setLoading(true);
      setProgress(0);

      try {
        const created =
          params.mode === 'link'
            ? await createShortLink(params.url ?? '')
            : await uploadFileWithProgress({
                file: params.file!,
                category: params.mode,
                onProgress: (pct) => {
                  if (generateReqIdRef.current === reqId) setProgress(pct);
                },
              });

        if (generateReqIdRef.current !== reqId) return;

        const qr = generateVerifiedQr({
          shortUrl: created.shortUrl,
          sizePx,
          errorCorrection: ecl,
          fgColor,
          bgColor,
          safeMargin,
        });

        setRecord(created);
        setAssets(qr);
        saveRecentRecord(created);
      } catch (err) {
        if (generateReqIdRef.current !== reqId) return;
        setError(err instanceof Error ? err.message : 'Something went wrong while generating your QR.');
      } finally {
        if (generateReqIdRef.current === reqId) {
          setLoading(false);
        }
      }
    },
    [sizePx, ecl, fgColor, bgColor, safeMargin]
  );

  const handleOverallFilesPicked = (incomingList: FileList | File[] | null) => {
    if (!incomingList || incomingList.length === 0) return;
    setRecord(null);
    setGeneratedText(null);
    setAssets(null);
    setDeletedMessage(null);
    setOverallNotice(null);

    const { accepted, errors } = validateOverallFilesAddition(
      overallFiles.map((item) => ({ name: item.file.name, size: item.file.size })),
      Array.from(incomingList)
    );

    if (accepted.length > 0) {
      const additions: OverallQueuedFile[] = accepted.map(({ file, category }) => ({
        id: `ov-${crypto.randomUUID()}`,
        file,
        category,
        previewUrl: category === 'image' ? URL.createObjectURL(file) : null,
      }));
      setOverallFiles((prev) => [...prev, ...additions]);
    }

    if (errors.length > 0) {
      setError(errors.join(' '));
    } else {
      setError(null);
    }
  };

  const handleRemoveOverallFile = (id: string) => {
    setOverallFiles((prev) => {
      const target = prev.find((f) => f.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((f) => f.id !== id);
    });
    setRecord(null);
    setAssets(null);
    setDeletedMessage(null);
    setError(null);
  };

  const overallTotalBytes = useMemo(
    () => overallFiles.reduce((sum, item) => sum + item.file.size, 0),
    [overallFiles]
  );

  const runOverallUploadAndGenerate = useCallback(async () => {
    if (overallFiles.length === 0) {
      setError('Please add at least 1 image or document file.');
      return;
    }
    const reqId = ++generateReqIdRef.current;
    setError(null);
    setOverallNotice(null);
    setDeletedMessage(null);
    setRecord(null);
    setGeneratedText(null);
    setAssets(null);
    setLoading(true);
    setProgress(0);

    try {
      const totalBytes = Math.max(
        1,
        overallFiles.reduce((sum, item) => sum + Math.max(1, item.file.size), 0)
      );
      let completedBytes = 0;
      const uploadedIds: string[] = [];

      for (const item of overallFiles) {
        if (generateReqIdRef.current !== reqId) return;
        const itemWeight = Math.max(1, item.file.size);
        const created = await uploadFileWithProgress({
          file: item.file,
          category: item.category,
          onProgress: (pct) => {
            if (generateReqIdRef.current !== reqId) return;
            const overallPct = Math.min(
              94,
              Math.round(((completedBytes + (pct / 100) * itemWeight) / totalBytes) * 94)
            );
            setProgress(overallPct);
          },
        });
        completedBytes += itemWeight;
        uploadedIds.push(created.id);
      }

      if (generateReqIdRef.current !== reqId) return;
      setProgress(96);

      const bundleRecord = await createFileBundle(uploadedIds);
      if (generateReqIdRef.current !== reqId) return;
      setProgress(100);

      const qr = generateVerifiedQr({
        shortUrl: bundleRecord.shortUrl,
        sizePx,
        errorCorrection: ecl,
        fgColor,
        bgColor,
        safeMargin,
      });

      setRecord(bundleRecord);
      setAssets(qr);
      saveRecentRecord(bundleRecord);
    } catch (err) {
      if (generateReqIdRef.current !== reqId) return;
      setError(
        err instanceof Error
          ? err.message
          : 'Something went wrong while creating your multi-file QR bundle.'
      );
    } finally {
      if (generateReqIdRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [overallFiles, sizePx, ecl, fgColor, bgColor, safeMargin]);

  const handleTabChange = (tab: InputTab) => {
    generateReqIdRef.current += 1;
    setActiveTab(tab);
    saveQrGeneratorPrefs({ activeTab: tab, sizePx, ecl, fgColor, bgColor, safeMargin });
    setSelectedFile(null);
    setRecord(null);
    setGeneratedText(null);
    setAssets(null);
    setDeletedMessage(null);
    setLoading(false);
    setError(null);
    setOverallNotice(null);
    setPasteNotice(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    if (overallInputRef.current) {
      overallInputRef.current.value = '';
    }
  };

  const handlePasteFromClipboard = async () => {
    setPasteNotice(null);
    try {
      if (!navigator.clipboard?.readText) {
        urlInputRef.current?.focus();
        setPasteNotice('Press Ctrl+V (or Cmd+V) to paste your URL.');
        return;
      }
      const clip = (await navigator.clipboard.readText()).trim();
      if (clip) {
        setUrlInput(clip);
        if (record) {
          setRecord(null);
          setAssets(null);
          setDeletedMessage(null);
        }
      } else {
        urlInputRef.current?.focus();
        setPasteNotice('Clipboard is empty.');
      }
    } catch {
      urlInputRef.current?.focus();
      setPasteNotice('Press Ctrl+V (or Cmd+V) to paste your URL.');
    }
  };

  const handleFilePicked = async (file: File | undefined) => {
    if (!file || activeTab === 'link' || activeTab === 'text' || activeTab === 'overall') return;
    generateReqIdRef.current += 1;
    setRecord(null);
    setGeneratedText(null);
    setAssets(null);
    setDeletedMessage(null);
    setLoading(false);

    const check = validateSelectedFile(file, activeTab);
    if (!check.ok) {
      setSelectedFile(null);
      setError(check.error);
      return;
    }

    setError(null);
    setSelectedFile(file);
  };

  const canSubmit = useMemo(() => {
    if (loading || contrast.isBlocked) return false;
    if (activeTab === 'overall') return overallFiles.length > 0;
    if (activeTab === 'text') return textInput.trim().length > 0;
    if (activeTab === 'link') return urlInput.trim().length > 0;
    return selectedFile !== null;
  }, [loading, contrast.isBlocked, activeTab, overallFiles.length, urlInput, textInput, selectedFile]);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setDeletedMessage(null);

    if (contrast.isBlocked) {
      setError(contrast.message);
      return;
    }

    if (activeTab === 'overall') {
      await runOverallUploadAndGenerate();
      return;
    }

    if (activeTab === 'text') {
      const check = validateTextInput(textInput);
      if (!check.ok) {
        setError(check.error);
        return;
      }
      try {
        const qr = generateVerifiedQr({
          shortUrl: check.text,
          sizePx,
          errorCorrection: ecl,
          fgColor,
          bgColor,
          safeMargin,
        });
        setRecord(null);
        setGeneratedText(check.text);
        setAssets(qr);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to generate QR for this text.');
      }
      return;
    }

    let validUrl = '';
    if (activeTab === 'link') {
      const check = validateUrlInput(urlInput);
      if (!check.ok) {
        setError(check.error);
        return;
      }
      validUrl = check.url;
    } else if (!selectedFile) {
      setError(`Please select a ${UPLOAD_RULES[activeTab].label.toLowerCase()} file first.`);
      return;
    } else {
      const check = validateSelectedFile(selectedFile, activeTab);
      if (!check.ok) {
        setError(check.error);
        return;
      }
    }

    await runUploadAndGenerate({
      mode: activeTab,
      url: validUrl,
      file: selectedFile,
    });
  };

  const handleDeleteCurrent = async () => {
    if (!record) return;
    setDeleting(true);
    try {
      await deleteUploadedItem(record.id, record.deleteToken, record.type);
      setDeletedMessage(
        record.type === 'bundle'
          ? 'Bundle and all its files deleted permanently. Scanning this QR will show an expired link page.'
          : 'Item deleted permanently. Scanning this QR will no longer open the content.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setDeleting(false);
    }
  };

  const step1Heading =
    activeTab === 'overall'
      ? 'Upload your files'
      : activeTab === 'link'
      ? 'Paste your link'
      : activeTab === 'text'
      ? 'Input text'
      : `Upload your ${UPLOAD_RULES[activeTab].label.toLowerCase()}`;

  const step1Meta =
    activeTab === 'overall'
      ? `${overallFiles.length} of ${OVERALL_UPLOAD_RULES.maxFiles} files · Max ${OVERALL_UPLOAD_RULES.maxTotalLabel} total`
      : activeTab === 'link'
      ? 'HTTPS / HTTP URL'
      : activeTab === 'text'
      ? 'Client-Side Offline'
      : activeTab === 'image'
      ? `Max ${UPLOAD_RULES.image.maxLabel}`
      : `Max ${UPLOAD_RULES.document.maxLabel}`;

  const hasCustomSettings =
    sizePx !== DEFAULT_QR_GENERATOR_PREFS.sizePx ||
    ecl !== DEFAULT_QR_GENERATOR_PREFS.ecl ||
    fgColor !== DEFAULT_QR_GENERATOR_PREFS.fgColor ||
    bgColor !== DEFAULT_QR_GENERATOR_PREFS.bgColor ||
    safeMargin !== DEFAULT_QR_GENERATOR_PREFS.safeMargin;

  const textByteStatusTone =
    textByteCount === 0
      ? { dot: 'bg-slate-400', text: 'ck-text-muted' }
      : textByteCount > MAX_QR_TEXT_BYTES
      ? { dot: 'bg-rose-500', text: 'text-rose-600 dark:text-rose-400' }
      : textByteCount / MAX_QR_TEXT_BYTES >= 0.8
      ? { dot: 'bg-amber-500', text: 'ck-gold-text' }
      : { dot: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' };

  return (
    <main className="pb-6">
      {homeSection === 'generate' ? (
        <>
          {/* Section 1 Hero */}
          <section className="max-w-4xl mx-auto px-4 sm:px-6 pt-8 sm:pt-10 pb-8 text-center">
            <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full ck-gold-tint font-mono text-[11px] font-bold tracking-[0.14em] uppercase mb-3">
              <Sparkles className="w-3.5 h-3.5" />
              <span>Professional QR Solution</span>
            </div>

            <h1 className="font-display text-3xl sm:text-[42px] font-extrabold tracking-tight ck-text-main leading-[1.15]">
              Turn any file or link into a{' '}
              <span className="ck-gold-text">scannable QR code</span>
            </h1>

            <p className="mt-3.5 text-sm sm:text-base ck-text-muted max-w-2xl mx-auto leading-relaxed">
              Upload an image or document — or paste any link or text — and download a print-ready
              QR code with no sign-up required.
            </p>

            {/* Four subtle trust bullets */}
            <div className="mt-5 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-xs font-medium ck-text-muted">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[#D9A441] dark:bg-[#E8B94F]" />
                Instant QR Generation
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[#D9A441] dark:bg-[#E8B94F]" />
                Fast Short Links
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[#D9A441] dark:bg-[#E8B94F]" />
                Print-Ready Quality
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[#D9A441] dark:bg-[#E8B94F]" />
                Works on Every Phone
              </span>
            </div>
          </section>

          {/* Main 12-Column Split Workspace */}
          <section className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* Left 7 Columns: Upload / Input & Customize */}
              <form
                onSubmit={handleGenerate}
                className="lg:col-span-7 ck-card p-5 sm:p-6 space-y-6"
              >
                {/* 5 Input Sub-Tabs */}
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5 p-1.5 rounded-xl ck-surface-recessed">
                  {TABS.map(({ id, label, icon: Icon }) => {
                    const active = activeTab === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => handleTabChange(id)}
                        className={`relative flex items-center justify-center gap-1.5 py-2.5 px-2.5 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer ${
                          active
                            ? 'bg-[var(--ck-surface)] ck-text-main shadow-xs border border-[var(--brand-gold-border)]'
                            : 'ck-text-muted hover:text-[var(--ck-text)] hover:bg-[var(--ck-surface)]/50'
                        }`}
                      >
                        <Icon
                          className={`w-4 h-4 shrink-0 ${
                            active ? 'text-[#D9A441] dark:text-[#E8B94F]' : ''
                          }`}
                        />
                        <span className="truncate">{label}</span>
                        {active && (
                          <span
                            aria-hidden="true"
                            className="hidden sm:block absolute bottom-0 inset-x-4 h-0.5 rounded-full bg-[#D9A441] dark:bg-[#E8B94F]"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Step 1: Upload / URL / Text Input */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <span className="w-7 h-7 rounded-full bg-[#0A1832] dark:bg-[#E8B94F] text-white dark:text-[#0B0B0F] text-xs font-extrabold flex items-center justify-center shrink-0">
                        1
                      </span>
                      <h2 className="font-display text-lg font-bold ck-text-main">{step1Heading}</h2>
                    </div>

                    {activeTab === 'text' && textInput.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => {
                          setTextInput('');
                          setGeneratedText(null);
                          setAssets(null);
                          setError(null);
                        }}
                        className="text-xs font-semibold ck-gold-text hover:underline cursor-pointer"
                      >
                        Clear text
                      </button>
                    ) : (
                      <span className="font-mono text-[11px] ck-text-muted uppercase tracking-wider">
                        {step1Meta}
                      </span>
                    )}
                  </div>

                  {activeTab === 'overall' ? (
                    <div className="space-y-3">
                      <input
                        ref={overallInputRef}
                        type="file"
                        accept={OVERALL_UPLOAD_RULES.accept}
                        multiple
                        onChange={(e) => {
                          const picked = e.target.files ? Array.from(e.target.files) : [];
                          e.target.value = '';
                          handleOverallFilesPicked(picked);
                        }}
                        className="hidden"
                      />

                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => overallInputRef.current?.click()}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            overallInputRef.current?.click();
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
                          handleOverallFilesPicked(e.dataTransfer.files);
                        }}
                        className={`border-2 border-dashed rounded-2xl p-6 text-center transition cursor-pointer ${
                          dragActive
                            ? 'border-[#D9A441] dark:border-[#E8B94F] bg-[var(--brand-gold-soft)]'
                            : record && !deletedMessage
                            ? 'border-emerald-500/45 bg-emerald-500/[0.05]'
                            : 'border-[var(--brand-gold-border)] hover:border-[#D9A441] dark:hover:border-[#E8B94F] bg-[var(--ck-surface-2)]/70 hover:bg-[var(--ck-surface-2)]'
                        }`}
                      >
                        <div className="space-y-2 py-1">
                          <div className="w-12 h-12 rounded-2xl ck-gold-tint flex items-center justify-center mx-auto">
                            <Upload className="w-5 h-5" />
                          </div>
                          <div className="font-display text-sm font-bold ck-text-main">
                            Drop images or documents here or click to browse
                          </div>
                          <div className="text-xs ck-text-muted">
                            1–{OVERALL_UPLOAD_RULES.maxFiles} mixed files · Max{' '}
                            {OVERALL_UPLOAD_RULES.maxTotalLabel} total · PNG, JPG, WEBP, PDF, DOC,
                            DOCX, XLS, XLSX, PPT, PPTX
                          </div>
                        </div>
                      </div>

                      {overallFiles.length > 0 && (
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-mono font-semibold ck-text-main">
                              {overallFiles.length} of {OVERALL_UPLOAD_RULES.maxFiles} files ·{' '}
                              <span className="ck-text-muted">
                                {formatBytes(overallTotalBytes)} / {OVERALL_UPLOAD_RULES.maxTotalLabel} total
                              </span>
                            </span>
                            {overallFiles.length < OVERALL_UPLOAD_RULES.maxFiles && (
                              <button
                                type="button"
                                onClick={() => overallInputRef.current?.click()}
                                className="inline-flex items-center gap-1 font-semibold ck-gold-text hover:underline cursor-pointer"
                              >
                                <Plus className="w-3.5 h-3.5" />
                                <span>Add more</span>
                              </button>
                            )}
                          </div>

                          <ul className="space-y-1.5" aria-label="Selected bundle files">
                            {overallFiles.map((item, idx) => (
                              <li
                                key={item.id}
                                draggable
                                onDragStart={() => setDraggedOverallIndex(idx)}
                                onDragOver={(e) => {
                                  e.preventDefault();
                                  setDragOverOverallIndex(idx);
                                }}
                                onDragLeave={() => setDragOverOverallIndex(null)}
                                onDrop={(e) => {
                                  e.preventDefault();
                                  if (draggedOverallIndex !== null && draggedOverallIndex !== idx) {
                                    setOverallFiles((prev) =>
                                      reorderListItems(prev, draggedOverallIndex, idx)
                                    );
                                  }
                                  setDraggedOverallIndex(null);
                                  setDragOverOverallIndex(null);
                                }}
                                onDragEnd={() => {
                                  setDraggedOverallIndex(null);
                                  setDragOverOverallIndex(null);
                                }}
                                className={`flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2 bg-[var(--ck-surface)] transition ${
                                  dragOverOverallIndex === idx
                                    ? 'border-[#D9A441] dark:border-[#E8B94F] bg-[var(--brand-gold-soft)]'
                                    : 'ck-border-hairline'
                                }`}
                              >
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <GripVertical
                                    className="w-4 h-4 ck-text-muted shrink-0 cursor-grab active:cursor-grabbing"
                                    aria-hidden="true"
                                  />
                                  {item.previewUrl ? (
                                    <img
                                      src={item.previewUrl}
                                      alt={item.file.name}
                                      className="w-10 h-10 rounded-lg object-cover border ck-border-hairline shrink-0"
                                    />
                                  ) : (
                                    <div className="w-10 h-10 rounded-lg ck-gold-tint flex items-center justify-center shrink-0">
                                      <FileText className="w-4 h-4" />
                                    </div>
                                  )}
                                  <div className="min-w-0">
                                    <div className="text-xs sm:text-sm font-semibold ck-text-main truncate">
                                      {item.file.name}
                                    </div>
                                    <div className="text-[11px] font-mono ck-text-muted">
                                      {formatBytes(item.file.size)} ·{' '}
                                      {item.category === 'image' ? 'Image' : 'Document'}
                                    </div>
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveOverallFile(item.id)}
                                  aria-label={`Remove ${item.file.name}`}
                                  className="p-1.5 rounded-full ck-text-muted hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition shrink-0 cursor-pointer"
                                >
                                  <X className="w-4 h-4" />
                                </button>
                              </li>
                            ))}
                          </ul>
                          <p className="text-[11px] ck-text-muted">
                            Drag rows to reorder how files appear when scanned.
                          </p>
                        </div>
                      )}

                      {overallNotice && (
                        <p className="text-xs ck-gold-text font-medium">{overallNotice}</p>
                      )}
                    </div>
                  ) : activeTab === 'link' ? (
                    <div className="space-y-2">
                      <div className="relative flex items-center">
                        <Link2 className="w-4 h-4 ck-text-muted absolute left-3.5 pointer-events-none" />
                        <input
                          ref={urlInputRef}
                          type="url"
                          value={urlInput}
                          onChange={(e) => {
                            setUrlInput(e.target.value);
                            setPasteNotice(null);
                            if (record) {
                              setRecord(null);
                              setAssets(null);
                              setDeletedMessage(null);
                            }
                          }}
                          placeholder="https://example.com/your-page"
                          className="ck-input w-full h-12 pl-10 pr-24 text-sm"
                        />
                        <button
                          type="button"
                          onClick={() => void handlePasteFromClipboard()}
                          className="ck-btn-secondary absolute right-2 px-3 py-1.5 rounded-full text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <ClipboardPaste className="w-3.5 h-3.5 text-[#D9A441] dark:text-[#E8B94F]" />
                          <span>Paste</span>
                        </button>
                      </div>
                      <p className="text-xs ck-text-muted">
                        {pasteNotice ? (
                          <span className="ck-gold-text font-medium">{pasteNotice}</span>
                        ) : (
                          <>
                            Accepts <code className="ck-text-main font-semibold">https://</code> or{' '}
                            <code className="ck-text-main font-semibold">http://</code> URLs. No
                            upload required.
                          </>
                        )}
                      </p>
                    </div>
                  ) : activeTab === 'text' ? (
                    <div className="space-y-2">
                      <div className="relative">
                        <textarea
                          rows={5}
                          value={textInput}
                          onChange={(e) => {
                            setTextInput(e.target.value);
                            if (generatedText || assets) {
                              setGeneratedText(null);
                              setAssets(null);
                            }
                            if (error) setError(null);
                          }}
                          placeholder="Enter or paste any text here..."
                          aria-label="Input text for QR code"
                          className="ck-input w-full min-h-[168px] p-4 pb-10 text-sm resize-y"
                        />
                        <div className="absolute bottom-3 right-3 inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[var(--ck-surface)] border ck-border-hairline shadow-xs">
                          <span
                            aria-hidden="true"
                            className={`w-2 h-2 rounded-full ${textByteStatusTone.dot}`}
                          />
                          <span className={`font-mono text-[11px] font-semibold ${textByteStatusTone.text}`}>
                            {textByteCount} / {MAX_QR_TEXT_BYTES} bytes
                          </span>
                        </div>
                      </div>
                      <p className="text-xs ck-text-muted">
                        Type or paste full text, then click Generate QR Code.
                      </p>
                    </div>
                  ) : (
                    <div>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept={UPLOAD_RULES[activeTab].accept}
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
                            : record && !deletedMessage
                            ? 'border-emerald-500/45 bg-emerald-500/[0.05]'
                            : 'border-[var(--brand-gold-border)] hover:border-[#D9A441] dark:hover:border-[#E8B94F] bg-[var(--ck-surface-2)]/70 hover:bg-[var(--ck-surface-2)]'
                        }`}
                      >
                        {selectedFile ? (
                          <div className="flex items-center justify-between gap-3 bg-[var(--ck-surface)] border ck-border-hairline rounded-xl px-4 py-3 text-left shadow-xs">
                            <div className="flex items-center gap-3 min-w-0">
                              {selectedImagePreviewUrl ? (
                                <img
                                  src={selectedImagePreviewUrl}
                                  alt={selectedFile.name}
                                  className="w-12 h-12 rounded-lg object-cover border ck-border-hairline shrink-0"
                                />
                              ) : (
                                <div className="w-11 h-11 rounded-xl ck-gold-tint flex items-center justify-center shrink-0">
                                  <FileText className="w-5 h-5" />
                                </div>
                              )}
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="text-sm font-bold ck-text-main truncate">
                                    {selectedFile.name}
                                  </span>
                                  {record && !deletedMessage && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 text-[10px] font-bold shrink-0">
                                      <CheckCircle2 className="w-3 h-3" />
                                      QR ready
                                    </span>
                                  )}
                                </div>
                                <div className="text-xs ck-text-muted font-mono mt-0.5">
                                  {formatBytes(selectedFile.size)} &middot;{' '}
                                  {record && !deletedMessage
                                    ? 'Uploaded'
                                    : loading
                                    ? `Uploading (${progress}%)...`
                                    : 'Ready to upload'}
                                </div>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                generateReqIdRef.current += 1;
                                setSelectedFile(null);
                                setRecord(null);
                                setAssets(null);
                                setDeletedMessage(null);
                                setLoading(false);
                                setError(null);
                                if (fileInputRef.current) fileInputRef.current.value = '';
                              }}
                              aria-label="Remove selected file"
                              className="p-2 rounded-full ck-text-muted hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition shrink-0 cursor-pointer"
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
                              Drop {UPLOAD_RULES[activeTab].label.toLowerCase()} here or click to browse
                            </div>
                            <div className="text-xs ck-text-muted">
                              Up to {UPLOAD_RULES[activeTab].maxLabel} &middot; Allowed:{' '}
                              {UPLOAD_RULES[activeTab].extensions
                                .map((ext) => ext.toUpperCase())
                                .join(', ')}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Honest Storage & Privacy Notice */}
                  {activeTab === 'text' ? (
                    <div className="mt-3 flex items-start gap-2.5 ck-surface-recessed rounded-xl p-3.5 text-xs ck-text-muted leading-relaxed">
                      <Lock className="w-4 h-4 text-[#D9A441] dark:text-[#E8B94F] shrink-0 mt-0.5" />
                      <div>
                        <p className="font-semibold ck-text-main">100% Client-Side Encoding</p>
                        <p className="mt-0.5">
                          Your text is encoded directly into the QR code in your browser — nothing is
                          uploaded to the server. Works offline and never expires.
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3 flex items-start gap-2.5 ck-surface-recessed rounded-xl p-3.5 text-xs ck-text-muted leading-relaxed">
                      <Info className="w-4 h-4 text-[#D9A441] dark:text-[#E8B94F] shrink-0 mt-0.5" />
                      <div>
                        <p>
                          Files are kept as long as storage is available; the oldest files may be
                          removed when the storage limit is reached.
                        </p>
                        <p className="mt-1">
                          Anyone who has the short link can open the file. Do not upload private or
                          illegal material.
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                {/* Step 2: Customize */}
                <div className="space-y-4 pt-2 border-t ck-border-hairline">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <span className="w-7 h-7 rounded-full bg-[#0A1832] dark:bg-[#E8B94F] text-white dark:text-[#0B0B0F] text-xs font-extrabold flex items-center justify-center shrink-0">
                        2
                      </span>
                      <h2 className="font-display text-lg font-bold ck-text-main">
                        Customize <span className="text-sm font-normal ck-text-muted">(optional)</span>
                      </h2>
                    </div>

                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-mono text-[11px] font-semibold ${
                          contrast.isBlocked
                            ? 'bg-rose-500/12 text-rose-700 dark:text-rose-400 border border-rose-500/25'
                            : contrast.isWarning
                            ? 'ck-gold-tint'
                            : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border border-emerald-500/25'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            contrast.isBlocked
                              ? 'bg-rose-500'
                              : contrast.isWarning
                              ? 'bg-amber-500'
                              : 'bg-emerald-500'
                          }`}
                        />
                        <span>Contrast {contrast.ratio}:1</span>
                      </span>

                      {hasCustomSettings && (
                        <button
                          type="button"
                          onClick={() => {
                            setSizePx(DEFAULT_QR_GENERATOR_PREFS.sizePx);
                            setEcl(DEFAULT_QR_GENERATOR_PREFS.ecl);
                            setFgColor(DEFAULT_QR_GENERATOR_PREFS.fgColor);
                            setBgColor(DEFAULT_QR_GENERATOR_PREFS.bgColor);
                            setSafeMargin(DEFAULT_QR_GENERATOR_PREFS.safeMargin);
                          }}
                          className="inline-flex items-center gap-1 text-[11px] font-semibold ck-gold-text hover:underline cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Reset</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold ck-text-muted mb-1.5">
                        QR Code Size
                      </label>
                      <select
                        value={sizePx}
                        onChange={(e) => {
                          const next = Number(e.target.value) as QrSizeOption;
                          setSizePx(next);
                          saveQrGeneratorPrefs({
                            activeTab,
                            sizePx: next,
                            ecl,
                            fgColor,
                            bgColor,
                            safeMargin,
                          });
                        }}
                        className="ck-input w-full py-2.5 px-3.5 text-sm font-medium cursor-pointer bg-[var(--ck-surface-2)]"
                      >
                        {QR_SIZE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold ck-text-muted mb-1.5">
                        Error Correction
                      </label>
                      <select
                        value={ecl}
                        onChange={(e) => {
                          const next = e.target.value as QrErrorCorrection;
                          setEcl(next);
                          saveQrGeneratorPrefs({
                            activeTab,
                            sizePx,
                            ecl: next,
                            fgColor,
                            bgColor,
                            safeMargin,
                          });
                        }}
                        className="ck-input w-full py-2.5 px-3.5 text-sm font-medium cursor-pointer bg-[var(--ck-surface-2)]"
                      >
                        {QR_ECL_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold ck-text-muted mb-1.5">
                        Foreground Color
                      </label>
                      <div className="ck-input h-12 flex items-center gap-2.5 px-3">
                        <input
                          type="color"
                          value={/^#[0-9a-fA-F]{6}$/.test(fgColor) ? fgColor : '#0A1832'}
                          onChange={(e) => {
                            const next = e.target.value.toUpperCase();
                            setFgColor(next);
                            saveQrGeneratorPrefs({
                              activeTab,
                              sizePx,
                              ecl,
                              fgColor: next,
                              bgColor,
                              safeMargin,
                            });
                          }}
                          aria-label="Foreground color picker"
                          className="w-7 h-7 rounded-md border-0 cursor-pointer bg-transparent shrink-0"
                        />
                        <input
                          type="text"
                          value={fgColor}
                          onChange={(e) => {
                            const next = e.target.value.toUpperCase();
                            setFgColor(next);
                            saveQrGeneratorPrefs({
                              activeTab,
                              sizePx,
                              ecl,
                              fgColor: next,
                              bgColor,
                              safeMargin,
                            });
                          }}
                          maxLength={7}
                          className="flex-1 bg-transparent text-sm font-mono ck-text-main outline-none"
                        />
                        <Palette className="w-4 h-4 ck-text-muted shrink-0" />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold ck-text-muted mb-1.5">
                        Background Color
                      </label>
                      <div className="ck-input h-12 flex items-center gap-2.5 px-3">
                        <input
                          type="color"
                          value={/^#[0-9a-fA-F]{6}$/.test(bgColor) ? bgColor : '#FFFFFF'}
                          onChange={(e) => {
                            const next = e.target.value.toUpperCase();
                            setBgColor(next);
                            saveQrGeneratorPrefs({
                              activeTab,
                              sizePx,
                              ecl,
                              fgColor,
                              bgColor: next,
                              safeMargin,
                            });
                          }}
                          aria-label="Background color picker"
                          className="w-7 h-7 rounded-md border-0 cursor-pointer bg-transparent shrink-0"
                        />
                        <input
                          type="text"
                          value={bgColor}
                          onChange={(e) => {
                            const next = e.target.value.toUpperCase();
                            setBgColor(next);
                            saveQrGeneratorPrefs({
                              activeTab,
                              sizePx,
                              ecl,
                              fgColor,
                              bgColor: next,
                              safeMargin,
                            });
                          }}
                          maxLength={7}
                          className="flex-1 bg-transparent text-sm font-mono ck-text-main outline-none"
                        />
                        <Palette className="w-4 h-4 ck-text-muted shrink-0" />
                      </div>
                    </div>
                  </div>

                  {/* Detailed Contrast Status */}
                  <div
                    className={`text-xs rounded-xl px-3.5 py-2.5 border ${
                      contrast.isBlocked
                        ? 'bg-rose-500/10 border-rose-500/25 text-rose-700 dark:text-rose-300'
                        : contrast.isWarning
                        ? 'ck-gold-tint'
                        : 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300'
                    }`}
                  >
                    {contrast.message}
                  </div>

                  {/* Safe White Margin checkbox */}
                  <label className="flex items-center gap-2.5 text-xs sm:text-sm ck-text-muted cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={safeMargin}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setSafeMargin(next);
                        saveQrGeneratorPrefs({
                          activeTab,
                          sizePx,
                          ecl,
                          fgColor,
                          bgColor,
                          safeMargin: next,
                        });
                      }}
                      className="w-4 h-4 accent-[#D9A441] dark:accent-[#E8B94F] rounded shrink-0"
                    />
                    <span>Add a safe white margin (recommended for printing &amp; scanning)</span>
                  </label>

                  {!safeMargin && (
                    <div className="flex items-center gap-2 text-xs ck-gold-tint rounded-xl px-3.5 py-2.5">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      <span>
                        Disabling the quiet zone can make some phone cameras struggle to detect the QR
                        code.
                      </span>
                    </div>
                  )}
                </div>

                {/* Upload Progress Bar */}
                {loading && activeTab !== 'link' && activeTab !== 'text' && (
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-xs font-semibold ck-text-main">
                      <span>Uploading file...</span>
                      <span className="font-mono">{progress}%</span>
                    </div>
                    <div className="h-2.5 w-full bg-[var(--ck-surface-2)] rounded-full overflow-hidden border ck-border-hairline">
                      <div
                        className="h-full bg-[#D9A441] dark:bg-[#E8B94F] transition-all duration-150"
                        style={{ width: `${progress}%` }}
                      />
                    </div>
                  </div>
                )}

                {/* Generate CTA */}
                <button
                  type="submit"
                  disabled={!canSubmit}
                  className="ck-btn-primary w-full h-[52px] px-5 rounded-[14px] font-bold text-sm flex items-center justify-center gap-2 cursor-pointer"
                >
                  <QrCode className="w-4 h-4 text-[#D9A441] dark:text-[#0B0B0F]" />
                  <span>{loading ? 'Generating QR Code...' : 'Generate QR Code'}</span>
                </button>

                {/* Micro-Audit Strip */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 font-mono text-[11px] ck-text-muted">
                  <span className="inline-flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-[#D9A441] dark:text-[#E8B94F]" />
                    <span>jsQR Scan-Verified Output</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5" />
                    <span>No Account Required</span>
                  </span>
                </div>
              </form>

              {/* Right 5 Columns: Sticky QR Preview */}
              <div className="lg:col-span-5 lg:sticky lg:top-24">
                <QRPreview
                  loading={loading}
                  progress={progress}
                  error={error}
                  assets={assets}
                  record={record}
                  textPayload={generatedText}
                  onDeleteCurrent={handleDeleteCurrent}
                  deleting={deleting}
                  deletedMessage={deletedMessage}
                />
              </div>
            </div>
          </section>
        </>
      ) : homeSection === 'edit-document' ? (
        <Suspense
          fallback={
            <div className="max-w-3xl mx-auto px-4 py-14 text-center text-sm ck-text-muted">
              Loading document image editor...
            </div>
          }
        >
          <EditDocumentSection />
        </Suspense>
      ) : homeSection === 'edit-file' ? (
        <Suspense
          fallback={
            <div className="max-w-3xl mx-auto px-4 py-14 text-center text-sm ck-text-muted">
              Loading document editor...
            </div>
          }
        >
          <DocumentQrEditor />
        </Suspense>
      ) : (
        <Suspense
          fallback={
            <div className="max-w-3xl mx-auto px-4 py-14 text-center text-sm ck-text-muted">
              Loading AI data extractor...
            </div>
          }
        >
          <AllFilesDataSection />
        </Suspense>
      )}

      {homeSection !== 'edit-document' && <FeatureCards />}
    </main>
  );
}
