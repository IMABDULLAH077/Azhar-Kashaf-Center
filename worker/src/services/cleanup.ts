import type { Env, ItemType, StorageStatsRow } from '../types';
import { recordDailyStorageSnapshot } from './analytics';
import { buildStorageAlertEmail, sendEmail } from './email';

export const STORAGE_LIMIT_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB
export const HARD_STOP_BYTES = Math.floor(9.5 * 1024 * 1024 * 1024); // 9.5 GB
const LOCK_DURATION_MS = 5 * 60 * 1000;
const BATCH_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CleanupResult {
  ran: boolean;
  filesDeleted: number;
  bytesFreed: number;
  totalAfter: number;
  skippedReason?: string;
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
    .prepare('INSERT OR IGNORE INTO storage_stats (id, total_bytes, trigger_pct, target_pct) VALUES (1, 0, 80, 70)')
    .run();
  return {
    id: 1,
    total_bytes: 0,
    trigger_pct: 80,
    target_pct: 70,
    expire_links_months: null,
    retention_image_days: null,
    retention_document_days: null,
    retention_video_days: null,
    retention_link_days: null,
    cleanup_lock_until: 0,
    last_alert_at: 0,
  };
}

function resolveRetentionCutoffs(stats: StorageStatsRow, now: number): Array<{ type: ItemType; cutoff: number; reason: string }> {
  const rules: Array<{ type: ItemType; cutoff: number; reason: string }> = [];
  if (stats.retention_image_days && stats.retention_image_days > 0) {
    rules.push({ type: 'image', cutoff: now - stats.retention_image_days * DAY_MS, reason: 'retention_expired' });
  }
  if (stats.retention_document_days && stats.retention_document_days > 0) {
    rules.push({ type: 'document', cutoff: now - stats.retention_document_days * DAY_MS, reason: 'retention_expired' });
  }
  if (stats.retention_video_days && stats.retention_video_days > 0) {
    rules.push({ type: 'video', cutoff: now - stats.retention_video_days * DAY_MS, reason: 'retention_expired' });
  }
  if (stats.retention_link_days && stats.retention_link_days > 0) {
    rules.push({ type: 'link', cutoff: now - stats.retention_link_days * DAY_MS, reason: 'link_expired' });
  } else if (stats.expire_links_months && stats.expire_links_months > 0) {
    rules.push({ type: 'link', cutoff: now - stats.expire_links_months * 30 * DAY_MS, reason: 'link_expired' });
  }
  return rules;
}

/**
 * Dry-run preview of files/links that would be deleted by retention rules and/or FIFO cleanup.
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

  const rules = resolveRetentionCutoffs(stats, now);
  for (const rule of rules) {
    const res = await db
      .prepare(
        `SELECT id, type, original_name, target_url, size_bytes, created_at
         FROM links_files
         WHERE status = 'active' AND type = ? AND created_at < ?
         ORDER BY created_at ASC, id ASC
         LIMIT 200`
      )
      .bind(rule.type, rule.cutoff)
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

  // Simulate FIFO cleanup from trigger (or manual force down to targetBytes when above targetBytes)
  if (simulatedTotal > targetBytes && (wouldTriggerFifo || simulatedTotal > triggerBytes)) {
    const candidates = await db
      .prepare(
        `SELECT id, type, original_name, target_url, size_bytes, created_at
         FROM links_files
         WHERE status = 'active' AND type IN ('image', 'document', 'video')
         ORDER BY created_at ASC, id ASC
         LIMIT 500`
      )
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

  const totalBytesToFree = retentionFreed + fifoFreed;
  return {
    currentTotalBytes: stats.total_bytes,
    triggerBytes,
    targetBytes,
    wouldTriggerFifo,
    retentionCount,
    fifoCount,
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

/**
 * FIFO Storage Auto-Cleanup:
 * - Runs when total_bytes > triggerBytes (default 80% = 8 GB), or when forced manually.
 * - Deletes oldest active uploaded files (image, document, video) regardless of type until <= targetBytes (default 70% = 7 GB).
 * - Never deletes excludeId (the newly uploaded file) or link-type QR records.
 * - Uses a D1 lease lock to avoid concurrent cleanups and processes in batches of 100.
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
  const retentionRules = trigger === 'daily' ? resolveRetentionCutoffs(stats, now) : [];

  if (!force && stats.total_bytes <= triggerBytes && retentionRules.length === 0) {
    return {
      ran: false,
      filesDeleted: 0,
      bytesFreed: 0,
      totalAfter: stats.total_bytes,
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
      bytesFreed: 0,
      totalAfter: stats.total_bytes,
      skippedReason: 'locked',
    };
  }

  let runningTotal = stats.total_bytes;
  let totalDeleted = 0;
  let totalFreed = 0;

  try {
    // 1. Apply per-type retention rules on daily cron
    if (trigger === 'daily' && retentionRules.length > 0) {
      for (const rule of retentionRules) {
        for (let batch = 0; batch < 5; batch++) {
          const expired = await db
            .prepare(
              `SELECT id, r2_key, size_bytes
               FROM links_files
               WHERE status = 'active' AND type = ? AND created_at < ? AND id != ?
               ORDER BY created_at ASC, id ASC
               LIMIT ?`
            )
            .bind(rule.type, rule.cutoff, excludeId, BATCH_SIZE)
            .all<{ id: string; r2_key: string | null; size_bytes: number }>();

          const rows = expired.results ?? [];
          if (rows.length === 0) break;

          let freed = 0;
          const stmts: D1PreparedStatement[] = [];
          for (const item of rows) {
            if (item.r2_key) {
              await env.FILES.delete(item.r2_key);
            }
            await purgeShortLinkCache(originUrl, item.id);
            stmts.push(
              db
                .prepare(
                  `UPDATE links_files
                   SET status = 'removed', removed_reason = ?
                   WHERE id = ? AND status = 'active'`
                )
                .bind(rule.reason, item.id)
            );
            freed += item.size_bytes;
          }

          runningTotal = Math.max(0, runningTotal - freed);
          totalDeleted += rows.length;
          totalFreed += freed;

          stmts.push(
            db.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(runningTotal)
          );
          await db.batch(stmts);
          if (rows.length < BATCH_SIZE) break;
        }
      }
    }

    // 2. Process FIFO threshold cleanup if above triggerBytes (or forced manually)
    if (force || runningTotal > triggerBytes) {
      for (let batch = 0; batch < 10 && runningTotal > targetBytes; batch++) {
        const candidates = await db
          .prepare(
            `SELECT id, r2_key, size_bytes
             FROM links_files
             WHERE status = 'active'
               AND type IN ('image', 'document', 'video')
               AND id != ?
             ORDER BY created_at ASC, id ASC
             LIMIT ?`
          )
          .bind(excludeId, BATCH_SIZE)
          .all<{ id: string; r2_key: string | null; size_bytes: number }>();

        const rows = candidates.results ?? [];
        if (rows.length === 0) break;

        const toDelete: Array<{ id: string; r2_key: string | null; size_bytes: number }> = [];
        let simulated = runningTotal;

        for (const row of rows) {
          if (simulated <= targetBytes) break;
          toDelete.push(row);
          simulated = Math.max(0, simulated - row.size_bytes);
        }

        if (toDelete.length === 0) break;

        let batchFreed = 0;
        const statements: D1PreparedStatement[] = [];

        for (const item of toDelete) {
          if (item.r2_key) {
            await env.FILES.delete(item.r2_key);
          }
          await purgeShortLinkCache(originUrl, item.id);
          statements.push(
            db
              .prepare(
                `UPDATE links_files
                 SET status = 'removed', removed_reason = 'cleanup_fifo'
                 WHERE id = ? AND status = 'active'`
              )
              .bind(item.id)
          );
          batchFreed += item.size_bytes;
        }

        runningTotal = Math.max(0, runningTotal - batchFreed);
        totalDeleted += toDelete.length;
        totalFreed += batchFreed;

        statements.push(
          db
            .prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1')
            .bind(runningTotal)
        );

        await db.batch(statements);

        if (toDelete.length < rows.length) {
          // Reached <= targetBytes inside this batch
          break;
        }
      }
    }

    if (totalDeleted > 0 || trigger === 'manual') {
      await db
        .prepare(
          `INSERT INTO cleanup_log (run_time, files_deleted, bytes_freed, total_after, trigger)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(now, totalDeleted, totalFreed, runningTotal, trigger)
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
    bytesFreed: totalFreed,
    totalAfter: runningTotal,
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
    appName: env.APP_NAME ?? 'Captain Kashaf Center',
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
