export interface NewnessInput {
  /** 平台给出的真实上架时间。 */
  listedAt: Date | null;
  firstSeenAt: Date;
  /** 该商品所在任务（同平台同站点）最早一次完整运行的时间；没有完整运行过为 null。 */
  trackingSince: Date | null;
  now: Date;
  windowDays: number;
}

/** 首次收录时间要比开始跟踪晚这么多天，才可能是真新品；否则只是我们刚开始看这个类目。 */
export const NEWNESS_WARMUP_DAYS = 7;

const DAY_MS = 86_400_000;

/**
 * 新品判定：
 * 1. 有真实上架时间：上架不超过 windowDays 天；
 * 2. 没有上架时间：任务已跟踪满 7 天后才首次出现，且首次出现不超过 windowDays 天。
 *    这样新建任务的第一天不会把整个类目都当成新品。
 */
export function isNewProduct(input: NewnessInput): boolean {
  const windowMs = input.windowDays * DAY_MS;
  if (input.listedAt) return input.now.getTime() - input.listedAt.getTime() <= windowMs;
  if (!input.trackingSince) return false;
  const warmedUp = input.firstSeenAt.getTime() - input.trackingSince.getTime() >= NEWNESS_WARMUP_DAYS * DAY_MS;
  return warmedUp && input.now.getTime() - input.firstSeenAt.getTime() <= windowMs;
}

/** 商品「年龄」（天），只在能可信判断时给出：真实上架时间，或跟踪预热后的首次收录时间。 */
export function trustedAgeDays(input: Omit<NewnessInput, 'windowDays'>): number | null {
  const now = input.now.getTime();
  if (input.listedAt) return Math.max(0, (now - input.listedAt.getTime()) / DAY_MS);
  if (input.trackingSince && input.firstSeenAt.getTime() - input.trackingSince.getTime() >= NEWNESS_WARMUP_DAYS * DAY_MS) {
    return Math.max(0, (now - input.firstSeenAt.getTime()) / DAY_MS);
  }
  return null;
}
