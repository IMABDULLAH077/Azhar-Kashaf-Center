import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, Flag } from 'lucide-react';
import { submitAbuseReport } from '../lib/api';

export function ReportPage() {
  const [idOrUrl, setIdOrUrl] = useState('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    setSubmitting(true);
    try {
      const msg = await submitAbuseReport(idOrUrl, reason);
      setSuccess(msg);
      setIdOrUrl('');
      setReason('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send report.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="max-w-xl mx-auto px-4 sm:px-6 py-10">
      <Link
        to="/"
        className="inline-flex items-center gap-1.5 text-sm font-semibold ck-text-muted hover:text-[var(--ck-text)] mb-6 transition-colors"
      >
        <ArrowLeft className="w-4 h-4" />
        Back to QR Generator
      </Link>

      <div className="ck-card p-6 sm:p-8">
        <div className="flex items-center gap-3.5 mb-6 pb-4 border-b ck-border-hairline">
          <div className="w-11 h-11 rounded-xl ck-gold-tint flex items-center justify-center shrink-0">
            <Flag className="w-5 h-5" />
          </div>
          <div>
            <h1 className="font-display text-xl font-extrabold ck-text-main">
              Report Abuse or Unsafe Link
            </h1>
            <p className="text-xs ck-text-muted mt-0.5">
              Help keep Azhar Kashaf Center safe by flagging suspicious QR links.
            </p>
          </div>
        </div>

        {success && (
          <div className="mb-4 flex items-center gap-2 bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 rounded-xl p-3 text-sm">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{success}</span>
          </div>
        )}

        {error && (
          <div className="mb-4 bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 rounded-xl p-3 text-sm">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold ck-text-muted mb-1.5">
              Short QR Link or ID
            </label>
            <input
              type="text"
              required
              value={idOrUrl}
              onChange={(e) => setIdOrUrl(e.target.value)}
              placeholder="https://.../f/AbC123xY or AbC123xY"
              className="ck-input w-full h-11 px-3.5 text-sm"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold ck-text-muted mb-1.5">
              Reason for Reporting
            </label>
            <textarea
              required
              minLength={5}
              maxLength={500}
              rows={4}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Describe the issue (e.g., phishing link, malware, unauthorized content)..."
              className="ck-input w-full px-3.5 py-2.5 text-sm resize-y"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="ck-btn-primary w-full h-12 px-4 rounded-[14px] font-bold text-sm cursor-pointer disabled:opacity-60"
          >
            {submitting ? 'Submitting Report...' : 'Submit Report'}
          </button>
        </form>
      </div>
    </main>
  );
}
