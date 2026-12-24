import type {
  CategorySource,
  DailyPoint,
  ObservationRow,
  ProductDetail,
  ProductListResponse,
  ProductNote,
  ProductNoteUpdate,
  ProductRow,
  ProductView,
  RankPoint,
  Settings,
  TitleState,
} from '@radar/contracts';
import { buildShopVerificationUrl, productListQuerySchema } from '@radar/contracts';
import {
  UNCATEGORIZED,
  buildAllCategories,
  parseCategoryFilter,
  resolveProductCategory,
  usdToCny,
} from '@radar/domain';
import type { z } from 'zod';
import type { Db, Queryable } from '../db';
import { isTargetPaused, policy } from '../config';
import { forbidden } from '../http';
import { buildSortedCategoryCounts, loadCustomCategories, setProductsCategory } from './categories';
import { excludedShopProductSql } from './shopIsolation';

type ListQuery = z.output<typeof productListQuerySchema>;

const CROSS_BORDER_EXPR = `(
  COALESCE((p.ext->>'international')::boolean, FALSE)
  OR 'Compra Internacional' = ANY(p.badges)
  OR EXISTS (
    SELECT 1 FROM run_ranks rr
    JOIN tracks tr ON tr.id = rr.track_id
    WHERE rr.product_id = p.id
      AND (tr.url ILIKE '%cbt=1%' OR tr.url ILIKE '%ShippingOrigin_10215069%')
  )
)`;

const SELECT_ROW = `
  p.id, p.platform, p.site, p.external_id, p.title, p.title_zh, p.title_zh_source, p.title_retry_at = 'infinity' AS title_review,
  p.url, p.image, p.currency, p.price, p.price_usd, p.list_price, p.sold_total, p.sold_precision, p.sold_capped,
  p.sales_7d, p.sales_7d_basis, p.sales_7d_precision, p.sales_growth_7d, p.reviews, p.reviews_7d, p.rating,
  p.best_rank, p.best_natural_rank, p.rank_track_id, t.name AS rank_track_name, t.category_group AS rank_track_category_group,
  p.rank_interval_days, p.rank_delta_7d, p.rank_new_entry, p.in_top, p.is_new, ${CROSS_BORDER_EXPR} AS is_cross_border,
  p.listed_at, p.first_seen_at, p.last_seen_at, p.seller_type, p.shop_id, p.shop_name, p.score,
  ${excludedShopProductSql('p')} AS is_excluded_shop,
  p.category, p.category_source, p.category_manual, p.category_path, ap.category_std AS ai_category_std,
  n.watch, COALESCE(n.tags, '{}') AS tags`;

const FROM_WITH_USER = (userParam: string) => `
  FROM products p
  LEFT JOIN product_notes n ON n.product_id = p.id AND n.user_id = ${userParam}
  LEFT JOIN tracks t ON t.id = p.rank_track_id
  LEFT JOIN product_ai_profiles ap ON ap.product_id = p.id`;

const VALID_CATEGORY_SOURCES = new Set<CategorySource>(['manual', 'ai', 'track', 'path', 'rule', 'uncategorized']);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function titleState(r: Row): TitleState {
  if (r.title_zh_source === 'manual') return 'manual';
  if (r.title_zh_source === 'source') return 'source';
  if (r.title_zh) return 'translated';
  return r.title_review ? 'review' : 'pending';
}

export function mapRow(r: Row): ProductRow {
  const site = String(r.site).trim();
  const shopId = r.shop_id != null && String(r.shop_id).trim() !== '' ? String(r.shop_id).trim() : null;
  const shopName = r.shop_name != null && String(r.shop_name).trim() !== '' ? String(r.shop_name).trim() : null;
  const resolved = resolveProductCategory({
    manual: r.category_manual,
    aiCategoryStd: r.ai_category_std,
    trackCategoryGroup: r.rank_track_category_group,
    trackName: r.rank_track_name,
    categoryPath: r.category_path,
    title: r.title,
  });
  const storedCat = r.category != null && String(r.category).trim() !== '' ? String(r.category).trim() : null;
  const storedSrc =
    typeof r.category_source === 'string' && VALID_CATEGORY_SOURCES.has(r.category_source as CategorySource)
      ? (r.category_source as CategorySource)
      : null;
  const category = storedCat ?? resolved.category;
  const categorySource: CategorySource = storedCat && storedSrc ? storedSrc : resolved.categorySource;
  const categoryAuto =
    categorySource !== 'manual' && storedCat ? storedCat : resolved.categoryAuto;
  return {
    id: r.id,
    platform: r.platform,
    site,
    externalId: r.external_id,
    title: r.title_zh ?? r.title,
    titleOriginal: r.title,
    titleState: titleState(r),
    url: r.url,
    image: r.image,
    currency: r.currency ? String(r.currency).trim() : null,
    price: r.price,
    priceUsd: r.price_usd,
    listPrice: r.list_price,
    sold: r.sold_total != null ? { total: r.sold_total, precision: r.sold_precision, capped: r.sold_capped } : null,
    sales7d:
      r.sales_7d != null ? { value: r.sales_7d, basis: r.sales_7d_basis, precision: r.sales_7d_precision } : null,
    salesGrowth7d: r.sales_growth_7d,
    reviews: r.reviews,
    reviews7d: r.reviews_7d != null ? Math.round(r.reviews_7d) : null,
    rating: r.rating,
    rank:
      r.best_rank != null && r.rank_track_id != null
        ? {
            best: r.best_rank,
            natural: r.best_natural_rank,
            trackId: r.rank_track_id,
            trackName: r.rank_track_name ?? '',
            delta7d: r.rank_delta_7d,
            intervalDays: r.rank_interval_days,
            newEntry: r.rank_new_entry,
          }
        : null,
    inTop: r.in_top,
    isNew: r.is_new,
    isCrossBorder: Boolean(r.is_cross_border),
    listedAt: r.listed_at ? new Date(r.listed_at).toISOString() : null,
    firstSeenAt: new Date(r.first_seen_at).toISOString(),
    lastSeenAt: new Date(r.last_seen_at).toISOString(),
    sellerType: r.seller_type,
    shopId,
    shopName,
    shopUrl: buildShopVerificationUrl(r.platform, site, shopId, shopName, r.seller_type),
    excludedFromDiscover: Boolean(r.is_excluded_shop),
    category,
    categorySource,
    categoryAuto,
    categoryPath: r.category_path ?? null,
    score: r.score,
    watch: r.watch,
    tags: r.tags ?? [],
  };
}

const SORTS: Record<ListQuery['sort'], string> = {
  score: 'p.score',
  sales7d: 'p.sales_7d',
  rankDelta: 'p.rank_delta_7d',
  rank: 'p.best_rank',
  newest: 'COALESCE(p.listed_at, p.first_seen_at)',
  reviews: 'p.reviews',
  price: 'p.price_usd',
  rating: 'p.rating',
  lastSeen: 'p.last_seen_at',
};

function viewConditions(settings: Settings): Record<ProductView, string> {
  // 阈值来自已校验的设置（数字），直接内联，避免未使用的参数导致类型推断失败
  const ratingMax = Number(settings.painRatingMax);
  const minReviews = Math.trunc(Number(settings.painMinReviews));
  return {
    all: 'TRUE',
    surging: 'p.rank_delta_7d > 0',
    new: 'p.is_new',
    pain: `p.rating <= ${ratingMax} AND p.reviews >= ${minReviews}`,
    watch: `n.watch IN ('starred', 'candidate')`,
  };
}

function buildProductFilterQuery(userId: number, query: ListQuery, settings: Settings) {
  const params: unknown[] = [userId];
  const where: string[] = [];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    where.push(sql.replaceAll('?', `$${params.length}`));
  };
  if (query.platform) add('p.platform = ?', query.platform);
  if (query.site) add('p.site = ?', query.site);
  if (query.trackId != null) {
    add(
      `(EXISTS (SELECT 1 FROM run_ranks rr WHERE rr.product_id = p.id AND rr.track_id = ?)
        OR EXISTS (
          SELECT 1 FROM tracks st
          WHERE st.id = ? AND st.kind = 'shop' AND st.platform = p.platform AND st.site = p.site
            AND ((st.shop_key IS NOT NULL AND lower(p.shop_id) = lower(st.shop_key)) OR lower(btrim(p.shop_name)) = lower(btrim(st.name)))
        ))`,
      query.trackId,
    );
  }
  if (query.shopName) add('lower(btrim(p.shop_name)) = lower(btrim(?))', query.shopName);
  if (query.q) {
    const q = query.q.trim();
    add(
      `(p.title ILIKE ? OR p.title_zh ILIKE ? OR p.shop_name ILIKE ? OR p.external_id = ${'$'}${params.length + 2})`,
      `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`,
    );
    params.push(q);
  }
  if (query.priceMinUsd != null) add('p.price_usd >= ?', query.priceMinUsd);
  if (query.priceMaxUsd != null) add('p.price_usd <= ?', query.priceMaxUsd);
  if (query.ratingMax != null) add('p.rating <= ?', query.ratingMax);
  if (query.reviewsMax != null) add('p.reviews <= ?', query.reviewsMax);
  if (query.excludePlatformSeller) where.push(`p.seller_type IS DISTINCT FROM 'platform'`);
  if (query.crossBorderOnly) where.push(CROSS_BORDER_EXPR);
  if (!query.includeIgnored && query.view !== 'watch') where.push(`n.watch IS DISTINCT FROM 'ignored'`);
  // 归属于「不进入选品库」店铺（如自营/福建等）的商品默认与选品库隔离；仅在指定具体店铺 trackId 或显式开启 includeExcludedShops 时放行
  if (!query.includeExcludedShops && query.trackId == null) {
    where.push(`NOT (${excludedShopProductSql('p')})`);
  }

  const views = viewConditions(settings);
  const nonCatWhere = where.length ? where.join(' AND ') : 'TRUE';
  const nonCatParams = [...params];

  const selectedCategories = parseCategoryFilter(query.category);
  if (selectedCategories.length > 0) {
    params.push(selectedCategories);
    where.push(`p.category = ANY($${params.length}::text[])`);
  }
  const baseWhere = where.length ? where.join(' AND ') : 'TRUE';
  const fromClause = FROM_WITH_USER('$1');
  const dir = query.order === 'asc' ? 'ASC' : 'DESC';

  return { params, nonCatParams, baseWhere, nonCatWhere, fromClause, views, dir };
}

export async function listProducts(db: Db, userId: number, query: ListQuery, settings: Settings): Promise<ProductListResponse> {
  const { params, nonCatParams, baseWhere, nonCatWhere, fromClause, views, dir } = buildProductFilterQuery(userId, query, settings);

  const countSql = `SELECT
      count(*) FILTER (WHERE ${views.all})::int AS all,
      count(*) FILTER (WHERE ${views.surging})::int AS surging,
      count(*) FILTER (WHERE ${views.new})::int AS new,
      count(*) FILTER (WHERE ${views.pain})::int AS pain,
      count(*) FILTER (WHERE ${views.watch})::int AS watch
    ${fromClause} WHERE ${baseWhere}`;

  const facetSql = `SELECT
      p.category AS cat,
      count(*)::int AS n
    ${fromClause}
    WHERE ${nonCatWhere} AND ${views[query.view]}
    GROUP BY p.category`;

  const offset = (query.page - 1) * query.pageSize;
  const listParams = [...params, query.pageSize, offset];
  const listSql = `SELECT ${SELECT_ROW} ${fromClause}
    WHERE ${baseWhere} AND ${views[query.view]}
    ORDER BY ${SORTS[query.sort]} ${dir} NULLS LAST, p.id DESC
    LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`;

  const [countsRes, facetRes, listRes, customCategories] = await Promise.all([
    db.query(countSql, params),
    db.query<{ cat: string; n: number }>(facetSql, nonCatParams),
    db.query(listSql, listParams),
    loadCustomCategories(db),
  ]);

  const counts = countsRes.rows[0] as Record<ProductView, number>;
  const countMap = new Map<string, number>();
  for (const r of facetRes.rows) {
    const cat = (r.cat ?? '').trim() || UNCATEGORIZED;
    countMap.set(cat, (countMap.get(cat) ?? 0) + (Number(r.n) || 0));
  }

  return {
    items: listRes.rows.map(mapRow),
    total: counts[query.view],
    page: query.page,
    pageSize: query.pageSize,
    counts,
    categoryCounts: buildSortedCategoryCounts(countMap, customCategories),
    allCategories: buildAllCategories(customCategories),
    customCategories,
  };
}

function mapNote(r: Row | undefined): ProductNote {
  return {
    watch: r?.watch ?? null,
    note: r?.note ?? null,
    tags: r?.tags ?? [],
    supplyCostCny: r?.supply_cost_cny ?? null,
    shippingCostCny: r?.shipping_cost_cny ?? null,
    feeRate: r?.fee_rate ?? null,
    updatedAt: r?.updated_at ? new Date(r.updated_at).toISOString() : null,
  };
}

export const DEFAULT_FEE_RATE = 0.15;

export function marginRate(priceCny: number | null, note: ProductNote): number | null {
  if (priceCny == null || priceCny <= 0 || note.supplyCostCny == null) return null;
  const fee = note.feeRate ?? DEFAULT_FEE_RATE;
  const m = (priceCny * (1 - fee) - note.supplyCostCny - (note.shippingCostCny ?? 0)) / priceCny;
  return Math.round(m * 10_000) / 10_000;
}

export async function getProductDetail(
  db: Db,
  userId: number,
  id: number,
  rates: ReadonlyMap<string, number>,
): Promise<ProductDetail | null> {
  const { rows } = await db.query(
    `SELECT ${SELECT_ROW}, p.badges, p.ext, p.stock, p.recent_sold ${FROM_WITH_USER('$2')} WHERE p.id = $1`,
    [id, userId],
  );
  const r = rows[0];
  if (!r) return null;
  const paused = isTargetPaused(policy(db), r.platform, r.site);
  const [noteRes, dailyRes, rankRes, obsRes] = await Promise.all([
    db.query('SELECT * FROM product_notes WHERE user_id = $1 AND product_id = $2', [userId, id]),
    db.query(
      `SELECT day, sold_total, daily_sold, daily_precision, interpolated, reviews, daily_reviews, rating, price_usd
       FROM product_daily WHERE product_id = $1 AND day >=
         (CASE WHEN $2::boolean THEN (SELECT max(day) FROM product_daily WHERE product_id=$1)
               ELSE current_date END) - 90 ORDER BY day`,
      [id, paused],
    ),
    db.query(
      paused ? `WITH successful AS (
         SELECT DISTINCT ON (rr.rank_date,rr.track_id)
                rr.rank_date AS day,rr.track_id,t.name AS track_name,rr.rank,rr.natural_rank
         FROM run_ranks rr JOIN tracks t ON t.id=rr.track_id JOIN runs sr ON sr.id=rr.run_id
         WHERE rr.product_id=$1 AND sr.status='succeeded'
         ORDER BY rr.rank_date,rr.track_id,sr.finished_at DESC NULLS LAST,sr.leased_at DESC,sr.id DESC
       )
       SELECT * FROM successful WHERE day >= (SELECT max(day)-90 FROM successful) ORDER BY day,track_id` :
      `SELECT rr.rank_date AS day, rr.track_id, t.name AS track_name, min(rr.rank) AS rank, min(rr.natural_rank) AS natural_rank
       FROM run_ranks rr JOIN tracks t ON t.id = rr.track_id
       WHERE rr.product_id = $1 AND rr.rank_date >= current_date - 90
       GROUP BY rr.rank_date, rr.track_id, t.name ORDER BY rr.rank_date`,
      [id],
    ),
    db.query(
      `SELECT observed_at, source, depth, run_id, page, idx, sponsored, price, currency, sold, sold_precision, sold_raw,
              reviews, rating, page_url
       FROM observations WHERE product_id = $1 ORDER BY observed_at DESC LIMIT 50`,
      [id],
    ),
  ]);
  const note = mapNote(noteRes.rows[0]);
  const base = mapRow(r);
  const priceCny = usdToCny(base.priceUsd, rates);
  const daily: DailyPoint[] = dailyRes.rows.map((d) => ({
    day: d.day,
    soldTotal: d.sold_total,
    dailySold: d.daily_sold,
    dailyPrecision: d.daily_sold == null ? null : d.interpolated ? 'interpolated' : d.daily_precision,
    reviews: d.reviews,
    dailyReviews: d.daily_reviews,
    rating: d.rating,
    priceUsd: d.price_usd,
  }));
  const ranks: RankPoint[] = rankRes.rows.map((x) => ({
    day: x.day,
    trackId: x.track_id,
    trackName: x.track_name,
    rank: x.rank,
    naturalRank: x.natural_rank,
  }));
  const observations: ObservationRow[] = obsRes.rows.map((o) => ({
    observedAt: new Date(o.observed_at).toISOString(),
    source: o.source,
    depth: o.depth,
    runId: o.run_id,
    page: o.page,
    index: o.idx,
    sponsored: o.sponsored,
    price: o.price,
    currency: o.currency ? String(o.currency).trim() : null,
    sold: o.sold,
    soldPrecision: o.sold_precision,
    soldRaw: o.sold_raw,
    reviews: o.reviews,
    rating: o.rating,
    pageUrl: o.page_url,
  }));
  const categoryManual = r.category_manual != null && String(r.category_manual).trim() !== '' ? String(r.category_manual).trim() : null;
  return {
    product: {
      ...base,
      categoryPath: r.category_path ?? null,
      categoryManual,
      badges: r.badges ?? [],
      ext: r.ext ?? {},
      stock: r.stock,
      priceCny,
      recentSold: r.recent_sold ? { value: r.recent_sold.value, precision: r.recent_sold.precision, days: r.recent_sold.days } : null,
    },
    category: base.category,
    categorySource: base.categorySource,
    categoryAuto: base.categoryAuto ?? null,
    categoryManual,
    note,
    marginRate: marginRate(priceCny, note),
    daily,
    ranks,
    observations,
  };
}

export async function updateProductNote(
  db: Db,
  userId: number,
  isAdmin: boolean,
  id: number,
  update: ProductNoteUpdate,
): Promise<boolean> {
  const exists = await db.query('SELECT 1 FROM products WHERE id = $1', [id]);
  if (!exists.rowCount) return false;
  const fields: Array<[string, unknown]> = [];
  if (update.watch !== undefined) fields.push(['watch', update.watch]);
  if (update.note !== undefined) fields.push(['note', update.note]);
  if (update.tags !== undefined) fields.push(['tags', update.tags]);
  if (update.supplyCostCny !== undefined) fields.push(['supply_cost_cny', update.supplyCostCny]);
  if (update.shippingCostCny !== undefined) fields.push(['shipping_cost_cny', update.shippingCostCny]);
  if (update.feeRate !== undefined) fields.push(['fee_rate', update.feeRate]);
  if (fields.length) {
    const cols = fields.map(([c]) => c);
    const placeholders = fields.map((_, i) => `$${i + 3}`);
    await db.query(
      `INSERT INTO product_notes (user_id, product_id, ${cols.join(', ')}, updated_at) VALUES ($1, $2, ${placeholders.join(', ')}, now())
       ON CONFLICT (user_id, product_id) DO UPDATE SET ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, updated_at = now()`,
      [userId, id, ...fields.map(([, v]) => v)],
    );
  }
  if (update.titleZh !== undefined) {
    if (!isAdmin) throw forbidden('仅管理员可修改全库共享中文标题');
    if (update.titleZh === null) {
      await db.query(
        `UPDATE products SET title_zh = NULL, title_zh_source = NULL, title_retry_at = now(), title_attempts = 0
         WHERE id = $1 AND title_zh_source = 'manual'`,
        [id],
      );
    } else {
      await db.query(`UPDATE products SET title_zh = $2, title_zh_source = 'manual' WHERE id = $1`, [id, update.titleZh.trim()]);
    }
  }
  if (update.category !== undefined) {
    await setProductsCategory(db, [id], update.category);
  }
  return true;
}

export async function batchWatch(db: Queryable, userId: number, ids: number[], watch: string | null): Promise<number> {
  const { rowCount } = await db.query(
    `INSERT INTO product_notes (user_id, product_id, watch, updated_at)
     SELECT $1, id, $3, now() FROM products WHERE id = ANY($2::bigint[])
     ON CONFLICT (user_id, product_id) DO UPDATE SET watch = EXCLUDED.watch, updated_at = now()`,
    [userId, ids, watch],
  );
  return rowCount ?? 0;
}

function csvCell(v: unknown): string {
  if (v == null) return '';
  let s = String(v);
  if (typeof v === 'string' && (/^[=+@\t\r]/.test(s) || /^-[^0-9.]/.test(s))) {
    s = `'${s}`;
  }
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const EXPORT_CSV_LIMIT = 10_000;

export async function exportProductsCsv(db: Db, userId: number, query: ListQuery, settings: Settings): Promise<string> {
  const { params, baseWhere, fromClause, views, dir } = buildProductFilterQuery(userId, query, settings);
  const exportParams = [...params, EXPORT_CSV_LIMIT];
  const exportSql = `SELECT ${SELECT_ROW} ${fromClause}
    WHERE ${baseWhere} AND ${views[query.view]}
    ORDER BY ${SORTS[query.sort]} ${dir} NULLS LAST, p.id DESC
    LIMIT $${exportParams.length}`;
  const { rows: rawRows } = await db.query(exportSql, exportParams);
  const rows = rawRows.map(mapRow);
  const header = ['平台', '站点', '类目', '商品ID', '中文标题', '原标题', '价格', '币种', '美元价', '累计销量', '销量精度', '近7天销量', '销量依据',
    '评论数', '评分', '最佳排名', '排名任务', '7天排名变化', '是否新品', '潜力分', '卖家类型', '店铺', '关注', '链接', '最后采集'];
  const lines = rows.map((r) =>
    [r.platform, r.site, r.category, r.externalId, r.title, r.titleOriginal, r.price, r.currency, r.priceUsd, r.sold?.total, r.sold?.precision,
      r.sales7d?.value, r.sales7d?.basis, r.reviews, r.rating, r.rank?.best, r.rank?.trackName, r.rank?.delta7d, r.isNew ? '是' : '',
      r.score, r.sellerType, r.shopName, r.watch, r.url, r.lastSeenAt].map(csvCell).join(','),
  );
  return `\ufeff${[header.join(','), ...lines].join('\r\n')}`;
}
