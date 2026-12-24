import { z } from 'zod';
import { finishReasonSchema, runStatusSchema } from './collector';
import { isoDateTime, platformSchema, siteSchema } from './common';
import { observationSchema, observationSourceSchema } from './observation';

export const scraperEngineSchema = z.enum(['patchright', 'remote_worker', 'commercial_api']);
export type ScraperEngine = z.infer<typeof scraperEngineSchema>;

export const SCRAPER_ENGINE_LABELS: Record<ScraperEngine, string> = {
  patchright: '内置反指纹内核（Patchright）',
  remote_worker: '远程专用采集机（Worker 领单）',
  commercial_api: '商业抓取 API',
};

export const browserChannelSchema = z.enum(['auto', 'chrome', 'chromium', 'msedge']);
export type BrowserChannel = z.infer<typeof browserChannelSchema>;

export const temuCdpScopeSchema = z.enum(['shop_only', 'all_temu']);
export type TemuCdpScope = z.infer<typeof temuCdpScopeSchema>;

export const commercialApiProviderSchema = z.enum([
  'scraperapi',
  'scrapingbee',
  'brightdata',
  'decodo',
  'custom_http',
]);
export type CommercialApiProvider = z.infer<typeof commercialApiProviderSchema>;

export const COMMERCIAL_API_LABELS: Record<CommercialApiProvider, string> = {
  scraperapi: 'ScraperAPI（高性价比通用）',
  scrapingbee: 'ScrapingBee（支持 JS 渲染）',
  brightdata: 'Bright Data Web Unlocker（强反爬）',
  decodo: 'Decodo / Smartproxy 抓取 API',
  custom_http: '自定义 HTTP 采集网关',
};

export const scraperPublicConfigSchema = z.object({
  engine: scraperEngineSchema,
  autoSchedule: z.boolean(),
  maxConcurrency: z.number().int().min(1).max(8),
  // 内置反指纹内核（Patchright）配置
  headless: z.boolean(),
  browserChannel: browserChannelSchema,
  timeoutSec: z.number().int().min(20).max(300),
  persistProfile: z.boolean(),
  manualIntervention: z.boolean(),
  manualTimeoutSec: z.number().int().min(30).max(900),
  // 抗风控自适应调速器（Governor）· 首页预热 · 熔断保护 · Webhook 告警
  governorEnabled: z.boolean(),
  paceStartSec: z.number().int().min(5).max(600),
  paceFloorSec: z.number().int().min(3).max(300),
  paceCeilSec: z.number().int().min(15).max(900),
  restAfterRuns: z.number().int().min(1).max(30),
  circuitBreakOnGate: z.boolean(),
  sessionWarmup: z.boolean(),
  gateWebhookUrl: z.string(),
  // Temu 高风控页面可选接管本机日常 Chrome（CDP，只开关单标签页不碰原有标签）
  temuCdpEnabled: z.boolean().default(false),
  temuCdpScope: temuCdpScopeSchema.default('shop_only'),
  temuCdpEndpoint: z.string().default('http://127.0.0.1:9222'),
  // 远程专用采集机（Worker 桥接云端主库）配置
  workerBridgeEnabled: z.boolean(),
  workerHubUrl: z.string(),
  hasWorkerToken: z.boolean(),
  workerTokenMasked: z.string().nullable(),
  workerLabel: z.string(),
  hubWorkerToken: z.string().optional(),
  // 商业抓取 API 配置
  apiProvider: commercialApiProviderSchema,
  apiConfigured: z.boolean(),
  hasApiKey: z.boolean(),
  apiKeyMasked: z.string().nullable(),
  apiEndpoint: z.string(),
  brightDataZone: z.string(),
  renderJs: z.boolean(),
  premiumProxy: z.boolean(),
});
export type ScraperPublicConfig = z.infer<typeof scraperPublicConfigSchema>;

export const scraperConfigUpdateSchema = z.object({
  engine: scraperEngineSchema.optional(),
  autoSchedule: z.boolean().optional(),
  maxConcurrency: z.number().int().min(1).max(8).optional(),
  headless: z.boolean().optional(),
  browserChannel: browserChannelSchema.optional(),
  timeoutSec: z.number().int().min(20).max(300).optional(),
  persistProfile: z.boolean().optional(),
  manualIntervention: z.boolean().optional(),
  manualTimeoutSec: z.number().int().min(30).max(900).optional(),
  governorEnabled: z.boolean().optional(),
  paceStartSec: z.number().int().min(5).max(600).optional(),
  paceFloorSec: z.number().int().min(3).max(300).optional(),
  paceCeilSec: z.number().int().min(15).max(900).optional(),
  restAfterRuns: z.number().int().min(1).max(30).optional(),
  circuitBreakOnGate: z.boolean().optional(),
  sessionWarmup: z.boolean().optional(),
  gateWebhookUrl: z.string().trim().max(600).optional(),
  temuCdpEnabled: z.boolean().optional(),
  temuCdpScope: temuCdpScopeSchema.optional(),
  temuCdpEndpoint: z.string().trim().max(300).optional(),
  workerBridgeEnabled: z.boolean().optional(),
  workerHubUrl: z.string().trim().max(500).optional(),
  workerToken: z.string().trim().max(240).optional(),
  clearWorkerToken: z.boolean().optional(),
  rotateHubWorkerToken: z.boolean().optional(),
  workerLabel: z.string().trim().max(80).optional(),
  apiProvider: commercialApiProviderSchema.optional(),
  apiKey: z.string().trim().max(400).optional(),
  clearApiKey: z.boolean().optional(),
  apiEndpoint: z.string().trim().max(500).optional(),
  brightDataZone: z.string().trim().max(120).optional(),
  renderJs: z.boolean().optional(),
  premiumProxy: z.boolean().optional(),
});
export type ScraperConfigUpdate = z.input<typeof scraperConfigUpdateSchema>;

export const scraperTestRequestSchema = z.object({
  draft: scraperConfigUpdateSchema.optional(),
  testUrl: z.string().trim().url().max(1000).optional(),
  country: z.string().trim().max(4).optional(),
});
export type ScraperTestRequest = z.input<typeof scraperTestRequestSchema>;

export const scraperTestResponseSchema = z.object({
  ok: z.boolean(),
  engine: scraperEngineSchema,
  latencyMs: z.number().int(),
  message: z.string(),
  browserInfo: z.string().nullable().optional(),
  sampleCount: z.number().int().optional(),
});
export type ScraperTestResponse = z.infer<typeof scraperTestResponseSchema>;

export const cdpTestRequestSchema = z.object({
  endpoint: z.string().trim().max(300).optional(),
});
export type CdpTestRequest = z.input<typeof cdpTestRequestSchema>;

export const cdpTestResponseSchema = z.object({
  ok: z.boolean(),
  endpoint: z.string(),
  resolvedWsUrl: z.string().nullable(),
  browserVersion: z.string().nullable(),
  openTabs: z.number().int(),
  message: z.string(),
});
export type CdpTestResponse = z.infer<typeof cdpTestResponseSchema>;

// ---------------------------------------------------------------- 代理 IP 池

export const proxyStatusSchema = z.enum(['idle', 'busy', 'cooldown', 'error']);
export type ProxyStatus = z.infer<typeof proxyStatusSchema>;

export const PROXY_STATUS_LABELS: Record<ProxyStatus, string> = {
  idle: '空闲可用',
  busy: '采集中',
  cooldown: '风控冷却',
  error: '连接异常',
};

export const proxyPlatformCooldownSchema = z.object({
  until: z.string(),
  error: z.string().nullable().optional(),
  hits: z.number().int().optional(),
});
export type ProxyPlatformCooldown = z.infer<typeof proxyPlatformCooldownSchema>;

export const proxyRowSchema = z.object({
  id: z.number().int(),
  label: z.string(),
  maskedLabel: z.string(),
  country: z.string().nullable(),
  enabled: z.boolean(),
  status: proxyStatusSchema,
  cooldownUntil: isoDateTime.nullable(),
  platformCooldowns: z.record(z.string(), proxyPlatformCooldownSchema).optional(),
  healthScore: z.number().int(),
  dailyRuns: z.number().int(),
  latencyMs: z.number().int().nullable().optional(),
  protocol: z.string().nullable().optional(),
  subscriptionId: z.number().int().nullable().optional(),
  subscriptionName: z.string().nullable().optional(),
  qualityTier: z.string().nullable().optional(),
  lastUsedAt: isoDateTime.nullable(),
  lastError: z.string().nullable(),
  createdAt: isoDateTime,
});
export type ProxyRow = z.infer<typeof proxyRowSchema>;

export const proxySubscriptionSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  maskedUrl: z.string(),
  enabled: z.boolean(),
  autoRefreshHours: z.number().int(),
  nodeCount: z.number().int(),
  healthyCount: z.number().int(),
  trafficUsedGb: z.number().nullable(),
  trafficTotalGb: z.number().nullable(),
  expiresAt: isoDateTime.nullable(),
  lastSyncedAt: isoDateTime.nullable(),
  lastError: z.string().nullable(),
  createdAt: isoDateTime,
});
export type ProxySubscription = z.infer<typeof proxySubscriptionSchema>;

export const proxySubscriptionCreateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  url: z.string().trim().url().max(2000),
  autoRefreshHours: z.number().int().min(0).max(168).default(12),
  probeAfterSync: z.boolean().default(true),
});
export type ProxySubscriptionCreateInput = z.input<typeof proxySubscriptionCreateSchema>;

export const proxySubscriptionUpdateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  url: z.string().trim().url().max(2000).optional(),
  enabled: z.boolean().optional(),
  autoRefreshHours: z.number().int().min(0).max(168).optional(),
});
export type ProxySubscriptionUpdateInput = z.input<typeof proxySubscriptionUpdateSchema>;

export const proxySubscriptionSyncResponseSchema = z.object({
  subscription: proxySubscriptionSchema,
  added: z.number().int(),
  updated: z.number().int(),
  removed: z.number().int(),
  healthy: z.number().int(),
  engineReady: z.boolean(),
  engineMessage: z.string(),
});
export type ProxySubscriptionSyncResponse = z.infer<typeof proxySubscriptionSyncResponseSchema>;

export const proxyCreateSchema = z.object({
  label: z.string().trim().max(80).optional(),
  /** 支持单条或换行分隔的多条代理串（socks5://user:pass@ip:port 或 ip:port:user:pass） */
  proxyUrls: z.string().trim().min(3).max(10_000),
  country: z.string().trim().max(4).nullable().optional(),
});
export type ProxyCreateInput = z.input<typeof proxyCreateSchema>;

export const proxyUpdateSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  proxyUrl: z.string().trim().min(3).max(500).optional(),
  country: z.string().trim().max(4).nullable().optional(),
  enabled: z.boolean().optional(),
  clearCooldown: z.boolean().optional(),
});
export type ProxyUpdateInput = z.input<typeof proxyUpdateSchema>;

export const proxyTestResponseSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int(),
  exitIp: z.string().nullable(),
  country: z.string().nullable(),
  message: z.string(),
});
export type ProxyTestResponse = z.infer<typeof proxyTestResponseSchema>;

export const proxyResetCooldownsInputSchema = z.object({
  platform: platformSchema.optional(),
});
export type ProxyResetCooldownsInput = z.input<typeof proxyResetCooldownsInputSchema>;

export const proxyResetCooldownsResponseSchema = z.object({
  ok: z.literal(true),
  resetCount: z.number().int(),
});
export type ProxyResetCooldownsResponse = z.infer<typeof proxyResetCooldownsResponseSchema>;


// ---------------------------------------------------------------- 平台买家登录账号池

export const accountLoginStateSchema = z.enum(['unverified', 'logged_in', 'expired']);
export type AccountLoginState = z.infer<typeof accountLoginStateSchema>;

export const ACCOUNT_LOGIN_STATE_LABELS: Record<AccountLoginState, string> = {
  unverified: '待登录',
  logged_in: '已登录',
  expired: '需重登',
};

export const accountStatusSchema = z.enum(['idle', 'logging_in', 'busy', 'cooling', 'needs_human']);
export type AccountStatus = z.infer<typeof accountStatusSchema>;

export const ACCOUNT_STATUS_LABELS: Record<AccountStatus, string> = {
  idle: '就绪可用',
  logging_in: '登录窗口已开',
  busy: '采集中',
  cooling: '调速冷却中',
  needs_human: '待过验证',
};

export const platformAccountSchema = z.object({
  id: z.number().int(),
  platform: platformSchema,
  site: siteSchema,
  label: z.string(),
  accountHint: z.string().nullable(),
  proxyId: z.number().int().nullable(),
  proxyName: z.string().nullable(),
  proxyLabel: z.string().nullable(),
  hasCustomProxy: z.boolean(),
  boundProxyHealthy: z.boolean().optional(),
  boundProxyWarning: z.string().nullable().optional(),
  enabled: z.boolean(),
  loginState: accountLoginStateSchema,
  status: accountStatusSchema,
  cookieCount: z.number().int(),
  govIntervalSec: z.number().int(),
  okStreak: z.number().int(),
  verifyCount: z.number().int(),
  coolingUntil: isoDateTime.nullable(),
  lastGate: z.string().nullable(),
  lastGateUrl: z.string().nullable(),
  lastLoginAt: isoDateTime.nullable(),
  lastUsedAt: isoDateTime.nullable(),
  lastError: z.string().nullable(),
  activeSessionId: z.string().nullable(),
  createdAt: isoDateTime,
});
export type PlatformAccount = z.infer<typeof platformAccountSchema>;

const siteInputSchema = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .pipe(siteSchema);

export const platformAccountCreateSchema = z.object({
  platform: platformSchema,
  site: siteInputSchema.default('US'),
  label: z.string().trim().min(1).max(80),
  accountHint: z.string().trim().max(120).nullable().optional(),
  proxyId: z.number().int().positive().nullable().optional(),
  proxyUrl: z.string().trim().max(500).nullable().optional(),
});
export type PlatformAccountCreateInput = z.input<typeof platformAccountCreateSchema>;

export const platformAccountUpdateSchema = z.object({
  site: siteInputSchema.optional(),
  label: z.string().trim().min(1).max(80).optional(),
  accountHint: z.string().trim().max(120).nullable().optional(),
  proxyId: z.number().int().positive().nullable().optional(),
  proxyUrl: z.string().trim().max(500).nullable().optional(),
  clearProxy: z.boolean().optional(),
  enabled: z.boolean().optional(),
  loginState: accountLoginStateSchema.optional(),
});
export type PlatformAccountUpdateInput = z.input<typeof platformAccountUpdateSchema>;

export const batchInitAccountsSchema = z.object({
  platform: platformSchema,
  site: siteInputSchema.default('US'),
  slotCount: z.number().int().min(1).max(50),
  labelPrefix: z.string().trim().min(1).max(50).optional(),
  proxyUrls: z.string().trim().max(20_000).optional(),
});
export type BatchInitAccountsInput = z.input<typeof batchInitAccountsSchema>;

export const batchInitAccountsResponseSchema = z.object({
  createdCount: z.number().int(),
  updatedCount: z.number().int(),
  proxyBoundCount: z.number().int(),
  accounts: z.array(platformAccountSchema),
});
export type BatchInitAccountsResponse = z.infer<typeof batchInitAccountsResponseSchema>;

export const gateTypeSchema = z.enum(['verify', 'login', 'system_busy', 'rate_limit']);
export type GateType = z.infer<typeof gateTypeSchema>;

export const GATE_TYPE_LABELS: Record<GateType, string> = {
  verify: '滑块 / 验证码',
  login: '强制登录墙',
  system_busy: '系统繁忙限流',
  rate_limit: '高频临时拦截',
};

export const gateEventRowSchema = z.object({
  id: z.number().int(),
  runId: z.string().nullable(),
  trackId: z.number().int().nullable(),
  trackName: z.string().nullable(),
  accountId: z.number().int().nullable(),
  accountLabel: z.string().nullable(),
  platform: platformSchema,
  site: siteSchema,
  gateType: gateTypeSchema,
  triggerUrl: z.string(),
  pageTitle: z.string().nullable(),
  message: z.string(),
  screenshotUrl: z.string().nullable(),
  webhookSent: z.boolean(),
  resolvedAt: isoDateTime.nullable(),
  createdAt: isoDateTime,
});
export type GateEventRow = z.infer<typeof gateEventRowSchema>;

export const accountCookieImportSchema = z.object({
  /** 支持粘贴 Cookie-Editor / EditThisCookie 导出的 JSON 数组，或浏览器请求头 Cookie: k=v; ... 字符串 */
  cookiesRaw: z.string().trim().min(2).max(2_000_000),
});
export type AccountCookieImportInput = z.input<typeof accountCookieImportSchema>;

// ---------------------------------------------------------------- 内置浏览器窗口生命周期与统一控制

export const browserWindowKindSchema = z.enum(['viewer', 'login', 'verify', 'scrape']);
export type BrowserWindowKind = z.infer<typeof browserWindowKindSchema>;

export const BROWSER_WINDOW_KIND_LABELS: Record<BrowserWindowKind, string> = {
  viewer: '看品窗',
  login: '登录窗',
  verify: '验证窗',
  scrape: '采集中',
};

export const browserWindowStateSchema = z.enum(['launching', 'open', 'minimized', 'closing', 'closed', 'error']);
export type BrowserWindowState = z.infer<typeof browserWindowStateSchema>;

export const BROWSER_WINDOW_STATE_LABELS: Record<BrowserWindowState, string> = {
  launching: '启动中',
  open: '运行中',
  minimized: '后台运行',
  closing: '关闭中',
  closed: '已关闭',
  error: '异常',
};

export const managedBrowserWindowSchema = z.object({
  windowId: z.string(),
  kind: browserWindowKindSchema,
  label: z.string(),
  platform: platformSchema.nullable().optional(),
  site: siteSchema.nullable().optional(),
  profileKey: z.string(),
  headless: z.boolean(),
  state: browserWindowStateSchema,
  currentUrl: z.string().nullable().optional(),
  pageCount: z.number().int().min(0),
  sessionId: z.string().nullable().optional(),
  accountId: z.number().int().nullable().optional(),
  runId: z.string().nullable().optional(),
  pid: z.number().int().nullable().optional(),
  startedAt: isoDateTime,
  lastActiveAt: isoDateTime,
  lastError: z.string().nullable().optional(),
});
export type ManagedBrowserWindow = z.infer<typeof managedBrowserWindowSchema>;

export const browserWindowsResponseSchema = z.object({
  windows: z.array(managedBrowserWindowSchema),
});
export type BrowserWindowsResponse = z.infer<typeof browserWindowsResponseSchema>;

export const browserWindowFocusResponseSchema = z.object({
  ok: z.literal(true),
  window: managedBrowserWindowSchema,
});
export type BrowserWindowFocusResponse = z.infer<typeof browserWindowFocusResponseSchema>;

export const browserWindowCloseResponseSchema = z.object({
  ok: z.literal(true),
  closed: z.boolean(),
  forced: z.boolean(),
});
export type BrowserWindowCloseResponse = z.infer<typeof browserWindowCloseResponseSchema>;

export const browserWindowCloseAllResponseSchema = z.object({
  ok: z.literal(true),
  closed: z.number().int().min(0),
});
export type BrowserWindowCloseAllResponse = z.infer<typeof browserWindowCloseAllResponseSchema>;

// ---------------------------------------------------------------- 网页内嵌交互浏览器会话（登录账号 / 手动过风控验证 / 纯净看品预览）

export const interactivePurposeSchema = z.enum(['login', 'verify', 'preview']);
export type InteractivePurpose = z.infer<typeof interactivePurposeSchema>;

export const interactiveSessionSchema = z.object({
  sessionId: z.string(),
  purpose: interactivePurposeSchema,
  platform: platformSchema,
  site: siteSchema,
  title: z.string(),
  currentUrl: z.string(),
  promptMessage: z.string().nullable(),
  runId: z.string().nullable(),
  trackName: z.string().nullable(),
  accountId: z.number().int().nullable(),
  accountLabel: z.string().nullable(),
  expiresAt: isoDateTime,
  viewport: z.object({
    width: z.number().int(),
    height: z.number().int(),
  }),
  windowId: z.string().nullable().optional(),
  pageCount: z.number().int().min(0).optional(),
  state: browserWindowStateSchema.optional(),
});
export type InteractiveSession = z.infer<typeof interactiveSessionSchema>;

export const interactiveFrameSchema = z.object({
  session: interactiveSessionSchema,
  jpegBase64: z.string().nullable(),
  windowId: z.string().nullable().optional(),
  pageCount: z.number().int().min(0).optional(),
  state: browserWindowStateSchema.optional(),
});
export type InteractiveFrame = z.infer<typeof interactiveFrameSchema>;

export const interactiveActionSchema = z.object({
  kind: z.enum([
    'click',
    'pointerdown',
    'pointermove',
    'pointerup',
    'wheel',
    'type',
    'press',
    'goto',
    'reload',
    'back',
    'forward',
    'clear_cookies_reload',
    'bringToFront',
    'focus',
  ]),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  deltaX: z.number().finite().optional(),
  deltaY: z.number().finite().optional(),
  text: z.string().max(1000).optional(),
  key: z.string().max(60).optional(),
  url: z.string().trim().max(2000).optional(),
});
export type InteractiveActionInput = z.input<typeof interactiveActionSchema>;

// ---------------------------------------------------------------- 纯净反指纹看品窗口（防插件冲突 / 防站点错位 / 自动自愈 status=5 假售罄）

export const cleanViewerOpenRequestSchema = z.object({
  url: z.string().trim().url().max(2000),
  platform: platformSchema.optional(),
  site: siteSchema.optional(),
  preferEmbedded: z.boolean().optional(),
  resetCookies: z.boolean().optional(),
});
export type CleanViewerOpenRequest = z.input<typeof cleanViewerOpenRequestSchema>;

export const cleanViewerOpenResponseSchema = z.object({
  ok: z.literal(true),
  mode: z.enum(['native_window', 'embedded_modal']),
  sessionId: z.string().nullable(),
  windowId: z.string().nullable(),
  url: z.string(),
  reused: z.boolean().optional(),
  platform: platformSchema,
  site: siteSchema,
  proxyLabel: z.string(),
  autoRecoveredFakeSoldOut: z.boolean(),
  message: z.string(),
});
export type CleanViewerOpenResponse = z.infer<typeof cleanViewerOpenResponseSchema>;
export const browserOpenResponseSchema = cleanViewerOpenResponseSchema;
export type BrowserOpenResponse = CleanViewerOpenResponse;

export const cleanViewerResetRequestSchema = z.object({
  site: siteSchema.optional(),
});
export type CleanViewerResetRequest = z.input<typeof cleanViewerResetRequestSchema>;

// ---------------------------------------------------------------- 单次采集完成写库契约（内部引擎 & 远程 Worker 共用）

export const scrapeRunIngestSchema = z.object({
  runId: z.string().uuid().nullable().optional(),
  trackId: z.number().int().positive().nullable().optional(),
  platform: platformSchema.optional(),
  site: siteSchema.optional(),
  source: observationSourceSchema.default('dom'),
  pageUrl: z.string().trim().url().max(2000).optional(),
  pages: z.number().int().min(0).max(200).default(1),
  reason: finishReasonSchema.default('target_reached'),
  message: z.string().max(1000).nullable().optional(),
  profileLabel: z.string().trim().max(120).nullable().optional(),
  exitIp: z.string().trim().max(160).nullable().optional(),
  items: z.array(observationSchema).max(3000).default([]),
});
export type ScrapeRunIngestRequest = z.input<typeof scrapeRunIngestSchema>;

export const scrapeRunIngestResponseSchema = z.object({
  ok: z.boolean(),
  runId: z.string().uuid().nullable(),
  status: runStatusSchema,
  accepted: z.number().int(),
  rejected: z.number().int(),
});
export type ScrapeRunIngestResponse = z.infer<typeof scrapeRunIngestResponseSchema>;

// ---------------------------------------------------------------- 远程专用采集机（云端主库 Hub ↔ 远程 Windows 采集机 Worker）

export const remoteWorkerNodeSchema = z.object({
  workerId: z.string(),
  label: z.string(),
  hostname: z.string(),
  platformOs: z.string(),
  activeRuns: z.number().int(),
  accountCount: z.number().int(),
  proxyCount: z.number().int(),
  online: z.boolean(),
  lastSeenAt: isoDateTime,
});
export type RemoteWorkerNode = z.infer<typeof remoteWorkerNodeSchema>;

export const workerBridgeStatusSchema = z.object({
  enabled: z.boolean(),
  connected: z.boolean(),
  hubUrl: z.string(),
  workerLabel: z.string(),
  activeRemoteRuns: z.number().int(),
  completedSinceBoot: z.number().int(),
  pushedItemsSinceBoot: z.number().int(),
  lastPollAt: isoDateTime.nullable(),
  lastError: z.string().nullable(),
  onlineWorkersOnHub: z.array(remoteWorkerNodeSchema),
});
export type WorkerBridgeStatus = z.infer<typeof workerBridgeStatusSchema>;
