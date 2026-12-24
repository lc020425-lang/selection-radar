import type {
  DiscoveredShop,
  Platform,
  RunStatus,
  SellerType,
  ShopCategoryCount,
  ShopListResponse,
  ShopPreviewItem,
  ShopSummary,
} from '@radar/contracts';
import type { Db } from '../db';
import { excludedShopProductSql } from './shopIsolation';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const num = (v: unknown): number | null => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
const int = (v: unknown): number => (v != null && Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);

const TRACKED_SHOPS_SQL = `
  SELECT
    t.id AS track_id,
    t.platform,
    t.site,
    t.name,
    t.shop_tag,
    t.exclude_from_discover,
    t.shop_key,
    t.url,
    t.enabled,
    t.interval_hours,
    lr.status AS last_run_status,
    GREATEST(lr.finished_at, agg.max_seen_at) AS last_synced_at,
    COALESCE(agg.product_count, 0)::int AS product_count,
    COALESCE(agg.new_count_7d, 0)::int AS new_count_7d,
    COALESCE(agg.total_sales_7d, 0)::bigint AS total_sales_7d,
    COALESCE(agg.total_sold, 0)::bigint AS total_sold,
    agg.avg_price_usd,
    agg.min_price_usd,
    agg.max_price_usd,
    agg.avg_rating,
    COALESCE(agg.preview_items, '[]'::jsonb) AS preview_items,
    COALESCE(agg.top_categories, '[]'::jsonb) AS top_categories
  FROM tracks t
  LEFT JOIN LATERAL (
    SELECT r.status, r.finished_at
    FROM runs r
    WHERE r.track_id = t.id
    ORDER BY r.leased_at DESC
    LIMIT 1
  ) lr ON TRUE
  LEFT JOIN LATERAL (
    WITH matched AS MATERIALIZED (
      SELECT p.id, p.title, p.title_zh, p.image, p.price_usd, p.sales_7d, p.sold_total,
             p.rating, p.score, p.is_new, p.first_seen_at, p.last_seen_at, p.category
      FROM products p
      WHERE p.platform = t.platform AND p.site = t.site
        AND (
          EXISTS (SELECT 1 FROM run_ranks rr WHERE rr.product_id = p.id AND rr.track_id = t.id)
          OR (t.shop_key IS NOT NULL AND p.shop_id IS NOT NULL AND p.shop_id <> '' AND lower(p.shop_id) = lower(t.shop_key))
          OR (p.shop_name IS NOT NULL AND btrim(p.shop_name) <> '' AND lower(btrim(p.shop_name)) = lower(btrim(t.name)))
        )
    ),
    stats AS (
      SELECT
        count(*)::int AS product_count,
        count(*) FILTER (WHERE is_new OR first_seen_at >= now() - interval '7 days')::int AS new_count_7d,
        COALESCE(sum(sales_7d), 0)::bigint AS total_sales_7d,
        COALESCE(sum(sold_total), 0)::bigint AS total_sold,
        round(avg(price_usd)::numeric, 2)::float8 AS avg_price_usd,
        min(price_usd)::float8 AS min_price_usd,
        max(price_usd)::float8 AS max_price_usd,
        round(avg(rating)::numeric, 2)::float8 AS avg_rating,
        max(last_seen_at) AS max_seen_at
      FROM matched
    ),
    top_preview AS (
      SELECT id, title, title_zh, image, price_usd, sales_7d, is_new, first_seen_at
      FROM matched
      ORDER BY COALESCE(sales_7d, 0) DESC, score DESC, id DESC
      LIMIT 4
    ),
    top_cats AS (
      SELECT category AS name, count(*)::int AS count
      FROM matched
      WHERE category IS NOT NULL AND btrim(category) <> ''
      GROUP BY category
      ORDER BY (category = '未分类') ASC, count(*) DESC, category ASC
      LIMIT 3
    )
    SELECT
      s.*,
      COALESCE(
        (SELECT jsonb_agg(
          jsonb_build_object(
            'id', sp.id,
            'title', COALESCE(sp.title_zh, sp.title),
            'image', sp.image,
            'priceUsd', sp.price_usd,
            'sales7d', sp.sales_7d,
            'isNew', (sp.is_new OR sp.first_seen_at >= now() - interval '7 days')
          )
        ) FROM top_preview sp),
        '[]'::jsonb
      ) AS preview_items,
      COALESCE(
        (SELECT jsonb_agg(jsonb_build_object('name', tc.name, 'count', tc.count)) FROM top_cats tc),
        '[]'::jsonb
      ) AS top_categories
    FROM stats s
  ) agg ON TRUE
  WHERE t.kind = 'shop' AND t.archived_at IS NULL
  ORDER BY t.enabled DESC, COALESCE(agg.total_sales_7d, 0) DESC, COALESCE(agg.product_count, 0) DESC, t.id DESC
`;

const DISCOVERED_SHOPS_SQL = `
  WITH grouped AS (
    SELECT
      p.platform,
      p.site,
      lower(btrim(p.shop_name)) AS shop_key_norm,
      max(p.shop_id) AS shop_id,
      max(btrim(p.shop_name)) AS shop_name,
      max(p.seller_type) AS seller_type,
      count(*)::int AS product_count,
      COALESCE(sum(p.sales_7d), 0)::bigint AS total_sales_7d,
      round(avg(p.price_usd)::numeric, 2)::float8 AS avg_price_usd,
      round(avg(p.rating)::numeric, 2)::float8 AS avg_rating,
      max(p.last_seen_at) AS last_seen_at
    FROM products p
    WHERE p.shop_name IS NOT NULL
      AND btrim(p.shop_name) <> ''
      AND p.seller_type IS DISTINCT FROM 'platform'
      AND lower(btrim(p.shop_name)) NOT IN ('walmart', 'walmart.com')
      AND NOT (${excludedShopProductSql('p')})
    GROUP BY p.platform, p.site, lower(btrim(p.shop_name))
    ORDER BY count(*) DESC, COALESCE(sum(p.sales_7d), 0) DESC, max(p.last_seen_at) DESC
    LIMIT $1
  )
  SELECT
    g.platform,
    g.site,
    g.shop_id,
    g.shop_name,
    g.seller_type,
    g.product_count,
    g.total_sales_7d,
    g.avg_price_usd,
    g.avg_rating,
    g.last_seen_at,
    (
      SELECT st.id FROM tracks st
      WHERE st.kind = 'shop' AND st.archived_at IS NULL
        AND st.platform = g.platform AND st.site = g.site
        AND (
          (g.shop_id IS NOT NULL AND st.shop_key IS NOT NULL AND lower(st.shop_key) = lower(g.shop_id))
          OR lower(btrim(st.name)) = g.shop_key_norm
        )
      ORDER BY st.id LIMIT 1
    ) AS tracked_track_id,
    COALESCE(cats.top_categories, '[]'::jsonb) AS top_categories
  FROM grouped g
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_object('name', c.name, 'count', c.count)) AS top_categories
    FROM (
      SELECT p.category AS name, count(*)::int AS count
      FROM products p
      WHERE p.platform = g.platform
        AND p.site = g.site
        AND p.shop_name IS NOT NULL
        AND btrim(p.shop_name) <> ''
        AND lower(btrim(p.shop_name)) = g.shop_key_norm
      GROUP BY p.category
      ORDER BY (p.category = '未分类') ASC, count(*) DESC, p.category ASC
      LIMIT 3
    ) c
  ) cats ON TRUE
`;

function mapTopCategories(raw: unknown): ShopCategoryCount[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Row[])
    .filter((x) => x && typeof x.name === 'string' && x.name.trim())
    .map((x) => ({
      name: String(x.name),
      count: int(x.count),
    }));
}

function mapTrackedShop(r: Row): ShopSummary {
  const rawPreview = Array.isArray(r.preview_items) ? (r.preview_items as Row[]) : [];
  const previewItems: ShopPreviewItem[] = rawPreview.map((x) => ({
    id: Number(x.id),
    title: String(x.title ?? ''),
    image: x.image ? String(x.image) : null,
    priceUsd: num(x.priceUsd),
    sales7d: num(x.sales7d),
    isNew: Boolean(x.isNew),
  }));

  return {
    trackId: Number(r.track_id),
    platform: r.platform as Platform,
    site: String(r.site).trim(),
    name: String(r.name),
    shopTag: r.shop_tag ? String(r.shop_tag) : null,
    excludeFromDiscover: Boolean(r.exclude_from_discover),
    shopKey: r.shop_key ? String(r.shop_key) : null,
    url: String(r.url),
    enabled: Boolean(r.enabled),
    intervalHours: Number(r.interval_hours),
    productCount: int(r.product_count),
    newCount7d: int(r.new_count_7d),
    totalSales7d: int(r.total_sales_7d),
    totalSold: int(r.total_sold),
    avgPriceUsd: num(r.avg_price_usd),
    minPriceUsd: num(r.min_price_usd),
    maxPriceUsd: num(r.max_price_usd),
    avgRating: num(r.avg_rating),
    lastSyncedAt: r.last_synced_at ? new Date(r.last_synced_at).toISOString() : null,
    lastRunStatus: (r.last_run_status as RunStatus | null) ?? null,
    previewItems,
    topCategories: mapTopCategories(r.top_categories),
  };
}

function mapDiscoveredShop(r: Row): DiscoveredShop {
  return {
    platform: r.platform as Platform,
    site: String(r.site).trim(),
    shopId: r.shop_id ? String(r.shop_id) : null,
    shopName: String(r.shop_name),
    sellerType: (r.seller_type as SellerType | null) ?? null,
    productCount: int(r.product_count),
    totalSales7d: int(r.total_sales_7d),
    avgPriceUsd: num(r.avg_price_usd),
    avgRating: num(r.avg_rating),
    lastSeenAt: new Date(r.last_seen_at).toISOString(),
    trackedTrackId: r.tracked_track_id != null ? Number(r.tracked_track_id) : null,
    topCategories: mapTopCategories(r.top_categories),
  };
}

export async function listShops(db: Db, discoveredLimit = 36): Promise<ShopListResponse> {
  const [trackedRes, discoveredRes] = await Promise.all([
    db.query<Row>(TRACKED_SHOPS_SQL),
    db.query<Row>(DISCOVERED_SHOPS_SQL, [discoveredLimit]),
  ]);

  return {
    tracked: trackedRes.rows.map(mapTrackedShop),
    discovered: discoveredRes.rows.map(mapDiscoveredShop),
  };
}
