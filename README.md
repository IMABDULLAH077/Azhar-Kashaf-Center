# Captain Kashaf Center — QR Code Service

A free-tier, privacy-focused QR code generator built with **React + Vite + Tailwind CSS** (GitHub Pages) and **Cloudflare Workers + Hono + R2 + D1**.

## Architecture

- **Public Website (`/`):** Open to everyone without sign-up or login. Converts Links, Images (`PNG/JPG/WEBP/GIF` up to `10 MB`), Documents (`PDF/DOC/DOCX/XLS/XLSX/PPT/PPTX` up to `25 MB`), and Videos (`MP4/WEBM/MOV` up to `50 MB`) into short-link QR codes. Exports crisp **PNG** (`200–2100 px`), **SVG**, **JPG**, and **PDF**, verified automatically via `jsQR`.
- **Private Admin Panel (`#/admin`):** Hidden from public UI. One-time owner setup restricted strictly to `ADMIN_EMAIL` (configured in Cloudflare Worker secrets), PBKDF2-SHA256 (`100,000` iterations), HttpOnly session cookies, strict Origin + CSRF protection, Turnstile, email-only password reset, and automated FIFO storage cleanup (`80% -> 70%` of 10 GB R2 free limit).

---

## Local Development

1. Install all dependencies from the repository root:
   ```bash
   npm install
   ```
2. Copy environment templates (never commit `.env` or `.dev.vars`):
   - Copy `worker/.dev.vars.example` to `worker/.dev.vars`
   - Copy `frontend/.env.example` to `frontend/.env`
3. Initialize local D1 tables:
   ```bash
   npm --workspace=worker run db:migrate:local
   ```
4. Start both servers in separate terminals:
   ```bash
   npm run dev:worker
   npm run dev:frontend
   ```

---

## Free-Tier Deployment Guide

### 1. Cloudflare Backend (`worker/`)
1. Sign in to [dash.cloudflare.com](https://dash.cloudflare.com) and activate **R2 Object Storage** (free tier: 10 GB storage, 1M writes/month, 10M reads/month, 0 egress fees).
2. Authenticate Wrangler CLI:
   ```bash
   cd worker
   npx wrangler login
   ```
3. Create the private R2 bucket and D1 database:
   ```bash
   npx wrangler r2 bucket create azhar-kashaf-center
   npx wrangler d1 create azhar-kashaf-center
   ```
   Copy the `database_id` printed by Wrangler into `worker/wrangler.toml`.
4. Update `ALLOWED_ORIGINS` and `FRONTEND_URL` in `worker/wrangler.toml` with your GitHub username and public repository name (currently configured for `https://imabdullah077.github.io` and `https://imabdullah077.github.io/Azhar-Kashaf-Center`).
5. Apply D1 migrations remotely:
   ```bash
   npx wrangler d1 migrations apply DB --remote
   ```
6. Set required Worker secrets (never stored in files or Git):
   ```bash
   npx wrangler secret put ADMIN_EMAIL
   # Enter your designated owner email address

   npx wrangler secret put SESSION_SECRET
   # Generate 64 random hex chars, e.g.: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

   npx wrangler secret put EMAIL_API_KEY
   # Resend (or Brevo) API key for password reset & 70% storage warnings

   npx wrangler secret put TURNSTILE_SECRET_KEY
   # Cloudflare Turnstile Secret Key
   ```
7. Deploy the Worker:
   ```bash
   npx wrangler deploy
   ```
   The Worker URL is `https://azhar-kashaf-center.captain-kashaf-worker.workers.dev`.

### 2. GitHub Pages Frontend (`frontend/`)
1. Push this project to a **public** GitHub repository named `Azhar-Kashaf-Center`.
2. In GitHub: **Settings &rarr; Pages &rarr; Source**, select **GitHub Actions**.
3. In GitHub: **Settings &rarr; Secrets and variables &rarr; Actions &rarr; Variables**, add:
   - `VITE_API_URL` = `https://azhar-kashaf-center.captain-kashaf-worker.workers.dev`
   - `VITE_TURNSTILE_SITE_KEY` = your Cloudflare Turnstile Site Key (when ready to enable Turnstile)
4. Trigger or push to `main` — `.github/workflows/deploy-pages.yml` builds and publishes `frontend/dist` automatically.
5. Open `https://imabdullah077.github.io/Azhar-Kashaf-Center/#/admin` once to set your owner password (at least 8 characters). Sign-up permanently locks afterward.

---

## Admin API Endpoints (`/api/admin/*`)

All authenticated admin endpoints require the `HttpOnly` session cookie, matching `ALLOWED_ORIGINS`, and `X-Requested-With: CaptainKashafAdmin` on mutations:

- `GET /api/admin/analytics?range=7d|30d|90d` — Time-series uploads, R2 storage history & breakdown by type, privacy-friendly QR scan counters, abuse reports, login activity, top 10 largest/most-accessed items, and period deltas.
- `GET /api/admin/files` & `POST /api/admin/files/bulk-delete` — Search, filter by type/status/date range, sort, paginate, and bulk-delete items from R2 and D1.
- `GET /api/admin/reports` & `PATCH /api/admin/reports/:id` — Filter/paginate reports, update workflow status (`open`, `reviewing`, `resolved`, `dismissed`), save notes, and trigger item block/delete takedowns.
- `GET /api/admin/logs/cleanup` & `GET /api/admin/logs/logins` — Paginated, searchable cleanup runs and login attempt logs.
- `GET /api/admin/cleanup/preview` & `PATCH /api/admin/settings` — Dry-run cleanup preview and configurable trigger/target thresholds plus per-type retention days.
- `POST /api/admin/gemini-keys/:id/test` — Verifies a managed or environment Gemini API key without exposing plaintext keys.
- `POST /api/admin/change-password`, `GET /api/admin/sessions`, `DELETE /api/admin/sessions/:sessionId`, `POST /api/admin/sessions/revoke-all` — Owner password change and active session management.
