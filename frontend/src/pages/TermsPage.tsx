import { Link } from 'react-router-dom';
import { ArrowLeft, Shield } from 'lucide-react';

export function TermsPage() {
  return (
    <main className="max-w-3xl mx-auto px-4 sm:px-6 py-10">
      <Link
        to="/"
        className="inline-flex items-center gap-1.5 text-sm font-semibold ck-text-muted hover:text-[var(--ck-text)] mb-6 transition-colors"
      >
        <ArrowLeft className="w-4 h-4" />
        Back to QR Generator
      </Link>

      <div className="ck-card p-6 sm:p-8 space-y-6">
        <div className="flex items-center gap-3.5 pb-4 border-b ck-border-hairline">
          <div className="w-11 h-11 rounded-xl ck-gold-tint flex items-center justify-center shrink-0">
            <Shield className="w-5 h-5" />
          </div>
          <div>
            <h1 className="font-display text-2xl font-extrabold ck-text-main">
              Terms &amp; Privacy Notice
            </h1>
            <p className="font-mono text-xs ck-text-muted">
              Azhar Kashaf Center &mdash; QR Code Service
            </p>
          </div>
        </div>

        <section className="space-y-2 text-sm ck-text-muted leading-relaxed">
          <h2 className="font-display text-base font-bold ck-text-main">1. Public Short Links</h2>
          <p>
            Every file or link receives a cryptographically random short ID. Anyone who has the short
            link or scans the QR code can access the file. Never upload confidential, sensitive, or
            legally restricted material.
          </p>
        </section>

        <section className="space-y-2 text-sm ck-text-muted leading-relaxed">
          <h2 className="font-display text-base font-bold ck-text-main">
            2. Storage Retention &amp; Auto-Cleanup
          </h2>
          <p>
            Files are kept as long as storage space is available. When free storage reaches capacity
            (80% of 10 GB), the oldest uploaded files are removed automatically first (regardless of
            file type) until storage returns to a safe level (70%). Link-only QR codes do not consume
            file storage.
          </p>
        </section>

        <section className="space-y-2 text-sm ck-text-muted leading-relaxed">
          <h2 className="font-display text-base font-bold ck-text-main">
            3. Prohibited Content &amp; Abuse
          </h2>
          <p>
            Uploading malware, phishing links, executable scripts, copyrighted material without rights,
            or illegal content is strictly prohibited. The administrator may block or remove any
            reported item at any time.
          </p>
        </section>
      </div>
    </main>
  );
}
