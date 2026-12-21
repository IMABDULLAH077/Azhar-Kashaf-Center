import { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  loading?: boolean;
  requireWord?: string;
  warningText?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Accessible confirmation modal for destructive actions, with optional type-to-confirm safety gate. */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = true,
  loading = false,
  requireWord,
  warningText,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const [typedWord, setTypedWord] = useState('');

  useEffect(() => {
    if (!open) {
      setTypedWord('');
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loading) {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, loading, onCancel]);

  if (!open) return null;

  const expected = requireWord?.trim().toUpperCase();
  const wordSatisfied = !expected || typedWord.trim().toUpperCase() === expected;

  return (
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-[#050B1A]/75 backdrop-blur-md p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      onClick={() => {
        if (!loading) onCancel();
      }}
    >
      <div
        className="w-full max-w-md rounded-[18px] p-6 space-y-4 bg-[var(--rc-surface-low,var(--ck-surface))] border border-[var(--rc-border-strong,var(--ck-border))] shadow-[var(--rc-shadow-elevated,var(--ck-shadow-elevated))]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${
                danger
                  ? 'bg-rose-500/15 text-rose-600 dark:text-[#ffb4ab] border border-rose-500/30'
                  : 'ck-gold-tint'
              }`}
            >
              <AlertTriangle className="w-5 h-5" />
            </div>
            <h3
              id="confirm-dialog-title"
              className="font-editorial text-lg font-semibold text-[var(--rc-text,var(--ck-text))] leading-snug"
            >
              {title}
            </h3>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={onCancel}
            aria-label="Close confirmation dialog"
            className="p-1.5 text-[var(--rc-text-muted,var(--ck-text-muted))] hover:text-[var(--rc-text,var(--ck-text))] rounded-lg hover:bg-[var(--rc-surface-high,var(--ck-surface-2))] transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs sm:text-[13px] text-[var(--rc-text-muted,var(--ck-text-muted))] leading-relaxed whitespace-pre-line">
          {description}
        </p>

        {warningText && (
          <div className="rounded-xl px-3.5 py-2.5 text-xs font-medium bg-amber-500/12 text-amber-800 dark:text-amber-300 border border-amber-500/30 leading-relaxed">
            {warningText}
          </div>
        )}

        {expected && (
          <div className="space-y-1.5 pt-1">
            <label
              htmlFor="confirm-dialog-word"
              className="block rc-label-caps text-[var(--rc-text-muted,var(--ck-text-muted))]"
            >
              Type <span className="font-mono text-rose-500 dark:text-[#ffb4ab]">{expected}</span> to confirm
            </label>
            <input
              id="confirm-dialog-word"
              type="text"
              autoComplete="off"
              value={typedWord}
              onChange={(e) => setTypedWord(e.target.value)}
              placeholder={expected}
              className="rc-input w-full h-10 px-3 text-sm font-mono uppercase tracking-wider"
            />
          </div>
        )}

        <div className="flex items-center justify-end gap-2.5 pt-2">
          <button
            type="button"
            autoFocus
            disabled={loading}
            onClick={onCancel}
            className="rc-btn-ghost px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={loading || !wordSatisfied}
            onClick={onConfirm}
            className={`px-4 py-2 rounded-xl text-xs font-bold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition ${
              danger
                ? 'bg-rose-600 hover:bg-rose-700 text-white shadow-md shadow-rose-900/20'
                : 'rc-btn-gold'
            }`}
          >
            {loading ? 'Working...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
