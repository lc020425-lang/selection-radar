import type { SellerType, Settings } from '@radar/contracts';
import {
  addDays,
  diffDays,
  buildDailySeries,
  computeRankDelta,
  computeScore,
  computeWindowMetrics,
  isNewProduct,
  resolveSales7d,
  trustedAgeDays,
  type DayAggregate,
} from '@radar/domain';
import { policy, isTargetPaused } from '../config';
import type { Db, Queryable } from '../db';

const HISTORY_DAYS = 75;
const MAX_GAP_DAYS = 30;
const DEFAULT_RATIO = 45;

interface DayRow {
  day: string;
  exact_sold: number | null;
  approx_sold: number | null;
  capped_sold: number | null;
  reviews: number | null;
  rating: number | null;
  price_usd: number | null;
}

async function today(db: Queryable, timeZone: string): Promise<string> {
  const { rows } = await db.query<{ d: string }>(`SELECT (now() AT TIME ZONE $1)::date AS d`, [timeZone]);
  return rows[0]!.d;
}

async function loadDayAggregates(db: Queryable, productId: number, since: string, paused: boolean): Promise<DayAggregate[]> {
  const { rows } = await db.query<DayRow>(
    `SELECT obs_date AS day,
            max(sold) FILTER (WHERE sold_precision = 'exact' AND NOT sold_capped) AS exact_sold,
            max(sold) FILTER (WHERE sold_precision = 'approx' AND NOT sold_capped) AS approx_sold,
            max(sold) FILTER (WHERE sold_capped) AS capped_sold,
            max(reviews) AS reviews,
            (array_agg(rating ORDER BY observed_at DESC) FILTER (WHERE rating IS NOT NULL))[1] AS rating,
            (array_agg(price_usd ORDER BY observed_at DESC) FILTER (WHERE price_usd IS NOT NULL))[1] AS price_usd
     FROM observations
     WHERE product_id = $1 AND obs_date >= $2::date
       AND (NOT $3::boolean OR run_id IS NULL OR EXISTS (
         SELECT FROM runs r WHERE r.id=observations.run_id AND r.status='succeeded'
       ))
     GROUP BY obs_date ORDER BY obs_date`,
    [productId, since, paused],
  );
  return rows.map((r) => ({
    day: r.day,
    sold:
      r.exact_sold != null
        ? { value: r.exact_sold, precision: 'exact', capped: false }
        : r.approx_sold != null
          ? { value: r.approx_sold, precision: 'approx', capped: false }
          : r.capped_sold != null
            ? { value: r.capped_sold, precision: 'approx', capped: true }
            : null,
    reviews: r.reviews,
    rating: r.rating,
    priceUsd: r.price_usd,
  }));
}

interface RankRow {
  is_current?: boolean;
  weekly_executor: string | null;
  interval_hours: number;
  track_id: number;
  rank: number;
  natural_rank: number | null;
  rank_date: string;
  target_count: number;
  review_to_sale_ratio: number;
}

/** 每个任务里最近一次的排名；选最近 3 天内名次最好的那个任务作为代表。 */
async function pickRank(db: Queryable, productId: number, todayDay: string): Promise<RankRow | null> {
  const { rows } = await db.query<RankRow>(
    `SELECT DISTINCT ON (rr.track_id) rr.track_id, rr.rank, rr.natural_rank, rr.rank_date, t.weekly_executor, t.interval_hours, t.target_count, t.review_to_sale_ratio
     FROM run_ranks rr JOIN tracks t ON t.id = rr.track_id
     WHERE rr.product_id = $1 AND rr.rank_date >= $2::date
     ORDER BY rr.track_id, rr.rank_date DESC, rr.rank ASC`,
    [productId, addDays(todayDay, -30)],
  );
  if (!rows.length) return null;
  const latestDay = rows.reduce((m, r) => (r.rank_date > m ? r.rank_date : m), rows[0]!.rank_date);
  const recent = rows.filter((r) => r.rank_date >= addDays(latestDay, -3));
  return recent.sort((a, b) => a.rank - b.rank)[0]!;
}

/** A paused product keeps its last complete appearance, even after a later partial run.
 * Prefer a track whose latest complete list still contains it. Do not age out stopped markets. */
async function pickPausedRank(db: Queryable, productId: number): Promise<RankRow | null> {
  const { rows } = await db.query<RankRow>(
    `WITH appearances AS (
       SELECT DISTINCT ON (rr.track_id) rr.track_id,rr.run_id,rr.rank,rr.natural_rank,rr.rank_date,r.finished_at,r.platform,r.site
       FROM run_ranks rr JOIN runs r ON r.id=rr.run_id AND r.track_id=rr.track_id
       WHERE rr.product_id=$1 AND r.status='succeeded'
       ORDER BY rr.track_id,r.finished_at DESC NULLS LAST,r.leased_at DESC,r.id DESC
     )
     SELECT a.*,t.weekly_executor,t.interval_hours,t.target_count,t.review_to_sale_ratio,
            (a.run_id=latest.id) AS is_current
     FROM appearances a JOIN tracks t ON t.id=a.track_id
     CROSS JOIN LATERAL (
       SELECT id FROM runs WHERE track_id=a.track_id AND status='succeeded' AND platform=a.platform AND site=a.site
       ORDER BY finished_at DESC NULLS LAST,leased_at DESC,id DESC LIMIT 1
     ) latest
     ORDER BY is_current DESC, CASE WHEN a.run_id=latest.id THEN a.rank END,
              a.finished_at DESC NULLS LAST,a.rank,a.track_id LIMIT 1`,
    [productId],
  );
  return rows[0] ?? null;
}

export async function recomputeProduct(
  db: Db,
  productId: number,
  settings: Settings,
  timeZone: string,
): Promise<void> {
  const { rows: prodRows } = await db.query<{
    last_day: string;
    last_seen_at: Date;
    metrics_at: Date | null;
    listed_at: Date | null;
    first_seen_at: Date;
    platform: string;
    site: string;
    reviews: number | null;
    rating: number | null;
    seller_type: SellerType | null;
    badges: string[];
    recent_sold: { value?: number; precision?: string; days?: number } | null;
  }>(
    'SELECT (last_seen_at AT TIME ZONE $2)::date AS last_day, last_seen_at, metrics_at, listed_at, first_seen_at, platform, site, reviews, rating, seller_type, badges, recent_sold FROM products WHERE id = $1',
    [productId, timeZone],
  );
  const p = prodRows[0];
  if (!p) return;

  const paused = isTargetPaused(policy(db), p.platform, p.site);
  const todayDay = paused ? p.last_day : await today(db, timeZone);
  const since = addDays(todayDay, -HISTORY_DAYS);
  const frozen = paused && p.metrics_at != null;
  const days = frozen ? [] : await loadDayAggregates(db, productId, since, paused);
  const series = buildDailySeries(days, { maxGapDays: MAX_GAP_DAYS });

  const anchorDay = days.at(-1)?.day ?? p.last_day ?? todayDay;
  const rank = paused ? await pickPausedRank(db, productId) : await pickRank(db, productId, anchorDay);
  let intervalDays: number | null = null;
  const weekly = rank && (rank.weekly_executor != null || rank.interval_hours >= 120);
  if (weekly) {
    for (let i = 0; i < series.length; i++) {
      const entry = series[i]!;
      if (entry.dailySold != null && (entry.interpolated || series[i - 1]?.interpolated))
        entry.dailyPrecision = 'approx';
    }
  }
  const windows = computeWindowMetrics(series);
  let delta: { delta7d: number | null; newEntry: boolean } = { delta7d: null, newEntry: false };
  if (rank) {
    const weekAgo = await db.query<{ rank: number; rank_date: string }>(
      `SELECT rank, rank_date FROM run_ranks
       WHERE product_id = $1 AND track_id = $2 AND rank_date BETWEEN $3::date AND $4::date
       ORDER BY abs(rank_date - $5::date), rank LIMIT 1`,
      [
        productId,
        rank.track_id,
        addDays(rank.rank_date, -8),
        addDays(rank.rank_date, -6),
        addDays(rank.rank_date, -7),
      ],
    );
    const complete = await db.query<{ day: string; rank: number | null }>(
      `SELECT (r.leased_at AT TIME ZONE $4)::date AS day, rr.rank
       FROM runs r LEFT JOIN run_ranks rr ON rr.run_id=r.id AND rr.product_id=$5
       WHERE r.track_id = $1 AND r.status = 'succeeded'
         AND (r.leased_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date
       ORDER BY abs((r.leased_at AT TIME ZONE $4)::date-($2::date+1)),r.finished_at DESC LIMIT 1`,
      [rank.track_id, addDays(rank.rank_date, -8), addDays(rank.rank_date, -6), timeZone, productId],
    );
    let w = paused ? undefined : weekAgo.rows[0];
    const nearby = complete.rows[0];
    let previousComplete = !!nearby;
    if (nearby) {
      intervalDays = diffDays(rank.rank_date, nearby.day);
      if (weekly || paused) w = nearby.rank != null ? { rank: nearby.rank, rank_date: nearby.day } : undefined;
    }
    if (!previousComplete && weekly) {
      const prior = await db.query<{ rank: number | null; rank_date: string }>(
        `
        SELECT rr.rank,(r.leased_at AT TIME ZONE $3)::date AS rank_date
        FROM runs r LEFT JOIN run_ranks rr ON rr.run_id=r.id AND rr.product_id=$1
        WHERE r.track_id=$2 AND r.status='succeeded'
        AND (r.leased_at AT TIME ZONE $3)::date BETWEEN $4::date-14 AND $4::date-3
        ORDER BY abs((r.leased_at AT TIME ZONE $3)::date-($4::date-7)),r.finished_at DESC LIMIT 1`,
        [productId, rank.track_id, timeZone, rank.rank_date],
      );
      const prev = prior.rows[0];
      previousComplete = !!prev;
      w = prev?.rank != null ? { rank: prev.rank, rank_date: prev.rank_date } : undefined;
      if (prev) intervalDays = diffDays(rank.rank_date, prev.rank_date);
    }
    if (w) intervalDays = diffDays(rank.rank_date, w.rank_date);
    delta = computeRankDelta({
      latest: { day: rank.rank_date, rank: rank.rank },
      weekAgo: w ? { day: w.rank_date, rank: w.rank } : null,
      trackCompleteWeekAgo: previousComplete,
      targetCount: rank.target_count,
    });
  }

  // A dropped item gets no new observation, so metrics_at cannot prove membership.
  // Repair rank fields only. Previously published daily rows, sales and score stay frozen.
  if (frozen) {
    await db.query(
      `UPDATE products SET best_rank=$2,best_natural_rank=$3,rank_track_id=$4,in_top=$5,
         rank_delta_7d=$6,rank_new_entry=$7,rank_interval_days=$8
       WHERE id=$1 AND (best_rank,best_natural_rank,rank_track_id,in_top,rank_delta_7d,rank_new_entry,rank_interval_days)
         IS DISTINCT FROM ($2::int,$3::int,$4::bigint,$5::boolean,$6::int,$7::boolean,$8::int)`,
      [productId, rank?.rank ?? null, rank?.natural_rank ?? null, rank?.track_id ?? null,
       rank?.is_current ?? false, delta.delta7d, delta.newEntry, intervalDays],
    );
    return;
  }

  // 在榜：出现在它上过榜的任意任务「最近一次完整运行」里
  const inTopRes = await db.query<{ in_top: boolean; tracking_since: Date | null }>(
    `WITH my_tracks AS (
       SELECT DISTINCT track_id FROM run_ranks WHERE product_id = $1
     ), last_ok AS (
       SELECT DISTINCT ON (r.track_id) r.id FROM runs r
       WHERE r.track_id IN (SELECT track_id FROM my_tracks) AND r.status = 'succeeded'
       ORDER BY r.track_id, r.finished_at DESC
     )
     SELECT
       EXISTS (SELECT 1 FROM run_ranks rr JOIN last_ok l ON l.id = rr.run_id WHERE rr.product_id = $1) AS in_top,
       (SELECT min(r.finished_at) FROM runs r WHERE r.track_id IN (SELECT track_id FROM my_tracks) AND r.status = 'succeeded') AS tracking_since`,
    [productId],
  );
  const inTop = paused ? rank?.is_current ?? false : inTopRes.rows[0]?.in_top ?? false;
  const trackingSince = inTopRes.rows[0]?.tracking_since ?? null;

  const now = paused ? p.last_seen_at : new Date();
  const newness = { listedAt: p.listed_at, firstSeenAt: p.first_seen_at, trackingSince, now };
  const isNew = isNewProduct({ ...newness, windowDays: settings.newProductDays });
  const ratio = rank?.review_to_sale_ratio ?? DEFAULT_RATIO;
  const windowSales = resolveSales7d(windows, ratio);
  const recentSoldFallback =
    !windowSales && p.recent_sold && typeof p.recent_sold.value === 'number' && p.recent_sold.value > 0
      ? {
          value: Math.max(
            1,
            Math.round((p.recent_sold.value * 7) / Math.max(1, Number(p.recent_sold.days) || 30)),
          ),
          basis: 'sales' as const,
          precision: (p.recent_sold.days === 7 && p.recent_sold.precision === 'exact' ? 'exact' : 'approx') as
            'exact' | 'approx',
        }
      : null;
  const sales = windowSales ?? recentSoldFallback;
  if (
    weekly &&
    sales?.basis === 'sales' &&
    (days.some((d, i) => i > 0 && d.day > addDays(anchorDay, -7) && diffDays(d.day, days[i - 1]!.day) > 1) ||
      !days.some((d) => d.day === addDays(anchorDay, -7)))
  ) {
    sales.precision = 'approx';
    windows.soldPrecision = windows.sold7d == null ? null : 'approx';
  }
  const score = computeScore({
    ageDays: trustedAgeDays(newness),
    sales7d: sales?.value ?? null,
    rank: rank?.rank ?? null,
    rankDelta7d: delta.delta7d,
    rankScale: rank?.target_count ?? 200,
    reviews: p.reviews,
    rating: p.rating,
    sellerType: p.seller_type,
    badges: p.badges,
  });

  if (!paused) await db.query('DELETE FROM product_daily WHERE product_id = $1 AND day >= $2::date', [productId, since]);
  if (series.length) {
    await db.query(
      `INSERT INTO product_daily (product_id, day, sold_total, sold_precision, daily_sold, daily_precision,
                                  reviews, daily_reviews, rating, price_usd, interpolated)
       SELECT $1, * FROM unnest($2::date[], $3::bigint[], $4::text[], $5::numeric[], $6::text[],
                                $7::int[], $8::numeric[], $9::numeric[], $10::numeric[], $11::boolean[])
       ON CONFLICT (product_id, day) DO NOTHING`,
      [
        productId,
        series.map((r) => r.day),
        series.map((r) => r.soldTotal),
        series.map((r) => r.soldPrecision),
        series.map((r) => r.dailySold),
        series.map((r) => r.dailyPrecision),
        series.map((r) => r.reviews),
        series.map((r) => r.dailyReviews),
        series.map((r) => r.rating),
        series.map((r) => r.priceUsd),
        series.map((r) => r.interpolated),
      ],
    );
  }

  await db.query(
    `UPDATE products SET
       sold_1d = $2, sold_7d = $3, sold_7d_prev = $4, sold_30d = $5, sold_precision_7d = $6, sales_growth_7d = $7,
       reviews_7d = $8, reviews_30d = $9, sales_7d = $10, sales_7d_basis = $11, sales_7d_precision = $12,
       best_rank = $13, best_natural_rank = $14, rank_track_id = $15, rank_delta_7d = $16, rank_new_entry = $17,
       in_top = $18, is_new = $19, score = $20, rank_interval_days=$21, metrics_at = now()
     WHERE id = $1`,
    [
      productId,
      windows.sold1d,
      windows.sold7d,
      windows.sold7dPrev,
      windows.sold30d,
      windows.soldPrecision,
      windows.growth7d,
      windows.reviews7d,
      windows.reviews30d,
      sales?.value ?? null,
      sales?.basis ?? null,
      sales?.precision ?? null,
      rank?.rank ?? null,
      rank?.natural_rank ?? null,
      rank?.track_id ?? null,
      delta.delta7d,
      delta.newEntry,
      inTop,
      isNew,
      score.total,
      intervalDays,
    ],
  );
}

/** 从队列取一批商品重算。返回处理数量。 */
export async function processMetricQueue(
  db: Db,
  settings: Settings,
  timeZone: string,
  limit = 100,
): Promise<number> {
  const { rows } = await db.query<{ product_id: number }>(
    `DELETE FROM metric_queue WHERE product_id IN (
       SELECT product_id FROM metric_queue ORDER BY queued_at LIMIT $1 FOR UPDATE SKIP LOCKED
     ) RETURNING product_id`,
    [limit],
  );
  for (const r of rows) {
    try {
      await recomputeProduct(db, r.product_id, settings, timeZone);
    } catch (err) {
      console.warn(`[metrics] product ${r.product_id}: ${(err as Error).message}`);
    }
  }
  return rows.length;
}

/** 每天把近 45 天出现过的商品重新排队（窗口滑动、新品过期等随时间变化的指标）。 */
export async function enqueueRecentProducts(db: Db): Promise<number> {
  const { rowCount } = await db.query(
    `INSERT INTO metric_queue (product_id)
     SELECT id FROM products WHERE last_seen_at >= now() - interval '45 days'
     ON CONFLICT DO NOTHING`,
  );
  return rowCount ?? 0;
}
