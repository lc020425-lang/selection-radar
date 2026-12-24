import type { IngestResult, Observation, ObservationBatch } from '@radar/contracts';
import { resolveProductCategory, toUsd } from '@radar/domain';
import type { Db, Tx } from '../db';
import { withTx } from '../db';
import { ensureActiveMarket, lockLegacyRun } from '../collectionPolicy';
import { conflict } from '../http';
import { chineseTitleFromSource, isGenericTitle } from './titles';

export interface IngestContext {
  nodeId: number;
  rates: ReadonlyMap<string, number>;
  timeZone: string;
  passiveEnabled: boolean;
  now?: Date;
}

interface ActiveRun {
  id: string;
  platform: string;
  site: string;
  target_count: number;
  node_id: number | null;
  track_kind: string | null;
  track_shop_key: string | null;
  track_name: string | null;
  track_category_group: string | null;
}

const MAX_CLOCK_SKEW_MS = 60 * 60 * 1000;

/** 批次内同一商品只保留一条：位置取最靠前的，其余字段以后出现的非空值为准。 */
function dedupe(items: Observation[]): Observation[] {
  const map = new Map<string, Observation>();
  for (const item of items) {
    const prev = map.get(item.externalId);
    if (!prev) {
      map.set(item.externalId, item);
      continue;
    }
    const pick = <K extends keyof Observation>(k: K) => (item[k] ?? prev[k]) as Observation[K];
    const position =
      prev.position && item.position
        ? prev.position.page < item.position.page ||
          (prev.position.page === item.position.page && prev.position.index <= item.position.index)
          ? prev.position
          : item.position
        : (prev.position ?? item.position);
    map.set(item.externalId, {
      ...prev,
      title: isGenericTitle(item.title) ? prev.title : item.title,
      url: pick('url'),
      image: pick('image'),
      price: pick('price'),
      listPrice: pick('listPrice'),
      sold: pick('sold'),
      recentSold: pick('recentSold'),
      reviews: pick('reviews'),
      rating: pick('rating'),
      stock: pick('stock'),
      listedAt: pick('listedAt'),
      shop: pick('shop'),
      categoryPath: pick('categoryPath'),
      sponsored: prev.sponsored || item.sponsored,
      depth: prev.depth === 'detail' || item.depth === 'detail' ? 'detail' : 'list',
      badges: item.badges.length ? item.badges : prev.badges,
      ext: { ...prev.ext, ...item.ext },
      position,
    });
  }
  return [...map.values()];
}

async function loadActiveRun(tx: Tx, runId: string, nodeId: number): Promise<ActiveRun | null> {
  const { rows } = await tx.query<ActiveRun>(
    `SELECT r.id, r.platform, r.site, r.target_count, r.node_id,
            t.kind AS track_kind, t.shop_key AS track_shop_key, t.name AS track_name,
            t.category_group AS track_category_group
     FROM runs r
     LEFT JOIN tracks t ON t.id = r.track_id
     WHERE r.id = $1 AND ($2 <= 0 OR r.node_id = $2) AND r.status = 'leased'
     FOR UPDATE OF r`,
    [runId, nodeId],
  );
  return rows[0] ?? null;
}

async function upsertProduct(
  tx: Tx,
  batch: ObservationBatch,
  o: Observation,
  observedAt: Date,
  priceUsd: number | null,
  run: ActiveRun | null,
): Promise<number> {
  const generic = isGenericTitle(o.title);
  const zh = generic ? null : chineseTitleFromSource(o.title);
  const resolvedCat = resolveProductCategory({
    trackCategoryGroup: run?.track_category_group ?? null,
    trackName: run?.track_kind === 'list' ? (run?.track_name ?? null) : null,
    categoryPath: o.categoryPath,
    title: o.title,
  });
  const { rows } = await tx.query<{ id: number }>(
    `INSERT INTO products (
       platform, site, external_id, title, title_zh, title_zh_source, url, image,
       currency, price, list_price, price_usd,
       sold_total, sold_precision, sold_capped, recent_sold,
       reviews, rating, stock, sponsored,
       shop_id, shop_name, seller_type, category_path, category, category_source, badges, ext,
       listed_at, first_seen_at, last_seen_at, detail_seen_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8,
       $9, $10, $11, $12,
       $13, $14, $15, $16::jsonb,
       $17, $18, $19, $20,
       $21, $22, $23, $24, $31, $32, $25, $26::jsonb,
       $27, $28, $28, $29
     )
     ON CONFLICT (platform, site, external_id) DO UPDATE SET
       title = CASE WHEN $30 THEN products.title ELSE EXCLUDED.title END,
       title_zh = CASE
         WHEN products.title_zh_source = 'manual' THEN products.title_zh
         WHEN $30 OR products.title = EXCLUDED.title THEN products.title_zh
         ELSE EXCLUDED.title_zh END,
       title_zh_source = CASE
         WHEN products.title_zh_source = 'manual' THEN products.title_zh_source
         WHEN $30 OR products.title = EXCLUDED.title THEN products.title_zh_source
         ELSE EXCLUDED.title_zh_source END,
       title_retry_at = CASE WHEN NOT $30 AND products.title <> EXCLUDED.title THEN now() ELSE products.title_retry_at END,
       title_attempts = CASE WHEN NOT $30 AND products.title <> EXCLUDED.title THEN 0 ELSE products.title_attempts END,
       url = COALESCE(EXCLUDED.url, products.url),
       image = COALESCE(EXCLUDED.image, products.image),
       currency = COALESCE(EXCLUDED.currency, products.currency),
       price = COALESCE(EXCLUDED.price, products.price),
       list_price = COALESCE(EXCLUDED.list_price, products.list_price),
       price_usd = COALESCE(EXCLUDED.price_usd, products.price_usd),
       -- 精度锁：已有精确销量时，同量级的约数不覆盖它
       sold_total = CASE
         WHEN EXCLUDED.sold_total IS NULL THEN products.sold_total
         WHEN EXCLUDED.sold_precision = 'approx' AND products.sold_precision = 'exact'
              AND products.sold_total >= EXCLUDED.sold_total
              AND products.sold_total < EXCLUDED.sold_total * 1.15 + 100 THEN products.sold_total
         ELSE EXCLUDED.sold_total END,
       sold_precision = CASE
         WHEN EXCLUDED.sold_total IS NULL THEN products.sold_precision
         WHEN EXCLUDED.sold_precision = 'approx' AND products.sold_precision = 'exact'
              AND products.sold_total >= EXCLUDED.sold_total
              AND products.sold_total < EXCLUDED.sold_total * 1.15 + 100 THEN products.sold_precision
         ELSE EXCLUDED.sold_precision END,
       sold_capped = CASE WHEN EXCLUDED.sold_total IS NULL THEN products.sold_capped ELSE EXCLUDED.sold_capped END,
       recent_sold = COALESCE(EXCLUDED.recent_sold, products.recent_sold),
       reviews = COALESCE(EXCLUDED.reviews, products.reviews),
       rating = COALESCE(EXCLUDED.rating, products.rating),
       stock = COALESCE(EXCLUDED.stock, products.stock),
       sponsored = EXCLUDED.sponsored,
       shop_id = COALESCE(EXCLUDED.shop_id, products.shop_id),
       shop_name = COALESCE(EXCLUDED.shop_name, products.shop_name),
       seller_type = COALESCE(EXCLUDED.seller_type, products.seller_type),
       category_path = COALESCE(EXCLUDED.category_path, products.category_path),
       category = CASE
         WHEN products.category_manual IS NOT NULL THEN products.category_manual
         WHEN products.category_source = 'ai' AND products.category IS NOT NULL THEN products.category
         WHEN products.category IS NULL OR products.category = '未分类' OR products.category_source IS NULL OR products.category_source = 'uncategorized'
           THEN EXCLUDED.category
         WHEN EXCLUDED.category_source = 'track' AND EXCLUDED.category NOT IN ('全站趋势', '食品日用') THEN EXCLUDED.category
         WHEN EXCLUDED.category_source = 'path' AND products.category_source IN ('rule', 'uncategorized') THEN EXCLUDED.category
         ELSE products.category END,
       category_source = CASE
         WHEN products.category_manual IS NOT NULL THEN 'manual'
         WHEN products.category_source = 'ai' AND products.category IS NOT NULL THEN 'ai'
         WHEN products.category IS NULL OR products.category = '未分类' OR products.category_source IS NULL OR products.category_source = 'uncategorized'
           THEN EXCLUDED.category_source
         WHEN EXCLUDED.category_source = 'track' AND EXCLUDED.category NOT IN ('全站趋势', '食品日用') THEN 'track'
         WHEN EXCLUDED.category_source = 'path' AND products.category_source IN ('rule', 'uncategorized') THEN 'path'
         ELSE products.category_source END,
       badges = CASE WHEN cardinality(EXCLUDED.badges) > 0 THEN EXCLUDED.badges ELSE products.badges END,
       ext = products.ext || EXCLUDED.ext,
       listed_at = LEAST(products.listed_at, EXCLUDED.listed_at),
       last_seen_at = GREATEST(products.last_seen_at, EXCLUDED.last_seen_at),
       detail_seen_at = COALESCE(EXCLUDED.detail_seen_at, products.detail_seen_at)
     RETURNING id`,
    [
      batch.platform,
      batch.site,
      o.externalId,
      o.title.trim(),
      zh,
      zh ? 'source' : null,
      o.url,
      o.image,
      o.price?.currency ?? null,
      o.price?.amount ?? null,
      o.listPrice && o.price && o.listPrice.currency === o.price.currency ? o.listPrice.amount : null,
      priceUsd,
      o.sold?.value ?? null,
      o.sold?.precision ?? null,
      o.sold?.capped ?? false,
      o.recentSold ? JSON.stringify(o.recentSold) : null,
      o.reviews,
      o.rating,
      o.stock,
      o.sponsored,
      o.shop?.id ?? null,
      o.shop?.name ?? null,
      o.shop?.sellerType ?? null,
      o.categoryPath,
      o.badges,
      JSON.stringify(o.ext ?? {}),
      o.listedAt,
      observedAt,
      o.depth === 'detail' ? observedAt : null,
      generic,
      resolvedCat.category,
      resolvedCat.categorySource,
    ],
  );
  return rows[0]!.id;
}

export async function ingestBatch(db: Db, batch: ObservationBatch, ctx: IngestContext): Promise<IngestResult> {
  return withTx(db, async (tx) => {
    if (!batch.runId) await ensureActiveMarket(db, batch.platform, batch.site, tx);
    if (batch.runId) {
      const run = await lockLegacyRun(db, tx, batch.runId, batch);
      if (run.cancel_requested) throw conflict('任务已取消');
    }
    return ingestInTransaction(tx, batch, ctx);
  });
}

export async function ingestInTransaction(tx: Tx, batch: ObservationBatch, ctx: IngestContext): Promise<IngestResult> {
  const now = ctx.now ?? new Date();
  const captured = new Date(batch.capturedAt);
  const observedAt = Math.abs(captured.getTime() - now.getTime()) <= MAX_CLOCK_SKEW_MS ? captured : now;
  const items = dedupe(batch.items);

  {
    let run: ActiveRun | null = null;
    if (batch.runId) {
      run = await loadActiveRun(tx, batch.runId, ctx.nodeId);
      if (run && (run.platform !== batch.platform || run.site.trim() !== batch.site.trim())) {
        // 页面跳到了别的平台/站点（被重定向），这批不算本次任务
        run = null;
      }
    }
    if (batch.runId && !run) throw conflict('任务或站点不匹配，不能转为被动入库');
    if (!run && !ctx.passiveEnabled) {
      return { accepted: 0, rejected: items.length, runAccepted: null, targetReached: false, runActive: !batch.runId };
    }

    const effectiveNodeId = ctx.nodeId > 0 ? ctx.nodeId : (run?.node_id ?? null);
    const productIds: number[] = [];
    for (const rawObs of items) {
      const o: Observation =
        run?.track_kind === 'shop' && rawObs.shop?.sellerType !== 'platform'
          ? {
              ...rawObs,
              shop: {
                id: rawObs.shop?.id ?? run.track_shop_key ?? null,
                name: rawObs.shop?.name ?? run.track_name ?? null,
                sellerType: rawObs.shop?.sellerType ?? (batch.platform === 'temu' ? 'full_managed' : 'third_party'),
              },
            }
          : rawObs;
      const priceUsd = o.price ? toUsd(o.price.amount, o.price.currency, ctx.rates) : null;
      const productId = await upsertProduct(tx, batch, o, observedAt, priceUsd, run);
      productIds.push(productId);
      // 只有任务内、主列表里的商品才记录位置（用于排名）；人工浏览不写排名
      const position = run ? o.position : null;
      await tx.query(
        `INSERT INTO observations (
           product_id, run_id, node_id, observed_at, obs_date, source, depth, page, idx, sponsored,
           price, currency, price_usd, sold, sold_precision, sold_capped, sold_raw, reviews, rating, stock, page_url
         ) VALUES (
           $1, $2, $3, $4, ($4::timestamptz AT TIME ZONE $5)::date, $6, $7, $8, $9, $10,
           $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21
         )`,
        [
          productId,
          run?.id ?? null,
          effectiveNodeId,
          observedAt,
          ctx.timeZone,
          batch.source,
          o.depth,
          position?.page ?? null,
          position?.index ?? null,
          o.sponsored,
          o.price?.amount ?? null,
          o.price?.currency ?? null,
          priceUsd,
          o.sold?.value ?? null,
          o.sold?.precision ?? null,
          o.sold?.capped ?? false,
          o.sold?.raw ?? null,
          o.reviews,
          o.rating,
          o.stock,
          batch.pageUrl.slice(0, 2000),
        ],
      );
    }

    if (productIds.length) {
      await tx.query(
        `INSERT INTO metric_queue (product_id) SELECT DISTINCT unnest($1::bigint[]) ON CONFLICT DO NOTHING`,
        [productIds],
      );
    }

    let runAccepted: number | null = null;
    if (run) {
      const { rows } = await tx.query<{ accepted: number }>(
        `UPDATE runs SET
           observed_count = observed_count + $2,
           accepted_count = (SELECT count(DISTINCT product_id) FROM observations WHERE run_id = $1 AND page IS NOT NULL),
           heartbeat_at = now()
         WHERE id = $1 AND lease_expires_at > clock_timestamp() AND NOT cancel_requested RETURNING accepted_count AS accepted`,
        [run.id, items.length],
      );
      if (!rows[0]) throw conflict('任务已取消或租约过期');
      runAccepted = rows[0].accepted;
    }

    return {
      accepted: items.length,
      rejected: batch.items.length - items.length,
      runAccepted,
      targetReached: run != null && runAccepted != null && runAccepted >= run.target_count,
      runActive: batch.runId ? run != null : true,
    };
  }
}
