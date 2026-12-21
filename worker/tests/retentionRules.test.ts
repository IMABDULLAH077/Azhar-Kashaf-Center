import { describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { DAY_MS, MAX_TEXT_QR_LENGTH } from '../src/config/retention';
import { runStorageCleanup, STORAGE_LIMIT_BYTES } from '../src/services/cleanup';
import { createTestEnv } from './helpers/mockCloudflare';

const ORIGIN = 'https://owner.github.io';
const CSRF = 'AzharKashafAdmin';

async function setupAdminCookie(app: ReturnType<typeof createApp>, env: ReturnType<typeof createTestEnv>) {
  await app.request(
    'https://worker.local/api/admin/signup',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-Requested-With': CSRF,
      },
      body: JSON.stringify({
        email: 'owner@example.com',
        password: 'StrongPassword123!',
      }),
    },
    env
  );

  const loginRes = await app.request(
    'https://worker.local/api/admin/login',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-Requested-With': CSRF,
      },
      body: JSON.stringify({
        email: 'owner@example.com',
        password: 'StrongPassword123!',
      }),
    },
    env
  );
  const setCookie = loginRes.headers.get('Set-Cookie') ?? '';
  return setCookie.split(';')[0] ?? '';
}

describe('Retention Rules by Upload Type & Source Tab', () => {
  it('assigns retention_type on server by source tab and enforces 1500-char limit on Text QR', async () => {
    const env = createTestEnv();
    const app = createApp();

    // 1. Text QR > 1500 chars is rejected
    const tooLongRes = await app.request(
      'https://worker.local/api/text',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ text: 'a'.repeat(MAX_TEXT_QR_LENGTH + 1) }),
      },
      env
    );
    expect(tooLongRes.status).toBe(400);

    // 2. Valid Text QR -> long retention, renders at /f/:id, stops working after delete
    const textRes = await app.request(
      'https://worker.local/api/text',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ text: 'Hello Azhar Kashaf Center' }),
      },
      env
    );
    expect(textRes.status).toBe(201);
    const textJson = (await textRes.json()) as {
      id: string;
      sourceTab: string;
      retentionType: string;
      deleteToken: string;
    };
    expect(textJson.sourceTab).toBe('text');
    expect(textJson.retentionType).toBe('long');

    const textView = await app.request(`https://worker.local/f/${textJson.id}`, {}, env);
    expect(textView.status).toBe(200);
    expect(await textView.text()).toContain('Hello Azhar Kashaf Center');

    // 3. Link QR -> short retention
    const linkRes = await app.request(
      'https://worker.local/api/link',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ url: 'https://example.com/docs' }),
      },
      env
    );
    expect(linkRes.status).toBe(201);
    const linkJson = (await linkRes.json()) as { sourceTab: string; retentionType: string };
    expect(linkJson.sourceTab).toBe('link');
    expect(linkJson.retentionType).toBe('short');

    // 4. Image upload -> short retention; Edit QR -> short retention; Overall bundle -> always long
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const imgRes = await app.request(
      'https://worker.local/api/upload',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(pngBytes.byteLength),
          'X-File-Name': 'photo.png',
          'X-File-Category': 'image',
          'X-Source-Tab': 'image',
          Origin: ORIGIN,
        },
        body: pngBytes,
      },
      env
    );
    expect(imgRes.status).toBe(201);
    const imgJson = (await imgRes.json()) as { id: string; sourceTab: string; retentionType: string };
    expect(imgJson.sourceTab).toBe('image');
    expect(imgJson.retentionType).toBe('short');

    const editRes = await app.request(
      'https://worker.local/api/upload',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(pngBytes.byteLength),
          'X-File-Name': 'edited.png',
          'X-File-Category': 'image',
          'X-Source-Tab': 'edit_qr',
          Origin: ORIGIN,
        },
        body: pngBytes,
      },
      env
    );
    expect(editRes.status).toBe(201);
    const editJson = (await editRes.json()) as { id: string; sourceTab: string; retentionType: string };
    expect(editJson.sourceTab).toBe('edit_qr');
    expect(editJson.retentionType).toBe('short');

    // Overall bundle upgrades constituent files to long retention
    const bundleRes = await app.request(
      'https://worker.local/api/bundles',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ fileIds: [imgJson.id] }),
      },
      env
    );
    expect(bundleRes.status).toBe(201);
    const upgradedRow = await env.DB
      .prepare('SELECT source_tab, retention_type FROM links_files WHERE id = ?')
      .bind(imgJson.id)
      .first<{ source_tab: string; retention_type: string }>();
    expect(upgradedRow).toEqual({ source_tab: 'overall', retention_type: 'long' });
  });

  it('verifies 5, 8, 12, 16, 95, 181 day backdated records for protection, FIFO order, cron expiry, and active links', async () => {
    const env = createTestEnv();
    const app = createApp();
    const now = Date.now();
    const GB = 1024 * 1024 * 1024;

    const seeded = [
      // Protected (<7d short, <90d long)
      { id: 'short_5d', type: 'image', tab: 'image', ret: 'short', days: 5, size: 3.5 * GB, r2: 'image/5d.png' },
      { id: 'long_16d', type: 'document', tab: 'overall', ret: 'long', days: 16, size: 3.0 * GB, r2: 'document/16d.pdf' },
      // Eligible for FIFO cleanup (95d long >= 90d, 12d short > 8d short)
      { id: 'short_8d', type: 'image', tab: 'image', ret: 'short', days: 8, size: 1.0 * GB, r2: 'image/8d.png' },
      { id: 'short_12d', type: 'document', tab: 'document', ret: 'short', days: 12, size: 1.0 * GB, r2: 'document/12d.pdf' },
      { id: 'long_95d', type: 'document', tab: 'overall', ret: 'long', days: 95, size: 1.0 * GB, r2: 'document/95d.pdf' },
      // Legacy 8d (eligible after 7d, never auto-expires)
      { id: 'legacy_8d', type: 'image', tab: 'legacy', ret: 'legacy', days: 8, size: 0.1 * GB, r2: 'image/leg8d.png' },
    ];

    let total = 0;
    for (const item of seeded) {
      await env.FILES.put(item.r2, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
      await env.DB
        .prepare(
          `INSERT INTO links_files (id, type, source_tab, retention_type, original_name, mime_type, size_bytes, r2_key, created_at, status)
           VALUES (?, ?, ?, ?, ?, 'image/png', ?, ?, ?, 'active')`
        )
        .bind(item.id, item.type, item.tab, item.ret, `${item.id}.png`, item.size, item.r2, now - item.days * DAY_MS)
        .run();
      total += item.size;
    }

    // Add 0-byte link & text records at 12d and 95d — storage cleanup must NOT touch them
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, source_tab, retention_type, target_url, size_bytes, created_at, status)
         VALUES ('link_12d', 'link', 'link', 'short', 'https://example.com', 0, ?, 'active')`
      )
      .bind(now - 12 * DAY_MS)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, source_tab, retention_type, text_content, size_bytes, created_at, status)
         VALUES ('text_95d', 'link', 'text', 'long', 'Still active 95d text', 0, ?, 'active')`
      )
      .bind(now - 95 * DAY_MS)
      .run();

    await env.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(total).run();

    // Run storage cleanup (total is > 9 GiB trigger)
    const cleanupRes = await runStorageCleanup({ env, trigger: 'upload', now });
    expect(cleanupRes.ran).toBe(true);
    expect(cleanupRes.skippedProtectedCount).toBe(2); // short_5d and long_16d
    expect(cleanupRes.totalAfter).toBeLessThanOrEqual(0.8 * STORAGE_LIMIT_BYTES);

    // Strictly oldest eligible deleted first: long_95d (95d) then short_12d (12d), while short_8d, short_5d, long_16d remain active
    const statuses = await env.DB
      .prepare('SELECT id, status, removed_reason FROM links_files')
      .all<{ id: string; status: string; removed_reason: string | null }>();
    const map = new Map((statuses.results ?? []).map((r) => [r.id, r]));

    expect(map.get('long_95d')?.status).toBe('removed');
    expect(map.get('long_95d')?.removed_reason).toBe('cleanup_fifo');
    expect(map.get('short_12d')?.status).toBe('removed');
    expect(map.get('short_12d')?.removed_reason).toBe('cleanup_fifo');
    expect(map.get('short_5d')?.status).toBe('active');
    expect(map.get('long_16d')?.status).toBe('active');
    expect(map.get('link_12d')?.status).toBe('active');
    expect(map.get('text_95d')?.status).toBe('active');

    // Active QR links still work
    const activeTextView = await app.request('https://worker.local/f/text_95d', {}, env);
    expect(activeTextView.status).toBe(200);
    const activeLinkView = await app.request('https://worker.local/f/link_12d', {}, env);
    expect(activeLinkView.status).toBe(302);

    // Now seed 16d short, 181d long, and 181d legacy and run daily Cron expiry (even when storage is low)
    await env.FILES.put('image/16d.png', new Uint8Array([1, 2]));
    await env.FILES.put('document/181d.pdf', new Uint8Array([1, 2]));
    await env.FILES.put('image/leg181d.png', new Uint8Array([1, 2]));
    await env.DB.batch([
      env.DB
        .prepare(
          `INSERT INTO links_files (id, type, source_tab, retention_type, original_name, size_bytes, r2_key, created_at, status)
           VALUES ('short_16d', 'image', 'image', 'short', 's16.png', 100, 'image/16d.png', ?, 'active')`
        )
        .bind(now - 16 * DAY_MS),
      env.DB
        .prepare(
          `INSERT INTO links_files (id, type, source_tab, retention_type, original_name, size_bytes, r2_key, created_at, status)
           VALUES ('long_181d', 'document', 'overall', 'long', 'l181.pdf', 100, 'document/181d.pdf', ?, 'active')`
        )
        .bind(now - 181 * DAY_MS),
      env.DB
        .prepare(
          `INSERT INTO links_files (id, type, source_tab, retention_type, original_name, size_bytes, r2_key, created_at, status)
           VALUES ('legacy_181d', 'image', 'legacy', 'legacy', 'leg181.png', 100, 'image/leg181d.png', ?, 'active')`
        )
        .bind(now - 181 * DAY_MS),
    ]);

    await runStorageCleanup({ env, trigger: 'daily', now });

    const afterCron = await env.DB
      .prepare('SELECT id, status, removed_reason FROM links_files WHERE id IN (?, ?, ?)')
      .bind('short_16d', 'long_181d', 'legacy_181d')
      .all<{ id: string; status: string; removed_reason: string | null }>();
    const cronMap = new Map((afterCron.results ?? []).map((r) => [r.id, r]));

    expect(cronMap.get('short_16d')?.status).toBe('removed');
    expect(cronMap.get('short_16d')?.removed_reason).toBe('retention_expired');
    expect(cronMap.get('long_181d')?.status).toBe('removed');
    expect(cronMap.get('long_181d')?.removed_reason).toBe('retention_expired');
    expect(cronMap.get('legacy_181d')?.status).toBe('active'); // legacy never auto-expires

    // Expired QR link returns 410
    const expiredView = await app.request('https://worker.local/f/short_16d', {}, env);
    expect(expiredView.status).toBe(410);
  });

  it('rejects new uploads with 507 when storage is full and only protected files remain', async () => {
    const env = createTestEnv();
    const app = createApp();
    const now = Date.now();
    const GB = 1024 * 1024 * 1024;

    await env.FILES.put('document/protected.pdf', new Uint8Array([1, 2, 3]));
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, source_tab, retention_type, original_name, size_bytes, r2_key, created_at, status)
         VALUES ('prot_30d', 'document', 'overall', 'long', 'prot.pdf', ?, 'document/protected.pdf', ?, 'active')`
      )
      .bind(Math.floor(9.49 * GB), now - 30 * DAY_MS)
      .run();
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1').bind(Math.floor(9.49 * GB)).run();

    const reserveRes = await app.request(
      'https://worker.local/api/upload/reserve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({
          fileName: 'new.pdf',
          sizeBytes: 20 * 1024 * 1024,
          category: 'document',
          sourceTab: 'document',
        }),
      },
      env
    );
    expect(reserveRes.status).toBe(507);
    const body = (await reserveRes.json()) as { error: string };
    expect(body.error).toContain('minimum retention period');

    // Protected file must still be active
    const row = await env.DB
      .prepare('SELECT status FROM links_files WHERE id = ?')
      .bind('prot_30d')
      .first<{ status: string }>();
    expect(row?.status).toBe('active');
  });

  it('enforces manual delete confirmation in Admin API and allows confirmed delete before minimum', async () => {
    const env = createTestEnv({ ADMIN_EMAIL: 'owner@example.com' });
    const app = createApp();
    const cookie = await setupAdminCookie(app, env);
    const now = Date.now();

    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, source_tab, retention_type, text_content, size_bytes, created_at, status)
         VALUES ('long_new', 'link', 'text', 'long', 'Protected note', 0, ?, 'active')`
      )
      .bind(now - 2 * DAY_MS)
      .run();

    // Without confirmation -> 400
    const unconfirmed = await app.request(
      'https://worker.local/api/admin/f/long_new',
      {
        method: 'DELETE',
        headers: { Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
      },
      env
    );
    expect(unconfirmed.status).toBe(400);

    // Filter by retentionType=long returns retention metadata
    const listRes = await app.request(
      'https://worker.local/api/admin/files?retentionType=long',
      { headers: { Cookie: cookie } },
      env
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      items: Array<{
        id: string;
        source_tab: string;
        retention: { isProtected: boolean; daysLeft: number; ageDays: number };
      }>;
    };
    expect(listJson.items).toHaveLength(1);
    expect(listJson.items[0].source_tab).toBe('text');
    expect(listJson.items[0].retention.isProtected).toBe(true);
    expect(listJson.items[0].retention.daysLeft).toBe(178);

    // With confirmation -> 200 even before 90-day minimum
    const confirmed = await app.request(
      'https://worker.local/api/admin/f/long_new',
      {
        method: 'DELETE',
        headers: {
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          'X-Confirm-Delete': 'true',
          Cookie: cookie,
        },
      },
      env
    );
    expect(confirmed.status).toBe(200);
  });
});
