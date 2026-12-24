import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import type { Db } from '../src/db';
import {
  backfillCategories,
  buildSortedCategoryCounts,
  inferTrackCategoryGroup,
} from '../src/services/categories';

interface MemTrack {
  id: number;
  kind: string;
  platform: string;
  site: string;
  name: string;
  url: string;
  category_group: string | null;
}

interface MemProduct {
  id: number;
  platform: string;
  site: string;
  external_id: string;
  title: string;
  title_zh: string | null;
  title_zh_source: string | null;
  title_retry_at: string;
  url: string | null;
  image: string | null;
  currency: string | null;
  price: number | null;
  price_usd: number | null;
  list_price: number | null;
  sold_total: number | null;
  sold_precision: string | null;
  sold_capped: boolean;
  sales_7d: number | null;
  sales_7d_basis: string | null;
  sales_7d_precision: string | null;
  sales_growth_7d: number | null;
  reviews: number | null;
  reviews_7d: number | null;
  rating: number | null;
  best_rank: number | null;
  best_natural_rank: number | null;
  rank_track_id: number | null;
  rank_delta_7d: number | null;
  rank_new_entry: boolean;
  in_top: boolean;
  is_new: boolean;
  listed_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  seller_type: string | null;
  shop_id: string | null;
  shop_name: string | null;
  score: number;
  category: string | null;
  category_source: string | null;
  category_manual: string | null;
  category_path: string | null;
  badges: string[];
  ext: Record<string, unknown>;
  stock: number | null;
  recent_sold: unknown;
}

/**
 * Stateful in-memory Db double tailored for Fastify category route & service verification
 * without requiring a running PostgreSQL container.
 */
function createInMemoryDb() {
  const settings = new Map<string, unknown>();
  const tracks: MemTrack[] = [
    {
      id: 1,
      kind: 'list',
      platform: 'temu',
      site: 'US',
      name: 'Temu 美国 · 全站飙升热销榜',
      url: 'https://www.temu.com/top-trending-5020091036110-s.html',
      category_group: null, // intentionally null to test backfill
    },
    {
      id: 2,
      kind: 'list',
      platform: 'walmart',
      site: 'US',
      name: 'Walmart 美国 · 宠物用品畅销榜',
      url: 'https://www.walmart.com/search?q=pet+supplies+dog+cat&sort=best_seller',
      category_group: '宠物用品',
    },
  ];
  const aiProfiles = new Map<number, { category_std: string | null }>();
  const notes = new Map<string, { watch: string | null; note: string | null; tags: string[] }>();
  const nowIso = new Date().toISOString();

  const makeProduct = (partial: Partial<MemProduct> & Pick<MemProduct, 'id' | 'platform' | 'site' | 'external_id' | 'title'>): MemProduct => ({
    title_zh: null,
    title_zh_source: null,
    title_retry_at: nowIso,
    url: `https://example.com/${partial.external_id}`,
    image: null,
    currency: 'USD',
    price: 19.99,
    price_usd: 19.99,
    list_price: null,
    sold_total: 1000,
    sold_precision: 'approx',
    sold_capped: false,
    sales_7d: 120,
    sales_7d_basis: 'sales',
    sales_7d_precision: 'approx',
    sales_growth_7d: null,
    reviews: 50,
    reviews_7d: 5,
    rating: 4.5,
    best_rank: 3,
    best_natural_rank: 3,
    rank_track_id: null,
    rank_delta_7d: 2,
    rank_new_entry: false,
    in_top: true,
    is_new: false,
    listed_at: null,
    first_seen_at: nowIso,
    last_seen_at: nowIso,
    seller_type: 'third_party',
    shop_id: null,
    shop_name: null,
    score: 80,
    category: null,
    category_source: null,
    category_manual: null,
    category_path: null,
    badges: [],
    ext: {},
    stock: null,
    recent_sold: null,
    ...partial,
  });

  const products: MemProduct[] = [
    makeProduct({
      id: 101,
      platform: 'temu',
      site: 'US',
      external_id: 'T101',
      title: '10000A Car Jump Starter with Air Pump Vehicle Emergency Kit',
      rank_track_id: 1,
      score: 95,
      price_usd: 25.5,
    }),
    makeProduct({
      id: 102,
      platform: 'temu',
      site: 'US',
      external_id: 'T102',
      title: '=HYPERLINK("http://evil","Click") ECOFLOW Portable Power Station USB-C Charger',
      rank_track_id: 1,
      score: 90,
      price_usd: 89.0,
    }),
    makeProduct({
      id: 103,
      platform: 'walmart',
      site: 'US',
      external_id: 'W103',
      title: 'Generic Squeaky Item Without Keywords',
      rank_track_id: 2,
      score: 85,
      price_usd: 14.2,
    }),
    makeProduct({
      id: 104,
      platform: 'ebay',
      site: 'US',
      external_id: 'E104',
      title: '16pcs Glass Food Storage Containers Kitchen Lunch Box',
      category_path: 'Home & Kitchen > Food Storage',
      score: 75,
      price_usd: 18.0,
    }),
    makeProduct({
      id: 105,
      platform: 'temu',
      site: 'US',
      external_id: 'T105',
      title: 'Mystery Zzzqwx Object',
      score: 60,
      price_usd: 9.99,
    }),
  ];

  const getTrack = (id: number | null) => (id != null ? tracks.find((t) => t.id === id) ?? null : null);

  function filterProducts(sql: string, params: unknown[]): MemProduct[] {
    let list = [...products];
    // Parse simple positional filters based on SQL predicates emitted by listProducts
    const matchParam = (pattern: RegExp): unknown => {
      const m = sql.match(pattern);
      if (!m) return undefined;
      const idx = Number(m[1]) - 1;
      return params[idx];
    };

    const platform = matchParam(/p\.platform = \$(\d+)/);
    if (typeof platform === 'string') list = list.filter((p) => p.platform === platform);

    const site = matchParam(/p\.site = \$(\d+)/);
    if (typeof site === 'string') list = list.filter((p) => p.site === site);

    const minPrice = matchParam(/p\.price_usd >= \$(\d+)/);
    if (typeof minPrice === 'number') list = list.filter((p) => p.price_usd != null && p.price_usd >= minPrice);

    const maxPrice = matchParam(/p\.price_usd <= \$(\d+)/);
    if (typeof maxPrice === 'number') list = list.filter((p) => p.price_usd != null && p.price_usd <= maxPrice);

    const catArr = matchParam(/= ANY\(\$(\d+)::text\[\]\)/);
    if (Array.isArray(catArr)) {
      const set = new Set(catArr as string[]);
      list = list.filter((p) => set.has((p.category ?? '').trim() || '未分类'));
    }

    if (sql.includes("n.watch IS DISTINCT FROM 'ignored'")) {
      list = list.filter((p) => notes.get(`1:${p.id}`)?.watch !== 'ignored');
    }

    return list;
  }

  function joinProductRow(p: MemProduct) {
    const tr = getTrack(p.rank_track_id);
    const ap = aiProfiles.get(p.id);
    const n = notes.get(`1:${p.id}`);
    return {
      ...p,
      title_review: false,
      rank_track_name: tr?.name ?? null,
      rank_track_category_group: tr?.category_group ?? null,
      is_cross_border: false,
      ai_category_std: ap?.category_std ?? null,
      watch: n?.watch ?? null,
      tags: n?.tags ?? [],
    };
  }

  async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK' || s === 'SELECT 1') {
      return { rows: [{ '?column?': 1 } as T], rowCount: 1 };
    }

    // Auth guard session check
    if (s.startsWith('UPDATE sessions s SET last_seen_at')) {
      return {
        rows: [{ id: 1, username: 'admin', display_name: 'Admin', role: 'admin' } as T],
        rowCount: 1,
      };
    }

    // Settings
    if (s.startsWith('SELECT value FROM settings WHERE key = $1')) {
      const key = String(params[0]);
      if (!settings.has(key)) return { rows: [], rowCount: 0 };
      return { rows: [{ value: settings.get(key) } as T], rowCount: 1 };
    }
    if (s.startsWith('INSERT INTO settings (key, value, updated_at)')) {
      const key = String(params[0]);
      settings.set(key, JSON.parse(String(params[1])));
      return { rows: [], rowCount: 1 };
    }

    // Exchange rates
    if (s.startsWith('SELECT currency, usd_per_unit FROM exchange_rates')) {
      return { rows: [{ currency: 'CNY', usd_per_unit: 0.138 } as T], rowCount: 1 };
    }

    // Backfill tracks
    if (s.startsWith('SELECT id, url, name, kind FROM tracks WHERE category_group IS NULL')) {
      const rows = tracks
        .filter((t) => t.category_group === null && t.kind === 'list')
        .map((t) => ({ id: t.id, url: t.url, name: t.name, kind: t.kind }));
      return { rows: rows as T[], rowCount: rows.length };
    }
    if (s.startsWith('UPDATE tracks SET category_group = $2 WHERE id = $1')) {
      const tr = tracks.find((t) => t.id === Number(params[0]));
      if (tr && tr.category_group === null) tr.category_group = String(params[1]);
      return { rows: [], rowCount: tr ? 1 : 0 };
    }

    // Backfill products selection
    if (s.startsWith('SELECT id FROM products WHERE category IS NULL')) {
      const rows = products
        .filter((p) => !p.category || !p.category.trim() || !p.category_source)
        .map((p) => ({ id: p.id }));
      return { rows: rows as T[], rowCount: rows.length };
    }

    // Reclassify products cursor selection
    if (s.startsWith('SELECT id FROM products WHERE category_manual IS NULL AND id > $1')) {
      const lastId = Number(params[0] ?? 0);
      const rows = products
        .filter((p) => p.category_manual === null && p.id > lastId)
        .sort((a, b) => a.id - b.id)
        .slice(0, 500)
        .map((p) => ({ id: p.id }));
      return { rows: rows as T[], rowCount: rows.length };
    }

    // Audit event insert
    if (s.startsWith('INSERT INTO events')) {
      return { rows: [], rowCount: 1 };
    }

    // Recompute product categories SELECT
    if (s.includes('FROM products p LEFT JOIN product_ai_profiles ap') && s.includes('WHERE p.id = ANY($1::bigint[])')) {
      const idSet = new Set((params[0] as number[]).map(Number));
      const rows = products
        .filter((p) => idSet.has(p.id))
        .map((p) => {
          const tr = getTrack(p.rank_track_id);
          return {
            id: p.id,
            title: p.title,
            category_path: p.category_path,
            category_manual: p.category_manual,
            ai_category_std: aiProfiles.get(p.id)?.category_std ?? null,
            track_category_group: tr?.category_group ?? null,
            track_name: tr?.kind === 'list' ? tr.name : null,
          };
        });
      return { rows: rows as T[], rowCount: rows.length };
    }

    // Recompute bulk UPDATE
    if (s.startsWith('UPDATE products AS p SET category = u.category')) {
      const ids = params[0] as number[];
      const cats = params[1] as string[];
      const srcs = params[2] as string[];
      let changed = 0;
      for (let i = 0; i < ids.length; i++) {
        const p = products.find((x) => x.id === ids[i]);
        if (p && (p.category !== cats[i]! || p.category_source !== srcs[i]!)) {
          p.category = cats[i]!;
          p.category_source = srcs[i]!;
          changed++;
        }
      }
      return { rows: [], rowCount: changed };
    }

    // Manual set category
    if (s.startsWith("UPDATE products SET category_manual = $2, category = $2, category_source = 'manual'")) {
      const idSet = new Set((params[0] as number[]).map(Number));
      const cat = String(params[1]);
      let cnt = 0;
      for (const p of products) {
        if (idSet.has(p.id)) {
          p.category_manual = cat;
          p.category = cat;
          p.category_source = 'manual';
          cnt++;
        }
      }
      return { rows: [], rowCount: cnt };
    }

    // Reset manual category by IDs
    if (s.startsWith('UPDATE products SET category_manual = NULL WHERE id = ANY($1::bigint[])')) {
      const idSet = new Set((params[0] as number[]).map(Number));
      const affected: Array<{ id: number }> = [];
      for (const p of products) {
        if (idSet.has(p.id)) {
          p.category_manual = null;
          affected.push({ id: p.id });
        }
      }
      return { rows: affected as T[], rowCount: affected.length };
    }

    // Rename custom category in products
    if (s.startsWith('UPDATE products SET category_manual = CASE WHEN category_manual = $1')) {
      const oldName = String(params[0]);
      const newName = String(params[1]);
      let cnt = 0;
      for (const p of products) {
        if (p.category_manual === oldName || p.category === oldName) {
          if (p.category_manual === oldName) p.category_manual = newName;
          if (p.category === oldName) p.category = newName;
          cnt++;
        }
      }
      return { rows: [], rowCount: cnt };
    }

    // Delete custom category in products
    if (s.startsWith('UPDATE products SET category_manual = NULL WHERE category_manual = $1')) {
      const target = String(params[0]);
      const affected: Array<{ id: number }> = [];
      for (const p of products) {
        if (p.category_manual === target || p.category === target) {
          p.category_manual = null;
          affected.push({ id: p.id });
        }
      }
      return { rows: affected as T[], rowCount: affected.length };
    }

    // GET /api/categories counts + analytics OR listProducts facet counts
    if (s.startsWith('SELECT p.category AS cat, count(*)::int AS n')) {
      const matched = filterProducts(s, params);
      const grouped = new Map<string, MemProduct[]>();
      for (const p of matched) {
        const c = (p.category ?? '').trim() || '未分类';
        const arr = grouped.get(c) ?? [];
        arr.push(p);
        grouped.set(c, arr);
      }
      const rows = [...grouped.entries()].map(([cat, list]) => {
        const priced = list.filter((p) => p.price_usd != null);
        const avgPrice = priced.length
          ? Math.round((priced.reduce((sum, p) => sum + (p.price_usd ?? 0), 0) / priced.length) * 100) / 100
          : null;
        const avgScore = list.length
          ? Math.round((list.reduce((sum, p) => sum + p.score, 0) / list.length) * 10) / 10
          : null;
        const totalSales7d = list.reduce((sum, p) => sum + (p.sales_7d ?? 0), 0);
        const newCount = list.filter((p) => p.is_new || Date.now() - Date.parse(p.first_seen_at) <= 7 * 86_400_000).length;
        return {
          cat,
          n: list.length,
          avg_price_usd: avgPrice,
          avg_score: avgScore,
          total_sales_7d: totalSales7d,
          new_count: newCount,
        };
      });
      return { rows: rows as T[], rowCount: rows.length };
    }

    // listProducts view counts
    if (s.startsWith('SELECT count(*) FILTER (WHERE')) {
      const matched = filterProducts(s, params);
      return {
        rows: [
          {
            all: matched.length,
            surging: matched.filter((p) => (p.rank_delta_7d ?? 0) > 0).length,
            new: matched.filter((p) => p.is_new).length,
            pain: matched.filter((p) => (p.rating ?? 5) <= 4.2 && (p.reviews ?? 0) >= 30).length,
            watch: matched.filter((p) => ['starred', 'candidate'].includes(notes.get(`1:${p.id}`)?.watch ?? '')).length,
          } as T,
        ],
        rowCount: 1,
      };
    }

    // listProducts rows (with LIMIT & OFFSET) or exportProductsCsv single query (LIMIT only)
    if (s.startsWith('SELECT p.id, p.platform, p.site') && s.includes('ORDER BY')) {
      const matched = filterProducts(s, params).sort((a, b) => b.score - a.score || b.id - a.id);
      if (s.includes('OFFSET')) {
        const limit = Number(params[params.length - 2] ?? 50);
        const offset = Number(params[params.length - 1] ?? 0);
        const pageRows = matched.slice(offset, offset + limit).map(joinProductRow);
        return { rows: pageRows as T[], rowCount: pageRows.length };
      }
      const limit = Number(params[params.length - 1] ?? 10_000);
      const exportRows = matched.slice(0, limit).map(joinProductRow);
      return { rows: exportRows as T[], rowCount: exportRows.length };
    }

    // getProductDetail main row
    if (s.startsWith('SELECT p.id, p.platform, p.site') && s.includes('WHERE p.id = $1')) {
      const id = Number(params[0]);
      const p = products.find((x) => x.id === id);
      return p ? { rows: [joinProductRow(p) as T], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // updateProductNote existence check
    if (s === 'SELECT 1 FROM products WHERE id = $1') {
      const exists = products.some((p) => p.id === Number(params[0]));
      return exists ? { rows: [{ '?column?': 1 } as T], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // Detail secondary tables
    if (s.startsWith('SELECT * FROM product_notes') || s.startsWith('SELECT day, sold_total') || s.startsWith('SELECT rr.rank_date') || s.startsWith('SELECT observed_at')) {
      return { rows: [], rowCount: 0 };
    }

    throw new Error(`Unhandled mock SQL: ${s}`);
  }

  const client = {
    query,
    release: () => undefined,
  };

  const db = {
    query,
    connect: async () => client,
    end: async () => undefined,
  } as unknown as Db;

  return { db, products, tracks, aiProfiles, settings };
}

describe('v3 server category filtering, facets, export, and management API', () => {
  let app: FastifyInstance;
  let mem: ReturnType<typeof createInMemoryDb>;
  const authHeaders = { cookie: 'sr_session=test-token', 'x-radar-client': 'web' };

  beforeAll(async () => {
    mem = createInMemoryDb();
    await backfillCategories(mem.db);
    const config = loadConfig({
      databaseUrl: 'postgresql://radar:radar@127.0.0.1:5440/radar',
      disableJobs: true,
      publicDir: '/nonexistent',
    });
    app = await buildApp({ db: mem.db, config });
  });

  afterAll(async () => {
    await app?.close();
  });

  it('backfills track category_group and product categories deterministically', () => {
    // Track 1 (temu-us-trending) backfilled to 全站趋势
    expect(mem.tracks[0]!.category_group).toBe('全站趋势');
    // Product 101: track is 全站趋势 -> falls through to title rule -> 汽摩配件
    expect(mem.products[0]!.category).toBe('汽摩配件');
    expect(mem.products[0]!.category_source).toBe('rule');
    // Product 102: 3C数码 via title rule
    expect(mem.products[1]!.category).toBe('3C数码');
    // Product 103: specific track 宠物用品 beats generic title
    expect(mem.products[2]!.category).toBe('宠物用品');
    expect(mem.products[2]!.category_source).toBe('track');
    // Product 104: category_path -> 家居厨卫
    expect(mem.products[3]!.category).toBe('家居厨卫');
    expect(mem.products[3]!.category_source).toBe('path');
    // Product 105: 未分类
    expect(mem.products[4]!.category).toBe('未分类');
    expect(mem.products[4]!.category_source).toBe('uncategorized');
  });

  it('infers track category group from preset URL or Chinese name, skipping shop tracks unless explicit', () => {
    expect(inferTrackCategoryGroup('https://www.temu.com/electronics-o3-248.html', 'custom', null, 'list')).toBe('3C数码');
    expect(inferTrackCategoryGroup('https://example.com/list', '美客多墨西哥 · 太阳能庭院灯饰', null, 'list')).toBe('灯具照明');
    expect(inferTrackCategoryGroup('https://example.com/shop', 'Kitchen Magic Store', null, 'shop')).toBeNull();
    expect(inferTrackCategoryGroup('https://example.com/shop', 'Kitchen Magic Store', '家居厨卫', 'shop')).toBe('家居厨卫');
  });

  it('supports GET /api/products multi-category filtering and faceted categoryCounts', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/products?category=3C%E6%95%B0%E7%A0%81,%E5%AE%A0%E7%89%A9%E7%94%A8%E5%93%81',
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(2);
    expect(body.items.map((x: { id: number }) => x.id)).toEqual([102, 103]);
    expect(body.items[0].category).toBe('3C数码');
    expect(body.items[0].categorySource).toBe('rule');
    expect(body.items[1].category).toBe('宠物用品');
    expect(body.items[1].categorySource).toBe('track');

    // Faceted counts MUST include ALL categories matching non-category filters (all 5 products!)
    const facetMap = new Map(body.categoryCounts.map((c: { name: string; count: number }) => [c.name, c.count]));
    expect(facetMap.get('汽摩配件')).toBe(1);
    expect(facetMap.get('3C数码')).toBe(1);
    expect(facetMap.get('宠物用品')).toBe(1);
    expect(facetMap.get('家居厨卫')).toBe(1);
    expect(facetMap.get('未分类')).toBe(1);

    // Non-category filter (platform=temu) narrows facets to Temu items only (101, 102, 105)
    const temuRes = await app.inject({
      method: 'GET',
      url: '/api/products?platform=temu&category=3C%E6%95%B0%E7%A0%81',
      headers: authHeaders,
    });
    expect(temuRes.statusCode).toBe(200);
    const temuBody = temuRes.json();
    expect(temuBody.total).toBe(1);
    const temuFacets = new Map(temuBody.categoryCounts.map((c: { name: string; count: number }) => [c.name, c.count]));
    expect(temuFacets.get('汽摩配件')).toBe(1);
    expect(temuFacets.get('3C数码')).toBe(1);
    expect(temuFacets.get('未分类')).toBe(1);
    expect(temuFacets.has('宠物用品')).toBe(false);
  });

  it('exports category-filtered CSV with UTF-8 BOM, 类目 column, and formula guard', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/products/export.csv?category=3C%E6%95%B0%E7%A0%81',
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const csv = res.body;
    expect(csv.startsWith('\ufeff')).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toContain('平台,站点,类目,商品ID');
    expect(lines).toHaveLength(2); // header + 1 row (product 102)
    expect(lines[1]).toContain('temu,US,3C数码,T102');
    // Formula neutralization on '=HYPERLINK(...)'
    expect(lines[1]).toContain("'=HYPERLINK");
  });

  it('supports POST /api/products/category (string & number IDs), detail fields, PATCH, and reset to auto', async () => {
    // Batch assign using string IDs + brand-new custom category -> auto-registers custom category
    const setRes = await app.inject({
      method: 'POST',
      url: '/api/products/category',
      headers: authHeaders,
      payload: { ids: ['101', 105], category: 'Q4黑马品' },
    });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json()).toMatchObject({
      ok: true,
      updated: 2,
      category: 'Q4黑马品',
    });
    expect(setRes.json().customCategories).toContain('Q4黑马品');

    // Product detail returns category, categorySource, categoryAuto, categoryManual on both detail & detail.product
    const detailRes = await app.inject({
      method: 'GET',
      url: '/api/products/101',
      headers: authHeaders,
    });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json();
    expect(detail.category).toBe('Q4黑马品');
    expect(detail.categorySource).toBe('manual');
    expect(detail.categoryAuto).toBe('汽摩配件');
    expect(detail.categoryManual).toBe('Q4黑马品');
    expect(detail.product.category).toBe('Q4黑马品');
    expect(detail.product.categoryManual).toBe('Q4黑马品');

    // PATCH /api/products/:id resets category to auto when category: null
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/products/101',
      headers: authHeaders,
      payload: { category: null },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().category).toBe('汽摩配件');
    expect(patchRes.json().categorySource).toBe('rule');
    expect(patchRes.json().categoryManual).toBeNull();

    // POST /api/products/category with "" resets product 105 back to 未分类
    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/products/category',
      headers: authHeaders,
      payload: { ids: ['105'], category: '' },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(mem.products[4]!.category).toBe('未分类');
    expect(mem.products[4]!.category_manual).toBeNull();
  });

  it('supports GET /api/categories and POST /api/categories add / rename / delete lifecycle', async () => {
    // Add custom category
    const addRes = await app.inject({
      method: 'POST',
      url: '/api/categories',
      headers: authHeaders,
      payload: { action: 'add', name: '独立站测款' },
    });
    expect(addRes.statusCode).toBe(200);
    expect(addRes.json().customCategories).toContain('独立站测款');

    // Reject comma in category name
    const badComma = await app.inject({
      method: 'POST',
      url: '/api/categories',
      headers: authHeaders,
      payload: { action: 'add', name: 'A,B' },
    });
    expect(badComma.statusCode).toBe(400);

    // Assign product 104 to 独立站测款, then rename to 重点测款
    await app.inject({
      method: 'POST',
      url: '/api/products/category',
      headers: authHeaders,
      payload: { ids: [104], category: '独立站测款' },
    });
    const renameRes = await app.inject({
      method: 'POST',
      url: '/api/categories',
      headers: authHeaders,
      payload: { action: 'rename', oldName: '独立站测款', newName: '重点测款' },
    });
    expect(renameRes.statusCode).toBe(200);
    expect(renameRes.json().customCategories).toContain('重点测款');
    expect(renameRes.json().customCategories).not.toContain('独立站测款');
    expect(mem.products[3]!.category).toBe('重点测款');
    expect(mem.products[3]!.category_manual).toBe('重点测款');

    // GET /api/categories reflects live counts + analytics stats
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/categories',
      headers: authHeaders,
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json();
    expect(listBody.customCategories).toContain('重点测款');
    expect(listBody.standardCategories).toContain('3C数码');
    expect(listBody.standardCategories).toContain('食品日用');
    expect(listBody.categories.find((c: { name: string }) => c.name === '重点测款')).toMatchObject({
      name: '重点测款',
      count: 1,
      isCustom: true,
      avgPriceUsd: 18,
      avgScore: 75,
      totalSales7d: 120,
      newCount: 1,
    });

    // POST /api/categories/reclassify preserves manual overrides (product 104 stays 重点测款) while recomputing non-manual rows
    mem.products[0]!.category = '未分类';
    mem.products[0]!.category_source = 'uncategorized';
    const reclassifyRes = await app.inject({
      method: 'POST',
      url: '/api/categories/reclassify',
      headers: authHeaders,
    });
    expect(reclassifyRes.statusCode).toBe(200);
    expect(reclassifyRes.json()).toMatchObject({
      ok: true,
      productsUpdated: 1,
    });
    expect(mem.products[0]!.category).toBe('汽摩配件');
    expect(mem.products[3]!.category).toBe('重点测款');
    expect(mem.products[3]!.category_manual).toBe('重点测款');

    // Delete 重点测款 -> product 104 reverts to auto (家居厨卫 via category_path)
    const delRes = await app.inject({
      method: 'POST',
      url: '/api/categories',
      headers: authHeaders,
      payload: { action: 'delete', name: '重点测款' },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().customCategories).not.toContain('重点测款');
    expect(mem.products[3]!.category_manual).toBeNull();
    expect(mem.products[3]!.category).toBe('家居厨卫');
    expect(mem.products[3]!.category_source).toBe('path');

    // Reject deleting or renaming built-in categories
    const delBuiltin = await app.inject({
      method: 'POST',
      url: '/api/categories',
      headers: authHeaders,
      payload: { action: 'delete', name: '3C数码' },
    });
    expect(delBuiltin.statusCode).toBe(400);
  });

  it('sorts 未分类 last in buildSortedCategoryCounts', () => {
    const counts = buildSortedCategoryCounts(
      new Map([
        ['未分类', 99],
        ['家居厨卫', 3],
        ['3C数码', 10],
      ]),
      ['自定义空类'],
    );
    expect(counts.map((c) => c.name)).toEqual(['3C数码', '家居厨卫', '自定义空类', '未分类']);
    expect(counts[2]!.isCustom).toBe(true);
  });
});
