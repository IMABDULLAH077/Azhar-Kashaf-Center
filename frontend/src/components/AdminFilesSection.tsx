import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  Ban,
  Calendar,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Link2,
  Lock,
  QrCode,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  adminApi,
  API_BASE_URL,
  isAdminUnauthorizedError,
  type AdminFileItem,
} from '../lib/api';
import { formatBytes, type RetentionType, type StoredSourceTab } from '../lib/fileCheck';
import {
  buildCrispSvg,
  buildQrPayload,
  collectMergedHorizontalRuns,
  generateVerifiedQr,
  matrixFromQrData,
} from '../lib/qrEngine';
import { ConfirmDialog } from './ConfirmDialog';

interface AdminFilesSectionProps {
  refreshNonce: number;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
  onStatsChanged: () => void;
  onSessionExpired: () => void;
  externalInspectItem?: AdminFileItem | null;
  onClearExternalInspect?: () => void;
}

type SortByOption = 'created_at' | 'size_bytes' | 'access_count' | 'type' | 'status';
type RetentionSectionFilter = 'all' | RetentionType;

const RETENTION_SECTIONS: Array<{ id: RetentionSectionFilter; label: string }> = [
  { id: 'all', label: 'All Uploads' },
  { id: 'long', label: 'Overall & Text – stored for 3 to 6 months' },
  { id: 'short', label: 'Link, Image, Document & Edited QR – stored for 7 to 15 days' },
  { id: 'legacy', label: 'Older uploads' },
];

function formatSourceTabLabel(sourceTab?: StoredSourceTab, type?: string): string {
  if (sourceTab === 'overall') return 'Overall';
  if (sourceTab === 'text') return 'Text';
  if (sourceTab === 'link') return 'Link';
  if (sourceTab === 'image') return 'Image';
  if (sourceTab === 'document') return 'Document';
  if (sourceTab === 'edit_qr') return 'Edited QR';
  if (sourceTab === 'legacy') return 'Older upload';
  if (type === 'image') return 'Image';
  if (type === 'document') return 'Document';
  if (type === 'video') return 'Video';
  return 'Link';
}

function formatRetentionPeriodLabel(retentionType?: RetentionType): string {
  if (retentionType === 'long') return '3 to 6 months (90 to 180 days)';
  if (retentionType === 'short') return '7 to 15 days';
  return 'Older upload (cleanup after 7 days, never auto-expires)';
}

function computeClientAgeDays(createdAt: number): number {
  if (!createdAt || createdAt <= 0) return 0;
  return Math.max(0, Math.floor((Date.now() - createdAt) / (24 * 60 * 60 * 1000)));
}

function getTypeMeta(type: string, sourceTab?: StoredSourceTab) {
  if (sourceTab === 'text') return { label: 'Text', Icon: FileText, tone: 'text-amber-500 dark:text-[#E8B94F]' };
  if (type === 'document') return { label: 'Document', Icon: FileText, tone: 'text-[var(--rc-gold)]' };
  if (type === 'image') return { label: 'Image', Icon: ImageIcon, tone: 'text-sky-500 dark:text-[#93B4FF]' };
  if (type === 'video') return { label: 'Video', Icon: Film, tone: 'text-cyan-500 dark:text-[#38BDF8]' };
  return { label: 'Link', Icon: Link2, tone: 'text-emerald-500 dark:text-[#34D399]' };
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const str = String(value ?? '');
  const formulaGuarded = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\n\r]/.test(formulaGuarded)) {
    return `"${formulaGuarded.replace(/"/g, '""')}"`;
  }
  return formulaGuarded;
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadDataUrl(dataUrl: string, filename: string) {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Paginated, sortable, date-filterable Files & Links console with floating bulk bar and QR inspection drawer. */
export function AdminFilesSection({
  refreshNonce,
  onNotice,
  onError,
  onStatsChanged,
  onSessionExpired,
  externalInspectItem,
  onClearExternalInspect,
}: AdminFilesSectionProps) {
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [retentionSection, setRetentionSection] = useState<RetentionSectionFilter>('all');
  const [typeFilter, setTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [sortBy, setSortBy] = useState<SortByOption>('created_at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);

  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<AdminFileItem[]>([]);
  const [total, setTotal] = useState(0);
  const [pageSize, setPageSize] = useState(20);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [drawerItem, setDrawerItem] = useState<AdminFileItem | null>(null);
  const [bulkBlocking, setBulkBlocking] = useState(false);
  const [downloadingPng, setDownloadingPng] = useState(false);

  const [confirmState, setConfirmState] = useState<
    | { mode: 'single'; id: string }
    | { mode: 'bulk'; ids: string[] }
    | null
  >(null);
  const [deleting, setDeleting] = useState(false);

  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (externalInspectItem) {
      setDrawerItem(externalInspectItem);
      onClearExternalInspect?.();
    }
  }, [externalInspectItem, onClearExternalInspect]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQ(searchInput.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (!drawerItem) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerItem(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerItem]);

  const loadFiles = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const res = await adminApi.files({
        q: debouncedQ || undefined,
        type: typeFilter || undefined,
        retentionType: retentionSection === 'all' ? undefined : retentionSection,
        status: statusFilter || undefined,
        sortBy,
        sortDir,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        page,
      });
      if (seq !== requestSeqRef.current) return;
      setItems(res.items);
      setTotal(res.total);
      setPageSize(res.pageSize);
      setSelectedIds(new Set());
      setDrawerItem((prev) => {
        if (!prev) return null;
        return res.items.find((it) => it.id === prev.id) ?? prev;
      });
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Failed to load files.');
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [debouncedQ, typeFilter, retentionSection, statusFilter, sortBy, sortDir, dateFrom, dateTo, page, onError, onSessionExpired]);

  useEffect(() => {
    void loadFiles();
  }, [loadFiles, refreshNonce]);

  const toggleSort = (col: SortByOption) => {
    if (sortBy === col) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortBy(col);
      setSortDir('desc');
    }
    setPage(1);
  };

  const resetFilters = () => {
    setSearchInput('');
    setDebouncedQ('');
    setRetentionSection('all');
    setTypeFilter('');
    setStatusFilter('');
    setDateFrom('');
    setDateTo('');
    setSortBy('created_at');
    setSortDir('desc');
    setPage(1);
  };

  const allOnPageSelected = items.length > 0 && items.every((item) => selectedIds.has(item.id));

  const toggleSelectAll = () => {
    if (allOnPageSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(items.map((i) => i.id)));
    }
  };

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCopyLink = async (id: string) => {
    const shortUrl = `${API_BASE_URL}/f/${encodeURIComponent(id)}`;
    try {
      await navigator.clipboard.writeText(shortUrl);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1500);
    } catch {
      onError(`Copy failed. Short URL: ${shortUrl}`);
    }
  };

  const handleToggleBlock = async (id: string, currentStatus: string) => {
    onError(null);
    onNotice(null);
    const action = currentStatus === 'blocked' ? 'unblock' : 'block';
    try {
      await adminApi.blockItem(id, action);
      onNotice(`Item ${id} ${action === 'block' ? 'blocked' : 'unblocked'}.`);
      await loadFiles();
      onStatsChanged();
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Action failed.');
    }
  };

  const handleBulkBlock = async () => {
    const targets = items.filter(
      (it) => selectedIds.has(it.id) && it.status === 'active'
    );
    if (targets.length === 0) {
      onNotice('All selected items are already blocked or removed.');
      return;
    }
    setBulkBlocking(true);
    onError(null);
    onNotice(null);
    try {
      for (const item of targets) {
        await adminApi.blockItem(item.id, 'block');
      }
      onNotice(`Blocked ${targets.length} active item(s).`);
      await loadFiles();
      onStatsChanged();
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Bulk block failed.');
    } finally {
      setBulkBlocking(false);
    }
  };

  const handleExportSelectedCsv = () => {
    const selectedRows = items.filter((it) => selectedIds.has(it.id));
    if (selectedRows.length === 0) return;
    const headers = ['ID', 'Type', 'Name / Target', 'Short URL', 'Size (Bytes)', 'Scans', 'Status', 'Created (ISO)'];
    const rows = selectedRows.map((it) => [
      it.id,
      it.type,
      it.original_name || it.target_url || '',
      `${API_BASE_URL}/f/${encodeURIComponent(it.id)}`,
      it.size_bytes,
      it.access_count ?? 0,
      it.status,
      new Date(it.created_at).toISOString(),
    ]);
    const csv = [
      headers.map(escapeCsvCell).join(','),
      ...rows.map((r) => r.map(escapeCsvCell).join(',')),
    ].join('\r\n');
    downloadBlob(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' }), 'selected-files-export.csv');
    onNotice(`Exported ${selectedRows.length} selected item(s) to CSV.`);
  };

  const handleConfirmDelete = async () => {
    if (!confirmState) return;
    setDeleting(true);
    onError(null);
    onNotice(null);
    try {
      if (confirmState.mode === 'single') {
        await adminApi.deleteFile(confirmState.id);
        onNotice(`Item ${confirmState.id} deleted permanently.`);
        if (drawerItem?.id === confirmState.id) setDrawerItem(null);
      } else {
        const res = await adminApi.bulkDeleteFiles(confirmState.ids);
        onNotice(
          `Deleted ${res.deletedCount} item(s), freeing ${formatBytes(res.bytesFreed)}.`
        );
        if (drawerItem && res.deletedIds.includes(drawerItem.id)) {
          setDrawerItem(null);
        }
      }
      setConfirmState(null);
      await loadFiles();
      onStatsChanged();
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setDeleting(false);
    }
  };

  // Real QR Vector Preview data for the open Drawer item
  const drawerQrVector = useMemo(() => {
    if (!drawerItem) return null;
    const shortUrl = `${API_BASE_URL}/f/${encodeURIComponent(drawerItem.id)}`;
    try {
      const built = buildQrPayload(shortUrl, { errorCorrection: 'M' });
      const matrix = matrixFromQrData(built.qr);
      const quietZone = 4;
      const totalModules = matrix.length + quietZone * 2;
      const pathData = collectMergedHorizontalRuns(matrix)
        .map(({ row, col, len }) => `M${col + quietZone},${row + quietZone}h${len}v1h-${len}z`)
        .join('');
      return { shortUrl, matrix, totalModules, pathData };
    } catch {
      return null;
    }
  }, [drawerItem]);

  const handleDownloadDrawerSvg = () => {
    if (!drawerItem || !drawerQrVector) return;
    const svgStr = buildCrispSvg({
      matrix: drawerQrVector.matrix,
      sizePx: 1000,
      quietZoneModules: 4,
      fgColor: '#0A1832',
      bgColor: '#FFFFFF',
    });
    downloadBlob(
      new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }),
      `azhar-kashaf-${drawerItem.id}.svg`
    );
  };

  const handleDownloadDrawerPng = () => {
    if (!drawerItem || !drawerQrVector) return;
    setDownloadingPng(true);
    try {
      const generated = generateVerifiedQr({
        shortUrl: drawerQrVector.shortUrl,
        sizePx: 1000,
        errorCorrection: 'M',
        fgColor: '#0A1832',
        bgColor: '#FFFFFF',
        safeMargin: true,
      });
      downloadDataUrl(generated.pngDataUrl, `azhar-kashaf-${drawerItem.id}-1000px.png`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not render high-res PNG.');
    } finally {
      setDownloadingPng(false);
    }
  };

  const hasActiveFilters = Boolean(
    searchInput || retentionSection !== 'all' || typeFilter || statusFilter || dateFrom || dateTo
  );

  const confirmDialogDetails = useMemo(() => {
    if (!confirmState) return null;
    const targetIds = confirmState.mode === 'single' ? [confirmState.id] : confirmState.ids;
    const matched = targetIds
      .map((id) => items.find((it) => it.id === id) ?? (drawerItem?.id === id ? drawerItem : undefined))
      .filter((it): it is AdminFileItem => Boolean(it));

    const count = targetIds.length;
    const ages = matched.map((it) => it.retention?.ageDays ?? computeClientAgeDays(it.created_at));
    const ageSummary =
      ages.length === 0
        ? 'Unknown'
        : ages.length === 1
        ? `${ages[0]} day(s) old`
        : `${Math.min(...ages)} to ${Math.max(...ages)} day(s) old`;

    const retTypes = Array.from(
      new Set(matched.map((it) => it.retention?.retentionType ?? it.retention_type ?? 'legacy'))
    );
    const retentionSummary =
      retTypes.length === 0
        ? 'Unknown'
        : retTypes.map((rt) => formatRetentionPeriodLabel(rt)).join(' / ');
    const hasLongItem = retTypes.includes('long');

    return {
      count,
      description:
        `Items to delete: ${count}\n` +
        `Age: ${ageSummary}\n` +
        `Retention period: ${retentionSummary}\n\n` +
        'This permanently removes the item(s) and disables their QR short links. This action cannot be undone.',
      warningText: hasLongItem
        ? 'This data is meant to be stored for at least 3 months and at most 6 months. Are you sure you want to delete it?'
        : undefined,
    };
  }, [confirmState, items, drawerItem]);

  return (
    <div className="space-y-5 pb-14">
      {/* Retention Section Tabs */}
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Retention sections">
        {RETENTION_SECTIONS.map((sec) => {
          const active = retentionSection === sec.id;
          return (
            <button
              key={sec.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => {
                setRetentionSection(sec.id);
                setPage(1);
              }}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                active
                  ? 'bg-[#0A1832] text-[#E8B94F] border-[#D9A441]/50 dark:bg-[#E8B94F] dark:text-[#0B0B0F]'
                  : 'bg-[var(--rc-surface-low)] text-[var(--rc-text-muted)] border-[var(--rc-border)] hover:text-[var(--rc-text)]'
              }`}
            >
              {sec.label}
            </button>
          );
        })}
      </div>
      {/* Floating Glass Filter Bar */}
      <div className="rc-card p-4">
        <div className="flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 flex-1">
            <div className="lg:col-span-4 relative">
              <Search className="w-4 h-4 text-[var(--rc-text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                aria-label="Search files and links"
                placeholder="Search by ID, filename, or URL..."
                className="rc-input w-full h-10 pl-9 pr-3 text-sm font-mono"
              />
            </div>

            <select
              aria-label="Filter by type"
              value={typeFilter}
              onChange={(e) => {
                setTypeFilter(e.target.value);
                setPage(1);
              }}
              className="lg:col-span-2 rc-input h-10 px-3 text-xs sm:text-sm cursor-pointer"
            >
              <option value="">All Types</option>
              <option value="image">Image</option>
              <option value="document">Document</option>
              <option value="video">Video</option>
              <option value="link">Link</option>
              <option value="text">Text</option>
            </select>

            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              className="lg:col-span-2 rc-input h-10 px-3 text-xs sm:text-sm cursor-pointer"
            >
              <option value="">All Status</option>
              <option value="active">Active</option>
              <option value="removed">Removed</option>
              <option value="blocked">Blocked</option>
            </select>

            <div className="lg:col-span-2 relative">
              <Calendar className="w-3.5 h-3.5 text-[var(--rc-text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="date"
                aria-label="Filter start date"
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setPage(1);
                }}
                className="rc-input w-full h-10 pl-8 pr-2 text-xs font-mono"
              />
            </div>

            <div className="lg:col-span-2 flex gap-1.5">
              <input
                type="date"
                aria-label="Filter end date"
                value={dateTo}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setPage(1);
                }}
                className="rc-input w-full h-10 px-2.5 text-xs font-mono"
              />
              <button
                type="button"
                onClick={resetFilters}
                title="Reset all filters"
                aria-label="Reset filters"
                className="rc-btn-ghost w-10 h-10 rounded-xl flex items-center justify-center shrink-0 cursor-pointer"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between xl:justify-end gap-2 shrink-0">
            <div className="px-3.5 py-2 rounded-full rc-surface-lowest flex items-center gap-2 font-mono text-xs">
              <span className="w-2 h-2 rounded-full bg-[var(--rc-gold-bright)]" />
              <span className="text-[var(--rc-text-muted)]">
                Total: <strong className="text-[var(--rc-gold)]">{total.toLocaleString()} items</strong>
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Table / Loading / Empty */}
      {!loading && items.length === 0 ? (
        <div className="rc-card-low p-12 text-center flex flex-col items-center justify-center space-y-3">
          <div className="w-14 h-14 rounded-2xl bg-[var(--rc-surface-high)] border border-[var(--rc-border)] flex items-center justify-center text-[var(--rc-gold-bright)]">
            <FolderOpen className="w-7 h-7" />
          </div>
          <h3 className="font-editorial text-xl font-medium text-[var(--rc-text)]">
            No matching files or links found.
          </h3>
          <p className="text-xs text-[var(--rc-text-muted)] max-w-md">
            {hasActiveFilters
              ? 'Try adjusting your search keywords, changing type or status selectors, or clearing the date interval.'
              : 'Uploaded files and shortened QR links will appear here once created.'}
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="rc-btn-gold px-4 py-2 rounded-xl text-xs cursor-pointer mt-1"
            >
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <div className="rc-card-low overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs sm:text-[13px]">
              <thead>
                <tr className="bg-[var(--rc-surface-high)] text-[var(--rc-text-muted)] rc-label-caps text-[10px] border-b border-[var(--rc-border)]">
                  <th className="py-3.5 pl-4 pr-2 w-10">
                    <input
                      type="checkbox"
                      aria-label="Select all items on page"
                      checked={allOnPageSelected}
                      onChange={toggleSelectAll}
                      className="w-4 h-4 rounded accent-[#D9A441] cursor-pointer"
                    />
                  </th>
                  <th className="py-3.5 px-3">ID</th>
                  <th className="py-3.5 px-3">
                    <button
                      type="button"
                      onClick={() => toggleSort('type')}
                      className="inline-flex items-center gap-1 hover:text-[var(--rc-text)] cursor-pointer uppercase"
                    >
                      Type
                      <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-3.5 px-3">Source</th>
                  <th className="py-3.5 px-3 min-w-[220px]">Name / Target</th>
                  <th className="py-3.5 px-3 text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort('size_bytes')}
                      className="inline-flex items-center justify-end gap-1 hover:text-[var(--rc-text)] cursor-pointer uppercase"
                    >
                      Size
                      <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-3.5 px-3 text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort('access_count')}
                      className="inline-flex items-center justify-end gap-1 hover:text-[var(--rc-text)] cursor-pointer uppercase"
                    >
                      Scans
                      <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-3.5 px-3">
                    <button
                      type="button"
                      onClick={() => toggleSort('created_at')}
                      className="inline-flex items-center gap-1 hover:text-[var(--rc-text)] cursor-pointer uppercase"
                    >
                      Upload Date
                      <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-3.5 px-3">Age / Expiry</th>
                  <th className="py-3.5 px-3 text-center">Protection</th>
                  <th className="py-3.5 px-3 text-center">
                    <button
                      type="button"
                      onClick={() => toggleSort('status')}
                      className="inline-flex items-center justify-center gap-1 hover:text-[var(--rc-text)] cursor-pointer uppercase"
                    >
                      Status
                      <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-3.5 pl-3 pr-4 text-right">Actions</th>
                </tr>
              </thead>

              <tbody className="divide-y divide-[var(--rc-border)]">
                {loading && items.length === 0 ? (
                  [1, 2, 3, 4, 5].map((n) => (
                    <tr key={n} className="animate-pulse">
                      <td colSpan={11} className="py-3 px-4">
                        <div className="h-6 bg-[var(--rc-surface-high)] rounded-lg w-full" />
                      </td>
                    </tr>
                  ))
                ) : (
                  items.map((item) => {
                  const shortUrl = `${API_BASE_URL}/f/${encodeURIComponent(item.id)}`;
                  const { label, Icon, tone } = getTypeMeta(item.type, item.source_tab);
                  const sourceLabel = formatSourceTabLabel(item.source_tab, item.type);
                  const ageDays = item.retention?.ageDays ?? computeClientAgeDays(item.created_at);
                  const daysLeft = item.retention?.daysLeft ?? null;
                  const isProtected = item.retention?.isProtected ?? ageDays < 7;
                  const isSelected = selectedIds.has(item.id);
                  return (
                    <tr
                      key={item.id}
                      onClick={() => setDrawerItem(item)}
                      className={`cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-[var(--rc-gold-soft)]/50'
                          : 'hover:bg-[var(--rc-surface-high)]/60'
                      }`}
                    >
                      <td className="py-3 pl-4 pr-2" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select item ${item.id}`}
                          checked={isSelected}
                          onChange={() => toggleOne(item.id)}
                          className="w-4 h-4 rounded accent-[#D9A441] cursor-pointer"
                        />
                      </td>
                      <td className="py-3 px-3 font-mono text-xs font-semibold text-[var(--rc-gold)] whitespace-nowrap">
                        {item.id}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--rc-text)]">
                          <Icon className={`w-4 h-4 shrink-0 ${tone}`} />
                          <span>{label}</span>
                        </span>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--rc-surface-high)] text-[11px] font-semibold text-[var(--rc-text)]">
                          {sourceLabel}
                        </span>
                      </td>
                      <td className="py-3 px-3 max-w-[260px]">
                        <div className="min-w-0" title={item.original_name || item.target_url || item.text_content || ''}>
                          <div className="font-medium text-[var(--rc-text)] truncate">
                            {item.original_name || item.target_url || item.text_content || '-'}
                          </div>
                          <div className="font-mono text-[11px] text-[var(--rc-text-muted)] truncate">
                            {shortUrl}
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-3 text-right whitespace-nowrap font-mono text-xs text-[var(--rc-text)]">
                        {item.size_bytes > 0 ? formatBytes(item.size_bytes) : '-'}
                      </td>
                      <td className="py-3 px-3 text-right whitespace-nowrap font-mono text-xs font-bold text-[var(--rc-gold)]">
                        {(item.access_count ?? 0).toLocaleString()}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap font-mono text-[11px] text-[var(--rc-text-muted)]">
                        {new Date(item.created_at).toLocaleDateString()}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap font-mono text-[11px]">
                        <div className="text-[var(--rc-text)]">{ageDays}d old</div>
                        <div className="text-[10px] text-[var(--rc-text-muted)]">
                          {daysLeft === null
                            ? 'Never expires'
                            : daysLeft === 0
                            ? 'Expired'
                            : `${daysLeft}d left`}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-center whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full font-mono text-[10px] font-bold uppercase tracking-wider ${
                            isProtected
                              ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                              : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          {isProtected ? 'Protected' : 'Eligible'}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-center whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full font-mono text-[10px] font-bold uppercase tracking-wider ${
                            item.status === 'active'
                              ? 'bg-[var(--rc-tertiary-soft)] text-[var(--rc-tertiary)]'
                              : item.status === 'blocked'
                              ? 'bg-rose-500/15 text-rose-600 dark:text-[#FFB4AB]'
                              : 'bg-[var(--rc-surface-high)] text-[var(--rc-text-muted)]'
                          }`}
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              item.status === 'active'
                                ? 'bg-current'
                                : item.status === 'blocked'
                                ? 'bg-rose-500 dark:bg-[#FFB4AB]'
                                : 'bg-[var(--rc-text-muted)]'
                            }`}
                          />
                          {item.status}
                        </span>
                      </td>
                      <td
                        className="py-3 pl-3 pr-4 text-right whitespace-nowrap space-x-1"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <a
                          href={shortUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="Open / Preview"
                          aria-label={`Preview item ${item.id}`}
                          className="rc-btn-ghost inline-flex items-center p-1.5 rounded-lg"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                        <button
                          type="button"
                          onClick={() => void handleCopyLink(item.id)}
                          title="Copy short URL"
                          aria-label={`Copy short URL for ${item.id}`}
                          className="rc-btn-ghost inline-flex items-center p-1.5 rounded-lg cursor-pointer"
                        >
                          {copiedId === item.id ? (
                            <Check className="w-3.5 h-3.5 text-emerald-500 dark:text-[#34D399]" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                        {item.status !== 'removed' && (
                          <button
                            type="button"
                            onClick={() => void handleToggleBlock(item.id, item.status)}
                            title={item.status === 'blocked' ? 'Unblock' : 'Block'}
                            className="rc-btn-ghost inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer"
                          >
                            <Ban className="w-3 h-3" />
                            {item.status === 'blocked' ? 'Unblock' : 'Block'}
                          </button>
                        )}
                        {item.status !== 'removed' && (
                          <button
                            type="button"
                            onClick={() => setConfirmState({ mode: 'single', id: item.id })}
                            title="Delete permanently"
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-[#FFB4AB] hover:bg-rose-500/20 text-[11px] font-semibold cursor-pointer transition"
                          >
                            <Trash2 className="w-3 h-3" />
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination Footer */}
          {total > pageSize && (
            <div className="px-4 py-3 bg-[var(--rc-surface-high)]/70 border-t border-[var(--rc-border)] flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--rc-text-muted)] font-mono">
              <span>
                Page <strong className="text-[var(--rc-text)]">{page}</strong> of{' '}
                <strong className="text-[var(--rc-text)]">{Math.ceil(total / pageSize)}</strong> ({total.toLocaleString()} items)
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={page <= 1 || loading}
                  onClick={() => setPage((p) => p - 1)}
                  className="rc-btn-ghost px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer"
                >
                  Prev
                </button>
                <button
                  type="button"
                  disabled={page * pageSize >= total || loading}
                  onClick={() => setPage((p) => p + 1)}
                  className="rc-btn-ghost px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Floating Bulk Action Bar */}
      {selectedIds.size > 0 && (
        <div
          role="region"
          aria-label="Bulk selection actions"
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 rounded-full px-5 py-2.5 bg-[var(--rc-surface-highest)]/95 backdrop-blur-xl border border-[var(--rc-gold-border)] shadow-2xl flex flex-wrap items-center gap-3 text-xs"
        >
          <div className="flex items-center gap-2 pr-3 border-r border-[var(--rc-border-strong)]">
            <span className="w-2 h-2 rounded-full bg-[var(--rc-gold-bright)] animate-pulse" />
            <span className="font-semibold text-[var(--rc-text)]">
              <strong>{selectedIds.size}</strong> selected
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={bulkBlocking}
              onClick={() => void handleBulkBlock()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[var(--rc-surface)] hover:bg-[var(--rc-surface-low)] text-[var(--rc-text)] border border-[var(--rc-border)] font-semibold cursor-pointer disabled:opacity-50"
            >
              <Lock className="w-3.5 h-3.5 text-[var(--rc-tertiary)]" />
              {bulkBlocking ? 'Blocking...' : 'Block'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmState({ mode: 'bulk', ids: Array.from(selectedIds) })}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-rose-600 hover:bg-rose-700 text-white font-bold cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Delete Selected
            </button>
            <button
              type="button"
              onClick={handleExportSelectedCsv}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[var(--rc-surface)] hover:bg-[var(--rc-surface-low)] text-[var(--rc-text)] border border-[var(--rc-border)] font-semibold cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-[var(--rc-gold)]" />
              Export
            </button>
          </div>
          <button
            type="button"
            onClick={() => setSelectedIds(new Set())}
            aria-label="Clear selection"
            title="Clear selection"
            className="p-1 rounded-full text-[var(--rc-text-muted)] hover:text-[var(--rc-text)] hover:bg-[var(--rc-surface)] transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Right Glass Slide-Over QR & Asset Inspection Drawer */}
      {drawerItem && (
        <>
          <div
            className="fixed inset-0 z-[90] bg-[#050B1A]/60 backdrop-blur-sm"
            onClick={() => setDrawerItem(null)}
          />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label={`Inspect file ${drawerItem.id}`}
            className="rc-drawer fixed top-0 right-0 bottom-0 z-[100] w-full sm:w-[440px] flex flex-col justify-between overflow-y-auto"
          >
            {/* Header */}
            <div className="p-5 bg-[var(--rc-surface-high)]/75 border-b border-[var(--rc-border)] flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[var(--rc-gold-soft)] border border-[var(--rc-gold-border)] text-[var(--rc-gold)] flex items-center justify-center shrink-0">
                  {(() => {
                    const { Icon } = getTypeMeta(drawerItem.type);
                    return <Icon className="w-5 h-5" />;
                  })()}
                </div>
                <div className="min-w-0">
                  <span className="rc-label-caps text-[10px] text-[var(--rc-gold)] block">
                    File &amp; QR Record
                  </span>
                  <h3 className="font-editorial text-xl font-semibold text-[var(--rc-text)] truncate">
                    {drawerItem.id}
                  </h3>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDrawerItem(null)}
                aria-label="Close inspection drawer"
                className="p-2 rounded-lg text-[var(--rc-text-muted)] hover:text-[var(--rc-text)] hover:bg-[var(--rc-surface)] transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Body */}
            <div className="p-5 flex-1 space-y-4">
              {/* Short Link Card */}
              <div className="p-4 rounded-xl bg-[var(--rc-surface-lowest)] border border-[var(--rc-border)] space-y-2">
                <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)] block">
                  Active Redirect URL
                </span>
                <div className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-[var(--rc-surface-high)] font-mono text-xs">
                  <span className="truncate text-[var(--rc-gold)]">
                    {API_BASE_URL}/f/{encodeURIComponent(drawerItem.id)}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyLink(drawerItem.id)}
                    title="Copy redirect URL"
                    className="p-1.5 rounded-md hover:bg-[var(--rc-surface-highest)] text-[var(--rc-text)] transition cursor-pointer shrink-0"
                  >
                    {copiedId === drawerItem.id ? (
                      <Check className="w-4 h-4 text-emerald-500 dark:text-[#34D399]" />
                    ) : (
                      <Copy className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              {/* Vector QR Preview & Downloads */}
              <div className="p-4 rounded-xl bg-[var(--rc-surface)] border border-[var(--rc-border)] flex flex-col items-center text-center space-y-3">
                <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)] inline-flex items-center gap-1.5">
                  <QrCode className="w-3.5 h-3.5 text-[var(--rc-gold-bright)]" />
                  Vector QR Code Symbol
                </span>
                {drawerQrVector ? (
                  <div className="p-3 rounded-xl bg-white border border-slate-200 shadow-inner">
                    <svg
                      className="w-40 h-40"
                      viewBox={`0 0 ${drawerQrVector.totalModules} ${drawerQrVector.totalModules}`}
                      shapeRendering="crispEdges"
                      aria-label={`QR code for ${drawerItem.id}`}
                    >
                      <rect
                        width={drawerQrVector.totalModules}
                        height={drawerQrVector.totalModules}
                        fill="#FFFFFF"
                      />
                      <path d={drawerQrVector.pathData} fill="#0A1832" />
                    </svg>
                  </div>
                ) : (
                  <div className="w-40 h-40 rounded-xl bg-[var(--rc-surface-high)] flex items-center justify-center text-xs text-[var(--rc-text-muted)]">
                    QR Preview Unavailable
                  </div>
                )}
                <div className="grid grid-cols-2 gap-2 w-full">
                  <button
                    type="button"
                    disabled={!drawerQrVector}
                    onClick={handleDownloadDrawerSvg}
                    className="rc-btn-ghost py-2 px-3 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5 text-[var(--rc-gold)]" />
                    SVG Vector
                  </button>
                  <button
                    type="button"
                    disabled={!drawerQrVector || downloadingPng}
                    onClick={handleDownloadDrawerPng}
                    className="rc-btn-ghost py-2 px-3 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <ImageIcon className="w-3.5 h-3.5 text-[var(--rc-gold)]" />
                    {downloadingPng ? 'Rendering...' : 'High-Res PNG'}
                  </button>
                </div>
              </div>

              {/* Asset Attributes */}
              <div className="p-4 rounded-xl bg-[var(--rc-surface-lowest)] border border-[var(--rc-border)] space-y-3">
                <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)] block">
                  Asset Attributes
                </span>
                <div className="space-y-2 text-xs">
                  <div>
                    <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)] block">
                      Name / Destination
                    </span>
                    <span className="font-medium text-[var(--rc-text)] break-all">
                      {drawerItem.original_name || drawerItem.target_url || '-'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <div>
                      <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)] block">
                        File Size
                      </span>
                      <span className="font-mono text-[var(--rc-text)]">
                        {drawerItem.size_bytes > 0 ? formatBytes(drawerItem.size_bytes) : 'N/A (Link)'}
                      </span>
                    </div>
                    <div>
                      <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)] block">
                        Total Scans
                      </span>
                      <span className="font-mono font-bold text-[var(--rc-gold)]">
                        {(drawerItem.access_count ?? 0).toLocaleString()}
                      </span>
                    </div>
                    <div>
                      <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)] block">
                        MIME Type
                      </span>
                      <span className="font-mono text-[var(--rc-text)] truncate block">
                        {drawerItem.mime_type || 'text/uri-list'}
                      </span>
                    </div>
                    <div>
                      <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)] block">
                        Status
                      </span>
                      <span className="font-mono uppercase text-[var(--rc-text)]">
                        {drawerItem.status}
                      </span>
                    </div>
                    <div>
                      <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)] block">
                        Created
                      </span>
                      <span className="font-mono text-[var(--rc-text-muted)]">
                        {new Date(drawerItem.created_at).toLocaleString()}
                      </span>
                    </div>
                    <div>
                      <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)] block">
                        Last Scan
                      </span>
                      <span className="font-mono text-[var(--rc-gold)]">
                        {drawerItem.last_accessed_at
                          ? new Date(drawerItem.last_accessed_at).toLocaleString()
                          : 'Never scanned'}
                      </span>
                    </div>
                  </div>
                  {drawerItem.removed_reason && (
                    <div className="pt-1">
                      <span className="rc-label-caps text-[10px] text-rose-500 block">
                        Removal / Block Reason
                      </span>
                      <span className="font-mono text-xs text-rose-500 dark:text-[#FFB4AB]">
                        {drawerItem.removed_reason}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Footer Actions */}
            <div className="p-4 bg-[var(--rc-surface-high)] border-t border-[var(--rc-border)] flex items-center gap-2">
              <a
                href={`${API_BASE_URL}/f/${encodeURIComponent(drawerItem.id)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="rc-btn-gold flex-1 py-2.5 px-3 rounded-xl text-xs font-bold text-center inline-flex items-center justify-center gap-1.5"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Open
              </a>
              {drawerItem.status !== 'removed' && (
                <button
                  type="button"
                  onClick={() => void handleToggleBlock(drawerItem.id, drawerItem.status)}
                  className="rc-btn-ghost py-2.5 px-4 rounded-xl text-xs font-semibold cursor-pointer"
                >
                  {drawerItem.status === 'blocked' ? 'Unblock' : 'Block'}
                </button>
              )}
              {drawerItem.status !== 'removed' && (
                <button
                  type="button"
                  onClick={() => setConfirmState({ mode: 'single', id: drawerItem.id })}
                  className="py-2.5 px-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer transition"
                >
                  Delete
                </button>
              )}
            </div>
          </aside>
        </>
      )}

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={
          confirmState?.mode === 'bulk'
            ? `Delete ${confirmState.ids.length} Selected Item(s)?`
            : `Delete Item ${confirmState?.id ?? ''}?`
        }
        description={
          confirmDialogDetails?.description ??
          'This permanently removes the file from R2 storage (if applicable) and disables the QR short link. This action cannot be undone.'
        }
        warningText={confirmDialogDetails?.warningText}
        confirmLabel="Delete Permanently"
        requireWord={confirmState?.mode === 'bulk' && confirmState.ids.length > 1 ? 'DELETE' : undefined}
        loading={deleting}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setConfirmState(null)}
      />
    </div>
  );
}
