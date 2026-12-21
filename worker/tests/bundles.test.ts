import { describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { runStorageCleanup, STORAGE_LIMIT_BYTES } from '../src/services/cleanup';
import { createTestEnv } from './helpers/mockCloudflare';

const ENC = new TextEncoder();
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const PDF_BYTES = ENC.encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF');
const FAKE_PDF_BYTES = ENC.encode('definitely not a real pdf file');

async function uploadRaw(
  app: ReturnType<typeof createApp>,
  env: ReturnType<typeof createTestEnv>,
  params: { filename: string; category: 'image' | 'document'; bytes: Uint8Array }
) {
  const res = await app.request(
    'https://api.example.com/api/upload',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(params.bytes.byteLength),
        'X-File-Name': encodeURIComponent(params.filename),
        'X-File-Category': params.category,
        'CF-Connecting-IP': '10.0.0.10',
      },
      body: params.bytes,
    },
    env
  );
  return { res, body: (await res.json().catch(() => ({}))) as { id?: string; error?: string } };
}

describe('Multi-file Bundles ("Overall" QR tab)', () => {
  it('uploads 1 image + 1 PDF, creates a bundle, serves escaped Shared Files page & downloads', async () => {
    const app = createApp();
    const env = createTestEnv();

    const img = await uploadRaw(app, env, {
      filename: 'seal<script>alert(1)</script>.png',
      category: 'image',
      bytes: PNG_BYTES,
    });
    expect(img.res.status).toBe(201);

    const pdf = await uploadRaw(app, env, {
      filename: 'contract.pdf',
      category: 'document',
      bytes: PDF_BYTES,
    });
    expect(pdf.res.status).toBe(201);

    const bundleRes = await app.request(
      'https://api.example.com/api/bundles',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '10.0.0.10',
        },
        body: JSON.stringify({ fileIds: [img.body.id, pdf.body.id] }),
      },
      env
    );
    expect(bundleRes.status).toBe(201);
    const bundle = (await bundleRes.json()) as {
      id: string;
      type: string;
      shortUrl: string;
      deleteToken: string;
      fileCount: number;
    };
    expect(bundle.type).toBe('bundle');
    expect(bundle.fileCount).toBe(2);
    expect(bundle.shortUrl).toContain(`/b/${bundle.id}`);

    // Serve bundle page
    const pageRes = await app.request(`https://api.example.com/b/${bundle.id}`, {}, env);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const html = await pageRes.text();
    expect(html).toContain('Shared Files');
    expect(html).toContain('contract.pdf');
    expect(html).toContain('Download All');
    // XSS payload must be sanitized by upload pipeline and never rendered raw
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('script_.png');

    // Download file inside bundle has nosniff + attachment disposition
    const dlRes = await app.request(
      `https://api.example.com/b/${bundle.id}/file/${pdf.body.id}?download=1`,
      {},
      env
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(dlRes.headers.get('Content-Disposition')).toContain('attachment');
    expect(dlRes.headers.get('Content-Type')).toBe('application/pdf');
  });

  it('allows 1-file bundle and 5-file bundle, rejects 6 files, duplicates, and fake PDF', async () => {
    const app = createApp();
    const env = createTestEnv();

    // Fake PDF must be rejected by server magic bytes
    const fakePdf = await uploadRaw(app, env, {
      filename: 'fake.pdf',
      category: 'document',
      bytes: FAKE_PDF_BYTES,
    });
    expect(fakePdf.res.status).toBe(400);

    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const uploaded = await uploadRaw(app, env, {
        filename: `doc-${i}.pdf`,
        category: 'document',
        bytes: PDF_BYTES,
      });
      expect(uploaded.res.status).toBe(201);
      ids.push(uploaded.body.id!);
    }

    // 1-file bundle works
    const singleRes = await app.request(
      'https://api.example.com/api/bundles',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.11' },
        body: JSON.stringify({ fileIds: [ids[0]] }),
      },
      env
    );
    expect(singleRes.status).toBe(201);

    // 5-file bundle works
    const fiveRes = await app.request(
      'https://api.example.com/api/bundles',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.12' },
        body: JSON.stringify({ fileIds: ids.slice(0, 5) }),
      },
      env
    );
    expect(fiveRes.status).toBe(201);

    // 6-file bundle rejected
    const sixRes = await app.request(
      'https://api.example.com/api/bundles',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.13' },
        body: JSON.stringify({ fileIds: ids }),
      },
      env
    );
    expect(sixRes.status).toBe(400);

    // Duplicate IDs rejected
    const dupRes = await app.request(
      'https://api.example.com/api/bundles',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.14' },
        body: JSON.stringify({ fileIds: [ids[0], ids[0]] }),
      },
      env
    );
    expect(dupRes.status).toBe(400);
  });

  it('self-delete removes bundle + files and expired link shows friendly message', async () => {
    const app = createApp();
    const env = createTestEnv();

    const f1 = await uploadRaw(app, env, { filename: 'a.png', category: 'image', bytes: PNG_BYTES });
    const f2 = await uploadRaw(app, env, { filename: 'b.pdf', category: 'document', bytes: PDF_BYTES });

    const bundleRes = await app.request(
      'https://api.example.com/api/bundles',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.20' },
        body: JSON.stringify({ fileIds: [f1.body.id, f2.body.id] }),
      },
      env
    );
    const bundle = (await bundleRes.json()) as { id: string; deleteToken: string };

    // Wrong delete token rejected
    const badDel = await app.request(
      `https://api.example.com/api/b/${bundle.id}`,
      {
        method: 'DELETE',
        headers: { 'X-Delete-Token': 'wrong-token' },
      },
      env
    );
    expect(badDel.status).toBe(403);

    // Valid delete removes bundle + files
    const okDel = await app.request(
      `https://api.example.com/api/b/${bundle.id}`,
      {
        method: 'DELETE',
        headers: { 'X-Delete-Token': bundle.deleteToken },
      },
      env
    );
    expect(okDel.status).toBe(200);

    // Subsequent GET shows friendly expired page
    const expiredRes = await app.request(`https://api.example.com/b/${bundle.id}`, {}, env);
    expect(expiredRes.status).toBe(410);
    const expiredHtml = await expiredRes.text();
    expect(expiredHtml).toContain('This link has expired');
  });

  it('FIFO cleanup cascades removal from oldest file to its parent bundle and sibling files', async () => {
    const app = createApp();
    const env = createTestEnv();

    const f1 = await uploadRaw(app, env, { filename: 'old1.png', category: 'image', bytes: PNG_BYTES });
    const f2 = await uploadRaw(app, env, { filename: 'old2.pdf', category: 'document', bytes: PDF_BYTES });

    const bundleRes = await app.request(
      'https://api.example.com/api/bundles',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.30' },
        body: JSON.stringify({ fileIds: [f1.body.id, f2.body.id] }),
      },
      env
    );
    const bundle = (await bundleRes.json()) as { id: string };

    // Age f1 past the 90-day protection window for Overall ("long") bundles and simulate storage above trigger
    const ninetyFiveDaysAgo = Date.now() - 95 * 24 * 60 * 60 * 1000;
    await env.DB.prepare('UPDATE links_files SET created_at = ? WHERE id = ?')
      .bind(ninetyFiveDaysAgo, f1.body.id)
      .run();
    await env.DB.prepare('UPDATE storage_stats SET total_bytes = ? WHERE id = 1')
      .bind(Math.floor(STORAGE_LIMIT_BYTES * 0.92))
      .run();

    await runStorageCleanup({ env, trigger: 'manual', force: true });

    const bundleRow = await env.DB.prepare('SELECT status FROM bundles WHERE id = ?')
      .bind(bundle.id)
      .first<{ status: string }>();
    const sibRow = await env.DB.prepare('SELECT status FROM links_files WHERE id = ?')
      .bind(f2.body.id)
      .first<{ status: string }>();

    expect(bundleRow?.status).toBe('removed');
    expect(sibRow?.status).toBe('removed');
  });
});
