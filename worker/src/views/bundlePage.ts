import { escapeHtml } from './statusPages';

export interface BundlePageFileItem {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  type: 'image' | 'document';
}

function formatBytesServer(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, i);
  return `${val >= 10 || i === 0 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
}

function getFileBadge(name: string, mime: string, type: 'image' | 'document'): string {
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : '';
  if (ext && /^[A-Z0-9]{2,5}$/.test(ext)) return ext;
  if (mime === 'application/pdf') return 'PDF';
  return type === 'image' ? 'IMG' : 'DOC';
}

const DOC_ICON_SVG = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`;

export function renderBundlePageHtml(params: {
  bundleId: string;
  files: BundlePageFileItem[];
  totalBytes: number;
  createdAt: number;
  appName?: string;
  homeUrl?: string;
}): string {
  const appName = escapeHtml(params.appName ?? 'Azhar Kashaf Center');
  const safeBundleId = encodeURIComponent(params.bundleId);
  const homeUrl =
    params.homeUrl && /^https?:\/\//i.test(params.homeUrl)
      ? escapeHtml(params.homeUrl)
      : '/';
  const totalLabel = escapeHtml(formatBytesServer(params.totalBytes));
  const countLabel = `${params.files.length} ${params.files.length === 1 ? 'file' : 'files'}`;

  const cardsHtml = params.files
    .map((file) => {
      const safeName = escapeHtml(file.originalName || 'file');
      const safeSize = escapeHtml(formatBytesServer(file.sizeBytes));
      const safeBadge = escapeHtml(getFileBadge(file.originalName, file.mimeType, file.type));
      const safeFileId = encodeURIComponent(file.id);
      const viewHref = `/b/${safeBundleId}/file/${safeFileId}`;
      const downloadHref = `/b/${safeBundleId}/file/${safeFileId}?download=1`;

      const thumbHtml =
        file.type === 'image'
          ? `<img class="thumb-img" src="${viewHref}" alt="${safeName}" loading="lazy" />`
          : `<div class="thumb-icon">${DOC_ICON_SVG}</div>`;

      return `<article class="file-card">
  <div class="file-head">
    <div class="thumb">${thumbHtml}</div>
    <div class="meta">
      <div class="file-name" title="${safeName}">${safeName}</div>
      <div class="file-sub">
        <span class="type-badge">${safeBadge}</span>
        <span>${safeSize}</span>
      </div>
    </div>
  </div>
  <div class="actions">
    <a class="btn btn-secondary" href="${viewHref}" target="_blank" rel="noopener noreferrer">View</a>
    <a class="btn btn-primary download-link" href="${downloadHref}" data-download-url="${downloadHref}">Download</a>
  </div>
</article>`;
    })
    .join('\n');

  const downloadAllBtn =
    params.files.length > 1
      ? `<button type="button" id="download-all-btn" class="btn btn-gold btn-full">Download All (${params.files.length} files)</button>`
      : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Shared Files — ${appName}</title>
  <style>
    :root {
      --bg: #F2F3F4;
      --surface: #FFFFFF;
      --surface-2: #F1F4FA;
      --text: #0F1B33;
      --muted: #5B677D;
      --border: #E2E8F0;
      --gold: #D9A441;
      --gold-soft: #FBF3DE;
      --gold-text: #8F620B;
      --primary-bg: #0A1832;
      --primary-fg: #FFFFFF;
      --shadow: 0 6px 22px -6px rgba(10, 24, 50, 0.12);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #07080B;
        --surface: #0F1115;
        --surface-2: #161920;
        --text: #F5F1E8;
        --muted: #9A9AA5;
        --border: #23262F;
        --gold: #E8B94F;
        --gold-soft: rgba(232, 185, 79, 0.14);
        --gold-text: #E8B94F;
        --primary-bg: #E8B94F;
        --primary-fg: #0B0B0F;
        --shadow: 0 12px 30px -10px rgba(0, 0, 0, 0.6);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      padding: 20px 16px 40px;
    }
    .wrap {
      max-width: 640px;
      margin: 0 auto;
    }
    .header {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 22px 20px;
      box-shadow: var(--shadow);
      margin-bottom: 16px;
      text-align: center;
    }
    .badge {
      display: inline-block;
      background: var(--gold-soft);
      color: var(--gold-text);
      border: 1px solid rgba(217, 164, 65, 0.35);
      border-radius: 999px;
      padding: 4px 12px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      margin-bottom: 10px;
    }
    h1 {
      margin: 0 0 6px;
      font-size: 24px;
      font-weight: 800;
      letter-spacing: -0.02em;
    }
    .summary {
      margin: 0;
      font-size: 13px;
      color: var(--muted);
    }
    .list {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .file-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 14px;
      box-shadow: var(--shadow);
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .file-head {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }
    .thumb {
      width: 56px;
      height: 56px;
      border-radius: 12px;
      overflow: hidden;
      background: var(--surface-2);
      border: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      color: var(--gold-text);
    }
    .thumb-img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .meta {
      min-width: 0;
      flex: 1;
    }
    .file-name {
      font-size: 14px;
      font-weight: 700;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      margin-bottom: 5px;
    }
    .file-sub {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--muted);
    }
    .type-badge {
      background: var(--gold-soft);
      color: var(--gold-text);
      padding: 2px 7px;
      border-radius: 6px;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.04em;
    }
    .actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 10px 14px;
      border-radius: 12px;
      font-size: 13px;
      font-weight: 700;
      text-decoration: none;
      border: 1px solid transparent;
      cursor: pointer;
    }
    .btn-primary {
      background: var(--primary-bg);
      color: var(--primary-fg);
    }
    .btn-secondary {
      background: var(--surface-2);
      color: var(--text);
      border-color: var(--border);
    }
    .btn-gold {
      background: #E5A93B;
      color: #281900;
      margin-top: 14px;
    }
    .btn-full {
      width: 100%;
    }
    .footer {
      margin-top: 22px;
      text-align: center;
      font-size: 12px;
      color: var(--muted);
    }
    .footer a {
      color: var(--gold-text);
      text-decoration: none;
      font-weight: 600;
    }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="header">
      <div class="badge">${appName} · Shared Files</div>
      <h1>Shared Files</h1>
      <p class="summary">${escapeHtml(countLabel)} · ${totalLabel} total</p>
      ${downloadAllBtn}
    </header>
    <section class="list" aria-label="Shared files list">
      ${cardsHtml}
    </section>
    <footer class="footer">
      Powered by <a href="${homeUrl}">${appName}</a> · QR Code Service
    </footer>
  </main>
  <script>
    (function () {
      var btn = document.getElementById('download-all-btn');
      if (!btn) return;
      btn.addEventListener('click', function () {
        var links = document.querySelectorAll('a.download-link[data-download-url]');
        Array.prototype.forEach.call(links, function (link, idx) {
          var url = link.getAttribute('data-download-url');
          if (!url) return;
          setTimeout(function () {
            var a = document.createElement('a');
            a.href = url;
            a.rel = 'noopener';
            document.body.appendChild(a);
            a.click();
            a.remove();
          }, idx * 350);
        });
      });
    })();
  </script>
</body>
</html>`;
}
