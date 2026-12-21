import { Hono } from 'hono';
import type { Context } from 'hono';
import type {
  AdminSessionRow,
  AdminUserRow,
  CleanupLogRow,
  Env,
  LinkFileRow,
  ReportRow,
  ReportStatus,
} from '../types';
import { buildAdminAnalytics, recordDailyStorageSnapshot } from '../services/analytics';
import { GEMINI_MODEL_CONFIG } from '../config/geminiModels';
import { computeRetentionStatus, RETENTION_RULES } from '../config/retention';
import {
  constantTimeEqualStr,
  createSessionToken,
  formatSecurityCodeGrouped,
  generateRandomToken,
  generateSecurityCode,
  hashPassword,
  isValidSecurityCodeFormat,
  normalizeSecurityCodeInput,
  sha256Hex,
  verifyPassword,
  verifySignedSessionToken,
} from '../services/cryptoUtils';
import { checkRateLimit, clearRateLimit, getClientIp, isRateLimited } from '../services/rateLimit';
import { verifyTurnstileToken } from '../services/turnstile';
import {
  buildEmailChangedNoticeEmail,
  buildEmailChangeOtpEmail,
  buildPasswordResetEmail,
  sendEmail,
  sendEmailDetailed,
} from '../services/email';
import {
  getStorageStats,
  previewStorageCleanup,
  purgeShortLinkCache,
  reconcileStorageStats,
  runStorageCleanup,
  STORAGE_LIMIT_BYTES,
} from '../services/cleanup';
import {
  encryptGeminiApiKey,
  getExtractSettings,
  listMaskedKeysForAdmin,
  maskGeminiApiKey,
  testGeminiKeyById,
  validateGeminiApiKeyFormat,
} from '../services/geminiKeys';

const SESSION_COOKIE_NAME = 'ck_admin_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const RESET_TTL_MS = 30 * 60 * 1000; // 30 minutes
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MIN_PASSWORD_LENGTH = 8;
const EMAIL_CHANGE_COOLDOWN_DAYS = 7;
const EMAIL_CHANGE_COOLDOWN_MS = EMAIL_CHANGE_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
const SECURITY_CODE_FAIL_LIMIT = 5;
const SECURITY_CODE_FAIL_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const SECURITY_CODE_LOCK_WINDOW_MS = 30 * 60 * 1000; // 30 minutes
const REQUIRED_CSRF_HEADER = 'AzharKashafAdmin';

function maskEmail(email: string): string {
  const trimmed = email.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) return '*****';
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const prefix = local.slice(0, local.length > 2 ? 2 : 1);
  return `${prefix}*****@${domain}`;
}

function isValidEmailFormat(email: string): boolean {
  if (!email || email.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

async function verifySecurityCodeWithRateLimit(params: {
  db: D1Database;
  admin: AdminUserRow;
  rawCode: string;
  ip: string;
  actionScope: string;
}): Promise<{ ok: true } | { ok: false; status: 400 | 401 | 429; error: string }> {
  const { db, admin, rawCode, ip, actionScope } = params;
  const now = Date.now();
  const ownerLockKey = `sec_code_lock:owner:${actionScope}`;
  const ipLockKey = `sec_code_lock:ip:${actionScope}:${ip}`;
  const ownerFailKey = `sec_code_fail:owner:${actionScope}`;
  const ipFailKey = `sec_code_fail:ip:${actionScope}:${ip}`;

  const [ownerLock, ipLock] = await Promise.all([
    isRateLimited({ db, key: ownerLockKey, limit: 1, windowMs: SECURITY_CODE_LOCK_WINDOW_MS }),
    isRateLimited({ db, key: ipLockKey, limit: 1, windowMs: SECURITY_CODE_LOCK_WINDOW_MS }),
  ]);
  if (ownerLock.limited || ipLock.limited) {
    const waitSec = Math.max(ownerLock.retryAfterSeconds, ipLock.retryAfterSeconds);
    return {
      ok: false,
      status: 429,
      error: `Too many failed security code attempts. Try again in ${Math.ceil(waitSec / 60)} minute(s).`,
    };
  }

  if (!admin.security_code_hash || !admin.security_code_salt) {
    return {
      ok: false,
      status: 400,
      error: 'Security Code has not been generated yet. Generate one in Account and Sessions first.',
    };
  }

  const normalized = normalizeSecurityCodeInput(rawCode);
  const validFormat = isValidSecurityCodeFormat(normalized);
  const codeMatches = validFormat
    ? await verifyPassword(normalized, admin.security_code_hash, admin.security_code_salt)
    : false;

  if (!codeMatches) {
    const [ownerFail, ipFail] = await Promise.all([
      checkRateLimit({
        db,
        key: ownerFailKey,
        limit: SECURITY_CODE_FAIL_LIMIT,
        windowMs: SECURITY_CODE_FAIL_WINDOW_MS,
      }),
      checkRateLimit({
        db,
        key: ipFailKey,
        limit: SECURITY_CODE_FAIL_LIMIT,
        windowMs: SECURITY_CODE_FAIL_WINDOW_MS,
      }),
    ]);

    const lockedNow =
      !ownerFail.allowed ||
      !ipFail.allowed ||
      ownerFail.remaining === 0 ||
      ipFail.remaining === 0;

    if (lockedNow) {
      await Promise.all([
        checkRateLimit({ db, key: ownerLockKey, limit: 1, windowMs: SECURITY_CODE_LOCK_WINDOW_MS }),
        checkRateLimit({ db, key: ipLockKey, limit: 1, windowMs: SECURITY_CODE_LOCK_WINDOW_MS }),
        db
          .prepare('INSERT INTO login_attempts (time, ip, success, event) VALUES (?, ?, 0, ?)')
          .bind(now, ip, `security_code_locked (${actionScope})`)
          .run(),
      ]);
      return {
        ok: false,
        status: 429,
        error: 'Too many failed security code attempts. Action locked for 30 minutes.',
      };
    }

    await db
      .prepare('INSERT INTO login_attempts (time, ip, success, event) VALUES (?, ?, 0, ?)')
      .bind(now, ip, `security_code_failed (${actionScope})`)
      .run();

    return {
      ok: false,
      status: 401,
      error: 'Invalid credentials or security code.',
    };
  }

  await Promise.all([
    clearRateLimit(db, ownerFailKey),
    clearRateLimit(db, ipFailKey),
    clearRateLimit(db, ownerLockKey),
    clearRateLimit(db, ipLockKey),
  ]);

  return { ok: true };
}
const VALID_REPORT_STATUSES: ReportStatus[] = ['open', 'reviewing', 'resolved', 'dismissed'];
const VALID_FILE_SORT_COLUMNS: Record<string, string> = {
  created_at: 'created_at',
  size_bytes: 'size_bytes',
  access_count: 'access_count',
  type: 'type',
  status: 'status',
};

function summarizeSessionLabel(userAgent: string | undefined): string {
  const ua = (userAgent ?? '').toLowerCase();
  if (!ua) return 'Admin Browser';
  const device = /ipad|tablet/.test(ua)
    ? 'Tablet'
    : /mobi|android|iphone/.test(ua)
    ? 'Mobile'
    : 'Desktop';
  const browser = ua.includes('edg/')
    ? 'Edge'
    : ua.includes('firefox/')
    ? 'Firefox'
    : ua.includes('chrome/') && !ua.includes('edg/')
    ? 'Chrome'
    : ua.includes('safari/') && !ua.includes('chrome/')
    ? 'Safari'
    : 'Browser';
  return `${browser} · ${device}`;
}

function parseDateFilter(raw: string | undefined, endOfDay: boolean): number | null | 'invalid' {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (/^\d{10,15}$/.test(trimmed)) {
    const ms = Number.parseInt(trimmed, 10);
    return Number.isFinite(ms) ? ms : 'invalid';
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed}${endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z'}`);
    return Number.isFinite(ms) ? ms : 'invalid';
  }
  return 'invalid';
}

function parseRetentionDays(
  value: number | null | undefined,
  fallback: number | null
): number | null | 'invalid' {
  if (value === undefined) return fallback;
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 1 || value > 3650) return 'invalid';
  return value;
}

export function parseAllowedOrigins(env: Env, requestUrl: string): string[] {
  const configured = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const reqOrigin = new URL(requestUrl).origin;
  const set = new Set<string>(configured);

  // Automatically allow localhost dev origins only when the Worker itself is hit on localhost/test
  const reqHost = new URL(requestUrl).hostname;
  if (reqHost === 'localhost' || reqHost === '127.0.0.1' || reqHost === 'test.local') {
    set.add('http://localhost:5173');
    set.add('http://127.0.0.1:5173');
    set.add(reqOrigin);
  }
  return Array.from(set);
}

function getCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function buildSessionCookieHeader(params: {
  value: string;
  maxAgeSeconds: number;
  requestUrl: string;
  sameOrigin?: boolean;
}): string {
  const { value, maxAgeSeconds, requestUrl, sameOrigin = false } = params;
  const isHttps = new URL(requestUrl).protocol === 'https:';
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'Path=/api/admin',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps) {
    parts.push('Secure');
    parts.push(sameOrigin ? 'SameSite=Strict' : 'SameSite=None');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

async function authenticateAdminSession(
  c: Context<{ Bindings: Env }>
): Promise<{ admin: AdminUserRow; tokenHash: string } | null> {
  const secret = c.env.SESSION_SECRET;
  if (!secret) return null;

  const token = getCookieValue(c.req.header('Cookie'), SESSION_COOKIE_NAME);
  if (!token) return null;

  const validSig = await verifySignedSessionToken(token, secret);
  if (!validSig) return null;

  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const session = await c.env.DB
    .prepare(
      'SELECT token_hash, last_seen_at FROM admin_sessions WHERE token_hash = ? AND expires_at > ?'
    )
    .bind(tokenHash, now)
    .first<{ token_hash: string; last_seen_at: number | null }>();

  if (!session) return null;

  const admin = await c.env.DB
    .prepare('SELECT * FROM admin_user WHERE id = 1')
    .first<AdminUserRow>();

  if (!admin) return null;

  if (!session.last_seen_at || now - session.last_seen_at > 5 * 60 * 1000) {
    await c.env.DB
      .prepare('UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?')
      .bind(now, tokenHash)
      .run()
      .catch(() => {});
  }

  return { admin, tokenHash };
}

async function authenticateAdminRequest(
  c: Context<{ Bindings: Env }>
): Promise<AdminUserRow | null> {
  const auth = await authenticateAdminSession(c);
  return auth?.admin ?? null;
}

export function createAdminRoutes() {
  const app = new Hono<{ Bindings: Env }>();

  // Strict CSRF & Origin check on ALL state-changing admin routes
  app.use('*', async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next();
    }

    const origin = c.req.header('Origin');
    const allowedOrigins = parseAllowedOrigins(c.env, c.req.url);
    if (!origin || !allowedOrigins.includes(origin)) {
      return c.json({ error: 'Forbidden origin.' }, 403);
    }

    const xRequestedWith = c.req.header('X-Requested-With');
    if (xRequestedWith !== REQUIRED_CSRF_HEADER) {
      return c.json({ error: 'Missing required CSRF verification header.' }, 403);
    }

    return next();
  });

  // Safe bootstrap check (never reveals owner email or secrets)
  app.get('/bootstrap', async (c) => {
    const row = await c.env.DB
      .prepare('SELECT COUNT(*) AS cnt FROM admin_user')
      .first<{ cnt: number }>();
    return c.json({ initialized: (row?.cnt ?? 0) > 0 });
  });

  // One-time owner sign-up (permanently locked once 1 row exists)
  app.post('/signup', async (c) => {
    if (!c.env.ADMIN_EMAIL || !c.env.SESSION_SECRET) {
      return c.json({ error: 'Server admin configuration is incomplete.' }, 500);
    }

    const existing = await c.env.DB
      .prepare('SELECT COUNT(*) AS cnt FROM admin_user')
      .first<{ cnt: number }>();

    if ((existing?.cnt ?? 0) > 0) {
      return c.json({ error: 'Admin sign-up is permanently disabled.' }, 403);
    }

    let body: { email?: string; password?: string; turnstileToken?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const ip = getClientIp(c.req.raw);
    const turnstile = await verifyTurnstileToken({
      token: body.turnstileToken,
      secretKey: c.env.TURNSTILE_SECRET_KEY,
      remoteIp: ip,
    });
    if (!turnstile.ok) {
      return c.json({ error: turnstile.error ?? 'Security verification failed.' }, 403);
    }

    const submittedEmail = (body.email ?? '').trim().toLowerCase();
    const ownerEmail = c.env.ADMIN_EMAIL.trim().toLowerCase();
    if (!submittedEmail || !constantTimeEqualStr(submittedEmail, ownerEmail)) {
      return c.json({ error: 'Sign-up is restricted to the designated owner email.' }, 403);
    }

    const password = body.password ?? '';
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 256) {
      return c.json(
        { error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.` },
        400
      );
    }

    const { hashHex, saltHex } = await hashPassword(password);
    const now = Date.now();

    try {
      const insertRes = await c.env.DB
        .prepare(
          `INSERT INTO admin_user (id, email, password_hash, salt, created_at)
           VALUES (1, ?, ?, ?, ?)`
        )
        .bind(ownerEmail, hashHex, saltHex, now)
        .run();

      if (!insertRes.meta.changes) {
        return c.json({ error: 'Admin sign-up is permanently disabled.' }, 403);
      }
    } catch {
      return c.json({ error: 'Admin sign-up is permanently disabled.' }, 403);
    }

    const { token, tokenHash } = await createSessionToken(c.env.SESSION_SECRET);
    const label = summarizeSessionLabel(c.req.header('User-Agent'));
    await c.env.DB
      .prepare(
        'INSERT INTO admin_sessions (token_hash, created_at, expires_at, last_seen_at, label) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(tokenHash, now, now + SESSION_TTL_MS, now, label)
      .run();

    c.header(
      'Set-Cookie',
      buildSessionCookieHeader({
        value: token,
        maxAgeSeconds: Math.floor(SESSION_TTL_MS / 1000),
        requestUrl: c.req.url,
        sameOrigin: c.env.SAME_ORIGIN_COOKIES === 'true',
      })
    );

    return c.json({ ok: true, email: ownerEmail }, 201);
  });

  // Owner login (rate-limited + Turnstile + PBKDF2 constant-time)
  app.post('/login', async (c) => {
    if (!c.env.ADMIN_EMAIL || !c.env.SESSION_SECRET) {
      return c.json({ error: 'Server admin configuration is incomplete.' }, 500);
    }

    const ip = getClientIp(c.req.raw);
    const rateKey = `login_fail:${ip}`;
    const lockStatus = await isRateLimited({
      db: c.env.DB,
      key: rateKey,
      limit: 5,
      windowMs: LOGIN_WINDOW_MS,
    });
    if (lockStatus.limited) {
      return c.json(
        { error: `Too many failed login attempts. Try again in ${lockStatus.retryAfterSeconds}s.` },
        429
      );
    }

    let body: { email?: string; password?: string; turnstileToken?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const turnstile = await verifyTurnstileToken({
      token: body.turnstileToken,
      secretKey: c.env.TURNSTILE_SECRET_KEY,
      remoteIp: ip,
    });
    if (!turnstile.ok) {
      return c.json({ error: turnstile.error ?? 'Security verification failed.' }, 403);
    }

    const submittedEmail = (body.email ?? '').trim().toLowerCase();
    const password = body.password ?? '';
    const now = Date.now();

    const admin = await c.env.DB
      .prepare('SELECT * FROM admin_user WHERE id = 1')
      .first<AdminUserRow>();

    const expectedEmail = (admin?.email || c.env.ADMIN_EMAIL).trim().toLowerCase();
    let ok = false;
    if (
      admin &&
      expectedEmail &&
      constantTimeEqualStr(submittedEmail, expectedEmail)
    ) {
      ok = await verifyPassword(password, admin.password_hash, admin.salt);
    } else {
      // Perform dummy PBKDF2 work to keep failure timing consistent
      await hashPassword(password || 'dummy-timing-password-padding');
    }

    await c.env.DB
      .prepare('INSERT INTO login_attempts (time, ip, success) VALUES (?, ?, ?)')
      .bind(now, ip, ok ? 1 : 0)
      .run();

    if (!ok) {
      await checkRateLimit({
        db: c.env.DB,
        key: rateKey,
        limit: 5,
        windowMs: LOGIN_WINDOW_MS,
        now,
      });
      return c.json({ error: 'Invalid email or password.' }, 401);
    }

    await clearRateLimit(c.env.DB, rateKey);

    const { token, tokenHash } = await createSessionToken(c.env.SESSION_SECRET);
    const label = summarizeSessionLabel(c.req.header('User-Agent'));
    await c.env.DB
      .prepare(
        'INSERT INTO admin_sessions (token_hash, created_at, expires_at, last_seen_at, label) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(tokenHash, now, now + SESSION_TTL_MS, now, label)
      .run();

    c.header(
      'Set-Cookie',
      buildSessionCookieHeader({
        value: token,
        maxAgeSeconds: Math.floor(SESSION_TTL_MS / 1000),
        requestUrl: c.req.url,
        sameOrigin: c.env.SAME_ORIGIN_COOKIES === 'true',
      })
    );

    return c.json({ ok: true, email: admin!.email });
  });

  // Logout
  app.post('/logout', async (c) => {
    const token = getCookieValue(c.req.header('Cookie'), SESSION_COOKIE_NAME);
    if (token) {
      const tokenHash = await sha256Hex(token);
      await c.env.DB.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').bind(tokenHash).run();
    }

    c.header(
      'Set-Cookie',
      buildSessionCookieHeader({
        value: '',
        maxAgeSeconds: 0,
        requestUrl: c.req.url,
        sameOrigin: c.env.SAME_ORIGIN_COOKIES === 'true',
      })
    );
    return c.json({ ok: true });
  });

  // Forgot password (always returns uniform response; emails only ADMIN_EMAIL)
  app.post('/forgot', async (c) => {
    const ip = getClientIp(c.req.raw);
    const rate = await checkRateLimit({
      db: c.env.DB,
      key: `forgot:${ip}`,
      limit: 3,
      windowMs: LOGIN_WINDOW_MS,
    });
    if (!rate.allowed) {
      return c.json({ error: 'Too many reset requests. Please try again later.' }, 429);
    }

    let body: { email?: string; turnstileToken?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const turnstile = await verifyTurnstileToken({
      token: body.turnstileToken,
      secretKey: c.env.TURNSTILE_SECRET_KEY,
      remoteIp: ip,
    });
    if (!turnstile.ok) {
      return c.json({ error: turnstile.error ?? 'Security verification failed.' }, 403);
    }

    const uniformMessage = 'If this matches the owner account, a one-time reset link has been sent.';
    const submittedEmail = (body.email ?? '').trim().toLowerCase();
    const ownerEmail = (c.env.ADMIN_EMAIL ?? '').trim().toLowerCase();

    if (ownerEmail && submittedEmail && constantTimeEqualStr(submittedEmail, ownerEmail)) {
      const admin = await c.env.DB
        .prepare('SELECT id FROM admin_user WHERE id = 1')
        .first<{ id: number }>();

      if (admin) {
        const rawToken = generateRandomToken(43);
        const tokenHash = await sha256Hex(rawToken);
        const now = Date.now();

        await c.env.DB
          .prepare('INSERT INTO password_resets (token_hash, expires_at, used_at) VALUES (?, ?, NULL)')
          .bind(tokenHash, now + RESET_TTL_MS)
          .run();

        const baseFrontend = (c.env.FRONTEND_URL ?? new URL(c.req.url).origin).replace(/\/+$/, '');
        const resetUrl = `${baseFrontend}/#/admin/reset?token=${encodeURIComponent(rawToken)}`;
        const emailContent = buildPasswordResetEmail(resetUrl, c.env.APP_NAME ?? 'Azhar Kashaf Center');
        await sendEmail(c.env, { to: ownerEmail, ...emailContent });
      }
    }

    return c.json({ ok: true, message: uniformMessage });
  });

  // Forgot password using Owner Email + 12-char Security Code (no email required)
  app.post('/forgot-by-code', async (c) => {
    const ip = getClientIp(c.req.raw);
    let body: { email?: string; securityCode?: string; newPassword?: string; turnstileToken?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const turnstile = await verifyTurnstileToken({
      token: body.turnstileToken,
      secretKey: c.env.TURNSTILE_SECRET_KEY,
      remoteIp: ip,
    });
    if (!turnstile.ok) {
      return c.json({ error: turnstile.error ?? 'Security verification failed.' }, 403);
    }

    const submittedEmail = (body.email ?? '').trim().toLowerCase();
    const rawCode = body.securityCode ?? '';
    const newPassword = body.newPassword ?? '';

    if (!isValidEmailFormat(submittedEmail)) {
      return c.json({ error: 'Please enter a valid email address.' }, 400);
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > 256) {
      return c.json(
        { error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters long.` },
        400
      );
    }

    const admin = await c.env.DB
      .prepare('SELECT * FROM admin_user WHERE id = 1')
      .first<AdminUserRow>();

    if (!admin || !admin.security_code_hash || !admin.security_code_salt) {
      return c.json(
        {
          error:
            'Security Code reset is unavailable because no Security Code has been generated yet. Use Cloudflare Wrangler CLI to recover access.',
        },
        400
      );
    }

    // Verify Security Code with rate limits (5 fails / 15m -> 30m lock per account & IP)
    const codeCheck = await verifySecurityCodeWithRateLimit({
      db: c.env.DB,
      admin,
      rawCode,
      ip,
      actionScope: 'forgot_by_code',
    });
    if (!codeCheck.ok) {
      return c.json({ error: codeCheck.error }, codeCheck.status);
    }

    // Check email in constant time AFTER code check so we never leak whether email exists
    const emailMatches = constantTimeEqualStr(submittedEmail, admin.email.trim().toLowerCase());
    if (!emailMatches) {
      return c.json({ error: 'Invalid credentials or security code.' }, 401);
    }

    const now = Date.now();
    const { hashHex, saltHex } = await hashPassword(newPassword);
    await c.env.DB.batch([
      c.env.DB
        .prepare('UPDATE admin_user SET password_hash = ?, salt = ? WHERE id = 1')
        .bind(hashHex, saltHex),
      c.env.DB.prepare('DELETE FROM admin_sessions'),
      c.env.DB
        .prepare('INSERT INTO login_attempts (time, ip, success, event) VALUES (?, ?, 1, ?)')
        .bind(now, ip, 'password_reset_by_code'),
    ]);

    return c.json({
      ok: true,
      message: 'Password reset successfully. All sessions have been signed out. Please sign in with your new password.',
    });
  });

  // Reset password using one-time token (expires in 30 min, invalidates all sessions)
  app.post('/reset', async (c) => {
    let body: { token?: string; newPassword?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const rawToken = (body.token ?? '').trim();
    const newPassword = body.newPassword ?? '';

    if (!rawToken) {
      return c.json({ error: 'Reset token is required.' }, 400);
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > 256) {
      return c.json(
        { error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters long.` },
        400
      );
    }

    const tokenHash = await sha256Hex(rawToken);
    const now = Date.now();

    const updateReset = await c.env.DB
      .prepare(
        `UPDATE password_resets
         SET used_at = ?
         WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`
      )
      .bind(now, tokenHash, now)
      .run();

    if (!updateReset.meta.changes) {
      return c.json({ error: 'Reset link is invalid or has expired.' }, 400);
    }

    const { hashHex, saltHex } = await hashPassword(newPassword);
    await c.env.DB.batch([
      c.env.DB
        .prepare('UPDATE admin_user SET password_hash = ?, salt = ? WHERE id = 1')
        .bind(hashHex, saltHex),
      c.env.DB.prepare('DELETE FROM admin_sessions'),
    ]);

    c.header(
      'Set-Cookie',
      buildSessionCookieHeader({
        value: '',
        maxAgeSeconds: 0,
        requestUrl: c.req.url,
        sameOrigin: c.env.SAME_ORIGIN_COOKIES === 'true',
      })
    );

    return c.json({ ok: true, message: 'Password updated. Please sign in with your new password.' });
  });

  // ---- Authenticated Endpoints Below ----
  app.use('*', async (c, next) => {
    const path = c.req.path;
    if (
      path.endsWith('/bootstrap') ||
      path.endsWith('/signup') ||
      path.endsWith('/login') ||
      path.endsWith('/logout') ||
      path.endsWith('/forgot') ||
      path.endsWith('/forgot-by-code') ||
      path.endsWith('/reset')
    ) {
      return next();
    }

    const admin = await authenticateAdminRequest(c);
    if (!admin) {
      return c.json({ error: 'Unauthorized. Please log in as admin.' }, 401);
    }
    return next();
  });

  app.get('/me', async (c) => {
    const admin = await authenticateAdminRequest(c);
    if (!admin) return c.json({ error: 'Unauthorized' }, 401);
    return c.json({ authenticated: true, email: admin.email });
  });

  app.get('/stats', async (c) => {
    const stats = await getStorageStats(c.env.DB);
    const countsRes = await c.env.DB
      .prepare(
        `SELECT type, COUNT(*) AS cnt
         FROM links_files
         WHERE status = 'active'
         GROUP BY type`
      )
      .all<{ type: string; cnt: number }>();

    const countsByType: Record<string, number> = {
      image: 0,
      document: 0,
      video: 0,
      link: 0,
    };
    for (const row of countsRes.results ?? []) {
      countsByType[row.type] = row.cnt;
    }

    const oldestFile = await c.env.DB
      .prepare(
        `SELECT created_at
         FROM links_files
         WHERE status = 'active' AND type IN ('image', 'document', 'video')
         ORDER BY created_at ASC
         LIMIT 1`
      )
      .first<{ created_at: number }>();

    const unresolvedReports = await c.env.DB
      .prepare("SELECT COUNT(*) AS cnt FROM reports WHERE status IN ('open', 'reviewing')")
      .first<{ cnt: number }>();

    const cleanupLogs = await c.env.DB
      .prepare('SELECT * FROM cleanup_log ORDER BY run_time DESC LIMIT 20')
      .all<CleanupLogRow>();

    const loginAttempts = await c.env.DB
      .prepare('SELECT id, time, ip, success FROM login_attempts ORDER BY time DESC LIMIT 20')
      .all<{ id: number; time: number; ip: string; success: number }>();

    return c.json({
      totalBytes: stats.total_bytes,
      limitBytes: STORAGE_LIMIT_BYTES,
      percentUsed: Number(((stats.total_bytes / STORAGE_LIMIT_BYTES) * 100).toFixed(2)),
      triggerPct: stats.trigger_pct,
      targetPct: stats.target_pct,
      expireLinksMonths: stats.expire_links_months,
      retentionImageDays: stats.retention_image_days,
      retentionDocumentDays: stats.retention_document_days,
      retentionVideoDays: stats.retention_video_days,
      retentionLinkDays: stats.retention_link_days,
      retentionRules: RETENTION_RULES,
      countsByType,
      oldestActiveFileDate: oldestFile?.created_at ?? null,
      unresolvedReportsCount: unresolvedReports?.cnt ?? 0,
      cleanupLogs: cleanupLogs.results ?? [],
      loginAttempts: loginAttempts.results ?? [],
    });
  });

  app.get('/analytics', async (c) => {
    const rawRange = (c.req.query('range') ?? '30d').trim();
    if (rawRange !== '7d' && rawRange !== '30d' && rawRange !== '90d') {
      return c.json({ error: 'Invalid range. Must be 7d, 30d, or 90d.' }, 400);
    }
    const analytics = await buildAdminAnalytics(c.env.DB, rawRange);
    return c.json(analytics);
  });

  app.get('/files', async (c) => {
    const q = (c.req.query('q') ?? '').trim();
    const typeFilter = (c.req.query('type') ?? '').trim();
    const retentionTypeFilter = (c.req.query('retentionType') ?? '').trim();
    const sourceTabFilter = (c.req.query('sourceTab') ?? '').trim();
    const statusFilter = (c.req.query('status') ?? '').trim();
    const sortByRaw = (c.req.query('sortBy') ?? 'created_at').trim();
    const sortDirRaw = (c.req.query('sortDir') ?? 'desc').trim().toLowerCase();
    const sortColumn = VALID_FILE_SORT_COLUMNS[sortByRaw];
    if (!sortColumn) {
      return c.json({ error: 'Invalid sortBy parameter.' }, 400);
    }
    if (sortDirRaw !== 'asc' && sortDirRaw !== 'desc') {
      return c.json({ error: 'Invalid sortDir parameter. Must be asc or desc.' }, 400);
    }
    const sortDir = sortDirRaw === 'asc' ? 'ASC' : 'DESC';

    const dateFrom = parseDateFilter(c.req.query('dateFrom'), false);
    const dateTo = parseDateFilter(c.req.query('dateTo'), true);
    if (dateFrom === 'invalid' || dateTo === 'invalid') {
      return c.json({ error: 'Invalid date filter. Use YYYY-MM-DD.' }, 400);
    }
    if (dateFrom !== null && dateTo !== null && dateFrom > dateTo) {
      return c.json({ error: 'Start date cannot be after end date.' }, 400);
    }

    const page = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
    const pageSize = Math.min(50, Math.max(5, Number.parseInt(c.req.query('pageSize') ?? '20', 10) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = [];
    const bindings: (string | number)[] = [];

    if (typeFilter === 'text') {
      conditions.push("source_tab = 'text'");
    } else if (typeFilter === 'link') {
      conditions.push("type = 'link' AND source_tab != 'text'");
    } else if (typeFilter && ['image', 'document', 'video'].includes(typeFilter)) {
      conditions.push('type = ?');
      bindings.push(typeFilter);
    }
    if (retentionTypeFilter && ['long', 'short', 'legacy'].includes(retentionTypeFilter)) {
      conditions.push('retention_type = ?');
      bindings.push(retentionTypeFilter);
    }
    if (
      sourceTabFilter &&
      ['overall', 'text', 'link', 'image', 'document', 'edit_qr', 'legacy'].includes(sourceTabFilter)
    ) {
      conditions.push('source_tab = ?');
      bindings.push(sourceTabFilter);
    }
    if (statusFilter && ['active', 'removed', 'blocked'].includes(statusFilter)) {
      conditions.push('status = ?');
      bindings.push(statusFilter);
    }
    if (dateFrom !== null) {
      conditions.push('created_at >= ?');
      bindings.push(dateFrom);
    }
    if (dateTo !== null) {
      conditions.push('created_at <= ?');
      bindings.push(dateTo);
    }
    if (q) {
      conditions.push('(id LIKE ? OR original_name LIKE ? OR target_url LIKE ? OR text_content LIKE ?)');
      const like = `%${q}%`;
      bindings.push(like, like, like, like);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRow = await c.env.DB
      .prepare(`SELECT COUNT(*) AS total FROM links_files ${where}`)
      .bind(...bindings)
      .first<{ total: number }>();

    // Explicitly project ONLY safe fields (NEVER r2_key or delete_token_hash)
    const rows = await c.env.DB
      .prepare(
        `SELECT id, type, source_tab, retention_type, original_name, mime_type, size_bytes, target_url, text_content, created_at, status, removed_reason, access_count, last_accessed_at
         FROM links_files
         ${where}
         ORDER BY ${sortColumn} ${sortDir}, id DESC
         LIMIT ? OFFSET ?`
      )
      .bind(...bindings, pageSize, offset)
      .all<Omit<LinkFileRow, 'r2_key' | 'delete_token_hash'>>();

    const now = Date.now();
    const items = (rows.results ?? []).map((row) => ({
      ...row,
      retention: computeRetentionStatus(row.retention_type, row.created_at, now),
    }));

    return c.json({
      items,
      total: countRow?.total ?? 0,
      page,
      pageSize,
    });
  });

  app.post('/files/bulk-delete', async (c) => {
    let body: { ids?: unknown; confirmed?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    if (body.confirmed !== true) {
      return c.json({ error: 'Explicit delete confirmation is required.' }, 400);
    }

    if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 50) {
      return c.json({ error: 'Provide between 1 and 50 item IDs to delete.' }, 400);
    }

    const uniqueIds = Array.from(
      new Set(
        body.ids
          .filter((v): v is string => typeof v === 'string')
          .map((s) => s.trim())
          .filter((s) => /^[A-Za-z0-9_-]{4,24}$/.test(s))
      )
    );
    if (uniqueIds.length === 0) {
      return c.json({ error: 'No valid item IDs provided.' }, 400);
    }

    const placeholders = uniqueIds.map(() => '?').join(', ');
    const foundRes = await c.env.DB
      .prepare(`SELECT id, r2_key, size_bytes, status FROM links_files WHERE id COLLATE NOCASE IN (${placeholders})`)
      .bind(...uniqueIds)
      .all<Pick<LinkFileRow, 'id' | 'r2_key' | 'size_bytes' | 'status'>>();

    const rows = foundRes.results ?? [];
    if (rows.length === 0) {
      return c.json({ error: 'No matching items found.' }, 404);
    }

    let bytesFreed = 0;
    const stmts: D1PreparedStatement[] = [];
    const originUrl = new URL(c.req.url).origin;

    for (const row of rows) {
      if (row.r2_key) {
        await c.env.FILES.delete(row.r2_key).catch(() => {});
      }
      await purgeShortLinkCache(originUrl, row.id);
      stmts.push(
        c.env.DB
          .prepare("UPDATE links_files SET status = 'removed', removed_reason = 'owner_delete' WHERE id = ?")
          .bind(row.id)
      );
      if (row.status === 'active' && row.size_bytes > 0) {
        bytesFreed += row.size_bytes;
      }
    }

    if (bytesFreed > 0) {
      stmts.push(
        c.env.DB
          .prepare('UPDATE storage_stats SET total_bytes = MAX(0, total_bytes - ?) WHERE id = 1')
          .bind(bytesFreed)
      );
    }

    await c.env.DB.batch(stmts);
    if (bytesFreed > 0) {
      const updatedStats = await getStorageStats(c.env.DB);
      await recordDailyStorageSnapshot(c.env.DB, updatedStats.total_bytes);
    }

    return c.json({
      ok: true,
      deletedCount: rows.length,
      bytesFreed,
      deletedIds: rows.map((r) => r.id),
    });
  });

  app.delete('/f/:id', async (c) => {
    let bodyConfirmed = false;
    try {
      const body = (await c.req.json()) as { confirmed?: unknown } | null;
      bodyConfirmed = body?.confirmed === true;
    } catch {
      // Allow confirmation via header when DELETE has no body
    }
    const headerConfirmed = c.req.header('X-Confirm-Delete') === 'true';
    if (!bodyConfirmed && !headerConfirmed) {
      return c.json({ error: 'Explicit delete confirmation is required.' }, 400);
    }

    const rawId = c.req.param('id').trim();
    const row = await c.env.DB
      .prepare('SELECT id, r2_key, size_bytes, status FROM links_files WHERE id = ? COLLATE NOCASE')
      .bind(rawId)
      .first<Pick<LinkFileRow, 'id' | 'r2_key' | 'size_bytes' | 'status'>>();

    if (!row) {
      return c.json({ error: 'Item not found.' }, 404);
    }

    if (row.r2_key) {
      await c.env.FILES.delete(row.r2_key);
    }

    const stmts: D1PreparedStatement[] = [
      c.env.DB
        .prepare("UPDATE links_files SET status = 'removed', removed_reason = 'owner_delete' WHERE id = ?")
        .bind(row.id),
    ];

    const freed = row.status === 'active' && row.size_bytes > 0 ? row.size_bytes : 0;
    if (freed > 0) {
      stmts.push(
        c.env.DB
          .prepare('UPDATE storage_stats SET total_bytes = MAX(0, total_bytes - ?) WHERE id = 1')
          .bind(freed)
      );
    }

    await c.env.DB.batch(stmts);
    if (freed > 0) {
      const updatedStats = await getStorageStats(c.env.DB);
      await recordDailyStorageSnapshot(c.env.DB, updatedStats.total_bytes);
    }
    await purgeShortLinkCache(new URL(c.req.url).origin, row.id);

    return c.json({ ok: true, id: row.id });
  });

  app.post('/block/:id', async (c) => {
    const rawId = c.req.param('id').trim();
    let body: { action?: 'block' | 'unblock' } = {};
    try {
      body = await c.req.json();
    } catch {
      // default to block
    }

    const row = await c.env.DB
      .prepare('SELECT id, status, r2_key FROM links_files WHERE id = ? COLLATE NOCASE')
      .bind(rawId)
      .first<Pick<LinkFileRow, 'id' | 'status' | 'r2_key'>>();

    if (!row) {
      return c.json({ error: 'Item not found.' }, 404);
    }

    const targetAction = body.action ?? (row.status === 'blocked' ? 'unblock' : 'block');
    if (targetAction === 'block') {
      const now = Date.now();
      await c.env.DB.batch([
        c.env.DB
          .prepare("UPDATE links_files SET status = 'blocked', removed_reason = 'abuse_blocked' WHERE id = ?")
          .bind(row.id),
        c.env.DB
          .prepare(
            `UPDATE reports
             SET resolved = 1, status = 'resolved', updated_at = ?
             WHERE file_id = ? COLLATE NOCASE AND status IN ('open', 'reviewing')`
          )
          .bind(now, row.id),
      ]);
      await purgeShortLinkCache(new URL(c.req.url).origin, row.id);
      return c.json({ ok: true, id: row.id, status: 'blocked' });
    }

    await c.env.DB
      .prepare("UPDATE links_files SET status = 'active', removed_reason = NULL WHERE id = ?")
      .bind(row.id)
      .run();
    await purgeShortLinkCache(new URL(c.req.url).origin, row.id);
    return c.json({ ok: true, id: row.id, status: 'active' });
  });

  app.get('/cleanup/preview', async (c) => {
    const preview = await previewStorageCleanup(c.env);
    return c.json({ ok: true, ...preview });
  });

  app.post('/cleanup', async (c) => {
    const result = await runStorageCleanup({
      env: c.env,
      trigger: 'manual',
      force: true,
      originUrl: new URL(c.req.url).origin,
    });
    return c.json({ ok: true, ...result });
  });

  app.post('/reconcile', async (c) => {
    const result = await reconcileStorageStats(c.env);
    return c.json({ ok: true, ...result });
  });

  app.get('/reports', async (c) => {
    const statusFilter = (c.req.query('status') ?? '').trim();
    const q = (c.req.query('q') ?? '').trim();
    const page = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(5, Number.parseInt(c.req.query('pageSize') ?? '50', 10) || 50));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = [];
    const bindings: (string | number)[] = [];

    if (statusFilter) {
      if (!VALID_REPORT_STATUSES.includes(statusFilter as ReportStatus)) {
        return c.json({ error: 'Invalid report status filter.' }, 400);
      }
      conditions.push('r.status = ?');
      bindings.push(statusFilter);
    }
    if (q) {
      conditions.push('(r.file_id LIKE ? OR r.reason LIKE ? OR COALESCE(r.notes, "") LIKE ?)');
      const like = `%${q}%`;
      bindings.push(like, like, like);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const [countRow, countsRes, res] = await Promise.all([
      c.env.DB
        .prepare(`SELECT COUNT(*) AS total FROM reports r ${where}`)
        .bind(...bindings)
        .first<{ total: number }>(),
      c.env.DB
        .prepare('SELECT status, COUNT(*) AS cnt FROM reports GROUP BY status')
        .all<{ status: ReportStatus; cnt: number }>(),
      c.env.DB
        .prepare(
          `SELECT r.id, r.file_id, r.reason, r.time, r.resolved, r.status, r.notes, r.updated_at,
                  l.type, l.original_name, l.target_url, l.status AS item_status
           FROM reports r
           LEFT JOIN links_files l ON l.id = r.file_id COLLATE NOCASE
           ${where}
           ORDER BY CASE WHEN r.status IN ('open', 'reviewing') THEN 0 ELSE 1 END ASC, r.time DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, pageSize, offset)
        .all<ReportRow & { type?: string; original_name?: string; target_url?: string; item_status?: string }>(),
    ]);

    const countsByStatus: Record<ReportStatus, number> = {
      open: 0,
      reviewing: 0,
      resolved: 0,
      dismissed: 0,
    };
    for (const row of countsRes.results ?? []) {
      countsByStatus[row.status] = row.cnt ?? 0;
    }

    return c.json({
      reports: res.results ?? [],
      total: countRow?.total ?? 0,
      page,
      pageSize,
      countsByStatus,
    });
  });

  app.patch('/reports/:id', async (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ error: 'Invalid report ID.' }, 400);
    }

    let body: {
      status?: ReportStatus;
      notes?: string | null;
      takedownAction?: 'none' | 'block' | 'delete';
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const existing = await c.env.DB
      .prepare('SELECT * FROM reports WHERE id = ?')
      .bind(id)
      .first<ReportRow>();
    if (!existing) {
      return c.json({ error: 'Report not found.' }, 404);
    }

    if (body.status !== undefined && !VALID_REPORT_STATUSES.includes(body.status)) {
      return c.json({ error: 'Invalid report status.' }, 400);
    }
    const takedownAction = body.takedownAction ?? 'none';
    if (!['none', 'block', 'delete'].includes(takedownAction)) {
      return c.json({ error: 'Invalid takedown action.' }, 400);
    }

    const notes =
      body.notes === undefined
        ? existing.notes
        : body.notes === null
        ? null
        : String(body.notes).trim().slice(0, 1000) || null;

    const nextStatus: ReportStatus =
      body.status ?? (takedownAction !== 'none' ? 'resolved' : existing.status);
    const nextResolved = nextStatus === 'resolved' || nextStatus === 'dismissed' ? 1 : 0;
    const now = Date.now();
    const originUrl = new URL(c.req.url).origin;

    const stmts: D1PreparedStatement[] = [
      c.env.DB
        .prepare(
          'UPDATE reports SET status = ?, resolved = ?, notes = ?, updated_at = ? WHERE id = ?'
        )
        .bind(nextStatus, nextResolved, notes, now, id),
    ];

    let freedBytes = 0;
    if (takedownAction === 'block') {
      stmts.push(
        c.env.DB
          .prepare(
            "UPDATE links_files SET status = 'blocked', removed_reason = 'abuse_blocked' WHERE id = ? COLLATE NOCASE"
          )
          .bind(existing.file_id)
      );
      await purgeShortLinkCache(originUrl, existing.file_id);
    } else if (takedownAction === 'delete') {
      const target = await c.env.DB
        .prepare('SELECT id, r2_key, size_bytes, status FROM links_files WHERE id = ? COLLATE NOCASE')
        .bind(existing.file_id)
        .first<Pick<LinkFileRow, 'id' | 'r2_key' | 'size_bytes' | 'status'>>();
      if (target) {
        if (target.r2_key) {
          await c.env.FILES.delete(target.r2_key).catch(() => {});
        }
        stmts.push(
          c.env.DB
            .prepare(
              "UPDATE links_files SET status = 'removed', removed_reason = 'owner_delete' WHERE id = ?"
            )
            .bind(target.id)
        );
        if (target.status === 'active' && target.size_bytes > 0) {
          freedBytes = target.size_bytes;
          stmts.push(
            c.env.DB
              .prepare('UPDATE storage_stats SET total_bytes = MAX(0, total_bytes - ?) WHERE id = 1')
              .bind(freedBytes)
          );
        }
        await purgeShortLinkCache(originUrl, target.id);
      }
    }

    await c.env.DB.batch(stmts);
    if (freedBytes > 0) {
      const updatedStats = await getStorageStats(c.env.DB);
      await recordDailyStorageSnapshot(c.env.DB, updatedStats.total_bytes, now);
    }

    const updated = await c.env.DB
      .prepare(
        `SELECT r.id, r.file_id, r.reason, r.time, r.resolved, r.status, r.notes, r.updated_at,
                l.type, l.original_name, l.target_url, l.status AS item_status
         FROM reports r
         LEFT JOIN links_files l ON l.id = r.file_id COLLATE NOCASE
         WHERE r.id = ?`
      )
      .bind(id)
      .first<ReportRow & { type?: string; original_name?: string; target_url?: string; item_status?: string }>();

    return c.json({ ok: true, report: updated });
  });

  app.post('/reports/:id/resolve', async (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) return c.json({ error: 'Invalid report ID' }, 400);
    await c.env.DB
      .prepare("UPDATE reports SET resolved = 1, status = 'resolved', updated_at = ? WHERE id = ?")
      .bind(Date.now(), id)
      .run();
    return c.json({ ok: true });
  });

  app.get('/logs/cleanup', async (c) => {
    const trigger = (c.req.query('trigger') ?? '').trim();
    const q = (c.req.query('q') ?? '').trim();
    const page = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
    const pageSize = Math.min(50, Math.max(5, Number.parseInt(c.req.query('pageSize') ?? '20', 10) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = [];
    const bindings: (string | number)[] = [];

    if (trigger) {
      if (!['upload', 'daily', 'manual'].includes(trigger)) {
        return c.json({ error: 'Invalid cleanup trigger filter.' }, 400);
      }
      conditions.push('trigger = ?');
      bindings.push(trigger);
    }
    if (q) {
      conditions.push('(trigger LIKE ? OR CAST(id AS TEXT) LIKE ? OR CAST(files_deleted AS TEXT) LIKE ?)');
      const like = `%${q}%`;
      bindings.push(like, like, like);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [countRow, rows] = await Promise.all([
      c.env.DB
        .prepare(`SELECT COUNT(*) AS total FROM cleanup_log ${where}`)
        .bind(...bindings)
        .first<{ total: number }>(),
      c.env.DB
        .prepare(
          `SELECT id, run_time, files_deleted, bytes_freed, total_after, trigger
           FROM cleanup_log
           ${where}
           ORDER BY run_time DESC, id DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, pageSize, offset)
        .all<CleanupLogRow>(),
    ]);

    return c.json({
      items: rows.results ?? [],
      total: countRow?.total ?? 0,
      page,
      pageSize,
    });
  });

  app.get('/logs/logins', async (c) => {
    const successParam = (c.req.query('success') ?? '').trim();
    const q = (c.req.query('q') ?? '').trim();
    const page = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
    const pageSize = Math.min(50, Math.max(5, Number.parseInt(c.req.query('pageSize') ?? '20', 10) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = [];
    const bindings: (string | number)[] = [];

    if (successParam !== '') {
      if (successParam !== '0' && successParam !== '1') {
        return c.json({ error: 'Invalid success filter. Use 0 or 1.' }, 400);
      }
      conditions.push('success = ?');
      bindings.push(Number.parseInt(successParam, 10));
    }
    if (q) {
      conditions.push('(ip LIKE ? OR CAST(id AS TEXT) LIKE ?)');
      const like = `%${q}%`;
      bindings.push(like, like);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [countRow, rows] = await Promise.all([
      c.env.DB
        .prepare(`SELECT COUNT(*) AS total FROM login_attempts ${where}`)
        .bind(...bindings)
        .first<{ total: number }>(),
      c.env.DB
        .prepare(
          `SELECT id, time, ip, success, event
           FROM login_attempts
           ${where}
           ORDER BY time DESC, id DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, pageSize, offset)
        .all<{ id: number; time: number; ip: string; success: number; event?: string | null }>(),
    ]);

    return c.json({
      items: rows.results ?? [],
      total: countRow?.total ?? 0,
      page,
      pageSize,
    });
  });

  app.patch('/settings', async (c) => {
    let body: {
      triggerPct?: number;
      targetPct?: number;
      expireLinksMonths?: number | null;
      retentionImageDays?: number | null;
      retentionDocumentDays?: number | null;
      retentionVideoDays?: number | null;
      retentionLinkDays?: number | null;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const stats = await getStorageStats(c.env.DB);
    const triggerPct = body.triggerPct ?? stats.trigger_pct;
    const targetPct = body.targetPct ?? stats.target_pct;
    const expireLinksMonths = body.expireLinksMonths === undefined
      ? stats.expire_links_months
      : body.expireLinksMonths;

    const retentionImageDays = parseRetentionDays(body.retentionImageDays, stats.retention_image_days);
    const retentionDocumentDays = parseRetentionDays(
      body.retentionDocumentDays,
      stats.retention_document_days
    );
    const retentionVideoDays = parseRetentionDays(body.retentionVideoDays, stats.retention_video_days);
    const retentionLinkDays = parseRetentionDays(body.retentionLinkDays, stats.retention_link_days);

    if (!Number.isInteger(triggerPct) || triggerPct < 50 || triggerPct > 90) {
      return c.json({ error: 'Trigger threshold must be an integer between 50% and 90%.' }, 400);
    }
    if (!Number.isInteger(targetPct) || targetPct < 30 || targetPct > 85) {
      return c.json({ error: 'Target threshold must be an integer between 30% and 85%.' }, 400);
    }
    if (targetPct > triggerPct - 5) {
      return c.json({ error: 'Target percentage must be at least 5% lower than trigger percentage.' }, 400);
    }
    if (
      expireLinksMonths !== null &&
      (!Number.isInteger(expireLinksMonths) || expireLinksMonths < 1 || expireLinksMonths > 60)
    ) {
      return c.json({ error: 'Link expiry must be disabled (null) or between 1 and 60 months.' }, 400);
    }
    if (
      retentionImageDays === 'invalid' ||
      retentionDocumentDays === 'invalid' ||
      retentionVideoDays === 'invalid' ||
      retentionLinkDays === 'invalid'
    ) {
      return c.json(
        { error: 'Per-type retention rules must be disabled (null) or an integer between 1 and 3650 days.' },
        400
      );
    }

    await c.env.DB
      .prepare(
        `UPDATE storage_stats
         SET trigger_pct = ?, target_pct = ?, expire_links_months = ?,
             retention_image_days = ?, retention_document_days = ?, retention_video_days = ?, retention_link_days = ?
         WHERE id = 1`
      )
      .bind(
        triggerPct,
        targetPct,
        expireLinksMonths,
        retentionImageDays,
        retentionDocumentDays,
        retentionVideoDays,
        retentionLinkDays
      )
      .run();

    return c.json({
      ok: true,
      triggerPct,
      targetPct,
      expireLinksMonths,
      retentionImageDays,
      retentionDocumentDays,
      retentionVideoDays,
      retentionLinkDays,
    });
  });

  // ---- Gemini API Keys & Extraction Settings (never exposes raw keys) ----
  app.get('/extract-settings', async (c) => {
    const settings = await getExtractSettings(c.env);
    const keyInfo = await listMaskedKeysForAdmin(c.env);
    return c.json({
      maxPdfMb: settings.max_pdf_mb,
      concurrency: settings.concurrency,
      inlineThresholdMb: settings.inline_threshold_mb,
      dailyTokenBudget: settings.daily_token_budget,
      maxKeysLimit: GEMINI_MODEL_CONFIG.maxApiKeys,
      envKeysCount: keyInfo.envKeysCount,
      totalConfiguredCount: keyInfo.totalConfiguredCount,
      keys: keyInfo.keys,
    });
  });

  app.patch('/extract-settings', async (c) => {
    let body: {
      maxPdfMb?: number;
      concurrency?: number;
      inlineThresholdMb?: number;
      dailyTokenBudget?: number;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const current = await getExtractSettings(c.env);
    const maxPdfMb = body.maxPdfMb ?? current.max_pdf_mb;
    const concurrency = body.concurrency ?? current.concurrency;
    const inlineThresholdMb = body.inlineThresholdMb ?? current.inline_threshold_mb;
    const dailyTokenBudget = body.dailyTokenBudget ?? current.daily_token_budget;

    if (!Number.isInteger(maxPdfMb) || maxPdfMb < 5 || maxPdfMb > 50) {
      return c.json({ error: 'Max PDF size must be an integer between 5 MB and 50 MB.' }, 400);
    }
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 20) {
      return c.json({ error: 'Concurrency must be an integer between 1 and 20.' }, 400);
    }
    if (!Number.isInteger(inlineThresholdMb) || inlineThresholdMb < 1 || inlineThresholdMb > 15) {
      return c.json({ error: 'Inline threshold must be an integer between 1 MB and 15 MB.' }, 400);
    }
    if (!Number.isInteger(dailyTokenBudget) || dailyTokenBudget < 10_000 || dailyTokenBudget > 100_000_000) {
      return c.json(
        { error: 'Daily token budget must be an integer between 10,000 and 100,000,000.' },
        400
      );
    }

    await c.env.DB
      .prepare(
        `UPDATE extract_settings
         SET max_pdf_mb = ?, concurrency = ?, inline_threshold_mb = ?, daily_token_budget = ?
         WHERE id = 1`
      )
      .bind(maxPdfMb, concurrency, inlineThresholdMb, dailyTokenBudget)
      .run();

    return c.json({ ok: true, maxPdfMb, concurrency, inlineThresholdMb, dailyTokenBudget });
  });

  app.post('/gemini-keys', async (c) => {
    const secret = (c.env.SESSION_SECRET ?? '').trim();
    if (!secret) {
      return c.json({ error: 'Server SESSION_SECRET is not configured for encrypting keys.' }, 500);
    }

    let body: { apiKey?: string; label?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const check = validateGeminiApiKeyFormat(body.apiKey ?? '');
    if (!check.ok) {
      return c.json({ error: check.error }, 400);
    }

    const keyInfo = await listMaskedKeysForAdmin(c.env);
    if (keyInfo.keys.length >= GEMINI_MODEL_CONFIG.maxApiKeys) {
      return c.json(
        { error: `Maximum ${GEMINI_MODEL_CONFIG.maxApiKeys} Gemini API keys are allowed.` },
        400
      );
    }

    const keyHash = await sha256Hex(check.cleaned);
    const existing = await c.env.DB
      .prepare('SELECT id FROM gemini_api_keys WHERE key_hash = ?')
      .bind(keyHash)
      .first<{ id: string }>();
    if (existing) {
      return c.json({ error: 'This Gemini API key is already added.' }, 409);
    }

    const id = crypto.randomUUID();
    const maskedKey = maskGeminiApiKey(check.cleaned);
    const encryptedKey = await encryptGeminiApiKey(check.cleaned, secret);
    const label = (body.label ?? '').trim().slice(0, 60) || `Key ${keyInfo.keys.length + 1}`;
    const now = Date.now();

    await c.env.DB
      .prepare(
        `INSERT INTO gemini_api_keys
         (id, label, encrypted_key, masked_key, key_hash, enabled, cooldown_until, last_used_at, success_count, error_count, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 0, 0, 0, 0, NULL, ?)`
      )
      .bind(id, label, encryptedKey, maskedKey, keyHash, now)
      .run();

    return c.json(
      {
        ok: true,
        key: {
          id,
          source: 'db' as const,
          label,
          maskedKey,
          enabled: true,
          cooldownUntil: 0,
          lastUsedAt: 0,
          successCount: 0,
          errorCount: 0,
          lastError: null,
          createdAt: now,
        },
      },
      201
    );
  });

  app.patch('/gemini-keys/:id', async (c) => {
    const id = c.req.param('id').trim();
    let body: { enabled?: boolean; label?: string; clearCooldown?: boolean };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const existing = await c.env.DB
      .prepare('SELECT id, key_hash, label, enabled, cooldown_until FROM gemini_api_keys WHERE id = ?')
      .bind(id)
      .first<{
        id: string;
        key_hash: string;
        label: string | null;
        enabled: number;
        cooldown_until: number;
      }>();

    if (!existing) {
      return c.json({ error: 'API key not found.' }, 404);
    }

    const nextEnabled = body.enabled === undefined ? existing.enabled : body.enabled ? 1 : 0;
    const nextLabel =
      body.label === undefined ? existing.label : body.label.trim().slice(0, 60) || existing.label;
    const nextCooldown = body.clearCooldown ? 0 : existing.cooldown_until;

    const stmts: D1PreparedStatement[] = [
      c.env.DB
        .prepare(
          'UPDATE gemini_api_keys SET enabled = ?, label = ?, cooldown_until = ? WHERE id = ?'
        )
        .bind(nextEnabled, nextLabel, nextCooldown, id),
    ];
    if (body.clearCooldown) {
      stmts.push(
        c.env.DB
          .prepare('DELETE FROM gemini_key_model_cooldowns WHERE key_hash = ?')
          .bind(existing.key_hash)
      );
    }
    await c.env.DB.batch(stmts);

    return c.json({ ok: true, id, enabled: nextEnabled === 1, label: nextLabel });
  });

  app.post('/gemini-keys/:id/test', async (c) => {
    const id = c.req.param('id').trim();
    if (!id) return c.json({ error: 'Invalid key ID.' }, 400);

    const ip = getClientIp(c.req.raw);
    const rate = await checkRateLimit({
      db: c.env.DB,
      key: `test_gemini_key:${ip}`,
      limit: 20,
      windowMs: 5 * 60 * 1000,
    });
    if (!rate.allowed) {
      return c.json(
        { error: `Too many key test requests. Try again in ${rate.retryAfterSeconds}s.` },
        429
      );
    }

    const result = await testGeminiKeyById(c.env, id);
    if (!result.found) {
      return c.json({ error: result.message }, 404);
    }
    return c.json({
      ok: result.valid,
      valid: result.valid,
      statusCode: result.statusCode ?? null,
      latencyMs: result.latencyMs ?? null,
      message: result.message,
    });
  });

  app.delete('/gemini-keys/:id', async (c) => {
    const id = c.req.param('id').trim();
    const res = await c.env.DB
      .prepare('DELETE FROM gemini_api_keys WHERE id = ?')
      .bind(id)
      .run();

    if (!res.meta.changes) {
      return c.json({ error: 'API key not found.' }, 404);
    }
    return c.json({ ok: true, id });
  });

  // ---- Account & Session Management ----
  app.post('/change-password', async (c) => {
    const auth = await authenticateAdminSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);

    const ip = getClientIp(c.req.raw);
    const rateKey = `change_pw_fail:${ip}`;
    const lock = await isRateLimited({
      db: c.env.DB,
      key: rateKey,
      limit: 5,
      windowMs: LOGIN_WINDOW_MS,
    });
    if (lock.limited) {
      return c.json(
        { error: `Too many failed password attempts. Try again in ${lock.retryAfterSeconds}s.` },
        429
      );
    }

    let body: {
      currentPassword?: string;
      newPassword?: string;
      securityCode?: string;
      revokeOtherSessions?: boolean;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const currentPassword = body.currentPassword ?? '';
    const newPassword = body.newPassword ?? '';
    const securityCode = body.securityCode ?? '';
    const revokeOthers = body.revokeOtherSessions !== false;

    if (!currentPassword) {
      return c.json({ error: 'Current password is required.' }, 400);
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > 256) {
      return c.json(
        { error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters long.` },
        400
      );
    }
    if (newPassword === currentPassword) {
      return c.json({ error: 'New password must be different from your current password.' }, 400);
    }

    const codeCheck = await verifySecurityCodeWithRateLimit({
      db: c.env.DB,
      admin: auth.admin,
      rawCode: securityCode,
      ip,
      actionScope: 'change_password',
    });
    if (!codeCheck.ok) {
      return c.json({ error: codeCheck.error }, codeCheck.status);
    }

    const currentValid = await verifyPassword(
      currentPassword,
      auth.admin.password_hash,
      auth.admin.salt
    );
    if (!currentValid) {
      await checkRateLimit({
        db: c.env.DB,
        key: rateKey,
        limit: 5,
        windowMs: LOGIN_WINDOW_MS,
      });
      return c.json({ error: 'Current password is incorrect.' }, 401);
    }

    await clearRateLimit(c.env.DB, rateKey);
    const now = Date.now();
    const { hashHex, saltHex } = await hashPassword(newPassword);
    const stmts: D1PreparedStatement[] = [
      c.env.DB
        .prepare('UPDATE admin_user SET password_hash = ?, salt = ? WHERE id = 1')
        .bind(hashHex, saltHex),
      c.env.DB
        .prepare('INSERT INTO login_attempts (time, ip, success, event) VALUES (?, ?, 1, ?)')
        .bind(now, ip, 'password_changed'),
    ];
    if (revokeOthers) {
      stmts.push(
        c.env.DB
          .prepare('DELETE FROM admin_sessions WHERE token_hash != ?')
          .bind(auth.tokenHash)
      );
    }
    await c.env.DB.batch(stmts);

    return c.json({
      ok: true,
      message: revokeOthers
        ? 'Password updated and other active sessions signed out.'
        : 'Password updated successfully.',
    });
  });

  app.get('/security-code/status', async (c) => {
    const auth = await authenticateAdminSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);

    const hasSecurityCode = Boolean(
      auth.admin.security_code_hash && auth.admin.security_code_salt
    );
    return c.json({
      hasSecurityCode,
      createdAt: auth.admin.security_code_created_at ?? null,
    });
  });

  app.post('/security-code/generate', async (c) => {
    const auth = await authenticateAdminSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);

    const ip = getClientIp(c.req.raw);
    const pwRateKey = `sec_code_pw_fail:${ip}`;
    const pwLock = await isRateLimited({
      db: c.env.DB,
      key: pwRateKey,
      limit: 5,
      windowMs: LOGIN_WINDOW_MS,
    });
    if (pwLock.limited) {
      return c.json(
        { error: `Too many failed password attempts. Try again in ${pwLock.retryAfterSeconds}s.` },
        429
      );
    }

    let body: { currentPassword?: string; oldSecurityCode?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const currentPassword = body.currentPassword ?? '';
    if (!currentPassword) {
      return c.json({ error: 'Current password is required.' }, 400);
    }

    const currentValid = await verifyPassword(
      currentPassword,
      auth.admin.password_hash,
      auth.admin.salt
    );
    if (!currentValid) {
      await checkRateLimit({
        db: c.env.DB,
        key: pwRateKey,
        limit: 5,
        windowMs: LOGIN_WINDOW_MS,
      });
      return c.json({ error: 'Current password is incorrect.' }, 401);
    }
    await clearRateLimit(c.env.DB, pwRateKey);

    const alreadyExists = Boolean(auth.admin.security_code_hash && auth.admin.security_code_salt);
    if (alreadyExists) {
      const codeCheck = await verifySecurityCodeWithRateLimit({
        db: c.env.DB,
        admin: auth.admin,
        rawCode: body.oldSecurityCode ?? '',
        ip,
        actionScope: 'security_code_regen',
      });
      if (!codeCheck.ok) {
        return c.json({ error: codeCheck.error }, codeCheck.status);
      }
    }

    const now = Date.now();
    const rawCode = generateSecurityCode();
    const { hashHex, saltHex } = await hashPassword(rawCode);

    await c.env.DB
      .prepare(
        'UPDATE admin_user SET security_code_hash = ?, security_code_salt = ?, security_code_created_at = ? WHERE id = 1'
      )
      .bind(hashHex, saltHex, now)
      .run();

    return c.json({
      ok: true,
      securityCode: formatSecurityCodeGrouped(rawCode),
      createdAt: now,
    });
  });

  app.get('/email-change/status', async (c) => {
    const auth = await authenticateAdminSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);

    const now = Date.now();
    const lastChanged = auth.admin.email_last_changed_at ?? null;
    const nextAllowedAt =
      typeof lastChanged === 'number' && lastChanged > 0
        ? lastChanged + EMAIL_CHANGE_COOLDOWN_MS
        : null;
    const canChange = nextAllowedAt === null || now >= nextAllowedAt;
    const hasSecurityCode = Boolean(
      auth.admin.security_code_hash && auth.admin.security_code_salt
    );

    return c.json({
      maskedEmail: maskEmail(auth.admin.email),
      emailLastChangedAt: lastChanged,
      nextAllowedAt,
      canChange,
      hasSecurityCode,
    });
  });

  app.post('/email-change/change', async (c) => {
    const auth = await authenticateAdminSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);

    const now = Date.now();
    const ip = getClientIp(c.req.raw);

    // Server-side 7-day limit enforcement
    const lastChanged = auth.admin.email_last_changed_at ?? null;
    if (typeof lastChanged === 'number' && lastChanged > 0) {
      const nextAllowedAt = lastChanged + EMAIL_CHANGE_COOLDOWN_MS;
      if (now < nextAllowedAt) {
        return c.json(
          {
            error: `Owner email can only be changed once every ${EMAIL_CHANGE_COOLDOWN_DAYS} days. Next allowed change: ${new Date(
              nextAllowedAt
            ).toUTCString()}.`,
            nextAllowedAt,
          },
          429
        );
      }
    }

    let body: { newEmail?: string; currentPassword?: string; securityCode?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const newEmail = (body.newEmail ?? '').trim().toLowerCase();
    const currentPassword = body.currentPassword ?? '';
    const securityCode = body.securityCode ?? '';

    if (!isValidEmailFormat(newEmail)) {
      return c.json({ error: 'Please enter a valid email address.' }, 400);
    }
    if (newEmail === auth.admin.email.trim().toLowerCase()) {
      return c.json({ error: 'New email must be different from your current saved email.' }, 400);
    }
    if (!currentPassword) {
      return c.json({ error: 'Current password is required.' }, 400);
    }

    // Password brute-force protection
    const pwRateKey = `email_change_pw_fail:${ip}`;
    const pwLock = await isRateLimited({
      db: c.env.DB,
      key: pwRateKey,
      limit: 5,
      windowMs: LOGIN_WINDOW_MS,
    });
    if (pwLock.limited) {
      return c.json(
        { error: `Too many failed password attempts. Try again in ${pwLock.retryAfterSeconds}s.` },
        429
      );
    }

    const currentValid = await verifyPassword(
      currentPassword,
      auth.admin.password_hash,
      auth.admin.salt
    );
    if (!currentValid) {
      await checkRateLimit({
        db: c.env.DB,
        key: pwRateKey,
        limit: 5,
        windowMs: LOGIN_WINDOW_MS,
      });
      return c.json({ error: 'Current password is incorrect.' }, 401);
    }
    await clearRateLimit(c.env.DB, pwRateKey);

    // Verify 12-char Security Code with rate limits
    const codeCheck = await verifySecurityCodeWithRateLimit({
      db: c.env.DB,
      admin: auth.admin,
      rawCode: securityCode,
      ip,
      actionScope: 'email_change',
    });
    if (!codeCheck.ok) {
      return c.json({ error: codeCheck.error }, codeCheck.status);
    }

    const oldEmailMasked = maskEmail(auth.admin.email);
    const newEmailMasked = maskEmail(newEmail);

    await c.env.DB.batch([
      c.env.DB
        .prepare('UPDATE admin_user SET email = ?, email_last_changed_at = ? WHERE id = 1')
        .bind(newEmail, now),
      c.env.DB.prepare('DELETE FROM admin_sessions WHERE token_hash != ?').bind(auth.tokenHash),
      c.env.DB
        .prepare('INSERT INTO login_attempts (time, ip, success, event) VALUES (?, ?, 1, ?)')
        .bind(now, ip, `email_changed (${oldEmailMasked} -> ${newEmailMasked})`),
    ]);

    return c.json({
      ok: true,
      maskedEmail: newEmailMasked,
      emailLastChangedAt: now,
      nextAllowedAt: now + EMAIL_CHANGE_COOLDOWN_MS,
      message: 'Owner email updated and all other active sessions signed out.',
    });
  });

  app.get('/sessions', async (c) => {
    const auth = await authenticateAdminSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);

    const now = Date.now();
    const res = await c.env.DB
      .prepare(
        `SELECT token_hash, created_at, expires_at, last_seen_at, label
         FROM admin_sessions
         WHERE expires_at > ?
         ORDER BY COALESCE(last_seen_at, created_at) DESC`
      )
      .bind(now)
      .all<AdminSessionRow>();

    const sessions = await Promise.all(
      (res.results ?? []).map(async (row) => {
        const sessionId = (await sha256Hex(`sid:${row.token_hash}`)).slice(0, 16);
        return {
          sessionId,
          label: row.label || 'Admin Browser',
          createdAt: row.created_at,
          lastSeenAt: row.last_seen_at ?? row.created_at,
          expiresAt: row.expires_at,
          isCurrent: row.token_hash === auth.tokenHash,
        };
      })
    );

    return c.json({ sessions });
  });

  app.post('/sessions/revoke-all', async (c) => {
    const auth = await authenticateAdminSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);

    let body: { keepCurrent?: boolean } = {};
    try {
      body = await c.req.json();
    } catch {
      // default revoke all sessions
    }

    const keepCurrent = Boolean(body.keepCurrent);
    if (keepCurrent) {
      const res = await c.env.DB
        .prepare('DELETE FROM admin_sessions WHERE token_hash != ?')
        .bind(auth.tokenHash)
        .run();
      return c.json({
        ok: true,
        revokedCount: res.meta.changes ?? 0,
        signedOutCurrent: false,
      });
    }

    const res = await c.env.DB.prepare('DELETE FROM admin_sessions').run();
    c.header(
      'Set-Cookie',
      buildSessionCookieHeader({
        value: '',
        maxAgeSeconds: 0,
        requestUrl: c.req.url,
        sameOrigin: c.env.SAME_ORIGIN_COOKIES === 'true',
      })
    );
    return c.json({
      ok: true,
      revokedCount: res.meta.changes ?? 0,
      signedOutCurrent: true,
    });
  });

  app.delete('/sessions/:sessionId', async (c) => {
    const auth = await authenticateAdminSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);

    const targetId = c.req.param('sessionId').trim();
    if (!/^[a-f0-9]{16}$/i.test(targetId)) {
      return c.json({ error: 'Invalid session ID.' }, 400);
    }

    const now = Date.now();
    const res = await c.env.DB
      .prepare('SELECT token_hash FROM admin_sessions WHERE expires_at > ?')
      .bind(now)
      .all<{ token_hash: string }>();

    let matchedHash: string | null = null;
    for (const row of res.results ?? []) {
      const sid = (await sha256Hex(`sid:${row.token_hash}`)).slice(0, 16);
      if (sid.toLowerCase() === targetId.toLowerCase()) {
        matchedHash = row.token_hash;
        break;
      }
    }

    if (!matchedHash) {
      return c.json({ error: 'Session not found.' }, 404);
    }

    await c.env.DB.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').bind(matchedHash).run();
    const revokedCurrent = matchedHash === auth.tokenHash;
    if (revokedCurrent) {
      c.header(
        'Set-Cookie',
        buildSessionCookieHeader({
          value: '',
          maxAgeSeconds: 0,
          requestUrl: c.req.url,
          sameOrigin: c.env.SAME_ORIGIN_COOKIES === 'true',
        })
      );
    }

    return c.json({ ok: true, revokedCurrent });
  });

  return app;
}
