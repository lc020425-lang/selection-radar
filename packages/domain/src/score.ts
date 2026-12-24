import type { SellerType } from '@radar/contracts';

export interface ScoreInput {
  /** 可信的商品年龄（天），未知为 null。 */
  ageDays: number | null;
  /** 近 7 天销量（真实或估算）。 */
  sales7d: number | null;
  rank: number | null;
  rankDelta7d: number | null;
  /** 排名所在任务的目标条数，用于把名次归一化。 */
  rankScale: number;
  reviews: number | null;
  rating: number | null;
  sellerType: SellerType | null;
  badges: string[];
}

export interface ScoreBreakdown {
  total: number;
  velocity: number;
  rank: number;
  freshness: number;
  opportunity: number;
}

const HOT_BADGES = /best\s*seller|popular pick|overall pick|top pick|m[áa]s vendido|mais vendido|#1|热销|爆款/i;

/**
 * 综合潜力分 0~100：
 * - 动销 0~35：近 7 天销量取对数；
 * - 排名 0~30：名次靠前 + 7 天上升幅度 + 热销徽章；
 * - 新品 0~20：只有年龄可信时才给高分，未知年龄给基础分 4；
 * - 机会 0~15：评论少（壁垒低）、评分 3.0~4.15（改款空间）加分，平台自营扣分。
 */
export function computeScore(input: ScoreInput): ScoreBreakdown {
  const scale = Math.max(1, input.rankScale);
  const rankRatio = input.rank != null && input.rank > 0 && input.rank <= scale ? (scale + 1 - input.rank) / scale : null;

  let velocity = 0;
  if (input.sales7d != null && input.sales7d > 0) {
    velocity = Math.min(35, Math.log10(input.sales7d + 1) * 11.5);
  } else if (rankRatio != null) {
    // 刚开始跟踪、还没有 7 天数据时，用名次给一点基础热度
    velocity = Math.max(4, rankRatio * 18);
  }

  let rank = rankRatio != null ? rankRatio * 14 : 0;
  if (input.rankDelta7d != null && input.rankDelta7d > 0) {
    rank += Math.min(16, (input.rankDelta7d / (scale * 0.4)) * 16);
  }
  if (input.badges.some((b) => HOT_BADGES.test(b))) rank += 4;
  rank = Math.min(30, rank);

  let freshness = 4;
  if (input.ageDays != null) {
    if (input.ageDays <= 14) freshness = 20;
    else if (input.ageDays <= 30) freshness = 17;
    else if (input.ageDays <= 60) freshness = 13;
    else if (input.ageDays <= 120) freshness = 8;
  }

  let opportunity = 6;
  const reviews = input.reviews ?? 0;
  if (reviews < 50) opportunity += 5;
  else if (reviews < 200) opportunity += 3;
  else if (reviews > 2000) opportunity -= 3;
  if (input.rating != null && input.rating >= 3 && input.rating <= 4.15 && reviews >= 10) opportunity += 4;
  if (input.sellerType === 'platform') opportunity -= 5;
  opportunity = Math.max(0, Math.min(15, opportunity));

  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    total: round(Math.max(0, Math.min(100, velocity + rank + freshness + opportunity))),
    velocity: round(velocity),
    rank: round(rank),
    freshness,
    opportunity,
  };
}
