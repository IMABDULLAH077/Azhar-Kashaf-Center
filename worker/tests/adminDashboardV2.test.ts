import { describe, expect, it, vi } from 'vitest';
import workerEntry, { createApp } from '../src/index';
import { hashPassword } from '../src/services/cryptoUtils';
import { createTestEnv } from './helpers/mockCloudflare';

const ORIGIN = 'https://owner.github.io';
const CSRF = 'AzharKashafAdmin';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

async function signupAndGetCookie(
  app: ReturnType<typeof createApp>,
  env: ReturnType<typeof createTestEnv>,
  password = 'OwnerPass123!'
): Promise<string> {
  const res = await app.request(
    'https://worker.local/api/admin/signup',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-Requested-With': CSRF,
      },
      body: JSON.stringify({
        email: env.ADMIN_EMAIL,
        password,
      }),
    },
    env
  );
  expect(res.status).toBe(201);
  const setCookie = res.headers.get('Set-Cookie') ?? '';
  expect(setCookie).toContain('ck_admin_session=');
  return setCookie.split(';')[0];
}

async function loginAndGetCookie(
  app: ReturnType<typeof createApp>,
  env: ReturnType<typeof createTestEnv>,
  password: string,
  userAgent = 'Mozilla/5.0 TestBrowser'
): Promise<{ status: number; cookie: string }> {
  const res = await app.request(
    'https://worker.local/api/admin/login',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-Requested-With': CSRF,
        'User-Agent': userAgent,
      },
      body: JSON.stringify({
        email: env.ADMIN_EMAIL,
        password,
      }),
    },
    env
  );
  const setCookie = res.headers.get('Set-Cookie') ?? '';
  return { status: res.status, cookie: setCookie.split(';')[0] };
}

describe('Admin Dashboard V2 Worker API', () => {
  it('enforces auth (401) and input validation (400/404) on all new admin endpoints', async () => {
    const app = createApp();
    const env = createTestEnv();

    // Unauthenticated requests to new routes must fail with 401
    const unauthGets = [
      '/api/admin/analytics?range=30d',
      '/api/admin/logs/cleanup',
      '/api/admin/logs/logins',
      '/api/admin/cleanup/preview',
      '/api/admin/sessions',
    ];
    for (const path of unauthGets) {
      const res = await app.request(`https://worker.local${path}`, {}, env);
      expect(res.status).toBe(401);
    }

    const unauthWrites: Array<{ path: string; method: string; body?: unknown }> = [
      { path: '/api/admin/files/bulk-delete', method: 'POST', body: { ids: ['abc'] } },
      { path: '/api/admin/reports/1', method: 'PATCH', body: { status: 'resolved' } },
      { path: '/api/admin/gemini-keys/missing/test', method: 'POST', body: {} },
      {
        path: '/api/admin/change-password',
        method: 'POST',
        body: { currentPassword: 'OldPassword1', newPassword: 'NewPassword1' },
      },
      { path: '/api/admin/sessions/revoke-all', method: 'POST', body: { keepCurrent: false } },
      { path: '/api/admin/sessions/0123456789abcdef', method: 'DELETE' },
    ];
    for (const req of unauthWrites) {
      const res = await app.request(
        `https://worker.local${req.path}`,
        {
          method: req.method,
          headers: {
            Origin: ORIGIN,
            'X-Requested-With': CSRF,
            ...(req.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: req.body ? JSON.stringify(req.body) : undefined,
        },
        env
      );
      expect(res.status).toBe(401);
    }

    const cookie = await signupAndGetCookie(app, env);

    // Analytics invalid range -> 400
    const badRange = await app.request(
      'https://worker.local/api/admin/analytics?range=365d',
      { headers: { Cookie: cookie } },
      env
    );
    expect(badRange.status).toBe(400);

    // Bulk delete empty / oversized / non-existent
    const emptyBulk = await app.request(
      'https://worker.local/api/admin/files/bulk-delete',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ ids: [] }),
      },
      env
    );
    expect(emptyBulk.status).toBe(400);

    const tooManyBulk = await app.request(
      'https://worker.local/api/admin/files/bulk-delete',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ ids: Array.from({ length: 51 }, (_, i) => `id_${i}`) }),
      },
      env
    );
    expect(tooManyBulk.status).toBe(400);

    const missingBulk = await app.request(
      'https://worker.local/api/admin/files/bulk-delete',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ ids: ['does_not_exist'], confirmed: true }),
      },
      env
    );
    expect(missingBulk.status).toBe(404);

    // Reports PATCH validation
    const badReportId = await app.request(
      'https://worker.local/api/admin/reports/notanumber',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ status: 'open' }),
      },
      env
    );
    expect(badReportId.status).toBe(400);

    const missingReport = await app.request(
      'https://worker.local/api/admin/reports/9999',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ status: 'resolved' }),
      },
      env
    );
    expect(missingReport.status).toBe(404);

    // Retention validation in PATCH /settings
    const badRetention = await app.request(
      'https://worker.local/api/admin/settings',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ retentionImageDays: 0 }),
      },
      env
    );
    expect(badRetention.status).toBe(400);

    // Session ID format check
    const badSessionDel = await app.request(
      'https://worker.local/api/admin/sessions/not-hex',
      {
        method: 'DELETE',
        headers: { Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
      },
      env
    );
    expect(badSessionDel.status).toBe(400);

    const missingSessionDel = await app.request(
      'https://worker.local/api/admin/sessions/0123456789abcdef',
      {
        method: 'DELETE',
        headers: { Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
      },
      env
    );
    expect(missingSessionDel.status).toBe(404);
  });

  it('tracks privacy-friendly scan counters and computes 7d/30d/90d analytics cleanly', async () => {
    const app = createApp();
    const env = createTestEnv();
    const cookie = await signupAndGetCookie(app, env);

    // Empty analytics works for 7d, 30d, and 90d
    for (const [range, expectedLen] of [
      ['7d', 7],
      ['30d', 30],
      ['90d', 90],
    ] as const) {
      const emptyRes = await app.request(
        `https://worker.local/api/admin/analytics?range=${range}`,
        { headers: { Cookie: cookie } },
        env
      );
      expect(emptyRes.status).toBe(200);
      const emptyData = (await emptyRes.json()) as {
        range: string;
        days: number;
        uploadsSeries: unknown[];
        storageSeries: unknown[];
        scansSeries: unknown[];
        reportsSeries: unknown[];
        loginsSeries: unknown[];
      };
      expect(emptyData.range).toBe(range);
      expect(emptyData.days).toBe(expectedLen);
      expect(emptyData.uploadsSeries).toHaveLength(expectedLen);
      expect(emptyData.storageSeries).toHaveLength(expectedLen);
      expect(emptyData.scansSeries).toHaveLength(expectedLen);
      expect(emptyData.reportsSeries).toHaveLength(expectedLen);
      expect(emptyData.loginsSeries).toHaveLength(expectedLen);
    }

    // Upload an image and create a short link
    const imgRes = await app.request(
      'https://worker.local/api/upload',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(PNG_BYTES.byteLength),
          'X-File-Name': 'poster.png',
          'X-File-Category': 'image',
        },
        body: PNG_BYTES,
      },
      env
    );
    expect(imgRes.status).toBe(201);
    const imgJson = (await imgRes.json()) as { id: string };

    const linkRes = await app.request(
      'https://worker.local/api/link',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com/qr-target' }),
      },
      env
    );
    expect(linkRes.status).toBe(201);
    const linkJson = (await linkRes.json()) as { id: string };

    // Hit /f/:id with identifying headers — verify counters increment WITHOUT storing IP/UA in analytics tables
    for (let i = 0; i < 2; i += 1) {
      const r1 = await app.request(
        `https://worker.local/f/${imgJson.id}`,
        { headers: { 'CF-Connecting-IP': '203.0.113.99', 'User-Agent': 'PrivateAgent' } },
        env
      );
      expect(r1.status).toBe(200);
      const r2 = await app.request(
        `https://worker.local/f/${linkJson.id}`,
        { headers: { 'CF-Connecting-IP': '203.0.113.99', 'User-Agent': 'PrivateAgent' } },
        env
      );
      expect(r2.status).toBe(302);
    }

    const row = await env.DB
      .prepare('SELECT access_count, last_accessed_at FROM links_files WHERE id = ?')
      .bind(imgJson.id)
      .first<{ access_count: number; last_accessed_at: number | null }>();
    expect(row?.access_count).toBe(2);
    expect(row?.last_accessed_at).not.toBeNull();

    // Verify daily_access_stats schema has no personal columns and stores exact counts
    const statRows = await env.DB
      .prepare('SELECT item_type, SUM(hits) AS hits FROM daily_access_stats GROUP BY item_type')
      .all<{ item_type: string; hits: number }>();
    const hitsByType = Object.fromEntries(statRows.results.map((r) => [r.item_type, r.hits]));
    expect(hitsByType.image).toBe(2);
    expect(hitsByType.link).toBe(2);

    const analyticsRes = await app.request(
      'https://worker.local/api/admin/analytics?range=30d',
      { headers: { Cookie: cookie } },
      env
    );
    expect(analyticsRes.status).toBe(200);
    const analyticsText = await analyticsRes.text();
    expect(analyticsText).not.toContain('203.0.113.99');
    expect(analyticsText).not.toContain('PrivateAgent');

    const analytics = JSON.parse(analyticsText) as {
      summary: {
        uploadsCurrent: number;
        scansCurrent: number;
        storageUsedBytes: number;
      };
      topLargest: Array<{ id: string; size_bytes: number }>;
      topAccessed: Array<{ id: string; access_count: number }>;
      storageByType: Array<{ type: string; bytes: number; count: number }>;
    };

    expect(analytics.summary.uploadsCurrent).toBe(2);
    expect(analytics.summary.scansCurrent).toBe(4);
    expect(analytics.summary.storageUsedBytes).toBe(PNG_BYTES.byteLength);
    expect(analytics.topLargest[0]?.id).toBe(imgJson.id);
    expect(analytics.topAccessed).toHaveLength(2);
    const imgTypeBucket = analytics.storageByType.find((b) => b.type === 'image');
    expect(imgTypeBucket?.bytes).toBe(PNG_BYTES.byteLength);
    expect(imgTypeBucket?.count).toBe(1);
  });

  it('supports files sorting, date filtering, and transactional bulk delete', async () => {
    const app = createApp();
    const env = createTestEnv();
    const cookie = await signupAndGetCookie(app, env);

    const now = Date.now();
    const items = [
      { id: 'f_small_old', type: 'image', size: 100, accesses: 15, created: now - 10 * 86_400_000, r2: 'image/small.png' },
      { id: 'f_big_mid', type: 'document', size: 5000, accesses: 2, created: now - 2 * 86_400_000, r2: 'document/big.pdf' },
      { id: 'f_mid_new', type: 'video', size: 2000, accesses: 8, created: now - 3600_000, r2: 'video/mid.mp4' },
    ];
    for (const item of items) {
      await env.FILES.put(item.r2, new Uint8Array([1, 2, 3, 4]));
      await env.DB
        .prepare(
          `INSERT INTO links_files (id, type, original_name, mime_type, size_bytes, r2_key, created_at, status, access_count)
           VALUES (?, ?, ?, 'application/octet-stream', ?, ?, ?, 'active', ?)`
        )
        .bind(item.id, item.type, `${item.id}.bin`, item.size, item.r2, item.created, item.accesses)
        .run();
    }
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = 7100 WHERE id = 1').run();

    // Sort by size_bytes desc
    const bySizeRes = await app.request(
      'https://worker.local/api/admin/files?sortBy=size_bytes&sortDir=desc',
      { headers: { Cookie: cookie } },
      env
    );
    expect(bySizeRes.status).toBe(200);
    const bySize = (await bySizeRes.json()) as { items: Array<{ id: string }> };
    expect(bySize.items.map((x) => x.id)).toEqual(['f_big_mid', 'f_mid_new', 'f_small_old']);

    // Sort by access_count desc
    const byAccessRes = await app.request(
      'https://worker.local/api/admin/files?sortBy=access_count&sortDir=desc',
      { headers: { Cookie: cookie } },
      env
    );
    const byAccess = (await byAccessRes.json()) as { items: Array<{ id: string }> };
    expect(byAccess.items.map((x) => x.id)).toEqual(['f_small_old', 'f_mid_new', 'f_big_mid']);

    // Filter by dateFrom (last 5 days excludes f_small_old)
    const fiveDaysAgo = new Date(now - 5 * 86_400_000).toISOString().slice(0, 10);
    const filteredDate = await app.request(
      `https://worker.local/api/admin/files?dateFrom=${fiveDaysAgo}`,
      { headers: { Cookie: cookie } },
      env
    );
    const filteredData = (await filteredDate.json()) as { items: Array<{ id: string }> };
    expect(filteredData.items.map((x) => x.id)).not.toContain('f_small_old');
    expect(filteredData.items).toHaveLength(2);

    // Bulk delete two files
    const bulkRes = await app.request(
      'https://worker.local/api/admin/files/bulk-delete',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ ids: ['f_small_old', 'f_big_mid'], confirmed: true }),
      },
      env
    );
    expect(bulkRes.status).toBe(200);
    const bulkJson = (await bulkRes.json()) as {
      ok: boolean;
      deletedCount: number;
      bytesFreed: number;
      deletedIds: string[];
    };
    expect(bulkJson.ok).toBe(true);
    expect(bulkJson.deletedCount).toBe(2);
    expect(bulkJson.bytesFreed).toBe(5100);
    expect(bulkJson.deletedIds.slice().sort()).toEqual(['f_big_mid', 'f_small_old']);
    expect(env.FILES.store.has('image/small.png')).toBe(false);
    expect(env.FILES.store.has('document/big.pdf')).toBe(false);
    expect(env.FILES.store.has('video/mid.mp4')).toBe(true);

    const storage = await env.DB.prepare('SELECT total_bytes FROM storage_stats WHERE id = 1').first<{ total_bytes: number }>();
    expect(storage?.total_bytes).toBe(2000);
  });

  it('supports abuse report workflow (open/reviewing/resolved/dismissed), notes, and block/delete takedowns', async () => {
    const app = createApp();
    const env = createTestEnv();
    const cookie = await signupAndGetCookie(app, env);

    // Seed two active items
    await env.FILES.put('image/rep1.png', PNG_BYTES);
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, original_name, mime_type, size_bytes, r2_key, created_at, status)
         VALUES ('rep_item1', 'image', 'rep1.png', 'image/png', ?, 'image/rep1.png', ?, 'active')`
      )
      .bind(PNG_BYTES.byteLength, Date.now())
      .run();

    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, target_url, size_bytes, created_at, status)
         VALUES ('rep_link2', 'link', 'https://bad.example.com', 0, ?, 'active')`
      )
      .bind(Date.now())
      .run();

    // Submit public reports
    for (const [id, reason] of [
      ['rep_item1', 'Spam QR image uploaded by unknown user'],
      ['rep_link2', 'Phishing target URL reported by visitor'],
    ]) {
      const r = await app.request(
        'https://worker.local/api/report',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idOrUrl: id, reason }),
        },
        env
      );
      expect(r.status).toBe(201);
    }

    const listRes = await app.request(
      'https://worker.local/api/admin/reports?status=open',
      { headers: { Cookie: cookie } },
      env
    );
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as {
      reports: Array<{ id: number; file_id: string; status: string }>;
      countsByStatus: Record<string, number>;
    };
    expect(listData.reports).toHaveLength(2);
    expect(listData.countsByStatus.open).toBe(2);

    const imgReport = listData.reports.find((r) => r.file_id === 'rep_item1')!;
    const linkReport = listData.reports.find((r) => r.file_id === 'rep_link2')!;

    // Invalid status / takedown action rejected on existing report (400)
    const badStatusRes = await app.request(
      `https://worker.local/api/admin/reports/${imgReport.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ status: 'invalid_state' }),
      },
      env
    );
    expect(badStatusRes.status).toBe(400);

    // Move report 1 to reviewing with notes
    const revRes = await app.request(
      `https://worker.local/api/admin/reports/${imgReport.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ status: 'reviewing', notes: 'Checking uploaded asset' }),
      },
      env
    );
    expect(revRes.status).toBe(200);
    const revJson = (await revRes.json()) as { report: { status: string; resolved: number; notes: string } };
    expect(revJson.report.status).toBe('reviewing');
    expect(revJson.report.resolved).toBe(0);
    expect(revJson.report.notes).toBe('Checking uploaded asset');

    // Resolve report 2 with takedownAction = 'block'
    const blockRes = await app.request(
      `https://worker.local/api/admin/reports/${linkReport.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ status: 'resolved', takedownAction: 'block', notes: 'Blocked malicious redirect' }),
      },
      env
    );
    expect(blockRes.status).toBe(200);
    const blockJson = (await blockRes.json()) as { report: { status: string; resolved: number; item_status: string } };
    expect(blockJson.report.status).toBe('resolved');
    expect(blockJson.report.resolved).toBe(1);
    expect(blockJson.report.item_status).toBe('blocked');

    // Public visit to blocked link must return 451
    const blockedServe = await app.request('https://worker.local/f/rep_link2', {}, env);
    expect(blockedServe.status).toBe(451);

    // Resolve report 1 with takedownAction = 'delete'
    const delRes = await app.request(
      `https://worker.local/api/admin/reports/${imgReport.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ status: 'resolved', takedownAction: 'delete' }),
      },
      env
    );
    expect(delRes.status).toBe(200);
    expect(env.FILES.store.has('image/rep1.png')).toBe(false);

    // Reopen / dismiss report 1 sets resolved properly
    const dismissRes = await app.request(
      `https://worker.local/api/admin/reports/${imgReport.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ status: 'dismissed' }),
      },
      env
    );
    expect(dismissRes.status).toBe(200);
    const dismissJson = (await dismissRes.json()) as { report: { status: string; resolved: number } };
    expect(dismissJson.report.status).toBe('dismissed');
    expect(dismissJson.report.resolved).toBe(1);
  });

  it('supports per-type retention settings, dry-run cleanup preview, daily cron retention enforcement, and paginated logs', async () => {
    const app = createApp();
    const env = createTestEnv();
    const cookie = await signupAndGetCookie(app, env);

    const saveRes = await app.request(
      'https://worker.local/api/admin/settings',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({
          triggerPct: 85,
          targetPct: 65,
          retentionImageDays: 7,
          retentionDocumentDays: 30,
          retentionVideoDays: null,
          retentionLinkDays: 60,
        }),
      },
      env
    );
    expect(saveRes.status).toBe(200);

    const statsRes = await app.request(
      'https://worker.local/api/admin/stats',
      { headers: { Cookie: cookie } },
      env
    );
    const stats = (await statsRes.json()) as {
      triggerPct: number;
      targetPct: number;
      retentionImageDays: number | null;
      retentionDocumentDays: number | null;
      retentionVideoDays: number | null;
      retentionLinkDays: number | null;
    };
    expect(stats.triggerPct).toBe(85);
    expect(stats.targetPct).toBe(65);
    expect(stats.retentionImageDays).toBe(7);
    expect(stats.retentionDocumentDays).toBe(30);
    expect(stats.retentionVideoDays).toBeNull();
    expect(stats.retentionLinkDays).toBe(60);

    const now = Date.now();
    // Seed an expired short image (16 days old > 15d max) and a fresh short image (1 day old)
    await env.FILES.put('image/expired.png', PNG_BYTES);
    await env.FILES.put('image/fresh.png', PNG_BYTES);
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, source_tab, retention_type, original_name, mime_type, size_bytes, r2_key, created_at, status)
         VALUES ('exp_img', 'image', 'image', 'short', 'expired.png', 'image/png', 1024, 'image/expired.png', ?, 'active')`
      )
      .bind(now - 16 * 86_400_000)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO links_files (id, type, source_tab, retention_type, original_name, mime_type, size_bytes, r2_key, created_at, status)
         VALUES ('new_img', 'image', 'image', 'short', 'fresh.png', 'image/png', 1024, 'image/fresh.png', ?, 'active')`
      )
      .bind(now - 86_400_000)
      .run();
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = 2048 WHERE id = 1').run();

    // Preview does not mutate R2/DB
    const previewRes = await app.request(
      'https://worker.local/api/admin/cleanup/preview',
      { headers: { Cookie: cookie } },
      env
    );
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      retentionCount: number;
      fifoCount: number;
      totalFilesToDelete: number;
      items: Array<{ id: string; reason: string }>;
    };
    expect(preview.retentionCount).toBe(1);
    expect(preview.fifoCount).toBe(0);
    expect(preview.totalFilesToDelete).toBe(1);
    expect(preview.items[0]).toMatchObject({ id: 'exp_img', reason: 'retention_rule' });
    expect(env.FILES.store.has('image/expired.png')).toBe(true);

    // Daily cron executes retention rule cleanly
    const waitPromises: Promise<unknown>[] = [];
    await workerEntry.scheduled(
      { cron: '0 2 * * *', scheduledTime: Date.now() } as ScheduledController,
      env,
      { waitUntil: (p: Promise<unknown>) => waitPromises.push(p) } as unknown as ExecutionContext
    );
    await Promise.all(waitPromises);

    expect(env.FILES.store.has('image/expired.png')).toBe(false);
    expect(env.FILES.store.has('image/fresh.png')).toBe(true);

    // Paginated cleanup & login logs endpoints
    const cleanupLogsRes = await app.request(
      'https://worker.local/api/admin/logs/cleanup?trigger=daily&page=1&pageSize=10',
      { headers: { Cookie: cookie } },
      env
    );
    expect(cleanupLogsRes.status).toBe(200);
    const cleanupLogs = (await cleanupLogsRes.json()) as {
      items: Array<{ trigger: string; files_deleted: number }>;
      total: number;
    };
    expect(cleanupLogs.total).toBeGreaterThanOrEqual(1);
    expect(cleanupLogs.items[0]?.trigger).toBe('daily');
    expect(cleanupLogs.items[0]?.files_deleted).toBe(1);

    // Perform an explicit login so login_attempts has a recorded success event
    const loginRes = await loginAndGetCookie(app, env, 'OwnerPass123!', 'Mozilla/5.0 Chrome/131.0');
    expect(loginRes.status).toBe(200);

    const loginLogsRes = await app.request(
      'https://worker.local/api/admin/logs/logins?success=1&page=1&pageSize=10',
      { headers: { Cookie: cookie } },
      env
    );
    expect(loginLogsRes.status).toBe(200);
    const loginLogs = (await loginLogsRes.json()) as {
      items: Array<{ success: number }>;
      total: number;
    };
    expect(loginLogs.total).toBeGreaterThanOrEqual(1);
    expect(loginLogs.items[0]?.success).toBe(1);
  });

  it('tests a stored Gemini API key safely without leaking the raw secret', async () => {
    const app = createApp();
    const env = createTestEnv();
    const cookie = await signupAndGetCookie(app, env);

    const rawSecret = 'AIzaSyFakeSecretValueForTesting123456789';
    const addRes = await app.request(
      'https://worker.local/api/admin/gemini-keys',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: cookie,
        },
        body: JSON.stringify({ apiKey: rawSecret, label: 'Test Key 1' }),
      },
      env
    );
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as { key: { id: string } };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'API key not valid.' } }), { status: 400 })
      );

    try {
      const okTest = await app.request(
        `https://worker.local/api/admin/gemini-keys/${added.key.id}/test`,
        {
          method: 'POST',
          headers: { Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
          body: '{}',
        },
        env
      );
      expect(okTest.status).toBe(200);
      const okText = await okTest.text();
      expect(okText).not.toContain(rawSecret);
      const okData = JSON.parse(okText) as { ok: boolean; valid: boolean; statusCode: number; latencyMs: number };
      expect(okData.ok).toBe(true);
      expect(okData.valid).toBe(true);
      expect(okData.statusCode).toBe(200);
      expect(typeof okData.latencyMs).toBe('number');

      const badTest = await app.request(
        `https://worker.local/api/admin/gemini-keys/${added.key.id}/test`,
        {
          method: 'POST',
          headers: { Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
          body: '{}',
        },
        env
      );
      expect(badTest.status).toBe(200);
      const badData = (await badTest.json()) as { ok: boolean; valid: boolean; statusCode: number; message: string };
      expect(badData.ok).toBe(false);
      expect(badData.valid).toBe(false);
      expect(badData.statusCode).toBe(400);
      expect(badData.message).toContain('Gemini rejected this key');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('changes owner password, lists sessions, and revokes single or all sessions cleanly', async () => {
    const app = createApp();
    const env = createTestEnv();

    const firstCookie = await signupAndGetCookie(app, env, 'InitialPass123!');
    const secondLogin = await loginAndGetCookie(app, env, 'InitialPass123!', 'Mozilla/5.0 (Linux; Android 14) Chrome/130.0');
    expect(secondLogin.status).toBe(200);
    const secondCookie = secondLogin.cookie;

    // Generate Security Code first (required for password change)
    const genCodeRes = await app.request(
      'https://worker.local/api/admin/security-code/generate',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: secondCookie,
        },
        body: JSON.stringify({ currentPassword: 'InitialPass123!' }),
      },
      env
    );
    expect(genCodeRes.status).toBe(200);
    const { securityCode } = (await genCodeRes.json()) as { securityCode: string };

    // Wrong current password rejected
    const wrongPwRes = await app.request(
      'https://worker.local/api/admin/change-password',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: secondCookie,
        },
        body: JSON.stringify({
          currentPassword: 'WrongPassword1!',
          newPassword: 'UpdatedPass456!',
          securityCode,
        }),
      },
      env
    );
    expect(wrongPwRes.status).toBe(401);

    // Too-short new password (<8 chars) rejected
    const shortPwRes = await app.request(
      'https://worker.local/api/admin/change-password',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: secondCookie,
        },
        body: JSON.stringify({
          currentPassword: 'InitialPass123!',
          newPassword: 'short7',
          securityCode,
        }),
      },
      env
    );
    expect(shortPwRes.status).toBe(400);

    // Valid password change with revokeOtherSessions keeps secondCookie alive and revokes firstCookie
    const changeRes = await app.request(
      'https://worker.local/api/admin/change-password',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: secondCookie,
        },
        body: JSON.stringify({
          currentPassword: 'InitialPass123!',
          newPassword: 'UpdatedPass456!',
          securityCode,
          revokeOtherSessions: true,
        }),
      },
      env
    );
    expect(changeRes.status).toBe(200);

    const oldSessionCheck = await app.request(
      'https://worker.local/api/admin/stats',
      { headers: { Cookie: firstCookie } },
      env
    );
    expect(oldSessionCheck.status).toBe(401);

    const currentSessionCheck = await app.request(
      'https://worker.local/api/admin/stats',
      { headers: { Cookie: secondCookie } },
      env
    );
    expect(currentSessionCheck.status).toBe(200);

    // Login again with new password to create another active session
    const thirdLogin = await loginAndGetCookie(
      app,
      env,
      'UpdatedPass456!',
      'Mozilla/5.0 (Windows NT 10.0) Firefox/131.0'
    );
    expect(thirdLogin.status).toBe(200);

    const sessionsRes = await app.request(
      'https://worker.local/api/admin/sessions',
      { headers: { Cookie: thirdLogin.cookie } },
      env
    );
    expect(sessionsRes.status).toBe(200);
    const sessionsData = (await sessionsRes.json()) as {
      sessions: Array<{ sessionId: string; label: string; isCurrent: boolean }>;
    };
    expect(sessionsData.sessions).toHaveLength(2);
    const current = sessionsData.sessions.find((s) => s.isCurrent)!;
    const other = sessionsData.sessions.find((s) => !s.isCurrent)!;
    expect(current.label).toContain('Firefox');
    expect(other.label).toContain('Chrome');

    // Revoke single other session
    const delOther = await app.request(
      `https://worker.local/api/admin/sessions/${other.sessionId}`,
      {
        method: 'DELETE',
        headers: { Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: thirdLogin.cookie },
      },
      env
    );
    expect(delOther.status).toBe(200);
    const revokedCheck = await app.request(
      'https://worker.local/api/admin/stats',
      { headers: { Cookie: secondCookie } },
      env
    );
    expect(revokedCheck.status).toBe(401);

    // Revoke all remaining sessions including current
    const revokeAllRes = await app.request(
      'https://worker.local/api/admin/sessions/revoke-all',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-Requested-With': CSRF,
          Cookie: thirdLogin.cookie,
        },
        body: JSON.stringify({ keepCurrent: false }),
      },
      env
    );
    expect(revokeAllRes.status).toBe(200);

    const afterAllCheck = await app.request(
      'https://worker.local/api/admin/stats',
      { headers: { Cookie: thirdLogin.cookie } },
      env
    );
    expect(afterAllCheck.status).toBe(401);
  });

  it('Security Code: generates hashed 12-char code, changes email with 7-day limit, enforces 5-attempt lockout, and resets forgotten password', async () => {
    const OWNER_PASSWORD = 'OwnerPass123!';
    const app = createApp();
    const env = createTestEnv({ ADMIN_EMAIL: 'iamabdullah0777@gmail.com' });
    const cookie = await signupAndGetCookie(app, env, OWNER_PASSWORD);
    const secondLogin = await loginAndGetCookie(app, env, OWNER_PASSWORD, 'Mozilla/5.0 OtherDevice');
    expect(secondLogin.status).toBe(200);

    // 1. Forgot-by-code is unavailable before any Security Code is generated
    const noCodeForgot = await app.request(
      'https://worker.local/api/admin/forgot-by-code',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF },
        body: JSON.stringify({
          email: 'iamabdullah0777@gmail.com',
          securityCode: 'AAAA-BBBB-CCCC',
          newPassword: 'NewPassword123!',
        }),
      },
      env
    );
    expect(noCodeForgot.status).toBe(400);

    // 2. Generate first Security Code -> XXXX-XXXX-XXXX format, unambiguous 31-symbol alphabet, stored hashed only
    const genRes = await app.request(
      'https://worker.local/api/admin/security-code/generate',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
        body: JSON.stringify({ currentPassword: OWNER_PASSWORD }),
      },
      env
    );
    expect(genRes.status).toBe(200);
    const genJson = (await genRes.json()) as { ok: boolean; securityCode: string; createdAt: number };
    expect(genJson.ok).toBe(true);
    expect(genJson.securityCode).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/);
    const code1 = genJson.securityCode;
    const rawCode1 = code1.replace(/-/g, '');

    // Verify code is NOT stored in plaintext in admin_user
    const dbRow = await env.DB
      .prepare('SELECT security_code_hash, security_code_salt FROM admin_user WHERE id = 1')
      .first<{ security_code_hash: string; security_code_salt: string }>();
    expect(dbRow?.security_code_hash).toBeTruthy();
    expect(dbRow?.security_code_hash).not.toContain(rawCode1);

    // 3. Regenerate requires old code + password and invalidates old code
    const regenRes = await app.request(
      'https://worker.local/api/admin/security-code/generate',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
        body: JSON.stringify({ currentPassword: OWNER_PASSWORD, oldSecurityCode: code1.toLowerCase() }),
      },
      env
    );
    expect(regenRes.status).toBe(200);
    const { securityCode: code2 } = (await regenRes.json()) as { securityCode: string };
    expect(code2).not.toBe(code1);

    // 4. Rejects same email & invalid email
    const sameRes = await app.request(
      'https://worker.local/api/admin/email-change/change',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
        body: JSON.stringify({ newEmail: 'iamabdullah0777@gmail.com', currentPassword: OWNER_PASSWORD, securityCode: code2 }),
      },
      env
    );
    expect(sameRes.status).toBe(400);

    // 5. Wrong code 5 times -> locks action for 30 min & logs security_code_failed / security_code_locked
    for (let i = 0; i < 4; i++) {
      const badCode = await app.request(
        'https://worker.local/api/admin/email-change/change',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
          body: JSON.stringify({ newEmail: 'newowner@gmail.com', currentPassword: OWNER_PASSWORD, securityCode: code1 }),
        },
        env
      );
      expect(badCode.status).toBe(401);
    }
    const fifthBad = await app.request(
      'https://worker.local/api/admin/email-change/change',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
        body: JSON.stringify({ newEmail: 'newowner@gmail.com', currentPassword: OWNER_PASSWORD, securityCode: 'WRONG-CODE-1234' }),
      },
      env
    );
    expect(fifthBad.status).toBe(429);

    // Even valid code is blocked while locked for email_change scope
    const lockedAttempt = await app.request(
      'https://worker.local/api/admin/email-change/change',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
        body: JSON.stringify({ newEmail: 'newowner@gmail.com', currentPassword: OWNER_PASSWORD, securityCode: code2 }),
      },
      env
    );
    expect(lockedAttempt.status).toBe(429);

    // Clear rate limits for email_change to test successful email change + 7-day limit
    await env.DB.prepare("DELETE FROM rate_limits WHERE key LIKE 'sec_code_%'").run();

    // 6. Valid email change (case-insensitive, spaces/dashes ignored) updates email, revokes other sessions, enforces 7-day limit
    const changeEmailRes = await app.request(
      'https://worker.local/api/admin/email-change/change',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
        body: JSON.stringify({
          newEmail: 'newowner@gmail.com',
          currentPassword: OWNER_PASSWORD,
          securityCode: code2.toLowerCase().replace(/-/g, ' '),
        }),
      },
      env
    );
    expect(changeEmailRes.status).toBe(200);
    const changeEmailJson = (await changeEmailRes.json()) as { ok: boolean; maskedEmail: string };
    expect(changeEmailJson.maskedEmail).toBe('ne*****@gmail.com');

    // Other session revoked, current kept
    const otherCheck = await app.request('https://worker.local/api/admin/stats', { headers: { Cookie: secondLogin.cookie } }, env);
    expect(otherCheck.status).toBe(401);
    const curCheck = await app.request('https://worker.local/api/admin/stats', { headers: { Cookie: cookie } }, env);
    expect(curCheck.status).toBe(200);

    // 7-day limit enforced server-side
    const sevenDayBlocked = await app.request(
      'https://worker.local/api/admin/email-change/change',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF, Cookie: cookie },
        body: JSON.stringify({ newEmail: 'another@gmail.com', currentPassword: OWNER_PASSWORD, securityCode: code2 }),
      },
      env
    );
    expect(sevenDayBlocked.status).toBe(429);

    // 7. Forgot password via Security Code resets password & revokes ALL sessions
    const forgotWrongEmail = await app.request(
      'https://worker.local/api/admin/forgot-by-code',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF },
        body: JSON.stringify({ email: 'wrong@gmail.com', securityCode: code2, newPassword: 'ResetPass999!' }),
      },
      env
    );
    expect(forgotWrongEmail.status).toBe(401);

    const forgotOk = await app.request(
      'https://worker.local/api/admin/forgot-by-code',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF },
        body: JSON.stringify({ email: 'newowner@gmail.com', securityCode: code2, newPassword: 'ResetPass999!' }),
      },
      env
    );
    expect(forgotOk.status).toBe(200);

    // All sessions revoked (even current cookie)
    const afterForgotCheck = await app.request('https://worker.local/api/admin/stats', { headers: { Cookie: cookie } }, env);
    expect(afterForgotCheck.status).toBe(401);

    // Can log in with new email & new password
    const newLoginRes = await app.request(
      'https://worker.local/api/admin/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Requested-With': CSRF },
        body: JSON.stringify({ email: 'newowner@gmail.com', password: 'ResetPass999!' }),
      },
      env
    );
    expect(newLoginRes.status).toBe(200);
    const newCookie = (newLoginRes.headers.get('Set-Cookie') ?? '').split(';')[0];

    // Audit logs recorded and never contain plaintext code
    const logsRes = await app.request('https://worker.local/api/admin/logs/logins', { headers: { Cookie: newCookie } }, env);
    const logsText = await logsRes.text();
    expect(logsText).toContain('security_code_failed');
    expect(logsText).toContain('security_code_locked');
    expect(logsText).toContain('email_changed');
    expect(logsText).toContain('password_reset_by_code');
    expect(logsText).not.toContain(rawCode1);
    expect(logsText).not.toContain(code2.replace(/-/g, ''));
  });
});
