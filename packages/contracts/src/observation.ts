import { z } from 'zod';
import {
  isoDateTime,
  moneySchema,
  platformSchema,
  sellerTypeSchema,
  siteSchema,
  soldPrecisionSchema,
} from './common';

export const observationSourceSchema = z.enum(['api', 'ssr', 'fiber', 'dom']);
export type ObservationSource = z.infer<typeof observationSourceSchema>;

export const soldFigureSchema = z.object({
  value: z.number().int().nonnegative(),
  precision: soldPrecisionSchema,
  /** 平台的显示上限（如 Temu 10万+），超过后数字不再变化，不能用来算日销。 */
  capped: z.boolean(),
  raw: z.string().max(120).nullable(),
});
export type SoldFigure = z.infer<typeof soldFigureSchema>;

export const recentSoldSchema = z.object({
  value: z.number().int().nonnegative(),
  precision: soldPrecisionSchema,
  /** 统计窗口天数，例如 Walmart「100+ bought since yesterday」是 1 天。 */
  days: z.number().int().positive().max(90),
  raw: z.string().max(120).nullable(),
});

/**
 * 一次「看到某个商品」的标准化记录。由平台适配器产出，服务器原样留档，所有派生指标都从它重算。
 */
export const observationSchema = z.object({
  externalId: z.string().min(1).max(64),
  title: z.string().min(1).max(1000),
  url: z.string().max(2000).nullable(),
  image: z.string().max(2000).nullable(),
  price: moneySchema.nullable(),
  listPrice: moneySchema.nullable(),
  /** 累计销量 */
  sold: soldFigureSchema.nullable(),
  /** 近 N 天销量提示 */
  recentSold: recentSoldSchema.nullable(),
  reviews: z.number().int().nonnegative().nullable(),
  rating: z.number().min(0).max(5).nullable(),
  stock: z.number().int().nonnegative().nullable(),
  sponsored: z.boolean(),
  /** 在主结果列表里的位置。page 从 1 开始，index 是页内序号（从 0 开始，含广告位）。非主列表为 null。 */
  position: z
    .object({
      page: z.number().int().positive().max(1000),
      index: z.number().int().nonnegative().max(100_000),
    })
    .nullable(),
  depth: z.enum(['list', 'detail']),
  /** 平台给出的真实上架时间。拿不到就是 null，绝不用首次收录时间冒充。 */
  listedAt: isoDateTime.nullable(),
  shop: z
    .object({
      id: z.string().max(128).nullable(),
      name: z.string().max(255).nullable(),
      sellerType: sellerTypeSchema.nullable(),
    })
    .nullable(),
  categoryPath: z.string().max(500).nullable(),
  badges: z.array(z.string().max(120)).max(20),
  ext: z.record(z.union([z.string().max(500), z.number(), z.boolean(), z.null()])),
});
export type Observation = z.infer<typeof observationSchema>;

export const observationBatchSchema = z.object({
  runId: z.string().uuid().nullable(),
  platform: platformSchema,
  site: siteSchema,
  source: observationSourceSchema,
  pageUrl: z.string().max(2000),
  capturedAt: isoDateTime,
  items: z.array(observationSchema).min(1).max(500),
});
export type ObservationBatch = z.infer<typeof observationBatchSchema>;

export const ingestResultSchema = z.object({
  accepted: z.number().int(),
  rejected: z.number().int(),
  /** 本次运行累计入库的不重复商品数（主列表）。没有 runId 时为 null。 */
  runAccepted: z.number().int().nullable(),
  targetReached: z.boolean(),
  /** 运行已结束/过期/被取消时为 false，插件应停止当前任务。 */
  runActive: z.boolean(),
});
export type IngestResult = z.infer<typeof ingestResultSchema>;
