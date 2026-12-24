import { z } from 'zod';
import {
  isoDate,
  isoDateTime,
  platformSchema,
  sellerTypeSchema,
  siteSchema,
  soldPrecisionSchema,
} from './common';
import { collectorConfigSchema, finishReasonSchema, runStateSchema, runStatusSchema } from './collector';
import { observationSourceSchema } from './observation';

// ---------------------------------------------------------------- 登录与多租户账号

export const userRoleSchema = z.enum(['admin', 'user']);
export type UserRole = z.infer<typeof userRoleSchema>;

export const USER_ROLE_LABELS: Record<UserRole, string> = {
  admin: '管理员',
  user: '普通用户',
};

export const loginRequestSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const meSchema = z.object({
  id: z.number().int(),
  username: z.string(),
  displayName: z.string().nullable(),
  role: userRoleSchema,
});
export type Me = z.infer<typeof meSchema>;

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(6).max(256),
});

export const userRowSchema = z.object({
  id: z.number().int(),
  username: z.string(),
  displayName: z.string().nullable(),
  role: userRoleSchema,
  enabled: z.boolean(),
  notesCount: z.number().int(),
  lastLoginAt: isoDateTime.nullable(),
  createdAt: isoDateTime,
});
export type UserRow = z.infer<typeof userRowSchema>;

export const userCreateSchema = z.object({
  username: z
    .string()
    .trim()
    .min(2, '用户名至少 2 个字符')
    .max(40, '用户名不超过 40 个字符')
    .regex(/^[a-zA-Z0-9_.\-\u4e00-\u9fa5]+$/, '仅支持字母、数字、中文、下划线或连字符'),
  displayName: z.string().trim().max(60).nullable().optional(),
  password: z.string().min(6, '初始密码至少 6 位').max(256),
  role: userRoleSchema.default('user'),
});
export type UserCreateInput = z.input<typeof userCreateSchema>;

export const userUpdateSchema = z.object({
  displayName: z.string().trim().max(60).nullable().optional(),
  role: userRoleSchema.optional(),
  enabled: z.boolean().optional(),
  newPassword: z.string().min(6, '新密码至少 6 位').max(256).optional(),
});
export type UserUpdateInput = z.input<typeof userUpdateSchema>;

// ---------------------------------------------------------------- 商品

export const productViewSchema = z.enum(['all', 'surging', 'new', 'pain', 'watch']);
export type ProductView = z.infer<typeof productViewSchema>;

export const PRODUCT_VIEW_LABELS: Record<ProductView, string> = {
  all: '全部',
  surging: '排名飙升',
  new: '新品起量',
  pain: '差评改款',
  watch: '我的关注',
};

export const productSortSchema = z.enum(['score', 'sales7d', 'rankDelta', 'rank', 'newest', 'reviews', 'price', 'rating', 'lastSeen']);
export type ProductSort = z.infer<typeof productSortSchema>;

export const categorySourceSchema = z.enum(['manual', 'ai', 'track', 'path', 'rule', 'uncategorized']);
export type CategorySource = z.infer<typeof categorySourceSchema>;

export const categoryCountSchema = z.object({
  name: z.string(),
  count: z.number().int(),
  isCustom: z.boolean(),
  avgPriceUsd: z.number().nullable().optional(),
  avgScore: z.number().nullable().optional(),
  totalSales7d: z.number().int().optional(),
  newCount: z.number().int().optional(),
});
export type CategoryCount = z.infer<typeof categoryCountSchema>;

const optionalNumber = z.preprocess((v) => (v === '' || v == null ? undefined : v), z.coerce.number().finite().optional());
const optionalBool = z.preprocess(
  (v) => (v === '' || v == null ? undefined : v === true || v === 'true' || v === '1'),
  z.boolean().optional(),
);

export const productListQuerySchema = z.object({
  view: productViewSchema.default('all'),
  platform: platformSchema.optional(),
  site: siteSchema.optional(),
  category: z.string().trim().max(500).optional(),
  trackId: optionalNumber,
  shopName: z.string().trim().max(160).optional(),
  q: z.string().trim().max(200).optional(),
  priceMinUsd: optionalNumber,
  priceMaxUsd: optionalNumber,
  ratingMax: optionalNumber,
  reviewsMax: optionalNumber,
  excludePlatformSeller: optionalBool,
  crossBorderOnly: optionalBool,
  includeIgnored: optionalBool,
  includeExcludedShops: optionalBool,
  sort: productSortSchema.default('score'),
  order: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(10).max(200).default(50),
});
export type ProductListQuery = z.input<typeof productListQuerySchema>;

export const watchLevelSchema = z.enum(['starred', 'candidate', 'ignored']);
export type WatchLevel = z.infer<typeof watchLevelSchema>;

export const titleStateSchema = z.enum(['source', 'translated', 'manual', 'pending', 'review']);
export type TitleState = z.infer<typeof titleStateSchema>;

export const productRowSchema = z.object({
  id: z.number().int(),
  platform: platformSchema,
  site: siteSchema,
  externalId: z.string(),
  title: z.string(),
  titleOriginal: z.string(),
  titleState: titleStateSchema,
  url: z.string().nullable(),
  image: z.string().nullable(),
  currency: z.string().nullable(),
  price: z.number().nullable(),
  priceUsd: z.number().nullable(),
  listPrice: z.number().nullable(),
  sold: z
    .object({ total: z.number(), precision: soldPrecisionSchema, capped: z.boolean() })
    .nullable(),
  sales7d: z
    .object({
      value: z.number(),
      basis: z.enum(['sales', 'reviews']),
      precision: soldPrecisionSchema,
    })
    .nullable(),
  salesGrowth7d: z.number().nullable(),
  reviews: z.number().nullable(),
  reviews7d: z.number().nullable(),
  rating: z.number().nullable(),
  rank: z
    .object({
      best: z.number(),
      natural: z.number().nullable(),
      trackId: z.number(),
      trackName: z.string(),
      delta7d: z.number().nullable(),
      intervalDays: z.number().int().nullable().optional(),
      newEntry: z.boolean(),
    })
    .nullable(),
  inTop: z.boolean(),
  isNew: z.boolean(),
  isCrossBorder: z.boolean().optional(),
  listedAt: isoDateTime.nullable(),
  firstSeenAt: isoDateTime,
  lastSeenAt: isoDateTime,
  sellerType: sellerTypeSchema.nullable(),
  shopId: z.string().nullable(),
  shopName: z.string().nullable(),
  shopUrl: z.string().nullable(),
  excludedFromDiscover: z.boolean().optional(),
  category: z.string(),
  categorySource: categorySourceSchema,
  categoryAuto: z.string().nullable().optional(),
  categoryPath: z.string().nullable().optional(),
  score: z.number(),
  watch: watchLevelSchema.nullable(),
  tags: z.array(z.string()),
});
export type ProductRow = z.infer<typeof productRowSchema>;

export const productListResponseSchema = z.object({
  items: z.array(productRowSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  counts: z.record(productViewSchema, z.number().int()),
  categoryCounts: z.array(categoryCountSchema),
  allCategories: z.array(z.string()),
  customCategories: z.array(z.string()),
});
export type ProductListResponse = z.infer<typeof productListResponseSchema>;

export const productNoteSchema = z.object({
  watch: watchLevelSchema.nullable(),
  note: z.string().nullable(),
  tags: z.array(z.string()),
  supplyCostCny: z.number().nullable(),
  shippingCostCny: z.number().nullable(),
  feeRate: z.number().nullable(),
  updatedAt: isoDateTime.nullable(),
});
export type ProductNote = z.infer<typeof productNoteSchema>;

export const productNoteUpdateSchema = z.object({
  watch: watchLevelSchema.nullable().optional(),
  note: z.string().max(5000).nullable().optional(),
  tags: z.array(z.string().min(1).max(40)).max(30).optional(),
  supplyCostCny: z.number().nonnegative().max(1_000_000).nullable().optional(),
  shippingCostCny: z.number().nonnegative().max(1_000_000).nullable().optional(),
  feeRate: z.number().min(0).max(0.9).nullable().optional(),
  titleZh: z.string().min(1).max(1000).nullable().optional(),
  category: z.string().trim().max(40).nullable().optional(),
});
export type ProductNoteUpdate = z.infer<typeof productNoteUpdateSchema>;

export const productBatchWatchSchema = z.object({
  ids: z.array(z.number().int()).min(1).max(500),
  watch: watchLevelSchema.nullable(),
});

export const productIdInputSchema = z.union([
  z.number().int().positive(),
  z
    .string()
    .trim()
    .regex(/^\d+$/, '无效的商品 ID')
    .transform((v) => Number(v)),
]);

export const batchProductCategorySchema = z.object({
  ids: z.array(productIdInputSchema).min(1).max(500),
  category: z.string().trim().max(40).nullable(),
});
export type BatchProductCategoryRequest = z.input<typeof batchProductCategorySchema>;

export const batchProductCategoryResponseSchema = z.object({
  ok: z.literal(true),
  updated: z.number().int(),
  category: z.string().nullable(),
  allCategories: z.array(z.string()),
  customCategories: z.array(z.string()),
});
export type BatchProductCategoryResponse = z.infer<typeof batchProductCategoryResponseSchema>;

export const manageCategorySchema = z.object({
  action: z.enum(['add', 'rename', 'delete']),
  name: z.string().trim().max(40).optional(),
  oldName: z.string().trim().max(40).optional(),
  newName: z.string().trim().max(40).optional(),
});
export type ManageCategoryRequest = z.input<typeof manageCategorySchema>;

export const manageCategoryResponseSchema = z.object({
  ok: z.literal(true),
  allCategories: z.array(z.string()),
  customCategories: z.array(z.string()),
});
export type ManageCategoryResponse = z.infer<typeof manageCategoryResponseSchema>;

export const categoriesResponseSchema = z.object({
  categories: z.array(categoryCountSchema),
  allCategories: z.array(z.string()),
  customCategories: z.array(z.string()),
  standardCategories: z.array(z.string()),
});
export type CategoriesResponse = z.infer<typeof categoriesResponseSchema>;

export const reclassifyResponseSchema = z.object({
  ok: z.literal(true),
  tracksUpdated: z.number().int(),
  productsUpdated: z.number().int(),
  categories: z.array(categoryCountSchema),
  allCategories: z.array(z.string()),
  customCategories: z.array(z.string()),
});
export type ReclassifyResponse = z.infer<typeof reclassifyResponseSchema>;

export const savedViewFiltersSchema = z.object({
  platform: platformSchema.optional(),
  view: productViewSchema.optional(),
  q: z.string().trim().max(200).optional(),
  site: siteSchema.optional(),
  priceMin: z.number().finite().min(0).max(1_000_000).optional(),
  priceMax: z.number().finite().min(0).max(1_000_000).optional(),
  ratingMax: z.number().finite().min(0).max(5).optional(),
  reviewsMax: z.number().int().min(0).max(10_000_000).optional(),
  sort: productSortSchema.optional(),
  order: z.enum(['asc', 'desc']).optional(),
  excludeSelf: z.boolean().optional(),
  crossBorderOnly: z.boolean().optional(),
  includeIgnored: z.boolean().optional(),
  trackId: z.number().int().positive().optional(),
  shopName: z.string().trim().max(160).optional(),
  categories: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
});
export type SavedViewFilters = z.infer<typeof savedViewFiltersSchema>;

export const savedViewSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  filters: savedViewFiltersSchema,
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
});
export type SavedView = z.infer<typeof savedViewSchema>;

export const savedViewCreateSchema = z.object({
  name: z.string().trim().min(1, '视图名称不能为空').max(40, '视图名称不超过 40 个字符'),
  filters: savedViewFiltersSchema,
});
export type SavedViewCreateInput = z.input<typeof savedViewCreateSchema>;

export const savedViewListResponseSchema = z.object({
  items: z.array(savedViewSchema),
});
export type SavedViewListResponse = z.infer<typeof savedViewListResponseSchema>;

export const dailyPointSchema = z.object({
  day: isoDate,
  soldTotal: z.number().nullable(),
  dailySold: z.number().nullable(),
  dailyPrecision: z.enum(['exact', 'approx', 'interpolated']).nullable(),
  reviews: z.number().nullable(),
  dailyReviews: z.number().nullable(),
  rating: z.number().nullable(),
  priceUsd: z.number().nullable(),
});
export type DailyPoint = z.infer<typeof dailyPointSchema>;

export const rankPointSchema = z.object({
  day: isoDate,
  trackId: z.number().int(),
  trackName: z.string(),
  rank: z.number().int(),
  naturalRank: z.number().int().nullable(),
});
export type RankPoint = z.infer<typeof rankPointSchema>;

export const observationRowSchema = z.object({
  observedAt: isoDateTime,
  source: observationSourceSchema,
  depth: z.enum(['list', 'detail']),
  runId: z.string().nullable(),
  page: z.number().nullable(),
  index: z.number().nullable(),
  sponsored: z.boolean(),
  price: z.number().nullable(),
  currency: z.string().nullable(),
  sold: z.number().nullable(),
  soldPrecision: soldPrecisionSchema.nullable(),
  soldRaw: z.string().nullable(),
  reviews: z.number().nullable(),
  rating: z.number().nullable(),
  pageUrl: z.string().nullable(),
});
export type ObservationRow = z.infer<typeof observationRowSchema>;

export const productDetailSchema = z.object({
  product: productRowSchema.extend({
    categoryPath: z.string().nullable(),
    categoryManual: z.string().nullable().optional(),
    badges: z.array(z.string()),
    ext: z.record(z.unknown()),
    stock: z.number().nullable(),
    priceCny: z.number().nullable(),
    recentSold: z.object({ value: z.number(), precision: soldPrecisionSchema, days: z.number() }).nullable(),
  }),
  category: z.string(),
  categorySource: categorySourceSchema,
  categoryAuto: z.string().nullable().optional(),
  categoryManual: z.string().nullable().optional(),
  note: productNoteSchema,
  marginRate: z.number().nullable(),
  daily: z.array(dailyPointSchema),
  ranks: z.array(rankPointSchema),
  observations: z.array(observationRowSchema),
});
export type ProductDetail = z.infer<typeof productDetailSchema>;

// ---------------------------------------------------------------- 任务分配模式

export const allocationModeSchema = z.enum(['specified', 'random_idle']);
export type AllocationMode = z.infer<typeof allocationModeSchema>;

// ---------------------------------------------------------------- 采集任务与竞品店铺监控

export const trackKindSchema = z.enum(['list', 'shop']);
export type TrackKind = z.infer<typeof trackKindSchema>;

export const TRACK_KIND_LABELS: Record<TrackKind, string> = {
  list: '榜单 / 搜索监控',
  shop: '店铺监控',
};

export const PRESET_SHOP_TAGS = ['自营', '福建', '合作店', '竞品'] as const;
export const DEFAULT_EXCLUDED_SHOP_TAGS: readonly string[] = ['自营', '福建', '合作店'];

export const trackInputSchema = z.object({
  kind: trackKindSchema.default('list'),
  platform: platformSchema,
  site: siteSchema.optional(),
  name: z.string().trim().min(1).max(120),
  categoryGroup: z.string().trim().max(40).nullable().optional(),
  /** kind='shop' 时的店铺分类标签（如 自营 / 福建 / 合作店 / 竞品 或自定义标签）。 */
  shopTag: z.string().trim().max(30).nullable().optional(),
  /** kind='shop' 时是否不进入公共选品库（默认 false；自营/福建等内部店铺设为 true 即可与选品库彻底隔离）。 */
  excludeFromDiscover: z.boolean().optional(),
  /** kind='list' 时为完整 URL；kind='shop' 时支持粘贴完整店铺网址、卖家主页或纯卖家 ID / 用户名。 */
  url: z.string().trim().min(1).max(2000),
  shopKey: z.string().trim().max(160).nullable().optional(),
  targetCount: z.number().int().min(10).max(1000).default(200),
  maxPages: z.number().int().min(1).max(50).default(10),
  intervalHours: z.number().int().min(1).max(24 * 30).default(24),
  priority: z.number().int().min(1).max(10).default(5),
  enabled: z.boolean().default(true),
  reviewToSaleRatio: z.number().min(1).max(1000).default(45),
  /** 指定平台登录账号池中的某个买家账号 ID；null 表示不限定或按平台自动复用空闲已登录账号。 */
  accountId: z.number().int().positive().nullable().optional(),
  /** 指定代理池中的某条代理 ID；null 表示自动按站点国家从代理池智能轮转。 */
  proxyId: z.number().int().positive().nullable().optional(),
  proxyUrl: z.string().trim().max(500).nullable().optional(),
});
export type TrackInput = z.input<typeof trackInputSchema>;
export const trackUpdateSchema = trackInputSchema.partial();
export type TrackUpdate = z.infer<typeof trackUpdateSchema>;

export const runSummarySchema = z.object({
  id: z.string(),
  trackId: z.number().int().nullable(),
  trackName: z.string().nullable(),
  platform: platformSchema,
  site: siteSchema,
  status: runStatusSchema,
  endReason: finishReasonSchema.nullable(),
  message: z.string().nullable(),
  allocationMode: allocationModeSchema.nullable().optional(),
  profileLabel: z.string().nullable().optional(),
  exitIp: z.string().nullable().optional(),
  targetCount: z.number().int(),
  acceptedCount: z.number().int(),
  observedCount: z.number().int(),
  pages: z.number().int(),
  leasedAt: isoDateTime,
  heartbeatAt: isoDateTime.nullable(),
  finishedAt: isoDateTime.nullable(),
  progress: z.object({
    state: runStateSchema.nullable(),
    page: z.number().int().nullable(),
    scrolls: z.number().int().nullable(),
    observed: z.number().int().nullable().optional(),
    message: z.string().nullable(),
    interactiveSessionId: z.string().nullable().optional(),
    waitUntil: isoDateTime.nullable().optional(),
    recentItems: z
      .array(
        z.object({
          id: z.string(),
          title: z.string(),
          price: z.string().nullable(),
        }),
      )
      .optional(),
  }),
});
export type RunSummary = z.infer<typeof runSummarySchema>;

export const trackSchema = z.object({
  id: z.number().int(),
  kind: trackKindSchema,
  platform: platformSchema,
  site: siteSchema,
  name: z.string(),
  categoryGroup: z.string().nullable().optional(),
  shopTag: z.string().nullable().optional(),
  excludeFromDiscover: z.boolean().optional(),
  shopKey: z.string().nullable(),
  url: z.string(),
  targetCount: z.number().int(),
  maxPages: z.number().int(),
  intervalHours: z.number().int(),
  priority: z.number().int(),
  enabled: z.boolean(),
  reviewToSaleRatio: z.number(),
  accountId: z.number().int().nullable().optional(),
  accountName: z.string().nullable().optional(),
  proxyId: z.number().int().nullable().optional(),
  proxyName: z.string().nullable().optional(),
  proxyLabel: z.string().nullable(),
  hasCustomProxy: z.boolean(),
  nextDueAt: isoDateTime,
  failStreak: z.number().int(),
  productCount: z.number().int(),
  lastRun: runSummarySchema.nullable(),
  createdAt: isoDateTime,
});
export type Track = z.infer<typeof trackSchema>;

export const shopPreviewItemSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  image: z.string().nullable(),
  priceUsd: z.number().nullable(),
  sales7d: z.number().nullable(),
  isNew: z.boolean(),
});
export type ShopPreviewItem = z.infer<typeof shopPreviewItemSchema>;

export const shopCategoryCountSchema = z.object({
  name: z.string(),
  count: z.number().int(),
});
export type ShopCategoryCount = z.infer<typeof shopCategoryCountSchema>;

export const shopSummarySchema = z.object({
  trackId: z.number().int(),
  platform: platformSchema,
  site: siteSchema,
  name: z.string(),
  shopTag: z.string().nullable().optional(),
  excludeFromDiscover: z.boolean().optional(),
  shopKey: z.string().nullable(),
  url: z.string(),
  enabled: z.boolean(),
  intervalHours: z.number().int(),
  productCount: z.number().int(),
  newCount7d: z.number().int(),
  totalSales7d: z.number().int(),
  totalSold: z.number().int(),
  avgPriceUsd: z.number().nullable(),
  minPriceUsd: z.number().nullable(),
  maxPriceUsd: z.number().nullable(),
  avgRating: z.number().nullable(),
  lastSyncedAt: isoDateTime.nullable(),
  lastRunStatus: runStatusSchema.nullable(),
  previewItems: z.array(shopPreviewItemSchema),
  topCategories: z.array(shopCategoryCountSchema).optional(),
});
export type ShopSummary = z.infer<typeof shopSummarySchema>;

export const discoveredShopSchema = z.object({
  platform: platformSchema,
  site: siteSchema,
  shopId: z.string().nullable(),
  shopName: z.string(),
  sellerType: sellerTypeSchema.nullable(),
  productCount: z.number().int(),
  totalSales7d: z.number().int(),
  avgPriceUsd: z.number().nullable(),
  avgRating: z.number().nullable(),
  lastSeenAt: isoDateTime,
  trackedTrackId: z.number().int().nullable(),
  topCategories: z.array(shopCategoryCountSchema).optional(),
});
export type DiscoveredShop = z.infer<typeof discoveredShopSchema>;

export const shopListResponseSchema = z.object({
  tracked: z.array(shopSummarySchema),
  discovered: z.array(discoveredShopSchema),
});
export type ShopListResponse = z.infer<typeof shopListResponseSchema>;

export const runListQuerySchema = z.object({
  trackId: optionalNumber,
  status: runStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// ---------------------------------------------------------------- 总览与批量巡检队列

export const batchRunRequestSchema = z.object({
  trackIds: z.array(z.number().int().positive()).max(500).optional(),
  platform: platformSchema.optional(),
  onlyUnscraped: z.boolean().default(false),
  silentBackground: z.boolean().default(true),
});
export type BatchRunRequest = z.input<typeof batchRunRequestSchema>;

export const batchQueueStatusSchema = z.object({
  running: z.boolean(),
  queuedCount: z.number().int(),
  activeCount: z.number().int(),
  totalEnqueued: z.number().int(),
  completedCount: z.number().int(),
  succeededCount: z.number().int(),
  blockedCount: z.number().int(),
  failedCount: z.number().int(),
  acceptedItems: z.number().int(),
  startedAt: isoDateTime.nullable(),
  pausedCount: z.number().int().optional(),
  pausedPlatforms: z.array(platformSchema).optional(),
  coolingWaitSec: z.number().int().nullable().optional(),
});
export type BatchQueueStatus = z.infer<typeof batchQueueStatusSchema>;

export const resumePausedRequestSchema = z.object({
  platform: platformSchema.optional(),
});
export type ResumePausedRequest = z.input<typeof resumePausedRequestSchema>;

export const overviewSchema = z.object({
  products: z.object({ total: z.number().int(), seenToday: z.number().int(), newToday: z.number().int() }),
  runsToday: z.record(runStatusSchema, z.number().int()),
  activeRuns: z.array(runSummarySchema),
  recentProblems: z.array(runSummarySchema),
  proxies: z.object({ ready: z.number().int(), busy: z.number().int(), total: z.number().int() }).optional(),
  tracks: z.object({ enabled: z.number().int(), due: z.number().int() }),
  translation: z.object({ enabled: z.boolean(), pending: z.number().int(), review: z.number().int() }),
  batchQueue: batchQueueStatusSchema.optional(),
  activeWindows: z.number().int().optional(),
});
export type Overview = z.infer<typeof overviewSchema>;

// ---------------------------------------------------------------- 设置

export const settingsSchema = z.object({
  collector: collectorConfigSchema,
  newProductDays: z.number().int().min(7).max(180),
  painRatingMax: z.number().min(1).max(5),
  painMinReviews: z.number().int().min(0).max(100_000),
});
export type Settings = z.infer<typeof settingsSchema>;

export const exchangeRateSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  usdPerUnit: z.number().positive(),
  updatedAt: isoDateTime,
});
export type ExchangeRate = z.infer<typeof exchangeRateSchema>;
export const exchangeRateUpdateSchema = z.object({
  rates: z.array(z.object({ currency: z.string().regex(/^[A-Z]{3}$/), usdPerUnit: z.number().positive() })).min(1).max(100),
});

export const purgeRequestSchema = z.object({
  confirm: z.literal('清空采集数据'),
  includePausedPlatforms: z.boolean().default(false),
});

export const apiErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});
export type ApiError = z.infer<typeof apiErrorSchema>;
