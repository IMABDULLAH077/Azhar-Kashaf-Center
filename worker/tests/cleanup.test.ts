import { describe, expect, it, vi } from 'vitest';
import workerEntry, { createApp } from '../src/index';
import {
  HARD_STOP_BYTES,
  maybeSendStorageAlert,
  NEW_FILE_PROTECTION_MS,
  previewStorageCleanup,
  reconcileStorageStats,
  runStorageCleanup,
  STORAGE_LIMIT_BYTES,
} from '../src/services/cleanup';
import { sendEmail } from '../src/services/email';
import { createTestEnv } from './helpers/mockCloudflare';

describe('FIFO Storage Auto-Cleanup, Cron & 70% Email Alerts (Part C7 & E6)', () => {
  it('deletes oldest uploaded files of any type above 90% down to <= 80%, keeps newest & links untouched', async () => {
    const env = createTestEnv();
    const app = createApp();

    const GB = 1024 * 1024 * 1024;
    const seeded = [
      { id: 'old_img1', type: 'image', size: 2 * GB, created: 1000, r2: 'image/1.png' },
      { id: 'old_doc2', type: 'document', size: 1.5 * GB, created: 2000, r2: 'document/2.pdf' },
      { id: 'mid_vid3', type: 'video', size: 2 * GB, created: 3000, r2: 'video/3.mp4' },
      { id: 'new_img4', type: 'image', size: 3 * GB, created: 4000, r2: 'image/4.png' },
      { id: 'newest_5', type: 'video', size: 1 * GB, created: 5000, r2: 'video/5.mp4' },
    ];

    let total = 0;
    for (const item of seeded) {
      await env.FILES.put(item.r2, new Uint8Array([1, 2, 3]));
      await env.DB
        .prepare(
          `INSERT INTO links_files (id, type, original_name, mime_type, size_bytes, r2_key, created_at, status)
           VALUES (?, ?, 'file', 'application/octet-stream', ?, ?, ?, 'active')`
        )
        .bind(item.id, item.type, item.size, item.r2, item.created)
        .run();
      total += item.size;
    }

    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, target_url, size_bytes, created_at, status)
         VALUES ('keep_lnk', 'link', 'https://example.com', 0, 500, 'active')`
      )
      .run();

    await env.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(total).run();

    const res = await runStorageCleanup({
      env,
      trigger: 'upload',
      excludeId: 'newest_5',
      originUrl: 'https://worker.local',
    });

    expect(res.ran).toBe(true);
    expect(res.filesDeleted).toBe(1);
    expect(res.totalAfter).toBeLessThanOrEqual(0.8 * STORAGE_LIMIT_BYTES);

    expect(env.FILES.store.has('image/1.png')).toBe(false);
    const removedRes = await app.request('https://worker.local/f/old_img1', {}, env);
    expect(removedRes.status).toBe(410);
    expect(await removedRes.text()).toContain('This file was removed to free up storage');

    const linkRes = await app.request('https://worker.local/f/keep_lnk', {}, env);
    expect(linkRes.status).toBe(302);

    const logRow = await env.DB.prepare('SELECT * FROM cleanup_log ORDER BY id DESC LIMIT 1').first<{
      files_deleted: number;
      trigger: string;
    }>();
    expect(logRow?.files_deleted).toBe(1);
    expect(logRow?.trigger).toBe('upload');
  });

  it('never deletes the just-uploaded file even when no older files exist above 80%', async () => {
    const env = createTestEnv();
    const GB = 1024 * 1024 * 1024;
    await env.FILES.put('video/just_uploaded.mp4', new Uint8Array([1, 2, 3]));
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, original_name, mime_type, size_bytes, r2_key, created_at, status)
         VALUES ('just_new', 'video', 'new.mp4', 'video/mp4', ?, 'video/just_uploaded.mp4', 9999, 'active')`
      )
      .bind(8.5 * GB)
      .run();
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(8.5 * GB).run();

    const res = await runStorageCleanup({
      env,
      trigger: 'upload',
      excludeId: 'just_new',
    });

    expect(res.filesDeleted).toBe(0);
    expect(env.FILES.store.has('video/just_uploaded.mp4')).toBe(true);
  });

  it('skips email safely when EMAIL_API_KEY is missing and limits 70% alerts to at most once per day', async () => {
    const envNoKey = createTestEnv({ EMAIL_API_KEY: undefined });
    const GB = 1024 * 1024 * 1024;
    await envNoKey.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(7.5 * GB).run();

    // Missing EMAIL_API_KEY must skip without throwing
    await expect(
      sendEmail(envNoKey, {
        to: 'darkjutt7777@gmail.com',
        subject: 'Test',
        html: '<p>Test</p>',
        text: 'Test',
      })
    ).resolves.toBe(false);
    await expect(maybeSendStorageAlert(envNoKey, 1_000_000)).resolves.toBe(false);

    // With EMAIL_API_KEY set, sends once at 70%+ and suppresses duplicate within 24 hours
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'email_123' }), { status: 200 })
    );

    try {
      const envWithKey = createTestEnv({ EMAIL_API_KEY: 're_dummy_test_key' });
      await envWithKey.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(7.5 * GB).run();

      const t0 = 1_700_000_000_000;
      const firstAlert = await maybeSendStorageAlert(envWithKey, t0);
      expect(firstAlert).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0][0]).toBe('https://api.resend.com/emails');

      const secondSameDay = await maybeSendStorageAlert(envWithKey, t0 + 60 * 60 * 1000);
      expect(secondSameDay).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const nextDay = await maybeSendStorageAlert(envWithKey, t0 + 25 * 60 * 60 * 1000);
      expect(nextDay).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('runs daily cron cleanup safely via scheduled handler', async () => {
    const env = createTestEnv();
    const GB = 1024 * 1024 * 1024;
    await env.FILES.put('image/cron_old.png', new Uint8Array([1, 2, 3]));
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, original_name, mime_type, size_bytes, r2_key, created_at, status)
         VALUES ('cron_old1', 'image', 'old.png', 'image/png', ?, 'image/cron_old.png', 100, 'active')`
      )
      .bind(9.2 * GB)
      .run();
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(9.2 * GB).run();

    const waitPromises: Promise<unknown>[] = [];
    await workerEntry.scheduled(
      { cron: '0 2 * * *', scheduledTime: Date.now() } as ScheduledController,
      env,
      { waitUntil: (p: Promise<unknown>) => waitPromises.push(p) } as unknown as ExecutionContext
    );
    await Promise.all(waitPromises);

    expect(env.FILES.store.has('image/cron_old.png')).toBe(false);
    const logRow = await env.DB.prepare('SELECT trigger, files_deleted FROM cleanup_log ORDER BY id DESC LIMIT 1').first<{
      trigger: string;
      files_deleted: number;
    }>();
    expect(logRow?.trigger).toBe('daily');
    expect(logRow?.files_deleted).toBe(1);
  });

  it('enforces 7-day protection (6d kept, exact 7d kept, 8d deleted), stops at 80%, and matches preview', async () => {
    const env = createTestEnv();
    const GB = 1024 * 1024 * 1024;
    const now = 1_800_000_000_000;
    const DAY = 24 * 60 * 60 * 1000;

    await env.DB
      .prepare('UPDATE storage_stats SET trigger_pct = 90, target_pct = 80 WHERE id = 1')
      .run();

    const files = [
      { id: 'old_8d_a', name: '8d-a.pdf', size: 1.5 * GB, created: now - 8 * DAY, r2: 'document/8a.pdf' },
      { id: 'old_8d_b', name: '8d-b.pdf', size: 1.0 * GB, created: now - 8 * DAY + 1000, r2: 'document/8b.pdf' },
      { id: 'exact_7d', name: 'exact-7d.pdf', size: 2.5 * GB, created: now - NEW_FILE_PROTECTION_MS, r2: 'document/7d.pdf' },
      { id: 'new_6d', name: '6d.pdf', size: 4.5 * GB, created: now - 6 * DAY, r2: 'document/6d.pdf' },
    ];

    let total = 0;
    for (const f of files) {
      await env.FILES.put(f.r2, new Uint8Array([1]));
      await env.DB
        .prepare(
          `INSERT INTO links_files (id, type, original_name, mime_type, size_bytes, r2_key, created_at, status)
           VALUES (?, 'document', ?, 'application/pdf', ?, ?, ?, 'active')`
        )
        .bind(f.id, f.name, f.size, f.r2, f.created)
        .run();
      total += f.size;
    }
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(total).run();

    const preview = await previewStorageCleanup(env, now);
    // 9.5 GB total -> 80% is 8.0 GB; deleting old_8d_a (1.5 GB) brings it to 8.0 GB, so old_8d_b is NOT needed
    expect(preview.totalFilesToDelete).toBe(1);
    expect(preview.items.map((i) => i.id)).toEqual(['old_8d_a']);

    const res = await runStorageCleanup({ env, trigger: 'daily', now });
    expect(res.ran).toBe(true);
    expect(res.filesDeleted).toBe(preview.totalFilesToDelete);
    expect(res.bytesFreed).toBe(preview.totalBytesToFree);
    expect(res.totalAfter).toBe(8 * GB);

    expect(env.FILES.store.has('document/8a.pdf')).toBe(false);
    expect(env.FILES.store.has('document/8b.pdf')).toBe(true);
    expect(env.FILES.store.has('document/7d.pdf')).toBe(true);
    expect(env.FILES.store.has('document/6d.pdf')).toBe(true);

    const fileLog = await env.DB
      .prepare('SELECT file_id, original_name, size_bytes, file_created_at, reason, status FROM cleanup_file_log')
      .all<{
        file_id: string;
        original_name: string;
        size_bytes: number;
        file_created_at: number;
        reason: string;
        status: string;
      }>();
    expect(fileLog.results).toHaveLength(1);
    expect(fileLog.results[0]).toMatchObject({
      file_id: 'old_8d_a',
      original_name: '8d-a.pdf',
      size_bytes: 1.5 * GB,
      file_created_at: now - 8 * DAY,
      reason: 'cleanup_fifo',
      status: 'deleted',
    });
  });

  it('stops without deleting when all files are under 7 days, logs note, and rejects new upload with 507', async () => {
    const env = createTestEnv();
    const app = createApp();
    const GB = 1024 * 1024 * 1024;
    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;

    await env.DB
      .prepare('UPDATE storage_stats SET trigger_pct = 90, target_pct = 80 WHERE id = 1')
      .run();

    await env.FILES.put('document/recent.pdf', new Uint8Array([1]));
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, original_name, mime_type, size_bytes, r2_key, created_at, status)
         VALUES ('recent1', 'document', 'recent.pdf', 'application/pdf', ?, 'document/recent.pdf', ?, 'active')`
      )
      .bind(9.49 * GB, now - 2 * DAY)
      .run();
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(9.49 * GB).run();

    const res = await runStorageCleanup({ env, trigger: 'daily', now });
    expect(res.ran).toBe(true);
    expect(res.filesDeleted).toBe(0);
    expect(res.note).toBe('stopped_all_files_under_7_days');
    expect(env.FILES.store.has('document/recent.pdf')).toBe(true);

    const logRow = await env.DB
      .prepare('SELECT note, files_deleted FROM cleanup_log ORDER BY id DESC LIMIT 1')
      .first<{ note: string | null; files_deleted: number }>();
    expect(logRow?.files_deleted).toBe(0);
    expect(logRow?.note).toBe('stopped_all_files_under_7_days');

    // Reserve above HARD_STOP_BYTES (9.5 GB) with valid 20 MB document must fail with 507 without deleting recent1
    const reserveRes = await app.request(
      'https://worker.local/api/upload/reserve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: 'too-big.pdf',
          category: 'document',
          sizeBytes: 20 * 1024 * 1024,
        }),
      },
      env
    );
    expect(reserveRes.status).toBe(507);
    expect(env.FILES.store.has('document/recent.pdf')).toBe(true);
  });

  it('handles failed R2 delete mid-batch safely without drifting D1 counter and continues', async () => {
    const env = createTestEnv();
    const GB = 1024 * 1024 * 1024;
    const now = 1_800_000_000_000;
    const DAY = 24 * 60 * 60 * 1000;

    await env.DB
      .prepare('UPDATE storage_stats SET trigger_pct = 90, target_pct = 80 WHERE id = 1')
      .run();

    await env.FILES.put('document/fail1.pdf', new Uint8Array([1]));
    await env.FILES.put('document/ok2.pdf', new Uint8Array([1]));
    await env.FILES.put('document/keep3.pdf', new Uint8Array([1]));
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, original_name, mime_type, size_bytes, r2_key, created_at, status)
         VALUES
           ('fail1', 'document', 'fail1.pdf', 'application/pdf', ?, 'document/fail1.pdf', ?, 'active'),
           ('ok2', 'document', 'ok2.pdf', 'application/pdf', ?, 'document/ok2.pdf', ?, 'active'),
           ('keep3', 'document', 'keep3.pdf', 'application/pdf', ?, 'document/keep3.pdf', ?, 'active')`
      )
      .bind(1 * GB, now - 10 * DAY, 1 * GB, now - 9 * DAY, 7.5 * GB, now - 1 * DAY)
      .run();
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(9.5 * GB).run();

    const origDelete = env.FILES.delete.bind(env.FILES);
    vi.spyOn(env.FILES, 'delete').mockImplementation(async (keys: string | string[]) => {
      if (keys === 'document/fail1.pdf') {
        throw new Error('Simulated R2 delete error');
      }
      return origDelete(keys);
    });

    const res = await runStorageCleanup({ env, trigger: 'daily', now });
    expect(res.filesDeleted).toBe(1);
    expect(res.filesFailed).toBe(1);
    expect(res.totalAfter).toBe(8.5 * GB);

    const failRow = await env.DB
      .prepare("SELECT status FROM links_files WHERE id = 'fail1'")
      .first<{ status: string }>();
    const okRow = await env.DB
      .prepare("SELECT status FROM links_files WHERE id = 'ok2'")
      .first<{ status: string }>();
    expect(failRow?.status).toBe('active');
    expect(okRow?.status).toBe('removed');

    const logs = await env.DB
      .prepare('SELECT file_id, status, error_message FROM cleanup_file_log ORDER BY id ASC')
      .all<{ file_id: string; status: string; error_message: string | null }>();
    expect(logs.results).toHaveLength(2);
    expect(logs.results[0]).toMatchObject({ file_id: 'fail1', status: 'failed' });
    expect(logs.results[1]).toMatchObject({ file_id: 'ok2', status: 'deleted', error_message: null });
  });

  it('reconciles missing-in-R2 D1 rows and resets storage_stats.total_bytes to exact R2 size', async () => {
    const env = createTestEnv();
    await env.FILES.put('document/present.pdf', new Uint8Array(1234));
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, original_name, mime_type, size_bytes, r2_key, created_at, status)
         VALUES
           ('present1', 'document', 'present.pdf', 'application/pdf', 1234, 'document/present.pdf', 1000, 'active'),
           ('missing1', 'document', 'missing.pdf', 'application/pdf', 9999, 'document/missing.pdf', 1000, 'active')`
      )
      .run();
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = 50000 WHERE id = 1').run();

    const rec = await reconcileStorageStats(env, 2_000_000);
    expect(rec.r2ObjectCount).toBe(1);
    expect(rec.r2TotalBytes).toBe(1234);
    expect(rec.missingLinksFilesFixed).toBe(1);

    const missingRow = await env.DB
      .prepare("SELECT status, removed_reason FROM links_files WHERE id = 'missing1'")
      .first<{ status: string; removed_reason: string }>();
    expect(missingRow).toEqual({ status: 'removed', removed_reason: 'reconcile_missing_r2' });

    const stats = await env.DB
      .prepare('SELECT total_bytes FROM storage_stats WHERE id = 1')
      .first<{ total_bytes: number }>();
    expect(stats?.total_bytes).toBe(1234);
  });
});
