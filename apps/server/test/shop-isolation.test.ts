import { describe, expect, it } from 'vitest';
import { ALL_RADAR_MCP_TOOLS } from '../src/mcp/registry';
import { setupTestEnv } from './helpers';

const hasTestPg = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasTestPg)('shop tags & discover isolation (migration 017)', () => {
  it('isolates tagged excluded shops from /discover, /categories, CSV export, discovered shops, overview, and MCP search while preserving shop drawer access', async () => {
    const env = await setupTestEnv();
    try {
      const headers = { cookie: env.cookie, 'x-radar-client': 'web' };

      // 1. Create 3 shop tracks: 自营 (excluded), 福建 (excluded), 竞品 (included)
      const ownRes = await env.app.inject({
        method: 'POST',
        url: '/api/tracks',
        headers,
        payload: {
          kind: 'shop',
          platform: 'temu',
          site: 'US',
          name: '自-玉洁-Make Living',
          url: 'https://www.temu.com/mall.html?mall_id=634418228181955',
          shopTag: '自营',
          excludeFromDiscover: true,
        },
      });
      expect(ownRes.statusCode).toBe(201);
      const ownTrack = ownRes.json() as { id: number; shopTag: string; excludeFromDiscover: boolean; shopKey: string };
      expect(ownTrack.shopTag).toBe('自营');
      expect(ownTrack.excludeFromDiscover).toBe(true);
      expect(ownTrack.shopKey).toBe('634418228181955');

      const fjRes = await env.app.inject({
        method: 'POST',
        url: '/api/tracks',
        headers,
        payload: {
          kind: 'shop',
          platform: 'temu',
          site: 'US',
          name: '福建-U E Cool',
          url: 'https://www.temu.com/mall.html?mall_id=634418232544510',
          shopTag: '福建',
          excludeFromDiscover: true,
        },
      });
      expect(fjRes.statusCode).toBe(201);
      const fjTrack = fjRes.json() as { id: number; shopTag: string; excludeFromDiscover: boolean };
      expect(fjTrack.shopTag).toBe('福建');
      expect(fjTrack.excludeFromDiscover).toBe(true);

      const compRes = await env.app.inject({
        method: 'POST',
        url: '/api/tracks',
        headers,
        payload: {
          kind: 'shop',
          platform: 'walmart',
          site: 'US',
          name: 'DAYBETTER US',
          url: 'https://www.walmart.com/seller/101087381',
          shopTag: '竞品',
          excludeFromDiscover: false,
        },
      });
      expect(compRes.statusCode).toBe(201);
      const compTrack = compRes.json() as { id: number; shopTag: string; excludeFromDiscover: boolean };
      expect(compTrack.shopTag).toBe('竞品');
      expect(compTrack.excludeFromDiscover).toBe(false);

      // 2. Seed products belonging to each shop + a regular public bestseller product
      await env.db.query(
        `INSERT INTO products (platform, site, external_id, title, price, price_usd, sales_7d, score, is_new, shop_id, shop_name, seller_type, category, category_source, rank_track_id)
         VALUES
           ('temu', 'US', 'OWN-1', 'Own Shop Summer Dress', 19.99, 19.99, 120, 88, TRUE, '634418228181955', 'Make Living', 'semi_managed', '服饰鞋包', 'track', $1),
           ('temu', 'US', 'FJ-1', 'Fujian Shop Sport Shorts', 14.99, 14.99, 95, 84, TRUE, '634418232544510', 'U E Cool', 'semi_managed', '服饰鞋包', 'track', $2),
           ('walmart', 'US', 'COMP-1', 'Competitor LED Strip Light', 24.99, 24.99, 210, 91, TRUE, '101087381', 'DAYBETTER US', 'third_party', '灯具照明', 'track', $3),
           ('walmart', 'US', 'PUB-1', 'Public Market Sundress', 22.99, 22.99, 180, 86, TRUE, '999999', 'Open Seller', 'third_party', '服饰鞋包', 'track', NULL)`,
        [ownTrack.id, fjTrack.id, compTrack.id],
      );

      // 3. Public /api/products (/discover) MUST exclude OWN-1 & FJ-1, keeping only COMP-1 & PUB-1
      const prodRes = await env.app.inject({ method: 'GET', url: '/api/products', headers });
      expect(prodRes.statusCode).toBe(200);
      const prodBody = prodRes.json() as {
        items: Array<{ externalId: string }>;
        total: number;
        counts: { all: number };
        categoryCounts: Array<{ name: string; count: number }>;
      };
      expect(prodBody.total).toBe(2);
      expect(prodBody.counts.all).toBe(2);
      expect(prodBody.items.map((x) => x.externalId).sort()).toEqual(['COMP-1', 'PUB-1']);
      const apparelFacet = prodBody.categoryCounts.find((c) => c.name === '服饰鞋包');
      expect(apparelFacet?.count).toBe(1); // Only PUB-1, NOT OWN-1 or FJ-1

      // 4. GET /api/categories MUST also exclude OWN-1 & FJ-1
      const catRes = await env.app.inject({ method: 'GET', url: '/api/categories', headers });
      expect(catRes.statusCode).toBe(200);
      const catBody = catRes.json() as { categories: Array<{ name: string; count: number }> };
      expect(catBody.categories.find((c) => c.name === '服饰鞋包')?.count).toBe(1);
      expect(catBody.categories.find((c) => c.name === '灯具照明')?.count).toBe(1);

      // 5. CSV export MUST exclude OWN-1 & FJ-1
      const csvRes = await env.app.inject({ method: 'GET', url: '/api/products/export.csv', headers });
      expect(csvRes.statusCode).toBe(200);
      expect(csvRes.body).toContain('COMP-1');
      expect(csvRes.body).toContain('PUB-1');
      expect(csvRes.body).not.toContain('OWN-1');
      expect(csvRes.body).not.toContain('FJ-1');

      // 6. GET /api/overview products.total MUST exclude OWN-1 & FJ-1
      const ovRes = await env.app.inject({ method: 'GET', url: '/api/overview', headers });
      expect(ovRes.statusCode).toBe(200);
      expect((ovRes.json() as { products: { total: number } }).products.total).toBe(2);

      // 7. GET /api/shops returns all tracked shops WITH shopTag & excludeFromDiscover, while discovered excludes OWN & FJ
      const shopsRes = await env.app.inject({ method: 'GET', url: '/api/shops', headers });
      expect(shopsRes.statusCode).toBe(200);
      const shopsBody = shopsRes.json() as {
        tracked: Array<{ trackId: number; shopTag: string | null; excludeFromDiscover: boolean; productCount: number }>;
        discovered: Array<{ shopName: string }>;
      };
      const ownSummary = shopsBody.tracked.find((s) => s.trackId === ownTrack.id);
      const fjSummary = shopsBody.tracked.find((s) => s.trackId === fjTrack.id);
      const compSummary = shopsBody.tracked.find((s) => s.trackId === compTrack.id);
      expect(ownSummary).toMatchObject({ shopTag: '自营', excludeFromDiscover: true, productCount: 1 });
      expect(fjSummary).toMatchObject({ shopTag: '福建', excludeFromDiscover: true, productCount: 1 });
      expect(compSummary).toMatchObject({ shopTag: '竞品', excludeFromDiscover: false, productCount: 1 });
      const discoveredNames = shopsBody.discovered.map((d) => d.shopName);
      expect(discoveredNames).toContain('DAYBETTER US');
      expect(discoveredNames).toContain('Open Seller');
      expect(discoveredNames).not.toContain('Make Living');
      expect(discoveredNames).not.toContain('U E Cool');

      // 8. Shop drawer (passing trackId of an excluded shop) STILL returns that shop's products cleanly!
      const drawerRes = await env.app.inject({
        method: 'GET',
        url: `/api/products?trackId=${ownTrack.id}`,
        headers,
      });
      expect(drawerRes.statusCode).toBe(200);
      const drawerBody = drawerRes.json() as { items: Array<{ externalId: string; excludedFromDiscover?: boolean }> };
      expect(drawerBody.items).toHaveLength(1);
      expect(drawerBody.items[0]?.externalId).toBe('OWN-1');
      expect(drawerBody.items[0]?.excludedFromDiscover).toBe(true);

      // 9. MCP radar_search_products excludes OWN-1 & FJ-1 by default
      const searchTool = ALL_RADAR_MCP_TOOLS.find((t) => t.name === 'radar_search_products')!;
      const mcpRes = (await searchTool.execute(
        { sortBy: 'score', limit: 20 },
        { db: env.db, user: { id: 1, username: 'admin', role: 'admin' }, timeZone: 'Asia/Shanghai' },
      )) as { matchedTotal: number; items: Array<{ externalId?: string; title?: string }> };
      expect(mcpRes.matchedTotal).toBe(2);

      // 10. Toggling excludeFromDiscover=false via PATCH /api/tracks/:id immediately releases FJ-1 into /discover
      const patchRes = await env.app.inject({
        method: 'PATCH',
        url: `/api/tracks/${fjTrack.id}`,
        headers,
        payload: { shopTag: '福建-开放', excludeFromDiscover: false },
      });
      expect(patchRes.statusCode).toBe(200);
      expect((patchRes.json() as { shopTag: string; excludeFromDiscover: boolean })).toMatchObject({
        shopTag: '福建-开放',
        excludeFromDiscover: false,
      });

      const afterRes = await env.app.inject({ method: 'GET', url: '/api/products', headers });
      const afterBody = afterRes.json() as { total: number; items: Array<{ externalId: string }> };
      expect(afterBody.total).toBe(3);
      expect(afterBody.items.map((x) => x.externalId).sort()).toEqual(['COMP-1', 'FJ-1', 'PUB-1']);
    } finally {
      await env.close();
    }
  });
});
