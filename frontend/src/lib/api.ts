import type {
  RecordType,
  RetentionType,
  SourceTab,
  StoredSourceTab,
  UploadCategory,
} from './fileCheck';

export const API_BASE_URL = (
  import.meta.env.VITE_API_URL ||
  (import.meta.env.PROD
    ? 'https://azhar-kashaf-center.azr-kc.workers.dev'
    : 'http://127.0.0.1:8787')
).replace(/\/+$/, '');

export const TURNSTILE_SITE_KEY = (import.meta.env.VITE_TURNSTILE_SITE_KEY || '').trim();
export const MIN_ADMIN_PASSWORD_LENGTH = 8;
const CSRF_HEADER_VALUE = 'AzharKashafAdmin';

export interface CreatedQrRecord {
  id: string;
  type: RecordType;
  sourceTab?: SourceTab;
  retentionType?: 'long' | 'short';
  shortUrl: string;
  deleteToken: string;
  originalName?: string;
  targetUrl?: string;
  text?: string;
  sizeBytes?: number;
  fileCount?: number;
  createdAt: number;
}

export interface ApiCapabilities {
  ok: boolean;
  wordToPdfEnabled: boolean;
}

export interface ConvertedWordResult {
  pdfBytes: Uint8Array;
  uploadTicket?: string;
}

export interface ReservedUploadSlot {
  id: string;
  shortUrl: string;
  deleteToken: string;
  uploadToken: string;
  expiresAt: number;
}

const MAX_NETWORK_RETRIES = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendSingleXhrRequest(input: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const method = (init.method || 'GET').toUpperCase();
    xhr.open(method, input, true);
    xhr.withCredentials = init.credentials === 'include';

    const headers = new Headers(init.headers);
    headers.forEach((value, key) => {
      xhr.setRequestHeader(key, value);
    });

    xhr.onload = () => {
      const contentType = xhr.getResponseHeader('Content-Type') || 'application/json';
      resolve(
        new Response(xhr.responseText, {
          status: xhr.status || 200,
          statusText: xhr.statusText,
          headers: { 'Content-Type': contentType },
        })
      );
    };
    xhr.onerror = () => {
      reject(
        new Error(
          'Unable to reach the server. Please check your connection or disable any script/ad blocker and try again.'
        )
      );
    };
    xhr.onabort = () => reject(new Error('Request was cancelled.'));
    xhr.send(typeof init.body === 'string' ? init.body : null);
  });
}

async function xhrFallbackRequest(input: string, init: RequestInit): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await sendSingleXhrRequest(input, init);
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        await fetch(`${API_BASE_URL}/api/health`, { mode: 'cors', cache: 'no-store' }).catch(() => {});
        await sleep(350);
      }
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error('Unable to reach the server. Please check your connection and try again.');
}

async function fetchWithRetry(input: string, init: RequestInit): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_NETWORK_RETRIES; attempt++) {
    try {
      return await fetch(input, init);
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_NETWORK_RETRIES) {
        // Trigger HTTP/2 fallback if QUIC dropped on the ISP before retrying
        await fetch(`${API_BASE_URL}/api/health`, { mode: 'cors', cache: 'no-store' }).catch(() => {});
        await sleep(250 * (attempt + 1));
      }
    }
  }
  if (typeof XMLHttpRequest !== 'undefined' && (init.body === undefined || typeof init.body === 'string')) {
    return await xhrFallbackRequest(input, init);
  }
  throw lastErr instanceof Error ? lastErr : new Error('Network error. Please try again.');
}

/** Silently warms the API connection (and triggers HTTP/2 fallback if QUIC is blocked on ISP). */
export function warmupApiConnection(): void {
  fetch(`${API_BASE_URL}/api/health`, { mode: 'cors' }).catch(() => {});
}

export async function fetchApiCapabilities(): Promise<ApiCapabilities> {
  try {
    const res = await fetchWithRetry(`${API_BASE_URL}/api/health`, { mode: 'cors' });
    if (!res.ok) return { ok: false, wordToPdfEnabled: false };
    const data = (await res.json()) as { ok?: boolean; wordToPdfEnabled?: boolean };
    return {
      ok: Boolean(data.ok),
      wordToPdfEnabled: Boolean(data.wordToPdfEnabled),
    };
  } catch {
    return { ok: false, wordToPdfEnabled: false };
  }
}

export async function createShortLink(url: string, turnstileToken?: string): Promise<CreatedQrRecord> {
  const res = await fetchWithRetry(`${API_BASE_URL}/api/link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(turnstileToken ? { url, turnstileToken } : { url }),
  });
  const data = (await res.json()) as CreatedQrRecord & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Could not create short link.');
  }
  return data;
}

export async function createTextQr(text: string, turnstileToken?: string): Promise<CreatedQrRecord> {
  const res = await fetchWithRetry(`${API_BASE_URL}/api/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(turnstileToken ? { text, turnstileToken } : { text }),
  });
  const data = (await res.json()) as CreatedQrRecord & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Could not create text QR.');
  }
  return data;
}

function sendSingleUploadXhr(params: {
  file: File;
  category: UploadCategory;
  sourceTab?: SourceTab;
  turnstileToken?: string;
  convertedUploadTicket?: string;
  onProgress: (pct: number) => void;
}): Promise<CreatedQrRecord> {
  const { file, category, sourceTab, turnstileToken, convertedUploadTicket, onProgress } = params;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE_URL}/api/upload`, true);

    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-File-Category', category);
    if (sourceTab) {
      xhr.setRequestHeader('X-Source-Tab', sourceTab);
    }
    if (turnstileToken) {
      xhr.setRequestHeader('X-Turnstile-Token', turnstileToken);
    }
    if (convertedUploadTicket) {
      xhr.setRequestHeader('X-Converted-Upload-Ticket', convertedUploadTicket);
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText || '{}') as CreatedQrRecord & { error?: string };
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(100);
          resolve(parsed);
        } else {
          reject(new Error(parsed.error || `Upload failed (${xhr.status})`));
        }
      } catch {
        reject(new Error(`Upload failed (${xhr.status})`));
      }
    };

    xhr.onerror = () => {
      const err = new Error('Network error while uploading file.');
      (err as Error & { isTransientNetwork?: boolean }).isTransientNetwork = true;
      reject(err);
    };
    xhr.onabort = () => reject(new Error('Upload was cancelled.'));

    xhr.send(file);
  });
}

export async function uploadFileWithProgress(params: {
  file: File;
  category: UploadCategory;
  sourceTab?: SourceTab;
  turnstileToken?: string;
  convertedUploadTicket?: string;
  onProgress: (pct: number) => void;
}): Promise<CreatedQrRecord> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_NETWORK_RETRIES; attempt++) {
    try {
      return await sendSingleUploadXhr(params);
    } catch (err) {
      lastErr = err;
      const isTransient = Boolean((err as Error & { isTransientNetwork?: boolean })?.isTransientNetwork);
      if (!isTransient || attempt >= MAX_NETWORK_RETRIES) {
        throw err;
      }
      params.onProgress(0);
      await fetch(`${API_BASE_URL}/api/health`, { mode: 'cors', cache: 'no-store' }).catch(() => {});
      await sleep(300 * (attempt + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Network error while uploading file.');
}

export async function reserveUploadSlot(params: {
  fileName: string;
  sizeBytes: number;
  category: UploadCategory;
  sourceTab?: SourceTab;
  mimeType?: string;
  turnstileToken?: string;
}): Promise<ReservedUploadSlot> {
  const res = await fetchWithRetry(`${API_BASE_URL}/api/upload/reserve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as ReservedUploadSlot & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Could not reserve upload slot (${res.status}).`);
  }
  return data;
}

function sendReservedUploadXhr(params: {
  id: string;
  uploadToken: string;
  file: File;
  category: UploadCategory;
  sourceTab?: SourceTab;
  signal?: AbortSignal;
  onProgress: (pct: number) => void;
}): Promise<CreatedQrRecord> {
  const { id, uploadToken, file, category, sourceTab, signal, onProgress } = params;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload was cancelled.', 'AbortError'));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${API_BASE_URL}/api/upload/${encodeURIComponent(id)}`, true);

    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-File-Category', category);
    if (sourceTab) {
      xhr.setRequestHeader('X-Source-Tab', sourceTab);
    }
    xhr.setRequestHeader('X-Upload-Token', uploadToken);

    const onAbortSignal = () => {
      xhr.abort();
    };
    signal?.addEventListener('abort', onAbortSignal, { once: true });

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbortSignal);
    };

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      cleanup();
      let parsed: (CreatedQrRecord & { error?: string }) | null = null;
      try {
        parsed = JSON.parse(xhr.responseText || '{}') as CreatedQrRecord & { error?: string };
      } catch {
        parsed = null;
      }

      if (xhr.status >= 200 && xhr.status < 300 && parsed) {
        onProgress(100);
        resolve(parsed);
        return;
      }

      const serverMsg = parsed?.error ? `HTTP ${xhr.status}: ${parsed.error}` : `Upload failed (HTTP ${xhr.status})`;
      const err = new Error(serverMsg) as Error & { status?: number; isTransient?: boolean };
      err.status = xhr.status;
      // Retry only 5xx, 408, 429 — never 4xx
      err.isTransient = xhr.status === 408 || xhr.status === 429 || xhr.status >= 500;
      reject(err);
    };

    xhr.onerror = () => {
      cleanup();
      const err = new Error('Network error while uploading file (connection dropped or blocked by CORS).') as Error & {
        status?: number;
        isTransientNetwork?: boolean;
      };
      err.status = 0;
      err.isTransientNetwork = true;
      reject(err);
    };
    xhr.onabort = () => {
      cleanup();
      reject(new DOMException('Upload was cancelled.', 'AbortError'));
    };

    xhr.send(file);
  });
}

export async function uploadToReservedSlot(params: {
  id: string;
  uploadToken: string;
  file: File;
  category: UploadCategory;
  sourceTab?: SourceTab;
  signal?: AbortSignal;
  onProgress: (pct: number) => void;
}): Promise<CreatedQrRecord> {
  const RETRY_DELAYS_MS = [1000, 2000, 4000];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await sendReservedUploadXhr(params);
    } catch (err) {
      lastErr = err;
      if ((err as Error)?.name === 'AbortError' || params.signal?.aborted) {
        throw err;
      }
      const typedErr = err as Error & { status?: number; isTransient?: boolean; isTransientNetwork?: boolean };
      const canRetryHttp = Boolean(typedErr.isTransient);
      const isNetworkDrop = Boolean(typedErr.isTransientNetwork);

      if ((!canRetryHttp && !isNetworkDrop) || attempt >= RETRY_DELAYS_MS.length) {
        throw err;
      }

      // If XHR failed with status 0, check /api/health: if health succeeds with 200,
      // the server is reachable and PUT was likely blocked by CORS — do not retry.
      if (isNetworkDrop) {
        const healthOk = await fetch(`${API_BASE_URL}/api/health`, { mode: 'cors', cache: 'no-store' })
          .then((r) => r.ok)
          .catch(() => false);
        if (healthOk) {
          throw new Error('Upload blocked by browser security/CORS policy or preflight failure.');
        }
      }

      params.onProgress(0);
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Network error while uploading file.');
}

export async function cancelOrDeleteUpload(id: string, token: string): Promise<void> {
  const res = await fetchWithRetry(`${API_BASE_URL}/api/upload/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      'X-Delete-Token': token,
    },
    body: JSON.stringify({ deleteToken: token }),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    throw new Error(data.error || 'Could not cancel upload.');
  }
}

export async function convertWordToPdf(params: {
  file: File;
  turnstileToken?: string;
  onProgress?: (pct: number) => void;
}): Promise<ConvertedWordResult> {
  const { file, turnstileToken = '', onProgress } = params;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE_URL}/api/convert-word`, true);
    xhr.responseType = 'arraybuffer';

    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Turnstile-Token', turnstileToken);

    xhr.upload.onprogress = (ev) => {
      if (onProgress && ev.lengthComputable && ev.total > 0) {
        onProgress(Math.min(95, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response instanceof ArrayBuffer) {
        onProgress?.(100);
        const uploadTicket = xhr.getResponseHeader('X-Converted-Upload-Ticket')?.trim() || undefined;
        resolve({
          pdfBytes: new Uint8Array(xhr.response),
          uploadTicket,
        });
        return;
      }
      let message = `Word conversion failed (${xhr.status})`;
      if (xhr.response instanceof ArrayBuffer) {
        try {
          const text = new TextDecoder().decode(xhr.response);
          const parsed = JSON.parse(text) as { error?: string };
          if (parsed.error) message = parsed.error;
        } catch {
          // ignore parse error
        }
      }
      reject(new Error(message));
    };

    xhr.onerror = () => reject(new Error('Network error while converting Word file.'));
    xhr.onabort = () => reject(new Error('Word conversion was cancelled.'));
    xhr.send(file);
  });
}

export async function createFileBundle(fileIds: string[]): Promise<CreatedQrRecord> {
  const res = await fetchWithRetry(`${API_BASE_URL}/api/bundles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileIds }),
  });
  const data = (await res.json().catch(() => ({}))) as CreatedQrRecord & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Could not create file bundle.');
  }
  return data;
}

export async function deleteUploadedItem(
  id: string,
  deleteToken: string,
  type?: RecordType
): Promise<void> {
  const prefix = type === 'bundle' ? 'b' : 'f';
  const res = await fetchWithRetry(`${API_BASE_URL}/api/${prefix}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      'X-Delete-Token': deleteToken,
    },
    body: JSON.stringify({ deleteToken }),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Could not delete item.');
  }
}

export async function submitAbuseReport(idOrUrl: string, reason: string): Promise<string> {
  const res = await fetchWithRetry(`${API_BASE_URL}/api/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idOrUrl, reason }),
  });
  const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to submit report.');
  }
  return data.message || 'Report submitted.';
}

// ---- Admin API Client ----

export class AdminApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
  }
}

export function isAdminUnauthorizedError(err: unknown): boolean {
  return err instanceof AdminApiError && err.status === 401;
}

async function adminFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('X-Requested-With', CSRF_HEADER_VALUE);
  }

  const res = await fetchWithRetry(`${API_BASE_URL}/api/admin${path}`, {
    ...options,
    credentials: 'include',
    headers,
  });

  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new AdminApiError(data.error || `Request failed (${res.status})`, res.status);
  }
  return data;
}

export type AnalyticsRange = '7d' | '30d' | '90d';
export type AdminReportStatus = 'open' | 'reviewing' | 'resolved' | 'dismissed';

export interface RetentionRuleSummary {
  minDays: number;
  maxDays: number | null;
  autoExpire: boolean;
  label: string;
  shortLabel: string;
}

export interface AdminStatsResponse {
  totalBytes: number;
  limitBytes: number;
  percentUsed: number;
  triggerPct: number;
  targetPct: number;
  expireLinksMonths: number | null;
  retentionImageDays: number | null;
  retentionDocumentDays: number | null;
  retentionVideoDays: number | null;
  retentionLinkDays: number | null;
  retentionRules?: Record<RetentionType, RetentionRuleSummary>;
  countsByType: Record<string, number>;
  oldestActiveFileDate: number | null;
  unresolvedReportsCount: number;
  cleanupLogs: CleanupLogItem[];
  loginAttempts: LoginAttemptItem[];
}

export interface CleanupLogItem {
  id: number;
  run_time: number;
  files_deleted: number;
  bytes_freed: number;
  total_after: number;
  trigger: 'upload' | 'daily' | 'manual' | string;
}

export interface LoginAttemptItem {
  id: number;
  time: number;
  ip: string;
  success: number;
  event?: string | null;
}

export interface EmailChangeStatusResponse {
  maskedEmail: string;
  emailLastChangedAt: number | null;
  nextAllowedAt: number | null;
  canChange: boolean;
  hasSecurityCode: boolean;
}

export interface SecurityCodeStatusResponse {
  hasSecurityCode: boolean;
  createdAt: number | null;
}

export interface GenerateSecurityCodeResponse {
  ok: boolean;
  securityCode: string;
  createdAt: number;
}

export interface ChangeOwnerEmailResponse {
  ok: boolean;
  maskedEmail: string;
  emailLastChangedAt: number;
  nextAllowedAt: number;
  message: string;
}

export interface AdminItemRetention {
  retentionType: RetentionType;
  ageMs: number;
  ageDays: number;
  minDays: number;
  maxDays: number | null;
  daysLeft: number | null;
  isProtected: boolean;
  isEligible: boolean;
  isExpired: boolean;
}

export interface AdminFileItem {
  id: string;
  type: string;
  source_tab?: StoredSourceTab;
  retention_type?: RetentionType;
  original_name: string | null;
  mime_type: string | null;
  size_bytes: number;
  target_url: string | null;
  text_content?: string | null;
  created_at: number;
  status: string;
  removed_reason: string | null;
  access_count?: number;
  last_accessed_at?: number | null;
  retention?: AdminItemRetention;
}

export interface AdminReportItem {
  id: number;
  file_id: string;
  reason: string;
  time: number;
  resolved: number;
  status: AdminReportStatus;
  notes: string | null;
  updated_at: number | null;
  type?: string;
  original_name?: string;
  target_url?: string;
  item_status?: string;
}

export interface CleanupPreviewResponse {
  ok: boolean;
  currentTotalBytes: number;
  triggerBytes: number;
  targetBytes: number;
  wouldTriggerFifo: boolean;
  retentionCount: number;
  fifoCount: number;
  skippedProtectedCount?: number;
  totalFilesToDelete: number;
  totalBytesToFree: number;
  projectedTotalAfter: number;
  items: Array<{
    id: string;
    type: string;
    original_name: string | null;
    target_url: string | null;
    size_bytes: number;
    created_at: number;
    reason: 'fifo_threshold' | 'retention_rule';
  }>;
}

export interface AdminAnalyticsResponse {
  range: AnalyticsRange;
  days: number;
  summary: {
    uploadsCurrent: number;
    uploadsPrevious: number;
    uploadsDeltaPct: number | null;
    scansCurrent: number;
    scansPrevious: number;
    scansDeltaPct: number | null;
    reportsCurrent: number;
    reportsPrevious: number;
    reportsDeltaPct: number | null;
    storageUsedBytes: number;
    storageAddedCurrent: number;
    storageAddedPrevious: number;
    storageDeltaPct: number | null;
  };
  uploadsSeries: Array<{
    date: string;
    image: number;
    document: number;
    video: number;
    link: number;
    total: number;
  }>;
  storageSeries: Array<{ date: string; totalBytes: number; totalMb: number }>;
  storageByType: Array<{ type: string; bytes: number; count: number }>;
  scansSeries: Array<{
    date: string;
    image: number;
    document: number;
    video: number;
    link: number;
    total: number;
  }>;
  reportsSeries: Array<{
    date: string;
    open: number;
    reviewing: number;
    resolved: number;
    dismissed: number;
    total: number;
  }>;
  reportsByStatus: Record<AdminReportStatus, number>;
  loginsSeries: Array<{ date: string; success: number; failed: number }>;
  topLargest: Array<{
    id: string;
    type: string;
    original_name: string | null;
    size_bytes: number;
    access_count: number;
    created_at: number;
  }>;
  topAccessed: Array<{
    id: string;
    type: string;
    original_name: string | null;
    target_url: string | null;
    size_bytes: number;
    access_count: number;
    last_accessed_at: number | null;
    created_at: number;
  }>;
}

export interface AdminSessionSummary {
  sessionId: string;
  label: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  isCurrent: boolean;
}

export interface GeminiKeyTestResponse {
  ok: boolean;
  valid: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  message: string;
}

export const adminApi = {
  bootstrap: () => adminFetch<{ initialized: boolean }>('/bootstrap'),
  signup: (email: string, password: string, turnstileToken: string) =>
    adminFetch<{ ok: boolean; email: string }>('/signup', {
      method: 'POST',
      body: JSON.stringify({ email, password, turnstileToken }),
    }),
  login: (email: string, password: string, turnstileToken: string) =>
    adminFetch<{ ok: boolean; email: string }>('/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, turnstileToken }),
    }),
  logout: () => adminFetch<{ ok: boolean }>('/logout', { method: 'POST', body: '{}' }),
  forgot: (email: string, turnstileToken: string) =>
    adminFetch<{ ok: boolean; message: string }>('/forgot', {
      method: 'POST',
      body: JSON.stringify({ email, turnstileToken }),
    }),
  forgotByCode: (
    email: string,
    securityCode: string,
    newPassword: string,
    turnstileToken?: string
  ) =>
    adminFetch<{ ok: boolean; message: string }>('/forgot-by-code', {
      method: 'POST',
      body: JSON.stringify({ email, securityCode, newPassword, turnstileToken }),
    }),
  reset: (token: string, newPassword: string) =>
    adminFetch<{ ok: boolean; message: string }>('/reset', {
      method: 'POST',
      body: JSON.stringify({ token, newPassword }),
    }),
  me: () => adminFetch<{ authenticated: boolean; email: string }>('/me'),
  stats: () => adminFetch<AdminStatsResponse>('/stats'),
  analytics: (range: AnalyticsRange = '30d') =>
    adminFetch<AdminAnalyticsResponse>(`/analytics?range=${encodeURIComponent(range)}`),
  files: (params: {
    q?: string;
    type?: string;
    retentionType?: RetentionType;
    sourceTab?: StoredSourceTab;
    status?: string;
    sortBy?: string;
    sortDir?: 'asc' | 'desc';
    dateFrom?: string;
    dateTo?: string;
    page?: number;
    pageSize?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.type) qs.set('type', params.type);
    if (params.retentionType) qs.set('retentionType', params.retentionType);
    if (params.sourceTab) qs.set('sourceTab', params.sourceTab);
    if (params.status) qs.set('status', params.status);
    if (params.sortBy) qs.set('sortBy', params.sortBy);
    if (params.sortDir) qs.set('sortDir', params.sortDir);
    if (params.dateFrom) qs.set('dateFrom', params.dateFrom);
    if (params.dateTo) qs.set('dateTo', params.dateTo);
    if (params.page) qs.set('page', String(params.page));
    if (params.pageSize) qs.set('pageSize', String(params.pageSize));
    return adminFetch<{
      items: AdminFileItem[];
      total: number;
      page: number;
      pageSize: number;
    }>(`/files?${qs.toString()}`);
  },
  deleteFile: (id: string) =>
    adminFetch<{ ok: boolean }>(`/f/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'X-Confirm-Delete': 'true' },
      body: JSON.stringify({ confirmed: true }),
    }),
  bulkDeleteFiles: (ids: string[]) =>
    adminFetch<{ ok: boolean; deletedCount: number; bytesFreed: number; deletedIds: string[] }>(
      '/files/bulk-delete',
      {
        method: 'POST',
        body: JSON.stringify({ ids, confirmed: true }),
      }
    ),
  blockItem: (id: string, action: 'block' | 'unblock') =>
    adminFetch<{ ok: boolean; status: string }>(`/block/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  cleanupPreview: () => adminFetch<CleanupPreviewResponse>('/cleanup/preview'),
  runCleanup: () =>
    adminFetch<{
      ok: boolean;
      ran: boolean;
      filesDeleted: number;
      bytesFreed: number;
      totalAfter: number;
      skippedProtectedCount?: number;
    }>('/cleanup', { method: 'POST', body: '{}' }),
  reports: (params?: { status?: string; q?: string; page?: number; pageSize?: number }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.q) qs.set('q', params.q);
    if (params?.page) qs.set('page', String(params.page));
    if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return adminFetch<{
      reports: AdminReportItem[];
      total: number;
      page: number;
      pageSize: number;
      countsByStatus: Record<AdminReportStatus, number>;
    }>(`/reports${suffix}`);
  },
  updateReport: (
    id: number,
    payload: { status?: AdminReportStatus; notes?: string | null; takedownAction?: 'none' | 'block' | 'delete' }
  ) =>
    adminFetch<{ ok: boolean; report: AdminReportItem }>(`/reports/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  resolveReport: (id: number) =>
    adminFetch<{ ok: boolean }>(`/reports/${id}/resolve`, { method: 'POST', body: '{}' }),
  cleanupLogs: (params?: { trigger?: string; q?: string; page?: number; pageSize?: number }) => {
    const qs = new URLSearchParams();
    if (params?.trigger) qs.set('trigger', params.trigger);
    if (params?.q) qs.set('q', params.q);
    if (params?.page) qs.set('page', String(params.page));
    if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return adminFetch<{
      items: CleanupLogItem[];
      total: number;
      page: number;
      pageSize: number;
    }>(`/logs/cleanup${suffix}`);
  },
  loginLogs: (params?: { success?: string; q?: string; page?: number; pageSize?: number }) => {
    const qs = new URLSearchParams();
    if (params?.success !== undefined && params.success !== '') qs.set('success', params.success);
    if (params?.q) qs.set('q', params.q);
    if (params?.page) qs.set('page', String(params.page));
    if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return adminFetch<{
      items: LoginAttemptItem[];
      total: number;
      page: number;
      pageSize: number;
    }>(`/logs/logins${suffix}`);
  },
  updateSettings: (payload: {
    triggerPct?: number;
    targetPct?: number;
    expireLinksMonths?: number | null;
    retentionImageDays?: number | null;
    retentionDocumentDays?: number | null;
    retentionVideoDays?: number | null;
    retentionLinkDays?: number | null;
  }) =>
    adminFetch<{
      ok: boolean;
      triggerPct: number;
      targetPct: number;
      expireLinksMonths: number | null;
      retentionImageDays: number | null;
      retentionDocumentDays: number | null;
      retentionVideoDays: number | null;
      retentionLinkDays: number | null;
    }>('/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  getExtractSettings: () =>
    adminFetch<{
      maxPdfMb: number;
      concurrency: number;
      inlineThresholdMb: number;
      dailyTokenBudget: number;
      maxKeysLimit: number;
      envKeysCount: number;
      totalConfiguredCount: number;
      keys: AdminGeminiKeySummary[];
    }>('/extract-settings'),
  updateExtractSettings: (payload: {
    maxPdfMb?: number;
    concurrency?: number;
    inlineThresholdMb?: number;
    dailyTokenBudget?: number;
  }) =>
    adminFetch<{
      ok: boolean;
      maxPdfMb: number;
      concurrency: number;
      inlineThresholdMb: number;
      dailyTokenBudget: number;
    }>('/extract-settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  addGeminiKey: (apiKey: string, label?: string) =>
    adminFetch<{ ok: boolean; key: AdminGeminiKeySummary }>('/gemini-keys', {
      method: 'POST',
      body: JSON.stringify({ apiKey, label }),
    }),
  testGeminiKey: (id: string) =>
    adminFetch<GeminiKeyTestResponse>(`/gemini-keys/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: '{}',
    }),
  updateGeminiKey: (
    id: string,
    payload: { enabled?: boolean; label?: string; clearCooldown?: boolean }
  ) =>
    adminFetch<{ ok: boolean; id: string; enabled: boolean; label: string }>(
      `/gemini-keys/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),
  deleteGeminiKey: (id: string) =>
    adminFetch<{ ok: boolean; id: string }>(`/gemini-keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  changePassword: (
    currentPassword: string,
    newPassword: string,
    securityCode: string,
    revokeOtherSessions = true
  ) =>
    adminFetch<{ ok: boolean; message: string }>('/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword, securityCode, revokeOtherSessions }),
    }),
  securityCodeStatus: () => adminFetch<SecurityCodeStatusResponse>('/security-code/status'),
  generateSecurityCode: (currentPassword: string, oldSecurityCode?: string) =>
    adminFetch<GenerateSecurityCodeResponse>('/security-code/generate', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, oldSecurityCode }),
    }),
  emailChangeStatus: () => adminFetch<EmailChangeStatusResponse>('/email-change/status'),
  changeOwnerEmail: (newEmail: string, currentPassword: string, securityCode: string) =>
    adminFetch<ChangeOwnerEmailResponse>('/email-change/change', {
      method: 'POST',
      body: JSON.stringify({ newEmail, currentPassword, securityCode }),
    }),
  sessions: () => adminFetch<{ sessions: AdminSessionSummary[] }>('/sessions'),
  revokeSession: (sessionId: string) =>
    adminFetch<{ ok: boolean; revokedCurrent: boolean }>(
      `/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' }
    ),
  revokeAllSessions: (keepCurrent = false) =>
    adminFetch<{ ok: boolean; revokedCount: number; signedOutCurrent: boolean }>(
      '/sessions/revoke-all',
      {
        method: 'POST',
        body: JSON.stringify({ keepCurrent }),
      }
    ),
};

// ---- All Files Data (AI Extraction) API Client ----

export type ExtractedIdType = 'passport' | 'iqama' | 'national_id' | 'visa';

export interface GeminiModelOption {
  id: string;
  label: string;
  priority: number;
  description: string;
}

export interface PublicKeyQuotaSnapshot {
  totalKeys: number;
  keysUsedToday: number;
  exhaustedKeysCount: number;
  activeKeyNumber: number;
  activeKeyStatus: 'ready' | 'cooldown' | 'exhausted' | 'none';
  dailyTokenBudget: number;
  tokensUsedToday: number;
  tokensRemaining: number;
  remainingPct: number;
  requestsToday: number;
  cooledDownModels?: string[];
}

export interface ExtractConfigResponse {
  ok: boolean;
  maxPdfMb: number;
  concurrency: number;
  effectiveConcurrency: number;
  inlineThresholdMb: number;
  activeKeyCount: number;
  wordToPdfEnabled: boolean;
  models: GeminiModelOption[];
  quota?: PublicKeyQuotaSnapshot;
}

export interface IngestedExtractItem {
  fileId: string;
  accessToken: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'image' | 'pdf' | 'text';
  sourceArchive?: string;
}

export interface IngestExtractResponse {
  ok: boolean;
  items: IngestedExtractItem[];
  skipped: Array<{ fileName: string; reason: string }>;
  error?: string;
}

export interface ExtractedDocumentRecord {
  pageNumber: number | null;
  rowIndex?: number | null;
  isArabicDocument?: boolean;
  name: string | null;
  originalScriptName?: string;
  idNumber: string | null;
  idType: ExtractedIdType | null;
  nationality: string | null;
  originalScriptNationality?: string;
  dates?: string[];
  mrzMismatch?: boolean;
  mrzDocumentNumber?: string;
  nameOrderUnverified?: boolean;
  autoTransliterated?: boolean;
  needsReview?: boolean;
  unclearFields?: string[];
  unknownNationality?: boolean;
  checkIdWarning?: boolean;
  warnings?: string[];
  confidence: number | null;
}

export interface RunExtractResponse {
  ok: boolean;
  jobId?: string;
  fileId: string;
  modelUsed: string;
  durationMs: number;
  tokenUsage?: { promptTokens: number; outputTokens: number; totalTokens: number };
  quota?: PublicKeyQuotaSnapshot;
  documents: ExtractedDocumentRecord[];
  attempts: Array<{ model: string; status: 'ok' | 'retry' | 'failed'; reason?: string }>;
  error?: string;
}

function buildExtractError(
  message: string,
  quota?: PublicKeyQuotaSnapshot,
  status?: number
): Error & { quota?: PublicKeyQuotaSnapshot; status?: number } {
  const err = new Error(message) as Error & { quota?: PublicKeyQuotaSnapshot; status?: number };
  if (quota) err.quota = quota;
  if (status !== undefined) err.status = status;
  return err;
}

export interface AdminGeminiKeySummary {
  id: string;
  source: 'db' | 'env';
  label: string;
  maskedKey: string;
  enabled: boolean;
  cooldownUntil: number;
  lastUsedAt: number;
  successCount: number;
  errorCount: number;
  lastError: string | null;
  createdAt: number;
  tokensUsedToday?: number;
  requestsToday?: number;
}

export const extractApi = {
  getConfig: async (): Promise<ExtractConfigResponse> => {
    const res = await fetchWithRetry(`${API_BASE_URL}/api/extract/config`, { mode: 'cors' });
    const data = (await res.json().catch(() => ({}))) as ExtractConfigResponse & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || 'Could not load extraction configuration.');
    }
    return data;
  },

  createSession: async (turnstileToken: string): Promise<string> => {
    const res = await fetchWithRetry(`${API_BASE_URL}/api/extract/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnstileToken }),
    });
    const data = (await res.json().catch(() => ({}))) as { batchTicket?: string; error?: string };
    if (!res.ok || !data.batchTicket) {
      throw new Error(data.error || 'Security verification failed.');
    }
    return data.batchTicket;
  },

  ingestFileWithProgress: (params: {
    file: File;
    turnstileToken?: string;
    batchTicket?: string;
    onProgress: (pct: number) => void;
  }): Promise<IngestExtractResponse> => {
    const { file, turnstileToken = '', batchTicket = '', onProgress } = params;
    const attemptUpload = (canRetry: boolean): Promise<IngestExtractResponse> =>
      new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${API_BASE_URL}/api/extract/ingest`, true);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
        if (batchTicket) {
          xhr.setRequestHeader('X-Extract-Batch-Token', batchTicket);
        } else if (turnstileToken) {
          xhr.setRequestHeader('X-Turnstile-Token', turnstileToken);
        }

        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable && ev.total > 0) {
            onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
          }
        };

        xhr.onload = () => {
          try {
            const parsed = JSON.parse(xhr.responseText || '{}') as IngestExtractResponse;
            if (xhr.status >= 200 && xhr.status < 300) {
              onProgress(100);
              resolve(parsed);
            } else if (canRetry && xhr.status >= 502 && xhr.status <= 504) {
              setTimeout(() => void attemptUpload(false).then(resolve, reject), 450);
            } else {
              reject(new Error(parsed.error || `Upload failed (${xhr.status})`));
            }
          } catch {
            if (canRetry && xhr.status >= 502 && xhr.status <= 504) {
              setTimeout(() => void attemptUpload(false).then(resolve, reject), 450);
            } else {
              reject(new Error(`Upload failed (${xhr.status})`));
            }
          }
        };

        xhr.onerror = () => {
          if (canRetry) {
            setTimeout(() => void attemptUpload(false).then(resolve, reject), 450);
          } else {
            reject(new Error('Network error while uploading file.'));
          }
        };
        xhr.onabort = () => reject(new Error('Upload was cancelled.'));
        xhr.send(file);
      });

    return attemptUpload(true);
  },

  runExtraction: async (params: {
    jobId: string;
    fileId: string;
    accessToken: string;
    model: string;
    allowFallback: boolean;
    excludeModels?: string[];
  }): Promise<RunExtractResponse> => {
    const res = await fetchWithRetry(`${API_BASE_URL}/api/extract/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Extract-Token': params.accessToken,
      },
      body: JSON.stringify({
        jobId: params.jobId,
        fileId: params.fileId,
        model: params.model,
        allowFallback: params.allowFallback,
        excludeModels: params.excludeModels ?? [],
      }),
    });
    const data = (await res.json().catch(() => ({}))) as RunExtractResponse;
    if (!res.ok) {
      throw buildExtractError(
        data.error || `Extraction failed (${res.status})`,
        data.quota,
        res.status
      );
    }
    return data;
  },

  fetchFileBlob: async (fileId: string, accessToken: string): Promise<Blob> => {
    const res = await fetchWithRetry(`${API_BASE_URL}/api/extract/file/${encodeURIComponent(fileId)}`, {
      method: 'GET',
      headers: {
        'X-Extract-Token': accessToken,
      },
    });
    if (!res.ok) {
      throw new Error(`Preview failed (${res.status})`);
    }
    return await res.blob();
  },

  deleteFile: async (fileId: string, accessToken: string): Promise<void> => {
    const res = await fetchWithRetry(`${API_BASE_URL}/api/extract/file/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      headers: {
        'X-Extract-Token': accessToken,
      },
    });
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error || 'Could not delete file.');
    }
  },
};
