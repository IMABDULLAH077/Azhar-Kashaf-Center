import { Hono, type Context } from 'hono';
import type { BundleRow, Env, ItemType, LinkFileRow } from '../types';
import {
  constantTimeEqualStr,
  DEFAULT_SHORT_ID_LENGTH,
  generateRandomToken,
  generateShortId,
  hmacSign,
  sha256Hex,
} from '../services/cryptoUtils';
import {
  FILE_SIZE_LIMITS,
  validateDeclaredFileMetadata,
  validateUploadedFileHeader,
} from '../services/magicBytes';
import { sanitizeDisplayFilename, validateTargetUrl } from '../services/urlValidator';
import {
  checkRateLimit,
  formatRateWindowLabel,
  getClientIp,
  getUploadRateLimitConfig,
} from '../services/rateLimit';
import { verifyTurnstileToken } from '../services/turnstile';
import {
  cleanupExpiredReservations,
  getStorageStats,
  HARD_STOP_BYTES,
  maybeSendStorageAlert,
  purgeShortLinkCache,
  runStorageCleanup,
} from '../services/cleanup';
import { recordDailyStorageSnapshot, recordItemAccess } from '../services/analytics';
import { renderStatusHtml, renderTextQrHtml } from '../views/statusPages';
import { renderOfficeViewerHtml, type OfficeExtension } from '../views/officeViewer';
import { renderBundlePageHtml } from '../views/bundlePage';
import {
  MAX_TEXT_QR_LENGTH,
  normalizeSourceTab,
  resolveRetentionTypeForSourceTab,
} from '../config/retention';

const BUNDLE_MAX_FILES = 5;
const BUNDLE_MAX_TOTAL_BYTES = 25 * 1024 * 1024; // 25 MB total per bundle

const HOUR_MS = 60 * 60 * 1000;
const RESERVATION_TTL_MS = 15 * 60 * 1000;
const SOURCE_TICKET_TTL_MS = 2 * HOUR_MS;
const CONVERTED_TICKET_TTL_MS = 5 * 60 * 1000;
const HEADER_PROBE_LIMIT = 16 * 1024; // 16 KB magic-byte peek

const OFFICE_MIME_TO_EXT: Record<string, OfficeExtension> = {
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

const OFFICE_EXTENSIONS = new Set<OfficeExtension>(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx']);

function getPathExtension(value: string | null | undefined): string {
  if (!value) return '';
  const clean = value.trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  if (dot < 0 || dot === clean.length - 1) return '';
  return clean.slice(dot + 1);
}

function getOfficeExtension(row: LinkFileRow): OfficeExtension | null {
  if (row.type !== 'document') return null;
  const mime = (row.mime_type ?? '').trim().toLowerCase();
  if (mime && OFFICE_MIME_TO_EXT[mime]) {
    return OFFICE_MIME_TO_EXT[mime];
  }
  const keyExt = getPathExtension(row.r2_key);
  if (OFFICE_EXTENSIONS.has(keyExt as OfficeExtension)) {
    return keyExt as OfficeExtension;
  }
  const nameExt = getPathExtension(row.original_name);
  if (OFFICE_EXTENSIONS.has(nameExt as OfficeExtension)) {
    return nameExt as OfficeExtension;
  }
  return null;
}

function buildOfficeRawFilename(safeFilename: string, ext: OfficeExtension): string {
  const suffix = `.${ext}`;
  const lower = safeFilename.toLowerCase();
  const stemRaw = lower.endsWith(suffix)
    ? safeFilename.slice(0, safeFilename.length - suffix.length)
    : safeFilename;
  const slug = stemRaw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 90);
  return `${slug || 'document'}${suffix}`;
}

function isPdfRow(row: LinkFileRow): boolean {
  if (row.type !== 'document') return false;
  const mime = (row.mime_type ?? '').trim().toLowerCase();
  if (mime === 'application/pdf') return true;
  return getPathExtension(row.r2_key) === 'pdf' || getPathExtension(row.original_name) === 'pdf';
}

function isBlockedSvgRow(row: LinkFileRow): boolean {
  const mime = (row.mime_type ?? '').trim().toLowerCase();
  if (mime.includes('svg')) return true;
  return getPathExtension(row.r2_key) === 'svg' || getPathExtension(row.original_name) === 'svg';
}

function getFileCspHeader(kind: 'image' | 'video' | 'pdf' | 'office'): string {
  if (kind === 'image') {
    return "default-src 'none'; media-src 'self'; img-src 'self'; sandbox";
  }
  if (kind === 'video') {
    return "default-src 'none'; media-src 'self' blob:; style-src 'unsafe-inline'; img-src 'self'";
  }
  if (kind === 'pdf') {
    return "default-src 'none'; object-src 'self' blob:; frame-src 'self' blob:; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'";
  }
  return "default-src 'none'; sandbox";
}

function buildShortUrl(reqUrl: string, id: string): string {
  const url = new URL(reqUrl);
  return `${url.origin}/f/${id}`;
}

async function runInBackground(c: Context<{ Bindings: Env }>, promise: Promise<unknown>): Promise<void> {
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    // Wait deterministically in non-Worker test environments lacking ExecutionContext
    await promise.catch(() => {});
  }
}

async function allocateUniqueId(db: D1Database, now = Date.now()): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = generateShortId(DEFAULT_SHORT_ID_LENGTH);
    const exists = await db
      .prepare('SELECT 1 FROM links_files WHERE id = ? COLLATE NOCASE')
      .bind(candidate)
      .first();
    if (exists) continue;
    const reserved = await db
      .prepare(
        'SELECT 1 FROM upload_reservations WHERE id = ? COLLATE NOCASE AND used_at IS NULL AND expires_at > ?'
      )
      .bind(candidate, now)
      .first();
    if (!reserved) return candidate;
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = generateShortId(DEFAULT_SHORT_ID_LENGTH + 1);
    const exists = await db
      .prepare('SELECT 1 FROM links_files WHERE id = ? COLLATE NOCASE')
      .bind(candidate)
      .first();
    if (!exists) return candidate;
  }
  return generateShortId(DEFAULT_SHORT_ID_LENGTH + 2);
}

async function verifySourceUploadTicket(params: {
  db: D1Database;
  sourceId: string;
  deleteToken: string;
  now: number;
}): Promise<boolean> {
  const { db, sourceId, deleteToken, now } = params;
  if (!sourceId || !deleteToken) return false;
  const row = await db
    .prepare('SELECT delete_token_hash, status, created_at FROM links_files WHERE id = ? COLLATE NOCASE')
    .bind(sourceId)
    .first<Pick<LinkFileRow, 'delete_token_hash' | 'status' | 'created_at'>>();
  if (!row || row.status !== 'active') return false;
  if (now - row.created_at > SOURCE_TICKET_TTL_MS) return false;
  if (!row.delete_token_hash) return false;
  const incomingHash = await sha256Hex(deleteToken);
  return constantTimeEqualStr(incomingHash, row.delete_token_hash);
}

function getConvertedTicketSecret(env: Env): string {
  return (env.SESSION_SECRET || env.TURNSTILE_SECRET_KEY || '').trim();
}

async function createConvertedPdfUploadTicket(params: {
  secret: string;
  sizeBytes: number;
  ip: string;
  now: number;
}): Promise<string> {
  const exp = params.now + CONVERTED_TICKET_TTL_MS;
  const nonce = generateRandomToken(20);
  const ipHash = await sha256Hex(params.ip);
  const payload = `conv-pdf:${exp}:${params.sizeBytes}:${ipHash}:${nonce}`;
  const sig = await hmacSign(payload, params.secret);
  return `${exp}.${nonce}.${sig}`;
}

async function verifyConvertedPdfUploadTicketFormat(params: {
  ticket: string;
  secret: string;
  sizeBytes: number;
  ip: string;
  now: number;
}): Promise<{ ok: true; nonce: string } | { ok: false }> {
  const parts = params.ticket.split('.');
  if (parts.length !== 3) return { ok: false };
  const [expStr, nonce, sig] = parts;
  if (!/^\d+$/.test(expStr) || !/^[A-Za-z0-9_-]{10,40}$/.test(nonce) || !/^[a-f0-9]{64}$/i.test(sig)) {
    return { ok: false };
  }
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isFinite(exp) || exp <= params.now) {
    return { ok: false };
  }
  const ipHash = await sha256Hex(params.ip);
  const payload = `conv-pdf:${exp}:${params.sizeBytes}:${ipHash}:${nonce}`;
  const expectedSig = await hmacSign(payload, params.secret);
  if (!constantTimeEqualStr(sig.toLowerCase(), expectedSig.toLowerCase())) {
    return { ok: false };
  }
  return { ok: true, nonce };
}

function parseByteRange(
  rangeHeader: string | null,
  totalSize: number
): { offset: number; length: number; start: number; end: number } | 'invalid' | null {
  if (!rangeHeader) return null;
  const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return 'invalid';

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return 'invalid';

  let start: number;
  let end: number;

  if (!startStr) {
    // Suffix range: bytes=-500
    const suffix = Number.parseInt(endStr, 10);
    if (Number.isNaN(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalSize) {
      return 'invalid';
    }
    end = Math.min(end, totalSize - 1);
  }

  return {
    offset: start,
    length: end - start + 1,
    start,
    end,
  };
}

/**
 * Reads up to `maxProbe` bytes from a ReadableStream without buffering the rest of the body.
 */
async function readStreamHead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxProbe: number
): Promise<{ head: Uint8Array; done: boolean }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let streamDone = false;

  while (total < maxProbe) {
    const { done, value } = await reader.read();
    if (done) {
      streamDone = true;
      break;
    }
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
    }
  }

  const head = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    head.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { head, done: streamDone };
}

export function createPublicRoutes() {
  const app = new Hono<{ Bindings: Env }>();

  // Root & Health endpoints
  app.get('/', (c) => {
    return c.json({
      ok: true,
      service: c.env.APP_NAME ?? 'Azhar Kashaf Center',
      health: '/api/health',
    });
  });

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      service: c.env.APP_NAME ?? 'Azhar Kashaf Center',
      wordToPdfEnabled: Boolean((c.env.WORD_CONVERTER_URL ?? '').trim()),
    });
  });

  // 1. Shorten URL (no file upload)
  app.post('/api/link', async (c) => {
    const ip = getClientIp(c.req.raw);
    const rate = await checkRateLimit({
      db: c.env.DB,
      key: `link:${ip}`,
      limit: 30,
      windowMs: HOUR_MS,
    });

    if (!rate.allowed) {
      return c.json(
        { error: `Too many requests. Please wait ${rate.retryAfterSeconds}s and try again.` },
        429
      );
    }

    let body: { url?: string; turnstileToken?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const turnstileToken = (body.turnstileToken ?? '').trim();
    if (turnstileToken.length > 0) {
      const turnstile = await verifyTurnstileToken({
        token: turnstileToken,
        secretKey: c.env.TURNSTILE_SECRET_KEY,
        remoteIp: ip,
      });
      if (!turnstile.ok) {
        return c.json({ error: turnstile.error ?? 'Security check failed.' }, 403);
      }
    }

    const reqOrigin = new URL(c.req.url).origin;
    const validated = validateTargetUrl(body.url ?? '', reqOrigin);
    if (!validated.ok) {
      return c.json({ error: validated.error }, 400);
    }

    const id = await allocateUniqueId(c.env.DB);
    const deleteToken = generateRandomToken(32);
    const deleteTokenHash = await sha256Hex(deleteToken);
    const now = Date.now();

    await c.env.DB
      .prepare(
        `INSERT INTO links_files (
          id, type, source_tab, retention_type, original_name, mime_type, size_bytes, r2_key, target_url,
          created_at, delete_token_hash, status, removed_reason
        ) VALUES (?, 'link', 'link', 'short', NULL, NULL, 0, NULL, ?, ?, ?, 'active', NULL)`
      )
      .bind(id, validated.url, now, deleteTokenHash)
      .run();

    return c.json(
      {
        id,
        type: 'link',
        sourceTab: 'link',
        retentionType: 'short',
        shortUrl: buildShortUrl(c.req.url, id),
        targetUrl: validated.url,
        deleteToken,
        createdAt: now,
      },
      201
    );
  });

  // 1b. Store Text QR record (no file upload, "long" retention: 90-180 days)
  app.post('/api/text', async (c) => {
    const ip = getClientIp(c.req.raw);
    const rate = await checkRateLimit({
      db: c.env.DB,
      key: `link:${ip}`,
      limit: 30,
      windowMs: HOUR_MS,
    });

    if (!rate.allowed) {
      return c.json(
        { error: `Too many requests. Please wait ${rate.retryAfterSeconds}s and try again.` },
        429
      );
    }

    let body: { text?: unknown; turnstileToken?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const turnstileToken = (body.turnstileToken ?? '').trim();
    if (turnstileToken.length > 0) {
      const turnstile = await verifyTurnstileToken({
        token: turnstileToken,
        secretKey: c.env.TURNSTILE_SECRET_KEY,
        remoteIp: ip,
      });
      if (!turnstile.ok) {
        return c.json({ error: turnstile.error ?? 'Security check failed.' }, 403);
      }
    }

    if (typeof body.text !== 'string') {
      return c.json({ error: 'Text content is required.' }, 400);
    }
    const text = body.text.trim();
    if (text.length === 0) {
      return c.json({ error: 'Please enter some text before generating a QR code.' }, 400);
    }
    if (text.length > MAX_TEXT_QR_LENGTH) {
      return c.json(
        { error: `Text must be ${MAX_TEXT_QR_LENGTH} characters or fewer (currently ${text.length}).` },
        400
      );
    }

    const id = await allocateUniqueId(c.env.DB);
    const deleteToken = generateRandomToken(32);
    const deleteTokenHash = await sha256Hex(deleteToken);
    const now = Date.now();

    await c.env.DB
      .prepare(
        `INSERT INTO links_files (
          id, type, source_tab, retention_type, original_name, mime_type, size_bytes, r2_key, target_url, text_content,
          created_at, delete_token_hash, status, removed_reason
        ) VALUES (?, 'link', 'text', 'long', NULL, 'text/plain', 0, NULL, NULL, ?, ?, ?, 'active', NULL)`
      )
      .bind(id, text, now, deleteTokenHash)
      .run();

    return c.json(
      {
        id,
        type: 'text',
        sourceTab: 'text',
        retentionType: 'long',
        shortUrl: buildShortUrl(c.req.url, id),
        text,
        deleteToken,
        createdAt: now,
      },
      201
    );
  });

  // 2a. Reserve a short ID before client-side QR embedding or parallel upload
  app.post('/api/upload/reserve', async (c) => {
    const ip = getClientIp(c.req.raw);
    const uploadRateLimit = getUploadRateLimitConfig(c.env);

    let body: {
      sourceId?: string;
      deleteToken?: string;
      turnstileToken?: string;
      fileName?: string;
      sizeBytes?: number;
      category?: string;
      mimeType?: string;
      sourceTab?: string;
    } = {};
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const now = Date.now();
    const isPreUploadReserve =
      body.fileName !== undefined || body.sizeBytes !== undefined || body.category !== undefined;

    if (isPreUploadReserve) {
      const rate = await checkRateLimit({
        db: c.env.DB,
        key: `upload:${ip}`,
        limit: uploadRateLimit.maxUploads,
        windowMs: uploadRateLimit.windowMs,
      });

      if (!rate.allowed) {
        const windowLabel = formatRateWindowLabel(uploadRateLimit.windowSeconds);
        c.header('Retry-After', String(rate.retryAfterSeconds));
        return c.json(
          {
            error: `Upload limit reached (${uploadRateLimit.maxUploads}/${windowLabel}). Please try again in ${rate.retryAfterSeconds}s.`,
          },
          429
        );
      }

      const rawFilename = typeof body.fileName === 'string' ? body.fileName.trim() : '';
      const rawCategory = typeof body.category === 'string' ? body.category.trim() : '';
      const rawSize = typeof body.sizeBytes === 'number' ? body.sizeBytes : Number(body.sizeBytes ?? 0);

      const metaCheck = validateDeclaredFileMetadata({
        filename: rawFilename,
        category: rawCategory,
        sizeBytes: rawSize,
      });
      if (!metaCheck.ok) {
        return c.json({ error: metaCheck.error }, metaCheck.status);
      }

      const turnstileToken = (body.turnstileToken ?? '').trim();
      if (turnstileToken.length > 0) {
        const turnstile = await verifyTurnstileToken({
          token: turnstileToken,
          secretKey: c.env.TURNSTILE_SECRET_KEY,
          remoteIp: ip,
        });
        if (!turnstile.ok) {
          return c.json({ error: turnstile.error ?? 'Security check failed.' }, 403);
        }
      }

      // Single storage stats check at reserve time (emergency cleanup if near hard stop)
      let stats = await getStorageStats(c.env.DB);
      if (stats.total_bytes + rawSize > HARD_STOP_BYTES) {
        await runStorageCleanup({
          env: c.env,
          trigger: 'upload',
          force: true,
          originUrl: new URL(c.req.url).origin,
        });
        stats = await getStorageStats(c.env.DB);
        if (stats.total_bytes + rawSize > HARD_STOP_BYTES) {
          return c.json(
            {
              error:
                'Storage is full and no eligible files can be removed (remaining files are within their minimum retention period). Please try again later or contact the admin.',
            },
            507
          );
        }
      }

      const id = await allocateUniqueId(c.env.DB, now);
      const uploadToken = generateRandomToken(32);
      const uploadTokenHash = await sha256Hex(uploadToken);
      const deleteToken = generateRandomToken(32);
      const deleteTokenHash = await sha256Hex(deleteToken);
      const expiresAt = now + RESERVATION_TTL_MS;
      const safeName = sanitizeDisplayFilename(rawFilename);
      const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim().slice(0, 120) || null : null;
      const reserveSourceTab = normalizeSourceTab(
        body.sourceTab ?? c.req.header('X-Source-Tab'),
        metaCheck.category
      );

      await c.env.DB
        .prepare(
          `INSERT INTO upload_reservations (
            id, token_hash, source_id, expires_at, used_at,
            status, file_name, mime_type, size_bytes, category, source_tab, delete_token_hash, created_at
          ) VALUES (?, ?, NULL, ?, NULL, 'reserved', ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          uploadTokenHash,
          expiresAt,
          safeName,
          mimeType,
          rawSize,
          metaCheck.category,
          reserveSourceTab,
          deleteTokenHash,
          now
        )
        .run();

      return c.json(
        {
          id,
          shortUrl: buildShortUrl(c.req.url, id),
          deleteToken,
          uploadToken,
          reserveToken: uploadToken,
          expiresAt,
        },
        201
      );
    }

    // Legacy source-ticket / Turnstile reservation flow (post-edit PDF commit)
    const rate = await checkRateLimit({
      db: c.env.DB,
      key: `reserve:${ip}`,
      limit: uploadRateLimit.maxUploads * 2,
      windowMs: uploadRateLimit.windowMs,
    });

    if (!rate.allowed) {
      const windowLabel = formatRateWindowLabel(uploadRateLimit.windowSeconds);
      c.header('Retry-After', String(rate.retryAfterSeconds));
      return c.json(
        {
          error: `Reservation limit reached (${uploadRateLimit.maxUploads * 2}/${windowLabel}). Please try again in ${rate.retryAfterSeconds}s.`,
        },
        429
      );
    }

    const sourceId = (body.sourceId ?? '').trim();
    const deleteToken = (body.deleteToken ?? '').trim();

    if (sourceId || deleteToken) {
      const validTicket = await verifySourceUploadTicket({
        db: c.env.DB,
        sourceId,
        deleteToken,
        now,
      });
      if (!validTicket) {
        return c.json({ error: 'Invalid or expired source upload token.' }, 403);
      }
    } else {
      const turnstileToken = (body.turnstileToken ?? '').trim();
      if (turnstileToken.length > 0) {
        const turnstile = await verifyTurnstileToken({
          token: turnstileToken,
          secretKey: c.env.TURNSTILE_SECRET_KEY,
          remoteIp: ip,
        });
        if (!turnstile.ok) {
          return c.json({ error: turnstile.error ?? 'Security check failed.' }, 403);
        }
      }
    }

    const id = await allocateUniqueId(c.env.DB, now);
    const reserveToken = generateRandomToken(32);
    const tokenHash = await sha256Hex(reserveToken);
    const expiresAt = now + RESERVATION_TTL_MS;

    const legacySourceTab = normalizeSourceTab(
      body.sourceTab ?? c.req.header('X-Source-Tab') ?? (sourceId ? 'edit_qr' : 'document'),
      'document'
    );

    await c.env.DB
      .prepare(
        `INSERT INTO upload_reservations (id, token_hash, source_id, expires_at, used_at, status, source_tab, created_at)
         VALUES (?, ?, ?, ?, NULL, 'reserved', ?, ?)`
      )
      .bind(id, tokenHash, sourceId || null, expiresAt, legacySourceTab, now)
      .run();

    return c.json(
      {
        id,
        shortUrl: buildShortUrl(c.req.url, id),
        reserveToken,
        expiresAt,
      },
      201
    );
  });

  // 2. Upload file (image, document, video)
  // Supports raw binary streaming (X-File-Name + X-File-Category + Content-Length) to stay well within
  // 128 MB Worker RAM even on 50 MB video uploads, as well as standard multipart/form-data.
  const handleUpload = async (c: Context<{ Bindings: Env }>, pathReservedId?: string) => {
    const ip = getClientIp(c.req.raw);
    const contentType = (c.req.header('Content-Type') ?? '').toLowerCase();
    const isMultipart = contentType.startsWith('multipart/form-data');

    let filename = '';
    let categoryRaw = '';
    let turnstileToken: string | undefined;
    let reservedId = (pathReservedId ?? '').trim();
    let reserveToken = '';
    let declaredSize = 0;
    let firstChunk: Uint8Array;
    let restReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let fullMultipartBytes: Uint8Array | null = null;

    if (isMultipart) {
      let formData: FormData;
      try {
        formData = await c.req.formData();
      } catch {
        return c.json({ error: 'Invalid multipart form upload.' }, 400);
      }

      const fileEntry = formData.get('file');
      if (!fileEntry || typeof fileEntry === 'string') {
        return c.json({ error: 'No file attached.' }, 400);
      }
      const file = fileEntry as File;
      filename = file.name || 'upload';
      categoryRaw = String(formData.get('category') ?? '');
      turnstileToken = String(formData.get('turnstileToken') ?? '');
      if (!reservedId) {
        reservedId = String(formData.get('reservedId') ?? '').trim();
      }
      reserveToken = String(formData.get('uploadToken') ?? formData.get('reserveToken') ?? '').trim();
      declaredSize = file.size;

      const headBuf = await file.slice(0, HEADER_PROBE_LIMIT).arrayBuffer();
      firstChunk = new Uint8Array(headBuf);
      if (file.size <= HEADER_PROBE_LIMIT) {
        fullMultipartBytes = new Uint8Array(await file.arrayBuffer());
      } else {
        restReader = file.stream().getReader();
        firstChunk = new Uint8Array(headBuf);
      }
    } else {
      const encodedName = c.req.header('X-File-Name') ?? '';
      try {
        filename = decodeURIComponent(encodedName);
      } catch {
        filename = encodedName;
      }
      categoryRaw = c.req.header('X-File-Category') ?? '';
      turnstileToken = c.req.header('X-Turnstile-Token') ?? '';
      if (!reservedId) {
        reservedId = (c.req.header('X-Reserved-Id') ?? '').trim();
      }
      reserveToken = (c.req.header('X-Upload-Token') ?? c.req.header('X-Reserve-Token') ?? '').trim();
      declaredSize = Number.parseInt(c.req.header('Content-Length') ?? '0', 10);

      if (!c.req.raw.body) {
        return c.json({ error: 'Empty upload stream.' }, 400);
      }
      if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
        return c.json({ error: 'Valid Content-Length header is required for file uploads.' }, 411);
      }

      const reader = c.req.raw.body.getReader();
      const probed = await readStreamHead(reader, HEADER_PROBE_LIMIT);
      firstChunk = probed.head;
      if (!probed.done) {
        restReader = reader;
      } else {
        // Entire small file arrived inside the initial 16 KB probe
        declaredSize = firstChunk.byteLength;
      }
    }

    if (categoryRaw !== 'image' && categoryRaw !== 'document' && categoryRaw !== 'video') {
      if (restReader) await restReader.cancel().catch(() => {});
      return c.json({ error: 'Category must be image, document, or video.' }, 400);
    }
    const category = categoryRaw as Exclude<ItemType, 'link'>;

    if ((reservedId && !reserveToken) || (!reservedId && reserveToken)) {
      if (restReader) await restReader.cancel().catch(() => {});
      return c.json({ error: 'Both reserved ID and upload token are required.' }, 400);
    }

    // Skip rate limit for reserved uploads (already rate-limited at /api/upload/reserve)
    if (!reservedId) {
      const uploadRateLimit = getUploadRateLimitConfig(c.env);
      const rate = await checkRateLimit({
        db: c.env.DB,
        key: `upload:${ip}`,
        limit: uploadRateLimit.maxUploads,
        windowMs: uploadRateLimit.windowMs,
      });

      if (!rate.allowed) {
        if (restReader) await restReader.cancel().catch(() => {});
        const windowLabel = formatRateWindowLabel(uploadRateLimit.windowSeconds);
        c.header('Retry-After', String(rate.retryAfterSeconds));
        return c.json(
          {
            error: `Upload limit reached (${uploadRateLimit.maxUploads}/${windowLabel}). Please try again in ${rate.retryAfterSeconds}s.`,
          },
          429
        );
      }
    }

    const now = Date.now();
    const convertedUploadTicket = (c.req.header('X-Converted-Upload-Ticket') ?? '').trim();
    let convertedTicketNonce: string | null = null;

    let resolvedReservedId = reservedId;
    let reservedDeleteTokenHash: string | null = null;
    let reservedSourceTab: string | null = null;
    if (reservedId) {
      const [reservation, existingFile, incomingHash] = await Promise.all([
        c.env.DB
          .prepare(
            'SELECT id, token_hash, expires_at, used_at, status, delete_token_hash, category, source_tab FROM upload_reservations WHERE id = ? COLLATE NOCASE'
          )
          .bind(reservedId)
          .first<{
            id: string;
            token_hash: string;
            expires_at: number;
            used_at: number | null;
            status: string | null;
            delete_token_hash: string | null;
            category: string | null;
            source_tab: string | null;
          }>(),
        c.env.DB
          .prepare('SELECT 1 FROM links_files WHERE id = ? COLLATE NOCASE')
          .bind(reservedId)
          .first(),
        sha256Hex(reserveToken),
      ]);

      if (
        !reservation ||
        reservation.used_at !== null ||
        (reservation.status && reservation.status !== 'reserved') ||
        reservation.expires_at <= now ||
        !constantTimeEqualStr(incomingHash, reservation.token_hash)
      ) {
        if (restReader) await restReader.cancel().catch(() => {});
        return c.json({ error: 'Invalid, cancelled, or expired upload reservation.' }, 403);
      }

      if (reservation.category && reservation.category !== category) {
        if (restReader) await restReader.cancel().catch(() => {});
        return c.json({ error: 'Upload category does not match reserved category.' }, 400);
      }

      if (existingFile) {
        if (restReader) await restReader.cancel().catch(() => {});
        return c.json({ error: 'Reserved ID is already taken.' }, 409);
      }
      resolvedReservedId = reservation.id;
      reservedDeleteTokenHash = reservation.delete_token_hash ?? null;
      reservedSourceTab = reservation.source_tab ?? null;
    } else if (convertedUploadTicket) {
      const secret = getConvertedTicketSecret(c.env);
      const checkedTicket =
        secret && category === 'document' && getPathExtension(filename) === 'pdf'
          ? await verifyConvertedPdfUploadTicketFormat({
              ticket: convertedUploadTicket,
              secret,
              sizeBytes: declaredSize,
              ip,
              now,
            })
          : { ok: false as const };
      if (!checkedTicket.ok) {
        if (restReader) await restReader.cancel().catch(() => {});
        return c.json({ error: 'Invalid or expired conversion upload ticket.' }, 403);
      }
      const alreadyUsed = await c.env.DB
        .prepare('SELECT 1 FROM rate_limits WHERE key = ?')
        .bind(`conv_ticket:${checkedTicket.nonce}`)
        .first();
      if (alreadyUsed) {
        if (restReader) await restReader.cancel().catch(() => {});
        return c.json({ error: 'Conversion upload ticket was already used.' }, 403);
      }
      convertedTicketNonce = checkedTicket.nonce;
    } else if ((turnstileToken ?? '').trim().length > 0) {
      // Verify Turnstile only when a token is provided (Generate QR and Edit QR in File omit Turnstile and rely on rate limiting)
      const turnstile = await verifyTurnstileToken({
        token: turnstileToken,
        secretKey: c.env.TURNSTILE_SECRET_KEY,
        remoteIp: ip,
      });
      if (!turnstile.ok) {
        if (restReader) await restReader.cancel().catch(() => {});
        return c.json({ error: turnstile.error ?? 'Security check failed.' }, 403);
      }
    }

    const sizeLimit = FILE_SIZE_LIMITS[category];
    if (declaredSize > sizeLimit) {
      if (restReader) await restReader.cancel().catch(() => {});
      const mb = Math.round(sizeLimit / (1024 * 1024));
      return c.json({ error: `File exceeds the ${mb} MB maximum limit for ${category}s.` }, 413);
    }

    const validation = validateUploadedFileHeader({
      filename,
      category,
      sizeBytes: declaredSize,
      headerBytes: firstChunk,
    });
    if (!validation.ok) {
      if (restReader) await restReader.cancel().catch(() => {});
      return c.json({ error: validation.error }, 400);
    }
    if (convertedTicketNonce && validation.meta.extension !== 'pdf') {
      if (restReader) await restReader.cancel().catch(() => {});
      return c.json({ error: 'Conversion upload ticket is only valid for PDF files.' }, 403);
    }

    // Storage space check (skipped for reserved uploads since /api/upload/reserve already checked)
    if (!reservedId) {
      let stats = await getStorageStats(c.env.DB);
      if (stats.total_bytes + declaredSize > HARD_STOP_BYTES) {
        await runStorageCleanup({
          env: c.env,
          trigger: 'upload',
          force: true,
          originUrl: new URL(c.req.url).origin,
        });
        stats = await getStorageStats(c.env.DB);
        if (stats.total_bytes + declaredSize > HARD_STOP_BYTES) {
          if (restReader) await restReader.cancel().catch(() => {});
          return c.json(
            {
              error:
                'Storage is full and no eligible files can be removed (remaining files are within their minimum retention period). Please try again later or contact the admin.',
            },
            507
          );
        }
      }
    }

    let id: string;
    if (reservedId) {
      id = resolvedReservedId;
    } else {
      if (convertedTicketNonce) {
        const ticketClaim = await c.env.DB
          .prepare('INSERT OR IGNORE INTO rate_limits (key, count, window_start) VALUES (?, 1, ?)')
          .bind(`conv_ticket:${convertedTicketNonce}`, now)
          .run();
        if (!ticketClaim.meta.changes) {
          if (restReader) await restReader.cancel().catch(() => {});
          return c.json({ error: 'Conversion upload ticket was already used.' }, 403);
        }
      }
      id = await allocateUniqueId(c.env.DB, now);
    }

    const r2Key = `${category}/${crypto.randomUUID()}.${validation.meta.extension}`;
    const safeName = sanitizeDisplayFilename(filename);
    const deleteToken = reservedDeleteTokenHash ? undefined : generateRandomToken(32);
    const deleteTokenHash = reservedDeleteTokenHash ?? (await sha256Hex(deleteToken!));

    let actualSize = 0;

    try {
      if (isMultipart) {
        if (fullMultipartBytes) {
          actualSize = fullMultipartBytes.byteLength;
          await c.env.FILES.put(r2Key, fullMultipartBytes, {
            httpMetadata: { contentType: validation.meta.mimeType },
          });
        } else if (restReader) {
          // For large multipart files, stream directly from file.stream() using FixedLengthStream if available
          if (typeof FixedLengthStream !== 'undefined') {
            const fixed = new FixedLengthStream(declaredSize);
            const writer = fixed.writable.getWriter();
            const pump = (async () => {
              let written = 0;
              try {
                while (true) {
                  const { done, value } = await restReader!.read();
                  if (done) break;
                  if (value && value.byteLength > 0) {
                    written += value.byteLength;
                    if (written > sizeLimit) throw new Error('SIZE_LIMIT_EXCEEDED');
                    await writer.write(value);
                  }
                }
                if (written !== declaredSize) throw new Error('SIZE_MISMATCH');
                actualSize = written;
                await writer.close();
              } catch (err) {
                await writer.abort(err).catch(() => {});
                throw err;
              }
            })();

            await Promise.all([
              pump,
              c.env.FILES.put(r2Key, fixed.readable, {
                httpMetadata: { contentType: validation.meta.mimeType },
              }),
            ]);
          } else {
            // Fallback for test environments without FixedLengthStream
            const chunks: Uint8Array[] = [];
            while (true) {
              const { done, value } = await restReader.read();
              if (done) break;
              if (value) {
                actualSize += value.byteLength;
                if (actualSize > sizeLimit) throw new Error('SIZE_LIMIT_EXCEEDED');
                chunks.push(value);
              }
            }
            const buf = new Uint8Array(actualSize);
            let off = 0;
            for (const ch of chunks) {
              buf.set(ch, off);
              off += ch.byteLength;
            }
            await c.env.FILES.put(r2Key, buf, {
              httpMetadata: { contentType: validation.meta.mimeType },
            });
          }
        }
      } else {
        // Raw streaming path: write probed firstChunk + restReader without buffering full file
        if (!restReader) {
          actualSize = firstChunk.byteLength;
          await c.env.FILES.put(r2Key, firstChunk, {
            httpMetadata: { contentType: validation.meta.mimeType },
          });
        } else if (typeof FixedLengthStream !== 'undefined') {
          const fixed = new FixedLengthStream(declaredSize);
          const writer = fixed.writable.getWriter();
          const pump = (async () => {
            let written = 0;
            try {
              if (firstChunk.byteLength > 0) {
                written += firstChunk.byteLength;
                await writer.write(firstChunk);
              }
              while (true) {
                const { done, value } = await restReader!.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                  written += value.byteLength;
                  if (written > sizeLimit || written > declaredSize) {
                    throw new Error('SIZE_LIMIT_EXCEEDED');
                  }
                  await writer.write(value);
                }
              }
              if (written !== declaredSize) {
                throw new Error('SIZE_MISMATCH');
              }
              actualSize = written;
              await writer.close();
            } catch (err) {
              await writer.abort(err).catch(() => {});
              throw err;
            }
          })();

          await Promise.all([
            pump,
            c.env.FILES.put(r2Key, fixed.readable, {
              httpMetadata: { contentType: validation.meta.mimeType },
            }),
          ]);
        } else {
          // Fallback for Node/Vitest environment lacking FixedLengthStream
          const chunks: Uint8Array[] = [firstChunk];
          actualSize = firstChunk.byteLength;
          while (true) {
            const { done, value } = await restReader.read();
            if (done) break;
            if (value) {
              actualSize += value.byteLength;
              if (actualSize > sizeLimit) throw new Error('SIZE_LIMIT_EXCEEDED');
              chunks.push(value);
            }
          }
          const buf = new Uint8Array(actualSize);
          let off = 0;
          for (const ch of chunks) {
            buf.set(ch, off);
            off += ch.byteLength;
          }
          await c.env.FILES.put(r2Key, buf, {
            httpMetadata: { contentType: validation.meta.mimeType },
          });
        }
      }
    } catch (err) {
      await c.env.FILES.delete(r2Key).catch(() => {});
      const message = err instanceof Error && err.message === 'SIZE_LIMIT_EXCEEDED'
        ? 'Upload exceeded allowed file size limit.'
        : 'Upload stream interrupted or incomplete. Please try again.';
      return c.json({ error: message }, 400);
    }

    if (reservedId) {
      const claim = await c.env.DB
        .prepare(
          `UPDATE upload_reservations
           SET used_at = ?, status = 'ready', r2_key = ?
           WHERE id = ? AND status = 'reserved' AND used_at IS NULL AND expires_at > ?`
        )
        .bind(now, r2Key, id, now)
        .run();

      if (!claim.meta.changes) {
        // Reservation was cancelled or expired while streaming (late-finish race) — clean up R2 object
        await c.env.FILES.delete(r2Key).catch(() => {});
        return c.json({ error: 'Upload reservation was cancelled, already used, or expired.' }, 409);
      }
    }

    const uploadSourceTab = normalizeSourceTab(
      c.req.header('X-Source-Tab') ?? reservedSourceTab ?? (c.req.header('X-Reserve-Next') === '1' ? 'edit_qr' : null),
      category
    );
    const uploadRetentionType = resolveRetentionTypeForSourceTab(uploadSourceTab);

    // Record in D1 & update running storage ledger atomically (and delete finished reservation so cleanup can never touch it)
    const commitStatements: D1PreparedStatement[] = [
      c.env.DB
        .prepare(
          `INSERT INTO links_files (
            id, type, source_tab, retention_type, original_name, mime_type, size_bytes, r2_key, target_url,
            created_at, delete_token_hash, status, removed_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'active', NULL)`
        )
        .bind(
          id,
          category,
          uploadSourceTab,
          uploadRetentionType,
          safeName,
          validation.meta.mimeType,
          actualSize,
          r2Key,
          now,
          deleteTokenHash
        ),
      c.env.DB
        .prepare('UPDATE storage_stats SET total_bytes = total_bytes + ? WHERE id = 1')
        .bind(actualSize),
    ];
    if (reservedId) {
      commitStatements.push(
        c.env.DB.prepare('DELETE FROM upload_reservations WHERE id = ?').bind(id)
      );
    }
    await c.env.DB.batch(commitStatements);

    const originUrl = new URL(c.req.url).origin;
    // Run automatic cleanup, expired reservation cleanup, 70% alert, & daily snapshot off the critical path
    void runInBackground(
      c,
      Promise.allSettled([
        runStorageCleanup({
          env: c.env,
          trigger: 'upload',
          excludeId: id,
          originUrl,
        }),
        cleanupExpiredReservations(c.env, now),
        maybeSendStorageAlert(c.env, now),
        getStorageStats(c.env.DB).then((s) => recordDailyStorageSnapshot(c.env.DB, s.total_bytes, now)),
      ])
    );

    // Optionally pre-reserve the next short ID for DocumentQrEditor so Generate needs zero extra /reserve round-trips
    let nextReservation:
      | { id: string; shortUrl: string; reserveToken: string; expiresAt: number }
      | undefined;
    if (!reservedId && c.req.header('X-Reserve-Next') === '1') {
      const nextId = await allocateUniqueId(c.env.DB, now);
      const nextToken = generateRandomToken(32);
      const nextTokenHash = await sha256Hex(nextToken);
      const nextExpiresAt = now + RESERVATION_TTL_MS;
      await c.env.DB
        .prepare(
          `INSERT INTO upload_reservations (id, token_hash, source_id, expires_at, used_at, status, source_tab, created_at)
           VALUES (?, ?, ?, ?, NULL, 'reserved', 'edit_qr', ?)`
        )
        .bind(nextId, nextTokenHash, id, nextExpiresAt, now)
        .run();
      nextReservation = {
        id: nextId,
        shortUrl: buildShortUrl(c.req.url, nextId),
        reserveToken: nextToken,
        expiresAt: nextExpiresAt,
      };
    }

    return c.json(
      {
        id,
        type: category,
        sourceTab: uploadSourceTab,
        retentionType: uploadRetentionType,
        originalName: safeName,
        mimeType: validation.meta.mimeType,
        sizeBytes: actualSize,
        shortUrl: buildShortUrl(c.req.url, id),
        ...(deleteToken ? { deleteToken } : {}),
        status: 'ready',
        createdAt: now,
        ...(nextReservation ? { nextReservation } : {}),
      },
      201
    );
  };

  app.post('/api/upload', (c) => handleUpload(c));
  app.put('/api/upload/:id', (c) => handleUpload(c, c.req.param('id')));

  // 2c. Cancel or delete an upload/reservation (deletes R2 object first, then D1 row)
  app.delete('/api/upload/:id', async (c) => {
    const rawId = (c.req.param('id') ?? '').trim();
    let token = c.req.header('X-Delete-Token') ?? c.req.header('X-Upload-Token') ?? c.req.query('token') ?? '';
    if (!token) {
      try {
        const body = (await c.req.json()) as { deleteToken?: string; uploadToken?: string };
        token = body.deleteToken ?? body.uploadToken ?? '';
      } catch {
        // Ignore empty body
      }
    }

    if (!token) {
      return c.json({ error: 'Delete or upload token is required.' }, 401);
    }

    const [fileRow, reservation, incomingHash] = await Promise.all([
      c.env.DB
        .prepare('SELECT * FROM links_files WHERE id = ? COLLATE NOCASE')
        .bind(rawId)
        .first<LinkFileRow>(),
      c.env.DB
        .prepare(
          'SELECT id, token_hash, delete_token_hash, status, r2_key FROM upload_reservations WHERE id = ? COLLATE NOCASE'
        )
        .bind(rawId)
        .first<{
          id: string;
          token_hash: string;
          delete_token_hash: string | null;
          status: string | null;
          r2_key: string | null;
        }>(),
      sha256Hex(token),
    ]);

    if (fileRow) {
      if (fileRow.status !== 'active') {
        return c.json({ error: 'Item is already removed or blocked.' }, 410);
      }
      if (!fileRow.delete_token_hash || !constantTimeEqualStr(incomingHash, fileRow.delete_token_hash)) {
        return c.json({ error: 'Invalid delete token.' }, 403);
      }

      // Delete R2 object first, then update D1
      if (fileRow.r2_key) {
        await c.env.FILES.delete(fileRow.r2_key);
      }
      const stmts: D1PreparedStatement[] = [
        c.env.DB
          .prepare("UPDATE links_files SET status = 'removed', removed_reason = 'uploader_delete' WHERE id = ?")
          .bind(fileRow.id),
      ];
      if (fileRow.size_bytes > 0) {
        stmts.push(
          c.env.DB
            .prepare('UPDATE storage_stats SET total_bytes = MAX(0, total_bytes - ?) WHERE id = 1')
            .bind(fileRow.size_bytes)
        );
      }
      await c.env.DB.batch(stmts);
      await purgeShortLinkCache(new URL(c.req.url).origin, fileRow.id);
      return c.json({ ok: true, id: fileRow.id, message: 'Deleted successfully.' });
    }

    if (!reservation) {
      return c.json({ error: 'Reservation or item not found.' }, 404);
    }

    const matchesDelete =
      reservation.delete_token_hash && constantTimeEqualStr(incomingHash, reservation.delete_token_hash);
    const matchesUpload = constantTimeEqualStr(incomingHash, reservation.token_hash);
    if (!matchesDelete && !matchesUpload) {
      return c.json({ error: 'Invalid delete or upload token.' }, 403);
    }

    // Delete any R2 object first, then mark reservation cancelled (so late-finish streams are rejected)
    if (reservation.r2_key) {
      await c.env.FILES.delete(reservation.r2_key);
    }
    await c.env.DB
      .prepare("UPDATE upload_reservations SET status = 'cancelled', r2_key = NULL WHERE id = ?")
      .bind(reservation.id)
      .run();

    return c.json({ ok: true, id: reservation.id, message: 'Reservation cancelled.' });
  });

  // 2b. Convert validated DOC/DOCX to PDF via headless LibreOffice microservice (when configured)
  app.post('/api/convert-word', async (c) => {
    const converterBase = (c.env.WORD_CONVERTER_URL ?? '').trim().replace(/\/+$/, '');
    if (!converterBase) {
      return c.json(
        {
          error:
            'Word-to-PDF conversion is coming soon on this server. Please export your document to PDF first.',
        },
        503
      );
    }

    const ip = getClientIp(c.req.raw);
    const uploadRateLimit = getUploadRateLimitConfig(c.env);
    const rate = await checkRateLimit({
      db: c.env.DB,
      key: `convert:${ip}`,
      limit: uploadRateLimit.maxUploads,
      windowMs: uploadRateLimit.windowMs,
    });

    if (!rate.allowed) {
      const windowLabel = formatRateWindowLabel(uploadRateLimit.windowSeconds);
      c.header('Retry-After', String(rate.retryAfterSeconds));
      return c.json(
        {
          error: `Conversion limit reached (${uploadRateLimit.maxUploads}/${windowLabel}). Please try again in ${rate.retryAfterSeconds}s.`,
        },
        429
      );
    }

    const encodedName = c.req.header('X-File-Name') ?? '';
    let filename = '';
    try {
      filename = decodeURIComponent(encodedName);
    } catch {
      filename = encodedName;
    }

    const ext = getPathExtension(filename);
    if (ext !== 'doc' && ext !== 'docx') {
      return c.json({ error: 'Only .doc and .docx Word files can be converted to PDF.' }, 400);
    }

    const declaredSize = Number.parseInt(c.req.header('Content-Length') ?? '0', 10);
    if (!c.req.raw.body) {
      return c.json({ error: 'Empty Word document stream.' }, 400);
    }
    if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
      return c.json({ error: 'Valid Content-Length header is required.' }, 411);
    }

    const sizeLimit = FILE_SIZE_LIMITS.document;
    if (declaredSize > sizeLimit) {
      const mb = Math.round(sizeLimit / (1024 * 1024));
      return c.json({ error: `Word file exceeds the ${mb} MB maximum limit.` }, 413);
    }

    const now = Date.now();
    const sourceId = (c.req.header('X-Source-Id') ?? '').trim();
    const deleteToken = (c.req.header('X-Delete-Token') ?? '').trim();
    const turnstileToken = c.req.header('X-Turnstile-Token') ?? '';

    if (sourceId || deleteToken) {
      const validTicket = await verifySourceUploadTicket({
        db: c.env.DB,
        sourceId,
        deleteToken,
        now,
      });
      if (!validTicket) {
        return c.json({ error: 'Invalid or expired source upload token.' }, 403);
      }
    } else if (turnstileToken.trim().length > 0) {
      const turnstile = await verifyTurnstileToken({
        token: turnstileToken,
        secretKey: c.env.TURNSTILE_SECRET_KEY,
        remoteIp: ip,
      });
      if (!turnstile.ok) {
        return c.json({ error: turnstile.error ?? 'Security check failed.' }, 403);
      }
    }

    const reader = c.req.raw.body.getReader();
    const probed = await readStreamHead(reader, HEADER_PROBE_LIMIT);
    const firstChunk = probed.head;
    const actualProbeSize = probed.done ? firstChunk.byteLength : declaredSize;

    const validation = validateUploadedFileHeader({
      filename,
      category: 'document',
      sizeBytes: actualProbeSize,
      headerBytes: firstChunk,
    });
    if (!validation.ok) {
      if (!probed.done) await reader.cancel().catch(() => {});
      return c.json({ error: validation.error }, 400);
    }

    let wordBytes: Uint8Array;
    if (probed.done) {
      wordBytes = firstChunk;
    } else {
      const chunks: Uint8Array[] = [firstChunk];
      let total = firstChunk.byteLength;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > sizeLimit || total > declaredSize) {
            await reader.cancel().catch(() => {});
            return c.json({ error: 'Word upload exceeded declared size limit.' }, 413);
          }
          chunks.push(value);
        }
      }
      if (total !== declaredSize) {
        return c.json({ error: 'Upload stream interrupted or incomplete.' }, 400);
      }
      wordBytes = new Uint8Array(total);
      let off = 0;
      for (const ch of chunks) {
        wordBytes.set(ch, off);
        off += ch.byteLength;
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-File-Ext': validation.meta.extension,
    };
    const converterSecret = (c.env.WORD_CONVERTER_SECRET ?? '').trim();
    if (converterSecret) {
      headers['Authorization'] = `Bearer ${converterSecret}`;
    }

    let convRes: Response;
    try {
      const bodyCopy = new Uint8Array(wordBytes.byteLength);
      bodyCopy.set(wordBytes);
      convRes = await fetch(`${converterBase}/convert`, {
        method: 'POST',
        headers,
        body: bodyCopy,
        signal: AbortSignal.timeout(45_000),
      });
    } catch {
      return c.json({ error: 'Word-to-PDF converter service timed out or could not be reached.' }, 502);
    }

    if (!convRes.ok) {
      const errBody = (await convRes.json().catch(() => ({}))) as { error?: string };
      return c.json(
        { error: errBody.error || `Word-to-PDF conversion failed (${convRes.status}).` },
        502
      );
    }

    const pdfBytes = new Uint8Array(await convRes.arrayBuffer());
    if (pdfBytes.byteLength < 8 || pdfBytes.byteLength > sizeLimit) {
      return c.json({ error: 'Converted PDF has invalid size.' }, 502);
    }
    const pdfSig = new TextDecoder('ascii').decode(pdfBytes.subarray(0, Math.min(32, pdfBytes.byteLength)));
    if (!pdfSig.includes('%PDF-')) {
      return c.json({ error: 'Converter returned invalid PDF content.' }, 502);
    }

    const responseHeaders: Record<string, string> = {
      'Content-Type': 'application/pdf',
      'Content-Length': String(pdfBytes.byteLength),
      'Cache-Control': 'no-store',
    };
    const ticketSecret = getConvertedTicketSecret(c.env);
    if (ticketSecret) {
      responseHeaders['X-Converted-Upload-Ticket'] = await createConvertedPdfUploadTicket({
        secret: ticketSecret,
        sizeBytes: pdfBytes.byteLength,
        ip,
        now: Date.now(),
      });
    }

    return new Response(pdfBytes, {
      status: 200,
      headers: responseHeaders,
    });
  });

  // 3. Fast QR resolution route (GET /f/:id, /p/:id, any case) + raw file route
  const handleServeQrItem = async (
    c: Context<{ Bindings: Env }>,
    isRawRoute: boolean
  ): Promise<Response> => {
    const rawId = (c.req.param('id') ?? '').trim();
    const lookupKey = rawId.toUpperCase();
    const isGet = c.req.method.toUpperCase() === 'GET';
    const downloadMode = c.req.query('download') === '1';
    const rawMode = isRawRoute || c.req.query('raw') === '1';
    const rangeHeader = c.req.header('Range') ?? null;
    const canonicalCacheUrl = new URL(`/f/${lookupKey}`, c.req.url).toString();

    // Edge cache check (only for bare GET /f/:id or /p/:id without Range, raw, or ?download=1)
    const cache = typeof caches !== 'undefined'
      ? (caches as unknown as { default: Cache }).default
      : null;

    if (cache && isGet && !rangeHeader && !downloadMode && !rawMode) {
      const cached = await cache.match(canonicalCacheUrl);
      if (cached) {
        await runInBackground(c, recordItemAccess(c.env.DB, lookupKey));
        return cached;
      }
    }

    const row = await c.env.DB
      .prepare('SELECT * FROM links_files WHERE id = ? COLLATE NOCASE')
      .bind(rawId)
      .first<LinkFileRow>();

    const appName = c.env.APP_NAME ?? 'Azhar Kashaf Center';
    const homeUrl = c.env.FRONTEND_URL ?? '/';

    if (!row) {
      const pending = await c.env.DB
        .prepare('SELECT status, expires_at FROM upload_reservations WHERE id = ? COLLATE NOCASE')
        .bind(rawId)
        .first<{ status: string | null; expires_at: number }>();

      if (pending && pending.status === 'reserved' && pending.expires_at > Date.now()) {
        return c.html(
          renderStatusHtml({
            title: 'File Not Ready Yet',
            heading: 'This file is still uploading',
            message: 'The uploader is still finishing this upload. Please wait a moment and try again.',
            appName,
            homeUrl,
          }),
          404,
          { 'Cache-Control': 'no-store' }
        );
      }

      return c.html(
        renderStatusHtml({
          title: 'QR Link Not Found',
          heading: 'This QR code link was not found',
          message: 'The link may have been mistyped or no longer exists.',
          appName,
          homeUrl,
        }),
        404,
        { 'Cache-Control': 'no-store' }
      );
    }

    if (row.status === 'removed') {
      const msg = row.removed_reason === 'cleanup_fifo'
        ? 'This file was removed to free up storage.'
        : 'This file was deleted and is no longer available.';
      return c.html(
        renderStatusHtml({
          title: 'File Removed',
          heading: msg,
          message: 'Free storage capacity is recycled automatically from oldest uploads first so new QR codes keep working.',
          appName,
          homeUrl,
        }),
        410,
        { 'Cache-Control': 'no-store' }
      );
    }

    if (row.status === 'blocked') {
      return c.html(
        renderStatusHtml({
          title: 'Link Unavailable',
          heading: 'This item has been blocked',
          message: 'This content was disabled by the administrator for violating service guidelines.',
          appName,
          homeUrl,
        }),
        451,
        { 'Cache-Control': 'no-store' }
      );
    }

    if (row.source_tab === 'text' && row.text_content !== null && row.text_content !== undefined) {
      if (isRawRoute) {
        return c.text(row.text_content, 200, {
          'Cache-Control': 'public, max-age=0, s-maxage=300, must-revalidate',
          'X-Content-Type-Options': 'nosniff',
        });
      }
      const reportUrl = homeUrl !== '/' ? `${homeUrl.replace(/\/$/, '')}/report?id=${encodeURIComponent(row.id)}` : '';
      const html = renderTextQrHtml({
        text: row.text_content,
        appName,
        homeUrl,
        reportUrl,
      });
      const response = new Response(html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=0, s-maxage=300, must-revalidate',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
        },
      });
      if (cache && isGet && !rangeHeader && !downloadMode && !rawMode) {
        await runInBackground(c, cache.put(canonicalCacheUrl, response.clone()));
      }
      await runInBackground(c, recordItemAccess(c.env.DB, row.id));
      return response;
    }

    if (row.type === 'link') {
      if (isRawRoute) {
        return c.text('File not found', 404);
      }
      if (!row.target_url) {
        return c.text('Invalid redirect target', 404);
      }
      const response = new Response(null, {
        status: 302,
        headers: {
          Location: row.target_url,
          'Cache-Control': 'public, max-age=0, s-maxage=300, must-revalidate',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
        },
      });
      if (cache && isGet) {
        runInBackground(c, cache.put(canonicalCacheUrl, response.clone()));
      }
      if (isGet) {
        await runInBackground(c, recordItemAccess(c.env.DB, row.id, 'link'));
      }
      return response;
    }

    if (!row.r2_key) {
      return c.text('File reference missing', 404);
    }

    if (isBlockedSvgRow(row)) {
      return c.text('SVG files are not allowed for security reasons.', 415, {
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
    }

    const safeFilename = sanitizeDisplayFilename(row.original_name ?? `${row.id}`);
    const officeExt = getOfficeExtension(row);

    // Office documents (DOC, DOCX, XLS, XLSX, PPT, PPTX) render the full-screen Microsoft Office Online viewer page
    if (officeExt && !rawMode && !downloadMode) {
      const rawFilename = buildOfficeRawFilename(safeFilename, officeExt);
      const encodedRawName = encodeURIComponent(rawFilename);
      const origin = new URL(c.req.url).origin;
      const rawPublicUrl = `${origin}/f/${row.id}/raw/${encodedRawName}`;
      const downloadUrl = `/f/${row.id}/raw/${encodedRawName}?download=1`;
      const nonce = generateRandomToken(16);

      const html = renderOfficeViewerHtml({
        filename: safeFilename,
        extension: officeExt,
        rawPublicUrl,
        downloadUrl,
        nonce,
        appName,
      });

      const response = new Response(html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
          'Content-Security-Policy': [
            "default-src 'none'",
            "style-src 'unsafe-inline'",
            `script-src 'nonce-${nonce}'`,
            'frame-src https://view.officeapps.live.com',
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
          ].join('; '),
          'Cache-Control': 'public, max-age=0, s-maxage=3600, must-revalidate',
          ETag: `"office-viewer-${row.id}-${row.created_at}"`,
        },
      });

      if (cache && isGet && !rangeHeader) {
        runInBackground(c, cache.put(canonicalCacheUrl, response.clone()));
      }
      if (isGet) {
        await runInBackground(c, recordItemAccess(c.env.DB, row.id, row.type));
      }
      return response;
    }

    const parsedRange = parseByteRange(rangeHeader, row.size_bytes);
    if (parsedRange === 'invalid') {
      return new Response('Requested Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${row.size_bytes}` },
      });
    }

    const r2Object = parsedRange
      ? await c.env.FILES.get(row.r2_key, {
          range: { offset: parsedRange.offset, length: parsedRange.length },
        })
      : await c.env.FILES.get(row.r2_key);

    if (!r2Object) {
      return c.html(
        renderStatusHtml({
          title: 'File Removed',
          heading: 'This file was removed to free up storage.',
          message: 'The requested file is no longer present in storage.',
          appName,
          homeUrl,
        }),
        410,
        { 'Cache-Control': 'no-store' }
      );
    }

    const disposition = downloadMode
      ? `attachment; filename="${safeFilename}"`
      : `inline; filename="${safeFilename}"`;

    const contentType = row.mime_type
      ?? (isPdfRow(row) ? 'application/pdf' : 'application/octet-stream');

    const cspKind = row.type === 'image'
      ? 'image'
      : row.type === 'video'
        ? 'video'
        : officeExt
          ? 'office'
          : 'pdf';

    const headers = new Headers({
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Disposition': disposition,
      'Accept-Ranges': 'bytes',
      'Content-Security-Policy': getFileCspHeader(cspKind),
      'Cache-Control': 'public, max-age=0, s-maxage=3600, must-revalidate',
      ETag: `"${row.id}-${row.created_at}"`,
      Vary: 'Range',
    });

    if (parsedRange) {
      headers.set('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${row.size_bytes}`);
      headers.set('Content-Length', String(parsedRange.length));
      return new Response(r2Object.body, { status: 206, headers });
    }

    headers.set('Content-Length', String(row.size_bytes));
    const response = new Response(r2Object.body, { status: 200, headers });

    // Edge cache canonical /f/:id files under 15 MB to reduce R2 read counts on heavily scanned QRs
    if (cache && isGet && !rawMode && !downloadMode && !officeExt && row.size_bytes <= 15 * 1024 * 1024) {
      runInBackground(c, cache.put(canonicalCacheUrl, response.clone()));
    }
    if (isGet && !isRawRoute) {
      await runInBackground(c, recordItemAccess(c.env.DB, row.id, row.type));
    }

    return response;
  };

  for (const prefix of ['f', 'F', 'p', 'P']) {
    app.get(`/${prefix}/:id`, (c) => handleServeQrItem(c, false));
    app.get(`/${prefix}/:id/:sub`, (c) => {
      if ((c.req.param('sub') ?? '').toLowerCase() !== 'raw') {
        return c.notFound();
      }
      return handleServeQrItem(c, true);
    });
    app.get(`/${prefix}/:id/:sub/:filename`, (c) => {
      if ((c.req.param('sub') ?? '').toLowerCase() !== 'raw') {
        return c.notFound();
      }
      return handleServeQrItem(c, true);
    });
  }

  // 4. Uploader self-delete using deleteToken (accepts /api/f/:id, /api/p/:id in any case)
  const handleSelfDelete = async (c: Context<{ Bindings: Env }>) => {
    const rawId = (c.req.param('id') ?? '').trim();
    let token = c.req.header('X-Delete-Token') ?? c.req.query('token') ?? '';
    if (!token) {
      try {
        const body = (await c.req.json()) as { deleteToken?: string };
        token = body.deleteToken ?? '';
      } catch {
        // Ignore empty body
      }
    }

    if (!token) {
      return c.json({ error: 'Delete token is required.' }, 401);
    }

    const row = await c.env.DB
      .prepare('SELECT * FROM links_files WHERE id = ? COLLATE NOCASE')
      .bind(rawId)
      .first<LinkFileRow>();

    if (!row) {
      return c.json({ error: 'Item not found.' }, 404);
    }
    if (row.status !== 'active') {
      return c.json({ error: 'Item is already removed or blocked.' }, 410);
    }

    const incomingHash = await sha256Hex(token);
    if (!row.delete_token_hash || !constantTimeEqualStr(incomingHash, row.delete_token_hash)) {
      return c.json({ error: 'Invalid delete token.' }, 403);
    }

    if (row.r2_key) {
      await c.env.FILES.delete(row.r2_key);
    }

    const statements: D1PreparedStatement[] = [
      c.env.DB
        .prepare("UPDATE links_files SET status = 'removed', removed_reason = 'uploader_delete' WHERE id = ?")
        .bind(row.id),
    ];
    if (row.size_bytes > 0) {
      statements.push(
        c.env.DB
          .prepare('UPDATE storage_stats SET total_bytes = MAX(0, total_bytes - ?) WHERE id = 1')
          .bind(row.size_bytes)
      );
    }

    await c.env.DB.batch(statements);
    await purgeShortLinkCache(new URL(c.req.url).origin, row.id);

    return c.json({ ok: true, id: row.id, message: 'Deleted successfully.' });
  };

  for (const prefix of ['f', 'F', 'p', 'P']) {
    app.delete(`/api/${prefix}/:id`, handleSelfDelete);
  }

  // 4b. Multi-file Bundle Creation ("Overall" QR tab)
  app.post('/api/bundles', async (c) => {
    const ip = getClientIp(c.req.raw);
    const rate = await checkRateLimit({
      db: c.env.DB,
      key: `bundle:${ip}`,
      limit: 20,
      windowMs: HOUR_MS,
    });
    if (!rate.allowed) {
      return c.json(
        { error: 'Too many bundle requests. Please wait and try again later.' },
        429
      );
    }

    let body: { fileIds?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    if (!Array.isArray(body.fileIds)) {
      return c.json({ error: 'fileIds must be an array.' }, 400);
    }

    const cleanedIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of body.fileIds) {
      if (typeof raw !== 'string') {
        return c.json({ error: 'Each fileId must be a string.' }, 400);
      }
      const id = raw.trim();
      if (!/^[A-Za-z0-9_-]{4,24}$/.test(id)) {
        return c.json({ error: 'Invalid file ID format.' }, 400);
      }
      const upper = id.toUpperCase();
      if (seen.has(upper)) {
        return c.json({ error: 'Duplicate file IDs are not allowed in a bundle.' }, 400);
      }
      seen.add(upper);
      cleanedIds.push(id);
    }

    if (cleanedIds.length < 1) {
      return c.json({ error: 'Please upload at least 1 file for the bundle.' }, 400);
    }
    if (cleanedIds.length > BUNDLE_MAX_FILES) {
      return c.json({ error: `A bundle can contain at most ${BUNDLE_MAX_FILES} files.` }, 400);
    }

    // Load and validate every referenced file from D1 (must be active image/document)
    const placeholders = cleanedIds.map(() => '?').join(', ');
    const queryRes = await c.env.DB
      .prepare(
        `SELECT id, type, original_name, mime_type, size_bytes, status
         FROM links_files
         WHERE id IN (${placeholders})`
      )
      .bind(...cleanedIds)
      .all<Pick<LinkFileRow, 'id' | 'type' | 'original_name' | 'mime_type' | 'size_bytes' | 'status'>>();

    const rowMap = new Map<string, Pick<LinkFileRow, 'id' | 'type' | 'original_name' | 'mime_type' | 'size_bytes' | 'status'>>();
    for (const row of queryRes.results ?? []) {
      rowMap.set(row.id.toUpperCase(), row);
    }

    const orderedRows: Array<Pick<LinkFileRow, 'id' | 'type' | 'original_name' | 'mime_type' | 'size_bytes' | 'status'>> = [];
    let totalBytes = 0;

    for (const id of cleanedIds) {
      const row = rowMap.get(id.toUpperCase());
      if (!row || row.status !== 'active') {
        return c.json({ error: 'One or more uploaded files are missing or no longer active.' }, 400);
      }
      if (row.type !== 'image' && row.type !== 'document') {
        return c.json({ error: 'Bundles only support image and document files.' }, 400);
      }
      totalBytes += Math.max(0, row.size_bytes);
      orderedRows.push(row);
    }

    if (totalBytes > BUNDLE_MAX_TOTAL_BYTES) {
      return c.json({ error: 'Bundle exceeds the 25 MB total size limit.' }, 413);
    }

    // Generate unguessable random bundle ID (12 chars) and delete token
    let bundleId = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = generateShortId(12);
      const exists = await c.env.DB
        .prepare('SELECT id FROM bundles WHERE id = ?')
        .bind(candidate)
        .first<{ id: string }>();
      if (!exists) {
        bundleId = candidate;
        break;
      }
    }
    if (!bundleId) {
      return c.json({ error: 'Could not allocate a unique bundle ID. Please retry.' }, 500);
    }

    const deleteToken = generateRandomToken(24);
    const deleteTokenHash = await sha256Hex(deleteToken);
    const now = Date.now();

    const stmts: D1PreparedStatement[] = [
      c.env.DB
        .prepare(
          `INSERT INTO bundles (id, delete_token_hash, file_count, total_bytes, created_at, status, source_tab, retention_type)
           VALUES (?, ?, ?, ?, ?, 'active', 'overall', 'long')`
        )
        .bind(bundleId, deleteTokenHash, orderedRows.length, totalBytes, now),
    ];

    orderedRows.forEach((row, idx) => {
      stmts.push(
        c.env.DB
          .prepare(
            `INSERT INTO bundle_items (bundle_id, file_id, sort_order)
             VALUES (?, ?, ?)`
          )
          .bind(bundleId, row.id, idx),
        c.env.DB
          .prepare(
            `UPDATE links_files SET source_tab = 'overall', retention_type = 'long' WHERE id = ?`
          )
          .bind(row.id)
      );
    });

    await c.env.DB.batch(stmts);

    const origin = new URL(c.req.url).origin;
    const shortUrl = `${origin}/b/${bundleId}`;

    return c.json(
      {
        id: bundleId,
        type: 'bundle' as const,
        shortUrl,
        deleteToken,
        fileCount: orderedRows.length,
        sizeBytes: totalBytes,
        createdAt: now,
      },
      201
    );
  });

  // Serve Shared Files bundle page
  const handleServeBundle = async (c: Context<{ Bindings: Env }>) => {
    const rawId = (c.req.param('id') ?? '').trim();
    if (!/^[A-Za-z0-9_-]{6,24}$/.test(rawId)) {
      return c.html(
        renderStatusHtml({
          title: 'Link Expired',
          heading: 'This link has expired',
          message: 'This shared bundle link is invalid or is no longer available.',
          appName: c.env.APP_NAME,
          homeUrl: c.env.FRONTEND_URL,
        }),
        404
      );
    }

    const bundle = await c.env.DB
      .prepare('SELECT * FROM bundles WHERE id = ? COLLATE NOCASE')
      .bind(rawId)
      .first<BundleRow>();

    if (!bundle || bundle.status !== 'active') {
      return c.html(
        renderStatusHtml({
          title: 'Link Expired',
          heading: 'This link has expired',
          message:
            bundle?.status === 'blocked'
              ? 'This shared bundle has been disabled.'
              : 'This shared bundle has expired or was removed to free up storage.',
          appName: c.env.APP_NAME,
          homeUrl: c.env.FRONTEND_URL,
        }),
        410
      );
    }

    const itemsRes = await c.env.DB
      .prepare(
        `SELECT lf.id, lf.type, lf.original_name, lf.mime_type, lf.size_bytes, lf.status
         FROM bundle_items bi
         INNER JOIN links_files lf ON lf.id = bi.file_id
         WHERE bi.bundle_id = ?
         ORDER BY bi.sort_order ASC`
      )
      .bind(bundle.id)
      .all<Pick<LinkFileRow, 'id' | 'type' | 'original_name' | 'mime_type' | 'size_bytes' | 'status'>>();

    const activeFiles = (itemsRes.results ?? [])
      .filter((f) => f.status === 'active' && (f.type === 'image' || f.type === 'document'))
      .map((f) => ({
        id: f.id,
        originalName: f.original_name ?? 'file',
        mimeType: f.mime_type ?? 'application/octet-stream',
        sizeBytes: f.size_bytes,
        type: f.type as 'image' | 'document',
      }));

    if (activeFiles.length === 0) {
      return c.html(
        renderStatusHtml({
          title: 'Link Expired',
          heading: 'This link has expired',
          message: 'All files in this bundle have been removed or expired.',
          appName: c.env.APP_NAME,
          homeUrl: c.env.FRONTEND_URL,
        }),
        410
      );
    }

    const totalBytes = activeFiles.reduce((sum, f) => sum + Math.max(0, f.sizeBytes), 0);
    const html = renderBundlePageHtml({
      bundleId: bundle.id,
      files: activeFiles,
      totalBytes,
      createdAt: bundle.created_at,
      appName: c.env.APP_NAME,
      homeUrl: c.env.FRONTEND_URL,
    });

    const headers = new Headers({
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Security-Policy':
        "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    });
    return new Response(html, { status: 200, headers });
  };

  // Serve individual file belonging to an active bundle
  const handleServeBundleFile = async (c: Context<{ Bindings: Env }>) => {
    const rawBundleId = (c.req.param('id') ?? '').trim();
    const rawFileId = (c.req.param('fileId') ?? '').trim();
    if (!/^[A-Za-z0-9_-]{6,24}$/.test(rawBundleId) || !/^[A-Za-z0-9_-]{4,24}$/.test(rawFileId)) {
      return c.json({ error: 'File not found.' }, 404);
    }

    const row = await c.env.DB
      .prepare(
        `SELECT lf.*
         FROM bundle_items bi
         INNER JOIN bundles b ON b.id = bi.bundle_id
         INNER JOIN links_files lf ON lf.id = bi.file_id
         WHERE b.id = ? COLLATE NOCASE
           AND lf.id = ? COLLATE NOCASE
           AND b.status = 'active'
           AND lf.status = 'active'
         LIMIT 1`
      )
      .bind(rawBundleId, rawFileId)
      .first<LinkFileRow>();

    if (!row || !row.r2_key || isBlockedSvgRow(row)) {
      return c.html(
        renderStatusHtml({
          title: 'Link Expired',
          heading: 'This link has expired',
          message: 'This file is no longer available.',
          appName: c.env.APP_NAME,
          homeUrl: c.env.FRONTEND_URL,
        }),
        410
      );
    }

    const obj = await c.env.FILES.get(row.r2_key);
    if (!obj) {
      return c.html(
        renderStatusHtml({
          title: 'Link Expired',
          heading: 'This link has expired',
          message: 'This file is no longer available.',
          appName: c.env.APP_NAME,
          homeUrl: c.env.FRONTEND_URL,
        }),
        410
      );
    }

    const forceDownload = c.req.query('download') === '1';
    const isPdf = isPdfRow(row);
    const isImage = row.type === 'image';
    const safeName = sanitizeDisplayFilename(row.original_name ?? 'file');
    const safeAsciiName = safeName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const disposition = forceDownload || (!isImage && !isPdf) ? 'attachment' : 'inline';

    const headers = new Headers();
    headers.set('Content-Type', row.mime_type || 'application/octet-stream');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set(
      'Content-Disposition',
      `${disposition}; filename="${safeAsciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
    );
    headers.set('Cache-Control', 'private, max-age=300');
    headers.set(
      'Content-Security-Policy',
      isImage ? getFileCspHeader('image') : isPdf ? getFileCspHeader('pdf') : getFileCspHeader('office')
    );

    return new Response(obj.body, { status: 200, headers });
  };

  // Self-delete a bundle and its files using deleteToken
  const handleDeleteBundle = async (c: Context<{ Bindings: Env }>) => {
    const rawId = (c.req.param('id') ?? '').trim();
    let token = c.req.header('X-Delete-Token')?.trim() ?? '';
    if (!token) {
      try {
        const body = (await c.req.json()) as { deleteToken?: string };
        token = (body.deleteToken ?? '').trim();
      } catch {
        // ignore missing json
      }
    }
    if (!rawId || !token) {
      return c.json({ error: 'Delete token is required.' }, 400);
    }

    const bundle = await c.env.DB
      .prepare('SELECT * FROM bundles WHERE id = ? COLLATE NOCASE')
      .bind(rawId)
      .first<BundleRow>();

    if (!bundle) {
      return c.json({ error: 'Bundle not found.' }, 404);
    }

    const providedHash = await sha256Hex(token);
    if (!bundle.delete_token_hash || !constantTimeEqualStr(providedHash, bundle.delete_token_hash)) {
      return c.json({ error: 'Invalid delete token.' }, 403);
    }

    if (bundle.status === 'removed') {
      return c.json({ ok: true, alreadyRemoved: true });
    }

    const filesRes = await c.env.DB
      .prepare(
        `SELECT lf.id, lf.r2_key, lf.size_bytes, lf.status
         FROM bundle_items bi
         INNER JOIN links_files lf ON lf.id = bi.file_id
         WHERE bi.bundle_id = ?`
      )
      .bind(bundle.id)
      .all<Pick<LinkFileRow, 'id' | 'r2_key' | 'size_bytes' | 'status'>>();

    let freedBytes = 0;
    const stmts: D1PreparedStatement[] = [
      c.env.DB
        .prepare("UPDATE bundles SET status = 'removed', removed_reason = 'user_deleted' WHERE id = ?")
        .bind(bundle.id),
    ];

    for (const file of filesRes.results ?? []) {
      if (file.status === 'active') {
        if (file.r2_key) {
          await c.env.FILES.delete(file.r2_key).catch(() => {});
        }
        await purgeShortLinkCache(c.req.url, file.id);
        freedBytes += Math.max(0, file.size_bytes);
        stmts.push(
          c.env.DB
            .prepare("UPDATE links_files SET status = 'removed', removed_reason = 'user_deleted' WHERE id = ? AND status = 'active'")
            .bind(file.id)
        );
      }
    }

    if (freedBytes > 0) {
      stmts.push(
        c.env.DB
          .prepare('UPDATE storage_stats SET total_bytes = MAX(0, total_bytes - ?) WHERE id = 1')
          .bind(freedBytes)
      );
    }

    await c.env.DB.batch(stmts);
    return c.json({ ok: true });
  };

  for (const prefix of ['b', 'B']) {
    app.get(`/${prefix}/:id`, handleServeBundle);
    app.get(`/${prefix}/:id/file/:fileId`, handleServeBundleFile);
    app.delete(`/api/${prefix}/:id`, handleDeleteBundle);
  }

  // 5. Public abuse report
  app.post('/api/report', async (c) => {
    const ip = getClientIp(c.req.raw);
    const rate = await checkRateLimit({
      db: c.env.DB,
      key: `report:${ip}`,
      limit: 10,
      windowMs: HOUR_MS,
    });
    if (!rate.allowed) {
      return c.json({ error: 'Too many reports submitted. Please try again later.' }, 429);
    }

    let body: { idOrUrl?: string; reason?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const rawRef = (body.idOrUrl ?? '').trim();
    const reason = (body.reason ?? '').trim();
    if (!rawRef || reason.length < 5 || reason.length > 500) {
      return c.json({ error: 'Please provide a valid short link/ID and a reason (5-500 characters).' }, 400);
    }

    let fileId = rawRef;
    const match = rawRef.match(/\/[fp]\/([A-Za-z0-9_-]{4,20})/i);
    if (match) {
      fileId = match[1];
    }

    if (!/^[A-Za-z0-9_-]{4,20}$/.test(fileId)) {
      return c.json({ error: 'Could not extract a valid QR short ID.' }, 400);
    }

    const existing = await c.env.DB
      .prepare('SELECT id FROM links_files WHERE id = ? COLLATE NOCASE')
      .bind(fileId)
      .first<{ id: string }>();
    const canonicalFileId = existing?.id ?? fileId;

    const now = Date.now();
    await c.env.DB
      .prepare("INSERT INTO reports (file_id, reason, time, resolved, status, updated_at) VALUES (?, ?, ?, 0, 'open', ?)")
      .bind(canonicalFileId, reason, now, now)
      .run();

    return c.json({ ok: true, message: 'Thank you. Your report has been logged for owner review.' }, 201);
  });

  return app;
}
