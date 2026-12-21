import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  Play,
  Save,
  Settings,
  Shield,
} from 'lucide-react';
import {
  adminApi,
  isAdminUnauthorizedError,
  type AdminStatsResponse,
  type CleanupPreviewResponse,
} from '../lib/api';
import { formatBytes } from '../lib/fileCheck';
import { ConfirmDialog } from './ConfirmDialog';

interface AdminCleanupSettingsSectionProps {
  stats: AdminStatsResponse | null;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
  onChanged: () => void;
  onSessionExpired: () => void;
}

function formatItemAge(createdAt: number): string {
  const days = Math.max(0, Math.floor((Date.now() - createdAt) / (24 * 60 * 60 * 1000)));
  return `${days}d`;
}

/** Cleanup thresholds, live capacity meter, fixed retention policy summary, and dry-run preview. */
export function AdminCleanupSettingsSection({
  stats,
  onNotice,
  onError,
  onChanged,
  onSessionExpired,
}: AdminCleanupSettingsSectionProps) {
  const [triggerPct, setTriggerPct] = useState(stats?.triggerPct ?? 80);
  const [targetPct, setTargetPct] = useState(stats?.targetPct ?? 70);
  const [hydrated, setHydrated] = useState(Boolean(stats));

  const [saving, setSaving] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [preview, setPreview] = useState<CleanupPreviewResponse | null>(null);
  const [confirmRunOpen, setConfirmRunOpen] = useState(false);
  const [runningCleanup, setRunningCleanup] = useState(false);

  // Hydrate form state once when initial stats arrive without clobbering unsaved edits on auto-refresh
  useEffect(() => {
    if (!stats || hydrated) return;
    setTriggerPct(stats.triggerPct);
    setTargetPct(stats.targetPct);
    setHydrated(true);
  }, [stats, hydrated]);

  const savedSnapshot = {
    triggerPct: stats?.triggerPct ?? 80,
    targetPct: stats?.targetPct ?? 70,
  };

  const hasUnsaved = Boolean(stats) && (
    triggerPct !== savedSnapshot.triggerPct ||
    targetPct !== savedSnapshot.targetPct
  );

  const thresholdInvalid =
    !Number.isFinite(triggerPct) ||
    !Number.isFinite(targetPct) ||
    triggerPct < 50 ||
    triggerPct > 90 ||
    targetPct < 30 ||
    targetPct > 85 ||
    targetPct > triggerPct - 5;

  const saveRules = async () => {
    onError(null);
    onNotice(null);
    setSaving(true);
    try {
      await adminApi.updateSettings({
        triggerPct,
        targetPct,
      });
      onNotice('Cleanup thresholds saved.');
      setPreview(null);
      onChanged();
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Could not update settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveRules();
  };

  const handleDiscard = () => {
    setTriggerPct(savedSnapshot.triggerPct);
    setTargetPct(savedSnapshot.targetPct);
  };

  const handleDryRunPreview = async () => {
    onError(null);
    setPreviewLoading(true);
    try {
      const res = await adminApi.cleanupPreview();
      setPreview(res);
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Failed to run dry-run preview.');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleRunCleanup = async () => {
    setRunningCleanup(true);
    onError(null);
    onNotice(null);
    try {
      const res = await adminApi.runCleanup();
      setConfirmRunOpen(false);
      setPreview(null);
      const skippedCount = res.skippedProtectedCount ?? 0;
      const skippedNote =
        skippedCount > 0 ? ` ${skippedCount} protected item(s) skipped.` : '';
      onNotice(
        `Cleanup finished: ${res.filesDeleted} file(s) removed, ${formatBytes(res.bytesFreed)} freed.${skippedNote}`
      );
      onChanged();
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Cleanup failed.');
    } finally {
      setRunningCleanup(false);
    }
  };

  const usedPct = Math.min(100, Math.max(0, stats?.percentUsed ?? 0));
  const clampedTarget = Math.min(95, Math.max(5, Number.isFinite(targetPct) ? targetPct : 70));
  const clampedTrigger = Math.min(95, Math.max(5, Number.isFinite(triggerPct) ? triggerPct : 80));

  return (
    <div className="space-y-6 pb-14">
      {/* Executive Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="font-mono text-[11px] uppercase tracking-widest text-[var(--rc-gold)]">
              Storage Controller
            </span>
            <span className="text-[var(--rc-text-muted)] opacity-50">/</span>
            <span className="font-mono text-[11px] text-[var(--rc-text-muted)]">
              Automated Eviction Engine
            </span>
          </div>
          <h2 className="font-editorial text-2xl sm:text-[32px] font-medium text-[var(--rc-text)] tracking-tight">
            Cleanup Settings
          </h2>
        </div>

        <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[var(--rc-surface-low)] border border-[var(--rc-border)] self-start md:self-auto font-mono text-xs text-[var(--rc-text-muted)]">
          <span className="w-2 h-2 rounded-full bg-[var(--rc-gold-bright)] animate-pulse" />
          <span>
            Dry-Run Safe Engine: <strong className="text-[var(--rc-text)]">Active</strong>
          </span>
        </div>
      </div>

      {/* Main Dual Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* LEFT TILE: Auto-Cleanup & Retention Rules */}
        <form
          onSubmit={handleSave}
          className="lg:col-span-5 rc-card-low p-6 space-y-5 relative overflow-hidden"
        >
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-[var(--rc-surface-high)] border border-[var(--rc-border)] flex items-center justify-center text-[var(--rc-gold)] shrink-0">
              <Settings className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-semibold text-[var(--rc-text)]">
                Auto-Cleanup &amp; Retention Rules
              </h3>
              <p className="text-xs text-[var(--rc-text-muted)]">
                Manage R2/D1 thresholds and lifecycle purge triggers.
              </p>
            </div>
          </div>

          {/* Live Storage Capacity Meter */}
          <div className="rounded-xl p-4 bg-[var(--rc-surface)] border border-[var(--rc-border)] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)]">
                Live Storage Capacity
              </span>
              <span className="font-mono text-xs font-semibold text-[var(--rc-gold)]">
                {stats ? `${formatBytes(stats.totalBytes)} / ${formatBytes(stats.limitBytes)}` : 'Loading...'}{' '}
                <span className="text-[var(--rc-text-muted)] font-normal">
                  ({usedPct.toFixed(2)}%)
                </span>
              </span>
            </div>

            <div className="relative w-full h-5 rounded-full bg-[var(--rc-surface-highest)] overflow-hidden">
              <div
                className="absolute top-0 bottom-0 left-0 bg-[var(--rc-tertiary)] rounded-full transition-all duration-300"
                style={{ width: `${Math.max(usedPct > 0 ? 1.5 : 0, usedPct)}%` }}
              />
              <div
                className="absolute top-0 bottom-0 w-1 bg-[var(--rc-gold-bright)] opacity-75 z-10 transition-all duration-300"
                style={{ left: `${clampedTarget}%` }}
                title={`Target: ${clampedTarget}%`}
              />
              <div
                className="absolute top-0 bottom-0 w-1 bg-[var(--rc-gold)] z-10 shadow-[0_0_8px_rgba(255,214,130,0.85)] transition-all duration-300"
                style={{ left: `${clampedTrigger}%` }}
                title={`Trigger: ${clampedTrigger}%`}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-[var(--rc-text-muted)]">
              <span>Current Used: {usedPct.toFixed(2)}%</span>
              <div className="flex items-center gap-3">
                <span>
                  Target: <strong className="text-[var(--rc-text)]">{targetPct}%</strong>
                </span>
                <span>
                  Trigger: <strong className="text-[var(--rc-gold)]">{triggerPct}%</strong>
                </span>
              </div>
            </div>
          </div>

          {/* Threshold Inputs */}
          <div className="space-y-3.5">
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="trigger-pct-input" className="text-xs font-semibold text-[var(--rc-text)]">
                  Trigger Threshold (%)
                </label>
                <span className="font-mono text-[11px] text-[var(--rc-text-muted)]">
                  Range: 50% – 90%
                </span>
              </div>
              <div className="relative">
                <input
                  id="trigger-pct-input"
                  type="number"
                  min={50}
                  max={90}
                  value={triggerPct}
                  onChange={(e) => setTriggerPct(Number(e.target.value))}
                  className="rc-input w-full h-10 pl-3 pr-8 text-sm font-mono"
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 font-mono text-xs text-[var(--rc-text-muted)]">
                  %
                </span>
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="target-pct-input" className="text-xs font-semibold text-[var(--rc-text)]">
                  Target After Cleanup (%)
                </label>
                <span className="font-mono text-[11px] text-[var(--rc-text-muted)]">
                  Must be &ge; 5% below trigger
                </span>
              </div>
              <div className="relative">
                <input
                  id="target-pct-input"
                  type="number"
                  min={30}
                  max={85}
                  value={targetPct}
                  onChange={(e) => setTargetPct(Number(e.target.value))}
                  className="rc-input w-full h-10 pl-3 pr-8 text-sm font-mono"
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 font-mono text-xs text-[var(--rc-text-muted)]">
                  %
                </span>
              </div>
              {thresholdInvalid && (
                <p className="flex items-center gap-1.5 text-xs text-rose-600 dark:text-[#FFB4AB] pt-1">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>Target must be 30–85%, trigger 50–90%, and target at least 5% below trigger.</span>
                </p>
              )}
            </div>
          </div>

          <div className="border-t border-[var(--rc-border)] pt-4 space-y-3">
            <div>
              <h4 className="text-xs font-bold text-[var(--rc-text)]">
                Fixed Retention Policy (Configured on Server)
              </h4>
              <p className="text-[11px] text-[var(--rc-text-muted)] mt-0.5">
                Daily Cron auto-expires items past their maximum window; storage cleanup only removes eligible items past their minimum.
              </p>
            </div>

            <div className="space-y-2 text-xs">
              <div className="p-2.5 rounded-xl bg-[var(--rc-surface)] border border-[var(--rc-border)] flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--rc-text)]">Overall &amp; Text</span>
                <span className="font-mono text-[11px] text-emerald-600 dark:text-emerald-400">
                  90–180 days (3–6 months)
                </span>
              </div>
              <div className="p-2.5 rounded-xl bg-[var(--rc-surface)] border border-[var(--rc-border)] flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--rc-text)]">Link, Image, Document &amp; Edited QR</span>
                <span className="font-mono text-[11px] text-sky-600 dark:text-sky-400">
                  7–15 days
                </span>
              </div>
              <div className="p-2.5 rounded-xl bg-[var(--rc-surface)] border border-[var(--rc-border)] flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--rc-text)]">Older uploads (legacy)</span>
                <span className="font-mono text-[11px] text-[var(--rc-text-muted)]">
                  Cleanup after 7d · No auto-expiry
                </span>
              </div>
            </div>
          </div>

          <button
            type="submit"
            disabled={saving || thresholdInvalid}
            className="rc-btn-gold w-full h-11 px-5 rounded-xl text-sm inline-flex items-center justify-center gap-2 cursor-pointer"
          >
            <Save className="w-4 h-4" />
            {saving ? 'Saving...' : 'Save Cleanup Settings'}
          </button>
        </form>

        {/* RIGHT TILE: Dry-Run Cleanup Preview */}
        <div className="lg:col-span-7 rc-card-low p-6 space-y-5 min-h-[520px] flex flex-col">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-[var(--rc-gold-bright)]" />
                <h3 className="text-sm sm:text-base font-semibold text-[var(--rc-text)]">
                  Dry-Run Cleanup Preview
                </h3>
              </div>
              <p className="text-xs text-[var(--rc-text-muted)] mt-1">
                See which items match retention rules or FIFO thresholds before deleting anything.
              </p>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={previewLoading}
                onClick={() => void handleDryRunPreview()}
                className="rc-btn-ghost h-10 px-4 rounded-xl inline-flex items-center gap-1.5 text-xs font-bold cursor-pointer"
              >
                <Eye className="w-3.5 h-3.5 text-[var(--rc-gold)]" />
                {previewLoading ? 'Scanning...' : 'Preview Cleanup'}
              </button>
              <button
                type="button"
                disabled={runningCleanup}
                onClick={() => setConfirmRunOpen(true)}
                className="rc-btn-gold h-10 px-4 rounded-xl inline-flex items-center gap-1.5 text-xs font-bold cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                Run Now
              </button>
            </div>
          </div>

          {!preview ? (
            <div className="flex-1 flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--rc-border-strong)] bg-[var(--rc-surface)]/60 p-8 text-center space-y-3">
              <div className="w-14 h-14 rounded-2xl bg-[var(--rc-surface-high)] border border-[var(--rc-border)] flex items-center justify-center text-[var(--rc-gold)]">
                <Eye className="w-7 h-7" />
              </div>
              <h4 className="text-sm font-semibold text-[var(--rc-text)]">Safe Simulation Ready</h4>
              <p className="text-xs text-[var(--rc-text-muted)] max-w-md leading-relaxed">
                Click <strong className="text-[var(--rc-text)]">Preview Cleanup</strong> to simulate
                retention and FIFO cleanup safely without touching R2 or D1.
              </p>
              <button
                type="button"
                disabled={previewLoading}
                onClick={() => void handleDryRunPreview()}
                className="rc-btn-ghost px-4 py-2 rounded-xl text-xs font-semibold text-[var(--rc-gold)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                {previewLoading ? 'Scanning...' : 'Launch Dry-Run Test'}
              </button>
            </div>
          ) : (
            <div className="flex-1 flex flex-col space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3.5 rounded-xl bg-[var(--rc-surface)] border border-[var(--rc-border)] flex items-center justify-between gap-2">
                  <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)]">
                    Would Delete
                  </span>
                  <span className="font-mono text-sm font-bold text-rose-600 dark:text-[#FFB4AB]">
                    {preview.totalFilesToDelete} item(s)
                  </span>
                </div>
                <div className="p-3.5 rounded-xl bg-[var(--rc-surface)] border border-[var(--rc-border)] flex items-center justify-between gap-2">
                  <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)]">
                    Space Reclaimed
                  </span>
                  <span className="font-mono text-sm font-bold text-emerald-600 dark:text-[#34D399]">
                    {formatBytes(preview.totalBytesToFree)}
                  </span>
                </div>
                <div className="p-3.5 rounded-xl bg-[var(--rc-surface)] border border-[var(--rc-border)] flex items-center justify-between gap-2">
                  <span className="rc-label-caps text-[10px] text-[var(--rc-text-muted)]">
                    Projected Usage
                  </span>
                  <span className="font-mono text-sm font-bold text-[var(--rc-text)]">
                    {formatBytes(preview.projectedTotalAfter)}
                  </span>
                </div>
              </div>

              {preview.items.length === 0 ? (
                <div className="rounded-xl p-4 bg-emerald-500/12 border border-emerald-500/25 text-emerald-700 dark:text-[#34D399] font-medium flex items-center gap-2.5">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>
                    No items would be deleted right now — storage is within limits and no retention rules expired.
                  </span>
                </div>
              ) : (
                <div className="flex-1 overflow-x-auto rounded-xl bg-[var(--rc-surface)] border border-[var(--rc-border)]">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-[var(--rc-surface-high)] text-[var(--rc-text-muted)] rc-label-caps text-[10px] border-b border-[var(--rc-border)]">
                        <th className="py-2.5 px-3">ID</th>
                        <th className="py-2.5 px-3">Name / Target</th>
                        <th className="py-2.5 px-3">Type</th>
                        <th className="py-2.5 px-3">Age</th>
                        <th className="py-2.5 px-3 text-right">Size</th>
                        <th className="py-2.5 px-3 text-center">Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--rc-border)]">
                      {preview.items.map((item) => (
                        <tr key={item.id} className="hover:bg-[var(--rc-surface-high)]/50">
                          <td className="py-2.5 px-3 font-mono font-semibold text-[var(--rc-gold)] whitespace-nowrap">
                            {item.id}
                          </td>
                          <td
                            className="py-2.5 px-3 text-[var(--rc-text)] truncate max-w-[180px]"
                            title={item.original_name || item.target_url || item.type}
                          >
                            {item.original_name || item.target_url || item.type}
                          </td>
                          <td className="py-2.5 px-3 capitalize text-[var(--rc-text-muted)]">
                            {item.type}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-[var(--rc-text-muted)]">
                            {formatItemAge(item.created_at)}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-right text-[var(--rc-text)] whitespace-nowrap">
                            {item.size_bytes > 0 ? formatBytes(item.size_bytes) : 'Link'}
                          </td>
                          <td className="py-2.5 px-3 text-center">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-full font-mono text-[10px] font-semibold ${
                                item.reason === 'retention_rule'
                                  ? 'bg-[var(--rc-gold-soft)] text-[var(--rc-gold)]'
                                  : 'bg-[var(--rc-surface-high)] text-[var(--rc-text-variant)]'
                              }`}
                            >
                              {item.reason === 'retention_rule' ? 'Retention' : 'FIFO'}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="flex items-center justify-between text-[11px] font-mono text-[var(--rc-text-muted)] pt-1">
                <span>Matched {preview.items.length} entity candidate(s)</span>
                <span className="inline-flex items-center gap-1 text-[var(--rc-gold)]">
                  <Shield className="w-3.5 h-3.5" />
                  Verified against D1 indexes
                </span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Sticky Unsaved Changes Bar */}
      {hasUnsaved && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 rounded-full px-5 py-2.5 bg-[var(--rc-surface-highest)]/95 backdrop-blur-xl border border-[var(--rc-gold-border)] shadow-2xl flex flex-wrap items-center gap-4 text-xs">
          <span className="font-medium text-[var(--rc-text)]">
            You have unsaved changes in retention policies.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleDiscard}
              className="rc-btn-ghost px-3 py-1 rounded-full text-xs font-semibold cursor-pointer"
            >
              Discard
            </button>
            <button
              type="button"
              disabled={saving || thresholdInvalid}
              onClick={() => void saveRules()}
              className="rc-btn-gold px-4 py-1.5 rounded-full text-xs cursor-pointer"
            >
              {saving ? 'Saving...' : 'Save Cleanup Settings'}
            </button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmRunOpen}
        title="Run Storage Cleanup Now?"
        description={
          preview
            ? `This will run cleanup immediately (${preview.totalFilesToDelete} item(s) matched in preview, freeing ${formatBytes(preview.totalBytesToFree)} if above target).`
            : 'This will immediately run storage cleanup down to your configured target percentage. Oldest files will be permanently deleted from R2.'
        }
        confirmLabel="Run Cleanup"
        requireWord="CONFIRM"
        loading={runningCleanup}
        onConfirm={() => void handleRunCleanup()}
        onCancel={() => setConfirmRunOpen(false)}
      />
    </div>
  );
}
