import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { hashPassword, safeEqual } from '../src/auth/crypto';
import {
  LOGIN_RATE_MAX_FAILURES,
  checkLoginRateLimit,
  clearLoginRateLimit,
  recordLoginFailure,
  resetLoginRateLimiter,
} from '../src/auth/rateLimit';
import { loadConfig } from '../src/config';
import type { Db } from '../src/db';
import { saveScraperConfig } from '../src/scraper/config';
import { validateSafeWebhookUrl } from '../src/scraper/gateCenter';
import { exportProductsCsv } from '../src/services/products';
import { MAX_SAVED_VIEWS_PER_USER, deleteSavedView, listSavedViews, upsertSavedView } from '../src/services/savedViews';
import { DEFAULT_SETTINGS } from '../src/services/settings';
import { catalogPackTools } from '../src/mcp/packs/catalogPack';
import { setupTestEnv, type TestEnv } from './helpers';

afterEach(() => {
  resetLoginRateLimiter();
});

describe('crypto & SSRF security hardening', () => {
  it('performs constant-time secret equality across equal and unequal lengths', () => {
    expect(safeEqual('srr_abc123', 'srr_abc123')).toBe(true);
    expect(safeEqual('srr_abc123', 'srr_abc124')).toBe(false);
    expect(safeEqual('short', 'much-longer-secret-token')).toBe(false);
    expect(safeEqual('', '')).toBe(true);
    expect(safeEqual('', 'x')).toBe(false);
  });

  it('blocks loopback, RFC1918, cloud metadata, IPv6 private/mapped, and non-HTTP webhook URLs', () => {
    const blocked = [
      '',
      'not-a-url',
      'file:///etc/passwd',
      'ftp://example.com/hook',
      'http://localhost:3380/api/health',
      'http://sub.localhost/hook',
      'http://internal.local/hook',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://127.0.0.1:8080/hook',
      'http://127.12.34.56/hook',
      'http://0.0.0.0/hook',
      'http://10.0.0.5/hook',
      'http://172.16.0.1/hook',
      'http://172.31.255.254/hook',
      'http://192.168.1.1/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/hook',
      'http://[::1]:3380/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:10.0.0.1]/hook',
      'http://[fc00::1]/hook',
      'http://[fe80::1]/hook',
      'http://2130706433/hook', // decimal 127.0.0.1
    ];
    for (const url of blocked) {
      expect(() => validateSafeWebhookUrl(url), `should block ${url}`).toThrow();
    }

    const allowed = [
      'https://open.feishu.cn/open-apis/bot/v2/hook/test-uuid',
      'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc',
      'https://oapi.dingtalk.com/robot/send?access_token=xyz',
      'https://hooks.example.com/radar',
    ];
    for (const url of allowed) {
      expect(validateSafeWebhookUrl(url)).toBe(url);
    }
  });

  it('rejects SSRF gateWebhookUrl inside saveScraperConfig before touching DB', async () => {
    let queryCount = 0;
    const fakeDb = {
      query: async () => {
        queryCount++;
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Db;

    await expect(
      saveScraperConfig(fakeDb, { gateWebhookUrl: 'http://169.254.169.254/latest/meta-data/' }),
    ).rejects.toThrow(/本机|内网|元数据/);
    expect(queryCount).toBe(0);
  });
});

describe('login rate limiter, CSRF x-forwarded-host, and zero FSTDEP023 warning', () => {
  it('enforces LOGIN_RATE_MAX_FAILURES per IP+username and clears on success', () => {
    const now = 1_700_000_000_000;
    expect(checkLoginRateLimit('10.1.1.1', 'admin', now).allowed).toBe(true);
    for (let i = 0; i < LOGIN_RATE_MAX_FAILURES; i++) {
      recordLoginFailure('10.1.1.1', 'Admin', now + i * 100);
    }
    const blocked = checkLoginRateLimit('10.1.1.1', 'admin', now + 5000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    // Different username is unaffected
    expect(checkLoginRateLimit('10.1.1.1', 'other-user', now + 5000).allowed).toBe(true);

    clearLoginRateLimit('10.1.1.1', 'admin');
    expect(checkLoginRateLimit('10.1.1.1', 'admin', now + 5000).allowed).toBe(true);
  });

  it('returns HTTP 429 + Retry-After on POST /api/auth/login after 10 failures and emits zero FSTDEP023 warning', async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error & { code?: string }) => {
      warnings.push(`${w.code ?? ''}:${w.message}`);
    };
    process.on('warning', onWarning);

    const pwHash = await hashPassword('CorrectPass!123');
    const fakeDb = {
      query: async (sql: string, params: unknown[] = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('SELECT id, username, display_name, role, enabled, password_hash FROM users')) {
          return {
            rows: [
              {
                id: 1,
                username: String(params[0] ?? 'admin'),
                display_name: 'Admin',
                role: 'admin',
                enabled: true,
                password_hash: pwHash,
              },
            ],
            rowCount: 1,
          };
        }
        if (s.startsWith('UPDATE sessions s SET last_seen_at')) {
          return {
            rows: [{ id: 1, username: 'admin', display_name: 'Admin', role: 'admin' }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
      connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => undefined }),
    } as unknown as Db;

    const config = loadConfig({
      databaseUrl: 'postgresql://radar:radar@127.0.0.1:5440/radar',
      disableJobs: true,
      publicDir: '/nonexistent',
    });
    const app = await buildApp({ db: fakeDb, config });
    try {
      for (let i = 0; i < LOGIN_RATE_MAX_FAILURES; i++) {
        const r = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { username: 'brute_target', password: 'wrong-password' },
        });
        expect(r.statusCode).toBe(401);
      }

      const r429 = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'brute_target', password: 'CorrectPass!123' },
      });
      expect(r429.statusCode).toBe(429);
      expect(Number(r429.headers['retry-after'])).toBeGreaterThan(0);

      // Comma-separated x-forwarded-host should match first hop case-insensitively
      const csrfOk = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: {
          cookie: 'sr_session=tok',
          'x-radar-client': 'web',
          origin: 'https://Radar.Example.com',
          'x-forwarded-host': 'radar.example.com, internal-lb:3380',
        },
      });
      expect(csrfOk.statusCode).toBe(200);

      const csrfBad = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: {
          cookie: 'sr_session=tok',
          'x-radar-client': 'web',
          origin: 'https://evil.attacker.com',
          'x-forwarded-host': 'radar.example.com, internal-lb:3380',
        },
      });
      expect(csrfBad.statusCode).toBe(403);

      // Admin webhook test rejects SSRF with HTTP 400
      const ssrfRes = await app.inject({
        method: 'POST',
        url: '/api/scraper/test-gate-webhook',
        headers: {
          cookie: 'sr_session=tok',
          'x-radar-client': 'web',
        },
        payload: { webhookUrl: 'http://127.0.0.1:5440/' },
      });
      expect(ssrfRes.statusCode).toBe(400);
    } finally {
      await app.close();
      process.off('warning', onWarning);
    }

    expect(warnings.some((w) => w.includes('FSTDEP023'))).toBe(false);
  });
});

describe('single-query CSV export & per-user saved views isolation', () => {
  it('executes exportProductsCsv with exactly ONE SQL query', async () => {
    let queryCalls = 0;
    const nowIso = new Date().toISOString();
    const fakeDb = {
      query: async () => {
        queryCalls++;
        return {
          rows: [
            {
              id: 1,
              platform: 'temu',
              site: 'US',
              external_id: 'G1',
              title: 'Sample Kettle',
              title_zh: '烧水壶',
              title_zh_source: 'translated',
              title_review: false,
              url: 'https://example.com/1',
              image: null,
              currency: 'USD',
              price: 15.5,
              price_usd: 15.5,
              list_price: null,
              sold_total: 200,
              sold_precision: 'approx',
              sold_capped: false,
              sales_7d: 35,
              sales_7d_basis: 'sales',
              sales_7d_precision: 'approx',
              sales_growth_7d: null,
              reviews: 20,
              reviews_7d: 2,
              rating: 4.6,
              best_rank: 5,
              best_natural_rank: 5,
              rank_track_id: null,
              rank_track_name: null,
              rank_track_category_group: null,
              rank_delta_7d: 1,
              rank_new_entry: false,
              in_top: true,
              is_new: false,
              is_cross_border: false,
              listed_at: null,
              first_seen_at: nowIso,
              last_seen_at: nowIso,
              seller_type: 'third_party',
              shop_id: null,
              shop_name: 'ShopA',
              score: 82,
              category: '家居厨卫',
              category_source: 'rule',
              category_manual: null,
              category_path: null,
              ai_category_std: null,
              watch: null,
              tags: [],
            },
          ],
          rowCount: 1,
        };
      },
    } as unknown as Db;

    const csv = await exportProductsCsv(
      fakeDb,
      1,
      { view: 'all', sort: 'score', order: 'desc', page: 1, pageSize: 50 },
      DEFAULT_SETTINGS,
    );
    expect(queryCalls).toBe(1);
    expect(csv.startsWith('\ufeff')).toBe(true);
    expect(csv).toContain('家居厨卫');
    expect(csv).toContain('烧水壶');
  });

  it('enforces per-user isolation and 30-view cap on savedViews service', async () => {
    const store: Array<{ id: number; user_id: number; name: string; filters: unknown; created_at: Date; updated_at: Date }> = [];
    let nextId = 1;

    const query = async (sql: string, params: unknown[] = []) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (s.startsWith('SELECT id, name, filters, created_at, updated_at FROM user_saved_views')) {
        const uid = Number(params[0]);
        const rows = store.filter((r) => r.user_id === uid).sort((a, b) => b.id - a.id);
        return { rows, rowCount: rows.length };
      }
      if (s.startsWith('SELECT id FROM user_saved_views WHERE user_id = $1 AND name = $2')) {
        const hit = store.find((r) => r.user_id === Number(params[0]) && r.name === String(params[1]));
        return { rows: hit ? [{ id: hit.id }] : [], rowCount: hit ? 1 : 0 };
      }
      if (s.startsWith('SELECT count(*)::int AS n FROM user_saved_views')) {
        const n = store.filter((r) => r.user_id === Number(params[0])).length;
        return { rows: [{ n }], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO user_saved_views')) {
        const uid = Number(params[0]);
        const name = String(params[1]);
        const filters = JSON.parse(String(params[2]));
        const existing = store.find((r) => r.user_id === uid && r.name === name);
        if (existing) {
          existing.filters = filters;
          existing.updated_at = new Date();
          return { rows: [existing], rowCount: 1 };
        }
        const row = { id: nextId++, user_id: uid, name, filters, created_at: new Date(), updated_at: new Date() };
        store.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('DELETE FROM user_saved_views WHERE id = $1 AND user_id = $2')) {
        const idx = store.findIndex((r) => r.id === Number(params[0]) && r.user_id === Number(params[1]));
        if (idx >= 0) {
          store.splice(idx, 1);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`Unexpected SQL: ${s}`);
    };

    const fakeDb = {
      query,
      connect: async () => ({ query, release: () => undefined }),
    } as unknown as Db;

    const v1 = await upsertSavedView(fakeDb, 1, { name: '高潜3C', filters: { categories: ['3C数码'], priceMax: 50 } });
    expect(v1.name).toBe('高潜3C');
    // Upsert same name updates in place
    const v1Updated = await upsertSavedView(fakeDb, 1, { name: '高潜3C', filters: { categories: ['3C数码'], priceMax: 35 } });
    expect(v1Updated.id).toBe(v1.id);
    expect(v1Updated.filters.priceMax).toBe(35);

    // User 2 cannot see or delete User 1's view
    expect((await listSavedViews(fakeDb, 2)).items).toHaveLength(0);
    expect(await deleteSavedView(fakeDb, 2, v1.id)).toBe(false);
    expect((await listSavedViews(fakeDb, 1)).items).toHaveLength(1);

    // Cap at MAX_SAVED_VIEWS_PER_USER (30)
    for (let i = 2; i <= MAX_SAVED_VIEWS_PER_USER; i++) {
      await upsertSavedView(fakeDb, 1, { name: `视图-${i}`, filters: { view: 'all' } });
    }
    await expect(upsertSavedView(fakeDb, 1, { name: '视图-31', filters: { view: 'all' } })).rejects.toThrow(/最多可保存 30/);

    // User 1 deletes own view cleanly
    expect(await deleteSavedView(fakeDb, 1, v1.id)).toBe(true);
  });
});

describe('real PostgreSQL 16 integration: migration 015, saved views, reclassify, shops topCategories & MCP category tools', () => {
  let env: TestEnv;

  it('verifies migration 015, saved views tenant isolation, admin-only reclassify, category analytics, shops topCategories, and MCP tools on real PG 16', async () => {
    env = await setupTestEnv();
    try {
      const adminHeaders = { cookie: env.cookie, 'x-radar-client': 'web' };

      // 1. Verify migration 015 indexes & NOT NULL constraint exist
      const idxRes = await env.db.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename IN ('products', 'user_saved_views')`,
      );
      const idxSet = new Set(idxRes.rows.map((r) => r.indexname));
      expect(idxSet.has('products_category_score_id_idx')).toBe(true);
      expect(idxSet.has('products_shop_name_lower_idx')).toBe(true);
      expect(idxSet.has('products_shop_id_lower_idx')).toBe(true);
      expect(idxSet.has('products_title_trgm_idx')).toBe(true);
      expect(idxSet.has('products_external_id_idx')).toBe(true);
      expect(idxSet.has('user_saved_views_user_updated_idx')).toBe(true);

      // 2. Seed products + tracked shop directly and test GET /api/shops topCategories + GET /api/categories analytics
      await env.db.query(
        `INSERT INTO tracks (kind, platform, site, name, shop_key, url)
         VALUES ('shop', 'temu', 'US', 'GadgetPro Store', 'shop-gp', 'https://www.temu.com/mall.html?mall_id=shop-gp')`,
      );
      await env.db.query(
        `INSERT INTO products (platform, site, external_id, title, price, price_usd, sales_7d, score, is_new, shop_id, shop_name, seller_type, category, category_source)
         VALUES
           ('temu', 'US', 'P1', 'USB-C 100W GaN Charger Power Bank', 29.99, 29.99, 150, 88, TRUE, 'shop-gp', 'GadgetPro Store', 'third_party', '未分类', 'uncategorized'),
           ('temu', 'US', 'P2', '12-Piece Nonstick Cookware Set Frying Pan', 49.99, 49.99, 80, 76, FALSE, 'shop-gp', 'GadgetPro Store', 'third_party', '家居厨卫', 'manual')`,
      );
      await env.db.query(`UPDATE products SET category_manual = '家居厨卫' WHERE external_id = 'P2'`);

      // 3. Create non-admin user B & sign in
      const createUserRes = await env.app.inject({
        method: 'POST',
        url: '/api/admin/users',
        headers: adminHeaders,
        payload: { username: 'buyer_b', password: 'BuyerPass!123', role: 'user', displayName: '选品员B' },
      });
      expect(createUserRes.statusCode).toBe(201);

      const loginB = await env.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'buyer_b', password: 'BuyerPass!123' },
      });
      expect(loginB.statusCode).toBe(200);
      const userBCookie = loginB.headers['set-cookie']
        ? String(Array.isArray(loginB.headers['set-cookie']) ? loginB.headers['set-cookie'][0] : loginB.headers['set-cookie']).split(';')[0]!
        : '';
      const userBHeaders = { cookie: userBCookie, 'x-radar-client': 'web' };

      // 4. Non-admin cannot call POST /api/categories/reclassify (403); admin succeeds (200) and preserves P2 manual
      const forbidReclass = await env.app.inject({
        method: 'POST',
        url: '/api/categories/reclassify',
        headers: userBHeaders,
      });
      expect(forbidReclass.statusCode).toBe(403);

      const okReclass = await env.app.inject({
        method: 'POST',
        url: '/api/categories/reclassify',
        headers: adminHeaders,
      });
      expect(okReclass.statusCode).toBe(200);
      const reclassBody = okReclass.json();
      expect(reclassBody.ok).toBe(true);
      expect(reclassBody.productsUpdated).toBe(1);
      const cat3c = reclassBody.categories.find((c: { name: string }) => c.name === '3C数码');
      expect(cat3c).toMatchObject({
        name: '3C数码',
        count: 1,
        avgPriceUsd: 29.99,
        avgScore: 88,
        totalSales7d: 150,
        newCount: 1,
      });

      // 5. Saved views CRUD + strict cross-user tenant isolation
      const saveAdminView = await env.app.inject({
        method: 'POST',
        url: '/api/discover/views',
        headers: adminHeaders,
        payload: { name: '管理员视图', filters: { categories: ['3C数码'], priceMax: 40 } },
      });
      expect(saveAdminView.statusCode).toBe(200);
      const viewId = saveAdminView.json().id;

      const listUserB = await env.app.inject({
        method: 'GET',
        url: '/api/discover/views',
        headers: userBHeaders,
      });
      expect(listUserB.statusCode).toBe(200);
      expect(listUserB.json().items).toHaveLength(0);

      const delCrossUser = await env.app.inject({
        method: 'DELETE',
        url: `/api/discover/views/${viewId}`,
        headers: userBHeaders,
      });
      expect(delCrossUser.statusCode).toBe(404);

      const delOwn = await env.app.inject({
        method: 'DELETE',
        url: `/api/discover/views/${viewId}`,
        headers: adminHeaders,
      });
      expect(delOwn.statusCode).toBe(200);

      // 6. GET /api/shops returns topCategories on tracked & discovered shops with single-LATERAL SQL
      const shopsRes = await env.app.inject({
        method: 'GET',
        url: '/api/shops',
        headers: adminHeaders,
      });
      expect(shopsRes.statusCode).toBe(200);
      const shopsBody = shopsRes.json();
      expect(shopsBody.tracked).toHaveLength(1);
      expect(shopsBody.tracked[0].productCount).toBe(2);
      expect(shopsBody.tracked[0].topCategories.length).toBe(2);
      expect(shopsBody.discovered).toHaveLength(1);
      expect(shopsBody.discovered[0].topCategories.length).toBe(2);

      // 7. MCP catalogPack tools: byCategory in overview_stats + category filter in search_products
      const overviewTool = catalogPackTools.find((t) => t.name === 'radar_overview_stats')!;
      const searchTool = catalogPackTools.find((t) => t.name === 'radar_search_products')!;
      const mcpCtx = {
        db: env.db,
        config: env.config,
        timeZone: env.config.timeZone,
        user: { id: 1, username: 'admin', displayName: 'Admin', role: 'admin' as const },
      };

      const overviewOut = (await overviewTool.execute({}, mcpCtx)) as { byCategory: Array<{ category: string; productCount: number }> };
      expect(overviewOut.byCategory.some((c) => c.category === '3C数码' && c.productCount === 1)).toBe(true);
      expect(overviewOut.byCategory.some((c) => c.category === '家居厨卫' && c.productCount === 1)).toBe(true);

      const searchOut = (await searchTool.execute(
        searchTool.inputSchema.parse({ category: '3C数码' }),
        mcpCtx,
      )) as { matchedTotal: number; items: Array<{ category: string; externalId: string }> };
      expect(searchOut.matchedTotal).toBe(1);
      expect(searchOut.items[0]).toMatchObject({ externalId: 'P1', category: '3C数码' });
    } finally {
      await env?.close();
    }
  });
});
