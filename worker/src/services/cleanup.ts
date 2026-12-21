import type { Env, ItemType, RetentionType, StorageStatsRow } from '../types';
import { DAY_MS, RETENTION_RULES } from '../config/retention';
import { recordDailyStorageSnapshot } from './analytics';
import { buildStorageAlertEmail, sendEmail } from './email';

export const STORAGE_LIMIT_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
export const HARD_STOP_BYTES = Math.floor(9.5 * 1024 * 1024 * 1024); // 9.5 GiB
export const NEW_FILE_PROTECTION_MS = RETENTION_RULES.short.minDays * DAY_MS; // 7 days in ms
export const LONG_FILE_PROTECTION_MS = RETENTION_RULES.long.minDays * DAY_MS; // 90 days in ms
export const MAX_CLEANUP_FILES_PER_RUN = 20;
const LOCK_DURATION_MS = 5 * 60 * 1000;
const BATCH_SIZE = 20;

export interface CleanupResult {
  ran: boolean;
  filesDeleted: number;
  filesFailed?: number;
  bytesFreed: number;
  totalAfter: number;
  skippedProtectedCount?: number;
  note?: string | null;
  skippedReason?: string;
}

export interface ReconcileResult {
  ran: boolean;
  r2ObjectCount: number;
  r2TotalBytes: number;
  previousTotalBytes: number;
  missingLinksFilesFixed: number;
  missingExtractionFilesFixed: number;
  orphanedR2Count: number;
}

export interface CleanupPreviewItem {
  id: string;
  type: ItemType;
  original_name: string | null;
  target_url: string | null;
  size_bytes: number;
  created_at: number;
  reason: 'fifo_threshold' | 'retention_rule';
}

export interface CleanupPreviewResult {
  currentTotalBytes: number;
  triggerBytes: number;
  targetBytes: number;
  wouldTriggerFifo: boolean;
  retentionCount: number;
  fifoCount: number;
  skippedProtectedCount: number;
  totalFilesToDelete: number;
  totalBytesToFree: number;
  projectedTotalAfter: number;
  items: CleanupPreviewItem[];
}

export async function getStorageStats(db: D1Database): Promise<StorageStatsRow> {
  const row = await db
    .prepare('SELECT * FROM storage_stats WHERE id = 1')
    .first<StorageStatsRow>();

  if (row) return row;

  await db
    .prepare('INSERT OR IGNORE INTO storage_stats (id, total_bytes, trigger_pct, target_pct) VALUES (1, 0, 90, 80)')
    .run();
  return {
    id: 1,
    total_bytes: 0,
    trigger_pct: 90,
    target_pct: 80,
    expire_links_months: null,
    retention_image_days: null,
    retention_document_days: null,
    retention_video_days: null,
    retention_link_days: null,
    cleanup_lock_until: 0,
    last_alert_at: 0,
  };
}

function resolveFixedExpiryCutoffs(now: number): Array<{
  retentionType: RetentionType;
  cutoff: number;
  reason: string;
}> {
  const rules: Array<{ retentionType: RetentionType; cutoff: number; reason: string }> = [];
  if (RETENTION_RULES.short.autoExpire && RETENTION_RULES.short.maxDays !== null) {
    rules.push({
      retentionType: 'short',
      cutoff: now - RETENTION_RULES.short.maxDays * DAY_MS,
      reason: 'retention_expired',
    });
  }
  if (RETENTION_RULES.long.autoExpire && RETENTION_RULES.long.maxDays !== null) {
    rules.push({
      retentionType: 'long',
      cutoff: now - RETENTION_RULES.long.maxDays * DAY_MS,
      reason: 'retention_expired',
    });
  }
  return rules;
}

async function countProtectedActiveFiles(db: D1Database, now: number, excludeId = ''): Promise<number> {
  const shortCutoff = now - RETENTION_RULES.short.minDays * DAY_MS;
  const longCutoff = now - RETENTION_RULES.long.minDays * DAY_MS;
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM links_files
       WHERE status = 'active'
         AND size_bytes > 0
         AND r2_key IS NOT NULL
         AND id != ?
         AND (
           created_at <= 0
           OR (retention_type = 'long' AND created_at >= ?)
           OR (retention_type != 'long' AND created_at >= ?)
         )`
    )
    .bind(excludeId, longCutoff, shortCutoff)
    .first<{ cnt: number }>();
  return row?.cnt ?? 0;
}

/**
 * Dry-run preview of files/links that would be deleted by fixed expiry rules and/or FIFO cleanup.
 * Makes zero changes to R2 or D1.
 */
export async function previewStorageCleanup(
  env: Env,
  now = Date.now()
): Promise<CleanupPreviewResult> {
  const db = env.DB;
  const stats = await getStorageStats(db);
  const triggerBytes = Math.floor((stats.trigger_pct / 100) * STORAGE_LIMIT_BYTES);
  const targetBytes = Math.floor((stats.target_pct / 100) * STORAGE_LIMIT_BYTES);

  const selectedIds = new Set<string>();
  const previewItems: CleanupPreviewItem[] = [];
  let retentionCount = 0;
  let retentionFreed = 0;

  const rules = resolveFixedExpiryCutoffs(now);
  for (const rule of rules) {
    const res = await db
      .prepare(
        `SELECT id, type, original_name, target_url, size_bytes, created_at
         FROM links_files
         WHERE status = 'active' AND retention_type = ? AND created_at > 0 AND created_at < ?
         ORDER BY created_at ASC, id ASC
         LIMIT 200`
      )
      .bind(rule.retentionType, rule.cutoff)
      .all<Omit<CleanupPreviewItem, 'reason'>>();

    for (const row of res.results ?? []) {
      if (selectedIds.has(row.id)) continue;
      selectedIds.add(row.id);
      retentionCount += 1;
      retentionFreed += row.size_bytes;
      previewItems.push({ ...row, reason: 'retention_rule' });
    }
  }

  let simulatedTotal = Math.max(0, stats.total_bytes - retentionFreed);
  const wouldTriggerFifo = stats.total_bytes > triggerBytes || simulatedTotal > triggerBytes;
  let fifoCount = 0;
  let fifoFreed = 0;

  const shortCutoff = now - RETENTION_RULES.short.minDays * DAY_MS;
  const longCutoff = now - RETENTION_RULES.long.minDays * DAY_MS;

  // Simulate FIFO cleanup from trigger (or manual force down to targetBytes when above targetBytes)
  if (simulatedTotal > targetBytes && (wouldTriggerFifo || simulatedTotal > triggerBytes)) {
    const remainingBudget = Math.max(0, MAX_CLEANUP_FILES_PER_RUN);
    if (remainingBudget > 0) {
      const candidates = await db
        .prepare(
          `SELECT id, type, original_name, target_url, size_bytes, created_at
           FROM links_files
           WHERE status = 'active'
             AND size_bytes > 0
             AND r2_key IS NOT NULL
             AND created_at > 0
             AND (
               (retention_type = 'long' AND created_at < ?)
               OR (retention_type != 'long' AND created_at < ?)
             )
           ORDER BY created_at ASC, id ASC
           LIMIT ?`
        )
        .bind(longCutoff, shortCutoff, remainingBudget)
        .all<Omit<CleanupPreviewItem, 'reason'>>();

      for (const row of candidates.results ?? []) {
        if (simulatedTotal <= targetBytes) break;
        if (selectedIds.has(row.id)) continue;
        selectedIds.add(row.id);
        simulatedTotal = Math.max(0, simulatedTotal - row.size_bytes);
        fifoCount += 1;
        fifoFreed += row.size_bytes;
        previewItems.push({ ...row, reason: 'fifo_threshold' });
      }
    }
  }

  const skippedProtectedCount = await countProtectedActiveFiles(db, now);
  const totalBytesToFree = retentionFreed + fifoFreed;
  return {
    currentTotalBytes: stats.total_bytes,
    triggerBytes,
    targetBytes,
    wouldTriggerFifo,
    retentionCount,
    fifoCount,
    skippedProtectedCount,
    totalFilesToDelete: retentionCount + fifoCount,
    totalBytesToFree,
    projectedTotalAfter: Math.max(0, stats.total_bytes - totalBytesToFree),
    items: previewItems.slice(0, 50),
  };
}

/**
 * Purges edge cache for a given short link ID so deleted/blocked items stop serving immediately.
 */
export async function purgeShortLinkCache(originUrl: string | undefined, id: string): Promise<void> {
  if (!originUrl || typeof caches === 'undefined') return;
  try {
    const cache = (caches as unknown as { default: Cache }).default;
    const upperUrl = new URL(`/f/${id.toUpperCase()}`, originUrl).toString();
    const rawUrl = new URL(`/f/${id}`, originUrl).toString();
    await cache.delete(upperUrl);
    if (rawUrl !== upperUrl) {
      await cache.delete(rawUrl);
    }
  } catch {
    // Ignore cache delete errors in test/local environments
  }
}

interface CleanupCandidateRow {
  id: string;
  original_name: string | null;
  r2_key: string | null;
  size_bytes: number;
  created_at: number;
}

/**
 * Deletes a single file from R2, then marks its D1 row removed, decrements
 * storage_stats.total_bytes (only if transitioned from active), and logs to
 * cleanup_file_log. If R2 delete fails, logs failure and leaves D1 untouched.
 */
async function deleteSingleCleanupItem(params: {
  env: Env;
  item: CleanupCandidateRow;
  reason: string;
  trigger: 'upload' | 'daily' | 'manual';
  originUrl?: string;
  now: number;
}): Promise<{ deleted: boolean; freedBytes: number }> {
  const { env, item, reason, trigger, originUrl, now } = params;
  const db = env.DB;

  if (item.r2_key) {
    try {
      await env.FILES.delete(item.r2_key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await db
        .prepare(
          `INSERT INTO cleanup_file_log
           (run_time, file_id, original_name, size_bytes, file_created_at, reason, trigger, status, error_message)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'failed', ?)`
        )
        .bind(
          now,
          item.id,
          item.original_name,
          item.size_bytes,
          item.created_at,
          reason,
          trigger,
          msg.slice(0, 500)
        )
        .run()
        .catch(() => {});
      return { deleted: false, freedBytes: 0 };
    }
  }

  await purgeShortLinkCache(originUrl, item.id);

  const updateRes = await db
    .prepare(
      `UPDATE links_files
       SET status = 'removed', removed_reason = ?
       WHERE id = ? AND status = 'active'`
    )
    .bind(reason, item.id)
    .run();

  if (!updateRes.meta.changes) {
    return { deleted: false, freedBytes: 0 };
  }

  const freed = Math.max(0, item.size_bytes);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO cleanup_file_log
         (run_time, file_id, original_name, size_bytes, file_created_at, reason, trigger, status, error_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'deleted', NULL)`
      )
      .bind(now, item.id, item.original_name, freed, item.created_at, reason, trigger),
  ];
  if (freed > 0) {
    stmts.push(
      db
        .prepare('UPDATE storage_stats SET total_bytes = MAX(0, total_bytes - ?) WHERE id = 1')
        .bind(freed)
    );
  }
  await db.batch(stmts);

  // If this file belonged to any active bundle, remove those bundles and their sibling files too
  await cascadeRemoveBundlesForFile({ env, fileId: item.id, reason, trigger, originUrl, now });

  return { deleted: true, freedBytes: freed };
}

/**
 * When a file belonging to a multi-file bundle is removed by retention/FIFO rotation,
 * mark its parent bundle removed and clean up any remaining active sibling files so
 * no orphaned files or half-broken bundle pages remain.
 */
async function cascadeRemoveBundlesForFile(params: {
  env: Env;
  fileId: string;
  reason: string;
  trigger: 'upload' | 'daily' | 'manual';
  originUrl?: string;
  now: number;
}): Promise<void> {
  const { env, fileId, reason, trigger, originUrl, now } = params;
  const db = env.DB;

  const affected = await db
    .prepare(
      `SELECT DISTINCT b.id
       FROM bundles b
       INNER JOIN bundle_items bi ON bi.bundle_id = b.id
       WHERE bi.file_id = ? AND b.status = 'active'`
    )
    .bind(fileId)
    .all<{ id: string }>()
    .catch(() => ({ results: [] as Array<{ id: string }> }));

  for (const bundle of affected.results ?? []) {
    await db
      .prepare("UPDATE bundles SET status = 'removed', removed_reason = ? WHERE id = ? AND status = 'active'")
      .bind(reason, bundle.id)
      .run()
      .catch(() => {});

    const siblings = await db
      .prepare(
        `SELECT lf.id, lf.original_name, lf.r2_key, lf.size_bytes, lf.created_at
         FROM bundle_items bi
         INNER JOIN links_files lf ON lf.id = bi.file_id
         WHERE bi.bundle_id = ? AND lf.status = 'active' AND lf.id != ?`
      )
      .bind(bundle.id, fileId)
      .all<CleanupCandidateRow>()
      .catch(() => ({ results: [] as CleanupCandidateRow[] }));

    for (const sib of siblings.results ?? []) {
      if (sib.r2_key) {
        await env.FILES.delete(sib.r2_key).catch(() => {});
      }
      await purgeShortLinkCache(originUrl, sib.id);
      const upd = await db
        .prepare("UPDATE links_files SET status = 'removed', removed_reason = ? WHERE id = ? AND status = 'active'")
        .bind(`bundle_${reason}`, sib.id)
        .run()
        .catch(() => ({ meta: { changes: 0 } }));
      if (upd.meta.changes) {
        const sibFreed = Math.max(0, sib.size_bytes);
        const batch: D1PreparedStatement[] = [
          db
            .prepare(
              `INSERT INTO cleanup_file_log
               (run_time, file_id, original_name, size_bytes, file_created_at, reason, trigger, status, error_message)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'deleted', NULL)`
            )
            .bind(now, sib.id, sib.original_name, sibFreed, sib.created_at, `bundle_${reason}`, trigger),
        ];
        if (sibFreed > 0) {
          batch.push(
            db.prepare('UPDATE storage_stats SET total_bytes = MAX(0, total_bytes - ?) WHERE id = 1').bind(sibFreed)
          );
        }
        await db.batch(batch).catch(() => {});
      }
    }
  }
}

/**
 * FIFO Storage Auto-Cleanup:
 * - Runs when total_bytes > triggerBytes (90% = 9 GiB), or when forced manually/at hard-stop.
 * - Never deletes files younger than NEW_FILE_PROTECTION_MS (7 days) or with missing/zero created_at.
 * - Deletes oldest eligible active uploaded files (image, document, video) until <= targetBytes (80% = 8 GiB),
 *   capped at MAX_CLEANUP_FILES_PER_RUN (20) per invocation to stay within Workers Free plan limits.
 * - Uses a D1 lease lock to avoid concurrent cleanups.
 */
export async function runStorageCleanup(params: {
  env: Env;
  trigger: 'upload' | 'daily' | 'manual';
  excludeId?: string;
  force?: boolean;
  originUrl?: string;
  now?: number;
}): Promise<CleanupResult> {
  const { env, trigger, excludeId = '', force = false, originUrl } = params;
  const now = params.now ?? Date.now();
  const db = env.DB;

  const stats = await getStorageStats(db);
  const triggerBytes = Math.floor((stats.trigger_pct / 100) * STORAGE_LIMIT_BYTES);
  const targetBytes = Math.floor((stats.target_pct / 100) * STORAGE_LIMIT_BYTES);
  const retentionRules = trigger === 'daily' ? resolveFixedExpiryCutoffs(now) : [];

  if (!force && stats.total_bytes <= triggerBytes && retentionRules.length === 0) {
    return {
      ran: false,
      filesDeleted: 0,
      filesFailed: 0,
      bytesFreed: 0,
      totalAfter: stats.total_bytes,
      skippedProtectedCount: 0,
      skippedReason: 'below_trigger',
    };
  }

  // Acquire exclusive lease lock
  const lockUntil = now + LOCK_DURATION_MS;
  const lockRes = await db
    .prepare(
      'UPDATE storage_stats SET cleanup_lock_until = ? WHERE id = 1 AND cleanup_lock_until < ?'
    )
    .bind(lockUntil, now)
    .run();

  if (!lockRes.meta.changes) {
    return {
      ran: false,
      filesDeleted: 0,
      filesFailed: 0,
      bytesFreed: 0,
      totalAfter: stats.total_bytes,
      skippedProtectedCount: 0,
      skippedReason: 'locked',
    };
  }

  let runningTotal = stats.total_bytes;
  let totalDeleted = 0;
  let totalFailed = 0;
  let totalFreed = 0;
  let skippedProtectedCount = 0;
  let note: string | null = null;

  try {
    // 1. Apply fixed max-retention auto-expiry on daily cron (even if storage is not full)
    if (trigger === 'daily' && retentionRules.length > 0) {
      for (const rule of retentionRules) {
        const expired = await db
          .prepare(
            `SELECT id, original_name, r2_key, size_bytes, created_at
             FROM links_files
             WHERE status = 'active' AND retention_type = ? AND created_at > 0 AND created_at < ? AND id != ?
             ORDER BY created_at ASC, id ASC
             LIMIT 100`
          )
          .bind(rule.retentionType, rule.cutoff, excludeId)
          .all<CleanupCandidateRow>();

        for (const item of expired.results ?? []) {
          const outcome = await deleteSingleCleanupItem({
            env,
            item,
            reason: rule.reason,
            trigger,
            originUrl,
            now,
          });
          if (outcome.deleted) {
            runningTotal = Math.max(0, runningTotal - outcome.freedBytes);
            totalDeleted += 1;
            totalFreed += outcome.freedBytes;
          } else {
            totalFailed += 1;
          }
        }
      }
    }

    // 2. Process FIFO threshold cleanup if above triggerBytes (or forced),
    //    targeting only R2-backed files (size_bytes > 0) past their minimum retention.
    skippedProtectedCount = await countProtectedActiveFiles(db, now, excludeId);
    const remainingBudget = MAX_CLEANUP_FILES_PER_RUN;
    if (remainingBudget > 0 && runningTotal > targetBytes && (force || runningTotal > triggerBytes)) {
      const shortCutoff = now - RETENTION_RULES.short.minDays * DAY_MS;
      const longCutoff = now - RETENTION_RULES.long.minDays * DAY_MS;
      const candidates = await db
        .prepare(
          `SELECT id, original_name, r2_key, size_bytes, created_at
           FROM links_files
           WHERE status = 'active'
             AND size_bytes > 0
             AND r2_key IS NOT NULL
             AND id != ?
             AND created_at > 0
             AND (
               (retention_type = 'long' AND created_at < ?)
               OR (retention_type != 'long' AND created_at < ?)
             )
           ORDER BY created_at ASC, id ASC
           LIMIT ?`
        )
        .bind(excludeId, longCutoff, shortCutoff, Math.min(BATCH_SIZE, remainingBudget))
        .all<CleanupCandidateRow>();

      const rows = candidates.results ?? [];
      const toDelete: CleanupCandidateRow[] = [];
      let simulated = runningTotal;

      for (const row of rows) {
        if (simulated <= targetBytes) break;
        toDelete.push(row);
        simulated = Math.max(0, simulated - row.size_bytes);
      }

      if (toDelete.length === 0 && rows.length === 0) {
        note = 'stopped_all_files_protected';
      } else {
        for (const item of toDelete) {
          const outcome = await deleteSingleCleanupItem({
            env,
            item,
            reason: 'cleanup_fifo',
            trigger,
            originUrl,
            now,
          });
          if (outcome.deleted) {
            runningTotal = Math.max(0, runningTotal - outcome.freedBytes);
            totalDeleted += 1;
            totalFreed += outcome.freedBytes;
          } else {
            totalFailed += 1;
          }
        }
        if (runningTotal > targetBytes && rows.length < Math.min(BATCH_SIZE, remainingBudget)) {
          note = 'stopped_all_files_protected';
        }
      }
    }

    if (totalDeleted > 0 || totalFailed > 0 || trigger === 'manual' || note !== null) {
      await db
        .prepare(
          `INSERT INTO cleanup_log (run_time, files_deleted, bytes_freed, total_after, trigger, note)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(now, totalDeleted, totalFreed, runningTotal, trigger, note)
        .run();
    }

    if (trigger === 'daily' || totalDeleted > 0) {
      await recordDailyStorageSnapshot(db, runningTotal, now);
    }
  } finally {
    await db
      .prepare('UPDATE storage_stats SET cleanup_lock_until = 0 WHERE id = 1')
      .run();
  }

  return {
    ran: true,
    filesDeleted: totalDeleted,
    filesFailed: totalFailed,
    bytesFreed: totalFreed,
    totalAfter: runningTotal,
    skippedProtectedCount,
    note,
  };
}

/**
 * Sends a daily warning email to the owner when storage usage crosses 70%.
 */
export async function maybeSendStorageAlert(env: Env, now = Date.now()): Promise<boolean> {
  if (!env.ADMIN_EMAIL || !env.EMAIL_API_KEY) return false;
  const stats = await getStorageStats(env.DB);
  const warningBytes = Math.floor(0.7 * STORAGE_LIMIT_BYTES);

  if (stats.total_bytes < warningBytes) return false;
  if (now - stats.last_alert_at < DAY_MS) return false;

  const email = buildStorageAlertEmail({
    usedBytes: stats.total_bytes,
    limitBytes: STORAGE_LIMIT_BYTES,
    triggerPct: stats.trigger_pct,
    appName: env.APP_NAME ?? 'Azhar Kashaf Center',
  });

  const sent = await sendEmail(env, {
    to: env.ADMIN_EMAIL,
    ...email,
  });

  if (sent) {
    await env.DB
      .prepare('UPDATE storage_stats SET last_alert_at = ? WHERE id = 1')
      .bind(now)
      .run();
  }
  return sent;
}

/**
 * Deletes expired temporary files created by the AI extraction section (`ALL FILES DATA`)
 * and reclaims their R2 storage quota.
 */
export async function cleanupExpiredExtractionFiles(env: Env, now = Date.now()): Promise<number> {
  const expired = await env.DB
    .prepare(
      `SELECT id, r2_key, size_bytes
       FROM extraction_files
       WHERE status = 'active' AND expires_at <= ?
       LIMIT 100`
    )
    .bind(now)
    .all<{ id: string; r2_key: string; size_bytes: number }>();

  const rows = expired.results ?? [];
  if (rows.length === 0) return 0;

  let freed = 0;
  const stmts: D1PreparedStatement[] = [];
  for (const row of rows) {
    await env.FILES.delete(row.r2_key).catch(() => {});
    stmts.push(
      env.DB.prepare("UPDATE extraction_files SET status = 'removed' WHERE id = ?").bind(row.id)
    );
    freed += row.size_bytes;
  }

  if (freed > 0) {
    stmts.push(
      env.DB
        .prepare('UPDATE storage_stats SET total_bytes = MAX(0, total_bytes - ?) WHERE id = 1')
        .bind(freed)
    );
  }

  await env.DB.batch(stmts);
  return rows.length;
}

/**
 * Deletes expired or cancelled upload reservations: removes any partial/orphaned
 * R2 objects first, then deletes the D1 rows.
 */
export async function cleanupExpiredReservations(env: Env, now = Date.now()): Promise<number> {
  const stale = await env.DB
    .prepare(
      `SELECT id, r2_key
       FROM upload_reservations
       WHERE (status = 'reserved' AND expires_at < ?) OR status = 'cancelled'
       LIMIT 100`
    )
    .bind(now)
    .all<{ id: string; r2_key: string | null }>();

  const rows = stale.results ?? [];
  if (rows.length === 0) return 0;

  const r2Keys = rows
    .map((r) => r.r2_key)
    .filter((k): k is string => typeof k === 'string' && k.length > 0);
  if (r2Keys.length > 0) {
    await env.FILES.delete(r2Keys).catch(() => {});
  }

  const stmts = rows.map((r) =>
    env.DB.prepare('DELETE FROM upload_reservations WHERE id = ?').bind(r.id)
  );
  await env.DB.batch(stmts);
  return rows.length;
}

/**
 * Reconciles D1 active file records and storage_stats.total_bytes against actual R2 objects.
 * - Pages through env.FILES.list({ limit: 1000, cursor })
 * - Marks active links_files / extraction_files whose R2 object is missing as 'removed'
 * - Updates storage_stats.total_bytes to the exact R2 payload sum and logs every correction.
 */
export async function reconcileStorageStats(env: Env, now = Date.now()): Promise<ReconcileResult> {
  const db = env.DB;
  const r2Map = new Map<string, number>();
  let cursor: string | undefined;

  do {
    const listed = await env.FILES.list({ limit: 1000, cursor });
    for (const obj of listed.objects) {
      r2Map.set(obj.key, obj.size);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  let r2TotalBytes = 0;
  for (const size of r2Map.values()) {
    r2TotalBytes += size;
  }

  const [stats, activeLinks, activeExtract] = await Promise.all([
    getStorageStats(db),
    db
      .prepare(
        `SELECT id, original_name, r2_key, size_bytes, created_at
         FROM links_files
         WHERE status = 'active' AND r2_key IS NOT NULL`
      )
      .all<CleanupCandidateRow>(),
    db
      .prepare(
        `SELECT id, original_name, r2_key, size_bytes, created_at
         FROM extraction_files
         WHERE status = 'active'`
      )
      .all<CleanupCandidateRow>(),
  ]);

  const activeD1Keys = new Set<string>();
  const missingLinks: CleanupCandidateRow[] = [];
  for (const row of activeLinks.results ?? []) {
    if (row.r2_key && r2Map.has(row.r2_key)) {
      activeD1Keys.add(row.r2_key);
    } else {
      missingLinks.push(row);
    }
  }

  const missingExtract: CleanupCandidateRow[] = [];
  for (const row of activeExtract.results ?? []) {
    if (row.r2_key && r2Map.has(row.r2_key)) {
      activeD1Keys.add(row.r2_key);
    } else {
      missingExtract.push(row);
    }
  }

  let orphanedR2Count = 0;
  for (const key of r2Map.keys()) {
    if (!activeD1Keys.has(key)) {
      orphanedR2Count += 1;
    }
  }

  const stmts: D1PreparedStatement[] = [];
  for (const row of missingLinks) {
    stmts.push(
      db
        .prepare(
          `UPDATE links_files
           SET status = 'removed', removed_reason = 'reconcile_missing_r2'
           WHERE id = ? AND status = 'active'`
        )
        .bind(row.id),
      db
        .prepare(
          `INSERT INTO cleanup_file_log
           (run_time, file_id, original_name, size_bytes, file_created_at, reason, trigger, status, error_message)
           VALUES (?, ?, ?, ?, ?, 'reconcile_missing_r2', 'reconcile', 'reconciled', NULL)`
        )
        .bind(now, row.id, row.original_name, row.size_bytes, row.created_at)
    );
  }

  for (const row of missingExtract) {
    stmts.push(
      db
        .prepare(`UPDATE extraction_files SET status = 'removed' WHERE id = ? AND status = 'active'`)
        .bind(row.id),
      db
        .prepare(
          `INSERT INTO cleanup_file_log
           (run_time, file_id, original_name, size_bytes, file_created_at, reason, trigger, status, error_message)
           VALUES (?, ?, ?, ?, ?, 'reconcile_missing_r2', 'reconcile', 'reconciled', NULL)`
        )
        .bind(now, row.id, row.original_name, row.size_bytes, row.created_at)
    );
  }

  stmts.push(
    db.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(r2TotalBytes),
    db
      .prepare(
        `INSERT INTO cleanup_log (run_time, files_deleted, bytes_freed, total_after, trigger, note)
         VALUES (?, ?, ?, ?, 'manual', ?)`
      )
      .bind(
        now,
        missingLinks.length + missingExtract.length,
        Math.max(0, stats.total_bytes - r2TotalBytes),
        r2TotalBytes,
        `reconciled_d1_to_r2 (prev=${stats.total_bytes}, r2=${r2TotalBytes}, orphans=${orphanedR2Count})`
      )
  );

  // Execute in chunks of 50 statements to stay well below D1 limits
  for (let i = 0; i < stmts.length; i += 50) {
    await db.batch(stmts.slice(i, i + 50));
  }
  await recordDailyStorageSnapshot(db, r2TotalBytes, now);

  return {
    ran: true,
    r2ObjectCount: r2Map.size,
    r2TotalBytes,
    previousTotalBytes: stats.total_bytes,
    missingLinksFilesFixed: missingLinks.length,
    missingExtractionFilesFixed: missingExtract.length,
    orphanedR2Count,
  };
}
