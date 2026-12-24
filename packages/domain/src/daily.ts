import type { SoldPrecision } from '@radar/contracts';
import { addDays, diffDays } from './dates';

/** 某商品某一天所有观测汇总后的结果（由服务器 SQL 聚合得到）。 */
export interface DayAggregate {
  day: string;
  /** 当天最可信的累计销量：有精确值取精确值的最大者，否则取约数的最大者。 */
  sold: { value: number; precision: SoldPrecision; capped: boolean } | null;
  reviews: number | null;
  rating: number | null;
  priceUsd: number | null;
}

export interface DailyRow {
  day: string;
  soldTotal: number | null;
  soldPrecision: SoldPrecision | null;
  /** 当天销量。来自相邻两个锚点的累计销量差，跨多天时平均分摊。 */
  dailySold: number | null;
  /** 当天销量所依据的锚点精度（exact / approx）。 */
  dailyPrecision: 'exact' | 'approx' | null;
  reviews: number | null;
  dailyReviews: number | null;
  rating: number | null;
  priceUsd: number | null;
  /** 当天没有真实观测，是补出来的行。 */
  interpolated: boolean;
}

export interface DailySeriesOptions {
  /** 两次观测间隔超过多少天就不再推算日销（数据断档太久，平均没有意义）。 */
  maxGapDays: number;
}

interface Anchor {
  day: string;
  value: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 选择销量锚点：
 * - 输入范围内有至少 2 天精确销量 → 只用精确值算日销，约数天不参与（避免 1.2K+ 和 1285 混算出负数或尖峰）；
 * - 否则用约数；
 * - 触顶（capped）的值永远不参与。
 */
function pickSoldAnchors(days: DayAggregate[]): { anchors: Anchor[]; precision: 'exact' | 'approx' | null } {
  const usable = days.filter((d) => d.sold && !d.sold.capped);
  const exact = usable.filter((d) => d.sold!.precision === 'exact');
  if (exact.length >= 2) {
    return { anchors: exact.map((d) => ({ day: d.day, value: d.sold!.value })), precision: 'exact' };
  }
  const approx = usable.filter((d) => d.sold!.precision === 'approx');
  if (approx.length >= 2) {
    return { anchors: approx.map((d) => ({ day: d.day, value: d.sold!.value })), precision: 'approx' };
  }
  return { anchors: [], precision: null };
}

/**
 * 把相邻锚点之间的增量平均摊到区间 (a, b] 的每一天。
 * 首个锚点当天没有增量（null），区间超过 maxGapDays 也不推算。负增量（退单、口径调整）记 0。
 */
function spreadDeltas(anchors: Anchor[], maxGapDays: number): Map<string, number> {
  const perDay = new Map<string, number>();
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1]!;
    const b = anchors[i]!;
    const gap = diffDays(b.day, a.day);
    if (gap < 1 || gap > maxGapDays) continue;
    const share = round2(Math.max(0, b.value - a.value) / gap);
    for (let step = 1; step <= gap; step++) perDay.set(addDays(a.day, step), share);
  }
  return perDay;
}

export function buildDailySeries(input: DayAggregate[], options: DailySeriesOptions): DailyRow[] {
  const days = [...new Map(input.map((d) => [d.day, d])).values()].sort((x, y) => x.day.localeCompare(y.day));
  if (days.length === 0) return [];

  const { anchors: soldAnchors, precision: soldBasis } = pickSoldAnchors(days);
  const soldPerDay = spreadDeltas(soldAnchors, options.maxGapDays);
  const reviewAnchors = days.filter((d) => d.reviews != null).map((d) => ({ day: d.day, value: d.reviews! }));
  const reviewsPerDay = spreadDeltas(reviewAnchors, options.maxGapDays);

  const real = new Map(days.map((d) => [d.day, d]));
  const rows: DailyRow[] = [];
  let prev: DayAggregate | null = null;

  const pushRow = (day: string, src: DayAggregate | null, carry: DayAggregate | null) => {
    const dailySold = soldPerDay.get(day) ?? null;
    rows.push({
      day,
      soldTotal: src?.sold?.value ?? null,
      soldPrecision: src?.sold?.precision ?? null,
      dailySold,
      dailyPrecision: dailySold != null ? soldBasis : null,
      reviews: src?.reviews ?? null,
      dailyReviews: reviewsPerDay.get(day) ?? null,
      rating: src?.rating ?? carry?.rating ?? null,
      priceUsd: src?.priceUsd ?? carry?.priceUsd ?? null,
      interpolated: src == null,
    });
  };

  for (const d of days) {
    if (prev) {
      const gap = diffDays(d.day, prev.day);
      if (gap > 1 && gap <= options.maxGapDays) {
        for (let step = 1; step < gap; step++) pushRow(addDays(prev.day, step), null, prev);
      }
    }
    pushRow(d.day, real.get(d.day)!, prev);
    prev = d;
  }
  return rows;
}
