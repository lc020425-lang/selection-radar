import type { SoldPrecision } from '@radar/contracts';
import { addDays } from './dates';
import type { DailyRow } from './daily';

export interface WindowMetrics {
  /** 计算窗口的结束日（最近一次真实观测的那天）。 */
  anchorDay: string | null;
  sold1d: number | null;
  sold7d: number | null;
  sold7dPrev: number | null;
  sold30d: number | null;
  soldPrecision: 'exact' | 'approx' | null;
  growth7d: number | null;
  reviews7d: number | null;
  reviews30d: number | null;
}

function sumWindow(rows: DailyRow[], from: string, to: string, pick: (r: DailyRow) => number | null): number | null {
  let total = 0;
  let any = false;
  for (const r of rows) {
    if (r.day <= from || r.day > to) continue;
    const v = pick(r);
    if (v == null) continue;
    total += v;
    any = true;
  }
  return any ? Math.round(total * 100) / 100 : null;
}

/**
 * 以最近一次真实观测日为终点计算 1/7/30 天窗口。
 * 用最近观测日而不是今天，是为了不把「这几天没采到」误显示成「这几天没卖」；列表会同时显示最后采集时间。
 */
export function computeWindowMetrics(rows: DailyRow[]): WindowMetrics {
  const realDays = rows.filter((r) => !r.interpolated);
  const anchor = realDays.at(-1)?.day ?? null;
  if (!anchor) {
    return {
      anchorDay: null, sold1d: null, sold7d: null, sold7dPrev: null, sold30d: null,
      soldPrecision: null, growth7d: null, reviews7d: null, reviews30d: null,
    };
  }
  const sold = (r: DailyRow) => r.dailySold;
  const reviews = (r: DailyRow) => r.dailyReviews;
  const sold7d = sumWindow(rows, addDays(anchor, -7), anchor, sold);
  const sold7dPrev = sumWindow(rows, addDays(anchor, -14), addDays(anchor, -7), sold);
  const growth7d =
    sold7d != null && sold7dPrev != null && sold7dPrev > 0
      ? Math.round(((sold7d - sold7dPrev) / sold7dPrev) * 10_000) / 10_000
      : null;
  const precisions = rows.filter((r) => r.dailySold != null).map((r) => r.dailyPrecision);
  const soldPrecision = precisions.length === 0 ? null : precisions.every((p) => p === 'exact') ? 'exact' : 'approx';
  return {
    anchorDay: anchor,
    sold1d: rows.find((r) => r.day === anchor)?.dailySold ?? null,
    sold7d,
    sold7dPrev,
    sold30d: sumWindow(rows, addDays(anchor, -30), anchor, sold),
    soldPrecision,
    growth7d,
    reviews7d: sumWindow(rows, addDays(anchor, -7), anchor, reviews),
    reviews30d: sumWindow(rows, addDays(anchor, -30), anchor, reviews),
  };
}

export interface Sales7d {
  value: number;
  basis: 'sales' | 'reviews';
  precision: SoldPrecision;
}

/**
 * 近 7 天销量：优先用累计销量差；没有时（Walmart 等不公开销量的平台，或销量触顶）用评论增量 × 评销比估算。
 */
export function resolveSales7d(m: WindowMetrics, reviewToSaleRatio: number): Sales7d | null {
  if (m.sold7d != null && m.soldPrecision) {
    return { value: Math.round(m.sold7d), basis: 'sales', precision: m.soldPrecision };
  }
  if (m.reviews7d != null) {
    return { value: Math.round(m.reviews7d * reviewToSaleRatio), basis: 'reviews', precision: 'estimated' };
  }
  return null;
}

export interface RankSnapshot {
  day: string;
  rank: number;
}

export interface RankDeltaInput {
  latest: RankSnapshot | null;
  /** 6~8 天前（取最接近 7 天前的那次）同一任务里该商品的排名。 */
  weekAgo: RankSnapshot | null;
  /** 6~8 天前该任务是否有一次完整（succeeded）的运行。 */
  trackCompleteWeekAgo: boolean;
  targetCount: number;
}

/**
 * 排名变化：正数代表上升。7 天前任务完整跑过但商品不在榜 → 视为新上榜，按「目标条数 + 1」名计算。
 */
export function computeRankDelta(input: RankDeltaInput): { delta7d: number | null; newEntry: boolean } {
  if (!input.latest) return { delta7d: null, newEntry: false };
  if (input.weekAgo) return { delta7d: input.weekAgo.rank - input.latest.rank, newEntry: false };
  if (input.trackCompleteWeekAgo) {
    return { delta7d: input.targetCount + 1 - input.latest.rank, newEntry: true };
  }
  return { delta7d: null, newEntry: false };
}
