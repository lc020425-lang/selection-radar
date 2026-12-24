import { z } from 'zod';

export const runStatusSchema = z.enum(['leased', 'succeeded', 'partial', 'blocked', 'failed', 'expired', 'cancelled']);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  leased: '采集中',
  succeeded: '完成',
  partial: '部分入库',
  blocked: '遇到风控',
  failed: '失败',
  expired: '超时回收',
  cancelled: '已取消',
};

export const finishReasonSchema = z.enum(['target_reached', 'list_exhausted', 'blocked', 'error', 'aborted']);
export type FinishReason = z.infer<typeof finishReasonSchema>;

export const FINISH_REASON_LABELS: Record<FinishReason, string> = {
  target_reached: '达到目标条数',
  list_exhausted: '列表已到底',
  blocked: '风控 / 验证码',
  error: '页面或网络错误',
  aborted: '手动中止',
};

export const runStateSchema = z.enum(['opening', 'collecting', 'paging', 'blocked', 'finishing']);
export type RunState = z.infer<typeof runStateSchema>;

export const finishRequestSchema = z.object({
  reason: finishReasonSchema,
  pages: z.number().int().nonnegative(),
  message: z.string().max(1000).nullable(),
});
export type FinishRequest = z.infer<typeof finishRequestSchema>;

export const finishResponseSchema = z.object({
  status: runStatusSchema,
  accepted: z.number().int(),
});
export type FinishResponse = z.infer<typeof finishResponseSchema>;

export const pacingSchema = z.object({
  scrollMinPx: z.number().int().min(100).max(5000),
  scrollMaxPx: z.number().int().min(100).max(5000),
  waitMinMs: z.number().int().min(300).max(60_000),
  waitMaxMs: z.number().int().min(300).max(60_000),
  /** 连续多少次滚动没有新商品且已到底，就认为本页结束。 */
  idleScrollsBeforeEnd: z.number().int().min(2).max(50),
  pageLoadTimeoutSec: z.number().int().min(10).max(300),
  /** 遇到风控后该代理或账号槽位冷却分钟数。 */
  blockedCooldownMin: z.number().int().min(0).max(24 * 60),
  betweenRunsSec: z.number().int().min(0).max(3600).default(2),
});
export type Pacing = z.infer<typeof pacingSchema>;

export const collectorConfigSchema = z.object({
  passiveEnabled: z.boolean().default(false),
  /** 页面标题或路径包含这些词时视为风控页。 */
  riskKeywords: z.array(z.string().min(1).max(80)).max(100),
  pacing: pacingSchema,
});
export type CollectorConfig = z.infer<typeof collectorConfigSchema>;
