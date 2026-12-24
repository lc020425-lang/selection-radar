import type { FinishReason, RunStatus } from '@radar/contracts';

export interface RunOutcomeInput {
  reason: FinishReason;
  accepted: number;
  targetCount: number;
  trackKind?: 'list' | 'shop';
}

/** 列表到底但条数少于这个数，视为加载失败而不是类目本来就小（竞品精品小店可少于 20 款）。 */
export const MIN_ITEMS_FOR_EXHAUSTED_LIST = 20;

/**
 * 运行结束时的最终状态。只有 succeeded 的运行会参与「是否还在榜」和「新上榜」的计算，
 * 不完整的运行绝不会让其他商品被判为跌出榜单。
 */
export function decideRunStatus({ reason, accepted, targetCount, trackKind }: RunOutcomeInput): RunStatus {
  switch (reason) {
    case 'target_reached':
      return accepted >= targetCount ? 'succeeded' : 'partial';
    case 'list_exhausted':
      if (accepted === 0) return 'failed';
      if (trackKind === 'shop') return 'succeeded';
      return accepted >= Math.min(MIN_ITEMS_FOR_EXHAUSTED_LIST, targetCount) ? 'succeeded' : 'partial';
    case 'blocked':
      return 'blocked';
    case 'aborted':
      return 'cancelled';
    case 'error':
      return accepted === 0 ? 'failed' : 'partial';
  }
}

const MINUTE = 60_000;

/**
 * 下次可领取时间：成功按任务间隔；失败按 30 分钟起步指数退避，最长不超过任务间隔；超时回收立即可重领。
 */
export function nextDueAt(params: {
  status: RunStatus;
  now: Date;
  intervalHours: number;
  failStreak: number;
}): Date {
  const { status, now, intervalHours, failStreak } = params;
  const intervalMs = intervalHours * 60 * MINUTE;
  if (status === 'succeeded') return new Date(now.getTime() + intervalMs);
  if (status === 'expired' || status === 'cancelled') return now;
  const backoff = Math.min(intervalMs, 30 * MINUTE * 2 ** Math.max(0, failStreak - 1));
  return new Date(now.getTime() + backoff);
}
